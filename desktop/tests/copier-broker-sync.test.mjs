// What Core and the broker say since the copier's last round of changes: when a
// stop was last seen, trades the owner ended, a missing or refused key, signers
// that no longer count, and a broker that is older than its record.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  channelState, endedText, envState, haltKeepText, issueText, lastSeen, lastSeenText, levelsText, limitsState, liveOff, readChannels, readStatus, sendHalt, shownTrades, tradeIssue, tradeState,
} from "../src/copier.ts";
import { channelsFixture, statusFixture } from "../src/copierFixtures.ts";
import { copierRevokeText, deviceRows } from "../src/devices.ts";

const now = Date.now(), MIN = 60_000;
const read = (change = () => {}, set = "demo") => { const s = structuredClone(statusFixture(set)); change(s); return readStatus(s); };
const channels = readChannels(channelsFixture("demo"));
const state = (env, change, set) => envState(env, read(change, set), now, channels);
const parsed = (extra, env = "simulation") => read((s) => Object.assign(s[env].trades[0], extra))[env].trades[0];

test("a stop that the broker did not see for 2 minutes never reads as protected", () => {
  const at = (extra) => { const t = parsed({ opened_at_ms: now - 60 * MIN, ...extra }); return { t, seen: lastSeen(t, now), text: lastSeenText(t, now), state: tradeState(t, { current: true, reconciled: true, as_of_ms: now }) }; };
  const good = at({ stop_confirmed_at_ms: now - 119_000 });
  assert.equal(good.state.label, "Stop on WEEX");
  assert.match(good.text, /^Stop last seen on WEEX: /);
  const late = at({ stop_confirmed_at_ms: now - 7 * MIN, read_at_ms: now });
  assert.deepEqual(late.state, { label: "Stop not confirmed", tone: "dng" });
  assert.match(late.text, /not confirmed on WEEX for 7 min, since .* may have no stop\. Check WEEX\./);
  assert.match(at({ stop_confirmed_at_ms: null }).text, /since the broker started/);
  assert.equal(at({ stop_confirmed_at_ms: null, opened_at_ms: now - 5000 }).seen.late, false, "a new trade has a moment");
  // An entry that waits counts by the last read, and may have been filled.
  const waiting = { filled: "0", remaining: "0", protected: false, entries_resting: true, stop_confirmed_at_ms: null };
  assert.equal(at({ ...waiting, read_at_ms: now - MIN }).state.label, "Waiting for entry");
  assert.match(at({ ...waiting, read_at_ms: now - 3 * MIN }).text, /entry could not be checked .* may have been filled/);
  // Closing can take long, and the stop matters until it is done.
  const closing = at({ phase: "closing", stop_confirmed_at_ms: now - 30 * MIN });
  assert.deepEqual(closing.state, { label: "Closing, stop not confirmed", tone: "dng" });
  assert.match(closing.text, /not confirmed on WEEX for 30 min/);
  assert.equal(at({ phase: "closing", stop_confirmed_at_ms: now }).state.label, "Closing");
  // A halt does not promise a stop that was not seen.
  const halt = haltKeepText("simulation", read((s) => s.simulation.trades.forEach((t) => (t.stop_confirmed_at_ms = now - 9 * MIN))), now);
  assert.doesNotMatch(halt, /keep their stop/);
  assert.equal(read((s) => (s.simulation.trades[0].read_at_ms = "soon")), null);
});

test("a trade you ended stays readable, and in view when WEEX shows it again", () => {
  const ended = { phase: "closed", closed_at_ms: now, remaining: "0", entries_resting: false, protected: false, realized_pnl: "-10", issue: "order_unresolved", ended_by_owner: "seen_on_weex" };
  const t = parsed(ended);
  assert.equal(tradeIssue(t, "simulation"), null);
  assert.match(endedText(t), /after the broker saw nothing of it on WEEX\. -10\.00 USDT|after the broker saw nothing of it on WEEX\. .10\.00 USDT is booked .* an assumption/);
  const of = (extra) => read((s) => Object.assign(s.simulation.trades[0], ended, extra));
  assert.equal(shownTrades(of({}).simulation).length, 1);
  assert.doesNotMatch(envState("simulation", of({}), now, channels).detail ?? "", /unknown/);
  // One the broker never had: no levels, and the whole status must still read.
  const s = of({ entry: "0", stop_loss: "0", take_profits: [], realized_pnl: "0", ended_by_owner: "owner_stated", issue: "appeared_after_release" });
  const back = shownTrades(s.simulation).find((x) => x.phase === "closed");
  assert.equal(tradeState(back, { current: true, reconciled: true, as_of_ms: now }).label, "On WEEX again");
  assert.match(levelsText(back), /unknown/);
  assert.match(endedText(back), /on your word .* no result is booked/);
  assert.match(tradeIssue(back, "simulation"), /can also be a position of your own\. The broker leaves it alone\. Close it on WEEX/);
  assert.match(envState("simulation", s, now, channels).detail, /1 trade that you ended/);
  assert.equal(read((x) => (x.simulation.trades[0].entry = "0")), null, "only for a trade you ended");
  assert.match(endedText({ ...back, ended_by_owner: "a_newer_proof" }), /^You ended it on the Home Node\./);
});

test("a stuck trade names its command in simulation only, with the broker's own id", () => {
  const stuck = { message_id: "1190000000000000003-e5", issue: "order_unresolved", entries_resting: true };
  assert.match(tradeIssue(parsed(stuck), "simulation"), /halt the simulation .*release-trade --environment simulation dc-\d+:1190000000000000003-e5$/);
  assert.doesNotMatch(tradeIssue(parsed(stuck, "production"), "production"), /release-trade/);
});

test("without a key, with a refused one or without trusted devices nothing reads as trading", () => {
  const lacks = (change) => state("simulation", change);
  assert.match(lacks((s) => (s.simulation.available = false)).detail, /places no trades here and does not watch open ones/);
  const refused = (s) => s.issues.push("credentials_refused");
  assert.equal(lacks(refused).label, "WEEX key may be refused", "both accounts have a key and Core does not say which");
  assert.equal(lacks((s) => { refused(s); s.production.available = false; }).label, "WEEX key refused");
  assert.equal(lacks((s) => s.issues.push("trusted_keys_missing")).label, "No trusted device");
  assert.equal(lacks((s) => Object.assign(s.simulation, { halted: true, flatten_pending: true, available: false })).label, "Halted, cannot close");
  for (const code of ["credentials_missing", "credentials_refused"]) assert.match(issueText(code), /closes the whole trade waits/);
  const id = "1110000000000000002";
  const may = (change) => { const s = read(change); return limitsState("simulation", id, { expires_at_ms: s.simulation.strategies[1].expires_at_ms, instruments: ["BTCUSDT"] }, s, now, { active_version: 1, approval_valid: true, contracts: ["BTCUSDT"] }, true).trades; };
  assert.equal(may(() => {}), "BTCUSDT, as signed.");
  assert.match(may((s) => (s.simulation.available = false)), /^nothing, the broker has no working WEEX key/);
  const alone = (s) => { refused(s); s.production.available = false; };
  // The refusal is the last answer, not a block: the broker still tries.
  for (const change of [refused, alone]) {
    assert.match(may(change), /^unknown\. WEEX refused .* at the last check, but a new signal is still tried\.$/);
    assert.match(lacks(change).detail, /at the last check.* is still tried, and opens a trade if the key works again/);
    assert.doesNotMatch(lacks(change).detail, /places no trades/);
    // Nothing reads as being closed while the key is refused.
    const flatten = (s) => { change(s); Object.assign(s.simulation, { halted: true, flatten_pending: true }); };
    assert.match(lacks(flatten).label, change === alone ? /^Halted, cannot close$/ : /^Halted, may not close$/);
    assert.match(lacks(flatten).detail, /WEEX refuses the key.*, so they may stay open\. Check WEEX and close them there\.$/);
    const keep = haltKeepText("simulation", read(flatten), now);
    assert.match(keep, /should be closed, but the WEEX key may not work, so they may stay open/);
    assert.doesNotMatch(keep, /already being closed/);
  }
  assert.match(issueText("credentials_refused"), /is still tried/);
  // No trusted device does block, so it goes first.
  assert.equal(lacks((s) => { refused(s); s.issues.push("trusted_keys_missing"); }).label, "No trusted device");
  assert.match(may((s) => s.issues.push("trusted_keys_missing")), /^nothing while/);
  const signer = (s) => Object.assign(s.simulation.strategies[1], { enabled: false, disabled_reason: "signer_not_trusted" });
  assert.match(may(signer), /^nothing, it is switched off/);
});

test("a broker that is too old for its record never reads as having nothing open", async () => {
  const old = (s) => Object.assign(s.production, { ledger_too_new: true, halted: true, flatten_pending: true, trades: [], available: false });
  for (const live of [true, false]) {
    const s = read((x) => { old(x); x.live_enabled = live; });
    assert.equal(s.production.account, null);
    assert.equal(liveOff("production", s), false);
    const st = envState("production", s, now, channels);
    assert.equal(st.label, "Halted, broker too old");
    assert.match(st.detail, /does not know which trades are open/);
    assert.match(haltKeepText("production", s, now), /not known right now/);
  }
  const on = { halted: true, flatten_pending: true, persisted: true };
  const r = await sendHalt("all", true, async () => ({ simulation: on, production: { ...on, ledger_too_new: true } }));
  assert.equal(r.ok, false);
  assert.match(r.message, /the broker in live \(real money\) is too old .* cancels and closes nothing there/);
});

test("a stop that Core could not save is not an approved channel", () => {
  const [c] = readChannels({ channels: [{ ...channelsFixture("demo").channels[0], stop_unconfirmed: true }] });
  assert.equal(channelState(c).label, "Stop not saved");
  assert.equal(readChannels({ channels: [{ ...channelsFixture("demo").channels[0], stop_unconfirmed: 1 }] }), null);
});

test("revoking a Mac names the command that ends its limits, other devices do not", () => {
  const device = (id, platform) => ({ id, name: id, platform, status: "active" });
  const rows = deviceRows([device("a", "macos"), device("b", "ios"), device("c", "windows"), device("d", "android")], "a", true, now);
  assert.deepEqual(rows.map((r) => r.signsCopier), [true, false, false, false]);
  assert.match(copierRevokeText("b-1"), /stay valid until .* sudo jarvis devices revoke b-1$/);
  for (const view of ["Context", "Settings"]) assert.match(readFileSync(new URL(`../src/views/${view}.vue`, import.meta.url), "utf8"), /mayHaveCopier\(\)/);
});

test("a first start does not read as damage, and each fix is named in full", () => {
  assert.match(issueText("ledger_reset"), /missing or damaged.* This is normal on a first start\./);
  // Core never reports this one on a first start: it is always a real loss.
  assert.match(issueText("state_reset"), /missing or damaged/);
  assert.doesNotMatch(issueText("state_reset"), /first start/);
  assert.match(issueText("signer_not_trusted"), /Approve the templates of its channels again and sign the limits again, then resume\./);
  assert.match(issueText("trusted_keys_missing"), /sudo systemctl restart jarvis-copier-broker\.service\.$/);
});

test("a code from a newer Core stays visible", () => {
  assert.equal(issueText("a_newer_issue"), "A newer issue");
  assert.equal(tradeIssue(parsed({ issue: "a_newer_issue" }), "simulation"), "A newer issue");
});
