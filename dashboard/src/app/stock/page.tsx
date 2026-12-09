import { AppLink as Link } from "@/components/AppLink";
import { CoverMeter, PageHead, Sheet, StockChip } from "@/components/ui";
import { getStock } from "@/lib/data";
import { addDays, count, longDate, rangeLabel } from "@/lib/format";

export const dynamic = "force-dynamic";
export const metadata = { title: "Stock" };

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

const WINDOWS = [90, 180, 365];

export default async function Stock({ searchParams }: Props) {
  const sp = await searchParams;
  const days = WINDOWS.includes(Number(sp.days)) ? Number(sp.days) : 90;
  const data = await getStock(days);
  const { store, products, stockouts, low_stock_days: limit } = data;
  const out = products.filter((p) => p.status === "out");
  const low = products.filter((p) => p.status === "low");
  const max = limit * 4;

  return (
    <>
      <PageHead title="Stock" store={store} />
      <p className="mb-6 text-[17px] leading-snug text-ink">
        {out.length === 0 && low.length === 0 ? (
          <>Every product has more than {limit} days of stock at its recent pace.</>
        ) : (
          <>
            {out.length > 0 && (
              <span className="font-semibold text-down">
                {out.length} out of stock
              </span>
            )}
            {out.length > 0 && low.length > 0 && ", "}
            {low.length > 0 && (
              <span className="font-semibold text-down">
                {low.length} below {limit} days of cover
              </span>
            )}
            <span className="text-ink-2"> at the end of {longDate(data.as_of)}.</span>
          </>
        )}
      </p>

      <Sheet title="Days of cover" aside={<p className="text-[13px] text-ink-2">Stock left at the pace of the last 28 days. The line marks {limit} days.</p>} className="mb-4">
        <ul className="flex flex-col">
          {products.map((p) => (
            <li key={p.sku} className="border-t border-line first:border-0">
              <Link
                href={`/products/${encodeURIComponent(p.sku)}`}
                className="press -mx-2 grid min-h-12 grid-cols-[1fr_auto] items-center gap-x-4 gap-y-1.5 rounded-md px-2 py-2 hover:bg-sheet-2 md:grid-cols-[minmax(0,16rem)_1fr_9rem]"
              >
                <span className="min-w-0">
                  <span className="block truncate font-medium text-ink">{p.title}</span>
                  <span className="num block text-[12px] text-ink-2">
                    {count(p.available)} left, {p.avg_daily_units ?? 0} a day
                  </span>
                </span>
                <span className="col-span-2 row-start-2 md:col-span-1 md:row-start-auto">
                  <CoverMeter cover={p.days_of_cover} limit={limit} status={p.status} max={max} />
                </span>
                <span className="col-start-2 row-start-1 text-right md:col-start-auto md:row-start-auto">
                  <StockChip status={p.status} cover={p.days_of_cover} />
                </span>
              </Link>
            </li>
          ))}
        </ul>
        <p className="mt-3 text-[12px] text-ink-2">The bars stop at {max} days; anything longer runs to the end.</p>
      </Sheet>

      <Sheet
        title="Stockouts"
        aside={
          <div role="group" aria-label="How far back" className="flex gap-1">
            {WINDOWS.map((w) => (
              <Link
                key={w}
                href={w === 90 ? "/stock" : `/stock?days=${w}`}
                scroll={false}
                aria-current={w === days ? "true" : undefined}
                className={`press inline-flex h-9 items-center rounded-md px-2.5 text-[13px] font-medium ${
                  w === days ? "bg-accent text-accent-ink" : "text-ink-2 hover:text-ink"
                }`}
              >
                {w === 365 ? "Last year" : `Last ${w} days`}
              </Link>
            ))}
          </div>
        }
      >
        {stockouts.length === 0 ? (
          <p className="text-[14px] text-ink-2">No product ran out of stock in the last {days === 365 ? "year" : `${days} days`}.</p>
        ) : (
          <div className="scroll-x">
            <table className="num w-full min-w-[480px] text-left text-[14px]">
              <caption className="sr-only">Stockouts in the last {days} days</caption>
              <thead className="text-[13px] text-ink-2">
                <tr className="border-b border-line">
                  <th scope="col" className="py-2 pr-3 font-medium">Product</th>
                  <th scope="col" className="px-3 py-2 font-medium">Out of stock</th>
                  <th scope="col" className="py-2 pl-3 text-right font-medium">Days</th>
                </tr>
              </thead>
              <tbody>
                {stockouts.map((s) => (
                  <tr key={`${s.sku}-${s.from}`} className="border-b border-line last:border-0">
                    <th scope="row" className="py-2 pr-3 font-medium text-ink">
                      <Link href={`/products/${encodeURIComponent(s.sku)}?from=${addDays(s.from, -14)}&to=${[addDays(s.to, 14), store.data_through].sort()[0]}`} className="underline-offset-4 hover:underline">
                        {s.title}
                      </Link>
                    </th>
                    <td className="px-3 py-2 text-ink-2">{rangeLabel(s)}</td>
                    <td className="py-2 pl-3 text-right font-semibold text-down">{s.days}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Sheet>
    </>
  );
}
