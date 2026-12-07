// Small helpers for the n8n API, shared by the setup and build scripts.
// Only ever creates, changes or deletes workflows whose name starts with PREFIX.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = path.join(__dirname, '..', '..');
const PREFIX = 'Shelf Analyst |';

function loadEnv() {
  const file = path.join(ROOT, '.env');
  if (fs.existsSync(file)) process.loadEnvFile(file);
  return process.env;
}

function requireEnv(env, names) {
  const missing = names.filter((n) => !env[n]);
  if (missing.length) throw new Error(`Missing in .env: ${missing.join(', ')} (see .env.example)`);
}

function client(env) {
  const base = env.N8N_BASE_URL.replace(/\/+$/, '');
  async function api(method, route, body) {
    const res = await fetch(`${base}/api/v1${route}`, {
      method,
      headers: { 'X-N8N-API-KEY': env.N8N_API_KEY, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`n8n API ${method} ${route} failed: HTTP ${res.status} ${text.slice(0, 400)}`);
    return text ? JSON.parse(text) : {};
  }
  return { base, api };
}

async function listWorkflows(api) {
  const all = [];
  let cursor;
  do {
    const page = await api('GET', `/workflows?limit=250${cursor ? `&cursor=${cursor}` : ''}`);
    all.push(...page.data);
    cursor = page.nextCursor;
  } while (cursor);
  return all;
}

/**
 * Credentials by type, looked up by the names in .env among the credentials
 * that existing workflows already use. Read only.
 */
async function findCredentials(api, wanted) {
  const found = {};
  const workflows = await listWorkflows(api);
  for (const w of workflows) {
    if (Object.keys(found).length === Object.keys(wanted).length) break;
    const full = await api('GET', `/workflows/${w.id}`);
    for (const n of full.nodes) {
      for (const [type, cred] of Object.entries(n.credentials || {})) {
        if (wanted[type] && cred.name === wanted[type] && !found[type]) found[type] = { id: cred.id, name: cred.name };
      }
    }
  }
  const missing = Object.keys(wanted).filter((t) => !found[t]);
  if (missing.length) {
    throw new Error(`No n8n workflow uses these credentials yet: ${missing.map((t) => `${t} "${wanted[t]}"`).join(', ')}`);
  }
  return found;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Call Google APIs through n8n credentials without the token ever leaving n8n:
 * a temporary workflow with token-guarded webhooks, deleted afterwards.
 *   await withGoogleProxy(env, creds, async (call) => call('sheets', 'GET', url))
 */
async function withGoogleProxy(env, creds, fn) {
  const { base, api } = client(env);
  const token = crypto.randomBytes(24).toString('hex');
  const slug = `shelf-analyst-setup-${crypto.randomBytes(6).toString('hex')}`;
  const services = { sheets: 'googleSheetsOAuth2Api', gmail: 'gmailOAuth2' };
  const nodes = [];
  const connections = {};
  let row = 0;
  for (const [svc, type] of Object.entries(services)) {
    if (!creds[type]) continue;
    for (const kind of ['get', 'json']) {
      const y = 200 + 200 * row++;
      const hook = `${svc} ${kind}`;
      const check = `${svc} ${kind} token ok?`;
      const req = `${svc} ${kind} request`;
      const params = {
        method: '={{ $json.body.method }}',
        url: '={{ $json.body.url }}',
        authentication: 'predefinedCredentialType',
        nodeCredentialType: type,
        options: { response: { response: { fullResponse: true, neverError: true } }, timeout: 120000 },
      };
      if (kind === 'json') Object.assign(params, { sendBody: true, specifyBody: 'json', jsonBody: '={{ JSON.stringify($json.body.body) }}' });
      nodes.push(
        { id: crypto.randomUUID(), name: hook, type: 'n8n-nodes-base.webhook', typeVersion: 2, position: [0, y],
          webhookId: crypto.randomUUID(),
          parameters: { httpMethod: 'POST', path: `${slug}-${svc}-${kind}`, responseMode: 'lastNode', responseData: 'firstEntryJson', options: {} } },
        { id: crypto.randomUUID(), name: check, type: 'n8n-nodes-base.if', typeVersion: 2.2, position: [220, y],
          parameters: { conditions: {
            options: { caseSensitive: true, leftValue: '', typeValidation: 'strict', version: 2 },
            conditions: [{ id: crypto.randomUUID(), leftValue: '={{ $json.body.token }}', rightValue: token,
              operator: { type: 'string', operation: 'equals' } }],
            combinator: 'and' }, options: {} } },
        { id: crypto.randomUUID(), name: req, type: 'n8n-nodes-base.httpRequest', typeVersion: 4.2, position: [440, y],
          credentials: { [type]: creds[type] }, parameters: params },
      );
      connections[hook] = { main: [[{ node: check, type: 'main', index: 0 }]] };
      connections[check] = { main: [[{ node: req, type: 'main', index: 0 }], []] };
    }
  }

  const wf = await api('POST', '/workflows', {
    name: `${PREFIX} Setup (temporary)`, nodes, connections, settings: { executionOrder: 'v1' },
  });
  try {
    await api('POST', `/workflows/${wf.id}/activate`);
    await sleep(2000);
    const call = async (svc, method, url, body) => {
      const kind = body === undefined ? 'get' : 'json';
      const res = await fetch(`${base}/webhook/${slug}-${svc}-${kind}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, method, url, body }),
      });
      const out = await res.json();
      const status = out.statusCode ?? res.status;
      if (status >= 300) throw new Error(`${svc} ${method} ${url} failed (${status}): ${JSON.stringify(out.body ?? out).slice(0, 400)}`);
      return out.body;
    };
    return await fn(call);
  } finally {
    try { await api('POST', `/workflows/${wf.id}/deactivate`); } catch { /* already inactive */ }
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try { await api('DELETE', `/workflows/${wf.id}`); break; } catch { await sleep(1000); }
    }
  }
}

/** Set KEY=value in .env (replacing an existing line). */
function setEnvValue(key, value) {
  const file = path.join(ROOT, '.env');
  let text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const line = `${key}=${value}`;
  if (new RegExp(`^${key}=.*$`, 'm').test(text)) text = text.replace(new RegExp(`^${key}=.*$`, 'm'), line);
  else text = `${text.replace(/\n*$/, '\n')}${line}\n`;
  fs.writeFileSync(file, text);
}

module.exports = { ROOT, PREFIX, loadEnv, requireEnv, client, listWorkflows, findCredentials, withGoogleProxy, setEnvValue, sleep };
