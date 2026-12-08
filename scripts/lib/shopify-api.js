// Shopify Admin GraphQL for local scripts (test orders, the sync check).
// Gets a token with the client credentials grant from SHOPIFY_CLIENT_ID and
// SHOPIFY_CLIENT_SECRET in .env. The token is kept in memory only.

const { SHOPIFY_API_VERSION, readGraphql } = require('../../n8n/lib/shopify');

function shopifyClient(env) {
  const shop = String(env.SHOPIFY_SHOP || '').replace(/^https?:\/\//, '').replace(/\/+$/, '');
  if (!shop || shop.startsWith('your-store')) throw new Error('Set SHOPIFY_SHOP in .env (your-store.myshopify.com).');
  if (!env.SHOPIFY_CLIENT_ID || !env.SHOPIFY_CLIENT_SECRET) throw new Error('Set SHOPIFY_CLIENT_ID and SHOPIFY_CLIENT_SECRET in .env.');
  let token = null;

  async function getToken() {
    const res = await fetch(`https://${shop}/admin/oauth/access_token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ grant_type: 'client_credentials', client_id: env.SHOPIFY_CLIENT_ID, client_secret: env.SHOPIFY_CLIENT_SECRET }),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`Shopify token request failed (${res.status}): ${text.slice(0, 300)}`);
    const body = JSON.parse(text);
    return { token: body.access_token, scope: body.scope };
  }

  /** Runs a query or mutation; returns data, or throws with Shopify's errors. */
  async function graphql(query, variables, what = 'Shopify') {
    if (!token) token = (await getToken()).token;
    const res = await fetch(`https://${shop}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': token },
      body: JSON.stringify(variables ? { query, variables } : { query }),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${what} failed (${res.status}): ${text.slice(0, 300)}`);
    return readGraphql(JSON.parse(text), what);
  }

  return { shop, getToken, graphql };
}

module.exports = { shopifyClient };
