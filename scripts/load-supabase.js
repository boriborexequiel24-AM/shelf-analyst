#!/usr/bin/env node
// Loads the Halden Skin demo data into the `shelf` schema of the Supabase project,
// over the REST API with the service key (same way n8n will talk to it).
//
// Needs in .env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
// Needs in Supabase: every migration run (007 for the staged days), and `shelf` added to the Data API's exposed schemas.
//
// Demo top-up: also generates --stage-days (default 400) days after --end and puts
// each in shelf.demo_days, which the "Shelf Analyst | Demo top-up" workflow releases
// one night at a time (migration 007). Use --stage-days 0 to load history only.
//
// --stage-only keeps what is loaded and only stages the days after its data_through
// (use it to add the top-up to a running demo, or to refill it when it runs low).
//
// Usage: npm run load -- [--seed 1207] [--end 2026-12-06] [--stage-days 400] [--stage-only]

const fs = require('node:fs');
const path = require('node:path');
const { generate } = require('../generator/generate');
const { computeGroundTruth } = require('../generator/truth');
const { tableRows, TABLES } = require('../generator/sql');
const { splitAt } = require('../generator/stage');
const { addDays, todayIn } = require('../generator/dates');

const envFile = path.join(__dirname, '..', '.env');
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

const url = process.env.SUPABASE_URL?.replace(/\/+$/, '');
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) {
  console.error('Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in .env (see .env.example).');
  process.exit(1);
}

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : undefined;
}

const headers = {
  apikey: key,
  'Content-Type': 'application/json',
  'Content-Profile': 'shelf',
  'Accept-Profile': 'shelf',
  Prefer: 'return=minimal',
};
// Legacy service_role keys are JWTs and go in Authorization too; new sb_secret_ keys don't.
if (key.startsWith('eyJ')) headers.Authorization = `Bearer ${key}`;

async function call(method, route, body, extraHeaders = {}) {
  const res = await fetch(`${url}/rest/v1/${route}`, {
    method,
    headers: { ...headers, ...extraHeaders },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) {
    let hint = '';
    if (text.includes('PGRST106') || text.includes('Invalid schema')) {
      hint = '\nAdd `shelf` to Project Settings > Data API > Exposed schemas (keep the existing ones).';
    } else if (text.includes('PGRST202') || text.includes('42P01') || text.includes('does not exist')) {
      hint = '\nRun every file in supabase/migrations/ in order in the SQL Editor first (007 adds demo_days).';
    }
    throw new Error(`${method} ${route} failed (${res.status}): ${text.slice(0, 400)}${hint}`);
  }
  return text ? JSON.parse(text) : null;
}

/** Puts staged days in demo_days; a day already there is replaced. */
async function stageDays(staged) {
  for (let i = 0; i < staged.length; i += 10) {
    await call('POST', 'demo_days', staged.slice(i, i + 10), { Prefer: 'return=minimal,resolution=merge-duplicates' });
  }
  if (staged.length) console.log(`  demo_days: ${staged.length} days staged (${staged[0].day} to ${staged.at(-1).day})`);
}

/**
 * --stage-only: keep everything that is loaded (alerts, report runs, Q&A history) and
 * only stage the days after the current data_through. The generator is deterministic,
 * so those days continue the loaded history exactly.
 */
async function stageOnly(count, seed) {
  const clock = await call('POST', 'rpc/store_clock', {});
  if (clock?.shop_name !== 'Halden Skin') throw new Error('--stage-only only runs on the Halden Skin demo store.');
  if (!clock.data_through) throw new Error('No data loaded yet: run npm run load without --stage-only first.');
  const full = generate({ seed, endDate: addDays(clock.data_through, count) });
  const { staged } = splitAt(full, clock.data_through);
  console.log(`Staging ${staged.length} days after ${clock.data_through} in ${new URL(url).host} (schema shelf), nothing else changed`);
  await stageDays(staged);
}

async function main() {
  const count = arg('stage-days') === undefined ? 400 : Number(arg('stage-days'));
  if (!Number.isInteger(count) || count < 0) throw new Error('--stage-days must be a whole number, 0 or more.');
  const seed = arg('seed') ? Number(arg('seed')) : undefined;
  if (process.argv.includes('--stage-only')) return stageOnly(count, seed);

  const through = arg('end') ?? addDays(todayIn('America/New_York'), -1);
  const full = generate({ seed, endDate: addDays(through, count) });
  const { history: ds, staged } = splitAt(full, through);
  const truth = computeGroundTruth(ds);
  console.log(`Loading ${ds.storeSettings.shop_name}, ${ds.meta.startDay} to ${ds.meta.endDay} into ${new URL(url).host} (schema shelf)`);

  await call('POST', 'rpc/reset_demo_data', {});
  console.log('  cleared existing demo data');

  for (const [table, dsKey, columns] of TABLES) {
    const rows = tableRows(ds, dsKey, columns);
    for (let i = 0; i < rows.length; i += 1000) {
      await call('POST', table, rows.slice(i, i + 1000));
    }
    console.log(`  ${table}: ${rows.length} rows`);
  }

  // Future days wait in demo_days until the top-up workflow releases them.
  await stageDays(staged);

  // Check the hosted functions agree with the generator, same as the local tests.
  const [summary] = await call('POST', 'rpc/period_summary', { p_start: truth.window.from, p_end: truth.window.to });
  const ok = Number(summary.net_sales) === truth.totals.net_sales && summary.orders === truth.totals.orders;
  console.log(
    `  check: ${summary.orders} orders, $${summary.net_sales} net sales ` +
      `(expected ${truth.totals.orders} and $${truth.totals.net_sales}) ${ok ? 'OK' : 'MISMATCH'}`,
  );
  if (!ok) process.exitCode = 1;
}

// exitCode instead of process.exit(): exiting while fetch sockets close crashes Node on Windows.
main().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
