// Scheduled reports: send-once claims, and the numbers behind the daily pulse.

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

const pctChange = (cur, prev) => (prev ? Math.round(((cur - prev) / Math.abs(prev)) * 1000) / 10 : null);

async function claim(kind, day, manual = false) {
  const [r] = await ctx.rows('select claim_report_run($1, $2::date, $3) as c', [kind, day, manual]);
  return r.c;
}
async function finish(id, status) {
  await ctx.rows('select finish_report_run($1, $2)', [id, status]);
}

describe('report runs: each scheduled report goes out once', () => {
  test('a second claim for the same day is refused while the first is running', async () => {
    const first = await claim('daily_pulse', '2026-01-10');
    const second = await claim('daily_pulse', '2026-01-10');
    assert.equal(first.claimed, true);
    assert.equal(second.claimed, false);
    assert.equal(second.status, 'claimed');
  });

  test('a held report (data not ready) is retried, a sent one never again', async () => {
    const first = await claim('daily_pulse', '2026-01-11');
    await finish(first.run_id, 'held');
    const retry = await claim('daily_pulse', '2026-01-11');
    assert.equal(retry.claimed, true);
    assert.equal(retry.run_id, first.run_id);
    await finish(retry.run_id, 'sent');
    const again = await claim('daily_pulse', '2026-01-11');
    assert.deepEqual(again, { claimed: false, run_id: null, status: 'sent' });
    const [row] = await ctx.rows('select attempts from report_runs where id = $1', [first.run_id]);
    assert.equal(row.attempts, 2);
  });

  test('a failing report stops retrying after 3 attempts', async () => {
    let c = await claim('daily_pulse', '2026-01-12');
    for (let i = 0; i < 2; i += 1) {
      await finish(c.run_id, 'failed');
      c = await claim('daily_pulse', '2026-01-12');
      assert.equal(c.claimed, true, `retry ${i + 1}`);
    }
    await finish(c.run_id, 'failed');
    assert.equal((await claim('daily_pulse', '2026-01-12')).claimed, false);
  });

  test('manual "run now" requests always run and never block the scheduled one', async () => {
    const m1 = await claim('daily_pulse', '2026-01-13', true);
    const m2 = await claim('daily_pulse', '2026-01-13', true);
    assert.ok(m1.claimed && m2.claimed && m1.run_id !== m2.run_id);
    assert.equal((await claim('daily_pulse', '2026-01-13')).claimed, true);
  });

  test('daily pulse and weekly report are tracked separately', async () => {
    assert.equal((await claim('daily_pulse', '2026-01-14')).claimed, true);
    assert.equal((await claim('weekly_report', '2026-01-14')).claimed, true);
  });
});

describe('store_clock', () => {
  test('reports the store timezone and last synced day', async () => {
    const [r] = await ctx.rows('select store_clock() as c');
    assert.equal(r.c.timezone, 'America/New_York');
    assert.equal(r.c.data_through, ctx.truth.window.to);
    assert.ok(r.c.local_hour >= 0 && r.c.local_hour <= 23);
  });
});

describe('daily_pulse numbers match the generator', () => {
  async function pulse(day, lowStockDays = 14) {
    const [r] = await ctx.rows('select daily_pulse($1::date, $2) as p', [day, lowStockDays]);
    return r.p;
  }

  test('yesterday, last week and the 28-day average', async () => {
    const { ds, truth } = ctx;
    const day = truth.window.to;
    const p = await pulse(day);
    const y = periodTotals(ds, day, day);
    const lw = periodTotals(ds, addDays(day, -7), addDays(day, -7));
    const t28 = periodTotals(ds, addDays(day, -28), addDays(day, -1));

    assert.equal(p.day, day);
    assert.equal(p.yesterday.net_sales, y.net_sales);
    assert.equal(p.yesterday.orders, y.orders);
    assert.equal(p.yesterday.aov, y.aov);
    assert.equal(p.same_day_last_week.net_sales, lw.net_sales);
    assert.equal(p.vs_last_week.net_sales.change_pct, pctChange(y.net_sales, lw.net_sales));
    assert.equal(p.vs_last_week.orders.change, y.orders - lw.orders);
    assert.equal(p.trailing_28_days.avg_daily_net_sales, Math.round((t28.net_sales / 28) * 100) / 100);
    assert.equal(p.vs_28_day_avg.net_sales_pct, pctChange(y.net_sales, t28.net_sales / 28));
  });

  test('month to date against the same days last month', async () => {
    const { ds, truth } = ctx;
    const day = truth.window.to; // 2026-12-06
    const p = await pulse(day);
    const mtd = periodTotals(ds, '2026-12-01', day);
    const prev = periodTotals(ds, '2026-11-01', '2026-11-06');
    assert.equal(p.month_to_date.net_sales, mtd.net_sales);
    assert.equal(p.month_to_date.prev_to, '2026-11-06');
    assert.equal(p.month_to_date.prev_net_sales, prev.net_sales);
    assert.equal(p.month_to_date.net_sales_change_pct, pctChange(mtd.net_sales, prev.net_sales));
  });

  test('month to date on the 31st compares with all of a shorter month', async () => {
    const p = await pulse('2026-03-31');
    assert.equal(p.month_to_date.prev_from, '2026-02-01');
    assert.equal(p.month_to_date.prev_to, '2026-02-28');
  });

  test('top products are the day\'s five best sellers by net sales', async () => {
    const { ds, truth } = ctx;
    const day = truth.window.to;
    const p = await pulse(day);
    const expected = ds.variants
      .map((v) => ({ sku: v.sku, ...periodTotals(ds, day, day, [v.sku]) }))
      .filter((t) => t.units > 0)
      .sort((a, b) => b.net_sales - a.net_sales || a.sku.localeCompare(b.sku))
      .slice(0, 5);
    assert.deepEqual(p.top_products.map((t) => [t.sku, t.net_sales]), expected.map((t) => [t.sku, t.net_sales]));
  });

  test('the cleanser shows as out of stock during its stockout', async () => {
    const so = ctx.truth.storylines.cleanserStockout;
    const p = await pulse(addDays(so.firstDay, 2));
    const cleanser = p.low_stock.find((s) => s.sku === so.sku);
    assert.ok(cleanser, 'cleanser listed');
    assert.equal(cleanser.available, 0);
    assert.equal(p.low_stock[0].available, 0, 'out-of-stock items come first');
  });

  test('movers only lists big swings on products that normally sell', async () => {
    const p = await pulse(ctx.truth.window.to);
    for (const m of p.movers) {
      assert.ok(m.baseline_units >= 3);
      assert.ok(Math.abs(m.change_pct) >= 50);
    }
    assert.ok(p.movers.length <= 3);
  });
});
