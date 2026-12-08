"use client";

import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { compact, value as fmt, type Unit } from "@/lib/format";

// Hand-built SVG charts. Rules (dataviz): one axis, 2px lines, hairline solid
// grid, current period in green over the previous one in gray, a crosshair
// that snaps to the nearest point, one tooltip listing every series, the same
// readout on keyboard focus, and a table view under every chart.

export type LinePoint = { label: string; long: string; value: number | null; partial?: boolean };

type Size = { w: number };

function useWidth<T extends HTMLElement>(): [React.RefObject<T | null>, Size] {
  const ref = useRef<T>(null);
  const [size, setSize] = useState<Size>({ w: 0 });
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setSize({ w: Math.round(e.contentRect.width) }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, size];
}

/** Clean axis ticks: 0 / 1,000 / 2,000 style steps. */
function niceScale(min: number, max: number, zero: boolean, count = 4, whole = false) {
  if (zero) min = Math.min(0, min);
  if (max === min) max = min + (Math.abs(min) || 1);
  const raw = (max - min) / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const steps = whole ? [1, 2, 5, 10] : [1, 2, 2.5, 5, 10];
  const step = steps.map((m) => m * mag).find((s) => s >= raw) ?? raw;
  const lo = Math.floor(min / step) * step;
  const hi = Math.ceil(max / step) * step;
  const ticks: number[] = [];
  for (let t = lo; t <= hi + step / 2; t += step) ticks.push(Math.round(t * 1e6) / 1e6);
  return { lo, hi, ticks };
}

function xTicks(n: number, max: number): number[] {
  if (n <= 1) return [0];
  const k = Math.min(n, max);
  const out = new Set<number>();
  for (let i = 0; i < k; i++) out.add(Math.round((i * (n - 1)) / (k - 1)));
  return [...out];
}

const M = { top: 12, right: 14, bottom: 26 };

function Legend({ items }: { items: { name: string; color: string; kind: "line" | "rect" }[] }) {
  return (
    <ul className="flex flex-wrap gap-x-4 gap-y-1 text-[13px] text-ink-2">
      {items.map((it) => (
        <li key={it.name} className="flex items-center gap-1.5">
          {it.kind === "line" ? (
            <span className="inline-block h-[2px] w-4 rounded-full" style={{ background: it.color }} />
          ) : (
            <span className="inline-block h-2.5 w-2.5 rounded-[2px]" style={{ background: it.color }} />
          )}
          {it.name}
        </li>
      ))}
    </ul>
  );
}

function Tip({ x, w, children }: { x: number; w: number; children: ReactNode }) {
  // Stays inside the chart: flips to the left of the crosshair near the right edge.
  const right = x > w - 200;
  return (
    <div
      className="tooltip pointer-events-none absolute top-0 z-10 min-w-40 rounded-lg border border-line bg-sheet px-3 py-2 text-[13px] shadow-[0_6px_20px_-8px_rgba(0,0,0,0.25)]"
      style={right ? { right: w - x + 10 } : { left: x + 10 }}
    >
      {children}
    </div>
  );
}

function TipRow({ color, name, value }: { color: string; name: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between gap-4 py-0.5">
      <span className="flex items-center gap-1.5 text-ink-2">
        <span className="inline-block h-[2px] w-3 rounded-full" style={{ background: color }} />
        {name}
      </span>
      <span className="num font-semibold text-ink">{value}</span>
    </div>
  );
}

function TableView({ caption, head, rows }: { caption: string; head: string[]; rows: (string | number)[][] }) {
  return (
    <details className="group mt-3">
      <summary className="inline-flex h-9 cursor-pointer items-center rounded-md text-[13px] font-medium text-ink-2 hover:text-ink">
        <span className="group-open:hidden">Show as table</span>
        <span className="hidden group-open:inline">Hide table</span>
      </summary>
      <div className="scroll-x mt-2 max-h-80 overflow-y-auto rounded-md border border-line">
        <table className="num w-full text-left text-[13px]">
          <caption className="sr-only">{caption}</caption>
          <thead className="sticky top-0 bg-sheet-2 text-ink-2">
            <tr>
              {head.map((h, i) => (
                <th key={h} scope="col" className={`px-3 py-2 font-medium ${i ? "text-right" : ""}`}>
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={i} className="border-t border-line">
                {r.map((c, j) => (
                  <td key={j} className={`px-3 py-1.5 ${j ? "text-right" : ""}`}>
                    {c}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

function useIndexKeys(n: number, idx: number | null, setIdx: (i: number | null) => void) {
  return (e: KeyboardEvent) => {
    if (!n) return;
    const cur = idx ?? n - 1;
    if (e.key === "ArrowRight") setIdx(Math.min(n - 1, cur + 1));
    else if (e.key === "ArrowLeft") setIdx(Math.max(0, cur - 1));
    else if (e.key === "Home") setIdx(0);
    else if (e.key === "End") setIdx(n - 1);
    else if (e.key === "Escape") setIdx(null);
    else return;
    e.preventDefault();
  };
}

// ---------------------------------------------------------------- line chart

type LineProps = {
  title: string;
  unit: Unit;
  currency?: string;
  current: LinePoint[];
  previous?: LinePoint[];
  currentName?: string;
  previousName?: string;
  height?: number;
  area?: boolean;
  zero?: boolean;
};

export function LineChart({
  title,
  unit,
  currency = "USD",
  current,
  previous = [],
  currentName = "This period",
  previousName = "Previous period",
  height = 200,
  area = true,
  zero = unit !== "pct",
}: LineProps) {
  const [ref, { w }] = useWidth<HTMLDivElement>();
  const [idx, setIdx] = useState<number | null>(null);
  const live = useId();
  const n = Math.max(current.length, previous.length);
  const vals = [...current, ...previous].map((p) => p.value).filter((v): v is number => v !== null);
  const { lo, hi, ticks } = niceScale(vals.length ? Math.min(...vals) : 0, vals.length ? Math.max(...vals) : 1, zero, 4, unit === "pct");
  const labelW = Math.max(...ticks.map((t) => compact(t, unit, currency).length)) * 7 + 10;
  const left = labelW;
  const pw = Math.max(0, w - left - M.right);
  const ph = height - M.top - M.bottom;
  const x = (i: number) => left + (n <= 1 ? pw / 2 : (i * pw) / (n - 1));
  const y = (v: number) => M.top + ph - ((v - lo) / (hi - lo || 1)) * ph;

  const path = (pts: LinePoint[]) => {
    let d = "";
    let pen = false;
    pts.forEach((p, i) => {
      if (p.value === null) return void (pen = false);
      d += `${pen ? "L" : "M"}${x(i).toFixed(1)},${y(p.value).toFixed(1)}`;
      pen = true;
    });
    return d;
  };
  const curD = path(current);
  const firstI = current.findIndex((p) => p.value !== null);
  let lastI = -1;
  current.forEach((p, i) => p.value !== null && (lastI = i));
  const areaD =
    area && firstI >= 0 ? `${curD}L${x(lastI).toFixed(1)},${y(Math.max(lo, 0))}L${x(firstI).toFixed(1)},${y(Math.max(lo, 0))}Z` : "";
  const keys = useIndexKeys(n, idx, setIdx);
  // Axis labels follow the current period (the one before can be a day longer).
  const ix = xTicks(current.length || n, w < 480 ? 3 : 6);
  const shown = idx === null ? null : { c: current[idx], p: previous[idx] };

  const onMove = (e: React.PointerEvent) => {
    const r = (e.currentTarget as SVGElement).getBoundingClientRect();
    const px = e.clientX - r.left - left;
    setIdx(Math.max(0, Math.min(n - 1, Math.round(n <= 1 ? 0 : (px / pw) * (n - 1)))));
  };

  return (
    <figure className="m-0">
      <figcaption className="mb-2 flex flex-col gap-1 sm:flex-row sm:flex-wrap sm:items-baseline sm:justify-between sm:gap-x-4">
        <span className="text-[15px] font-semibold text-ink">{title}</span>
        {previous.length > 0 ? (
          <Legend
            items={[
              { name: currentName, color: "var(--data-1)", kind: "line" },
              { name: previousName, color: "var(--data-prev)", kind: "line" },
            ]}
          />
        ) : null}
      </figcaption>
      <div ref={ref} className="relative" style={{ height }}>
        {w > 0 && (
          <svg
            width={w}
            height={height}
            role="img"
            aria-label={`${title}. Use the arrow keys to read each point.`}
            aria-describedby={live}
            tabIndex={0}
            className="block touch-pan-y outline-offset-4"
            onPointerMove={onMove}
            onPointerLeave={() => setIdx(null)}
            onFocus={() => setIdx((i) => i ?? n - 1)}
            onBlur={() => setIdx(null)}
            onKeyDown={keys}
          >
            {ticks.map((t) => (
              <g key={t}>
                <line x1={left} x2={w - M.right} y1={y(t)} y2={y(t)} stroke={t === 0 ? "var(--axis)" : "var(--line)"} />
                <text x={left - 8} y={y(t)} dy="0.32em" textAnchor="end" className="num fill-ink-2 text-[11px]">
                  {compact(t, unit, currency)}
                </text>
              </g>
            ))}
            {ix.map((i) => {
              const lab = (current[i] ?? previous[i])?.label ?? "";
              const anchor = i === 0 && n > 1 ? "start" : i === ix[ix.length - 1] && n > 1 ? "end" : "middle";
              return (
                <text key={i} x={x(i)} y={height - 6} textAnchor={anchor} className="fill-ink-2 text-[11px]">
                  {lab}
                </text>
              );
            })}
            {areaD && <path d={areaD} fill="var(--data-1)" fillOpacity={0.1} />}
            {previous.length > 0 && (
              <path d={path(previous)} fill="none" stroke="var(--data-prev)" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
            )}
            <path d={curD} fill="none" stroke="var(--data-1)" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
            {lastI >= 0 && idx === null && (
              <circle cx={x(lastI)} cy={y(current[lastI].value as number)} r={4} fill="var(--data-1)" stroke="var(--sheet)" strokeWidth={2} />
            )}
            {idx !== null && (
              <g>
                <line x1={x(idx)} x2={x(idx)} y1={M.top} y2={M.top + ph} stroke="var(--axis)" />
                {previous[idx]?.value != null && (
                  <circle cx={x(idx)} cy={y(previous[idx].value as number)} r={4} fill="var(--data-prev)" stroke="var(--sheet)" strokeWidth={2} />
                )}
                {current[idx]?.value != null && (
                  <circle cx={x(idx)} cy={y(current[idx].value as number)} r={4} fill="var(--data-1)" stroke="var(--sheet)" strokeWidth={2} />
                )}
              </g>
            )}
            {/* Hit area: the whole plot, so the reader aims at a date, not a line. */}
            <rect x={left} y={0} width={pw} height={height} fill="transparent" />
          </svg>
        )}
        {shown && idx !== null && w > 0 && (
          <Tip x={x(idx)} w={w}>
            {shown.c && (
              <>
                <div className="mb-1 text-ink-2">
                  {shown.c.long}
                  {shown.c.partial ? " (partial)" : ""}
                </div>
                <TipRow color="var(--data-1)" name={currentName} value={fmt(shown.c.value, unit, currency)} />
              </>
            )}
            {shown.p && (
              <>
                {previous.length > 0 && <div className="mt-1.5 text-ink-2">{shown.p.long}</div>}
                <TipRow color="var(--data-prev)" name={previousName} value={fmt(shown.p.value, unit, currency)} />
              </>
            )}
          </Tip>
        )}
        <p id={live} className="sr-only" aria-live="polite">
          {shown?.c ? `${shown.c.long}: ${fmt(shown.c.value, unit, currency)}` : ""}
          {shown?.p ? `. ${previousName}, ${shown.p.long}: ${fmt(shown.p.value, unit, currency)}` : ""}
        </p>
      </div>
      <TableView
        caption={title}
        head={previous.length ? ["Date", currentName, "Compared with", previousName] : ["Date", title]}
        rows={Array.from({ length: n }, (_, i) =>
          previous.length
            ? [current[i]?.long ?? "", fmt(current[i]?.value ?? null, unit, currency), previous[i]?.long ?? "", fmt(previous[i]?.value ?? null, unit, currency)]
            : [current[i]?.long ?? "", fmt(current[i]?.value ?? null, unit, currency)],
        )}
      />
    </figure>
  );
}

// ---------------------------------------------------------------- stacked columns

export type StackPoint = { label: string; long: string; a: number; b: number; partial?: boolean };

type StackProps = {
  title: string;
  aName: string;
  bName: string;
  points: StackPoint[];
  height?: number;
};

/** Two parts of one count over time (new and returning orders). */
export function StackedColumns({ title, aName, bName, points, height = 220 }: StackProps) {
  const [ref, { w }] = useWidth<HTMLDivElement>();
  const [idx, setIdx] = useState<number | null>(null);
  const live = useId();
  const n = points.length;
  const { lo, hi, ticks } = niceScale(0, Math.max(1, ...points.map((p) => p.a + p.b)), true);
  const left = Math.max(...ticks.map((t) => compact(t, "count").length)) * 7 + 10;
  const pw = Math.max(0, w - left - M.right);
  const ph = height - M.top - M.bottom;
  const band = n ? pw / n : 0;
  const bw = Math.max(2, Math.min(24, band * 0.62));
  const y = (v: number) => M.top + ph - ((v - lo) / (hi - lo || 1)) * ph;
  const cx = (i: number) => left + band * i + band / 2;
  const keys = useIndexKeys(n, idx, setIdx);
  const ix = xTicks(n, w < 480 ? 3 : 6);
  const r = Math.min(4, bw / 2);
  const GAP = 2;

  // A column with a rounded top and a square base.
  const col = (x0: number, y0: number, y1: number, round: boolean) => {
    const h = y1 - y0;
    if (h <= 0) return "";
    const rr = round ? Math.min(r, h) : 0;
    return `M${x0},${y1}V${y0 + rr}${rr ? `Q${x0},${y0} ${x0 + rr},${y0}` : ""}H${x0 + bw - rr}${
      rr ? `Q${x0 + bw},${y0} ${x0 + bw},${y0 + rr}` : ""
    }V${y1}Z`;
  };

  const shown = idx === null ? null : points[idx];

  return (
    <figure className="m-0">
      <figcaption className="mb-2 flex flex-col gap-1 sm:flex-row sm:flex-wrap sm:items-baseline sm:justify-between sm:gap-x-4">
        <span className="text-[15px] font-semibold text-ink">{title}</span>
        <Legend
          items={[
            { name: aName, color: "var(--data-1)", kind: "rect" },
            { name: bName, color: "var(--data-2)", kind: "rect" },
          ]}
        />
      </figcaption>
      <div ref={ref} className="relative" style={{ height }}>
        {w > 0 && (
          <svg
            width={w}
            height={height}
            role="img"
            aria-label={`${title}. Use the arrow keys to read each column.`}
            aria-describedby={live}
            tabIndex={0}
            className="block touch-pan-y outline-offset-4"
            onPointerMove={(e) => {
              const rect = (e.currentTarget as SVGElement).getBoundingClientRect();
              const i = Math.floor((e.clientX - rect.left - left) / (band || 1));
              setIdx(i >= 0 && i < n ? i : null);
            }}
            onPointerLeave={() => setIdx(null)}
            onFocus={() => setIdx((i) => i ?? n - 1)}
            onBlur={() => setIdx(null)}
            onKeyDown={keys}
          >
            {ticks.map((t) => (
              <g key={t}>
                <line x1={left} x2={w - M.right} y1={y(t)} y2={y(t)} stroke={t === 0 ? "var(--axis)" : "var(--line)"} />
                <text x={left - 8} y={y(t)} dy="0.32em" textAnchor="end" className="num fill-ink-2 text-[11px]">
                  {compact(t, "count")}
                </text>
              </g>
            ))}
            {ix.map((i) => (
              <text
                key={i}
                x={cx(i)}
                y={height - 6}
                textAnchor={i === 0 && n > 2 ? "start" : i === n - 1 && n > 2 ? "end" : "middle"}
                className="fill-ink-2 text-[11px]"
              >
                {points[i]?.label}
              </text>
            ))}
            {points.map((p, i) => {
              const x0 = cx(i) - bw / 2;
              const base = y(0);
              const ya = y(p.a);
              const yb = y(p.a + p.b);
              const dim = idx !== null && idx !== i;
              return (
                <g key={i} opacity={dim ? 0.55 : 1}>
                  <path d={col(x0, ya, base, p.b === 0)} fill="var(--data-1)" />
                  {p.b > 0 && <path d={col(x0, yb, ya - (p.a > 0 ? GAP : 0), true)} fill="var(--data-2)" />}
                </g>
              );
            })}
          </svg>
        )}
        {shown && idx !== null && w > 0 && (
          <Tip x={cx(idx)} w={w}>
            <div className="mb-1 text-ink-2">
              {shown.long}
              {shown.partial ? " (partial)" : ""}
            </div>
            <TipRow color="var(--data-2)" name={bName} value={fmt(shown.b, "count")} />
            <TipRow color="var(--data-1)" name={aName} value={fmt(shown.a, "count")} />
          </Tip>
        )}
        <p id={live} className="sr-only" aria-live="polite">
          {shown ? `${shown.long}: ${aName} ${shown.a}, ${bName} ${shown.b}` : ""}
        </p>
      </div>
      <TableView
        caption={title}
        head={["Date", aName, bName]}
        rows={points.map((p) => [p.long, fmt(p.a, "count"), fmt(p.b, "count")])}
      />
    </figure>
  );
}
