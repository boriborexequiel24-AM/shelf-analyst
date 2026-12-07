// Runs the daily pulse workflow's Code nodes, as built for n8n, in order, with a
// stand-in for n8n's $() fed by the test database and a fake AI reply.

const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const { createTestDb } = require('./helpers/db');
const { SETTINGS } = require('../n8n/lib/settings');

const ROOT = path.join(__dirname, '..');
const WF_FILE = path.join(ROOT, 'n8n', 'workflows', 'daily-pulse.json');

let ctx;
let wf;
before(async () => {
  // Build with stand-in values so the test never needs the real .env.
  execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'build-workflows.js')], {
    env: { ...process.env, SUPABASE_URL: 'https://test.supabase.co', CONFIG_SHEET_ID: 'test-sheet' },
    stdio: 'pipe',
  });
  wf = JSON.parse(fs.readFileSync(WF_FILE, 'utf8'));
  ctx = await createTestDb();
});
after(async () => {
  await ctx.db.close();
});

/** Run one Code node with the outputs of earlier nodes. */
function runCode(name, outputs, input) {
  const node = wf.nodes.find((n) => n.name === name);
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

async function runPulse({ trigger, settings, aiResponse }) {
  const out = {};
  runCode('Config', out, trigger);
  out['Read settings'] = { values: settingsRows(settings) };
  const [clock] = await ctx.rows('select store_clock() as c');
  out['Store clock'] = clock.c;
  const decide = runCode('Decide', out, out['Store clock']);
  if (!decide.due || !decide.fresh) return { out, decide };
  const [p] = await ctx.rows('select daily_pulse($1::date, $2) as p', [decide.report_day, decide.settings.low_stock_days]);
  out['Get pulse data'] = p.p;
  const req = runCode('Build AI request', out, p.p);
  const response = aiResponse(req.facts);
  out['Write summary'] = response;
  const check = runCode('Check summary', out, response);
  const email = runCode('Build email', out, check);
  return { out, decide, req, check, email };
}

const aiReply = (summary, usage) => ({
  output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(summary) }] }],
  usage,
});

function decodeRaw(raw) {
  return Buffer.from(raw.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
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
    assert.equal(r.check.source, 'ai');
    assert.equal(r.email.can_send, true);
    assert.equal(r.email.detail.recipients, 1);
    assert.ok(r.email.detail.ai_cost_usd > 0);

    const mime = decodeRaw(r.email.send.raw);
    assert.ok(mime.startsWith('To: owner@example.com'));
    assert.ok(mime.includes('multipart/alternative'));
    const html = Buffer.from(mime.split('Content-Type: text/html; charset=UTF-8')[1].split('\r\n\r\n')[1].split('--shelf')[0].replace(/\r\n/g, ''), 'base64').toString('utf8');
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
