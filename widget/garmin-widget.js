// Garmin widget for Scriptable (https://scriptable.app). See "iPhone widget" in the README.
// Run it once in the app to enter the Worker's address and the widget token.
// Medium shows one metric: set the widget's Parameter to readiness, sleep, rhr or hrv.

const KEY = "garmin-health-widget";
const REFRESH_MIN = 30;

// minSpan keeps a small change (1 bpm) from looking like a big swing. steps are the
// distances allowed between grid lines, smallest first.
const METRICS = [
  { key: "readiness", id: "training_readiness", name: "Readiness", color: "#5AC8A8", minSpan: 20, max: 100, steps: [10, 20, 25, 50] },
  { key: "sleep", id: "sleep_h", name: "Sleep", color: "#8FA8FF", minSpan: 2, steps: [1, 2, 4, 8], axisUnit: "h" },
  { key: "rhr", id: "resting_hr", name: "RHR", color: "#FF8A80", minSpan: 4, steps: [2, 5, 10, 20, 50], unit: "bpm" },
  { key: "hrv", id: "hrv_last_night", name: "HRV", color: "#FFC36B", minSpan: 10, steps: [5, 10, 20, 50, 100], unit: "ms" },
];
const BACKGROUND = new Color("#12161C");
const INK = new Color("#FFFFFF");
const MUTED = new Color("#A3ADBA");
const GRID = new Color("#FFFFFF", 0.14);

// ---- Data ----

const files = FileManager.local();
const cachePath = files.joinPath(files.documentsDirectory(), "garmin-widget-cache.json");

async function load() {
  if (!Keychain.contains(KEY)) return { error: "Open Scriptable and run this script to set it up" };
  const { url, token } = JSON.parse(Keychain.get(KEY));
  let status;
  try {
    const req = new Request(`${url}/widget`);
    req.headers = { Authorization: `Bearer ${token}` };
    req.timeoutInterval = 15;
    const text = await req.loadString();
    status = req.response.statusCode;
    if (status === 200) {
      const data = JSON.parse(text);
      if (!data.date) return { error: "No data yet" };
      files.writeString(cachePath, text);
      return data;
    }
  } catch (e) {
    console.warn(String(e));
  }
  if (status === 401) return { error: "Token refused. Run the script to enter it again" };
  // Offline or a server fault: the last reply still says which day it is from.
  if (files.fileExists(cachePath)) return JSON.parse(files.readString(cachePath));
  return { error: status ? `Server error ${status}` : "No connection" };
}

const series = (data, m) => data.metrics[m.id] ?? [];
const latest = (data, m) => series(data, m).at(-1) ?? null;

/** Short sleep is "7:24" rather than "7h 24m", to fit at the same size as the other numbers. */
function format(m, v, short = false) {
  if (v === null) return "–";
  if (m.id !== "sleep_h") return String(Math.round(v));
  const min = Math.round(v * 60);
  const h = Math.floor(min / 60), mm = String(min % 60).padStart(2, "0");
  return short ? `${h}:${mm}` : `${h}h ${mm}m`;
}

function dayLabel(iso, pattern) {
  const [y, mo, d] = iso.split("-").map(Number);
  const f = new DateFormatter();
  f.dateFormat = pattern;
  return f.string(new Date(y, mo - 1, d, 12));
}

function isStale(data) {
  const now = new Date(), two = (n) => String(n).padStart(2, "0");
  return data.date !== `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
}

// ---- Drawing ----

function text(stack, string, font, color) {
  const t = stack.addText(string);
  t.font = font;
  if (color) t.textColor = color;
  t.lineLimit = 1;
  t.minimumScaleFactor = 0.7;
  return t;
}

function column(parent, width, height) {
  const s = parent.addStack();
  s.layoutVertically();
  s.size = new Size(width, height);
  return s;
}

/** Text at the left of a fixed width. Without the spacer Scriptable centers it. */
function leftText(parent, width, ...rest) {
  const row = parent.addStack();
  row.size = new Size(width, 0);
  const t = text(row, ...rest);
  row.addSpacer();
  return t;
}

/** Grid lines around the values: at most four, on round numbers. */
function gridLines(known, m) {
  const min = Math.min(...known), max = Math.max(...known);
  const spare = Math.max(0, m.minSpan - (max - min)) / 2;
  let lines = [];
  for (const step of m.steps) {
    const low = Math.max(0, Math.floor((min - spare) / step) * step);
    const high = Math.min(m.max ?? Infinity, Math.ceil((max + spare) / step) * step);
    lines = [];
    for (let v = low; v <= high; v += step) lines.push(v);
    if (lines.length <= 4) break;
  }
  return lines;
}

function chart(data, m, width, height) {
  const ctx = new DrawContext();
  ctx.size = new Size(width, height);
  ctx.opaque = false;
  ctx.respectScreenScale = true;
  const values = series(data, m), lines = gridLines(values.filter((v) => v !== null), m);
  const left = 30, right = 14, top = 7, bottom = 20;
  const x = (i) => left + right + (i * (width - left - 2 * right)) / Math.max(1, values.length - 1);
  const y = (v) => height - bottom - ((v - lines[0]) / (lines.at(-1) - lines[0])) * (height - top - bottom);
  const line = (a, b) => {
    const path = new Path();
    path.move(a);
    path.addLine(b);
    ctx.addPath(path);
    ctx.strokePath();
  };

  ctx.setFont(Font.systemFont(10));
  ctx.setTextColor(MUTED);
  ctx.setStrokeColor(GRID);
  ctx.setLineWidth(1);
  ctx.setTextAlignedRight();
  for (const v of lines) {
    line(new Point(left, y(v)), new Point(width, y(v)));
    ctx.drawTextInRect(`${v}${m.axisUnit ?? ""}`, new Rect(0, y(v) - 6, left - 6, 13));
  }
  ctx.setTextAlignedCenter();
  data.dates.forEach((d, i) => ctx.drawTextInRect(dayLabel(d, "EEE"), new Rect(x(i) - 18, height - 13, 36, 13)));

  ctx.setStrokeColor(new Color(m.color));
  ctx.setFillColor(new Color(m.color));
  ctx.setLineWidth(2.5);
  values.forEach((v, i) => {
    if (v === null) return;
    // A missing day leaves a gap in the line.
    if (i > 0 && values[i - 1] !== null) line(new Point(x(i - 1), y(values[i - 1])), new Point(x(i), y(v)));
    const r = i === values.length - 1 ? 4.5 : 3;
    ctx.fillEllipse(new Rect(x(i) - r, y(v) - r, 2 * r, 2 * r));
  });
  return ctx.getImage();
}

/** iOS doesn't tell a script its widget's size, so this is a close estimate that errs small. */
function mediumSize() {
  const screen = Device.screenSize();
  const width = Math.min(364, Math.floor(Math.min(screen.width, screen.height) * 0.845));
  return { width, height: Math.floor(width * 0.46) };
}

function small(w, data) {
  w.setPadding(12, 14, 12, 12);
  for (const pair of [METRICS.slice(0, 2), METRICS.slice(2)]) {
    const row = w.addStack();
    for (const m of pair) {
      const cell = column(row, 63, 46);
      leftText(cell, 63, m.name, Font.mediumSystemFont(11), new Color(m.color));
      leftText(cell, 63, format(m, latest(data, m), true), Font.semiboldSystemFont(22), INK);
    }
    w.addSpacer();
  }
  text(w, dayLabel(data.date, "EEE d MMM"), Font.systemFont(11), MUTED);
}

function medium(w, data, m) {
  w.setPadding(12, 14, 8, 14);
  const size = mediumSize(), width = size.width - 28;
  const head = w.addStack();
  head.size = new Size(width, 24);
  head.centerAlignContent();
  text(head, m.name, Font.semiboldSystemFont(14), new Color(m.color));
  head.addSpacer(8);
  text(head, format(m, latest(data, m)), Font.semiboldSystemFont(20), INK);
  if (m.unit && latest(data, m) !== null) {
    head.addSpacer(3);
    text(head, m.unit, Font.systemFont(12), MUTED);
  }
  head.addSpacer();
  text(head, dayLabel(data.date, "EEE d MMM"), Font.systemFont(11), MUTED);
  w.addSpacer(4);
  if (series(data, m).every((v) => v === null)) {
    w.addSpacer();
    text(w, "Nothing recorded in these 7 days", Font.systemFont(13), MUTED);
    w.addSpacer();
    return;
  }
  const height = size.height - 48;
  w.addImage(chart(data, m, width, height)).imageSize = new Size(width, height);
}

// Lock Screen: iOS picks the color, so only size and opacity separate name from value.
// A caution sign means the numbers are not from today.
function caution(stack) {
  const symbol = SFSymbol.named("exclamationmark.triangle.fill");
  symbol.applyFont(Font.systemFont(10));
  const img = stack.addImage(symbol.image);
  img.imageSize = new Size(11, 11);
  img.tintColor = Color.white();
}

function rectangular(w, data) {
  for (const pair of [METRICS.slice(0, 2), METRICS.slice(2)]) {
    const row = w.addStack();
    for (const m of pair) {
      const cell = column(row, 76, 32);
      const head = cell.addStack();
      head.size = new Size(76, 0);
      head.centerAlignContent();
      text(head, m.name, Font.mediumSystemFont(10)).textOpacity = 0.7;
      if (m === METRICS[0] && isStale(data)) {
        head.addSpacer(3);
        caution(head);
      }
      head.addSpacer();
      leftText(cell, 76, format(m, latest(data, m)), Font.semiboldSystemFont(16));
    }
  }
}

function circular(w, data) {
  const m = METRICS[0];
  w.addAccessoryWidgetBackground = true;
  if (isStale(data)) {
    const row = w.addStack();
    row.addSpacer();
    caution(row);
    row.addSpacer();
  }
  text(w, m.name, Font.mediumSystemFont(9)).centerAlignText();
  text(w, format(m, latest(data, m)), Font.semiboldSystemFont(18)).centerAlignText();
}

function inline(w, data) {
  const [ready, sleep] = METRICS;
  w.addText(`${isStale(data) ? "⚠︎ " : ""}Readiness ${format(ready, latest(data, ready))} · ${format(sleep, latest(data, sleep))}`);
}

const LAYOUTS = { small, medium, accessoryRectangular: rectangular, accessoryCircular: circular, accessoryInline: inline };

/** The metric named in the widget's Parameter; readiness when it is empty. */
function chosen(parameter) {
  const key = (parameter ?? "").trim().toLowerCase();
  return key ? METRICS.find((m) => m.key === key) : METRICS[0];
}

function build(family, data, parameter) {
  const draw = LAYOUTS[family] ?? medium, metric = chosen(parameter);
  if (draw === medium && !metric) data = { error: "Set Parameter to readiness, sleep, rhr or hrv" };
  const w = new ListWidget();
  const onLockScreen = family.startsWith("accessory");
  if (!onLockScreen) w.backgroundColor = BACKGROUND;
  w.refreshAfterDate = new Date(Date.now() + REFRESH_MIN * 60_000);
  if (data.error) {
    const t = w.addText(data.error);
    t.font = Font.systemFont(onLockScreen ? 11 : 13);
    t.minimumScaleFactor = 0.6;
    if (!onLockScreen) t.textColor = INK;
  } else {
    draw(w, data, metric);
  }
  return w;
}

// ---- Setup, in the app only ----

async function setUp() {
  const a = new Alert();
  a.title = "Connect";
  a.message = "The Worker's address and its WIDGET_TOKEN";
  a.addTextField("https://…workers.dev", Keychain.contains(KEY) ? JSON.parse(Keychain.get(KEY)).url : "");
  a.addSecureTextField("Widget token", "");
  a.addAction("Save");
  a.addCancelAction("Cancel");
  if ((await a.presentAlert()) === -1) return false;
  const url = a.textFieldValue(0).trim().replace(/\/+$/, ""), token = a.textFieldValue(1).trim();
  if (!/^https:\/\/[^/\s]+$/.test(url) || !token) {
    const bad = new Alert();
    bad.title = "Not saved";
    bad.message = "Enter an address that starts with https:// and the token.";
    bad.addCancelAction("OK");
    await bad.presentAlert();
    return false;
  }
  Keychain.set(KEY, JSON.stringify({ url, token }));
  return true;
}

async function runInApp() {
  if (!Keychain.contains(KEY) && !(await setUp())) return;
  const menu = new Alert();
  menu.title = "Garmin widget";
  const previews = [
    ["Small", "small", "presentSmall"],
    ...METRICS.map((m) => [`Medium: ${m.name}`, "medium", "presentMedium", m.key]),
    ["Lock Screen", "accessoryRectangular", "presentAccessoryRectangular"],
  ];
  for (const [title] of previews) menu.addAction(title);
  menu.addAction("Change connection");
  menu.addCancelAction("Close");
  const choice = await menu.presentSheet();
  if (choice === previews.length) await setUp();
  if (choice < 0 || choice >= previews.length) return;
  const [, family, present, parameter] = previews[choice];
  await build(family, await load(), parameter)[present]();
}

if (config.runsInApp) await runInApp();
else Script.setWidget(build(config.widgetFamily ?? "medium", await load(), args.widgetParameter));
Script.complete();
