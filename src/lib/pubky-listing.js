// Listing a page's highlights folder, and the one case where "not found" may
// be read as "empty". Kept free of browser APIs so it can be rehearsed in Node
// against a real homeserver session.
//
// WHY THIS EXISTS. The caller prunes local copies of highlights the homeserver
// no longer returns. A homeserver has no empty folders: once the last highlight
// on a page is deleted, listing that page's folder answers 404. But 404 is also
// what a reader gets on a homeserver that holds none of their data — they moved
// homeservers, or the tree was never written there. Reading every 404 as
// "empty" would delete that reader's only copies off their device.
//
// THE RULE (decided 2026-12-14): remove only with proof. A 404 on a page folder
// counts as empty ONLY when the same homeserver, in the same pass, still lists
// at least one OTHER highlight of this reader in the same tree. That proves the
// homeserver holds this reader's highlights and simply has none for this page.
// Public and private trees are each proven on their own. Accepted leftover: the
// very last highlight a reader has anywhere is never pruned this way.

// 0.20 errors carry the HTTP status as data; older ones only in the message.
export const isMissing = (e) => e?.data?.statusCode === 404 || /\b404\b/.test(String(e?.message || e));

// list() gives `pubky://<user>/pub/…` URLs; storage calls want the bare path.
export const toStoragePath = (u) => String(u).replace(/^pubky:\/\/[^/]+/, "");

// Does `tree` hold at least one highlight record outside `pageDir`? Any failure
// is "no proof".
async function provesOtherHighlight(storage, tree, pageDir) {
  let urls;
  try { urls = await storage.list(tree); } catch { return false; }
  for (const u of urls) {
    const p = toStoragePath(u);
    if (p.startsWith(pageDir)) continue;            // never this page's own folder
    if (p.endsWith(".json")) return true;
    if (!p.endsWith("/")) continue;
    // A shallow listing names per-page folders; a folder name alone is not a
    // highlight, so look inside for an actual record.
    try {
      if ((await storage.list(p)).some((v) => toStoragePath(v).endsWith(".json"))) return true;
    } catch {}
  }
  return false;
}

// THE HOMESERVER-CHANGE GUARD. The key moves with the reader; the files do not.
// A reader who points their key at a new homeserver WITHOUT copying their data
// across has highlights that now exist only on their devices. The new
// homeserver answers truthfully that it does not hold them, and as soon as the
// reader makes one new highlight there it also "lists another highlight", so
// every pruning rule above would start deleting the only copies left.
//
// So each device remembers, per identity, which homeserver it last saw and when
// that changed. Returns the time before which local copies must never be
// pruned: 0 when the homeserver has not changed on this device, the moment the
// change was first seen when it has, and Infinity (prune nothing this pass)
// when the homeserver cannot be told. A highlight created before the change
// was written to the old homeserver, so its absence on the new one proves
// nothing. A reader who did copy their data loses only this: a highlight from
// before the move that they later delete elsewhere lingers on this device.
// `ls` is localStorage, or anything with getItem/setItem.
export function pruneFloor(ls, id, hs, now = Date.now()) {
  if (!id || !hs) return Infinity;
  const K = "tw:pkhs:" + id;
  let rec = null;
  try { rec = JSON.parse(ls.getItem(K) || "null"); } catch {}
  if (rec && rec.hs === hs) return Number(rec.since) || 0;
  // First sight on this device (nothing to compare with, so no change is
  // assumed), or a different homeserver than last time.
  rec = { hs, since: rec && rec.hs ? now : 0 };
  try { ls.setItem(K, JSON.stringify(rec)); } catch {}
  return rec.since;
}

// The entries under `pageDir`, or [] when it is PROVEN empty, or null when
// there is no usable answer (request failed, or a 404 without proof).
export async function listPageDir(storage, pageDir, tree) {
  try { return await storage.list(pageDir); }
  catch (e) {
    if (!isMissing(e)) return null;
    return (await provesOtherHighlight(storage, tree, pageDir)) ? [] : null;
  }
}
