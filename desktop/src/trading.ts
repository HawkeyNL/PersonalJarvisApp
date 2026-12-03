// Trading read API contract, the decimal-string formatters and the screen-state
// selection for the trading screens. Pure: no Vue or Tauri imports, so tests
// load this file directly.
//
// Core serves these routes from its IBKR broker (OAuth, read-only):
//   GET /v1/trading/portfolio                           -> Portfolio
//   GET /v1/trading/portfolio/history?range=<HistoryRange> -> PortfolioHistory
//   GET /v1/trading/instruments/{conid}/bars?range=<BarRange> -> InstrumentBars
// Money, prices and quantities are decimal strings ("-1234.5600"), never JSON
// numbers: a JS float cannot hold every amount exactly. They become numbers
// only to draw a chart (chartNumber).

import { relativeTime, untilTime, type Availability, type Tone } from "./hubModel.ts";

/** Exact decimal as a string: optional "-", digits, optional "." + digits. */
export type Decimal = string;

/** Where the numbers come from and how old they are. On every response. */
export type Freshness = {
  /** Display name of the data source, e.g. "IBKR". */
  source: string;
  /** Price delay of the market-data subscription; 0 is real time. Absent:
   *  unknown, shown as "delay unknown", never as real time. */
  delay_minutes?: number;
  /** ISO 8601 time of Core's last successful read from the broker. */
  as_of: string;
};

export type Position = {
  /** IBKR contract id; the key for /instruments/{conid}/bars. */
  conid: number;
  symbol: string;
  name?: string;
  /** IBKR asset class, e.g. "STK", "ETF", "FUT", "CASH". */
  asset_class: string;
  exchange?: string;
  /** Currency of the instrument's prices (last_price, avg_cost). */
  currency: string;
  quantity: Decimal;
  avg_cost: Decimal;
  last_price: Decimal;
  /** The *_value and *_pnl fields are in Portfolio.base_currency. */
  market_value: Decimal;
  day_pnl?: Decimal;
  day_change_pct?: Decimal;
  unrealized_pnl?: Decimal;
  /** Share of net liquidation, 0..100. */
  weight_pct?: Decimal;
};

/** One allocation bucket against the owner's target, both 0..100. */
export type AllocationTarget = { label: string; current_pct: Decimal; target_pct: Decimal };

export type MonthlyDeposit = { amount: Decimal; day_of_month: number; next_date: string };

export type Dividend = { conid: number; symbol: string; ex_date: string; pay_date?: string; amount?: Decimal; currency: string };

/** A position Core left out because it is not in the base currency. */
export type SkippedPosition = { symbol: string; currency?: string };

export type Portfolio = Freshness & {
  base_currency: string;
  net_liquidation: Decimal;
  cash: Decimal;
  day_pnl?: Decimal;
  day_change_pct?: Decimal;
  total_pnl?: Decimal;
  total_return_pct?: Decimal;
  dividends_12m?: Decimal;
  positions: Position[];
  /** Absent: the owner has not set targets. */
  allocation?: AllocationTarget[];
  monthly_deposit?: MonthlyDeposit;
  upcoming_dividends?: Dividend[];
  /** Both absent when Core showed every position; at most LIMITS.skipped of
   *  skipped_count are named. Older Cores never send them. */
  skipped_count?: number;
  skipped_positions?: SkippedPosition[];
};

export const HISTORY_RANGES = ["1M", "3M", "1Y", "ALL"] as const;
export type HistoryRange = (typeof HISTORY_RANGES)[number];

export type PortfolioHistory = Freshness & {
  range: HistoryRange;
  base_currency: string;
  /** Oldest first. */
  points: { t: string; value: Decimal }[];
};

export const BAR_RANGES = ["1D", "1W", "1M", "3M", "1Y", "5Y"] as const;
export type BarRange = (typeof BAR_RANGES)[number];

export type Bar = { t: string; o: Decimal; h: Decimal; l: Decimal; c: Decimal; v?: Decimal };

/** fact = from a source; calculation = computed by code; inference = an AI estimate. */
export type NoteKind = "fact" | "calculation" | "inference";
export type InstrumentNote = { t: string; kind: NoteKind; text: string; sources?: string[] };

export type InstrumentBars = Freshness & {
  conid: number;
  symbol: string;
  name?: string;
  exchange?: string;
  currency: string;
  range: BarRange;
  /** Oldest first. */
  bars: Bar[];
  notes?: InstrumentNote[];
};

export const NOTE_LABEL: Record<NoteKind, string> = { fact: "Fact", calculation: "Calculation", inference: "AI inference" };

// ---- decimal strings ----------------------------------------------------

const DECIMAL = /^(-)?(\d+)(?:\.(\d+))?$/;
const DASH = "—";

type Parsed = { neg: boolean; int: string; frac: string };

function parse(value: unknown): Parsed | null {
  if (typeof value !== "string") return null;
  const m = DECIMAL.exec(value.trim());
  return m ? { neg: !!m[1], int: m[2].replace(/^0+(?=\d)/, ""), frac: m[3] ?? "" } : null;
}

/** Round half away from zero to `places` fraction digits, on the digits. */
function round({ neg, int, frac }: Parsed, places: number): Parsed {
  if (frac.length <= places) return { neg, int, frac: frac.padEnd(places, "0") };
  const digits = (int + frac.slice(0, places)).split("").map(Number);
  if (Number(frac[places]) >= 5) {
    let i = digits.length - 1;
    while (i >= 0 && digits[i] === 9) digits[i--] = 0;
    if (i < 0) digits.unshift(1);
    else digits[i]++;
  }
  const all = digits.join("");
  const cut = all.length - places;
  return { neg, int: all.slice(0, cut) || "0", frac: all.slice(cut) };
}

const isZero = (p: Parsed) => /^0*$/.test(p.int + p.frac);
const group = (int: string) => int.replace(/\B(?=(\d{3})+(?!\d))/g, ",");

/** -1, 0 or 1 for a decimal string; null when it is not one. */
export function decimalSign(value: unknown): -1 | 0 | 1 | null {
  const p = parse(value);
  return p ? (isZero(p) ? 0 : p.neg ? -1 : 1) : null;
}

type DecimalFormat = {
  /** Fixed fraction digits (rounded). */
  places?: number;
  /** Keep up to this many digits, dropping trailing zeros (quantities). */
  maxPlaces?: number;
  /** "+" on positive values (changes, P&L). */
  sign?: boolean;
};

/** Format a decimal string with "," grouping. Not a decimal: "—". */
export function formatDecimal(value: unknown, { places, maxPlaces, sign = false }: DecimalFormat = {}): string {
  const raw = parse(value);
  if (!raw) return DASH;
  let p = round(raw, places ?? maxPlaces ?? raw.frac.length);
  if (places === undefined && maxPlaces !== undefined) p = { ...p, frac: p.frac.replace(/0+$/, "") };
  const body = group(p.int) + (p.frac ? `.${p.frac}` : "");
  if (isZero(p)) return body;
  return (p.neg ? "−" : sign ? "+" : "") + body;
}

/** Signed percentage: "+0.43%", "−99.90%". */
export function formatPercent(value: unknown, { sign = true, places = 2 } = {}): string {
  const text = formatDecimal(value, { places, sign });
  return text === DASH ? DASH : `${text}%`;
}

const CURRENCY = /^[A-Z]{3}$/;

type CurrencyStyle = { symbol: string; after: boolean; digits: number };
const currencyStyles = new Map<string, CurrencyStyle>();

/** Symbol, position and fraction digits per ISO code, cached (Intl is slow to build). */
function currencyStyle(code: string): CurrencyStyle {
  let style = currencyStyles.get(code);
  if (style) return style;
  // Not an ISO code: show it as text after the amount.
  style = { symbol: code, after: true, digits: 2 };
  if (CURRENCY.test(code)) {
    try {
      const nf = new Intl.NumberFormat("en", { style: "currency", currency: code, currencyDisplay: "narrowSymbol" });
      const parts = nf.formatToParts(1);
      style = {
        symbol: parts.find((part) => part.type === "currency")?.value ?? code,
        after: parts.findIndex((part) => part.type === "currency") > parts.findIndex((part) => part.type === "integer"),
        digits: nf.resolvedOptions().maximumFractionDigits ?? 2,
      };
    } catch {
      /* unknown code: keep it as text */
    }
  }
  if (currencyStyles.size < 200) currencyStyles.set(code, style);
  return style;
}

/** Money in its currency: "€23,820.00", "+$3.23", "−€63.10". Fraction digits
 *  follow the currency (JPY 0, EUR 2) unless `places` is given. */
export function formatMoney(value: unknown, currency: unknown, { sign = false, places }: { sign?: boolean; places?: number } = {}): string {
  const raw = parse(value);
  if (!raw) return DASH;
  const { symbol, after, digits } = currencyStyle(typeof currency === "string" ? currency.slice(0, 12) : "");
  const p = round(raw, places ?? digits);
  const body = group(p.int) + (p.frac ? `.${p.frac}` : "");
  const prefix = isZero(p) ? "" : p.neg ? "−" : sign ? "+" : "";
  const spaced = symbol.length > 1 && /^[A-Z]+$/.test(symbol);
  return after || spaced ? `${prefix}${body} ${symbol}`.trimEnd() : `${prefix}${symbol}${body}`;
}

/** A price: sub-cent prices keep their digits (up to 8), others follow the
 *  currency, so a $0.0004 token never shows as "$0.00". */
export function formatPrice(value: unknown, currency: unknown): string {
  const digits = typeof value === "string" ? (value.split(".")[1] ?? "").replace(/0+$/, "").length : 0;
  return formatMoney(value, currency, digits > 2 ? { places: Math.min(8, digits) } : {});
}

/** A decimal string as a number, for chart drawing and bar widths only;
 *  amounts on screen always go through formatMoney/formatDecimal. */
export function chartNumber(value: unknown): number | null {
  if (!parse(value)) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** CSS tone for a signed value. */
export function signTone(value: unknown): "pos" | "neg" | "flat" {
  const s = decimalSign(value);
  return s === 1 ? "pos" : s === -1 ? "neg" : "flat";
}

/** Simple moving average of the closes; null until `n` bars exist. */
export function movingAverage(closes: (number | null)[], n: number): (number | null)[] {
  let sum = 0;
  let valid = 0;
  return closes.map((c, i) => {
    if (c !== null) { sum += c; valid++; }
    const drop = closes[i - n];
    if (i >= n && drop !== null && drop !== undefined) { sum -= drop; valid--; }
    return i >= n - 1 && valid === n ? sum / n : null;
  });
}

/** A delay Core actually reported: a finite number of minutes, 0 or more. */
export const knownDelay = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

/** "IBKR · delayed 15 min", "IBKR · real time", or "IBKR · delay unknown"
 *  when Core did not say: never claim real time without data. */
export function sourceLabel(meta: Pick<Freshness, "source" | "delay_minutes">): string {
  const d = meta.delay_minutes;
  const delay = !knownDelay(d) ? "delay unknown" : d > 0 ? `delayed ${Math.round(d)} min` : "real time";
  return `${meta.source || "Unknown source"} · ${delay}`;
}

// ---- screen state -------------------------------------------------------

/** Core read is older than this: show it, but say it is stale. */
export const STALE_AFTER_MS = 10 * 60_000;

/** Why there is no trading data at all.
 *  no-api: Core has no trading read API yet (404/405/501).
 *  not-synced: Core has it, but IBKR is not configured, not synced yet or
 *  unreachable from Core (503).
 *  unreachable: no answer from the Home Node. */
export type NotConnected = "no-api" | "not-synced" | "unreachable";
/** not-held: the instrument is no longer in the portfolio (404 on bars). */
export type TradingError = "signin" | "failed" | "not-held";

export type TradingState<T> =
  | { kind: "loading" }
  | { kind: "not-connected"; reason: NotConnected }
  | { kind: "error"; reason: TradingError }
  | { kind: "empty"; data: T }
  | { kind: "data"; data: T }
  | { kind: "stale"; data: T; ageMs: number; empty: boolean };

type Failure = Extract<TradingState<never>, { kind: "not-connected" | "error" }>;

/** Classify a failed read (ApiError / NetworkError from api.ts, by shape).
 *  `instrument`: the read was /instruments/{conid}/bars, where 404 means the
 *  instrument is not held, not a missing API. */
export function failureState(error: unknown, instrument = false): Failure {
  const e = error as { name?: string; status?: number } | null;
  if (e?.name === "NetworkError") return { kind: "not-connected", reason: "unreachable" };
  if (e?.name === "ApiError") {
    if (instrument && e.status === 404) return { kind: "error", reason: "not-held" };
    if (e.status === 404 || e.status === 405 || e.status === 501) return { kind: "not-connected", reason: "no-api" };
    if (e.status === 503) return { kind: "not-connected", reason: "not-synced" };
    if (e.status === 401) return { kind: "error", reason: "signin" };
  }
  return { kind: "error", reason: "failed" };
}

/** State for a successful read: stale when Core's read is old or its time is
 *  unreadable (checked first: an old "nothing" is not a fresh "nothing"),
 *  else empty when `isEmpty`, else data. */
export function dataState<T extends Freshness>(data: T, isEmpty: (data: T) => boolean, now: number): TradingState<T> {
  const at = Date.parse(data.as_of);
  const ageMs = Number.isNaN(at) ? Infinity : now - at;
  const empty = isEmpty(data);
  if (ageMs > STALE_AFTER_MS) return { kind: "stale", data, ageMs, empty };
  return empty ? { kind: "empty", data } : { kind: "data", data };
}

/** What the owner sees, and must do, when there is no trading data. */
export function notConnectedText(reason: NotConnected): { title: string; detail: string } {
  switch (reason) {
    case "no-api":
      return {
        title: "Not connected to IBKR yet",
        detail: "This Core has no trading data yet; it comes with the IBKR broker connection. Update Core on your Home Node and turn on the IBKR portfolio sync. Nothing is shown until then.",
      };
    case "not-synced":
      return {
        title: "IBKR not connected yet",
        detail: "Core has no IBKR data yet: the IBKR connection is not set up, the first sync has not finished, or Core cannot reach IBKR right now. Check the IBKR broker on your Home Node, then try again.",
      };
    case "unreachable":
      return { title: "Home Node unreachable", detail: "No answer from your Home Node. Check the connection; trading data comes from Core." };
  }
}

export function errorText(reason: TradingError): string {
  if (reason === "not-held") return "This instrument is no longer in your portfolio.";
  return reason === "signin" ? "Sign in again on the Core page." : "Core returned an error. Try again later.";
}

/** Tone and label of the IBKR link, read from GET /v1/trading/portfolio:
 *  a portfolio means connected; 503 means not connected (yet). */
export function ibkrLinkState(state: TradingState<unknown>): [Tone, string] {
  switch (state.kind) {
    case "loading": return ["idle", "Loading…"];
    case "data": case "empty": return ["ok", "Connected"];
    case "stale": return ["warn", "Connected, sync is old"];
    case "not-connected":
      return state.reason === "no-api" ? ["idle", "Requires newer Core"] : state.reason === "not-synced" ? ["warn", "Not connected"] : ["warn", "Unavailable"];
    case "error": return ["warn", "Unavailable"];
  }
}

/** "10:42" today, "5 Nov, 10:42" otherwise. */
export function asOfText(iso: string, now = Date.now()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "an unknown time";
  const today = new Date(now).toDateString() === d.toDateString();
  return d.toLocaleString("en", today ? { hour: "2-digit", minute: "2-digit" } : { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

/** Percent change from the first to the last value as a decimal string
 *  ("4.80"), for signTone and formatPercent; null when unknown. */
export function changeRatio(first: unknown, last: unknown): string | null {
  const a = chartNumber(first);
  const b = chartNumber(last);
  if (!a || b === null) return null;
  const pct = ((b / a - 1) * 100).toFixed(2);
  return parse(pct) ? pct : null;
}

/** "+4.80%" change from the first to the last value; "—" when unknown. */
export function changePercent(first: unknown, last: unknown): string {
  return formatPercent(changeRatio(first, last));
}

/** "3 min", "2 h", "4 days" for a stale banner. */
export function ageText(ms: number): string {
  if (!Number.isFinite(ms)) return "an unknown time";
  const min = Math.max(1, Math.round(ms / 60_000));
  if (min < 60) return `${min} min`;
  const h = Math.round(min / 60);
  if (h < 48) return `${h} h`;
  return `${Math.round(h / 24)} days`;
}

/** Exact sum of valid decimal strings, as a decimal string (on the digits,
 *  never through a float). */
function sumDecimals(values: Parsed[]): Decimal {
  const places = Math.max(0, ...values.map((p) => p.frac.length));
  let total = 0n;
  for (const p of values) {
    const n = BigInt(p.int + p.frac.padEnd(places, "0"));
    total += p.neg ? -n : n;
  }
  const neg = total < 0n;
  const digits = (neg ? -total : total).toString().padStart(places + 1, "0");
  const cut = digits.length - places;
  return `${neg ? "-" : ""}${digits.slice(0, cut)}${places ? `.${digits.slice(cut)}` : ""}`;
}

/** Exact sum of decimal strings; values that are not one are skipped. */
export const addDecimals = (...values: unknown[]): Decimal => sumDecimals(values.map(parse).filter((p): p is Parsed => p !== null));

/** "Today" shows only when Core sends a day result. Core does not yet, so the
 *  card stays hidden rather than showing "—". */
export const showToday = (p: Pick<Portfolio, "day_pnl">): boolean => decimalSign(p.day_pnl) !== null;

/** Unrealised P&L: the sum of the positions' unrealized_pnl (base currency).
 *  A calculation; positions without a readable value are left out and counted. */
export function unrealisedPnl(positions: Pick<Position, "unrealized_pnl">[]): { sum: Decimal | null; counted: number; missing: number } {
  const values = positions.map((p) => parse(p.unrealized_pnl)).filter((p): p is Parsed => p !== null);
  return { sum: values.length ? sumDecimals(values) : null, counted: values.length, missing: positions.length - values.length };
}

/** "Calculation: sum of 5 positions", "Calculation: 4 of 5 positions; 1 has no
 *  value; 2 not in EUR left out". `skipped`: positions Core left out of the
 *  portfolio (skipped_count), which are in no sum. */
export function unrealisedText({ counted, missing }: { counted: number; missing: number }, skipped = 0, base = "EUR"): string {
  const text = counted === 0
    ? missing ? "Calculation: no position has a value" : "Calculation: no positions"
    : missing === 0
      ? `Calculation: sum of ${counted === 1 ? "1 position" : `${counted} positions`}`
      : `Calculation: ${counted} of ${counted + missing} positions; ${missing === 1 ? "1 has" : `${missing} have`} no value`;
  return skipped > 0 ? `${text}; ${skipped} not in ${base} left out` : text;
}

/** "3M", or "all time" for ALL. */
export const rangeName = (range: HistoryRange): string => (range === "ALL" ? "all time" : range);

/** The range-change card's detail. The change is in net liquidation, so it
 *  includes deposits and withdrawals: not a result, shown in a neutral tone. */
export function rangeChangeText(ratio: string | null): string {
  return ratio === null ? "Net liquidation, incl. deposits" : `${formatPercent(ratio)} · net liquidation, incl. deposits`;
}

/** Change from the first to the last history point: the exact amount and the
 *  percent (null when the first value is 0). Null with fewer than 2 points. */
export function rangeChange(points: { value: Decimal }[]): { amount: Decimal; ratio: string | null } | null {
  if (points.length < 2) return null;
  const first = parse(points[0].value);
  const last = parse(points[points.length - 1].value);
  if (!first || !last) return null;
  return { amount: sumDecimals([last, { ...first, neg: !first.neg }]), ratio: changeRatio(points[0].value, points[points.length - 1].value) };
}

/** Crypto's share of the total, 0..100, when GET /v1/trading/total holds both
 *  the IBKR and the crypto part (else the shares would not add up). */
export function cryptoShare(total: { total: Decimal; parts: { source: string; value: Decimal }[] } | null): number | null {
  const sum = chartNumber(total?.total);
  const crypto = chartNumber(total?.parts.find((p) => p.source === "crypto")?.value);
  if (!sum || sum <= 0 || crypto === null || crypto < 0 || !total?.parts.some((p) => p.source === "IBKR")) return null;
  return Math.min(100, (crypto / sum) * 100);
}

export type AllocationSlice = { kind: "position" | "crypto" | "other"; label: string; pct: number };

/** What "Other" holds: weight_pct is a share of the whole net liquidation,
 *  which includes the positions Core leaves out. */
export const OTHER_SLICE_TEXT = "Smaller positions, cash and positions not shown";

/** Allocation bar: the 5 largest positions by weight_pct, then crypto (when
 *  known), then "Other" for the rest. Weights that add up to more than 100
 *  (negative cash) are scaled down to 100 first; with crypto the IBKR weights
 *  are then scaled to shares of the total. Empty when no position has a
 *  weight. */
export function allocationSlices(positions: Pick<Position, "symbol" | "weight_pct">[], crypto: number | null = null): AllocationSlice[] {
  const weighted = positions
    .map((p) => ({ kind: "position" as const, label: p.symbol, pct: chartNumber(p.weight_pct) ?? 0 }))
    .filter((s) => s.pct > 0);
  if (!weighted.length) return [];
  const sum = weighted.reduce((total, s) => total + s.pct, 0);
  const scale = (sum > 100 ? 100 / sum : 1) * (crypto === null ? 1 : (100 - crypto) / 100);
  const slices: AllocationSlice[] = weighted.sort((a, b) => b.pct - a.pct).slice(0, 5).map((s) => ({ ...s, pct: s.pct * scale }));
  if (crypto !== null && crypto > 0) slices.push({ kind: "crypto", label: "Crypto", pct: crypto });
  const other = 100 - slices.reduce((sum, s) => sum + s.pct, 0);
  if (other >= 0.05) slices.push({ kind: "other", label: "Other", pct: other });
  return slices;
}

// ---- response guards ----------------------------------------------------
// Core's answer is checked before any screen sees it: an older or broken Core
// yields an error state, never a crash. Lists are capped; a bar or history
// point without finite prices is dropped rather than drawn as 0.

export const LIMITS = { positions: 1000, bars: 5000, points: 5000, notes: 50, sources: 20, allocation: 50, dividends: 200, skipped: 50 } as const;

type Obj = Record<string, unknown>;
const isObj = (x: unknown): x is Obj => typeof x === "object" && x !== null && !Array.isArray(x);
const isStr = (x: unknown): x is string => typeof x === "string";
const optStr = (x: unknown) => x === undefined || x === null || isStr(x);
const isList = (x: unknown, max: number): x is unknown[] => Array.isArray(x) && x.length <= max;
const optList = (x: unknown, max: number, each: (item: unknown) => boolean) =>
  x === undefined || x === null || (isList(x, max) && x.every(each));
const NOTE_KINDS: readonly unknown[] = ["fact", "calculation", "inference"];

/** A conid from a route or a response: a positive safe integer, else null. */
export function parseConid(value: unknown): number | null {
  const n = typeof value === "string" && /^\d{1,12}$/.test(value) ? Number(value) : value;
  return typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : null;
}

/** source and as_of are required; delay_minutes is absent or a known delay. */
export const isFresh = (x: unknown): x is Freshness & Obj =>
  isObj(x) && isStr(x.source) && isStr(x.as_of) && (x.delay_minutes === undefined || knownDelay(x.delay_minutes));

const isPosition = (p: unknown) =>
  isObj(p) && parseConid(p.conid) !== null && isStr(p.symbol) && isStr(p.asset_class) && isStr(p.currency)
  && isStr(p.quantity) && isStr(p.avg_cost) && isStr(p.last_price) && isStr(p.market_value)
  && optStr(p.name) && optStr(p.exchange) && optStr(p.day_pnl) && optStr(p.day_change_pct) && optStr(p.unrealized_pnl) && optStr(p.weight_pct);
const isAllocation = (a: unknown) => isObj(a) && isStr(a.label) && isStr(a.current_pct) && isStr(a.target_pct);
const isDividend = (d: unknown) =>
  isObj(d) && parseConid(d.conid) !== null && isStr(d.symbol) && isStr(d.ex_date) && isStr(d.currency) && optStr(d.pay_date) && optStr(d.amount);
const isDeposit = (m: unknown) =>
  m === undefined || m === null || (isObj(m) && isStr(m.amount) && isStr(m.next_date) && Number.isInteger(m.day_of_month));
const isSkipped = (s: unknown) =>
  // Core counts code points, not UTF-16 units.
  isObj(s) && isStr(s.symbol) && [...s.symbol].length >= 1 && [...s.symbol].length <= 32
  && (s.currency === undefined || (isStr(s.currency) && /^[A-Z]{3}$/.test(s.currency)));
/** Both absent, or a count of 1..positions limit naming 1..min(count, 50). */
const isSkippedSet = (count: unknown, list: unknown) =>
  (count === undefined && list === undefined)
  || (Number.isSafeInteger(count) && (count as number) >= 1 && (count as number) <= LIMITS.positions
    && isList(list, Math.min(count as number, LIMITS.skipped)) && list.length >= 1 && list.every(isSkipped));
const isNote = (n: unknown) =>
  isObj(n) && isStr(n.t) && NOTE_KINDS.includes(n.kind) && isStr(n.text) && optList(n.sources, LIMITS.sources, isStr);

export function readPortfolio(x: unknown): Portfolio | null {
  if (!isFresh(x) || !isStr(x.base_currency) || !isStr(x.net_liquidation) || !isStr(x.cash)) return null;
  if (![x.day_pnl, x.day_change_pct, x.total_pnl, x.total_return_pct, x.dividends_12m].every(optStr)) return null;
  if (!isList(x.positions, LIMITS.positions) || !x.positions.every(isPosition)) return null;
  if (!optList(x.allocation, LIMITS.allocation, isAllocation) || !optList(x.upcoming_dividends, LIMITS.dividends, isDividend)) return null;
  if (!isSkippedSet(x.skipped_count, x.skipped_positions)) return null;
  return isDeposit(x.monthly_deposit) ? (x as unknown as Portfolio) : null;
}

/** "2 positions not shown (not in EUR): AAPL (USD), X (no currency)", or
 *  null when Core showed every position. */
export function skippedText(p: Portfolio): string | null {
  const count = p.skipped_count ?? 0;
  if (count === 0) return null;
  const named = (p.skipped_positions ?? []).map((s) => `${s.symbol} (${s.currency ?? "no currency"})`);
  const more = count - named.length;
  const what = count === 1 ? "1 position" : `${count} positions`;
  return `${what} not shown (not in ${p.base_currency}): ${named.join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

export function readHistory(x: unknown): PortfolioHistory | null {
  if (!isFresh(x) || !isStr(x.base_currency) || !isList(x.points, LIMITS.points)) return null;
  const points = x.points.filter((p): p is { t: string; value: string } => isObj(p) && isStr(p.t) && chartNumber(p.value) !== null);
  return { ...(x as unknown as PortfolioHistory), points };
}

export function readBars(x: unknown): InstrumentBars | null {
  if (!isFresh(x) || parseConid(x.conid) === null || !isStr(x.symbol) || !isStr(x.currency)) return null;
  if (!optStr(x.name) || !optStr(x.exchange) || !isList(x.bars, LIMITS.bars) || !optList(x.notes, LIMITS.notes, isNote)) return null;
  const bars = x.bars
    .filter((b): b is Bar => isObj(b) && isStr(b.t) && [b.o, b.h, b.l, b.c].every((v) => chartNumber(v) !== null))
    .map((b) => (b.v === undefined || chartNumber(b.v) !== null ? b : { ...b, v: undefined }));
  return { ...(x as unknown as InstrumentBars), bars };
}

// ---- IBKR status (GET /v1/trading/ibkr/status) --------------------------
// Whether the sync works and, if not, what to fix. Read leniently: every field
// may be null, an unknown value becomes "unknown", a bad problem or command is
// dropped; only a body that is not an object fails the read.

export const STATUS_LIMITS = { problems: 8, commands: 8, text: 500, code: 64, time: 64 } as const;

export type IbkrOverall = "ok" | "info" | "warn" | "error" | "off" | "unknown";
export type IbkrSeverity = "info" | "warn" | "error" | "unknown";
/** `code` is a listed code, an unlisted one (shown as itself) or "unknown". */
export type IbkrError = { code: string; at: string | null };
export type IbkrProblem = { code: string; severity: IbkrSeverity; summary: string; commands: string[] };
export type IbkrStatus = {
  overall: IbkrOverall;
  sync: {
    enabled: boolean | null; state: string;
    /** "" when Core sent a time that cannot be read (shown as "Unknown"). */
    last_success_at: string | null;
    last_error: IbkrError | null;
  };
  broker: { service: string; credentials: string; reachable: boolean | null };
  /** null: the broker did not answer the status request. */
  token: { state: string; usable: boolean | null; refreshed_at: string | null; expires_at: string | null } | null;
  ibkr: { last_error: IbkrError | null; rate_limited_until: string | null; brokerage_session: string } | null;
  problems: IbkrProblem[];
};

const SYNC_STATE: Record<string, string> = {
  ok: "Syncing", starting: "Starting", failing: "Failing", waiting_for_broker: "Waiting for the broker",
};
const TOKEN_STATE: Record<string, string> = {
  none: "Not created yet", valid: "Valid", refresh_due: "Refreshing soon", expired: "Expired", rejected: "Rejected",
};
const BROKERAGE: Record<string, string> = { open: "Open", closed: "Closed", competing: "In use elsewhere" };
const SERVICE: Record<string, string> = {
  active: "Running", activating: "Running", inactive: "Stopped", deactivating: "Stopped", failed: "Failed", not_found: "Not installed",
};
/** Every code Core can send in a last_error: sync, refusal and broker codes. */
const ERROR_LABEL: Record<string, string> = {
  broker_not_running: "Broker not running", broker_unavailable: "Broker unavailable", broker_busy: "Broker busy",
  broker_timeout: "Broker timed out", ibkr_auth: "IBKR refused the login", ibkr_rate_limited: "Rate limited by IBKR",
  ibkr_failed: "IBKR request failed", broker_protocol: "Unreadable broker answer", account_unsupported: "Account not supported",
  data_refused: "IBKR data refused", store_failed: "Could not store the portfolio",
  socket_path_invalid: "Broker socket path invalid", broker_account_missing: "Broker account missing", broker_account_unsafe: "Broker account unsafe",
  auth_rejected: "Rejected by IBKR", not_authenticated: "Not signed in to IBKR", rate_limited: "Rate limited by IBKR",
  upstream: "IBKR request failed", busy: "Broker busy", invalid_input: "Invalid request", unknown: "Unknown",
};
export const SEVERITY_LABEL: Record<IbkrSeverity, string> = { error: "Error", warn: "Warning", info: "Info", unknown: "Unknown" };
export const SEVERITY_TONE: Record<IbkrSeverity, Tone> = { error: "error", warn: "warn", info: "idle", unknown: "idle" };

const has = (map: Record<string, string>, key: string) => Object.prototype.hasOwnProperty.call(map, key);
const objOrEmpty = (x: unknown): Obj => (isObj(x) ? x : {});
const bool = (x: unknown) => (typeof x === "boolean" ? x : null);
const time = (x: unknown) => (isStr(x) && x.length <= STATUS_LIMITS.time && !Number.isNaN(Date.parse(x)) ? x : null);
/** A code as Core spells them (snake_case), else "unknown". */
const code = (x: unknown) => (isStr(x) && x.length <= STATUS_LIMITS.code && /^[a-z0-9_]+$/.test(x) ? x : "unknown");
/** A value from `known`, else "unknown" (also for null). */
const oneOf = <T extends string>(x: unknown, known: readonly T[]): T | "unknown" =>
  known.find((k) => k === x) ?? "unknown";
const error = (x: unknown): IbkrError | null => (isObj(x) ? { code: code(x.code), at: time(x.at) } : null);
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
/** A command to copy: dropped, never cut, when too long or multi-line (a cut
 *  or multi-line command could paste as a different one). */
const command = (x: unknown) => isStr(x) && x.length > 0 && x.length <= STATUS_LIMITS.text && !CONTROL.test(x);

function problem(x: unknown): IbkrProblem | null {
  if (!isObj(x)) return null;
  const commands = Array.isArray(x.commands) ? x.commands.slice(0, STATUS_LIMITS.commands).filter(command) : [];
  return {
    code: code(x.code),
    severity: oneOf(x.severity, ["info", "warn", "error"] as const),
    summary: isStr(x.summary) && x.summary ? x.summary.slice(0, STATUS_LIMITS.text) : "Unknown",
    commands,
  };
}

export function readIbkrStatus(x: unknown): IbkrStatus | null {
  if (!isObj(x)) return null;
  const sync = objOrEmpty(x.sync);
  const broker = objOrEmpty(x.broker);
  const token = isObj(x.token) ? x.token : null;
  const ibkr = isObj(x.ibkr) ? x.ibkr : null;
  const problems = Array.isArray(x.problems) ? x.problems.slice(0, STATUS_LIMITS.problems).map(problem) : [];
  const lastSuccess = sync.last_success_at;
  return {
    overall: oneOf(x.overall, ["ok", "info", "warn", "error", "off"] as const),
    sync: {
      enabled: bool(sync.enabled), state: oneOf(sync.state, ["off", "refused", ...Object.keys(SYNC_STATE)]),
      last_success_at: lastSuccess === null || lastSuccess === undefined ? null : time(lastSuccess) ?? "",
      last_error: error(sync.last_error),
    },
    broker: {
      service: oneOf(broker.service, Object.keys(SERVICE)),
      credentials: oneOf(broker.credentials, ["present", "missing"]),
      reachable: bool(broker.reachable),
    },
    token: token && {
      state: oneOf(token.state, Object.keys(TOKEN_STATE)), usable: bool(token.usable),
      refreshed_at: time(token.refreshed_at), expires_at: time(token.expires_at),
    },
    ibkr: ibkr && {
      last_error: error(ibkr.last_error), rate_limited_until: time(ibkr.rate_limited_until),
      brokerage_session: oneOf(ibkr.brokerage_session, Object.keys(BROKERAGE)),
    },
    problems: problems.filter((p): p is IbkrProblem => p !== null),
  };
}

/** Load the status through `load` (loadOptional in the app): 404/405 stays
 *  "unsupported" (the pane falls back to the portfolio); a body that is not
 *  an object is an error. */
export async function loadIbkrStatusWith(load: (path: string) => Promise<Availability<unknown>>): Promise<Availability<IbkrStatus>> {
  const result = await load("/v1/trading/ibkr/status");
  if (result.state !== "ok") return result;
  const status = readIbkrStatus(result.value);
  return status ? { state: "ok", value: status } : { state: "error", reason: "failed" };
}

/** Header tone and label. "info" needs attention only with a problem to show. */
export function ibkrStatusState(s: IbkrStatus): [Tone, string] {
  switch (s.overall) {
    case "ok": return ["ok", "Connected"];
    case "info": return s.problems.length ? ["idle", "Needs attention"] : ["ok", "Connected"];
    case "warn": return ["warn", "Needs attention"];
    case "error": return ["error", "Not working"];
    case "off": return ["idle", "Off"];
    case "unknown": return ["idle", "Unknown"];
  }
}

/** One fact of the pane. `code`: an unlisted error code, shown in monospace
 *  before `value`. `at`: the time behind a relative value, for a tooltip. */
export type IbkrFact = { label: string; value: string; code?: string; at?: string };

const ago = (iso: string, now: number) => relativeTime(iso, now) || "Unknown";
/** Local short clock time ("14:05") in the device locale and timezone. */
export const clockTime = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });

/** The more recent error by `at`; one with a time beats one without; a tie
 *  goes to the sync error. */
function latestError(sync: IbkrError | null, broker: IbkrError | null): IbkrError | null {
  if (!sync || !broker) return sync ?? broker;
  const s = sync.at ? Date.parse(sync.at) : -Infinity;
  const b = broker.at ? Date.parse(broker.at) : -Infinity;
  return b > s ? broker : sync;
}

function syncText({ enabled, state }: IbkrStatus["sync"]): string {
  if (state === "off") return "Off";
  if (state === "refused") return "Refused";
  if (has(SYNC_STATE, state)) return `On · ${SYNC_STATE[state]}`;
  return enabled === true ? "On · Unknown" : enabled === false ? "Off" : "Unknown";
}

export function ibkrStatusFacts(s: IbkrStatus, now: number): IbkrFact[] {
  const { sync, broker, token, ibkr } = s;
  const service = SERVICE[broker.service] ?? "Unknown";
  const reach = service === "Running" && broker.reachable !== null ? (broker.reachable ? ", reachable" : ", not reachable") : "";
  const facts: IbkrFact[] = [
    { label: "Broker", value: broker.credentials === "missing" ? "Credentials missing" : service + reach },
    { label: "Portfolio sync", value: syncText(sync) },
    { label: "Session token", value: token ? tokenText(token, now) : "Unknown" },
    sync.last_success_at === null
      ? { label: "Last successful sync", value: "Never" }
      : sync.last_success_at === ""
        ? { label: "Last successful sync", value: "Unknown" }
        : { label: "Last successful sync", value: ago(sync.last_success_at, now), at: sync.last_success_at },
  ];
  const e = latestError(sync.last_error, ibkr?.last_error ?? null);
  if (e) {
    const when = e.at ? ` · ${ago(e.at, now)}` : "";
    const at = e.at ?? undefined;
    facts.push(has(ERROR_LABEL, e.code)
      ? { label: "Last error", value: ERROR_LABEL[e.code] + when, at }
      : { label: "Last error", code: e.code, value: when, at });
  }
  if (ibkr) facts.push({ label: "Brokerage session", value: BROKERAGE[ibkr.brokerage_session] ?? "Unknown" });
  if (ibkr?.rate_limited_until) {
    const until = ibkr.rate_limited_until;
    facts.push({ label: "Rate limited until", value: `${clockTime(until)} · ${untilTime(until, now)}`, at: until });
  }
  return facts;
}

/** "Valid · refreshed 3h ago · expires in 21h · usable". */
function tokenText(t: NonNullable<IbkrStatus["token"]>, now: number): string {
  const parts = [TOKEN_STATE[t.state] ?? "Unknown"];
  if (t.refreshed_at) parts.push(`refreshed ${ago(t.refreshed_at, now)}`);
  if (t.expires_at) parts.push(Date.parse(t.expires_at) > now ? `expires ${untilTime(t.expires_at, now)}` : `expired ${ago(t.expires_at, now)}`);
  if (t.usable !== null) parts.push(t.usable ? "usable" : "not usable");
  return parts.join(" · ");
}
