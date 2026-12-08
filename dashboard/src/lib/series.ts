import { bucketLabel } from "./format";
import type { Grain, Point } from "./types";
import type { LinePoint, StackPoint } from "@/components/charts";

/** One field of a SQL series as chart points (labels only; the values are SQL's). */
export function line(series: Point[], key: keyof Point, grain: Grain): LinePoint[] {
  return series.map((p) => ({
    label: bucketLabel(p.bucket, grain),
    long: grain === "day" ? bucketLabel(p.bucket, grain, true) : `${bucketLabel(p.bucket, grain, true)}`,
    value: (p[key] as number | null) ?? null,
    partial: p.partial,
  }));
}

export function stack(series: Point[], grain: Grain): StackPoint[] {
  return series.map((p) => ({
    label: bucketLabel(p.bucket, grain),
    long: bucketLabel(p.bucket, grain, true),
    a: p.new_customer_orders,
    b: p.returning_orders,
    partial: p.partial,
  }));
}

export const grainWord = (g: Grain) => (g === "day" ? "Daily" : g === "week" ? "Weekly" : "Monthly");
