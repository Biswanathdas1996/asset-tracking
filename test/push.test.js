import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';

// Keep subscriptions in a throwaway folder and keep every upstream call offline.
const dir = await mkdtemp(path.join(os.tmpdir(), 'push-test-'));
process.env.DATA_DIR = dir;
delete process.env.VAPID_PUBLIC_KEY;
delete process.env.VAPID_PRIVATE_KEY;
const { createApp } = await import('../src/app.js');
const push = await import('../src/services/push.js');

const realFetch = globalThis.fetch;
before(() => { globalThis.fetch = async () => new Response('', { status: 404 }); });
after(async () => {
  globalThis.fetch = realFetch;
  await new Promise((r) => setTimeout(r, 50)); // let background saves finish
  await rm(dir, { recursive: true, force: true });
});

const app = createApp();
const subscription = {
  endpoint: 'https://fcm.googleapis.com/fcm/send/abc123',
  keys: { p256dh: 'BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM', auth: 'tBHItJI5svbpez7KI4CCXg' },
};
const holdings = [{ key: 'RELIANCE.NS', assetType: 'stock', symbol: 'RELIANCE.NS', name: 'Reliance Industries' }];

test('GET /api/push/key returns a VAPID public key and keeps it stable', async () => {
  const a = await request(app).get('/api/push/key').expect(200);
  assert.match(a.body.publicKey, /^[\w-]{80,}$/);
  const b = await request(app).get('/api/push/key').expect(200);
  assert.equal(a.body.publicKey, b.body.publicKey);
});

test('subscribe validates the subscription and holdings', async () => {
  await request(app).post('/api/push/subscribe').send({ subscription: { endpoint: 'http://insecure' }, holdings }).expect(400);
  await request(app).post('/api/push/subscribe').send({ subscription, holdings: [] }).expect(400);
  await request(app).post('/api/push/subscribe').send({ subscription, holdings: [{ key: 'x', assetType: 'bond' }] }).expect(400);
});

test('subscribe stores names/symbols only, and unsubscribe removes it', async () => {
  await request(app).post('/api/push/subscribe')
    .send({ subscription, holdings: [{ ...holdings[0], quantity: 50, currentValue: 75000, dayChangePercent: 1.2 }], seen: ['aaaaaaaaaaaa', 'not-an-id'] })
    .expect(200);
  await new Promise((r) => setTimeout(r, 50));
  const saved = JSON.parse(await readFile(path.join(dir, 'push.json'), 'utf8'));
  const sub = saved.subs[push.subId(subscription.endpoint)];
  assert.deepEqual(sub.holdings, [{ key: 'RELIANCE.NS', assetType: 'stock', symbol: 'RELIANCE.NS', name: 'Reliance Industries', dayChangePercent: null }]);
  assert.ok(sub.seen.includes('aaaaaaaaaaaa'));
  assert.ok(!sub.seen.includes('not-an-id'));
  assert.equal(sub.primed, true);

  const r = await request(app).post('/api/push/unsubscribe').send({ endpoint: subscription.endpoint }).expect(200);
  assert.equal(r.body.ok, true);
  await request(app).post('/api/push/test').send({ endpoint: subscription.endpoint }).expect(404);
});

test('newHighImpact keeps only unseen, recent, high-severity flagged stories', () => {
  const now = Date.parse('2026-11-26T12:00:00Z');
  const items = [
    { id: 'a', flagged: true, severity: 'high', publishedAt: '2026-11-26T08:00:00Z' },
    { id: 'b', flagged: true, severity: 'medium', publishedAt: '2026-11-26T08:00:00Z' },
    { id: 'c', flagged: true, severity: 'high', publishedAt: '2026-11-20T08:00:00Z' },
    { id: 'd', flagged: true, severity: 'high', publishedAt: '2026-11-26T09:00:00Z' },
    { id: 'e', flagged: false, severity: 'high', publishedAt: '2026-11-26T09:00:00Z' },
  ];
  assert.deepEqual(push.newHighImpact(items, ['d'], now).map((i) => i.id), ['a']);
});

test('buildPayload names the holding for one story and counts a batch', () => {
  const one = push.buildPayload([{ id: 'a', holding: 'RELIANCE.NS', impact: 'bearish', title: 'Reliance Q2 profit falls 12%', why: 'Earnings miss.', url: 'https://x/1' }], holdings);
  assert.equal(one.title, 'RELIANCE · Bearish · High impact');
  assert.equal(one.link, 'https://x/1');
  assert.match(one.body, /profit falls 12%/);
  const many = push.buildPayload([
    { id: 'a', holding: 'RELIANCE.NS', impact: 'bullish', title: 'One' },
    { id: 'b', holding: 'market', impact: 'mixed', title: 'Two' },
  ], holdings);
  assert.equal(many.title, '2 new high-impact stories');
  assert.equal(many.body, 'RELIANCE: One\nMarket: Two');
});
