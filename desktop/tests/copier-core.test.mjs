// What Core really sends, copied from its own tests at PersonalJarvis 7f5b4d98:
//   J  jarvis-api/tests/copier/broker.rs and mod.rs, as routes/copier/trading.rs
//      passes it on
//   W  crates/copier-broker/tests/wire.rs, which pins every shape and code; its
//      strategy "alpha" is "dc-11" here
// `entries_resting` is from PersonalJarvis PR #414 at 13bdff5; what it means
// with `order_unresolved`, and a halt not saved yet, from #417 at b91592e1.
// Stops are from #416 at 43709511: tests/copier/mod.rs and copier/store.rs.
// When Core changes one of these, copy it again: a guard that no longer fits
// must fail here and not on the owner's screen.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  UNAVAILABLE_TEXT, copierFailure, copierMissing, disabledText, envState, haltKeepText, issueText, limitUse, limitsState, partFailureText, readChannels, readStatus, readerIssueText, readerState, reasonText,
  channelAccounts, channelEntriesText, entryOrderText, openTrades, sendHalt, statusFailureText, unknownStrategyText, unfinishedStops, unsavedHaltText, approvalWaitsText, entriesAfterStop, haltKeepFacts, tradeIssueText, tradePnl,
} from "../src/copier.ts";
import { stopCopying, stopUnclear, stopUnconfirmed, draftError, readChannelDetail, readGuildChannels, readGuilds, readHistory, readMandate, readReplay, readSymbols, setupError } from "../src/copierSetup.ts";
import { createSigns } from "../src/copierSign.ts";
import { LIMIT_READS_PER_MINUTE, createSignedLimits } from "../src/copierLimits.ts";
import { humanizeCode } from "../src/memeStrategies.ts";

const SHA = "ab".repeat(32);
// J: environment()
const trade = (id) => ({
  strategy_id: "dc-11", message_id: String(id), symbol: "XAUTUSDT", side: "LONG", phase: "open", reconciling: false, entries_resting: false, protected: true,
  filled: "1", remaining: "1", entry: "2450", stop_loss: "2400", moving_stop_to: null, take_profits: ["2500"], leverage: 5,
  opened_at_ms: 1, closed_at_ms: null, realized_pnl: null, issue: null, stop_confirmed_at_ms: 4, read_at_ms: 4,
});
const environment = (production) => ({
  available: true, credentials: true, halted: production, flatten_pending: false, halt_persisted: true, halt_sha256: SHA, reconciled: true,
  strategies: [{ id: "dc-11", enabled: true, expires_at_ms: 9, disabled_reason: null }],
  trades: Array.from({ length: production ? 100 : 1 }, (_, i) => trade(i + 1)),
  account: {
    equity: production ? "1000" : null, pnl_24h: "-10", pnl_7d: "0", daily_used_pct: production ? "1.50" : null, weekly_used_pct: production ? "2.00" : null,
    daily_limit_pct: null, weekly_limit_pct: null, max_open_trades: null, as_of_ms: production ? 5 : null,
  },
});
const STATUS = {
  enabled: true, as_of_ms: 5, live_enabled: true, issues: ["ingest_off", "ledger_reset", "trades_not_all_listed"], reader: null,
  simulation: environment(false), production: environment(true),
};
const NO_BROKER = { enabled: true, as_of_ms: 5, live_enabled: false, issues: ["ingest_off", "broker_unavailable"], reader: null, simulation: null, production: null };
// W: MANDATE, OPEN_TRADE, CLOSED_TRADE
const MANDATE = JSON.parse('{"environment":"simulation","expires_at_ms":1800000000000,"instruments":["BTCUSDT"],"risk_per_trade_pct":"0.5","daily_loss_pct":"3","weekly_loss_pct":"8","max_open_positions":3,"max_trades_per_day":10,"max_leverage":5,"sl_min_distance_pct":"0.2","sl_max_distance_pct":"10","tp_max_distance_pct":"50","max_signal_age_ms":60000,"max_entry_deviation_bps":50,"slippage_bps":30,"stop_slippage_bps":100,"maintenance_margin_pct":"2.5","cooldown_after_losses":3,"cooldown_ms":14400000,"strategy":{"entry_mode":"split","tp1_moves_sl_to_entry":true,"tp_allocation_pct":["50","50"],"trim_some":"move_sl_to_entry"}}');
const OPEN_TRADE = JSON.parse('{"strategy_id":"dc-11","message_id":"1200","symbol":"BTCUSDT","side":"LONG","phase":"open","reconciling":false,"entries_resting":true,"protected":true,"filled":"0.02","remaining":"0.01","entry":"50000.5","stop_loss":"49000","moving_stop_to":"50000.5","take_profits":["51000","52000"],"leverage":5,"opened_at_ms":1800000000000,"closed_at_ms":null,"realized_pnl":null,"issue":null}');
const CLOSED_TRADE = JSON.parse('{"strategy_id":"dc-11","message_id":"1100-e5","symbol":"BTCUSDT","side":"SHORT","phase":"closed","reconciling":false,"entries_resting":false,"protected":false,"filled":"0.02","remaining":"0","entry":"50000","stop_loss":"51000","moving_stop_to":null,"take_profits":[],"leverage":null,"opened_at_ms":1,"closed_at_ms":2,"realized_pnl":"-1.5","issue":"pnl_estimated"}');

test("Core's status passes, without prices, results or limits it does not send", () => {
  const s = readStatus(STATUS);
  assert.equal(s?.production.trades.length, 100);
  assert.equal(s.production.trades[0].mark_price, null);
  assert.equal(tradePnl(s.production.trades[0]), null);
  assert.equal(s.production.account.daily_limit_pct, null);
  assert.equal(s.simulation.account.equity, null);
  assert.equal(readerState(s.reader, s.issues).label, "Discord reader off");
  // The id of a message that was edited before it was copied.
  const read = readStatus({ ...STATUS, simulation: { ...STATUS.simulation, trades: [OPEN_TRADE, CLOSED_TRADE] } });
  assert.deepEqual(read?.simulation.trades.map((t) => t.message_id), ["1200", "1100"]);
  const wrong = (message_id) => readStatus({ ...STATUS, simulation: { ...STATUS.simulation, trades: [{ ...OPEN_TRADE, message_id }] } });
  for (const id of ["1200-e", "1200-x", "../1", "-d"]) assert.equal(wrong(id), null, id);
});

test("without an answer from the broker nothing reads as off, closed or unsigned", () => {
  const s = readStatus(NO_BROKER);
  assert.ok(s?.enabled);
  for (const env of ["simulation", "production"]) assert.equal(envState(env, s, 5, null).label, "Unknown");
  assert.match(haltKeepText("production", s, 5), /not known right now/);
  assert.match(channelAccounts("11", s, 5), /unknown/);
  assert.match(channelAccounts("11", readStatus(STATUS), 5), /^Signed for simulation and live/);
});

test("every code Core can send has its own text", () => {
  const own = (text, codes) => { for (const c of codes.split(" ")) assert.notEqual(text(c), humanizeCode(c), c); };
  // routes/copier/trading.rs, then W: Issue
  own(issueText, "broker_unavailable broker_timeout broker_busy ingest_off ingest_unavailable trades_not_all_listed stops_unknown");
  own(issueText, "credentials_missing credentials_refused trusted_keys_missing signer_not_trusted ledger_too_new ledger_newer_fields state_reset halt_not_persisted production_mandates_while_live_disabled ledger_reset ledger_not_persisted strategy_auto_disabled trade_needs_attention");
  own(readerIssueText, "channel_list_not_applied channel_list_unknown no_credentials session_refused state_reset subscription_refused");
  own((state) => readerState({ state, issues: [] }).label, "no_credentials idle connecting connected backing_off stopped");
  own(disabledText, "weekly_limit stop_failed order_unresolved close_failed signer_not_trusted");
  own(tradeIssueText, "entry_rejected order_unresolved take_profit_missing foreign_quantity stop_missing stop_move_failed partial_close_failed close_failed pnl_estimated appeared_after_release");
  own(reasonText, "invalid_mandate halted expired environment_mismatch weekly_limit invalid_state instrument_not_allowed symbol_rules_missing invalid_market sl_missing sl_wrong_side sl_distance tp_distance signal_too_old signal_from_future too_many_take_profits invalid_levels entry_deviation entry_beyond_tp leverage size_below_min liquidation_before_sl open_positions_limit instrument_already_open daily_budget trades_per_day cooldown weekly_budget risk_increasing stop_beyond_market invalid_followup");
  own(reasonText, "not_allowed_for_link no_position foreign_quantity too_many_followups closing_all entry_cancelled credentials_missing credentials_refused ledger_too_new trusted_keys_missing clock_skew position_mode");
});

test("mandates, contracts, channels and history as Core sends them", () => {
  assert.deepEqual(readMandate({ mandate: null, mandate_sha256: SHA }, "simulation"), { signed: null, sha256: SHA });
  const { signed } = readMandate({ mandate: MANDATE, mandate_sha256: SHA }, "simulation");
  assert.equal(signed.form.limits.daily_loss_pct, "3");
  assert.deepEqual(readSymbols({ symbols: [] }), []);
  assert.deepEqual(readSymbols({ symbols: ["XAUTUSDT"] }), ["XAUTUSDT"]);
  // J: mod.rs
  assert.ok(readGuilds({ guilds: [{ id: "1", name: "Server" }] }));
  assert.ok(readGuildChannels({ channels: [{ id: "11", name: "signals" }] }));
  assert.deepEqual(readChannels({ channels: [] }), []);
  const config = {
    template: {
      version: 1, authors: ["31"], instruments: { XAUUSD: ["gold"] },
      entry_patterns: ["(?P<side>buy|sell) (?P<instrument>gold) sl (?P<sl>[0-9.]+) tp (?P<tp1>[0-9.]+)"],
      side_words: { buy: ["buy"], sell: ["sell"] }, followups: [{ actions: ["move_sl_to_entry"], pattern: "sl to entry" }], decimal_separator: ".",
    },
    symbols: { simulation: { XAUUSD: "XAUTUSDT" }, production: {} },
  };
  const row = (version, diff) => ({ version, author: "owner", created_at_ms: 1_700_000_000_000, config_sha256: SHA, config, diff });
  const channel = { id: "11", guild_id: "1", guild_name: null, name: "signals", active_version: 1, latest_version: 2, approval_valid: true };
  assert.ok(readChannelDetail({ channel, versions: [row(2, [{ field: "symbols.simulation.XAUUSD", from: "XAUTUSDT", to: "XAUUSDT" }]), row(1, [])] }, "11"));
  assert.ok(readChannelDetail({ channel: { ...channel, active_version: null, approval_valid: false }, versions: [row(1, null)] }, "11"));
  const message = (message_id, content) => ({ message_id, author_id: "31", author_name: null, content, created_at_ms: 1_700_000_000_000, edited_at_ms: null, has_attachments: false, forwarded: false });
  assert.ok(readHistory({ messages: [message("22", "sl to entry"), message("21", "x")], complete: true }));
  assert.ok(readReplay({ complete: true, messages: [
    { ...message("22", "sl to entry"), outcome: { followup: { reply_to: null, actions: ["move_sl_to_entry"] } }, target_message_id: "21" },
    { ...message("21", "x"), outcome: { entry: { instrument: "XAUUSD", side: "buy", entry: "market", sl: "2400", tps: ["2500"] } }, target_message_id: null },
  ] }));
});

test("a halt is read from Core's own answer, and a timeout is not a halt", async () => {
  const state = { halted: true, flatten_pending: true, persisted: true };
  assert.equal((await sendHalt("all", true, async () => ({ simulation: state, production: state }))).ok, true);
  for (const status of [501, 503, 504]) {
    const r = await sendHalt("production", false, async () => { throw { name: "ApiError", status, body: { error: "x" } }; });
    assert.equal(r.ok, false);
    assert.match(r.message, /not confirmed/);
  }
});

test("a mandate only counts as on when a recent status says so about these limits", () => {
  const now = 1_790_000_000_000;
  const { signed } = readMandate({ mandate: MANDATE, mandate_sha256: SHA }, "simulation");
  const ACTIVE = { active_version: 2, approval_valid: true, contracts: ["BTCUSDT", "XAUTUSDT"] };
  const kind = (change = {}, top = {}, limits = signed, env = "simulation", channel = ACTIVE, afterStop = true) => {
    const row = { id: "dc-11", enabled: true, expires_at_ms: MANDATE.expires_at_ms, disabled_reason: null, ...change };
    const side = { ...environment(false), strategies: [row] };
    return limitsState(env, "11", limits, readStatus({ ...STATUS, as_of_ms: now, stops: [], simulation: side, production: side, ...top }), now, channel, afterStop);
  };
  assert.equal(kind().kind, "on");
  assert.equal(kind().trades, "BTCUSDT, as signed.");
  const off = kind({ enabled: false, disabled_reason: "weekly_limit" });
  assert.equal(off.kind, "off");
  assert.match(off.text, /switched off: weekly loss limit reached\. No new trades until you sign again/);
  for (const s of [
    kind({}, { as_of_ms: now - 3_600_000 }), kind({}, { simulation: null }), kind({ id: "dc-12" }),
    kind({ expires_at_ms: MANDATE.expires_at_ms - 1 }), // from before the last signature
    limitsState("simulation", "11", signed, null, now, ACTIVE, true),
  ]) {
    assert.equal(s.kind, "unknown");
    assert.match(s.trades, /^unknown/);
  }
  assert.equal(kind({}, {}, { ...signed, expires_at_ms: now }).kind, "expired");
  assert.equal(kind({}, {}, null).kind, "none");
  assert.match(kind({}, { simulation: { ...environment(true), strategies: [{ id: "dc-11", enabled: true, expires_at_ms: MANDATE.expires_at_ms, disabled_reason: null }] } }).trades, /^nothing while this account is halted/);
  assert.match(kind({}, { live_enabled: false, live_orders_supported: true }, signed, "production").trades, /^nothing while live trading is off/);

  // The channel comes before the broker, and the signature before both.
  const off2 = { enabled: false, disabled_reason: "weekly_limit" };
  const trades = (channel, change = {}, top = {}, limits = signed) => kind(change, top, limits, "simulation", channel).trades;
  assert.equal(trades(null, off2), "unknown. Refresh to check.");
  assert.equal(trades("stop-unconfirmed", off2), "unknown. The last stop was not confirmed; stop again.");
  assert.equal(trades({ ...ACTIVE, active_version: null, approval_valid: false }, off2), "nothing, this channel has no approved template.");
  assert.equal(trades({ ...ACTIVE, approval_valid: false }, off2), "nothing, the approval is no longer valid.");
  assert.equal(trades({ ...ACTIVE, contracts: null }, off2), "nothing, it is switched off.");
  assert.match(trades({ ...ACTIVE, contracts: null }), /^unknown\. Core did not list/);
  assert.equal(trades({ ...ACTIVE, contracts: ["XAUTUSDT"] }), "nothing, the active template has no contract that is signed.");
  assert.equal(trades(ACTIVE, {}, {}, { ...signed, instruments: ["ETHUSDT", "BTCUSDT"] }), "BTCUSDT, as signed.");
  assert.equal(trades(null, {}, {}, null), "nothing, there is no signature.");
  assert.equal(trades(null, {}, {}, { ...signed, expires_at_ms: now }), "nothing, the signature expired.");
  assert.match(kind({}, {}, signed, "simulation", { ...ACTIVE, active_version: null }).text, /^Signed, valid until/);
  // A stop decides nothing, but what was sent before it may still open.
  const listed = [{ channel_id: "11", simulation: null, production: null }];
  for (const stops of [listed, null, undefined]) {
    assert.equal(trades(ACTIVE, {}, { stops }), "BTCUSDT, as signed. An entry that was already sent may still open a trade.");
    assert.match(trades({ ...ACTIVE, active_version: null }, {}, { stops }), /^nothing, .* may still open a trade\.$/);
  }
  assert.match(kind({}, {}, signed, "simulation", ACTIVE, false).trades, /may still open a trade\.$/, "a report from before the stop");
  assert.equal(trades(ACTIVE, {}, { stops: [{ ...listed[0], channel_id: "12" }] }), "BTCUSDT, as signed.");
});

test("an account only trades with a channel that is signed and active", () => {
  const s = readStatus({ ...STATUS, stops: [] });
  const channel = { id: "11", guild_id: "1", guild_name: null, name: "signals", active_version: 1, latest_version: 1, approval_valid: true };
  const label = (...channels) => envState("simulation", s, 5, channels).label;
  assert.equal(label(channel), "Trading");
  for (const channels of [[], [{ ...channel, id: "12" }], [{ ...channel, active_version: null }], [{ ...channel, approval_valid: false }]]) assert.equal(label(...channels), "No active channel");
  assert.equal(label({ ...channel, active_version: null }, { ...channel, id: "12" }), "No active channel", "the active one has no limits");
  assert.equal(envState("simulation", s, 5, null).label, "Signed", "the channels are not known");
});

test("used loss is a share of the equity, with the signed limits beside it", () => {
  assert.deepEqual(limitUse("1.50", null), { text: "1.5% of equity", pct: null, over: false });
  assert.deepEqual(limitUse("1.50", ["3"]), { text: "1.5% of equity, limit 3%", pct: 50, over: false });
  assert.deepEqual(limitUse("3.00", ["10", "3"]), { text: "3% of equity, limits 3% to 10%", pct: 100, over: true });
  assert.equal(limitUse(null, ["3"]).text, "unknown");
});

test("a route Core does not have yet is not an error, and never hides Halt", () => {
  const missing = { name: "ApiError", status: 404, body: null };
  assert.equal(partFailureText("Messages", copierFailure(missing)), "Messages: not available yet on this Home Node.");
  assert.equal(draftError(missing, "Start from an example."), "Not saved. Start from an example.");
  assert.match(draftError({ ...missing, status: 503 }, "x"), /^It is unknown/);
  for (const status of [429, 503, 504]) assert.equal(copierFailure({ name: "ApiError", status }), "unavailable");
  assert.match(setupError({ name: "ApiError", status: 422, body: { error: "the signal ingest has no usable Discord token" } }), /no usable Discord token/);
  // Halt depends on the whole copier being absent, not on one list or the broker.
  const page = readFileSync(new URL("../src/views/TradingCopier.vue", import.meta.url), "utf8");
  const off = { kind: "failed", failure: copierFailure({ name: "ApiError", status: 501 }) };
  for (const channels of [{ kind: "loading" }, { kind: "ok", data: [] }, { kind: "failed", failure: "unreachable" }]) assert.equal(copierMissing(off, channels), false, channels.kind);
  assert.equal(copierMissing({ kind: "loading" }, off), false);
  assert.equal(copierMissing(off, off), true);
  assert.match(UNAVAILABLE_TEXT, /Trades copied earlier may still be open\. Check WEEX\.$/);
  assert.match(page, /<p class="t-sm">\{\{ UNAVAILABLE_TEXT \}\}<\/p>/);
  assert.match(page, /const missing = computed\(\(\) => copierMissing\(status\.state\.value, channels\.state\.value\)\);/);
  assert.match(page, /<button v-if="!missing"[^>]*>Halt everything</);
});

const withTrades = (...trades) => readStatus({ ...STATUS, stops: [], simulation: { ...STATUS.simulation, trades }, production: { ...STATUS.production, trades: [] } });

test("a strategy that is no channel stays visible, with its trades", () => {
  const s = readStatus({ ...STATUS, simulation: { ...STATUS.simulation, strategies: [{ id: "alpha", enabled: true, expires_at_ms: 9, disabled_reason: null }], trades: [{ ...OPEN_TRADE, strategy_id: "alpha", message_id: "m-1", protected: false }] } });
  const [t] = openTrades(s?.simulation);
  assert.deepEqual([t.channel_id, t.strategy, t.message_id], [null, "alpha", "m-1"]);
  assert.match(haltKeepText("simulation", s, 5), /^1 open position has no confirmed stop/);
  assert.equal(envState("simulation", s, 5, []).label, "Trading");
  assert.match(unknownStrategyText(s.simulation.strategies[0], 5), /^Unknown channel \(alpha\): its limits are valid until .*Halt stops/);
  assert.match(unknownStrategyText(s.simulation.strategies[0], 9), /expired/);
  const off = (disabled_reason) => unknownStrategyText({ ...s.simulation.strategies[0], enabled: false, disabled_reason }, 5);
  assert.match(off("stop_failed"), /: switched off by the broker, a stop could not be confirmed\./);
  assert.match(off(null), /: switched off\./);
});

test("an entry order that may still fill is said, and a missing field is unknown", () => {
  const missing = { ...OPEN_TRADE };
  delete missing.entries_resting;
  const text = (...trades) => channelEntriesText("11", withTrades(...trades), 5);
  const done = { ...OPEN_TRADE, entries_resting: false };
  assert.match(text(OPEN_TRADE, { ...OPEN_TRADE, strategy_id: "dc-12" }), /^Simulation \(play money\): 1 trade has an entry order that may still fill\.$/);
  assert.match(text(done, CLOSED_TRADE), /^The last report shows no entry order/);
  assert.match(text(done, missing), /^It is not known/);
  assert.match(text(OPEN_TRADE, missing), /1 trade has .* whether another entry order/);
  assert.match(channelEntriesText("11", withTrades(done), 3_600_000), /^It is not known/, "an old report");
  assert.match(channelEntriesText("11", null, 5), /^It is not known/);
  assert.match(channelEntriesText("11", readStatus(NO_BROKER), 5), /^It is not known/);
  const shown = (t) => entryOrderText(withTrades(t).simulation.trades[0]);
  assert.deepEqual([shown(OPEN_TRADE), shown(done), shown(CLOSED_TRADE)], ["An entry order may still fill.", null, null]);
  assert.match(shown(missing), /^Unknown/);
  assert.match(haltKeepText("simulation", withTrades(OPEN_TRADE), 5), /1 trade has an entry order that may still fill until/);
  assert.match(haltKeepText("simulation", withTrades(missing), 5), /not known whether an entry order/);
});

const LOST = { ...OPEN_TRADE, entries_resting: false, issue: "order_unresolved" };
for (const [name, trade] of [
  ["unfilled", { ...LOST, filled: "0", remaining: "0", protected: false }],
  ["filled", LOST],
  ["closed", { ...CLOSED_TRADE, issue: "order_unresolved" }],
]) {
  test(`an order with an unknown result is not certain: ${name} trade`, () => {
    const s = withTrades(trade);
    assert.equal(channelEntriesText("11", s, 5), "Simulation (play money): 1 trade has an order whose result stayed unknown. Check WEEX.");
    assert.match(channelEntriesText("12", s, 5), /^The last report shows no entry order/, "another channel");
    for (const scope of ["simulation", "all"]) assert.match(haltKeepText(scope, s, 5), /1 trade has an order whose result stayed unknown\. Check WEEX\.$/);
    assert.doesNotMatch(haltKeepText("production", s, 5), /stayed unknown/);
  });
}

test("an order with an unknown result is also said where live is off", () => {
  const s = readStatus({ ...STATUS, stops: [], live_enabled: false, production: { ...STATUS.production, trades: [{ ...CLOSED_TRADE, issue: "order_unresolved" }] } });
  const card = envState("production", s, 5, null);
  assert.equal(card.tone, "neg");
  assert.equal(card.detail, "Live trading is switched off at the Home Node. 1 trade has an order whose result stayed unknown. Check WEEX.");
  assert.equal(envState("production", { ...s, production: { ...s.production, trades: [] } }, 5, null).detail, "Live trading is switched off at the Home Node. No real money is used.");
  const on = { ...s, live_enabled: true, production: { ...s.production, halted: false, strategies: [] } };
  assert.match(envState("production", on, 5, null).detail, /stayed unknown\. Check WEEX\.$/, "also with live on");
  const halted = envState("production", { ...on, production: { ...on.production, halted: true } }, 5, null).detail;
  assert.equal(halted.split("stayed unknown").length, 2, "said once");
  assert.match(haltKeepText("production", s, 5), /^1 trade has an order whose result stayed unknown/);
});

test("a channel switched off over an order is not certain when its trade names another issue", () => {
  const strategies = [{ id: "dc-11", enabled: false, expires_at_ms: 9, disabled_reason: "order_unresolved" }];
  const s = (...trades) => readStatus({ ...STATUS, stops: [], simulation: { ...STATUS.simulation, strategies, trades }, production: { ...STATUS.production, trades: [] } });
  for (const trades of [[], [CLOSED_TRADE], [{ ...OPEN_TRADE, entries_resting: false, issue: "stop_missing" }]]) {
    assert.match(channelEntriesText("11", s(...trades), 5), /^Simulation \(play money\): this channel was switched off because .* may still fill\. Check WEEX\.$/);
    assert.match(haltKeepText("simulation", s(...trades), 5), /A channel was switched off because .* may still fill/);
  }
  assert.match(channelEntriesText("12", s(), 5), /^The last report shows no entry order/, "another channel");
  assert.doesNotMatch(channelEntriesText("11", s(LOST), 5), /switched off/, "the trade says it already");
  assert.match(haltKeepText("simulation", s({ ...LOST, strategy_id: "dc-12" }), 5), /1 trade has .* stayed unknown.* A channel was switched off/, "another channel's trade does not hide it");
});

test("an unresolved order is never said to be gone or not found", () => {
  const unresolved = (entries_resting) => tradeIssueText("order_unresolved", entries_resting);
  for (const given of [false, null]) assert.equal(unresolved(given), "An order's result stayed unknown. Check WEEX.");
  assert.match(unresolved(true), /^The broker could not confirm that an entry order is gone/);
  assert.equal(channelEntriesText("11", withTrades({ ...LOST, entries_resting: true }), 5), "Simulation (play money): 1 trade has an entry order that may still fill.");
  const missing = { ...LOST };
  delete missing.entries_resting;
  assert.match(channelEntriesText("11", withTrades(missing), 5), /^It is not known/);
});

test("a halt that is not saved yet is said per account, by name", () => {
  const e = { ...readStatus(STATUS).simulation, halt_persisted: false };
  assert.match(unsavedHaltText("simulation", e), /has not saved the halt for the simulation yet\. A restart may undo it/);
  assert.match(unsavedHaltText("production", e), /for live \(real money\) yet/);
  assert.equal(unsavedHaltText("production", { ...e, halt_persisted: true }), null);
  assert.equal(unsavedHaltText("production", null), null);
});

// From a_stop_is_done_only_when_the_broker_says_so and the stop over HTTP.
const stopState = (entries_in_flight, resting_entries_cancelled, order_unresolved) => ({ entries_in_flight, resting_entries_cancelled, order_unresolved });
const DONE = stopState(0, true, false), IN_FLIGHT = stopState(1, false, false), RESTS = stopState(0, false, false), GIVEN_UP = stopState(0, true, true);
const withStops = (...stops) => readStatus({ ...STATUS, stops });
const stop = (simulation, production = DONE, channel_id = "11") => ({ channel_id, simulation, production });

test("a stop says per account only what Core confirmed", async () => {
  const facts = (simulation, production = DONE) => stopCopying("11", async () => ({ status: "inactive", channel_id: "11", simulation, production }));
  const [sim, live] = await facts(IN_FLIGHT);
  assert.equal(sim, "Simulation (play money): stopped. 1 entry was sent without a known result and may still open a trade. Not confirmed yet that every waiting order is removed, so one may still fill.");
  assert.equal(live, "Live (real money): stopped, and Core knows of no entry order that is left.");
  assert.match((await facts(RESTS))[0], /: stopped\. Not confirmed yet/);
  assert.match((await facts(GIVEN_UP))[0], /: stopped\. An order's result stayed unknown\. Check WEEX\.$/);
  // Null, a Core without these fields, and a shape that does not fit.
  for (const x of [null, undefined, { ...DONE, entries_in_flight: "0" }]) assert.match((await facts(x))[0], /: could not confirm .* Check WEEX\.$/);
});

test("a 503 is not a stop, and not nothing either", async () => {
  const e = await stopCopying("11", async () => { throw { name: "ApiError", status: 503, body: { error: "x" } }; }).then(() => null, (text) => text);
  assert.match(e, /^The stop could not be confirmed\. Core may already refuse .* Stop again.*use Halt/);
  assert.doesNotMatch(e, /^Stopped|Not stopped|nothing/i);
});

test("an unfinished stop stays in view until Core no longer lists it", () => {
  const shown = (...stops) => unfinishedStops(withStops(...stops));
  assert.deepEqual(shown(), []);
  assert.deepEqual(shown(stop(DONE)), []);
  for (const x of [IN_FLIGHT, RESTS, GIVEN_UP, null]) {
    const [row, ...more] = shown(stop(x));
    assert.deepEqual([row.channel_id, row.facts.length, more.length], ["11", 1, 0], "only the account that is not finished");
    assert.match(row.facts[0], /^Simulation/);
  }
  assert.equal(channelEntriesText("11", readStatus({ ...STATUS, simulation: { ...STATUS.simulation, trades: [] }, production: { ...STATUS.production, trades: [] }, stops: [stop(IN_FLIGHT)] }), 5), "The last report shows that this stop is not finished.");
  // An older Core, and one that could not read them: unknown, not an error.
  for (const x of [STATUS, { ...STATUS, stops: null, issues: ["stops_unknown"] }]) {
    const s = readStatus(x);
    assert.equal(s?.stops, null);
    assert.deepEqual(unfinishedStops(s), []);
  }
  assert.equal(readStatus({ ...STATUS, stops: [{ channel_id: "../1" }] }), null);
  assert.match(envState("production", { ...withStops(stop(DONE, IN_FLIGHT)), live_enabled: false, production: { ...readStatus(STATUS).production, trades: [] } }, 5, null).detail, /at the Home Node\.$/, "not: no real money is used");
});

test("stops that Core did not report are never nothing left", () => {
  const quiet = { ...STATUS, live_enabled: false, simulation: { ...STATUS.simulation, trades: [] }, production: { ...STATUS.production, trades: [] } };
  const entries = (x) => channelEntriesText("11", readStatus(x), 5), live = (x) => envState("production", readStatus(x), 5, null).detail;
  assert.match(entries({ ...quiet, stops: [] }), /^The last report shows no entry order/);
  assert.match(live({ ...quiet, stops: [] }), /No real money is used\.$/);
  for (const x of [quiet, { ...quiet, stops: null }]) {
    assert.match(entries(x), /^It is not known right now/);
    assert.match(live(x), /at the Home Node\.$/);
  }
});

test("a report from before the stop does not say how it is now", () => {
  const s = withStops();
  const text = (askedAt, stoppedAt) => entriesAfterStop("11", s, 5, askedAt, stoppedAt);
  assert.equal(text(99, 100), null);
  assert.equal(text(100, null), null);
  assert.equal(text(100, 100), channelEntriesText("11", s, 5));
  assert.equal(entriesAfterStop("11", null, 5, 101, 100), null);
});

test("a stop without a clear answer leaves the channel unknown", async () => {
  const signs = createSigns(() => "a", () => 7);
  const after = async (answer) => { await signs.run("s", "Stop", "Done.", () => stopCopying("11", async () => { if (answer.name) throw answer; return answer; }), "1"); return stopUnconfirmed(signs.get("s")); };
  assert.equal(stopUnconfirmed(null), false);
  for (const a of [{ name: "ApiError", status: 503 }, { name: "NetworkError" }, {}]) assert.equal(await after(a), true);
  assert.equal(await after({ name: "ApiError", status: 429 }), false, "refused: nothing changed");
  assert.equal(await after({ status: "inactive", channel_id: "11" }), true, "the channel was read before the stop");
  assert.equal(signs.get("s").at, 7);
  signs.report("s", "null");
  assert.equal(stopUnconfirmed(signs.get("s")), false);
  void signs.run("s", "Stop", "Done.", () => new Promise(() => {}));
  assert.equal(stopUnconfirmed(signs.get("s")), true, "on its way");
});

test("a refused stop does not settle an earlier one without a clear answer", async () => {
  const signs = createSigns(() => "a");
  const attempt = async (answer) => {
    const earlier = stopUnclear(signs.get("s"));
    await signs.run("s", "Stop", "Done.", () => stopCopying("11", async () => { if (answer.name) throw answer; return answer; }, earlier), "1");
    return signs.get("s");
  };
  const http = (status) => ({ name: "ApiError", status });
  const lone = await attempt(http(401));
  assert.match(lone.note.text, /^Stop: Not stopped\. /);
  assert.equal(stopUnconfirmed(lone), false);
  await attempt(http(503));
  for (const status of [401, 429, 404]) {
    const r = await attempt(http(status));
    assert.match(r.note.text, /^Stop: This attempt was refused\. The earlier stop is still not confirmed\. /);
    assert.doesNotMatch(r.note.text, /Not stopped/);
    assert.equal(stopUnclear(r), true, String(status));
  }
  const done = await attempt({ status: "inactive", channel_id: "11" });
  assert.equal(stopUnclear(done), false);
  signs.report("s", "null");
  assert.equal(stopUnconfirmed(signs.get("s")), false);
  // Core had stored the stop it answered 503 to: the next one starts inactive.
  await signs.run("s", "Stop", "Done.", () => stopCopying("11", async () => ({ status: "inactive", channel_id: "11" }), true), null);
  signs.report("s", "null");
  assert.equal(stopUnconfirmed(signs.get("s")), false);
  assert.match((await attempt(http(401))).note.text, /^Stop: Not stopped\. /, "nothing is carried over from a confirmed stop");
});

test("an approval that Core refuses until the stop is finished says why", () => {
  const waits = (s, channel = "11", now = 5, active_version = null) => approvalWaitsText({ id: channel, active_version }, s, now);
  for (const x of [IN_FLIGHT, RESTS, null]) assert.match(waits(withStops(stop(x))), /last stop is not finished.*cancel them there/);
  // Given up does not hold up an approval in Core.
  for (const s of [withStops(stop(GIVEN_UP)), withStops(), readStatus(STATUS), null]) assert.equal(waits(s), null);
  assert.equal(waits(withStops(stop(RESTS)), "12"), null);
  assert.equal(waits(withStops(stop(RESTS)), "11", 3_600_000), null, "an old report does not block; Core decides");
  assert.equal(waits(withStops(stop(RESTS)), "11", 5, 2), null, "active again");
});

test("the halt question has one item per fact", () => {
  const facts = haltKeepFacts("simulation", withTrades(OPEN_TRADE, { ...CLOSED_TRADE, issue: "order_unresolved" }), 5);
  assert.equal(facts.length, 3);
  assert.deepEqual(haltKeepFacts("simulation", withTrades(), 5), ["No copied position is open now."]);
});

test("a limit that could not be read is tried again, within the budget", async () => {
  let clock = 0, fail = true;
  const asked = [];
  const limits = createSignedLimits(async (channel) => { asked.push(channel); if (fail) throw { name: "ApiError", status: 429 }; return { mandate: MANDATE, mandate_sha256: SHA }; }, () => "a", () => clock);
  const row = (n, expires_at_ms = MANDATE.expires_at_ms) => ({ strategy: `dc-${n}`, channel_id: String(n), enabled: true, expires_at_ms, disabled_reason: null });
  const of = (active) => limits.of("simulation", active, "daily_loss_pct");
  await limits.load("simulation", [row(11), row(12)]);
  assert.equal(of([row(11), row(12)]), null);
  fail = false;
  await limits.load("simulation", [row(11), row(12)]);
  assert.deepEqual(of([row(11), row(12)]), ["3", "3"]);
  await limits.load("simulation", [row(11), row(12)]);
  assert.equal(asked.length, 4, "what is known is not read again");
  // Six channels: none is read. Another end date is another signature.
  await limits.load("simulation", [1, 2, 3, 4, 5, 6].map((n) => row(n)));
  assert.equal(asked.length, 4);
  for (let i = 0; i < 40; i++) await limits.load("simulation", [row(11, 5)]);
  assert.equal(of([row(11, 5)]), null);
  assert.equal(asked.length, LIMIT_READS_PER_MINUTE);
  clock = 60_000;
  await limits.load("simulation", [row(13), { ...row(14), strategy: "alpha", channel_id: null }]);
  assert.equal(asked.length, LIMIT_READS_PER_MINUTE + 1);
  assert.equal(of([row(13), { ...row(14), strategy: "alpha", channel_id: null }]), null, "one unknown limit hides all");
});

test("the channel page says that the status is not from now", () => {
  assert.match(statusFailureText("unreachable", readStatus(STATUS), 5), /^Could not refresh the broker's status\. No answer.*switched on is from /);
  assert.match(statusFailureText("no-api", null, 5), /not available on this Home Node now\. .*is unknown\.$/);
});

test("the page does not say a channel is being copied while its last stop is unconfirmed", () => {
  const source = readFileSync(new URL("../src/components/copier/CopierStop.vue", import.meta.url), "utf8");
  assert.match(source, /v-if="channel\.stop_unconfirmed"[^\n]*\n\s+<p v-else-if="channel\.active_version !== null && !stopUnclear\(request\)"[^\n]*This channel is being copied\./);
});

// Core (copier/followups.rs, reader.rs and store::approve): follow-ups go out in
// simulation only, also for the open trades of a stopped channel. An approval
// is a gap, so after it only a reply still finds an older trade. An edit or a
// deletion of an entry is about its own trade: update_sl or cancel, no more.
// A stop move first cancels the waiting entries (copier-risk/src/manage.rs).
test("the pages say which follow-ups Core still carries out", () => {
  const read = (path) => readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");
  assert.match(read("copierSetup.ts"), /Follow-ups for these trades[^\n]+ and edits or deletions of their signals may still be carried out, in simulation only\./);
  assert.match(read("components/copier/CopierTemplate.vue"), /only replies can still change them, in simulation only\. A message without a reply[^\n]+no longer reaches them\. Editing or deleting their own signal still counts, also in simulation only\./);
  const settings = read("views/TradingCopierChannel.vue");
  assert.match(settings, /In simulation, an edited signal can only move the stop of an open trade to a lower risk, which also cancels its entry orders that still wait\. Deleting a signal, editing it into a cancellation or changing its stop before anything has filled only cancels those orders\. None of these closes a position\./);
  assert.doesNotMatch(settings, /An edited message or a follow-up can/);
});
