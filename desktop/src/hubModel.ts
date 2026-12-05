// Pure presentation helpers for the shell (home, node pages, overview).
// No Vue or Tauri imports, so behavioral tests can load this file directly.
import { partLabel, type PortfolioTotal } from "./crypto.ts";
import { RUN_STATUS_LABEL, isFinished, jobTitle, type JobList, type Run } from "./jobs.ts";
import { reportAge, stuckCount, usd, type MemeOverview } from "./memecoin.ts";
import { diskState, eur, loadTone, type Disk, type LiveHost as HostVitals } from "./nodeModels.ts";
import { STALE_AFTER_MS, changePercent, chartNumber, formatMoney, type PortfolioHistory } from "./trading.ts";

/** Status colour of a dot/label. Every tone is always paired with text. */
export type Tone = "ok" | "idle" | "warn" | "error";

/** Canvas badge class per tone (a neutral badge for idle). */
export const TONE_BADGE: Record<Tone, string> = { ok: "pos", idle: "", warn: "neg", error: "dng" };

/** Why an optional Core read failed. */
export type LoadFailure = "signin" | "forbidden" | "network" | "failed";

/** Result of an optional Core read. "unsupported" = the route does not exist
 *  on this Core (older version); it is shown as "Requires newer Core". */
export type Availability<T> =
  | { state: "loading" }
  | { state: "ok"; value: T }
  | { state: "unsupported" }
  | { state: "error"; reason: LoadFailure };

/** Classify a failed read: 404/405 means an older Core, 401 a session to
 *  renew, 403 a feature Core refuses (e.g. the agent kill switch); only a
 *  request that never got an answer is a connection problem. */
export function availabilityFromError(error: unknown): { state: "unsupported" } | { state: "error"; reason: LoadFailure } {
  const e = error as { name?: string; status?: number } | null;
  if (e?.name === "NetworkError") return { state: "error", reason: "network" };
  if (e?.name !== "ApiError") return { state: "error", reason: "failed" };
  if (e.status === 404 || e.status === 405) return { state: "unsupported" };
  if (e.status === 401) return { state: "error", reason: "signin" };
  return { state: "error", reason: e.status === 403 ? "forbidden" : "failed" };
}

/** One-line explanation of a failed read; `forbidden` lets a page name what
 *  Core turned off. */
export function failureText(reason: LoadFailure, forbidden = "Turned off in Core."): string {
  switch (reason) {
    case "signin": return "Sign in again on the Core page.";
    case "forbidden": return forbidden;
    case "network": return "Check the connection to your Home Node.";
    case "failed": return "Core returned an error. Try again later.";
  }
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** "just now", "4m ago", "2h ago", "3d ago"; "" for an unparseable time. */
export function relativeTime(iso: string, now: number): string {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return "";
  const diff = Math.max(0, now - at);
  if (diff < MINUTE) return "just now";
  if (diff < HOUR) return `${Math.floor(diff / MINUTE)}m ago`;
  if (diff < DAY) return `${Math.floor(diff / HOUR)}h ago`;
  return `${Math.floor(diff / DAY)}d ago`;
}

/** "in 4m", "in 2h", "in 3d"; "now" for a time within a minute or past;
 *  "" for an unparseable time. */
export function untilTime(iso: string, now: number): string {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return "";
  const diff = at - now;
  if (diff < MINUTE) return "now";
  if (diff < HOUR) return `in ${Math.floor(diff / MINUTE)}m`;
  if (diff < DAY) return `in ${Math.floor(diff / HOUR)}h`;
  return `in ${Math.floor(diff / DAY)}d`;
}

/** "14d 2h", "3h 12m", "5m" from seconds of uptime. */
export function formatUptime(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const d = Math.floor(s / 86_400);
  const h = Math.floor((s % 86_400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

/** What a hub card shows: two short lines and a status tone. */
export type CardSummary = { lines: [string, string]; tone: Tone };

const CARD_HINT: Record<LoadFailure, string> = {
  signin: "Sign in again", forbidden: "Turned off in Core", network: "Check the connection", failed: "Core error",
};

/** Shared handling of loading / older Core / failed reads for a card. */
export function summarize<T>(source: Availability<T>, ok: (value: T) => CardSummary): CardSummary {
  switch (source.state) {
    case "loading": return { lines: ["Loading…", ""], tone: "idle" };
    case "unsupported": return { lines: ["Requires newer Core", ""], tone: "idle" };
    case "error": return { lines: ["Unavailable", CARD_HINT[source.reason]], tone: "warn" };
    case "ok": return ok(source.value);
  }
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function agentsCard(source: Availability<number>): CardSummary {
  return summarize(source, (count) => ({
    lines: [plural(count, "agent"), count ? "Configured on Core" : "None configured"],
    tone: count ? "ok" : "idle",
  }));
}

export type CodingSession = { state: string };
export function runsCard(source: Availability<CodingSession[]>): CardSummary {
  return summarize(source, (list) => {
    const active = list.filter((s) => s.state === "active").length;
    return { lines: [`${active} active`, ""], tone: active ? "ok" : "idle" };
  });
}

export function approvalsCard(source: Availability<unknown[]>): CardSummary {
  return summarize(source, (list) => ({ lines: [`${list.length} waiting`, ""], tone: list.length ? "warn" : "idle" }));
}

export type SoftwareItem = { name: string; present: boolean };
export function integrationsCard(source: Availability<{ software: SoftwareItem[] }>): CardSummary {
  return summarize(source, ({ software }) => {
    const present = software.filter((s) => s.present).length;
    const missing = software.length - present;
    return {
      lines: [`${present} of ${software.length} present`, missing ? `${missing} missing` : "All present"],
      tone: missing ? "warn" : "ok",
    };
  });
}

export function contextCard(source: Availability<unknown[]>): CardSummary {
  return summarize(source, (devices) => ({
    lines: [plural(devices.length, "device") + " linked", "Modes not yet available"],
    tone: devices.length ? "ok" : "idle",
  }));
}

export type LiveHost = { cpu_percent: number | null; memory_total_bytes: number; memory_used_bytes: number; uptime_seconds: number };
export function healthCard(online: boolean | null, registry: Availability<{ live_host?: LiveHost }>): CardSummary {
  if (online === null) return { lines: ["Checking…", ""], tone: "idle" };
  if (!online) return { lines: ["Core unreachable", "Check the Home Node"], tone: "error" };
  if (registry.state !== "ok") return { lines: ["Core ready", ""], tone: "ok" };
  const live = registry.value.live_host;
  if (!live) return { lines: ["Core ready", "Live vitals need newer Core"], tone: "ok" };
  const cpu = live.cpu_percent === null ? "" : ` · CPU ${Math.round(live.cpu_percent)}%`;
  return { lines: [`Up ${formatUptime(live.uptime_seconds)}`, `Core ready${cpu}`], tone: "ok" };
}

/** Host part of the Home Node origin for the footer; "" when not configured. */
export function originHost(origin: string | null): string {
  if (!origin) return "";
  try { return new URL(origin).host; } catch { return ""; }
}

/** In-app route for a notification deep link; null for anything else. Links
 *  only navigate, never act. Pending pairings show on every page, so the
 *  pairing link opens the landing page (Overview). The OS does not deliver
 *  these to the desktop app yet (no registered URL scheme); see README
 *  "Notification deep links". */
export function deepLinkRoute(url: string): string | null {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return null; }
  if (parsed.protocol !== "jarvis:") return null;
  const link = `${parsed.hostname.toLowerCase()}${parsed.pathname}`;
  if (link === "approvals/pairing") return "/";
  if (link === "health/usage") return "/health?node=usage";
  return null;
}


// --- Overview tiles -----------------------------------------------------------
// The Overview page's tiles, mirroring Android ui/HubModel.kt and iOS
// Domain/HubModel.swift (same wording, tones and edge cases). Each tile builds
// from its own reads only: one failing read never blanks another tile.

const DASH = "—";
const isNum = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);

/** IBKR's value range under the net worth tile. */
export const NET_WORTH_RANGE = "1M";

/** One overview tile: `value` is the one big tabular number, `context` the
 *  line under it and `status` the text of `tone`. `note`: an extra line (the
 *  morning check). `badge`: "Paper" on the memecoin tile. `quiet`: shown as
 *  one muted line (a feature that is off). */
export type Tile = {
  label: string; value: string; context: string; tone: Tone; status: string;
  note?: string; badge?: string; quiet?: boolean;
};

/** Loading, an older Core or a failed read as a tile; `ok` builds it from the data. */
function tileOf<T>(label: string, source: Availability<T>, ok: (value: T) => Tile, badge?: string): Tile {
  const extra = badge ? { badge } : {};
  switch (source.state) {
    case "loading": return { label, value: DASH, context: "Loading…", tone: "idle", status: "Loading", ...extra };
    case "unsupported": return { label, value: DASH, context: "Update Core to see this here.", tone: "idle", status: "Requires newer Core", ...extra };
    case "error": return { label, value: DASH, context: failureText(source.reason), tone: "warn", status: "Unavailable", ...extra };
    case "ok": return ok(source.value);
  }
}

const TONE_RANK: Tone[] = ["ok", "idle", "warn", "error"];
type Issue = [Tone, string];

/** The worst of `issues` (the first on a tie); null when there is none. */
function worst(issues: Issue[]): Issue | null {
  return issues.reduce<Issue | null>((w, i) => (!w || TONE_RANK.indexOf(i[0]) > TONE_RANK.indexOf(w[0]) ? i : w), null);
}

/** A part of the total is stale past Core's own refresh rhythm: IBKR syncs
 *  within minutes, wallets every 15 minutes and Core calls them stale after an hour. */
const partStaleAfter = (source: string) => (source === "crypto" ? HOUR : STALE_AFTER_MS);

/** The sources Core adds up today; a partial total misses one of these. */
const TOTAL_SOURCES = ["IBKR", "crypto"];

/** Net worth from GET /v1/trading/total: IBKR plus the crypto wallets. A
 *  partial total names the part that is missing. Memecoin paper money is
 *  never part of it. */
export function netWorthCard(source: Availability<PortfolioTotal>, now: number): Tile {
  const label = "Net worth";
  return tileOf(label, source, (t) => {
    if (!t.parts.length && !t.partial) return { label, value: DASH, context: "Connect IBKR or add a crypto wallet.", tone: "idle", status: "Not set up" };
    if (!t.parts.length) return { label, value: DASH, context: "No part has a value right now.", tone: "warn", status: "Partial" };
    const value = formatMoney(t.total, t.base_currency);
    if (t.partial) {
      const missing = TOTAL_SOURCES.filter((s) => !t.parts.some((p) => p.source === s)).map(partLabel);
      const context = missing.length ? `Without ${missing.join(" and ")}: no value right now.` : "A part has no value right now and is left out.";
      return { label, value, context, tone: "warn", status: "Partial" };
    }
    // An unparseable time counts as stale (NaN never compares as fresh).
    const stale = t.parts.find((p) => !(now - Date.parse(p.as_of) <= partStaleAfter(p.source)));
    if (stale) {
      const age = relativeTime(stale.as_of, now);
      const context = age ? `${partLabel(stale.source)} value from ${age}.` : `${partLabel(stale.source)} value has no time.`;
      return { label, value, context, tone: "warn", status: "Stale" };
    }
    const updated = relativeTime(t.as_of, now);
    return {
      label, value, context: t.parts.map((p) => partLabel(p.source)).join(" + ") + (updated ? ` · updated ${updated}` : ""),
      tone: "ok", status: "Up to date",
    };
  });
}

/** How often the Overview reloads its non-vitals reads while in view and
 *  unlocked. Well under STALE_AFTER_MS, so fresh data never shows "Stale"
 *  just because the clock moved on (tested). */
export const REST_REFRESH_MS = 3 * 60_000;

/** A small line chart: its values (oldest first), a visible caption, a
 *  summary, and one row per point (date · money) for the values disclosure. */
export type Spark = { values: number[]; caption: string; summary: string; rows: { when: string; text: string }[] };

/** "Sep 1, 2026" for a daily point; read in UTC, so a midnight-UTC point keeps its day. */
const pointDay = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? DASH : d.toLocaleDateString("en", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
};

/** IBKR's value over NET_WORTH_RANGE for under the net worth; null below two readable points. */
export function netWorthSpark(source: Availability<PortfolioHistory>): Spark | null {
  if (source.state !== "ok") return null;
  const points = source.value.points.filter((p) => chartNumber(p.value) !== null);
  if (points.length < 2) return null;
  const first = points[0].value;
  const last = points[points.length - 1].value;
  const currency = source.value.base_currency;
  return {
    values: points.map((p) => chartNumber(p.value)!),
    caption: `IBKR, ${NET_WORTH_RANGE}`,
    summary: `IBKR value over 1 month: ${formatMoney(first, currency)} to ${formatMoney(last, currency)}, ${changePercent(first, last)}`,
    rows: points.map((p) => ({ when: pointDay(p.t), text: formatMoney(p.value, currency) })),
  };
}

/** SVG polyline points for `values` in a width × height box (y down); a flat
 *  series draws mid-height. */
export function sparkPoints(values: number[], width: number, height: number): string {
  if (values.length < 2) return "";
  const min = Math.min(...values);
  const span = Math.max(...values) - min;
  const step = width / (values.length - 1);
  const y = (v: number) => (span ? height - ((v - min) / span) * height : height / 2);
  return values.map((v, i) => `${+(i * step).toFixed(2)},${+y(v).toFixed(2)}`).join(" ");
}

/** The memecoin PAPER trader from GET /v1/trading/meme/overview: equity, net
 *  result and the go-live gate. Always badged "Paper"; one quiet line while it is off. */
export function memeCard(source: Availability<MemeOverview>, now: number): Tile {
  const label = "Memecoin";
  const badge = "Paper";
  return tileOf(label, source, (o) => {
    if (!o.enabled) return { label, value: "Off", context: "Paper trading is off.", tone: "idle", status: "Off", badge, quiet: true };
    const report = o.report;
    const stuck = stuckCount(o);
    const [tone, status]: Issue =
      !o.running ? ["error", "Not running"]
        : o.paused ? ["warn", "Paused"]
          : o.last_error !== null ? ["warn", "Tick stopped"]
            : stuck > 0 ? ["warn", `${stuck} stuck`]
              : !report ? ["idle", "Starting"]
                : reportAge(o, now) !== null ? ["warn", "Stale"]
                  : ["ok", "Running"];
    if (!report) {
      const context = o.running ? "No report yet. A tick runs every minute." : "The trader is not running.";
      return { label, value: DASH, context, tone, status, badge };
    }
    const gate = report.gate;
    const gateText = gate.passed ? "gate passed" : `${gate.closed_trades} of ${gate.min_closed_trades} trades`;
    return {
      label, value: usd(report.equity_usd),
      context: `Net ${usd(report.pnl.net_usd, { sign: true })} on ${usd(report.stake_usd)} · ${gateText}`, tone, status, badge,
    };
  }, badge);
}

export type ServicesResponse = { services: { state: string }[]; disks: Disk[] };

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

/** Response guard for GET /v1/system/services: unit states and disks; null when unreadable. */
export function readServices(x: unknown): ServicesResponse | null {
  if (!isObject(x) || !Array.isArray(x.services) || !Array.isArray(x.disks)) return null;
  if (!x.services.every((s) => isObject(s) && typeof s.state === "string")) return null;
  if (!x.disks.every((d) => isObject(d) && typeof d.label === "string" && typeof d.state === "string")) return null;
  // A disk number that is not a finite number (null, a string) counts as unknown, never coerced.
  const disks = x.disks.map((d) => {
    const disk = { ...(d as Record<string, unknown>) };
    for (const key of ["used_percent", "total_bytes", "free_bytes"]) if (!isNum(disk[key])) delete disk[key];
    return disk;
  });
  return { ...x, disks } as unknown as ServicesResponse;
}

/** The registry's live host for the tile; a live host this build cannot read
 *  counts as none (older Core). Null when the answer is not an object. */
export function readLiveHost(x: unknown): { live_host?: HostVitals } | null {
  if (!isObject(x)) return null;
  const l = x.live_host;
  const fine = isObject(l) && isNum(l.uptime_seconds) && isNum(l.memory_total_bytes) && isNum(l.memory_used_bytes)
    && (l.cpu_percent === null || isNum(l.cpu_percent));
  return fine ? { live_host: l as unknown as HostVitals } : {};
}

/** The Home Node from GET /readyz (`ready`: null until checked or without an
 *  answer, false when Core answered not ready), /v1/system/services and the
 *  registry's live host. The tone is the worst finding and the status says
 *  what it is. An inactive unit is not a finding: the owner keeps the updater
 *  timer off on purpose. */
export function nodeCard(
  ready: boolean | null, services: Availability<ServicesResponse>, registry: Availability<{ live_host?: HostVitals }>,
): Tile {
  const label = "Home Node";
  if (ready === null && services.state === "loading" && registry.state === "loading") {
    return { label, value: DASH, context: "Loading…", tone: "idle", status: "Loading" };
  }
  const offline = (a: Availability<unknown>) => a.state === "error" && a.reason === "network";
  if (ready !== true && offline(services) && offline(registry)) {
    return { label, value: DASH, context: failureText("network"), tone: "warn", status: "Home Node unreachable" };
  }
  const live = registry.state === "ok" ? registry.value.live_host : undefined;
  const svc = services.state === "ok" ? services.value : undefined;
  const memory = live && live.memory_total_bytes > 0 ? (live.memory_used_bytes * 100) / live.memory_total_bytes : null;
  const issues: Issue[] = [];
  if (ready === false) issues.push(["error", "Core not ready"]);
  const failed = svc?.services.filter((s) => s.state === "failed").length ?? 0;
  if (failed) issues.push(["error", `${plural(failed, "service")} failed`]);
  for (const disk of svc?.disks ?? []) {
    const [tone] = diskState(disk);
    if (tone === "error") issues.push(["error", `Disk ${disk.label} nearly full`]);
    else if (tone === "warn") issues.push(["warn", `Disk ${disk.label} filling up`]);
  }
  const cpu = live?.cpu_percent ?? null;
  if (cpu !== null && loadTone(cpu) !== "ok") issues.push([loadTone(cpu), `CPU at ${Math.round(cpu)}%`]);
  if (memory !== null && loadTone(memory) !== "ok") issues.push([loadTone(memory), `Memory at ${Math.round(memory)}%`]);
  if (services.state === "error" || registry.state === "error") issues.push(["warn", "Some readings unavailable"]);

  const used = (svc?.disks ?? []).map((d) => d.used_percent).filter((u): u is number => typeof u === "number");
  const readings = [
    cpu !== null ? `CPU ${Math.round(cpu)}%` : null,
    memory !== null ? `Memory ${Math.round(memory)}%` : null,
    used.length ? `Disk ${Math.round(Math.max(...used))}%` : null,
  ].filter((r): r is string => r !== null);
  const context = readings.length ? (live ? "Uptime · " : "") + readings.join(" · ") : "No live readings";
  const [tone, status]: Issue = worst(issues) ?? (ready === true ? ["ok", "All OK"] : ["idle", "Checking…"]);
  return { label, value: live ? formatUptime(live.uptime_seconds) : DASH, context, tone, status };
}

/** `ok` applied to a read's value; loading, older Core and failures pass through. */
const mapOk = <T, U>(a: Availability<T>, ok: (value: T) => U): Availability<U> => (a.state === "ok" ? { state: "ok", value: ok(a.value) } : a);

/** The job list, then the morning check's newest run, read only when there is
 *  a morning check: ok(null) without one, and a failed list fails the run too. */
export async function jobsWithMorning(
  list: () => Promise<Availability<JobList>>,
  newestRuns: (id: string) => Promise<Availability<Run[]>>,
): Promise<[Availability<JobList>, Availability<Run | null>]> {
  const jobs = await list();
  const check = jobs.state === "ok" ? jobs.value.jobs.find((j) => j.kind === "health_review") : undefined;
  if (!check) return [jobs, mapOk(jobs, () => null)];
  return [jobs, mapOk(await newestRuns(check.id), (runs) => runs[0] ?? null)];
}

/** Up to `max` characters of Core's text, cut at a word where it can be. */
function clip(text: string, max = 140): string {
  const flat = text.trim().replace(/\s+/g, " ");
  if (flat.length <= max) return flat;
  const head = flat.slice(0, max);
  const space = head.lastIndexOf(" ");
  return `${space > 0 ? head.slice(0, space) : head}…`;
}

const BAD_RUN: Run["status"][] = ["failed", "partial", "missed", "interrupted"];

/** Scheduled jobs from GET /v1/jobs: how many are on, what runs next and what
 *  is paused, plus the morning check's newest run (`morning`: ok(null) when there is none). */
export function jobsCard(source: Availability<JobList>, morning: Availability<Run | null>, now: number): Tile {
  const label = "Active jobs";
  return tileOf(label, source, (list) => {
    if (!list.configured) return { label, value: DASH, context: "Core's scheduler is off: no job runs.", tone: "warn", status: "Not running" };
    if (!list.jobs.length) return { label, value: "0", context: "No jobs yet.", tone: "idle", status: "None" };
    const active = list.jobs.filter((j) => j.enabled);
    const paused = list.jobs.filter((j) => !j.enabled && !isFinished(j)).length;
    const afterFailures = list.jobs.filter((j) => !j.enabled && j.paused_reason === "paused_after_failures").length;
    const failing = active.filter((j) => j.failure_count > 0).length;
    let next: { title: string; at: string; ms: number } | null = null;
    for (const j of active) {
      const ms = j.next_run_at ? Date.parse(j.next_run_at) : NaN;
      if (!Number.isNaN(ms) && (!next || ms < next.ms)) next = { title: jobTitle(j), at: j.next_run_at!, ms };
    }
    const context = [next ? `Next: ${next.title} ${untilTime(next.at, now)}` : "Nothing scheduled", paused ? `${paused} paused` : ""]
      .filter(Boolean).join(" · ");
    const run = morning.state === "ok" ? morning.value : null;
    const [tone, status]: Issue =
      afterFailures ? ["warn", `${afterFailures} paused after failures`]
        : failing ? ["warn", `${failing} failing`]
          : run && BAD_RUN.includes(run.status) ? ["warn", `Morning check ${RUN_STATUS_LABEL[run.status].toLowerCase()}`]
            : !active.length ? ["idle", "All paused"]
              : ["ok", "On schedule"];
    const tile: Tile = { label, value: `${active.length}`, context, tone, status };
    if (morning.state === "error") tile.note = "Morning check: latest run unavailable.";
    else if (run) {
      const age = relativeTime(run.started_at, now);
      const n = run.priorities.length;
      tile.note = `Morning check${age ? `, ${age}` : ""}: ${RUN_STATUS_LABEL[run.status]}`
        + (n ? ` · ${plural(n, "priority", "priorities")}` : "")
        + (run.summary?.trim() ? `. ${clip(run.summary)}` : "");
    }
    return tile;
  });
}

/** What the AI spend tile reads from GET /v1/system/usage. */
export type SpendUsage = {
  budget_eur: number; spent_eur: number; remaining_eur: number; over_budget: boolean; above_soft_budget?: boolean;
  daily?: { day: string; spent_eur: number }[];
};

/** Response guard for the usage fields the tile reads; null when one is
 *  missing. Daily rows that are not readable are left out. */
export function readSpend(x: unknown): SpendUsage | null {
  const u = x as Record<string, unknown> | null;
  if (typeof u !== "object" || u === null) return null;
  if (!isNum(u.budget_eur) || !isNum(u.spent_eur) || !isNum(u.remaining_eur) || typeof u.over_budget !== "boolean") return null;
  const daily = (Array.isArray(u.daily) ? u.daily.slice(0, 62) : [])
    .filter((d): d is { day: string; spent_eur: number } => typeof d?.day === "string" && d.day.length <= 32 && isNum(d.spent_eur));
  return {
    budget_eur: u.budget_eur, spent_eur: u.spent_eur, remaining_eur: u.remaining_eur, over_budget: u.over_budget,
    above_soft_budget: u.above_soft_budget === true, daily,
  };
}

/** AI spend this calendar month from GET /v1/system/usage, against the monthly budget. */
export function spendCard(source: Availability<SpendUsage>): Tile {
  const label = "AI spend";
  return tileOf(label, source, (u) => {
    const value = eur(u.spent_eur);
    if (u.over_budget) return { label, value, context: `The ${eur(u.budget_eur)} budget is used up.`, tone: "error", status: "Over budget" };
    if (u.budget_eur <= 0) return { label, value, context: "No monthly budget set.", tone: "idle", status: "No budget" };
    return {
      label, value, context: `${eur(Math.max(0, u.remaining_eur))} left of ${eur(u.budget_eur)} this month`,
      tone: u.above_soft_budget ? "warn" : "ok", status: u.above_soft_budget ? "Above soft budget" : "Within budget",
    };
  });
}

/** A daily amount: two decimals, up to four below €0.01 (SystemUsageChart). */
export function dailyEur(amount: number): string {
  if (Math.abs(amount) >= 0.01) return eur(amount);
  const [whole, fraction] = amount.toFixed(4).split(".");
  return `€${whole}.${fraction.replace(/0+$/, "").padEnd(2, "0")}`;
}

/** Spoken summary of the daily cost bars: the total over the days Core
 *  reports (only days with usage this calendar month) and the highest day,
 *  the first one on a tie. */
export function dailyCostSummary(days: { day: string; spent_eur: number }[]): string {
  const top = days.reduce<{ day: string; spent_eur: number } | null>((t, d) => (!t || d.spent_eur > t.spent_eur ? d : t), null);
  if (!top || top.spent_eur <= 0) return "No spend recorded this calendar month.";
  const total = days.reduce((sum, d) => sum + d.spent_eur, 0);
  return `${dailyEur(total)} spent this calendar month over ${plural(days.length, "day")} with usage, highest day ${dailyEur(top.spent_eur)} on ${top.day}.`;
}

/** "Waiting on you": agent actions and pairing requests waiting for the owner;
 *  `lines` are the first two, `empty` says why there are none. */
export function waitingSummary(
  pending: Availability<{ action: string }[]>, pairing: { device_name: string }[],
): { count: number; lines: string[]; empty: string } {
  const actions = pending.state === "ok" ? pending.value : null;
  const all = [...(actions ?? []).map((a) => a.action), ...pairing.map((p) => `${p.device_name} wants to pair`)];
  const empty = all.length ? ""
    : pending.state === "loading" ? "Loading…"
      : !actions ? "Agent approvals are unavailable right now."
        : "Nothing is waiting for you.";
  return { count: all.length, lines: all.slice(0, 2), empty };
}

/** One accessible name for a tile link: every visible line, plus the chart's
 *  summary, as sentences ("Loading…" said once). */
export function tileName(tile: Tile, chart?: string): string {
  const parts = [tile.label, tile.badge, tile.value === DASH ? "" : tile.value, tile.context, tile.status, tile.note, chart]
    .map((p) => (p ?? "").replace(/[.…]+$/, ""))
    .filter((p, i, all) => p && p !== all[i - 1]);
  return parts.join(". ");
}
