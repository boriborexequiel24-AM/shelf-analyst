import "server-only";

import { unstable_cache } from "next/cache";

import type {
  CustomersData,
  OverviewData,
  ProductData,
  ProductsData,
  ReportsData,
  StockData,
} from "./types";
import type { PeriodQuery } from "./period";

// Every number on the dashboard comes from one of the shelf.dashboard_* SQL
// functions, called with the service key from the server. The key never
// reaches the browser, and the page does no math of its own.

function env(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set. See dashboard/.env.example.`);
  return v;
}

export function lowStockDays(): number {
  const n = Number(process.env.DASHBOARD_LOW_STOCK_DAYS || 14);
  return Number.isFinite(n) && n >= 1 && n <= 120 ? n : 14;
}

export function isDemo(): boolean {
  return !/^(off|false|0|no)$/i.test(process.env.DASHBOARD_DEMO || "on");
}

export class DataError extends Error {}

async function call<T>(fn: string, args: Record<string, unknown>): Promise<T> {
  const url = env("SUPABASE_URL").replace(/\/$/, "");
  const key = env("SUPABASE_SERVICE_ROLE_KEY");
  const res = await fetch(`${url}/rest/v1/rpc/${fn}`, {
    method: "POST",
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      "Content-Profile": process.env.DASHBOARD_SCHEMA || "shelf",
    },
    body: JSON.stringify(args),
    cache: "no-store",
  });
  const text = await res.text();
  if (!res.ok) {
    // Postgres errors raised on purpose (a period with no data, an unknown
    // product) come back as { message }: show those to the owner.
    let message = `The data could not be loaded (${res.status}).`;
    try {
      const body = JSON.parse(text);
      if (body && typeof body.message === "string" && body.code === "P0001") message = body.message;
    } catch {}
    throw new DataError(message);
  }
  return JSON.parse(text) as T;
}

// The numbers only change when the sync (or the demo top-up) runs, so each answer
// is kept for 10 minutes and shared by every visitor. After that the stored answer
// is still served at once while a fresh one is fetched in the background, so a
// click never waits on the database unless nobody has asked that question yet.
// Errors are never stored.
const cachedCall = unstable_cache(call, ["shelf-dashboard", process.env.DASHBOARD_SCHEMA || "shelf"], {
  revalidate: 600,
});
const rpc = <T,>(fn: string, args: Record<string, unknown>) => cachedCall(fn, args) as Promise<T>;

const p = (q: PeriodQuery) => ({ p: q });

export const getOverview = (q: PeriodQuery) => rpc<OverviewData>("dashboard_overview", p(q));
export const getProducts = (q: PeriodQuery) =>
  rpc<ProductsData>("dashboard_products", { ...p(q), p_low_stock_days: lowStockDays() });
export const getProduct = (q: PeriodQuery, sku: string) =>
  rpc<ProductData>("dashboard_product", { p: { ...q, sku }, p_low_stock_days: lowStockDays() });
export const getStock = (days: number) =>
  rpc<StockData>("dashboard_stock", { p_low_stock_days: lowStockDays(), p_days: days });
export const getCustomers = (q: PeriodQuery) => rpc<CustomersData>("dashboard_customers", p(q));
export const getReports = () => rpc<ReportsData>("dashboard_reports", { p_limit: 60 });
