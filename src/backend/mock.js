// Stand-in backend for local testing without Firebase (npm run dev:mock).
// Data lives in this browser's localStorage and the permission checks mirror
// firestore.rules, so the screens behave as they will in production.
export const mode = 'mock';
export const ecsReady = true;
export const ecsPending = false;

const DB_KEY = 'chiaramail.mock.db';
const USER_KEY = 'chiaramail.mock.user';
const listeners = new Set();

const load = () => {
  try { return JSON.parse(localStorage.getItem(DB_KEY)) || { messages: {} }; } catch { return { messages: {} }; }
};
const save = (db) => {
  localStorage.setItem(DB_KEY, JSON.stringify(db));
  queueMicrotask(() => listeners.forEach((fn) => fn()));
};
window.addEventListener('storage', (e) => {
  if (e.key === DB_KEY) listeners.forEach((fn) => fn());
  if (e.key === USER_KEY) userListeners.forEach((fn) => fn(currentUser()));
});
const subscribe = (fn) => { listeners.add(fn); fn(); return () => listeners.delete(fn); };
const denied = () => Object.assign(new Error('Missing or insufficient permissions.'), { code: 'permission-denied' });
const later = (v) => new Promise((r) => setTimeout(() => r(v), 120));

// ---- auth ---------------------------------------------------------------
const userListeners = new Set();
const currentUser = () => { try { return JSON.parse(localStorage.getItem(USER_KEY)); } catch { return null; } };
const setUser = (u) => {
  if (u) localStorage.setItem(USER_KEY, JSON.stringify(u)); else localStorage.removeItem(USER_KEY);
  userListeners.forEach((fn) => fn(u));
};
const uidFor = (email) => 'uid-' + email.replace(/[^a-z0-9]/g, '-');

export function onUserChanged(cb) {
  userListeners.add(cb);
  setTimeout(() => cb(currentUser()), 0);
  return () => userListeners.delete(cb);
}
// Test mode: the "token" is simply the address.
export async function signInWithGoogleAccessToken(email) {
  const u = { uid: uidFor(email.toLowerCase()), email: email.toLowerCase(), name: '', verified: true };
  setUser(u);
  return u;
}
export const currentMockUser = () => currentUser();
export async function signInWithGoogle() {
  const email = window.prompt('Test mode — which Google address?');
  if (email) setUser({ uid: uidFor(email.toLowerCase()), email: email.toLowerCase(), name: '', verified: true });
}
// In test mode the "link" signs you in straight away.
export async function sendSignInLink(email) {
  await later();
  setUser({ uid: uidFor(email.toLowerCase()), email: email.toLowerCase(), name: '', verified: true });
}
export const isPendingEmailLink = () => false;
export async function completeEmailLink() { return { needsEmail: false }; }
export async function signOut() { setUser(null); }

// ---- rules (mirrors firestore.rules) --------------------------------------
const me = () => currentUser();
const isSender = (m) => !!me() && m.senderUid === me().uid;
const isRecipient = (m) => !!me() && me().verified && m.recipients.includes(me().email);
const canRead = (m) => isSender(m) || isRecipient(m);

const out = (id, m) => {
  const { editions: _e, reads: _r, ...rest } = m;
  return { id, ...rest, createdAt: new Date(m.createdAt), updatedAt: new Date(m.updatedAt) };
};
const byUpdated = (a, b) => b.updatedAt - a.updatedAt;

export function watchSent(uid, cb, onErr) {
  return subscribe(() => {
    if (!me() || me().uid !== uid) return onErr?.(denied());
    const all = load().messages;
    cb(Object.entries(all).filter(([, m]) => m.senderUid === uid).map(([id, m]) => out(id, m)).sort(byUpdated));
  });
}
export function watchReceived(email, cb, onErr) {
  return subscribe(() => {
    if (!me() || me().email !== email) return onErr?.(denied());
    const all = load().messages;
    cb(Object.entries(all).filter(([, m]) => m.recipients.includes(email)).map(([id, m]) => out(id, m)).sort(byUpdated));
  });
}
export function watchMessage(id, cb, onErr) {
  return subscribe(() => {
    const m = load().messages[id];
    if (!m) return cb(null);
    if (!canRead(m)) return onErr?.(denied());
    cb(out(id, m));
  });
}
// Attachment allowance, as in firestore.rules (tests may lower it).
/** Attachments can change with a new edition, as in the Firebase version. */
export const editAttachments = true;
export const QUOTA = 1024 * 1024 * 1024;
export const MAX_FILE = 25 * 1024 * 1024;
const quota = () => Number(localStorage.getItem('chiaramail.mock.quota')) || QUOTA;
const filesTotal = (atts) => (atts || []).reduce((n, a) => n + (a.size || 0), 0);
export class QuotaError extends Error {
  constructor(used, need) { super('quota'); this.code = 'quota'; this.used = used; this.need = need; this.quota = quota(); }
}
export async function getPrefs(uid) { return later((load().prefs || {})[uid] || null); }
export async function savePrefs(uid, prefs) {
  if (uid !== currentUser()?.uid) throw denied();
  const db = load(); db.prefs = { ...(db.prefs || {}), [uid]: { ...((db.prefs || {})[uid] || {}), ...prefs } }; save(db);
}
export async function getUsage(uid) { return { used: (load().usage || {})[uid] || 0, quota: quota() }; }
export async function createMessage(user, { recipients, subject, body, allowForward = false, attachments = [], enc = 0 }) {
  await later();
  if (!me() || !me().verified || me().uid !== user.uid) throw denied();
  const db = load();
  const id = Math.random().toString(36).slice(2, 12) + Date.now().toString(36);
  const now = Date.now();
  db.messages[id] = {
    senderUid: user.uid, senderEmail: user.email, senderName: user.name || '',
    recipients, subject, body, createdAt: now, updatedAt: now, edition: 1, withdrawn: false, allowForward: !!allowForward,
    editions: { 1: { edition: 1, subject, body, savedAt: now } }, reads: {},
  };
  if (enc) db.messages[id].enc = 1;
  if (attachments.length) {
    db.messages[id].attachments = attachments.map((f) => ({ name: f.name, type: f.type || 'application/octet-stream', size: f.size }));
    db.messages[id].editions[1].attachments = db.messages[id].attachments;
    db.usage ||= {};
    const used = db.usage[user.uid] || 0;
    const need = filesTotal(db.messages[id].attachments);
    if (used + need > quota()) throw new QuotaError(used, need);
    db.usage[user.uid] = used + need;
    db.messages[id].counted = true;
  }
  save(db);
  return id;
}
// Stand-in for Firebase Storage: ecs/{id}/{i} kept as base64 in localStorage.
const FILES_KEY = 'chiaramail.mock.files';
const loadFiles = () => { try { return JSON.parse(localStorage.getItem(FILES_KEY)) || {}; } catch { return {}; } };
const saveFiles = (f) => localStorage.setItem(FILES_KEY, JSON.stringify(f));
const toB64 = (bytes) => { let s = ''; bytes.forEach((b) => { s += String.fromCharCode(b); }); return btoa(s); };
// A file's slot (its name in storage); before any change of files, its position.
const withSlots = (atts) => (atts || []).map((a, i) => ({ ...a, slot: Number.isInteger(a.slot) ? a.slot : i }));
export async function uploadAttachments(id, files, onProgress, slots) {
  await later();
  const m = load().messages[id];
  if (!m || !isSender(m) || m.withdrawn) throw denied();
  const all = loadFiles();
  for (const [i, f] of files.entries()) {
    const slot = slots?.[i] ?? i;
    const bytes = f.bytes instanceof Uint8Array ? f.bytes : new Uint8Array(await f.bytes.arrayBuffer());
    const meta = withSlots(m.attachments).find((a) => a.slot === slot);
    if (bytes.length > MAX_FILE + 1024 || !meta || bytes.length > meta.size + 1024) throw denied();
    all[`${id}/${slot}`] = { type: f.type, data: toB64(bytes) };
  }
  saveFiles(all);
  onProgress?.(1);
}
export async function getAttachment(id, i) {
  await later();
  const m = load().messages[id];
  if (!m || !canRead(m) || m.withdrawn) throw denied();
  // recipients: only the files of the current edition
  if (!isSender(m) && !withSlots(m.attachments).some((a) => a.slot === i)) throw denied();
  const f = loadFiles()[`${id}/${i}`];
  if (!f) throw Object.assign(new Error('File not found.'), { code: 'storage/object-not-found' });
  return new Blob([Uint8Array.from(atob(f.data), (c) => c.charCodeAt(0))], { type: f.type });
}
const removeFiles = (id) => {
  const all = loadFiles();
  Object.keys(all).filter((k) => k.startsWith(`${id}/`)).forEach((k) => delete all[k]);
  saveFiles(all);
};

// As functions/ecs.js: with `attachments` ({ keep: slot } | { name, type, size })
// the files change too; returns { edition, slots } for the new files.
export async function saveEdition(id, current, { subject, body, attachments }) {
  await later();
  const db = load(); const m = db.messages[id];
  if (!m || !isSender(m) || m.withdrawn) throw denied();
  const next = m.edition + 1; const now = Date.now();
  const cur = withSlots(m.attachments);
  const list = attachments || (cur.length ? cur.map((a) => ({ keep: a.slot })) : null);
  if (!list) {
    Object.assign(m, { subject, body, updatedAt: now, edition: next });
    m.editions[next] = { edition: next, subject, body, savedAt: now };
    save(db);
    return next;
  }
  let slot = Number.isInteger(m.nextSlot) ? m.nextSlot : cur.length;
  const slots = []; let added = 0;
  const atts = list.map((a) => {
    if (a.keep !== undefined) {
      const kept = cur.find((x) => x.slot === a.keep);
      if (!kept) throw new Error('No such attachment');
      return kept;
    }
    const f = { name: a.name, type: a.type || 'application/octet-stream', size: a.size, slot: slot++ };
    slots.push(f.slot); added += f.size;
    return f;
  });
  db.usage ||= {};
  const used = db.usage[m.senderUid] || 0;
  if (added && used + added > quota()) throw new QuotaError(used, added);
  const stored = Number.isInteger(m.stored) ? m.stored : (m.counted ? filesTotal(cur) : 0);
  db.usage[m.senderUid] = used + added;
  Object.assign(m, { subject, body, updatedAt: now, edition: next, attachments: atts, nextSlot: slot, stored: stored + added, counted: !!m.counted || added > 0 });
  m.editions[next] = { edition: next, subject, body, attachments: atts, savedAt: now };
  save(db);
  return { edition: next, slots };
}
export async function setAllowForward(id, allow) {
  await later();
  const db = load(); const m = db.messages[id];
  if (!m || !isSender(m) || m.withdrawn) throw denied();
  m.allowForward = !!allow;
  save(db);
}
const free = (db, m) => {
  if (!m.counted || m.withdrawn) return;
  db.usage ||= {};
  db.usage[m.senderUid] = Math.max(0, (db.usage[m.senderUid] || 0) - (Number.isInteger(m.stored) ? m.stored : filesTotal(m.attachments)));
};
export async function withdraw(id) {
  await later();
  const db = load(); const m = db.messages[id];
  if (!m || !isSender(m) || m.withdrawn) throw denied();
  free(db, m);
  Object.assign(m, { withdrawn: true, body: '', updatedAt: Date.now() });
  save(db);
  removeFiles(id);
}
export async function deleteMessage(id) {
  await later();
  const db = load(); const m = db.messages[id];
  if (!m || !isSender(m)) throw denied();
  free(db, m);
  delete db.messages[id];
  save(db);
  removeFiles(id);
}
export async function listEditions(id) {
  await later();
  const m = load().messages[id];
  if (!m || !isSender(m)) throw denied();
  return Object.values(m.editions).sort((a, b) => b.edition - a.edition)
    .map((e) => ({ ...e, savedAt: new Date(e.savedAt) }));
}
export async function getMyReceipt(id, email) {
  const m = load().messages[id];
  if (!m || !me() || me().email !== email) throw denied();
  const r = m.reads[email];
  return r ? { editionSeen: r.editionSeen, lastReadAt: new Date(r.lastReadAt) } : null;
}
export async function markRead(id, email, edition) {
  const db = load(); const m = db.messages[id];
  if (!m || !isRecipient(m) || me().email !== email) throw denied();
  m.reads[email] = { editionSeen: edition, lastReadAt: Date.now() };
  save(db);
}
export function watchReads(id, cb, onErr) {
  return subscribe(() => {
    const m = load().messages[id];
    if (!m) return;
    if (!isSender(m)) return onErr?.(denied());
    const o = {};
    Object.entries(m.reads).forEach(([k, r]) => { o[k] = { editionSeen: r.editionSeen, lastReadAt: new Date(r.lastReadAt) }; });
    cb(o);
  });
}

// ---- sender verification and the ECS directory ------------------------------
export async function getSender(id) {
  const m = load().messages[id];
  return m && canRead(m) ? m.senderEmail.toLowerCase() : null;
}
export async function registerEcsUser(user) {
  if (!user?.email || !user.verified) return;
  const db = load();
  db.ecsUsers = db.ecsUsers || {};
  if (!db.ecsUsers[user.email]) { db.ecsUsers[user.email] = Date.now(); save(db); }
}
export async function isEcsUser(email) {
  if (!me()) return false;
  return !!(load().ecsUsers || {})[(email || '').toLowerCase()];
}

// Sign-in by redirect is only used by the Firebase backend.
export const redirectSignInError = async () => null;
