import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";

import {
  COPIER_AHEAD_MS, COPIER_STALE_MS, ageNotice, channelState, copierFailure, discordUrl, dispatchText, envState, haltKeepText, isCurrent, isSnowflake, ladder, liveOff, openTrades, outcomeText, readChannels, readOutcome,
  readSignals, readStatus, readTradeDetail, reasonText, sendHalt, signalState, tradeState, wasTraded,
} from "../src/copier.ts";
import { HALT_HOLD_MS, createHalts } from "../src/copierHalt.ts";
import { channelsFixture, haltFixture, signalsFixture, statusFixture, tradeFixture } from "../src/copierFixtures.ts";

const SETS = ["demo", "worst", "empty", "stale", "halted", "live-off"];
const status = (set = "demo") => readStatus(statusFixture(set));
const edit = (value, change) => { const copy = structuredClone(value); change(copy); return copy; };

test("every dev fixture passes the guards", () => {
  for (const set of SETS) {
    const s = status(set);
    assert.ok(s?.enabled, set);
    assert.ok(readChannels(channelsFixture(set)), set);
    assert.ok(readSignals(signalsFixture(set)), set);
    for (const env of ["simulation", "production"]) {
      for (const t of openTrades(s[env])) assert.ok(readTradeDetail(tradeFixture(set, env, t.message_id), env, t.message_id), `${set} ${env}`);
    }
  }
});

test("a switched-off copier reads as off, and 404 as not available", () => {
  assert.deepEqual(readStatus(statusFixture("disabled")), { enabled: false });
  for (const code of [404, 405, 501]) assert.equal(copierFailure({ name: "ApiError", status: code }), "no-api");
});

test("missing or wrong status fields fail closed", () => {
  const good = statusFixture("demo");
  for (const change of [
    (s) => delete s.enabled, (s) => delete s.as_of_ms, (s) => (s.live_enabled = "true"), (s) => (s.issues = null),
    (s) => delete s.production.halted, (s) => (s.production.halted = 0), (s) => delete s.simulation.halt_persisted, (s) => delete s.production.strategies,
    (s) => (s.production.trades[0].entry = 94200), (s) => (s.production.trades[0].entry = "NaN"), (s) => (s.production.trades[0].side = "BUY"),
    (s) => (s.production.trades[0].phase = "paused"), (s) => delete s.production.trades[0].protected, (s) => (s.production.trades[0].strategy_id = "Alpha!"), (s) => (s.production.trades[0].entries_resting = "no"), (s) => (s.production.trades[0].message_id = "a1"),
    (s) => (s.production.trades[0].issue = "Free text!"), (s) => (s.production.trades[0].remaining = "-0.1"), (s) => (s.production.trades[0].stop_loss = "0"),
    (s) => (s.production.trades[0].take_profits = ["-1"]), (s) => (s.production.trades[0].phase = "closed"), (s) => (s.production.trades[0].closed_at_ms = 1), (s) => (s.simulation.account.equity = 1), (s) => (s.simulation = "simulation"),
  ]) assert.equal(readStatus(edit(good, change)), null, String(change));
  // Extra fields are fine, and optional ones may be absent.
  const read = readStatus(edit(good, (s) => { s.new_field = 1; delete s.production.trades[0].mark_price; delete s.production.account; }));
  assert.equal(read.production.trades[0].mark_price, null);
  assert.equal(read.production.account, null);
});

test("a trade only opens for the account and message asked for", () => {
  const id = status().production.trades[0].message_id;
  const raw = tradeFixture("demo", "production", id);
  assert.equal(readTradeDetail(raw, "production", id).trade.message_id, id);
  assert.equal(readTradeDetail(raw, "simulation", id), null);
  assert.equal(readTradeDetail(raw, "production", "1"), null);
  for (const change of [
    (r) => delete r.environment, (r) => delete r.as_of_ms, (r) => delete r.reconciled, (r) => (r.channel.id = "1110000000000000001"),
    (r) => (r.signal.message_id = "1"), (r) => (r.signal.channel_id = "1"), (r) => (r.followups[0].target_message_id = "1"), (r) => (r.followups[0].channel_id = "1"),
  ]) assert.equal(readTradeDetail(edit(raw, change), "production", id), null, String(change));
});

test("account state: the most restrictive fact wins, and unknown is never fine", () => {
  const now = Date.now();
  const label = (set, env, change = () => {}) => envState(env, readStatus(edit(statusFixture(set), change)), now, readChannels(channelsFixture("demo"))).label;
  assert.equal(label("demo", "production"), "Trading");
  assert.equal(label("halted", "simulation"), "Halted");
  assert.equal(label("halted", "production"), "Halted, closing positions");
  assert.equal(label("live-off", "production"), "Off");
  assert.equal(label("demo", "simulation", (s) => (s.simulation = null)), "Unknown");
  assert.equal(label("demo", "simulation", (s) => (s.simulation.reconciled = false)), "Checking WEEX");
  assert.equal(label("demo", "simulation", (s) => (s.simulation.credentials = false)), "Not connected");
  assert.equal(label("demo", "simulation", (s) => s.simulation.strategies.forEach((x) => (x.expires_at_ms = now - 1))), "Not signed");
  assert.notEqual(envState("production", status("stale"), now, null).tone, "pos");
  assert.equal(ageNotice(now - COPIER_STALE_MS, now), null);
  assert.match(ageNotice(status("stale").as_of_ms, now), /^This is 47 min old/);
  assert.equal(isCurrent(now + COPIER_AHEAD_MS, now), true);
  assert.match(ageNotice(now + COPIER_AHEAD_MS + 1, now), /dated in the future/);
  assert.equal(label("demo", "production", (s) => (s.as_of_ms = now + 3_600_000)), "Trading at last report");
  assert.equal(label("halted", "simulation", (s) => (s.as_of_ms = now - 3_600_000)), "Halted at last report");
  assert.equal(envState("production", status("worst"), now, null).tone, "dng", "live off with real trades open is a warning");
  // Live switched off with trades still open stays on screen, with its halt.
  assert.equal(liveOff("production", status("live-off")), true);
  assert.equal(liveOff("production", status("worst")), false);
});

test("a filled trade without a confirmed stop never reads as protected", () => {
  const trade = status().simulation.trades[0];
  const as_of_ms = trade.read_at_ms;
  const label = (change, trust = {}) => tradeState({ ...trade, ...change }, { current: true, reconciled: true, as_of_ms, ...trust }).label;
  assert.equal(label({}), "Stop on WEEX");
  assert.equal(label({ protected: false }), "No confirmed stop");
  assert.equal(label({ protected: false, reconciling: true }), "No confirmed stop");
  assert.equal(label({ protected: false, filled: "0" }), "No confirmed stop", "a fill the broker cannot confirm yet");
  const unfilled = { protected: false, filled: "0", remaining: "0" };
  for (const entries_resting of [true, null]) assert.equal(label({ ...unfilled, entries_resting }), "Waiting for entry");
  assert.equal(label({ ...unfilled, entries_resting: false }), "No entry order left");
  assert.equal(label({ ...unfilled, entries_resting: false, issue: "order_unresolved" }), "Order result unknown");
  assert.equal(label({ ...unfilled, entries_resting: true, issue: "order_unresolved" }), "Waiting for entry");
  assert.equal(label({ protected: false, phase: "closing" }), "Closing, no confirmed stop");
  assert.equal(label({ phase: "closing" }), "Closing");
  assert.equal(label({}, { current: false }), "Stop at last report");
  assert.equal(label({}, { reconciled: false }), "Checking WEEX");
  assert.equal(label({ protected: false }, { current: false }), "No confirmed stop");
});

test("the halt text says what stays behind", () => {
  const now = Date.now();
  const text = (scope, change = () => {}, set = "demo") => haltKeepText(scope, readStatus(edit(statusFixture(set), change)), now);
  assert.match(text("all"), /keep their stop/);
  assert.match(text("production", (s) => (s.production.trades[0].protected = false)), /^1 open position has no confirmed stop/);
  assert.match(text("simulation", (s) => (s.production.trades[0].protected = false)), /keep their stop/);
  for (const change of [(s) => (s.as_of_ms = now - 3_600_000), (s) => (s.production.reconciled = false), (s) => (s.production = null)]) assert.match(text("all", change), /not known right now/);
  assert.match(text("simulation", () => {}, "worst"), /^1 position should be closed, but the WEEX key may not work.* 1 open position has no confirmed stop.*not known right now/, "a known gap is named, also when the rest is unknown");
  assert.match(haltKeepText("all", null, now), /not known right now/);
  assert.match(text("all", () => {}, "empty"), /No copied position/);
  assert.match(text("production", (s) => { s.live_enabled = false; s.production = null; }), /not known right now/, "no data about live is not the same as nothing open");
  assert.match(text("production", () => {}, "live-off"), /No copied position/);
  const live = (change) => text("production", (s) => change(s.production.trades[0], s.production));
  for (const change of [(t) => (t.reconciling = true), (t) => (t.remaining = "0"), (t) => Object.assign(t, { filled: "0", remaining: "0", reconciling: true })]) assert.match(live(change), /not known right now/, String(change));
  assert.match(live((t) => Object.assign(t, { filled: "0", remaining: "0", protected: false })), /No copied position/);
  assert.equal(live((t) => (t.phase = "closing")), "1 position is already being closed.");
  assert.match(live((t) => Object.assign(t, { phase: "closing", issue: "close_failed" })), /^1 position could not be closed and may still be open\. Close it on WEEX yourself now\./);
  assert.equal(live((t, e) => (e.flatten_pending = true)), "1 position is already being closed.");
  assert.match(text("all", (s) => (s.production.flatten_pending = true)), /^1 position is already being closed\. Other open positions stay open and keep their stop/);
  assert.match(envState("simulation", readStatus(edit(statusFixture("halted"), (s) => (s.simulation.trades[0].protected = false))), now, null).detail, /no confirmed stop/);
});

test("the level bar runs from stop to last target for both sides", () => {
  const [long, short] = status().simulation.trades;
  assert.ok(ladder(long).now > ladder(long).entry);
  assert.ok(ladder(short).now > ladder(short).entry, "a short in profit moves right");
  assert.equal(ladder({ ...long, take_profits: null }), null);
  assert.equal(ladder({ ...long, take_profits: [long.stop_loss] }), null);
  assert.equal(ladder({ ...long, mark_price: "1" }).now, 0);
});

test("outcomes read the template engine's JSON", () => {
  const entry = { instrument: "BTCUSD", side: "buy", sl: "93200", tps: ["95400"] };
  const text = (o) => outcomeText(readOutcome(o));
  assert.equal(text({ entry: { ...entry, entry: "market" } }), "BTCUSD long at market, stop 93,200, target 95,400");
  assert.match(text({ entry: { ...entry, entry: { range: { low: "1", high: "2" } } } }), /between 1 and 2/);
  assert.match(text({ entry: { ...entry, entry: { market_and_limit: "61200" }, tps: [] } }), /at market and 61,200, .*no target/);
  assert.equal(text({ followup: { reply_to: null, actions: ["close_all", { close_partial: "50" }, { update_sl: "1.5" }] } }), "Close the trade, then close 50%, then move the stop to 1.5");
  assert.equal(text({ skipped: "a_newer_reason" }), "A newer reason");
  for (const bad of [null, {}, { entry }, { entry: { ...entry, entry: { limit: 1 } } }, { entry: { ...entry, entry: "market", sl: null } }, { skipped: "Hi there" }, { skipped: "no_match", entry }]) {
    assert.equal(readOutcome(bad), null, JSON.stringify(bad));
  }
});

test("a message reads as traded only when an account confirmed it", () => {
  const [partly, applied, none, opened] = readSignals(signalsFixture("demo"));
  assert.deepEqual([partly, applied, none, opened].map((s) => signalState(s).label), ["Partly", "Applied", "No action", "Opened"]);
  assert.equal(dispatchText(opened.dispatches[0], opened.posted_at_ms), "opened, 1.4 s after posting");
  assert.equal(dispatchText(partly.dispatches[1], partly.posted_at_ms), "refused: the limit of open trades is reached");
  const half = { ...partly, dispatches: [partly.dispatches[0], { ...partly.dispatches[1], result: "failed" }] };
  assert.deepEqual(signalState(half), { label: "Failed in one account", tone: "dng" });
  const [failed, , , unknown] = readSignals(signalsFixture("worst"));
  assert.equal(signalState(failed).label, "Result unknown", "live got no answer");
  assert.equal(signalState({ ...failed, dispatches: failed.dispatches.slice(0, 1) }).label, "Failed");
  assert.equal(wasTraded(unknown), false);
  assert.equal(signalState(unknown).label, "Not traded");
  assert.equal(reasonText("constructor"), "Constructor");
});

test("channel names are cleaned text and ids are digits", () => {
  const [, hostile, nameless] = readChannels(channelsFixture("worst"));
  assert.doesNotMatch(hostile.name, /\u202e/i);
  assert.equal(nameless.name, "Channel without a name");
  assert.equal(channelState(nameless).label, "Needs approval");
  for (const bad of ["", "0", "12a", "../1", "1".repeat(21), 12]) assert.equal(isSnowflake(bad), false, String(bad));
  assert.equal(discordUrl("1", "2", "3"), "https://discord.com/channels/1/2/3");
  assert.equal(discordUrl("1", "2", "../3"), null);
});

test("a halt is only confirmed when the broker says so for every account asked", async () => {
  const at = () => new Date("2026-12-31T12:00:00Z");
  const run = (scope, flatten, answer) => sendHalt(scope, flatten, async () => { if (answer?.name) throw answer; return answer; }, at);
  const good = { halted: true, flatten_pending: false, persisted: true };
  assert.equal((await run("all", false, { simulation: good, production: good })).ok, true);
  assert.match((await run("all", true, haltFixture("empty", true))).message, /told to close the open positions in the simulation and live \(real money\)/);
  // The broker answers true for every account it was asked to close.
  const half = await run("all", true, { simulation: { ...good, flatten_pending: true }, production: good });
  assert.equal(half.ok, false);
  assert.match(half.message, /did not confirm that it closes positions in live \(real money\)/);
  assert.match((await run("all", false, { simulation: good, production: { ...good, flatten_pending: true } })).message, /was told to close the open positions in live/);
  assert.match((await run("production", false, { simulation: null, production: good })).message, /^Halted live \(real money\)/);
  for (const answer of [null, {}, { simulation: good }, { simulation: good, production: { ...good, halted: false } }, { simulation: good, production: { halted: true } }]) {
    const out = await run("all", false, answer);
    assert.equal(out.ok, false);
    assert.match(out.message, /did not confirm/);
  }
  assert.match((await run("simulation", false, { simulation: { ...good, persisted: false } })).message, /^Halted at .*has not saved it yet for the simulation\. A restart may undo it, so halt again\.$/);
  assert.match((await run("all", false, { name: "NetworkError" })).message, /unknown whether the halt arrived/);
  assert.match((await run("all", false, { name: "ApiError", status: 401 })).message, /Sign in again/);
  assert.match((await run("all", false, { name: "ApiError", status: 503 })).message, /not confirmed, so trading may continue/);
});

/** Halts with answers and a clock in the test's hands. */
function halts() {
  const calls = [];
  const clock = { now: 10_000, origin: "https://a.example" };
  const h = createHalts((scope, flatten) => new Promise((resolve) => calls.push({ scope, flatten, resolve })), () => clock.origin, () => clock.now);
  const answer = (i, change = {}) => { const s = { halted: true, flatten_pending: calls[i].flatten, persisted: true, ...change }; calls[i].resolve({ simulation: s, production: s }); };
  return { h, calls, clock, answer };
}

test("a double-click never becomes the confirmation of closing positions", () => {
  const { h, calls, clock } = halts();
  h.ask("all");
  h.askFlatten();
  assert.equal(h.confirm(2), null, "the second half of a double-click");
  assert.equal(h.confirm(1), null, "a separate click, still too soon");
  assert.equal(calls.length, 0);
  assert.deepEqual([h.state.ask.flatten, h.state.ask.held], [true, true], "the question stays open and says why");
  clock.now += HALT_HOLD_MS;
  assert.ok(h.confirm(1));
  assert.deepEqual([calls[0].scope, calls[0].flatten], ["all", true]);
  // The keyboard has no double-click, so it is never held back.
  h.ask("production", true);
  assert.equal(h.state.ask.held, false);
  assert.ok(h.confirm(0));
  assert.equal(h.confirm(0), null, "nothing is asked any more");
});

test("a plain halt goes at the first press, however fast the clicks", () => {
  for (const detail of [0, 1, 2, 5]) {
    const { h, calls } = halts();
    h.ask("all");
    assert.ok(h.confirm(detail), String(detail));
    assert.equal(h.confirm(detail + 1), null);
    assert.deepEqual(calls.map((c) => c.flatten), [false]);
  }
});

test("a halt shows only for the Home Node it was sent to", async () => {
  const { h, clock, answer } = halts();
  h.ask("all");
  const failed = h.confirm(0);
  h.ask("simulation");
  const pending = h.confirm(0);
  answer(0, { halted: false });
  await failed.done;
  clock.origin = "https://b.example";
  assert.deepEqual(h.visible(), []);
  h.ask("all", true);
  const other = h.confirm(0);
  answer(2);
  await other.done;
  assert.deepEqual(h.visible().map((r) => r.id), [other.id]);
  clock.origin = "https://a.example";
  assert.deepEqual(h.visible().map((r) => [r.id, r.outcome?.ok ?? null]), [[pending.id, null], [failed.id, false]], "neither lost nor answered for by another node");
});

test("a halt on its way never blocks another, and each keeps its own outcome", async () => {
  const { h, calls, answer } = halts();
  const send = (scope, flatten = false) => { h.ask(scope, flatten); return h.confirm(0); };
  const sim = send("simulation"), live = send("production"), all = send("all", true);
  assert.equal(calls.length, 3);
  answer(1, { halted: false });
  await live.done;
  const shown = () => h.state.requests.map((r) => [r.id, r.outcome?.ok ?? null]);
  assert.deepEqual(shown(), [[all.id, null], [live.id, false], [sim.id, null]]);
  answer(2);
  await all.done;
  assert.deepEqual(shown(), [[all.id, true], [sim.id, null]], "the wider halt answers for the failed one");
  h.dismiss(sim.id);
  assert.equal(shown().length, 2, "a pending halt cannot be dismissed");
  answer(0, { halted: false });
  await sim.done;
  assert.deepEqual(shown(), [[all.id, true]], "a late answer to an older halt it covers is dropped");
  assert.equal(h.state.settled, 3);

  const failed = send("production", true);
  answer(3, { flatten_pending: false });
  await failed.done;
  const other = send("simulation", true);
  answer(4);
  await other.done;
  assert.equal(h.state.requests.find((r) => r.id === failed.id).outcome.ok, false, "another account's success hides nothing");
  const plain = send("production");
  answer(5);
  await plain.done;
  assert.ok(h.state.requests.some((r) => r.id === failed.id), "a plain halt does not answer for a failed close");
  const late = send("all");
  h.reset();
  answer(6);
  await late.done;
  assert.deepEqual(h.state.requests, []);
});

test("the halt outlives the page, and its result reads the accounts at once", () => {
  const page = readFileSync(new URL("../src/views/TradingCopier.vue", import.meta.url), "utf8");
  assert.ok(page.indexOf("<CopierHalt ") < page.indexOf('v-if="missing" class'), "not inside the branch that a poll can remove");
  assert.match(page, /copierHalts\.state\.settled, \(\) => void status\.reload\(\)/);
});

test("the webview has no call that raises risk, and channel text is never HTML", () => {
  const dir = new URL("../src/", import.meta.url);
  const api = readFileSync(new URL("copierApi.ts", dir), "utf8");
  // Reading a mandate is fine; sending one is not.
  const posts = [...api.matchAll(/postJsonAuth[^(]*\(`\$\{BASE\}([^`]*)`/g)].map(([, path]) => path.replace(/\$\{\w+\}/g, "ID"));
  assert.deepEqual(posts.sort(), ["/channels/ID/preview", "/channels/ID/proposals", "/channels/ID/versions", "/halt"]);
  assert.equal(posts.length, api.match(/postJsonAuth[<(]/g).length);
  // Whatever is signed goes to a native command, with no bytes or signature.
  assert.deepEqual([...api.matchAll(/sign\("(\w+)", \{([^}]*)\}/g)].map(([, name, args]) => `${name}:${args.trim()}`), [
    "copier_approve_config:channel, reviewed", "copier_set_mandate:channel, mandate, seenSha256", "copier_resume:environment, seenSha256",
  ]);
  const files = readdirSync(dir, { recursive: true }).filter((f) => /copier.*\.vue$/i.test(f));
  assert.ok(files.length >= 6, files.join());
  for (const f of files) assert.doesNotMatch(readFileSync(new URL(f, dir), "utf8"), /v-html|innerHTML|renderMarkdown/, f);
});
