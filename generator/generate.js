// Builds one year of Halden Skin store data, ending on a given store-local day.
// The storylines below are planted on purpose so the reports have something to find.

const { createRng } = require('./rng');
const { STORE, CATALOG } = require('./catalog');
const { addDays, daysBetween, weekday, dayOfYear, localToUtcIso, todayIn, thanksgiving, parseDay } = require('./dates');

// The demo history always starts here, so every storyline lands on the same
// calendar dates (and seasons). The simulation simply runs on to the end date.
const DEMO_START = '2025-12-07';
const YEAR = 365;
const DEFAULT_SEED = 1207;

// Day indexes (0 = first day of the window) where storylines happen.
const STORY = {
  cleanserSku: 'HS-CLN-GEL',
  cleanserSupplierDelayDay: 180, // supplier delays the next shipment until restockDay
  cleanserRestockDay: 221,
  cleanserCoverAtDelay: 29, // days of stock left when the delay starts, so it runs out ~day 212
  nightCreamSku: 'HS-MOI-NGT',
  priceIncreaseDay: 240,
  bundleLaunchDay: 300,
  heroSku: 'HS-SER-VTC',
};

const BASE_ORDERS_PER_DAY = 21;
const WEEKDAY_FACTOR = [1.1, 1.08, 1.0, 0.97, 0.95, 0.9, 1.0]; // Sun..Sat
const HOUR_WEIGHTS = [
  0.3, 0.2, 0.1, 0.1, 0.1, 0.2, 0.5, 1.0, 1.6, 2.0, 2.2, 2.4,
  2.8, 2.7, 2.3, 2.1, 2.0, 2.2, 2.6, 3.1, 3.3, 3.0, 2.0, 1.0,
];
const BASKET_SIZE = [
  { item: 1, weight: 60 },
  { item: 2, weight: 28 },
  { item: 3, weight: 12 },
];

const ID = {
  product: 8100000000,
  variant: 4500000000,
  customer: 7300000000,
  order: 5600000000,
  line: 14000000000,
  refund: 9900000000,
  firstOrderNumber: 1001,
};

const FIRST_NAMES = [
  'Ava', 'Maya', 'Leah', 'Nora', 'Zoe', 'Iris', 'Ruby', 'Clara', 'Elena', 'Priya', 'Hana', 'Sofia',
  'Grace', 'Isla', 'Mila', 'Jade', 'Amara', 'Lucia', 'Naomi', 'Tess', 'Freya', 'Ines', 'Yuki', 'Aisha',
  'Liam', 'Noah', 'Owen', 'Eli', 'Theo', 'Kai', 'Sam', 'Jonah', 'Ravi', 'Diego', 'Marcus', 'Ben',
];
const LAST_NAMES = [
  'Parker', 'Nguyen', 'Shah', 'Okafor', 'Rossi', 'Kim', 'Lopez', 'Bennett', 'Moreau', 'Haddad', 'Silva',
  'Novak', 'Reyes', 'Fischer', 'Tanaka', 'Walsh', 'Osei', 'Patel', 'Larsen', 'Cohen', 'Duarte', 'Brooks',
  'Ahmed', 'Murphy', 'Sato', 'Becker', 'Costa', 'Ward', 'Iyer', 'Quinn',
];

const cents = (dollars) => Math.round(dollars * 100);

/** Demand multiplier for seasonal products, by day of year. */
function seasonFactor(season, doy) {
  if (season === 'summer') return 0.3 + 1.4 * (1 + Math.cos((2 * Math.PI * (doy - 196)) / 365)) / 2;
  if (season === 'winter') return 0.7 + 0.6 * (1 + Math.cos((2 * Math.PI * (doy - 15)) / 365)) / 2;
  return 1;
}

/** Order-volume multiplier and promo flags for a day. */
function calendar(day) {
  const { y, m, d } = parseDay(day);
  const tg = thanksgiving(y);
  const bfcm = [addDays(tg, 1), addDays(tg, 2), addDays(tg, 3), addDays(tg, 4)];
  const bfcmFactor = [4.0, 3.0, 2.6, 3.6];
  const i = bfcm.indexOf(day);
  if (i >= 0) return { factor: bfcmFactor[i], bfcm: true, gifting: false };
  if (day === tg) return { factor: 1.2, bfcm: false, gifting: false };
  if (day >= addDays(tg, -3) && day < tg) return { factor: 1.4, bfcm: false, gifting: false };
  if (m === 12 && d <= 18) return { factor: 1.35, bfcm: false, gifting: true };
  if (m === 12 && d <= 23) return { factor: 1.15, bfcm: false, gifting: true };
  if (m === 12 && d === 24) return { factor: 0.9, bfcm: false, gifting: false };
  if (m === 12 && d === 25) return { factor: 0.6, bfcm: false, gifting: false };
  return { factor: 1, bfcm: false, gifting: false };
}

function generate(options = {}) {
  const seed = options.seed ?? DEFAULT_SEED;
  const tz = options.timezone ?? STORE.timezone;
  const startDay = DEMO_START;
  const endDay = options.endDate ?? addDays(todayIn(tz), -1);
  const days = daysBetween(startDay, endDay) + 1;
  if (days < YEAR) {
    throw new Error(`End date must be on or after ${addDays(startDay, YEAR - 1)} (a full year of history).`);
  }
  const rng = createRng(seed);

  // ------------------------------------------------------------ catalog
  const products = [];
  const variants = [];
  const items = CATALOG.map((c, n) => {
    const launchDay = c.bundle ? STORY.bundleLaunchDay : null;
    const createdAt = c.bundle
      ? localToUtcIso(addDays(startDay, STORY.bundleLaunchDay), 9, 0, 0, tz)
      : localToUtcIso(addDays(startDay, -400 + n * 3), 10, 0, 0, tz);
    const product = {
      id: ID.product + n + 1,
      title: c.title,
      product_type: c.type,
      is_bundle: Boolean(c.bundle),
      status: 'active',
      created_at: createdAt,
    };
    const variant = {
      id: ID.variant + n + 1,
      product_id: product.id,
      sku: c.sku,
      title: 'Default Title',
      price: c.price,
      cost: c.cost,
      created_at: createdAt,
    };
    products.push(product);
    variants.push(variant);
    return {
      ...c,
      product,
      variant,
      launchDay,
      priceCents: cents(c.price),
      costCents: cents(c.cost),
      stock: 0,
      sold: [], // units per day index
      po: null, // { arrive, qty }
    };
  });
  const bySku = Object.fromEntries(items.map((it) => [it.sku, it]));

  function itemWeight(it, i, doy) {
    if (it.launchDay !== null && i < it.launchDay) return 0;
    let w = it.weight * seasonFactor(it.season, doy);
    if (it.hero) w *= 1 + 0.6 * (Math.min(i / (YEAR - 1), 2));
    if (it.sku === STORY.nightCreamSku && i >= STORY.priceIncreaseDay) {
      w *= 1 - 0.4 * Math.min(1, (i - STORY.priceIncreaseDay) / 21);
    }
    return w;
  }

  // Rough units/day for an item, used to size opening stock and launch stock.
  function expectedDailyUnits(i) {
    const day = addDays(startDay, i);
    const doy = dayOfYear(day);
    const weights = items.map((it) => itemWeight(it, i, doy));
    const total = weights.reduce((a, b) => a + b, 0);
    const orders = BASE_ORDERS_PER_DAY * (1 + 0.55 * (Math.min(i / (YEAR - 1), 2)));
    const lines = orders * 1.52 * 1.1;
    const est = Object.fromEntries(items.map((it, k) => [it.sku, (lines * weights[k]) / total]));
    // New customers add the hero serum on top of their basket (see the order loop).
    est[STORY.heroSku] += orders * 0.85 * (0.45 + 0.15 * (Math.min(i / (YEAR - 1), 2)));
    return est;
  }

  function avgRecentUnits(it, i, fallback, days = 28) {
    const from = Math.max(0, i - days);
    const span = it.sold.slice(from, i);
    if (span.length < 7) return fallback;
    return span.reduce((a, b) => a + b, 0) / span.length;
  }

  // Planning pace: the faster of the last 4 weeks and the last week, so rising
  // seasonal demand gets reordered in time.
  function demandEstimate(it, i, fallback) {
    return Math.max(avgRecentUnits(it, i, fallback, 28), avgRecentUnits(it, i, fallback, 7));
  }

  const opening = expectedDailyUnits(0);
  for (const it of items) if (it.launchDay === null) it.stock = Math.round(opening[it.sku] * 45);

  // ------------------------------------------------------------ simulation
  const customers = [];
  const orders = [];
  const orderLines = [];
  const refundLines = [];
  const inventory = [];
  let orderNumber = ID.firstOrderNumber;

  for (let i = 0; i < days; i += 1) {
    const day = addDays(startDay, i);
    const doy = dayOfYear(day);
    const t = Math.min(i / (YEAR - 1), 2);
    const cal = calendar(day);

    // Start of day: deliveries, then storyline events.
    for (const it of items) {
      if (it.po && it.po.arrive === i) {
        it.stock += it.po.qty;
        it.po = null;
      }
      if (it.holidayPo && it.holidayPo.arrive === i) {
        it.stock += it.holidayPo.qty;
        it.holidayPo = null;
      }
    }
    // Like any real brand, stock up ahead of BFCM: ordered 24 days before
    // Thanksgiving, landing 12 days before it, sized for the rush.
    if (day === addDays(thanksgiving(parseDay(day).y), -24)) {
      for (const it of items) {
        if (it.launchDay !== null && i < it.launchDay) continue;
        it.holidayPo = { arrive: i + 12, qty: Math.round(demandEstimate(it, i, 1) * 40) };
      }
    }
    const cleanser = bySku[STORY.cleanserSku];
    if (i === STORY.cleanserSupplierDelayDay) {
      // Leave just enough stock for the demand expected over the next N days,
      // so it runs out on about the same day whatever the season.
      cleanser.po = null;
      const modelled = (from, to) => {
        let sum = 0;
        for (let k = from; k < to; k += 1) {
          const d = addDays(startDay, k);
          sum += expectedDailyUnits(k)[cleanser.sku] * WEEKDAY_FACTOR[weekday(d)] * calendar(d).factor;
        }
        return sum;
      };
      // Correct the model by how actual sales compared with it over the last 4 weeks.
      const actual28 = cleanser.sold.slice(i - 28, i).reduce((a, b) => a + b, 0);
      const bias = actual28 / modelled(i - 28, i);
      cleanser.stock = Math.round(modelled(i, i + STORY.cleanserCoverAtDelay) * bias);
    }
    if (i === STORY.priceIncreaseDay) {
      const nc = bySku[STORY.nightCreamSku];
      nc.priceCents = cents(nc.priceIncreaseTo);
      nc.variant.price = nc.priceIncreaseTo;
    }
    if (i === STORY.bundleLaunchDay) {
      const exp = expectedDailyUnits(i);
      for (const it of items) if (it.bundle) it.stock = Math.round(exp[it.sku] * 60);
    }

    const weights = items.map((it) => itemWeight(it, i, doy));
    for (const it of items) it.sold[i] = 0;

    const lambda = BASE_ORDERS_PER_DAY * (1 + 0.55 * t) * WEEKDAY_FACTOR[weekday(day)] * cal.factor;
    const orderCount = rng.poisson(lambda);

    // Order times for the day, in time order.
    const times = [];
    for (let k = 0; k < orderCount; k += 1) {
      const hour = rng.weighted(HOUR_WEIGHTS.map((weight, item) => ({ item, weight })));
      times.push(hour * 3600 + rng.int(0, 3599));
    }
    times.sort((a, b) => a - b);

    for (const secs of times) {
      const createdAt = localToUtcIso(day, Math.floor(secs / 3600), Math.floor((secs % 3600) / 60), secs % 60, tz);

      // Customer: returning share grows as the customer base grows.
      const pReturning = Math.min(0.42, 0.12 + 0.3 * Math.min(1, customers.length / 3000));
      let customer;
      const returning = customers.length > 0 && rng.chance(pReturning);
      if (returning) {
        customer = rng.pick(customers);
      } else {
        const first = rng.pick(FIRST_NAMES);
        const last = rng.pick(LAST_NAMES);
        const id = ID.customer + customers.length + 1;
        customer = {
          id,
          first_name: first,
          last_name: last,
          email: `${first}.${last}.${id - ID.customer}@example.com`.toLowerCase(),
          created_at: createdAt,
        };
        customers.push(customer);
      }

      // Basket. New customers are pulled in by the vitamin C serum.
      const chosen = [];
      const hero = bySku[STORY.heroSku];
      if (!returning && hero.stock > 0 && rng.chance(0.45 + 0.15 * t)) chosen.push(hero);
      const size = Math.max(chosen.length, rng.weighted(BASKET_SIZE));
      while (chosen.length < size) {
        const pick = rng.weighted(
          items.map((it, k) => ({
            item: it,
            weight: it.stock > 0 && !chosen.includes(it) ? weights[k] : 0,
          })),
        );
        if (!pick) break;
        chosen.push(pick);
      }
      if (chosen.length === 0) continue;

      // Discount code.
      let code = null;
      let pct = 0;
      if (cal.bfcm && rng.chance(0.85)) [code, pct] = ['BFCM25', 0.25];
      else if (cal.gifting && rng.chance(0.2)) [code, pct] = ['HOLIDAY15', 0.15];
      else if (!returning && rng.chance(0.35)) [code, pct] = ['WELCOME10', 0.1];
      else if (returning && rng.chance(0.08)) [code, pct] = ['LOYAL15', 0.15];

      const orderId = ID.order + orders.length + 1;
      let subtotal = 0;
      let discount = 0;
      for (const it of chosen) {
        const qty = Math.min(it.stock, rng.chance(0.1) ? 2 : 1);
        if (qty <= 0) continue;
        it.stock -= qty;
        it.sold[i] += qty;
        const gross = it.priceCents * qty;
        const disc = Math.round(gross * pct);
        subtotal += gross;
        discount += disc;
        const line = {
          id: ID.line + orderLines.length + 1,
          order_id: orderId,
          product_id: it.product.id,
          variant_id: it.variant.id,
          sku: it.sku,
          quantity: qty,
          unit_price: it.priceCents / 100,
          unit_cost: it.costCents / 100,
          discount_amount: disc / 100,
          _day: day,
          _gross: gross,
          _disc: disc,
          _cost: it.costCents * qty,
        };
        orderLines.push(line);

        // A few lines come back 5-25 days later (only if that day is inside the window).
        // Every random draw happens before the window check, and the refund ID comes
        // from the line ID, so a later end date never changes the earlier history.
        if (rng.chance(cal.bfcm ? 0.05 : 0.03)) {
          const after = rng.int(5, 25);
          const [rh, rm, rs] = [rng.int(9, 17), rng.int(0, 59), rng.int(0, 59)];
          if (i + after < days) {
            const refundDay = addDays(day, after);
            refundLines.push({
              id: ID.refund + (line.id - ID.line),
              order_id: orderId,
              order_line_id: line.id,
              created_at: localToUtcIso(refundDay, rh, rm, rs, tz),
              quantity: qty,
              amount: (gross - disc) / 100,
              _day: refundDay,
              _amount: gross - disc,
              _sku: it.sku,
            });
          }
        }
      }
      if (subtotal === 0) continue;

      const afterDiscount = subtotal - discount;
      const shipping = afterDiscount >= 5000 ? 0 : 595;
      orders.push({
        id: orderId,
        order_number: orderNumber,
        customer_id: customer.id,
        created_at: createdAt,
        currency: STORE.currency,
        subtotal_price: subtotal / 100,
        total_discounts: discount / 100,
        total_shipping: shipping / 100,
        total_tax: 0,
        total_price: (afterDiscount + shipping) / 100,
        discount_code: code,
        financial_status: 'paid',
        cancelled_at: null,
        _day: day,
        _customer: customer.id,
      });
      orderNumber += 1;
    }

    // End of day: reorder when stock runs low, then snapshot.
    const expected = i < 7 ? expectedDailyUnits(i) : null;
    for (const it of items) {
      if (it.launchDay !== null && i < it.launchDay) continue;
      const pace = demandEstimate(it, i + 1, expected ? expected[it.sku] : 1);
      if (!it.po && it.stock < pace * 24) {
        let arrive = i + 12;
        let qty = Math.max(40, Math.round(pace * 60));
        const delayed =
          it.sku === STORY.cleanserSku && i >= STORY.cleanserSupplierDelayDay && i < STORY.cleanserRestockDay;
        if (delayed) {
          // The delayed shipment is sized on normal demand, not on the stockout's zero-sales days.
          arrive = STORY.cleanserRestockDay;
          qty = Math.round(expectedDailyUnits(i)[it.sku] * 60);
        }
        it.po = { arrive, qty };
      }
      inventory.push({ snapshot_date: day, variant_id: it.variant.id, available: it.stock, _sku: it.sku });
    }
  }

  const storeSettings = {
    id: 1,
    shop_name: STORE.shopName,
    timezone: tz,
    currency: STORE.currency,
    data_through: endDay,
  };

  return {
    meta: { seed, timezone: tz, startDay, endDay, days, story: STORY },
    storeSettings,
    products,
    variants,
    customers,
    orders,
    orderLines,
    refundLines,
    inventory,
  };
}

module.exports = { generate, STORY, DEMO_START, YEAR, DEFAULT_SEED };
