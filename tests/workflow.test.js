// Runs the report workflows' Code nodes, as built for n8n, in order, with a
// stand-in for n8n's $() fed by the test database and a fake AI reply.

const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const { createTestDb } = require('./helpers/db');
const crypto = require('node:crypto');
const { SETTINGS, WEEKDAY_NAMES } = require('../n8n/lib/settings');

const ROOT = path.join(__dirname, '..');
const WF_DIR = path.join(ROOT, 'n8n', 'workflows');
const STAND_IN_SECRET = 'stand-in-signing-secret-8f3a';

let ctx;
const wf = {};
before(async () => {
  // Build with stand-in values so the test never needs the real .env.
  execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'build-workflows.js')], {
    env: { ...process.env, SUPABASE_URL: 'https://test.supabase.co', CONFIG_SHEET_ID: 'test-sheet', SLACK_SIGNING_SECRET: STAND_IN_SECRET },
    stdio: 'pipe',
  });
  for (const slug of ['daily-pulse', 'weekly-report', 'watchlist-alerts', 'slack-actions', 'slack-questions', 'demo-topup']) {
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
    assert.equal(r.email.detail.summary.headline, r.check.summary.headline, 'kept for the dashboard archive');
    assert.equal(r.email.detail.data_through, '2026-12-06');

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
    assert.ok(!JSON.stringify(r.email.detail.summary).includes('98,765'), 'the archive keeps what was sent');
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

// ---------------------------------------------------------------- watchlist alerts and Slack buttons

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;

/** Run one Code node on several items. outputs maps node names to their items ([{ json, binary }]). */
async function runItems(workflow, name, outputs, inputItems, self = {}) {
  const node = workflow.nodes.find((n) => n.name === name);
  assert.ok(node, `node "${name}" exists`);
  const items = (other) => {
    if (!(other in outputs)) throw new Error(`${name} reads node "${other}", which hasn't run`);
    return outputs[other];
  };
  const $ = (other) => ({ first: () => items(other)[0], all: () => items(other) });
  const $input = { first: () => inputItems[0], all: () => inputItems };
  const fn = new AsyncFunction('$input', '$', 'Buffer', node.parameters.jsCode);
  outputs[name] = await fn.call(self, $input, $, Buffer);
  return outputs[name];
}

/** An n8n expression from a node parameter, as a function of $json. */
function expression(workflow, nodeName) {
  const node = workflow.nodes.find((n) => n.name === nodeName);
  const left = node.parameters.conditions.conditions[0].leftValue;
  return new Function('$json', `return (${left.replace(/^=\{\{\s*/, '').replace(/\s*\}\}$/, '')});`);
}

const watchlistSheet = (rows) => ({ values: rows });
const slackOk = (m) => ({ ok: true, channel: 'C0ALERTS', ts: `1765.${m.alert_id}` });

/** Runs the alerts workflow from trigger to "Record posts", with Slack's replies faked. */
async function runAlerts({ trigger, settings, watchlist = watchlistSheet([]), reply = slackOk }) {
  const w = wf['watchlist-alerts'];
  const out = {};
  await runItems(w, 'Config', out, [{ json: trigger }]);
  out['Read settings'] = [{ json: { values: settingsRows(settings) } }];
  out['Read watchlist'] = [{ json: watchlist }];
  const [clock] = await ctx.rows('select store_clock() as c');
  out['Store clock'] = [{ json: clock.c }];
  const d = (await runItems(w, 'Decide', out, out['Store clock']))[0].json;
  if (!d.due || !d.fresh) return { d };
  const [r] = await ctx.rows('select run_alerts($1::date, $2) as r', [d.day, JSON.stringify(d.rules)]);
  out['Check alerts'] = [{ json: r.r }];
  const msgs = (await runItems(w, 'Build messages', out, out['Check alerts'])).map((i) => i.json);
  if (!msgs[0].has_post) return { d, msgs };
  out['Post to Slack'] = msgs.map((m) => ({ json: reply(m) }));
  const rep = (await runItems(w, 'Read Slack replies', out, out['Post to Slack']))[0].json;
  await ctx.rows('select alerts_posted($1)', [JSON.stringify(rep.results)]);
  return { d, msgs, rep };
}

describe('watchlist alerts workflow, end to end (Code nodes as built)', () => {
  test('"Run now" for Jul 6 posts the stockout and low stock once, then stays quiet', async () => {
    await ctx.db.exec('truncate alerts restart identity');
    const r = await runAlerts({ trigger: { body: { day: '2026-07-06' } } });
    assert.equal(r.d.manual, true);
    assert.equal(r.d.day, '2026-07-06');
    assert.equal(r.d.channel, '#shelf-alerts');
    assert.deepEqual(r.msgs.map((m) => `${m.kind}:${m.sku}`).sort(), ['low_stock:HS-SPF-TNT', 'out_of_stock:HS-CLN-GEL']);
    assert.ok(r.msgs.every((m) => m.post.channel === '#shelf-alerts' && m.post.blocks.length === 3));
    assert.equal(r.rep.status, 'sent');
    assert.equal(r.rep.detail.posted, 2);
    const [row] = await ctx.rows("select slack_channel, slack_ts from alerts where kind = 'out_of_stock'");
    assert.equal(row.slack_channel, 'C0ALERTS');

    const again = await runAlerts({ trigger: { body: { day: '2026-07-06' } } });
    assert.equal(again.msgs[0].has_post, false);
    assert.equal(again.msgs[0].detail.quiet, 2);
    assert.equal(again.msgs[0].status, 'sent');
  });

  test('the Watchlist tab is applied, and a missing tab watches everything', async () => {
    await ctx.db.exec('truncate alerts restart identity');
    const off = await runAlerts({
      trigger: { body: { day: '2026-07-06' } },
      watchlist: watchlistSheet([['HS-CLN-GEL', 'Gentle Gel Cleanser', 'no', '', '']]),
    });
    assert.deepEqual(off.msgs.map((m) => m.sku), ['HS-SPF-TNT']);

    await ctx.db.exec('truncate alerts restart identity');
    const missing = await runAlerts({ trigger: { body: { day: '2026-07-06' } }, watchlist: { error: { message: 'Unable to parse range' } } });
    assert.equal(missing.msgs.length, 2);
    assert.ok(missing.rep.detail.settings_warnings.some((x) => x.includes('Watchlist tab could not be read')));
  });

  test('when no post reaches Slack the run fails, and the alerts are posted again next time', async () => {
    await ctx.db.exec('truncate alerts restart identity');
    const r = await runAlerts({ trigger: { body: { day: '2026-07-06' } }, reply: () => ({ ok: false, error: 'not_in_channel' }) });
    assert.equal(r.rep.status, 'failed');
    assert.deepEqual(r.rep.errors, ['not_in_channel']);
    const retry = await runAlerts({ trigger: { body: { day: '2026-07-06' } } });
    assert.equal(retry.msgs.length, 2);
  });

  test('the schedule fires from the alerts hour and not when switched off; a day without data is held', async () => {
    const [clock] = await ctx.rows('select store_clock() as c');
    const hour = clock.c.local_hour;
    if (hour < 23) assert.equal((await runAlerts({ trigger: {}, settings: { alerts_hour: hour + 1 } })).d.due, false);
    const onTime = (await runAlerts({ trigger: {}, settings: { alerts_hour: hour } })).d;
    assert.equal(onTime.due, true);
    assert.equal(onTime.manual, false);
    assert.equal((await runAlerts({ trigger: {}, settings: { slack_alerts: 'off', alerts_hour: 0 } })).d.due, false);
    const late = (await runAlerts({ trigger: { body: { day: '2026-12-09' } } })).d;
    assert.equal(late.fresh, false);
  });
});

describe('Slack actions workflow (button clicks)', () => {
  /** A click as Slack sends it: form-encoded payload, signed with the signing secret. */
  function slackRequest(payload, { secret, age = 0, tamper = false } = {}) {
    const raw = `payload=${encodeURIComponent(JSON.stringify(payload))}`;
    const timestamp = String(Math.floor(Date.now() / 1000) - age);
    const signature = `v0=${crypto.createHmac('sha256', secret).update(`v0:${timestamp}:${raw}`).digest('hex')}`;
    const sentRaw = tamper ? raw.replace('snooze_alert', 'handle_alert') : raw;
    return {
      json: {
        headers: { 'x-slack-request-timestamp': timestamp, 'x-slack-signature': signature },
        body: { payload: decodeURIComponent(sentRaw.slice('payload='.length)) },
      },
      binary: { data: { mimeType: 'application/x-www-form-urlencoded' } },
      raw: sentRaw,
    };
  }

  /** Runs the workflow up to "Genuine Slack request?" and returns the outputs and the verdict. */
  async function receive(req) {
    const w = wf['slack-actions'];
    const out = { 'Slack button': [req] };
    const config = (await runItems(w, 'Config', out, [req]))[0];
    assert.ok(config.binary, 'the raw body is passed on');
    const helpers = { getBinaryDataBuffer: async () => Buffer.from(req.raw, 'utf8') };
    const read = (await runItems(w, 'Read Slack request', out, [config], { helpers }))[0].json;
    const expected = crypto.createHmac('sha256', config.json.signing_secret).update(read.base_string).digest('hex');
    const signed = { ...read, expected_signature: expected };
    out['Sign request'] = [{ json: signed }];
    return { w, out, genuine: expression(w, 'Genuine Slack request?')(signed) };
  }

  const clickPayload = (alertId, actionId, blocks) => ({
    type: 'block_actions',
    user: { id: 'U0OWNER', username: 'owner' },
    channel: { id: 'C0ALERTS' },
    message: { ts: '1765.1', text: 'Out of stock: Gentle Gel Cleanser', blocks },
    actions: [{ action_id: actionId, value: String(alertId) }],
  });

  test('a genuine "Snooze 7 days" click snoozes the alert and removes the buttons', async () => {
    await ctx.db.exec('truncate alerts restart identity');
    const run = await runAlerts({ trigger: { body: { day: '2026-07-06' } } });
    const msg = run.msgs.find((m) => m.kind === 'out_of_stock');
    const secret = wf['slack-actions'].nodes.find((n) => n.name === 'Config').parameters.jsCode.match(/"signing_secret": "([^"]+)"/)[1];

    const { w, out, genuine } = await receive(slackRequest(clickPayload(msg.alert_id, 'snooze_alert', msg.post.blocks), { secret }));
    assert.equal(genuine, true);
    const click = (await runItems(w, 'Read click', out, out['Sign request']))[0].json;
    assert.equal(expression(w, 'Alert button?')(click), true);
    assert.deepEqual([click.action, click.alert_id, click.by], ['snooze', msg.alert_id, 'owner (U0OWNER)']);

    const [res] = await ctx.rows('select resolve_alert($1, $2, $3) as r', [click.alert_id, click.action, click.by]);
    assert.equal(res.r.status, 'snoozed');
    const update = (await runItems(w, 'Build update', out, [{ json: res.r }]))[0].json.body;
    assert.deepEqual([update.channel, update.ts], ['C0ALERTS', '1765.1']);
    assert.ok(!update.blocks.some((b) => b.type === 'actions'));
    assert.match(update.blocks.at(-1).elements[0].text, /^:zzz: Snoozed by <@U0OWNER>\. Quiet until /);
  });

  test('a tampered, unsigned or old request is refused', async () => {
    const secret = wf['slack-actions'].nodes.find((n) => n.name === 'Config').parameters.jsCode.match(/"signing_secret": "([^"]+)"/)[1];
    const payload = clickPayload(1, 'snooze_alert', []);
    assert.equal((await receive(slackRequest(payload, { secret, tamper: true }))).genuine, false);
    assert.equal((await receive(slackRequest(payload, { secret: 'wrong-secret' }))).genuine, false);
    assert.equal((await receive(slackRequest(payload, { secret, age: 600 }))).genuine, false);
  });

  test('the public copy has no signing secret', () => {
    const text = fs.readFileSync(path.join(WF_DIR, 'slack-actions.json'), 'utf8');
    assert.ok(!text.includes(STAND_IN_SECRET));
    assert.ok(text.includes('YOUR-SLACK-SIGNING-SECRET'));
  });
});

// ---------------------------------------------------------------- Slack questions

describe('Slack questions workflow, end to end (Code nodes as built)', () => {
  const qa = require('../n8n/lib/qa');
  const w = () => wf['slack-questions'];
  const secret = () => w().nodes.find((n) => n.name === 'Config').parameters.jsCode.match(/"signing_secret": "([^"]+)"/)[1];

  /** An event as Slack sends it: a JSON body, signed with the signing secret. */
  function eventRequest(payload, { key = secret(), tamper = false } = {}) {
    const raw = JSON.stringify(payload);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = `v0=${crypto.createHmac('sha256', key).update(`v0:${timestamp}:${raw}`).digest('hex')}`;
    const sent = tamper ? raw.replace('last month', 'last year') : raw;
    return { json: { headers: { 'x-slack-request-timestamp': timestamp, 'x-slack-signature': signature }, body: JSON.parse(sent) }, binary: { data: {} }, raw: sent };
  }

  const dm = (text, ts, thread) => ({
    type: 'event_callback',
    authorizations: [{ user_id: 'UBOT' }],
    event: { type: 'message', channel_type: 'im', channel: 'D0OWNER', user: 'U0OWNER', text, ts, ...(thread ? { thread_ts: thread } : {}) },
  });
  const toolCall = (calls) => ({
    output: [
      { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'opaque' },
      ...calls.map(([name, args], i) => ({ type: 'function_call', id: `fc_${i}`, call_id: `call_${name}_${i}`, name, arguments: JSON.stringify(args) })),
    ],
    usage: { input_tokens: 2000, output_tokens: 150 },
  });

  /** Runs the workflow from the Slack request to "Finish answer". ai(k, body, state) gives the reply of round k. */
  async function ask(payload, ai, { placeholder = { ok: true, ts: '9999.1' } } = {}) {
    const out = {};
    const req = eventRequest(payload);
    out['Slack event'] = [req];
    const config = (await runItems(w(), 'Config', out, [req]))[0];
    const helpers = { getBinaryDataBuffer: async () => Buffer.from(req.raw, 'utf8') };
    const read = (await runItems(w(), 'Read Slack request', out, [config], { helpers }))[0].json;
    const signed = { ...read, expected_signature: crypto.createHmac('sha256', config.json.signing_secret).update(read.base_string).digest('hex') };
    out['Sign request'] = [{ json: signed }];
    const genuine = expression(w(), 'Genuine Slack request?')(signed);
    if (!genuine) return { genuine };
    const ev = (await runItems(w(), 'Read event', out, [{ json: signed }]))[0].json;
    if (!ev.answer) return { genuine, ev };
    const [c] = await ctx.rows('select qa_claim($1, $2, $3, $4, $5, $6) as c', [ev.channel, ev.thread_ts, ev.message_ts, ev.user, ev.question, ev.need_known_thread]);
    out['Claim question'] = [{ json: c.c }];
    if (!c.c.claimed) return { genuine, ev, claim: c.c };
    out['Post placeholder'] = [{ json: placeholder }];
    out['Read settings'] = [{ json: { values: settingsRows() } }];
    let req2 = (await runItems(w(), 'Build AI request', out, out['Read settings']))[0].json;
    const bodies = [req2.body];
    let reply;
    for (let k = 1; ; k += 1) {
      const response = ai(k, req2.body, req2.state);
      out[`Ask AI ${k}`] = [{ json: response }];
      reply = (await runItems(w(), `Read reply ${k}`, out, out[`Ask AI ${k}`]))[0].json;
      if (reply.done || k === qa.QA_MAX_ROUNDS) break;
      const [t] = await ctx.rows('select qa_tools($1, $2) as r', [JSON.stringify(reply.calls), 14]);
      out[`Run tools ${k}`] = [{ json: t.r }];
      req2 = (await runItems(w(), `Build AI request ${k + 1}`, out, out[`Run tools ${k}`]))[0].json;
      bodies.push(req2.body);
    }
    const finish = (await runItems(w(), 'Finish answer', out, [{ json: reply }]))[0].json;
    await ctx.rows('select qa_finish($1, $2, $3, $4, $5)', [c.c.id, 'answered', finish.answer, '9999.1', JSON.stringify(finish.detail)]);
    return { genuine, ev, claim: c.c, bodies, finish };
  }

  /** An answer that quotes the formatted tool results (as a good model does). */
  const quoting = (state) => {
    const m = state.tool_results[0].output.metrics;
    return aiReply({ answer: `Net sales were *${m.net_sales}* from ${m.orders} orders in ${state.tool_results[0].output.period.label}.` }, { input_tokens: 2500, output_tokens: 80 });
  };

  test('a DM: tools run, the checked AI answer replaces "Looking into it"', async () => {
    await ctx.db.exec('truncate qa_turns restart identity');
    const r = await ask(dm('How did we do last month?', '100.1'), (k, body, state) => (k === 1
      ? toolCall([['sales_summary', { period: 'last_month', from: null, to: null, product: null }]])
      : quoting(state)));
    assert.equal(r.genuine, true);
    assert.equal(r.bodies.length, 2);
    assert.equal(r.bodies[0].model, 'gpt-5.4-mini', 'the weekly model from the Sheet');
    assert.equal(r.bodies[0].reasoning.effort, 'low');
    const outputs = r.bodies[1].input.filter((i) => i.type === 'function_call_output');
    assert.equal(outputs.length, 1);
    assert.match(outputs[0].output, /"label":"Nov 1 to 30, 2026"/);
    assert.ok(r.bodies[1].input.some((i) => i.type === 'reasoning'), 'reasoning items are passed back');

    assert.equal(r.finish.detail.source, 'ai');
    assert.deepEqual(r.finish.detail.tools, ['sales_summary']);
    assert.ok(r.finish.detail.ai_cost_usd > 0);
    assert.equal(r.finish.method, 'chat.update');
    assert.equal(r.finish.body.ts, '9999.1');
    assert.match(r.finish.answer, /^Net sales were \*\$76,512\* from 1,348 orders in Nov 1 to 30, 2026\.$/);
  });

  test('a follow-up in the thread gets the history; the same message twice is answered once', async () => {
    const r = await ask(dm('And the month before?', '100.5', '100.1'), (k, body, state) => (k === 1
      ? toolCall([['sales_summary', { period: 'custom', from: '2026-10-01', to: '2026-10-31', product: null }]])
      : quoting(state)));
    assert.deepEqual(r.bodies[0].input.slice(0, 2).map((i) => i.role), ['user', 'assistant']);
    assert.match(r.bodies[0].input[1].content, /\$76,512/);
    assert.equal(r.finish.detail.source, 'ai');
    const again = await ask(dm('And the month before?', '100.5', '100.1'), () => { throw new Error('should not reach the AI'); });
    assert.equal(again.claim.reason, 'duplicate');
  });

  test('the last round must answer, and an invented number falls back to code', async () => {
    const r = await ask(dm('Tell me everything', '200.1'), (k) => (k < 3
      ? toolCall([['stock_levels', { product: null }]])
      : aiReply({ answer: 'You have 123,456 units in stock.' })));
    assert.equal(r.bodies.length, 3);
    assert.equal(r.bodies[2].tool_choice, 'none');
    assert.equal(r.finish.detail.rounds, 3);
    assert.equal(r.finish.detail.source, 'fallback');
    assert.deepEqual(r.finish.detail.unknown_numbers, [123456]);
    assert.match(r.finish.answer, /^Here is what the data shows:\n• \*Stock as of /);
  });

  test('an OpenAI failure still answers, posted fresh when the placeholder failed', async () => {
    const r = await ask(dm('How are we doing?', '300.1'), () => ({ error: { message: 'timeout' } }), { placeholder: { ok: false, error: 'not_in_channel' } });
    assert.equal(r.finish.detail.source, 'fallback');
    assert.match(r.finish.detail.fallback_reason, /^ai_call_failed: timeout/);
    assert.equal(r.finish.method, 'chat.postMessage');
    assert.equal(r.finish.body.thread_ts, '300.1');
    assert.match(r.finish.answer, /^Sorry/);
  });

  test('Slack\'s URL check is answered; a tampered request is refused; chatter is ignored', async () => {
    const check = await ask({ type: 'url_verification', challenge: 'chal-123' }, () => null);
    assert.deepEqual(check.ev.respond, { challenge: 'chal-123' });
    assert.equal(w().nodes.find((n) => n.name === 'Reply to Slack').parameters.responseBody, '={{ $json.respond }}');

    const out = {};
    const req = eventRequest(dm('How did we do last month?', '400.1'), { tamper: true });
    out['Slack event'] = [req];
    const config = (await runItems(w(), 'Config', out, [req]))[0];
    const read = (await runItems(w(), 'Read Slack request', out, [config], { helpers: { getBinaryDataBuffer: async () => Buffer.from(req.raw) } }))[0].json;
    const expected = crypto.createHmac('sha256', config.json.signing_secret).update(read.base_string).digest('hex');
    assert.equal(expression(w(), 'Genuine Slack request?')({ ...read, expected_signature: expected }), false);

    const chatter = await ask({ ...dm('lunch?', '500.1'), event: { ...dm('lunch?', '500.1').event, channel_type: 'channel' } }, () => null);
    assert.equal(chatter.ev.answer, false);
  });

  test('the workflow has as many AI rounds as the library allows; no secret in the public copy', () => {
    assert.equal(w().nodes.filter((n) => /^Ask AI \d$/.test(n.name)).length, qa.QA_MAX_ROUNDS);
    const text = fs.readFileSync(path.join(WF_DIR, 'slack-questions.json'), 'utf8');
    assert.ok(!text.includes(STAND_IN_SECRET));
    assert.ok(text.includes('YOUR-SLACK-SIGNING-SECRET'));
  });
});

describe('demo top-up workflow', () => {
  const w = () => wf['demo-topup'];
  const body = (request) => {
    const node = w().nodes.find((n) => n.name === 'Release days');
    const expr = node.parameters.jsonBody.replace(/^=\{\{\s*/, '').replace(/\s*\}\}$/, '');
    return JSON.parse(new Function('$json', `return (${expr});`)({ request }));
  };

  test('runs at minute 0, before the alerts, the pulse and the weekly report', () => {
    const cron = (slug) => wf[slug].nodes.find((n) => n.name === 'Every hour').parameters.rule.interval[0].expression;
    assert.equal(cron('demo-topup'), '0 * * * *');
    for (const slug of ['watchlist-alerts', 'daily-pulse', 'weekly-report']) {
      assert.ok(Number(cron(slug).split(' ')[0]) > 0, `${slug} runs after the top-up`);
    }
  });

  test('releases up to yesterday by default; Run now may name a day', () => {
    assert.deepEqual(body({}), {});
    assert.deepEqual(body({ through: '2026-12-20' }), { p_through: '2026-12-20' });
    assert.deepEqual(body({ through: 'tomorrow' }), {});
    const node = w().nodes.find((n) => n.name === 'Release days');
    assert.match(node.parameters.url, /rpc\/demo_release_days$/);
  });

  test('Run now needs the webhook secret', () => {
    const hook = w().nodes.find((n) => n.name === 'Run now');
    assert.equal(hook.parameters.authentication, 'headerAuth');
    assert.equal(hook.parameters.path, 'shelf-demo-topup');
  });
});

describe('SHELF_DEMO switch (client deployments)', () => {
  const B = require('../scripts/build-workflows');
  const env = (demo) => ({ SUPABASE_URL: 'https://test.supabase.co', CONFIG_SHEET_ID: 'test-sheet', ...(demo === undefined ? {} : { SHELF_DEMO: demo }) });

  test('on by default; off, false, no or 0 turn it off', () => {
    assert.equal(B.isDemo(env()), true);
    assert.equal(B.isDemo(env('on')), true);
    for (const v of ['off', 'false', 'No', ' 0 ']) assert.equal(B.isDemo(env(v)), false, v);
  });

  test('the emails drop the demo note when it is off', () => {
    assert.match(B.configCode(env(), 'low'), /"demo": true/);
    assert.match(B.configCode(env('off'), 'low'), /"demo": false/);
  });

  test('a client deployment never gets the demo top-up', () => {
    const built = [['daily-pulse', {}], ['demo-topup', {}], ['health', {}]];
    const said = [];
    assert.deepEqual(B.withoutDemoParts(built, env(), (m) => said.push(m)).map(([s]) => s), ['daily-pulse', 'demo-topup', 'health']);
    assert.deepEqual(B.withoutDemoParts(built, env('off'), (m) => said.push(m)).map(([s]) => s), ['daily-pulse', 'health']);
    assert.equal(said.length, 1);
  });
});

describe('run-now helper', () => {
  const R = require('../scripts/run-now');

  test('names the right webhook and passes only the option given', () => {
    assert.deepEqual(R.requestFor('pulse', ['--day', '2026-11-27']), { path: 'shelf-daily-pulse', body: { day: '2026-11-27' } });
    assert.deepEqual(R.requestFor('weekly', ['--week', '2026-11-23']), { path: 'shelf-weekly-report', body: { week_start: '2026-11-23' } });
    assert.deepEqual(R.requestFor('health', []), { path: 'shelf-health-check', body: {} });
    assert.deepEqual(R.requestFor('sync', ['--day', 'x']), { path: 'shelf-shopify-sync', body: {} });
    assert.throws(() => R.requestFor('nope', []), /Unknown workflow/);
  });
});
