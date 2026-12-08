// Shopify sync: the GraphQL the workflow sends and the code that turns Shopify's
// answers into rows for shelf.sync_catalog() and shelf.sync_orders().
//
// The catalog and the orders come from bulk operations (one JSONL file each, no
// query cost limit, any store size). Child rows in the file point at their parent
// with __parentId. Refund lines can't be in an order export (Shopify doesn't allow
// a connection inside a list), so they are read afterwards, a few refunds at a time.
//
// Money is the shop's currency (shopMoney). Every amount is summed in cents.

const SHOPIFY_API_VERSION = '2026-10';
const BULK_MAX_CHECKS = 60;       // checks 20 seconds apart: about 20 minutes per export
const REFUNDS_PER_REQUEST = 4;    // keeps each refund request under Shopify's 1,000-point query limit
const ORDERS_PER_BATCH = 200;     // orders per call to sync_orders

const SHOP_QUERY = '{ shop { name ianaTimezone currencyCode } }';

const BULK_RUN_MUTATION = `mutation run($query: String!) {
  bulkOperationRunQuery(query: $query) { bulkOperation { id status } userErrors { field message } }
}`;

const BULK_STATUS_QUERY = `query status($id: ID!) {
  bulkOperation(id: $id) { id status errorCode objectCount url partialDataUrl }
}`;

const CATALOG_EXPORT = `{
  products {
    edges { node {
      id title productType status createdAt
      variants { edges { node {
        id sku title price createdAt inventoryQuantity
        inventoryItem { tracked unitCost { amount } }
      } } }
    } }
  }
}`;

const REFUNDS_QUERY = `query refunds($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on Refund {
      id createdAt
      order { id }
      refundLineItems(first: 50) {
        pageInfo { hasNextPage }
        nodes { id quantity lineItem { id } subtotalSet { shopMoney { amount } } }
      }
    }
  }
}`;

/** Orders changed since `since` (ISO time), or every order the app may read when since is empty. */
function ordersExport(since) {
  const filter = since ? `(query: "updated_at:>='${new Date(since).toISOString()}'")` : '';
  return `{
  orders${filter} {
    edges { node {
      id name createdAt processedAt cancelledAt test displayFinancialStatus discountCodes
      customer { id createdAt }
      totalShippingPriceSet { shopMoney { amount } }
      totalTaxSet { shopMoney { amount } }
      totalPriceSet { shopMoney { amount } }
      refunds { id createdAt }
      lineItems { edges { node {
        id sku quantity isGiftCard
        variant { id product { id } }
        originalUnitPriceSet { shopMoney { amount } }
        discountAllocations { allocatedAmountSet { shopMoney { amount } } }
      } } }
    } }
  }
}`;
}

const graphqlBody = (query, variables) => (variables ? { query, variables } : { query });

/** 'gid://shopify/Order/5523' -> 5523 */
function gidNum(gid) {
  const n = Number(String(gid ?? '').split('/').pop());
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`Unexpected Shopify ID: ${gid}`);
  return n;
}

const cents = (x) => Math.round(Number(x ?? 0) * 100);
const fromCents = (c) => c / 100;
const shopCents = (set) => cents(set?.shopMoney?.amount);

/** The data of a GraphQL reply, or an error naming what Shopify said. */
function readGraphql(reply, what = 'Shopify') {
  if (!reply || typeof reply !== 'object') throw new Error(`${what}: empty reply`);
  if (Array.isArray(reply.errors) && reply.errors.length) {
    throw new Error(`${what}: ${reply.errors.map((e) => e.message).join('; ')}`.slice(0, 400));
  }
  if (typeof reply.errors === 'string') throw new Error(`${what}: ${reply.errors}`.slice(0, 400));
  if (!reply.data) throw new Error(`${what}: no data in the reply`);
  return reply.data;
}

function readShop(reply) {
  const shop = readGraphql(reply, 'Shop details').shop;
  return { name: shop.name, timezone: shop.ianaTimezone, currency: shop.currencyCode };
}

function readBulkStart(reply, what) {
  const r = readGraphql(reply, what).bulkOperationRunQuery;
  if (r.userErrors?.length) throw new Error(`${what}: ${r.userErrors.map((e) => e.message).join('; ')}`);
  return { id: r.bulkOperation.id, status: r.bulkOperation.status };
}

/**
 * Where an export stands after a check. state: 'done' (url may be null: nothing to
 * export), 'wait' (check again), or 'failed' (with the reason).
 */
function readBulkStatus(reply, check, what, maxChecks = BULK_MAX_CHECKS) {
  const op = readGraphql(reply, what).bulkOperation;
  if (!op) return { state: 'failed', error: `${what}: Shopify doesn't know this export` };
  if (op.status === 'COMPLETED') return { state: 'done', url: op.url || null, objects: Number(op.objectCount || 0) };
  if (['CREATED', 'RUNNING'].includes(op.status)) {
    if (check + 1 >= maxChecks) return { state: 'failed', error: `${what}: still running after ${maxChecks} checks` };
    return { state: 'wait', status: op.status, objects: Number(op.objectCount || 0) };
  }
  return { state: 'failed', error: `${what}: ${op.status.toLowerCase()}${op.errorCode ? ` (${op.errorCode})` : ''}` };
}

/** JSONL from a bulk export: one object per line. */
function parseJsonl(text) {
  return String(text ?? '')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

const typeOf = (gid) => String(gid).split('/')[3];

/** Rows for sync_catalog. SKUs are made unique: blank ones get one from the variant ID. */
function catalogRows(text) {
  const products = [];
  const variants = [];
  const seen = new Set();
  for (const row of parseJsonl(text)) {
    const kind = typeOf(row.id);
    if (kind === 'Product') {
      products.push({
        id: gidNum(row.id),
        title: row.title,
        product_type: row.productType || '',
        is_bundle: /bundle/i.test(row.productType || ''),
        status: String(row.status || 'ACTIVE').toLowerCase(),
        created_at: row.createdAt,
      });
    } else if (kind === 'ProductVariant') {
      const id = gidNum(row.id);
      let sku = String(row.sku || '').trim() || `variant-${id}`;
      if (seen.has(sku)) sku = `${sku}#${id}`;
      seen.add(sku);
      const cost = row.inventoryItem?.unitCost?.amount;
      variants.push({
        id,
        product_id: gidNum(row.__parentId),
        sku,
        title: row.title || 'Default Title',
        price: fromCents(cents(row.price)),
        cost: cost === undefined || cost === null ? null : fromCents(cents(cost)),
        created_at: row.createdAt,
        available: row.inventoryItem?.tracked === false || row.inventoryQuantity === null || row.inventoryQuantity === undefined
          ? null
          : Number(row.inventoryQuantity),
      });
    }
  }
  return { products, variants };
}

/**
 * Orders from the export, as sync_orders wants them (refunds still to come).
 * Test orders are left out, as Shopify's reports do.
 */
function readOrders(text) {
  const orders = new Map();
  const refundIds = [];
  let testOrders = 0;
  const rows = parseJsonl(text);
  for (const row of rows) {
    if (row.__parentId || typeOf(row.id) !== 'Order') continue;
    if (row.test) {
      testOrders += 1;
      continue;
    }
    const digits = String(row.name || '').replace(/\D/g, '');
    orders.set(row.id, {
      id: gidNum(row.id),
      order_number: digits ? Number(digits.slice(-9)) : 0,
      // processedAt is the order's real date (imported orders get createdAt = import time); Shopify's reports use it.
      created_at: row.processedAt || row.createdAt,
      currency: null, // set below from the store
      subtotal_cents: 0,
      discount_cents: 0,
      total_shipping: fromCents(shopCents(row.totalShippingPriceSet)),
      total_tax: fromCents(shopCents(row.totalTaxSet)),
      total_price: fromCents(shopCents(row.totalPriceSet)),
      discount_code: (row.discountCodes || [])[0] || null,
      financial_status: String(row.displayFinancialStatus || 'PAID').toLowerCase(),
      cancelled_at: row.cancelledAt || null,
      customer: row.customer ? { id: gidNum(row.customer.id), created_at: row.customer.createdAt } : null,
      lines: [],
      refunds: [],
    });
    for (const r of row.refunds || []) refundIds.push(r.id);
  }
  for (const row of rows) {
    if (!row.__parentId || typeOf(row.id) !== 'LineItem') continue;
    const order = orders.get(row.__parentId);
    // Gift cards are money held for later, not sales (Shopify leaves them out of its reports too).
    if (!order || !(Number(row.quantity) > 0) || row.isGiftCard) continue;
    const unit = shopCents(row.originalUnitPriceSet);
    const discount = (row.discountAllocations || []).reduce((s, a) => s + shopCents(a.allocatedAmountSet), 0);
    order.subtotal_cents += unit * Number(row.quantity);
    order.discount_cents += discount;
    order.lines.push({
      id: gidNum(row.id),
      product_id: row.variant?.product?.id ? gidNum(row.variant.product.id) : null,
      variant_id: row.variant?.id ? gidNum(row.variant.id) : null,
      sku: String(row.sku || '').trim(),
      quantity: Number(row.quantity),
      unit_price: fromCents(unit),
      discount_amount: fromCents(discount),
    });
  }
  const list = [...orders.values()].map(({ subtotal_cents: s, discount_cents: d, ...o }) => ({
    ...o, subtotal_price: fromCents(s), total_discounts: fromCents(d),
  }));
  return { orders: list, refundIds, testOrders };
}

/** Refund IDs to read, a few per request. */
function refundRequests(refundIds, size = REFUNDS_PER_REQUEST) {
  const out = [];
  for (let i = 0; i < refundIds.length; i += size) {
    out.push({ body: graphqlBody(REFUNDS_QUERY, { ids: refundIds.slice(i, i + size) }) });
  }
  return out;
}

/** Refund lines by order ID, from the replies to refundRequests(). */
function readRefunds(replies) {
  const byOrder = new Map();
  for (const reply of replies) {
    for (const refund of readGraphql(reply, 'Refunds').nodes || []) {
      if (!refund) continue;
      if (refund.refundLineItems?.pageInfo?.hasNextPage) {
        throw new Error(`Refund ${refund.id} has more than 50 lines; the sync doesn't read those yet.`);
      }
      const orderId = gidNum(refund.order.id);
      if (!byOrder.has(orderId)) byOrder.set(orderId, []);
      for (const line of refund.refundLineItems?.nodes || []) {
        if (!(Number(line.quantity) > 0)) continue;
        byOrder.get(orderId).push({
          id: gidNum(line.id),
          order_line_id: gidNum(line.lineItem.id),
          created_at: refund.createdAt,
          quantity: Number(line.quantity),
          amount: fromCents(shopCents(line.subtotalSet)),
        });
      }
    }
  }
  return byOrder;
}

/** Orders with their refunds and the store currency, in batches for sync_orders. */
function orderBatches(orders, refundsByOrder, currency, size = ORDERS_PER_BATCH) {
  const full = orders.map((o) => ({ ...o, currency, refunds: refundsByOrder.get(o.id) || [] }));
  const out = [];
  for (let i = 0; i < full.length; i += size) out.push(full.slice(i, i + size));
  return out;
}

/** One line for the run record and the Run now reply. */
function syncSummary(detail) {
  const n = (x) => Number(x || 0).toLocaleString('en-US');
  const parts = [
    `${n(detail.orders)} orders`,
    `${n(detail.lines)} lines`,
    `${n(detail.refund_lines)} refund lines`,
    `${n(detail.variants)} variants`,
  ];
  if (detail.test_orders) parts.push(`${n(detail.test_orders)} test orders skipped`);
  if (detail.removed_product_lines) parts.push(`${n(detail.removed_product_lines)} lines of removed products`);
  return parts.join(', ');
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    SHOPIFY_API_VERSION, BULK_MAX_CHECKS, REFUNDS_PER_REQUEST, ORDERS_PER_BATCH,
    SHOP_QUERY, BULK_RUN_MUTATION, BULK_STATUS_QUERY, CATALOG_EXPORT, REFUNDS_QUERY,
    ordersExport, graphqlBody, gidNum, readGraphql, readShop, readBulkStart, readBulkStatus, parseJsonl,
    catalogRows, readOrders, refundRequests, readRefunds, orderBatches, syncSummary,
  };
}
