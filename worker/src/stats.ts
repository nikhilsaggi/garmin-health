// Pure calculations over stored records. A missing value is null, never 0.
import metricsJson from "../../metrics.json";

export type Value = number | string | null;
export interface Metric { unit: string; label: string; better: string | null; group?: string }
export interface Day { date: string; complete: boolean; data: Record<string, Value> }
export interface Run { id: string; date: string; data: Record<string, Value> }

export const DAILY = metricsJson.daily as Record<string, Metric>;
export const RUN = metricsJson.run as Record<string, Metric>;
export const RIDE = metricsJson.ride as Record<string, Metric>;
export const GROUPS = ["recovery", "sleep", "training", "fitness", "activity"] as const;

export const CORE_DAILY = [
  "body_battery_high", "body_battery_low", "stress_avg", "resting_hr", "hrv_last_night",
  "training_readiness", "sleep_score", "sleep_h", "acute_load", "vo2max", "steps",
];

const DAY_MS = 86_400_000;
export const addDays = (d: string, n: number) =>
  new Date(Date.parse(d) + n * DAY_MS).toISOString().slice(0, 10);
export const spanDays = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / DAY_MS) + 1;

export function isDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const t = Date.parse(s);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === s;
}

export function dates(a: string, b: string): string[] {
  return Array.from({ length: Math.max(0, spanDays(a, b)) }, (_, i) => addDays(a, i));
}

export function round(x: number, digits = 1): number {
  const f = 10 ** digits;
  return Math.round(x * f) / f;
}

const isNum = (v: Value | undefined): v is number => typeof v === "number";

export function units(names: string[], table: Record<string, Metric>) {
  return Object.fromEntries(names.map((n) => [n, `${table[n].label} (${table[n].unit})`]));
}

/** Names asked for, or a group's, or the short default list. Throws on an unknown name. */
export function pickDaily(metrics?: string[], group?: string): string[] {
  if (metrics?.length) {
    const bad = metrics.filter((m) => !(m in DAILY));
    if (bad.length) throw new Error(`Unknown metrics: ${bad.join(", ")}. Available: ${Object.keys(DAILY).join(", ")}`);
    return metrics;
  }
  if (group) return Object.keys(DAILY).filter((m) => DAILY[m].group === group);
  return CORE_DAILY;
}

export interface Summary { avg: number; min: number; max: number; days_with_data: number }

export function summarize(days: Day[], metric: string): Summary | null {
  const xs = days.map((d) => d.data[metric]).filter(isNum);
  if (!xs.length) return null;
  return {
    avg: round(xs.reduce((a, b) => a + b, 0) / xs.length, 2),
    min: Math.min(...xs),
    max: Math.max(...xs),
    days_with_data: xs.length,
  };
}

/** Start of the bucket a date belongs to. Weeks start on Monday. */
export function bucketOf(date: string, by: "week" | "month"): string {
  if (by === "month") return date.slice(0, 7);
  return addDays(date, -((new Date(Date.parse(date)).getUTCDay() + 6) % 7));
}

export function byBucket<T extends { date: string }>(items: T[], by: "week" | "month"): [string, T[]][] {
  const out = new Map<string, T[]>();
  for (const it of items) {
    const k = bucketOf(it.date, by);
    out.set(k, [...(out.get(k) ?? []), it]);
  }
  return [...out].sort(([a], [b]) => (a < b ? -1 : 1));
}

const total = (rs: Run[], k: string) => rs.reduce((a, r) => a + (isNum(r.data[k]) ? (r.data[k] as number) : 0), 0);

/** Average weighted by how long each activity lasted. */
function weighted(rs: Run[], k: string, digits = 0): number | null {
  let sum = 0, w = 0;
  for (const r of rs) {
    const v = r.data[k], t = r.data.duration_s;
    if (isNum(v) && isNum(t)) { sum += v * t; w += t; }
  }
  return w ? round(sum / w, digits) : null;
}

/** Distance and time over the activities that have both. */
function distanceAndTime(rs: Run[]) {
  const both = rs.filter((r) => isNum(r.data.distance_km) && isNum(r.data.duration_s) && r.data.distance_km > 0 && r.data.duration_s > 0);
  return { km: total(both, "distance_km"), s: total(both, "duration_s") };
}

export function summarizeRuns(runs: Run[]) {
  if (!runs.length) return null;
  const { km, s } = distanceAndTime(runs);
  return {
    runs: runs.length,
    distance_km: round(total(runs, "distance_km")),
    duration_s: Math.round(total(runs, "duration_s")),
    pace_s_per_km: km ? Math.round(s / km) : null,
    avg_hr: weighted(runs, "avg_hr"),
    cadence_spm: weighted(runs, "cadence_spm"),
    stride_length_cm: weighted(runs, "stride_length_cm"),
    ground_contact_ms: weighted(runs, "ground_contact_ms"),
    vertical_ratio_pct: weighted(runs, "vertical_ratio_pct", 1),
    power_w: weighted(runs, "power_w"),
    training_load: Math.round(total(runs, "training_load")),
  };
}

export function summarizeRides(rides: Run[]) {
  if (!rides.length) return null;
  const { km, s } = distanceAndTime(rides);
  return {
    rides: rides.length,
    distance_km: round(total(rides, "distance_km")),
    longest_km: Math.max(...rides.map((r) => (isNum(r.data.distance_km) ? r.data.distance_km : 0))),
    duration_s: Math.round(total(rides, "duration_s")),
    speed_kmh: s ? round((km / s) * 3600) : null,
    elevation_gain_m: Math.round(total(rides, "elevation_gain_m")),
    avg_hr: weighted(rides, "avg_hr"),
    calories: Math.round(total(rides, "calories")),
    training_load: Math.round(total(rides, "training_load")),
  };
}

export interface Period { start: string; end: string }

/** Compare two periods on settled days only, and say where the comparison is weak. */
export function compare(a: Period, b: Period, daysA: Day[], daysB: Day[], metrics: string[]) {
  const okA = daysA.filter((d) => d.complete), okB = daysB.filter((d) => d.complete);
  const lenA = spanDays(a.start, a.end), lenB = spanDays(b.start, b.end);
  const warnings: string[] = [];
  if (lenA !== lenB) warnings.push(`Periods differ in length (${lenA} and ${lenB} days). Averages are per day; do not compare totals.`);
  for (const [name, ok, len] of [["A", okA, lenA], ["B", okB, lenB]] as const) {
    if (ok.length < len) warnings.push(`Period ${name} has ${ok.length} complete days of ${len}; missing or unfinished days are left out, not counted as zero.`);
  }
  if (a.start <= b.end && b.start <= a.end) warnings.push("The periods overlap.");
  const out = metrics.map((m) => {
    const label = DAILY[m].label, unit = DAILY[m].unit;
    if (unit === "text") {
      const tally = (ds: Day[]) => {
        const n: Record<string, number> = {};
        for (const d of ds) if (d.data[m] != null) n[String(d.data[m])] = (n[String(d.data[m])] ?? 0) + 1;
        return n;
      };
      return { metric: m, label, unit, a: tally(okA), b: tally(okB) };
    }
    const sa = summarize(okA, m), sb = summarize(okB, m);
    const change = sa && sb ? round(sa.avg - sb.avg, 2) : null;
    return {
      metric: m, label, unit, better: DAILY[m].better, a: sa, b: sb,
      change_a_minus_b: change,
      change_pct: change !== null && sb && sb.avg !== 0 ? round((change / sb.avg) * 100) : null,
    };
  });
  return { warnings, metrics: out };
}
