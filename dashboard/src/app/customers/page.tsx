import { AppLink as Link } from "@/components/AppLink";
import { LineChart, StackedColumns } from "@/components/charts";
import { PeriodBar } from "@/components/PeriodBar";
import { KpiStrip, PageHead, Problem, Sheet, Statement } from "@/components/ui";
import { DataError, getCustomers } from "@/lib/data";
import { count, money, pct } from "@/lib/format";
import { periodSearch, readPeriod } from "@/lib/period";
import { grainWord, line, stack } from "@/lib/series";

export const dynamic = "force-dynamic";
export const metadata = { title: "Customers and discounts" };

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

export default async function Customers({ searchParams }: Props) {
  const query = readPeriod(await searchParams);
  let data;
  try {
    data = await getCustomers(query);
  } catch (e) {
    if (e instanceof DataError) return <Problem title="This period has no data">{e.message}</Problem>;
    throw e;
  }
  const { store, grain, series, previous_series: prev, period, compared_with, first_purchases: firsts, codes } = data;
  const cur = store.currency;
  const g = grainWord(grain);
  const qs = periodSearch(query);
  const topShare = Math.max(1, ...firsts.map((f) => f.share_pct));

  return (
    <>
      <PageHead title="Customers and discounts" store={store}>
        <PeriodBar query={query} historyStarts={store.history_starts} dataThrough={store.data_through} from={period.from} to={period.to} />
      </PageHead>
      <Statement period={period} compared={compared_with} />
      <KpiStrip
        kpis={data.kpis}
        metrics={["orders", "new_customer_orders", "returning_customer_pct", "aov", "discount_rate_pct", "net_sales"]}
        series={series}
        previous={prev}
        currency={cur}
      />

      <div className="mb-4 grid gap-4 lg:grid-cols-5">
        <Sheet className="lg:col-span-3">
          <StackedColumns title={`${g} orders, new and returning customers`} aName="New customers" bName="Returning customers" points={stack(series, grain)} />
        </Sheet>
        <Sheet className="lg:col-span-2">
          <LineChart
            title="Share from returning customers"
            unit="pct"
            current={line(series, "returning_customer_pct", grain)}
            previous={line(prev, "returning_customer_pct", grain)}
            area={false}
            height={220}
          />
        </Sheet>
      </div>

      <div className="grid gap-4 lg:grid-cols-5">
        <Sheet title="What new customers bought first" className="lg:col-span-2">
          {firsts.length === 0 ? (
            <p className="text-[14px] text-ink-2">No first orders in this period.</p>
          ) : (
            <ol className="flex flex-col gap-3">
              {firsts.map((f) => (
                <li key={f.sku}>
                  <Link href={`/products/${encodeURIComponent(f.sku)}${qs}`} className="group block rounded-md">
                    <span className="mb-1 flex items-baseline justify-between gap-3 text-[14px]">
                      <span className="truncate font-medium text-ink group-hover:underline group-hover:underline-offset-4">{f.title}</span>
                      <span className="num shrink-0 text-ink-2">
                        <span className="font-semibold text-ink">{pct(f.share_pct)}</span> of {count(f.first_orders)}
                      </span>
                    </span>
                    <span className="block h-2 rounded-full bg-brand-wash" aria-hidden="true">
                      <span className="block h-2 rounded-full bg-data-1" style={{ width: `${(f.share_pct / topShare) * 100}%` }} />
                    </span>
                  </Link>
                </li>
              ))}
            </ol>
          )}
          <p className="mt-4 text-[12px] text-ink-2">Share of first orders that included the product.</p>
        </Sheet>

        <Sheet title="Discount codes" className="lg:col-span-3">
          {codes.length === 0 ? (
            <p className="text-[14px] text-ink-2">No discount codes were used in this period.</p>
          ) : (
            <div className="scroll-x -mx-4 sm:-mx-5">
              <table className="num w-full min-w-[560px] text-left text-[14px]">
                <caption className="sr-only">Discount codes used in the period</caption>
                <thead className="text-[13px] text-ink-2">
                  <tr className="border-b border-line">
                    <th scope="col" className="py-2 pl-4 pr-3 font-medium sm:pl-5">Code</th>
                    <th scope="col" className="px-3 py-2 text-right font-medium">Orders</th>
                    <th scope="col" className="px-3 py-2 text-right font-medium">Share of orders</th>
                    <th scope="col" className="px-3 py-2 text-right font-medium">Discount given</th>
                    <th scope="col" className="px-3 py-2 text-right font-medium">Per order</th>
                    <th scope="col" className="py-2 pl-3 pr-4 text-right font-medium sm:pr-5">Sales after discount</th>
                  </tr>
                </thead>
                <tbody>
                  {codes.map((c) => (
                    <tr key={c.code} className="border-b border-line last:border-0">
                      <th scope="row" className="py-2 pl-4 pr-3 font-semibold text-ink sm:pl-5">
                        {c.code}
                        {compared_with && (
                          <span className="block text-[12px] font-normal text-ink-2">
                            {c.previous_orders ? `${count(c.previous_orders)} orders before` : "Not used before"}
                          </span>
                        )}
                      </th>
                      <td className="px-3 py-2 text-right">{count(c.orders)}</td>
                      <td className="px-3 py-2 text-right">{pct(c.share_of_orders_pct)}</td>
                      <td className="px-3 py-2 text-right text-ink">{money(c.discounts, cur)}</td>
                      <td className="px-3 py-2 text-right">{money(c.avg_discount, cur, true)}</td>
                      <td className="py-2 pl-3 pr-4 text-right sm:pr-5">{money(c.sales_after_discount, cur)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Sheet>
      </div>
    </>
  );
}
