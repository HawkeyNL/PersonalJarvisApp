// What the pages say while Core sends no live orders, the draft that can take
// minutes, and the codes Core stores with a message.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { LIVE_LATER, NO_LIVE_ORDERS, copierFailure, dispatchText, envState, followupTitle, haltKeepText, limitsState, openTrades, partFailureText, readChannels, readSignals, readStatus, readTradeDetail, reasonText, sendsNothing, signalState, wasTraded } from "../src/copier.ts";
import { humanizeCode } from "../src/memeStrategies.ts";
import { createDrafts } from "../src/copierDraft.ts";
import { openVersion } from "../src/copierSetup.ts";
import { OutcomeUnknownError, passwordFailureText } from "../src/devices.ts";
import { channelsFixture, signalsFixture, statusFixture, tradeFixture } from "../src/copierFixtures.ts";

const read = (path) => readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");
const now = Date.now();
const channels = readChannels(channelsFixture("demo"));
/** The demo status of a Core that sends no live orders, unless changed. */
const raw = (change = () => {}) => {
  const s = structuredClone(statusFixture("demo"));
  delete s.live_orders_supported;
  change(s);
  return s;
};
/** Without trades, to see the account's own state. */
const quiet = (change = () => {}) => live((s) => { s.production.trades = []; change(s); });
const live = (change) => envState("production", readStatus(raw(change)), now, channels);

test("the live card only says Trading when Core says that it sends live orders", () => {
  for (const value of [undefined, false]) {
    const st = quiet((s) => value === undefined || (s.live_orders_supported = value));
    assert.deepEqual([st.label, st.tone], ["Ready, not trading", ""]);
    assert.ok(st.detail.endsWith(NO_LIVE_ORDERS));
    assert.doesNotMatch(st.detail, /No real money/);
  }
  assert.equal(live((s) => (s.live_orders_supported = true)).label, "Trading");
  assert.equal(quiet((s) => (s.production.strategies = [{ ...s.production.strategies[0], id: "alpha" }])).detail, `Limits are signed for this account. ${NO_LIVE_ORDERS}`, "no channel, so no template");
  for (const wrong of ["true", 1, null, {}]) assert.equal(readStatus(raw((s) => (s.live_orders_supported = wrong))), null, String(wrong));
  // The simulation does not depend on it.
  assert.equal(envState("simulation", readStatus(raw()), now, channels).label, "Trading");
});

test("no live state promises a trade that this Core does not send", () => {
  for (const change of [
    (s) => s.issues.push("credentials_refused"),
    (s) => { s.issues.push("credentials_refused"); s.simulation.available = false; },
    (s) => (s.production.reconciled = false), (s) => (s.production.strategies = []), (s) => (s.production.halted = true), (s) => (s.as_of_ms = now - 3_600_000),
  ]) {
    const st = live(change);
    assert.match(st.detail, /sends no live orders/, String(change));
    assert.doesNotMatch(st.detail, /still tried|New trades wait|opens a trade/, String(change));
    assert.notEqual(st.tone, "pos");
  }
  const form = { expires_at_ms: raw().production.strategies[0].expires_at_ms, instruments: ["BTCUSDT"] };
  const use = { active_version: 2, approval_valid: true, contracts: ["BTCUSDT"] };
  const id = raw().production.strategies[0].id.slice(3);
  const trades = (env, s) => limitsState(env, id, form, readStatus(s), now, use, true).trades;
  assert.equal(trades("production", raw()), `nothing. ${NO_LIVE_ORDERS}`);
  assert.equal(trades("production", raw((s) => (s.live_orders_supported = true))), "BTCUSDT, as signed.");
  for (const [file, text] of [["CopierTemplate", "LIVE_LATER"], ["CopierMandateForm", "LIVE_LATER"], ["CopierEnvCard", "LIVE_LATER"]]) assert.match(read(`components/copier/${file}.vue`), new RegExp(text), file);
  assert.ok(LIVE_LATER.startsWith(NO_LIVE_ORDERS));
});

test("open and lost live trades stay in view, whatever Core can send", () => {
  for (const supported of [false, true]) {
    const s = readStatus(raw((x) => { x.live_orders_supported = supported; x.production.trades[0].protected = false; }));
    assert.equal(openTrades(s.production).length, 1);
    assert.match(haltKeepText("production", s, now), /no confirmed stop/);
    const lost = live((x) => { x.live_orders_supported = supported; Object.assign(x.production.trades[0], { issue: "order_unresolved", entries_resting: false, filled: "0", remaining: "0" }); });
    assert.match(lost.detail, /an order whose result stayed unknown\. Check WEEX\./);
    if (!supported) assert.deepEqual([lost.label, lost.tone], ["Not trading, trades still open", "dng"]);
  }
  for (const change of [{}, { protected: false }, { issue: "close_failed", phase: "closing" }]) {
    for (const strategies of [raw().production.strategies, []]) {
      const st = live((x) => { Object.assign(x.production.trades[0], change); x.production.strategies = strategies; });
      assert.deepEqual([st.label, st.tone], ["Not trading, trades still open", "dng"], JSON.stringify(change));
      assert.match(st.detail, /still open\. Check them on WEEX\..*sends no live orders/);
    }
  }
  const closed = { phase: "closed", closed_at_ms: now, realized_pnl: "0", remaining: "0", entries_resting: false };
  const lost = live((x) => Object.assign(x.production.trades[0], closed, { issue: "order_unresolved" }));
  const stopped = quiet((x) => Object.assign(x.production.strategies[0], { enabled: false, disabled_reason: "order_unresolved" }));
  const back = live((x) => Object.assign(x.production.trades[0], closed, { issue: "appeared_after_release" }));
  for (const st of [lost, stopped, back]) {
    assert.deepEqual([st.label, st.tone], ["Not trading, check WEEX", "dng"]);
    assert.match(st.detail, /WEEX\.$/);
  }
  // It only changes text: nothing is switched on or off by it.
  for (const file of ["components/copier/CopierMandateForm.vue", "components/copier/CopierEnvCard.vue", "components/copier/CopierTemplate.vue"]) {
    assert.doesNotMatch(read(file), /:(blocked|disabled|finished|live)="[^"]*(sendsOrders|notLive|sends\b)/, file);
  }
});

test("what an open signing question says about live is part of what it signs for", () => {
  const s = readStatus(raw());
  assert.equal(sendsNothing("production", s, now), true);
  assert.equal(sendsNothing("simulation", s, now), false);
  assert.equal(sendsNothing("production", { ...s, live_orders_supported: true }, now), false);
  for (const unknown of [null, { ...s, as_of_ms: now - 3_600_000 }]) assert.equal(sendsNothing("production", unknown, now), false, "only a recent report says so");
  assert.match(read("components/copier/CopierTemplate.vue"), /:subject="[^"]*notLive/);
  assert.match(read("components/copier/CopierMandateForm.vue"), /:subject="[^"]*notLive/);
  assert.match(read("components/copier/CopierEnvCard.vue"), /:subject="[^"]*sends/);
});

test("a version that drops off Core's list stays open, with its edits", () => {
  const [v1, v2, v3] = [1, 2, 3].map((version) => ({ version }));
  assert.equal(openVersion([v3, v2], 2, v1), v2);
  assert.equal(openVersion([v3, v2], 1, v1), v1);
  assert.equal(openVersion([v3, v2], 1, v2), null);
  assert.equal(openVersion([], 1, v1), null);
  assert.equal(openVersion([v3], null, null), null);
});

const CHANNEL = { id: "11", name: "signals", proposal: true };

test("one draft at a time, and its outcome outlives the page", async () => {
  let origin = "a";
  const drafts = createDrafts(() => origin);
  let answer, asked = 0;
  const ask = () => (asked++, new Promise((resolve) => (answer = resolve)));
  const first = drafts.run(CHANNEL, ask);
  assert.equal(drafts.isBusy(), true);
  await drafts.run({ ...CHANNEL, id: "12" }, ask);
  drafts.clear();
  assert.deepEqual([asked, drafts.shown().id, drafts.isBusy()], [1, "11", true], "a second press sends nothing");
  answer({ version: 3 });
  await first;
  assert.equal(drafts.shown().outcome.version, 3);
  assert.match(drafts.shown().outcome.text, /draft\. It trades nothing until you test and approve it\.$/);
  origin = "b";
  assert.equal(drafts.shown(), null, "another Home Node");
});

test("a draft of another Home Node never ends or hides the one that runs here", async () => {
  let origin = "a";
  const drafts = createDrafts(() => origin);
  const answers = {};
  const ask = () => { const at = origin; return new Promise((resolve) => (answers[at] = resolve)); };
  const a = drafts.run(CHANNEL, ask);
  origin = "b";
  const b = drafts.run({ ...CHANNEL, id: "12" }, ask);
  answers.a({ version: 3 });
  await a;
  assert.deepEqual([drafts.isBusy(), drafts.shown().id], [true, "12"]);
  await drafts.run(CHANNEL, () => assert.fail("a second request"));
  origin = "a";
  assert.deepEqual([drafts.shown().id, drafts.shown().outcome.version], ["11", 3]);
  answers.b({ version: 4 });
  await b;
  assert.equal(drafts.shown().outcome.version, 3);
});

test("a proposal without an answer is unknown, never failed", async () => {
  const drafts = createDrafts(() => "a");
  const outcome = async (ask, missing) => (await drafts.run(CHANNEL, ask, missing), drafts.shown().outcome);
  for (const error of [{ name: "NetworkError", kind: "unreachable" }, { name: "ApiError", status: 504 }, { name: "ApiError", status: 502 }]) {
    const { version, text } = await outcome(async () => { throw error; });
    assert.equal(version, null);
    assert.match(text, /^It is unknown whether the draft was saved\. It may still appear in the channel's version list/);
  }
  assert.match((await outcome(async () => ({ version: "3" }))).text, /^It is unknown/);
  assert.equal((await outcome(async () => { throw { name: "ApiError", status: 404 }; }, "Start from an example.")).text, "Not saved. Start from an example.");
  assert.match((await outcome(async () => { throw { name: "ApiError", status: 422, body: { error: "the AI budget is used up" } }; })).text, /^Not saved\. .*AI budget/);
  const page = read("views/TradingCopierAdd.vue");
  assert.equal(page.match(/:disabled="!authors\.length \|\| drafting"/g).length, 2);
});

// The fixed codes in Core's copier module (worker, reader, followups).
const own = (codes, text) => { for (const code of codes.split(" ")) assert.notEqual(text(code), humanizeCode(code), code); };

test("every code that Core stores with a message has its own sentence", () => {
  own("production_off config_changed config_refused too_old from_the_future invalid_id no_contract stopped queue_full superseded deleted unreadable_edit edited_entry edit_not_followed late before_entry no_open_trade target_not_traded versions_disagree not_read_by_trade no_earlier_signal previous_unreadable gave_up state_unavailable unreadable_record", reasonText);
  own("stop_move_failed partial_close_failed close_failed order_unresolved", reasonText);
  for (const code of ["stop_move_failed", "too_old"]) assert.doesNotMatch(reasonText(code), /\.$/, "the page adds the full stop");
  const signal = (result, extra = {}) => ({ ...readSignals(signalsFixture("demo"))[1], dispatches: [{ environment: "simulation", result, reason: null, sent_at_ms: 1, replied_at_ms: null, ...extra }] });
  own("handled no_open_trade not_unique outcome_unknown outcome_lost gone_from_ledger unreadable_record", (code) => { const t = dispatchText(signal(code).dispatches[0], 1); return t[0].toUpperCase() + t.slice(1); });
  for (const [result, extra, label, traded] of [
    ["outcome_unknown", {}, "Result unknown", true], ["outcome_lost", {}, "Result unknown", true], ["gone_from_ledger", {}, "Result unknown", true], ["unreadable_record", {}, "Result unknown", true],
    ["pending", {}, "Result unknown", true], ["pending", { sent_at_ms: null }, "Not sent yet", false],
    ["handled", {}, "Applied", true], ["applied", { reason: "stop_move_failed" }, "Applied, check it", true],
    ["not_opened", {}, "Not applied", false], ["not_unique", {}, "Not applied", false], ["skipped", { reason: "late" }, "Not applied", false],
  ]) {
    const s = signal(result, extra);
    assert.deepEqual([signalState(s).label, wasTraded(s)], [label, traded], result);
    assert.equal(signalState(s).tone === "pos", label === "Applied", result);
  }
});

test("a failed simulation never hides a live result that is unknown", () => {
  const d = (environment, result) => ({ environment, result, reason: null, sent_at_ms: 1, replied_at_ms: null });
  const s = { ...readSignals(signalsFixture("demo"))[0], dispatches: [d("simulation", "failed"), d("production", "outcome_unknown")] };
  assert.deepEqual([signalState(s), wasTraded(s)], [{ label: "Result unknown", tone: "dng" }, true]);
  assert.match(reasonText("production_off"), /at that time$/);
});

test("signals and a trade in the contract's shape, also with parts missing", () => {
  const row = { message_id: "1200", channel_id: "11", posted_at_ms: 5, backfilled: false, outcome: { skipped: "no_match" }, dispatches: [] };
  assert.deepEqual(readSignals({ signals: [] }), []);
  const [s] = readSignals({ signals: [{ ...row, author_id: "9", newer_field: 1 }] });
  assert.deepEqual([s.edited_at_ms, s.reason, s.target_message_id], [null, null, null]);
  for (const bad of [{ ...row, dispatches: undefined }, { ...row, outcome: null }, { ...row, message_id: 1200 }]) assert.equal(readSignals({ signals: [row, bad] }), null);
  const id = statusFixture("demo").simulation.trades[0].message_id;
  const trade = tradeFixture("demo", "simulation", id);
  const bare = readTradeDetail({ ...trade, channel: null, signal: null, followups: [] }, "simulation", id);
  assert.deepEqual([bare.channel, bare.signal, bare.followups], [null, null, []]);
  assert.equal(readTradeDetail({ ...trade, followups: undefined }, "simulation", id), null);
  // A change of the entry itself is a follow-up with the id of the entry.
  const change = { ...trade.followups[0], message_id: id, outcome: { followup: { reply_to: null, actions: [] } } };
  const own = readTradeDetail({ ...trade, followups: [{ ...change, edited_at_ms: 9 }, change, trade.followups[0]] }, "simulation", id);
  assert.deepEqual(own.followups.map((f) => followupTitle(f, id)), ["Signal edited", "Signal deleted", "Follow-up posted"]);
  for (const status of [404, 405, 501]) assert.equal(partFailureText("Messages", copierFailure({ name: "ApiError", status })), "Messages: not available yet on this Home Node.");
});

test("an unconfirmed password change is not called refused", () => {
  for (const error of [new OutcomeUnknownError(), { status: 502 }]) assert.match(passwordFailureText(error), /outcome is unknown\. .*new password first/);
  for (const error of [{ status: 401 }, new Error("x")]) assert.match(passwordFailureText(error), /^Change not completed/);
});
