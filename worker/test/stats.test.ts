import { expect, test } from "vitest";
import * as st from "../src/stats";

const day = (date: string, data: Record<string, st.Value>, complete = true): st.Day => ({ date, complete, data });
const run = (date: string, km: number, s: number, more = {}): st.Run => ({ id: date, date, data: { distance_km: km, duration_s: s, ...more } });

test("missing values are left out of an average, zeros are not", () => {
  const days = [day("2026-01-01", { steps: 0 }), day("2026-01-02", { steps: null }), day("2026-01-03", { steps: 100 })];
  expect(st.summarize(days, "steps")).toEqual({ avg: 50, min: 0, max: 100, days_with_data: 2 });
  expect(st.summarize(days, "vo2max")).toBeNull();
});

test("comparison ignores unfinished days and says so", () => {
  const a = { start: "2026-02-01", end: "2026-02-03" }, b = { start: "2026-01-01", end: "2026-01-03" };
  const r = st.compare(a, b,
    [day("2026-02-01", { body_battery_high: 60 }), day("2026-02-02", { body_battery_high: 80 }), day("2026-02-03", { body_battery_high: 5 }, false)],
    ["01", "02", "03"].map((d) => day(`2026-01-${d}`, { body_battery_high: 50 })), ["body_battery_high"]);
  expect(r.metrics[0]).toMatchObject({ change_a_minus_b: 20, change_pct: 40 });
  expect(r.warnings).toHaveLength(1);
  expect(r.warnings[0]).toContain("Period A has 2 complete days of 3");
});

test("comparison flags unequal and overlapping periods, and copes with no data", () => {
  const r = st.compare({ start: "2026-01-01", end: "2026-01-31" }, { start: "2026-01-20", end: "2026-02-28" }, [], [], ["steps"]);
  expect(r.warnings.join(" ")).toMatch(/differ in length \(31 and 40 days\).*overlap/s);
  expect(r.metrics[0]).toMatchObject({ a: null, b: null, change_a_minus_b: null, change_pct: null });
});

test("text metrics are counted", () => {
  const p = { start: "2026-01-01", end: "2026-01-02" };
  const r = st.compare(p, p, [day("2026-01-01", { hrv_status: "BALANCED" }), day("2026-01-02", { hrv_status: "BALANCED" })], [], ["hrv_status"]);
  expect(r.metrics[0]).toMatchObject({ a: { BALANCED: 2 }, b: {} });
});

test("pace is total time over total distance; the rest is weighted by time", () => {
  const s = st.summarizeRuns([run("2026-01-01", 1, 200, { avg_hr: 180 }), run("2026-01-02", 9, 3600, { avg_hr: 140 }), run("2026-01-03", 1, 300)]);
  expect(s).toMatchObject({ runs: 3, distance_km: 11, pace_s_per_km: 373, avg_hr: 142 });
  expect(st.summarizeRuns([])).toBeNull();
});

test("ride speed is total distance over moving time, and a ride that never moved is ignored", () => {
  const s = st.summarizeRides([run("2026-01-01", 10, 1800), run("2026-01-02", 40, 7200), run("2026-01-03", 0, 0)]);
  expect(s).toMatchObject({ rides: 3, distance_km: 50, longest_km: 40, speed_kmh: 20 });
  expect(st.summarizeRides([])).toBeNull();
});

test("weeks start on Monday, across a year end", () => {
  expect(st.bucketOf("2027-01-03", "week")).toBe("2026-12-28");
  expect(st.bucketOf("2026-12-28", "week")).toBe("2026-12-28");
  expect(st.bucketOf("2027-01-03", "month")).toBe("2027-01");
});

test("dates are validated and spans cross daylight saving", () => {
  expect(["2026-02-29", "2026-1-1", "nope"].map(st.isDate)).toEqual([false, false, false]);
  expect(st.spanDays("2026-03-07", "2026-03-09")).toBe(3);
  expect(st.dates("2026-10-31", "2026-11-02")).toEqual(["2026-10-31", "2026-11-01", "2026-11-02"]);
});

test("unknown metric names are refused with the list of valid ones", () => {
  expect(() => st.pickDaily(["bodybattery"])).toThrow(/Available: body_battery_high/);
  expect(st.CORE_DAILY.every((m) => m in st.DAILY)).toBe(true);
});
