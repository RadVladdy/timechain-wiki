// Pubky layer for reader highlights — Pubky Auth sign-in (approve in Pubky Ring)
// + homeserver storage. Highlights are stored under the reader's OWN homeserver
// at /pub/timechain.wiki/highlights/<pathKey>/<id>.json, so they follow the
// reader across devices. Lazy-loaded by the annotation controller: the SDK is a
// ~1.7 MB WASM bundle, kept off the page for anyone who isn't using Pubky.
import { Pubky, AuthFlowKind, GrantAuthFlow } from "@synonymdev/pubky";
import qrcode from "qrcode-generator";
import { isMissing, toStoragePath, listPageDir, pruneFloor } from "./pubky-listing.js";

const APP = "timechain.wiki";
// Two namespaces, both requested at sign-in: `/pub/` is world-readable (the
// social model), `/priv/` is readable ONLY by the owner — verified against our
// own homeserver 2026-08-10: an anonymous HTTP read gets 401, the public storage
// API refuses it, and a DIFFERENT signed-in user is refused too.
const CAPS = `/pub/${APP}/:rw,/priv/${APP}/:rw`;
const AUTH_KEY = "tw:pubky";

let pubky = null;   // Pubky facade client
let session = null; // active Session

function client() { if (!pubky) pubky = new Pubky(); return pubky; }

export function storedUser() {
  try { return JSON.parse(localStorage.getItem(AUTH_KEY) || "null"); } catch { return null; }
}
function store(u) { try { localStorage.setItem(AUTH_KEY, JSON.stringify(u)); } catch {} }

export function shortId(pk) {
  const s = pk.replace(/^pubky:?/, "");
  return s.length > 14 ? s.slice(0, 6) + "…" + s.slice(-4) : s;
}

// One directory per page so read-back lists just this page's highlights.
export function pageKey(path) {
  return path.replace(/^\/|\/$/g, "").replace(/[^a-z0-9]+/gi, "-").toLowerCase() || "home";
}
const tree = (priv) => `${priv ? "/priv" : "/pub"}/${APP}/highlights/`;
const dir = (k, priv) => tree(priv) + k + "/";
const file = (k, id, priv) => dir(k, priv) + id + ".json";

export function hasSession() { return !!session; }

// Whether THIS session may use the private namespace. Two independent gates:
//   • the SESSION — a sign-in approved without the `/priv/` scope (an old one,
//     or one where the reader declined it in Pubky Ring) holds `/pub/` only,
//     and the reader approves again to add it;
//   • the HOMESERVER — Pubky Ring can grant `/priv/` while the reader's
//     homeserver still refuses the write. Synonym's production homeserver did
//     exactly that in 2026-08 (403, "Writing to directories other than '/pub/'
//     is forbidden") and ACCEPTS it since its upgrade — verified on a real
//     RadVladdy sign-in 2026-12-14. Other homeservers can still refuse: an old
//     build, or an operator limiting a user's write paths.
// A refusal is remembered per identity so the UI stops promising a Private
// that cannot succeed — but only for a while. Homeservers get upgraded, so the
// memory EXPIRES and the next private write simply tries again. A flag written
// by the earlier build (a bare "1", no date) is treated as already expired:
// every one of those was recorded against software that has since changed.
export function canPrivate() {
  if (!session) return false;
  if (privUnsupported()) return false;
  try {
    return (session.info.capabilities || []).some((c) => c.startsWith("/priv/") && c.includes("w"));
  } catch { return false; }
}

// Keyed off the stored identity, not the live session — the "your homeserver
// doesn't do this" fact stays true across a lapsed session, and the panel must
// not fall back to blaming the sign-in when the session merely needs restoring.
const PRIV_UNSUP_TTL = 7 * 24 * 60 * 60 * 1000;
const privId = () => userId() || String((storedUser() || {}).pubky || "").replace(/^pubky:?/, "");
export function privUnsupported() {
  try {
    const id = privId();
    if (!id) return false;
    const K = "tw:pkpriv-unsup:" + id;
    const v = localStorage.getItem(K);
    if (!v) return false;
    const at = Number(v);
    if (at > 1 && Date.now() - at < PRIV_UNSUP_TTL) return true;
    localStorage.removeItem(K);   // expired, or the undated legacy "1"
    return false;
  } catch { return false; }
}
function markPrivUnsupported() { try { const id = privId(); if (id) localStorage.setItem("tw:pkpriv-unsup:" + id, String(Date.now())); } catch {} }
// canPrivate() has already confirmed the session holds the scope, so a 403 on a
// private write is the homeserver's own policy, whatever its wording.
const isPrivRefusal = (e) => e?.data?.statusCode === 403 || /other than '\/pub\/'/i.test(String(e?.message || e));

// ── sign-in (SDK 0.20: grant sessions) ────────────────────────────────────
// Until 2026-12 this was the cookie flow: Pubky Ring approved, the homeserver
// set an HTTP-only cookie, and the reader signed in again whenever it lapsed.
// SDK 0.20 removed that flow. A sign-in is now a GRANT: Ring signs a scoped,
// revocable permission, and the session mints its own short-lived bearer tokens
// from it for as long as the grant lives — no lapse, no re-scan.
//
// Two ways to hold the grant's proof key, best first:
//   • delegated — the SDK creates a NON-EXTRACTABLE WebCrypto key in IndexedDB,
//     so no script (ours included) can read the secret, only use it. Needs
//     Ed25519 in WebCrypto, which older browsers lack;
//   • local — the SDK holds the key in memory and the saved session carries it.
// Either way the finished session is saved in the SDK's own browser store
// (IndexedDB, shared across tabs) and `tw:pubky` keeps only who the reader is
// plus the store's id for that session — no secret in localStorage. If the
// store is unavailable (no IndexedDB / Web Locks), a local session's secret is
// exported into `tw:pubky` instead, which is what the cookie flow always did.
//
// The state of an in-flight flow is stashed in sessionStorage so a sign-in that
// completes after an app-switch to Pubky Ring (which backgrounds or reloads this
// tab) can be RESUMED on return — the relay message lives ~5 min. It holds a
// short-lived secret, so it is cleared the moment the flow ends either way.
const PENDING_KEY = "tw:pubky-pending";
export function hasPending() { try { return !!sessionStorage.getItem(PENDING_KEY); } catch { return false; } }
function savePending(mode, state) { try { sessionStorage.setItem(PENDING_KEY, JSON.stringify({ v: 2, mode, state })); } catch {} }
// A value left by the 0.10 build is a bare URL, not JSON: unreadable here by
// design — that flow no longer exists, so it is dropped rather than resumed.
function readPending() {
  try {
    const p = JSON.parse(sessionStorage.getItem(PENDING_KEY) || "null");
    return p && p.v === 2 && p.state ? p : null;
  } catch { return null; }
}
export function cancelPending() { try { sessionStorage.removeItem(PENDING_KEY); } catch {} }

// One approval wait per page. The dialog's own wait and the return-from-Ring
// resume would otherwise both poll the relay and both try to redeem the same
// approval; the second caller is handed the first one's promise instead.
let inflight = null;
function track(p) {
  const mine = p.finally(() => { if (inflight === mine) inflight = null; });
  inflight = mine;
  return mine;
}

async function sessionToUser(s) {
  const old = session;
  const prev = storedUser();
  session = s;
  const pk = s.info.publicKey.toString();
  const u = { method: "pubky", pubky: pk, label: shortId(pk) };
  const bs = client().browserSessionStore;
  try {
    if (await bs.isAvailable()) u.storeId = (await bs.save(s)).id;
  } catch {}
  if (!u.storeId) { try { u.export = await s.exportLocalSecret(); } catch {} }
  store(u);
  cancelPending();
  // A fresh approval replaces the previous sign-in (the "sign in again to
  // enable private storage" path). Revoke the one it replaces so stale grants
  // don't pile up on the reader's homeserver; never fatal.
  if (old && old !== s) { try { await old.signout(); } catch {} }
  if (prev && prev.storeId && prev.storeId !== u.storeId) { try { await bs.remove(prev.storeId); } catch {} }
  return u;
}

// Begin a sign-in flow. Resolves to the pubkyauth:// URL (deep link) + a QR SVG
// to show, and a promise that resolves to the user once approved in Pubky Ring
// (this resolves in-page — desktop QR scan, or mobile if the tab stays alive).
// Async since 0.20: creating the delegated key is.
export async function startLogin() {
  const opts = { clientId: APP };
  let flow = null, mode = "local";
  if (GrantAuthFlow.isDelegationAvailable) {
    // isDelegationAvailable is a coarse check; a browser can expose WebCrypto
    // without Ed25519, in which case this rejects and the local flow takes over.
    try { flow = await GrantAuthFlow.startDelegated(CAPS, AuthFlowKind.signin(), opts); mode = "delegated"; } catch { flow = null; }
  }
  if (!flow) flow = await client().startGrantAuthFlow(CAPS, AuthFlowKind.signin(), opts);
  const url = flow.authorizationUrl;
  savePending(mode, mode === "delegated" ? flow.saveDelegated() : flow.saveLocal());
  const qr = qrcode(0, "M");
  qr.addData(url);
  qr.make();
  const qrSvg = qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
  const approved = track(flow.awaitApproval().then(sessionToUser));
  return { url, qrSvg, approved };
}

// Pick up an approval that landed while the tab was backgrounded/reloaded during
// the hand-off to Pubky Ring. Returns the user, or null if nothing's pending / it
// expired. Clears the pending marker on a terminal failure so it won't retry.
export async function resume() {
  if (inflight) return inflight.catch(() => null);
  const p = readPending();
  if (!p) { cancelPending(); return null; }
  try {
    const flow = p.mode === "delegated"
      ? await client().resumeDelegatedGrantAuthFlow(p.state)
      : client().resumeGrantAuthFlow(p.state);
    if (inflight) return inflight.catch(() => null);   // a second caller got here first
    return await track(flow.awaitApproval().then(sessionToUser));
  } catch { cancelPending(); return null; }
}

// Re-establish a saved session. Three shapes of saved user, newest first:
//   • storeId — a grant session in the SDK's browser store (0.20 sign-ins);
//   • export from a 0.20 local grant session — a secret token, self-refreshing;
//   • export from a 0.10 COOKIE session — a metadata snapshot; restoring needs
//     the homeserver cookie to still be alive in this browser. Readers who
//     signed in before the upgrade keep working this way until it lapses, and
//     their next sign-in is a grant.
// `restoreSession` takes both export shapes. Keeps the user shown as signed-in
// even if the session can't be restored — a write will surface the need to
// re-approve.
export async function restore() {
  const u = storedUser();
  if (!u) return null;
  if (u.storeId) {
    try { session = await client().browserSessionStore.restore(u.storeId); } catch {}
  } else if (u.export) {
    try { session = await client().restoreSession(u.export); } catch {}
  }
  return u;
}

// Signing out revokes the grant on the homeserver (every tab using it), then
// forgets the saved session and its key locally.
export async function logout() {
  const u = storedUser();
  try { if (session) await session.signout(); } catch {}
  session = null;
  try { if (u && u.storeId) await client().browserSessionStore.remove(u.storeId); } catch {}
  try { localStorage.removeItem(AUTH_KEY); } catch {}
  cancelPending();
}

// `link` optionally carries the reader's Nostr key (see accounts.js § cross-rail
// identity pointer), so the aggregator can tell that a highlight published to
// both rails came from one person rather than two strangers. Only honoured when
// the Nostr event names this Pubky id back — a one-sided claim proves nothing.
// `priv` writes to the owner-only namespace instead of the public one. The
// cross-rail pointer is deliberately OMITTED from private records: it names the
// reader's Nostr key, and a private highlight should not carry a second identity
// even in storage only the owner can read.
export async function publish(hl, key, link, priv) {
  if (!session) throw new Error("not-signed-in");
  if (priv && !canPrivate()) {
    throw new Error(privUnsupported()
      ? "your homeserver doesn't offer private storage yet"
      : "this Pubky sign-in doesn't include private storage — sign in again to enable it");
  }
  const rec = {
    id: hl.id,
    url: hl.url,
    anchor: hl.anchor,
    note: hl.note || "",
    createdAt: hl.createdAt || Date.now(),
    ...(!priv && link && link.nostrPubkey ? { nostrPubkey: link.nostrPubkey } : {}),
  };
  try {
    await session.storage.putJson(file(key, hl.id, priv), rec);
  } catch (e) {
    if (priv && isPrivRefusal(e)) {
      markPrivUnsupported();
      throw new Error("your homeserver doesn't offer private storage yet — the highlight stays on this device");
    }
    throw e;
  }
  if (!priv) ensureSharedMarker().catch(() => {});
  return hl.id;
}

// Deletes from whichever namespace the highlight lives in. Unlike the public
// case this must NOT swallow errors — a failed delete leaves the record up, and
// the caller blocks the local delete so the reader can retry.
export async function remove(id, key, priv) {
  if (!session) return;
  await session.storage.delete(file(key, id, priv));
}

// Move a highlight between namespaces (public ⇄ private). Writes the new copy
// BEFORE deleting the old one, so a failure midway leaves the highlight present
// rather than destroyed.
export async function setVisibility(hl, key, toPrivate) {
  if (!session) throw new Error("not-signed-in");
  await publish(hl, key, null, toPrivate);
  try { await remove(hl.id, key, !toPrivate); } catch {}
  return hl.id;
}

// ── shared-layer opt-in ───────────────────────────────────────────────────
// The site's shared-highlights layer is built by a nightly crawl, and Pubky has
// no firehose — the crawler can only read users it KNOWS about. Opting in
// writes a marker to the reader's OWN homeserver: only the key holder can write
// there, so the marker is unforgeable, and the crawler includes a key only when
// the marker is present. (A relay hint tells the crawler the key exists at all —
// see nostr.js publishPubkyShareHint — but the marker is the authority; deleting
// it opts back out no matter who hints what.)
const SHARE_FILE = `/pub/${APP}/share.json`;

export async function getShared() {
  if (!session) return null; // unknown
  try { const m = await session.storage.getJson(SHARE_FILE); return !!(m && m.share); }
  catch (e) { return isMissing(e) ? false : null; }
}

export async function setShared(on) {
  if (!session) throw new Error("not-signed-in");
  if (on) await session.storage.putJson(SHARE_FILE, { v: 1, share: true, since: Date.now() });
  else await session.storage.delete(SHARE_FILE);
  return on;
}

// Publishing a PUBLIC highlight through this site is the opt-in (the UI says
// so): the phone-book marker and the relay hint ride along automatically, once
// per identity rather than per highlight. The flag is set only after both
// landed, so a failure retries on the next public publish. Withdrawing =
// making highlights private again: the crawler lists actual public records,
// so an empty public folder shows nothing regardless of the marker.
async function ensureSharedMarker() {
  const id = userId();
  if (!id) return;
  const K = "tw:pkshared:" + id;
  try { if (localStorage.getItem(K) === "1") return; } catch {}
  await session.storage.putJson(SHARE_FILE, { v: 1, share: true, since: Date.now() });
  await (await import("./nostr.js")).publishPubkyShareHint(id);
  try { localStorage.setItem(K, "1"); } catch {}
}

export function userId() {
  return session ? session.info.publicKey.toString().replace(/^pubky:?/, "") : null;
}

// Suggestions over the Pubky rail. Pubky has no way to SEND anyone a message,
// so the suggestion is written into the reader's OWN homeserver and the wiki's
// nightly sweep collects it from registered keys — same phone book, same
// consent mechanics as shared highlights (the marker+hint ride along). The
// honest trade-off vs the Nostr path: nightly latency instead of hourly, and
// no private variant (a record we can read is by definition not private).
export async function publishSuggestion({ exact, text, path }) {
  if (!session) throw new Error("not-signed-in");
  const id = "s-" + Math.random().toString(36).slice(2) + Date.now().toString(36);
  await session.storage.putJson(`/pub/${APP}/suggestions/${id}.json`, {
    id, url: path, exact: String(exact || ""), text: String(text || ""), createdAt: Date.now(),
  });
  ensureSharedMarker().catch(() => {});
  return id;
}

const toPath = (u) => (u.startsWith("pubky://") ? u.replace(/^pubky:\/\/[^/]+/, "") : (u.startsWith("/pub/") ? u : null));

// Resolve a pubky.app profile `image` value to a displayable URL. Two shapes:
//   • Social v1 (pubky.app since 2026-12-01): the image IS the file —
//     /pub/social/v1/files/<hash>.<ext>, content-addressed, its type in the
//     extension. One read.
//   • 0.x: a two-step chain — profile.image → a /files/<id> record (JSON) whose
//     `src` points at the actual /blobs/<id> bytes, tagged with a content_type.
const EXT_TYPES = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml", avif: "image/avif" };
async function resolveImage(img) {
  if (!img || typeof img !== "string") return null;
  if (/^(https?:|data:)/.test(img)) return img;
  let path = toPath(img);
  if (!path) return null;
  let contentType = "";
  try {
    const v1 = path.match(/^\/pub\/social\/v1\/files\/[^/]+\.([a-z0-9]+)$/i);
    if (v1) contentType = EXT_TYPES[v1[1].toLowerCase()] || "";
    else if (/\/files\//.test(path)) {
      const rec = await session.storage.getJson(path);            // file record → blob
      if (rec && rec.src) { contentType = rec.content_type || ""; path = toPath(rec.src) || path; }
    }
    const bytes = await session.storage.getBytes(path);
    return URL.createObjectURL(new Blob([bytes], contentType ? { type: contentType } : undefined));
  } catch { return null; }
}

// The reader's pubky.app profile (name + avatar), if they have one. Best-effort:
// many Pubky Ring users have no pubky.app profile, so null is normal. Social v1
// first — it is the only layout pubky.app still writes — then the 0.x record,
// which on a migrated account is a frozen copy and on an unmigrated one is all
// there is.
export async function getProfile() {
  if (!session) return null;
  for (const path of ["/pub/social/v1/profile.json", "/pub/pubky.app/profile.json"]) {
    try {
      const prof = await session.storage.getJson(path);
      if (prof && (prof.name || prof.image)) return { name: prof.name || null, image: await resolveImage(prof.image) };
    } catch {}
  }
  return null;
}

// Read every .json record under a directory, tagged with the namespace it came
// from. `pubky` = public on the homeserver, `pubkyp` = owner-only — mirroring
// the nostr/nostrp pair so the rest of the app treats them uniformly.
// Returns NULL when the listing could not be obtained — deliberately distinct
// from an empty array. The caller prunes local copies of records the server no
// longer returns, so "the request failed" must never be mistaken for "you have
// none": that would delete the reader's own highlights off their device. This
// matters most for /priv/, which upstream first shipped as ALPHA, warning it may "change
// or disappear" — the exact scenario where list() starts failing.
// `tree`, when given, is the highlights root this page folder sits in: a 404 on
// the folder then counts as empty if (and only if) that same tree still lists
// another highlight — see pubky-listing.js for the rule and its reason.
async function readDir(path, priv, withUrl, tree) {
  let urls = [];
  if (tree) {
    urls = await listPageDir(session.storage, path, tree);
    if (urls === null) return null;
  } else {
    try { urls = await session.storage.list(path); } catch { return null; }
  }
  const files = [];
  for (const u of urls) {
    const p = toStoragePath(u);
    if (p.endsWith(".json")) files.push(p);
    else {
      // A recursive list may return per-page directories instead of files.
      try { (await session.storage.list(p)).forEach((v) => { const q = toStoragePath(v); if (q.endsWith(".json")) files.push(q); }); } catch {}
    }
  }
  const out = [];
  for (const p of files) {
    try {
      const rec = await session.storage.getJson(p);
      out.push({
        id: p.split("/").pop().replace(/\.json$/, ""),
        source: priv ? "pubkyp" : "pubky",
        ...(withUrl ? { url: rec.url || "/" } : {}),
        anchor: rec.anchor,
        note: rec.note || "",
        createdAt: rec.createdAt || 0,
        nostrPubkey: rec.nostrPubkey || null,
      });
    } catch {}
  }
  return out;
}

// Everything under the wiki's highlights tree, across all pages and BOTH
// namespaces.
export async function fetchAll() {
  if (!session) return [];
  const pub = await readDir(`/pub/${APP}/highlights/`, false, true);
  const priv = canPrivate() ? await readDir(`/priv/${APP}/highlights/`, true, true) : [];
  return [...(pub || []), ...(priv || [])];
}

// Which homeserver this identity's key points at right now — where every
// request of this session goes.
// Looked up once per page load and identity.
let hsNow = null;
async function currentHomeserver() {
  const id = userId();
  if (hsNow && hsNow.id === id) return hsNow.hs;
  try {
    const hs = await client().getHomeserverOf(session.info.publicKey);
    if (hs) { hsNow = { id, hs: hs.toString().replace(/^pubky:?/, "") }; return hsNow.hs; }
  } catch {}
  return null;
}

// Fetch this page's highlights from the homeserver — public and private.
// `answered` reports which namespaces actually responded; only those may be
// used to prune local copies (see readDir). `keepBefore` is the homeserver-
// change guard: local copies created before it are never pruned (see
// pruneFloor in pubky-listing.js).
export async function fetch(key) {
  if (!session) return { items: [], answered: {} };
  let keepBefore = Infinity;
  try { keepBefore = pruneFloor(localStorage, userId(), await currentHomeserver()); } catch {}
  const pub = await readDir(dir(key, false), false, false, tree(false));
  const priv = canPrivate() ? await readDir(dir(key, true), true, false, tree(true)) : null;
  return {
    items: [...(pub || []), ...(priv || [])],
    answered: { pubky: pub !== null, pubkyp: priv !== null },
    keepBefore,
  };
}
