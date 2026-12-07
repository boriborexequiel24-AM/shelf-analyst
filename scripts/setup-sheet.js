#!/usr/bin/env node
// Creates the config Google Sheet once, in the Google account behind the n8n
// Sheets credential, and saves its ID to .env (CONFIG_SHEET_ID).
//
// Safe to rerun: it never overwrites a value the owner has set. It only adds
// settings that are missing and refreshes the header and the help text.
// All Google calls go through a temporary n8n workflow (scripts/lib/n8n.js).
//
// Usage: npm run setup-sheet

const { loadEnv, requireEnv, client, findCredentials, withGoogleProxy, setEnvValue } = require('./lib/n8n');
const { SETTINGS, WATCHLIST_HEADER } = require('../n8n/lib/settings');

const SHEETS = 'https://sheets.googleapis.com/v4/spreadsheets';
const TITLE = 'Shelf Analyst config (Halden Skin demo)';
const TAB = 'Settings';
const HEADER = ['Setting', 'Value', 'What it means'];
const WIDTHS = [200, 280, 640];
const WATCH_TAB = 'Watchlist';
const WATCH_WIDTHS = [130, 280, 80, 150, 130];

/** Every product in the store (from Supabase), for the Watchlist tab. */
async function storeProducts(env) {
  const key = env.SUPABASE_SERVICE_ROLE_KEY;
  const headers = { apikey: key, 'Accept-Profile': 'shelf' };
  if (key.startsWith('eyJ')) headers.Authorization = `Bearer ${key}`;
  const res = await fetch(`${env.SUPABASE_URL.replace(/\/+$/, '')}/rest/v1/variants?select=sku,products(title)&order=sku`, { headers });
  if (!res.ok) throw new Error(`Supabase variants: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  return (await res.json()).map((v) => ({ sku: v.sku, title: v.products.title }));
}

async function main() {
  const env = loadEnv();
  requireEnv(env, ['N8N_BASE_URL', 'N8N_API_KEY', 'N8N_CRED_SHEETS', 'N8N_CRED_GMAIL', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY']);
  const { api } = client(env);
  const products = await storeProducts(env);
  const creds = await findCredentials(api, { googleSheetsOAuth2Api: env.N8N_CRED_SHEETS, gmailOAuth2: env.N8N_CRED_GMAIL });

  await withGoogleProxy(env, creds, async (call) => {
    // The demo sends reports to the same account that sends them.
    const profile = await call('gmail', 'GET', 'https://gmail.googleapis.com/gmail/v1/users/me/profile');
    const defaults = { recipients: profile.emailAddress };

    let id = env.CONFIG_SHEET_ID;
    let sheet = null;
    if (id) {
      try {
        sheet = await call('sheets', 'GET', `${SHEETS}/${id}?fields=spreadsheetId,properties.title,sheets.properties`);
      } catch (err) {
        console.log(`CONFIG_SHEET_ID ${id} can't be opened (${err.message.slice(0, 80)}), creating a new Sheet.`);
        id = null;
      }
    }
    if (!id) {
      sheet = await call('sheets', 'POST', SHEETS, {
        properties: { title: TITLE },
        sheets: [{ properties: { title: TAB, gridProperties: { frozenRowCount: 1 } } }],
      });
      id = sheet.spreadsheetId;
      setEnvValue('CONFIG_SHEET_ID', id);
      console.log(`Created "${TITLE}"`);
    } else {
      console.log(`Using existing Sheet "${sheet.properties.title}"`);
    }

    let tab = sheet.sheets.find((s) => s.properties.title === TAB);
    if (!tab) {
      const res = await call('sheets', 'POST', `${SHEETS}/${id}:batchUpdate`, {
        requests: [{ addSheet: { properties: { title: TAB, gridProperties: { frozenRowCount: 1 } } } }],
      });
      tab = { properties: res.replies[0].addSheet.properties };
    }
    const tabId = tab.properties.sheetId;

    // Keep the owner's values; add missing settings; refresh labels and help.
    const current = await call('sheets', 'GET', `${SHEETS}/${id}/values/${TAB}!A2:B100`);
    const existing = new Map((current.values || []).map((r) => [String(r[0] || '').toLowerCase(), r[1] ?? '']));
    const rows = SETTINGS.map((s) => {
      const have = existing.get(s.label.toLowerCase());
      const value = have !== undefined && have !== '' ? have : (defaults[s.key] ?? s.default);
      return [s.label, String(value), s.help];
    });
    await call('sheets', 'PUT', `${SHEETS}/${id}/values/${TAB}!A1:C${rows.length + 1}?valueInputOption=RAW`, {
      values: [HEADER, ...rows],
    });

    // Formatting: bold header, widths, wrapped help text, dropdowns.
    const range = (r0, r1, c0, c1) => ({ sheetId: tabId, startRowIndex: r0, endRowIndex: r1, startColumnIndex: c0, endColumnIndex: c1 });
    const dropdown = (rowIndex, values) => ({
      setDataValidation: {
        range: range(rowIndex, rowIndex + 1, 1, 2),
        rule: { condition: { type: 'ONE_OF_LIST', values: values.map((v) => ({ userEnteredValue: v })) }, strict: true, showCustomUi: true },
      },
    });
    const requests = [
      { repeatCell: { range: range(0, 1, 0, 3), cell: { userEnteredFormat: { textFormat: { bold: true }, backgroundColor: { red: 0.93, green: 0.95, blue: 0.94 } } }, fields: 'userEnteredFormat(textFormat,backgroundColor)' } },
      { repeatCell: { range: range(1, rows.length + 1, 2, 3), cell: { userEnteredFormat: { wrapStrategy: 'WRAP', textFormat: { foregroundColor: { red: 0.4, green: 0.43, blue: 0.47 } } } }, fields: 'userEnteredFormat(wrapStrategy,textFormat)' } },
      { repeatCell: { range: range(1, rows.length + 1, 0, 2), cell: { userEnteredFormat: { verticalAlignment: 'TOP' } }, fields: 'userEnteredFormat.verticalAlignment' } },
      ...WIDTHS.map((px, i) => ({ updateDimensionProperties: { range: { sheetId: tabId, dimension: 'COLUMNS', startIndex: i, endIndex: i + 1 }, properties: { pixelSize: px }, fields: 'pixelSize' } })),
      { setDataValidation: { range: range(1, 100, 1, 2) } }, // clear old dropdowns: rows move when settings are added
      ...SETTINGS.map((s, i) => (s.type === 'onoff' ? dropdown(i + 1, ['on', 'off']) : null)).filter(Boolean),
      ...SETTINGS.map((s, i) => (s.type === 'weekday' ? dropdown(i + 1, ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']) : null)).filter(Boolean),
    ];
    await call('sheets', 'POST', `${SHEETS}/${id}:batchUpdate`, { requests });

    const added = SETTINGS.filter((s) => !existing.has(s.label.toLowerCase())).map((s) => s.label);
    console.log(`Settings tab ready (${rows.length} settings${added.length && existing.size ? `, added: ${added.join(', ')}` : ''}).`);

    // Watchlist tab: one row per product. Keep the owner's rows as they are
    // (only the product name is refreshed) and add products that are missing.
    let watchTab = sheet.sheets.find((s) => s.properties.title === WATCH_TAB);
    if (!watchTab) {
      const res = await call('sheets', 'POST', `${SHEETS}/${id}:batchUpdate`, {
        requests: [{ addSheet: { properties: { title: WATCH_TAB, gridProperties: { frozenRowCount: 1 } } } }],
      });
      watchTab = { properties: res.replies[0].addSheet.properties };
    }
    const watchId = watchTab.properties.sheetId;
    const currentWatch = await call('sheets', 'GET', `${SHEETS}/${id}/values/${WATCH_TAB}!A2:E1000`);
    const titles = new Map(products.map((p) => [p.sku, p.title]));
    const watchRows = (currentWatch.values || [])
      .filter((r) => String(r[0] || '').trim())
      .map((r) => {
        const sku = String(r[0]).trim();
        return [sku, titles.get(sku) || r[1] || '', r[2] || 'yes', r[3] ?? '', r[4] ?? ''];
      });
    const listed = new Set(watchRows.map((r) => r[0]));
    const newRows = products.filter((p) => !listed.has(p.sku)).map((p) => [p.sku, p.title, 'yes', '', '']);
    const allWatch = [...watchRows, ...newRows];
    await call('sheets', 'PUT', `${SHEETS}/${id}/values/${WATCH_TAB}!A1:E${allWatch.length + 1}?valueInputOption=RAW`, {
      values: [WATCHLIST_HEADER, ...allWatch],
    });
    const wRange = (r0, r1, c0, c1) => ({ sheetId: watchId, startRowIndex: r0, endRowIndex: r1, startColumnIndex: c0, endColumnIndex: c1 });
    await call('sheets', 'POST', `${SHEETS}/${id}:batchUpdate`, { requests: [
      { repeatCell: { range: wRange(0, 1, 0, 5), cell: { userEnteredFormat: { textFormat: { bold: true }, backgroundColor: { red: 0.93, green: 0.95, blue: 0.94 } } }, fields: 'userEnteredFormat(textFormat,backgroundColor)' } },
      ...WATCH_WIDTHS.map((px, i) => ({ updateDimensionProperties: { range: { sheetId: watchId, dimension: 'COLUMNS', startIndex: i, endIndex: i + 1 }, properties: { pixelSize: px }, fields: 'pixelSize' } })),
      { setDataValidation: { range: wRange(1, allWatch.length + 1, 2, 3),
        rule: { condition: { type: 'ONE_OF_LIST', values: [{ userEnteredValue: 'yes' }, { userEnteredValue: 'no' }] }, strict: true, showCustomUi: true } } },
      { updateCells: { range: wRange(0, 1, 3, 5), fields: 'note', rows: [{ values: [
        { note: 'Optional. Leave blank to use "Alert at % change" from the Settings tab.' },
        { note: 'Optional. Leave blank to use "Low stock days" from the Settings tab.' },
      ] }] } },
    ] });
    console.log(`Watchlist tab ready (${allWatch.length} products${newRows.length && watchRows.length ? `, added: ${newRows.map((r) => r[0]).join(', ')}` : ''}).`);
    console.log(`https://docs.google.com/spreadsheets/d/${id}/edit`);
  });
}

main().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
