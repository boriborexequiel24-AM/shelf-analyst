#!/usr/bin/env node
// Presses "Run now" on a deployed workflow (its webhook, with the webhook secret
// from .env). Handy for demos and after a deploy. Prints only the HTTP status.
//
//   npm run run-now -- pulse   [--day 2026-11-27]          daily pulse for that day (default: yesterday)
//   npm run run-now -- weekly  [--week 2026-11-23]         weekly report for the week starting that Monday
//   npm run run-now -- alerts  [--day 2026-07-06]          watchlist alerts for that day (a past day posts its alerts again)
//   npm run run-now -- health  [--as-of "2026-12-10 09:15"] health check; with --as-of a test run, nothing recorded
//   npm run run-now -- sync                                Shopify sync
//   npm run run-now -- topup                               demo top-up

const { loadEnv, requireEnv } = require('./lib/n8n');
const B = require('./build-workflows');

const TARGETS = {
  pulse: { path: B.PULSE_WEBHOOK, arg: 'day', key: 'day' },
  weekly: { path: B.WEEKLY_WEBHOOK, arg: 'week', key: 'week_start' },
  alerts: { path: B.ALERTS_WEBHOOK, arg: 'day', key: 'day' },
  health: { path: B.HEALTH_WEBHOOK, arg: 'as-of', key: 'as_of' },
  sync: { path: B.SYNC_WEBHOOK },
  topup: { path: B.TOPUP_WEBHOOK },
};

function requestFor(name, argv) {
  const t = TARGETS[name];
  if (!t) throw new Error(`Unknown workflow "${name}". Use one of: ${Object.keys(TARGETS).join(', ')}.`);
  const body = {};
  if (t.arg) {
    const i = argv.indexOf(`--${t.arg}`);
    if (i > -1) body[t.key] = argv[i + 1];
  }
  return { path: t.path, body };
}

async function main() {
  const env = loadEnv();
  requireEnv(env, ['N8N_BASE_URL', 'SHELF_WEBHOOK_SECRET']);
  const { path, body } = requestFor(process.argv[2], process.argv.slice(3));
  const res = await fetch(`${env.N8N_BASE_URL.replace(/\/+$/, '')}/webhook/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-webhook-secret': env.SHELF_WEBHOOK_SECRET },
    body: JSON.stringify(body),
  });
  console.log(`${process.argv[2]}: HTTP ${res.status}${Object.keys(body).length ? ` ${JSON.stringify(body)}` : ''}`);
  if (!res.ok) process.exitCode = 1;
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}

module.exports = { TARGETS, requestFor };
