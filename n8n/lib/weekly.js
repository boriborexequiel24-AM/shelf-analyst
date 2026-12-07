// Shelf Analyst weekly report: everything between the numbers and the inbox.
//
//   weeklyFacts(data, settings)        weekly_report() output -> formatted facts (the only thing the AI sees)
//   weeklyRequest(facts, model)        the OpenAI Responses API request
//   readWeeklySummary(response)        the AI's { headline, what_happened, why, what_to_do }
//   checkWeeklyNumbers(summary, facts) every number the AI wrote must be one it was given
//   weeklyFallback(facts)              a plain summary written by code, used when the AI fails the check
//   actionCandidates(data)             the only actions the AI may suggest, decided by code
//   weeklyCharts(data)                 two QuickChart image URLs (daily sales, 12-week trend)
//   renderWeeklyEmail(data, facts, summary, meta)  subject, HTML and plain text
//
// Builds on pulse.js (formatting, number check, email pieces). In n8n both files
// are pasted into the same Code node, pulse.js first; in Node it is required.

const PL = typeof pulseFacts === 'function'
  ? { money, signedPct, signedPts, plainPct, count, dayParts, shortDay, spanLabel, tidy, aiCostUsd, checkNumbers, esc, COLORS, table, section, MONTHS }
  : require('./pulse');

const WEEKLY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['headline', 'what_happened', 'why', 'what_to_do'],
  properties: {
    headline: { type: 'string', description: 'One sentence, under 25 words: the most important thing about the week.' },
    what_happened: {
      type: 'array', items: { type: 'string' },
      description: '3 to 5 points, most important first, each under 35 words.',
    },
    why: {
      type: 'array', items: { type: 'string' },
      description: '1 to 3 likely causes, each tied to a fact in the data, each under 40 words.',
    },
    what_to_do: {
      type: 'array', items: { type: 'string' },
      description: '0 to 3 concrete actions for this week, each under 30 words. Empty if nothing needs doing.',
    },
  },
};

const WEEKLY_INSTRUCTIONS = `You are the analyst for an online store. You get last week's results as JSON, already calculated and formatted. Write the owner's Monday report: what happened, why it likely happened, and what to do this week. They read it in two minutes.

Numbers:
- Use only numbers that appear in the JSON, copied as written. Never calculate, add, subtract, convert or round a number yourself.
- Write changes in words without the sign: "up 11.8%", "down $1,240", "up 4.9 pts". Never "up +11.8%" or "down -$1,240".
- Every change says what it is compared with: "vs last week" or "vs the 4-week average" (always written "4-week average"). Product changes (rising_products, falling_products) are always vs the product's own 4-week average.
- A change shown as "steady" means it moved less than 5% (or less than 1 pt): call it steady, never "rose" or "fell". If net sales are steady on both comparisons, the headline says it was a steady week.

what_happened:
- The week's results, most important first: net sales and orders, then the products that drove the change (top, rising, falling, new), then anything else notable (new customers, margin, discount rate, best or worst day).
- Name products. Out-of-stock products always get a point.
- If comparison_note is set, lead with the 4-week average comparison for net sales and say in a few words why last week is not a fair comparison.

why:
- Only causes the JSON shows: a price_change on a product, days_out_of_stock, a promotion (discount_codes, discount_rate, comparison_note), a new product launch (new_products), what new customers bought first (new_customers). Say "likely" when it is an inference.
- Tie each cause to the result it explains ("Night cream sales fell after its price went from $38 to $46 on Aug 4").
- If a big change has no cause in the JSON, say plainly that the data doesn't show why. Never guess at causes the JSON doesn't show: no weather, seasons, competitors, social media, holidays, ads or website problems.

what_to_do:
- Only actions from action_candidates, in that order, at most 3. Reword each as one plain instruction; keep its product names and numbers.
- Never add an action of your own. If action_candidates is empty, return an empty list.

Never write about lists that are empty or things that didn't happen.
Style: plain and direct, short sentences. Don't double up words ("rose up", "fell down"). No greetings, no sign-off, no emojis, no exclamation marks, no dashes as punctuation.`;

// ------------------------------------------------------------ facts

const PROMO_WEEK_DISCOUNT_RATE = 8; // % of gross sales; above this a week counts as a promotion week

/** Drop null and undefined values from objects (not from arrays), so the AI never sees empty fields. */
function compact(value) {
  if (Array.isArray(value)) return value.map(compact);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) if (v !== null && v !== undefined) out[k] = compact(v);
    return out;
  }
  return value;
}

function signedMoney(n, currency) {
  if (n === null || n === undefined) return null;
  const m = PL.money(Math.abs(n), currency);
  return `${n > 0 ? '+' : n < 0 ? '-' : ''}${m}`;
}

function weekNote(data) {
  const lw = data.last_week_kpis;
  const cur = data.this_week;
  const notes = [];
  if (data.vs_last_week && lw && lw.discount_rate_pct > PROMO_WEEK_DISCOUNT_RATE) {
    notes.push(`Last week was a heavy promotion week (discount rate ${PL.plainPct(lw.discount_rate_pct)}), so the change vs last week is not a like-for-like comparison.`);
  }
  if (cur && cur.discount_rate_pct > PROMO_WEEK_DISCOUNT_RATE) {
    notes.push(`This week was a promotion week (discount rate ${PL.plainPct(cur.discount_rate_pct)}).`);
  }
  return notes.length ? notes.join(' ') : null;
}

function productMove(p, cur) {
  const pc = p.price_change;
  const discountShift = p.discount_rate_pct !== null && p.usual_discount_rate_pct !== null
    && Math.abs(p.discount_rate_pct - p.usual_discount_rate_pct) >= 5;
  return {
    product: p.title,
    net_sales: PL.money(p.net_sales, cur),
    usual_weekly_net_sales: PL.money(p.usual_net_sales, cur),
    change: PL.signedPct(p.net_sales_change_pct),
    change_in_dollars: signedMoney(p.net_sales_change, cur),
    units: PL.count(p.units),
    usual_weekly_units: Number(p.usual_units).toFixed(1),
    price_change: pc ? `price changed from ${PL.money(pc.from, cur)} to ${PL.money(pc.to, cur)} on ${PL.shortDay(pc.on)}` : null,
    days_out_of_stock: p.days_out_of_stock > 0 ? String(p.days_out_of_stock) : null,
    discount_rate: discountShift ? PL.plainPct(p.discount_rate_pct) : null,
    usual_discount_rate: discountShift ? PL.plainPct(p.usual_discount_rate_pct) : null,
  };
}

// Below these a change is "steady" for the AI (the email's table still shows the exact figure).
const STEADY_PCT = 5;
const STEADY_PTS = 1;

function trendPct(n) {
  if (n === null || n === undefined) return null;
  return Math.abs(n) < STEADY_PCT ? 'steady' : PL.signedPct(n);
}

function trendPts(n) {
  if (n === null || n === undefined) return null;
  return Math.abs(n) < STEADY_PTS ? 'steady' : PL.signedPts(n);
}

/** The KPI rows, exact: [label, value, vs last week, vs 4-week average, up is bad]. */
function kpiValues(data) {
  const cur = data.store.currency;
  const t = data.this_week;
  const lw = data.vs_last_week || {};
  const avg = data.vs_4_week_avg || {};
  const ch = (m, field) => (lw[m] ? lw[m][field] : null);
  return [
    ['net_sales', 'Net sales', PL.money(t.net_sales, cur), ch('net_sales', 'change_pct'), avg.net_sales_pct, 'pct'],
    ['orders', 'Orders', PL.count(t.orders), ch('orders', 'change_pct'), avg.orders_pct, 'pct'],
    ['average_order_value', 'Avg order value', PL.money(t.aov, cur), ch('aov', 'change_pct'), avg.aov_pct, 'pct'],
    ['gross_margin', 'Gross margin', PL.plainPct(t.gross_margin_pct), ch('gross_margin_pct', 'change'), avg.gross_margin_pts, 'pts'],
    ['returning_customer_share', 'Returning customers', PL.plainPct(t.returning_customer_pct), ch('returning_customer_pct', 'change'), avg.returning_customer_pts, 'pts'],
    ['discount_rate', 'Discount rate', PL.plainPct(t.discount_rate_pct), ch('discount_rate_pct', 'change'), avg.discount_rate_pts, 'pts', true],
    ['new_customer_orders', 'New customer orders', PL.count(t.new_customer_orders), ch('new_customer_orders', 'change_pct'), avg.new_customer_orders_pct, 'pct'],
  ].map(([key, label, value, vsLw, vs4, unit, upIsBad]) => ({ key, label, value, vsLw, vs4, unit, upIsBad: Boolean(upIsBad) }));
}

/**
 * The only actions the AI may suggest, decided by code from the numbers:
 * reorder low stock, review a price that cut sales, check what a promotion cost.
 */
function actionCandidates(data) {
  const cur = data.store.currency;
  const out = [];
  for (const s of data.low_stock) {
    out.push(s.available === 0
      ? `Reorder ${s.title}: it is out of stock.`
      : `Reorder ${s.title}: ${Number(s.days_of_cover).toFixed(1)} days of stock left.`);
  }
  for (const p of data.falling) {
    if (!p.price_change) continue;
    out.push(`Review the price of ${p.title}: sales are ${inWords(PL.signedPct(p.net_sales_change_pct))} vs its 4-week average since the price went from ${PL.money(p.price_change.from, cur)} to ${PL.money(p.price_change.to, cur)} on ${PL.shortDay(p.price_change.on)}.`);
  }
  const avg = data.vs_4_week_avg;
  if (avg && avg.discount_rate_pts >= 3 && avg.gross_margin_pts <= -1) {
    const code = data.discount_codes[0];
    out.push(`Check what discounts cost before the next promotion: the discount rate was ${PL.plainPct(data.this_week.discount_rate_pct)}, ${inWords(PL.signedPts(avg.discount_rate_pts))} vs the 4-week average, and gross margin was ${inWords(PL.signedPts(avg.gross_margin_pts))}`
      + (code ? `; ${code.code} was used on ${PL.count(code.orders)} orders.` : '.'));
  }
  return out;
}

/** The formatted facts the AI writes from. Every number in the write-up must come from here. */
function weeklyFacts(data, settings) {
  const cur = data.store.currency;
  const lowStockDays = Number((settings && settings.low_stock_days) || data.low_stock_days || 14);
  const ly = data.same_week_last_year;
  const kpis = {};
  for (const k of kpiValues(data)) {
    const trend = k.unit === 'pct' ? trendPct : trendPts;
    kpis[k.key] = { value: k.value, vs_last_week: trend(k.vsLw), vs_4_week_average: trend(k.vs4) };
  }

  return compact({
    store: data.store.name,
    week: PL.spanLabel(data.week.from, data.week.to),
    compared_with: `last week (${PL.spanLabel(data.last_week.from, data.last_week.to)}) and the weekly average of the 4 weeks before (${PL.spanLabel(data.baseline.from, data.baseline.to)})`,
    ...kpis,
    comparison_note: weekNote(data),
    same_week_last_year: ly ? {
      period: PL.spanLabel(ly.from, ly.to),
      net_sales: PL.money(ly.net_sales, cur),
      change: PL.signedPct(ly.net_sales_change_pct),
    } : null,
    daily_net_sales: (data.daily || []).map((d) => ({
      day: `${PL.dayParts(d.day).weekday.slice(0, 3)} ${PL.shortDay(d.day)}`,
      net_sales: PL.money(d.net_sales, cur),
    })),
    top_products: data.top_products.map((p) => ({
      product: p.title,
      units: PL.count(p.units),
      net_sales: PL.money(p.net_sales, cur),
      share_of_sales: PL.plainPct(p.share_pct),
      vs_last_week: trendPct(p.vs_last_week_pct),
    })),
    rising_products: data.rising.map((p) => productMove(p, cur)),
    falling_products: data.falling.map((p) => productMove(p, cur)),
    new_products: data.new_products.map((p) => ({
      product: p.title, launched: PL.shortDay(p.launched), units: PL.count(p.units), net_sales: PL.money(p.net_sales, cur),
    })),
    new_customers: {
      orders: PL.count(data.new_customers.orders),
      first_purchase_products: data.new_customers.first_order_products.map((p) => ({
        product: p.title, share_of_first_orders: PL.plainPct(p.share_pct),
      })),
    },
    discount_codes: data.discount_codes.map((d) => ({
      code: d.code, orders: PL.count(d.orders), discounts: PL.money(d.discounts, cur),
    })),
    stockouts_this_week: data.stockouts.map((s) => ({ product: s.title, days_out_of_stock: String(s.days_out_of_stock) })),
    stock_alerts: data.low_stock.map((s) => ({
      product: s.title,
      status: s.available === 0 ? 'out of stock' : 'low',
      units_left: PL.count(s.available),
      days_of_stock_left: s.available === 0 ? '0' : Number(s.days_of_cover).toFixed(1),
    })),
    low_stock_threshold_days: String(lowStockDays),
    action_candidates: actionCandidates(data),
  });
}

// ------------------------------------------------------------ AI

function weeklyRequest(facts, model, reasoningEffort) {
  return {
    model,
    instructions: WEEKLY_INSTRUCTIONS,
    input: [{ role: 'user', content: [{ type: 'input_text', text: JSON.stringify(facts) }] }],
    text: { format: { type: 'json_schema', name: 'weekly_report', schema: WEEKLY_SCHEMA, strict: true } },
    reasoning: { effort: reasoningEffort || 'medium' },
  };
}

function readWeeklySummary(response) {
  const message = (response.output || []).find((o) => o.type === 'message');
  const text = message && message.content && (message.content.find((c) => c.type === 'output_text') || {}).text;
  if (!text) throw new Error('AI response had no text output');
  const raw = JSON.parse(text);
  const list = (a, max) => (Array.isArray(a) ? a : []).map(PL.tidy).filter(Boolean).slice(0, max);
  const summary = {
    headline: raw.headline ? PL.tidy(raw.headline) : '',
    what_happened: list(raw.what_happened, 5),
    why: list(raw.why, 3),
    what_to_do: list(raw.what_to_do, 3),
  };
  if (!summary.headline || summary.what_happened.length === 0) throw new Error('AI report was missing a headline or what happened');
  return summary;
}

function checkWeeklyNumbers(summary, facts) {
  return PL.checkNumbers({
    headline: summary.headline,
    highlights: [...summary.what_happened, ...summary.why, ...summary.what_to_do],
    action: null,
  }, facts);
}

// ------------------------------------------------------------ fallback

/** "+11.8%" -> "up 11.8%", "-3.2 pts" -> "down 3.2 pts". */
function inWords(signed) {
  if (!signed) return null;
  if (signed.startsWith('+')) return `up ${signed.slice(1)}`;
  if (signed.startsWith('-')) return `down ${signed.slice(1)}`;
  return signed === 'steady' ? 'steady' : `flat at ${signed}`;
}

function weeklyFallback(facts) {
  const ns = facts.net_sales;
  const vs = ns.vs_last_week ? `, ${inWords(ns.vs_last_week)} vs last week` : '';
  const happened = [];
  const why = [];
  const todo = [];

  if (ns.vs_4_week_average) happened.push(`Net sales were ${inWords(ns.vs_4_week_average)} vs the 4-week average.`);
  const top = (facts.top_products || [])[0];
  if (top) happened.push(`Top product: ${top.product}, ${top.units} sold for ${top.net_sales}.`);
  const up = (facts.rising_products || [])[0];
  if (up) happened.push(`Biggest rise: ${up.product}, ${up.net_sales}, ${inWords(up.change)} vs its 4-week average.`);
  const down = (facts.falling_products || [])[0];
  if (down) happened.push(`Biggest drop: ${down.product}, ${down.net_sales}, ${inWords(down.change)} vs its 4-week average.`);

  if (facts.comparison_note) why.push(facts.comparison_note);
  const code = (facts.discount_codes || [])[0];
  if (facts.comparison_note && code) why.push(`The code ${code.code} was used on ${code.orders} orders (${code.discounts} in discounts).`);
  for (const p of [...(facts.falling_products || []), ...(facts.rising_products || [])]) {
    if (p.days_out_of_stock) why.push(`${p.product} was out of stock for ${p.days_out_of_stock} days.`);
    if (p.price_change) why.push(`${p.product}: ${p.price_change}.`);
  }
  for (const p of facts.new_products || []) why.push(`${p.product} launched on ${p.launched}.`);
  if (!why.length) why.push('No single cause stands out in the data this week.');

  return {
    headline: `${ns.value} net sales from ${facts.orders.value} orders${vs}.`,
    what_happened: happened.slice(0, 5),
    why: why.slice(0, 3),
    what_to_do: (facts.action_candidates || []).slice(0, 3),
  };
}

// ------------------------------------------------------------ charts

const CHART_BASE = 'https://quickchart.io/chart';

function chartUrl(config, width, height) {
  return `${CHART_BASE}?w=${width}&h=${height}&devicePixelRatio=2&bkg=%23ffffff&c=${encodeURIComponent(JSON.stringify(config))}`;
}

const chartOptions = (title) => ({
  title: { display: true, text: title, fontSize: 14, fontColor: '#1d2329' },
  legend: { display: true, position: 'bottom', labels: { boxWidth: 12, fontColor: '#6b7580' } },
  scales: {
    xAxes: [{ gridLines: { display: false }, ticks: { fontColor: '#6b7580' } }],
    yAxes: [{ ticks: { beginAtZero: true, fontColor: '#6b7580', maxTicksLimit: 5 }, gridLines: { color: '#eef0f2' } }],
  },
  plugins: { datalabels: { display: false } },
});

/** Two chart images: this week's daily net sales against last week, and the 12-week trend. */
function weeklyCharts(data) {
  const whole = (n) => Math.round(Number(n) || 0);
  const daily = data.daily || [];
  const dailyChart = {
    type: 'bar',
    data: {
      labels: daily.map((d) => `${PL.dayParts(d.day).weekday.slice(0, 3)} ${PL.dayParts(d.day).d}`),
      datasets: [
        { label: 'This week', data: daily.map((d) => whole(d.net_sales)), backgroundColor: PL.COLORS.accent },
        { label: 'Last week', type: 'line', data: daily.map((d) => whole(d.last_week_net_sales)),
          borderColor: '#9aa3ab', backgroundColor: '#9aa3ab', fill: false, borderWidth: 2, pointRadius: 3, lineTension: 0 },
      ],
    },
    options: chartOptions(`Net sales by day (${data.store.currency})`),
  };

  const trend = data.weekly_trend || [];
  const trendChart = {
    type: 'bar',
    data: {
      labels: trend.map((w) => PL.shortDay(w.week_start)),
      datasets: [{
        label: 'Net sales, week starting',
        data: trend.map((w) => whole(w.net_sales)),
        backgroundColor: trend.map((w, i) => (i === trend.length - 1 ? PL.COLORS.accent : '#b9cdc6')),
      }],
    },
    options: { ...chartOptions(`Weekly net sales, last ${trend.length} weeks (${data.store.currency})`), legend: { display: false } },
  };

  return {
    daily: { url: chartUrl(dailyChart, 600, 280), alt: 'Net sales by day, this week against last week' },
    trend: { url: chartUrl(trendChart, 600, 280), alt: `Weekly net sales for the last ${trend.length} weeks` },
  };
}

// ------------------------------------------------------------ email

/** The KPI table, with the exact changes (the AI's facts round small ones to "steady"). */
function kpiTable(data) {
  const C = PL.COLORS;
  const cell = (n, unit, upIsBad) => {
    const text = unit === 'pct' ? PL.signedPct(n) : PL.signedPts(n);
    if (!text) return `<td align="right" style="font-size:14px;color:${C.muted};padding:7px 0;border-bottom:1px solid ${C.line}">n/a</td>`;
    const small = Math.abs(n) < (unit === 'pct' ? STEADY_PCT : STEADY_PTS);
    const good = upIsBad ? n < 0 : n > 0;
    const color = small ? C.muted : good ? C.up : C.down;
    return `<td align="right" style="font-size:14px;font-weight:600;color:${color};padding:7px 0;border-bottom:1px solid ${C.line}">${PL.esc(text)}</td>`;
  };
  const head = ['', 'This week', 'vs last week', 'vs 4-wk avg']
    .map((h, i) => `<th align="${i ? 'right' : 'left'}" style="font-size:12px;color:${C.muted};font-weight:600;padding:6px 0;border-bottom:1px solid ${C.line}">${h}</th>`).join('');
  const body = kpiValues(data).map((k) => `<tr>
    <td style="font-size:14px;color:${C.ink};padding:7px 0;border-bottom:1px solid ${C.line}">${k.label}</td>
    <td align="right" style="font-size:14px;font-weight:700;color:${C.ink};padding:7px 0;border-bottom:1px solid ${C.line}">${PL.esc(k.value)}</td>
    ${cell(k.vsLw, k.unit, k.upIsBad)}${cell(k.vs4, k.unit, k.upIsBad)}</tr>`).join('');
  return `<table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse"><tr>${head}</tr>${body}</table>`;
}

function bullets(items) {
  return `<ul style="padding-left:20px;margin:0">${items.map((h) => `<li style="margin:0 0 8px;font-size:15px;line-height:1.45;color:${PL.COLORS.ink}">${PL.esc(h)}</li>`).join('')}</ul>`;
}

function chartImg(chart) {
  return `<img src="${PL.esc(chart.url)}" alt="${PL.esc(chart.alt)}" width="552" style="display:block;width:100%;max-width:552px;height:auto;border:0;margin:6px 0 4px">`;
}

/**
 * @param data     weekly_report() output (for the exact numbers table and the charts)
 * @param facts    from weeklyFacts()
 * @param summary  { headline, what_happened, why, what_to_do }
 * @param meta     { source: 'ai' | 'fallback', data_through, demo }
 */
function renderWeeklyEmail(data, facts, summary, meta) {
  const C = PL.COLORS;
  const charts = weeklyCharts(data);
  const kpis = kpiValues(data);
  const netVsLw = PL.signedPct(kpis[0].vsLw);
  const dataThrough = meta.data_through ? `${PL.shortDay(meta.data_through)}, ${meta.data_through.slice(0, 4)}` : '';
  const subject = `${facts.store} | Week of ${facts.week.split(' to ')[0]}: ${facts.net_sales.value} net sales`
    + (netVsLw ? ` (${netVsLw} vs last week)` : '');
  const sourceNote = meta.source === 'ai'
    ? 'Report written by AI from the numbers below. Every number is calculated from your store data and checked before sending.'
    : 'Report written from the numbers below (the AI write-up was skipped this week).';

  const todo = summary.what_to_do.length
    ? `<ol style="padding-left:20px;margin:0">${summary.what_to_do.map((a) => `<li style="margin:0 0 8px;font-size:15px;line-height:1.45;color:${C.ink}">${PL.esc(a)}</li>`).join('')}</ol>`
    : `<div style="font-size:15px;color:${C.ink}">Nothing urgent this week.</div>`;

  const moveCols = [
    { key: 'product', label: 'Product' },
    { key: 'net_sales', label: 'This week', align: 'right' },
    { key: 'usual_weekly_net_sales', label: 'Usual', align: 'right' },
    { key: 'change', label: 'Change', align: 'right', color: (r) => (String(r.change).startsWith('-') ? C.down : C.up) },
  ];
  const moves = [...(facts.rising_products || []), ...(facts.falling_products || [])];
  const newProducts = facts.new_products || [];
  const stockAlerts = facts.stock_alerts || [];

  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${PL.esc(subject)}</title></head>
<body style="margin:0;padding:0;background:${C.bg};font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0" style="background:${C.bg}"><tr><td align="center" style="padding:20px 10px">
<table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#fff;border:1px solid ${C.line}">
<tr><td style="padding:22px 24px 0">
  <div style="font-size:13px;color:${C.muted}">${PL.esc(facts.store)} · Weekly report</div>
  <div style="font-size:22px;font-weight:700;color:${C.ink};margin-top:4px">${PL.esc(facts.week)}</div>
</td></tr>
<tr><td style="padding:14px 24px 0">
  <div style="font-size:17px;line-height:1.4;font-weight:600;color:${C.ink}">${PL.esc(summary.headline)}</div>
</td></tr>
${PL.section('What happened', bullets(summary.what_happened))}
${PL.section('Why it likely happened', bullets(summary.why))}
<tr><td style="padding:22px 24px 0">
  <div style="padding:12px 14px;background:#eef4f1;border-left:3px solid ${C.accent}">
    <div style="font-size:13px;font-weight:700;color:${C.accent};text-transform:uppercase;letter-spacing:.05em;margin-bottom:8px">What to do this week</div>
    ${todo}
  </div>
</td></tr>
${PL.section('The numbers', `${kpiTable(data)}${facts.comparison_note ? `<div style="font-size:13px;color:${C.muted};margin-top:10px">Note: ${PL.esc(facts.comparison_note)}</div>` : ''}${facts.same_week_last_year ? `<div style="font-size:13px;color:${C.muted};margin-top:8px">Same week last year (${PL.esc(facts.same_week_last_year.period)}): ${PL.esc(facts.same_week_last_year.net_sales)}, ${PL.esc(facts.same_week_last_year.change)} this year.</div>` : ''}`)}
${PL.section('Sales by day', chartImg(charts.daily))}
${PL.section('Trend', chartImg(charts.trend))}
${PL.section('Top products', PL.table(facts.top_products, [
    { key: 'product', label: 'Product' },
    { key: 'units', label: 'Units', align: 'right' },
    { key: 'net_sales', label: 'Net sales', align: 'right' },
    { key: 'share_of_sales', label: 'Share', align: 'right' },
  ]))}
${moves.length ? PL.section('Rising and falling (vs 4-week average)', PL.table(moves, moveCols)) : ''}
${newProducts.length ? PL.section('New products', PL.table(newProducts, [
    { key: 'product', label: 'Product' },
    { key: 'launched', label: 'Launched', align: 'right' },
    { key: 'units', label: 'Units', align: 'right' },
    { key: 'net_sales', label: 'Net sales', align: 'right' },
  ])) : ''}
${PL.section(`Stock watch (under ${facts.low_stock_threshold_days} days)`, stockAlerts.length
    ? PL.table(stockAlerts, [
      { key: 'product', label: 'Product' },
      { key: 'units_left', label: 'Units left', align: 'right' },
      { key: 'days_of_stock_left', label: 'Days left', align: 'right', color: (r) => (r.status === 'out of stock' ? C.down : C.ink) },
    ])
    : `<div style="font-size:14px;color:${C.muted}">Nothing under ${PL.esc(facts.low_stock_threshold_days)} days of stock.</div>`)}
<tr><td style="padding:22px 24px 22px;font-size:12px;line-height:1.5;color:${C.muted}">
  Data through ${PL.esc(dataThrough)}. ${PL.esc(sourceNote)}${meta.demo ? '<br>Demo store with sample data (Halden Skin is fictional).' : ''}<br>Shelf Analyst
</td></tr>
</table></td></tr></table></body></html>`;

  const kpiLine = (k) => {
    const vs = k.unit === 'pct' ? PL.signedPct(k.vsLw) : PL.signedPts(k.vsLw);
    return `${k.label} ${k.value}${vs ? ` (${vs} vs last week)` : ''}`;
  };
  const lines = [
    `${facts.store} weekly report, ${facts.week}`,
    '',
    summary.headline,
    '',
    'What happened',
    ...summary.what_happened.map((h) => `- ${h}`),
    '',
    'Why it likely happened',
    ...summary.why.map((h) => `- ${h}`),
    '',
    'What to do this week',
    ...(summary.what_to_do.length ? summary.what_to_do.map((h, i) => `${i + 1}. ${h}`) : ['Nothing urgent this week.']),
    '',
    ...kpis.slice(0, 4).map(kpiLine),
    '',
    'Top products:',
    ...facts.top_products.map((p) => `- ${p.product}: ${p.units} units, ${p.net_sales}`),
    '',
    `Stock watch: ${stockAlerts.length ? stockAlerts.map((s) => `${s.product} (${s.units_left} left)`).join(', ') : 'nothing low'}`,
    '',
    `Data through ${dataThrough}. ${sourceNote}`,
  ];
  return { subject, html, text: lines.join('\n') };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    WEEKLY_SCHEMA, WEEKLY_INSTRUCTIONS, compact, weeklyFacts, weeklyRequest, readWeeklySummary,
    checkWeeklyNumbers, weeklyFallback, weeklyCharts, renderWeeklyEmail, actionCandidates, kpiValues,
  };
}
