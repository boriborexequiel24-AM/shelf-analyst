// The daily pulse logic that runs inside n8n: facts, number check, fallback, email.

const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const { createTestDb } = require('./helpers/db');
const pulse = require('../n8n/lib/pulse');

let ctx;
let data;
let facts;
before(async () => {
  ctx = await createTestDb();
  const [r] = await ctx.rows('select daily_pulse() as p');
  data = r.p;
  facts = pulse.pulseFacts(data, { low_stock_days: 14 });
});
after(async () => {
  await ctx.db.close();
});

function aiResponse(obj) {
  return { output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(obj) }] }] };
}

describe('facts the AI sees', () => {
  test('are formatted from daily_pulse() without changing any value', () => {
    const y = data.yesterday;
    assert.equal(facts.net_sales.value, pulse.money(y.net_sales, 'USD'));
    assert.equal(facts.orders.value, String(y.orders));
    assert.equal(facts.net_sales.vs_same_day_last_week, pulse.signedPct(data.vs_last_week.net_sales.change_pct));
    assert.equal(facts.top_products.length, data.top_products.length);
    assert.equal(facts.top_products[0].product, data.top_products[0].title);
  });

  test('money: whole dollars from $100 up, cents below', () => {
    assert.equal(pulse.money(2342.5, 'USD'), '$2,343');
    assert.equal(pulse.money(59.37, 'USD'), '$59.37');
    assert.equal(pulse.signedPct(-38.8), '-38.8%');
    assert.equal(pulse.signedPct(4), '+4.0%');
  });

  test('contain no customer details', () => {
    const text = JSON.stringify(facts);
    assert.ok(!/@|example\.com/.test(text));
  });
});

describe('number check: the AI may only use numbers it was given', () => {
  test('a summary that copies the facts passes', () => {
    const s = {
      headline: `Net sales were ${facts.net_sales.value}, ${facts.net_sales.vs_same_day_last_week} vs last week.`,
      highlights: [`${facts.top_products[0].product} led with ${facts.top_products[0].units} units.`,
        `${facts.orders.value} orders, 3 products running low.`],
      action: null,
    };
    assert.deepEqual(pulse.checkNumbers(s, facts), { ok: true, unknown: [] });
  });

  test('"down 38.8%" and a rounded "39%" are fine, an invented number is not', () => {
    const pct = Math.abs(data.vs_last_week.net_sales.change_pct);
    const ok = { headline: `Sales down ${pct}%, about ${Math.round(pct)}%.`, highlights: ['Steady day.'], action: null };
    assert.equal(pulse.checkNumbers(ok, facts).ok, true);
    const bad = { headline: 'Sales hit $9,876 yesterday.', highlights: ['Up 123.4%.'], action: null };
    assert.deepEqual(pulse.checkNumbers(bad, facts), { ok: false, unknown: [9876, 123.4] });
  });

  test('product names with numbers in them are allowed', () => {
    const s = { headline: 'Niacinamide 10% Serum and SPF 40 sold well.', highlights: ['x'], action: null };
    assert.equal(pulse.checkNumbers(s, { products: ['Niacinamide 10% Serum', 'Invisible Daily SPF 40'] }).ok, true);
  });

  test('the code-written fallback always passes its own check', () => {
    const fb = pulse.fallbackSummary(facts);
    assert.equal(pulse.checkNumbers(fb, facts).ok, true);
    assert.ok(fb.headline.includes(facts.net_sales.value));
  });
});

describe('reading the AI response', () => {
  test('takes headline, up to 4 highlights and action, and removes dashes', () => {
    const s = pulse.readAiSummary(aiResponse({
      headline: 'Sales dipped — serum led',
      highlights: ['a', 'b', 'c', 'd', 'e'],
      action: null,
    }));
    assert.equal(s.headline, 'Sales dipped, serum led');
    assert.equal(s.highlights.length, 4);
    assert.equal(s.action, null);
  });

  test('a response without highlights is rejected', () => {
    assert.throws(() => pulse.readAiSummary(aiResponse({ headline: 'x', highlights: [], action: null })));
    assert.throws(() => pulse.readAiSummary({ output: [] }), /no text output/);
  });

  test('the request uses strict structured output', () => {
    const req = pulse.pulseRequest(facts, 'gpt-5.4-nano', 'low');
    assert.equal(req.text.format.strict, true);
    assert.deepEqual(JSON.parse(req.input[0].content[0].text), facts);
  });
});

describe('email', () => {
  test('shows the numbers, escapes text and uses no long dashes', () => {
    const summary = { headline: 'Big <b>day</b>', highlights: ['one & two'], action: 'Reorder serum' };
    const email = pulse.renderPulseEmail(facts, summary, { source: 'ai', data_through: data.store.data_through, demo: true });
    assert.ok(email.subject.includes(facts.net_sales.value));
    assert.ok(email.html.includes(facts.orders.value));
    assert.ok(email.html.includes('Big &lt;b&gt;day&lt;/b&gt;'));
    assert.ok(email.html.includes('one &amp; two'));
    assert.ok(email.html.includes('Demo store'));
    assert.ok(!/[—–]/.test(email.subject + email.html + email.text));
    for (const p of facts.top_products) assert.ok(email.text.includes(p.product));
  });
});

describe('letters from another script in an AI write-up', () => {
  const P = require('../n8n/lib/pulse');
  const W = require('../n8n/lib/weekly');
  const Q = require('../n8n/lib/qa');

  test('are caught like an unknown number, so the code-written fallback is used', () => {
    const facts = { net_sales: '$26,247', product: 'Vitamin C Brightening Serum' };
    const ok = P.checkNumbers({ headline: 'Promotion week depressed margin, net sales $26,247.', highlights: [], action: '' }, facts);
    assert.equal(ok.ok, true);
    const bad = P.checkNumbers({ headline: 'Promotion week दबressed margin.', highlights: [], action: '' }, facts);
    assert.equal(bad.ok, false);
    assert.deepEqual(bad.unknown, ['unexpected characters "दब"']);
    const weekly = W.checkWeeklyNumbers({ headline: 'ok', what_happened: ['Sales rose, 確か'], why: [], what_to_do: [] }, facts);
    assert.equal(weekly.ok, false);
  });

  test('accented Latin, typography and characters from the data are fine', () => {
    assert.deepEqual(P.oddCharacters(['Crème caffè, “quoted”, €5 and 3–4 days'], []), []);
    assert.deepEqual(P.oddCharacters(['Sold 4 of 抹茶 Mask'], ['抹茶 Mask']), []);
  });

  test('Slack answers: checked for Latin-script questions only', () => {
    const bad = Q.checkQaAnswer('Sales rose, दब.', [], 'How did we do?', [], {});
    assert.equal(bad.ok, false);
    const asked = Q.checkQaAnswer('売上は好調です。', [], '先週の売上は？', [], {});
    assert.equal(asked.ok, true);
  });
});
