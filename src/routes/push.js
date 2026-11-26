import { Router } from 'express';
import { parseHoldings } from './news.js';
import { asyncRoute, BadRequest } from './util.js';
import { cleanSubscription, publicKey, sendTest, subscribe, unsubscribe } from '../services/push.js';

const r = Router();

/** GET /api/push/key: the VAPID public key the browser subscribes with. */
r.get('/push/key', asyncRoute(async (req, res) => {
  res.json({ publicKey: await publicKey() });
}));

/**
 * POST /api/push/subscribe  { subscription, holdings: [{ key, assetType, symbol, name }], seen?: [storyId] }
 * Stores the subscription with holding names/symbols only (no quantities or amounts).
 */
r.post('/push/subscribe', asyncRoute(async (req, res) => {
  const sub = cleanSubscription(req.body?.subscription);
  if (!sub) throw new BadRequest('A valid push subscription is required');
  const holdings = parseHoldings(req.body?.holdings).map((h) => ({ ...h, dayChangePercent: null }));
  const seen = Array.isArray(req.body?.seen) ? req.body.seen.slice(-800) : [];
  await subscribe(sub, holdings, seen);
  res.json({ ok: true });
}));

r.post('/push/unsubscribe', asyncRoute(async (req, res) => {
  const endpoint = String(req.body?.endpoint || '');
  if (!endpoint) throw new BadRequest('endpoint is required');
  res.json({ ok: await unsubscribe(endpoint) });
}));

r.post('/push/test', asyncRoute(async (req, res) => {
  const endpoint = String(req.body?.endpoint || '');
  if (!endpoint) throw new BadRequest('endpoint is required');
  if (!(await sendTest(endpoint))) {
    const err = new Error('This browser is not subscribed');
    err.status = 404;
    throw err;
  }
  res.json({ ok: true });
}));

export default r;
