import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  LIMIT_FIELDS, activeContracts, authorsOf, buildConfig, cleanText, changedFrom, contractIssue, defaultForm, draftError, editorState, exampleConfig, formIssues, instrumentsOf, parseNumber, parseTemplate, printConfig, readChannelDetail, readConfig,
  buildMandate, prettyJson, readGuildChannels, readGuilds, readHistory, readMandate, readNewVersion, readReplay, readSymbols, runnerPct, setupError, signSummary, STOP_FACTS, stopCopying, stopState, templateWarnings, unmappedIn, weeklyNote,
} from "../src/copierSetup.ts";
import { createSigns } from "../src/copierSign.ts";
import {
  CHANNELS, channelFixture, guildChannelsFixture, guildsFixture, historyFixture, mandateFixture, newVersionFixture, previewFixture, symbolsFixture,
} from "../src/copierFixtures.ts";

const SETS = ["demo", "worst", "empty", "halted", "live-off"];
const edit = (value, change) => { const copy = structuredClone(value); change(copy); return copy; };

test("every dev fixture passes the setup guards", () => {
  for (const set of SETS) {
    assert.ok(readGuilds(guildsFixture(set)), set);
    assert.ok(readGuildChannels(guildChannelsFixture(set, "1100000000000000001")), set);
    assert.ok(readHistory(historyFixture(set)), set);
    assert.ok(readReplay(previewFixture(set)), set);
    assert.ok(readChannelDetail(channelFixture(set, CHANNELS[1]), CHANNELS[1]), set);
    for (const env of ["simulation", "production"]) {
      assert.ok(readMandate(mandateFixture(set, env), env), set);
      assert.ok(readSymbols(symbolsFixture(set, env)), set);
    }
  }
  assert.equal(readNewVersion(newVersionFixture("demo")), 3);
});

test("setup guards fail closed", () => {
  const detail = channelFixture("demo", CHANNELS[1]);
  assert.equal(readChannelDetail(detail, CHANNELS[0]), null, "another channel's answer");
  for (const change of [
    (d) => delete d.versions[0].config_sha256, (d) => (d.versions[0].author = "someone"), (d) => (d.versions[0].config.symbols.production.BTCUSD = "btc usdt"),
    (d) => delete d.versions[0].config.symbols.simulation, (d) => (d.versions[0].diff = "none"), (d) => delete d.channel.approval_valid,
  ]) assert.equal(readChannelDetail(edit(detail, change), CHANNELS[1]), null, String(change));
  assert.equal(readHistory(edit(historyFixture("demo"), (h) => delete h.complete)), null);
  assert.equal(readReplay(edit(previewFixture("demo"), (h) => delete h.messages[0].outcome)), null);
  assert.equal(readNewVersion({ version: "3" }), null);
});

test("message text keeps its lines and loses hidden characters", () => {
  assert.equal(cleanText("BTC long\r\nSL 1\u202E\u200B\u0007x"), "BTC long\nSL 1 x");
  assert.equal(cleanText("<b>hi</b>"), "<b>hi</b>");
});

test("authors are counted, busiest first, with their newest text", () => {
  const [first, second] = authorsOf(readHistory(historyFixture("demo")).messages);
  assert.deepEqual([first.count, second.count], [5, 1]);
  assert.match(first.sample, /^ETH short/);
});

test("a refused call shows Core's reason, anything else a fixed text", () => {
  assert.equal(setupError({ name: "ApiError", status: 422, body: { error: 'pattern is missing group "sl"' } }), 'Refused: pattern is missing group "sl"');
  assert.match(setupError({ name: "ApiError", status: 404, body: { error: "x" } }), /not available on this Home Node/);
  assert.doesNotMatch(setupError({ name: "ApiError", status: 500, body: { error: "secret detail" } }), /secret/);
  assert.match(setupError({ name: "NetworkError" }), /No answer/);
});

test("the config keeps only mapped instruments the template has", () => {
  const { template } = exampleConfig(["1"]);
  const config = buildConfig(template, { simulation: { BTCUSD: " btcusdt ", GONE: "X1" }, production: { BTCUSD: "" } });
  assert.deepEqual(config.symbols, { simulation: { BTCUSD: "BTCUSDT" }, production: {} });
  assert.ok(readConfig(config));
  assert.deepEqual(unmappedIn("BTCUSD", config.symbols), ["production"]);
  // Keys that are not instruments never reach the map, such as inherited names.
  assert.deepEqual(instrumentsOf({ instruments: { constructor: ["x"], __proto__x: [], BTCUSD: ["btc", 1] } }), [{ name: "BTCUSD", aliases: ["btc"] }]);
  assert.equal(contractIssue("", null), null);
  assert.match(contractIssue("BTC-USDT", null), /letters and digits/);
  assert.match(contractIssue("ABCUSDT", ["BTCUSDT"]), /does not list/);
  assert.equal(contractIssue("btcusdt", ["BTCUSDT"]), null);
});

test("the editor refuses what is not a JSON object", () => {
  for (const bad of ["", "{", "[]", "1", "null", `{"a":"${"x".repeat(65 * 1024)}"}`]) assert.ok(parseTemplate(bad).error, bad.slice(0, 10));
  assert.deepEqual(parseTemplate('{"version":1}').template, { version: 1 });
});

test("a combined follow-up that ends open gets a warning", () => {
  const warn = (actions, pattern) => templateWarnings({ followups: [{ actions, pattern }] }).length;
  assert.equal(warn(["close_all", "cancel"], "close.*"), 1);
  assert.equal(warn(["close_all", "cancel"], "(?:close.*?)$"), 1);
  assert.equal(warn(["close_all", "cancel"], "close.+"), 1);
  assert.equal(warn(["close_all"], "close.*"), 0);
  assert.equal(warn(["close_all", "cancel"], "close.*now"), 0);
  assert.deepEqual(templateWarnings({ followups: "x" }), []);
});

test("the suggested limits are valid, and live starts smaller", () => {
  for (const env of ["simulation", "production"]) assert.deepEqual(formIssues(defaultForm(env)), {});
  const sim = defaultForm("simulation").limits, live = defaultForm("production").limits;
  for (const k of ["risk_per_trade_pct", "daily_loss_pct", "max_open_positions"]) assert.ok(Number(live[k]) < Number(sim[k]), k);
  assert.deepEqual([sim.weekly_loss_pct, live.weekly_loss_pct], ["10", "10"]);
  assert.deepEqual(Object.keys(sim).sort(), LIMIT_FIELDS.map((f) => f.key).sort());
});

test("limits outside the broker's bounds are named", () => {
  const issues = (change) => Object.keys(formIssues(edit(defaultForm("simulation"), change)));
  assert.deepEqual(issues((f) => (f.limits.risk_per_trade_pct = "100")), ["risk_per_trade_pct"]);
  assert.deepEqual(issues((f) => (f.limits.risk_per_trade_pct = "0")), ["risk_per_trade_pct"]);
  assert.deepEqual(issues((f) => (f.limits.risk_per_trade_pct = "4")), ["daily_loss_pct"]);
  assert.deepEqual(issues((f) => (f.limits.weekly_loss_pct = "2")), ["weekly_loss_pct"]);
  assert.deepEqual(issues((f) => (f.limits.max_leverage = "2.5")), ["max_leverage"]);
  assert.deepEqual(issues((f) => (f.limits.sl_min_distance_pct = "10")), ["sl_max_distance_pct"]);
  assert.deepEqual(issues((f) => (f.days = "31")), ["days"]);
  assert.deepEqual(issues((f) => (f.targets = ["60", "50", "", "", ""])), ["targets"]);
  assert.equal(parseNumber("0,25"), 0.25);
  for (const bad of ["", "-1", "1e3", "1,000.5", "NaN"]) assert.equal(parseNumber(bad), null, bad);
  assert.equal(runnerPct(["50", "30", "", "", ""]), 20);
  assert.equal(runnerPct(["33.3", "33.3", "33.4", "", ""]), 0);
  for (const bad of ["1,000", "10,000", "1.000"]) assert.equal(parseNumber(bad), null, `${bad} may mean a thousand`);
  const said = (change) => formIssues(edit(defaultForm("simulation"), change));
  for (const bad of ["1.440", "1,440"]) assert.match(said((f) => (f.limits.cooldown_ms = bad)).cooldown_ms, /can mean 1440 or 1\.44\./, bad);
  assert.deepEqual(said((f) => (f.limits.cooldown_ms = "1440")), {});
  assert.deepEqual(said((f) => (f.limits.sl_min_distance_pct = "1.125")), {}, "a percentage never reaches a thousand");
  assert.match(said((f) => (f.targets = ["33,333", "", "", "", ""])).targets, /can mean 33333 or 33\.333/);
  assert.match(said((f) => (f.targets = ["60", "50", "", "", ""])).targets, /add up to/);
  assert.deepEqual(["0,125", "1.125", "0.3333333333", "2,5"].map(parseNumber), [0.125, 1.125, 0.3333333333, 2.5]);
});

test("the 7-day limit runs from 1 to 100, and says when it hardly protects", () => {
  const at = (daily, weekly) => edit(defaultForm("production"), (f) => Object.assign(f.limits, { risk_per_trade_pct: "0.1", daily_loss_pct: daily, weekly_loss_pct: weekly }));
  for (const ok of ["1", "1,0", "50.5", "100"]) assert.deepEqual(formIssues(at("1", ok)), {}, ok);
  for (const bad of ["0", "0.99", "100.01"]) assert.equal(formIssues(at("0.5", bad)).weekly_loss_pct, "Must be 1 to 100.", bad);
  assert.match(weeklyNote(at("1", "10")), /24-hour limit of 1%.*normally not/);
  assert.match(weeklyNote(at("1,5", "11")), /24-hour limit of 1\.5%/);
  for (const [daily, weekly] of [["1", "7.2"], ["3", "22.9"], ["10", "94.8"], ["20", "99.9"], ["", "10"], ["1", "x"]]) assert.equal(weeklyNote(at(daily, weekly)), null, `${daily} ${weekly}`);
  for (const [daily, weekly] of [["1", "7.3"], ["3", "23"], ["10", "94.9"]]) assert.match(weeklyNote(at(daily, weekly)), /normally not/, `${daily} ${weekly}`);
  for (const daily of ["1", "10", "20"]) assert.equal(weeklyNote(at(daily, "100")), "At 100%, this limit only switches the channel off after about half of the equity is lost.");
});

test("a mandate only fills the form of its own account", () => {
  const live = mandateFixture("demo", "production");
  const read = readMandate(live, "production").signed;
  assert.deepEqual(read.instruments, ["BTCUSDT"]);
  assert.equal(read.form.limits.max_signal_age_ms, "60");
  assert.equal(read.form.limits.cooldown_ms, "240");
  assert.deepEqual(read.form.targets, ["50", "30", "", "", ""]);
  assert.deepEqual(formIssues(read.form), {});
  assert.equal(readMandate(live, "simulation"), null);
  assert.deepEqual(readMandate({ mandate: null }, "production"), { signed: null, sha256: null });
  assert.equal(readMandate({ mandate: null, mandate_sha256: "AB" }, "production"), null);
  for (const bad of [undefined, "BTCUSDT", ["btc usdt"], [1]]) assert.equal(readMandate(edit(live, (m) => (m.mandate.instruments = bad)), "production"), null, String(bad));
  assert.equal(readMandate({}, "production"), null);
  assert.equal(readMandate(edit(live, (m) => (m.mandate.risk_per_trade_pct = 0.25)), "production"), null);
  assert.equal(readMandate(edit(live, (m) => (m.mandate.strategy.entry_mode = "yolo")), "production"), null);
});

test("every value the broker accepts shows without an error or a long fraction", () => {
  const form = (change) => readMandate(edit(mandateFixture("demo", "simulation"), (m) => change(m.mandate)), "simulation").signed.form;
  const f = form((m) => Object.assign(m, { max_signal_age_ms: 1, cooldown_ms: 100_000, risk_per_trade_pct: "0.3333333333", daily_loss_pct: "3.000" }));
  assert.deepEqual(formIssues(f), {});
  assert.deepEqual([f.limits.max_signal_age_ms, f.limits.cooldown_ms, f.limits.daily_loss_pct], ["0.001", "1.6667", "3"]);
  const odd = form((m) => (m.cooldown_ms = 100_020)); // 1.667 minutes
  assert.deepEqual(formIssues(odd), {});
  assert.equal(parseNumber(odd.limits.cooldown_ms, 10_080), 1.667);
});

test("changed limits keep the signed value beside them", () => {
  const signed = readMandate(mandateFixture("demo", "production"), "production").signed.form;
  const changes = (change) => changedFrom(signed, edit(signed, change));
  assert.deepEqual(changes(() => {}), {});
  assert.deepEqual(changes((f) => { f.limits.risk_per_trade_pct = "0,250"; f.targets[2] = "0"; f.days = "5"; }), {}, "the same values, written differently");
  assert.deepEqual(changes((f) => { f.limits.risk_per_trade_pct = "2"; f.limits.max_leverage = ""; f.entry_mode = "split"; f.targets[1] = ""; f.tp1_moves_sl_to_entry = false; }),
    { risk_per_trade_pct: "0.25 %", max_leverage: "5 ×", entry_mode: "Best price", targets: "50 / 30", tp1: "on" });
});

test("the active contracts are unknown when Core does not list the active version", () => {
  const d = readChannelDetail(channelFixture("demo", CHANNELS[1]), CHANNELS[1]);
  assert.deepEqual(activeContracts(d, "production"), ["BTCUSDT"]);
  assert.equal(activeContracts({ ...d, versions: d.versions.filter((v) => v.version !== d.channel.active_version) }, "production"), null);
  assert.deepEqual(activeContracts({ ...d, channel: { ...d.channel, active_version: null } }, "production"), []);
});

test("edits after a save are never taken for the saved draft", () => {
  const [open] = readChannelDetail(channelFixture("demo", CHANNELS[1]), CHANNELS[1]).versions;
  const same = printConfig(open.config), sent = same.replace("BTCUSDT", "ETHUSDT");
  const saved = { version: open.version + 1, content: sent };
  assert.notEqual(same, sent);
  assert.deepEqual(editorState(same, open, null), { differs: false, isSaved: false, dirty: false });
  assert.deepEqual(editorState(sent, open, null), { differs: true, isSaved: false, dirty: true });
  assert.deepEqual(editorState(sent, open, saved), { differs: true, isSaved: true, dirty: false });
  assert.deepEqual(editorState(sent.replace("ETHUSDT", "SOLUSDT"), open, saved), { differs: true, isSaved: false, dirty: true });
  assert.equal(editorState(null, open, saved).dirty, true, "broken JSON is an edit too");
});

test("only a refusal says a draft was not saved", () => {
  assert.match(draftError({ name: "ApiError", status: 422, body: { error: "bad" } }), /^Not saved\. Refused: bad/);
  for (const e of [{ name: "NetworkError", kind: "timeout" }, { name: "ApiError", status: 500 }, { name: "ApiError", status: 504 }, new Error("x")]) assert.match(draftError(e), /^It is unknown whether/);
});

test("only changed limits are rebuilt; the rest keeps its exact signed value", () => {
  const now = 1_000_000;
  const raw = edit(mandateFixture("demo", "production"), (m) => Object.assign(m.mandate, { cooldown_ms: 100_000, daily_loss_pct: "1.00", max_signal_age_ms: 1 }));
  const { signed } = readMandate(raw, "production");
  assert.equal(signed.form.limits.cooldown_ms, "1.6667", "rounded in the form");
  const build = (change = () => {}, from = signed) => buildMandate(edit(signed.form, change), "production", ["ETHUSDT"], from, now);
  assert.deepEqual(build(), { ...raw.mandate, instruments: ["ETHUSDT"], expires_at_ms: now + 30 * 86_400_000 - 60_000 });
  const next = build((f) => { Object.assign(f.limits, { risk_per_trade_pct: "0,50", max_leverage: "3", cooldown_ms: "2" }); f.targets = ["40", "", "05,5", "0", ""]; f.days = "7"; f.trim_moves_sl_to_entry = false; });
  assert.deepEqual([next.risk_per_trade_pct, next.max_leverage, next.cooldown_ms, next.daily_loss_pct, next.max_signal_age_ms], ["0.50", 3, 120_000, "1.00", 1]);
  assert.deepEqual([next.strategy.tp_allocation_pct, next.strategy.trim_some, next.expires_at_ms], [["40", "0", "5.5"], "ignore", now + 7 * 86_400_000 - 60_000]);
  // Without a signature every value comes from the form, and all of them are there.
  const first = buildMandate(defaultForm("simulation"), "simulation", ["BTCUSDT"], null, now);
  assert.deepEqual(Object.keys(first).sort(), Object.keys(raw.mandate).sort());
  assert.deepEqual([first.risk_per_trade_pct, first.max_signal_age_ms, first.cooldown_ms, first.strategy.tp_allocation_pct], ["1", 60_000, 14_400_000, ["50", "50"]]);
  assert.equal(parseNumber("0.12345678901234"), null, "too long to sign");
});

test("a template shows every hidden character, with the same value", () => {
  const template = { pattern: "\u2800close\u202E all\u200B\uFE0F\u00A0\u{E0041} é \n" };
  const text = prettyJson(template);
  assert.match(text, /\\u2800close\\u202e all\\u200b\\ufe0f\\u00a0\\udb40\\udc41 é \\n/);
  assert.deepEqual(JSON.parse(text), template);
  const d = channelFixture("demo", CHANNELS[1]);
  d.versions[0].diff[0].to = "a\u202Eb";
  assert.equal(readChannelDetail(d, CHANNELS[1]).versions[0].diff[0].to, '"a\\u202eb"');
});

test("a first signature lists every limit and choice, a later one what changes", () => {
  const form = defaultForm("production");
  const first = signSummary(form, null);
  assert.equal(first.length, LIMIT_FIELDS.length + 4);
  for (const f of LIMIT_FIELDS) assert.ok(first.some((l) => l.startsWith(`${f.label}: `)), f.label);
  assert.match(first.join("\n"), /Stop slippage: 100 bps[^]*Length of the break: 240 min[^]*Two entry prices: Split\nPercent closed at each target: 50 \/ 50 \/ 0 \/ 0 \/ 0; 0% keeps running\nTarget 1 moves the stop to entry: on\n"Trim some"/);
  assert.equal(signSummary(form, form).length, 6);
  const next = edit(form, (f) => { f.limits.stop_slippage_bps = "900"; f.tp1_moves_sl_to_entry = false; });
  assert.deepEqual(signSummary(next, form).slice(6), ["Stop slippage: 900 bps, was 100 bps", "Target 1 moves the stop to entry: off, was on"]);
});

test("the number of days is written in whole digits", () => {
  const issue = (days) => formIssues({ ...defaultForm("simulation"), days }).days;
  for (const ok of ["1", "30", " 7 "]) assert.equal(issue(ok), undefined, ok);
  for (const bad of ["1,0", "1.0", "0", "31", "", "1e1", "-1", "007"]) assert.ok(issue(bad), bad);
});

test("letters that are not Latin get a warning", () => {
  const warn = (pattern) => templateWarnings({ entry_patterns: [pattern] });
  assert.deepEqual(warn("Größe é long"), []);
  assert.match(warn("\u0412TC long")[0], /not Latin: \u0412 \(U\+0412\)/);
  assert.equal(warn("\uff22TC").length, 1);
});

test("a signature on its way outlives the page and belongs to one Home Node", async () => {
  let node = "a", finish;
  const signs = createSigns(() => node);
  const job = signs.run("x", "Approve version 3", "Done.", () => new Promise((_, no) => (finish = no)));
  assert.equal(signs.isBusy("x"), true);
  signs.clear("x");
  await signs.run("x", "Approve version 2", "Done.", async () => assert.fail("one at a time"));
  node = "b";
  assert.equal(signs.get("x"), null);
  finish("Core refused it");
  await job;
  assert.equal(signs.get("x"), null, "not shown for another Home Node");
  node = "a";
  assert.deepEqual(signs.get("x").note, { ok: false, text: "Approve version 3: Core refused it." });
  await signs.run("x", "Approve version 3", "Done.", async () => {});
  assert.deepEqual(signs.get("x").note, { ok: true, text: "Done." });
});

test("a channel only reads as stopped when Core confirms this channel", async () => {
  const stop = (answer) => stopCopying("12", async () => { if (answer.name) throw answer; return answer; });
  await stop({ status: "inactive", channel_id: "12" });
  const unknown = /may still open\. Refresh.*use Halt/;
  for (const a of [{ status: "inactive", channel_id: "13" }, { status: "active", channel_id: "12" }, {}, { name: "NetworkError" }, { name: "ApiError", status: 500 }]) {
    await assert.rejects(stop(a), (e) => unknown.test(e), JSON.stringify(a));
  }
  await assert.rejects(stop({ name: "ApiError", status: 429 }), (e) => /^Not stopped\. Too many requests.*use Halt/.test(e));
});

test("a signed or sent outcome keeps what Core answered with it", async () => {
  const signs = createSigns(() => "a");
  await signs.run("s", "Stop", "Stopped.", async () => ["Simulation: stopped."], "1");
  assert.deepEqual(signs.shown("s", { reported: "1", agrees: false, done: "Stopped." }).facts, ["Simulation: stopped."]);
  signs.report("s", "null");
  assert.deepEqual(signs.shown("s", { reported: "null", agrees: true, done: "Stopped." }), { ok: true, text: "Stopped.", facts: ["Simulation: stopped."] });
});

test("a success shows only while Core reports the state it led to", async () => {
  const signs = createSigns(() => "a");
  const run = (ok = true) => signs.run("x", "Resume live", "Live is resumed.", async () => { if (!ok) throw "Refused"; }, "h1");
  const see = (reported, agrees, done = "Live is resumed.") => { signs.report("x", reported); return signs.shown("x", { reported, agrees, done })?.text ?? null; };
  await run();
  assert.match(see("h1", false), /^Core confirmed it\. Refresh/, "the page is not read again yet");
  assert.equal(see(null, false), see("h1", false), "nor while it loads");
  assert.equal(see("h2", true), "Live is resumed.");
  assert.equal(see("h3", false), null, "halted again");
  assert.equal(see("h2", true), null, "and it does not come back");
  // The state changed again before the page was opened.
  await run();
  assert.equal(see("h3", false), null);
  await run();
  assert.equal(see("h4", true, "Version 4 is approved and active."), null, "about another version");
  // A failure stays, whatever Core reports.
  await run(false);
  for (const h of ["h1", "h2", "h3"]) assert.equal(see(h, h === "h2"), "Resume live: Refused.");
});

test("a stop says what it leaves open, and only until a new approval", async () => {
  const signs = createSigns(() => "a");
  const see = (active_version) => { const s = stopState({ name: "calls", active_version }); signs.report("stop", s.reported); return signs.shown("stop", s)?.text ?? null; };
  const before = stopState({ name: "calls", active_version: 2 });
  await signs.run("stop", "Stop", before.done, async () => {}, before.reported);
  const text = see(null);
  assert.ok(text.startsWith("Stopped copying calls. ") && STOP_FACTS.every((f) => text.includes(f)), text);
  assert.equal(see(3), null);
  assert.equal(see(null), null);
});

test("history says what was edited or forwarded", () => {
  const { messages } = readHistory(historyFixture("demo"));
  assert.ok(messages.some((m) => m.edited_at_ms !== null) && messages.some((m) => m.forwarded));
  assert.equal(readHistory(edit(historyFixture("demo"), (h) => delete h.messages[0].forwarded)), null);
});

test("signing is guarded; the Discord risk is on the add page", () => {
  const src = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8");
  const sign = src("components/copier/CopierSign.vue");
  assert.match(sign, /signer\.value \? props\.blocked : "This computer cannot sign\. Use Jarvis on a Mac with Touch ID\."/);
  assert.match(src("components/copier/CopierTemplate.vue"), /<section class="card td-col" :inert="signing"/);
  assert.match(sign, /reason\.value \|\| \(props\.live && !accepted\.value\)\) return;/);
  assert.match(src("components/copier/CopierTemplate.vue"), /if \(differs\.value \|\| !config\.value\) return/);
  assert.match(src("components/copier/CopierMandateForm.vue"), /if \(props\.unsaved\) return/);
  for (const f of ["CopierMandateForm", "CopierEnvCard"]) assert.match(src(`components/copier/${f}.vue`), /:live="env === 'production'"/);
  assert.match(src("views/TradingCopierAdd.vue"), /does not allow automated use of personal accounts and may suspend or delete yours/);
});
