// Demo top-up: splits a generated dataset at a cut-off day. Rows up to the cut-off
// are loaded as history; every later day becomes one staged payload that
// shelf.demo_release_days() moves into the live tables when that day is over.
//
// Each row belongs to the store-local day it happened on: orders and their lines
// by order day, refunds by refund day, customers, products and variants by
// created_at, stock by snapshot date.

const { addDays, daysBetween, localDayOf } = require('./dates');
const { tableRows, TABLES } = require('./sql');

function rowDay(table, row, tz) {
  if (table === 'inventory_snapshots') return row.snapshot_date;
  if (row._day) return row._day;
  return localDayOf(row.created_at, tz);
}

/**
 * Returns { history, staged }.
 * history: a dataset like generate()'s, cut at `through` (data_through = through).
 * staged: [{ day, payload: { table: rows } }] for every day after `through`, in order,
 * one entry per day even when nothing happened, rows with only the real columns.
 */
function splitAt(ds, through) {
  const tz = ds.storeSettings.timezone;
  if (through > ds.meta.endDay) throw new Error(`Cut-off ${through} is after the generated end ${ds.meta.endDay}.`);
  if (through < ds.meta.startDay) throw new Error(`Cut-off ${through} is before the history starts.`);

  const history = {
    ...ds,
    meta: { ...ds.meta, endDay: through, days: daysBetween(ds.meta.startDay, through) + 1 },
    storeSettings: { ...ds.storeSettings, data_through: through },
  };
  const staged = [];
  const byDay = new Map();
  for (let d = addDays(through, 1); d <= ds.meta.endDay; d = addDays(d, 1)) {
    const entry = { day: d, payload: {} };
    staged.push(entry);
    byDay.set(d, entry.payload);
  }

  for (const [table, key, columns] of TABLES) {
    if (table === 'store_settings') continue;
    const rows = ds[key];
    const clean = tableRows(ds, key, columns);
    const kept = [];
    rows.forEach((row, i) => {
      const day = rowDay(table, row, tz);
      if (day <= through) {
        kept.push(row);
        return;
      }
      const payload = byDay.get(day);
      (payload[table] ??= []).push(clean[i]);
    });
    history[key] = kept;
  }
  return { history, staged };
}

module.exports = { splitAt, rowDay };
