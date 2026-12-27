// Read-only endpoint for the iPhone widget: four morning numbers over seven days, nothing else.
import { sameSecret } from "./ingest";
import { addDays, dates, type Day, type Value } from "./stats";
import { loadDays } from "./data";

export const WIDGET_METRICS = ["training_readiness", "sleep_h", "resting_hr", "hrv_last_night"] as const;
const DAYS = 7;

/** The seven days up to the newest one with any of the metrics. A gap is null, never 0. */
export function widgetData(days: Day[]) {
  const last = days.findLast((d) => WIDGET_METRICS.some((m) => d.data[m] != null));
  if (!last) return { date: null, dates: [], metrics: {} };
  const byDate = new Map(days.map((d) => [d.date, d]));
  const span = dates(addDays(last.date, 1 - DAYS), last.date);
  const metrics: Record<string, Value[]> = {};
  for (const m of WIDGET_METRICS) metrics[m] = span.map((d) => byDate.get(d)?.data[m] ?? null);
  return { date: last.date, dates: span, metrics };
}

export async function widget(req: Request, env: Env): Promise<Response> {
  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer /, "");
  if (!env.WIDGET_TOKEN || !token || !(await sameSecret(token, env.WIDGET_TOKEN))) {
    return new Response("Unauthorized", { status: 401 });
  }
  const newest = await env.DB.prepare("SELECT MAX(date) d FROM daily").first<{ d: string | null }>();
  // Look back further than a week, in case the newest days hold none of the metrics.
  const days = newest?.d ? await loadDays(env.DB, addDays(newest.d, -30), newest.d) : [];
  return Response.json(widgetData(days), { headers: { "Cache-Control": "no-store" } });
}
