// Tests for ecs.js (a new edition whose attachments change), against a small
// in-memory stand-in for Firestore's transactions. Run with `npm test`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { saveEdition, QUOTA } from './ecs.js';

function fakeDb(docs) {
  const data = structuredClone(docs);
  const ref = (path) => ({
    path,
    collection: (c) => ({ doc: (id) => ref(`${path}/${c}/${id}`) }),
  });
  const db = {
    data,
    collection: (c) => ({ doc: (id) => ref(`${c}/${id}`) }),
    async runTransaction(fn) {
      const writes = [];
      const tx = {
        get: async (r) => ({ exists: r.path in data, data: () => structuredClone(data[r.path]) }),
        update: (r, v) => writes.push(() => { data[r.path] = { ...data[r.path], ...v }; }),
        set: (r, v) => writes.push(() => { data[r.path] = v; }),
      };
      const out = await fn(tx);
      writes.forEach((w) => w()); // all or nothing, as in Firestore
      return out;
    },
  };
  return db;
}
const fs = (db) => ({ db, serverTimestamp: () => 'NOW' });
const msg = (over = {}) => ({
  senderUid: 'alice', withdrawn: false, edition: 1, subject: 's', body: 'b',
  attachments: [{ name: 'a', type: 't', size: 100 }, { name: 'b', type: 't', size: 200 }], counted: true, ...over,
});
const req = (attachments, over = {}) => ({ id: 'm1', subject: 'S2', body: 'B2', attachments, ...over });

test('keeps one file, drops one, adds one: new slots after the old ones', async () => {
  const db = fakeDb({ 'messages/m1': msg(), 'usage/alice': { bytes: 300 } });
  const r = await saveEdition({ uid: 'alice', body: req([{ keep: 1 }, { name: 'c', type: 't', size: 50 }]), fs: fs(db) });
  assert.deepEqual(r, { edition: 2, slots: [2] });
  const m = db.data['messages/m1'];
  assert.deepEqual(m.attachments, [{ name: 'b', type: 't', size: 200, slot: 1 }, { name: 'c', type: 't', size: 50, slot: 2 }]);
  assert.deepEqual(m.cur, { 1: 200, 2: 50 });
  assert.equal(m.nextSlot, 3);
  assert.equal(m.stored, 350); // the dropped file stays stored, for the sender's record
  assert.equal(m.edition, 2);
  assert.equal(db.data['usage/alice'].bytes, 350);
  assert.deepEqual(db.data['messages/m1/editions/2'].attachments, m.attachments);
});

test('a second change counts from the stored total, not the current files', async () => {
  const db = fakeDb({ 'messages/m1': msg({ attachments: [{ name: 'c', type: 't', size: 50, slot: 2 }], nextSlot: 3, stored: 350, edition: 2 }), 'usage/alice': { bytes: 350 } });
  const r = await saveEdition({ uid: 'alice', body: req([{ name: 'd', type: 't', size: 10 }]), fs: fs(db) });
  assert.deepEqual(r.slots, [3]);
  assert.equal(db.data['messages/m1'].stored, 360);
  assert.equal(db.data['usage/alice'].bytes, 360);
});

test('removing every file leaves the allowance alone', async () => {
  const db = fakeDb({ 'messages/m1': msg(), 'usage/alice': { bytes: 300 } });
  await saveEdition({ uid: 'alice', body: req([]), fs: fs(db) });
  assert.deepEqual(db.data['messages/m1'].attachments, []);
  assert.deepEqual(db.data['messages/m1'].cur, {});
  assert.equal(db.data['messages/m1'].stored, 300);
  assert.equal(db.data['usage/alice'].bytes, 300);
});

test('files added to a message that had none: counted from then on', async () => {
  const db = fakeDb({ 'messages/m1': msg({ attachments: undefined, counted: undefined }) });
  const r = await saveEdition({ uid: 'alice', body: req([{ name: 'x', type: 't', size: 5 }]), fs: fs(db) });
  assert.deepEqual(r.slots, [0]);
  assert.equal(db.data['messages/m1'].counted, true);
  assert.equal(db.data['messages/m1'].stored, 5);
  assert.equal(db.data['usage/alice'].bytes, 5);
});

test('refused: someone else, withdrawn, a file not in the edition, over the allowance', async () => {
  const db = fakeDb({ 'messages/m1': msg(), 'usage/alice': { bytes: QUOTA - 10 } });
  await assert.rejects(saveEdition({ uid: 'bob', body: req([]), fs: fs(db) }), { code: 'denied' });
  await assert.rejects(saveEdition({ uid: 'alice', body: req([{ keep: 7 }]), fs: fs(db) }), { status: 400 });
  await assert.rejects(saveEdition({ uid: 'alice', body: req([{ keep: 0 }, { keep: 0 }]), fs: fs(db) }), { status: 400 });
  await assert.rejects(saveEdition({ uid: 'alice', body: req([{ name: 'big', type: 't', size: 11 }]), fs: fs(db) }), { code: 'quota', used: QUOTA - 10, need: 11 });
  await assert.rejects(saveEdition({ uid: 'alice', body: req([{ name: 'big', type: 't', size: 26 * 1024 * 1024 }]), fs: fs(db) }), { status: 400 });
  assert.equal(db.data['messages/m1'].edition, 1); // nothing written
  const w = fakeDb({ 'messages/m1': msg({ withdrawn: true }) });
  await assert.rejects(saveEdition({ uid: 'alice', body: req([]), fs: fs(w) }), { code: 'withdrawn' });
  await assert.rejects(saveEdition({ uid: 'alice', body: req([], { id: '../x' }), fs: fs(w) }), { status: 400 });
});
