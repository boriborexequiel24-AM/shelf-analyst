// Spins up an in-process Postgres (PGlite), applies the Supabase migrations and
// loads a generated dataset. Same SQL that runs on Supabase, no server needed.

const fs = require('node:fs');
const path = require('node:path');
const { generate } = require('../../generator/generate');
const { computeGroundTruth } = require('../../generator/truth');
const { datasetToSql } = require('../../generator/sql');

const MIGRATIONS_DIR = path.join(__dirname, '..', '..', 'supabase', 'migrations');

// Fixed end date so test results never depend on when they run.
const TEST_END_DATE = '2026-12-06';

async function createTestDb() {
  const { PGlite } = await import('@electric-sql/pglite');
  const db = new PGlite();
  const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
  for (const f of files) await db.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, f), 'utf8'));
  // Tests call the functions unqualified, like n8n does with Content-Profile: shelf.
  await db.exec('set search_path = shelf');

  const ds = generate({ endDate: TEST_END_DATE });
  await db.exec(datasetToSql(ds));
  const truth = computeGroundTruth(ds);

  /** Run a query and convert numeric strings to numbers. */
  async function rows(sql, params = []) {
    const res = await db.query(sql, params);
    return res.rows.map((r) => {
      const out = {};
      for (const [k, v] of Object.entries(r)) {
        out[k] = typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : v;
      }
      return out;
    });
  }

  return { db, ds, truth, rows };
}

module.exports = { createTestDb, TEST_END_DATE };
