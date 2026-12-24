import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { isValidShopDomain, loadStoredToken, saveStoredToken, verifyOAuthHmac } from '../src/shopify/auth.ts';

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
