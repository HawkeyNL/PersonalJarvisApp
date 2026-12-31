import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";

import {
  COPIER_STALE_MS, channelState, copierFailure, discordUrl, dispatchText, envState, isSnowflake, ladder, liveOff, openTrades, outcomeText, readChannels, readOutcome,
  readSignals, readStatus, readTradeDetail, reasonText, sendHalt, signalState, staleAge, tradeState, wasTraded,
} from "../src/copier.ts";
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
    (s) => (s.production.trades[0].phase = "paused"), (s) => delete s.production.trades[0].protected, (s) => (s.production.trades[0].strategy_id = "alpha"),
    (s) => (s.production.trades[0].issue = "Free text!"), (s) => (s.simulation.account.equity = 1), (s) => (s.simulation = "simulation"),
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
  assert.equal(readTradeDetail(edit(raw, (r) => delete r.environment), "production", id), null);
});

test("account state: the most restrictive fact wins, and unknown is never fine", () => {
  const now = Date.now();
  const label = (set, env, change = () => {}) => envState(env, readStatus(edit(statusFixture(set), change)), now).label;
  assert.equal(label("demo", "production"), "Trading");
  assert.equal(label("halted", "simulation"), "Halted");
  assert.equal(label("halted", "production"), "Halted, closing positions");
  assert.equal(label("live-off", "production"), "Off");
  assert.equal(label("demo", "simulation", (s) => (s.simulation = null)), "Unknown");
  assert.equal(label("demo", "simulation", (s) => (s.simulation.reconciled = false)), "Checking WEEX");
  assert.equal(label("demo", "simulation", (s) => (s.simulation.credentials = false)), "Not connected");
  assert.equal(label("demo", "simulation", (s) => s.simulation.strategies.forEach((x) => (x.expires_at_ms = now - 1))), "Not signed");
  assert.notEqual(envState("production", status("stale"), now).tone, "pos");
  assert.equal(staleAge(status(), now), null);
  assert.ok(staleAge(status("stale"), now) > COPIER_STALE_MS);
  // Live switched off with trades still open stays on screen, with its halt.
  assert.equal(liveOff("production", status("live-off")), true);
  assert.equal(liveOff("production", status("worst")), false);
});

test("a filled trade without a confirmed stop never reads as protected", () => {
  const trade = status().simulation.trades[0];
  assert.equal(tradeState(trade).tone, "pos");
  assert.equal(tradeState({ ...trade, protected: false }).label, "No confirmed stop");
  assert.equal(tradeState({ ...trade, protected: false, reconciling: true }).label, "No confirmed stop");
  assert.equal(tradeState({ ...trade, filled: "0", protected: false }).label, "Waiting for entry");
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
  const [failed, , , unknown] = readSignals(signalsFixture("worst"));
  assert.equal(signalState(failed).label, "Failed");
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
  assert.match((await run("all", true, haltFixture("demo", true))).message, /closing the open positions/);
  assert.match((await run("production", false, { simulation: null, production: good })).message, /^Halted live \(real money\)/);
  for (const answer of [null, {}, { simulation: good }, { simulation: good, production: { ...good, halted: false } }, { simulation: good, production: { halted: true } }]) {
    const out = await run("all", false, answer);
    assert.equal(out.ok, false);
    assert.match(out.message, /did not confirm/);
  }
  assert.match((await run("simulation", false, { simulation: { ...good, persisted: false } })).message, /could not save it/);
  assert.match((await run("all", false, { name: "NetworkError" })).message, /unknown whether the halt arrived/);
  assert.match((await run("all", false, { name: "ApiError", status: 401 })).message, /Sign in again/);
  assert.match((await run("all", false, { name: "ApiError", status: 503 })).message, /not confirmed, so trading may continue/);
});

test("the webview has no call that raises risk, and channel text is never HTML", () => {
  const dir = new URL("../src/", import.meta.url);
  const api = readFileSync(new URL("copierApi.ts", dir), "utf8");
  // Reading a mandate is fine; sending one is not.
  const posts = [...api.matchAll(/postJsonAuth[^(]*\(`\$\{BASE\}([^`]*)`/g)].map(([, path]) => path.replace(/\$\{\w+\}/g, "ID"));
  assert.deepEqual(posts.sort(), ["/channels/ID/preview", "/channels/ID/proposals", "/channels/ID/versions", "/halt"]);
  assert.equal(posts.length, api.match(/postJsonAuth[<(]/g).length);
  const files = readdirSync(dir, { recursive: true }).filter((f) => /copier.*\.vue$/i.test(f));
  assert.ok(files.length >= 6, files.join());
  for (const f of files) assert.doesNotMatch(readFileSync(new URL(f, dir), "utf8"), /v-html|innerHTML|renderMarkdown/, f);
});
