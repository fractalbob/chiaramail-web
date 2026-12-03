// A new edition of an ECS message whose attachments change, for the Gmail web
// app (Firebase). The desktop app's ECS server does the same in server/src/app.js.
//
// Why on the server: a changed list of files changes what the sender has stored
// (their 1 GB allowance) and which stored files recipients may fetch. Security
// rules can't check that without loops, so the browser asks this function, which
// checks it all and writes the message, its edition and the allowance together.
//
// Each file has a slot, its name in Storage (ecs/{id}/{slot}). Files of earlier
// editions are kept, for the sender's record, and still count against the
// allowance until the message is withdrawn or deleted. The message gets:
//   attachments  the current files, each { name, type, size, slot }
//   cur          { slot: size } for the current files (storage.rules reads it)
//   nextSlot     the slot the next new file gets
//   stored       bytes of every file ever stored for it (freed on withdraw/delete)
//
// Firestore is passed in, so this file can be tested on its own (ecs.test.js).
import { HttpError } from './keep.js';

export const QUOTA = 1024 * 1024 * 1024;
export const MAX_FILE = 25 * 1024 * 1024;
export const MAX_FILES = 20; // at once in an edition
export const MAX_SLOTS = 100; // over the message's life (storage.rules allows up to 3 digits)

const bad = (msg) => new HttpError(400, 'bad-request', msg);
const total = (atts) => (atts || []).reduce((n, a) => n + (a.size || 0), 0);
// Messages from before editable attachments: a file's slot is its position.
const withSlots = (atts) => (atts || []).map((a, i) => ({ ...a, slot: Number.isInteger(a.slot) ? a.slot : i }));
const isStr = (s, max) => typeof s === 'string' && s.length <= max;

function newFile(a) {
  if (!a || !isStr(a.name, 4000) || !isStr(a.type, 4000)) throw bad('Bad attachment');
  if (!Number.isInteger(a.size) || a.size < 0 || a.size > MAX_FILE) throw bad('Bad attachment size');
  return { name: a.name, type: a.type || 'application/octet-stream', size: a.size };
}

/**
 * uid: the signed-in sender. body: { id, subject, body, attachments: [{ keep: slot } | { name, type, size }] }.
 * fs: { db, serverTimestamp() }. Returns { edition, slots }: where to upload the new files, in order.
 */
export async function saveEdition({ uid, body: b, fs }) {
  if (!b || typeof b.id !== 'string' || !/^[A-Za-z0-9]{1,64}$/.test(b.id)) throw bad('Bad id');
  if (!isStr(b.subject, 2000) || !isStr(b.body, 300000) || !b.body.length) throw bad('Bad content');
  if (!Array.isArray(b.attachments) || b.attachments.length > MAX_FILES) throw bad('Bad attachments');
  const { db, serverTimestamp } = fs;
  const ref = db.collection('messages').doc(b.id);
  const usageRef = db.collection('usage').doc(uid);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new HttpError(404, 'not-found');
    const m = snap.data();
    if (m.senderUid !== uid) throw new HttpError(403, 'denied');
    if (m.withdrawn) throw new HttpError(409, 'withdrawn');
    const current = withSlots(m.attachments);
    let slot = Number.isInteger(m.nextSlot) ? m.nextSlot : current.length;
    const slots = []; let added = 0;
    const atts = b.attachments.map((a) => {
      if (a && a.keep !== undefined) {
        const kept = current.find((x) => x.slot === a.keep);
        if (!kept) throw bad('No such attachment');
        return kept;
      }
      const f = { ...newFile(a), slot: slot++ };
      slots.push(f.slot); added += f.size;
      return f;
    });
    if (new Set(atts.map((a) => a.slot)).size !== atts.length) throw bad('Bad attachments');
    if (slot > MAX_SLOTS) throw bad('Too many files for this message');
    const stored = Number.isInteger(m.stored) ? m.stored : (m.counted ? total(current) : 0);
    let used = null;
    if (added) {
      const u = await tx.get(usageRef);
      used = u.exists ? u.data().bytes || 0 : 0;
      if (used + added > QUOTA) throw Object.assign(new HttpError(413, 'quota'), { used, need: added, quota: QUOTA });
    }
    const next = m.edition + 1;
    const now = serverTimestamp();
    tx.update(ref, {
      subject: b.subject, body: b.body, updatedAt: now, edition: next,
      attachments: atts,
      cur: Object.fromEntries(atts.map((a) => [String(a.slot), a.size])),
      nextSlot: slot,
      stored: stored + added,
      counted: !!m.counted || added > 0,
    });
    tx.set(ref.collection('editions').doc(String(next)), { edition: next, subject: b.subject, body: b.body, attachments: atts, savedAt: now });
    if (added) tx.set(usageRef, { bytes: used + added });
    return { edition: next, slots };
  });
}
