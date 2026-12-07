// Runs the report workflows' Code nodes, as built for n8n, in order, with a
// stand-in for n8n's $() fed by the test database and a fake AI reply.

const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const { createTestDb } = require('./helpers/db');
const { SETTINGS, WEEKDAY_NAMES } = require('../n8n/lib/settings');

const ROOT = path.join(__dirname, '..');
const WF_DIR = path.join(ROOT, 'n8n', 'workflows');

let ctx;
const wf = {};
before(async () => {
  // Build with stand-in values so the test never needs the real .env.
  execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'build-workflows.js')], {
    env: { ...process.env, SUPABASE_URL: 'https://test.supabase.co', CONFIG_SHEET_ID: 'test-sheet' },
    stdio: 'pipe',
  });
  for (const slug of ['daily-pulse', 'weekly-report']) {
    wf[slug] = JSON.parse(fs.readFileSync(path.join(WF_DIR, `${slug}.json`), 'utf8'));
  }
  ctx = await createTestDb();
});
after(async () => {
  await ctx.db.close();
});

/** Run one Code node with the outputs of earlier nodes. */
function runCode(workflow, name, outputs, input) {
  const node = workflow.nodes.find((n) => n.name === name);
  assert.ok(node, `node "${name}" exists`);
  const $ = (other) => {
    if (!(other in outputs)) throw new Error(`${name} reads node "${other}", which hasn't run`);
    return { first: () => ({ json: outputs[other] }) };
  };
  const $input = { first: () => ({ json: input }) };
  const fn = new Function('$input', '$', 'Buffer', node.parameters.jsCode);
  const result = fn($input, $, Buffer);
  assert.equal(result.length, 1, `${name} returns one item`);
  outputs[name] = result[0].json;
  return outputs[name];
}

function settingsRows(overrides = {}) {
  return SETTINGS.map((s) => [s.label, String(overrides[s.key] ?? (s.key === 'recipients' ? 'owner@example.com' : s.default))]);
}

/** Runs a report workflow from trigger to "Build email". dataSql turns the Decide output into the data call. */
async function runReport(workflow, { trigger, settings, aiResponse, dataNode, dataSql }) {
  const out = {};
  runCode(workflow, 'Config', out, trigger);
  out['Read settings'] = { values: settingsRows(settings) };
  const [clock] = await ctx.rows('select store_clock() as c');
  out['Store clock'] = clock.c;
  const decide = runCode(workflow, 'Decide', out, out['Store clock']);
  if (!decide.due || !decide.fresh) return { out, decide };
  const [sql, params] = dataSql(decide);
  const [r] = await ctx.rows(sql, params);
  out[dataNode] = r.d;
  const req = runCode(workflow, 'Build AI request', out, r.d);
  const response = aiResponse(req.facts);
  out['Write summary'] = response;
  const check = runCode(workflow, 'Check summary', out, response);
  const email = runCode(workflow, 'Build email', out, check);
  return { out, decide, req, check, email };
}

const runPulse = (opts) => runReport(wf['daily-pulse'], {
  ...opts,
  dataNode: 'Get pulse data',
  dataSql: (d) => ['select daily_pulse($1::date, $2) as d', [d.report_day, d.settings.low_stock_days]],
});

const runWeekly = (opts) => runReport(wf['weekly-report'], {
  ...opts,
  dataNode: 'Get report data',
  dataSql: (d) => ['select weekly_report($1::date, $2) as d', [d.week_start, d.settings.low_stock_days]],
});

const aiReply = (summary, usage) => ({
  output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(summary) }] }],
  usage,
});

function decodeRaw(raw) {
  return Buffer.from(raw.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
}

function htmlPart(mime) {
  const part = mime.split('Content-Type: text/html; charset=UTF-8')[1].split('\r\n\r\n')[1].split('--shelf')[0];
  return Buffer.from(part.replace(/\r\n/g, ''), 'base64').toString('utf8');
}

describe('daily pulse workflow, end to end (Code nodes as built)', () => {
  test('"Run now" for a given day sends an AI-written email with checked numbers', async () => {
    const r = await runPulse({
      trigger: { body: { day: '2026-12-06' }, headers: {} },
      aiResponse: (facts) => aiReply({
        headline: `Net sales reached ${facts.net_sales.value} from ${facts.orders.value} orders.`,
        highlights: [`${facts.top_products[0].product} led with ${facts.top_products[0].units} units.`],
        action: null,
      }, { input_tokens: 1500, output_tokens: 200 }),
    });
    assert.equal(r.decide.manual, true);
    assert.equal(r.decide.report_day, '2026-12-06');
    assert.equal(r.decide.report_date, '2026-12-06');
    assert.equal(r.check.source, 'ai');
    assert.equal(r.email.can_send, true);
    assert.equal(r.email.detail.recipients, 1);
    assert.ok(r.email.detail.ai_cost_usd > 0);

    const mime = decodeRaw(r.email.send.raw);
    assert.ok(mime.startsWith('To: owner@example.com'));
    assert.ok(mime.includes('multipart/alternative'));
    const html = htmlPart(mime);
    assert.ok(html.includes(r.req.facts.net_sales.value));
    assert.ok(html.includes('Summary written by AI'));
  });

  test('an AI summary with an invented number is replaced by the code-written one', async () => {
    const r = await runPulse({
      trigger: { body: { day: '2026-12-06' } },
      aiResponse: () => aiReply({ headline: 'Record day: $98,765 in sales.', highlights: ['Up 512%.'], action: null }),
    });
    assert.equal(r.check.source, 'fallback');
    assert.equal(r.check.fallback_reason, 'numbers_not_in_data');
    assert.deepEqual(r.check.unknown_numbers, [98765, 512]);
    assert.equal(r.email.detail.summary_source, 'fallback');
  });

  test('a failed AI call still sends, with the code-written summary', async () => {
    const r = await runPulse({
      trigger: { body: { day: '2026-12-06' } },
      aiResponse: () => ({ error: { message: 'timeout' } }),
    });
    assert.equal(r.check.source, 'fallback');
    assert.match(r.check.fallback_reason, /^ai_call_failed: timeout/);
    assert.equal(r.email.can_send, true);
  });

  test('a day after the last synced day is held, not sent', async () => {
    const r = await runPulse({ trigger: { body: { day: '2026-12-09' } }, aiResponse: () => ({}) });
    assert.equal(r.decide.due, true);
    assert.equal(r.decide.fresh, false);
  });

  test('the schedule only fires at or after the configured hour, and not when switched off', async () => {
    const [clock] = await ctx.rows('select store_clock() as c');
    const hour = clock.c.local_hour;
    const early = await runPulse({ trigger: {}, settings: { daily_pulse_hour: Math.min(23, hour + 1) }, aiResponse: () => ({}) });
    if (hour < 23) assert.equal(early.decide.due, false);
    const onTime = await runPulse({ trigger: {}, settings: { daily_pulse_hour: hour }, aiResponse: () => ({}) });
    assert.equal(onTime.decide.due, true);
    assert.equal(onTime.decide.manual, false);
    const off = await runPulse({ trigger: {}, settings: { daily_pulse: 'off', daily_pulse_hour: 0 }, aiResponse: () => ({}) });
    assert.equal(off.decide.due, false);
  });

  test('no valid recipient means nothing is sent and the run is marked failed', async () => {
    const r = await runPulse({
      trigger: { body: { day: '2026-12-06' } },
      settings: { recipients: 'not-an-email' },
      aiResponse: () => ({ error: 'x' }),
    });
    assert.equal(r.email.can_send, false);
    assert.ok(r.email.detail.settings_warnings.some((w) => w.includes('not-an-email')));
  });
});

describe('weekly report workflow, end to end (Code nodes as built)', () => {
  const weeklyAi = (facts) => aiReply({
    headline: `Net sales reached ${facts.net_sales.value} from ${facts.orders.value} orders.`,
    what_happened: [`${facts.top_products[0].product} led with ${facts.top_products[0].net_sales}.`],
    why: ['Last week was a promotion week, so the comparison is not like for like.'],
    what_to_do: [],
  }, { input_tokens: 3000, output_tokens: 1500 });

  test('"Run now" for a given week sends an AI-written report with two charts', async () => {
    const r = await runWeekly({ trigger: { body: { week_start: '2026-11-30' } }, aiResponse: weeklyAi });
    assert.equal(r.decide.manual, true);
    assert.equal(r.decide.week_end, '2026-12-06');
    assert.equal(r.decide.report_date, '2026-11-30');
    assert.equal(r.check.source, 'ai');
    assert.equal(r.check.model, 'gpt-5.4-mini');
    assert.ok(r.check.ai_cost_usd > 0);
    assert.equal(r.req.body.model, 'gpt-5.4-mini');
    assert.equal(r.req.body.reasoning.effort, 'medium');
    assert.equal(r.email.can_send, true);
    assert.match(r.email.detail.subject, /^Halden Skin \| Week of Nov 30: /);

    const html = htmlPart(decodeRaw(r.email.send.raw));
    assert.ok(html.includes('What to do this week'));
    assert.ok(html.includes('Nothing urgent this week.'));
    assert.equal((html.match(/quickchart\.io\/chart\?/g) || []).length, 2);
  });

  test('an invented number in the AI report falls back to the code-written one', async () => {
    const r = await runWeekly({
      trigger: { body: { week_start: '2026-11-30' } },
      aiResponse: () => aiReply({ headline: 'Best week ever at $123,456.', what_happened: ['a'], why: ['b'], what_to_do: [] }),
    });
    assert.equal(r.check.source, 'fallback');
    assert.deepEqual(r.check.unknown_numbers, [123456]);
    assert.ok(r.check.summary.why.some((w) => w.includes('BFCM25')));
  });

  test('a week that ends after the last synced day is held', async () => {
    const r = await runWeekly({ trigger: { body: { week_start: '2026-12-01' } }, aiResponse: () => ({}) });
    assert.equal(r.decide.due, true);
    assert.equal(r.decide.fresh, false);
  });

  test('the schedule fires from the report hour on the report day, and catches up for 2 days', async () => {
    const [clock] = await ctx.rows('select store_clock() as c');
    const { iso_weekday: today, local_hour: hour, local_date: date } = clock.c;
    const dayName = (daysAgo) => WEEKDAY_NAMES[(today - 1 - daysAgo + 7) % 7];
    const run = (settings) => runWeekly({ trigger: {}, settings, aiResponse: () => ({}) });

    const onTime = await run({ weekly_report_day: dayName(0), weekly_report_hour: hour });
    assert.equal(onTime.decide.due, true);
    assert.equal(onTime.decide.manual, false);
    const addDays = (iso, n) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
    assert.equal(onTime.decide.week_start, addDays(date, -7), 'covers the 7 days before the report day');

    if (hour < 23) assert.equal((await run({ weekly_report_day: dayName(0), weekly_report_hour: hour + 1 })).decide.due, false);
    assert.equal((await run({ weekly_report_day: dayName(1), weekly_report_hour: 23 })).decide.due, true, 'one day late');
    assert.equal((await run({ weekly_report_day: dayName(2), weekly_report_hour: 23 })).decide.due, true, 'two days late');
    assert.equal((await run({ weekly_report_day: dayName(3), weekly_report_hour: 0 })).decide.due, false, 'three days is too late');
    assert.equal((await run({ weekly_report: 'off', weekly_report_day: dayName(0), weekly_report_hour: 0 })).decide.due, false);
  });
});
