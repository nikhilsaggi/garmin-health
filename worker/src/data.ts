import type { Day, Run, Value } from "./stats";

type Row = Record<string, string | number | null>;
const parse = (s: unknown) => JSON.parse(String(s)) as Record<string, Value>;

export async function loadDays(db: D1Database, a: string, b: string): Promise<Day[]> {
  const { results } = await db.prepare("SELECT * FROM daily WHERE date BETWEEN ? AND ? ORDER BY date").bind(a, b).all<Row>();
  return results.map((r) => ({ date: String(r.date), complete: r.complete === 1, data: parse(r.data) }));
}

async function loadActivities(db: D1Database, table: "runs" | "rides", a: string, b: string): Promise<Run[]> {
  const { results } = await db.prepare(`SELECT * FROM ${table} WHERE date BETWEEN ? AND ? ORDER BY date, id`).bind(a, b).all<Row>();
  return results.map((r) => ({ id: String(r.id), date: String(r.date), data: parse(r.data) }));
}

export const loadRuns = (db: D1Database, a: string, b: string) => loadActivities(db, "runs", a, b);
export const loadRides = (db: D1Database, a: string, b: string) => loadActivities(db, "rides", a, b);

export async function loadRun(db: D1Database, id: string) {
  const run = await db.prepare("SELECT * FROM runs WHERE id = ?").bind(id).first<Row>();
  if (!run) return null;
  const { results } = await db.prepare("SELECT data FROM laps WHERE run_id = ? ORDER BY lap").bind(id).all<Row>();
  return { id: String(run.id), date: String(run.date), ...parse(run.data), laps: results.map((r) => parse(r.data)) };
}

export async function coverage(db: D1Database) {
  const d = await db.prepare("SELECT MIN(date) first, MAX(date) last, COUNT(*) n, MAX(CASE WHEN complete = 1 THEN date END) last_complete FROM daily").first<Row>();
  const r = await db.prepare("SELECT MIN(date) first, MAX(date) last, COUNT(*) n FROM runs").first<Row>();
  const c = await db.prepare("SELECT MIN(date) first, MAX(date) last, COUNT(*) n FROM rides").first<Row>();
  const m = await db.prepare("SELECT value FROM meta WHERE key = 'pushed_at'").first<Row>();
  return { daily: d, runs: r, rides: c, uploaded_at: m?.value ?? null };
}
