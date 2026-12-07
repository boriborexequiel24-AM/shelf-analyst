// Ground truth computed in plain JavaScript straight from the generated rows.
// The tests check the SQL metric functions against these numbers, so the two
// sides are independent implementations of the same definitions.

const { addDays, parseDay, daysBetween } = require('./dates');
const { STORY } = require('./generate');

const round = (x, dp) => (x === null || !Number.isFinite(x) ? null : Math.round(x * 10 ** dp) / 10 ** dp);
const pct = (num, den) => (den ? round((num / den) * 100, 1) : null);
const toDollars = (c) => Math.round(c) / 100;

/** Totals in cents for store days in [from, to], optionally only some SKUs. */
function periodTotals(ds, from, to, skus = null) {
  const keep = (sku) => !skus || skus.includes(sku);
  const inRange = (day) => day >= from && day <= to;
  const orderIds = new Set();
  let units = 0;
  let gross = 0;
  let disc = 0;
  let cost = 0;
  for (const l of ds.orderLines) {
    if (!inRange(l._day) || !keep(l.sku)) continue;
    orderIds.add(l.order_id);
    units += l.quantity;
    gross += l._gross;
    disc += l._disc;
    cost += l._cost;
  }
  let returns = 0;
  for (const r of ds.refundLines) if (inRange(r._day) && keep(r._sku)) returns += r._amount;

  // Returning-customer share: orders whose customer ordered before.
  const firstOrderAt = new Map();
  for (const o of ds.orders) {
    const prev = firstOrderAt.get(o._customer);
    if (!prev || o.created_at < prev) firstOrderAt.set(o._customer, o.created_at);
  }
  let returningOrders = 0;
  for (const o of ds.orders) {
    if (orderIds.has(o.id) && o.created_at > firstOrderAt.get(o._customer)) returningOrders += 1;
  }

  const net = gross - disc - returns;
  return {
    orders: orderIds.size,
    units,
    gross_sales: toDollars(gross),
    discounts: toDollars(disc),
    returns: toDollars(returns),
    net_sales: toDollars(net),
    cogs: toDollars(cost),
    gross_profit: toDollars(net - cost),
    aov: orderIds.size ? round((gross - disc) / orderIds.size / 100, 2) : null,
    gross_margin_pct: pct(net - cost, net),
    discount_rate_pct: pct(disc, gross),
    refund_rate_pct: pct(returns, gross),
    returning_customer_pct: pct(returningOrders, orderIds.size),
    new_customer_orders: orderIds.size - returningOrders,
  };
}

function dailyTotals(ds) {
  const days = new Map();
  for (let i = 0; i < ds.meta.days; i += 1) {
    days.set(addDays(ds.meta.startDay, i), { orders: new Set(), units: 0, gross: 0, disc: 0, returns: 0, cost: 0 });
  }
  for (const l of ds.orderLines) {
    const d = days.get(l._day);
    d.orders.add(l.order_id);
    d.units += l.quantity;
    d.gross += l._gross;
    d.disc += l._disc;
    d.cost += l._cost;
  }
  for (const r of ds.refundLines) days.get(r._day).returns += r._amount;
  return [...days.entries()].map(([day, d]) => ({
    day,
    orders: d.orders.size,
    units: d.units,
    gross_sales: toDollars(d.gross),
    discounts: toDollars(d.disc),
    returns: toDollars(d.returns),
    net_sales: toDollars(d.gross - d.disc - d.returns),
    cogs: toDollars(d.cost),
  }));
}

function inMonths(day, months) {
  return months.includes(parseDay(day).m);
}

function unitsWhere(ds, skus, dayFilter) {
  let u = 0;
  for (const l of ds.orderLines) if (skus.includes(l.sku) && dayFilter(l._day)) u += l.quantity;
  return u;
}

function computeGroundTruth(ds) {
  const { startDay, endDay } = ds.meta;
  const dayAt = (i) => addDays(startDay, i);
  const skusOf = (pred) => ds.variants.filter(pred).map((v) => v.sku);
  const typeOf = Object.fromEntries(ds.products.map((p) => [p.id, p.product_type]));

  // Hero serum: share of first orders that include it, and growth across the year.
  const firstOrder = new Map();
  for (const o of ds.orders) {
    const prev = firstOrder.get(o._customer);
    if (!prev || o.created_at < prev.created_at) firstOrder.set(o._customer, o);
  }
  const firstOrderIds = new Set([...firstOrder.values()].map((o) => o.id));
  const firstsWithHero = new Set(
    ds.orderLines.filter((l) => firstOrderIds.has(l.order_id) && l.sku === STORY.heroSku).map((l) => l.order_id),
  );
  const heroFirst90 = unitsWhere(ds, [STORY.heroSku], (d) => d <= dayAt(89));
  const heroLast90 = unitsWhere(ds, [STORY.heroSku], (d) => d >= dayAt(ds.meta.days - 90));

  // Seasonality by calendar month.
  const spfSkus = skusOf((v) => typeOf[v.product_id] === 'SPF');
  const winterSkus = ['HS-MOI-BAR', 'HS-MOI-CER'];
  const summer = (d) => inMonths(d, [6, 7, 8]);
  const winter = (d) => inMonths(d, [12, 1, 2]);

  // Night cream price increase: 60 days before vs the 60 days after the first 3 weeks.
  const pi = STORY.priceIncreaseDay;
  const ncBefore = { from: dayAt(pi - 60), to: dayAt(pi - 1) };
  const ncAfter = { from: dayAt(pi + 21), to: dayAt(Math.min(pi + 80, ds.meta.days - 1)) };
  const ncPerDay = (w) =>
    unitsWhere(ds, [STORY.nightCreamSku], (d) => d >= w.from && d <= w.to) / (daysBetween(w.from, w.to) + 1);

  // Cleanser stockout: days that ended with zero available.
  const zeroDays = ds.inventory
    .filter((s) => s._sku === STORY.cleanserSku && s.available === 0)
    .map((s) => s.snapshot_date)
    .sort();

  // Bundle launch: AOV in the 30 days before vs the 30 days after.
  const bl = STORY.bundleLaunchDay;
  const preBundle = { from: dayAt(bl - 30), to: dayAt(bl - 1) };
  const postBundle = { from: dayAt(bl), to: dayAt(Math.min(bl + 29, ds.meta.days - 1)) };
  const bundleSkus = skusOf((v) => typeOf[v.product_id] === 'Bundle');
  const postOrders = new Set(
    ds.orderLines.filter((l) => l._day >= postBundle.from && l._day <= postBundle.to).map((l) => l.order_id),
  );
  const postBundleOrders = new Set(
    ds.orderLines
      .filter((l) => postOrders.has(l.order_id) && bundleSkus.includes(l.sku))
      .map((l) => l.order_id),
  );

  // BFCM: the Friday-Monday promo inside the window, vs the 28 days before it.
  // The most recent BFCM: once the history runs past a year there can be two.
  const allBfcmDays = [...new Set(ds.orders.filter((o) => o.discount_code === 'BFCM25').map((o) => o._day))].sort();
  const bfcmDays = allBfcmDays.filter((d) => daysBetween(d, allBfcmDays[allBfcmDays.length - 1]) <= 3);
  let bfcm = null;
  if (bfcmDays.length) {
    const period = { from: bfcmDays[0], to: bfcmDays[bfcmDays.length - 1] };
    const before = { from: addDays(period.from, -28), to: addDays(period.from, -1) };
    bfcm = {
      ...period,
      before,
      summary: periodTotals(ds, period.from, period.to),
      beforeSummary: periodTotals(ds, before.from, before.to),
    };
  }

  return {
    meta: ds.meta,
    window: { from: startDay, to: endDay },
    totals: periodTotals(ds, startDay, endDay),
    daily: dailyTotals(ds),
    storylines: {
      heroSerum: {
        sku: STORY.heroSku,
        firstOrders: firstOrderIds.size,
        firstOrdersWithHero: firstsWithHero.size,
        firstOrderSharePct: pct(firstsWithHero.size, firstOrderIds.size),
        unitsFirst90Days: heroFirst90,
        unitsLast90Days: heroLast90,
      },
      seasonality: {
        spfSkus,
        spfUnitsSummer: unitsWhere(ds, spfSkus, summer),
        spfUnitsWinter: unitsWhere(ds, spfSkus, winter),
        winterSkus,
        moisturizerUnitsWinter: unitsWhere(ds, winterSkus, winter),
        moisturizerUnitsSummer: unitsWhere(ds, winterSkus, summer),
      },
      nightCreamPriceIncrease: {
        sku: STORY.nightCreamSku,
        increaseDay: dayAt(pi),
        before: ncBefore,
        after: ncAfter,
        unitsPerDayBefore: round(ncPerDay(ncBefore), 2),
        unitsPerDayAfter: round(ncPerDay(ncAfter), 2),
        changePct: round(((ncPerDay(ncAfter) - ncPerDay(ncBefore)) / ncPerDay(ncBefore)) * 100, 1),
      },
      cleanserStockout: {
        sku: STORY.cleanserSku,
        firstDay: zeroDays[0] ?? null,
        lastDay: zeroDays[zeroDays.length - 1] ?? null,
        days: zeroDays.length,
        restockDay: dayAt(STORY.cleanserRestockDay),
      },
      bundleLaunch: {
        launchDay: dayAt(bl),
        bundleSkus,
        before: preBundle,
        after: postBundle,
        aovBefore: periodTotals(ds, preBundle.from, preBundle.to).aov,
        aovAfter: periodTotals(ds, postBundle.from, postBundle.to).aov,
        ordersWithBundlePct: pct(postBundleOrders.size, postOrders.size),
      },
      bfcm,
    },
  };
}

module.exports = { computeGroundTruth, periodTotals };
