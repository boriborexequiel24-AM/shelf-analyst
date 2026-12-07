// Watchlist alerts: what gets flagged on the planted storyline days, the alert
// lifecycle (sent once, snooze, handled, cleared, retried after a failed post)
// and the Slack messages.

const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const { createTestDb } = require('./helpers/db');
const { parseWatchlist, alertRules, parseSettings } = require('../n8n/lib/settings');
const A = require('../n8n/lib/alerts');

let ctx;
before(async () => {
  ctx = await createTestDb();
});
after(async () => {
  await ctx.db.close();
});

const conditions = async (day, rules = {}) => ctx.rows('select sku, kind, detail from alert_conditions($1::date, $2) order by kind, sku', [day, JSON.stringify(rules)]);
const run = async (day, rules = {}) => (await ctx.rows('select run_alerts($1::date, $2) as r', [day, JSON.stringify(rules)]))[0].r;
const posted = async (r, ok = true) => ctx.rows('select alerts_posted($1) as n', [JSON.stringify(r.to_send.map((a) => (
  { alert_id: a.id, ok, channel: ok ? 'C1' : null, ts: ok ? `ts-${a.id}` : null, error: ok ? null : 'not_in_channel' })))]);
const alertRow = async (sku, kind) => (await ctx.rows('select * from alerts where sku = $1 and kind = $2 order by id desc limit 1', [sku, kind]))[0];
const reset = () => ctx.db.exec('truncate alerts restart identity');
const sent = (r) => r.to_send.map((a) => `${a.kind}:${a.sku}${a.repeat ? ' (again)' : ''}`).sort();

describe('alert_conditions on the storyline days', () => {
  test('Jul 6 2026: the gentle cleanser runs out, the SPF tint is low', async () => {
    const c = await conditions('2026-07-06');
    assert.deepEqual(c.map((r) => `${r.kind}:${r.sku}`), ['low_stock:HS-SPF-TNT', 'out_of_stock:HS-CLN-GEL']);
    const oos = c.find((r) => r.kind === 'out_of_stock').detail;
    assert.equal(oos.available, 0);
    assert.ok(oos.avg_daily_units > 3);
    const low = c.find((r) => r.kind === 'low_stock').detail;
    assert.ok(low.days_of_cover < 14);
    assert.equal(low.threshold_days, 14);
  });

  test('BFCM Friday Nov 27 2026: spikes, each marked as a promotion day', async () => {
    const c = await conditions('2026-11-27');
    assert.ok(c.length >= 1);
    assert.ok(c.every((r) => r.kind === 'spike'));
    assert.ok(c.some((r) => r.sku === 'HS-SER-VTC'));
    for (const r of c) {
      assert.ok(r.detail.promo_discount_rate_pct > 15, `${r.sku} carries the promotion note`);
      assert.ok(r.detail.change_pct >= 50);
      assert.ok(r.detail.usual_units >= 3);
    }
  });

  test('a quiet day flags nothing', async () => {
    assert.deepEqual(await conditions('2026-12-06'), []);
  });

  test('the Watchlist tab: switch a product off, or change its limits', async () => {
    const off = await conditions('2026-07-06', { products: [{ sku: 'HS-CLN-GEL', watch: false }] });
    assert.ok(!off.some((r) => r.sku === 'HS-CLN-GEL'));
    const tighter = await conditions('2026-07-06', { products: [{ sku: 'HS-SPF-TNT', watch: true, low_stock_days: 5 }] });
    assert.ok(!tighter.some((r) => r.sku === 'HS-SPF-TNT'), 'about 12 days of cover is fine with a 5-day limit');
    const looser = await conditions('2026-11-27', { products: [{ sku: 'HS-SER-VTC', watch: true, change_pct: 400 }] });
    assert.ok(!looser.some((r) => r.sku === 'HS-SER-VTC'), 'a +286% day is under a 400% limit');
    const storeWide = await conditions('2026-11-27', { change_pct: 1000 });
    assert.deepEqual(storeWide, []);
  });
});

describe('alert lifecycle (run_alerts)', () => {
  test('each alert is sent once, and clears when the issue is gone', async () => {
    await reset();
    const d5 = await run('2026-07-05');
    assert.ok(sent(d5).includes('low_stock:HS-CLN-GEL'));
    await posted(d5);

    // Same day again (a rerun): nothing new.
    const again = await run('2026-07-05');
    assert.deepEqual(again.to_send, []);
    assert.equal(again.quiet, d5.to_send.length);

    // Jul 6: sold out. The low-stock alert is over; out of stock is new.
    const d6 = await run('2026-07-06');
    assert.deepEqual(sent(d6), ['out_of_stock:HS-CLN-GEL']);
    assert.ok(d6.cleared >= 1);
    assert.equal((await alertRow('HS-CLN-GEL', 'low_stock')).status, 'cleared');
    await posted(d6);

    // Still out of stock on Jul 10: quiet, but the numbers are kept fresh.
    const d10 = await run('2026-07-10');
    assert.ok(!sent(d10).some((s) => s.includes('HS-CLN-GEL')));
    const oos = await alertRow('HS-CLN-GEL', 'out_of_stock');
    assert.equal(oos.status, 'open');
    assert.equal(oos.last_day.toISOString().slice(0, 10), '2026-07-10');

    // Back in stock (the stockout ends Jul 15): cleared.
    await run('2026-07-17');
    assert.equal((await alertRow('HS-CLN-GEL', 'out_of_stock')).status, 'cleared');
    assert.equal((await ctx.rows("select count(*) as n from alerts where status <> 'cleared'"))[0].n, 0);
  });

  test('a post that never reached Slack is retried on the next run', async () => {
    await reset();
    const d6 = await run('2026-07-06');
    await posted(d6, false);
    const row = await alertRow('HS-CLN-GEL', 'out_of_stock');
    assert.equal(row.slack_ts, null);
    assert.equal(row.post_error, 'not_in_channel');

    const d7 = await run('2026-07-07');
    const retry = d7.to_send.find((a) => a.sku === 'HS-CLN-GEL' && a.kind === 'out_of_stock');
    assert.ok(retry, 'posted again');
    assert.equal(retry.repeat, true);
    assert.equal(retry.id, row.id, 'same alert, not a new one');
    await posted(d7);
    assert.equal((await alertRow('HS-CLN-GEL', 'out_of_stock')).post_error, null);
  });

  test('snooze: quiet for 7 days, then back if it is still the case', async () => {
    await reset();
    await posted(await run('2026-07-06'));
    const id = (await alertRow('HS-CLN-GEL', 'out_of_stock')).id;
    const [res] = await ctx.rows("select resolve_alert($1, 'snooze', 'owner (U1)') as r", [id]);
    assert.equal(res.r.changed, true);
    assert.equal(res.r.status, 'snoozed');
    // 7 days from the latest data (Dec 6 in the test data).
    assert.equal(res.r.alert.snoozed_until, '2026-12-13');
    assert.equal(res.r.alert.resolved_by, 'owner (U1)');

    // Replay with a snooze that ends Jul 9: quiet on Jul 8, back on Jul 9.
    await ctx.rows("update alerts set snoozed_until = '2026-07-09' where id = $1", [id]);
    assert.ok(!sent(await run('2026-07-08')).some((s) => s.startsWith('out_of_stock')));
    const d9 = await run('2026-07-09');
    assert.ok(sent(d9).includes('out_of_stock:HS-CLN-GEL (again)'));
    const back = await alertRow('HS-CLN-GEL', 'out_of_stock');
    assert.equal(back.status, 'open');
    assert.equal(back.id, id);
  });

  test('handled: quiet while it lasts; once over, a new occurrence opens fresh', async () => {
    await reset();
    await posted(await run('2026-07-06'));
    const id = (await alertRow('HS-CLN-GEL', 'out_of_stock')).id;
    const [res] = await ctx.rows("select resolve_alert($1, 'handled', 'owner (U1)') as r", [id]);
    assert.equal(res.r.status, 'handled');
    const [twice] = await ctx.rows("select resolve_alert($1, 'handled', 'owner (U1)') as r", [id]);
    assert.equal(twice.r.changed, false);

    assert.ok(!sent(await run('2026-07-12')).some((s) => s.startsWith('out_of_stock')));
    await run('2026-07-17');
    assert.equal((await alertRow('HS-CLN-GEL', 'out_of_stock')).status, 'cleared');
    const [late] = await ctx.rows("select resolve_alert($1, 'snooze', 'owner (U1)') as r", [id]);
    assert.equal(late.r.changed, false);
    assert.equal(late.r.status, 'cleared');

    // The same problem on a later day is a new alert, posted again.
    const replay = await run('2026-07-06');
    const fresh = replay.to_send.find((a) => a.kind === 'out_of_stock');
    assert.ok(fresh);
    assert.notEqual(fresh.id, id);
    assert.equal(fresh.repeat, false);
  });

  test('resolve_alert: an unknown alert or action', async () => {
    const [missing] = await ctx.rows("select resolve_alert(999999, 'snooze', 'x') as r");
    assert.equal(missing.r.status, 'missing');
    await reset();
    await run('2026-07-06');
    await assert.rejects(ctx.rows("select resolve_alert(1, 'delete', 'x')"), /unknown alert action/);
  });

  test('reset_demo_data clears alerts too', async () => {
    assert.match(
      (await ctx.rows("select pg_get_functiondef('shelf.reset_demo_data'::regproc) as d"))[0].d,
      /truncate [^;]*\balerts\b/,
    );
  });
});

describe('Watchlist tab and rules', () => {
  test('blank cells use the Settings tab; bad values warn', () => {
    const w = parseWatchlist([
      ['SKU', 'Product', 'Watch', 'Alert at % change', 'Low stock days'],
      ['HS-A', 'A', 'yes', '', ''],
      ['HS-B', 'B', 'no', '80%', '21'],
      ['HS-C', 'C', 'maybe', 'lots', '0'],
      ['', '', '', '', ''],
    ]);
    assert.deepEqual(w.products, [
      { sku: 'HS-A', watch: true, change_pct: null, low_stock_days: null },
      { sku: 'HS-B', watch: false, change_pct: 80, low_stock_days: 21 },
      { sku: 'HS-C', watch: true, change_pct: null, low_stock_days: null },
    ]);
    assert.equal(w.warnings.length, 3);
    const { settings } = parseSettings([['Alert at % change', '60'], ['Low stock days', '10']]);
    assert.deepEqual(alertRules(settings, w), { change_pct: 60, low_stock_days: 10, products: w.products });
  });
});

describe('Slack messages', () => {
  const store = { name: 'Halden Skin', currency: 'USD' };
  const spike = {
    id: 7, sku: 'HS-SER-VTC', title: 'Vitamin C <Brightening> & Serum', kind: 'spike', first_day: '2026-11-27', last_day: '2026-11-27', repeat: false,
    detail: { day: '2026-11-27', units: 81, usual_units: 21, change_pct: 285.7, net_sales: 2671.2, threshold_pct: 50, promo_discount_rate_pct: 21.6 },
  };

  test('an alert has the numbers, the hints and two buttons carrying its id', () => {
    const m = A.alertMessage(spike, store, '#shelf-alerts');
    assert.equal(m.channel, '#shelf-alerts');
    assert.equal(m.text, 'Sales spike: Vitamin C <Brightening> & Serum');
    const body = m.blocks[0].text.text;
    assert.ok(body.includes('Vitamin C &lt;Brightening&gt; &amp; Serum'), 'escaped for Slack');
    assert.ok(body.includes('Sold 81 ($2,671) on Friday, Nov 27, against a usual 21 for a Friday (+285.7%)'));
    assert.ok(body.includes('promotion day: discounts were 21.6%'));
    assert.ok(m.blocks[1].elements[0].text.startsWith('Halden Skin | alert 7'));
    const buttons = m.blocks[2].elements;
    assert.deepEqual(buttons.map((b) => [b.action_id, b.value, b.text.text]), [
      ['snooze_alert', '7', 'Snooze 7 days'],
      ['handle_alert', '7', 'Mark handled'],
    ]);
  });

  test('stock alerts, price changes and repeats', () => {
    const low = A.alertWords({ id: 1, sku: 'S', title: 'T', kind: 'low_stock', detail: { day: '2026-07-06', available: 21, days_of_cover: 12.2, avg_daily_units: 1.71, threshold_days: 14 } }, store);
    assert.equal(low.lines[0], '21 units left on Monday, Jul 6: about 12.2 days at its recent pace of 1.7 a day.');
    const oos = A.alertWords({ id: 2, sku: 'S', title: 'T', kind: 'out_of_stock', repeat: true, first_day: '2026-07-06', detail: { day: '2026-07-09', available: 0, avg_daily_units: 3.89, stockout_days_28: 4 } }, store);
    assert.ok(oos.lines.includes('Out of stock on 4 of the last 28 days.'));
    assert.equal(oos.lines.at(-1), '_Still the case since Jul 6._');
    const drop = A.alertWords({ id: 3, sku: 'S', title: 'T', kind: 'drop', detail: { day: '2026-08-06', units: 1, usual_units: 6, change_pct: -83.3, net_sales: 46, threshold_pct: 50, price_change: { on: '2026-08-04', from: 38, to: 46 } } }, store);
    assert.ok(drop.lines.includes('The price changed from $38.00 to $46.00 on Aug 4.'));
  });

  test('alertMessages turns run_alerts output into one item per alert', async () => {
    await reset();
    const r = await run('2026-11-27');
    const items = A.alertMessages(r, '#shelf-alerts');
    assert.equal(items.length, r.to_send.length);
    assert.ok(items.every((i) => i.post.blocks[0].text.text.includes('Sales spike')));
    assert.equal(A.runDetail(r, ['w']).to_send, r.to_send.length);
  });

  test('Slack replies: ok, Slack errors and failed requests', () => {
    const msgs = [{ alert_id: 1 }, { alert_id: 2 }, { alert_id: 3 }];
    const r = A.readPostReplies(msgs, [
      { ok: true, channel: 'C1', ts: '1.1' },
      { ok: false, error: 'not_in_channel' },
      { error: { message: 'timeout' } },
    ]);
    assert.deepEqual(r.results[0], { alert_id: 1, ok: true, channel: 'C1', ts: '1.1', error: null });
    assert.equal(r.results[1].error, 'not_in_channel');
    assert.equal(r.results[2].error, 'timeout');
    assert.equal(r.status, 'sent');
    assert.equal(r.posted, 1);
    assert.equal(A.readPostReplies(msgs.slice(1), [{ ok: false, error: 'channel_not_found' }, {}]).status, 'failed');
  });

  test('a button click: read it, then swap the buttons for what happened', () => {
    const post = A.alertMessage(spike, store, '#shelf-alerts');
    const payload = {
      type: 'block_actions',
      user: { id: 'U1', username: 'owner' },
      channel: { id: 'C1' },
      message: { ts: '171.5', text: post.text, blocks: post.blocks },
      actions: [{ action_id: 'snooze_alert', value: '7' }],
    };
    const click = A.readSlackAction(payload);
    assert.deepEqual([click.ok, click.action, click.alert_id, click.by, click.channel, click.ts], [true, 'snooze', 7, 'owner (U1)', 'C1', '171.5']);
    assert.equal(A.readSlackAction({ ...payload, actions: [{ action_id: 'other', value: '7' }] }).ok, false);
    assert.equal(A.readSlackAction({ ...payload, actions: [{ action_id: 'handle_alert', value: '7; drop' }] }).ok, false);

    const update = A.resolvedMessage(click, { changed: true, status: 'snoozed', alert: { snoozed_until: '2026-12-04' } });
    assert.equal(update.channel, 'C1');
    assert.equal(update.ts, '171.5');
    assert.ok(!update.blocks.some((b) => b.type === 'actions'), 'buttons gone');
    assert.equal(update.blocks.at(-1).elements[0].text, ':zzz: Snoozed by <@U1>. Quiet until Friday, Dec 4; if it is still the case then, it comes back.');
    assert.match(A.outcomeLine({ changed: true, status: 'handled', alert: {} }, click), /Marked handled by <@U1>/);
    assert.match(A.outcomeLine({ changed: false, status: 'cleared', alert: {} }, click), /back to normal/);
    assert.match(A.outcomeLine({ changed: false, status: 'missing', alert: null }, click), /no longer exists/);
  });
});
