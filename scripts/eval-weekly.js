#!/usr/bin/env node
// Runs the weekly report prompt on a set of revealing weeks and prints each
// write-up with the number check, so prompt changes can be judged before they
// reach n8n. Uses the local test database (PGlite) and the real OpenAI API
// (OPENAI_API_KEY).
//
// Usage: npm run eval-weekly -- [--model gpt-5.4-mini] [--effort medium] [--weeks 2026-11-30,2026-07-06]

const { createTestDb } = require('../tests/helpers/db');
const weekly = require('../n8n/lib/weekly');
const pulse = require('../n8n/lib/pulse');
const { loadEnv } = require('./lib/n8n');

const WEEKS = {
  '2026-11-30': 'week after BFCM, compared with the BFCM week',
  '2026-11-23': 'BFCM week',
  '2026-07-06': 'gentle cleanser out of stock all week',
  '2026-08-24': 'night cream falling three weeks after its price increase',
  '2026-09-28': 'bundles launched on Saturday',
  '2026-03-09': 'plain week',
};

const PRICES = {
  'gpt-5.4-mini': { input: 0.75, cached: 0.075, output: 4.5 },
  'gpt-5.4-nano': { input: 0.2, cached: 0.02, output: 1.25 },
};

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : undefined;
}

async function main() {
  const env = loadEnv();
  if (!env.OPENAI_API_KEY) throw new Error('OPENAI_API_KEY missing in .env');
  const model = arg('model') || 'gpt-5.4-mini';
  const effort = arg('effort') || 'medium';
  const weeks = arg('weeks') ? arg('weeks').split(',') : Object.keys(WEEKS);
  const { db, rows } = await createTestDb();
  let failures = 0;
  let cost = 0;

  const results = await Promise.all(weeks.map(async (ws) => {
    const [r] = await rows('select weekly_report($1::date, 14) as w', [ws]);
    const facts = weekly.weeklyFacts(r.w, { low_stock_days: 14 });
    const started = Date.now();
    const res = await fetch('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(weekly.weeklyRequest(facts, model, effort)),
    });
    return { ws, facts, res, json: await res.json(), seconds: (Date.now() - started) / 1000 };
  }));

  for (const { ws, facts, res, json, seconds } of results) {
    console.log(`\n=== ${ws} (${WEEKS[ws] || 'custom'}), ${seconds.toFixed(0)}s`);
    if (!res.ok) {
      console.log(`  OpenAI error ${res.status}: ${JSON.stringify(json.error || json).slice(0, 200)}`);
      failures += 1;
      continue;
    }
    const s = weekly.readWeeklySummary(json);
    const check = weekly.checkWeeklyNumbers(s, facts);
    if (!check.ok) failures += 1;
    cost += pulse.aiCostUsd(json.usage, PRICES[model]) || 0;
    if (facts.comparison_note) console.log(`  [note given: ${facts.comparison_note}]`);
    console.log(`  ${s.headline}`);
    console.log('  What happened:');
    for (const h of s.what_happened) console.log(`   - ${h}`);
    console.log('  Why:');
    for (const h of s.why) console.log(`   - ${h}`);
    console.log('  To do:');
    for (const h of s.what_to_do) console.log(`   - ${h}`);
    if (!s.what_to_do.length) console.log('   (nothing)');
    console.log(`  Number check: ${check.ok ? 'ok' : `FAILED, not in data: ${check.unknown.join(', ')}`}`);
  }
  console.log(`\n${weeks.length - failures}/${weeks.length} passed the number check, about $${cost.toFixed(4)} total (${model}, effort ${effort})`);
  await db.close();
}

main().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
