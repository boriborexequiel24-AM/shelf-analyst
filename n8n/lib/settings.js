// The owner's settings, kept in the config Google Sheet (Settings tab).
// Used by scripts/setup-sheet.js (to create the rows) and pasted into the
// workflows (to read them), so both agree on names, defaults and validation.
// A bad value never stops a report: the default is used and a warning is kept.

const SETTINGS = [
  { key: 'recipients', label: 'Report recipients', type: 'emails', default: '',
    help: 'Who gets the daily and weekly emails. Separate several addresses with commas.' },
  { key: 'daily_pulse', label: 'Daily pulse', type: 'onoff', default: 'on',
    help: 'on: send the daily pulse every morning. off: stop sending it.' },
  { key: 'daily_pulse_hour', label: 'Daily pulse hour', type: 'hour', default: 7,
    help: 'Hour it goes out, in store time (0 to 23). 7 means some time between 7:00 and 7:59.' },
  { key: 'weekly_report', label: 'Weekly report', type: 'onoff', default: 'on',
    help: 'on: send the weekly report. off: stop sending it.' },
  { key: 'weekly_report_day', label: 'Weekly report day', type: 'weekday', default: 'Monday',
    help: 'Day the weekly report goes out. It covers the 7 days before that day.' },
  { key: 'weekly_report_hour', label: 'Weekly report hour', type: 'hour', default: 8,
    help: 'Hour it goes out, in store time (0 to 23).' },
  { key: 'low_stock_days', label: 'Low stock days', type: 'number', default: 14, min: 1, max: 120,
    help: 'Flag products with fewer days of stock left than this, at their recent pace of sales.' },
  { key: 'model_daily', label: 'AI model, daily', type: 'text', default: 'gpt-5.4-nano',
    help: 'OpenAI model for the daily pulse and alerts (short, frequent, cheap).' },
  { key: 'model_weekly', label: 'AI model, weekly', type: 'text', default: 'gpt-5.4-mini',
    help: 'OpenAI model for the weekly report and Slack questions (longer, more reasoning).' },
];

const WEEKDAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const EMAIL_RE = /^[^@\s,;]+@[^@\s,;]+\.[^@\s,;]+$/;

/** rows: [[label, value, ...], ...] from the Settings tab (header row included or not). */
function parseSettings(rows) {
  const byLabel = new Map();
  for (const r of rows || []) {
    if (r && r[0]) byLabel.set(String(r[0]).trim().toLowerCase(), r[1] === undefined ? '' : String(r[1]).trim());
  }
  const out = {};
  const warnings = [];
  for (const s of SETTINGS) {
    const raw = byLabel.get(s.label.toLowerCase());
    const useDefault = (why) => {
      if (why) warnings.push(`${s.label}: ${why}, using ${JSON.stringify(s.default)}`);
      return s.default;
    };
    let v;
    if (raw === undefined || raw === '') {
      v = s.type === 'emails' ? '' : useDefault(raw === undefined ? 'missing' : null);
    } else {
      v = raw;
    }
    switch (s.type) {
      case 'emails': {
        const list = String(v).split(/[,;\s]+/).map((e) => e.trim().toLowerCase()).filter(Boolean);
        const bad = list.filter((e) => !EMAIL_RE.test(e));
        if (bad.length) warnings.push(`${s.label}: ignored ${bad.join(', ')} (not an email address)`);
        out[s.key] = list.filter((e) => EMAIL_RE.test(e));
        if (!out[s.key].length) warnings.push(`${s.label}: no valid address, nothing can be emailed`);
        break;
      }
      case 'onoff': {
        const t = String(v).toLowerCase();
        out[s.key] = ['on', 'yes', 'true'].includes(t) ? true
          : ['off', 'no', 'false'].includes(t) ? false
            : useDefault(`"${v}" is not on or off`) === 'on';
        break;
      }
      case 'hour': {
        const n = Number(v);
        out[s.key] = Number.isInteger(n) && n >= 0 && n <= 23 ? n : useDefault(`"${v}" is not an hour from 0 to 23`);
        break;
      }
      case 'weekday': {
        const day = WEEKDAY_NAMES.find((d) => d.toLowerCase().startsWith(String(v).toLowerCase().slice(0, 3)));
        out[s.key] = day || useDefault(`"${v}" is not a day of the week`);
        break;
      }
      case 'number': {
        const n = Number(v);
        out[s.key] = Number.isFinite(n) && n >= s.min && n <= s.max ? n : useDefault(`"${v}" is not a number from ${s.min} to ${s.max}`);
        break;
      }
      default:
        out[s.key] = String(v);
    }
  }
  out.weekly_report_iso_weekday = WEEKDAY_NAMES.indexOf(out.weekly_report_day) + 1;
  return { settings: out, warnings };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { SETTINGS, WEEKDAY_NAMES, parseSettings };
}
