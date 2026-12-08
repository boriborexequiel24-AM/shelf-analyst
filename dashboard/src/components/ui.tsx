import type { ReactNode } from "react";
import { AlertTriangle, ArrowDownRight, ArrowUpRight, Minus, PackageX } from "lucide-react";
import { isDemo } from "@/lib/data";
import { changeLabel, longDate, rangeLabel, value as fmt, type Unit } from "@/lib/format";
import type { Kpi, Period, Point, StockStatus, Store } from "@/lib/types";

// ---------------------------------------------------------------- page frame

export function PageHead({
  title,
  store,
  children,
}: {
  title: string;
  store: Store;
  children?: ReactNode;
}) {
  return (
    <div className="mb-6 flex flex-col gap-4">
      <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-1">
        <h1 className="text-[26px] font-semibold leading-tight tracking-[-0.02em] text-ink">{title}</h1>
        <p className="flex flex-wrap items-center gap-x-1.5 text-[14px] text-ink-2">
          {isDemo() && (
            <span className="rounded-full border border-line bg-sheet px-2 py-0.5 text-[12px] font-semibold text-ink-2">Demo data</span>
          )}
          {store.name} <span aria-hidden="true">·</span> Data through
          <span className="font-medium text-ink">{longDate(store.data_through)}</span>
        </p>
      </div>
      {children}
    </div>
  );
}

/** The sentence every period view opens with: what is shown, against what. */
export function Statement({ period, compared }: { period: Period; compared: Period | null }) {
  const notes = [...(period.notes ?? []), ...(compared?.notes ?? [])];
  return (
    <div className="mb-6">
      <p className="text-[17px] leading-snug text-ink">
        <span className="font-semibold">{rangeLabel(period)}</span>
        {compared ? (
          <>
            , compared with <span className="font-semibold">{rangeLabel(compared)}</span>.
          </>
        ) : (
          <span className="text-ink-2">. The sales history starts here, so there is nothing before it to compare with.</span>
        )}
      </p>
      {notes.length > 0 && <p className="mt-1 text-[14px] text-ink-2">{notes.join(" ")}</p>}
    </div>
  );
}

export function Sheet({ title, aside, children, className = "" }: { title?: string; aside?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={`refetch rounded-xl border border-line bg-sheet p-4 sm:p-5 ${className}`}>
      {(title || aside) && (
        <div className="mb-3 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
          {title && <h2 className="text-[15px] font-semibold text-ink">{title}</h2>}
          {aside}
        </div>
      )}
      {children}
    </section>
  );
}

export function Problem({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div role="alert" className="rounded-xl border border-line bg-sheet p-5">
      <p className="flex items-center gap-2 font-semibold text-ink">
        <AlertTriangle size={18} strokeWidth={1.75} className="text-down" aria-hidden="true" />
        {title}
      </p>
      <p className="mt-1 text-ink-2">{children}</p>
    </div>
  );
}

// ---------------------------------------------------------------- KPIs

export const METRICS: Record<string, { label: string; unit: Unit; upGood: boolean; key?: keyof Point }> = {
  net_sales: { label: "Net sales", unit: "money", upGood: true, key: "net_sales" },
  orders: { label: "Orders", unit: "count", upGood: true, key: "orders" },
  units: { label: "Units sold", unit: "count", upGood: true, key: "units" },
  aov: { label: "Average order", unit: "money", upGood: true, key: "aov" },
  gross_profit: { label: "Gross profit", unit: "money", upGood: true, key: "gross_profit" },
  gross_margin_pct: { label: "Gross margin", unit: "pct", upGood: true, key: "gross_margin_pct" },
  discount_rate_pct: { label: "Discount rate", unit: "pct", upGood: false, key: "discount_rate_pct" },
  refund_rate_pct: { label: "Returns rate", unit: "pct", upGood: false },
  returning_customer_pct: { label: "Returning customers", unit: "pct", upGood: true, key: "returning_customer_pct" },
  new_customer_orders: { label: "New customer orders", unit: "count", upGood: true, key: "new_customer_orders" },
};

export function Delta({ k, unit, upGood, against }: { k: Kpi; unit: Unit; upGood: boolean; against?: string }) {
  const label = changeLabel(k, unit);
  if (!label) return <span className="text-[13px] text-ink-2">No earlier period</span>;
  const size = unit === "pct" ? Math.abs(k.change ?? 0) : Math.abs(k.change_pct ?? 0);
  const flat = unit === "pct" ? size < 0.1 : size < 0.5;
  const up = (unit === "pct" ? k.change ?? 0 : k.change_pct ?? 0) > 0;
  const good = flat ? null : up === upGood;
  const Icon = flat ? Minus : up ? ArrowUpRight : ArrowDownRight;
  const tone = good === null ? "text-ink-2" : good ? "text-up" : "text-down";
  return (
    <span className={`num inline-flex items-center gap-0.5 text-[13px] font-medium ${tone}`}>
      <Icon size={15} strokeWidth={2} aria-hidden="true" />
      {label}
      <span className="sr-only">{good === null ? ", about the same" : good ? ", better" : ", worse"}</span>
      {against && <span className="ml-1 font-normal text-ink-2">vs {against}</span>}
    </span>
  );
}

/** This period in green; the period before, if given, in gray behind it on the same scale. */
export function Sparkline({ values, previous, label }: { values: (number | null)[]; previous?: (number | null)[]; label: string }) {
  const nums = [...values, ...(previous ?? [])].filter((v): v is number => v !== null);
  if (values.filter((v) => v !== null).length < 2) return <div className="h-7" aria-hidden="true" />;
  const min = Math.min(...nums);
  const max = Math.max(...nums);
  const n = Math.max(values.length, previous?.length ?? 0);
  const path = (vs: (number | null)[]) => {
    let d = "";
    let pen = false;
    vs.forEach((v, i) => {
      if (v === null) return void (pen = false);
      const x = (i / (n - 1 || 1)) * 100;
      const y = 26 - ((v - min) / (max - min || 1)) * 22;
      d += `${pen ? "L" : "M"}${x.toFixed(2)},${y.toFixed(2)}`;
      pen = true;
    });
    return d;
  };
  const line = { fill: "none", strokeWidth: 1.5, vectorEffect: "non-scaling-stroke", strokeLinejoin: "round", strokeLinecap: "round" } as const;
  return (
    <svg viewBox="0 0 100 28" preserveAspectRatio="none" className="block h-7 w-full" role="img" aria-label={label}>
      {previous && previous.length > 1 && <path d={path(previous)} stroke="var(--data-prev)" {...line} />}
      <path d={path(values)} stroke="var(--data-1)" {...line} />
    </svg>
  );
}

/** Figures for a period in one sheet, split by hairlines (not a grid of cards). */
export function KpiStrip({
  kpis,
  metrics,
  series,
  previous,
  currency,
}: {
  kpis: Kpi[];
  metrics: string[];
  series?: Point[];
  previous?: Point[];
  currency: string;
}) {
  const byMetric = Object.fromEntries(kpis.map((k) => [k.metric, k]));
  return (
    <section aria-label="Key figures" className="refetch mb-4 overflow-hidden rounded-xl border border-line bg-sheet">
      <dl className="grid grid-cols-2 gap-px bg-line sm:grid-cols-3 lg:grid-cols-6">
        {metrics.map((m) => {
          const def = METRICS[m];
          const k = byMetric[m];
          if (!def || !k) return null;
          return (
            <div key={m} className="flex flex-col gap-1 bg-sheet p-4">
              <dt className="text-[13px] font-medium text-ink-2">{def.label}</dt>
              <dd className="text-[22px] font-semibold leading-tight tracking-[-0.01em] text-ink">
                {fmt(k.current, def.unit, currency)}
              </dd>
              <dd>
                <Delta k={k} unit={def.unit} upGood={def.upGood} />
              </dd>
              {series && def.key && (
                <dd className="mt-1">
                  <Sparkline
                    values={series.map((p) => p[def.key as keyof Point] as number | null)}
                    previous={previous?.map((p) => p[def.key as keyof Point] as number | null)}
                    label={`${def.label} over the period${previous?.length ? ", with the period before in gray" : ""}`}
                  />
                </dd>
              )}
            </div>
          );
        })}
      </dl>
    </section>
  );
}

// ---------------------------------------------------------------- stock

export function StockChip({ status, cover }: { status: StockStatus; cover?: number | null }) {
  if (status === "out")
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-down px-2 py-0.5 text-[12px] font-semibold text-sheet">
        <PackageX size={13} strokeWidth={2} aria-hidden="true" />
        Out of stock
      </span>
    );
  if (status === "low")
    return (
      <span className="num inline-flex items-center gap-1 rounded-full border border-down bg-down-wash px-2 py-0.5 text-[12px] font-semibold text-down">
        <AlertTriangle size={13} strokeWidth={2} aria-hidden="true" />
        Low{cover != null ? `, ${Math.round(cover)} days` : ""}
      </span>
    );
  if (status === "no_sales") return <span className="text-[13px] text-ink-2">No recent sales</span>;
  if (status === "unknown") return <span className="text-[13px] text-ink-2">Not tracked</span>;
  return <span className="num text-[13px] text-ink-2">{cover != null ? `${Math.round(cover)} days` : "In stock"}</span>;
}

/** Days of cover against the low-stock limit, on one shared scale. */
export function CoverMeter({ cover, limit, status, max }: { cover: number | null; limit: number; status: StockStatus; max: number }) {
  const v = status === "out" ? 0 : cover ?? max;
  const w = Math.min(100, (v / max) * 100);
  const risky = status === "out" || status === "low";
  return (
    <div className="relative h-2 w-full rounded-full bg-brand-wash" aria-hidden="true">
      <div
        className="absolute inset-y-0 left-0 rounded-full"
        style={{ width: `${Math.max(w, status === "out" ? 0 : 2)}%`, background: risky ? "var(--down)" : "var(--data-1)" }}
      />
      <div className="absolute -inset-y-1 w-px bg-ink-2" style={{ left: `${(limit / max) * 100}%` }} />
    </div>
  );
}
