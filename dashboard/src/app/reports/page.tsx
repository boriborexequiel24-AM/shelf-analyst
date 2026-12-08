import { PageHead, Sheet } from "@/components/ui";
import { getReports } from "@/lib/data";
import { longDate, shortDate } from "@/lib/format";
import type { PulseSummary, Report, WeeklySummary } from "@/lib/types";

export const dynamic = "force-dynamic";
export const metadata = { title: "Reports" };

const isWeekly = (s: Report["summary"]): s is WeeklySummary => !!s && "what_happened" in s;

// One entry per report day (or week): a report sent again by hand, or a test send, would
// otherwise repeat. A send whose write-up was kept wins, then the scheduled send (the one
// the owner got), then the latest. Input is newest first and the order is kept.
function onePerReport(runs: Report[]): Report[] {
  const rank = (r: Report) => (r.summary ? 2 : 0) + (r.manual ? 0 : 1);
  const chosen = new Map<string, Report>();
  for (const r of runs) {
    const key = `${r.kind}:${r.report_date}`;
    const had = chosen.get(key);
    if (!had || rank(r) > rank(had)) chosen.set(key, r);
  }
  const keep = new Set(chosen.values());
  return runs.filter((r) => keep.has(r));
}

export default async function Reports() {
  const { store, reports: sent } = await getReports();
  const reports = onePerReport(sent);
  const latestWeekly = reports.find((r) => r.kind === "weekly_report" && r.summary);
  const rest = reports.filter((r) => r !== latestWeekly);

  return (
    <>
      <PageHead title="Reports" store={store} />
      <p className="mb-6 max-w-[65ch] text-[17px] leading-snug text-ink">
        The daily pulse and the Monday report, as they were sent.{" "}
        <span className="text-ink-2">Every number in a write-up was checked against the data before it went out.</span>
      </p>

      {latestWeekly && isWeekly(latestWeekly.summary) && (
        <Sheet className="mb-4">
          <h2 className="max-w-[60ch] text-[21px] font-semibold leading-snug tracking-[-0.01em] text-ink">{latestWeekly.summary.headline}</h2>
          <p className="mb-4 mt-1 text-[14px] text-ink-2">Latest weekly report, for the week of {shortDate(latestWeekly.report_date, 0)}</p>
          <Weekly s={latestWeekly.summary} />
          <Source r={latestWeekly} />
        </Sheet>
      )}

      <Sheet title="Sent reports">
        {rest.length === 0 ? (
          <p className="text-[14px] text-ink-2">
            Reports are kept here from the day the dashboard was set up. The next daily pulse will be the first.
          </p>
        ) : (
          <ul className="flex flex-col">
            {rest.map((r) => (
              <li key={r.id} className="border-t border-line first:border-0">
                <details className="group">
                  <summary className="press -mx-2 flex min-h-12 cursor-pointer list-none items-center gap-3 rounded-md px-2 py-2 hover:bg-sheet-2 [&::-webkit-details-marker]:hidden">
                    <span
                      className={`shrink-0 rounded-full px-2 py-0.5 text-[12px] font-semibold ${
                        r.kind === "weekly_report" ? "bg-brand text-brand-ink" : "bg-brand-wash text-brand"
                      }`}
                    >
                      {r.kind === "weekly_report" ? "Weekly" : "Daily"}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium text-ink">{r.summary?.headline ?? r.subject ?? "Report"}</span>
                      <span className="block text-[12px] text-ink-2">
                        {r.kind === "weekly_report" ? `Week of ${shortDate(r.report_date, 0)}` : longDate(r.report_date)}
                        {r.manual ? ", sent by hand" : ""}
                      </span>
                    </span>
                    <span className="shrink-0 text-[13px] text-ink-2 group-open:hidden">Read</span>
                    <span className="hidden shrink-0 text-[13px] text-ink-2 group-open:inline">Close</span>
                  </summary>
                  <div className="pb-4 pl-0 pt-1 sm:pl-[4.5rem]">
                    {!r.summary ? (
                      <p className="text-[14px] text-ink-2">
                        Sent with the subject &ldquo;{r.subject}&rdquo;. The write-up itself was not kept: this report went out before the archive started.
                      </p>
                    ) : isWeekly(r.summary) ? (
                      <Weekly s={r.summary} />
                    ) : (
                      <Pulse s={r.summary} />
                    )}
                    {r.summary && <Source r={r} />}
                  </div>
                </details>
              </li>
            ))}
          </ul>
        )}
      </Sheet>
    </>
  );
}

function Block({ title, items }: { title: string; items: string[] }) {
  if (!items.length) return null;
  return (
    <div>
      <h3 className="mb-1.5 text-[14px] font-semibold text-ink">{title}</h3>
      <ul className="flex max-w-[70ch] list-disc flex-col gap-1.5 pl-5 text-[15px] leading-relaxed text-ink marker:text-ink-2">
        {items.map((t, i) => (
          <li key={i}>{t}</li>
        ))}
      </ul>
    </div>
  );
}

function Weekly({ s }: { s: WeeklySummary }) {
  return (
    <div className="flex flex-col gap-5">
      <Block title="What happened" items={s.what_happened} />
      <Block title="Why it likely happened" items={s.why} />
      {s.what_to_do.length > 0 && (
        <div className="rounded-lg border border-line bg-brand-wash p-4">
          <Block title="What to do this week" items={s.what_to_do} />
        </div>
      )}
    </div>
  );
}

function Pulse({ s }: { s: PulseSummary }) {
  return (
    <div className="flex flex-col gap-3">
      <Block title="Highlights" items={s.highlights} />
      {s.action && (
        <p className="max-w-[70ch] rounded-lg border border-line bg-brand-wash px-4 py-3 text-[15px] text-ink">
          <span className="font-semibold">Today: </span>
          {s.action}
        </p>
      )}
    </div>
  );
}

function Source({ r }: { r: Report }) {
  return (
    <p className="mt-4 text-[12px] text-ink-2">
      {r.summary_source === "ai" ? "Written by AI from the checked numbers" : "Written by code from the numbers"}
      {r.data_through ? `, data through ${shortDate(r.data_through, 0)}` : ""}.
    </p>
  );
}
