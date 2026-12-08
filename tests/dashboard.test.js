// The dashboard's SQL: every chart point and tile must add up to the same
// numbers as the tested metric functions and the generator's ground truth.
// Demo data runs through 2026-12-06 (New York time).

const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const { createTestDb } = require('./helpers/db');
const { periodTotals } = require('../generator/truth');

let ctx;
before(async () => { ctx = await createTestDb(); });
after(async () => { await ctx.db.close(); });

const call = async (fn, ...args) => {
  const ph = args.map((a, i) => `$${i + 1}${typeof a === 'object' ? '::jsonb' : ''}`).join(', ');
  const res = await ctx.db.query(`select ${fn}(${ph}) as r`, args.map((a) => (typeof a === 'object' ? JSON.stringify(a) : a)));
  return res.rows[0].r;
};
const n = (v) => (v === null || v === undefined ? v : Number(v));
const sum = (xs) => Math.round(xs.reduce((a, b) => a + n(b), 0) * 100) / 100;

describe('dashboard_series', () => {
  test('picks days up to about 3 months, then weeks, then months', async () => {
    const grain = async (d) => (await ctx.db.query('select dashboard_grain($1) as g', [d])).rows[0].g;
    assert.equal(await grain(7), 'day');
    assert.equal(await grain(92), 'day');
    assert.equal(await grain(93), 'week');
    assert.equal(await grain(371), 'week');
    assert.equal(await grain(372), 'month');
  });

  test('daily points match the ground truth', async () => {
    const { truth, rows } = ctx;
    const pts = await rows(`select bucket::text as day, orders, units, gross_sales, discounts, returns, net_sales
                            from dashboard_series('2026-11-01', '2026-11-30', 'day')`);
    assert.equal(pts.length, 30);
    for (const p of pts) {
      const t = truth.daily.find((d) => d.day === p.day);
      for (const k of ['orders', 'units', 'gross_sales', 'discounts', 'returns', 'net_sales']) assert.equal(p[k], t[k], `${p.day} ${k}`);
    }
  });

  test('each weekly point is a period summary of its own days, partial weeks marked', async () => {
    const { ds, rows } = ctx;
    const pts = await rows(`select bucket::text as bucket, b_from::text as b_from, b_to::text as b_to, partial,
                                   orders, net_sales, gross_profit, aov, gross_margin_pct, discount_rate_pct,
                                   new_customer_orders, returning_orders
                            from dashboard_series('2026-09-03', '2026-12-06', 'week')`);
    assert.equal(pts[0].bucket, '2026-08-31', 'weeks start on Monday');
    assert.equal(pts[0].b_from, '2026-09-03');
    assert.equal(pts[0].partial, true);
    assert.equal(pts[1].partial, false);
    assert.equal(pts.at(-1).b_to, '2026-12-06');
    assert.equal(pts.at(-1).partial, false, 'Dec 6 2026 is a Sunday, so the last week is whole');
    for (const p of pts) {
      const t = periodTotals(ds, p.b_from, p.b_to);
      for (const k of ['orders', 'net_sales', 'gross_profit', 'aov', 'gross_margin_pct', 'discount_rate_pct', 'new_customer_orders']) {
        assert.equal(p[k], t[k], `${p.bucket} ${k}`);
      }
      assert.equal(p.new_customer_orders + p.returning_orders, p.orders, `${p.bucket} new + returning`);
      if (!p.partial) {
        const [ps] = await rows('select returning_customer_pct from period_summary($1::date, $2::date)', [p.b_from, p.b_to]);
        assert.equal(Math.round((p.returning_orders / p.orders) * 1000) / 10, ps.returning_customer_pct, `${p.bucket} returning %`);
      }
    }
  });

  test('monthly points cut by the range are partial, and a SKU filter matches period_summary', async () => {
    const { rows } = ctx;
    const pts = await rows(`select bucket::text as bucket, partial, orders, net_sales, new_customer_orders
                            from dashboard_series('2026-01-15', '2026-03-10', 'month', array['HS-SER-VTC'])`);
    assert.deepEqual(pts.map((p) => [p.bucket, p.partial]), [['2026-01-01', true], ['2026-02-01', false], ['2026-03-01', true]]);
    const [ps] = await rows(`select orders, net_sales, new_customer_orders from period_summary('2026-01-15', '2026-03-10', array['HS-SER-VTC'])`);
    assert.equal(sum(pts.map((p) => p.net_sales)), ps.net_sales);
    assert.equal(sum(pts.map((p) => p.orders)), ps.orders);
    assert.equal(sum(pts.map((p) => p.new_customer_orders)), ps.new_customer_orders);
  });
});

describe('dashboard_overview', () => {
  test('last 30 days by default, KPIs vs the 30 days before, daily series for both', async () => {
    const o = await call('dashboard_overview', {});
    assert.equal(o.period.period, 'last_30_days');
    assert.equal(o.period.from, '2026-11-07');
    assert.equal(o.period.to, '2026-12-06');
    assert.equal(o.compared_with.from, '2026-10-08');
    assert.equal(o.compared_with.to, '2026-11-06');
    assert.equal(o.grain, 'day');
    assert.equal(o.store.name, 'Halden Skin');
    assert.equal(o.store.data_through, '2026-12-06');
    assert.equal(o.store.history_starts, '2025-12-07');
    assert.equal(o.series.length, 30);
    assert.equal(o.previous_series.length, 30);

    const cur = periodTotals(ctx.ds, '2026-11-07', '2026-12-06');
    const prev = periodTotals(ctx.ds, '2026-10-08', '2026-11-06');
    const kpi = Object.fromEntries(o.kpis.map((k) => [k.metric, k]));
    for (const m of ['net_sales', 'orders', 'aov', 'gross_margin_pct', 'discount_rate_pct', 'returning_customer_pct']) {
      assert.equal(n(kpi[m].current), cur[m], `${m} now`);
      assert.equal(n(kpi[m].previous), prev[m], `${m} before`);
    }
    assert.equal(sum(o.series.map((p) => p.net_sales)), cur.net_sales);
    assert.equal(sum(o.previous_series.map((p) => p.net_sales)), prev.net_sales);
  });

  test('last month compares with the month before; long ranges switch to weeks and months', async () => {
    let o = await call('dashboard_overview', { period: 'last_month' });
    assert.deepEqual([o.period.from, o.period.to], ['2026-11-01', '2026-11-30']);
    assert.deepEqual([o.compared_with.from, o.compared_with.to], ['2026-10-01', '2026-10-31']);

    o = await call('dashboard_overview', { period: 'custom', from: '2026-06-01', to: '2026-11-30' });
    assert.equal(o.grain, 'week');

    o = await call('dashboard_overview', { period: 'all_time' });
    assert.equal(o.grain, 'week', 'a year of history is 53 weekly points');
    assert.equal(o.compared_with, null, 'nothing before the first day of history');
    assert.ok(o.kpis.every((k) => k.previous === null));
    assert.equal(n(o.kpis.find((k) => k.metric === 'net_sales').current), ctx.truth.totals.net_sales);
    assert.equal(o.series[0].partial, true, 'history starts on Sunday Dec 7 2025');
    assert.equal(o.previous_series.length, 0);
  });

  test('last 90 days is a dashboard preset on top of the Slack ones', async () => {
    const o = await call('dashboard_overview', { period: 'last_90_days' });
    assert.equal(o.period.period, 'last_90_days');
    assert.deepEqual([o.period.from, o.period.to, o.period.days], ['2026-09-08', '2026-12-06', 90]);
    assert.deepEqual([o.compared_with.from, o.compared_with.to], ['2026-06-10', '2026-09-07']);
    assert.equal(o.grain, 'day');
    assert.equal(o.series.length, 90);
    const s = o.series.find((p) => p.orders > 0);
    assert.equal(n(s.returning_customer_pct), Math.round((s.returning_orders / s.orders) * 1000) / 10);
  });

  test('a period outside the history is an error with the reason', async () => {
    await assert.rejects(() => call('dashboard_overview', { period: 'custom', from: '2030-01-01', to: '2030-01-31' }), /No data for/);
  });
});

describe('dashboard_products', () => {
  test('every product with its sales, change, stock and a sparkline that adds up', async () => {
    const r = await call('dashboard_products', { period: 'last_30_days' }, 14);
    const cur = periodTotals(ctx.ds, '2026-11-07', '2026-12-06');
    assert.equal(r.products.length, 25);
    assert.equal(sum(r.products.map((p) => p.net_sales)), cur.net_sales);
    for (const p of r.products) {
      assert.equal(p.spark.length, 30, p.sku);
      assert.equal(sum(p.spark), n(p.net_sales), `${p.sku} sparkline`);
      assert.ok(['ok', 'low', 'out', 'unknown'].includes(p.stock));
    }
    const sorted = [...r.products].sort((a, b) => b.net_sales - a.net_sales);
    assert.deepEqual(r.products.map((p) => p.sku), sorted.map((p) => p.sku));
    const vc = r.products.find((p) => p.sku === 'HS-SER-VTC');
    const [pp] = await ctx.rows(`select net_sales from product_performance('2026-10-08', '2026-11-06') where sku = 'HS-SER-VTC'`);
    assert.equal(n(vc.previous_net_sales), pp.net_sales);
  });

  test('a long range gives weekly sparkline points', async () => {
    const r = await call('dashboard_products', { period: 'custom', from: '2026-06-01', to: '2026-11-29' }, 14);
    const p = r.products[0];
    assert.equal(r.grain, 'week');
    assert.equal(p.spark.length, 26);
    assert.equal(sum(p.spark), n(p.net_sales));
  });

  test('one product: its series, stock history and current stock', async () => {
    const r = await call('dashboard_product', { period: 'custom', from: '2026-07-01', to: '2026-07-31', sku: 'HS-CLN-GEL' }, 14);
    assert.equal(r.product.sku, 'HS-CLN-GEL');
    assert.equal(r.series.length, 31);
    assert.equal(r.stock_history.length, 31);
    const out = r.stock_history.filter((d) => d.available === 0).map((d) => d.day);
    assert.equal(out[0], '2026-07-06', 'the planted stockout');
    const [ps] = await ctx.rows(`select net_sales from period_summary('2026-07-01', '2026-07-31', array['HS-CLN-GEL'])`);
    assert.equal(sum(r.series.map((p) => p.net_sales)), ps.net_sales);
    assert.equal(r.stock.low_stock_days, 14);
    const kpi = Object.fromEntries(r.kpis.map((k) => [k.metric, k]));
    assert.equal(n(kpi.net_sales.current), ps.net_sales);
    const [pv] = await ctx.rows(`select net_sales from period_summary('2026-06-01', '2026-06-30', array['HS-CLN-GEL'])`);
    assert.equal(n(kpi.net_sales.previous), pv.net_sales, 'July compares with June');
    const all = await call('dashboard_product', { period: 'all_time', sku: 'HS-CLN-GEL' }, 14);
    assert.ok(all.kpis.every((k) => k.previous === null && k.change === null), 'nothing to compare all time with');
    await assert.rejects(() => call('dashboard_product', { sku: 'NOPE' }, 14), /No product with SKU "NOPE"/);
  });
});

describe('dashboard_stock', () => {
  test('days of cover per product, riskiest first, and stockout runs', async () => {
    const r = await call('dashboard_stock', 14, 90);
    assert.equal(r.as_of, '2026-12-06');
    assert.equal(r.products.length, 25);
    const rank = { out: 0, low: 1 };
    const order = r.products.map((p) => rank[p.status] ?? 2);
    assert.deepEqual(order, [...order].sort((a, b) => a - b));
    assert.equal(r.out_per_day.length, 90);
    assert.deepEqual(r.stockouts, [], 'the only stockout ever was in July');

    const long = await call('dashboard_stock', 14, 200);
    assert.equal(long.stockouts.length, 1);
    const [s] = long.stockouts;
    assert.equal(s.sku, 'HS-CLN-GEL');
    assert.equal(s.from, '2026-07-06');
    assert.equal(s.days, (Date.parse(s.to) - Date.parse(s.from)) / 864e5 + 1);
    assert.equal(sum(long.out_per_day.map((d) => d.products_out)), s.days);
  });
});

describe('dashboard_customers', () => {
  test('new vs returning, first purchases and discount codes add up', async () => {
    const r = await call('dashboard_customers', { period: 'last_month' });
    const cur = periodTotals(ctx.ds, '2026-11-01', '2026-11-30');
    assert.equal(r.totals.orders, cur.orders);
    assert.equal(r.totals.new_customer_orders, cur.new_customer_orders);
    assert.equal(n(r.totals.returning_customer_pct), cur.returning_customer_pct);
    assert.equal(r.previous_totals.orders, periodTotals(ctx.ds, '2026-10-01', '2026-10-31').orders);
    assert.equal(sum(r.series.map((p) => p.new_customer_orders)), cur.new_customer_orders);
    assert.equal(sum(r.series.map((p) => p.returning_orders)), cur.orders - cur.new_customer_orders);

    assert.ok(r.first_purchases.length > 0 && r.first_purchases.length <= 8);
    assert.ok(r.codes.length >= 1, 'BFCM codes in November');
    const [codes] = await ctx.rows(`select count(*)::int as orders, sum(total_discounts) as discounts from orders
                                    where cancelled_at is null and discount_code is not null
                                      and created_at >= local_start('2026-11-01') and created_at < local_start('2026-12-01')`);
    assert.equal(sum(r.codes.map((c) => c.orders)), codes.orders);
    assert.equal(sum(r.codes.map((c) => c.discounts)), codes.discounts);
  });
});

describe('dashboard_reports', () => {
  test('sent daily and weekly reports, newest first, with their write-ups', async () => {
    await ctx.db.query('delete from report_runs');
    const add = (kind, day, status, detail, finished) => ctx.db.query(
      `insert into report_runs (kind, report_date, status, detail, finished_at) values ($1, $2, $3, $4::jsonb, $5)`,
      [kind, day, status, JSON.stringify(detail), finished]);
    await add('daily_pulse', '2026-12-05', 'sent', { subject: 'Dec 5', summary: { headline: 'Quiet Friday' }, summary_source: 'ai' }, '2026-12-06 12:00+00');
    await add('weekly_report', '2026-11-30', 'sent', { subject: 'Week of Nov 30', summary: { what_happened: 'x' }, summary_source: 'fallback' }, '2026-12-07 13:00+00');
    await add('daily_pulse', '2026-12-06', 'held', {}, null);
    await add('alerts', '2026-12-06', 'sent', {}, '2026-12-07 11:00+00').catch(() => {});
    const r = await call('dashboard_reports', 40);
    assert.deepEqual(r.reports.map((x) => x.subject), ['Week of Nov 30', 'Dec 5']);
    assert.equal(r.reports[0].summary_source, 'fallback');
    assert.deepEqual(r.reports[1].summary, { headline: 'Quiet Friday' });
    await ctx.db.query('delete from report_runs');
  });
});
