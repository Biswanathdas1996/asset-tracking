import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import webpush from 'web-push';
import { config } from '../config.js';
import { newsBrief } from './newsAgent.js';

/**
 * Web Push alerts for new high-impact stories.
 *
 * A browser that opts in sends its push subscription plus the names/symbols of its holdings (never
 * quantities or amounts). Every PUSH_CHECK_MINUTES the server rebuilds the news brief for each
 * subscriber (the brief is cached per set of holdings, so the AI runs once per portfolio) and pushes
 * any high-severity story that subscriber has not seen yet.
 *
 * Subscriptions are kept in DATA_DIR/push.json. On hosts with an ephemeral disk the file can vanish on
 * redeploy; the app re-registers every time it is opened, so alerts resume after the next visit.
 */
const MAX_SUBS = 200;
const MAX_SEEN = 800;
const FRESH_MS = 36 * 3600 * 1000; // only alert on stories published in the last 36 hours

let store = null; // { vapid: { publicKey, privateKey }, subs: { [id]: Sub } }
let saving = Promise.resolve();
let checking = false;
let timer = null;

const file = () => path.resolve(config.dataDir, 'push.json');
export const subId = (endpoint) => createHash('sha256').update(String(endpoint)).digest('hex').slice(0, 24);

async function load() {
  if (store) return store;
  let saved = null;
  try { saved = JSON.parse(await readFile(file(), 'utf8')); } catch { /* first run */ }
  store = { vapid: saved?.vapid || null, subs: saved?.subs && typeof saved.subs === 'object' ? saved.subs : {} };
  if (config.vapidPublicKey && config.vapidPrivateKey) {
    store.vapid = { publicKey: config.vapidPublicKey, privateKey: config.vapidPrivateKey };
  } else if (!store.vapid?.publicKey || !store.vapid?.privateKey) {
    store.vapid = webpush.generateVAPIDKeys();
    await save();
  }
  return store;
}

function save() {
  saving = saving.then(async () => {
    const f = file();
    await mkdir(path.dirname(f), { recursive: true });
    const tmp = `${f}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(store));
    await rename(tmp, f);
  }).catch((err) => console.error(`Could not save push subscriptions: ${err.message}`));
  return saving;
}

async function send(sub, payload) {
  const s = await load();
  return webpush.sendNotification(sub.subscription, JSON.stringify(payload), {
    vapidDetails: { subject: config.vapidSubject, publicKey: s.vapid.publicKey, privateKey: s.vapid.privateKey },
    TTL: 12 * 3600,
    urgency: 'high',
    timeout: 15000,
  });
}

export async function publicKey() {
  return (await load()).vapid.publicKey;
}

/** Validate a PushSubscription JSON from the browser. Returns null when it is malformed. */
export function cleanSubscription(s) {
  const endpoint = String(s?.endpoint || '');
  let url;
  try { url = new URL(endpoint); } catch { return null; }
  if (url.protocol !== 'https:' || endpoint.length > 1000) return null;
  const p256dh = String(s?.keys?.p256dh || ''), auth = String(s?.keys?.auth || '');
  if (!/^[\w-]{20,200}={0,2}$/.test(p256dh) || !/^[\w-]{8,100}={0,2}$/.test(auth)) return null;
  return { endpoint, keys: { p256dh, auth } };
}

/** Add or update a subscriber. `seen` = story ids the app has already shown, so they are not pushed again. */
export async function subscribe(subscription, holdings, seen = []) {
  const s = await load();
  const id = subId(subscription.endpoint);
  const prev = s.subs[id];
  if (!prev && Object.keys(s.subs).length >= MAX_SUBS) {
    const err = new Error('Too many push subscriptions on this server');
    err.status = 503;
    throw err;
  }
  const ids = [...(prev?.seen || []), ...seen.map(String).filter((x) => /^[a-f0-9]{12}$/.test(x))];
  s.subs[id] = {
    subscription,
    holdings,
    seen: [...new Set(ids)].slice(-MAX_SEEN),
    // A brand-new subscriber with no history: the first scan only records what exists today.
    primed: prev?.primed || seen.length > 0,
    createdAt: prev?.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  await save();
  checkOne(id).catch(() => {}); // prime / catch up in the background
  return id;
}

export async function unsubscribe(endpoint) {
  const s = await load();
  const id = subId(endpoint);
  if (!s.subs[id]) return false;
  delete s.subs[id];
  await save();
  return true;
}

export async function sendTest(endpoint) {
  const s = await load();
  const sub = s.subs[subId(endpoint)];
  if (!sub) return false;
  await deliver(subId(endpoint), sub, {
    title: 'Push alerts are on',
    body: 'You will be notified here when a high-impact story breaks for one of your holdings.',
    tag: 'push-test',
    url: '/#news',
  });
  return true;
}

/** Build the notification for a list of new high-impact stories. Exported for tests. */
export function buildPayload(hot, holdings) {
  const label = new Map(holdings.map((h) => [h.key, h.assetType === 'gold' ? 'Gold' : (h.symbol || h.name).replace(/\.(NS|BO)$/i, '')]));
  label.set('market', 'Market');
  const word = { bullish: 'Bullish', bearish: 'Bearish', mixed: 'Watch' };
  if (hot.length === 1) {
    const i = hot[0];
    return {
      title: `${label.get(i.holding) || 'Your holdings'} · ${word[i.impact] || 'Watch'} · High impact`,
      body: i.why ? `${i.title}\n${i.why}` : i.title,
      tag: `news-${i.id}`,
      url: '/#news',
      link: i.url,
    };
  }
  return {
    title: `${hot.length} new high-impact stories`,
    body: hot.slice(0, 4).map((i) => `${label.get(i.holding) || '•'}: ${i.title}`).join('\n'),
    tag: `news-batch-${hot.map((i) => i.id).join('').slice(0, 24)}`,
    url: '/#news',
  };
}

/** New high-severity, recently published stories this subscriber has not seen. Exported for tests. */
export function newHighImpact(items, seen, now = Date.now()) {
  const known = new Set(seen);
  return items.filter((i) => i.flagged && i.severity === 'high' && !known.has(i.id)
    && (!i.publishedAt || now - Date.parse(i.publishedAt) <= FRESH_MS));
}

async function deliver(id, sub, payload) {
  try {
    await send(sub, payload);
  } catch (err) {
    // 404 / 410: the browser dropped the subscription (user revoked permission, uninstalled, ...).
    if (err.statusCode === 404 || err.statusCode === 410) {
      delete store.subs[id];
      await save();
      return;
    }
    throw err;
  }
}

async function checkOne(id) {
  const s = await load();
  const sub = s.subs[id];
  if (!sub?.holdings?.length) return;
  const brief = await newsBrief(sub.holdings);
  if (s.subs[id] !== sub) return; // removed or replaced meanwhile
  const hot = sub.primed ? newHighImpact(brief.items, sub.seen) : [];
  sub.seen = [...new Set([...sub.seen, ...brief.items.filter((i) => i.flagged).map((i) => i.id)])].slice(-MAX_SEEN);
  sub.primed = true;
  await save();
  if (hot.length) await deliver(id, sub, buildPayload(hot, sub.holdings));
}

export async function checkAll() {
  if (checking) return;
  checking = true;
  try {
    const s = await load();
    for (const id of Object.keys(s.subs)) {
      try { await checkOne(id); } catch (err) { console.error(`Push check failed: ${err.message}`); }
    }
  } finally {
    checking = false;
  }
}

/** Start the background watcher (called from server.js, not from tests). */
export function startPushWatcher() {
  if (timer) return;
  load().catch((err) => console.error(`Push setup failed: ${err.message}`));
  setTimeout(() => checkAll().catch(() => {}), 60000).unref();
  timer = setInterval(() => checkAll().catch(() => {}), config.pushCheckMinutes * 60000);
  timer.unref();
}

export function _reset() {
  store = null;
}
