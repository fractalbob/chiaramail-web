// Cloud Functions for the ChiaraMail Gmail web app: "Keep me signed in" (keep.js).
// Served on the app's own address through Hosting rewrites (firebase.json):
//   POST /api/gmail/keep    the one-time code → kept refresh token, access token
//   POST /api/gmail/token   a fresh access token (signed in to ChiaraMail)
//   POST /api/gmail/forget  sign out: the refresh token is revoked and deleted
// and ECS messages (ecs.js):
//   POST /api/ecs/edition   a new edition whose attachments change
import { onRequest } from 'firebase-functions/v2/https';
import { defineSecret, defineString } from 'firebase-functions/params';
import { initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import { OAuth2Client } from 'google-auth-library';
import * as keepLib from './keep.js';
import * as ecsLib from './ecs.js';

initializeApp();
const CLIENT_ID = defineString('GOOGLE_CLIENT_ID');
const CLIENT_SECRET = defineSecret('GOOGLE_CLIENT_SECRET');
const KEEP_KEY = defineSecret('KEEP_KEY');

// Refresh tokens, encrypted, one per Google account. Firestore rules deny every
// client access to this collection; only these functions can read it.
const col = () => getFirestore().collection('gmailKeep');
const store = {
  get: async (sub) => { const s = await col().doc(sub).get(); return s.exists ? s.data() : null; },
  set: (sub, data) => col().doc(sub).set(data),
  delete: (sub) => col().doc(sub).delete(),
};
const google = new OAuth2Client();
const verifyGoogleIdToken = async (idToken, audience) => (await google.verifyIdToken({ idToken, audience })).getPayload();
const verifyIdToken = (t) => getAuth().verifyIdToken(t, true);

const handler = (fn) => onRequest(
  { region: 'us-central1', invoker: 'public', secrets: [CLIENT_SECRET, KEEP_KEY], maxInstances: 10, memory: '256MiB' },
  async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const cfg = { clientId: CLIENT_ID.value(), clientSecret: CLIENT_SECRET.value(), key: KEEP_KEY.value() };
      res.json(await fn({ req, cfg, store, fetchFn: fetch, verifyGoogleIdToken, verifyIdToken }));
    } catch (e) {
      const status = e instanceof keepLib.HttpError ? e.status : 500;
      if (status === 500) console.error(e); // never logs tokens: they are not in the error
      res.status(status).json({ error: e.code || 'error' });
    }
  },
);

export const gmailKeep = handler(keepLib.keep);
export const gmailToken = handler(keepLib.token);
export const gmailForget = handler(keepLib.forget);

// A new edition of an ECS message with a changed list of files. The caller is
// the sender, signed in to ChiaraMail (their Firebase ID token).
export const ecsEdition = onRequest(
  { region: 'us-central1', invoker: 'public', maxInstances: 10, memory: '256MiB' },
  async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      if (req.method !== 'POST') throw new keepLib.HttpError(405, 'method');
      const origin = req.get('origin') || '';
      if (origin && !keepLib.ORIGINS.has(origin) && !(globalThis.process?.env.FUNCTIONS_EMULATOR && /^http:\/\/localhost:\d+$/.test(origin))) {
        throw new keepLib.HttpError(403, 'origin');
      }
      const m = /^Bearer (.+)$/.exec(req.get('authorization') || '');
      if (!m) throw new keepLib.HttpError(401, 'unauthenticated');
      let user;
      try { user = await getAuth().verifyIdToken(m[1], true); } catch { throw new keepLib.HttpError(401, 'unauthenticated'); }
      const fs = { db: getFirestore(), serverTimestamp: () => FieldValue.serverTimestamp() };
      res.json(await ecsLib.saveEdition({ uid: user.uid, body: req.body, fs }));
    } catch (e) {
      const status = e instanceof keepLib.HttpError ? e.status : 500;
      if (status === 500) console.error(e);
      res.status(status).json({ error: e.code || 'error', ...(e.code === 'quota' ? { used: e.used, need: e.need, quota: e.quota } : {}) });
    }
  },
);
