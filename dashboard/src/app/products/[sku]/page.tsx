import { AppLink as Link } from "@/components/AppLink";
import { ArrowLeft } from "lucide-react";
import { LineChart } from "@/components/charts";
import { PeriodBar } from "@/components/PeriodBar";
import { CoverMeter, KpiStrip, PageHead, Problem, Sheet, Statement, StockChip } from "@/components/ui";
import { DataError, getProduct } from "@/lib/data";
import { bucketLabel, count, longDate, money, shortDate } from "@/lib/format";
import { periodSearch, readPeriod } from "@/lib/period";
import { grainWord, line } from "@/lib/series";

export const dynamic = "force-dynamic";

type Props = {
  params: Promise<{ sku: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

export async function generateMetadata({ params }: Props) {
  return { title: decodeURIComponent((await params).sku) };
}

export default async function ProductPage({ params, searchParams }: Props) {
  const sku = decodeURIComponent((await params).sku);
  const query = readPeriod(await searchParams);
  const back = (
    <Link href={`/products${periodSearch(query)}`} className="press mb-3 inline-flex h-10 items-center gap-1 rounded-md text-[14px] font-medium text-ink-2 hover:text-ink">
      <ArrowLeft size={16} strokeWidth={1.75} aria-hidden="true" />
      All products
    </Link>
  );
  let data;
  try {
    data = await getProduct(query, sku);
  } catch (e) {
    if (e instanceof DataError)
      return (
        <>
          {back}
          <Problem title="Nothing to show">{e.message}</Problem>
        </>
      );
    throw e;
  }
  const { store, product, grain, series, previous_series: prev, period, compared_with, stock } = data;
  const cur = store.currency;
  const g = grainWord(grain);
  const status = !stock ? "unknown" : stock.available === 0 ? "out" : stock.days_of_cover !== null && stock.days_of_cover < stock.low_stock_days ? "low" : "ok";
  const stockLine = data.stock_history.map((d) => ({ label: bucketLabel(d.day, "day"), long: longDate(d.day), value: d.available }));
  const outDays = data.stock_history.filter((d) => d.available === 0).length;

  return (
    <>
      {back}
      <PageHead title={product.title} store={store}>
        <p className="num -mt-2 text-[14px] text-ink-2">
          {product.sku} <span aria-hidden="true">·</span> {product.category} <span aria-hidden="true">·</span> {money(product.price, cur, true)} today{" "}
          <span aria-hidden="true">·</span> Launched {shortDate(product.launched, Number(store.data_through.slice(0, 4)))}
        </p>
        <PeriodBar query={query} historyStarts={store.history_starts} dataThrough={store.data_through} from={period.from} to={period.to} />
      </PageHead>
      <Statement period={period} compared={compared_with} />
      <KpiStrip kpis={data.kpis} metrics={["net_sales", "units", "orders", "gross_margin_pct", "aov", "discount_rate_pct"]} series={series} previous={prev} currency={cur} />

      <div className="grid gap-4 lg:grid-cols-3">
        <Sheet className="lg:col-span-2">
          <LineChart
            title={`${g} net sales`}
            unit="money"
            currency={cur}
            current={line(series, "net_sales", grain)}
            previous={line(prev, "net_sales", grain)}
            height={240}
          />
        </Sheet>
        <Sheet title="Stock now">
          {stock ? (
            <dl className="flex flex-col gap-3 text-[14px]">
              <div className="flex items-center justify-between gap-3">
                <dt className="text-ink-2">Status</dt>
                <dd>
                  <StockChip status={status} cover={stock.days_of_cover} />
                </dd>
              </div>
              <div className="flex justify-between gap-3">
                <dt className="text-ink-2">Available</dt>
                <dd className="num font-semibold text-ink">{count(stock.available)} units</dd>
              </div>
              <div className="flex justify-between gap-3">
                <dt className="text-ink-2">Sells per day</dt>
                <dd className="num font-semibold text-ink">{stock.avg_daily_units ?? "n/a"} units</dd>
              </div>
              <div className="flex flex-col gap-2">
                <div className="flex justify-between gap-3">
                  <dt className="text-ink-2">Days of cover</dt>
                  <dd className="num font-semibold text-ink">{stock.days_of_cover !== null ? `${Math.round(stock.days_of_cover)} days` : "n/a"}</dd>
                </div>
                <CoverMeter cover={stock.days_of_cover} limit={stock.low_stock_days} status={status} max={stock.low_stock_days * 4} />
                <p className="text-[12px] text-ink-2">The line marks the {stock.low_stock_days}-day low stock limit.</p>
              </div>
              <div className="flex justify-between gap-3 border-t border-line pt-3">
                <dt className="text-ink-2">Days out of stock, last 28</dt>
                <dd className="num font-semibold text-ink">{stock.stockout_days_28}</dd>
              </div>
            </dl>
          ) : (
            <p className="text-ink-2">This product has no stock count.</p>
          )}
        </Sheet>
        <Sheet className="lg:col-span-3">
          <LineChart
            title={`${g} units sold`}
            unit="count"
            currency={cur}
            current={line(series, "units", grain)}
            previous={line(prev, "units", grain)}
            height={190}
          />
        </Sheet>
        {stockLine.length > 1 && (
          <Sheet className="lg:col-span-3" aside={outDays > 0 ? <p className="text-[13px] font-medium text-down">Out of stock on {outDays} {outDays === 1 ? "day" : "days"} in this period</p> : undefined}>
            <LineChart title="Units in stock at the end of each day" unit="count" current={stockLine} currentName="In stock" height={180} />
          </Sheet>
        )}
      </div>
    </>
  );
}
