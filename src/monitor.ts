// Health checks run every 5 minutes while live. They catch what no order would reveal in time: a revoked Jewely token,
// a lost Shopify access, a webhook that Shopify removed, a paid order that never reached the connector.
import type { App } from './app.ts';
import { type Db, getOrderLink, kvGet, kvSet, recordEvent } from './db.ts';
import { log } from './lib/log.ts';

export const CHECKS = { shopify: 'Accès à Shopify', webhooks: 'Envoi des commandes par Shopify', jewely: 'Accès à Jewely', missed: 'Commandes payées toutes reçues' } as const;
export type CheckName = keyof typeof CHECKS;
export interface CheckState { ok: boolean; at: number; since: number; fails: number; message: string }
export interface MissedOrder { id: string; name: string; total: string; at: string }

const TOPICS = ['ORDERS_PAID', 'ORDERS_CANCELLED', 'REFUNDS_CREATE'];
/** Time left to a webhook (and its retries) before an order counts as missed. */
const MISSED_AFTER_MS = 15 * 60_000;
export const CHECK_EVERY_MS = 5 * 60_000;

export function checkState(db: Db, name: CheckName): CheckState | null {
  const raw = kvGet(db, `check:${name}`);
  return raw ? JSON.parse(raw) : null;
}
export function missedOrders(db: Db): MissedOrder[] {
  return JSON.parse(kvGet(db, 'missed_orders') ?? '[]');
}

/** A check counts as down from its second failure in a row: one network hiccup must not raise the alert. */
export function checksDown(db: Db): CheckName[] {
  return (Object.keys(CHECKS) as CheckName[]).filter((n) => { const c = checkState(db, n); return !!c && !c.ok && c.fails >= 2; });
}

function save(db: Db, name: CheckName, ok: boolean, message: string) {
  const prev = checkState(db, name);
  const now = Date.now();
  const fails = ok ? 0 : (prev?.fails ?? 0) + 1;
  kvSet(db, `check:${name}`, JSON.stringify({ ok, at: now, since: prev && prev.ok === ok ? prev.since : now, fails, message }));
  if (fails === 2) recordEvent(db, { level: 'error', step: 'controle', message: `${CHECKS[name]} : ${message}` });
  if (ok && prev && prev.fails >= 2) recordEvent(db, { level: 'ok', step: 'controle', message: `${CHECKS[name]} : rétabli` });
}

export async function runChecks(app: Pick<App, 'cfg' | 'db' | 'jewely' | 'shopify'>): Promise<void> {
  const { cfg, db, jewely, shopify } = app;
  const attempt = async (name: CheckName, fn: () => Promise<string | null>, okMessage: string) => {
    try {
      const problem = await fn();
      save(db, name, !problem, problem ?? okMessage);
    } catch (e) {
      save(db, name, false, e instanceof Error ? e.message.slice(0, 400) : String(e));
    }
  };

  let subs: { topic: string; uri: string }[] | null = null;
  await attempt('shopify', async () => { subs = await shopify.webhookSubscriptions(); return null; }, 'Le connecteur lit bien la boutique');
  if (subs) await attempt('webhooks', async () => {
    const missing = TOPICS.filter((t) => !subs!.some((s) => s.topic === t && s.uri === `${cfg.publicUrl}/webhooks/shopify`));
    return missing.length ? `Abonnement manquant : ${missing.join(', ')}. Relancer setup:webhooks.` : null;
  }, 'Commandes payées, annulées et remboursées');
  await attempt('jewely', async () => { await jewely.get('/sales-points', { perPage: 1 }); return null; }, 'Le jeton est accepté');

  const live = kvGet(db, 'live_since');
  if (live && subs) await attempt('missed', async () => {
    const d: any = await shopify.graphql(
      `query($q: String!) { orders(first: 100, sortKey: PROCESSED_AT, reverse: true, query: $q) { nodes { legacyResourceId name processedAt cancelledAt displayFinancialStatus totalPriceSet { shopMoney { amount } } } } }`,
      { q: `processed_at:>='${live}'` });
    const missed: MissedOrder[] = d.orders.nodes
      .filter((o: any) => ['PAID', 'PARTIALLY_REFUNDED'].includes(o.displayFinancialStatus) && !o.cancelledAt)
      .filter((o: any) => Date.parse(o.processedAt) >= Date.parse(live) && Date.now() - Date.parse(o.processedAt) > MISSED_AFTER_MS)
      .filter((o: any) => !getOrderLink(db, String(o.legacyResourceId)) && !db.prepare('SELECT 1 FROM events WHERE order_id = ? LIMIT 1').get(String(o.legacyResourceId)))
      .map((o: any) => ({ id: String(o.legacyResourceId), name: o.name, total: o.totalPriceSet.shopMoney.amount, at: o.processedAt }));
    kvSet(db, 'missed_orders', JSON.stringify(missed));
    return missed.length ? `${missed.length} commande(s) payée(s) jamais reçue(s) : ${missed.map((m) => m.name).join(', ')}` : null;
  }, 'Aucune commande manquante');

  db.prepare('DELETE FROM events WHERE at < ?').run(Date.now() - 180 * 86_400_000);
}

export function startMonitor(app: App): () => void {
  if (!kvGet(app.db, 'live_since')) kvSet(app.db, 'live_since', new Date().toISOString());
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try { await runChecks(app); } catch (e) { log.error('monitor failed', { error: e }); } finally { busy = false; }
  };
  void tick();
  const t = setInterval(() => void tick(), CHECK_EVERY_MS);
  return () => clearInterval(t);
}
