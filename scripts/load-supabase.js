#!/usr/bin/env node
// Loads the Halden Skin demo data into the `shelf` schema of the Supabase project,
// over the REST API with the service key (same way n8n will talk to it).
//
// Needs in .env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
// Needs in Supabase: migrations 001 and 002 run, and `shelf` added to the Data API's exposed schemas.
//
// Usage: npm run load -- [--seed 1207] [--end 2026-12-06]

const fs = require('node:fs');
const path = require('node:path');
const { generate } = require('../generator/generate');
const { computeGroundTruth } = require('../generator/truth');
const { tableRows, TABLES } = require('../generator/sql');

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

async function call(method, route, body) {
  const res = await fetch(`${url}/rest/v1/${route}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) {
    let hint = '';
    if (text.includes('PGRST106') || text.includes('Invalid schema')) {
      hint = '\nAdd `shelf` to Project Settings > Data API > Exposed schemas (keep the existing ones).';
    } else if (text.includes('PGRST202') || text.includes('42P01') || text.includes('does not exist')) {
      hint = '\nRun supabase/migrations/001_core_schema.sql and 002_metric_functions.sql in the SQL Editor first.';
    }
    throw new Error(`${method} ${route} failed (${res.status}): ${text.slice(0, 400)}${hint}`);
  }
  return text ? JSON.parse(text) : null;
}

async function main() {
  const ds = generate({ seed: arg('seed') ? Number(arg('seed')) : undefined, endDate: arg('end') });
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
