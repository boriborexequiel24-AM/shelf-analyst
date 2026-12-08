// Store-local calendar days are plain 'YYYY-MM-DD' strings. Timestamps are
// converted to UTC with the store's real timezone rules (DST included), so
// Postgres puts every order back on the same local day the generator meant.

function parseDay(day) {
  const [y, m, d] = day.split('-').map(Number);
  return { y, m, d };
}

function dayToUtcMs(day) {
  const { y, m, d } = parseDay(day);
  return Date.UTC(y, m - 1, d);
}

function msToDay(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function addDays(day, n) {
  return msToDay(dayToUtcMs(day) + n * 86400000);
}

function daysBetween(from, to) {
  return Math.round((dayToUtcMs(to) - dayToUtcMs(from)) / 86400000);
}

function weekday(day) {
  return new Date(dayToUtcMs(day)).getUTCDay(); // 0 = Sunday
}

function dayOfYear(day) {
  const { y } = parseDay(day);
  return daysBetween(`${y}-01-01`, day) + 1;
}

const formatters = new Map();
function partsFormatter(tz) {
  if (!formatters.has(tz)) {
    formatters.set(
      tz,
      new Intl.DateTimeFormat('en-US', {
        timeZone: tz,
        hourCycle: 'h23',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      }),
    );
  }
  return formatters.get(tz);
}

/** Minutes the timezone is ahead of UTC at a given instant (New York in winter: -300). */
function tzOffsetMinutes(utcMs, tz) {
  const p = {};
  for (const { type, value } of partsFormatter(tz).formatToParts(new Date(utcMs))) p[type] = value;
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return Math.round((asUtc - Math.floor(utcMs / 1000) * 1000) / 60000);
}

/** ISO UTC timestamp for a store-local wall-clock time. */
function localToUtcIso(day, hour, minute, second, tz) {
  const { y, m, d } = parseDay(day);
  const wall = Date.UTC(y, m - 1, d, hour, minute, second);
  const guess = wall - tzOffsetMinutes(wall, tz) * 60000;
  const exact = wall - tzOffsetMinutes(guess, tz) * 60000;
  return new Date(exact).toISOString();
}

function todayIn(tz) {
  const now = Date.now();
  return msToDay(now + tzOffsetMinutes(now, tz) * 60000);
}

/** Store-local calendar day of an ISO UTC timestamp. */
function localDayOf(iso, tz) {
  const ms = Date.parse(iso);
  return msToDay(ms + tzOffsetMinutes(ms, tz) * 60000);
}

/** US Thanksgiving: fourth Thursday of November. */
function thanksgiving(year) {
  const nov1 = new Date(Date.UTC(year, 10, 1)).getUTCDay();
  const firstThursday = 1 + ((4 - nov1 + 7) % 7);
  return `${year}-11-${String(firstThursday + 21).padStart(2, '0')}`;
}

module.exports = {
  parseDay,
  addDays,
  daysBetween,
  weekday,
  dayOfYear,
  localToUtcIso,
  localDayOf,
  todayIn,
  thanksgiving,
};
