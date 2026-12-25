// HTTP entry points. Every webhook is authenticated, de-duplicated, queued, and answered with 200 right away.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import type { Config } from './config.ts';
import { renderDashboard } from './dashboard.ts';
import { checksDown, missedOrders } from './monitor.ts';
import { fetchOrder } from './shopify/order-payload.ts';
import type { ShopifyClient } from './shopify/client.ts';
import { type Db, eventSeen, kvSet, markEventSeen, recordEvent, saveWebhookSample } from './db.ts';
import { log } from './lib/log.ts';
import type { Queue } from './queue.ts';
import { extractJewelyRefs, verifyJewelySignature, verifyShopifyHmac } from './webhooks.ts';
import { WEBHOOK_TYPES } from './jewely/types.ts';
import { authorizeUrl, exchangeAuthorizationCode, isValidShopDomain, loadStoredToken, makeOAuthState, saveStoredToken, verifyOAuthHmac, verifyOAuthState } from './shopify/auth.ts';

const SHOPIFY_TOPICS: Record<string, 'order.import' | 'order.cancelled' | 'order.refund'> = {
  'orders/paid': 'order.import',
  'orders/cancelled': 'order.cancelled',
  'refunds/create': 'order.refund',
};

export function buildServer(cfg: Config, db: Db, queue: Queue, shopify?: Pick<ShopifyClient, 'graphql'>): Server {
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (req.method === 'GET' && url.pathname === '/health') return json(res, 200, { ok: true });
      // For an external uptime monitor: 503 when a job is dead or keeps failing, or when a check of monitor.ts is down. No details here.
      if (req.method === 'GET' && url.pathname === '/health/jobs') {
        const ok = !queue.stuckCount() && !checksDown(db).length;
        return json(res, ok ? 200 : 503, { ok });
      }
      if (req.method === 'GET' && url.pathname === '/auth/callback') return await handleShopifyInstall(res, url, cfg);
      if (req.method === 'GET' && url.pathname === '/') return handleAppUrl(res, url, cfg);

      if (req.method === 'POST' && url.pathname === '/webhooks/shopify') {
        return await handleShopify(req, res, cfg, db, queue);
      }
      const jewelyMatch = url.pathname.match(/^\/webhooks\/jewely\/([a-z-]+)$/);
      if (req.method === 'POST' && jewelyMatch) {
        return await handleJewely(req, res, url, jewelyMatch[1], cfg, db, queue);
      }
      if (url.pathname === '/suivi' || url.pathname.startsWith('/suivi/')) return await handleDashboard(req, res, url, cfg, db, queue, shopify);
      if (url.pathname.startsWith('/admin/')) return await handleAdmin(req, res, url, cfg, db, queue);

      json(res, 404, { error: 'not found' });
    } catch (err) {
      log.error('http: unhandled error', { error: err });
      if (!res.headersSent) json(res, 500, { error: 'internal error' });
    }
  });
}

/**
 * App URL. With the legacy install flow, Shopify sends the merchant here first (signed query: shop, hmac, timestamp, no code):
 * the app must start the OAuth authorization itself by redirecting to the shop's /admin/oauth/authorize.
 * This also runs when a token is already stored: after an uninstall that token is dead and a reinstall must replace it.
 * Opened without a signed query it only shows the status line.
 */
function handleAppUrl(res: ServerResponse, url: URL, cfg: Config) {
  const q = url.searchParams;
  const shop = q.get('shop');
  if (!shop || !q.get('hmac')) return html(res, 200, 'Connecteur Helena Joy ↔ Jewely : en ligne.');
  const { clientId, clientSecret } = cfg.shopify;
  if (!clientId || !clientSecret) return html(res, 500, 'SHOPIFY_CLIENT_ID / SHOPIFY_CLIENT_SECRET manquants sur le serveur.');
  if (!verifyOAuthHmac(q, clientSecret)) return html(res, 401, 'Signature invalide.');
  if (!isValidShopDomain(shop) || shop !== cfg.shopify.shop) return html(res, 403, 'Boutique non autorisée.');
  const target = authorizeUrl(shop, clientId, cfg.shopify.scopes, `${cfg.publicUrl}/auth/callback`, makeOAuthState(clientSecret, shop));
  log.info('shopify install: redirecting to authorize', { shop });
  res.writeHead(302, { Location: target });
  res.end();
}

/** Shopify redirects here after the merchant approves the app (legacy install flow), with a one-time `code`. */
async function handleShopifyInstall(res: ServerResponse, url: URL, cfg: Config) {
  const q = url.searchParams;
  const shop = q.get('shop');
  const code = q.get('code');
  if (!cfg.shopify.clientId || !cfg.shopify.clientSecret) return html(res, 500, 'SHOPIFY_CLIENT_ID / SHOPIFY_CLIENT_SECRET manquants sur le serveur.');
  if (!verifyOAuthHmac(q, cfg.shopify.clientSecret)) {
    log.warn('shopify install: bad HMAC');
    return html(res, 401, 'Signature invalide.');
  }
  if (!isValidShopDomain(shop) || shop !== cfg.shopify.shop) {
    log.warn('shopify install: unexpected shop', { shop });
    return html(res, 403, 'Boutique non autorisée.');
  }
  const ts = Number(q.get('timestamp'));
  if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > 3600) return html(res, 400, 'Requête trop ancienne, relancez l\u2019installation.');
  if (code && !verifyOAuthState(q.get('state'), cfg.shopify.clientSecret, shop)) {
    log.warn('shopify install: bad or expired state');
    return html(res, 400, 'Session d\u2019installation expirée ou invalide, relancez l\u2019installation.');
  }
  if (!code) return html(res, 200, 'Aucun code reçu (installation déjà gérée par Shopify). Si le jeton manque, désinstallez puis réinstallez l\u2019app.');
  try {
    const t = await exchangeAuthorizationCode(shop, cfg.shopify.clientId, cfg.shopify.clientSecret, code);
    saveStoredToken(cfg.shopify.tokenFile, { shop, ...t, obtainedAt: new Date().toISOString() });
    log.info('shopify install: offline token stored', { shop, scope: t.scope, expiring: !!t.refreshToken });
    html(res, 200, 'Installation terminée : le connecteur a reçu son accès à la boutique. Vous pouvez fermer cette page.');
  } catch (err) {
    log.error('shopify install: code exchange failed', { error: err });
    html(res, 502, 'Échec de l\u2019échange du code avec Shopify. Voir les journaux du connecteur.');
  }
}

async function handleShopify(req: IncomingMessage, res: ServerResponse, cfg: Config, db: Db, queue: Queue) {
  const raw = await readBody(req);
  if (!verifyShopifyHmac(raw, header(req, 'x-shopify-hmac-sha256'), cfg.shopify.webhookSecret)) {
    log.warn('shopify webhook: bad HMAC');
    return json(res, 401, { error: 'invalid signature' });
  }
  const topic = header(req, 'x-shopify-topic') ?? '';
  const eventId = header(req, 'x-shopify-event-id') ?? header(req, 'x-shopify-webhook-id');
  if (eventId && eventSeen(db, 'shopify', eventId)) return json(res, 200, { duplicate: true });

  const kind = SHOPIFY_TOPICS[topic];
  if (!kind) return json(res, 200, { ignored: topic });
  const payload = JSON.parse(raw.toString('utf8'));
  queue.enqueue(kind, kind === 'order.refund' ? { refund: payload } : { order: payload }, { dedupeKey: `${kind}:${payload.id}` });
  // Marked only once queued: if queuing fails we answer 500 and Shopify's next attempt is accepted.
  if (eventId) markEventSeen(db, 'shopify', eventId);
  if (kind === 'order.import') recordEvent(db, { level: 'ok', step: 'recue', orderId: payload.id, orderName: payload.name, message: `Payée sur Shopify, ${payload.total_price} ${payload.currency}` });
  log.info('shopify webhook queued', { topic, order: payload.name ?? payload.order_id });
  json(res, 200, { queued: true });
}

async function handleJewely(req: IncomingMessage, res: ServerResponse, url: URL, type: string, cfg: Config, db: Db, queue: Queue) {
  const raw = await readBody(req);
  // Signed webhooks (X-ERP-Signature, see webhooks.ts) are checked against the whsec_ secrets. The secret token in the
  // URL is only accepted for an unsigned call; a signature that is present but wrong is always refused.
  const tokenOk = !header(req, 'x-erp-signature') && safeEq(url.searchParams.get('token') ?? '', cfg.jewely.webhookUrlToken);
  const secrets = (db.prepare('SELECT secret FROM jewely_webhook_secrets WHERE secret IS NOT NULL').all() as { secret: string }[]).map((r) => r.secret);
  const sigOk = verifyJewelySignature(raw, req.headers, secrets);
  if (!tokenOk && !sigOk) {
    log.warn('jewely webhook: rejected (bad token and signature)', { type });
    return json(res, 401, { error: 'unauthorized' });
  }
  if (!WEBHOOK_TYPES.includes(type as never)) return json(res, 404, { error: 'unknown type' });
  if (!cfg.sync.products) return json(res, 200, { ignored: 'SYNC_PRODUCTS=false' });

  const text = raw.toString('utf8');
  saveWebhookSample(db, 'jewely', type, text);
  let payload: unknown = null;
  try { payload = text ? JSON.parse(text) : null; } catch { /* body that isn't JSON: falls back to polling */ }

  const { refs, stockEntryIds } = extractJewelyRefs(payload);
  for (const ref of refs) queue.enqueue('product.sync', { ref }, { dedupeKey: `product:${ref}` });
  // A stock entry id alone (no ref) costs one extra API call to resolve the ref.
  if (!refs.length) for (const id of stockEntryIds) queue.enqueue('product.sync', { stockEntryId: id }, { dedupeKey: `stock-entry:${id}` });
  // Nothing recognisable: queue an incremental poll to catch up (deduplicated).
  if (!refs.length && !stockEntryIds.length) queue.enqueue('erp.poll', {}, { dedupeKey: 'erp.poll', delayMs: 5_000 });

  log.info('jewely webhook queued', { type, refs: refs.length, stockEntryIds: stockEntryIds.length, sigOk });
  json(res, 200, { queued: true });
}

/** Monitoring page: HTTP Basic (any user name, DASHBOARD_PASSWORD). Absent from the server when no password is set. */
async function handleDashboard(req: IncomingMessage, res: ServerResponse, url: URL, cfg: Config, db: Db, queue: Queue, shopify?: Pick<ShopifyClient, 'graphql'>) {
  if (!cfg.dashboardPassword) return json(res, 404, { error: 'not found' });
  const [scheme, value] = (header(req, 'authorization') ?? '').split(' ');
  const password = scheme === 'Basic' ? Buffer.from(value ?? '', 'base64').toString('utf8').split(':').slice(1).join(':') : '';
  if (!safeEq(password, cfg.dashboardPassword)) {
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Suivi Helena Joy", charset="UTF-8"', 'Content-Type': 'text/plain; charset=utf-8' });
    return void res.end('Mot de passe requis.');
  }
  if (req.method === 'GET' && url.pathname === '/suivi') {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex', 'Referrer-Policy': 'same-origin',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    });
    return void res.end(renderDashboard(cfg, db));
  }
  if (req.method !== 'POST') return json(res, 404, { error: 'not found' });
  // The browser sends the password by itself, so a form on another site must not be able to trigger an action.
  if (header(req, 'origin') !== new URL(cfg.publicUrl).origin) return json(res, 403, { error: 'bad origin' });
  const id = new URLSearchParams((await readBody(req, 10_000)).toString('utf8')).get('id') ?? '';
  if (url.pathname === '/suivi/relancer') {
    if (queue.retryJob(Number(id))) log.info('dashboard: job retried', { jobId: id });
  } else if (url.pathname === '/suivi/importer') {
    // Only an order that the check found missing: the page can't be used to push an old order into Jewely.
    const missed = missedOrders(db);
    if (!shopify || !missed.some((m) => m.id === id)) return json(res, 409, { error: 'not a missed order' });
    const order = await fetchOrder(shopify, { id });
    if (!order) return json(res, 404, { error: 'order not found' });
    queue.enqueue('order.import', { order }, { dedupeKey: `order.import:${order.id}` });
    recordEvent(db, { level: 'ok', step: 'recue', orderId: order.id, orderName: order.name, message: `Payée sur Shopify, ${order.total_price} ${order.currency} (importée depuis cette page)` });
    kvSet(db, 'missed_orders', JSON.stringify(missed.filter((m) => m.id !== id)));
  } else return json(res, 404, { error: 'not found' });
  res.writeHead(303, { Location: '/suivi' });
  res.end();
}

async function handleAdmin(req: IncomingMessage, res: ServerResponse, url: URL, cfg: Config, db: Db, queue: Queue) {
  const auth = header(req, 'authorization') ?? '';
  if (!safeEq(auth, `Bearer ${cfg.adminToken}`)) return json(res, 401, { error: 'unauthorized' });

  if (req.method === 'GET' && url.pathname === '/admin/status') {
    return json(res, 200, {
      dryRun: cfg.dryRun,
      shopifyAuth: cfg.shopify.adminToken ? 'static token' : loadStoredToken(cfg.shopify.tokenFile) ? 'offline token (installed)' : 'none yet: install the app on the shop',
      orderMode: cfg.jewely.orderMode,
      syncProducts: cfg.sync.products,
      jobs: queue.stats(),
      deadJobs: queue.deadJobs(20),
      orders: db.prepare('SELECT status, COUNT(*) AS n FROM order_links GROUP BY status').all(),
      recentOrders: db.prepare('SELECT * FROM order_links ORDER BY updated_at DESC LIMIT 20').all(),
      holds: db.prepare('SELECT COUNT(*) AS n FROM stock_holds').get(),
      linkedProducts: db.prepare('SELECT COUNT(*) AS n FROM product_links WHERE shopify_product_id IS NOT NULL').get(),
    });
  }
  if (req.method === 'GET' && url.pathname === '/admin/webhook-samples') {
    return json(res, 200, db.prepare('SELECT * FROM webhook_samples ORDER BY id DESC LIMIT 20').all());
  }
  if (req.method === 'POST' && url.pathname === '/admin/sync') {
    if (!cfg.sync.products) return json(res, 409, { error: 'SYNC_PRODUCTS=false: the catalogue sync is disabled' });
    const ref = url.searchParams.get('ref');
    if (ref) queue.enqueue('product.sync', { ref, force: true }, { dedupeKey: `product:${ref}` });
    else queue.enqueue('erp.full_sync', {}, { dedupeKey: 'erp.full_sync' });
    return json(res, 202, { queued: ref ?? 'full' });
  }
  if (req.method === 'POST' && url.pathname === '/admin/retry-dead') {
    return json(res, 200, { retried: queue.retryDead() });
  }
  json(res, 404, { error: 'not found' });
}

// ---------- utils ----------

function html(res: ServerResponse, status: number, message: string) {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><meta charset="utf-8"><title>Connecteur</title><p style="font-family:sans-serif;margin:3em">${message.replace(/[<>&]/g, '')}</p>`);
}

function readBody(req: IncomingMessage, limit = 5_000_000): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function header(req: IncomingMessage, name: string): string | undefined {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
}

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function safeEq(a: string, b: string): boolean {
  if (!a || !b) return false;
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}
