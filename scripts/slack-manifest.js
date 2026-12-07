#!/usr/bin/env node
// Fills in the Slack app manifest (slack/app-manifest.json) with this n8n
// instance's address, ready to paste into api.slack.com/apps > Create New App >
// From a manifest. Writes data/generated/slack-app-manifest.json (not committed).
//
// Usage: npm run slack-manifest

const fs = require('node:fs');
const path = require('node:path');
const { ROOT, loadEnv, requireEnv } = require('./lib/n8n');

const env = loadEnv();
requireEnv(env, ['N8N_BASE_URL']);
const template = fs.readFileSync(path.join(ROOT, 'slack', 'app-manifest.json'), 'utf8');
const filled = template.split('https://YOUR-N8N-DOMAIN').join(env.N8N_BASE_URL.replace(/\/+$/, ''));
const out = path.join(ROOT, 'data', 'generated', 'slack-app-manifest.json');
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, filled);
console.log(`Wrote ${path.relative(ROOT, out)}`);
