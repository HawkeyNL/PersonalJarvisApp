// Memecoin PAPER copy wallets: the read contract, the response guards and the
// display helpers. Pure: no Vue or Tauri imports, so tests load this file
// directly.
//
// Core serves (owner session):
//   GET /v1/trading/meme/copy/wallets            -> CopyWallets (raw shape below)
//   GET /v1/trading/meme/copy/wallets/{address}  -> a wallet row plus its newest `signals`
//   GET /v1/trading/meme/copy/signals?limit=     -> { signals: CopySignal[] }
// Core sends the thresholds its code applies, so this app hard-codes none.
import {
  COPY_SKIP_REASONS, COPY_WALLET_STATUSES, isBool, isCount, isDec, isList, isMint, isObj, isText, isTime, nullable, reasonLabel, usd,
  type Obj,
} from "./memecoin.ts";
import { formatDecimal, type Decimal } from "./trading.ts";

export type CopyWallet = {
  address: string;
  source: string;
  status: string;
  /** Only the owner's device signature clears it. */
  disabled_by_owner: boolean;
  drop_reason: string | null;
  score: Decimal | null;
  round_trips: number;
  mints: number;
  active_days: number;
  /** The leader's own median hold. */
  median_hold_secs: number | null;
  median_return_bps: number | null;
  /** Our paper copies against the leader's price. */
  median_lateness_bps: number | null;
  shadow_signals: number;
  net_pnl_usd: Decimal | null;
  max_drawdown_usd: Decimal | null;
  profit_factor: Decimal | null;
  losing_streak: number;
  last_trade_at: string | null;
  scored_at: string | null;
  changed_at: string;
  changed_by: string;
};

/** Only the thresholds this app shows; each null when Core sent none. */
export type CopyThresholds = {
  min_leader_hold_secs: number | null;
  min_shadow_signals: number | null;
  median_return_above_bps: number | null;
  max_median_lateness_bps: number | null;
  drop_drawdown_usd: Decimal | null;
  drop_losing_streak: number | null;
};

export type CopyBudget = { used: number; limit: number; throttled: boolean };

export type CopyWallets = {
  /** The paper profile has a `copy` section and the follower runs. */
  enabled: boolean;
  insider_gate_evaluated: boolean;
  budget: CopyBudget | null;
  thresholds: CopyThresholds;
  wallets: CopyWallet[];
};

export type CopySignal = {
  key: string;
  id: string;
  wallet: string;
  mint: string;
  side: string;
  leader_at: string;
  detected_at: string;
  fill_at: string | null;
  leader_price_usd: Decimal;
  our_price_usd: Decimal | null;
  lateness_bps: number | null;
  outcome: string;
  skip_reason: string | null;
  trip_id: string | null;
  strategy_version: number;
};

export type CopyWalletDetail = CopyWallet & { signals: CopySignal[] };

/** Core lists at most 200 wallets and 200 signals. */
export const COPY_LIMITS = { wallets: 200, signals: 200 } as const;
/** Signals asked for on the list page. */
export const COPY_SIGNALS_LIMIT = 50;

// ---- guards -----------------------------------------------------------------
// Fail closed: a value of the wrong type is an error state. Unknown fields are
// ignored; codes this app predates read as "Other (code)".

/** A base58 Solana address, as client-core signs it: 32 to 44 characters. */
export const isAddress = (x: unknown): x is string => typeof x === "string" && x.length >= 32 && x.length <= 44 && isMint(x);
const isCode = (x: unknown) => typeof x === "string" && x.length <= 32 && /^[a-z][a-z0-9_]*$/.test(x);
const isInt = (x: unknown) => Number.isSafeInteger(x);
const opt = <T>(x: unknown) => (x as T | undefined) ?? null;

const isWallet = (w: unknown) =>
  isObj(w) && isAddress(w.address) && isCode(w.source) && isCode(w.status) && isBool(w.disabled_by_owner)
  && [w.round_trips, w.mints, w.active_days, w.shadow_signals, w.losing_streak].every(isCount)
  && isTime(w.changed_at) && isText(w.changed_by, 64)
  && nullable(w.drop_reason, isCode) && [w.score, w.net_pnl_usd, w.max_drawdown_usd, w.profit_factor].every((d) => nullable(d, isDec))
  && [w.median_hold_secs, w.median_return_bps, w.median_lateness_bps].every((n) => nullable(n, isInt))
  && nullable(w.last_trade_at, isTime) && nullable(w.scored_at, isTime);

function wallet(w: Obj): CopyWallet {
  return {
    address: w.address as string, source: w.source as string, status: w.status as string,
    disabled_by_owner: w.disabled_by_owner as boolean, drop_reason: opt(w.drop_reason), score: opt(w.score),
    round_trips: w.round_trips as number, mints: w.mints as number, active_days: w.active_days as number,
    median_hold_secs: opt(w.median_hold_secs), median_return_bps: opt(w.median_return_bps),
    median_lateness_bps: opt(w.median_lateness_bps), shadow_signals: w.shadow_signals as number,
    net_pnl_usd: opt(w.net_pnl_usd), max_drawdown_usd: opt(w.max_drawdown_usd), profit_factor: opt(w.profit_factor),
    losing_streak: w.losing_streak as number, last_trade_at: opt(w.last_trade_at), scored_at: opt(w.scored_at),
    changed_at: w.changed_at as string, changed_by: w.changed_by as string,
  };
}

/** Shown when Core's thresholds could not be read. */
export const NO_THRESHOLDS: CopyThresholds = {
  min_leader_hold_secs: null, min_shadow_signals: null, median_return_above_bps: null,
  max_median_lateness_bps: null, drop_drawdown_usd: null, drop_losing_streak: null,
};

function thresholds(t: unknown): CopyThresholds | null {
  if (t === null || t === undefined) return NO_THRESHOLDS;
  if (!isObj(t) || !nullable(t.probation, isObj) || !nullable(t.drop, isObj)) return null;
  const p = (t.probation ?? {}) as Obj;
  const d = (t.drop ?? {}) as Obj;
  const counts = [t.min_leader_hold_secs, p.min_shadow_signals, p.max_median_lateness_bps, d.losing_streak];
  if (!counts.every((n) => nullable(n, isCount)) || !nullable(p.median_return_above_bps, isInt) || !nullable(d.drawdown_usd, isDec)) return null;
  return {
    min_leader_hold_secs: opt(t.min_leader_hold_secs), min_shadow_signals: opt(p.min_shadow_signals),
    median_return_above_bps: opt(p.median_return_above_bps), max_median_lateness_bps: opt(p.max_median_lateness_bps),
    drop_drawdown_usd: opt(d.drawdown_usd), drop_losing_streak: opt(d.losing_streak),
  };
}

const isBudget = (b: unknown) => isObj(b) && isCount(b.used) && isCount(b.limit) && isBool(b.throttled);

export function readCopyWallets(x: unknown): CopyWallets | null {
  if (!isObj(x) || !isBool(x.enabled) || !nullable(x.insider_gate_evaluated, isBool) || !nullable(x.budget, isBudget)) return null;
  const t = thresholds(x.thresholds);
  if (!t || !isList(x.wallets, COPY_LIMITS.wallets, isWallet)) return null;
  const b = x.budget as Obj | null | undefined;
  return {
    enabled: x.enabled, insider_gate_evaluated: x.insider_gate_evaluated === true,
    budget: b ? { used: b.used as number, limit: b.limit as number, throttled: b.throttled as boolean } : null,
    thresholds: t, wallets: (x.wallets as Obj[]).map(wallet),
  };
}

const isSignal = (s: unknown) =>
  isObj(s) && isText(s.id, 128) && isAddress(s.wallet) && isMint(s.mint) && isCode(s.side) && isTime(s.leader_at) && isTime(s.detected_at)
  && isDec(s.leader_price_usd) && isCode(s.outcome) && isCount(s.strategy_version)
  && nullable(s.fill_at, isTime) && nullable(s.our_price_usd, isDec) && nullable(s.lateness_bps, isInt)
  && nullable(s.skip_reason, isCode) && nullable(s.trip_id, (t) => isText(t, 128));

const signal = (s: Obj, i: number): CopySignal => ({
  key: `${s.id}-${i}`, id: s.id as string, wallet: s.wallet as string, mint: s.mint as string, side: s.side as string,
  leader_at: s.leader_at as string, detected_at: s.detected_at as string, fill_at: opt(s.fill_at),
  leader_price_usd: s.leader_price_usd as string, our_price_usd: opt(s.our_price_usd), lateness_bps: opt(s.lateness_bps),
  outcome: s.outcome as string, skip_reason: opt(s.skip_reason), trip_id: opt(s.trip_id), strategy_version: s.strategy_version as number,
});

export function readCopySignals(x: unknown): CopySignal[] | null {
  if (!isObj(x) || !isList(x.signals, COPY_LIMITS.signals, isSignal)) return null;
  return (x.signals as Obj[]).map(signal);
}

/** One wallet; null also when Core answers for another address. */
export function readCopyWallet(x: unknown, address: string): CopyWalletDetail | null {
  if (!isWallet(x) || (x as Obj).address !== address) return null;
  const signals = readCopySignals(x);
  return signals ? { ...wallet(x as Obj), signals } : null;
}

// ---- display ------------------------------------------------------------------

export type Tone = "neutral" | "acc" | "neg";

/** The wallet's place in Core's pipeline. */
export function copyWalletStatus(w: CopyWallet): { label: string; tone: Tone } {
  if (w.status === "followed") return { label: "Followed", tone: "acc" };
  if (w.status === "probation") return { label: "Probation · shadow", tone: "neutral" };
  return { label: reasonLabel(COPY_WALLET_STATUSES, w.status), tone: "neutral" };
}

/** Set when nothing of it is copied because the owner, or Claude's review,
 *  disabled it; only the owner's signed enable clears it. */
export function copyWalletHold(w: CopyWallet): { label: string; tone: Tone } | null {
  if (!w.disabled_by_owner) return null;
  return { label: w.changed_by === "claude" ? "Paused by Claude" : "Disabled by you", tone: "neg" };
}

const trim1 = (n: number) => String(Number(n.toFixed(1)));

/** "45 s", "12 min", "3.5 h", "2 d". */
export function holdText(secs: number | null): string {
  if (secs === null || secs < 0) return "—";
  if (secs < 60) return `${secs} s`;
  if (secs < 3600) return `${Math.round(secs / 60)} min`;
  if (secs < 86_400) return `${trim1(secs / 3600)} h`;
  return `${trim1(secs / 86_400)} d`;
}

/** Signed basis points as a percentage: 150 -> "+1.5%", -25 -> "−0.25%". */
export function signedBpsPct(bps: number | null): string {
  if (bps === null) return "—";
  const body = String(Number((Math.abs(bps) / 100).toFixed(2)));
  return `${bps > 0 ? "+" : bps < 0 ? "−" : ""}${body}%`;
}

const count = (n: number) => formatDecimal(String(n));

export type CopyFigure = { label: string; value: string; limit: string | null; signed?: Decimal | null };

/** The key numbers, each with the threshold Core applies to it when sent. */
export function copyFigures(w: CopyWallet, t: CopyThresholds): CopyFigure[] {
  return [
    { label: "Shadow signals", value: count(w.shadow_signals), limit: t.min_shadow_signals === null ? null : `probation needs ${count(t.min_shadow_signals)}` },
    { label: "Round trips", value: count(w.round_trips), limit: null },
    { label: "Median hold", value: holdText(w.median_hold_secs), limit: t.min_leader_hold_secs === null ? null : `min ${holdText(t.min_leader_hold_secs)}` },
    { label: "Median lateness", value: signedBpsPct(w.median_lateness_bps), limit: t.max_median_lateness_bps === null ? null : `max ${signedBpsPct(t.max_median_lateness_bps)}` },
    { label: "Copy net", value: w.net_pnl_usd === null ? "—" : usd(w.net_pnl_usd, { sign: true }), limit: null, signed: w.net_pnl_usd },
    { label: "Max drawdown", value: w.max_drawdown_usd === null ? "—" : usd(w.max_drawdown_usd), limit: t.drop_drawdown_usd === null ? null : `drops at ${usd(t.drop_drawdown_usd)}` },
    { label: "Losing streak", value: count(w.losing_streak), limit: t.drop_losing_streak === null ? null : `drops at ${count(t.drop_losing_streak)}` },
  ];
}

/** One sentence with the probation and drop rules Core sent; "" without any. */
export function thresholdsText(t: CopyThresholds): string {
  const probation = [
    t.min_shadow_signals === null ? null : `at least ${count(t.min_shadow_signals)} shadow signals`,
    t.median_return_above_bps === null ? null : `a median return above ${signedBpsPct(t.median_return_above_bps)}`,
    t.max_median_lateness_bps === null ? null : `a median lateness of at most ${signedBpsPct(t.max_median_lateness_bps)}`,
  ].filter(Boolean);
  const drop = [
    t.drop_drawdown_usd === null ? null : `a drawdown of ${usd(t.drop_drawdown_usd)}`,
    t.drop_losing_streak === null ? null : `${count(t.drop_losing_streak)} losing copies in a row`,
  ].filter(Boolean);
  return [
    probation.length ? `A wallet on probation is followed after ${probation.join(", ")}.` : "",
    drop.length ? `A followed or probation wallet is dropped at ${drop.join(" or ")}.` : "",
    t.min_leader_hold_secs === null ? "" : `Leaders must hold at least ${holdText(t.min_leader_hold_secs)}.`,
  ].filter(Boolean).join(" ");
}

const CHANGERS: Record<string, string> = { claude: "Claude", profile: "Profile", harvest: "Discovery", "copy-score": "Daily scoring" };

/** Who made the last status change: a device id is the owner. */
export function copyChangedBy(by: string): string {
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(by)) return "You";
  return Object.prototype.hasOwnProperty.call(CHANGERS, by) ? CHANGERS[by] : "Core";
}

const SIDES: Record<string, string> = { buy: "Buy", sell: "Sell" };
const OUTCOMES: Record<string, string> = { entered: "Copied", shadow: "Shadow", skipped: "Skipped" };

export function copySignalView(s: CopySignal): { side: string; outcome: string; reason: string } {
  return {
    side: reasonLabel(SIDES, s.side),
    outcome: reasonLabel(OUTCOMES, s.outcome),
    reason: s.skip_reason === null ? "" : reasonLabel(COPY_SKIP_REASONS, s.skip_reason),
  };
}

/** "1,234 of 12,000 RPC calls today · throttled". */
export const budgetText = (b: CopyBudget) => `${count(b.used)} of ${count(b.limit)} RPC calls today${b.throttled ? " · throttled" : ""}`;

export const COPY_OFF_TEXT =
  "The paper profile on the Home Node has no copy section, so no wallet is followed or copied. The list shows what Core stored.";
export const INSIDER_GATE_TEXT = "The insider gate is not evaluated yet: it passes every wallet.";
export const COPY_EMPTY_TEXT =
  "No copy wallets yet. With a copy section Core adds the owner's seed wallets and finds candidates once a day.";

// ---- disable and enable -------------------------------------------------------

/** Disable is never refused for copy being off: a kill switch always works. */
export const canDisable = (w: CopyWallet) => !w.disabled_by_owner;

/** What the owner reads before signing an enable. Enable clears only the
 *  owner's disable; it never promotes a wallet. */
export function copyEnableNotes(w: CopyWallet): string[] {
  const notes = w.changed_by === "claude" ? ["Claude paused this wallet. Only you can resume it, here, with your device's signature."] : [];
  notes.push("Enabling clears your disable only; it never promotes a wallet.");
  if (w.status === "followed" || w.status === "probation") {
    notes.push("It starts probation again in shadow mode: its shadow count resets, and it is copied again only after it passes probation anew.");
  } else if (w.status === "candidate") {
    notes.push("It stays a candidate.");
  } else if (w.status === "dropped") {
    notes.push("It stays dropped: enabling never brings a dropped wallet back.");
  } else {
    notes.push("It keeps the status Core gave it.");
  }
  return notes;
}

/** After an enable Core confirmed. Core starts probation over only for a
 *  followed or probation wallet; any other status stays, so say neither. */
export const COPY_ENABLED_TEXT = "Your disable is cleared; enabling never promotes the wallet.";

/** A refused or unconfirmed enable in words, pointing to a reload unless it
 *  already does. */
export function copyEnableFailureText(message: string): string {
  const text = message.replace(/[^.]$/, "$&.");
  return /reload/i.test(text) ? text : `${text} Reload to see the current state.`;
}

export const COPY_OFF_ENABLE_TEXT = "Copy is off: enabling waits until copy is on. You can still disable a wallet.";

export type CopyDisableOutcome = { ok: true; at: string } | { ok: false; at: string; message: string; status?: number };

const clock = (d: Date) => `${d.toISOString().slice(11, 19)} UTC`;

/** Send the disable and word the outcome; every message says when and whether
 *  it holds (audit event memecoin.copy_wallet.disable). */
export async function sendCopyDisable(address: string, post: () => Promise<unknown>, now: () => Date = () => new Date()): Promise<CopyDisableOutcome> {
  let answer: unknown;
  try {
    answer = await post();
  } catch (error) {
    const at = clock(now());
    const e = error as { name?: string; status?: number } | null;
    if (e?.name === "NetworkError") {
      return { ok: false, at, message: `No answer from the Home Node at ${at}. It is unknown whether the disable arrived; reload before trying again.` };
    }
    if (e?.name === "ApiError" && typeof e.status === "number") {
      if (e.status === 401) return { ok: false, at, message: `Disable refused at ${at} (HTTP 401): your session is not valid, so nothing changed. Sign in again on the Core page.` };
      if (e.status === 503) {
        return { ok: false, at, status: 503, message: `Disable not saved at ${at} (HTTP 503): Core stopped copying this wallet, but a restart would undo it. Disable again until it is confirmed.` };
      }
      if (e.status === 404) return { ok: false, at, message: `Core has no copy wallet with this address (HTTP 404), so nothing changed.` };
      if (e.status === 429) return { ok: false, at, message: `Too many copy wallet changes at ${at} (HTTP 429). Wait a minute, then try again.` };
      return { ok: false, at, message: `Disable failed at ${at} (HTTP ${e.status}). It is not confirmed; try again.` };
    }
    return { ok: false, at, message: `Disable could not be sent at ${at}. It is not confirmed; try again.` };
  }
  const at = clock(now());
  if (isObj(answer) && answer.address === address && answer.disabled_by_owner === true) return { ok: true, at };
  return { ok: false, at, message: `Core answered at ${at}, but did not confirm the disable. Reload to check it.` };
}
