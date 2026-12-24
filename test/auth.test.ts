import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { authorizeUrl, isValidShopDomain, loadStoredToken, makeOAuthState, saveStoredToken, verifyOAuthHmac, verifyOAuthState } from '../src/shopify/auth.ts';

const secret = 'shpss_test_secret';
function signed(params: Record<string, string>): URLSearchParams {
  const msg = Object.entries(params).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('&');
  const q = new URLSearchParams(params);
  q.set('hmac', createHmac('sha256', secret).update(msg).digest('hex'));
  return q;
}

test('install callback: a Shopify-signed query is accepted', () => {
  const q = signed({ shop: 'helena-joy.myshopify.com', code: 'abc123', timestamp: '1798040669', host: 'YWRtaW4' });
  assert.equal(verifyOAuthHmac(q, secret), true);
});

test('install callback: tampered or wrongly signed queries are refused', () => {
  const q = signed({ shop: 'helena-joy.myshopify.com', code: 'abc123', timestamp: '1798040669' });
  q.set('shop', 'evil.myshopify.com');
  assert.equal(verifyOAuthHmac(q, secret), false);
  assert.equal(verifyOAuthHmac(signed({ shop: 'a.myshopify.com', code: 'x' }), 'other-secret'), false);
  assert.equal(verifyOAuthHmac(new URLSearchParams({ shop: 'a.myshopify.com', code: 'x' }), secret), false);
});

test('shop domain check', () => {
  assert.equal(isValidShopDomain('helena-joy.myshopify.com'), true);
  assert.equal(isValidShopDomain('helena-joy.myshopify.com.evil.com'), false);
  assert.equal(isValidShopDomain('evil.com/x.myshopify.com'), false);
  assert.equal(isValidShopDomain(null), false);
});

test('stored token round trip, file readable by its owner only', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'tok-')), 'sub', 'shopify-token.json');
  assert.equal(loadStoredToken(file), undefined);
  saveStoredToken(file, { shop: 'helena-joy.myshopify.com', accessToken: 'shpat_x', scope: 'read_orders', obtainedAt: 'now' });
  assert.equal(loadStoredToken(file)?.accessToken, 'shpat_x');
  assert.equal(statSync(file).mode & 0o077, 0);
});

test('oauth state: bound to the shop, expires after 15 minutes', () => {
  const now = 1_800_000_000;
  const st = makeOAuthState(secret, 'helena-joy.myshopify.com', now);
  assert.equal(verifyOAuthState(st, secret, 'helena-joy.myshopify.com', now + 60), true);
  assert.equal(verifyOAuthState(st, secret, 'other.myshopify.com', now + 60), false);
  assert.equal(verifyOAuthState(st, 'wrong', 'helena-joy.myshopify.com', now + 60), false);
  assert.equal(verifyOAuthState(st, secret, 'helena-joy.myshopify.com', now + 901), false);
  assert.equal(verifyOAuthState(null, secret, 'helena-joy.myshopify.com', now), false);
});

test('authorize url carries client id, scopes, redirect and state', () => {
  const u = new URL(authorizeUrl('helena-joy.myshopify.com', 'cid', 'read_orders,write_orders', 'https://c.test/auth/callback', 's1.abc'));
  assert.equal(u.origin + u.pathname, 'https://helena-joy.myshopify.com/admin/oauth/authorize');
  assert.equal(u.searchParams.get('client_id'), 'cid');
  assert.equal(u.searchParams.get('scope'), 'read_orders,write_orders');
  assert.equal(u.searchParams.get('redirect_uri'), 'https://c.test/auth/callback');
  assert.equal(u.searchParams.get('state'), 's1.abc');
});

test('stored expiring token keeps its refresh token', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'tok-')), 'sub', 'shopify-token.json');
  saveStoredToken(file, { shop: 's.myshopify.com', accessToken: 'a', scope: 'x', obtainedAt: 'n', expiresAt: '2030-01-01T00:00:00Z', refreshToken: 'r', refreshExpiresAt: '2030-04-01T00:00:00Z' });
  const t = loadStoredToken(file);
  assert.equal(t?.refreshToken, 'r');
  assert.equal(t?.expiresAt, '2030-01-01T00:00:00Z');
});
