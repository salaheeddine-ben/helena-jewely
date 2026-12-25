import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { explain, orderViews, renderDashboard } from '../src/dashboard.ts';
import { kvSet, openMemoryDb, recordEvent } from '../src/db.ts';
import { JewelyHttpError } from '../src/jewely/client.ts';
import { checksDown, missedOrders, runChecks } from '../src/monitor.ts';
import { Queue } from '../src/queue.ts';
import { buildServer } from '../src/server.ts';
import { importOrder } from '../src/sync/orders.ts';
import { product, testConfig } from './fixtures.ts';

const base = (id: number, sku: string): any => ({ id, order_number: id, name: `#${id}`, admin_graphql_api_id: `g${id}`, email: 'secret@client.fr', currency: 'EUR', total_price: '75.00',
  billing_address: { first_name: 'Prénomsecret', last_name: 'Nomsecret', country_code: 'FR' },
  line_items: [{ id: 1, sku, title: 'Chaîne', variant_title: 'Or rose', quantity: 1, price: '75.00', total_discount: '0.00', tax_lines: [{ rate: 0.2 }] }], shipping_lines: [] });

export function scenario() {
  const db = openMemoryDb(); const cfg = testConfig(); cfg.sync.products = false; cfg.dashboardPassword = 'pw';
  let down = false;
  const jewely: any = {
    findCustomerByEmail: async () => { if (down) throw new JewelyHttpError('GET', '/customers', 401, { message: 'Unauthenticated.' }); return { type: 'contact', id: 9 }; },
    findProductByRef: async (r: string) => (r === 'HJEXXPG0001' ? product({ ref: r }) : null), stockEntriesForRef: async () => [], availableEntries: async () => [],
    createPayment: async () => ({ data: { id: 501 } }), createOrder: async () => ({ data: { id: 88 } }), notify: async () => null, get: async () => { if (down) throw new JewelyHttpError('GET', '/sales-points', 401, {}); return {}; },
  };
  const live: any[] = [];
  const shopify: any = {
    orderTransactions: async () => [{ id: '7', kind: 'SALE', status: 'SUCCESS', gateway: 'shopify_payments', shop: { amount: '75.00', currency: 'EUR' }, presentment: { amount: '75.00', currency: 'EUR' } }],
    addOrderTags: async () => {}, webhookSubscriptions: async () => ['ORDERS_PAID', 'ORDERS_CANCELLED', 'REFUNDS_CREATE'].map((topic) => ({ topic, uri: `${cfg.publicUrl}/webhooks/shopify` })),
    graphql: async () => ({ orders: { nodes: live } }),
  };
  const queue = new Queue(db);
  queue.on('order.import', (p) => importOrder({ cfg, db, jewely, shopify, queue } as any, p.order));
  const receive = async (o: any) => { recordEvent(db, { level: 'ok', step: 'recue', orderId: o.id, orderName: o.name, message: `${o.total_price} EUR` }); queue.enqueue('order.import', { order: o }); await queue.drain(); };
  return { db, cfg, jewely, shopify, queue, live, receive, setDown: (v: boolean) => { down = v; } };
}

test('orders show where they stand: passed, to complete, in error; no customer data on the page', async () => {
  const s = scenario();
  await s.receive(base(1501, 'HJEXXPG0001')); await s.receive(base(1502, 'HJEMIYG1008'));
  s.setDown(true); await s.receive(base(1503, 'HJEXXPG0001'));
  const v = Object.fromEntries(orderViews(s.db).map((o) => [o.name, o]));
  assert.equal(v['#1501'].label, 'Passée'); assert.ok(v['#1501'].steps.every((x) => x.state === 'ok'));
  assert.equal(v['#1502'].label, 'À compléter dans Jewely');
  assert.equal(v['#1503'].label, 'En erreur, nouvel essai prévu'); assert.equal(v['#1503'].steps[1].state, 'error');
  const page = renderDashboard(s.cfg, s.db);
  assert.doesNotMatch(page, /secret/i);
  assert.match(page, /refuse le jeton/);
  s.setDown(false); assert.ok(s.queue.retryJob(v['#1503'].job!.id)); await s.queue.drain();
  assert.equal(orderViews(s.db).find((o) => o.name === '#1503')!.label, 'Passée');
});

test('checks: Jewely down raises the alert at the second failure and is cleared; a paid order never received is found', async () => {
  const s = scenario(); s.setDown(true);
  await runChecks(s as any); assert.deepEqual(checksDown(s.db), []);
  await runChecks(s as any); assert.deepEqual(checksDown(s.db), ['jewely']);
  s.setDown(false); await runChecks(s as any); assert.deepEqual(checksDown(s.db), []);
  kvSet(s.db, 'live_since', '2026-12-25T10:00:00Z');
  const o = (id: number, minutes: number, extra = {}) => ({ legacyResourceId: String(id), name: `#${id}`, processedAt: new Date(Date.now() - minutes * 60_000).toISOString(), cancelledAt: null, displayFinancialStatus: 'PAID', totalPriceSet: { shopMoney: { amount: '10.0' } }, ...extra });
  kvSet(s.db, 'live_since', new Date(Date.now() - 5 * 3600_000).toISOString());
  s.live.push(o(1, 60), o(2, 3), o(3, 60, { displayFinancialStatus: 'PENDING' }), o(4, 600));
  await runChecks(s as any);
  assert.deepEqual(missedOrders(s.db).map((m) => m.name), ['#1']);
});

test('page access: password required, actions refused from another site, only missed orders can be imported', async () => {
  const s = scenario(); const srv = buildServer(s.cfg, s.db, s.queue, s.shopify);
  await new Promise<void>((r) => srv.listen(0, r));
  const u = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/suivi`; const authorization = `Basic ${Buffer.from('salah:pw').toString('base64')}`;
  try {
    assert.equal((await fetch(u)).status, 401);
    assert.equal((await fetch(u, { headers: { authorization: `Basic ${Buffer.from('salah:no').toString('base64')}` } })).status, 401);
    assert.equal((await fetch(u, { headers: { authorization } })).status, 200);
    const post = (origin: string) => fetch(`${u}/importer`, { method: 'POST', headers: { authorization, origin }, body: 'id=999', redirect: 'manual' });
    assert.equal((await post('https://evil.test')).status, 403);
    assert.equal((await post('https://connector.test')).status, 409);
    s.cfg.dashboardPassword = undefined; assert.equal((await fetch(u, { headers: { authorization } })).status, 404);
  } finally { srv.close(); }
});

test('errors are explained', () => {
  assert.match(explain('Jewely POST /orders -> HTTP 422: {}').cause, /refuse les données/);
  assert.match(explain('Order #1: no Jewely payment option for Shopify gateway "gift_card"').cause, /moyen de paiement/);
  assert.match(explain('fetch failed').cause, /Connexion/);
});
