// Slack Q&A: the SQL tools (checked against the generator's ground truth and the
// metric functions), periods and product names, thread memory, the formatting
// the model sees, the number check and the code-written fallback.

const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const { createTestDb } = require('./helpers/db');
const qa = require('../n8n/lib/qa');

let ctx;
before(async () => {
  ctx = await createTestDb();
});
after(async () => {
  await ctx.db.close();
});

/** Run tools the way n8n does; returns the raw results by call. */
async function tools(...calls) {
  const list = calls.map(([name, args], i) => ({ call_id: `c${i}`, name, arguments: args }));
  const [r] = await ctx.rows('select qa_tools($1, 14) as r', [JSON.stringify(list)]);
  return r.r.results;
}
const one = async (name, args) => (await tools([name, args]))[0];
const sumTruth = (from, to, key) => ctx.truth.daily
  .filter((d) => d.day >= from && d.day <= to)
  .reduce((s, d) => s + d[key], 0);

describe('periods', () => {
  test('named periods count back from the last synced day (Sun Dec 6 2026)', async () => {
    const expect = {
      yesterday: ['2026-12-06', '2026-12-06'],
      last_7_days: ['2026-11-30', '2026-12-06'],
      last_30_days: ['2026-11-07', '2026-12-06'],
      this_week: ['2026-11-30', '2026-12-06'],
      last_week: ['2026-11-23', '2026-11-29'],
      this_month: ['2026-12-01', '2026-12-06'],
      last_month: ['2026-11-01', '2026-11-30'],
      this_year: ['2026-01-01', '2026-12-06'],
      all_time: ['2025-12-07', '2026-12-06'],
    };
    for (const [period, [from, to]] of Object.entries(expect)) {
      const [r] = await ctx.rows('select qa_period($1) as p', [JSON.stringify({ period })]);
      assert.deepEqual([r.p.from, r.p.to], [from, to], period);
    }
  });

  test('custom periods are clamped to the history, with a note; no overlap is an error', async () => {
    const [r] = await ctx.rows('select qa_period($1) as p', [JSON.stringify({ period: 'custom', from: '2025-11-01', to: '2026-12-31' })]);
    assert.deepEqual([r.p.from, r.p.to], ['2025-12-07', '2026-12-06']);
    assert.equal(r.p.notes.length, 2);
    const last = await one('sales_summary', { period: 'last_year' });
    assert.equal(last.ok, true, 'last year overlaps Dec 2025');
    const none = await one('sales_summary', { period: 'custom', from: '2024-01-01', to: '2024-02-01' });
    assert.equal(none.ok, false);
    assert.match(none.error, /sales history runs from 2025-12-07 to 2026-12-06/);
  });

  test('what "previous period" means', async () => {
    const cmp = async (period, extra = {}) => (await one('compare_periods', { period, compare_to: 'previous_period', ...extra })).output.compared_with;
    const lastMonth = await cmp('last_month');
    assert.deepEqual([lastMonth.from, lastMonth.to], ['2026-10-01', '2026-10-31'], 'whole months: the month before');
    const mtd = await cmp('this_month');
    assert.deepEqual([mtd.from, mtd.to], ['2026-11-01', '2026-11-06'], 'month to date: the same days last month');
    const week = await cmp('last_week');
    assert.deepEqual([week.from, week.to], ['2026-11-16', '2026-11-22'], 'a week: the week before');
    const yoy = await one('compare_periods', { period: 'last_month', compare_to: 'same_period_last_year' });
    assert.equal(yoy.ok, false, 'Nov 2025 is before the history');
  });
});

describe('product names', () => {
  test('a SKU, a name, a category, or several matches', async () => {
    const sku = async (product) => (await ctx.rows('select qa_skus($1) as s', [product]))[0].s;
    assert.deepEqual((await sku('hs-ser-vtc')).products, ['Vitamin C Brightening Serum']);
    assert.deepEqual((await sku('vitamin c')).products, ['Vitamin C Brightening Serum']);
    assert.deepEqual((await sku('night cream')).products, ['Overnight Renewal Night Cream']);
    assert.equal((await sku('Serums')).products.length, 5);
    assert.equal((await sku(null)).scope, 'whole store');
    const many = await one('sales_summary', { period: 'last_month', product: 'cream' });
    assert.match(many.error, /Several products match "cream": .*Overnight Renewal Night Cream/);
    const none = await one('sales_summary', { period: 'last_month', product: 'sunglasses' });
    assert.match(none.error, /No product matches "sunglasses"/);
  });

  test('find_products lists the catalog, or what matches', async () => {
    assert.equal((await one('find_products', { query: null })).output.count, 25);
    assert.equal((await one('find_products', { query: 'serum' })).output.count, 5);
  });
});

describe('tools match the metric functions and ground truth', () => {
  test('sales_summary for the whole store and for one product', async () => {
    const r = await one('sales_summary', { period: 'last_month' });
    const m = r.output.metrics;
    assert.equal(m.orders, sumTruth('2026-11-01', '2026-11-30', 'orders'));
    assert.ok(Math.abs(m.net_sales - sumTruth('2026-11-01', '2026-11-30', 'net_sales')) < 0.01);
    assert.ok('aov' in m && !('avg_selling_price' in m));

    const p = await one('sales_summary', { period: 'last_month', product: 'HS-SER-VTC' });
    assert.ok(!('aov' in p.output.metrics), 'no store-level AOV for one product');
    assert.ok(p.output.metrics.avg_selling_price > 0);
    const [ps] = await ctx.rows("select * from period_summary('2026-11-01', '2026-11-30', array['HS-SER-VTC'])");
    assert.equal(p.output.metrics.units, ps.units);
  });

  test('compare_periods for a product adds the price actually paid', async () => {
    const r = await one('compare_periods', {
      period: 'custom', from: '2026-08-01', to: '2026-08-31', product: 'night cream',
      compare_to: 'custom', other_from: '2026-07-01', other_to: '2026-07-31',
    });
    const asp = r.output.metrics.find((x) => x.metric === 'avg_selling_price');
    assert.ok(asp.current > asp.previous, 'the Aug 4 price increase shows');
  });

  test('top_products, worst first and by category', async () => {
    const best = await one('top_products', { period: 'last_month', rank_by: 'units', order: 'best', limit: 3 });
    assert.equal(best.output.products[0].sku, 'HS-SER-VTC');
    assert.equal(best.output.products.length, 3);
    const worst = await one('top_products', { period: 'last_month', rank_by: 'net_sales', order: 'worst', limit: 2 });
    const all = await ctx.rows("select sku from product_performance('2026-11-01', '2026-11-30') order by net_sales, sku limit 2");
    assert.deepEqual(worst.output.products.map((p) => p.sku), all.map((x) => x.sku));
    const serums = await one('top_products', { period: 'last_month', rank_by: 'net_sales', order: 'best', limit: 10, category: 'serums' });
    assert.equal(serums.output.products_compared, 5);
  });

  test('sales_trend picks a grain, marks partial buckets, and names the high and low', async () => {
    const r = await one('sales_trend', { period: 'all_time', product: 'vitamin c serum' });
    assert.equal(r.output.grain, 'month');
    assert.equal(r.output.points[0].partial, true, 'Dec 2025 starts on the 7th');
    const full = r.output.points.filter((p) => !p.partial);
    assert.equal(r.output.highest.net_sales, Math.max(...full.map((p) => p.net_sales)));
    const days = await one('sales_trend', { period: 'last_7_days', grain: null });
    assert.equal(days.output.grain, 'day');
    assert.equal(days.output.points.length, 7);
  });

  test('stock_levels, discount_codes and new_customers', async () => {
    const stock = await one('stock_levels', { product: null });
    assert.equal(stock.output.products.length, 25);
    const one1 = await one('stock_levels', { product: 'gentle gel cleanser' });
    assert.equal(one1.output.products.length, 1);
    const codes = await one('discount_codes', { period: 'custom', from: '2026-11-27', to: '2026-11-30' });
    assert.equal(codes.output.codes[0].code, 'BFCM25');
    const nc = await one('new_customers', { period: 'last_month' });
    assert.equal(nc.output.first_purchases[0].sku, 'HS-SER-VTC', 'the vitamin C serum pulls new customers');
  });

  test('an unknown tool or bad arguments come back as errors, never thrown', async () => {
    const r = await tools(['nope', {}], ['top_products', { period: 'last_month', rank_by: 'vibes' }], ['sales_summary', { period: 'custom', from: 'not-a-date' }]);
    assert.deepEqual(r.map((x) => x.ok), [false, false, false]);
    assert.match(r[0].error, /no tool called "nope"/);
  });
});

describe('thread memory (qa_claim)', () => {
  test('answered once, history in order, and thread replies only in our threads', async () => {
    await ctx.db.exec('truncate qa_turns restart identity');
    const claim = async (thread, msg, q, known = false) => (await ctx.rows('select qa_claim($1, $2, $3, $4, $5, $6) as c', ['C1', thread, msg, 'U1', q, known]))[0].c;
    const first = await claim('10.0', '10.0', 'How did we do last month?');
    assert.equal(first.claimed, true);
    assert.deepEqual(first.history, []);
    assert.equal(first.store.data_through, '2026-12-06');
    assert.equal((await claim('10.0', '10.0', 'How did we do last month?')).reason, 'duplicate');
    await ctx.rows("select qa_finish($1, 'answered', 'Net sales were $76,512.')", [first.id]);

    const follow = await claim('10.0', '10.5', 'And the month before?', true);
    assert.equal(follow.claimed, true);
    assert.deepEqual(follow.history, [{ question: 'How did we do last month?', answer: 'Net sales were $76,512.' }]);
    assert.equal((await claim('99.0', '99.5', 'hello?', true)).reason, 'not_our_thread');
  });
});

describe('what the model sees', () => {
  test('tool results are formatted: money, %, points, counts and date labels', async () => {
    const calls = [{ call_id: 'a', name: 'compare_periods', arguments: { period: 'last_month', compare_to: 'previous_period' } }];
    const [r] = await ctx.rows('select qa_tools($1, 14) as r', [JSON.stringify(calls)]);
    const [f] = qa.formatToolResults(calls, r.r, 'USD');
    assert.equal(f.output.period.label, 'Nov 1 to 30, 2026');
    assert.equal(f.output.compared_with.label, 'Oct 1 to 31, 2026');
    assert.ok(!('from' in f.output.period) && !('period' in f.output.period));
    const ns = f.output.metrics.find((m) => m.metric === 'net sales');
    assert.match(ns.current, /^\$\d{2},\d{3}$/);
    assert.match(ns.change_pct, /^\+\d+\.\d%$/);
    const margin = f.output.metrics.find((m) => m.metric === 'gross margin %');
    assert.match(margin.change, / pts$/);
    assert.ok(!('change_pct' in margin), 'no % change of a %');
    assert.match(f.output.metrics.find((m) => m.metric === 'orders').current, /^1,\d{3}$/);
  });

  test('a database failure becomes an error the model can read', () => {
    const [f] = qa.formatToolResults([{ call_id: 'a', name: 'sales_summary' }], { error: 'timeout' }, 'USD');
    assert.equal(f.ok, false);
  });

  test('periodLabel', () => {
    assert.equal(qa.periodLabel('2026-12-06', '2026-12-06'), 'Sunday, Dec 6, 2026');
    assert.equal(qa.periodLabel('2026-07-01', '2026-08-31'), 'Jul 1 to Aug 31, 2026');
    assert.equal(qa.periodLabel('2025-12-07', '2026-12-06'), 'Dec 7, 2025 to Dec 6, 2026');
  });

  test('the instructions carry the store facts; the last round must answer', () => {
    const store = { name: 'Halden Skin', today: '2026-12-07', data_through: '2026-12-06', history_starts: '2025-12-07', currency: 'USD' };
    const { state, body } = qa.qaRequest('How did we do?', { store, history: [{ question: 'q1', answer: 'a1' }] }, 'gpt-5.4-mini', 'low');
    assert.match(body.instructions, /latest data is for 2026-12-06/);
    assert.deepEqual(body.input.map((i) => i.role), ['user', 'assistant', 'user']);
    assert.equal(body.tool_choice, 'auto');
    assert.equal(body.store, false);
    assert.equal(qa.qaBody(state, true).tool_choice, 'none');
    assert.ok(body.tools.every((t) => t.strict && t.parameters.required.length === Object.keys(t.parameters.properties).length));
  });
});

describe('answers', () => {
  const results = [{
    call_id: 'a', name: 'sales_summary', ok: true,
    output: { period: { label: 'Nov 1 to 30, 2026', days: 30 }, scope: { scope: 'whole store', products: [] }, metrics: { net_sales: '$76,512', orders: '1,348', units: '2,234' } },
  }];
  const store = { today: '2026-12-07', data_through: '2026-12-06', history_starts: '2025-12-07' };

  test('the number check: only numbers from the data, the question, the thread or the store facts', () => {
    assert.equal(qa.checkQaAnswer('Net sales were *$76,512* from 1,348 orders in Nov 1 to 30, 2026.', results, 'q', [], store).ok, true);
    assert.equal(qa.checkQaAnswer('Data runs through Dec 6.', results, 'q', [], store).ok, true);
    assert.deepEqual(qa.checkQaAnswer('That is about $2,550 a day.', results, 'q', [], store).unknown, [2550]);
    assert.equal(qa.checkQaAnswer('Compared with the 900 you mentioned.', results, 'was it over 900?', [], store).ok, true);
  });

  test('a failed check, or no answer, falls back to a code-written one', () => {
    const state = { tool_results: results, usage: [{ input_tokens: 1000, output_tokens: 100 }], round: 2, model: 'gpt-5.4-mini', store };
    const bad = qa.qaFinal({ answer: 'Sales hit $99,999.', state }, 'q', [], { 'gpt-5.4-mini': { input: 0.75, cached: 0.075, output: 4.5 } });
    assert.equal(bad.detail.source, 'fallback');
    assert.deepEqual(bad.detail.unknown_numbers, [99999]);
    assert.equal(bad.answer, 'Here is what the data shows:\n• *The store, Nov 1 to 30, 2026:* $76,512 net sales from 1,348 orders (2,234 units).');
    assert.ok(bad.detail.ai_cost_usd > 0);

    const none = qa.qaFinal({ answer: null, error: 'ai_call_failed: timeout', state: { ...state, tool_results: [] } }, 'q', [], {});
    assert.match(none.answer, /^Sorry, I couldn't work that one out\. I can answer questions about sales/);
    const ambiguous = qa.qaFallback([{ name: 'sales_summary', ok: false, error: 'Several products match "cream": A, B.' }]);
    assert.match(ambiguous, /^Several products match "cream": A, B\./);
  });

  test('every tool result has a code-written line', async () => {
    const calls = [
      ['sales_summary', { period: 'last_month', product: 'serums' }],
      ['compare_periods', { period: 'last_month', compare_to: 'previous_period' }],
      ['top_products', { period: 'last_month', rank_by: 'units', order: 'worst', limit: 3 }],
      ['sales_trend', { period: 'last_month', grain: 'week' }],
      ['stock_levels', { product: null }],
      ['stock_levels', { product: 'clay detox mask' }],
      ['discount_codes', { period: 'last_month' }],
      ['new_customers', { period: 'last_month' }],
      ['find_products', { query: 'serum' }],
    ].map(([name, args], i) => ({ call_id: `c${i}`, name, arguments: args }));
    const [r] = await ctx.rows('select qa_tools($1, 14) as r', [JSON.stringify(calls)]);
    const formatted = qa.formatToolResults(calls, r.r, 'USD');
    const text = qa.qaFallback(formatted);
    assert.equal(text.split('\n').length, calls.length + 1, text);
    assert.ok(!/undefined|null|NaN|\[object/.test(text), text);
    // The fallback passes its own number check.
    assert.equal(qa.checkQaAnswer(text, formatted, '', [], {}).ok, true);
  });

  test('Slack formatting: markdown habits become mrkdwn, dashes go', () => {
    assert.equal(qa.slackText('**Up** 5% — nice\n- one\n## Head'), '*Up* 5%, nice\n• one\nHead');
  });
});

describe('Slack events', () => {
  const base = (event) => ({ type: 'event_callback', authorizations: [{ user_id: 'UBOT' }], event });

  test('the URL check, mentions, DMs and thread replies', () => {
    assert.deepEqual(qa.readSlackEvent({ type: 'url_verification', challenge: 'abc' }).respond, { challenge: 'abc' });

    const m = qa.readSlackEvent(base({ type: 'app_mention', user: 'U1', text: '<@UBOT> how did we do  yesterday?', ts: '5.1', channel: 'C1' }));
    assert.deepEqual([m.answer, m.question, m.thread_ts, m.need_known_thread], [true, 'how did we do yesterday?', '5.1', false]);

    const dm = qa.readSlackEvent(base({ type: 'message', channel_type: 'im', user: 'U1', text: 'stock?', ts: '6.1', channel: 'D1' }));
    assert.equal(dm.answer, true);

    const reply = qa.readSlackEvent(base({ type: 'message', channel_type: 'channel', user: 'U1', text: 'and before?', ts: '5.9', thread_ts: '5.1', channel: 'C1' }));
    assert.deepEqual([reply.answer, reply.thread_ts, reply.need_known_thread], [true, '5.1', true]);
  });

  test('ignored: bots, edits, our own messages, plain channel chatter, mentions seen twice', () => {
    const ignored = [
      { type: 'message', channel_type: 'im', bot_id: 'B1', user: 'U1', text: 'x', ts: '1' },
      { type: 'message', channel_type: 'im', subtype: 'message_changed', ts: '1' },
      { type: 'message', channel_type: 'im', user: 'UBOT', text: 'x', ts: '1' },
      { type: 'message', channel_type: 'channel', user: 'U1', text: 'lunch?', ts: '1' },
      { type: 'message', channel_type: 'channel', user: 'U1', text: '<@UBOT> and before?', ts: '2', thread_ts: '1' },
      { type: 'reaction_added', user: 'U1' },
    ];
    for (const e of ignored) {
      const r = qa.readSlackEvent(base(e));
      assert.equal(r.answer, false, JSON.stringify(e));
      assert.deepEqual(r.respond, { ok: true });
    }
  });

  test('the reply replaces the placeholder, or is posted if there is none', () => {
    const final = { answer: 'Net sales were $76,512.', detail: { tools: ['sales_summary'], source: 'ai' } };
    const event = { channel: 'C1', thread_ts: '5.1' };
    const store = { data_through: '2026-12-06' };
    const up = qa.qaReply(event, { ok: true, ts: '5.2' }, final, store);
    assert.equal(up.method, 'chat.update');
    assert.equal(up.body.ts, '5.2');
    assert.equal(up.body.blocks[1].elements[0].text, 'Data through Sunday, Dec 6, 2026 | from: sales summary');
    const post = qa.qaReply(event, { ok: false, error: 'not_in_channel' }, final, store);
    assert.deepEqual([post.method, post.body.thread_ts], ['chat.postMessage', '5.1']);
  });
});
