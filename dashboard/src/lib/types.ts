// Shapes returned by the shelf.dashboard_* functions (supabase/migrations/010_dashboard.sql).
// Postgres numerics arrive as JSON numbers.

export type Grain = "day" | "week" | "month";

export type Period = {
  from: string;
  to: string;
  days: number;
  period: string;
  notes: string[];
};

export type Store = {
  name: string;
  currency: string;
  timezone: string;
  data_through: string;
  history_starts: string;
};

export type Kpi = {
  metric: string;
  current: number | null;
  previous: number | null;
  change: number | null;
  change_pct: number | null;
};

export type Point = {
  bucket: string;
  b_from: string;
  b_to: string;
  partial: boolean;
  orders: number;
  units: number;
  gross_sales: number;
  discounts: number;
  returns: number;
  net_sales: number;
  gross_profit: number;
  aov: number | null;
  gross_margin_pct: number | null;
  discount_rate_pct: number | null;
  new_customer_orders: number;
  returning_orders: number;
  returning_customer_pct: number | null;
};

type Base = {
  period: Period;
  compared_with: Period | null;
  grain: Grain;
  store: Store;
};

export type OverviewData = Base & {
  kpis: Kpi[];
  series: Point[];
  previous_series: Point[];
};

export type StockStatus = "ok" | "low" | "out" | "unknown" | "no_sales";

export type ProductRow = {
  sku: string;
  title: string;
  category: string;
  launched: string;
  units: number;
  orders: number;
  net_sales: number;
  gross_profit: number;
  gross_margin_pct: number | null;
  share_pct: number | null;
  rank: number;
  previous_net_sales: number | null;
  previous_units: number | null;
  change_pct: number | null;
  available: number | null;
  avg_daily_units: number | null;
  days_of_cover: number | null;
  stock: StockStatus;
  spark: number[];
};

export type ProductsData = Base & { low_stock_days: number; products: ProductRow[] };

export type ProductData = Base & {
  product: { sku: string; title: string; category: string; price: number; launched: string; status: string };
  kpis: Kpi[];
  series: Point[];
  previous_series: Point[];
  stock_history: { day: string; available: number }[];
  stock: {
    available: number;
    avg_daily_units: number | null;
    days_of_cover: number | null;
    stockout_days_28: number;
    low_stock_days: number;
  } | null;
};

export type StockRow = {
  sku: string;
  title: string;
  available: number;
  units_sold_28: number;
  avg_daily_units: number | null;
  days_of_cover: number | null;
  stockout_days_28: number;
  status: StockStatus;
};

export type StockData = {
  store: Store;
  as_of: string;
  low_stock_days: number;
  history_days: number;
  products: StockRow[];
  stockouts: { sku: string; title: string; from: string; to: string; days: number }[];
  out_per_day: { day: string; products_out: number }[];
};

export type Totals = {
  orders: number;
  new_customer_orders: number;
  returning_customer_pct: number | null;
  aov: number | null;
};

export type CustomersData = Base & {
  kpis: Kpi[];
  series: Point[];
  previous_series: Point[];
  totals: Totals;
  previous_totals: Totals | null;
  first_purchases: { sku: string; title: string; first_orders: number; share_pct: number }[];
  codes: {
    code: string;
    orders: number;
    discounts: number;
    sales_after_discount: number;
    avg_discount: number | null;
    share_of_orders_pct: number | null;
    previous_orders: number | null;
  }[];
};

export type PulseSummary = { headline: string; highlights: string[]; action: string | null };
export type WeeklySummary = { headline: string; what_happened: string[]; why: string[]; what_to_do: string[] };

export type Report = {
  id: number;
  kind: "daily_pulse" | "weekly_report";
  report_date: string;
  manual: boolean;
  sent_at: string;
  subject: string | null;
  summary: PulseSummary | WeeklySummary | null;
  summary_source: "ai" | "fallback" | null;
  data_through: string | null;
};

export type ReportsData = { store: Store; reports: Report[] };
