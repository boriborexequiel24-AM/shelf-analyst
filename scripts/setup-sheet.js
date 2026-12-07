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
const { SETTINGS } = require('../n8n/lib/settings');

const SHEETS = 'https://sheets.googleapis.com/v4/spreadsheets';
const TITLE = 'Shelf Analyst config (Halden Skin demo)';
const TAB = 'Settings';
const HEADER = ['Setting', 'Value', 'What it means'];
const WIDTHS = [200, 280, 640];

async function main() {
  const env = loadEnv();
  requireEnv(env, ['N8N_BASE_URL', 'N8N_API_KEY', 'N8N_CRED_SHEETS', 'N8N_CRED_GMAIL']);
  const { api } = client(env);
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
      ...SETTINGS.map((s, i) => (s.type === 'onoff' ? dropdown(i + 1, ['on', 'off']) : null)).filter(Boolean),
      ...SETTINGS.map((s, i) => (s.type === 'weekday' ? dropdown(i + 1, ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']) : null)).filter(Boolean),
    ];
    await call('sheets', 'POST', `${SHEETS}/${id}:batchUpdate`, { requests });

    const added = SETTINGS.filter((s) => !existing.has(s.label.toLowerCase())).map((s) => s.label);
    console.log(`Settings tab ready (${rows.length} settings${added.length && existing.size ? `, added: ${added.join(', ')}` : ''}).`);
    console.log(`https://docs.google.com/spreadsheets/d/${id}/edit`);
  });
}

main().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
