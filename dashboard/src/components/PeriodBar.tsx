"use client";

import { useState } from "react";
import { usePathname } from "next/navigation";
import { CalendarRange } from "lucide-react";
import { PRESETS, periodSearch, type PeriodQuery } from "@/lib/period";
import { useGo } from "./Pending";

type Props = { query: PeriodQuery; historyStarts: string; dataThrough: string; from: string; to: string };

/** One row above everything it scopes: the presets, then a custom range. */
export function PeriodBar({ query, historyStarts, dataThrough, from, to }: Props) {
  const path = usePathname();
  const go = useGo();
  const custom = query.period === "custom";
  const [open, setOpen] = useState(custom);
  const [a, setA] = useState(from);
  const [b, setB] = useState(to);
  const bad = !a || !b || a > b;

  const chip = (active: boolean) =>
    `press inline-flex h-10 items-center gap-1.5 rounded-md border px-3 text-[14px] font-medium whitespace-nowrap ${
      active
        ? "border-accent bg-accent text-accent-ink"
        : "border-line bg-sheet text-ink hover:border-axis"
    }`;

  return (
    <div className="flex flex-col gap-3">
      <div className="scroll-x no-bar -mx-4 px-4 sm:mx-0 sm:px-0">
        <div role="group" aria-label="Period" className="flex gap-2">
          {PRESETS.map((p) => {
            const href = `${path}${periodSearch({ period: p.id })}`;
            const active = query.period === p.id;
            return (
              <a
                key={p.id}
                href={href}
                aria-current={active ? "true" : undefined}
                className={chip(active)}
                onClick={(e) => {
                  if (e.metaKey || e.ctrlKey || e.shiftKey) return;
                  e.preventDefault();
                  setOpen(false);
                  go(href);
                }}
              >
                {p.label}
              </a>
            );
          })}
          <button
            type="button"
            className={chip(custom)}
            aria-expanded={open}
            aria-controls="custom-range"
            onClick={() => setOpen((o) => !o)}
          >
            <CalendarRange size={16} strokeWidth={1.75} aria-hidden="true" />
            Custom
          </button>
        </div>
      </div>
      {open && (
        <form
          id="custom-range"
          className="flex flex-wrap items-end gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (!bad) go(`${path}${periodSearch({ period: "custom", from: a, to: b })}`);
          }}
        >
          <label className="flex flex-col gap-1 text-[13px] font-medium text-ink-2">
            From
            <input
              type="date"
              value={a}
              min={historyStarts}
              max={dataThrough}
              onChange={(e) => setA(e.target.value)}
              className="num h-10 rounded-md border border-line bg-sheet px-2 text-[15px] text-ink"
            />
          </label>
          <label className="flex flex-col gap-1 text-[13px] font-medium text-ink-2">
            To
            <input
              type="date"
              value={b}
              min={historyStarts}
              max={dataThrough}
              onChange={(e) => setB(e.target.value)}
              className="num h-10 rounded-md border border-line bg-sheet px-2 text-[15px] text-ink"
            />
          </label>
          <button
            type="submit"
            disabled={bad}
            className="press h-10 rounded-md bg-accent px-4 text-[14px] font-semibold text-accent-ink hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-50"
          >
            Show this range
          </button>
          {a && b && a > b && <p className="w-full text-[13px] text-down">The start date is after the end date.</p>}
        </form>
      )}
    </div>
  );
}
