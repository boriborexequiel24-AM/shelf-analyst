#!/usr/bin/env node
// Usage: npm run generate -- [--seed 1207] [--end 2026-12-06] [--out data/generated]

const fs = require('node:fs');
const path = require('node:path');
const { generate } = require('./generate');
const { computeGroundTruth } = require('./truth');
const { datasetToSql } = require('./sql');

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : undefined;
}

const seed = arg('seed') ? Number(arg('seed')) : undefined;
const endDate = arg('end');
if (endDate && !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
  console.error('--end must be YYYY-MM-DD');
  process.exit(1);
}
const outDir = path.resolve(arg('out') ?? path.join(__dirname, '..', 'data', 'generated'));

const ds = generate({ seed, endDate });
const truth = computeGroundTruth(ds);

fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'seed.sql'), datasetToSql(ds));
fs.writeFileSync(path.join(outDir, 'ground-truth.json'), JSON.stringify(truth, null, 2));

const s = truth.storylines;
console.log(`Halden Skin, ${ds.meta.startDay} to ${ds.meta.endDay} (seed ${ds.meta.seed})`);
console.log(`  ${ds.orders.length} orders, ${ds.orderLines.length} lines, ${ds.customers.length} customers, ${ds.refundLines.length} refunds`);
console.log(`  net sales $${truth.totals.net_sales.toLocaleString()}, AOV $${truth.totals.aov}, margin ${truth.totals.gross_margin_pct}%`);
console.log(`  hero serum in ${s.heroSerum.firstOrderSharePct}% of first orders`);
console.log(`  night cream ${s.nightCreamPriceIncrease.changePct}% units/day after price increase on ${s.nightCreamPriceIncrease.increaseDay}`);
console.log(`  cleanser out of stock ${s.cleanserStockout.days} days (${s.cleanserStockout.firstDay} to ${s.cleanserStockout.lastDay})`);
console.log(`  AOV $${s.bundleLaunch.aovBefore} -> $${s.bundleLaunch.aovAfter} after bundle launch on ${s.bundleLaunch.launchDay}`);
if (s.bfcm) console.log(`  BFCM margin ${s.bfcm.summary.gross_margin_pct}% vs ${s.bfcm.beforeSummary.gross_margin_pct}% the 4 weeks before`);
console.log(`Wrote ${path.relative(process.cwd(), outDir)}/seed.sql and ground-truth.json`);
