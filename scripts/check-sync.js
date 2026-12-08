#!/usr/bin/env node
// Proof for the Shopify sync: Shopify's own sales totals (ShopifyQL, the numbers
// behind Analytics > Reports) next to what the synced data gives through the
// same metric functions the reports use.
//
// Needs in .env: SHOPIFY_SHOP, SHOPIFY_CLIENT_ID, SHOPIFY_CLIENT_SECRET (app with read_reports),
// SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SHOPIFY_SYNC_SCHEMA.
//
// Usage: npm run check-sync [-- --from 2026-11-23 --to 2026-12-06]

const fs = require('node:fs');
const path = require('node:path');
const { shopifyClient } = require('./lib/shopify-api');
const { addDays } = require('../generator/dates');

const envFile = path.join(__dirname, '..', '.env');
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

const arg = (name) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : undefined;
};

const METRICS = ['orders', 'gross_sales', 'discounts', 'returns', 'net_sales'];

async function supabase(fn, body) {
  const url = process.env.SUPABASE_URL.replace(/\/+$/, '');
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const schema = process.env.SHOPIFY_SYNC_SCHEMA || 'shelf';
  const headers = { apikey: key, 'Content-Type': 'application/json', 'Content-Profile': schema, 'Accept-Profile': schema };
  if (key.startsWith('eyJ')) headers.Authorization = `Bearer ${key}`;
  const res = await fetch(`${url}/rest/v1/rpc/${fn}`, { method: 'POST', headers, body: JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${fn} failed (${res.status}): ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

/** ShopifyQL rows come back as objects or as arrays in column order. */
function firstRow(tableData) {
  const row = tableData?.rows?.[0];
  if (!row) return {};
  if (!Array.isArray(row)) return row;
  return Object.fromEntries(tableData.columns.map((c, i) => [c.name, row[i]]));
}

async function main() {
  const schema = process.env.SHOPIFY_SYNC_SCHEMA || 'shelf';
  if (schema === 'shelf' && !process.argv.includes('--client')) {
    throw new Error('SHOPIFY_SYNC_SCHEMA is shelf (the demo). Set it to shelf_dev, or pass --client on a client deployment.');
  }
  const clock = await supabase('store_clock', {});
  if (!clock.data_through) throw new Error(`Nothing synced into ${schema} yet: run the Shopify sync first.`);
  const to = arg('to') || clock.data_through;
  const from = arg('from') || addDays(to, -29);

  const shopify = shopifyClient(process.env);
  const query = `FROM sales SHOW ${METRICS.join(', ')} SINCE ${from} UNTIL ${to}`;
  let theirs = null;
  try {
    const data = await shopify.graphql(`query q($query: String!) {
      shopifyqlQuery(query: $query) { tableData { columns { name dataType } rows } parseErrors }
    }`, { query }, 'ShopifyQL');
    const r = data.shopifyqlQuery;
    if (r.parseErrors?.length) throw new Error(`ShopifyQL: ${JSON.stringify(r.parseErrors)}`);
    theirs = firstRow(r.tableData);
  } catch (err) {
    console.log(`Couldn't read Shopify's totals: ${err.message}`);
    console.log('Compare by hand with Analytics > Reports > Total sales over time for the same dates.');
  }

  const [ours] = await supabase('period_summary', { p_start: from, p_end: to });
  console.log(`\n${clock.shop_name}, ${from} to ${to} (store days, ${clock.timezone}), schema ${schema}\n`);
  console.log('metric'.padEnd(14) + 'Shopify'.padStart(14) + 'synced'.padStart(14));
  let same = true;
  for (const m of METRICS) {
    const a = theirs ? Math.abs(Number(theirs[m] ?? NaN)) : NaN; // Shopify shows discounts and returns as negatives
    const b = Number(ours[m]);
    const ok = Number.isFinite(a) && Math.abs(a - b) < 0.005;
    if (theirs && !ok) same = false;
    console.log(m.padEnd(14) + (Number.isFinite(a) ? a.toFixed(2) : '-').padStart(14) + b.toFixed(2).padStart(14) + (theirs ? (ok ? '  OK' : '  DIFF') : ''));
  }
  if (theirs) console.log(same ? '\nEvery total matches Shopify.' : '\nSome totals differ from Shopify (see DIFF).');
  if (theirs && !same) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
