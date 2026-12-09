import { AppLink as Link } from "@/components/AppLink";
import { ArrowDownRight, ArrowUpRight, ChevronDown } from "lucide-react";
import { PeriodBar } from "@/components/PeriodBar";
import { PageHead, Problem, Sheet, Sparkline, Statement, StockChip } from "@/components/ui";
import { DataError, getProducts } from "@/lib/data";
import { count, money, pct } from "@/lib/format";
import { periodSearch, readPeriod } from "@/lib/period";
import type { ProductRow } from "@/lib/types";

export const dynamic = "force-dynamic";
export const metadata = { title: "Products" };

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

const SORTS = {
  net_sales: { label: "Net sales", by: (p: ProductRow) => p.net_sales },
  change: { label: "Change", by: (p: ProductRow) => p.change_pct ?? -Infinity },
  units: { label: "Units", by: (p: ProductRow) => p.units },
  margin: { label: "Margin", by: (p: ProductRow) => p.gross_margin_pct ?? -Infinity },
  cover: { label: "Stock", by: (p: ProductRow) => -(p.stock === "out" ? -1 : p.days_of_cover ?? Infinity) },
} as const;
type SortKey = keyof typeof SORTS;

export default async function Products({ searchParams }: Props) {
  const sp = await searchParams;
  const query = readPeriod(sp);
  const sort: SortKey = (typeof sp.sort === "string" && sp.sort in SORTS ? sp.sort : "net_sales") as SortKey;
  let data;
  try {
    data = await getProducts(query);
  } catch (e) {
    if (e instanceof DataError) return <Problem title="This period has no data">{e.message}</Problem>;
    throw e;
  }
  const { store, period, compared_with, products } = data;
  const cur = store.currency;
  const qs = periodSearch(query);
  const rows = [...products].sort((a, b) => SORTS[sort].by(b) - SORTS[sort].by(a) || b.net_sales - a.net_sales);

  // Movers: products that sold in both periods, largest change first.
  const compared = products.filter((p) => p.change_pct !== null && (p.previous_net_sales ?? 0) > 0);
  const rising = compared.filter((p) => (p.change_pct ?? 0) > 0).sort((a, b) => (b.change_pct ?? 0) - (a.change_pct ?? 0)).slice(0, 3);
  const falling = compared.filter((p) => (p.change_pct ?? 0) < 0).sort((a, b) => (a.change_pct ?? 0) - (b.change_pct ?? 0)).slice(0, 3);
  const sortHref = (k: SortKey) => {
    const s = new URLSearchParams(qs.slice(1));
    if (k !== "net_sales") s.set("sort", k);
    const str = s.toString();
    return `/products${str ? `?${str}` : ""}`;
  };

  return (
    <>
      <PageHead title="Products" store={store}>
        <PeriodBar query={query} historyStarts={store.history_starts} dataThrough={store.data_through} from={period.from} to={period.to} />
      </PageHead>
      <Statement period={period} compared={compared_with} />

      {compared_with && (
        <div className="mb-4 grid gap-4 md:grid-cols-2">
          <Movers title="Rising" items={rising} qs={qs} currency={cur} up />
          <Movers title="Falling" items={falling} qs={qs} currency={cur} up={false} />
        </div>
      )}

      <Sheet title={`All products (${products.length})`}>
        <div className="scroll-x -mx-4 sm:-mx-5">
          <table className="num w-full min-w-[760px] text-left text-[14px]">
            <caption className="sr-only">Products, sorted by {SORTS[sort].label.toLowerCase()}</caption>
            <thead className="text-[13px] text-ink-2">
              <tr className="border-b border-line">
                <th scope="col" className="sticky left-0 bg-sheet py-2 pl-4 pr-3 font-medium sm:pl-5">
                  Product
                </th>
                {(["net_sales", "change", "units", "margin"] as SortKey[]).map((k) => (
                  <SortHead key={k} k={k} active={sort === k} href={sortHref(k)} />
                ))}
                <th scope="col" className="px-3 py-2 font-medium">
                  Trend
                </th>
                <SortHead k="cover" active={sort === "cover"} href={sortHref("cover")} left />
              </tr>
            </thead>
            <tbody>
              {rows.map((p) => (
                <tr key={p.sku} className="group border-b border-line last:border-0 hover:bg-sheet-2">
                  <th scope="row" className="sticky left-0 max-w-[240px] bg-sheet py-2 pl-4 pr-3 font-normal group-hover:bg-sheet-2 sm:pl-5">
                    <Link href={`/products/${encodeURIComponent(p.sku)}${qs}`} className="font-medium text-ink underline-offset-4 hover:underline">
                      {p.title}
                    </Link>
                    <div className="text-[12px] text-ink-2">{p.category}</div>
                  </th>
                  <td className="px-3 py-2 text-right">{money(p.net_sales, cur)}</td>
                  <td className="px-3 py-2 text-right">
                    <Change v={p.change_pct} />
                  </td>
                  <td className="px-3 py-2 text-right">{count(p.units)}</td>
                  <td className="px-3 py-2 text-right">{pct(p.gross_margin_pct)}</td>
                  <td className="w-28 px-3 py-2">
                    <Sparkline values={p.spark} label={`${p.title} net sales over the period`} />
                  </td>
                  <td className="py-2 pl-3 pr-4 sm:pr-5">
                    <StockChip status={p.stock} cover={p.days_of_cover} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Sheet>
    </>
  );
}

function SortHead({ k, active, href, left }: { k: SortKey; active: boolean; href: string; left?: boolean }) {
  return (
    <th scope="col" aria-sort={active ? "descending" : undefined} className={`px-3 py-2 font-medium ${left ? "" : "text-right"}`}>
      <Link href={href} scroll={false} className={`inline-flex items-center gap-0.5 hover:text-ink ${active ? "text-ink" : ""}`}>
        {SORTS[k].label}
        <ChevronDown size={14} strokeWidth={2} aria-hidden="true" className={active ? "opacity-100" : "opacity-0"} />
      </Link>
    </th>
  );
}

function Change({ v }: { v: number | null }) {
  if (v === null) return <span className="text-ink-2">New</span>;
  if (Math.abs(v) < 0.5) return <span className="text-ink-2">0%</span>;
  const up = v > 0;
  return (
    <span className={`inline-flex items-center justify-end gap-0.5 ${up ? "text-up" : "text-down"}`}>
      {up ? <ArrowUpRight size={14} strokeWidth={2} aria-hidden="true" /> : <ArrowDownRight size={14} strokeWidth={2} aria-hidden="true" />}
      {up ? "+" : "−"}
      {Math.abs(v).toFixed(1)}%
    </span>
  );
}

function Movers({ title, items, qs, currency, up }: { title: string; items: ProductRow[]; qs: string; currency: string; up: boolean }) {
  return (
    <Sheet title={title}>
      {items.length === 0 ? (
        <p className="text-[14px] text-ink-2">{up ? "No product sold more than in the period before." : "No product sold less than in the period before."}</p>
      ) : (
        <ol className="flex flex-col">
          {items.map((p) => (
            <li key={p.sku} className="border-t border-line first:border-0">
              <Link
                href={`/products/${encodeURIComponent(p.sku)}${qs}`}
                className="press -mx-2 flex min-h-11 items-center justify-between gap-3 rounded-md px-2 py-2 hover:bg-sheet-2"
              >
                <span className="min-w-0">
                  <span className="block truncate font-medium text-ink">{p.title}</span>
                  <span className="num block text-[13px] text-ink-2">
                    {money(p.previous_net_sales, currency)} to {money(p.net_sales, currency)}
                  </span>
                </span>
                <span className="num shrink-0 text-[15px] font-semibold">
                  <Change v={p.change_pct} />
                </span>
              </Link>
            </li>
          ))}
        </ol>
      )}
    </Sheet>
  );
}
