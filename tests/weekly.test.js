// The weekly report: weekly_report() numbers against the generator, and the
// logic that runs inside n8n (facts, number check, fallback, charts, email).

const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const { createTestDb } = require('./helpers/db');
const { periodTotals } = require('../generator/truth');
const { addDays } = require('../generator/dates');
const pulse = require('../n8n/lib/pulse');
const weekly = require('../n8n/lib/weekly');

let ctx;
before(async () => {
  ctx = await createTestDb();
});
after(async () => {
  await ctx.db.close();
});

const cache = new Map();
async function report(weekStart, lowStockDays = 14) {
  const key = `${weekStart}/${lowStockDays}`;
  if (!cache.has(key)) {
    const [r] = await ctx.rows('select weekly_report($1::date, $2) as w', [weekStart, lowStockDays]);
    cache.set(key, r.w);
  }
  return cache.get(key);
}

const pctChange = (cur, prev) => (prev ? Math.round(((cur - prev) / Math.abs(prev)) * 1000) / 10 : null);
const quarter = (x) => Math.round(Math.round(x * 100) / 4) / 100; // weekly average of 4 weeks, to the cent
const cents = (x) => Math.round(x * 100);

// Weeks where the planted storylines show (all Monday to Sunday).
const LAST_WEEK = '2026-11-30';     // ends on the last day of the test data
const BFCM_WEEK = '2026-11-23';
const STOCKOUT_WEEK = '2026-07-06'; // cleanser out of stock Jul 6 to 15
const PRICE_WEEK = '2026-08-24';    // three weeks after the night cream price increase
const LAUNCH_WEEK = '2026-09-28';   // bundles launched Oct 3
const FIRST_WEEK = '2025-12-08';    // history starts Dec 7, so no full comparison yet
const PLAIN_WEEK = '2026-03-09';

describe('weekly_report numbers match the generator', () => {
  test('this week, last week and the 4-week average', async () => {
    const { ds } = ctx;
    const w = await report(LAST_WEEK);
    const to = addDays(LAST_WEEK, 6);
    const cur = periodTotals(ds, LAST_WEEK, to);
    const lw = periodTotals(ds, addDays(LAST_WEEK, -7), addDays(LAST_WEEK, -1));
    const b4 = periodTotals(ds, addDays(LAST_WEEK, -28), addDays(LAST_WEEK, -1));

    assert.deepEqual(w.week, { from: LAST_WEEK, to });
    assert.equal(w.this_week.net_sales, cur.net_sales);
    assert.equal(w.this_week.orders, cur.orders);
    assert.equal(w.this_week.aov, cur.aov);
    assert.equal(w.last_week_kpis.net_sales, lw.net_sales);
    assert.equal(w.vs_last_week.net_sales.change_pct, pctChange(cur.net_sales, lw.net_sales));
    assert.equal(w.four_week_avg.net_sales, quarter(b4.net_sales));
    assert.equal(w.vs_4_week_avg.net_sales_pct, pctChange(cur.net_sales, b4.net_sales / 4));
  });

  test('the daily series adds up to the week, next to the same days last week', async () => {
    const { ds } = ctx;
    const w = await report(LAST_WEEK);
    assert.equal(w.daily.length, 7);
    assert.equal(w.daily[0].day, LAST_WEEK);
    assert.equal(w.daily.reduce((s, d) => s + cents(d.net_sales), 0), cents(w.this_week.net_sales));
    const mon = periodTotals(ds, addDays(LAST_WEEK, -7), addDays(LAST_WEEK, -7));
    assert.equal(w.daily[0].last_week_net_sales, mon.net_sales);
  });

  test('the 12-week trend ends with this week and each bar is one full week', async () => {
    const { ds } = ctx;
    const w = await report(LAST_WEEK);
    assert.equal(w.weekly_trend.length, 12);
    const last = w.weekly_trend[11];
    assert.equal(last.week_start, LAST_WEEK);
    assert.equal(cents(last.net_sales), cents(w.this_week.net_sales));
    const first = w.weekly_trend[0];
    assert.equal(first.week_start, addDays(LAST_WEEK, -77));
    assert.equal(cents(first.net_sales), cents(periodTotals(ds, first.week_start, addDays(first.week_start, 6)).net_sales));
  });

  test('top products are the week\'s five best sellers by net sales', async () => {
    const { ds } = ctx;
    const w = await report(LAST_WEEK);
    const to = addDays(LAST_WEEK, 6);
    const expected = ds.variants
      .map((v) => ({ sku: v.sku, ...periodTotals(ds, LAST_WEEK, to, [v.sku]) }))
      .filter((t) => t.units > 0)
      .sort((a, b) => b.net_sales - a.net_sales || a.sku.localeCompare(b.sku))
      .slice(0, 5);
    assert.deepEqual(w.top_products.map((t) => [t.sku, t.net_sales]), expected.map((t) => [t.sku, t.net_sales]));
  });

  test('rising and falling products are real moves against their own 4-week average', async () => {
    const { ds } = ctx;
    for (const ws of [LAST_WEEK, STOCKOUT_WEEK, PRICE_WEEK]) {
      const w = await report(ws);
      for (const p of w.rising) assert.ok(p.net_sales_change_pct >= 20, `${ws} ${p.sku} rising`);
      for (const p of w.falling) assert.ok(p.net_sales_change_pct <= -20, `${ws} ${p.sku} falling`);
      for (const p of [...w.rising, ...w.falling]) {
        assert.ok(Math.abs(p.net_sales_change) >= 0.01 * w.this_week.net_sales, `${ws} ${p.sku} big enough`);
        const base = periodTotals(ds, addDays(ws, -28), addDays(ws, -1), [p.sku]);
        assert.equal(p.usual_net_sales, quarter(base.net_sales), `${ws} ${p.sku} usual`);
      }
    }
  });

  test('the cleanser stockout shows as a falling product with its days out of stock', async () => {
    const w = await report(STOCKOUT_WEEK);
    const sku = ctx.truth.storylines.cleanserStockout.sku;
    const cleanser = w.falling.find((p) => p.sku === sku);
    assert.ok(cleanser, 'cleanser is falling');
    assert.equal(cleanser.days_out_of_stock, 7);
    assert.deepEqual(w.stockouts.map((s) => [s.sku, s.days_out_of_stock]), [[sku, 7]]);
    assert.ok(w.low_stock.some((s) => s.sku === sku && s.available === 0));
  });

  test('the night cream decline comes with its price change', async () => {
    const w = await report(PRICE_WEEK);
    const cream = w.falling.find((p) => p.sku === 'HS-MOI-NGT');
    assert.ok(cream, 'night cream is falling');
    assert.deepEqual(cream.price_change, { on: '2026-08-04', from: 38, to: 46 });
  });

  test('launched bundles show as new products, other weeks have none', async () => {
    const w = await report(LAUNCH_WEEK);
    assert.deepEqual(w.new_products.map((p) => p.launched), ['2026-10-03', '2026-10-03', '2026-10-03']);
    assert.ok(w.new_products.every((p) => p.sku.startsWith('HS-BND-')));
    assert.deepEqual((await report(PRICE_WEEK)).new_products, []);
  });

  test('BFCM week: BFCM25 is the top discount code and the discount rate is high', async () => {
    const w = await report(BFCM_WEEK);
    assert.equal(w.discount_codes[0].code, 'BFCM25');
    assert.ok(w.this_week.discount_rate_pct > 8);
  });

  test('new customers: what they bought first, led by the hero serum', async () => {
    const w = await report(LAST_WEEK);
    assert.equal(w.new_customers.orders, w.this_week.new_customer_orders);
    assert.equal(w.new_customers.first_order_products[0].sku, 'HS-SER-VTC');
  });

  test('no comparison is made against weeks before the first sale', async () => {
    const w = await report(FIRST_WEEK);
    assert.equal(w.vs_4_week_avg, null);
    assert.equal(w.four_week_avg, null);
    assert.deepEqual(w.rising, []);
    assert.deepEqual(w.falling, []);
    assert.equal(w.weekly_trend.length, 1);
    assert.equal(w.same_week_last_year, null, 'demo history is about a year, so no full week a year ago');
    assert.equal((await report('2025-12-01')).vs_last_week, null);
  });
});

// ---------------------------------------------------------------- lib

function aiResponse(obj) {
  return { output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(obj) }] }] };
}

describe('weekly facts the AI sees', () => {
  test('are formatted from weekly_report() without changing any value', async () => {
    const w = await report(LAST_WEEK);
    const f = weekly.weeklyFacts(w, { low_stock_days: 14 });
    assert.equal(f.week, 'Nov 30 to Dec 6');
    assert.equal(f.net_sales.value, pulse.money(w.this_week.net_sales, 'USD'));
    assert.equal(f.net_sales.vs_last_week, pulse.signedPct(w.vs_last_week.net_sales.change_pct));
    assert.equal(f.net_sales.vs_4_week_average, pulse.signedPct(w.vs_4_week_avg.net_sales_pct));
    assert.equal(f.daily_net_sales.length, 7);
    assert.equal(f.top_products[0].product, w.top_products[0].title);
  });

  test('flag a promotion week so "vs last week" is not read as a real drop', async () => {
    const f = weekly.weeklyFacts(await report(LAST_WEEK), {});
    assert.match(f.comparison_note, /^Last week was a heavy promotion week/);
    const plain = weekly.weeklyFacts(await report(PRICE_WEEK), {});
    assert.equal(plain.comparison_note, undefined);
  });

  test('say when and how a price changed, and how long a product was out of stock', async () => {
    const price = weekly.weeklyFacts(await report(PRICE_WEEK), {});
    const cream = price.falling_products.find((p) => p.product === 'Overnight Renewal Night Cream');
    assert.equal(cream.price_change, 'price changed from $38.00 to $46.00 on Aug 4');
    const stock = weekly.weeklyFacts(await report(STOCKOUT_WEEK), {});
    assert.equal(stock.falling_products.find((p) => p.product === 'Gentle Gel Cleanser').days_out_of_stock, '7');
  });

  test('changes under 5% (or 1 pt) reach the AI as "steady", the email table keeps the exact figure', async () => {
    const w = await report(PLAIN_WEEK);
    assert.ok(Math.abs(w.vs_last_week.net_sales.change_pct) < 5, 'a plain week');
    const f = weekly.weeklyFacts(w, {});
    assert.equal(f.net_sales.vs_last_week, 'steady');
    const email = weekly.renderWeeklyEmail(w, f, { headline: 'h', what_happened: ['a'], why: ['b'], what_to_do: [] },
      { source: 'ai', data_through: w.store.data_through });
    assert.ok(email.html.includes(pulse.signedPct(w.vs_last_week.net_sales.change_pct)));
    assert.ok(email.subject.includes(`(${pulse.signedPct(w.vs_last_week.net_sales.change_pct)} vs last week)`));
  });

  test('the actions the AI may suggest are decided by code from the numbers', async () => {
    const stock = weekly.actionCandidates(await report(STOCKOUT_WEEK));
    assert.equal(stock[0], 'Reorder Gentle Gel Cleanser: it is out of stock.');
    const price = weekly.actionCandidates(await report(PRICE_WEEK));
    assert.ok(price.includes('Review the price of Overnight Renewal Night Cream: sales are down 43.8% vs its 4-week average since the price went from $38.00 to $46.00 on Aug 4.'));
    const promo = weekly.actionCandidates(await report(LAST_WEEK));
    assert.ok(promo.some((a) => a.startsWith('Check what discounts cost') && a.includes('BFCM25 was used on 124 orders')));
    assert.deepEqual(weekly.actionCandidates(await report(PLAIN_WEEK)), [], 'nothing to do in a plain week');
    const f = weekly.weeklyFacts(await report(PRICE_WEEK), {});
    assert.deepEqual(f.action_candidates, price);
  });

  test('leave out empty fields instead of sending nulls', async () => {
    const f = weekly.weeklyFacts(await report(FIRST_WEEK), {});
    assert.ok(!JSON.stringify(f).includes('null'));
    assert.equal(f.net_sales.vs_4_week_average, undefined);
    assert.deepEqual(weekly.compact({ a: null, b: [1, null], c: { d: undefined, e: 0 } }), { b: [1, null], c: { e: 0 } });
  });

  test('contain no customer details', async () => {
    const text = JSON.stringify(weekly.weeklyFacts(await report(LAST_WEEK), {}));
    assert.ok(!/@|example\.com/.test(text));
  });
});

describe('weekly number check', () => {
  test('a write-up that copies the facts passes, an invented number fails', async () => {
    const f = weekly.weeklyFacts(await report(PRICE_WEEK), {});
    const cream = f.falling_products.find((p) => p.product === 'Overnight Renewal Night Cream');
    const good = {
      headline: `Net sales reached ${f.net_sales.value} from ${f.orders.value} orders.`,
      what_happened: [`${cream.product} fell to ${cream.net_sales}, down ${cream.change.slice(1)} vs its 4-week average.`],
      why: [`Its price went from $38.00 to $46.00 on Aug 4, which likely cut demand.`],
      what_to_do: [`Review the price of ${cream.product}.`],
    };
    assert.deepEqual(weekly.checkWeeklyNumbers(good, f), { ok: true, unknown: [] });
    const bad = { ...good, why: ['Sales fell 87.65% because of 43,219 lost visitors.'] };
    assert.deepEqual(weekly.checkWeeklyNumbers(bad, f), { ok: false, unknown: [87.65, 43219] });
  });

  test('the code-written fallback passes its own check every storyline week', async () => {
    for (const ws of [LAST_WEEK, BFCM_WEEK, STOCKOUT_WEEK, PRICE_WEEK, LAUNCH_WEEK, FIRST_WEEK]) {
      const f = weekly.weeklyFacts(await report(ws), {});
      const fb = weekly.weeklyFallback(f);
      assert.equal(weekly.checkWeeklyNumbers(fb, f).ok, true, ws);
      assert.ok(fb.headline.includes(f.net_sales.value));
      assert.ok(!/[+-]\d/.test(fb.headline), `${ws} headline uses words, not signs`);
      assert.ok(fb.why.length >= 1);
    }
  });

  test('the fallback names the cause it can see', async () => {
    const stock = weekly.weeklyFallback(weekly.weeklyFacts(await report(STOCKOUT_WEEK), {}));
    assert.ok(stock.why.some((w) => w.includes('Gentle Gel Cleanser was out of stock for 7 days')));
    assert.ok(stock.what_to_do.some((a) => a.startsWith('Reorder Gentle Gel Cleanser')));
    const bfcm = weekly.weeklyFallback(weekly.weeklyFacts(await report(LAST_WEEK), {}));
    assert.ok(bfcm.why.some((w) => w.includes('BFCM25')));
  });
});

describe('reading the weekly AI response', () => {
  test('keeps the four sections, caps their length and removes dashes', () => {
    const s = weekly.readWeeklySummary(aiResponse({
      headline: 'A good week — serum led',
      what_happened: ['1', '2', '3', '4', '5', '6'],
      why: ['a', 'b', 'c', 'd'],
      what_to_do: [],
    }));
    assert.equal(s.headline, 'A good week, serum led');
    assert.equal(s.what_happened.length, 5);
    assert.equal(s.why.length, 3);
    assert.deepEqual(s.what_to_do, []);
  });

  test('a response without a headline or what happened is rejected', () => {
    assert.throws(() => weekly.readWeeklySummary(aiResponse({ headline: 'x', what_happened: [], why: [], what_to_do: [] })));
    assert.throws(() => weekly.readWeeklySummary({ output: [] }), /no text output/);
  });

  test('the request uses strict structured output and the given model', async () => {
    const f = weekly.weeklyFacts(await report(LAST_WEEK), {});
    const req = weekly.weeklyRequest(f, 'gpt-5.4-mini', 'medium');
    assert.equal(req.model, 'gpt-5.4-mini');
    assert.equal(req.text.format.strict, true);
    assert.equal(req.reasoning.effort, 'medium');
    assert.deepEqual(JSON.parse(req.input[0].content[0].text), f);
  });
});

describe('charts and email', () => {
  test('chart URLs carry the daily and 12-week numbers', async () => {
    const w = await report(LAST_WEEK);
    const charts = weekly.weeklyCharts(w);
    const config = (url) => JSON.parse(decodeURIComponent(new URL(url).searchParams.get('c')));
    const daily = config(charts.daily.url);
    assert.deepEqual(daily.data.datasets[0].data, w.daily.map((d) => Math.round(d.net_sales)));
    assert.deepEqual(daily.data.datasets[1].data, w.daily.map((d) => Math.round(d.last_week_net_sales)));
    const trend = config(charts.trend.url);
    assert.equal(trend.data.datasets[0].data.length, 12);
    assert.ok(charts.daily.url.startsWith('https://quickchart.io/chart?'));
    assert.ok(charts.daily.url.length < 4000 && charts.trend.url.length < 4000, 'short enough for email clients');
  });

  test('the email shows the write-up, the numbers and both charts', async () => {
    const w = await report(STOCKOUT_WEEK);
    const f = weekly.weeklyFacts(w, {});
    const summary = {
      headline: 'Cleanser <out> & serum up',
      what_happened: ['one'], why: ['two'], what_to_do: ['Reorder Gentle Gel Cleanser.'],
    };
    const email = weekly.renderWeeklyEmail(w, f, summary, { source: 'ai', data_through: w.store.data_through, demo: true });
    assert.equal(email.subject, `Halden Skin | Week of Jul 6: ${f.net_sales.value} net sales (${pulse.signedPct(w.vs_last_week.net_sales.change_pct)} vs last week)`);
    assert.ok(email.html.includes('Cleanser &lt;out&gt; &amp; serum up'));
    for (const h of ['What happened', 'Why it likely happened', 'What to do this week', 'Rising and falling']) assert.ok(email.html.includes(h), h);
    assert.equal((email.html.match(/<img src="https:\/\/quickchart\.io\/chart\?/g) || []).length, 2);
    assert.ok(email.html.includes('Gentle Gel Cleanser'));
    assert.ok(email.html.includes('Demo store'));
    assert.ok(email.text.includes('1. Reorder Gentle Gel Cleanser.'));
    assert.ok(!/[—–]/.test(email.subject + email.html + email.text));
  });

  test('an empty to-do list reads "Nothing urgent this week."', async () => {
    const w = await report(PRICE_WEEK);
    const f = weekly.weeklyFacts(w, {});
    const email = weekly.renderWeeklyEmail(w, f, { headline: 'h', what_happened: ['a'], why: ['b'], what_to_do: [] },
      { source: 'fallback', data_through: w.store.data_through });
    assert.ok(email.html.includes('Nothing urgent this week.'));
    assert.ok(email.html.includes('AI write-up was skipped'));
  });
});
