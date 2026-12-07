#!/usr/bin/env node
// Runs the daily pulse prompt on a set of revealing days and prints each summary
// with the number check, so prompt changes can be judged before they reach n8n.
// Uses the local test database (PGlite) and the real OpenAI API (OPENAI_API_KEY).
//
// Usage: npm run eval-pulse -- [--model gpt-5.4-nano] [--days 2026-12-06,2026-07-08]

const { createTestDb } = require('../tests/helpers/db');
const pulse = require('../n8n/lib/pulse');
const { loadEnv } = require('./lib/n8n');

const DAYS = {
  '2026-12-06': 'ordinary Sunday, compared with a BFCM Sunday',
  '2026-07-08': 'gentle cleanser out of stock',
  '2026-11-27': 'Black Friday',
  '2026-08-25': 'three weeks after the night cream price increase',
  '2026-10-05': 'two days after the bundle launch',
  '2026-03-11': 'plain weekday',
};

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : undefined;
}

async function main() {
  const env = loadEnv();
  if (!env.OPENAI_API_KEY) throw new Error('OPENAI_API_KEY missing in .env');
  const model = arg('model') || 'gpt-5.4-nano';
  const days = arg('days') ? arg('days').split(',') : Object.keys(DAYS);
  const { db, rows } = await createTestDb();
  let failures = 0;
  let cost = 0;

  for (const day of days) {
    const [r] = await rows('select daily_pulse($1::date, 14) as p', [day]);
    const facts = pulse.pulseFacts(r.p, { low_stock_days: 14 });
    const res = await fetch('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(pulse.pulseRequest(facts, model, 'low')),
    });
    const json = await res.json();
    console.log(`\n=== ${day} (${DAYS[day] || 'custom'})`);
    if (!res.ok) {
      console.log(`  OpenAI error ${res.status}: ${JSON.stringify(json.error || json).slice(0, 200)}`);
      failures += 1;
      continue;
    }
    const s = pulse.readAiSummary(json);
    const check = pulse.checkNumbers(s, facts);
    if (!check.ok) failures += 1;
    cost += pulse.aiCostUsd(json.usage, { input: 0.2, cached: 0.02, output: 1.25 }) || 0;
    if (facts.comparison_note) console.log(`  [note given: ${facts.comparison_note}]`);
    if (facts.stock_alerts.length) console.log(`  [stock alerts: ${facts.stock_alerts.map((a) => `${a.product} ${a.status}`).join('; ')}]`);
    console.log(`  ${s.headline}`);
    for (const h of s.highlights) console.log(`   - ${h}`);
    console.log(`  Action: ${s.action ?? '(none)'}`);
    console.log(`  Number check: ${check.ok ? 'ok' : `FAILED, not in data: ${check.unknown.join(', ')}`}`);
  }
  console.log(`\n${days.length - failures}/${days.length} passed the number check, about $${cost.toFixed(4)} (prices for gpt-5.4-nano)`);
  await db.close();
}

main().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
