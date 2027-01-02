// Signal copier: the read contract, response guards and display helpers. Pure:
// no Vue or Tauri imports, so tests load this file directly.
//
// Core serves (owner session), base /v1/trading/copier:
//   GET  /status                              -> CopierStatus, or { enabled: false }
//   GET  /channels                            -> { channels: CopierChannel[] }
//   GET  /signals?limit=                      -> { signals: Signal[] }, newest first
//   GET  /trades/{environment}/{message_id}   -> TradeDetail
//   POST /halt { environment?, flatten }      -> HaltReply
// Times are Unix milliseconds (`_ms`), decimals are strings, Discord ids are
// digit strings. Codes this app does not know stay visible as words; anything
// else that is not this shape is an error state. Resuming and approving are
// signed by native commands.
import {
  isBool, isCount, isDec, isList, isObj, isText, memeFailure, nullable, type MemeFailure, type MemeRead, type Obj,
} from "./memecoin.ts";
import { humanizeCode, isCode, plain } from "./memeStrategies.ts";
import { ageText, asOfText, chartNumber, decimalSign, formatDecimal, type Decimal } from "./trading.ts";
import { formatDateTime, formatTime } from "./timeFormat.ts";

export const ENVIRONMENTS = ["simulation", "production"] as const;
export type CopierEnv = (typeof ENVIRONMENTS)[number];
/** The words that keep play money and real money apart, everywhere. */
export const ENV_TEXT: Record<CopierEnv, { name: string; money: string; badge: string }> = {
  simulation: { name: "Simulation", money: "Play money", badge: "td-outline" },
  production: { name: "Live", money: "Real money", badge: "dng" },
};

export type Trade = {
  /** The broker's name for it: `dc-<channel id>` for a channel. */
  strategy: string;
  /** Null: not a channel this app knows how to name. */
  channel_id: string | null;
  message_id: string;
  /** `<strategy>:<message id>` as the broker has it, for its command line. */
  key: string;
  symbol: string;
  side: "LONG" | "SHORT";
  phase: "open" | "closing" | "closed";
  /** An order's outcome is unknown and being looked up. */
  reconciling: boolean;
  /** An entry order may still fill; null when Core does not say. */
  entries_resting: boolean | null;
  /** Confirmed stop orders cover the whole position. */
  protected: boolean;
  filled: Decimal;
  remaining: Decimal;
  entry: Decimal;
  stop_loss: Decimal;
  moving_stop_to: Decimal | null;
  opened_at_ms: number;
  closed_at_ms: number | null;
  realized_pnl: Decimal | null;
  issue: string | null;
  /** You ended it on the Home Node, and how it was known that nothing was left
   *  on WEEX. The result is then an assumption. */
  ended_by_owner: string | null;
  /** When the broker last saw the whole position covered by its stop, and when
   *  it last read the position and its entry orders. Null: not since it started. */
  stop_confirmed_at_ms: number | null;
  read_at_ms: number | null;
  // Not in the broker's own answer: null until Core sends them.
  take_profits: Decimal[] | null;
  leverage: number | null;
  mark_price: Decimal | null;
  unrealized_pnl: Decimal | null;
};

export type CopierStrategy = { strategy: string; channel_id: string | null; enabled: boolean; expires_at_ms: number; disabled_reason: string | null };

/** Rolling 24 hours and 7 days, all channels of the environment together. */
export type Account = {
  equity: Decimal | null;
  pnl_24h: Decimal | null;
  pnl_7d: Decimal | null;
  daily_used_pct: Decimal | null;
  daily_limit_pct: Decimal | null;
  weekly_used_pct: Decimal | null;
  weekly_limit_pct: Decimal | null;
  max_open_trades: number | null;
  /** When these figures were read; null: with the report itself. */
  as_of_ms: number | null;
};

export type EnvStatus = {
  /** The broker has an exchange client for it. */
  available: boolean;
  credentials: boolean;
  halted: boolean;
  flatten_pending: boolean;
  /** False: the halt is in memory only and a restart may undo it. */
  halt_persisted: boolean;
  /** What a resume is signed against; null when Core does not send it. */
  halt_sha256: string | null;
  /** Open trades match the exchange since the last restart. */
  reconciled: boolean;
  /** The record of trades is from a newer broker: this one is halted, watches
   *  nothing, and does not know which trades are open. */
  ledger_too_new: boolean;
  strategies: CopierStrategy[];
  trades: Trade[];
  account: Account | null;
};

/** How far the stop of a channel has got in one account. */
export type StopState = {
  /** Sent without a known result: these may still open a trade. */
  entries_in_flight: number;
  /** The broker said of every open trade that no entry order is left. */
  resting_entries_cancelled: boolean;
  /** The broker could not find out what became of an order. */
  order_unresolved: boolean;
};
/** Null: that account is unknown. */
export type StopReport = Record<CopierEnv, StopState | null>;

/** The Discord reader; null when Core cannot reach it. */
export type Reader = { state: string; issues: string[] };

export type CopierStatus = {
  enabled: true;
  as_of_ms: number;
  /** Live trading is switched on at the Home Node. */
  live_enabled: boolean;
  /** Whether this Core can send live orders at all. An older Core does not say
   *  so and sends none. It only changes what the app says. */
  live_orders_supported: boolean;
  issues: string[];
  reader: Reader | null;
  /** Null when Core cannot reach the broker. */
  simulation: EnvStatus | null;
  production: EnvStatus | null;
  /** Stopped channels that are not finished or need a look on WEEX; null when
   *  Core cannot tell or does not send it yet. */
  stops: (StopReport & { channel_id: string })[] | null;
};

export type CopierChannel = {
  id: string;
  guild_id: string;
  guild_name: string | null;
  name: string;
  active_version: number | null;
  latest_version: number | null;
  /** False: the stored signature no longer verifies, so no new trades. */
  approval_valid: boolean;
  /** You stopped it, but Core could not save that: it holds until Core restarts. */
  stop_unconfirmed: boolean;
};

export type EntryPrice = "market" | { limit: Decimal } | { range: { low: Decimal; high: Decimal } } | { market_and_limit: Decimal };
export type Intent = { instrument: string; side: "buy" | "sell"; entry: EntryPrice; sl: Decimal; tps: Decimal[] };
/** A follow-up action code, with its value where it has one. */
export type Action = { code: string; value: Decimal | null };
/** What the template made of one message. */
export type Outcome =
  | { kind: "entry"; intent: Intent }
  | { kind: "followup"; reply_to: string | null; actions: Action[] }
  | { kind: "skipped"; reason: string };

export type Dispatch = {
  environment: CopierEnv;
  result: string;
  reason: string | null;
  sent_at_ms: number | null;
  replied_at_ms: number | null;
};

/** One message from a trusted author. Core stores no message text. */
export type Signal = {
  message_id: string;
  channel_id: string;
  posted_at_ms: number;
  edited_at_ms: number | null;
  /** Read later, after a lost connection: never opens a trade. */
  backfilled: boolean;
  outcome: Outcome;
  /** Why Core sent nothing to the broker. */
  reason: string | null;
  target_message_id: string | null;
  dispatches: Dispatch[];
};

export type TradeDetail = {
  /** When Core read the trade from the broker. */
  as_of_ms: number;
  /** This account's open trades match the exchange (see EnvStatus). */
  reconciled: boolean;
  trade: Trade;
  channel: CopierChannel | null;
  signal: Signal | null;
  /** Follow-ups that target this trade, oldest first. */
  followups: Signal[];
};

// ---- guards -----------------------------------------------------------------

export const COPIER_LIMITS = { trades: 100, strategies: 32, channels: 32, signals: 100, followups: 100, issues: 32, name: 100, tps: 5 } as const;

export const isEnvironment = (x: unknown): x is CopierEnv => ENVIRONMENTS.includes(x as CopierEnv);
/** A Discord id: digits only, also before it goes into a path. */
export const isSnowflake = (x: unknown): x is string => typeof x === "string" && /^[1-9][0-9]{0,19}$/.test(x);
export const isMs = (x: unknown) => isCount(x) && (x as number) > 0 && (x as number) <= 8.64e15;
const isSymbol = (x: unknown) => typeof x === "string" && /^[A-Z0-9_]{2,32}$/.test(x);
export const isVersionNumber = (x: unknown) => isCount(x) && (x as number) >= 1;
export const isSha256 = (x: unknown): x is string => typeof x === "string" && /^[0-9a-f]{64}$/.test(x);
const isCodeText = (x: unknown) => isCode(x, 64);
/** Prices and levels; a quantity may also be 0. */
const isAbove0 = (x: unknown) => isDec(x) && decimalSign(x) === 1;
const isQuantity = (x: unknown) => isDec(x) && decimalSign(x) !== -1;
const isSide = (x: unknown) => x === "LONG" || x === "SHORT";
const orNull = <T>(x: unknown) => (x ?? null) as T | null;
/** The broker's message id. Core adds `-e<ms>` for an edit and `-d` for a
 *  deletion; a message opens one trade at most, so the plain id names it. */
const messageId = (x: unknown) => (typeof x === "string" ? (/^([1-9][0-9]{0,19})(?:-e[0-9]+|-d)?$/.exec(x)?.[1] ?? null) : null);
/** `dc-<channel id>`: one channel is one strategy. */
const strategyChannel = (x: string) => (x.startsWith("dc-") && isSnowflake(x.slice(3)) ? x.slice(3) : null);
/** The broker's own rule for a strategy's name. */
const isStrategy = (x: unknown): x is string => typeof x === "string" && /^[a-z0-9_-]{1,64}$/.test(x);

function readTrade(t: unknown): Trade | null {
  if (!isObj(t) || !isStrategy(t.strategy_id)) return null;
  const channel_id = strategyChannel(t.strategy_id);
  // Only a channel's messages have Discord ids; for another strategy the
  // broker's own rule holds.
  const message_id = messageId(t.message_id) ?? (channel_id === null && typeof t.message_id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(t.message_id) ? t.message_id : null);
  if (message_id === null || !isSymbol(t.symbol) || !isSide(t.side)) return null;
  if (!["open", "closing", "closed"].includes(t.phase as string) || !isBool(t.reconciling) || !nullable(t.entries_resting, isBool) || !isBool(t.protected)) return null;
  // `remaining` may be above `filled`: the broker counts an entry order whose
  // outcome is still unknown towards the position.
  // A trade that you ended may be one the broker never had: its levels are 0.
  if (![t.filled, t.remaining].every(isQuantity) || ![t.entry, t.stop_loss].every(t.ended_by_owner == null ? isAbove0 : isQuantity)) return null;
  if (!isMs(t.opened_at_ms) || !nullable(t.closed_at_ms, isMs) || (t.phase === "closed") !== (t.closed_at_ms != null)) return null;
  if (![t.moving_stop_to, t.mark_price].every((d) => nullable(d, isAbove0)) || ![t.realized_pnl, t.unrealized_pnl].every((d) => nullable(d, isDec))) return null;
  if (!nullable(t.ended_by_owner, isCodeText) || ![t.stop_confirmed_at_ms, t.read_at_ms].every((at) => nullable(at, isMs))) return null;
  if (!nullable(t.issue, isCodeText) || !nullable(t.leverage, isVersionNumber)) return null;
  if (!nullable(t.take_profits, (l) => isList(l, COPIER_LIMITS.tps, isAbove0))) return null;
  return {
    strategy: t.strategy_id, channel_id, message_id, key: `${t.strategy_id}:${t.message_id as string}`, symbol: t.symbol as string, side: t.side as Trade["side"], phase: t.phase as Trade["phase"],
    reconciling: t.reconciling, entries_resting: orNull(t.entries_resting), protected: t.protected, filled: t.filled as string, remaining: t.remaining as string,
    entry: t.entry as string, stop_loss: t.stop_loss as string, moving_stop_to: orNull(t.moving_stop_to),
    opened_at_ms: t.opened_at_ms as number, closed_at_ms: orNull(t.closed_at_ms), realized_pnl: orNull(t.realized_pnl),
    issue: orNull(t.issue), ended_by_owner: orNull(t.ended_by_owner), stop_confirmed_at_ms: orNull(t.stop_confirmed_at_ms), read_at_ms: orNull(t.read_at_ms), take_profits: orNull(t.take_profits), leverage: orNull(t.leverage),
    mark_price: orNull(t.mark_price), unrealized_pnl: orNull(t.unrealized_pnl),
  };
}

/** Every item through `read`; null when the list or one item is not Core's shape. */
export function readList<T>(x: unknown, max: number, read: (item: unknown) => T | null): T[] | null {
  if (!Array.isArray(x) || x.length > max) return null;
  const out = x.map(read);
  return out.includes(null) ? null : (out as T[]);
}

function readStrategy(s: unknown): CopierStrategy | null {
  if (!isObj(s) || !isStrategy(s.id) || !isBool(s.enabled) || !isMs(s.expires_at_ms) || !nullable(s.disabled_reason, isCodeText)) return null;
  return { strategy: s.id, channel_id: strategyChannel(s.id), enabled: s.enabled, expires_at_ms: s.expires_at_ms as number, disabled_reason: orNull(s.disabled_reason) };
}

const ACCOUNT_DECIMALS = ["equity", "pnl_24h", "pnl_7d", "daily_used_pct", "daily_limit_pct", "weekly_used_pct", "weekly_limit_pct"] as const;
const isAccount = (a: unknown): a is Obj =>
  isObj(a) && ACCOUNT_DECIMALS.every((k) => nullable(a[k], isDec)) && nullable(a.max_open_trades, isCount) && nullable(a.as_of_ms, isMs);

function readEnv(e: unknown): EnvStatus | null {
  if (!isObj(e)) return null;
  const { available, credentials, halted, flatten_pending, halt_persisted, reconciled } = e;
  if (!isBool(available) || !isBool(credentials) || !isBool(halted) || !isBool(flatten_pending) || !isBool(halt_persisted) || !isBool(reconciled) || !nullable(e.ledger_too_new, isBool) || !nullable(e.halt_sha256, isSha256)) return null;
  const strategies = readList(e.strategies, COPIER_LIMITS.strategies, readStrategy);
  const trades = readList(e.trades, COPIER_LIMITS.trades, readTrade);
  if (!strategies || !trades || !nullable(e.account, isAccount)) return null;
  // Its trades and figures then say nothing, so they are unknown, not none.
  const ledger_too_new = e.ledger_too_new === true;
  const a = ledger_too_new ? null : (e.account as Obj | null | undefined);
  return {
    available, credentials, halted, flatten_pending, halt_persisted, halt_sha256: orNull(e.halt_sha256), reconciled: reconciled && !ledger_too_new, ledger_too_new, strategies, trades: ledger_too_new ? [] : trades,
    account: a ? ({ ...Object.fromEntries(ACCOUNT_DECIMALS.map((k) => [k, a[k] ?? null])), max_open_trades: a.max_open_trades ?? null, as_of_ms: a.as_of_ms ?? null } as Account) : null,
  };
}

function readStopState(x: unknown): StopState | null {
  if (!isObj(x) || !isCount(x.entries_in_flight) || !isBool(x.resting_entries_cancelled) || !isBool(x.order_unresolved)) return null;
  return { entries_in_flight: x.entries_in_flight as number, resting_entries_cancelled: x.resting_entries_cancelled, order_unresolved: x.order_unresolved };
}
/** What is missing or not readable is unknown, never done. */
export const readStopReport = (x: Obj): StopReport => ({ simulation: readStopState(x.simulation), production: readStopState(x.production) });

const isIssues = (x: unknown) => isList(x, COPIER_LIMITS.issues, isCodeText);

export function readStatus(x: unknown): CopierStatus | { enabled: false } | null {
  if (!isObj(x)) return null;
  if (x.enabled === false) return { enabled: false };
  if (x.enabled !== true || !isMs(x.as_of_ms) || !isBool(x.live_enabled) || !isIssues(x.issues)) return null;
  if (x.live_orders_supported !== undefined && !isBool(x.live_orders_supported)) return null;
  if (!nullable(x.reader, (r) => isObj(r) && isCodeText(r.state) && isIssues(r.issues))) return null;
  // A side Core could not read is null; a side it sent wrongly fails the whole answer.
  const simulation = x.simulation == null ? null : readEnv(x.simulation);
  const production = x.production == null ? null : readEnv(x.production);
  if ((x.simulation != null && !simulation) || (x.production != null && !production)) return null;
  const stops = x.stops == null ? null : readList(x.stops, COPIER_LIMITS.channels, (r) => (isObj(r) && isSnowflake(r.channel_id) ? { channel_id: r.channel_id, ...readStopReport(r) } : null));
  if (x.stops != null && !stops) return null;
  const reader = x.reader as Reader | null | undefined;
  return {
    enabled: true, as_of_ms: x.as_of_ms as number, live_enabled: x.live_enabled, live_orders_supported: x.live_orders_supported === true, issues: x.issues as string[],
    reader: reader ? { state: reader.state, issues: reader.issues } : null, simulation, production, stops,
  };
}

export function readChannel(c: unknown): CopierChannel | null {
  if (!isObj(c) || !isSnowflake(c.id) || !isSnowflake(c.guild_id) || !isText(c.name, COPIER_LIMITS.name)) return null;
  if (!nullable(c.guild_name, (n) => isText(n, COPIER_LIMITS.name)) || !isBool(c.approval_valid) || !nullable(c.stop_unconfirmed, isBool)) return null;
  if (!nullable(c.active_version, isVersionNumber) || !nullable(c.latest_version, isVersionNumber)) return null;
  return {
    id: c.id, guild_id: c.guild_id, guild_name: plain(c.guild_name), name: plain(c.name) ?? "Channel without a name",
    active_version: orNull(c.active_version), latest_version: orNull(c.latest_version), approval_valid: c.approval_valid,
    stop_unconfirmed: c.stop_unconfirmed === true,
  };
}

export const readChannels = (x: unknown) => (isObj(x) ? readList(x.channels, COPIER_LIMITS.channels, readChannel) : null);

function readEntryPrice(e: unknown): EntryPrice | null {
  if (e === "market") return e;
  if (!isObj(e) || Object.keys(e).length !== 1) return null;
  if (isDec(e.limit)) return { limit: e.limit as string };
  if (isDec(e.market_and_limit)) return { market_and_limit: e.market_and_limit as string };
  return isObj(e.range) && isDec(e.range.low) && isDec(e.range.high) ? { range: { low: e.range.low as string, high: e.range.high as string } } : null;
}

/** "close_all", or { "close_partial": "50" }. */
function readAction(a: unknown): Action | null {
  if (isCodeText(a)) return { code: a as string, value: null };
  if (!isObj(a)) return null;
  const [[code, value] = [], ...rest] = Object.entries(a);
  return !rest.length && isCodeText(code) && isDec(value) ? { code: code as string, value: value as string } : null;
}

/** The template engine's own JSON: { entry }, { followup } or { skipped }. */
export function readOutcome(x: unknown): Outcome | null {
  if (!isObj(x) || Object.keys(x).length !== 1) return null;
  if (isCodeText(x.skipped)) return { kind: "skipped", reason: x.skipped as string };
  if (isObj(x.followup)) {
    const actions = readList(x.followup.actions, 10, readAction);
    return actions && nullable(x.followup.reply_to, isSnowflake) ? { kind: "followup", reply_to: orNull(x.followup.reply_to), actions } : null;
  }
  const i = x.entry;
  if (!isObj(i) || !isSymbol(i.instrument) || (i.side !== "buy" && i.side !== "sell")) return null;
  const entry = readEntryPrice(i.entry);
  if (!entry || !isDec(i.sl) || !isList(i.tps, COPIER_LIMITS.tps, isDec)) return null;
  return { kind: "entry", intent: { instrument: i.instrument as string, side: i.side, entry, sl: i.sl as string, tps: i.tps as string[] } };
}

function readDispatch(d: unknown): Dispatch | null {
  if (!isObj(d) || !isEnvironment(d.environment) || !isCodeText(d.result) || !nullable(d.reason, isCodeText)) return null;
  if (!nullable(d.sent_at_ms, isMs) || !nullable(d.replied_at_ms, isMs)) return null;
  return { environment: d.environment, result: d.result as string, reason: orNull(d.reason), sent_at_ms: orNull(d.sent_at_ms), replied_at_ms: orNull(d.replied_at_ms) };
}

export function readSignal(s: unknown): Signal | null {
  if (!isObj(s) || !isSnowflake(s.message_id) || !isSnowflake(s.channel_id) || !isMs(s.posted_at_ms) || !nullable(s.edited_at_ms, isMs)) return null;
  const outcome = readOutcome(s.outcome);
  const dispatches = readList(s.dispatches, ENVIRONMENTS.length, readDispatch);
  if (!isBool(s.backfilled) || !outcome || !dispatches || !nullable(s.reason, isCodeText) || !nullable(s.target_message_id, isSnowflake)) return null;
  return {
    message_id: s.message_id, channel_id: s.channel_id, posted_at_ms: s.posted_at_ms as number, edited_at_ms: orNull(s.edited_at_ms),
    backfilled: s.backfilled, outcome, reason: orNull(s.reason), target_message_id: orNull(s.target_message_id), dispatches,
  };
}

export const readSignals = (x: unknown) => (isObj(x) ? readList(x.signals, COPIER_LIMITS.signals, readSignal) : null);

/** Null also when Core answers for another account, message or channel. */
export function readTradeDetail(x: unknown, environment: CopierEnv, message: string): TradeDetail | null {
  if (!isObj(x) || x.environment !== environment || !isMs(x.as_of_ms) || !isBool(x.reconciled)) return null;
  const trade = readTrade(x.trade);
  const channel = x.channel == null ? null : readChannel(x.channel);
  const signal = x.signal == null ? null : readSignal(x.signal);
  const followups = readList(x.followups, COPIER_LIMITS.followups, readSignal);
  if (!trade || trade.message_id !== message || !followups || (x.channel != null && !channel) || (x.signal != null && !signal)) return null;
  if (channel && channel.id !== trade.channel_id) return null;
  if (signal && (signal.message_id !== message || signal.channel_id !== trade.channel_id)) return null;
  if (!followups.every((f) => f.target_message_id === message && f.channel_id === trade.channel_id)) return null;
  return { as_of_ms: x.as_of_ms as number, reconciled: x.reconciled, trade, channel, signal, followups };
}

// ---- failures ---------------------------------------------------------------

export const copierFailure = memeFailure;
export type CopierFailure = MemeFailure;
export const UNAVAILABLE_TEXT = "The signal copier is not available on this Home Node. This Core does not have it yet, or it is switched off there. Trades copied earlier may still be open. Check WEEX.";
/** No copier at all, so nothing to halt: both routes must say so. */
export const copierMissing = (status: MemeRead<{ enabled: boolean }>, channels: MemeRead<unknown>) =>
  status.kind === "ok" ? !status.data.enabled : status.kind === "failed" && status.failure === "no-api" && channels.kind === "failed" && channels.failure === "no-api";

export function copierFailureText(f: CopierFailure): string {
  switch (f) {
    case "no-api": return UNAVAILABLE_TEXT;
    case "unreachable": return "No answer from your Home Node. Check the connection.";
    case "signin": return "Your session is not valid. Sign in again on the Core page.";
    case "unavailable": return "Core could not read the copier just now. Try again in a minute.";
    case "failed": return "Core returned an answer this app does not understand, or an error. Try again later.";
  }
}

/** One part of a page that did not load. A route this Core does not have yet
 *  is not an error, and never hides the rest of the page. */
export const partFailureText = (part: string, f: CopierFailure) =>
  f === "no-api" ? `${part}: not available yet on this Home Node.` : `${part}: could not be loaded. ${copierFailureText(f)}`;

// ---- display ----------------------------------------------------------------

export type Tone = "" | "acc" | "pos" | "neg" | "dng";
export type Label = { label: string; tone: Tone; detail?: string };

const lookup = (map: Record<string, string>, code: string) => (Object.prototype.hasOwnProperty.call(map, code) ? map[code] : humanizeCode(code));

/** Core reads the broker at least every 60 s; three misses is stale. */
export const COPIER_STALE_MS = 3 * 60_000;
/** Clocks may differ this much; a report further ahead has no known age. */
export const COPIER_AHEAD_MS = 60_000;
export const isCurrent = (asOf: number, now: number) => now - asOf <= COPIER_STALE_MS && asOf - now <= COPIER_AHEAD_MS;
/** Why a report cannot be trusted as the state now; null when it can. */
export const ageNotice = (asOf: number, now: number): string | null =>
  isCurrent(asOf, now) ? null : asOf > now ? "This report is dated in the future, so its age is unknown." : `This is ${ageText(now - asOf)} old.`;

export const openTrades = (e: EnvStatus | null) => (e ? e.trades.filter((t) => t.phase !== "closed") : []);
/** You ended it, and WEEX shows something of it after all. */
const isBack = (t: Trade) => t.issue === "appeared_after_release";
/** What the owner has to see: open trades, and those that came back. */
export const shownTrades = (e: EnvStatus | null) => (e ? e.trades.filter((t) => t.phase !== "closed" || isBack(t)) : []);
export const activeStrategies = (e: EnvStatus, now: number) => e.strategies.filter((s) => s.enabled && s.expires_at_ms > now);

/** Something is held on the exchange. `filled` alone does not say so: it also
 *  counts what was closed again, and misses a fill that is still unknown. */
const isExposed = (t: Trade) => t.phase !== "closed" && decimalSign(t.remaining) === 1;

/** Given up, not ruled out: the broker does not know what became of the order. */
const isLost = (t: Trade) => t.issue === "order_unresolved" && t.ended_by_owner === null && (t.phase === "closed" || t.entries_resting === false);
/** What is known of an account's entry orders, of one channel or of all.
 *  `stopped`: the broker switched a channel off over an order, and none of
 *  its trades says so any more, because a later issue took its place. */
function entryOrders(e: EnvStatus | null, channel?: string) {
  const mine = (x: { channel_id: string | null }) => channel === undefined || x.channel_id === channel;
  const trades = (e?.trades ?? []).filter(mine), open = openTrades(e).filter(mine);
  return {
    resting: open.filter((t) => t.entries_resting === true).length,
    unknown: open.filter((t) => t.entries_resting === null).length,
    lost: trades.filter(isLost).length,
    back: trades.filter(isBack).length,
    stopped: (e?.strategies ?? []).some((s) => mine(s) && s.disabled_reason === "order_unresolved" && !trades.some((t) => t.strategy === s.strategy && (t.issue === "order_unresolved" || isBack(t)))),
  };
}
const lostText = (n: number) => `${n} ${n === 1 ? "trade has" : "trades have"} an order whose result stayed unknown. Check WEEX.`;
const backText = (n: number) => `WEEX shows an order or a position of ${n} ${n === 1 ? "trade" : "trades"} that you ended. The broker leaves ${n === 1 ? "it" : "them"} alone. Close ${n === 1 ? "it" : "them"} on WEEX.`;
const UNRESOLVED_TEXT = "An order's result stayed unknown. Check WEEX.";
const STOPPED_TEXT = "was switched off because an order's result stayed unknown, so an entry order may still fill. Check WEEX.";
function doubtFacts(entries: ReturnType<typeof entryOrders>[]): string[] {
  const lost = entries.reduce((n, x) => n + x.lost, 0), back = entries.reduce((n, x) => n + x.back, 0);
  return [...(back ? [backText(back)] : []), ...(lost ? [lostText(lost)] : []), ...(entries.some((x) => x.stopped) ? [`A channel ${STOPPED_TEXT}`] : [])];
}
/** Beside a trade that is not closed; null when no entry order is left. */
export const entryOrderText = (t: Trade): string | null =>
  t.phase === "closed" || t.entries_resting === false ? null : t.entries_resting ? "An entry order may still fill." : "Unknown whether an entry order may still fill.";

/** What the last report says of one channel's entry orders, for its stop. An
 *  unfinished stop is not "no entry order"; stopFacts says what it is. */
export function channelEntriesText(channel: string, s: CopierStatus | null, now: number): string {
  const unknown = "It is not known right now whether an entry order from this channel may still fill. Check WEEX.";
  if (!s) return unknown;
  const lines = ENVIRONMENTS.flatMap((env) => {
    const { resting: n, lost, back, stopped } = entryOrders(s[env], channel);
    return [
      ...(n ? [`${n} ${n === 1 ? "trade has" : "trades have"} an entry order that may still fill.`] : []),
      ...(lost ? [lostText(lost)] : []),
      ...(back ? [backText(back)] : []),
      ...(stopped ? [`this channel ${STOPPED_TEXT}`] : []),
    ].map((line) => `${ENV_TEXT[env].name} (${ENV_TEXT[env].money.toLowerCase()}): ${line}`);
  });
  // Only `stops` has the entries that were sent without a known result.
  const known = isCurrent(s.as_of_ms, now) && s.stops !== null && ENVIRONMENTS.every((env) => s[env]?.reconciled && !entryOrders(s[env], channel).unknown);
  if (!known) lines.push(lines.length ? unknown.replace("an entry", "another entry") : unknown);
  if (!lines.length && unfinishedStops(s).some((x) => x.channel_id === channel)) return "The last report shows that this stop is not finished.";
  return lines.join(" ") || "The last report shows no entry order from this channel that may still fill.";
}

/** Whether a report was asked for after a stop ended; `stoppedAt` is null while
 *  it is on its way. Both times are this device's own. */
export const isAfterStop = (askedAt: number, stoppedAt: number | null) => stoppedAt !== null && askedAt >= stoppedAt;
/** The same under a stop; null while the report is from before it. */
export const entriesAfterStop = (channel: string, s: CopierStatus | null, now: number, askedAt: number, stoppedAt: number | null) =>
  s && isAfterStop(askedAt, stoppedAt) ? channelEntriesText(channel, s, now) : null;

const isStopDone = (x: StopState | null) => !!x && !x.entries_in_flight && x.resting_entries_cancelled && !x.order_unresolved;
/** Only what Core reported. Whether anything cancels a waiting order depends
 *  on the Home Node, so that is never promised here. */
function stopText(x: StopState | null): string {
  if (!x) return "could not confirm whether entry orders are left. Check WEEX.";
  if (isStopDone(x)) return "stopped, and Core knows of no entry order that is left.";
  const n = x.entries_in_flight;
  return ["stopped.",
    ...(n ? [`${n} ${n === 1 ? "entry was" : "entries were"} sent without a known result and may still open a trade.`] : []),
    ...(x.resting_entries_cancelled ? [] : ["Not confirmed yet that every waiting order is removed, so one may still fill."]),
    ...(x.order_unresolved ? [UNRESOLVED_TEXT] : []),
  ].join(" ");
}
/** One line per account. */
export const stopFacts = (r: StopReport, envs: readonly CopierEnv[] = ENVIRONMENTS) =>
  envs.map((env) => `${ENV_TEXT[env].name} (${ENV_TEXT[env].money.toLowerCase()}): ${stopText(r[env])}`);
/** Stopped channels to keep in view, with the accounts that are not finished. */
export const unfinishedStops = (s: CopierStatus | null) =>
  (s?.stops ?? []).map((r) => ({ channel_id: r.channel_id, facts: stopFacts(r, ENVIRONMENTS.filter((env) => !isStopDone(r[env]))) })).filter((r) => r.facts.length);
export const STOPS_UNKNOWN = "It is unknown whether every stopped channel is finished. An entry order may be left; check WEEX.";
/** Why Core refuses a new approval now, and what helps; null when it does not
 *  say so now. An order that was given up does not hold it up, and neither
 *  does the stop of a channel that is active again. */
export const approvalWaitsText = (channel: Pick<CopierChannel, "id" | "active_version">, s: CopierStatus | null, now: number) =>
  channel.active_version === null && s && isCurrent(s.as_of_ms, now) && (s.stops ?? []).some((r) => r.channel_id === channel.id && ENVIRONMENTS.some((env) => !r[env]?.resting_entries_cancelled))
    ? "The last stop is not finished: the broker has not confirmed that every entry order of this channel is gone, and until then Core refuses an approval. If this stays, look on WEEX for waiting orders of this channel, cancel them there and refresh."
    : null;

/** What a halt without closing leaves behind, from what is known now, one fact
 *  each. The worst comes first; what is not known is never called safe. */
export function haltKeepFacts(scope: HaltScope, s: CopierStatus | null, now: number): string[] {
  const asked = scope === "all" ? ENVIRONMENTS : [scope];
  const envs = asked.filter((env) => !s || !liveOff(env, s)).map((env) => ({ e: s?.[env] ?? null, noKey: !!s && !canClose(env, s) }));
  let stuck = 0, bare = 0, closing = 0, blocked = 0, unsure = 0, kept = 0;
  // Also where live is off: an order with an unknown result may be left there.
  const entries = asked.map((env) => entryOrders(s?.[env] ?? null));
  const resting = entries.reduce((n, x) => n + x.resting, 0);
  for (const { e, noKey } of envs) for (const t of openTrades(e)) {
    if (!isFilled(t) && !t.reconciling) continue; // only waiting for its entry
    if (t.issue === "close_failed") stuck++;
    else if (e?.flatten_pending || t.phase === "closing") noKey ? blocked++ : closing++;
    else if (isExposed(t) && !t.protected) bare++;
    else if (t.reconciling || !isExposed(t) || lastSeen(t, s?.as_of_ms ?? now)?.late) unsure++;
    else kept++;
  }
  const known = !!s && isCurrent(s.as_of_ms, now) && envs.every(({ e }) => e?.reconciled);
  const lines: string[] = [];
  if (stuck) lines.push(`${stuck} ${stuck === 1 ? "position" : "positions"} could not be closed and may still be open. Close ${stuck === 1 ? "it" : "them"} on WEEX yourself now.`);
  if (blocked) lines.push(`${blocked} ${blocked === 1 ? "position" : "positions"} should be closed, but the WEEX key may not work, so ${blocked === 1 ? "it" : "they"} may stay open. Check WEEX and close ${blocked === 1 ? "it" : "them"} there.`);
  if (bare) lines.push(`${bare} open ${bare === 1 ? "position has" : "positions have"} no confirmed stop on WEEX. A halt does not close ${bare === 1 ? "it" : "them"}.`);
  if (known && closing) lines.push(`${closing} ${closing === 1 ? "position is" : "positions are"} already being closed.`);
  const others = lines.length ? "Other open positions" : "Open positions";
  if (!known || unsure) lines.push(`${others} stay open. It is not known right now whether each has a stop, so check WEEX.`);
  else if (kept) lines.push(`${others} stay open and keep their stop on WEEX.`);
  if (resting) lines.push(`${resting} ${resting === 1 ? "trade has" : "trades have"} an entry order that may still fill until the broker confirms that it is cancelled.`);
  lines.push(...doubtFacts(entries));
  if (entries.some((x) => x.unknown)) lines.push(`It is not known whether ${resting ? "another" : "an"} entry order may still fill.`);
  return lines.length ? lines : ["No copied position is open now."];
}
export const haltKeepText = (...args: Parameters<typeof haltKeepFacts>) => haltKeepFacts(...args).join(" ");

/** Core says that live is switched off and that nothing is left in it. */
export const liveOff = (env: CopierEnv, s: CopierStatus) =>
  env === "production" && !s.live_enabled && s.production !== null && !s.production.ledger_too_new && !openTrades(s.production).length;

/** Core copies no signal to live in this version, whatever is signed. */
export const NO_LIVE_ORDERS = "This version of Core sends no live orders: it copies no signal to the live account.";
/** What a signature for live is worth then. */
export const LIVE_LATER = `${NO_LIVE_ORDERS} A later version that does send them may use what you sign now.`;
/** Whether Core sends orders to this account at all. */
export const sendsOrders = (env: CopierEnv, s: CopierStatus) => env === "simulation" || s.live_orders_supported;
/** The same as a fact about now: only a recent report can say so. */
export const sendsNothing = (env: CopierEnv, s: CopierStatus | null, now: number) => !!s && isCurrent(s.as_of_ms, now) && !sendsOrders(env, s);

/** WEEX refused a key at the last check, which only informs: the broker still
 *  tries. Core does not say of which account, so with two in use it may be the
 *  other one. */
function keyRefused(env: CopierEnv, s: CopierStatus): "yes" | "maybe" | null {
  if (!s.issues.includes("credentials_refused") || !s[env]?.available) return null;
  return ENVIRONMENTS.every((other) => s[other]?.available) ? "maybe" : "yes";
}
/** False when a position may stay open for want of a key. */
const canClose = (env: CopierEnv, s: CopierStatus) => !s[env] || (s[env].available && keyRefused(env, s) === null);
const noTrustedDevice = (s: CopierStatus) => s.issues.includes("trusted_keys_missing");
const NO_KEY = "The broker places no trades here and does not watch open ones. Their orders on WEEX stay, and an entry that waits can still fill. Check WEEX.";

/** One account's state. Old news never reads as the state now. `channels` is
 *  null while it is not known which are active. */
export function envState(env: CopierEnv, s: CopierStatus, now: number, channels: CopierChannel[] | null): Label {
  const e = s[env], doubt = doubtFacts([entryOrders(e)]).join(" ");
  const st = reportedState(env, s, now, channels);
  // Not where live is off: that says so already.
  if (e && s.live_enabled && !sendsOrders(env, s)) st.detail = [st.detail, NO_LIVE_ORDERS].filter(Boolean).join(" ");
  if (doubt) {
    // The halted text has it already.
    if (!st.detail?.includes(doubt)) st.detail = [st.detail, doubt].filter(Boolean).join(" ");
    st.tone ||= "neg";
  }
  return !s[env] || isCurrent(s.as_of_ms, now) ? st : { ...st, label: `${st.label} at last report`, tone: st.tone === "dng" ? "dng" : "neg" };
}

/** Most restrictive first. */
function reportedState(env: CopierEnv, s: CopierStatus, now: number, channels: CopierChannel[] | null): Label {
  const e = s[env];
  if (!e) return { label: "Unknown", tone: "neg", detail: "Core has no report from the broker, so this account's state is unknown." };
  if (e.ledger_too_new) return { label: "Halted, broker too old", tone: "dng", detail: "The record of copied trades is from a newer broker. This one opens, follows and closes nothing here, and does not know which trades are open: they have only their orders on WEEX. Install the newer version again, or close them on WEEX yourself." };
  if (env === "production" && !s.live_enabled) {
    return openTrades(e).length
      ? { label: "Off, trades still open", tone: "dng", detail: "Live trading is switched off at the Home Node, but real-money trades are still open. Check them on WEEX." }
      : { label: "Off", tone: "", detail: `Live trading is switched off at the Home Node.${!doubtFacts([entryOrders(e)]).length && s.stops?.every((r) => isStopDone(r[env])) ? " No real money is used." : ""}` };
  }
  if (e.flatten_pending && !e.available) return { label: "Halted, cannot close", tone: "dng", detail: "No new trades. You asked to close the positions, but the broker has no working WEEX key for this account. Close them on WEEX yourself." };
  const refused = keyRefused(env, s), sends = sendsOrders(env, s);
  if (e.flatten_pending && refused) return { label: refused === "yes" ? "Halted, cannot close" : "Halted, may not close", tone: "dng", detail: `No new trades. You asked to close the positions, but WEEX refuses the key${refused === "yes" ? "" : " of one of the two accounts"}, so they may stay open. Check WEEX and close them there.` };
  if (e.flatten_pending) return { label: "Halted, closing positions", tone: "dng", detail: "No new trades. The broker is closing the open positions." };
  if (e.halted) return { label: "Halted", tone: "dng", detail: `No new trades. ${haltKeepText(env, s, now)} Resuming needs your signature.` };
  if (!e.credentials || !e.available) return { label: "Not connected", tone: "neg", detail: `The broker has no working WEEX key for this account. ${NO_KEY}` };
  if (noTrustedDevice(s)) return { label: "No trusted device", tone: "neg", detail: "The broker does not know which devices it may trust, so it opens nothing. Open trades are still followed." };
  if (refused) return { label: refused === "yes" ? "WEEX key refused" : "WEEX key may be refused", tone: "neg", detail: `${refused === "yes" ? "WEEX refused the key of this account at the last check." : "WEEX refused the key of one of the two accounts at the last check, and Core does not say which."}${sends ? " A signal that your limits allow is still tried, and opens a trade if the key works again." : ""} Open trades may not be watched. Check WEEX.` };
  if (!e.reconciled) return { label: "Checking WEEX", tone: "neg", detail: sends ? "New trades wait until the open trades match WEEX." : "The open trades do not match WEEX yet." };
  // Nothing new opens, but what is there can still lose real money.
  if (!sends && openTrades(e).length) return { label: "Not trading, trades still open", tone: "dng", detail: "Real-money trades are still open. Check them on WEEX." };
  if (!sends && doubtFacts([entryOrders(e)]).length) return { label: "Not trading, check WEEX", tone: "dng" };
  const signed = activeStrategies(e, now);
  if (!signed.length) return { label: "Not signed", tone: "", detail: "No channel has a valid mandate here, so nothing is traded." };
  // A strategy that is no channel has no template here, but it can trade.
  if (!signed.some((x) => x.channel_id === null || channels?.some((c) => c.id === x.channel_id && c.active_version !== null && c.approval_valid && !c.stop_unconfirmed))) {
    return channels
      ? { label: "No active channel", tone: "", detail: "No channel with signed limits here has an approved template, so no new signals are copied." }
      : { label: "Signed", tone: "neg", detail: "It is unknown now whether a channel with signed limits is active." };
  }
  return sends ? { label: "Trading", tone: "pos" } : { label: "Ready, not trading", tone: "", detail: "Limits are signed for this account." };
}

/** The first mandate to run out, while one is active. */
export function mandateText(e: EnvStatus | null, now: number): string | null {
  const active = e ? activeStrategies(e, now) : [];
  if (!active.length) return null;
  const first = Math.min(...active.map((s) => s.expires_at_ms));
  return `${active.length === 1 ? "Mandate" : `${active.length} mandates, the first`} valid until ${formatDateTime(new Date(first))}.`;
}

export type LimitsState = {
  kind: "none" | "expired" | "off" | "unknown" | "on";
  badge: Label | null;
  /** What the signature is worth now, as a sentence. */
  text: string;
  /** After "May trade now:". */
  trades: string;
};
/** What decides, besides the limits, whether a channel trades. `contracts` are
 *  the active template's for this account; null: not known. */
export type ChannelUse = Pick<CopierChannel, "active_version" | "approval_valid"> & { contracts: string[] | null };
/** Null: the channel's state is not known now. */
export type KnownUse = ChannelUse | "stop-unconfirmed" | null;

/** Whether one channel's signed limits are in use, and what it may trade with
 *  them. A stop does not decide that, but an entry from before it may still
 *  open; `afterStop` is false when this report is from before the last one. */
export function limitsState(env: CopierEnv, id: string, signed: { expires_at_ms: number; instruments: string[] } | null, s: CopierStatus | null, now: number, channel: KnownUse, afterStop: boolean): LimitsState {
  const limits = brokerLimits(env, id, signed, s, now);
  if (!signed || limits.kind === "expired") return { ...limits, trades: limits.trades ?? "nothing." };
  const mayOpen = !afterStop || !s || !isCurrent(s.as_of_ms, now) || !s.stops || s.stops.some((r) => r.channel_id === id);
  return { ...limits, trades: `${channelTrades(channel) ?? limits.trades ?? signedTrades(signed.instruments, typeof channel === "object" && channel ? channel.contracts : null)}${mayOpen ? " An entry that was already sent may still open a trade." : ""}` };
}
const channelTrades = (c: KnownUse): string | null =>
  c === "stop-unconfirmed" ? "unknown. The last stop was not confirmed; stop again." : !c ? "unknown. Refresh to check." : c.active_version === null ? "nothing, this channel has no approved template." : !c.approval_valid ? "nothing, the approval is no longer valid." : null;
function signedTrades(signed: string[], contracts: string[] | null): string {
  if (!contracts) return "unknown. Core did not list the active template version.";
  const both = signed.filter((x) => contracts.includes(x));
  return both.length ? `${both.join(", ")}, as signed.` : "nothing, the active template has no contract that is signed.";
}

/** The mandate itself does not say whether it is on: only the status tells
 *  that the broker switched it off. A status with another end date is about
 *  other limits than these, so it says nothing. `trades` is null when the
 *  broker has nothing against it. */
function brokerLimits(env: CopierEnv, channel: string, signed: { expires_at_ms: number } | null, s: CopierStatus | null, now: number): Omit<LimitsState, "trades"> & { trades: string | null } {
  if (!signed) return { kind: "none", badge: null, text: "Nothing is signed for this account.", trades: "nothing, there is no signature." };
  const until = formatDateTime(new Date(signed.expires_at_ms));
  if (signed.expires_at_ms <= now) return { kind: "expired", badge: { label: "Expired", tone: "dng" }, text: `The signature expired on ${until}, so no new trades.`, trades: "nothing, the signature expired." };
  const row = s && isCurrent(s.as_of_ms, now) ? s[env]?.strategies.find((x) => x.channel_id === channel) : undefined;
  if (!s || !row || row.expires_at_ms !== signed.expires_at_ms) {
    return { kind: "unknown", badge: { label: "On or off unknown", tone: "neg" }, text: `Signed until ${until}, but there is no recent report of whether the broker has it switched on.`, trades: "unknown. Refresh to check." };
  }
  if (!row.enabled) {
    return { kind: "off", badge: { label: "Switched off", tone: "dng" }, text: `Signed until ${until}, but switched off${row.disabled_reason === null ? "" : `: ${disabledText(row.disabled_reason)}`}. No new trades until you sign again.`, trades: "nothing, it is switched off." };
  }
  const trades = !sendsOrders(env, s) ? `nothing. ${NO_LIVE_ORDERS}` : s[env]?.halted ? "nothing while this account is halted." : env === "production" && !s.live_enabled ? "nothing while live trading is off at the Home Node."
    : !s[env]?.available ? "nothing, the broker has no working WEEX key for this account." : noTrustedDevice(s) ? "nothing while the broker knows no trusted device."
      : keyRefused(env, s) === "yes" ? "unknown. WEEX refused the key of this account at the last check, but a new signal is still tried." : keyRefused(env, s) ? "unknown. WEEX refused the key of one of the two accounts at the last check, but a new signal is still tried." : null;
  return { kind: "on", badge: null, text: `Signed, valid until ${until}.`, trades };
}

/** How much of a loss limit is used. Both are shares of the equity; the limit
 *  is each channel's own, so `limits` may differ. Null: not known. */
export function limitUse(used: Decimal | null, limits: (Decimal | null)[] | null): { text: string; pct: number | null; over: boolean } {
  const u = chartNumber(used);
  if (u === null) return { text: "unknown", pct: null, over: false };
  const pct = (d: unknown) => `${formatDecimal(d, { maxPlaces: 2 })}%`;
  const sorted = (limits ?? []).map((text) => ({ text, n: chartNumber(text) })).sort((a, b) => (a.n ?? 0) - (b.n ?? 0));
  const low = sorted[0], high = sorted[sorted.length - 1];
  if (!low || low.n === null || low.n <= 0) return { text: `${pct(used)} of equity`, pct: null, over: false };
  const limit = low.n === high.n ? `limit ${pct(low.text)}` : `limits ${pct(low.text)} to ${pct(high.text)}`;
  return { text: `${pct(used)} of equity, ${limit}`, pct: Math.min(100, Math.max(0, (u / low.n) * 100)), over: u >= low.n };
}

const ISSUES: Record<string, string> = {
  // Core itself
  broker_unavailable: "Core cannot reach the broker, so both accounts are unknown. Copied trades may still be open; check WEEX.",
  broker_timeout: "The broker did not answer Core in time, so both accounts are unknown. Try again in a minute.",
  broker_busy: "The broker is busy, so both accounts are unknown for now. Try again in a minute.",
  ingest_off: "The Discord reader is switched off at the Home Node, so no signals come in.",
  ingest_unavailable: "Core cannot reach the Discord reader, so signals may not come in.",
  stops_unknown: STOPS_UNKNOWN,
  trades_not_all_listed: "An account has more than 100 trades. Open trades are listed first; some of the rest are left out.",
  // the broker
  credentials_missing: "An account has no working WEEX key. The broker places no trades there and does not watch open ones. In simulation, a message that closes the whole trade waits until there is a key; other follow-ups are not carried out.",
  credentials_refused: "WEEX refused the key of an account at the last check. A signal that Core sends is still tried, and opens a trade if the key works again. Open trades may not be watched. In simulation, a message that closes the whole trade waits until the key works; other follow-ups are not carried out.",
  trusted_keys_missing: "The broker knows no trusted device. It opens nothing, cancels entries that still wait and accepts no signature. Open trades keep their stop and are still followed. On the Home Node, trust a device with sudo jarvis devices trust, then run sudo systemctl restart jarvis-copier-broker.service.",
  signer_not_trusted: "A device that signed limits or a resume is no longer trusted, so that no longer counts: the channel is switched off or the account is halted, and waiting entries are cancelled. Open trades keep their stop and are still followed. Approve the templates of its channels again and sign the limits again, then resume.",
  state_reset: "The saved state of an account was missing or damaged. That account started halted, without signed limits, and a request to close everything may be lost. Check the open trades. To copy again, sign the limits and resume.",
  halt_not_persisted: "The broker has not saved a halt yet. A restart may undo it, so halt again.",
  production_mandates_while_live_disabled: "A live mandate is signed, but live trading is off at the Home Node.",
  ledger_reset: "The broker's record of copied trades was missing or damaged, so it started an empty one. This is normal on a first start. Otherwise the broker does not know positions from before, so check WEEX yourself.",
  ledger_too_new: "A broker that is too old for its record of copied trades is running. It is halted and does not watch, follow or close open trades: these have only their orders on WEEX. Install the newer version again, or close them on WEEX yourself.",
  ledger_newer_fields: "The broker left extra data of a newer version out of its trade record. You do not have to do anything.",
  ledger_not_persisted: "The broker could not save its trade record. That account is halted.",
  strategy_auto_disabled: "The broker switched off a channel by itself.",
  trade_needs_attention: "A copied trade needs your attention, or the broker cannot watch an open one. Check it on WEEX.",
};
export const issueText = (code: string) => lookup(ISSUES, code);

const READER_STATES: Record<string, Label> = {
  no_credentials: { label: "No Discord token", tone: "neg" },
  idle: { label: "No channels to read", tone: "" },
  connecting: { label: "Connecting to Discord", tone: "neg" },
  connected: { label: "Reading Discord", tone: "pos" },
  backing_off: { label: "Discord connection lost, retrying", tone: "neg" },
  stopped: { label: "Discord refused the session", tone: "dng" },
};
export const readerState = (r: Reader | null, issues: string[] = []): Label =>
  !r ? (issues.includes("ingest_off") ? { label: "Discord reader off", tone: "" } : { label: "Discord reader not reachable", tone: "neg" })
    : Object.prototype.hasOwnProperty.call(READER_STATES, r.state) ? READER_STATES[r.state] : { label: humanizeCode(r.state), tone: "neg" };

const READER_ISSUES: Record<string, string> = {
  session_refused: "Discord refused the session. Reading stopped, so no signals come in.",
  state_reset: "The Discord reader lost its channel list and reads nothing until Core sends it again.",
  subscription_refused: "Discord refused the server subscription. Large servers may deliver no messages.",
  no_credentials: "The Discord reader has no token.",
  channel_list_not_applied: "The Discord reader does not follow exactly your approved channels yet. This should clear within a minute.",
  channel_list_unknown: "Core could not check whether the Discord reader follows your approved channels.",
};
export const readerIssueText = (code: string) => lookup(READER_ISSUES, code);

const DISABLED: Record<string, string> = {
  weekly_limit: "weekly loss limit reached",
  stop_failed: "a stop could not be confirmed",
  order_unresolved: "an order's result stayed unknown",
  close_failed: "a position could not be closed",
  signer_not_trusted: "the device that signed its limits is no longer trusted",
};
export const disabledText = (code: string) => lookup(DISABLED, code);

const TRADE_ISSUES: Record<string, string> = {
  entry_rejected: "WEEX refused an entry order.",
  order_unresolved: UNRESOLVED_TEXT,
  take_profit_missing: "A take-profit order was not confirmed. The stop still covers the position.",
  foreign_quantity: "The position is larger than what the copier bought. It keeps the stop, but you must close it on WEEX yourself.",
  stop_missing: "No confirmed stop. The broker is closing the position.",
  close_failed: "The position could not be closed. Check it on WEEX now.",
  pnl_estimated: "The result is an estimate: not every exit was found.",
  stop_move_failed: "The stop could not be moved. The earlier stop is still in place.",
  partial_close_failed: "A partial close was refused and is not sent again.",
  appeared_after_release: "You ended this trade, but WEEX shows one of its orders, or a position on its contract and side. That can also be a position of your own. The broker leaves it alone. Close it on WEEX.",
};
/** With `entries_resting` the broker still sees the order, or cannot read it. */
export const tradeIssueText = (code: string, resting: boolean | null) =>
  code === "order_unresolved" && resting ? "The broker could not confirm that an entry order is gone. Check it on WEEX." : lookup(TRADE_ISSUES, code);

/** What is wrong with a trade, and what helps; null when nothing is. */
export function tradeIssue(t: Trade, env: CopierEnv): string | null {
  if (t.issue === null) return null;
  if (t.ended_by_owner !== null && !isBack(t)) return null; // that is why you ended it
  const text = tradeIssueText(t.issue, t.entries_resting);
  return env === "simulation" && t.phase !== "closed" && t.issue === "order_unresolved" && t.entries_resting
    ? `${text} Once nothing of it is left on WEEX and it still does not end, halt the simulation and end the trade on the Home Node: sudo jarvis copier release-trade --environment simulation ${t.key}` : text;
}
/** How a trade ended that you ended yourself. */
export function endedText(t: Trade): string {
  const how = t.ended_by_owner === "seen_on_weex" ? ", after the broker saw nothing of it on WEEX" : t.ended_by_owner === "owner_stated" ? ", on your word that nothing of it was left on WEEX" : "";
  return `You ended it on the Home Node${how}. ${decimalSign(t.entry) === 0 ? "The broker never had this trade, so no result is booked." : `${usdt(t.realized_pnl, true)} is booked as the result. That is an assumption.`}`;
}

/** Core alerts when a trade is not confirmed for longer than this. */
export const UNCONFIRMED_MS = 120_000;
/** When the broker last confirmed what matters for a trade: the stop of a
 *  position, or what became of an entry. The same rule as Core's alert
 *  (`unconfirmed` in copier/worker.rs), which leaves out a position that is
 *  being closed; here that shows too, because closing can take long. Ages are on the Home Node's clock. */
export function lastSeen(t: Trade, asOf: number): { stop: boolean; at: number | null; late: boolean } | null {
  const stop = isExposed(t);
  if (t.phase === "closed" || (!stop && t.entries_resting === false && !(t.phase === "open" && isFilled(t)))) return null;
  const at = stop ? t.stop_confirmed_at_ms : t.read_at_ms;
  return { stop, at, late: asOf - (at ?? t.opened_at_ms) > UNCONFIRMED_MS };
}
export function lastSeenText(t: Trade, asOf: number): string | null {
  const seen = lastSeen(t, asOf);
  if (!seen) return null;
  const { stop, at, late } = seen;
  if (!late) return at === null ? `The broker has not confirmed the ${stop ? "stop" : "entry"} on WEEX yet.` : `${stop ? "Stop last seen" : "Entry last checked"} on WEEX: ${preciseTime(at)}.`;
  const since = at === null ? "since the broker started" : `for ${ageText(asOf - at)}, since ${preciseTime(at)}`;
  return stop ? `The stop is not confirmed on WEEX ${since}. The position may have no stop. Check WEEX.` : `The entry could not be checked on WEEX ${since}. It may have been filled. Check WEEX.`;
}

export const sideText = (side: Trade["side"]) => (side === "LONG" ? "Long" : "Short");
export const usdt = (value: Decimal | null, sign = false) => (value === null ? "—" : `${formatDecimal(value, { places: 2, sign })} USDT`);
export const price = (value: Decimal) => formatDecimal(value);
export const quantity = (value: Decimal) => formatDecimal(value, { maxPlaces: 18 });

/** Some of the entry filled. */
export const isFilled = (t: Trade) => decimalSign(t.filled) === 1 || decimalSign(t.remaining) === 1;

/** What a trade's state rests on: a recent report of an account that matched
 *  the exchange. Without both, nothing reads as protected. */
export type Trust = { current: boolean; reconciled: boolean; /** The report's own time. */ as_of_ms: number };

export function tradeState(t: Trade, { current, reconciled, as_of_ms }: Trust): Label {
  if (isBack(t)) return { label: "On WEEX again", tone: "dng" };
  if (t.phase === "closed") return { label: t.ended_by_owner === null ? "Closed" : "Ended by you", tone: "" };
  const bare = isExposed(t) && !t.protected;
  const seen = lastSeen(t, as_of_ms);
  if (t.phase === "closing") return bare ? { label: "Closing, no confirmed stop", tone: "dng" } : seen?.stop && seen.late ? { label: "Closing, stop not confirmed", tone: "dng" } : { label: current ? "Closing" : "Closing at last report", tone: "neg" };
  if (bare) return { label: "No confirmed stop", tone: "dng" };
  if (seen?.late) return { label: seen.stop ? "Stop not confirmed" : "Entry not confirmed", tone: seen.stop ? "dng" : "neg" };
  if (!current) return { label: isExposed(t) ? "Stop at last report" : "Unknown", tone: "neg" };
  if (t.reconciling || !reconciled || (isFilled(t) && !isExposed(t))) return { label: "Checking WEEX", tone: "neg" };
  if (isExposed(t)) return { label: "Stop on WEEX", tone: "pos" };
  if (isLost(t)) return { label: "Order result unknown", tone: "neg" };
  return t.entries_resting === false ? { label: "No entry order left", tone: "" } : { label: "Waiting for entry", tone: "acc" };
}

/** Result while open, or once closed; null when Core sent none. */
export const tradePnl = (t: Trade) => (t.phase === "closed" ? t.realized_pnl : t.unrealized_pnl);

/** Positions on the stop-to-target bar in percent, for drawing only. */
export function ladder(t: Trade): { entry: number; now: number | null; targets: number[] } | null {
  const stop = chartNumber(t.stop_loss);
  const entry = chartNumber(t.entry);
  const targets = (t.take_profits ?? []).map(chartNumber).filter((n): n is number => n !== null);
  const end = targets[targets.length - 1];
  if (stop === null || entry === null || end === undefined || end === stop) return null;
  const at = (n: number) => Math.min(100, Math.max(0, ((n - stop) / (end - stop)) * 100));
  const mark = chartNumber(t.mark_price);
  return { entry: at(entry), now: mark === null ? null : at(mark), targets: targets.map(at) };
}

export function levelsText(t: Trade): string {
  if (decimalSign(t.entry) === 0) return "Levels unknown: the broker never had this trade.";
  const parts = [`Stop ${price(t.stop_loss)}`, `entry ${price(t.entry)}`];
  if (t.mark_price !== null) parts.push(`now ${price(t.mark_price)}`);
  if (t.take_profits?.length) parts.push(`${t.take_profits.length === 1 ? "target" : "targets"} ${t.take_profits.map(price).join(" / ")}`);
  return parts.join(", ");
}

const entryText = (e: EntryPrice) =>
  e === "market" ? "at market"
    : "limit" in e ? `at ${price(e.limit)}`
      : "range" in e ? `between ${price(e.range.low)} and ${price(e.range.high)}` : `at market and ${price(e.market_and_limit)}`;

export const intentText = (i: Intent) =>
  `${i.instrument} ${i.side === "buy" ? "long" : "short"} ${entryText(i.entry)}, stop ${price(i.sl)}, ${
    i.tps.length ? `${i.tps.length === 1 ? "target" : "targets"} ${i.tps.map(price).join(" / ")}` : "no target"}`;

const ACTIONS: Record<string, string> = {
  move_sl_to_entry: "Move the stop to entry", close_all: "Close the trade", close_partial: "Close part", update_sl: "Move the stop",
  cancel: "Cancel the waiting entry", tp1_hit: "Target 1 hit", trim_some: "Trim some",
};
export function actionText(a: Action): string {
  if (a.value === null) return lookup(ACTIONS, a.code);
  if (a.code === "close_partial") return `Close ${formatDecimal(a.value)}%`;
  return `${lookup(ACTIONS, a.code)} ${a.code === "update_sl" ? "to " : ""}${price(a.value)}`;
}

/** For the middle of a sentence; "WEEX" keeps its capitals. */
const lower = (text: string) => text.replace(/^[A-Z](?![A-Z])/, (c) => c.toLowerCase());

/** Why a message or an order was skipped or refused, as a full phrase. */
const REASONS: Record<string, string> = {
  // the template
  forwarded: "Forwarded, so it is not read as the author's own signal",
  author_not_allowed: "Not from an author you trust",
  too_long: "The message is too long to read safely",
  no_match: "Not a signal or an instruction in this template",
  ambiguous: "It can be read in more than one way",
  unknown_instrument: "The instrument is not in this template",
  image_only: "The levels are in a picture, which is not read",
  invalid_number: "A price is written in a way the template does not accept",
  inconsistent_levels: "Entry, stop and targets are not in a logical order",
  // Core
  no_symbol: "The instrument has no contract in this account",
  backfilled: "Read too late, after a lost connection",
  before_approval: "Posted before you approved the template",
  not_approved: "The template is not approved",
  reply_not_a_signal: "It replies to a message that is not a signal",
  last_message_not_a_signal: "The author's previous message was not a clear signal",
  gap: "Messages may be missing before this one",
  // the broker
  invalid_mandate: "The mandate is not valid",
  halted: "The account is halted",
  expired: "The mandate has expired",
  environment_mismatch: "The mandate is for the other account",
  environment_not_enabled: "Live trading is off at the Home Node",
  strategy_disabled: "This channel is switched off for this account",
  unknown_strategy: "This channel has no mandate for this account",
  weekly_limit: "The weekly loss limit is reached",
  weekly_budget: "The weekly loss budget is used up",
  daily_budget: "The daily loss budget is used up",
  trades_per_day: "The daily number of trades is reached",
  open_positions_limit: "The limit of open trades is reached",
  instrument_already_open: "A trade on this instrument is already open",
  cooldown: "Waiting after several losses in a row",
  instrument_not_allowed: "The instrument is not in the mandate",
  symbol_rules_missing: "WEEX does not list this contract",
  invalid_market: "WEEX returned no usable price",
  sl_missing: "There is no stop",
  sl_wrong_side: "The stop is on the wrong side of the price",
  sl_distance: "The stop is too close or too far away",
  tp_distance: "A target is too far from the price",
  signal_too_old: "The signal was too old",
  signal_from_future: "The post time is ahead of the clock",
  entry_deviation: "The price moved too far from the entry",
  entry_beyond_tp: "The price is already past the first target",
  leverage: "No safe leverage fits this trade",
  size_below_min: "The size is below WEEX's minimum",
  liquidation_before_sl: "The position would be liquidated before the stop",
  risk_increasing: "It would add risk",
  invalid_state: "The account figures could not be used",
  too_many_take_profits: "It has more targets than the copier supports",
  invalid_levels: "The entry prices do not fit together",
  stop_beyond_market: "The new stop is already past the price",
  invalid_followup: "The follow-up has a value that cannot be used",
  not_allowed_for_link: "An edited or deleted message may not do this",
  no_position: "Nothing was bought yet",
  foreign_quantity: "The position also holds a quantity that is not the copier's",
  too_many_followups: "The trade has had too many follow-ups",
  closing_all: "The same message closes the whole trade",
  no_trade: "No copied trade belongs to it",
  trade_closed: "The trade is already closed",
  not_last_signal: "The author's last signal is another trade",
  several_open_trades: "More than one trade is open, so it is unclear which one is meant",
  not_reconciled: "The open trades did not match WEEX yet",
  entry_cancelled: "The stop was changed before anything filled, so the waiting entry was cancelled and no new one placed",
  credentials_missing: "The broker has no working WEEX key for this account",
  credentials_refused: "WEEX refused the key of this account",
  trusted_keys_missing: "The broker knows no trusted device, so it opens nothing",
  clock_skew: "The clock of the Home Node differs too much from WEEX",
  position_mode: "The WEEX account must use combined, isolated positions on this contract",
  ledger_too_new: "The broker is too old for its record of trades",
  exchange_unavailable: "WEEX did not answer",
  symbol_in_use: "The account already holds this contract outside the copier",
  timeout: "The broker did not answer in time",
  busy: "The broker was busy",
  state_unavailable: "The broker could not read its own records",
  unreadable_record: "This version of Core cannot read what it stored here",
  // Core, before sending
  production_off: "Core did not send live orders at that time",
  config_changed: "Another template version became active before it was sent",
  config_refused: "Core could not confirm your approval of this template version",
  too_old: "It was too old to send",
  from_the_future: "The post time is ahead of the clock",
  invalid_id: "The message has an id that cannot be used",
  no_contract: "The template has no contract for this instrument in this account",
  stopped: "You stopped this channel",
  queue_full: "Too many messages were waiting",
  superseded: "A newer text of the message took its place",
  deleted: "The message was deleted",
  unreadable_edit: "The edited text cannot be read",
  edited_entry: "The edit turned the signal into something else, so it was not followed",
  edit_not_followed: "The edit changed more than the stop, and only a new stop is followed",
  late: "It was posted or read too late to follow",
  before_entry: "It was posted before the trade's own signal",
  no_open_trade: "Its trade is not open any more",
  target_not_traded: "Its signal opened no trade",
  versions_disagree: "The template version of the trade and the active one read it differently",
  not_read_by_trade: "The template version of the trade does not read it",
  no_earlier_signal: "The author posted no signal before it",
  previous_unreadable: "The author's last signal could not be read",
  gave_up: "It was tried, but the broker did not confirm it in time",
};
/** A follow-up that was carried out can name what is wrong with its trade. */
export const reasonText = (code: string) => lookup(Object.prototype.hasOwnProperty.call(REASONS, code) ? REASONS : TRADE_ISSUES, code).replace(/\.$/, "");

export function outcomeText(o: Outcome): string {
  if (o.kind === "entry") return intentText(o.intent);
  if (o.kind === "followup") return o.actions.map(actionText).map((a, i) => (i ? lower(a) : a)).join(", then ") || "It asks nothing of the trade";
  return reasonText(o.reason);
}

const DISPATCH: Record<string, Label> = {
  pending: { label: "sent, no answer yet", tone: "neg" },
  accepted: { label: "opened", tone: "pos" },
  applied: { label: "applied", tone: "pos" },
  duplicate: { label: "already handled", tone: "" },
  rejected: { label: "refused", tone: "neg" },
  skipped: { label: "skipped", tone: "neg" },
  failed: { label: "failed", tone: "dng" },
  // as Core stores them
  handled: { label: "carried out", tone: "pos" },
  not_opened: { label: "not opened", tone: "neg" },
  no_open_trade: { label: "not carried out, because no trade is open", tone: "neg" },
  not_unique: { label: "not carried out, because more than one trade is open", tone: "neg" },
  outcome_unknown: { label: "sent, but the result is unknown. Check WEEX", tone: "neg" },
  outcome_lost: { label: "sent, but the result is unknown. Check WEEX", tone: "neg" },
  unreadable_record: { label: "this version of Core cannot read the result. Check WEEX", tone: "neg" },
  gone_from_ledger: { label: "no longer in the broker's record. Check WEEX", tone: "neg" },
};
const WAITING: Label = { label: "not sent yet", tone: "neg" };
const dispatchLabel = (d: Dispatch): Label =>
  d.result === "pending" && d.sent_at_ms === null ? WAITING : Object.prototype.hasOwnProperty.call(DISPATCH, d.result) ? DISPATCH[d.result] : { label: humanizeCode(d.result).toLowerCase(), tone: "neg" };

/** "opened, 1.4 s after posting" or "refused: the account is halted". */
export function dispatchText(d: Dispatch, postedAt: number): string {
  const { label } = dispatchLabel(d);
  if (d.reason !== null) return `${label}: ${lower(reasonText(d.reason))}`;
  const late = d.replied_at_ms === null ? -1 : d.replied_at_ms - postedAt;
  return late >= 0 && late < 600_000 ? `${label}, ${(late / 1000).toFixed(1)} s after posting` : label;
}

/** What happened to a trade because of a message. The entry's own id means that
 *  the signal itself was changed: edited, or deleted when it has no edit time. */
export const followupTitle = (s: Signal, entry: string): string =>
  s.message_id !== entry ? "Follow-up posted" : s.edited_at_ms !== null ? "Signal edited" : "Signal deleted";

const isDone = (d: Dispatch) => ["accepted", "applied", "duplicate", "handled"].includes(d.result);
/** Sent, and nobody knows what became of it. */
const isUnknown = (d: Dispatch) => ["outcome_unknown", "outcome_lost", "gone_from_ledger", "unreadable_record"].includes(d.result) || (d.result === "pending" && d.sent_at_ms !== null);
/** Something was opened or changed in at least one account, or may have been. */
export const wasTraded = (s: Signal) => s.dispatches.some((d) => isDone(d) || isUnknown(d));

export function signalState(s: Signal): Label {
  const followup = s.outcome.kind === "followup";
  if (!s.dispatches.length) return s.outcome.kind === "skipped" && s.outcome.reason === "no_match" ? { label: "No action", tone: "" } : { label: "Skipped", tone: "neg" };
  const done = s.dispatches.filter(isDone);
  const failed = s.dispatches.some((d) => dispatchLabel(d).tone === "dng");
  // First: what may be open matters more than what failed elsewhere.
  if (s.dispatches.some(isUnknown)) return { label: "Result unknown", tone: failed ? "dng" : "neg" };
  if (done.length && failed) return { label: "Failed in one account", tone: "dng" };
  if (failed) return { label: "Failed", tone: "dng" };
  if (done.some((d) => d.reason !== null)) return { label: followup ? "Applied, check it" : "Opened, check it", tone: "neg" };
  if (done.length) return done.length < s.dispatches.length ? { label: "Partly", tone: "acc" } : { label: followup ? "Applied" : "Opened", tone: "pos" };
  return s.dispatches.some((d) => d.result === "pending") ? { label: "Not sent yet", tone: "neg" } : { label: followup ? "Not applied" : "Not traded", tone: "neg" };
}

export function channelState(c: CopierChannel): Label {
  if (c.active_version === null) return { label: "Needs approval", tone: "acc", detail: c.latest_version === null ? "No template yet." : `Template v${c.latest_version} waits for your approval.` };
  if (c.stop_unconfirmed) return { label: "Stop not saved", tone: "dng", detail: "You stopped this channel, but Core could not save that. Nothing new is copied until Core restarts; after that it may be. Stop it again." };
  if (!c.approval_valid) return { label: "Approve again", tone: "neg", detail: `The approval of template v${c.active_version} is no longer valid, so no new trades.` };
  const newer = c.latest_version !== null && c.latest_version > c.active_version ? ` Version ${c.latest_version} waits for you.` : "";
  return { label: "Approved", tone: "pos", detail: `Template v${c.active_version}.${newer}` };
}

export const UNKNOWN_CHANNEL = "Unknown channel";
/** A strategy in the broker that is no channel: never hidden, as it can trade. */
export function unknownStrategyText(s: CopierStrategy, now: number): string {
  const state = s.disabled_reason !== null ? `switched off by the broker, ${disabledText(s.disabled_reason)}` : !s.enabled ? "switched off" : s.expires_at_ms <= now ? "its limits have expired" : `its limits are valid until ${formatDateTime(new Date(s.expires_at_ms))}`;
  return `${UNKNOWN_CHANNEL} (${s.strategy}): ${state}. This app cannot change it; Halt stops its new trades too.`;
}

/** The channel page could not read the newest status; `shown` is the one it
 *  still uses. */
export const statusFailureText = (f: CopierFailure, shown: CopierStatus | null, now: number) =>
  `Could not refresh the broker's status. ${f === "no-api" ? "It is not available on this Home Node now." : copierFailureText(f)} ${shown ? `Whether the limits are switched on is from ${timeText(shown.as_of_ms, now)}.` : "Whether the limits are switched on is unknown."}`;

/** "Simulation and live", from the mandates that are active now. */
export function channelAccounts(id: string, s: CopierStatus | null, now: number): string {
  if (!s) return "";
  if (!isCurrent(s.as_of_ms, now) || ENVIRONMENTS.some((env) => !s[env])) return "Which accounts are signed is unknown now.";
  const on = ENVIRONMENTS.filter((env) => { const e = s[env]; return !!e && activeStrategies(e, now).some((x) => x.channel_id === id); });
  return on.length === 2 ? "Signed for simulation and live." : on.length ? `Signed for ${ENV_TEXT[on[0]].name.toLowerCase()} only.` : "Not signed for any account.";
}

export const timeText = (ms: number, now: number) => asOfText(new Date(ms).toISOString(), now);
export const isoTime = (ms: number) => new Date(ms).toISOString();
export const preciseTime = (ms: number) => formatTime(new Date(ms), { day: "numeric", month: "short", second: "2-digit" });

export const discordUrl = (guild: string, channel: string, message: string) =>
  [guild, channel, message].every(isSnowflake) ? `https://discord.com/channels/${guild}/${channel}/${message}` : null;

// ---- halt -------------------------------------------------------------------

export type HaltScope = CopierEnv | "all";
export type HaltOutcome = { ok: boolean; message: string };

export const scopeName = (scope: HaltScope) => (scope === "all" ? "both accounts" : scope === "production" ? "live (real money)" : "the simulation");

/** Null when a restart cannot undo this account's halt. */
export const unsavedHaltText = (env: CopierEnv, e: EnvStatus | null) =>
  !e || e.halt_persisted ? null : `The broker has not saved the halt for ${scopeName(env)} yet. A restart may undo it, so halt again.`;

/** Send the halt and word the outcome; it only reads as halted when the
 *  broker says so for every account asked for. */
export async function sendHalt(scope: HaltScope, flatten: boolean, post: () => Promise<unknown>, now: () => Date = () => new Date()): Promise<HaltOutcome> {
  const no = (message: string): HaltOutcome => ({ ok: false, message });
  let answer: unknown;
  try {
    answer = await post();
  } catch (error) {
    const at = formatTime(now(), { second: "2-digit" });
    const e = error as { name?: string; status?: number } | null;
    if (e?.name === "NetworkError") return no(`No answer from the Home Node at ${at}. It is unknown whether the halt arrived. Halt again, which is safe, or close positions on WEEX yourself.`);
    if (e?.name === "ApiError" && e.status === 401) return no(`Halt refused at ${at}: your session is not valid, so nothing changed. Sign in again on the Core page.`);
    const status = e?.name === "ApiError" && typeof e.status === "number" ? ` (HTTP ${e.status})` : "";
    return no(`The halt failed at ${at}${status}. It is not confirmed, so trading may continue. Halt again, or close positions on WEEX yourself.`);
  }
  const at = formatTime(now(), { second: "2-digit" });
  const states = (scope === "all" ? ENVIRONMENTS : [scope]).map((env) => ({ env, s: isObj(answer) && isObj(answer[env]) ? answer[env] : null }));
  /** The accounts for which this holds, by name; "" when there are none. */
  const where = (test: (s: Obj | null) => boolean) => states.filter(({ s }) => test(s)).map(({ env }) => scopeName(env)).join(" and ");
  const unconfirmed = where((s) => !s || s.halted !== true || !isBool(s.flatten_pending) || !isBool(s.persisted));
  if (unconfirmed) return no(`Core answered at ${at}, but did not confirm the halt for ${unconfirmed}. Trading may continue there. Halt again and check the state below.`);
  // The broker answers true for every account it was asked to close.
  const refused = flatten ? where((s) => !s?.flatten_pending) : "";
  const unsaved = where((s) => !s?.persisted);
  const tooOld = where((s) => s?.ledger_too_new === true);
  const problems = [
    ...(tooOld ? [`the broker in ${tooOld} is too old for its record of trades, so it cancels and closes nothing there. Cancel the orders and close the positions on WEEX yourself, or install the newer version again.`] : []),
    ...(refused ? [`the broker did not confirm that it closes positions in ${refused}. They may stay open. Try again, or close them on WEEX yourself.`] : []),
    ...(unsaved ? [`the broker has not saved it yet for ${unsaved}. A restart may undo it, so halt again.`] : []),
  ];
  if (problems.length) return no(`Halted at ${at}, but ${problems.join(" Also, ")}`);
  const closing = where((s) => s?.flatten_pending === true);
  return { ok: true, message: `Halted ${scopeName(scope)} at ${at}. ${closing ? `The broker was told to close the open positions in ${closing}; the state below says when that is done.` : "Open positions were not closed."}` };
}
