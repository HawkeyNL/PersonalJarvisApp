// Dev-only fixtures for the copy trading pages (see DevDataToggle), in the raw
// shape copier.ts documents so the guards run on them. Loaded with a dynamic
// import behind import.meta.env.DEV, so production builds contain none of
// this. Every server, channel, id and price is made up. Worst is the realistic
// worst case: unprotected and unknown trades, damaged state, hostile text.
import type { CopierEnv } from "./copier";
import type { DataSet, FixtureSet } from "./tradingApi";

const ago = (min: number) => Math.round(Date.now() - min * 60_000);
const ahead = (days: number) => Date.now() + days * 86_400_000;
const GUILD = "1100000000000000001";
export const CHANNELS = ["1110000000000000001", "1110000000000000002", "1110000000000000003"];
const msg = (n: number) => `${1190000000000000000n + BigInt(n)}`;
const LONG_NAME = `${"very-long-channel-name-".repeat(4)}end`;

const trade = (n: number, extra: Record<string, unknown> = {}) => ({
  strategy_id: `dc-${CHANNELS[1]}`, message_id: msg(n), symbol: "BTCUSDT", side: "LONG", phase: "open", reconciling: false, protected: true,
  filled: "0.05", remaining: "0.05", entry: "94200", stop_loss: "93200", moving_stop_to: null, opened_at_ms: ago(74), closed_at_ms: null,
  realized_pnl: null, issue: null, take_profits: ["95400", "97000"], leverage: 5, mark_price: "94860", unrealized_pnl: "33", ...extra,
});
const eth = { symbol: "ETHUSDT", side: "SHORT", filled: "0.95", remaining: "0.95", entry: "3420", stop_loss: "3490", take_profits: ["3360", "3290"], mark_price: "3398", unrealized_pnl: "20.9", opened_at_ms: ago(29) };
const liveBtc = { filled: "0.002", remaining: "0.002", unrealized_pnl: "1.32" };

const strategy = (channel: number, extra: Record<string, unknown> = {}) =>
  ({ id: `dc-${CHANNELS[channel]}`, enabled: true, expires_at_ms: ahead(30), disabled_reason: null, ...extra });

const env = (extra: Record<string, unknown> = {}) => ({
  available: true, credentials: true, halted: false, flatten_pending: false, halt_persisted: true, reconciled: true, strategies: [], trades: [], account: null, ...extra,
});
const simAccount = { equity: "10184.2", pnl_24h: "53.9", pnl_7d: "184.2", daily_used_pct: "2", daily_limit_pct: "3", weekly_used_pct: "0.4", weekly_limit_pct: "8", max_open_trades: 3 };
const liveAccount = { equity: "2006.4", pnl_24h: "1.32", pnl_7d: "6.4", daily_used_pct: "0.25", daily_limit_pct: "1", weekly_used_pct: "0", weekly_limit_pct: "2", max_open_trades: 1 };

const demoSim = () => env({ strategies: [strategy(0), strategy(1)], trades: [trade(3), trade(5, eth)], account: simAccount });
const demoLive = () => env({ strategies: [strategy(1, { expires_at_ms: ahead(14) })], trades: [trade(3, liveBtc)], account: liveAccount });

function worstTrades() {
  return [
    trade(3, { protected: false, issue: "stop_missing", phase: "closing", filled: "0.000000000123", take_profits: null, mark_price: null, unrealized_pnl: null, leverage: null }),
    trade(5, { ...eth, issue: "foreign_quantity", unrealized_pnl: "-1234567.891", reconciling: true }),
    trade(6, { symbol: "1000000PEPEVERYLONGNAMEUSDT", protected: false, entry: "0.0000000123", stop_loss: "0.0000000101", take_profits: ["0.0000000124"], issue: "a_code_from_a_newer_broker" }),
    ...Array.from({ length: 9 }, (_, i) => trade(20 + i, { filled: "0", remaining: "0", take_profits: ["95400"], unrealized_pnl: null, mark_price: "90000" })),
  ];
}

export function statusFixture(set: FixtureSet) {
  const base = { enabled: true, as_of_ms: ago(set === "stale" ? 47 : 0.1), live_enabled: true, issues: [] as string[], reader: { state: "connected", issues: [] as string[] } };
  switch (set) {
    case "disabled": return { enabled: false };
    case "empty": return { ...base, live_enabled: false, reader: { state: "idle", issues: [] }, simulation: env(), production: env({ available: false, credentials: false, halted: true }) };
    case "halted": return {
      ...base,
      simulation: { ...demoSim(), halted: true },
      production: { ...demoLive(), halted: true, flatten_pending: true },
    };
    case "live-off": return { ...base, live_enabled: false, simulation: demoSim(), production: env({ available: false, credentials: false, halted: true }) };
    case "worst": return {
      ...base, live_enabled: false,
      issues: ["state_reset", "halt_not_persisted", "trade_needs_attention", "production_mandates_while_live_disabled", "a_code_from_a_newer_broker"],
      reader: { state: "stopped", issues: ["session_refused"] },
      simulation: env({
        halted: true, halt_persisted: false, reconciled: false, trades: worstTrades(),
        strategies: [strategy(0, { enabled: false, disabled_reason: "stop_failed" }), strategy(1, { expires_at_ms: ago(5) })],
        account: { equity: "-99999999999.123456", pnl_24h: "-1234567.891", pnl_7d: null, daily_used_pct: "412.55", daily_limit_pct: "3", weekly_used_pct: null, weekly_limit_pct: "8", max_open_trades: 3 },
      }),
      production: env({ trades: [trade(3, { ...liveBtc, protected: false, issue: "close_failed", unrealized_pnl: "-88.4" })], strategies: [strategy(1)] }),
    };
    default: return { ...base, simulation: demoSim(), production: demoLive() };
  }
}

const channel = (i: number, name: string, extra: Record<string, unknown> = {}) =>
  ({ id: CHANNELS[i], guild_id: GUILD, guild_name: "Example Traders", name, active_version: 1, latest_version: 1, approval_valid: true, ...extra });

const unavailable = () => { throw { name: "ApiError", status: 404 }; };

export function channelRows(set: DataSet) {
  if (set === "empty") return [];
  if (set === "worst") {
    return [
      channel(0, LONG_NAME, { approval_valid: false }),
      channel(1, "<img src=x onerror=alert(1)> [click](javascript:alert(1)) \u202Egpj.exe", { guild_name: null, latest_version: 4096 }),
      channel(2, "", { active_version: null, latest_version: null }),
    ];
  }
  return [
    channel(0, "test-signals", { guild_name: "My test server" }),
    channel(1, "crypto-calls", { active_version: 2, latest_version: 3 }),
    channel(2, "metals-desk", { active_version: null }),
  ];
}
export const channelsFixture = (set: FixtureSet) => (set === "disabled" ? unavailable() : { channels: channelRows(set) });

const dispatch = (environment: CopierEnv, postedMin: number, result: string, reason: string | null = null) =>
  ({ environment, result, reason, sent_at_ms: ago(postedMin) + 300, replied_at_ms: result === "pending" ? null : ago(postedMin) + 1400 });
const signal = (n: number, min: number, outcome: unknown, extra: Record<string, unknown> = {}) => ({
  message_id: msg(n), channel_id: CHANNELS[1], author_id: "1120000000000000001", posted_at_ms: ago(min), edited_at_ms: null, backfilled: false,
  outcome, reason: null, target_message_id: null, dispatches: [], ...extra,
});
const entry = (instrument: string, side: string, price: unknown, sl: string, tps: string[]) => ({ entry: { instrument, side, entry: price, sl, tps } });

function demoSignals() {
  return [
    signal(5, 29, entry("ETHUSD", "sell", { limit: "3420" }, "3490", ["3360", "3290"]),
      { dispatches: [dispatch("simulation", 29, "accepted"), dispatch("production", 29, "rejected", "open_positions_limit")] }),
    signal(4, 56, { followup: { reply_to: msg(3), actions: ["move_sl_to_entry", { close_partial: "25" }] } },
      { target_message_id: msg(3), dispatches: [dispatch("simulation", 56, "applied"), dispatch("production", 56, "applied")] }),
    signal(2, 65, { skipped: "no_match" }),
    signal(3, 74, entry("BTCUSD", "buy", { limit: "94200" }, "93200", ["95400", "97000"]),
      { dispatches: [dispatch("simulation", 74, "accepted"), dispatch("production", 74, "accepted")] }),
    signal(1, 221, { skipped: "image_only" }, { channel_id: CHANNELS[2] }),
  ];
}

export function signalsFixture(set: FixtureSet) {
  if (set === "disabled") return unavailable();
  if (set === "empty") return { signals: [] };
  if (set !== "worst") return { signals: demoSignals() };
  return {
    signals: [
      signal(40, 1, entry("1000000PEPEVERYLONGNAMEUSD", "buy", { range: { low: "0.0000000101", high: "0.0000000123" } }, "0.0000000099", ["1", "2", "3", "4", "5"]),
        { dispatches: [dispatch("simulation", 1, "failed", "exchange_unavailable"), dispatch("production", 1, "pending")] }),
      signal(41, 2, entry("BTCUSD", "buy", "market", "93200", []), { backfilled: true, reason: "backfilled" }),
      signal(42, 3, { followup: { reply_to: null, actions: ["trim_some", { update_sl: "94200.5" }, "a_newer_action"] } },
        { reason: "last_message_not_a_signal", edited_at_ms: ago(2), channel_id: "1119999999999999999" }),
      signal(43, 4, { skipped: "a_newer_reason" }, { dispatches: [dispatch("production", 4, "a_newer_result", "another_newer_reason")] }),
      ...Array.from({ length: 46 }, (_, i) => signal(50 + i, 5 + i * 90, { skipped: i % 2 ? "ambiguous" : "invalid_number" })),
    ],
  };
}

export function tradeFixture(set: FixtureSet, environment: CopierEnv, message: string) {
  if (set === "disabled") return unavailable();
  const status = statusFixture(set) as { as_of_ms: number } & { [E in CopierEnv]?: { reconciled: boolean; trades: ReturnType<typeof trade>[] } };
  const found = status[environment]?.trades.find((t) => t.message_id === message);
  if (!found) return unavailable();
  const signals = signalsFixture(set).signals;
  return {
    as_of_ms: status.as_of_ms, reconciled: status[environment]?.reconciled, environment, trade: found, channel: channelRows(set)[1] ?? null, signal: signals.find((s) => s.message_id === message) ?? null,
    followups: signals.filter((s) => s.target_message_id === message),
  };
}

export function haltFixture(set: DataSet, flatten: boolean) {
  if (set === "offline") throw { name: "NetworkError" };
  if (set === "worst") throw { name: "ApiError", status: 503 };
  const state = { halted: true, flatten_pending: flatten, persisted: true };
  return { simulation: state, production: state };
}
