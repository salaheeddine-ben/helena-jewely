// `npm run replay-order -- [<order name, e.g. #1042>]`: reads a REAL order from Shopify and runs it through the real
// order import in DRY RUN (nothing is written to Jewely or Shopify, whatever DRY_RUN says). Without an argument it lists
// the latest orders (no personal data). The order is rebuilt from GraphQL in the shape of the orders/paid webhook.
import { loadConfig } from '../config.ts';
import { getOrderLink, openMemoryDb } from '../db.ts';
import { JewelyClient } from '../jewely/client.ts';
import type { Queue } from '../queue.ts';
import { ShopifyClient } from '../shopify/client.ts';
import { importOrder, externalIdFor, type ShopifyAddress, type ShopifyOrder } from '../sync/orders.ts';

process.env.JEWELY_WEBHOOK_URL_TOKEN ||= 'unset';
process.env.ADMIN_TOKEN ||= 'unset';
process.env.SHOPIFY_LOCATION_ID ||= 'unset';
const base = loadConfig();
const cfg = { ...base, dryRun: true, sync: { ...base.sync, products: false } };
const shopify = new ShopifyClient(cfg.shopify, true);
const jewely = new JewelyClient(cfg.jewely, true);

const money = (s: any): string => s?.shopMoney?.amount ?? '0.00';
const addr = (a: any): ShopifyAddress | null => a ? {
  first_name: a.firstName, last_name: a.lastName, company: a.company, address1: a.address1, address2: a.address2,
  city: a.city, zip: a.zip, country_code: a.countryCodeV2, phone: a.phone,
} : null;

const arg = process.argv.slice(2).find((a) => !a.startsWith('--'));
if (!arg) {
  const d: any = await shopify.graphql(`{ orders(first: 15, sortKey: CREATED_AT, reverse: true) { nodes { name createdAt displayFinancialStatus currencyCode
    totalPriceSet { shopMoney { amount } } paymentGatewayNames lineItems(first: 50) { nodes { sku quantity } } } } }`);
  console.log('Latest orders (pass one name to replay it):');
  for (const o of d.orders.nodes) {
    const skus = o.lineItems.nodes.map((l: any) => `${l.sku ?? '(no sku)'}x${l.quantity}`).join(' ');
    console.log(`  ${o.name}  ${o.createdAt.slice(0, 10)}  ${o.totalPriceSet.shopMoney.amount} ${o.currencyCode}  ${o.displayFinancialStatus}  ${o.paymentGatewayNames.join(',')}  [${skus}]`);
  }
  process.exit(0);
}

const name = arg.startsWith('#') ? arg : `#${arg}`;
const d: any = await shopify.graphql(`query($q: String!) { orders(first: 1, query: $q) { nodes {
  id legacyResourceId name number email processedAt createdAt currencyCode note
  totalPriceSet { shopMoney { amount } }
  phone
  billingAddress { firstName lastName company address1 address2 city zip countryCodeV2 phone }
  shippingAddress { firstName lastName company address1 address2 city zip countryCodeV2 phone }
  lineItems(first: 100) { nodes { id sku title variantTitle quantity originalUnitPriceSet { shopMoney { amount } } totalDiscountSet { shopMoney { amount } } taxLines { rate } } }
  shippingLines(first: 10) { nodes { title originalPriceSet { shopMoney { amount } } discountedPriceSet { shopMoney { amount } } } }
} } }`, { q: `name:${name}` });
const o = d.orders.nodes[0];
if (!o) throw new Error(`Order ${name} not found`);

const order: ShopifyOrder = {
  id: Number(o.legacyResourceId), order_number: Number(o.number), admin_graphql_api_id: o.id, name: o.name,
  email: o.email, processed_at: o.processedAt, created_at: o.createdAt, currency: o.currencyCode, total_price: money(o.totalPriceSet),
  note: o.note,
  // The GraphQL `customer` field needs read_customers (the webhook payload carries it without): rebuilt from the billing address.
  customer: { first_name: o.billingAddress?.firstName ?? o.shippingAddress?.firstName, last_name: o.billingAddress?.lastName ?? o.shippingAddress?.lastName, email: o.email, phone: o.phone ?? o.billingAddress?.phone },
  billing_address: addr(o.billingAddress), shipping_address: addr(o.shippingAddress),
  line_items: o.lineItems.nodes.map((l: any) => ({
    id: Number(String(l.id).split('/').pop()), sku: l.sku, title: l.title, variant_title: l.variantTitle, quantity: l.quantity,
    price: money(l.originalUnitPriceSet), total_discount: money(l.totalDiscountSet), tax_lines: l.taxLines.map((t: any) => ({ rate: t.rate })),
  })),
  shipping_lines: o.shippingLines.nodes.map((s: any) => ({ title: s.title, price: money(s.originalPriceSet), discounted_price: money(s.discountedPriceSet) })),
};

console.log(`Replaying ${order.name} (${externalIdFor(order)}), ${order.total_price} ${order.currency}, ${order.line_items.length} line(s), DRY RUN: nothing is written.\n`);
const db = openMemoryDb();
try {
  await importOrder({ cfg, db, jewely, shopify, queue: {} as Queue }, order);
} catch (err) {
  console.log(`\nImport stopped: ${err instanceof Error ? err.message : String(err)}`);
}
const link = getOrderLink(db, String(order.id));
console.log('\nResult:');
console.log(`  status      ${link?.status ?? '(none)'}`);
console.log(`  customer    ${link?.erp_customer_type ?? '-'} #${link?.erp_customer_id ?? '-'}`);
console.log(`  sale        ${link?.erp_sale_id ?? '-'}`);
console.log(`  commande    ${link?.erp_order_id ?? '-'}`);
console.log(`  payments    ${link?.erp_payments ?? '-'}`);
if (link?.detail) console.log(`  to enter by hand:\n    ${link.detail.replace(/\n/g, '\n    ')}`);
