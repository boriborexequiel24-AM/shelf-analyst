// Shelf Analyst daily pulse: everything between the numbers and the inbox.
//
//   pulseFacts(data, settings)   daily_pulse() output -> formatted facts (the only thing the AI sees)
//   pulseRequest(facts, model)   the OpenAI Responses API request
//   readAiSummary(response)      the AI's { headline, highlights, action }
//   checkNumbers(summary, facts) every number the AI wrote must be one it was given
//   fallbackSummary(facts)       a plain summary written by code, used when the AI fails the check
//   renderPulseEmail(...)        subject, HTML and plain text
//
// This file runs as-is inside n8n Code nodes (scripts/build-workflows.js pastes it in)
// and in tests/pulse.test.js, so what is tested is what runs. Plain JavaScript, no imports.

const PULSE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['headline', 'highlights', 'action'],
  properties: {
    headline: { type: 'string', description: 'One sentence, under 20 words.' },
    highlights: {
      type: 'array',
      description: '2 to 4 points, most important first, each under 30 words.',
      items: { type: 'string' },
    },
    action: {
      type: ['string', 'null'],
      description: 'One concrete thing to do today, or null if nothing needs doing.',
    },
  },
};

const PULSE_INSTRUCTIONS = `You are the analyst for an online store. You get yesterday's results as JSON, already calculated and formatted. Write the top of the owner's morning email: they read it on their phone in under a minute.

Numbers:
- Use only numbers that appear in the JSON, copied as written. Never calculate, add, convert or round a number yourself.
- Write changes in words without the sign: "up 11.8%", "down 38.3%", "up 4.9 pts". Never "up +11.8%" or "down -38.3%".
- Every change says what it is compared with ("vs last Sunday", "vs the 28-day average").
- Changes within 5% either way are "steady": say "steady" and leave out the number. If nothing moved more than 5%, say in the headline that it was a steady day, and use 2 highlights.

What to say:
- headline: one sentence, under 20 words, the single most important fact about yesterday.
- highlights: 2 to 4 short points, most important first. Name products. Say what moved and by how much.
- Anything in stock_alerts with status "out of stock" goes in the headline or the first highlight.
- unusual_sales lists products far above or below their normal day. Mention them when they explain the day.
- If comparison_note is set, the week-over-week change is distorted by a promotion: lead with the 28-day average comparison instead, and whenever you mention last week, say in a few words that it was a promotion day.
- Only write about what happened. Never write about things that didn't happen or lists that are empty ("no stock alerts", "nothing unusual").

action:
- Only for a product in stock_alerts: say to reorder it (out of stock first, then the fewest days left). Use the product's name.
- Otherwise null. Never suggest marketing, promotions, "monitoring", "considering" or checking things. Never suggest reordering a product that isn't in stock_alerts.

Style: plain and direct. Don't double up words ("rose up", "dropped down", "fell down"). No greetings, no sign-off, no emojis, no exclamation marks, no dashes as punctuation.`;

// ------------------------------------------------------------ formatting

function money(n, currency) {
  if (n === null || n === undefined) return null;
  const decimals = Math.abs(n) >= 100 ? 0 : 2;
  return new Intl.NumberFormat('en-US', {
    style: 'currency', currency: currency || 'USD', minimumFractionDigits: decimals, maximumFractionDigits: decimals,
  }).format(n);
}

function signedPct(n) {
  if (n === null || n === undefined) return null;
  return `${n > 0 ? '+' : ''}${Number(n).toFixed(1)}%`;
}

function signedPts(n) {
  if (n === null || n === undefined) return null;
  return `${n > 0 ? '+' : ''}${Number(n).toFixed(1)} pts`;
}

function plainPct(n) {
  return n === null || n === undefined ? null : `${Number(n).toFixed(1)}%`;
}

function count(n) {
  return n === null || n === undefined ? null : new Intl.NumberFormat('en-US').format(n);
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function dayParts(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return { y, m, d, weekday: WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()] };
}

function dayLabel(iso, withYear) {
  const p = dayParts(iso);
  return `${p.weekday}, ${MONTHS[p.m - 1]} ${p.d}${withYear ? `, ${p.y}` : ''}`;
}

function shortDay(iso) {
  const p = dayParts(iso);
  return `${MONTHS[p.m - 1]} ${p.d}`;
}

function spanLabel(from, to) {
  const a = dayParts(from);
  const b = dayParts(to);
  if (from === to) return shortDay(from);
  return a.m === b.m ? `${MONTHS[a.m - 1]} ${a.d} to ${b.d}` : `${shortDay(from)} to ${shortDay(to)}`;
}

// ------------------------------------------------------------ facts

const PROMO_DISCOUNT_RATE = 15; // % of gross sales; above this a day counts as a promotion day

function promoNote(data) {
  const lw = data.same_day_last_week;
  const y = data.yesterday;
  const weekday = dayParts(data.day).weekday;
  if (lw && lw.discount_rate_pct > PROMO_DISCOUNT_RATE) {
    return `Last ${weekday} was a heavy promotion day (discount rate ${plainPct(lw.discount_rate_pct)}), so the week-over-week change is not a like-for-like comparison.`;
  }
  if (y && y.discount_rate_pct > PROMO_DISCOUNT_RATE) {
    return `Yesterday was a heavy promotion day (discount rate ${plainPct(y.discount_rate_pct)}).`;
  }
  return null;
}

/** The formatted facts the AI writes from. Every number in the email comes from here. */
function pulseFacts(data, settings) {
  const cur = data.store.currency;
  const y = data.yesterday;
  const lw = data.vs_last_week || {};
  const avg = data.vs_28_day_avg || {};
  const mtd = data.month_to_date;
  const lowStockDays = Number((settings && settings.low_stock_days) || data.low_stock_days || 14);

  return {
    store: data.store.name,
    day: dayLabel(data.day),
    compared_with: `last ${dayParts(data.day).weekday} and the daily average of the previous 28 days`,
    net_sales: {
      value: money(y.net_sales, cur),
      vs_same_day_last_week: signedPct(lw.net_sales && lw.net_sales.change_pct),
      vs_28_day_average: signedPct(avg.net_sales_pct),
    },
    orders: {
      value: count(y.orders),
      vs_same_day_last_week: signedPct(lw.orders && lw.orders.change_pct),
      vs_28_day_average: signedPct(avg.orders_pct),
    },
    average_order_value: {
      value: money(y.aov, cur),
      vs_same_day_last_week: signedPct(lw.aov && lw.aov.change_pct),
      vs_28_day_average: signedPct(avg.aov_pct),
    },
    gross_margin: {
      value: plainPct(y.gross_margin_pct),
      vs_same_day_last_week: signedPts(lw.gross_margin_pct && lw.gross_margin_pct.change),
      vs_28_day_average: signedPts(avg.gross_margin_pts),
    },
    // A promo day last week makes "vs last week" misleading; say so.
    comparison_note: promoNote(data),
    new_customer_orders: count(y.new_customer_orders),
    returning_customer_share: plainPct(y.returning_customer_pct),
    discount_rate: plainPct(y.discount_rate_pct),
    month_to_date: {
      period: spanLabel(mtd.from, mtd.to),
      net_sales: money(mtd.net_sales, cur),
      vs_same_days_last_month: signedPct(mtd.net_sales_change_pct),
    },
    top_products: data.top_products.map((p) => ({
      product: p.title, units: count(p.units), net_sales: money(p.net_sales, cur),
    })),
    stock_alerts: data.low_stock.map((s) => ({
      product: s.title,
      status: s.available === 0 ? 'out of stock' : 'low',
      units_left: count(s.available),
      days_of_stock_left: s.available === 0 ? '0' : Number(s.days_of_cover).toFixed(1),
    })),
    low_stock_threshold_days: String(lowStockDays),
    unusual_sales: data.movers.map((m) => ({
      product: m.title,
      units_yesterday: count(m.units),
      usual_units: Number(m.baseline_units).toFixed(1),
      change: signedPct(m.change_pct),
    })),
  };
}

// ------------------------------------------------------------ AI

function pulseRequest(facts, model, reasoningEffort) {
  return {
    model,
    instructions: PULSE_INSTRUCTIONS,
    input: [{ role: 'user', content: [{ type: 'input_text', text: JSON.stringify(facts) }] }],
    text: { format: { type: 'json_schema', name: 'daily_pulse', schema: PULSE_SCHEMA, strict: true } },
    reasoning: { effort: reasoningEffort || 'low' },
  };
}

/** No dashes as punctuation in anything we send (house style). */
function tidy(s) {
  return String(s).replace(/\s*[—–]\s*/g, ', ').replace(/\s+/g, ' ').trim();
}

function readAiSummary(response) {
  const message = (response.output || []).find((o) => o.type === 'message');
  const text = message && message.content && (message.content.find((c) => c.type === 'output_text') || {}).text;
  if (!text) throw new Error('AI response had no text output');
  const raw = JSON.parse(text);
  const highlights = (raw.highlights || []).map(tidy).filter(Boolean).slice(0, 4);
  if (!raw.headline || highlights.length === 0) throw new Error('AI summary was missing a headline or highlights');
  return { headline: tidy(raw.headline), highlights, action: raw.action ? tidy(raw.action) : null };
}

function aiCostUsd(usage, pricePerMillion) {
  if (!usage || !pricePerMillion) return null;
  const cached = (usage.input_tokens_details && usage.input_tokens_details.cached_tokens) || 0;
  const cost = ((usage.input_tokens - cached) * pricePerMillion.input
    + cached * pricePerMillion.cached
    + usage.output_tokens * pricePerMillion.output) / 1e6;
  return Math.round(cost * 1e6) / 1e6;
}

// ------------------------------------------------------------ number check

const NUMBER_RE = /\d[\d,]*(?:\.\d+)?/g;

function numbersIn(text) {
  return (String(text).match(NUMBER_RE) || []).map((n) => Number(n.replace(/,/g, '')));
}

function collectStrings(value, out) {
  if (value === null || value === undefined) return out;
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      out.push(k.replace(/_/g, ' '));
      collectStrings(v, out);
    }
  } else {
    out.push(String(value));
  }
  return out;
}

/**
 * Every number in the AI's text must be a number from the facts (or that number
 * rounded to a whole number), or a small count like "3 products".
 */
/**
 * Letters from another script that slipped into an AI write-up (a model once wrote
 * "दबressed" for "depressed"). Latin letters, punctuation and currency signs are fine,
 * and so is any character that appears in the source texts (a product name, say).
 */
function oddCharacters(texts, sourceTexts) {
  const known = new Set([...sourceTexts.join('')]);
  const odd = new Set();
  for (const ch of [...texts.join('')]) {
    const c = ch.codePointAt(0);
    const fine = c <= 0x24f || (c >= 0x2000 && c <= 0x20cf) || known.has(ch);
    if (!fine) odd.add(ch);
  }
  return [...odd];
}

function checkNumbers(summary, facts) {
  const allowed = new Set();
  const sources = collectStrings(facts, []);
  for (const s of sources) {
    for (const n of numbersIn(s)) {
      allowed.add(n);
      allowed.add(Math.round(n));
    }
  }
  for (let n = 0; n <= 10; n += 1) allowed.add(n);
  const texts = [summary.headline, ...summary.highlights, summary.action || ''];
  const unknown = [];
  for (const t of texts) for (const n of numbersIn(t)) if (!allowed.has(n)) unknown.push(n);
  const odd = oddCharacters(texts, sources);
  if (odd.length) unknown.push(`unexpected characters "${odd.join('')}"`);
  return { ok: unknown.length === 0, unknown };
}

// ------------------------------------------------------------ fallback

function fallbackSummary(facts) {
  const ns = facts.net_sales;
  const vs = ns.vs_same_day_last_week ? `, ${ns.vs_same_day_last_week} vs ${facts.compared_with.split(' and ')[0]}` : '';
  const highlights = [];
  const out = facts.stock_alerts.filter((s) => s.status === 'out of stock');
  if (out.length) highlights.push(`Out of stock: ${out.map((s) => s.product).join(', ')}.`);
  if (facts.comparison_note) highlights.push(facts.comparison_note);
  if (facts.top_products[0]) {
    const t = facts.top_products[0];
    highlights.push(`Top product: ${t.product}, ${t.units} sold for ${t.net_sales}.`);
  }
  highlights.push(`Month to date (${facts.month_to_date.period}): ${facts.month_to_date.net_sales}`
    + (facts.month_to_date.vs_same_days_last_month ? `, ${facts.month_to_date.vs_same_days_last_month} vs the same days last month.` : '.'));
  return {
    headline: `${ns.value} net sales from ${facts.orders.value} orders${vs}.`,
    highlights,
    action: out.length ? `Reorder ${out[0].product}.` : null,
  };
}

// ------------------------------------------------------------ email

function esc(s) {
  return String(s === null || s === undefined ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

const COLORS = { ink: '#1d2329', muted: '#6b7580', line: '#e6e8eb', up: '#1a7f37', down: '#b42318', bg: '#f6f7f8', accent: '#2f5d50' };

function delta(text, label) {
  if (!text) return '';
  const color = text.startsWith('+') ? COLORS.up : text.startsWith('-') ? COLORS.down : COLORS.muted;
  return `<div style="font-size:12px;color:${COLORS.muted};margin-top:2px"><span style="color:${color};font-weight:600">${esc(text)}</span> ${esc(label)}</div>`;
}

function kpiCell(label, kpi) {
  return `<td width="50%" valign="top" style="padding:12px 14px;border:1px solid ${COLORS.line};background:#fff">
  <div style="font-size:12px;color:${COLORS.muted};text-transform:uppercase;letter-spacing:.04em">${esc(label)}</div>
  <div style="font-size:24px;font-weight:700;color:${COLORS.ink};margin-top:4px">${esc(kpi.value)}</div>
  ${delta(kpi.vs_same_day_last_week, 'vs last week')}${delta(kpi.vs_28_day_average, 'vs 28-day avg')}
</td>`;
}

function section(title, inner) {
  return `<tr><td style="padding:22px 24px 0">
  <div style="font-size:13px;font-weight:700;color:${COLORS.accent};text-transform:uppercase;letter-spacing:.05em;margin-bottom:8px">${esc(title)}</div>
  ${inner}
</td></tr>`;
}

function table(rows, columns) {
  const head = columns.map((c) => `<th align="${c.align || 'left'}" style="font-size:12px;color:${COLORS.muted};font-weight:600;padding:6px 0;border-bottom:1px solid ${COLORS.line}">${esc(c.label)}</th>`).join('');
  const body = rows.map((r) => `<tr>${columns.map((c) => `<td align="${c.align || 'left'}" style="font-size:14px;color:${c.color ? c.color(r) : COLORS.ink};padding:7px 0;border-bottom:1px solid ${COLORS.line}">${esc(r[c.key])}</td>`).join('')}</tr>`).join('');
  return `<table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse"><tr>${head}</tr>${body}</table>`;
}

/**
 * @param facts    from pulseFacts()
 * @param summary  { headline, highlights, action }
 * @param meta     { source: 'ai' | 'fallback', data_through, demo }
 */
function renderPulseEmail(facts, summary, meta) {
  const dataThrough = meta.data_through ? dayLabel(meta.data_through, true) : '';
  const subject = `${facts.store} | ${facts.day.replace(/^(\w{3})\w*,/, '$1,')}: ${facts.net_sales.value} net sales`
    + (facts.net_sales.vs_same_day_last_week ? ` (${facts.net_sales.vs_same_day_last_week} vs last week)` : '');

  const highlights = summary.highlights.map((h) => `<li style="margin:0 0 8px;font-size:15px;line-height:1.45;color:${COLORS.ink}">${esc(h)}</li>`).join('');
  const action = summary.action
    ? `<div style="margin-top:12px;padding:10px 12px;background:#eef4f1;border-left:3px solid ${COLORS.accent};font-size:15px;color:${COLORS.ink}"><b>Today:</b> ${esc(summary.action)}</div>`
    : '';
  const sourceNote = meta.source === 'ai'
    ? 'Summary written by AI from the numbers below. Every number is calculated from your store data and checked before sending.'
    : 'Summary written from the numbers below (the AI summary was skipped today).';

  const stock = facts.stock_alerts.length
    ? table(facts.stock_alerts, [
      { key: 'product', label: 'Product' },
      { key: 'units_left', label: 'Units left', align: 'right' },
      { key: 'days_of_stock_left', label: 'Days left', align: 'right',
        color: (r) => (r.status === 'out of stock' ? COLORS.down : COLORS.ink) },
    ])
    : `<div style="font-size:14px;color:${COLORS.muted}">Nothing under ${esc(facts.low_stock_threshold_days)} days of stock.</div>`;

  const movers = facts.unusual_sales.length
    ? section('Unusual sales', table(facts.unusual_sales, [
      { key: 'product', label: 'Product' },
      { key: 'units_yesterday', label: 'Sold', align: 'right' },
      { key: 'usual_units', label: 'Usual', align: 'right' },
      { key: 'change', label: 'Change', align: 'right',
        color: (r) => (String(r.change).startsWith('-') ? COLORS.down : COLORS.up) },
    ]))
    : '';

  const mtd = facts.month_to_date;
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(subject)}</title></head>
<body style="margin:0;padding:0;background:${COLORS.bg};font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0" style="background:${COLORS.bg}"><tr><td align="center" style="padding:20px 10px">
<table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#fff;border:1px solid ${COLORS.line}">
<tr><td style="padding:22px 24px 0">
  <div style="font-size:13px;color:${COLORS.muted}">${esc(facts.store)} · Daily pulse</div>
  <div style="font-size:22px;font-weight:700;color:${COLORS.ink};margin-top:4px">${esc(facts.day)}</div>
</td></tr>
<tr><td style="padding:14px 24px 0">
  <div style="font-size:17px;line-height:1.4;font-weight:600;color:${COLORS.ink}">${esc(summary.headline)}</div>
  <ul style="padding-left:20px;margin:12px 0 0">${highlights}</ul>
  ${action}
</td></tr>
<tr><td style="padding:20px 24px 0">
  <table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse">
    <tr>${kpiCell('Net sales', facts.net_sales)}${kpiCell('Orders', facts.orders)}</tr>
    <tr>${kpiCell('Avg order value', facts.average_order_value)}${kpiCell('Gross margin', facts.gross_margin)}</tr>
  </table>
  ${facts.comparison_note ? `<div style="font-size:13px;color:${COLORS.muted};margin-top:10px">Note: ${esc(facts.comparison_note)}</div>` : ''}
  <div style="font-size:13px;color:${COLORS.muted};margin-top:10px">${esc(facts.new_customer_orders)} orders from new customers · ${esc(facts.returning_customer_share)} from returning · discount rate ${esc(facts.discount_rate)}</div>
</td></tr>
${section('Month to date', `<div style="font-size:15px;color:${COLORS.ink}"><b>${esc(mtd.net_sales)}</b> net sales, ${esc(mtd.period)}${mtd.vs_same_days_last_month ? ` <span style="color:${mtd.vs_same_days_last_month.startsWith('-') ? COLORS.down : COLORS.up};font-weight:600">${esc(mtd.vs_same_days_last_month)}</span> vs the same days last month` : ''}</div>`)}
${section('Top products', table(facts.top_products, [
    { key: 'product', label: 'Product' },
    { key: 'units', label: 'Units', align: 'right' },
    { key: 'net_sales', label: 'Net sales', align: 'right' },
  ]))}
${movers}
${section(`Stock watch (under ${facts.low_stock_threshold_days} days)`, stock)}
<tr><td style="padding:22px 24px 22px;font-size:12px;line-height:1.5;color:${COLORS.muted}">
  Data through ${esc(dataThrough)}. ${esc(sourceNote)}${meta.demo ? '<br>Demo store with sample data (Halden Skin is fictional).' : ''}<br>Shelf Analyst
</td></tr>
</table></td></tr></table></body></html>`;

  const lines = [
    `${facts.store} daily pulse, ${facts.day}`,
    '',
    summary.headline,
    ...summary.highlights.map((h) => `- ${h}`),
    ...(summary.action ? ['', `Today: ${summary.action}`] : []),
    '',
    `Net sales ${facts.net_sales.value} (${facts.net_sales.vs_same_day_last_week || 'n/a'} vs last week)`,
    `Orders ${facts.orders.value} (${facts.orders.vs_same_day_last_week || 'n/a'} vs last week)`,
    `Avg order value ${facts.average_order_value.value}`,
    `Gross margin ${facts.gross_margin.value}`,
    `Month to date (${mtd.period}): ${mtd.net_sales}`,
    '',
    'Top products:',
    ...facts.top_products.map((p) => `- ${p.product}: ${p.units} units, ${p.net_sales}`),
    '',
    `Stock watch: ${facts.stock_alerts.length ? facts.stock_alerts.map((s) => `${s.product} (${s.units_left} left)`).join(', ') : 'nothing low'}`,
    '',
    `Data through ${dataThrough}. ${sourceNote}`,
  ];
  return { subject, html, text: lines.join('\n') };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    PULSE_SCHEMA, PULSE_INSTRUCTIONS, money, signedPct, pulseFacts, pulseRequest, readAiSummary,
    aiCostUsd, checkNumbers, fallbackSummary, renderPulseEmail, tidy,
    // shared with weekly.js (in n8n the two files are pasted into one Code node)
    oddCharacters, signedPts, plainPct, count, dayParts, dayLabel, shortDay, spanLabel, esc, COLORS, table, section, MONTHS,
    numbersIn,
  };
}
