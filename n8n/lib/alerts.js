// Watchlist alerts: the rules sent to shelf.run_alerts(), the Slack messages
// (Block Kit, with Snooze 7 days / Mark handled buttons) and the message that
// replaces the buttons once someone clicks one.
//
// Every number comes from the database (alert.detail); this file only words it.
// In n8n it is pasted after pulse.js (for money and day labels); in tests and
// scripts it loads pulse.js itself.

const AL = typeof money === 'function'
  ? { money, plainPct, signedPct, dayLabel, shortDay }
  : require('./pulse');

const ALERT_ACTIONS = { snooze: 'snooze_alert', handled: 'handle_alert' };
const ACTION_BY_ID = { snooze_alert: 'snooze', handle_alert: 'handled' };

/** Slack mrkdwn: only &, < and > need escaping. */
function slackEsc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Units and paces: whole numbers as they are, others to one decimal. */
function qty(n) {
  if (n === null || n === undefined) return null;
  const x = Number(n);
  return Number.isInteger(x) ? String(x) : x.toFixed(1);
}

const plural = (n, one, many) => `${qty(n)} ${Number(n) === 1 ? one : many}`;

const KIND_HEADS = {
  out_of_stock: { emoji: ':red_circle:', label: 'Out of stock' },
  low_stock: { emoji: ':warning:', label: 'Low stock' },
  drop: { emoji: ':chart_with_downwards_trend:', label: 'Sales drop' },
  spike: { emoji: ':chart_with_upwards_trend:', label: 'Sales spike' },
};

/** The words of one alert: { head, lines, notify }. */
function alertWords(alert, store) {
  const d = alert.detail || {};
  const currency = store && store.currency;
  const k = KIND_HEADS[alert.kind];
  if (!k) throw new Error(`unknown alert kind ${alert.kind}`);
  const product = slackEsc(alert.title);
  const day = AL.dayLabel(d.day || alert.last_day);
  const weekday = day.split(',')[0];
  const lines = [];

  if (alert.kind === 'out_of_stock') {
    lines.push(`Nothing left to sell as of ${day}.`
      + (d.avg_daily_units ? ` It was selling about ${plural(d.avg_daily_units, 'unit', 'units')} a day.` : ''));
    if (d.stockout_days_28 > 1) lines.push(`Out of stock on ${d.stockout_days_28} of the last 28 days.`);
  } else if (alert.kind === 'low_stock') {
    lines.push(`${plural(d.available, 'unit', 'units')} left on ${day}: about ${qty(d.days_of_cover)} days at its recent pace of ${qty(d.avg_daily_units)} a day.`);
    lines.push(`Your limit is ${plural(d.threshold_days, 'day', 'days')} of stock.`);
  } else {
    const sales = d.net_sales !== undefined && d.net_sales !== null ? ` (${AL.money(d.net_sales, currency)})` : '';
    lines.push(`Sold ${qty(d.units)}${sales} on ${day}, against a usual ${qty(d.usual_units)} for a ${weekday} (${AL.signedPct(d.change_pct)}).`);
    if (d.price_change) {
      lines.push(`The price changed from ${AL.money(d.price_change.from, currency)} to ${AL.money(d.price_change.to, currency)} on ${AL.shortDay(d.price_change.on)}.`);
    }
    if (d.promo_discount_rate_pct !== undefined && d.promo_discount_rate_pct !== null) {
      lines.push(`It was a promotion day: discounts were ${AL.plainPct(d.promo_discount_rate_pct)} of the store's gross sales.`);
    }
    lines.push(`Your limit is a ${qty(d.threshold_pct)}% change.`);
  }
  if (alert.repeat) lines.push(`_Still the case since ${AL.shortDay(alert.first_day)}._`);

  return {
    head: `${k.emoji} *${k.label}: ${product}*  \`${slackEsc(alert.sku)}\``,
    lines,
    notify: `${k.label}: ${alert.title}`,
  };
}

function alertContext(alert, store) {
  const name = slackEsc((store && store.name) || 'Store');
  return `${name} | alert ${alert.id} | data for ${AL.shortDay((alert.detail && alert.detail.day) || alert.last_day)}`;
}

/** chat.postMessage body for one alert. */
function alertMessage(alert, store, channel) {
  const w = alertWords(alert, store);
  return {
    channel,
    text: w.notify,
    unfurl_links: false,
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: [w.head, ...w.lines].join('\n') } },
      { type: 'context', elements: [{ type: 'mrkdwn', text: alertContext(alert, store) }] },
      {
        type: 'actions',
        block_id: 'alert_actions',
        elements: [
          { type: 'button', action_id: ALERT_ACTIONS.snooze, value: String(alert.id), text: { type: 'plain_text', text: 'Snooze 7 days' } },
          { type: 'button', action_id: ALERT_ACTIONS.handled, value: String(alert.id), style: 'primary', text: { type: 'plain_text', text: 'Mark handled' } },
        ],
      },
    ],
  };
}

/** One item per alert to post. channel: from the Settings tab. */
function alertMessages(result, channel) {
  const store = result.store || {};
  return (result.to_send || []).map((a) => ({
    alert_id: a.id,
    kind: a.kind,
    sku: a.sku,
    post: alertMessage(a, store, channel),
  }));
}

/** What the run records, besides how the posts went. */
function runDetail(result, warnings) {
  return {
    day: result.day,
    to_send: (result.to_send || []).length,
    quiet: result.quiet,
    cleared: result.cleared,
    live: result.live,
    settings_warnings: warnings || [],
  };
}

/** Read Slack's replies to chat.postMessage (same order as the messages). */
function readPostReplies(messages, replies) {
  const results = messages.map((m, i) => {
    const r = replies[i] || {};
    const ok = r.ok === true;
    const error = ok ? null : String((r.error && (r.error.message || r.error)) || 'no reply from Slack').slice(0, 300);
    return { alert_id: m.alert_id, ok, channel: ok ? r.channel : null, ts: ok ? r.ts : null, error };
  });
  const posted = results.filter((r) => r.ok).length;
  return {
    results,
    posted,
    failed: results.length - posted,
    // A run fails only when nothing reached Slack; failed posts are retried on the next run either way.
    status: posted > 0 || results.length === 0 ? 'sent' : 'failed',
    errors: [...new Set(results.filter((r) => !r.ok).map((r) => r.error))],
  };
}

// ------------------------------------------------------------ button clicks

/** The useful parts of a Slack block_actions payload (already JSON-parsed). */
function readSlackAction(payload) {
  const p = payload || {};
  const a = (p.actions || [])[0] || {};
  const action = ACTION_BY_ID[a.action_id] || null;
  const alertId = /^\d+$/.test(String(a.value || '')) ? Number(a.value) : null;
  const user = p.user || {};
  return {
    ok: p.type === 'block_actions' && Boolean(action) && alertId !== null,
    action,
    alert_id: alertId,
    user_id: user.id || null,
    by: `${user.username || user.name || 'someone'}${user.id ? ` (${user.id})` : ''}`,
    channel: (p.channel && p.channel.id) || (p.container && p.container.channel_id) || null,
    ts: (p.message && p.message.ts) || (p.container && p.container.message_ts) || null,
    blocks: (p.message && p.message.blocks) || [],
    text: (p.message && p.message.text) || '',
  };
}

/** The line that replaces the buttons, from resolve_alert()'s answer. */
function outcomeLine(result, click) {
  const who = click.user_id ? `<@${click.user_id}>` : 'someone';
  const a = result && result.alert;
  const status = result && result.status;
  if (result && result.changed) {
    if (status === 'snoozed') return `:zzz: Snoozed by ${who}. Quiet until ${AL.dayLabel(a.snoozed_until)}; if it is still the case then, it comes back.`;
    if (status === 'handled') return `:white_check_mark: Marked handled by ${who}. No more alerts for this until it clears up and happens again.`;
  }
  if (status === 'snoozed') return `:zzz: Already snoozed until ${AL.dayLabel(a.snoozed_until)}.`;
  if (status === 'handled') return ':white_check_mark: Already marked handled.';
  if (status === 'cleared') return ':white_check_mark: Already back to normal, nothing to do.';
  return 'This alert no longer exists (the data may have been reset).';
}

/** chat.update body: the original message without its buttons, plus the outcome. */
function resolvedMessage(click, result) {
  const kept = (click.blocks || []).filter((b) => b.type !== 'actions');
  return {
    channel: click.channel,
    ts: click.ts,
    text: click.text || 'Alert updated',
    blocks: [...kept, { type: 'context', elements: [{ type: 'mrkdwn', text: outcomeLine(result, click) }] }],
  };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    ALERT_ACTIONS, slackEsc, qty, alertWords, alertMessage, alertMessages, runDetail, readPostReplies,
    readSlackAction, outcomeLine, resolvedMessage,
  };
}
