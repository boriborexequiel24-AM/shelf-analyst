// Demo top-up: staging future days and releasing them must give exactly the same
// store data as generating straight to that end date.

const fs = require('node:fs');
const path = require('node:path');
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const { createTestDb, TEST_END_DATE } = require('./helpers/db');
const { generate } = require('../generator/generate');
const { datasetToSql, TABLES } = require('../generator/sql');
const { splitAt } = require('../generator/stage');

const CUT = '2026-11-20';
const MIGRATIONS_DIR = path.join(__dirname, '..', 'supabase', 'migrations');

let direct; // generated straight to TEST_END_DATE
let staged; // history to CUT, the rest staged
let split;

async function emptyDb() {
  const { PGlite } = await import('@electric-sql/pglite');
  const db = new PGlite();
  for (const f of fs.readdirSync(MIGRATIONS_DIR).filter((x) => x.endsWith('.sql')).sort()) {
    await db.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, f), 'utf8'));
  }
  await db.exec('set search_path = shelf');
  return db;
}

async function stage(db, entries) {
  for (const e of entries) {
    await db.query('insert into demo_days (day, payload) values ($1, $2)', [e.day, JSON.stringify(e.payload)]);
  }
}

const release = async (db, through) =>
  (await db.query(`select demo_release_days(${through ? '$1::date' : ''}) as r`, through ? [through] : [])).rows[0].r;

/** One fingerprint per table: row count and an md5 of every row in key order. */
async function fingerprint(db) {
  const out = {};
  for (const [table] of TABLES) {
    const key = table === 'inventory_snapshots' ? 'snapshot_date, variant_id' : 'id';
    const cols = table === 'store_settings' ? 'id, shop_name, timezone, currency, data_through' : 't.*';
    const { rows } = await db.query(
      `select count(*)::int as n, md5(coalesce(string_agg(r::text, '|' order by ${key}), '')) as h
       from (select ${cols} from ${table} t) r`,
    );
    out[table] = rows[0];
  }
  return out;
}

before(async () => {
  direct = await createTestDb();
  split = splitAt(generate({ endDate: TEST_END_DATE }), CUT);
  staged = await emptyDb();
  await staged.exec(datasetToSql(split.history));
  await stage(staged, split.staged);
});
after(async () => {
  await direct.db.close();
  await staged.close();
});

describe('splitAt', () => {
  test('stages one entry per day after the cut-off, in order', () => {
    assert.equal(split.staged.length, 16);
    assert.equal(split.staged[0].day, '2026-11-21');
    assert.equal(split.staged.at(-1).day, TEST_END_DATE);
    assert.equal(split.history.storeSettings.data_through, CUT);
  });

  test('every row lands on exactly one side, BFCM orders in the staged days', () => {
    const ds = direct.ds;
    const count = (key, table) =>
      split.history[key].length + split.staged.reduce((n, e) => n + (e.payload[table]?.length ?? 0), 0);
    assert.equal(count('orders', 'orders'), ds.orders.length);
    assert.equal(count('orderLines', 'order_lines'), ds.orderLines.length);
    assert.equal(count('refundLines', 'refund_lines'), ds.refundLines.length);
    assert.equal(count('customers', 'customers'), ds.customers.length);
    assert.equal(count('inventory', 'inventory_snapshots'), ds.inventory.length);
    const bfcm = split.staged.find((e) => e.day === '2026-11-27').payload;
    assert.ok(bfcm.orders.length > 100);
    assert.ok(bfcm.inventory_snapshots.length > 0);
    assert.ok(!('_day' in bfcm.orders[0]), 'only real columns are staged');
  });
});

describe('demo_release_days', () => {
  test('releases up to the given day, in order, and moves data_through', async () => {
    const r = await release(staged, '2026-11-25');
    assert.equal(r.released, 5);
    assert.equal(r.from, '2026-11-21');
    assert.equal(r.to, '2026-11-25');
    assert.equal(r.data_through, '2026-11-25');
    assert.equal(r.days_left, 11);
    assert.equal(r.last_staged, TEST_END_DATE);
  });

  test('a second run for the same day releases nothing', async () => {
    const r = await release(staged, '2026-11-25');
    assert.equal(r.released, 0);
    assert.equal(r.data_through, '2026-11-25');
  });

  test('by default it catches up to yesterday, and the result matches generating straight to that day', async () => {
    const r = await release(staged); // today is after TEST_END_DATE, so every staged day is due
    assert.equal(r.released, 11);
    assert.equal(r.data_through, TEST_END_DATE);
    assert.equal(r.days_left, 0);
    assert.equal(r.last_staged, null);
    assert.deepEqual(await fingerprint(staged), await fingerprint(direct.db));
  });

  test('the metric functions agree after the release', async () => {
    const q = 'select * from period_summary($1::date, $2::date)';
    const a = (await staged.query(q, ['2026-11-01', TEST_END_DATE])).rows[0];
    const b = (await direct.db.query(q, ['2026-11-01', TEST_END_DATE])).rows[0];
    assert.deepEqual(a, b);
  });

  test('refuses a staged day that does not follow data_through', async () => {
    const db = await emptyDb();
    try {
      await db.exec(datasetToSql(split.history));
      await stage(db, split.staged.slice(2)); // Nov 21 and 22 missing
      await assert.rejects(release(db, '2026-11-30'), /do not continue from 2026-11-20/);
    } finally {
      await db.close();
    }
  });

  test('only runs on the Halden Skin demo store', async () => {
    const db = await emptyDb();
    try {
      await db.exec("insert into store_settings (id, shop_name, data_through) values (1, 'Real Store', '2026-11-20')");
      await assert.rejects(release(db, '2026-11-30'), /only runs on the Halden Skin demo store/);
    } finally {
      await db.close();
    }
  });

  test('reset_demo_data clears the staged days too', async () => {
    const db = await emptyDb();
    try {
      await db.exec(datasetToSql(split.history));
      await stage(db, split.staged.slice(0, 3));
      await db.exec('select reset_demo_data()');
      assert.equal((await db.query('select count(*)::int as n from demo_days')).rows[0].n, 0);
    } finally {
      await db.close();
    }
  });
});
