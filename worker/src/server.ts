import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import * as data from "./data";
import * as st from "./stats";

const MAX_SPAN = 800;
const date = z.string().refine(st.isDate, "Use a real date as YYYY-MM-DD");
const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const json = (v: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(v) }] });

function checkSpan(a: string, b: string) {
  if (a > b) throw new Error(`Start ${a} is after end ${b}.`);
  if (st.spanDays(a, b) > MAX_SPAN) throw new Error(`Ask for at most ${MAX_SPAN} days at a time.`);
}

/** Tool errors are returned as text so Claude can correct the call. */
const guard = <A>(fn: (a: A) => Promise<unknown>) => async (a: A) => {
  try {
    return json(await fn(a));
  } catch (e) {
    return { ...json({ error: e instanceof Error ? e.message : "Failed" }), isError: true };
  }
};

export function buildServer(env: Env): McpServer {
  const db = env.DB;
  const server = new McpServer(
    { name: "garmin-health", version: "0.1.0" },
    {
      instructions:
        "One person's Garmin watch data: daily recovery, sleep, training and fitness, plus runs with form metrics and laps, and bike rides. " +
        "Call data_coverage first to learn which dates exist. A missing value was not measured; never read it as zero. " +
        "Days marked incomplete were uploaded before they ended. Run averages mix easy and hard runs, so compare similar runs before " +
        "calling a pace change progress. These are watch estimates, not medical measurements.",
    },
  );

  server.registerTool("data_coverage", {
    title: "Data coverage",
    description: "Which dates and metrics are available, and when data was last uploaded. Call this first.",
    inputSchema: z.object({}),
    annotations: readOnly,
  }, guard(async () => ({
    ...(await data.coverage(db)),
    daily_metrics: Object.fromEntries(st.GROUPS.map((g) => [g, st.units(st.pickDaily(undefined, g), st.DAILY)])),
    run_metrics: st.units(Object.keys(st.RUN), st.RUN),
    ride_metrics: st.units(Object.keys(st.RIDE), st.RIDE),
  })));

  server.registerTool("daily_metrics", {
    title: "Daily metrics",
    description:
      "Body Battery, stress, resting heart rate, HRV, training readiness, sleep, training load, VO2 max, fitness age and what drives it, race predictions and steps, " +
      "per day or averaged by week or month. Give metric names, or a group, or neither for a short default list. Use week or month beyond about 60 days.",
    inputSchema: z.object({
      start: date, end: date,
      metrics: z.array(z.string()).optional(),
      group: z.enum(st.GROUPS).optional(),
      by: z.enum(["day", "week", "month"]).default("day"),
    }),
    annotations: readOnly,
  }, guard(async ({ start, end, metrics, group, by }) => {
    checkSpan(start, end);
    const names = st.pickDaily(metrics, group);
    const days = await data.loadDays(db, start, end);
    const have = new Set(days.map((d) => d.date));
    const missing = st.dates(start, end).filter((d) => !have.has(d));
    const note = {
      units: st.units(names, st.DAILY),
      days_found: days.length,
      days_requested: st.spanDays(start, end),
      missing_days: missing.length > 20 ? `${missing.length} days, ${missing[0]} to ${missing.at(-1)}` : missing,
      incomplete_days: days.filter((d) => !d.complete).map((d) => d.date),
    };
    if (by === "day") {
      return { ...note, columns: ["date", ...names], rows: days.map((d) => [d.date, ...names.map((n) => d.data[n] ?? null)]) };
    }
    const numeric = names.filter((n) => st.DAILY[n].unit !== "text");
    return {
      ...note,
      averaged_over: "complete days only",
      columns: [by, "complete_days", ...numeric],
      rows: st.byBucket(days.filter((d) => d.complete), by).map(([k, ds]) => [k, ds.length, ...numeric.map((n) => st.summarize(ds, n)?.avg ?? null)]),
    };
  }));

  server.registerTool("compare_periods", {
    title: "Compare two periods",
    description:
      "Compare daily metrics, running and cycling between period A (usually the recent one) and period B. Changes are A minus B. " +
      "For a month in progress, compare the same number of days from the earlier month. Always pass on the warnings.",
    inputSchema: z.object({
      a_start: date, a_end: date, b_start: date, b_end: date,
      metrics: z.array(z.string()).optional(),
      group: z.enum(st.GROUPS).optional(),
    }),
    annotations: readOnly,
  }, guard(async (q) => {
    checkSpan(q.a_start, q.a_end);
    checkSpan(q.b_start, q.b_end);
    const [da, dbb, ra, rb, ca, cb] = await Promise.all([
      data.loadDays(db, q.a_start, q.a_end), data.loadDays(db, q.b_start, q.b_end),
      data.loadRuns(db, q.a_start, q.a_end), data.loadRuns(db, q.b_start, q.b_end),
      data.loadRides(db, q.a_start, q.a_end), data.loadRides(db, q.b_start, q.b_end),
    ]);
    const a = { start: q.a_start, end: q.a_end }, b = { start: q.b_start, end: q.b_end };
    return {
      a, b,
      ...st.compare(a, b, da, dbb, st.pickDaily(q.metrics, q.group)),
      running: { a: st.summarizeRuns(ra), b: st.summarizeRuns(rb), note: "Totals, and averages weighted by running time. Null means no runs." },
      cycling: { a: st.summarizeRides(ca), b: st.summarizeRides(cb), note: "Totals, and speed while moving. Null means no rides." },
    };
  }));

  server.registerTool("list_runs", {
    title: "Runs and running trends",
    description:
      "Every run in a date range with pace, heart rate, cadence, stride length, ground contact, vertical oscillation, power, " +
      "training effect and time in zones, plus weekly or monthly totals for trends.",
    inputSchema: z.object({ start: date, end: date, totals_by: z.enum(["week", "month"]).default("month") }),
    annotations: readOnly,
  }, guard(async ({ start, end, totals_by }) => {
    checkSpan(start, end);
    const runs = await data.loadRuns(db, start, end);
    const names = Object.keys(st.RUN);
    return {
      units: st.units(names, st.RUN),
      overall: st.summarizeRuns(runs),
      totals: st.byBucket(runs, totals_by).map(([k, rs]) => ({ [totals_by]: k, ...st.summarizeRuns(rs) })),
      columns: ["id", "start_local", "type", ...names],
      rows: runs.map((r) => [r.id, r.data.start_local, r.data.type, ...names.map((n) => r.data[n] ?? null)]),
    };
  }));

  server.registerTool("list_rides", {
    title: "Bike rides and cycling trends",
    description:
      "Every bike ride in a date range with distance, moving time, speed, heart rate, climbing, training load and time in zones, " +
      "plus weekly or monthly totals. Short city trips and long rides are both included, so check distance before comparing speed.",
    inputSchema: z.object({ start: date, end: date, totals_by: z.enum(["week", "month"]).default("month") }),
    annotations: readOnly,
  }, guard(async ({ start, end, totals_by }) => {
    checkSpan(start, end);
    const rides = await data.loadRides(db, start, end);
    const names = Object.keys(st.RIDE);
    return {
      units: st.units(names, st.RIDE),
      overall: st.summarizeRides(rides),
      totals: st.byBucket(rides, totals_by).map(([k, rs]) => ({ [totals_by]: k, ...st.summarizeRides(rs) })),
      columns: ["id", "start_local", "type", ...names],
      rows: rides.map((r) => [r.id, r.data.start_local, r.data.type, ...names.map((n) => r.data[n] ?? null)]),
    };
  }));

  server.registerTool("run_detail", {
    title: "One run in detail",
    description: "One run with every metric for each lap. Take the id from list_runs.",
    inputSchema: z.object({ id: z.string() }),
    annotations: readOnly,
  }, guard(async ({ id }) => {
    const run = await data.loadRun(db, id);
    if (!run) throw new Error(`No run with id ${id}. Call list_runs for ids.`);
    return { units: st.units(Object.keys(st.RUN), st.RUN), run };
  }));

  return server;
}
