// The metric SQL must return exactly what the generator knows to be true.
// If these pass, every number a report shows is backed by a tested query.

const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const { createTestDb } = require('./helpers/db');
const { periodTotals } = require('../generator/truth');
const { addDays } = require('../generator/dates');

let ctx;
before(async () => {
  ctx = await createTestDb();
});
after(async () => {
  await ctx.db.close();
});

const KPI_FIELDS = [
  'orders', 'units', 'gross_sales', 'discounts', 'returns', 'net_sales', 'cogs', 'gross_profit',
  'aov', 'gross_margin_pct', 'discount_rate_pct', 'refund_rate_pct', 'returning_customer_pct', 'new_customer_orders',
];

function assertKpis(actual, expected, label) {
  for (const f of KPI_FIELDS) assert.equal(actual[f], expected[f], `${label}: ${f}`);
}

describe('core metrics match the generator', () => {
  test('daily_sales matches every day of the year', async () => {
    const { truth, rows } = ctx;
    const sql = await rows(
      `select day::text as day, orders, units, gross_sales, discounts, returns, net_sales, cogs
       from daily_sales($1::date, $2::date)`,
      [truth.window.from, truth.window.to],
    );
    assert.equal(sql.length, 365);
    sql.forEach((row, i) => assert.deepEqual(row, truth.daily[i], `day ${row.day}`));
  });

  test('period_summary matches whole-year totals', async () => {
    const { truth, rows } = ctx;
    const [sql] = await rows('select * from period_summary($1::date, $2::date)', [truth.window.from, truth.window.to]);
    assertKpis(sql, truth.totals, 'year');
  });

  test('period_summary filtered to one SKU matches', async () => {
    const { ds, truth, rows } = ctx;
    const from = addDays(truth.window.to, -29);
    const [sql] = await rows('select * from period_summary($1::date, $2::date, $3::text[])', [
      from, truth.window.to, ['HS-SER-VTC'],
    ]);
    assertKpis(sql, periodTotals(ds, from, truth.window.to, ['HS-SER-VTC']), 'serum last 30 days');
  });

  test('compare_periods: last 7 days vs the 7 before', async () => {
    const { ds, truth, rows } = ctx;
    const end = truth.window.to;
    const cur = periodTotals(ds, addDays(end, -6), end);
    const prev = periodTotals(ds, addDays(end, -13), addDays(end, -7));
    const sql = await rows('select * from compare_periods($1::date, $2::date, $3::date, $4::date)', [
      addDays(end, -6), end, addDays(end, -13), addDays(end, -7),
    ]);
    const net = sql.find((r) => r.metric === 'net_sales');
    assert.equal(net.current_value, cur.net_sales);
    assert.equal(net.previous_value, prev.net_sales);
    assert.equal(net.change_pct, Math.round(((cur.net_sales - prev.net_sales) / prev.net_sales) * 1000) / 10);
    const orders = sql.find((r) => r.metric === 'orders');
    assert.equal(orders.change, cur.orders - prev.orders);
    assert.equal(sql.length, 10);
  });

  test('product_performance: per-SKU numbers add up and match', async () => {
    const { ds, truth, rows } = ctx;
    const from = addDays(truth.window.to, -27);
    const sql = await rows('select * from product_performance($1::date, $2::date)', [from, truth.window.to]);
    const total = periodTotals(ds, from, truth.window.to);
    const sum = sql.reduce((a, r) => a + r.net_sales, 0);
    assert.equal(Math.round(sum * 100) / 100, total.net_sales);
    for (const r of sql) {
      const t = periodTotals(ds, from, truth.window.to, [r.sku]);
      assert.equal(r.units, t.units, `${r.sku} units`);
      assert.equal(r.net_sales, t.net_sales, `${r.sku} net_sales`);
    }
    assert.equal(sql[0].rank, 1);
  });

  test('product_performance hides bundles before they launched', async () => {
    const { truth, rows } = ctx;
    const launch = truth.storylines.bundleLaunch.launchDay;
    const sql = await rows('select sku from product_performance($1::date, $2::date)', [
      addDays(launch, -30), addDays(launch, -1),
    ]);
    assert.equal(sql.length, 22);
    assert.ok(!sql.some((r) => r.sku.startsWith('HS-BND')));
  });

  test('inventory_status matches the last snapshot and recent demand', async () => {
    const { ds, truth, rows } = ctx;
    const sql = await rows('select * from inventory_status()');
    assert.equal(sql.length, 25);
    for (const r of sql) {
      const snap = ds.inventory.find((s) => s._sku === r.sku && s.snapshot_date === truth.window.to);
      assert.equal(r.available, snap.available, `${r.sku} available`);
      const t = periodTotals(ds, addDays(truth.window.to, -27), truth.window.to, [r.sku]);
      assert.equal(r.units_sold, t.units, `${r.sku} units_sold`);
    }
  });

  test('watchlist_check baseline is the same weekday over the previous 4 weeks', async () => {
    const { ds, truth, rows } = ctx;
    const day = truth.window.to;
    const [r] = await rows('select * from watchlist_check($1::date, $2::text[])', [day, ['HS-SER-VTC']]);
    const unitsOn = (d) => periodTotals(ds, d, d, ['HS-SER-VTC']).units;
    const baseline = [7, 14, 21, 28].map((n) => unitsOn(addDays(day, -n))).reduce((a, b) => a + b, 0) / 4;
    assert.equal(r.units, unitsOn(day));
    assert.equal(r.baseline_units, Math.round(baseline * 100) / 100);
  });
});

describe('planted storylines are visible through the SQL', () => {
  test('vitamin C serum is the top product in first orders and keeps growing', async () => {
    const { truth, rows } = ctx;
    const hero = truth.storylines.heroSerum;
    const sql = await rows('select * from new_customer_products($1::date, $2::date)', [truth.window.from, truth.window.to]);
    assert.equal(sql[0].sku, hero.sku);
    assert.equal(sql[0].share_pct, hero.firstOrderSharePct);
    assert.ok(hero.firstOrderSharePct > 40, `serum in ${hero.firstOrderSharePct}% of first orders`);
    assert.ok(hero.unitsLast90Days > hero.unitsFirst90Days * 1.3, 'serum grew across the year');
  });

  test('SPF sells far more in summer, rich moisturizers more in winter', async () => {
    const { truth, rows } = ctx;
    const s = truth.storylines.seasonality;
    const unitsByMonth = async (skus) =>
      rows(
        `select extract(month from day)::int as m, sum(units)::int as units
         from daily_sales($1::date, $2::date, $3::text[]) group by 1`,
        [truth.window.from, truth.window.to, skus],
      );
    const sum = (list, months) => list.filter((r) => months.includes(r.m)).reduce((a, r) => a + r.units, 0);
    const spf = await unitsByMonth(s.spfSkus);
    const moist = await unitsByMonth(s.winterSkus);
    assert.equal(sum(spf, [6, 7, 8]), s.spfUnitsSummer);
    assert.equal(sum(spf, [12, 1, 2]), s.spfUnitsWinter);
    assert.ok(s.spfUnitsSummer > s.spfUnitsWinter * 3, 'SPF summer vs winter');
    assert.equal(sum(moist, [12, 1, 2]), s.moisturizerUnitsWinter);
    assert.ok(s.moisturizerUnitsWinter > s.moisturizerUnitsSummer * 1.3, 'moisturizer winter vs summer');
  });

  test('night cream sells less after the price increase', async () => {
    const { truth, rows } = ctx;
    const nc = truth.storylines.nightCreamPriceIncrease;
    const perDay = async (w) => {
      const [r] = await rows('select units, (($2::date - $1::date) + 1) as days from period_summary($1::date, $2::date, $3::text[])', [
        w.from, w.to, [nc.sku],
      ]);
      return Math.round((r.units / r.days) * 100) / 100;
    };
    assert.equal(await perDay(nc.before), nc.unitsPerDayBefore);
    assert.equal(await perDay(nc.after), nc.unitsPerDayAfter);
    assert.ok(nc.changePct <= -20, `night cream changed ${nc.changePct}%`);
  });

  test('gentle cleanser stockout shows up as zero stock and zero sales', async () => {
    const { truth, rows } = ctx;
    const so = truth.storylines.cleanserStockout;
    assert.ok(so.days >= 7 && so.days <= 12, `stockout lasted ${so.days} days`);
    const [inv] = await rows(
      `select * from inventory_status($1::date, 28) where sku = $2`,
      [so.lastDay, so.sku],
    );
    assert.equal(inv.stockout_days, so.days);
    assert.equal(inv.available, 0);
    // After the day it ran out, nothing sells until the restock.
    const sales = await rows('select units from daily_sales($1::date, $2::date, $3::text[])', [
      addDays(so.firstDay, 1), so.lastDay, [so.sku],
    ]);
    assert.ok(sales.every((r) => r.units === 0));
    const [alert] = await rows('select * from watchlist_check($1::date, $2::text[])', [addDays(so.firstDay, 1), [so.sku]]);
    assert.equal(alert.units, 0);
    assert.equal(alert.change_pct, -100);
  });

  test('bundle launch lifts AOV', async () => {
    const { truth, rows } = ctx;
    const b = truth.storylines.bundleLaunch;
    const [pre] = await rows('select aov from period_summary($1::date, $2::date)', [b.before.from, b.before.to]);
    const [post] = await rows('select aov from period_summary($1::date, $2::date)', [b.after.from, b.after.to]);
    assert.equal(pre.aov, b.aovBefore);
    assert.equal(post.aov, b.aovAfter);
    assert.ok(post.aov > pre.aov * 1.08, `AOV ${pre.aov} -> ${post.aov}`);
  });

  test('BFCM discounting dents gross margin', async () => {
    const { truth, rows } = ctx;
    const bf = truth.storylines.bfcm;
    assert.ok(bf, 'BFCM falls inside the window');
    const [during] = await rows('select * from period_summary($1::date, $2::date)', [bf.from, bf.to]);
    const [before] = await rows('select * from period_summary($1::date, $2::date)', [bf.before.from, bf.before.to]);
    assertKpis(during, bf.summary, 'BFCM');
    assertKpis(before, bf.beforeSummary, 'pre-BFCM');
    assert.ok(during.discount_rate_pct > 18, `discount rate ${during.discount_rate_pct}%`);
    assert.ok(before.gross_margin_pct - during.gross_margin_pct >= 5, 'margin drop of at least 5 points');
  });
});

describe('shared Supabase project safety', () => {
  test('migrations create nothing outside the shelf schema', async () => {
    const tables = await ctx.rows(
      `select table_schema, table_name from information_schema.tables
       where table_schema not in ('shelf', 'pg_catalog', 'information_schema')`,
    );
    const functions = await ctx.rows(
      `select n.nspname, p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname not in ('shelf', 'pg_catalog', 'information_schema')`,
    );
    assert.deepEqual(tables, []);
    assert.deepEqual(functions, []);
  });

  test('reset_demo_data refuses to wipe a real store', async () => {
    const { db } = ctx;
    await db.exec("update store_settings set shop_name = 'Real Client Co'");
    await assert.rejects(db.exec('select reset_demo_data()'), /only runs on the Halden Skin demo store/);
    await db.exec("update store_settings set shop_name = 'Halden Skin'");
  });
});

describe('generator', () => {
  test('same seed and end date produce identical data', () => {
    const { generate } = require('../generator/generate');
    const a = generate({ endDate: '2026-12-06' });
    const b = generate({ endDate: '2026-12-06' });
    assert.equal(JSON.stringify(a.orders), JSON.stringify(b.orders));
    assert.equal(JSON.stringify(a.inventory), JSON.stringify(b.inventory));
  });

  test('the gentle cleanser is the only product that ever runs out', () => {
    const skus = new Set(ctx.ds.inventory.filter((s) => s.available === 0).map((s) => s._sku));
    assert.deepEqual([...skus], ['HS-CLN-GEL']);
  });

  test('a later end date keeps the history and the storylines exactly the same', () => {
    const { generate } = require('../generator/generate');
    const { computeGroundTruth } = require('../generator/truth');
    const later = generate({ endDate: '2027-02-15' });
    const upTo = (rows, key = '_day') => JSON.stringify(rows.filter((r) => r[key] <= ctx.truth.window.to));
    assert.equal(upTo(later.orders), JSON.stringify(ctx.ds.orders));
    assert.equal(upTo(later.orderLines), JSON.stringify(ctx.ds.orderLines));
    assert.equal(upTo(later.refundLines), JSON.stringify(ctx.ds.refundLines));
    assert.equal(upTo(later.inventory, 'snapshot_date'), JSON.stringify(ctx.ds.inventory));
    const s = computeGroundTruth(later).storylines;
    assert.deepEqual(s.cleanserStockout, ctx.truth.storylines.cleanserStockout);
    assert.deepEqual(s.nightCreamPriceIncrease, ctx.truth.storylines.nightCreamPriceIncrease);
    assert.equal(s.bfcm.from, ctx.truth.storylines.bfcm.from);
  });

  test('customers are fake: every email is on example.com', () => {
    assert.ok(ctx.ds.customers.every((c) => c.email.endsWith('@example.com')));
  });
});
