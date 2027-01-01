// Memecoin PAPER trader: the read contract, response guards, status selection
// and the pause call's outcome. Pure: no Vue or Tauri imports, so tests load
// this file directly. Formatters and decimal rules come from trading.ts.
//
// Core serves (owner session, like every /v1 route):
//   GET  /v1/trading/meme/overview          -> MemeOverview (raw shape below)
//   GET  /v1/trading/meme/candidates?limit=&before=
//        -> { candidates: Candidate[], next_before?: cursor } (next_before only
//           when older rows exist; older Core never sends it)
//   GET  /v1/trading/meme/trades?limit=     -> { trades: ClosedTrade[] }
//   POST /v1/trading/meme/pause             -> { paused: true }
// Strategies and Claude's decisions are in memeStrategies.ts.
// It is a simulation: no wallet, no signer, no execution path. The pause only
// stops new paper entries; exits keep running. Resuming is configuration-only
// on the Home Node, so this app has no resume action.
import { STALE_AFTER_MS, addDecimals, asOfText, chartNumber, decimalSign, formatMoney, type Decimal } from "./trading.ts";
import { formatTime } from "./timeFormat.ts";

export type OpenPosition = {
  mint: string;
  strategy_version: number;
  tokens: Decimal;
  cost_usd: Decimal;
  /** Executable value along the pool curve; null without a fresh mark. */
  value_usd: Decimal | null;
  opened_at: string;
  exit_failures: number;
  /** Exits stopped after repeated failures; the position keeps its slot. */
  stuck: boolean;
};

export type Gate = {
  closed_trades: number;
  min_closed_trades: number;
  duration_days: number;
  min_duration_days: number;
  trading_days: number;
  min_trading_days: number;
  net_result_usd: Decimal;
  net_expectancy_usd: Decimal;
  enough_trades: boolean;
  enough_time: boolean;
  enough_days: boolean;
  positive_expectancy: boolean;
  passed: boolean;
};

export type Goal = {
  multiple_target: Decimal;
  /** All null until there is progress to report. */
  multiple: Decimal | null;
  fraction_to_goal: Decimal | null;
  remaining_usd: Decimal | null;
  reached: boolean | null;
};

/** The trader's report; Core sends it only once a tick has produced one. */
export type MemeReport = {
  strategy_version: number;
  as_of: string;
  stake_usd: Decimal;
  equity_usd: Decimal;
  pnl: { realised_usd: Decimal; unrealised_usd: Decimal; failed_tx_fees_usd: Decimal; ai_cost_usd: Decimal; net_usd: Decimal };
  open_positions: OpenPosition[];
  gate: Gate;
  goal: Goal;
};

/** Claude's call budget; Core sends it only when the paper profile has an
 *  `agent` section, so null means Claude does not decide. */
export type AgentBudget = {
  calling: boolean;
  calls_last_hour: number;
  calls_last_day: number;
  max_calls_per_hour: number;
  max_calls_per_day: number;
  last_call_at: string | null;
  /** Three invalid replies in a row pause decisions. */
  paused_until: string | null;
  /** A plan limit backs every call off. */
  backoff_until: string | null;
};

export type MemeOverview = {
  enabled: boolean;
  running: boolean;
  paused: boolean;
  paused_at: string | null;
  /** A fixed reason from Core, never error detail. */
  last_error: string | null;
  agent: AgentBudget | null;
  report: MemeReport | null;
};

export type Candidate = {
  mint: string;
  observed_at: string;
  strategy_version: number;
  verdict: "accept" | "reject";
  reason: string | null;
  price_usd: Decimal | null;
  liquidity_usd: Decimal | null;
};

export type ClosedTrade = {
  mint: string;
  strategy_version: number;
  tokens: Decimal;
  cost_usd: Decimal;
  opened_at: string;
  closed_at: string;
  usd_out: Decimal;
  exit_fees_usd: Decimal;
  net_pnl_usd: Decimal;
  exit_reason: string;
};

/** Rows asked for per list; Core allows 1..100. */
export const LIST_LIMIT = 50;
export const MEME_LIMITS = { positions: 100, list: 100, text: 200, mint: 64 } as const;

// ---- response guards ----------------------------------------------------
// Fail closed: anything that is not exactly Core's shape, or claims a mode
// other than "paper", is an error state, never a partly drawn screen.

export type Obj = Record<string, unknown>;
export const isObj = (x: unknown): x is Obj => typeof x === "object" && x !== null && !Array.isArray(x);
export const isBool = (x: unknown): x is boolean => typeof x === "boolean";
export const isText = (x: unknown, max: number = MEME_LIMITS.text): x is string => typeof x === "string" && x.length <= max;
export const isTime = (x: unknown) => isText(x, 64) && !Number.isNaN(Date.parse(x));
export const isCount = (x: unknown) => Number.isSafeInteger(x) && (x as number) >= 0;
export const isDec = (x: unknown) => isText(x, 64) && decimalSign(x) !== null;
export const isMint = (x: unknown) => isText(x, MEME_LIMITS.mint) && /^[1-9A-HJ-NP-Za-km-z]+$/.test(x);
export const nullable = (x: unknown, check: (x: unknown) => boolean) => x === null || x === undefined || check(x);
export const isList = (x: unknown, max: number, each: (item: unknown) => boolean): x is unknown[] =>
  Array.isArray(x) && x.length <= max && x.every(each);

const isPosition = (p: unknown) =>
  isObj(p) && isMint(p.mint) && isCount(p.strategy_version) && isDec(p.tokens) && isDec(p.cost_usd)
  && nullable(p.value_usd, isDec) && isTime(p.opened_at) && isCount(p.exit_failures) && isBool(p.stuck);

const isGate = (g: unknown) =>
  isObj(g)
  && ["closed_trades", "min_closed_trades", "duration_days", "min_duration_days", "trading_days", "min_trading_days"].every((k) => isCount(g[k]))
  && isDec(g.net_result_usd) && isDec(g.net_expectancy_usd)
  && ["enough_trades", "enough_time", "enough_days", "positive_expectancy", "passed"].every((k) => isBool(g[k]));

const isGoal = (g: unknown) =>
  isObj(g) && isDec(g.multiple_target) && nullable(g.multiple, isDec) && nullable(g.fraction_to_goal, isDec)
  && nullable(g.remaining_usd, isDec) && nullable(g.reached, isBool);

const isPnl = (p: unknown) =>
  isObj(p) && [p.realised_usd, p.unrealised_usd, p.failed_tx_fees_usd, p.ai_cost_usd, p.net_usd].every(isDec);

const isAgent = (a: unknown) =>
  isObj(a) && isBool(a.calling)
  && [a.calls_last_hour, a.calls_last_day, a.max_calls_per_hour, a.max_calls_per_day].every(isCount)
  && [a.last_call_at, a.paused_until, a.backoff_until].every((t) => nullable(t, isTime));

function readAgent(a: unknown): AgentBudget | null {
  if (!isObj(a)) return null;
  const time = (t: unknown) => (t as string | undefined) ?? null;
  return {
    calling: a.calling as boolean,
    calls_last_hour: a.calls_last_hour as number, calls_last_day: a.calls_last_day as number,
    max_calls_per_hour: a.max_calls_per_hour as number, max_calls_per_day: a.max_calls_per_day as number,
    last_call_at: time(a.last_call_at), paused_until: time(a.paused_until), backoff_until: time(a.backoff_until),
  };
}

export function readOverview(x: unknown): MemeOverview | null {
  if (!isObj(x) || x.mode !== "paper") return null;
  if (!isBool(x.enabled) || !isBool(x.running) || !isBool(x.paused)) return null;
  if (!nullable(x.paused_at, isTime) || !nullable(x.last_error, isText) || !nullable(x.agent, isAgent)) return null;
  const status = {
    enabled: x.enabled, running: x.running, paused: x.paused,
    paused_at: (x.paused_at as string | undefined) ?? null, last_error: (x.last_error as string | undefined) ?? null,
    agent: readAgent(x.agent),
  };
  // Core adds the report fields together, or none of them.
  if (x.as_of === undefined && x.strategy_version === undefined) return { ...status, report: null };
  if (!isCount(x.strategy_version) || !isTime(x.as_of) || !isDec(x.stake_usd) || !isDec(x.equity_usd)) return null;
  if (!isPnl(x.pnl) || !isList(x.open_positions, MEME_LIMITS.positions, isPosition) || !isGate(x.gate) || !isGoal(x.goal)) return null;
  const goal = x.goal as Obj;
  return {
    ...status,
    report: {
      strategy_version: x.strategy_version as number, as_of: x.as_of as string,
      stake_usd: x.stake_usd as string, equity_usd: x.equity_usd as string,
      pnl: x.pnl as MemeReport["pnl"],
      open_positions: (x.open_positions as OpenPosition[]).map((p) => ({ ...p, value_usd: p.value_usd ?? null })),
      gate: x.gate as Gate,
      goal: {
        multiple_target: goal.multiple_target as string,
        multiple: (goal.multiple as string | undefined) ?? null,
        fraction_to_goal: (goal.fraction_to_goal as string | undefined) ?? null,
        remaining_usd: (goal.remaining_usd as string | undefined) ?? null,
        reached: (goal.reached as boolean | undefined) ?? null,
      },
    },
  };
}

const isCandidate = (c: unknown) =>
  isObj(c) && isMint(c.mint) && isTime(c.observed_at) && isCount(c.strategy_version)
  && (c.verdict === "accept" ? nullable(c.reason, () => false) : c.verdict === "reject" && isText(c.reason, 64))
  && nullable(c.price_usd, isDec) && nullable(c.liquidity_usd, isDec);

export function readCandidates(x: unknown): Candidate[] | null {
  if (!isObj(x) || !isList(x.candidates, MEME_LIMITS.list, isCandidate)) return null;
  return (x.candidates as Candidate[]).map((c) => ({ ...c, reason: c.reason ?? null, price_usd: c.price_usd ?? null, liquidity_usd: c.liquidity_usd ?? null }));
}

/** Rows of candidate decisions kept on screen across "Load older" pages. */
export const CANDIDATE_CAP = 500;
export type CandidatePage = { rows: Candidate[]; next: string | null };

/** Core's opaque paging cursor. Anything else means "no more pages". */
export const isCursor = (x: unknown): x is string => typeof x === "string" && /^[A-Za-z0-9._~:-]{1,128}$/.test(x);

export function readCandidatePage(x: unknown): CandidatePage | null {
  const rows = readCandidates(x);
  if (!rows) return null;
  const next = (x as Obj).next_before;
  return { rows: unseen(new Set(), rows), next: isCursor(next) ? next : null };
}

/** One decision: also the row key on screen. */
export const candidateKey = (c: Candidate) => `${c.mint}|${c.observed_at}|${c.strategy_version}`;
/** Rows whose key is not in `seen` yet; adds their keys. */
const unseen = (seen: Set<string>, rows: Candidate[]) => rows.filter((c) => !seen.has(candidateKey(c)) && !!seen.add(candidateKey(c)));

/** Append an older page: drop rows already shown, keep at most CANDIDATE_CAP
 *  and stop paging once the cap is reached. */
export function appendCandidates(have: CandidatePage, page: CandidatePage): CandidatePage {
  const rows = [...have.rows, ...unseen(new Set(have.rows.map(candidateKey)), page.rows)].slice(0, CANDIDATE_CAP);
  return { rows, next: rows.length >= CANDIDATE_CAP ? null : page.next };
}

export const candidatesCapped = (p: CandidatePage) => p.rows.length >= CANDIDATE_CAP;

/** Merge a fresh first page into what is shown: new rows go on top, loaded
 *  older pages and their cursor stay. At the cap the oldest rows drop off and
 *  paging ends. A fresh page with no overlap and more pages behind it leaves
 *  a gap: start over. */
export function prependCandidates(have: CandidatePage, page: CandidatePage): CandidatePage {
  const fresh = unseen(new Set(have.rows.map(candidateKey)), page.rows);
  if (!have.rows.length || (page.next && fresh.length === page.rows.length)) return page;
  const rows = [...fresh, ...have.rows].slice(0, CANDIDATE_CAP);
  return { rows, next: rows.length >= CANDIDATE_CAP ? null : have.next };
}

export type MemeRead<T> = { kind: "loading" } | { kind: "failed"; failure: MemeFailure } | { kind: "ok"; data: T };

/** Settle a finished read. With `keep`, a failure over shown data keeps it
 *  (reported as `quiet`); with `merge`, a success merges into it. */
export function settleRead<T>(
  have: MemeRead<T>, next: MemeRead<T>, opts: { keep: boolean; merge?: (have: T, fresh: T) => T },
): { state: MemeRead<T>; quiet: MemeFailure | null } {
  if (have.kind !== "ok") return { state: next, quiet: null };
  if (next.kind === "failed") return opts.keep ? { state: have, quiet: next.failure } : { state: next, quiet: null };
  if (next.kind === "ok" && opts.merge) return { state: { kind: "ok", data: opts.merge(have.data, next.data) }, quiet: null };
  return { state: next, quiet: null };
}

/** Append an older page fetched from cursor `before`, only while that cursor
 *  is still the shown one (a refresh or reset may have moved on). */
export function appendOlder(have: MemeRead<CandidatePage>, before: string, page: CandidatePage): MemeRead<CandidatePage> {
  return have.kind === "ok" && have.data.next === before ? { kind: "ok", data: appendCandidates(have.data, page) } : have;
}

// ---- auto-refresh ---------------------------------------------------------
/** The trader ticks every 60 s; the page follows while it is in view. */
export const AUTO_REFRESH_MS = 60_000;

/** Run `refresh` every `everyMs` while active, never two at once. Becoming
 *  active again refreshes once, then restarts the timer; the first activation
 *  does not, because the page has just loaded. */
export function autoRefresher(
  refresh: () => Promise<unknown>,
  everyMs: number = AUTO_REFRESH_MS,
  timers: { set: (f: () => void, ms: number) => unknown; clear: (t: unknown) => void } = {
    set: (f, ms) => setInterval(f, ms), clear: (t) => clearInterval(t as ReturnType<typeof setInterval>),
  },
) {
  let timer: unknown = null;
  let busy = false;
  let started = false;
  async function tick(): Promise<void> {
    if (busy) return;
    busy = true;
    try { await refresh(); } catch { /* the reads keep their own failure state */ } finally { busy = false; }
  }
  return {
    tick,
    /** Call whenever visibility or the lock changes; false also stops it. */
    setActive(on: boolean): void {
      if (on === (timer !== null)) return;
      if (!on) {
        timers.clear(timer);
        timer = null;
        return;
      }
      if (started) void tick();
      started = true;
      timer = timers.set(() => void tick(), everyMs);
    },
  };
}

/** "Updated 14:05", in local time. */
export const updatedText = (d: Date) => `Updated ${formatTime(d)}`;

const isTrade = (t: unknown) =>
  isObj(t) && isMint(t.mint) && isCount(t.strategy_version) && isTime(t.opened_at) && isTime(t.closed_at)
  && [t.tokens, t.cost_usd, t.usd_out, t.exit_fees_usd, t.net_pnl_usd].every(isDec) && isText(t.exit_reason, 64);

export function readTrades(x: unknown): ClosedTrade[] | null {
  if (!isObj(x) || !isList(x.trades, MEME_LIMITS.list, isTrade)) return null;
  return x.trades as ClosedTrade[];
}

// ---- status -------------------------------------------------------------

export type MemeStatusKind = "disabled" | "stopped" | "paused" | "halted" | "starting" | "running";
export type MemeStatus = { kind: MemeStatusKind; label: string; tone: "neutral" | "acc" | "neg"; detail: string };

/** One honest headline for the trader, most restrictive first: off, not
 *  running, paused, last tick stopped, no report yet, running. */
export function memeStatus(o: MemeOverview): MemeStatus {
  if (!o.enabled) {
    return {
      kind: "disabled", label: "Off", tone: "neutral",
      detail: "Paper trading is off, which is the default. Only the owner can turn it on, in Core's configuration on the Home Node; this app cannot.",
    };
  }
  if (!o.running) {
    return { kind: "stopped", label: "Not running", tone: "neg", detail: o.last_error ? `${o.last_error}.` : "Paper trading is turned on, but the trader is not running. The Core log says why." };
  }
  if (o.paused) {
    return {
      kind: "paused", label: "Paused", tone: "neg",
      // A failing tick also stops exits, so do not claim they run.
      detail: o.last_error
        ? `No new paper entries. The last tick also stopped: ${o.last_error}. Open paper positions may not be valued or exited until it recovers; the Core log has the details.`
        : "No new paper entries. Open paper positions are still valued and exited.",
    };
  }
  if (o.last_error) {
    return { kind: "halted", label: "Tick stopped", tone: "neg", detail: `The last tick stopped: ${o.last_error}. Core tries again every minute; the Core log has the details.` };
  }
  if (!o.report) return { kind: "starting", label: "Starting", tone: "neutral", detail: "The trader is running but has not reported yet. A tick runs every minute." };
  return { kind: "running", label: "Running · paper", tone: "acc", detail: "Simulating on read-only market data. Exits and entries run every minute." };
}

export type AgentStatusKind = "off" | "stopped" | "paused" | "backoff" | "calling" | "active";
export type AgentStatus = { kind: AgentStatusKind; label: string; tone: "neutral" | "acc" | "neg"; detail: string; until: string | null };

const later = (t: string | null, now: number) => t !== null && Date.parse(t) > now;

/** Claude's state as the strategy agent, most restrictive first: off, stopped
 *  by the trader's state, paused after invalid replies, backing off after a
 *  plan limit, calling, active. Code exits run in every state. */
export function agentStatus(o: MemeOverview, now: number): AgentStatus {
  const a = o.agent;
  if (!a) {
    return {
      kind: "off", label: "Off", tone: "neutral", until: null,
      detail: "Claude does not decide. Each enabled strategy enters on its own signal. The paper profile's agent section on the Home Node turns Claude on.",
    };
  }
  const exits = "Code exits (stop loss, trailing stop, take profit, liquidity drop, time stop) keep running.";
  if (!o.enabled || !o.running || o.paused) {
    return { kind: "stopped", label: "Not deciding", tone: "neutral", until: null, detail: `The trader is ${o.paused ? "paused" : "not running"}, so Claude makes no new calls. ${exits}` };
  }
  if (later(a.paused_until, now)) {
    return { kind: "paused", label: "Paused", tone: "neg", until: a.paused_until, detail: `Three invalid replies in a row paused Claude's decisions. ${exits}` };
  }
  if (later(a.backoff_until, now)) {
    return { kind: "backoff", label: "Backing off", tone: "neg", until: a.backoff_until, detail: `A plan limit was hit, so calls wait. ${exits}` };
  }
  const budget = `${a.calls_last_hour} of ${a.max_calls_per_hour} calls this hour, ${a.calls_last_day} of ${a.max_calls_per_day} in the last day.`;
  if (a.calling) return { kind: "calling", label: "Deciding now", tone: "acc", until: null, detail: `A call is running. ${budget}` };
  return { kind: "active", label: "Active", tone: "acc", until: null, detail: `Claude decides paper entries and early exits, at most every 15 minutes. ${budget}` };
}

/** How old the report is when that is past the stale limit; else null. */
export function reportAge(o: MemeOverview, now: number): number | null {
  if (!o.report) return null;
  const at = Date.parse(o.report.as_of);
  const age = Number.isNaN(at) ? Infinity : now - at;
  return age > STALE_AFTER_MS ? age : null;
}

export const stuckCount = (o: MemeOverview) => o.report?.open_positions.filter((p) => p.stuck).length ?? 0;

/** The trading desk's memecoin pot card. Paper money: shown on its own and
 *  never added to net worth. `figures` is null when there is nothing to show
 *  (off, no report yet, or no answer); `quiet` then says why in one line. */
export type MemePotSummary = {
  /** The trader's state as text, e.g. "Running", "Paused", "Off" (the card's
   *  badge already says paper). */
  state: string;
  tone: MemeStatus["tone"];
  quiet: string | null;
  figures: {
    equity: string;
    /** "Stake $250.00". */
    stake: string;
    /** "Net +$20.12": the sign is in the text; `netUsd` only picks a colour. */
    net: string;
    netUsd: Decimal;
    /** "No open positions", "3 open positions · 1 stuck". */
    positions: string;
    /** "Gate passed · 34 closed trades", "Gate: 12 of 30 closed trades",
     *  "Gate not passed · 34 of 30 closed trades" (another check is short). */
    gate: string;
    /** "as of 10:42" when the report is older than STALE_AFTER_MS; else null. */
    asOf: string | null;
  } | null;
};

/** Summary for the pot card; `o` null when the overview could not be read. */
export function memePotSummary(o: MemeOverview | null, now = Date.now()): MemePotSummary {
  if (!o) return { state: "Unavailable", tone: "neutral", quiet: "Paper trader status unavailable right now.", figures: null };
  const status = memeStatus(o);
  const state = status.kind === "running" ? "Running" : status.label;
  const head = { state, tone: status.tone };
  if (!o.enabled) return { ...head, quiet: "Paper trading is off.", figures: null };
  const r = o.report;
  // Keep the state: "Not running" or "Tick stopped" must not read as "Starting".
  if (!r) return { ...head, quiet: `${state} · no paper report yet.`, figures: null };
  const open = r.open_positions.length;
  const stuck = stuckCount(o);
  const g = r.gate;
  return {
    ...head,
    quiet: null,
    figures: {
      equity: usd(r.equity_usd),
      stake: `Stake ${usd(r.stake_usd)}`,
      net: `Net ${usd(r.pnl.net_usd, { sign: true })}`,
      netUsd: r.pnl.net_usd,
      positions: (open === 0 ? "No open positions" : open === 1 ? "1 open position" : `${open} open positions`) + (stuck ? ` · ${stuck} stuck` : ""),
      gate: g.passed
        ? `Gate passed · ${g.closed_trades} closed trades`
        : g.closed_trades === 0
          ? `Gate: no closed trades yet, needs ${g.min_closed_trades}`
          : g.closed_trades < g.min_closed_trades
            ? `Gate: ${g.closed_trades} of ${g.min_closed_trades} closed trades`
            // Enough trades, but time, trading days or expectancy still short.
            : `Gate not passed · ${g.closed_trades} of ${g.min_closed_trades} closed trades`,
      asOf: reportAge(o, now) === null ? null : `as of ${asOfText(r.as_of, now)}`,
    },
  };
}

export const RESUME_TEXT =
  "Resuming is configuration-only, on the Home Node: copy the paused-at time into JARVIS_MEMECOIN_PAPER_RESUME_PAUSED_AT in core.env and restart Core. This app cannot resume.";

// ---- read failures ------------------------------------------------------

export type MemeFailure = "no-api" | "unreachable" | "signin" | "unavailable" | "failed";

/** Classify a failed read (ApiError / NetworkError from api.ts, by shape). */
export function memeFailure(error: unknown): MemeFailure {
  const e = error as { name?: string; status?: number } | null;
  if (e?.name === "NetworkError") return "unreachable";
  if (e?.name === "ApiError") {
    if (e.status === 404 || e.status === 405 || e.status === 501) return "no-api";
    if (e.status === 401) return "signin";
    // Busy or no answer from what Core asks: worth another try.
    if ([429, 503, 504].includes(e.status ?? 0)) return "unavailable";
  }
  return "failed";
}

export function failureText(f: MemeFailure): string {
  switch (f) {
    case "no-api": return "This Core has no memecoin paper trader yet. Update Core on your Home Node.";
    case "unreachable": return "No answer from your Home Node. Check the connection.";
    case "signin": return "Your session is not valid. Sign in again on the Core page.";
    case "unavailable": return "Core could not read the paper trader's data just now. Try again in a minute.";
    case "failed": return "Core returned an answer this app does not understand, or an error. Try again later.";
  }
}

// ---- pause --------------------------------------------------------------

export type PauseOutcome = { ok: true; at: string } | { ok: false; at: string; message: string; status?: number };

const clock = (d: Date) => `${d.toISOString().slice(11, 19)} UTC`;

/** Send the pause and word the outcome for the owner. Every message says
 *  when, what Core answered and whether the pause is in effect, so it can be
 *  matched with Core's audit log (event memecoin.paper.pause). */
export async function sendPause(post: () => Promise<unknown>, now: () => Date = () => new Date()): Promise<PauseOutcome> {
  let answer: unknown;
  try {
    answer = await post();
  } catch (error) {
    const at = clock(now());
    const e = error as { name?: string; status?: number } | null;
    if (e?.name === "NetworkError") {
      return { ok: false, at, message: `No answer from the Home Node at ${at}. It is unknown whether the pause arrived; reload the status before trying again.` };
    }
    if (e?.name === "ApiError" && typeof e.status === "number") {
      if (e.status === 401) return { ok: false, at, message: `Pause refused at ${at} (HTTP 401): your session is not valid, so nothing changed. Sign in again on the Core page, then pause again.` };
      if (e.status === 503) {
        return { ok: false, at, status: 503, message: `Pause not saved at ${at} (HTTP 503): Core stopped new entries, but could not store the pause, so a restart would undo it. Pause again until it is confirmed.` };
      }
      if (e.status === 404 || e.status === 405 || e.status === 501) return { ok: false, at, message: `Pause not available at ${at} (HTTP ${e.status}): this Core has no memecoin pause, so nothing changed.` };
      return { ok: false, at, message: `Pause failed at ${at} (HTTP ${e.status}). The pause is not confirmed; try again.` };
    }
    return { ok: false, at, message: `Pause could not be sent at ${at}. The pause is not confirmed; try again.` };
  }
  const at = clock(now());
  if (isObj(answer) && answer.paused === true) return { ok: true, at };
  return { ok: false, at, message: `Core answered at ${at}, but did not confirm the pause. Reload the status to check it.` };
}

// ---- display --------------------------------------------------------------

/** "7xKX…gAsU": a mint is long and unreadable; the full one goes in a title. */
export const shortMint = (mint: string) => (mint.length > 12 ? `${mint.slice(0, 4)}…${mint.slice(-4)}` : mint);

/** Dollars; amounts below a cent keep their digits so a fee never reads $0.00. */
export function usd(value: unknown, { sign = false } = {}): string {
  const n = chartNumber(value);
  const frac = typeof value === "string" ? (value.split(".")[1] ?? "").replace(/0+$/, "").length : 0;
  const tiny = n !== null && n !== 0 && Math.abs(n) < 0.01;
  return formatMoney(value, "USD", { sign, places: tiny ? Math.min(8, Math.max(2, frac)) : 2 });
}

/** Share of a minimum reached, 0..100, for a meter. */
export const progressPct = (have: number, need: number) => (need <= 0 ? 100 : Math.min(100, Math.max(0, (have / need) * 100)));

/** fraction_to_goal (0..1 as a decimal string) as 0..100; null when unknown. */
export function goalPct(fraction: unknown): number | null {
  const n = chartNumber(fraction);
  return n === null ? null : Math.min(100, Math.max(0, n * 100));
}

export const REJECT_REASONS: Record<string, string> = {
  data_unavailable: "Market data unavailable",
  stale_snapshot: "Market data too old",
  invalid_snapshot: "Market data inconsistent",
  denied: "On the deny list",
  mint_authority_active: "Mint authority still active",
  freeze_authority_active: "Freeze authority still active",
  unknown_extension: "Unknown token extension",
  extension_not_allowed: "Token extension not allowed",
  extension_authority_active: "Extension authority active",
  lp_not_secured: "Liquidity not locked or burned",
  lp_unlocks_too_soon: "Liquidity unlocks too soon",
  liquidity_too_low: "Liquidity too low",
  pool_too_young: "Pool too young",
  holder_concentration_too_high: "Top holders own too much",
  no_sell_route: "No route to sell",
  sell_impact_too_high: "Selling moves the price too much",
  creator_holds_too_much: "Creator holds too much",
  bundled_launch: "Bundled launch",
  creator_selling: "Creator selling",
};

export const EXIT_REASONS: Record<string, string> = {
  liquidity_drop: "Liquidity dropped",
  stop_loss: "Stop loss",
  take_profit: "Take profit",
  time_stop: "Time stop",
  trailing_stop: "Trailing stop",
  agent_exit: "Exited by Claude",
  leader_exit: "Copied wallet sold",
  rug_exit: "Rug warning",
};

/** Why a copy wallet's swap was not copied. */
export const COPY_SKIP_REASONS: Record<string, string> = {
  price_ran: "Price moved up before our fill",
  stale: "Signal too old",
  leader_already_out: "Leader already sold",
  small_leader: "Leader's trade too small",
  queue_full: "Signal queue full",
  filter: "Failed the token filters",
  caps: "Risk limit reached",
  paused: "Trading paused",
  disabled: "Copying disabled",
};

/** Why a copy wallet was dropped. */
export const COPY_DROP_REASONS: Record<string, string> = {
  drawdown: "Drawdown too deep",
  losing_streak: "Losing streak",
  rug_exposure: "Copies hit rug exits",
  front_runs_copiers: "Front-runs copiers",
  too_fast: "Holds too briefly to copy",
  inactive: "Inactive",
  clustered: "Trades in step with a better wallet",
  claude_review: "Dropped after Claude review",
};

export const COPY_WALLET_STATUSES: Record<string, string> = {
  candidate: "Candidate",
  probation: "On probation",
  followed: "Followed",
  dropped: "Dropped",
};

export const COPY_WALLET_SOURCES: Record<string, string> = {
  owner: "Added by you",
  discovered: "Discovered",
};

/** A known code's label; an unknown one is shown as its code, marked as such. */
export const reasonLabel = (labels: Record<string, string>, code: string | null) =>
  code === null ? "—" : Object.prototype.hasOwnProperty.call(labels, code) ? labels[code] : `Other (${code})`;

// ---- charts ---------------------------------------------------------------
// Paper money only: never added to net worth or mixed with real amounts.

/** Rows the charts read (Core's maximum), so each chart covers a known window. */
export const CHART_LIMIT = 100;
export const EQUITY_NOTE = "Newest 100 closed trades · excludes AI and failed-transaction costs";

/** One closed trade on the curve; `total` is the exact running net. The curve
 *  itself starts at 0, before the first trade. */
export type EquityPoint = { at: string; net: Decimal; total: Decimal };

const minus = (d: Decimal) => (d.startsWith("-") ? d.slice(1) : `-${d}`);
/** b - a > 0, exactly. */
const above = (b: Decimal, a: Decimal) => decimalSign(addDecimals(b, minus(a))) === 1;

/** Running sum of net_pnl_usd, oldest close first, summed exactly. Trades that
 *  closed at the same time keep the order Core sent them in (newest first);
 *  Core breaks no such ties, so they may swap between reads, which changes only
 *  the order of points with the same time, never the final total. */
export function equitySeries(trades: ClosedTrade[]): EquityPoint[] {
  let total: Decimal = "0";
  return trades
    .map((t) => ({ t, ms: Date.parse(t.closed_at) }))
    .sort((a, b) => a.ms - b.ms)
    .map(({ t }) => {
      total = addDecimals(total, t.net_pnl_usd);
      return { at: t.closed_at, net: t.net_pnl_usd, total };
    });
}

/** The largest fall from a running peak, exactly; the peak starts at 0. */
export function maxDrawdown(points: EquityPoint[]): Decimal {
  let peak: Decimal = "0";
  let worst: Decimal = "0";
  for (const p of points) {
    if (above(p.total, peak)) peak = p.total;
    const fall = addDecimals(peak, minus(p.total));
    if (above(fall, worst)) worst = fall;
  }
  return worst;
}

/** "12 closed trades: net +$4.20, max drawdown $3.10". */
export function equitySummary(points: EquityPoint[]): string {
  if (!points.length) return "No closed paper trades yet.";
  const n = points.length;
  return `${n} closed ${n === 1 ? "trade" : "trades"}: net ${usd(points[n - 1].total, { sign: true })}, max drawdown ${usd(maxDrawdown(points))}`;
}

/** Exit codes called out in text as well as colour. */
export const EXIT_FLAGS: Record<string, string> = { rug_exit: "Rug", leader_exit: "Copy" };
/** The rug filter's reject codes. */
export const REJECT_FLAGS: Record<string, string> = { creator_holds_too_much: "Rug filter", bundled_launch: "Rug filter", creator_selling: "Rug filter" };

export type ReasonCount = { code: string; label: string; count: number; flag: string | null };

/** Codes counted, most frequent first, then by label; unknown codes keep their code. */
export function reasonCounts(codes: string[], labels: Record<string, string>, flags: Record<string, string> = {}): ReasonCount[] {
  const counts = new Map<string, number>();
  for (const code of codes) counts.set(code, (counts.get(code) ?? 0) + 1);
  return [...counts].map(([code, count]) => ({
    code, label: reasonLabel(labels, code), count, flag: Object.prototype.hasOwnProperty.call(flags, code) ? flags[code] : null,
  })).sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
}

/** Net result per strategy for bars around zero: `share` is -1..1 of the largest |net|.
 *  Best first, ties by id. */
export function strategyBars<S extends { id: string; performance: { net_usd: Decimal } }>(list: S[]): { strategy: S; net: number; share: number }[] {
  const rows = list.map((strategy) => ({ strategy, net: chartNumber(strategy.performance.net_usd) ?? 0 }));
  const max = Math.max(0, ...rows.map((r) => Math.abs(r.net)));
  return rows
    .map((r) => ({ ...r, share: max ? r.net / max : 0 }))
    .sort((a, b) => b.net - a.net || a.strategy.id.localeCompare(b.strategy.id));
}
