import assert from "node:assert/strict";
import test from "node:test";

import {
  COPY_ENABLED_TEXT, COPY_LIMITS, NO_THRESHOLDS, copyEnableFailureText, budgetText, canDisable, copyEnableNotes, sendCopyDisable, copyChangedBy, copyFigures, copySignalView, copyWalletHold, copyWalletStatus, holdText, isAddress,
  readCopySignals, readCopyWallet, readCopyWallets, signedBpsPct, thresholdsText,
} from "../src/memeCopy.ts";
import { memeHint } from "../src/memeStrategies.ts";
import { copySignalsFixture, copyWalletFixture, copyWalletsFixture } from "../src/memecoinFixtures.ts";

const SETS = ["core", "demo", "worst", "empty", "stale", "disabled", "paused"];
const ADDRESS = "So11111111111111111111111111111111111111112";

/** A wallet row exactly as Core's wallet_row sends it. */
const row = (extra = {}) => ({
  address: ADDRESS, source: "owner", status: "followed", disabled_by_owner: false, drop_reason: null, score: "412.7",
  round_trips: 38, mints: 21, active_days: 12, median_hold_secs: 2710, median_return_bps: 1840, median_lateness_bps: 260,
  shadow_signals: 14, net_pnl_usd: "6.42", max_drawdown_usd: "11.3", profit_factor: "1.38", losing_streak: 1,
  last_trade_at: "2026-12-01T10:00:00Z", scored_at: "2026-12-01T03:00:00Z", changed_at: "2026-11-30T03:00:00Z", changed_by: "harvest",
  ...extra,
});
const THRESHOLDS = {
  min_leader_hold_secs: 120,
  probation: { min_shadow_signals: 10, median_return_above_bps: 0, max_median_lateness_bps: 800 },
  drop: { drawdown_usd: "75", losing_streak: 5, rugged_mints: 2, front_runs: 3, front_run_window_secs: 30, too_fast_window_days: 7, dormant_after_days: 14, inactive_after_days: 30, cluster_same_slot_buys: 3 },
};
const list = (extra = {}) => ({
  enabled: true, insider_gate_evaluated: false, budget: { used: 4120, limit: 12000, throttled: false }, thresholds: THRESHOLDS,
  wallets: [row()], ...extra,
});
const signal = (extra = {}) => ({
  id: "memecoin_copy_signals:abc", wallet: ADDRESS, mint: "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU", side: "buy",
  leader_at: "2026-12-01T10:00:00Z", detected_at: "2026-12-01T10:00:02Z", fill_at: "2026-12-01T10:00:03Z",
  leader_price_usd: "0.0213", our_price_usd: "0.02184", lateness_bps: 253, outcome: "skipped", skip_reason: "price_ran",
  trip_id: null, strategy_version: 1000006, ...extra,
});

test("every dev fixture passes the copy guards", () => {
  for (const set of SETS) {
    const read = readCopyWallets(copyWalletsFixture(set));
    assert.ok(read, set);
    for (const w of read.wallets) assert.ok(readCopyWallet(copyWalletFixture(set, w.address), w.address), `${set} ${w.address}`);
    assert.ok(readCopySignals(copySignalsFixture(set)), set);
  }
  assert.equal(readCopyWallets(copyWalletsFixture("disabled")).enabled, false);
  assert.equal(readCopyWallets(copyWalletsFixture("worst")).wallets.length, COPY_LIMITS.wallets);
});

test("addresses follow client-core's signing rule", () => {
  assert.ok(isAddress(ADDRESS));
  for (const bad of ["", "So1111111111111111111111111111111111111111O", "1".repeat(31), "1".repeat(45), `${ADDRESS.slice(0, 42)}l`, 7, null]) {
    assert.equal(isAddress(bad), false, String(bad));
  }
});

test("the wallet list reads Core's shape and tolerates absent optional fields", () => {
  const read = readCopyWallets(list({ some_future_field: { x: 1 } }));
  assert.equal(read.enabled, true);
  assert.equal(read.insider_gate_evaluated, false);
  assert.deepEqual(read.budget, { used: 4120, limit: 12000, throttled: false });
  assert.deepEqual(read.thresholds, {
    min_leader_hold_secs: 120, min_shadow_signals: 10, median_return_above_bps: 0, max_median_lateness_bps: 800,
    drop_drawdown_usd: "75", drop_losing_streak: 5,
  });
  const sparse = row();
  for (const k of ["drop_reason", "score", "median_hold_secs", "median_return_bps", "median_lateness_bps", "net_pnl_usd", "max_drawdown_usd", "profit_factor", "last_trade_at", "scored_at"]) delete sparse[k];
  const bare = readCopyWallets({ enabled: false, wallets: [sparse] });
  assert.equal(bare.budget, null);
  assert.deepEqual(bare.thresholds, NO_THRESHOLDS);
  assert.equal(bare.wallets[0].median_hold_secs, null);
  assert.equal(bare.wallets[0].net_pnl_usd, null);
  // Copy off: Core sends no drawdown threshold.
  assert.equal(readCopyWallets(list({ thresholds: { ...THRESHOLDS, drop: { ...THRESHOLDS.drop, drawdown_usd: null } } })).thresholds.drop_drawdown_usd, null);
  // Codes this app predates are kept, not refused.
  const newer = readCopyWallets(list({ wallets: [row({ status: "graduated", source: "imported", drop_reason: "new_rule" })] }));
  assert.equal(copyWalletStatus(newer.wallets[0]).label, "Other (graduated)");
});

test("the wallet list guard fails closed on malformed values", () => {
  const broken = [
    { enabled: "true" }, { wallets: "x" }, { budget: { used: -1, limit: 1, throttled: false } }, { budget: { used: 1, limit: 1 } },
    { insider_gate_evaluated: "no" }, { thresholds: [] }, { thresholds: { min_leader_hold_secs: "120" } },
    { thresholds: { probation: { min_shadow_signals: -1 } } }, { thresholds: { probation: { median_return_above_bps: 0.5 } } },
    { thresholds: { drop: { drawdown_usd: 75 } } }, { thresholds: { drop: "x" } },
    { wallets: Array.from({ length: COPY_LIMITS.wallets + 1 }, () => row()) },
  ];
  for (const extra of broken) assert.equal(readCopyWallets(list(extra)), null, JSON.stringify(extra).slice(0, 80));
  const rows = [
    { address: "bad" }, { address: `${ADDRESS}0` }, { status: "Followed" }, { status: null }, { source: 1 }, { disabled_by_owner: 1 },
    { round_trips: -1 }, { mints: 1.5 }, { shadow_signals: "3" }, { losing_streak: undefined }, { changed_at: "yesterday" },
    { changed_by: "x".repeat(65) }, { score: 1.2 }, { net_pnl_usd: "1e3" }, { median_hold_secs: 1.5 }, { median_lateness_bps: "260" },
    { drop_reason: "<b>" }, { last_trade_at: "never" },
  ];
  for (const extra of rows) assert.equal(readCopyWallets(list({ wallets: [row(extra)] })), null, JSON.stringify(extra));
  assert.equal(readCopyWallets(null), null);
  assert.equal(readCopyWallets([]), null);
});

test("one wallet must be the one asked for and carry well-formed signals", () => {
  const detail = { ...row(), signals: [signal(), signal({ outcome: "entered", skip_reason: null, trip_id: "t1" })] };
  const read = readCopyWallet(detail, ADDRESS);
  assert.equal(read.signals.length, 2);
  assert.equal(read.signals[1].trip_id, "t1");
  assert.equal(readCopyWallet(detail, "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU"), null);
  assert.equal(readCopyWallet(row(), ADDRESS), null, "signals are required");
  assert.equal(readCopyWallet({ ...detail, signals: [signal({ side: 3 })] }, ADDRESS), null);
});

test("the signal guard fails closed and keeps newer codes", () => {
  const sparse = signal();
  for (const k of ["fill_at", "our_price_usd", "lateness_bps", "skip_reason", "trip_id"]) delete sparse[k];
  const read = readCopySignals({ signals: [sparse, signal({ side: "swap", outcome: "queued", skip_reason: "new_reason" })] });
  assert.equal(read[0].fill_at, null);
  assert.equal(read[0].lateness_bps, null);
  assert.deepEqual(copySignalView(read[1]), { side: "Other (swap)", outcome: "Other (queued)", reason: "Other (new_reason)" });
  const broken = [
    { id: 7 }, { wallet: "bad" }, { mint: "0x12" }, { leader_at: "x" }, { detected_at: null }, { leader_price_usd: 0.02 },
    { outcome: null }, { strategy_version: -1 }, { lateness_bps: 1.5 }, { trip_id: "x".repeat(129) }, { our_price_usd: "abc" },
  ];
  for (const extra of broken) assert.equal(readCopySignals({ signals: [signal(extra)] }), null, JSON.stringify(extra));
  assert.equal(readCopySignals({ signals: Array.from({ length: COPY_LIMITS.signals + 1 }, () => signal()) }), null);
  assert.equal(readCopySignals({}), null);
});

test("signal labels use the shared skip reasons", () => {
  assert.deepEqual(copySignalView(signal()), { side: "Buy", outcome: "Skipped", reason: "Price moved up before our fill" });
  assert.deepEqual(copySignalView(signal({ side: "sell", outcome: "shadow", skip_reason: null })), { side: "Sell", outcome: "Shadow", reason: "" });
  assert.equal(copySignalView(signal({ outcome: "entered", skip_reason: null })).outcome, "Copied");
});

test("status and hold read in words, Claude's pause apart from the owner's disable", () => {
  const read = (extra) => readCopyWallets(list({ wallets: [row(extra)] })).wallets[0];
  assert.deepEqual(copyWalletStatus(read({})), { label: "Followed", tone: "acc" });
  assert.equal(copyWalletStatus(read({ status: "probation" })).label, "Probation · shadow");
  assert.equal(copyWalletStatus(read({ status: "candidate" })).label, "Candidate");
  assert.equal(copyWalletStatus(read({ status: "dropped", drop_reason: "inactive" })).label, "Dropped");
  assert.equal(copyWalletHold(read({})), null);
  assert.deepEqual(copyWalletHold(read({ disabled_by_owner: true, changed_by: "claude" })), { label: "Paused by Claude", tone: "neg" });
  assert.deepEqual(copyWalletHold(read({ disabled_by_owner: true, changed_by: "6f1c2a9e-0b7d-4f43-9d58-1a2b3c4d5e6f" })), { label: "Disabled by you", tone: "neg" });
  assert.equal(copyChangedBy("6F1C2A9E-0B7D-4F43-9D58-1A2B3C4D5E6F"), "You");
  assert.equal(copyChangedBy("claude"), "Claude");
  assert.equal(copyChangedBy("harvest"), "Discovery");
  assert.equal(copyChangedBy("profile"), "Profile");
  assert.equal(copyChangedBy("copy-score"), "Daily scoring");
  assert.equal(copyChangedBy("seed"), "Core");
  assert.equal(copyChangedBy("<script>"), "Core");
});

test("hold and lateness formats", () => {
  assert.equal(holdText(null), "—");
  assert.equal(holdText(-1), "—");
  assert.equal(holdText(45), "45 s");
  assert.equal(holdText(120), "2 min");
  assert.equal(holdText(2710), "45 min");
  assert.equal(holdText(3600), "1 h");
  assert.equal(holdText(12_600), "3.5 h");
  assert.equal(holdText(172_800), "2 d");
  assert.equal(signedBpsPct(null), "—");
  assert.equal(signedBpsPct(0), "0%");
  assert.equal(signedBpsPct(150), "+1.5%");
  assert.equal(signedBpsPct(-25), "−0.25%");
  assert.equal(signedBpsPct(800), "+8%");
});

test("key numbers carry Core's thresholds, and none when Core sent none", () => {
  const w = readCopyWallets(list()).wallets[0];
  const t = readCopyWallets(list()).thresholds;
  assert.deepEqual(copyFigures(w, t).map(({ label, value, limit }) => [label, value, limit]), [
    ["Shadow signals", "14", "probation needs 10"],
    ["Round trips", "38", null],
    ["Median hold", "45 min", "min 2 min"],
    ["Median lateness", "+2.6%", "max +8%"],
    ["Copy net", "+$6.42", null],
    ["Max drawdown", "$11.30", "drops at $75.00"],
    ["Losing streak", "1", "drops at 5"],
  ]);
  assert.ok(copyFigures(w, NO_THRESHOLDS).every((f) => f.limit === null));
  const loss = readCopyWallets(list({ wallets: [row({ net_pnl_usd: "-3.18", max_drawdown_usd: null })] })).wallets[0];
  const figures = copyFigures(loss, t);
  assert.equal(figures[4].value, "−$3.18");
  assert.equal(figures[4].signed, "-3.18");
  assert.equal(figures[5].value, "—");
  assert.match(thresholdsText(t), /followed after at least 10 shadow signals, a median return above 0%, a median lateness of at most \+8%/);
  assert.match(thresholdsText(t), /dropped at a drawdown of \$75\.00 or 5 losing copies in a row/);
  assert.equal(thresholdsText(NO_THRESHOLDS), "");
});

test("budget text says when copy calls are throttled", () => {
  assert.equal(budgetText({ used: 4120, limit: 12000, throttled: false }), "4,120 of 12,000 RPC calls today");
  assert.equal(budgetText({ used: 12000, limit: 12000, throttled: true }), "12,000 of 12,000 RPC calls today · throttled");
});

test("a copy wallet change is a reload hint with no fields read", () => {
  assert.deepEqual(memeHint({ type: "trading.meme.copy_wallet_changed", payload: {} }), { kind: "copy" });
  assert.deepEqual(memeHint({ type: "trading.meme.copy_wallet_changed", payload: { address: ADDRESS } }), { kind: "copy" });
  assert.equal(memeHint({ type: "trading.meme.copy_wallet_changed" }), null);
});

test("disable is offered for every wallet the owner has not disabled, copy on or off", () => {
  const read = (extra, top = {}) => readCopyWallets(list({ wallets: [row(extra)], ...top })).wallets[0];
  assert.equal(canDisable(read({})), true);
  assert.equal(canDisable(read({}, { enabled: false })), true);
  assert.equal(canDisable(read({ status: "dropped", drop_reason: "inactive" })), true);
  assert.equal(canDisable(read({ disabled_by_owner: true })), false);
});

test("the enable card says enable never promotes, and who paused it", () => {
  const read = (extra) => readCopyWallets(list({ wallets: [row({ disabled_by_owner: true, changed_by: "6f1c2a9e-0b7d-4f43-9d58-1a2b3c4d5e6f", ...extra })] })).wallets[0];
  for (const status of ["followed", "probation"]) {
    const notes = copyEnableNotes(read({ status }));
    assert.match(notes[0], /never promotes/);
    assert.match(notes[1], /probation again in shadow mode/);
    assert.equal(notes.length, 2);
  }
  assert.equal(copyEnableNotes(read({ status: "candidate" }))[1], "It stays a candidate.");
  assert.match(copyEnableNotes(read({ status: "dropped", drop_reason: "inactive" }))[1], /never brings a dropped wallet back/);
  assert.match(copyEnableNotes(read({ status: "graduated" }))[1], /keeps the status/);
  const paused = copyEnableNotes(read({ status: "probation", changed_by: "claude" }));
  assert.match(paused[0], /Claude paused this wallet\. Only you can resume it, here/);
  assert.match(paused[1], /never promotes/);
});

test("the enable outcome never claims a status change, and says to reload once", () => {
  assert.doesNotMatch(COPY_ENABLED_TEXT, /probation|shadow|followed|candidate/i);
  assert.equal(copyEnableFailureText("Core refused the signature. Nothing changed."), "Core refused the signature. Nothing changed. Reload to see the current state.");
  assert.equal(copyEnableFailureText("Home Node is unreachable"), "Home Node is unreachable. Reload to see the current state.");
  const told = "Core answered, but did not confirm the enable; the outcome is unknown. Reload to check it.";
  assert.equal(copyEnableFailureText(told), told);
  assert.equal(copyEnableFailureText("Enable failed (HTTP 500). It is not confirmed; reload to check."), "Enable failed (HTTP 500). It is not confirmed; reload to check.");
});

test("disable outcomes say when, and whether it holds", async () => {
  const at = () => new Date("2026-12-05T10:11:12Z");
  const fail = (e) => () => Promise.reject(e);
  assert.deepEqual(await sendCopyDisable(ADDRESS, async () => ({ address: ADDRESS, disabled_by_owner: true }), at), { ok: true, at: "10:11:12 UTC" });
  const unconfirmed = [
    async () => ({ address: "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU", disabled_by_owner: true }),
    async () => ({ address: ADDRESS, disabled_by_owner: false }),
    async () => null,
  ];
  for (const post of unconfirmed) assert.match((await sendCopyDisable(ADDRESS, post, at)).message, /did not confirm/);
  const busy = await sendCopyDisable(ADDRESS, fail({ name: "ApiError", status: 503 }), at);
  assert.equal(busy.status, 503);
  assert.match(busy.message, /restart would undo it\. Disable again/);
  assert.match((await sendCopyDisable(ADDRESS, fail({ name: "ApiError", status: 401 }), at)).message, /session is not valid/);
  assert.match((await sendCopyDisable(ADDRESS, fail({ name: "ApiError", status: 404 }), at)).message, /no copy wallet/);
  assert.match((await sendCopyDisable(ADDRESS, fail({ name: "ApiError", status: 429 }), at)).message, /Too many/);
  assert.match((await sendCopyDisable(ADDRESS, fail({ name: "NetworkError" }), at)).message, /unknown whether the disable arrived/);
  assert.match((await sendCopyDisable(ADDRESS, fail(new Error("x")), at)).message, /could not be sent/);
});
