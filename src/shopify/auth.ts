// Shopify OAuth "authorization code" grant, for a Dev Dashboard app that lives in ANOTHER organisation than the store
// (custom distribution): the client credentials grant is refused there ("shop_not_permitted"). When the merchant
// installs the app (legacy install flow), Shopify redirects to /auth/callback with a one-time `code`; we check the
// signature, exchange the code for an offline access token and keep it in the data directory.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export interface StoredShopifyToken {
  shop: string;
  accessToken: string;
  scope: string;
  obtainedAt: string;
  /** Expiring offline token (Shopify refuses non-expiring ones): access token lifetime end, ISO date. */
  expiresAt?: string;
  refreshToken?: string;
  refreshExpiresAt?: string;
}

export interface TokenResponse {
  accessToken: string;
  scope: string;
  expiresAt?: string;
  refreshToken?: string;
  refreshExpiresAt?: string;
}

/** Query-string signature: HMAC-SHA256 (hex, key = client secret) of the sorted `k=v` pairs joined by `&`, without `hmac`. */
export function verifyOAuthHmac(query: URLSearchParams, secret: string): boolean {
  const given = query.get('hmac');
  if (!given || !secret) return false;
  const message = [...query.entries()]
    .filter(([k]) => k !== 'hmac')
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
  const digest = createHmac('sha256', secret).update(message).digest('hex');
  const a = Buffer.from(digest);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function isValidShopDomain(shop: string | null): shop is string {
  return !!shop && /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(shop);
}

export function loadStoredToken(file: string): StoredShopifyToken | undefined {
  if (!existsSync(file)) return undefined;
  try {
    const t = JSON.parse(readFileSync(file, 'utf8')) as StoredShopifyToken;
    return t.accessToken ? t : undefined;
  } catch {
    return undefined;
  }
}

export function saveStoredToken(file: string, token: StoredShopifyToken): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(token, null, 2), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file); // atomic: the refresh token rotates on every use, a half-written file would lose access
}

async function tokenRequest(shop: string, params: Record<string, string>, what: string): Promise<TokenResponse> {
  const res = await fetch(`https://${shop}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams(params),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Shopify ${what} failed: HTTP ${res.status} ${text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').slice(0, 300)}`);
  const body = JSON.parse(text) as { access_token?: string; scope?: string; expires_in?: number; refresh_token?: string; refresh_token_expires_in?: number };
  if (!body.access_token) throw new Error(`Shopify ${what}: no access_token in the response`);
  const now = Date.now();
  return {
    accessToken: body.access_token,
    scope: body.scope ?? '',
    expiresAt: body.expires_in ? new Date(now + body.expires_in * 1000).toISOString() : undefined,
    refreshToken: body.refresh_token,
    refreshExpiresAt: body.refresh_token_expires_in ? new Date(now + body.refresh_token_expires_in * 1000).toISOString() : undefined,
  };
}

/** Authorization code -> EXPIRING offline token (1 h) + refresh token (90 d). Shopify rejects non-expiring tokens on the Admin API. */
export function exchangeAuthorizationCode(shop: string, clientId: string, clientSecret: string, code: string): Promise<TokenResponse> {
  return tokenRequest(shop, { client_id: clientId, client_secret: clientSecret, code, expiring: '1' }, 'code exchange');
}

/** Renews the access token. Shopify rotates the refresh token: the new pair must be stored right away. */
export function refreshAccessToken(shop: string, clientId: string, clientSecret: string, refreshToken: string): Promise<TokenResponse> {
  return tokenRequest(shop, { client_id: clientId, client_secret: clientSecret, grant_type: 'refresh_token', refresh_token: refreshToken }, 'token refresh');
}

/** One-off migration of an older non-expiring offline token to an expiring one (no reinstall needed). */
export function migrateToExpiring(shop: string, clientId: string, clientSecret: string, oldToken: string): Promise<TokenResponse> {
  const t = 'urn:shopify:params:oauth:token-type:offline-access-token';
  return tokenRequest(shop, {
    client_id: clientId, client_secret: clientSecret,
    grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
    subject_token: oldToken, subject_token_type: t, requested_token_type: t, expiring: '1',
  }, 'token migration');
}

/** Stateless OAuth `state`: "<unix seconds>.<hmac>", bound to the shop, valid 15 minutes. */
export function makeOAuthState(secret: string, shop: string, nowSec = Math.floor(Date.now() / 1000)): string {
  const mac = createHmac('sha256', secret).update(`state:${shop}:${nowSec}`).digest('hex');
  return `${nowSec}.${mac}`;
}

export function verifyOAuthState(state: string | null, secret: string, shop: string, nowSec = Math.floor(Date.now() / 1000)): boolean {
  if (!state) return false;
  const [ts, mac] = state.split('.');
  const t = Number(ts);
  if (!mac || !Number.isFinite(t) || nowSec - t > 900 || t - nowSec > 60) return false;
  const expected = createHmac('sha256', secret).update(`state:${shop}:${t}`).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(mac);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function authorizeUrl(shop: string, clientId: string, scopes: string, redirectUri: string, state: string): string {
  const q = new URLSearchParams({ client_id: clientId, scope: scopes, redirect_uri: redirectUri, state });
  return `https://${shop}/admin/oauth/authorize?${q.toString()}`;
}
