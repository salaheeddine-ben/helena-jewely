// Rebuilds an order in the shape of the orders/paid webhook from GraphQL (replay CLI, import of a missed order).
import type { ShopifyAddress, ShopifyOrder } from '../sync/orders.ts';
import type { ShopifyClient } from './client.ts';

const FIELDS = `id legacyResourceId name number email processedAt createdAt currencyCode note phone
  totalPriceSet { shopMoney { amount } }
  billingAddress { firstName lastName company address1 address2 city zip countryCodeV2 phone }
  shippingAddress { firstName lastName company address1 address2 city zip countryCodeV2 phone }
  lineItems(first: 100) { nodes { id sku title variantTitle quantity originalUnitPriceSet { shopMoney { amount } } totalDiscountSet { shopMoney { amount } } taxLines { rate } } }
  shippingLines(first: 10) { nodes { title originalPriceSet { shopMoney { amount } } discountedPriceSet { shopMoney { amount } } } }`;

const money = (s: any): string => s?.shopMoney?.amount ?? '0.00';
const addr = (a: any): ShopifyAddress | null => a ? {
  first_name: a.firstName, last_name: a.lastName, company: a.company, address1: a.address1, address2: a.address2,
  city: a.city, zip: a.zip, country_code: a.countryCodeV2, phone: a.phone,
} : null;

export async function fetchOrder(shopify: Pick<ShopifyClient, 'graphql'>, by: { id: string } | { name: string }): Promise<ShopifyOrder | null> {
  let o: any;
  if ('id' in by) o = (await shopify.graphql(`query($id: ID!) { order(id: $id) { ${FIELDS} } }`, { id: `gid://shopify/Order/${by.id}` })).order;
  else o = (await shopify.graphql(`query($q: String!) { orders(first: 1, query: $q) { nodes { ${FIELDS} } } }`, { q: `name:${by.name}` })).orders.nodes[0];
  if (!o) return null;
  return {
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
}
