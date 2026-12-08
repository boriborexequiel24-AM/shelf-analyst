// Slack Q&A: the tools the model may call, the instructions, the request for
// each round, the formatting of tool results (the only numbers the model sees),
// the number check on the answer, and a code-written answer when the check fails.
//
// The tools themselves are SQL (shelf.qa_tools, migration 006). In n8n this file
// is pasted after pulse.js (money, dates, number check helpers); in tests and
// scripts it loads pulse.js itself.

const QP = typeof money === 'function'
  ? { money, signedPct, signedPts, plainPct, count, dayParts, MONTHS, aiCostUsd, tidy, numbersIn, oddCharacters }
  : require('./pulse');

const QA_MAX_ROUNDS = 3; // AI calls per question; the last one must answer

// ------------------------------------------------------------ tools

const PERIODS = ['yesterday', 'last_7_days', 'last_30_days', 'this_week', 'last_week', 'this_month', 'last_month',
  'this_year', 'last_year', 'all_time', 'custom'];

const PERIOD_PROPS = {
  period: {
    type: 'string',
    enum: PERIODS,
    description: 'Named period, counted back from the last day with data. this_week / this_month / this_year are to date. Use custom for any other range.',
  },
  from: { type: ['string', 'null'], description: 'Start date YYYY-MM-DD when period is custom, else null.' },
  to: { type: ['string', 'null'], description: 'End date YYYY-MM-DD when period is custom, else null.' },
};

const PRODUCT_PROP = {
  type: ['string', 'null'],
  description: 'A product name, SKU or category (like "serums") as the owner said it. null for the whole store.',
};

const qaTool = (name, description, properties) => ({
  type: 'function',
  name,
  description,
  strict: true,
  parameters: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false },
});

const QA_TOOLS = [
  qaTool('find_products', 'List the store\'s products (name, SKU, category, price). Use it to find the right name when unsure.', {
    query: { type: ['string', 'null'], description: 'Words to look for in the name or category; null lists every product.' },
  }),
  qaTool('sales_summary', 'Sales for one period, for the whole store, one product or one category: net sales, orders, units, gross profit and margin, discounts, returns, new customer orders.', {
    ...PERIOD_PROPS,
    product: PRODUCT_PROP,
  }),
  qaTool('compare_periods', 'Compare one period with another (the period before, the same period last year, or two custom ranges). Gives both values and the change for each metric.', {
    ...PERIOD_PROPS,
    product: PRODUCT_PROP,
    compare_to: { type: 'string', enum: ['previous_period', 'same_period_last_year', 'custom'], description: 'previous_period: the months, the same days of the month (or year) before for to-date periods, else the same number of days just before.' },
    other_from: { type: ['string', 'null'], description: 'Start YYYY-MM-DD of the other period when compare_to is custom, else null.' },
    other_to: { type: ['string', 'null'], description: 'End YYYY-MM-DD of the other period when compare_to is custom, else null.' },
  }),
  qaTool('top_products', 'Rank products for a period, best or worst first.', {
    ...PERIOD_PROPS,
    rank_by: { type: 'string', enum: ['net_sales', 'units', 'gross_profit'], description: 'What to rank by.' },
    order: { type: 'string', enum: ['best', 'worst'], description: 'best first or worst first.' },
    limit: { type: ['integer', 'null'], description: 'How many products, 1 to 10 (default 5).' },
    category: { type: ['string', 'null'], description: 'Only this category (like "serums"), or null for all.' },
  }),
  qaTool('sales_trend', 'Net sales, units and orders over time (by day, week or month), with the highest and lowest point. For "how is X trending", peaks and seasonality.', {
    ...PERIOD_PROPS,
    product: PRODUCT_PROP,
    grain: { type: ['string', 'null'], enum: ['day', 'week', 'month', null], description: 'day, week or month; null picks one that fits the period.' },
  }),
  qaTool('stock_levels', 'Stock on hand now, sales pace and days of stock left, for one product, a category or every product (lowest cover first).', {
    product: PRODUCT_PROP,
  }),
  qaTool('discount_codes', 'Discount codes used in a period: orders, discount given, sales after discount, share of orders.', {
    ...PERIOD_PROPS,
  }),
  qaTool('new_customers', 'New customers in a period: new customer orders, returning customer share, and the products new customers bought first.', {
    ...PERIOD_PROPS,
  }),
];

const QA_SCHEMA = {
  type: 'object',
  properties: {
    answer: { type: 'string', description: 'The reply to post in Slack.' },
  },
  required: ['answer'],
  additionalProperties: false,
};

function qaInstructions(store) {
  const s = store || {};
  return `You are the analyst for ${s.name || 'an online store'}, answering the owner's questions in Slack.

Today is ${s.today}. The latest data is for ${s.data_through} (sales are synced once a day, so today has no data yet). Sales history starts ${s.history_starts}. Money is in ${s.currency || 'USD'}.

How to answer:
- Get every number from the tools. Call them for each question, even a follow-up, unless the numbers are already in this thread.
- Never calculate anything yourself: no sums, differences, averages, shares or percentages that are not in a tool result. If the owner asks for something the tools don't give, say so plainly. Copy numbers exactly as the tools write them.
- Pick a named period when it fits; use custom with dates for anything else. Say which dates the numbers cover (use the period label).
- If a tool says several products match, ask which one and list them. If a tool says there is no data for a period, say so and mention what range is available.
- You can't see ad spend, website traffic, conversion rate, shipping costs, forecasts or anything about individual customers. For those, say you can't answer that yet and suggest a question you can answer.
- Follow-ups ("and the month before?") refer to the earlier messages in this thread.

How to write (Slack):
- Lead with the answer in one sentence. Then at most 5 short bullets starting with "• " if they help.
- Bold with single asterisks like *this*. No headings, no tables, no emojis, no exclamation marks, no dashes as punctuation.
- Keep it under 120 words unless the owner asks for detail.`;
}

/** The first request: the thread so far, then the question. */
function qaRequest(question, claim, model, reasoningEffort) {
  const input = [];
  for (const h of (claim && claim.history) || []) {
    input.push({ role: 'user', content: h.question });
    if (h.answer) input.push({ role: 'assistant', content: h.answer });
  }
  input.push({ role: 'user', content: question });
  const store = (claim && claim.store) || {};
  const state = { model, effort: reasoningEffort || 'low', store, instructions: qaInstructions(store), input, tool_results: [], usage: [], round: 0 };
  return { state, body: qaBody(state, false) };
}

function qaBody(state, lastRound) {
  return {
    model: state.model,
    instructions: state.instructions,
    input: state.input,
    tools: QA_TOOLS,
    tool_choice: lastRound ? 'none' : 'auto',
    parallel_tool_calls: true,
    text: { format: { type: 'json_schema', name: 'slack_answer', schema: QA_SCHEMA, strict: true } },
    reasoning: { effort: state.effort },
    store: false,
    include: ['reasoning.encrypted_content'],
  };
}

/**
 * Read one AI reply. Returns { done, calls, answer, error, state }: either tool
 * calls to run (done false) or the end of the conversation (an answer, or an error).
 */
function readQaReply(state, response, roundsLeft) {
  const st = { ...state, round: state.round + 1, usage: [...state.usage] };
  if (!response || !response.output) {
    const why = String((response && response.error && (response.error.message || response.error)) || 'no response').slice(0, 200);
    return { done: true, calls: [], answer: null, error: `ai_call_failed: ${why}`, state: st };
  }
  if (response.usage) st.usage.push(response.usage);
  const calls = response.output.filter((o) => o.type === 'function_call');
  if (calls.length && roundsLeft > 0) {
    st.input = [...st.input, ...response.output];
    return {
      done: false,
      calls: calls.map((c) => {
        let args = {};
        try { args = JSON.parse(c.arguments || '{}'); } catch (err) { args = {}; }
        return { call_id: c.call_id, name: c.name, arguments: args };
      }),
      answer: null,
      error: null,
      state: st,
    };
  }
  const message = response.output.find((o) => o.type === 'message');
  const text = message && message.content && (message.content.find((c) => c.type === 'output_text') || {}).text;
  try {
    const answer = slackText(JSON.parse(text).answer);
    if (!answer) throw new Error('empty answer');
    return { done: true, calls: [], answer, error: null, state: st };
  } catch (err) {
    return { done: true, calls: [], answer: null, error: `unreadable_ai_response: ${err.message}`, state: st };
  }
}

/** Markdown habits to Slack mrkdwn, and house style. */
function slackText(s) {
  if (!s) return '';
  return String(s)
    .replace(/\*\*(.+?)\*\*/g, '*$1*')
    .replace(/^#+\s*/gm, '')
    .replace(/^\s*[-*]\s+/gm, '• ')
    .replace(/\s*[—–]\s*/g, ', ')
    .replace(/[ \t]+\n/g, '\n')
    .trim()
    .slice(0, 2900);
}

// ------------------------------------------------------------ tool results: formatting

const MONEY_KEYS = new Set(['net_sales', 'gross_sales', 'discounts', 'returns', 'gross_profit', 'aov', 'avg_selling_price',
  'sales_after_discount', 'price']);
const COUNT_KEYS = new Set(['orders', 'units', 'new_customer_orders', 'first_orders', 'available', 'products_compared',
  'orders_with_a_code', 'count', 'days']);
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

function periodLabel(from, to) {
  const a = QP.dayParts(from);
  const b = QP.dayParts(to);
  const m = (p) => QP.MONTHS[p.m - 1];
  if (from === to) return `${a.weekday}, ${m(a)} ${a.d}, ${a.y}`;
  if (a.y === b.y && a.m === b.m) return `${m(a)} ${a.d} to ${b.d}, ${a.y}`;
  if (a.y === b.y) return `${m(a)} ${a.d} to ${m(b)} ${b.d}, ${a.y}`;
  return `${m(a)} ${a.d}, ${a.y} to ${m(b)} ${b.d}, ${b.y}`;
}

function formatMetricRow(row, currency) {
  const isMoney = MONEY_KEYS.has(row.metric);
  const isPct = /_pct$/.test(row.metric);
  const val = (v) => (v === null || v === undefined ? null
    : isMoney ? QP.money(v, currency) : isPct ? QP.plainPct(v) : QP.count(v));
  const out = { metric: row.metric.replace(/_pct$/, ' %').replace(/_/g, ' '), current: val(row.current), previous: val(row.previous) };
  if (row.change !== null && row.change !== undefined) {
    if (isPct) out.change = QP.signedPts(row.change);
    else if (isMoney) out.change = `${row.change > 0 ? '+' : row.change < 0 ? '-' : ''}${QP.money(Math.abs(row.change), currency)}`;
    else out.change = `${row.change > 0 ? '+' : ''}${QP.count(row.change)}`;
  }
  if (!isPct && row.change_pct !== null && row.change_pct !== undefined) out.change_pct = QP.signedPct(row.change_pct);
  return out;
}

/** Every number the model sees, already formatted: money, %, counts, date labels. */
function formatValue(key, value, currency) {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) {
    if (key === 'metrics') return value.map((r) => formatMetricRow(r, currency));
    return value.map((v) => formatValue(null, v, currency));
  }
  if (typeof value === 'object') {
    const out = {};
    if (typeof value.from === 'string' && typeof value.to === 'string' && ISO_DAY.test(value.from) && ISO_DAY.test(value.to)) {
      out.label = periodLabel(value.from, value.to);
    }
    for (const [k, v] of Object.entries(value)) {
      if (out.label && (k === 'from' || k === 'to' || k === 'period')) continue; // the label says it
      if (k === 'notes' && Array.isArray(v) && !v.length) continue;
      out[k] = formatValue(k, v, currency);
    }
    return out;
  }
  if (typeof value === 'number') {
    if (key && MONEY_KEYS.has(key)) return QP.money(value, currency);
    if (key === 'change_pct') return QP.signedPct(value);
    if (key && /_pct$/.test(key)) return QP.plainPct(value);
    if (key && COUNT_KEYS.has(key)) return QP.count(value);
    return value;
  }
  if (typeof value === 'string' && ISO_DAY.test(value) && key !== 'launched') {
    const p = QP.dayParts(value);
    return `${p.weekday}, ${QP.MONTHS[p.m - 1]} ${p.d}, ${p.y}`;
  }
  return value;
}

/**
 * shelf.qa_tools output -> formatted results, one per call (same order).
 * runResult may be missing or an error if the database call failed.
 */
function formatToolResults(calls, runResult, currency) {
  const results = (runResult && Array.isArray(runResult.results)) ? runResult.results : [];
  return calls.map((c) => {
    const r = results.find((x) => x.call_id === c.call_id);
    if (!r) return { call_id: c.call_id, name: c.name, ok: false, error: 'The data could not be read just now.' };
    if (!r.ok) return { call_id: c.call_id, name: c.name, ok: false, error: r.error };
    return { call_id: c.call_id, name: c.name, ok: true, output: formatValue(null, r.output, currency) };
  });
}

/** The next request after the tools ran. */
function qaNextRequest(state, calls, runResult, currency, lastRound) {
  const formatted = formatToolResults(calls, runResult, currency);
  const st = {
    ...state,
    input: [...state.input, ...formatted.map((f) => ({
      type: 'function_call_output',
      call_id: f.call_id,
      output: JSON.stringify(f.ok ? f.output : { error: f.error }),
    }))],
    tool_results: [...state.tool_results, ...formatted],
  };
  return { state: st, body: qaBody(st, lastRound) };
}

// ------------------------------------------------------------ number check and fallback

function collectTexts(value, out) {
  if (value === null || value === undefined) return out;
  if (typeof value === 'object') {
    for (const v of Object.values(value)) collectTexts(v, out);
  } else {
    out.push(String(value));
  }
  return out;
}

/** Every number in the answer must come from a tool result, the question, the thread or the store facts. */
function checkQaAnswer(answer, toolResults, question, history, store) {
  const allowed = new Set();
  const texts = collectTexts(toolResults, []);
  for (const d of ['today', 'data_through', 'history_starts']) {
    if (store && store[d]) texts.push(store[d], periodLabel(store[d], store[d]));
  }
  texts.push(question || '');
  for (const h of history || []) texts.push(h.question || '', h.answer || '');
  for (const t of texts) {
    for (const n of QP.numbersIn(t)) {
      allowed.add(n);
      allowed.add(Math.round(n));
    }
  }
  for (let n = 0; n <= 10; n += 1) allowed.add(n);
  const unknown = QP.numbersIn(answer).filter((n) => !allowed.has(n));
  // A question asked in another script may get an answer in it: only check Latin-script questions.
  if (QP.oddCharacters([question || ''], []).length === 0) {
    const odd = QP.oddCharacters([answer], texts);
    if (odd.length) unknown.push(`unexpected characters "${odd.join('')}"`);
  }
  return { ok: unknown.length === 0, unknown };
}

const metric = (rows, name) => (rows || []).find((r) => r.metric === name) || {};
const scopeName = (o) => (o.scope && o.scope.products && o.scope.products.length === 1 ? o.scope.products[0]
  : o.scope && o.scope.scope && o.scope.scope !== 'whole store' ? o.scope.scope.replace(/^category /, '') + ' products' : 'The store');

/** One line per tool result, written by code. */
function resultLine(r) {
  const o = r.output || {};
  const when = o.period ? o.period.label : '';
  switch (r.name) {
    case 'sales_summary': {
      const m = o.metrics || {};
      return `*${scopeName(o)}, ${when}:* ${m.net_sales} net sales from ${m.orders} orders (${m.units} units).`;
    }
    case 'compare_periods': {
      const ns = metric(o.metrics, 'net sales');
      const or = metric(o.metrics, 'orders');
      return `*${scopeName(o)}, ${when} vs ${o.compared_with.label}:* net sales ${ns.current} vs ${ns.previous}${ns.change_pct ? ` (${ns.change_pct})` : ''}, orders ${or.current} vs ${or.previous}.`;
    }
    case 'top_products':
      return `*${o.order === 'worst first' ? 'Lowest' : 'Top'} products by ${String(o.ranked_by).replace(/_/g, ' ')}, ${when}:* `
        + (o.products || []).map((p) => `${p.position}. ${p.title} (${p.net_sales}, ${p.units} units)`).join('; ');
    case 'sales_trend':
      return `*${scopeName(o)}, ${when}, by ${o.grain}:* highest ${o.highest.label} (${o.highest.net_sales}), lowest ${o.lowest.label} (${o.lowest.net_sales}).`;
    case 'stock_levels': {
      const ps = o.products || [];
      if (ps.length === 1) return `*${ps[0].title}:* ${ps[0].available} in stock, about ${ps[0].days_of_cover} days at ${ps[0].avg_daily_units} a day.`;
      const flagged = ps.filter((p) => p.out_of_stock || p.low);
      return flagged.length
        ? `*Stock as of ${o.as_of}:* ${flagged.map((p) => `${p.title} (${p.out_of_stock ? 'out of stock' : `${p.available} left, ${p.days_of_cover} days`})`).join('; ')}.`
        : `*Stock as of ${o.as_of}:* nothing is low.`;
    }
    case 'discount_codes':
      return `*Discount codes, ${when}:* ${o.orders_with_a_code} of ${o.orders} orders used one. `
        + (o.codes || []).slice(0, 3).map((c) => `${c.code}: ${c.orders} orders, ${c.discounts} off`).join('; ');
    case 'new_customers':
      return `*New customers, ${when}:* ${o.new_customer_orders} new customer orders. First buys: `
        + (o.first_purchases || []).slice(0, 3).map((p) => `${p.title} (${p.share_pct})`).join(', ');
    case 'find_products':
      return `*Products:* ${(o.products || []).map((p) => p.title).join(', ') || 'none found'}.`;
    default:
      return null;
  }
}

const QA_HELP = 'I can answer questions about sales, orders, products (best and worst sellers, trends), stock, discount codes and new customers, for any period since your sales history starts.';

/** A code-written answer, from the tool results alone. */
function qaFallback(toolResults) {
  const ok = (toolResults || []).filter((r) => r.ok);
  const errors = [...new Set((toolResults || []).filter((r) => !r.ok).map((r) => r.error))];
  const lines = [];
  for (const r of ok) {
    try {
      const line = resultLine(r);
      if (line) lines.push(`• ${line}`);
    } catch (err) { /* a result we can't summarize is left out */ }
  }
  if (lines.length) return `Here is what the data shows:\n${lines.join('\n')}`;
  if (errors.length) return `${errors[0]}\n${QA_HELP}`;
  return `Sorry, I couldn't work that one out. ${QA_HELP}`;
}

/** The final answer (checked AI text, or the code-written one) and what to record. */
function qaFinal(result, question, history, prices) {
  const st = result.state;
  const usedTools = [...new Set(st.tool_results.map((r) => r.name))];
  let source = 'fallback';
  let reason = result.error;
  let unknown = [];
  let answer = null;
  if (result.answer) {
    const check = checkQaAnswer(result.answer, st.tool_results, question, history, st.store);
    if (check.ok) { answer = result.answer; source = 'ai'; reason = null; } else { reason = 'numbers_not_in_data'; unknown = check.unknown; }
  }
  if (!answer) answer = qaFallback(st.tool_results);
  const price = prices && prices[st.model];
  const costs = st.usage.map((u) => QP.aiCostUsd(u, price)).filter((c) => c !== null);
  return {
    answer,
    detail: {
      source,
      fallback_reason: reason,
      unknown_numbers: unknown,
      tools: usedTools,
      tool_errors: st.tool_results.filter((r) => !r.ok).map((r) => r.error),
      rounds: st.round,
      model: st.model,
      ai_cost_usd: costs.length ? Math.round(costs.reduce((a, b) => a + b, 0) * 1e6) / 1e6 : null,
    },
  };
}

// ------------------------------------------------------------ Slack

/** What to do with one Slack Events API request. */
function readSlackEvent(payload, headers) {
  const p = payload || {};
  if (p.type === 'url_verification') return { respond: { challenge: p.challenge }, answer: false, why: 'url_verification' };
  const skip = (why) => ({ respond: { ok: true }, answer: false, why });
  if (p.type !== 'event_callback' || !p.event) return skip('not an event');
  const e = p.event;
  const botUser = (p.authorizations && p.authorizations[0] && p.authorizations[0].user_id) || null;
  if (e.bot_id || e.subtype || !e.user || e.user === botUser) return skip('not a person\'s message');

  let needKnownThread = false;
  if (e.type === 'app_mention') {
    needKnownThread = false;
  } else if (e.type === 'message' && e.channel_type === 'im') {
    needKnownThread = false;
  } else if (e.type === 'message' && (e.channel_type === 'channel' || e.channel_type === 'group')) {
    if (!e.thread_ts) return skip('channel message without a mention');
    if (botUser && String(e.text || '').includes(`<@${botUser}>`)) return skip('mention, answered from app_mention');
    needKnownThread = true;
  } else {
    return skip(`event ${e.type}`);
  }

  const question = String(e.text || '').replace(/<@[A-Z0-9]+>/g, '').replace(/\s+/g, ' ').trim() || 'Hi';
  return {
    respond: { ok: true },
    answer: true,
    why: e.type,
    retry: Boolean(headers && headers['x-slack-retry-num']),
    channel: e.channel,
    thread_ts: e.thread_ts || e.ts,
    message_ts: e.ts,
    user: e.user,
    question: question.slice(0, 2000),
    need_known_thread: needKnownThread,
  };
}

const QA_THINKING = ':hourglass_flowing_sand: Looking into it...';

/** chat.update (or chat.postMessage if the placeholder never made it) with the answer. */
function qaReply(event, placeholder, final, store) {
  const ts = placeholder && placeholder.ok ? placeholder.ts : null;
  const tools = final.detail.tools.map((t) => t.replace(/_/g, ' ')).join(', ');
  const through = store && store.data_through ? `Data through ${periodLabel(store.data_through, store.data_through)}` : null;
  const note = [through, tools ? `from: ${tools}` : null, final.detail.source === 'fallback' && final.detail.tools.length ? 'written from the data by code' : null]
    .filter(Boolean).join(' | ');
  const body = {
    channel: event.channel,
    text: final.answer,
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: final.answer } },
      ...(note ? [{ type: 'context', elements: [{ type: 'mrkdwn', text: note }] }] : []),
    ],
  };
  if (ts) return { method: 'chat.update', body: { ...body, ts } };
  return { method: 'chat.postMessage', body: { ...body, thread_ts: event.thread_ts, unfurl_links: false } };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    QA_MAX_ROUNDS, QA_TOOLS, QA_SCHEMA, QA_THINKING, qaInstructions, qaRequest, qaBody, readQaReply, slackText,
    periodLabel, formatValue, formatToolResults, qaNextRequest, checkQaAnswer, qaFallback, qaFinal,
    readSlackEvent, qaReply,
  };
}
