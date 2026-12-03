// Subjects offered in the composer's Subject box: those of recent drafts and
// sent mail, newest first. The browser's own memory of the box only learns a
// subject when a form is submitted, which a draft never is, so it offered old
// subjects and missed the ones in use.
import * as gmail from '@gmail';
import { headerMap } from '../gmail/mime.js';

const MAX = 20;
const FRESH_MS = 2 * 60 * 1000;
let cache = { at: 0, list: [] };
let pending = null;

// Replies and forwards take their subject from the message they answer.
const REPLY = /^\s*(re|fwd?|tr|aw|wg|rif|r)\s*:/i;

function add(list, subject) {
  const s = (subject || '').trim();
  if (!s || REPLY.test(s)) return list;
  return [s, ...list.filter((x) => x !== s)].slice(0, MAX);
}

/** Recent subjects, fetched at most every two minutes. */
export async function recentSubjects() {
  if (Date.now() - cache.at < FRESH_MS) return cache.list;
  pending ||= (async () => {
    const found = []; // [date, subject]
    const drafts = await gmail.listDrafts({ max: 25 }).catch(() => ({ drafts: [] }));
    const dm = await gmail.getDraftsMeta(drafts.drafts.map((d) => d.id)).catch(() => []);
    for (const d of dm) {
      found.push([Number(d.message?.internalDate || 0), headerMap(d.message?.payload?.headers).subject]);
    }
    const sent = await gmail.listThreads({ labelId: 'SENT', max: 25 }).catch(() => ({ ids: [] }));
    const tm = await gmail.getThreadsMeta(sent.ids || []).catch(() => []);
    for (const t of tm) {
      const m = (t.messages || [])[0];
      if (m) found.push([Number(m.internalDate || 0), headerMap(m.payload?.headers).subject]);
    }
    found.sort((a, b) => a[0] - b[0]);
    let list = [];
    for (const [, s] of found) list = add(list, s);
    // subjects saved in this session that Gmail hasn't listed yet stay in front
    for (const s of [...cache.list].reverse()) if (!list.includes(s)) list = add(list, s);
    cache = { at: Date.now(), list };
    return list;
  })().finally(() => { pending = null; });
  return pending;
}

/** A subject just saved or sent: offered first from now on. */
export function rememberSubject(subject) {
  cache = { ...cache, list: add(cache.list, subject) };
}
