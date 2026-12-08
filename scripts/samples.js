#!/usr/bin/env node
// Writes the sample emails in docs/samples/ for the README: a daily pulse and a
// weekly report from the Halden Skin demo data, written up by the real OpenAI API
// (OPENAI_API_KEY, about $0.02) and checked the same way n8n checks them. If a
// write-up fails the number check, the code-written fallback is used, as in n8n.
//
// Usage: npm run samples -- [--day 2026-11-27] [--week 2026-11-23]

const fs = require('node:fs');
const path = require('node:path');
const { createTestDb } = require('../tests/helpers/db');
const pulse = require('../n8n/lib/pulse');
const weekly = require('../n8n/lib/weekly');
const { parseSettings } = require('../n8n/lib/settings');
const { loadEnv, ROOT } = require('./lib/n8n');

const OUT = path.join(ROOT, 'docs', 'samples');

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : fallback;
}

const addDays = (iso, n) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

async function ask(env, body) {
  const res = await fetch('https://api.openai.com/v1/responses', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`OpenAI error ${res.status}: ${JSON.stringify(json.error || json).slice(0, 200)}`);
  return json;
}

function save(name, email) {
  fs.mkdirSync(OUT, { recursive: true });
  const file = path.join(OUT, `${name}.html`);
  fs.writeFileSync(file, email.html);
  console.log(`Wrote ${path.relative(ROOT, file)}  (subject: ${email.subject})`);
}

async function main() {
  const env = loadEnv();
  if (!env.OPENAI_API_KEY) throw new Error('OPENAI_API_KEY missing in .env');
  const day = arg('day', '2026-11-27');
  const week = arg('week', '2026-11-23');
  const { settings } = parseSettings([]);
  const { db, rows } = await createTestDb();

  // Daily pulse, as it would go out the morning after `day`.
  const [p] = await rows('select daily_pulse($1::date, $2) as d', [day, settings.low_stock_days]);
  const pFacts = pulse.pulseFacts(p.d, settings);
  const pReply = await ask(env, pulse.pulseRequest(pFacts, settings.model_daily, 'low'));
  let pSummary = pulse.readAiSummary(pReply);
  const pCheck = pulse.checkNumbers(pSummary, pFacts);
  if (!pCheck.ok) {
    console.log(`Pulse: AI write-up failed the number check (${pCheck.unknown.join(', ')}), using the fallback.`);
    pSummary = pulse.fallbackSummary(pFacts);
  }
  save('daily-pulse', pulse.renderPulseEmail(pFacts, pSummary, { source: pCheck.ok ? 'ai' : 'fallback', data_through: day, demo: true }));

  // Weekly report for the week starting `week`, as it would go out the Monday after.
  const [w] = await rows('select weekly_report($1::date, $2) as w', [week, settings.low_stock_days]);
  const wFacts = weekly.weeklyFacts(w.w, settings);
  const wReply = await ask(env, weekly.weeklyRequest(wFacts, settings.model_weekly, 'medium'));
  let wSummary = weekly.readWeeklySummary(wReply);
  const wCheck = weekly.checkWeeklyNumbers(wSummary, wFacts);
  if (!wCheck.ok) {
    console.log(`Weekly: AI write-up failed the number check (${wCheck.unknown.join(', ')}), using the fallback.`);
    wSummary = weekly.weeklyFallback(wFacts);
  }
  save('weekly-report', weekly.renderWeeklyEmail(w.w, wFacts, wSummary, { source: wCheck.ok ? 'ai' : 'fallback', data_through: addDays(week, 6), demo: true }));

  const prices = { 'gpt-5.4-mini': { input: 0.75, cached: 0.075, output: 4.5 }, 'gpt-5.4-nano': { input: 0.2, cached: 0.02, output: 1.25 } };
  const cost = (pulse.aiCostUsd(pReply.usage, prices[settings.model_daily]) || 0) + (pulse.aiCostUsd(wReply.usage, prices[settings.model_weekly]) || 0);
  console.log(`Number checks: pulse ${pCheck.ok ? 'ok' : 'fallback'}, weekly ${wCheck.ok ? 'ok' : 'fallback'}. AI cost about $${cost.toFixed(4)}.`);
  await db.close();
}

main().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
