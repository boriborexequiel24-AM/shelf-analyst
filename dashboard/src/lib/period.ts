// The period filter lives in the URL (?period=last_30_days, or ?from=&to=), so
// every view can be linked and the back button works.

export type PeriodQuery = { period?: string; from?: string; to?: string };

export const PRESETS = [
  { id: "last_7_days", label: "Last 7 days" },
  { id: "last_30_days", label: "Last 30 days" },
  { id: "last_90_days", label: "Last 90 days" },
  { id: "this_month", label: "This month" },
  { id: "last_month", label: "Last month" },
] as const;

const DATE = /^\d{4}-\d{2}-\d{2}$/;
type Params = Record<string, string | string[] | undefined>;

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

export function readPeriod(sp: Params): PeriodQuery {
  const from = one(sp.from);
  const to = one(sp.to);
  if (from && DATE.test(from)) return { period: "custom", from, to: to && DATE.test(to) ? to : undefined };
  const period = one(sp.period);
  if (period && PRESETS.some((p) => p.id === period)) return { period };
  return { period: "last_30_days" };
}

/** The query string for links that keep the current period. */
export function periodSearch(q: PeriodQuery): string {
  const s = new URLSearchParams();
  if (q.period === "custom" && q.from) {
    s.set("from", q.from);
    if (q.to) s.set("to", q.to);
  } else if (q.period && q.period !== "last_30_days") {
    s.set("period", q.period);
  }
  const str = s.toString();
  return str ? `?${str}` : "";
}
