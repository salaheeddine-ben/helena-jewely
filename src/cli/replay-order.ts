// `npm run replay-order -- [<order name, e.g. #1042>]`: reads a REAL order from Shopify and runs it through the real
// order import in DRY RUN (nothing is written to Jewely or Shopify, whatever DRY_RUN says). Without an argument it lists
// the latest orders (no personal data). The order is rebuilt from GraphQL in the shape of the orders/paid webhook.
import { loadConfig } from '../config.ts';
import { getOrderLink, openMemoryDb } from '../db.ts';
import { JewelyClient } from '../jewely/client.ts';
import type { Queue } from '../queue.ts';
import { ShopifyClient } from '../shopify/client.ts';
import { fetchOrder } from '../shopify/order-payload.ts';
import { importOrder, externalIdFor } from '../sync/orders.ts';

process.env.JEWELY_WEBHOOK_URL_TOKEN ||= 'unset';
process.env.ADMIN_TOKEN ||= 'unset';
process.env.SHOPIFY_LOCATION_ID ||= 'unset';
const base = loadConfig();
const cfg = { ...base, dryRun: true, sync: { ...base.sync, products: false } };
const shopify = new ShopifyClient(cfg.shopify, true);
const jewely = new JewelyClient(cfg.jewely, true);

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
const order = await fetchOrder(shopify, { name });
if (!order) throw new Error(`Order ${name} not found`);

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
