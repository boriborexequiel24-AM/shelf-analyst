// Formatting only: the numbers themselves come from SQL.

import type { Grain, Period } from "./types";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export type Unit = "money" | "count" | "pct" | "days";

function parts(iso: string) {
  const [y, m, d] = iso.slice(0, 10).split("-").map(Number);
  return { y, m, d, wd: new Date(Date.UTC(y, m - 1, d)).getUTCDay() };
}

/** "Nov 7" or "Nov 7, 2025" when the year differs from `thisYear`. */
export function shortDate(iso: string, thisYear?: number): string {
  const { y, m, d } = parts(iso);
  return `${MONTHS[m - 1]} ${d}${thisYear && y !== thisYear ? `, ${y}` : ""}`;
}

export function longDate(iso: string): string {
  const { y, m, d, wd } = parts(iso);
  return `${WEEKDAYS[wd]}, ${MONTHS[m - 1]} ${d}, ${y}`;
}

export function rangeLabel(p: { from: string; to: string }): string {
  const a = parts(p.from);
  const b = parts(p.to);
  if (p.from === p.to) return shortDate(p.from, b.y);
  if (a.y === b.y && a.m === b.m) return `${MONTHS[a.m - 1]} ${a.d} to ${b.d}, ${b.y}`;
  if (a.y === b.y) return `${MONTHS[a.m - 1]} ${a.d} to ${MONTHS[b.m - 1]} ${b.d}, ${b.y}`;
  return `${shortDate(p.from, 0)} to ${shortDate(p.to, 0)}`;
}

/** Label of one chart point. */
export function bucketLabel(bucket: string, grain: Grain, long = false): string {
  const { y, m, d } = parts(bucket);
  if (grain === "month") return long ? `${MONTHS[m - 1]} ${y}` : MONTHS[m - 1];
  if (grain === "week") return long ? `Week of ${MONTHS[m - 1]} ${d}` : `${MONTHS[m - 1]} ${d}`;
  return long ? longDate(bucket) : `${MONTHS[m - 1]} ${d}`;
}

export function money(v: number | null | undefined, currency = "USD", cents = false): string {
  if (v === null || v === undefined) return "n/a";
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency,
    minimumFractionDigits: cents ? 2 : 0,
    maximumFractionDigits: cents ? 2 : 0,
  }).format(v);
}

export function compact(v: number, unit: Unit, currency = "USD"): string {
  if (unit === "pct") return `${trim(v)}%`;
  const abs = Math.abs(v);
  const num =
    abs >= 1e6 ? `${trim(v / 1e6)}M` : abs >= 1e4 ? `${trim(v / 1e3)}K` : new Intl.NumberFormat("en-US").format(Math.round(v));
  if (unit !== "money") return num;
  const sym = new Intl.NumberFormat("en-US", { style: "currency", currency }).formatToParts(0).find((p) => p.type === "currency")?.value ?? "";
  return v < 0 ? `-${sym}${num.slice(1)}` : `${sym}${num}`;
}

const trim = (v: number) => String(Math.round(v * 10) / 10);

export function count(v: number | null | undefined): string {
  return v === null || v === undefined ? "n/a" : new Intl.NumberFormat("en-US").format(v);
}

export function pct(v: number | null | undefined): string {
  return v === null || v === undefined ? "n/a" : `${v.toFixed(1)}%`;
}

export function value(v: number | null | undefined, unit: Unit, currency = "USD"): string {
  if (unit === "money") return money(v, currency, v !== null && v !== undefined && Math.abs(v) < 1000);
  if (unit === "pct") return pct(v);
  if (unit === "days") return v === null || v === undefined ? "n/a" : `${Math.round(v)} days`;
  return count(v);
}

/** "+12.4%" for amounts, "+1.2 pts" for percentages. */
export function changeLabel(k: { change: number | null; change_pct: number | null }, unit: Unit): string | null {
  if (unit === "pct") {
    if (k.change === null) return null;
    const v = Math.round(k.change * 10) / 10;
    return `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v).toFixed(1)} pts`;
  }
  if (k.change_pct === null) return null;
  const v = k.change_pct;
  return `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v).toFixed(1)}%`;
}

export function periodTitle(p: Period): string {
  const names: Record<string, string> = {
    last_7_days: "Last 7 days",
    last_30_days: "Last 30 days",
    last_90_days: "Last 90 days",
    this_month: "This month",
    last_month: "Last month",
    all_time: "All time",
    custom: "Custom range",
  };
  return names[p.period] ?? "Custom range";
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${count(n)} ${n === 1 ? one : many}`;
}

export function addDays(iso: string, n: number): string {
  const [y, m, d] = iso.slice(0, 10).split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}
