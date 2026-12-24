// Regressions found by the pre-go-live audit (2026-12-24).
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../src/app.ts';
import { getOrderLink, openMemoryDb, upsertOrderLink } from '../src/db.ts';
import { JewelyHttpError } from '../src/jewely/client.ts';
import { Queue } from '../src/queue.ts';
import { buildServer } from '../src/server.ts';
import { saveStoredToken } from '../src/shopify/auth.ts';
import { buildPayments, handleCancelledOrder, importOrder, type ShopifyOrder } from '../src/sync/orders.ts';
import { refForLine } from '../src/sync/sku-map.ts';
import { vatFor } from '../src/sync/vat.ts';
import { testConfig } from './fixtures.ts';

const order: ShopifyOrder = { id: 1, order_number: 1, name: '#1', admin_graphql_api_id: 'g', email: 'a@b.c', currency: 'EUR', total_price: '100.00', line_items: [] };
const tx = (id: string, kind: string) => ({ id, kind, status: 'SUCCESS', gateway: 'shopify_payments', shop: { amount: '50.00', currency: 'EUR' }, presentment: { amount: '50.00', currency: 'EUR' } });

async function withServer(cfg: any, db: any, queue: Queue, fn: (base: string) => Promise<void>) {
  const s = buildServer(cfg, db, queue);
  await new Promise<void>((r) => s.listen(0, r));
  try { await fn(`http://127.0.0.1:${(s.address() as AddressInfo).port}`); } finally { s.close(); }
}

test('A: orders seen during the dry run do not count as processed after go-live', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'c-'));
  const dry = createApp({ ...testConfig(), dataDir, dryRun: true });
  upsertOrderLink(dry.db, { shopify_order_id: '1', status: 'synced', erp_payments: '[{"id":null,"cents":1}]' });
  const live = createApp({ ...testConfig(), dataDir, dryRun: false });
  assert.equal(getOrderLink(live.db, '1'), undefined);
});

test('B: a webhook whose queuing fails is accepted when Shopify sends it again', async () => {
  const cfg = testConfig(); const db = openMemoryDb(); const queue = new Queue(db);
  const real = queue.enqueue.bind(queue); let fail = true;
  queue.enqueue = (...a: Parameters<Queue['enqueue']>) => { if (fail) { fail = false; throw new Error('disk full'); } real(...a); };
  const body = JSON.stringify(order);
  const headers = { 'x-shopify-topic': 'orders/paid', 'x-shopify-event-id': 'e1', 'x-shopify-hmac-sha256': createHmac('sha256', 'shh').update(body).digest('base64') };
  await withServer(cfg, db, queue, async (base) => {
    const send = () => fetch(`${base}/webhooks/shopify`, { method: 'POST', headers, body });
    assert.equal((await send()).status, 500);
    assert.deepEqual(await (await send()).json(), { queued: true });
    assert.deepEqual(await (await send()).json(), { duplicate: true });
  });
});

test('C: the app can be reinstalled although an old token is stored', async () => {
  const cfg = testConfig(); const db = openMemoryDb();
  Object.assign(cfg.shopify, { clientId: 'cid', clientSecret: 'sec', tokenFile: join(mkdtempSync(join(tmpdir(), 't-')), 'tok.json') });
  saveStoredToken(cfg.shopify.tokenFile, { shop: cfg.shopify.shop, accessToken: 'old', scope: '', obtainedAt: '' });
  const q = new URLSearchParams({ shop: cfg.shopify.shop, timestamp: String(Math.floor(Date.now() / 1000)) });
  q.set('hmac', createHmac('sha256', 'sec').update([...q].sort().map(([k, v]) => `${k}=${v}`).join('&')).digest('hex'));
  await withServer(cfg, db, new Queue(db), async (base) => {
    assert.equal((await fetch(`${base}/?${q}`, { redirect: 'manual' })).status, 302);
  });
});

test('D: a payment captured after authorization is recorded', () => {
  const { bodies } = buildPayments(order, [tx('1', 'AUTHORIZATION'), tx('2', 'CAPTURE')], { type: 'contact', id: 1 }, testConfig());
  assert.deepEqual(bodies.map((b) => b.payment.ref), ['shopify_tx_2']);
});

test('F: a payment already recorded is not sent again when the next one fails', async () => {
  const db = openMemoryDb(); const refs: string[] = []; let fail = true;
  const jewely = {
    findCustomerByEmail: async () => ({ type: 'contact', id: 9 }), notify: async () => null,
    createPayment: async (b: any) => { if (b.ref === 'shopify_tx_2' && fail) { fail = false; throw new Error('timeout'); } refs.push(b.ref); return { data: { id: refs.length } }; },
  };
  const deps: any = { cfg: testConfig(), db, jewely, queue: new Queue(db), shopify: { orderTransactions: async () => [tx('1', 'SALE'), tx('2', 'SALE')], addOrderTags: async () => {} } };
  await assert.rejects(importOrder(deps, order));
  await importOrder(deps, order);
  assert.deepEqual(refs, ['shopify_tx_1', 'shopify_tx_2']);
  assert.equal(JSON.parse(getOrderLink(db, '1')!.erp_payments!).length, 2);
});

test('G: a refused Jewely token (401/403) is retried, not dropped at the first attempt', () => {
  assert.equal(new JewelyHttpError('GET', '/x', 401, {}).permanent, false);
  assert.equal(new JewelyHttpError('GET', '/x', 403, {}).permanent, false);
  assert.equal(new JewelyHttpError('GET', '/x', 422, {}).permanent, true);
});

test('G: /health/jobs turns 503 when an order is stuck', async () => {
  const db = openMemoryDb(); const queue = new Queue(db);
  queue.on('order.import', async () => { throw new Error('Jewely down'); });
  await withServer(testConfig(), db, queue, async (base) => {
    assert.equal((await fetch(`${base}/health/jobs`)).status, 200);
    queue.enqueue('order.import', {});
    db.prepare('UPDATE jobs SET attempts = 4').run();
    await queue.drain();
    assert.equal((await fetch(`${base}/health/jobs`)).status, 503);
  });
});

test('H: an order cancelled before its import is not created in Jewely', async () => {
  const db = openMemoryDb(); const calls: string[] = [];
  const jewely = new Proxy({}, { get: (_t, k) => async () => { calls.push(String(k)); return null; } });
  const deps: any = { cfg: testConfig(), db, jewely, shopify: {}, queue: new Queue(db) };
  await handleCancelledOrder(deps, order);
  await importOrder(deps, order);
  assert.deepEqual(calls, []);
});

test('I: Monaco is French VAT territory', () => {
  assert.deepEqual(vatFor('MC', 0.2), { vat: { sluggyName: 'taux-normal' }, export: false });
});

test('J: a SKU linked for one metal only is not used for another metal', () => {
  const map = new Map([['S', [{ ref: 'HJ-PG', variant: 'Or rose' }]]]);
  assert.equal(refForLine(map, 'S', 'Or rose / 52'), 'HJ-PG');
  assert.equal(refForLine(map, 'S', '52'), 'HJ-PG');
  assert.equal(refForLine(map, 'S', 'Or jaune / 52'), null);
});
