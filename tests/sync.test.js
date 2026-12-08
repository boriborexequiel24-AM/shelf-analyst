// Shopify sync: Shopify's bulk export files and refund replies (faked here, in
// Shopify's own shapes) turned into rows, upserted, and summed by the same metric
// functions the reports use.

const fs = require('node:fs');
const path = require('node:path');
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const S = require('../n8n/lib/shopify');
const { devSchemaSql } = require('../scripts/dev-schema');

const MIGRATIONS_DIR = path.join(__dirname, '..', 'supabase', 'migrations');
const gid = (type, n) => `gid://shopify/${type}/${n}`;
const money = (amount) => ({ shopMoney: { amount: String(amount) } });
const jsonl = (rows) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';

// ---------------------------------------------------------------- a small fake store

const CATALOG = jsonl([
  { id: gid('Product', 1), title: 'Glow Serum', productType: 'Serum', status: 'ACTIVE', createdAt: '2026-01-01T12:00:00Z' },
  { id: gid('ProductVariant', 11), sku: 'SER-1', title: 'Default Title', price: '30.00', createdAt: '2026-01-01T12:00:00Z',
    inventoryQuantity: 40, inventoryItem: { tracked: true, unitCost: { amount: '8.00' } }, __parentId: gid('Product', 1) },
  { id: gid('Product', 2), title: 'Daily Cleanser', productType: 'Cleanser', status: 'ACTIVE', createdAt: '2026-01-02T12:00:00Z' },
  { id: gid('ProductVariant', 21), sku: '', title: 'Default Title', price: '20.00', createdAt: '2026-01-02T12:00:00Z',
    inventoryQuantity: 0, inventoryItem: { tracked: true, unitCost: { amount: '5.00' } }, __parentId: gid('Product', 2) },
  { id: gid('Product', 3), title: 'Gift Card', productType: 'Gift card', status: 'ACTIVE', createdAt: '2026-01-03T12:00:00Z' },
  { id: gid('ProductVariant', 31), sku: 'SER-1', title: '$50', price: '50.00', createdAt: '2026-01-03T12:00:00Z',
    inventoryQuantity: 0, inventoryItem: { tracked: false, unitCost: null }, __parentId: gid('Product', 3) },
  { id: gid('Product', 4), title: 'Starter Bundle', productType: 'Bundle', status: 'DRAFT', createdAt: '2026-01-04T12:00:00Z' },
  { id: gid('ProductVariant', 41), sku: 'BUN-1', title: 'Default Title', price: '60.00', createdAt: '2026-01-04T12:00:00Z',
    inventoryQuantity: 12, inventoryItem: { tracked: true, unitCost: { amount: '20.00' } }, __parentId: gid('Product', 4) },
]);

function order(n, createdAt, { customer = null, lines = [], refunds = [], code = null, cancelledAt = null, test = false,
  shipping = 0, total = 0 } = {}) {
  return [
    { id: gid('Order', n), name: `#${1000 + n}`, createdAt, cancelledAt, test, displayFinancialStatus: 'PAID',
      discountCodes: code ? [code] : [], customer, refunds,
      totalShippingPriceSet: money(shipping), totalTaxSet: money(0), totalPriceSet: money(total) },
    ...lines.map(([line, variant, product, qty, unit, discount]) => ({
      id: gid('LineItem', line), sku: 'ignored', quantity: qty,
      variant: variant ? { id: gid('ProductVariant', variant), product: { id: gid('Product', product) } } : null,
      originalUnitPriceSet: money(unit),
      discountAllocations: discount ? [{ allocatedAmountSet: money(discount) }] : [],
      __parentId: gid('Order', n),
    })),
  ];
}

const C1 = { id: gid('Customer', 501), createdAt: '2026-12-01T15:00:00Z' };
const C2 = { id: gid('Customer', 502), createdAt: '2026-12-03T14:00:00Z' };

// Store days in New York: Dec 1 (O1), Dec 2 (O2, O4 cancelled), Dec 3 (O5, refund of O1).
const ORDERS = jsonl([
  ...order(1, '2026-12-01T15:00:00Z', { customer: C1, code: 'WELCOME10', shipping: 5.95, total: 59.95,
    lines: [[11, 11, 1, 2, '30.00', '6.00']], refunds: [{ id: gid('Refund', 91), createdAt: '2026-12-03T15:00:00Z' }] }),
  ...order(2, '2026-12-02T16:00:00Z', { customer: C1, total: 80,
    lines: [[21, 21, 2, 1, '20.00'], [22, 41, 4, 1, '60.00']] }),
  ...order(3, '2026-12-02T16:30:00Z', { customer: C2, test: true, total: 30, lines: [[31, 11, 1, 1, '30.00']] }),
  ...order(4, '2026-12-02T17:00:00Z', { cancelledAt: '2026-12-02T18:00:00Z', total: 30, lines: [[41, 11, 1, 1, '30.00']] }),
  ...order(5, '2026-12-03T14:00:00Z', { customer: C2, total: 15, lines: [[51, null, null, 1, '15.00']] }),
]);

const refundReply = (id, orderN, createdAt, lines) => ({
  data: { nodes: [{ id: gid('Refund', id), createdAt, order: { id: gid('Order', orderN) },
    refundLineItems: { pageInfo: { hasNextPage: false },
      nodes: lines.map(([rl, line, qty, amount]) => ({ id: gid('RefundLineItem', rl), quantity: qty,
        lineItem: { id: gid('LineItem', line) }, subtotalSet: money(amount) })) } }] },
});
const REFUNDS = [refundReply(91, 1, '2026-12-03T15:00:00Z', [[9101, 11, 1, '27.00']])];

// ---------------------------------------------------------------- database helpers

async function emptyDb(sql) {
  const { PGlite } = await import('@electric-sql/pglite');
  const db = new PGlite();
  if (sql) await db.exec(sql);
  else {
    for (const f of fs.readdirSync(MIGRATIONS_DIR).filter((x) => x.endsWith('.sql')).sort()) {
      await db.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, f), 'utf8'));
    }
    await db.exec('set search_path = shelf');
  }
  return db;
}

const one = async (db, sql, params = []) => (await db.query(sql, params)).rows[0];
const call = async (db, fn, args) => {
  const names = Object.keys(args);
  const sql = `select ${fn}(${names.map((k, i) => `${k} => $${i + 1}`).join(', ')}) as r`;
  return (await one(db, sql, names.map((k) => (typeof args[k] === 'object' && args[k] !== null ? JSON.stringify(args[k]) : args[k])))).r;
};

/** The workflow's steps, in order, with the fake Shopify answers. */
async function sync(db, { catalog = CATALOG, orders = ORDERS, refunds = REFUNDS, manual = true } = {}) {
  const begin = await call(db, 'sync_begin', { p_shop: { name: 'Test Store', timezone: 'America/New_York', currency: 'USD' }, p_manual: manual });
  if (!begin.due) return { begin };
  const cat = await call(db, 'sync_catalog', { p_run_id: begin.run_id, p_catalog: S.catalogRows(catalog), p_snapshot_date: begin.snapshot_date });
  const read = S.readOrders(orders);
  const byOrder = S.readRefunds(refunds);
  for (const batch of S.orderBatches(read.orders, byOrder, 'USD', 2)) {
    await call(db, 'sync_orders', { p_run_id: begin.run_id, p_orders: batch });
  }
  const finish = await call(db, 'sync_finish', { p_run_id: begin.run_id, p_status: 'ok', p_detail: { test_orders: read.testOrders } });
  return { begin, cat, read, finish };
}

const summary = async (db, from = '2026-12-01', to = '2026-12-03') => {
  const r = await one(db, 'select * from period_summary($1::date, $2::date)', [from, to]);
  return Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v === null ? null : Number(v)]));
};

// ---------------------------------------------------------------- tests

describe('reading Shopify exports', () => {
  test('catalog: products, variants, costs and stock; SKUs made unique', () => {
    const { products, variants } = S.catalogRows(CATALOG);
    assert.deepEqual(products.map((p) => [p.id, p.product_type, p.is_bundle, p.status]),
      [[1, 'Serum', false, 'active'], [2, 'Cleanser', false, 'active'], [3, 'Gift card', false, 'active'], [4, 'Bundle', true, 'draft']]);
    assert.deepEqual(variants.map((v) => [v.id, v.product_id, v.sku, v.price, v.cost, v.available]), [
      [11, 1, 'SER-1', 30, 8, 40],
      [21, 2, 'variant-21', 20, 5, 0],
      [31, 3, 'SER-1#31', 50, null, null], // duplicate SKU, stock not tracked
      [41, 4, 'BUN-1', 60, 20, 12],
    ]);
  });

  test('orders: lines and discounts in cents, test orders left out, refunds to read', () => {
    const r = S.readOrders(ORDERS);
    assert.equal(r.testOrders, 1);
    assert.deepEqual(r.orders.map((o) => o.id), [1, 2, 4, 5]);
    const o1 = r.orders[0];
    assert.equal(o1.order_number, 1001);
    assert.equal(o1.subtotal_price, 60);
    assert.equal(o1.total_discounts, 6);
    assert.equal(o1.discount_code, 'WELCOME10');
    assert.deepEqual(o1.customer, { id: 501, created_at: '2026-12-01T15:00:00Z' });
    assert.deepEqual(o1.lines, [{ id: 11, product_id: 1, variant_id: 11, sku: 'ignored', quantity: 2, unit_price: 30, discount_amount: 6 }]);
    assert.equal(r.orders[3].lines[0].variant_id, null);
    assert.deepEqual(r.refundIds, [gid('Refund', 91)]);
    assert.equal(r.orders.find((o) => o.id === 4).cancelled_at, '2026-12-02T18:00:00Z');
  });

  test('an imported order keeps its real date (processedAt), as in Shopify\'s reports', () => {
    const [head, ...lines] = order(8, '2026-12-06T10:00:00Z', { lines: [[801, 11, 1, 1, '30.00']] });
    const [o] = S.readOrders(jsonl([{ ...head, processedAt: '2026-11-02T15:00:00Z' }, ...lines])).orders;
    assert.equal(o.created_at, '2026-11-02T15:00:00Z');
  });

  test('gift card lines are not sales and are left out', () => {
    const rows = order(7, '2026-12-01T15:00:00Z', { lines: [[701, 11, 1, 1, '30.00'], [702, 31, 3, 1, '50.00']] });
    rows[2].isGiftCard = true;
    const [o] = S.readOrders(jsonl(rows)).orders;
    assert.deepEqual(o.lines.map((l) => l.id), [701]);
    assert.equal(o.subtotal_price, 30);
  });

  test('cents stay exact over many small amounts', () => {
    const rows = order(9, '2026-12-01T15:00:00Z', { lines: Array.from({ length: 10 }, (_, i) => [900 + i, 11, 1, 3, '0.10', '0.01']) });
    const [o] = S.readOrders(jsonl(rows)).orders;
    assert.equal(o.subtotal_price, 3);
    assert.equal(o.total_discounts, 0.1);
  });

  test('refunds are read a few at a time and grouped by order', () => {
    const reqs = S.refundRequests(Array.from({ length: 9 }, (_, i) => gid('Refund', i + 1)));
    assert.equal(reqs.length, 3);
    assert.equal(reqs[0].body.variables.ids.length, S.REFUNDS_PER_REQUEST);
    const byOrder = S.readRefunds(REFUNDS);
    assert.deepEqual(byOrder.get(1), [{ id: 9101, order_line_id: 11, created_at: '2026-12-03T15:00:00Z', quantity: 1, amount: 27 }]);
    const tooMany = refundReply(92, 1, '2026-12-03T15:00:00Z', []);
    tooMany.data.nodes[0].refundLineItems.pageInfo.hasNextPage = true;
    assert.throws(() => S.readRefunds([tooMany]), /more than 50 lines/);
  });

  test('export status: done, wait, failed, and a limit on waiting', () => {
    const reply = (status, extra = {}) => ({ data: { bulkOperation: { id: 'x', status, objectCount: '12', url: null, ...extra } } });
    assert.deepEqual(S.readBulkStatus(reply('COMPLETED', { url: 'https://f' }), 0, 'Orders'), { state: 'done', url: 'https://f', objects: 12 });
    assert.deepEqual(S.readBulkStatus(reply('COMPLETED'), 0, 'Orders'), { state: 'done', url: null, objects: 12 });
    assert.equal(S.readBulkStatus(reply('RUNNING'), 3, 'Orders').state, 'wait');
    assert.match(S.readBulkStatus(reply('RUNNING'), S.BULK_MAX_CHECKS - 1, 'Orders').error, /still running after/);
    assert.equal(S.readBulkStatus(reply('FAILED', { errorCode: 'TIMEOUT' }), 0, 'Orders').error, 'Orders: failed (TIMEOUT)');
    assert.throws(() => S.readGraphql({ errors: [{ message: 'Throttled' }] }, 'Orders'), /Orders: Throttled/);
    assert.throws(() => S.readBulkStart({ data: { bulkOperationRunQuery: { bulkOperation: null, userErrors: [{ message: 'already in progress' }] } } }, 'Orders export'), /already in progress/);
  });

  test('the orders export asks only for what changed since the last sync', () => {
    assert.match(S.ordersExport('2026-12-05T05:00:00Z'), /orders\(query: "updated_at:>='2026-12-05T05:00:00.000Z'"\)/);
    assert.match(S.ordersExport(null), /^\{\n {2}orders \{/);
    assert.ok(!/email|firstName|lastName|address|phone/i.test(S.ordersExport(null)), 'no personal data is asked for');
  });
});

describe('sync into the database', () => {
  let db;
  let first;
  before(async () => {
    db = await emptyDb();
    first = await sync(db);
  });
  after(async () => {
    await db.close();
  });

  test('a first sync stores the shop, the catalog, the orders and their refunds', async () => {
    assert.equal(first.begin.due, true);
    assert.equal(first.begin.since, null, 'first run reads every order');
    assert.deepEqual(first.cat, { products: 4, variants: 4, stock_rows: 3 });
    const s = await one(db, 'select shop_name, timezone, data_through::text from store_settings');
    assert.deepEqual(s, { shop_name: 'Test Store', timezone: 'America/New_York', data_through: first.begin.through });
    assert.equal(first.finish.detail.orders, 4);
    assert.equal(first.finish.detail.removed_product_lines, 1);
  });

  test('the metric functions give the totals Shopify would', async () => {
    const s = await summary(db);
    assert.equal(s.orders, 3); // O4 cancelled, O3 a test order
    assert.equal(s.units, 5);
    assert.equal(s.gross_sales, 155);
    assert.equal(s.discounts, 6);
    assert.equal(s.returns, 27); // on Dec 3, the refund day
    assert.equal(s.net_sales, 122);
    assert.equal(s.cogs, 16 + 5 + 20); // the removed product has no cost
    assert.equal(s.returning_customer_pct, 33.3);
    const dec1 = await summary(db, '2026-12-01', '2026-12-01');
    assert.equal(dec1.returns, 0);
  });

  test('customers keep only an ID and a date', async () => {
    const rows = (await db.query('select id, first_name, last_name, email from customers order by id')).rows;
    assert.deepEqual(rows.map((r) => Number(r.id)), [501, 502]);
    assert.ok(rows.every((r) => r.first_name === null && r.last_name === null && r.email === null));
  });

  test('a line of a deleted product still counts, under "Removed product"', async () => {
    const line = await one(db, 'select l.sku, l.quantity, l.unit_price::float as unit_price, p.title from order_lines l join products p on p.id = l.product_id where l.id = 51');
    assert.deepEqual(line, { sku: 'REMOVED-PRODUCT', quantity: 1, unit_price: 15, title: 'Removed product' });
  });

  test('a second sync picks up an edited order and a new refund, without duplicates', async () => {
    const before = await one(db, 'select count(*)::int as n from order_lines');
    // Variant 11 now costs more: old lines keep the cost they had.
    const catalog = CATALOG.replace('"amount":"8.00"', '"amount":"9.50"');
    const edited = jsonl([
      ...order(2, '2026-12-02T16:00:00Z', { customer: C1, total: 20, lines: [[21, 21, 2, 1, '20.00']],
        refunds: [{ id: gid('Refund', 93), createdAt: '2026-12-04T15:00:00Z' }] }),
      ...order(6, '2026-12-04T15:00:00Z', { customer: C2, total: 30, lines: [[61, 11, 1, 1, '30.00']] }),
    ]);
    const refunds = [refundReply(93, 2, '2026-12-04T15:00:00Z', [[9301, 21, 1, '20.00']])];
    const second = await sync(db, { catalog, orders: edited, refunds });
    assert.ok(second.begin.since, 'second run reads only what changed');
    assert.equal((await one(db, 'select count(*)::int as n from order_lines')).n, before.n - 1 + 1);
    assert.equal((await one(db, 'select count(*)::int as n from order_lines where order_id = 2')).n, 1);
    assert.equal((await one(db, 'select count(*)::int as n from refund_lines')).n, 2);
    const costs = (await db.query('select id, unit_cost::float as c from order_lines where variant_id = 11 order by id')).rows;
    assert.deepEqual(costs, [{ id: 11, c: 8 }, { id: 41, c: 8 }, { id: 61, c: 9.5 }]); // 41: the cancelled order
    const s = await summary(db, '2026-12-01', '2026-12-04');
    assert.equal(s.gross_sales, 155 - 60 + 30);
    assert.equal(s.returns, 27 + 20);
  });

  test('a run is due once a day; a failed run leaves data_through alone', async () => {
    const scheduled = await call(db, 'sync_begin', { p_shop: { name: 'Test Store', timezone: 'America/New_York' }, p_manual: false });
    assert.equal(scheduled.due, false);
    assert.match(scheduled.reason, /already synced through/);

    await db.exec("update store_settings set data_through = data_through - 2");
    const before = (await one(db, 'select data_through::text as d from store_settings')).d;
    const run = await call(db, 'sync_begin', { p_shop: { name: 'Test Store', timezone: 'America/New_York' }, p_manual: false });
    assert.equal(run.due, true);
    const busy = await call(db, 'sync_begin', { p_shop: { name: 'Test Store', timezone: 'America/New_York' }, p_manual: true });
    assert.deepEqual(busy, { due: false, reason: 'another sync is running', run_id: run.run_id });
    const failed = await call(db, 'sync_finish', { p_run_id: run.run_id, p_status: 'failed', p_detail: { error: 'Orders export: failed' } });
    assert.equal(failed.status, 'failed');
    assert.equal((await one(db, 'select data_through::text as d from store_settings')).d, before);
    const again = await call(db, 'sync_finish', { p_run_id: run.run_id, p_status: 'ok' });
    assert.equal(again.ok, false, 'a closed run stays closed');
  });

  test('a run that died mid-way is closed after 50 minutes', async () => {
    const run = await call(db, 'sync_begin', { p_shop: { name: 'Test Store', timezone: 'America/New_York' }, p_manual: true });
    await db.query("update sync_runs set started_at = now() - interval '2 hours' where id = $1", [run.run_id]);
    const next = await call(db, 'sync_begin', { p_shop: { name: 'Test Store', timezone: 'America/New_York' }, p_manual: true });
    assert.equal(next.due, true);
    assert.equal((await one(db, 'select status from sync_runs where id = $1', [run.run_id])).status, 'failed');
    await call(db, 'sync_finish', { p_run_id: next.run_id, p_status: 'failed' });
  });
});

describe('safety', () => {
  test('the sync never writes into the Halden Skin demo', async () => {
    const db = await emptyDb();
    try {
      await db.exec("insert into store_settings (id, shop_name) values (1, 'Halden Skin')");
      await assert.rejects(call(db, 'sync_begin', { p_shop: { name: 'Dev store' }, p_manual: true }), /never writes into the Halden Skin demo/);
    } finally {
      await db.close();
    }
  });

  test('the dev schema script makes the same schema under shelf_dev, and nothing in shelf', async () => {
    const db = await emptyDb(devSchemaSql('shelf_dev'));
    try {
      const schemas = (await db.query(
        `select distinct table_schema as s from information_schema.tables where table_schema not in ('pg_catalog', 'information_schema')`,
      )).rows.map((r) => r.s);
      assert.deepEqual(schemas, ['shelf_dev']);
      const fns = (await db.query(
        `select distinct n.nspname as s from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname like 'shelf%'`,
      )).rows.map((r) => r.s);
      assert.deepEqual(fns, ['shelf_dev']);
      await db.exec('set search_path = shelf_dev');
      const r = await sync(db);
      assert.equal(r.finish.ok, true);
      assert.equal((await summary(db)).net_sales, 122);
    } finally {
      await db.close();
    }
    assert.throws(() => devSchemaSql('public'), /must start with shelf_/);
  });
});

// ---------------------------------------------------------------- the workflow as built

describe('Shopify sync workflow (Code nodes and expressions as built)', () => {
  const { execFileSync } = require('node:child_process');
  const ROOT = path.join(__dirname, '..');
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  let wf;

  before(() => {
    execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'build-workflows.js'), '--only=shopify-sync'], {
      env: { ...process.env, SUPABASE_URL: 'https://test.supabase.co', CONFIG_SHEET_ID: 'test-sheet',
        SHOPIFY_SHOP: 'stand-in-dev.myshopify.com', SHOPIFY_SYNC_SCHEMA: 'shelf_standin' },
      stdio: 'pipe',
    });
    wf = JSON.parse(fs.readFileSync(path.join(ROOT, 'n8n', 'workflows', 'shopify-sync.json'), 'utf8'));
  });

  /** Runs Code nodes and evaluates expressions with n8n's $(), $input and $runIndex. */
  function runner() {
    const out = {};
    const runs = {};
    const node = (name) => {
      const n = wf.nodes.find((x) => x.name === name);
      assert.ok(n, `node "${name}" exists`);
      return n;
    };
    const $ = (name) => ({
      get isExecuted() { return name in out; },
      first: () => {
        if (!(name in out)) throw new Error(`node "${name}" hasn't run`);
        return out[name][0];
      },
      all: () => out[name],
    });
    return {
      out,
      set: (name, jsons) => { out[name] = jsons.map((json) => ({ json })); },
      async code(name, input) {
        const runIndex = runs[name] ?? 0;
        runs[name] = runIndex + 1;
        const fn = new AsyncFunction('$input', '$', '$runIndex', 'Buffer', node(name).parameters.jsCode);
        out[name] = await fn({ first: () => input[0], all: () => input }, $, runIndex, Buffer);
        return out[name];
      },
      expr(name, param, json) {
        const p = param.split('.').reduce((o, k) => o[k], node(name).parameters);
        const body = (typeof p === 'object' ? p.conditions[0].leftValue : p).replace(/^=\{\{\s*/, '').replace(/\s*\}\}$/, '');
        return new Function('$json', '$', `return (${body});`)(json, $);
      },
    };
  }

  const opReply = (status, url = null) => ({ data: { bulkOperation: { id: 'gid://shopify/BulkOperation/7', status, objectCount: '3', url } } });
  const started = { data: { bulkOperationRunQuery: { bulkOperation: { id: 'gid://shopify/BulkOperation/7', status: 'CREATED' }, userErrors: [] } } };
  const SHOP = { data: { shop: { name: 'Test Store', ianaTimezone: 'America/New_York', currencyCode: 'USD' } } };

  /** Walks the workflow the way n8n would, one branch decision at a time. */
  async function walk(db, { orders = ORDERS, refunds = REFUNDS, ordersUrl = 'https://files/orders.jsonl' } = {}) {
    const r = runner();
    const [config] = await r.code('Config', [{ json: { body: {} } }]);
    assert.equal(config.json.manual, true);
    r.set('Get token', [{ access_token: 'stand-in-token' }]);
    r.set('Read shop', [SHOP]);
    const [shop] = await r.code('Shop details', r.out['Read shop']);
    const beginArgs = JSON.parse(r.expr('Start sync', 'jsonBody', shop.json));
    const begin = await call(db, 'sync_begin', beginArgs);
    r.set('Start sync', [begin]);
    if (!r.expr('Due?', 'conditions', begin)) return { r, begin };

    // Catalog: started, still running once, then done.
    let [s] = await r.code('Catalog export started', [{ json: started }]);
    [s] = await r.code('Catalog status', [{ json: opReply('RUNNING') }]);
    assert.equal(r.expr('Catalog still running?', 'conditions', s.json), true);
    assert.equal(s.json.body.variables.id, 'gid://shopify/BulkOperation/7');
    [s] = await r.code('Catalog status', [{ json: opReply('COMPLETED', 'https://files/catalog.jsonl') }]);
    assert.equal(r.expr('Catalog still running?', 'conditions', s.json), false);
    r.set('Download catalog', [{ data: CATALOG }]);
    const [cat] = await r.code('Read catalog', r.out['Download catalog']);
    await call(db, 'sync_catalog', JSON.parse(r.expr('Save catalog', 'jsonBody', cat.json)).valueOf());

    // Orders
    const [exp] = await r.code('Build orders export', [{ json: {} }]);
    assert.match(exp.json.body.variables.query, /orders/);
    await r.code('Orders export started', [{ json: started }]);
    [s] = await r.code('Orders status', [{ json: opReply('COMPLETED', ordersUrl) }]);
    assert.equal(r.expr('Orders still running?', 'conditions', s.json), false);
    if (r.expr('Orders to download?', 'conditions', s.json)) {
      r.set('Download orders', [{ data: orders }]);
      const items = await r.code('Read orders', r.out['Download orders']);
      if (r.expr('Refunds to read?', 'conditions', items[0].json)) r.set('Read refunds', refunds);
      const batches = await r.code('Build order batches', items);
      if (r.expr('Orders to save?', 'conditions', batches[0].json)) {
        const saved = [];
        for (const b of batches) saved.push(await call(db, 'sync_orders', JSON.parse(r.expr('Save orders', 'jsonBody', b.json))));
        r.set('Save orders', saved);
      }
    }
    const [sum] = await r.code('Sum up', [{ json: {} }]);
    const finish = await call(db, 'sync_finish', JSON.parse(r.expr('Finish sync', 'jsonBody', sum.json)));
    return { r, begin, finish, sum: sum.json };
  }

  test('a full run, from token to sync_finish, gives the same totals', async () => {
    const db = await emptyDb();
    try {
      const { finish, sum } = await walk(db);
      assert.equal(finish.ok, true);
      assert.equal(finish.detail.orders, 4);
      assert.deepEqual(sum.detail, { batches: 1, test_orders: 1, orders_saved: 4 });
      assert.equal((await summary(db)).net_sales, 122);
      assert.equal((await one(db, 'select count(*)::int as n from refund_lines')).n, 1);
    } finally {
      await db.close();
    }
  });

  test('nothing changed since the last sync: no download, the day still closes', async () => {
    const db = await emptyDb();
    try {
      const { finish, sum, r } = await walk(db, { ordersUrl: null });
      assert.equal(finish.ok, true);
      assert.ok(!('Download orders' in r.out));
      assert.deepEqual(sum.detail, { batches: 0, test_orders: 0, orders_saved: 0 });
    } finally {
      await db.close();
    }
  });

  test('orders with no refunds skip the refund requests', async () => {
    const db = await emptyDb();
    try {
      const noRefunds = ORDERS.replace(/"refunds":\[\{[^\]]*\}\]/, '"refunds":[]');
      const { r } = await walk(db, { orders: noRefunds, refunds: [] });
      assert.ok(!('Read refunds' in r.out));
      assert.equal((await one(db, 'select count(*)::int as n from refund_lines')).n, 0);
    } finally {
      await db.close();
    }
  });

  test('a failed export stops the run with Shopify\'s reason', async () => {
    const r = runner();
    r.set('Catalog export started', [{ id: 'gid://shopify/BulkOperation/7' }]);
    await assert.rejects(r.code('Catalog status', [{ json: opReply('FAILED') }]), /Catalog export: failed/);
  });

  test('settings, credentials and the public copy', () => {
    const config = wf.nodes.find((n) => n.name === 'Config').parameters.jsCode;
    assert.match(config, /"schema": "shelf"/, 'the public copy syncs into shelf');
    assert.match(config, /"shop": "YOUR-STORE.myshopify.com"/);
    const text = JSON.stringify(wf);
    assert.ok(!text.includes('stand-in-dev'));
    assert.ok(!text.includes('shelf_standin'));
    const token = wf.nodes.find((n) => n.name === 'Get token').parameters;
    assert.equal(token.genericAuthType, 'httpCustomAuth');
    assert.match(token.url, /\/admin\/oauth\/access_token/);
    for (const n of wf.nodes.filter((x) => /Start sync|Save|Finish sync/.test(x.name))) {
      assert.deepEqual(n.parameters.headerParameters.parameters.map((h) => h.value), Array(2).fill("={{ $('Config').first().json.schema }}"));
    }
    const cron = wf.nodes.find((n) => n.name === 'Every hour').parameters.rule.interval[0].expression;
    assert.equal(cron, '30 * * * *');
  });
});
