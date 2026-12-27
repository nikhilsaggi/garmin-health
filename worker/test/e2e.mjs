// Runs the real Worker locally with a stand-in GitHub and made-up data.
//   node test/e2e.mjs
import { spawn, execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";

const PORT = 8797, GH = 8798, BASE = `http://localhost:${PORT}`;
const state = mkdtempSync(join(tmpdir(), "garmin-e2e-"));
const envFile = join(state, "test.env");
const UPLOAD = randomBytes(16).toString("hex"), WIDGET = randomBytes(16).toString("hex");
let ghUser = 42, ghSecretSeen;

const gh = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c)).on("end", () => {
    res.setHeader("content-type", "application/json");
    if (req.url.startsWith("/login/oauth/access_token")) {
      ghSecretSeen = JSON.parse(body).client_secret;
      return res.end(JSON.stringify({ access_token: "gh-token" }));
    }
    if (req.url === "/user" && req.headers.authorization === "Bearer gh-token") return res.end(JSON.stringify({ id: ghUser }));
    res.statusCode = 404; res.end("{}");
  });
}).listen(GH);

const vars = {
  PUBLIC_URL: BASE, GITHUB_URL: `http://localhost:${GH}`, GITHUB_API_URL: `http://localhost:${GH}`,
  GITHUB_CLIENT_ID: "cid", GITHUB_CLIENT_SECRET: "sec", ALLOWED_GITHUB_ID: "42", INGEST_TOKEN: UPLOAD, WIDGET_TOKEN: WIDGET, ALLOW_CLIENT_REGISTRATION: "true",
};
writeFileSync(envFile, Object.entries(vars).map(([k, v]) => `${k}=${v}`).join("\n"));
const wrangler = "node_modules/.bin/wrangler", config = ["--config", "wrangler.example.jsonc"];
execFileSync(wrangler, ["d1", "migrations", "apply", "garmin-health", "--local", "--persist-to", state, ...config], { stdio: "pipe", env: { ...process.env, CI: "1" } });
const dev = spawn(wrangler, ["dev", "--port", String(PORT), "--persist-to", state, "--env-file", envFile, ...config, "--show-interactive-dev-session=false"],
  { detached: true, env: { ...process.env, WRANGLER_SEND_METRICS: "false" } });
let log = ""; dev.stdout.on("data", (d) => (log += d)); dev.stderr.on("data", (d) => (log += d));

const b64 = (b) => b.toString("base64url");
const req = (path, o = {}) => fetch(path.startsWith("http") ? path : BASE + path, { redirect: "manual", ...o });
const cookies = (r, jar) => { for (const c of r.headers.getSetCookie()) { const [kv] = c.split(";"); const i = kv.indexOf("="); jar.set(kv.slice(0, i), kv.slice(i + 1)); } };
const send = (jar) => ({ cookie: [...jar].filter(([, v]) => v).map(([k, v]) => `${k}=${v}`).join("; ") });

async function signIn({ dropCookies = false, deny = false } = {}) {
  const cb = "http://localhost:9999/cb", verifier = b64(randomBytes(32)), jar = new Map();
  const client = await (await req("/oauth/register", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "<script>x</script>", redirect_uris: [cb], token_endpoint_auth_method: "none" }) })).json();
  const q = new URLSearchParams({ response_type: "code", client_id: client.client_id, redirect_uri: cb, state: "s", scope: "health:read",
    code_challenge: b64(createHash("sha256").update(verifier).digest()), code_challenge_method: "S256", resource: `${BASE}/mcp` });
  let r = await req(`/authorize?${q}`); cookies(r, jar);
  const html = await r.text();
  assert.equal(r.status, 200, html); assert.ok(!html.includes("<script>"), "client name is escaped");
  const handle = html.match(/name="handle" value="([^"]+)"/)[1];
  r = await req("/authorize", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...(dropCookies ? {} : send(jar)) },
    body: new URLSearchParams({ handle, decision: deny ? "deny" : "approve" }) });
  if (dropCookies || deny) return r;
  cookies(r, jar);
  const to = new URL(r.headers.get("location")); assert.equal(to.pathname, "/login/oauth/authorize");
  r = await req(`/callback?code=abc&state=${encodeURIComponent(to.searchParams.get("state"))}`, { headers: send(jar) });
  if (r.status !== 302) return r;
  const code = new URL(r.headers.get("location")).searchParams.get("code");
  r = await req("/oauth/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: cb, client_id: client.client_id, code_verifier: verifier, resource: `${BASE}/mcp` }) });
  return r.json();
}

const rpc = (token, method, params = {}) => req("/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream",
  "mcp-protocol-version": "2025-06-18", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
async function call(token, method, params) {
  const r = await rpc(token, method, params), t = await r.text();
  assert.equal(r.status, 200, t);
  const m = JSON.parse(t.startsWith("{") ? t : t.split("\n").findLast((l) => l.startsWith("data:")).slice(5));
  assert.ok(m.result, t); return m.result;
}
const tool = async (token, name, args) => { const r = await call(token, "tools/call", { name, arguments: args }); return { ...JSON.parse(r.content[0].text), isError: r.isError }; };
const upload = (body, token = UPLOAD) => req("/ingest", { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
const step = (s) => console.log("ok  " + s);

let failed = false;
try {
  for (let i = 0; ; i++) { try { await req("/"); break; } catch { if (i > 80) throw new Error("Worker did not start\n" + log); await new Promise((r) => setTimeout(r, 250)); } }

  assert.equal((await rpc(null, "tools/list")).status, 401);
  assert.equal((await rpc("made-up", "tools/list")).status, 401); step("no sign-in and fake tokens are refused");
  assert.equal((await upload({}, "wrong")).status, 401);
  assert.equal((await upload({ since: "2026-01-02", until: "2026-01-01", daily: [], runs: [], laps: [], rides: [] })).status, 400); step("uploads need the token and a valid window");

  const rows = (bb) => ["01", "02", "04"].map((d) => ({ date: `2026-01-${d}`, complete: d === "04" ? 0 : 1, data: { body_battery_high: bb, steps: null, training_readiness: d === "04" ? null : 70 } }));
  const runs = [{ id: "7", date: "2026-01-02", data: { distance_km: 5, duration_s: 1500, avg_hr: 150, start_local: "2026-01-02 08:00", type: "running" } }];
  const body = (bb) => ({ since: "2026-01-01", until: "2026-01-31", daily: rows(bb), runs, laps: [{ run_id: "7", lap: 1, data: { lap: 1, distance_km: 1 } }], rides: [{ id: "9", date: "2026-01-02", data: { distance_km: 20, duration_s: 3600, start_local: "2026-01-02 17:00", type: "cycling" } }] });
  for (const bb of [50, 60]) assert.deepEqual(await (await upload(body(bb))).json(), { daily: 3, runs: 1, laps: 1, rides: 1 });
  const broken = body(99); broken.daily.push(broken.daily[0]);
  assert.notEqual((await upload(broken)).status, 200); step("repeat uploads replace; a failed one changes nothing");

  const glance = (token) => req("/widget", { headers: token ? { authorization: `Bearer ${token}` } : {} });
  for (const bad of [null, "wrong", UPLOAD]) assert.equal((await glance(bad)).status, 401);
  assert.equal((await upload(body(60), WIDGET)).status, 401);
  assert.equal((await rpc(WIDGET, "tools/list")).status, 401);
  const g = await (await glance(WIDGET)).json();
  assert.equal(g.date, "2026-01-02"); assert.equal(g.dates.length, 7);
  assert.deepEqual(g.metrics.training_readiness, [null, null, null, null, null, 70, 70]);
  assert.deepEqual(Object.keys(g.metrics), ["training_readiness", "sleep_h", "resting_hr", "hrv_last_night"]); step("the widget token reads four metrics and nothing else");

  assert.equal((await signIn({ dropCookies: true })).status, 400); step("a forged consent post is refused");
  assert.match((await signIn({ deny: true })).headers.get("location"), /error=access_denied/); step("Deny sends no access");
  ghUser = 43; assert.equal((await signIn()).status, 403); step("another GitHub account is refused");
  ghUser = 42; const t = await signIn(); assert.ok(t.access_token, JSON.stringify(t)); assert.equal(ghSecretSeen, "sec"); step("the allowed account signs in");

  const tools = (await call(t.access_token, "tools/list")).tools;
  assert.equal(tools.length, 6); assert.ok(tools.every((x) => x.annotations.readOnlyHint)); step("six read-only tools");
  const cov = await tool(t.access_token, "data_coverage", {});
  assert.equal(cov.daily.last_complete, "2026-01-02"); assert.ok(cov.daily_metrics.recovery.body_battery_high);
  const d = await tool(t.access_token, "daily_metrics", { start: "2026-01-01", end: "2026-01-04", metrics: ["body_battery_high", "steps"] });
  assert.deepEqual(d.missing_days, ["2026-01-03"]); assert.deepEqual(d.incomplete_days, ["2026-01-04"]);
  assert.deepEqual(d.rows[0], ["2026-01-01", 60, null]); step("daily metrics report gaps");
  const w = await tool(t.access_token, "daily_metrics", { start: "2026-01-01", end: "2026-01-04", by: "month", metrics: ["body_battery_high"] });
  assert.deepEqual(w.rows, [["2026-01", 2, 60]]);
  const c = await tool(t.access_token, "compare_periods", { a_start: "2026-01-02", a_end: "2026-01-02", b_start: "2026-01-01", b_end: "2026-01-01" });
  assert.equal(c.running.a.pace_s_per_km, 300); assert.equal(c.running.b, null);
  const l = await tool(t.access_token, "list_runs", { start: "2026-01-01", end: "2026-01-31" }); assert.equal(l.rows[0][0], "7");
  const rd = await tool(t.access_token, "list_rides", { start: "2026-01-01", end: "2026-01-31" }); assert.equal(rd.rows[0][0], "9"); assert.equal(rd.overall.speed_kmh, 20); assert.equal(c.cycling.a.rides, 1);
  const one = await tool(t.access_token, "run_detail", { id: "7" }); assert.equal(one.run.laps.length, 1); step("comparison, runs and laps");
  assert.ok((await tool(t.access_token, "run_detail", { id: "x' OR 1=1" })).isError);
  assert.match((await tool(t.access_token, "daily_metrics", { start: "2026-01-01", end: "2026-01-02", metrics: ["nope"] })).error, /Available/); step("bad input gets a helpful error");
} catch (e) { failed = true; console.error("FAILED", e, "\n--- worker log ---\n" + log.slice(-3000)); }
finally { try { process.kill(-dev.pid); } catch {} gh.close(); gh.closeAllConnections(); rmSync(state, { recursive: true, force: true }); process.exit(failed ? 1 : 0); }
