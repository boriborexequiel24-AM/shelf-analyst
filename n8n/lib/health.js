// Health: the Slack messages for late data, reports that gave up and workflows
// that crashed. Every fact comes from the database (health_check,
// health_workflow_failed) or from n8n's Error Trigger; this file only words it.
//
// In n8n it is pasted after pulse.js and alerts.js (day labels, slackEsc); in
// tests and scripts it loads them itself.

const HL = typeof dayLabel === 'function'
  ? { dayLabel, shortDay, slackEsc }
  : { ...require('./pulse'), ...require('./alerts') };

const REPORT_NAMES = {
  daily_pulse: 'daily pulse',
  weekly_report: 'weekly report',
  alerts: 'watchlist alerts',
};

/** "daily pulse for Dec 7", "weekly report for Nov 30 to Dec 6". */
function reportLabel(kind, reportDate) {
  const name = REPORT_NAMES[kind] || kind;
  if (kind === 'weekly_report') {
    const end = new Date(Date.parse(`${reportDate}T00:00:00Z`) + 6 * 86400000).toISOString().slice(0, 10);
    return `${name} for ${HL.shortDay(reportDate)} to ${HL.shortDay(end)}`;
  }
  return `${name} for ${HL.shortDay(reportDate)}`;
}

/** "a, b and c" */
function listWords(items) {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

const capital = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const nOf = (n, one, many) => `${n} ${n === 1 ? one : many}`;

function contextBlock(text) {
  return { type: 'context', elements: [{ type: 'mrkdwn', text }] };
}

function message(channel, notify, lines, context) {
  return {
    channel,
    text: notify,
    unfurl_links: false,
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: lines.join('\n') } },
      contextBlock(context),
    ],
  };
}

function storeName(f) {
  return HL.slackEsc((f.store && f.store.name) || 'Store');
}

function throughWords(f) {
  const through = f.store && f.store.data_through;
  return through ? HL.dayLabel(through) : 'no day yet';
}

function syncLine(f) {
  const s = f.last_sync;
  if (!s) return null;
  if (s.status === 'failed') {
    return `Last Shopify sync failed (started ${s.started.slice(11)} store time${s.error ? `): ${HL.slackEsc(String(s.error).slice(0, 200))}` : ')'}.`;
  }
  if (s.status === 'running') return `A Shopify sync is running now (started ${s.started.slice(11)} store time).`;
  return null;
}

/** The lines of a "data is late" message, from health_findings(). */
function lateLines(f) {
  const behind = f.days_behind;
  const lines = [
    `:hourglass_flowing_sand: *Data is late: ${storeName(f)}*`,
    f.store && f.store.data_through
      ? `The latest data is for ${throughWords(f)}. By now it should reach ${HL.dayLabel(f.expected_through)}${behind > 0 ? ` (${nOf(behind, 'day', 'days')} behind)` : ''}.`
      : `No data has come in yet. By now it should reach ${HL.dayLabel(f.expected_through)}.`,
  ];
  const waiting = (f.waiting || []).map((w) => reportLabel(w.kind, w.report_date));
  if (waiting.length) lines.push(`Waiting: ${listWords(waiting)}. ${waiting.length === 1 ? 'It goes' : 'They go'} out as soon as the data is in.`);
  else lines.push('Reports hold until the data is in. Nothing goes out with old numbers.');
  const sync = syncLine(f);
  if (sync) lines.push(sync);
  return lines;
}

const healthContext = (f) => `Shelf Analyst health check | store time ${HL.shortDay(f.local_date)}, ${f.local_time.slice(11)}`;

/** The thread reply when a data_late incident ends: back, or skipped. */
function replyLines(incident, f) {
  const d = incident.detail || {};
  const affected = d.affected || [];
  const sent = affected.filter((a) => a.status === 'sent').map((a) => reportLabel(a.kind, a.report_date));
  const waiting = affected.filter((a) => a.status !== 'sent' && a.still_waiting).map((a) => reportLabel(a.kind, a.report_date));
  const missed = affected.filter((a) => a.status !== 'sent' && !a.still_waiting).map((a) => reportLabel(a.kind, a.report_date));
  const through = d.data_through_at_end ? HL.dayLabel(d.data_through_at_end) : throughWords(f);

  const lines = [];
  if (incident.outcome === 'back') {
    lines.push(`:white_check_mark: Data is in again (through ${through}).`);
    lines.push(sent.length ? `Sent: ${listWords(sent)}.` : 'Nothing had to wait.');
    if (missed.length) lines.push(`Not sent: ${listWords(missed)}.`);
  } else {
    lines.push(`:x: The day ended without the data for ${HL.dayLabel(prevDay(incident.store_day))}. Data is through ${through}.`);
    if (missed.length) lines.push(`Skipped: ${listWords(missed)}.`);
    if (sent.length) lines.push(`Sent: ${listWords(sent)}.`);
    if (waiting.length) lines.push(`Still waiting: ${listWords(waiting)}.`);
  }
  return lines;
}

function prevDay(iso) {
  return new Date(Date.parse(`${iso}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
}

/** The lines of a "report gave up" message. */
function reportFailedLines(incident, storeLabel) {
  const d = incident.detail || {};
  const what = reportLabel(incident.key, incident.store_day);
  const lines = [
    `:x: *${capital(what)} was not sent: ${storeLabel}*`,
    `It failed ${nOf(Number(d.attempts) || 3, 'time', 'times')} and won't be tried again.`,
  ];
  if (d.error) lines.push(`Last error: ${HL.slackEsc(String(d.error).slice(0, 300))}`);
  if (/recipients/i.test(String(d.error || ''))) lines.push('Fix: add an email address to "Report recipients" in the config Sheet.');
  return lines;
}

/**
 * Messages from health_check()'s answer: posts for new incidents, thread replies
 * for ended ones. Items: { incident_id, what: post | reply, method, body }.
 */
function healthMessages(result, channel) {
  const f = result.findings || {};
  const items = [];
  for (const inc of result.to_post || []) {
    let lines;
    let notify;
    if (inc.kind === 'data_late') {
      lines = lateLines(f);
      notify = `Data is late: latest is ${throughWords(f)}`;
    } else {
      lines = reportFailedLines(inc, storeName(f));
      notify = `${capital(reportLabel(inc.key, inc.store_day))} was not sent`;
    }
    items.push({ incident_id: inc.id, what: 'post', method: 'chat.postMessage', body: message(channel, notify, lines, healthContext(f)) });
  }
  for (const inc of result.to_reply || []) {
    const lines = replyLines(inc, f);
    items.push({
      incident_id: inc.id,
      what: 'reply',
      method: 'chat.postMessage',
      body: { channel: inc.slack_channel, thread_ts: inc.slack_ts, text: lines.join('\n'), unfurl_links: false },
    });
  }
  return items;
}

/** A test run (Run now with a pretend time): what the check would say, never recorded. */
function testMessage(f, channel) {
  const lines = f.late
    ? lateLines(f)
    : [`:white_check_mark: *Data is on time: ${storeName(f)}*`, `The latest data is for ${throughWords(f)}.`];
  lines.unshift(`_Test run as of ${HL.shortDay(f.local_date)}, ${f.local_time.slice(11)} store time. Nothing is recorded._`);
  return { method: 'chat.postMessage', body: message(channel, f.late ? 'Test: data is late' : 'Test: data is on time', lines, healthContext(f)) };
}

// ------------------------------------------------------------ workflow failures

/** The useful parts of n8n's Error Trigger item (an execution error, or a trigger error). */
function readFailure(payload) {
  const p = payload || {};
  const ex = p.execution || {};
  const tr = p.trigger || {};
  const err = ex.error || tr.error || {};
  const wf = p.workflow || {};
  return {
    workflow: wf.name || 'Unknown workflow',
    workflow_id: wf.id || null,
    execution_id: ex.id || null,
    execution_url: ex.url || null,
    node: ex.lastNodeExecuted || (err.node && err.node.name) || (p.trigger ? 'trigger' : null),
    error: String(err.message || err.description || 'no error message').slice(0, 300),
    mode: ex.mode || tr.mode || null,
  };
}

/**
 * Slack message for a crashed workflow. incident: health_workflow_failed()'s answer,
 * or null when the database couldn't be reached (then it is simply posted).
 * Returns { what: post | update, method, body }.
 */
function failureMessage(failure, incident, channel, { syncClosed = null } = {}) {
  const inc = incident && incident.id ? incident : null;
  const name = HL.slackEsc(failure.workflow);
  const lines = [`:rotating_light: *${name} failed*`];
  if (failure.node) lines.push(`Step: ${HL.slackEsc(failure.node)}`);
  lines.push(`Error: ${HL.slackEsc(failure.error)}`);
  if (failure.execution_url) lines.push(`<${failure.execution_url}|Open the run in n8n>`);
  if (syncClosed && syncClosed.length) lines.push('The open sync run was closed. The next hourly run starts again from the same point.');
  if (inc && inc.count > 1) lines.push(`_Failed ${inc.count} times today, first at ${inc.first_time}, last at ${inc.last_time} store time._`);

  const store = HL.slackEsc((inc && inc.store && inc.store.name) || 'Store');
  const context = `${store} | Shelf Analyst health${inc ? ` | ${HL.shortDay(inc.store_day)}` : ' | not recorded (database unreachable)'}`;
  const body = message(channel, `${failure.workflow} failed`, lines, context);

  if (inc && inc.slack_ts) {
    return { what: 'update', method: 'chat.update', body: { ...body, channel: inc.slack_channel, ts: inc.slack_ts } };
  }
  return { what: 'post', method: 'chat.postMessage', body };
}

/** Read Slack's replies (same order as the items) for health_posted(). */
function readHealthReplies(items, replies) {
  return items.map((m, i) => {
    const r = replies[i] || {};
    const ok = r.ok === true;
    return {
      incident_id: m.incident_id === undefined ? null : m.incident_id,
      what: m.what,
      ok,
      channel: ok ? r.channel : null,
      ts: ok ? r.ts : null,
      error: ok ? null : String((r.error && (r.error.message || r.error)) || 'no reply from Slack').slice(0, 300),
    };
  });
}

/** Where health messages go: the ops channel, or the alerts channel when it's blank. */
function opsChannel(settings) {
  return String(settings.slack_ops_channel || '').trim() || String(settings.slack_channel || '').trim() || '#shelf-alerts';
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    REPORT_NAMES, reportLabel, listWords, lateLines, replyLines, healthMessages, testMessage,
    readFailure, failureMessage, readHealthReplies, opsChannel,
  };
}
