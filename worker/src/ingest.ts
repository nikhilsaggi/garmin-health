// Upload endpoint for the PC. It can replace a date window and nothing else.
import { isDate } from "./stats";

const MAX_BYTES = 2_000_000;

export async function sameSecret(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([a, b].map((s) => crypto.subtle.digest("SHA-256", enc.encode(s))));
  return crypto.subtle.timingSafeEqual(x, y);
}

export async function ingest(req: Request, env: Env): Promise<Response> {
  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer /, "");
  if (!env.INGEST_TOKEN || !token || !(await sameSecret(token, env.INGEST_TOKEN))) {
    return new Response("Unauthorized", { status: 401 });
  }
  const text = await req.text();
  if (text.length > MAX_BYTES) return new Response("Too large", { status: 413 });
  let p: { since?: unknown; until?: unknown; daily?: unknown; runs?: unknown; laps?: unknown; rides?: unknown };
  try {
    p = JSON.parse(text);
  } catch {
    return new Response("Bad JSON", { status: 400 });
  }
  const { since, until } = p;
  if (typeof since !== "string" || typeof until !== "string" || !isDate(since) || !isDate(until) || since > until ||
      !Array.isArray(p.daily) || !Array.isArray(p.runs) || !Array.isArray(p.laps) || !Array.isArray(p.rides)) {
    return new Response("Bad payload", { status: 400 });
  }
  // One transaction: a failed upload leaves the previous data in place.
  const db = env.DB;
  const col = (c: string) => `json_extract(value, '$.${c}')`;
  await db.batch([
    db.prepare("DELETE FROM laps WHERE run_id IN (SELECT id FROM runs WHERE date BETWEEN ? AND ?)").bind(since, until),
    db.prepare("DELETE FROM runs WHERE date BETWEEN ? AND ?").bind(since, until),
    db.prepare("DELETE FROM rides WHERE date BETWEEN ? AND ?").bind(since, until),
    db.prepare("DELETE FROM daily WHERE date BETWEEN ? AND ?").bind(since, until),
    db.prepare(`INSERT INTO daily SELECT ${col("date")}, ${col("complete")}, ${col("data")} FROM json_each(?)`).bind(JSON.stringify(p.daily)),
    db.prepare(`INSERT INTO runs SELECT ${col("id")}, ${col("date")}, ${col("data")} FROM json_each(?)`).bind(JSON.stringify(p.runs)),
    db.prepare(`INSERT INTO laps SELECT ${col("run_id")}, ${col("lap")}, ${col("data")} FROM json_each(?)`).bind(JSON.stringify(p.laps)),
    db.prepare(`INSERT INTO rides SELECT ${col("id")}, ${col("date")}, ${col("data")} FROM json_each(?)`).bind(JSON.stringify(p.rides)),
    db.prepare("INSERT OR REPLACE INTO meta VALUES ('pushed_at', ?)").bind(new Date().toISOString()),
  ]);
  return Response.json({ daily: p.daily.length, runs: p.runs.length, laps: p.laps.length, rides: p.rides.length });
}
