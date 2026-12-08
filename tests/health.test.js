// Health: late data, reports that gave up and crashed workflows, told in Slack
// once, with a thread reply when late data is back or the day ended without it.
// The SQL runs in PGlite on the demo data (through 2026-12-06, New York time);
// "now" is passed in as a store-local time so the tests never depend on the clock.

const fs = require('node:fs');
const path = require('node:path');
const { test, before, describe } = require('node:test');
const assert = require('node:assert/strict');
const { createTestDb } = require('./helpers/db');
const H = require('../n8n/lib/health');
const { parseSettings } = require('../n8n/lib/settings');

let ctx;
before(async () => { ctx = await createTestDb(); });

const q = async (sql, params = []) => (await ctx.db.query(sql, params)).rows;
const one = async (sql, params = []) => (await q(sql, params))[0];
const check = async (local, lateHour = 6) => (await one('select health_check($1, $2::timestamp) as r', [lateHour, local])).r;
const findings = async (local, lateHour = 6) => (await one('select health_findings($1, $2::timestamp) as r', [lateHour, local])).r;
const posted = (results) => q('select health_posted($1::jsonb)', [JSON.stringify(results)]);
const ok = (incident_id, what, ts) => ({ incident_id, what, ok: true, channel: 'C0OPS', ts, error: null });
const held = async (kind, day) => {
  const { c } = await one('select claim_report_run($1, $2::date, false) as c', [kind, day]);
  await q("select finish_report_run($1, 'held', '{}'::jsonb)", [c.run_id]);
  return c.run_id;
};
const setThrough = (day) => q('update store_settings set data_through = $1::date', [day]);
const reset = async () => {
  await q('delete from health_incidents');
  await q('delete from report_runs');
  await q('delete from sync_runs');
  await setThrough('2026-12-06');
};

// ---------------------------------------------------------------- findings

describe('health_findings', () => {
  test('data counts as late only from the late hour, when it misses yesterday', async () => {
    await reset();
    let f = await findings('2026-12-07 23:00');
    assert.equal(f.late, false, 'Dec 6 is yesterday on Dec 7');
    f = await findings('2026-12-08 05:59');
    assert.equal(f.late, false, 'before the late hour');
    f = await findings('2026-12-08 06:00');
    assert.equal(f.late, true);
    assert.equal(f.expected_through, '2026-12-07');
    assert.equal(f.days_behind, 1);
    assert.equal(f.store.data_through, '2026-12-06');
    assert.equal(f.local_time, '2026-12-08 06:00');
    f = await findings('2026-12-08 06:00', 9);
    assert.equal(f.late, false, 'the hour comes from the Settings tab');
  });

  test('held reports count as waiting while they can still go out', async () => {
    await reset();
    const pulse = await held('daily_pulse', '2026-12-07');
    await held('daily_pulse', '2026-12-05'); // an old one: never sent now
    const weekly = await held('weekly_report', '2026-11-30'); // report day Dec 7
    let f = await findings('2026-12-08 08:00');
    assert.deepEqual(f.waiting.map((w) => w.id).sort(), [pulse, weekly].sort());
    f = await findings('2026-12-10 08:00');
    assert.deepEqual(f.waiting, [], 'the weekly report waits 2 days after its report day, then gives up');
  });

  test('the last Shopify sync is reported', async () => {
    await reset();
    await q("insert into sync_runs (status, through, detail, started_at) values ('failed', '2026-12-07', '{\"error\":\"Bulk export failed\"}', '2026-12-08 11:30+00')");
    const f = await findings('2026-12-08 07:00');
    assert.equal(f.last_sync.status, 'failed');
    assert.equal(f.last_sync.error, 'Bulk export failed');
    assert.equal(f.last_sync.started, '2026-12-08 06:30', 'in store time');
  });
});

// ---------------------------------------------------------------- incidents

describe('health_check', () => {
  test('late data is posted once, then the thread hears when it is back', async () => {
    await reset();
    let r = await check('2026-12-08 05:45');
    assert.deepEqual([r.to_post.length, r.to_reply.length], [0, 0], 'not late before 6');

    r = await check('2026-12-08 06:45');
    assert.equal(r.to_post.length, 1);
    const id = r.to_post[0].id;
    assert.equal(r.to_post[0].kind, 'data_late');
    assert.equal(r.to_post[0].store_day, '2026-12-08');
    await posted([ok(id, 'post', '1765.1')]);

    // Still late: quiet. The pulse holds in the meantime.
    const pulse = await held('daily_pulse', '2026-12-07');
    r = await check('2026-12-08 07:45');
    assert.deepEqual([r.to_post.length, r.to_reply.length], [0, 0]);

    // Data in, but the held pulse hasn't gone out yet: wait for it.
    await setThrough('2026-12-07');
    r = await check('2026-12-08 08:45');
    assert.deepEqual([r.to_post.length, r.to_reply.length], [0, 0]);

    // The pulse went out: reply in the thread, once.
    await q("update report_runs set status = 'sent' where id = $1", [pulse]);
    r = await check('2026-12-08 09:45');
    assert.equal(r.to_reply.length, 1);
    const reply = r.to_reply[0];
    assert.equal(reply.outcome, 'back');
    assert.equal(reply.slack_ts, '1765.1');
    assert.deepEqual(reply.detail.affected.map((a) => [a.kind, a.status]), [['daily_pulse', 'sent']]);
    await posted([ok(id, 'reply', '1765.2')]);
    r = await check('2026-12-08 10:45');
    assert.deepEqual([r.to_post.length, r.to_reply.length], [0, 0]);
  });

  test('a day that ends without the data: the old thread says what was skipped, a new day posts again', async () => {
    await reset();
    let r = await check('2026-12-08 06:45');
    const first = r.to_post[0].id;
    await posted([ok(first, 'post', '1765.10')]);
    await held('alerts', '2026-12-07');
    await held('daily_pulse', '2026-12-07');

    r = await check('2026-12-09 01:45');
    assert.equal(r.to_post.length, 0, 'a new incident waits for the late hour');
    assert.equal(r.to_reply.length, 1);
    assert.equal(r.to_reply[0].outcome, 'skipped');
    assert.deepEqual(r.to_reply[0].detail.affected.map((a) => [a.kind, a.status]), [['alerts', 'held'], ['daily_pulse', 'held']]);
    await posted([ok(first, 'reply', '1765.11')]);

    r = await check('2026-12-09 06:45');
    assert.equal(r.to_post.length, 1);
    assert.notEqual(r.to_post[0].id, first);
    assert.equal(r.findings.days_behind, 2);
  });

  test('a late-data post that failed is tried again, at most 3 times', async () => {
    await reset();
    let r = await check('2026-12-08 06:45');
    const id = r.to_post[0].id;
    for (let i = 0; i < 3; i += 1) {
      await posted([{ incident_id: id, what: 'post', ok: false, error: 'not_in_channel' }]);
      r = await check('2026-12-08 07:45');
      assert.equal(r.to_post.length, i < 2 ? 1 : 0);
    }
    const row = await one('select post_attempts, post_error from health_incidents where id = $1', [id]);
    assert.deepEqual([row.post_attempts, row.post_error], [3, 'not_in_channel']);
  });

  test('data back before the first post got through: nothing to say', async () => {
    await reset();
    let r = await check('2026-12-08 06:45');
    await posted([{ incident_id: r.to_post[0].id, what: 'post', ok: false, error: 'ratelimited' }]);
    await setThrough('2026-12-07');
    r = await check('2026-12-08 07:45');
    assert.deepEqual([r.to_post.length, r.to_reply.length], [0, 0]);
  });

  test('a report that gave up is posted once', async () => {
    await reset();
    await setThrough('2026-12-07');
    await q("insert into report_runs (kind, report_date, status, attempts, finished_at, detail) values ('daily_pulse', '2026-12-07', 'failed', 3, now(), '{\"error\":\"no recipients in the config sheet\"}')");
    await q("insert into report_runs (kind, report_date, status, attempts, finished_at) values ('alerts', '2026-12-07', 'failed', 2, now())");
    let r = await check('2026-12-08 07:45');
    assert.equal(r.to_post.length, 1, 'only after its 3rd attempt');
    assert.deepEqual([r.to_post[0].kind, r.to_post[0].key, r.to_post[0].store_day], ['report_failed', 'daily_pulse', '2026-12-07']);
    await posted([ok(r.to_post[0].id, 'post', '1765.20')]);
    r = await check('2026-12-08 08:45');
    assert.equal(r.to_post.length, 0);
  });
});

describe('crashed workflows', () => {
  const failed = async (wf, error, local = '2026-12-08 14:30') =>
    (await one('select health_workflow_failed($1, $2::jsonb, $3::timestamp) as r', [wf, JSON.stringify({ node: 'Read settings', error }), local])).r;

  test('one incident per workflow per store day, counted', async () => {
    await reset();
    const a = await failed('Shelf Analyst | Daily pulse', 'Sheets said 503');
    assert.equal(a.count, 1);
    assert.equal(a.slack_ts, null);
    assert.equal(a.store.name, 'Halden Skin');
    await posted([ok(a.id, 'post', '1765.30')]);
    const b = await failed('Shelf Analyst | Daily pulse', 'Sheets said 500');
    assert.deepEqual([b.id, b.count, b.slack_ts, b.slack_channel], [a.id, 2, '1765.30', 'C0OPS']);
    const other = await failed('Shelf Analyst | Weekly report', 'boom');
    assert.notEqual(other.id, a.id);
    const tomorrow = await failed('Shelf Analyst | Daily pulse', 'again', '2026-12-09 01:00');
    assert.notEqual(tomorrow.id, a.id);
    const row = await one('select detail from health_incidents where id = $1', [a.id]);
    assert.equal(row.detail.error, 'Sheets said 500', 'keeps the latest error');
  });

  test('an update whose message is gone makes the next failure post a fresh one', async () => {
    await reset();
    const a = await failed('Shelf Analyst | Daily pulse', 'x');
    await posted([ok(a.id, 'post', '1765.40')]);
    await posted([{ incident_id: a.id, what: 'update', ok: false, error: 'message_not_found' }]);
    const b = await failed('Shelf Analyst | Daily pulse', 'y');
    assert.equal(b.slack_ts, null);
  });

  test('sync_abort closes the open sync run only', async () => {
    await reset();
    await q("insert into sync_runs (status, through) values ('ok', '2026-12-06'), ('running', '2026-12-07')");
    const r = (await one("select sync_abort('Bulk export failed') as r")).r;
    assert.equal(r.closed.length, 1);
    const rows = await q('select status, detail from sync_runs order by id');
    assert.deepEqual(rows.map((x) => x.status), ['ok', 'failed']);
    assert.equal(rows[1].detail.error, 'Bulk export failed');
    assert.deepEqual((await one('select sync_abort() as r')).r.closed, []);
  });
});

// ---------------------------------------------------------------- messages

describe('messages', () => {
  const F = {
    store: { name: 'Halden Skin', data_through: '2026-12-05' },
    local_date: '2026-12-08', local_time: '2026-12-08 06:45', expected_through: '2026-12-07', days_behind: 2, late: true,
    waiting: [{ id: 1, kind: 'alerts', report_date: '2026-12-07' }, { id: 2, kind: 'weekly_report', report_date: '2026-11-30' }],
    last_sync: { status: 'failed', started: '2026-12-08 06:30', error: 'Bulk export failed' },
  };

  test('late data says how far behind, what is waiting and how the sync went', () => {
    const text = H.lateLines(F).join('\n');
    assert.match(text, /Data is late: Halden Skin/);
    assert.match(text, /latest data is for Saturday, Dec 5\. By now it should reach Monday, Dec 7 \(2 days behind\)/);
    assert.match(text, /Waiting: watchlist alerts for Dec 7 and weekly report for Nov 30 to Dec 6\. They go out/);
    assert.match(text, /Last Shopify sync failed \(started 06:30 store time\): Bulk export failed/);
    const none = H.lateLines({ ...F, waiting: [], last_sync: null }).join('\n');
    assert.match(none, /Reports hold until the data is in/);
    assert.doesNotMatch(none, /sync/);
  });

  test('thread replies: back, and a skipped day', () => {
    const back = H.replyLines({ outcome: 'back', store_day: '2026-12-08', detail: {
      data_through_at_end: '2026-12-07', affected: [{ kind: 'daily_pulse', report_date: '2026-12-07', status: 'sent' }] } }, F).join('\n');
    assert.match(back, /Data is in again \(through Monday, Dec 7\)\.\nSent: daily pulse for Dec 7\./);
    const quiet = H.replyLines({ outcome: 'back', store_day: '2026-12-08', detail: { data_through_at_end: '2026-12-07', affected: [] } }, F);
    assert.match(quiet.join('\n'), /Nothing had to wait/);
    const skipped = H.replyLines({ outcome: 'skipped', store_day: '2026-12-08', detail: {
      data_through_at_end: '2026-12-06',
      affected: [{ kind: 'daily_pulse', report_date: '2026-12-07', status: 'held', still_waiting: false },
        { kind: 'weekly_report', report_date: '2026-11-30', status: 'held', still_waiting: true }] } }, F).join('\n');
    assert.match(skipped, /The day ended without the data for Monday, Dec 7\. Data is through Sunday, Dec 6\./);
    assert.match(skipped, /Skipped: daily pulse for Dec 7\./);
    assert.match(skipped, /Still waiting: weekly report for Nov 30 to Dec 6\./);
  });

  test('healthMessages: posts to the ops channel, replies in the thread', () => {
    const items = H.healthMessages({
      findings: F,
      to_post: [{ id: 7, kind: 'data_late', store_day: '2026-12-08', detail: {} },
        { id: 8, kind: 'report_failed', key: 'daily_pulse', store_day: '2026-12-07', detail: { attempts: 3, error: 'no recipients in the config sheet' } }],
      to_reply: [{ id: 5, outcome: 'back', store_day: '2026-12-07', slack_channel: 'C0OPS', slack_ts: '1765.1', detail: { affected: [] } }],
    }, '#shelf-ops');
    assert.deepEqual(items.map((i) => [i.incident_id, i.what, i.method]), [[7, 'post', 'chat.postMessage'], [8, 'post', 'chat.postMessage'], [5, 'reply', 'chat.postMessage']]);
    assert.equal(items[0].body.channel, '#shelf-ops');
    assert.match(items[1].body.blocks[0].text.text, /Daily pulse for Dec 7 was not sent: Halden Skin[\s\S]*It failed 3 times[\s\S]*Fix: add an email address/);
    assert.deepEqual([items[2].body.channel, items[2].body.thread_ts], ['C0OPS', '1765.1']);
    assert.match(items[0].body.blocks[1].elements[0].text, /store time Dec 8, 06:45/);
  });

  test('test runs say so and are never recorded', () => {
    const late = H.testMessage(F, '#shelf-alerts');
    assert.match(late.body.blocks[0].text.text, /^_Test run as of Dec 8, 06:45 store time\. Nothing is recorded\._\n:hourglass/);
    const fine = H.testMessage({ ...F, late: false }, '#shelf-alerts');
    assert.match(fine.body.blocks[0].text.text, /Data is on time: Halden Skin\*\nThe latest data is for Saturday, Dec 5/);
  });

  test('readFailure handles both shapes n8n sends', () => {
    const exec = H.readFailure({
      execution: { id: '231', url: 'https://n8n.example/workflow/1/executions/231', error: { message: 'Sheets said 503' }, lastNodeExecuted: 'Read settings', mode: 'trigger' },
      workflow: { id: '1', name: 'Shelf Analyst | Daily pulse' },
    });
    assert.deepEqual([exec.workflow, exec.node, exec.error, exec.execution_id], ['Shelf Analyst | Daily pulse', 'Read settings', 'Sheets said 503', '231']);
    const trig = H.readFailure({ trigger: { error: { message: 'Bad cron' }, mode: 'trigger' }, workflow: { id: '2', name: 'Shelf Analyst | Weekly report' } });
    assert.deepEqual([trig.node, trig.error, trig.execution_url], ['trigger', 'Bad cron', null]);
  });

  test('a crash is posted the first time and updated after that', () => {
    const failure = { workflow: 'Shelf Analyst | Shopify sync', node: 'Catalog status', error: 'Bulk export failed: ACCESS_DENIED', execution_url: 'https://n8n.example/x/1' };
    const first = H.failureMessage(failure, { id: 3, count: 1, store_day: '2026-12-08', store: { name: 'Dev <store>' } }, '#shelf-alerts', { syncClosed: [12] });
    assert.equal(first.what, 'post');
    const text = first.body.blocks[0].text.text;
    assert.match(text, /Shelf Analyst \| Shopify sync failed\*\nStep: Catalog status\nError: Bulk export failed: ACCESS_DENIED\n<https:\/\/n8n\.example\/x\/1\|Open the run in n8n>/);
    assert.match(text, /The open sync run was closed/);
    assert.doesNotMatch(text, /times today/);
    assert.match(first.body.blocks[1].elements[0].text, /^Dev &lt;store&gt; \| Shelf Analyst health \| Dec 8$/);

    const later = H.failureMessage(failure, { id: 3, count: 4, first_time: '06:30', last_time: '09:30', store_day: '2026-12-08', slack_channel: 'C0OPS', slack_ts: '1765.5', store: {} }, '#shelf-alerts');
    assert.equal(later.what, 'update');
    assert.deepEqual([later.method, later.body.channel, later.body.ts], ['chat.update', 'C0OPS', '1765.5']);
    assert.match(later.body.blocks[0].text.text, /Failed 4 times today, first at 06:30, last at 09:30 store time/);

    const noDb = H.failureMessage(failure, { error: 'connection refused' }, '#shelf-alerts');
    assert.equal(noDb.what, 'post');
    assert.match(noDb.body.blocks[1].elements[0].text, /not recorded \(database unreachable\)/);
  });

  test('the ops channel falls back to the alerts channel', () => {
    const { settings } = parseSettings([]);
    assert.equal(settings.slack_ops_channel, '');
    assert.equal(settings.data_late_hour, 6);
    assert.equal(H.opsChannel(settings), '#shelf-alerts');
    assert.equal(H.opsChannel({ ...settings, slack_ops_channel: ' #ops ' }), '#ops');
  });
});

// ---------------------------------------------------------------- the workflow as built

describe('Health workflow (Code nodes and expressions as built)', () => {
  const { execFileSync } = require('node:child_process');
  const ROOT = path.join(__dirname, '..');
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  let wf;

  before(() => {
    execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'build-workflows.js'), '--only=health'], {
      env: { ...process.env, SUPABASE_URL: 'https://test.supabase.co', CONFIG_SHEET_ID: 'test-sheet', SHOPIFY_SYNC_SCHEMA: 'shelf_standin' },
      stdio: 'pipe',
    });
    wf = JSON.parse(fs.readFileSync(path.join(ROOT, 'n8n', 'workflows', 'health.json'), 'utf8'));
  });

  function runner() {
    const out = {};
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
      node,
      set: (name, jsons) => { out[name] = jsons.map((json) => ({ json })); },
      async code(name, input) {
        const fn = new AsyncFunction('$input', '$', 'Buffer', node(name).parameters.jsCode);
        out[name] = await fn({ first: () => input[0], all: () => input }, $, Buffer);
        return out[name];
      },
      expr(name, param, json = {}) {
        const p = param.split('.').reduce((o, k) => o[k], node(name).parameters);
        const body = (typeof p === 'object' ? p.conditions[0].leftValue : p).replace(/^=\{\{\s*/, '').replace(/\s*\}\}$/, '');
        return new Function('$json', '$', `return (${body});`)(json, $);
      },
    };
  }

  const SHEET = { values: [['Slack ops channel', '#shelf-ops'], ['Data late after (hour)', '7']] };
  const ERROR = {
    execution: { id: '99', url: 'https://n8n.example/workflow/9/executions/99', error: { message: 'Bulk export failed' }, lastNodeExecuted: 'Catalog status', mode: 'trigger' },
    workflow: { id: '9', name: 'Shelf Analyst | Shopify sync' },
  };

  test('a crashed sync: recorded, its run closed in the sync schema, posted', async () => {
    await reset();
    await q("insert into sync_runs (status, through) values ('running', '2026-12-07')");
    const r = runner();
    const [config] = await r.code('Config', [{ json: ERROR }]);
    assert.deepEqual([config.json.failed, config.json.manual, config.json.sync_schema], [true, false, 'shelf']);
    r.set('Read settings', [SHEET]);
    const [s] = await r.code('Settings', r.out['Read settings']);
    assert.deepEqual([s.json.channel, s.json.late_hour, s.json.sync_failed], ['#shelf-ops', 7, true]);
    assert.equal(r.expr('Workflow failed?', 'conditions'), true);

    const rec = JSON.parse(r.expr('Record failure', 'jsonBody'));
    const incident = (await one('select health_workflow_failed($1, $2::jsonb) as r', [rec.p_workflow, JSON.stringify(rec.p_detail)])).r;
    assert.equal(incident.workflow, 'Shelf Analyst | Shopify sync');
    r.set('Record failure', [incident]);
    assert.equal(r.expr('Sync failed?', 'conditions'), true);
    assert.equal(r.node('Close sync run').parameters.headerParameters.parameters[0].value, "={{ $('Config').first().json.sync_schema }}");
    const abort = JSON.parse(r.expr('Close sync run', 'jsonBody'));
    r.set('Close sync run', [(await one('select sync_abort($1) as r', [abort.p_error])).r]);

    const [msg] = await r.code('Build failure message', []);
    assert.deepEqual([msg.json.what, msg.json.method, msg.json.body.channel, msg.json.incident_id], ['post', 'chat.postMessage', '#shelf-ops', incident.id]);
    assert.match(msg.json.body.blocks[0].text.text, /Step: Catalog status[\s\S]*The open sync run was closed/);
    assert.equal(r.expr('Send failure', 'url', msg.json), 'https://slack.com/api/chat.postMessage');

    r.set('Send failure', [{ ok: true, channel: 'C0OPS', ts: '1765.9' }]);
    const [rep] = await r.code('Read failure reply', r.out['Send failure']);
    await posted(JSON.parse(r.expr('Record failure post', 'jsonBody', rep.json)).p_results);
    const row = await one('select slack_ts from health_incidents where id = $1', [incident.id]);
    assert.equal(row.slack_ts, '1765.9');
  });

  test('the hourly check posts, then records what Slack said', async () => {
    await reset();
    const r = runner();
    await r.code('Config', [{ json: {} }]);
    r.set('Read settings', [{ error: { message: 'Sheets unreachable' } }]);
    const [s] = await r.code('Settings', r.out['Read settings']);
    assert.deepEqual([s.json.channel, s.json.late_hour], ['#shelf-alerts', 6], 'defaults when the Sheet fails');
    assert.equal(r.expr('Workflow failed?', 'conditions'), false);
    assert.equal(r.expr('Test run?', 'conditions'), false);
    assert.deepEqual(JSON.parse(r.expr('Check health', 'jsonBody')), { p_late_hour: 6 });

    r.set('Check health', [await check('2026-12-08 06:45')]);
    const items = await r.code('Build messages', r.out['Check health']);
    assert.equal(items.length, 1);
    assert.equal(r.expr('Anything to send?', 'conditions', items[0].json), true);
    r.set('Send to Slack', [{ ok: true, channel: 'C0ALERTS', ts: '1765.7' }]);
    const [rep] = await r.code('Read Slack replies', r.out['Send to Slack']);
    await posted(JSON.parse(r.expr('Record posts', 'jsonBody', rep.json)).p_results);
    assert.equal((await check('2026-12-08 07:45')).to_post.length, 0);

    const quiet = await r.code('Build messages', [{ json: { findings: {}, to_post: [], to_reply: [] } }]);
    assert.equal(r.expr('Anything to send?', 'conditions', quiet[0].json), false);
  });

  test('Run now with a pretend time is a test run', async () => {
    await reset();
    const r = runner();
    const [config] = await r.code('Config', [{ json: { body: { as_of: '2026-12-08 09:15' } } }]);
    assert.equal(config.json.as_of, '2026-12-08T09:15');
    r.set('Read settings', [SHEET]);
    await r.code('Settings', r.out['Read settings']);
    assert.equal(r.expr('Test run?', 'conditions'), true);
    const args = JSON.parse(r.expr('Read findings', 'jsonBody'));
    assert.deepEqual(args, { p_late_hour: 7, p_local: '2026-12-08T09:15' });
    r.set('Read findings', [await findings(args.p_local, args.p_late_hour)]);
    const [m] = await r.code('Build test message', r.out['Read findings']);
    assert.match(m.json.body.blocks[0].text.text, /Test run as of Dec 8, 09:15[\s\S]*Data is late/);
    assert.equal((await q('select count(*)::int as n from health_incidents'))[0].n, 0);

    const [bad] = await r.code('Config', [{ json: { body: { as_of: 'tomorrow' } } }]);
    assert.equal(bad.json.as_of, null, 'not a time: a normal check');
  });

  test('the public copy names no schema but shelf and no error workflow', () => {
    const text = JSON.stringify(wf);
    assert.doesNotMatch(text, /shelf_standin|test\.supabase\.co|test-sheet/);
    assert.equal(wf.settings.errorWorkflow, undefined);
    assert.equal(wf.nodes.find((n) => n.name === 'Workflow failed').type, 'n8n-nodes-base.errorTrigger');
  });
});
