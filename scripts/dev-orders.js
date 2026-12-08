#!/usr/bin/env node
// Places about 20 test orders on the Shopify dev store, spread over the last 14
// days, so the sync has real Shopify data to prove itself on: a few returning
// customers, two discount codes, free shipping over $50, and one refund.
//
// Dev store only. Needs in .env: SHOPIFY_SHOP, SHOPIFY_CLIENT_ID, SHOPIFY_CLIENT_SECRET,
// and the app needs write_orders and write_customers for this script (the sync only reads).
// Customers are fake (example.com). Orders are tagged shelf-test; a rerun skips the ones
// already placed (--again places the whole plan once more).
//
// Usage: npm run dev-orders [-- --dry-run] [-- --again]

const fs = require('node:fs');
const path = require('node:path');
const { shopifyClient } = require('./lib/shopify-api');
const { addDays, localToUtcIso, todayIn } = require('../generator/dates');

const envFile = path.join(__dirname, '..', '.env');
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

const TAG = 'shelf-test';
const DAYS = 14;
const CUSTOMERS = 7;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Small fixed random sequence, so the plan is the same every time. */
function rng(seed) {
  let s = seed;
  return () => {
    s = (s * 1103515245 + 12345) % 2147483648;
    return s / 2147483648;
  };
}

/** Which products, how many, for whom, on which day, with which code. */
function plan(variants, tz) {
  const rand = rng(20261207);
  const pick = (list) => list[Math.floor(rand() * list.length)];
  const yesterday = addDays(todayIn(tz), -1);
  const orders = [];
  for (let n = 0; n < 20; n += 1) {
    const day = addDays(yesterday, -Math.floor((n * DAYS) / 20));
    const size = rand() < 0.65 ? 1 : 2;
    const lines = [];
    while (lines.length < size) {
      const v = pick(variants);
      if (!lines.some((l) => l.variantId === v.id)) lines.push({ variantId: v.id, quantity: rand() < 0.8 ? 1 : 2 });
    }
    // Customers 1 and 2 come back; the rest buy once or twice.
    const customer = n % 5 === 0 ? 1 : n % 7 === 0 ? 2 : 1 + Math.floor(rand() * CUSTOMERS);
    const code = n % 6 === 1 ? 'WELCOME10' : n % 9 === 4 ? 'SPRING15' : null;
    const hour = 9 + Math.floor(rand() * 10);
    orders.push({
      n, day, lines, code, customer,
      processedAt: localToUtcIso(day, hour, Math.floor(rand() * 60), 0, tz),
    });
  }
  return orders;
}

const ORDER_CREATE = `mutation create($order: OrderCreateOrderInput!, $options: OrderCreateOptionsInput) {
  orderCreate(order: $order, options: $options) {
    order { id name processedAt totalPriceSet { shopMoney { amount } } lineItems(first: 5) { nodes { id quantity } } }
    userErrors { field message }
  }
}`;

// Refunds need an idempotency key from API 2026-10: the same key never refunds twice.
const REFUND_CREATE = `mutation refund($input: RefundInput!, $key: String!) {
  refundCreate(input: $input) @idempotent(key: $key) { refund { id createdAt } userErrors { field message } }
}`;

async function main() {
  const shopify = shopifyClient(process.env);
  const dryRun = process.argv.includes('--dry-run');

  const { scope } = await shopify.getToken();
  console.log(`Connected to ${shopify.shop}. Scopes: ${scope}`);
  const { shop } = await shopify.graphql('{ shop { name ianaTimezone currencyCode } }', null, 'Shop');
  // Orders of the plan already placed (same date and time) are skipped, so a run that
  // stopped half-way can simply be run again. --again places the whole plan a second time.
  const existing = await shopify.graphql(`{ orders(first: 100, query: "tag:${TAG}") { nodes { id name processedAt } } }`, null, 'Existing test orders');
  const placed = new Set(process.argv.includes('--again') ? [] : existing.orders.nodes.map((o) => Date.parse(o.processedAt)));

  const { products } = await shopify.graphql(`{
    products(first: 30, query: "status:active") { nodes { title isGiftCard variants(first: 2) { nodes { id sku price inventoryQuantity } } } }
  }`, null, 'Products');
  // No gift cards (Shopify doesn't count them as sales) and only products in stock.
  const variants = products.nodes.filter((p) => !p.isGiftCard)
    .flatMap((p) => p.variants.nodes.map((v) => ({ ...v, title: p.title })))
    .filter((v) => Number(v.price) > 0 && Number(v.inventoryQuantity) >= 10)
    .slice(0, 8);
  if (variants.length < 3) throw new Error('The store needs at least 3 active products with a price. Add test data first.');
  console.log(`Using ${variants.length} products: ${variants.map((v) => v.title).join(', ')}`);

  const orders = plan(variants, shop.ianaTimezone);
  const money = (amount) => ({ shopMoney: { amount: amount.toFixed(2), currencyCode: shop.currencyCode } });
  const created = [];
  for (const o of orders) {
    if (placed.has(Date.parse(o.processedAt))) {
      console.log(`  already there: order ${o.n + 1} (${o.day})`);
      continue;
    }
    const subtotal = o.lines.reduce((s, l) => s + Number(variants.find((v) => v.id === l.variantId).price) * l.quantity, 0);
    const order = {
      currency: shop.currencyCode,
      processedAt: o.processedAt,
      lineItems: o.lines,
      customer: { toUpsert: { email: `shelf-test-${o.customer}@example.com` } },
      financialStatus: 'PAID',
      shippingLines: [{ title: subtotal >= 50 ? 'Free shipping' : 'Standard', priceSet: money(subtotal >= 50 ? 0 : 5.95) }],
      tags: [TAG],
    };
    if (o.code) order.discountCode = { itemPercentageDiscountCode: { code: o.code, percentage: o.code === 'WELCOME10' ? 10 : 15 } };
    const label = `${o.day} ${o.lines.map((l) => `${l.quantity}x ${variants.find((v) => v.id === l.variantId).title}`).join(' + ')}${o.code ? ` (${o.code})` : ''}, customer ${o.customer}`;
    if (dryRun) {
      console.log(`  would place: ${label}`);
      continue;
    }
    // Dev stores take only a few new orders a minute: space them out, and wait a minute when told to.
    let r;
    for (let attempt = 1; ; attempt += 1) {
      r = (await shopify.graphql(ORDER_CREATE, {
        order,
        options: { inventoryBehaviour: 'DECREMENT_IGNORING_POLICY', sendReceipt: false, sendFulfillmentReceipt: false },
      }, `Order ${o.n + 1}`)).orderCreate;
      const throttled = r.userErrors.some((e) => /too many attempts/i.test(e.message));
      if (!throttled || attempt === 4) break;
      console.log('  (Shopify asks to slow down: waiting a minute)');
      await sleep(65000);
    }
    if (r.userErrors.length) throw new Error(`Order ${o.n + 1}: ${r.userErrors.map((e) => `${e.field}: ${e.message}`).join('; ')}`);
    await sleep(13000);
    created.push({ ...o, result: r.order });
    console.log(`  ${r.order.name} ${label}, total $${r.order.totalPriceSet.shopMoney.amount}`);
  }
  if (dryRun) return;

  console.log(`Placed ${created.length} test orders.`);

  // One refund: a unit of the first line of the latest test order from 5+ days ago.
  // Skipped when a test order already has a refund, so reruns never refund twice.
  const { orders: mine } = await shopify.graphql(`{ orders(first: 100, query: "tag:${TAG}", sortKey: PROCESSED_AT, reverse: true) {
    nodes { id name processedAt refunds { id } lineItems(first: 1) { nodes { id } } }
  } }`, null, 'Test orders');
  if (mine.nodes.some((o) => o.refunds.length)) {
    console.log('  a test order already has a refund');
    return;
  }
  const cutoff = Date.parse(localToUtcIso(addDays(todayIn(shop.ianaTimezone), -4), 0, 0, 0, shop.ianaTimezone));
  const target = mine.nodes.find((o) => Date.parse(o.processedAt) < cutoff);
  if (!target) return;
  const r = (await shopify.graphql(REFUND_CREATE, {
    key: `shelf-test-refund-${target.id.split('/').pop()}`,
    input: { orderId: target.id, notify: false, refundLineItems: [{ lineItemId: target.lineItems.nodes[0].id, quantity: 1, restockType: 'NO_RESTOCK' }] },
  }, 'Refund')).refundCreate;
  if (r.userErrors.length) throw new Error(`Refund: ${r.userErrors.map((e) => e.message).join('; ')}`);
  console.log(`  refunded 1 unit of ${target.name} today`);
}

main().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
