import { LineChart } from "@/components/charts";
import { PeriodBar } from "@/components/PeriodBar";
import { KpiStrip, PageHead, Problem, Sheet, Statement } from "@/components/ui";
import { DataError, getOverview } from "@/lib/data";
import { readPeriod } from "@/lib/period";
import { grainWord, line } from "@/lib/series";

export const dynamic = "force-dynamic";

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

export default async function Overview({ searchParams }: Props) {
  const query = readPeriod(await searchParams);
  let data;
  try {
    data = await getOverview(query);
  } catch (e) {
    if (e instanceof DataError) return <Problem title="This period has no data">{e.message}</Problem>;
    throw e;
  }
  const { store, grain, series, previous_series: prev, period, compared_with } = data;
  const cur = store.currency;
  const g = grainWord(grain);
  const charts: { title: string; key: "orders" | "aov" | "gross_margin_pct" | "discount_rate_pct"; unit: "count" | "money" | "pct" }[] = [
    { title: `${g} orders`, key: "orders", unit: "count" },
    { title: "Average order value", key: "aov", unit: "money" },
    { title: "Gross margin", key: "gross_margin_pct", unit: "pct" },
    { title: "Discount rate", key: "discount_rate_pct", unit: "pct" },
  ];

  return (
    <>
      <PageHead title="Overview" store={store}>
        <PeriodBar query={query} historyStarts={store.history_starts} dataThrough={store.data_through} from={period.from} to={period.to} />
      </PageHead>
      <Statement period={period} compared={compared_with} />
      <KpiStrip
        kpis={data.kpis}
        metrics={["net_sales", "orders", "aov", "gross_margin_pct", "returning_customer_pct", "discount_rate_pct"]}
        series={series}
        previous={prev}
        currency={cur}
      />
      <Sheet className="mb-4">
        <LineChart
          title={`${g} net sales`}
          unit="money"
          currency={cur}
          current={line(series, "net_sales", grain)}
          previous={line(prev, "net_sales", grain)}
          height={260}
        />
      </Sheet>
      <div className="grid gap-4 md:grid-cols-2">
        {charts.map((c) => (
          <Sheet key={c.key}>
            <LineChart
              title={c.title}
              unit={c.unit}
              currency={cur}
              current={line(series, c.key, grain)}
              previous={line(prev, c.key, grain)}
              area={c.unit !== "pct"}
              height={190}
            />
          </Sheet>
        ))}
      </div>
    </>
  );
}
