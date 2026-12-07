#!/usr/bin/env node
// Asks the Slack Q&A assistant a set of revealing questions, the same way the
// n8n workflow does (same instructions, tools and number check), and prints the
// tools it called, the answer and the check. Uses the local test database
// (PGlite) and the real OpenAI API (OPENAI_API_KEY).
//
// Usage: npm run eval-qa -- [--model gpt-5.4-mini] [--effort low] [--only 1,2]

const { createTestDb } = require('../tests/helpers/db');
const qa = require('../n8n/lib/qa');
const { loadEnv } = require('./lib/n8n');

// Each entry is one Slack thread: its questions are asked in order, with memory.
const THREADS = [
  ['How did we do last month?', 'And the month before?'],
  ['What were our 3 best sellers in November, by units?'],
  ['How is the vitamin C serum trending this year?'],
  ['Which products are running low on stock?'],
  ['How did the BFCM25 code do?'],
  ['How is the cream doing this month?'],
  ['Why did night cream sales drop in August compared with July?'],
  ['What was our ROAS on Meta ads last week?'],
  ['Compare this month so far with the same days last month'],
  ['What did new customers buy first last month?'],
];

const PRICES = {
  'gpt-5.4-mini': { input: 0.75, cached: 0.075, output: 4.5 },
  'gpt-5.4-nano': { input: 0.2, cached: 0.02, output: 1.25 },
};

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : undefined;
}

/** One question, the way the workflow runs it: up to QA_MAX_ROUNDS AI calls with tools in between. */
async function ask(env, rows, question, claim, model, effort) {
  let { state, body } = qa.qaRequest(question, claim, model, effort);
  const calls = [];
  for (let round = 1; ; round += 1) {
    const res = await fetch('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const json = await res.json();
    const reply = qa.readQaReply(state, json, qa.QA_MAX_ROUNDS - round);
    if (reply.done) return { final: qa.qaFinal(reply, question, claim.history, PRICES), calls };
    calls.push(...reply.calls);
    const [r] = await rows('select qa_tools($1, 14) as r', [JSON.stringify(reply.calls)]);
    ({ state, body } = qa.qaNextRequest(reply.state, reply.calls, r.r, claim.store.currency, round + 1 >= qa.QA_MAX_ROUNDS));
  }
}

async function main() {
  const env = loadEnv();
  if (!env.OPENAI_API_KEY) throw new Error('OPENAI_API_KEY missing in .env');
  const model = arg('model') || 'gpt-5.4-mini';
  const effort = arg('effort') || 'low';
  const only = arg('only') ? arg('only').split(',').map(Number) : null;
  const { db, rows } = await createTestDb();
  let failures = 0;
  let cost = 0;

  const threads = THREADS.map((t, i) => ({ n: i + 1, questions: t })).filter((t) => !only || only.includes(t.n));
  const outputs = await Promise.all(threads.map(async (t) => {
    const log = [];
    const thread = `${t.n}.0`;
    for (const [i, question] of t.questions.entries()) {
      const [c] = await rows('select qa_claim($1, $2, $3, $4, $5) as c', ['EVAL', thread, `${t.n}.${i + 1}`, 'U1', question]);
      const claim = c.c;
      const started = Date.now();
      const { final, calls } = await ask(env, rows, question, claim, model, effort);
      await rows('select qa_finish($1, $2, $3)', [claim.id, 'answered', final.answer]);
      log.push({ question, final, calls, seconds: (Date.now() - started) / 1000 });
    }
    return { t, log };
  }));

  for (const { t, log } of outputs) {
    for (const { question, final, calls, seconds } of log) {
      const d = final.detail;
      console.log(`\n=== [${t.n}] ${question}  (${seconds.toFixed(0)}s, ${d.rounds} AI calls, $${d.ai_cost_usd})`);
      for (const c of calls) console.log(`  tool ${c.name} ${JSON.stringify(c.arguments)}`);
      if (d.tool_errors.length) console.log(`  tool errors: ${d.tool_errors.join(' | ')}`);
      console.log(`  source: ${d.source}${d.fallback_reason ? ` (${d.fallback_reason}${d.unknown_numbers.length ? `: ${d.unknown_numbers.join(', ')}` : ''})` : ''}`);
      console.log(final.answer.split('\n').map((l) => `  | ${l}`).join('\n'));
      if (d.source !== 'ai') failures += 1;
      cost += d.ai_cost_usd || 0;
    }
  }
  console.log(`\n${failures} answer(s) fell back to the code-written version. Total AI cost $${cost.toFixed(4)}.`);
  await db.close();
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
