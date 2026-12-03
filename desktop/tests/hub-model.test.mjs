import assert from "node:assert/strict";
import test from "node:test";

import {
  agentsCard,
  approvalsCard,
  availabilityFromError,
  failureText,
  contextCard,
  dailyCostSummary,
  dailyEur,
  deepLinkRoute,
  formatUptime,
  healthCard,
  integrationsCard,
  jobsCard,
  jobsWithMorning,
  memeCard,
  netWorthCard,
  netWorthSpark,
  nodeCard,
  originHost,
  readLiveHost,
  REST_REFRESH_MS,
  readServices,
  readSpend,
  relativeTime,
  runsCard,
  spendCard,
  sparkPoints,
  tileName,
  untilTime,
  waitingSummary,
} from "../src/hubModel.ts";
import { readJobList, readRuns } from "../src/jobs.ts";
import { readOverview } from "../src/memecoin.ts";
import { STALE_AFTER_MS } from "../src/trading.ts";

const NOW = Date.parse("2026-10-04T12:00:00Z");
const ago = (ms) => new Date(NOW - ms).toISOString();
const MIN = 60_000;
const DAY = 86_400_000;

test("relative time", () => {
  assert.equal(relativeTime(ago(10_000), NOW), "just now");
  assert.equal(relativeTime(ago(4 * MIN), NOW), "4m ago");
  assert.equal(relativeTime(ago(125 * MIN), NOW), "2h ago");
  assert.equal(relativeTime(ago(3 * DAY + 1), NOW), "3d ago");
  assert.equal(relativeTime("not a date", NOW), "");
  assert.equal(relativeTime(new Date(NOW + 5 * MIN).toISOString(), NOW), "just now");
});

test("future time", () => {
  const ahead = (ms) => new Date(NOW + ms).toISOString();
  assert.equal(untilTime(ahead(10_000), NOW), "now");
  assert.equal(untilTime(ago(5 * MIN), NOW), "now");
  assert.equal(untilTime(ahead(4 * MIN), NOW), "in 4m");
  assert.equal(untilTime(ahead(21 * 60 * MIN + 30 * MIN), NOW), "in 21h");
  assert.equal(untilTime(ahead(3 * DAY + 1), NOW), "in 3d");
  assert.equal(untilTime("not a date", NOW), "");
});

test("uptime formatting", () => {
  assert.equal(formatUptime(14 * 86_400 + 2 * 3600 + 59), "14d 2h");
  assert.equal(formatUptime(3 * 3600 + 12 * 60), "3h 12m");
  assert.equal(formatUptime(299), "4m");
  assert.equal(formatUptime(-5), "0m");
});

test("failed reads say why: older Core, sign-in, turned off, connection or Core error", () => {
  const error = (reason) => ({ state: "error", reason });
  assert.deepEqual(availabilityFromError({ name: "ApiError", status: 404 }), { state: "unsupported" });
  assert.deepEqual(availabilityFromError({ name: "ApiError", status: 405 }), { state: "unsupported" });
  assert.deepEqual(availabilityFromError({ name: "ApiError", status: 401 }), error("signin"));
  assert.deepEqual(availabilityFromError({ name: "ApiError", status: 403 }), error("forbidden"));
  assert.deepEqual(availabilityFromError({ name: "ApiError", status: 500 }), error("failed"));
  assert.deepEqual(availabilityFromError({ name: "ApiError", status: 503 }), error("failed"));
  assert.deepEqual(availabilityFromError({ name: "NetworkError" }), error("network"));
  // A refused native request (e.g. a path outside the proxy allowlist) is not
  // a connection problem.
  assert.deepEqual(availabilityFromError(new Error("authenticated API path is invalid")), error("failed"));
  assert.deepEqual(availabilityFromError(null), error("failed"));
});

test("only a network failure asks to check the connection", () => {
  assert.equal(failureText("network"), "Check the connection to your Home Node.");
  assert.equal(failureText("signin"), "Sign in again on the Core page.");
  assert.equal(failureText("forbidden", "Agent is turned off in Core."), "Agent is turned off in Core.");
  for (const reason of ["signin", "forbidden", "failed"]) {
    assert.doesNotMatch(failureText(reason), /connection/i);
    assert.doesNotMatch(agentsCard({ state: "error", reason }).lines.join(" "), /connection/i);
  }
  assert.deepEqual(agentsCard({ state: "error", reason: "network" }).lines, ["Unavailable", "Check the connection"]);
  assert.deepEqual(agentsCard({ state: "error", reason: "forbidden" }).lines, ["Unavailable", "Turned off in Core"]);
});

test("cards never invent numbers for missing data", () => {
  assert.deepEqual(agentsCard({ state: "unsupported" }).lines, ["Requires newer Core", ""]);
  assert.deepEqual(agentsCard({ state: "loading" }).lines, ["Loading…", ""]);
  assert.equal(agentsCard({ state: "error", reason: "network" }).tone, "warn");
  assert.deepEqual(agentsCard({ state: "ok", value: 1 }).lines, ["1 agent", "Configured on Core"]);
  assert.deepEqual(agentsCard({ state: "ok", value: 0 }), { lines: ["0 agents", "None configured"], tone: "idle" });
});

test("run, approval, integration and context summaries", () => {
  const sessions = { state: "ok", value: [{ state: "active" }, { state: "active" }, { state: "completed" }] };
  assert.deepEqual(runsCard(sessions), { lines: ["2 active", ""], tone: "ok" });
  assert.equal(runsCard({ state: "ok", value: [{ state: "completed" }] }).tone, "idle");
  assert.deepEqual(runsCard({ state: "unsupported" }).lines, ["Requires newer Core", ""]);
  assert.deepEqual(approvalsCard({ state: "ok", value: [{}] }), { lines: ["1 waiting", ""], tone: "warn" });
  assert.deepEqual(approvalsCard({ state: "ok", value: [] }), { lines: ["0 waiting", ""], tone: "idle" });
  assert.equal(approvalsCard({ state: "error", reason: "network" }).lines[0], "Unavailable");

  const registry = { state: "ok", value: { software: [{ name: "git", present: true }, { name: "ollama", present: false }] } };
  assert.deepEqual(integrationsCard(registry), { lines: ["1 of 2 present", "1 missing"], tone: "warn" });

  assert.deepEqual(contextCard({ state: "ok", value: [{}, {}] }).lines, ["2 devices linked", "Modes not yet available"]);
});

test("health card follows Core reachability", () => {
  assert.equal(healthCard(false, { state: "loading" }).tone, "error");
  assert.deepEqual(healthCard(true, { state: "ok", value: {} }).lines, ["Core ready", "Live vitals need newer Core"]);
  const live = { cpu_percent: 12.4, memory_total_bytes: 1, memory_used_bytes: 1, uptime_seconds: 90_000 };
  assert.deepEqual(healthCard(true, { state: "ok", value: { live_host: live } }).lines, ["Up 1d 1h", "Core ready · CPU 12%"]);
});

test("footer shows only the origin host", () => {
  assert.equal(originHost("https://jarvis.home.example:8443"), "jarvis.home.example:8443");
  assert.equal(originHost(null), "");
  assert.equal(originHost("not a url"), "");
});

test("deep links: only the two supported links map to a route", () => {
  assert.equal(deepLinkRoute("jarvis://approvals/pairing"), "/");
  assert.equal(deepLinkRoute("JARVIS://Health/usage"), "/health?node=usage");
  assert.equal(deepLinkRoute("jarvis://health/usage?approve=1"), "/health?node=usage");
  assert.equal(deepLinkRoute("jarvis://approvals/pairing/approve"), null);
  assert.equal(deepLinkRoute("jarvis://approvals"), null);
  assert.equal(deepLinkRoute("jarvis://health/models"), null);
  assert.equal(deepLinkRoute("https://approvals/pairing"), null);
  assert.equal(deepLinkRoute("not a url"), null);
});


// --- Overview tiles (mirrors Android HubModelTest / iOS HubModelTests) ---------

const at = (minutesAgo) => new Date(NOW - minutesAgo * MIN).toISOString();
const ok = (value) => ({ state: "ok", value });
const failed = (reason) => ({ state: "error", reason });
const LOADING = { state: "loading" };
const toneStatus = (t) => [t.tone, t.status];

test("every tile shows loading, an older Core and a failed read the same way", () => {
  const tiles = [(s) => netWorthCard(s, NOW), (s) => memeCard(s, NOW), (s) => jobsCard(s, LOADING, NOW), (s) => spendCard(s)];
  for (const tile of tiles) {
    assert.deepEqual(toneStatus(tile(LOADING)), ["idle", "Loading"]);
    assert.equal(tile({ state: "unsupported" }).status, "Requires newer Core");
    const f = tile(failed("network"));
    assert.deepEqual(toneStatus(f), ["warn", "Unavailable"]);
    assert.equal(f.value, "—");
    assert.equal(f.context, "Check the connection to your Home Node.");
  }
  // Paper stays on the memecoin tile in every state.
  assert.equal(memeCard(failed("failed"), NOW).badge, "Paper");
  assert.equal(memeCard(LOADING, NOW).badge, "Paper");
});

const total = (parts, partial = false, sum = "1234.5") => ok({ as_of: at(1), base_currency: "EUR", total: sum, parts, partial });

test("net worth names the parts, a missing part and a stale part", () => {
  const ibkr = { source: "IBKR", value: "1000", as_of: at(2) };
  const crypto = { source: "crypto", value: "234.5", as_of: at(20) };
  const fine = netWorthCard(total([ibkr, crypto]), NOW);
  assert.equal(fine.value, "€1,234.50");
  assert.equal(fine.context, "IBKR + Crypto · updated 1m ago");
  assert.deepEqual(toneStatus(fine), ["ok", "Up to date"]);

  const partial = netWorthCard(total([ibkr], true, "1000"), NOW);
  assert.equal(partial.value, "€1,000.00");
  assert.equal(partial.context, "Without Crypto: no value right now.");
  assert.deepEqual(toneStatus(partial), ["warn", "Partial"]);
  assert.equal(netWorthCard(total([crypto], true), NOW).context, "Without IBKR: no value right now.");
  const nothing = netWorthCard(total([], true, "0"), NOW);
  assert.deepEqual([nothing.value, nothing.context], ["—", "No part has a value right now."]);

  const empty = netWorthCard(total([], false, "0"), NOW);
  assert.deepEqual(toneStatus(empty), ["idle", "Not set up"]);
  assert.equal(empty.context, "Connect IBKR or add a crypto wallet.");

  // IBKR is stale after 10 minutes, the wallets after an hour (Core's own limit).
  const oldIbkr = netWorthCard(total([{ ...ibkr, as_of: at(11) }, crypto]), NOW);
  assert.deepEqual(toneStatus(oldIbkr), ["warn", "Stale"]);
  assert.equal(oldIbkr.context, "IBKR value from 11m ago.");
  assert.equal(netWorthCard(total([ibkr, { ...crypto, as_of: at(61) }]), NOW).status, "Stale");
  const noTime = netWorthCard(total([{ ...ibkr, as_of: "not a time" }]), NOW);
  assert.deepEqual([noTime.status, noTime.context], ["Stale", "IBKR value has no time."]);
});

test("the net worth line needs two readable points and says the change", () => {
  const history = (...values) => ok({
    source: "IBKR", as_of: at(1), range: "1M", base_currency: "EUR",
    points: values.map((value, i) => ({ t: `2026-09-0${i + 1}T00:00:00Z`, value })),
  });
  const spark = netWorthSpark(history("1000", "x", "1048"));
  assert.deepEqual(spark.values, [1000, 1048]);
  assert.equal(spark.caption, "IBKR, 1M");
  assert.equal(spark.summary, "IBKR value over 1 month: €1,000.00 to €1,048.00, +4.80%");
  assert.deepEqual(spark.rows, [{ when: "Sep 1, 2026", text: "€1,000.00" }, { when: "Sep 3, 2026", text: "€1,048.00" }]);
  assert.equal(netWorthSpark(history("1000")), null);
  assert.equal(netWorthSpark(failed("failed")), null);

  assert.equal(sparkPoints([1, 3, 2], 100, 20), "0,20 50,0 100,10");
  assert.equal(sparkPoints([5, 5], 100, 20), "0,10 100,10");
  assert.equal(sparkPoints([5], 100, 20), "");
});

const GATE = {
  closed_trades: 12, min_closed_trades: 30, duration_days: 5, min_duration_days: 28, trading_days: 4, min_trading_days: 7,
  net_result_usd: "3.2", net_expectancy_usd: "0.26", enough_trades: false, enough_time: false, enough_days: false,
  positive_expectancy: true, passed: false,
};
function meme({ enabled = true, running = true, paused = false, report = true, stuck = false, asOf = at(0), passed = false } = {}) {
  const position = {
    mint: "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU", strategy_version: 3, tokens: "10", cost_usd: "20", value_usd: "21",
    opened_at: at(30), exit_failures: stuck ? 3 : 0, stuck,
  };
  const body = { mode: "paper", enabled, running, paused, paused_at: null, last_error: null, resume: "x" };
  if (report) {
    Object.assign(body, {
      strategy_version: 3, as_of: asOf, stake_usd: "100", equity_usd: "103.2",
      pnl: { realised_usd: "3", unrealised_usd: "1", failed_tx_fees_usd: "0.5", ai_cost_usd: "0.3", net_usd: "3.2" },
      open_positions: [position], gate: { ...GATE, passed },
      goal: { multiple_target: "2", multiple: null, fraction_to_goal: null, remaining_usd: null, reached: null },
    });
  }
  const read = readOverview(body);
  assert.ok(read, "fixture passes the guard");
  return ok(read);
}

test("the memecoin tile is paper money with its gate, and one quiet line when off", () => {
  const running = memeCard(meme(), NOW);
  assert.equal(running.value, "$103.20");
  assert.equal(running.context, "Net +$3.20 on $100.00 · 12 of 30 trades");
  assert.deepEqual(toneStatus(running), ["ok", "Running"]);
  assert.equal(running.badge, "Paper");
  assert.ok(!running.quiet);
  assert.equal(memeCard(meme({ passed: true }), NOW).context, "Net +$3.20 on $100.00 · gate passed");

  const off = memeCard(meme({ enabled: false, running: false, report: false }), NOW);
  assert.equal(off.quiet, true);
  assert.equal(off.context, "Paper trading is off.");
  assert.equal(off.badge, "Paper");

  assert.deepEqual(toneStatus(memeCard(meme({ stuck: true }), NOW)), ["warn", "1 stuck"]);
  assert.deepEqual(toneStatus(memeCard(meme({ paused: true, stuck: true }), NOW)), ["warn", "Paused"]);
  assert.deepEqual(toneStatus(memeCard(meme({ running: false }), NOW)), ["error", "Not running"]);
  assert.deepEqual(toneStatus(memeCard(meme({ asOf: at(30) }), NOW)), ["warn", "Stale"]);
  const starting = memeCard(meme({ report: false }), NOW);
  assert.deepEqual([starting.value, starting.status], ["—", "Starting"]);
  assert.equal(starting.context, "No report yet. A tick runs every minute.");
});

const GB = 1024 ** 3;
const disk = (used) => ({ label: "system", state: used === null ? "unknown" : "ok", total_bytes: 100 * GB, free_bytes: (100 - (used ?? 0)) * GB, ...(used === null ? {} : { used_percent: used }) });
const services = (states, used = 61) => ok({ services: states.map((state, i) => ({ label: `Unit ${i}`, unit: `u${i}.service`, state })), disks: [disk(used)] });
const registry = ({ cpu = 12, memUsed = 48 } = {}) =>
  ok({ live_host: { sampled_at: 0, cpu_percent: cpu, memory_total_bytes: 100 * GB, memory_used_bytes: memUsed * GB, uptime_seconds: 3 * 86_400 + 2 * 3600 } });

test("the Home Node tile takes the worst finding as its tone and says what it is", () => {
  const fine = nodeCard(true, services(["active", "inactive"]), registry());
  assert.equal(fine.value, "3d 2h");
  assert.equal(fine.context, "Uptime · CPU 12% · Memory 48% · Disk 61%");
  assert.deepEqual(toneStatus(fine), ["ok", "All OK"]);

  assert.deepEqual(toneStatus(nodeCard(false, services(["active"]), registry())), ["error", "Core not ready"]);
  assert.deepEqual(toneStatus(nodeCard(true, services(["failed", "failed"]), registry())), ["error", "2 services failed"]);
  assert.deepEqual(toneStatus(nodeCard(true, services(["active"], 85), registry())), ["warn", "Disk system filling up"]);
  // The worst wins over an earlier, milder finding.
  assert.deepEqual(toneStatus(nodeCard(true, services(["active"], 85), registry({ memUsed: 95 }))), ["error", "Memory at 95%"]);
  assert.deepEqual(toneStatus(nodeCard(true, services(["active"]), registry({ cpu: 81 }))), ["warn", "CPU at 81%"]);

  assert.deepEqual(toneStatus(nodeCard(null, LOADING, LOADING)), ["idle", "Loading"]);
  // One failed read keeps what the others say.
  const partial = nodeCard(true, failed("failed"), registry({ cpu: null }));
  assert.deepEqual(toneStatus(partial), ["warn", "Some readings unavailable"]);
  assert.equal(partial.context, "Uptime · Memory 48%");
  // No answer at all is the connection, not Core: an offline app never reads "Core not ready".
  const offline = failed("network");
  for (const ready of [null, false]) {
    const unreachable = nodeCard(ready, offline, offline);
    assert.deepEqual(toneStatus(unreachable), ["warn", "Home Node unreachable"]);
    assert.equal(unreachable.context, "Check the connection to your Home Node.");
  }
  assert.equal(nodeCard(true, offline, offline).status, "Some readings unavailable");
  assert.equal(nodeCard(false, offline, registry()).status, "Core not ready");
  const none = nodeCard(true, { state: "unsupported" }, ok({}));
  assert.deepEqual([none.value, none.context, none.status], ["—", "No live readings", "All OK"]);
  assert.equal(nodeCard(true, services(["active"], null), ok({})).context, "No live readings");
});

const MORNING = "0b6f3c2e-8d1a-4f5e-9c3b-2a1d0e9f8c71";
const job = (id, kind, { enabled = true, next = null, failures = 0, reason = null, title = null } = {}) => ({
  id, kind, cadence: "daily", at_minute: 420, enabled, revision: 1, params: title ? { title } : {},
  next_run_at: next, failure_count: failures, paused_reason: reason,
});
const jobs = (list, status = "ok") => ok(readJobList({ status, time_zone: "Europe/Amsterdam", jobs: list }));
function morningRun(status, { priorities = 0, summary = null } = {}) {
  const runs = readRuns({ runs: [{
    id: "0b6f3c2e-8d1a-4f5e-9c3b-2a1d0e9f8c79", job_id: MORNING, kind: "health_review", slot_at: at(120), trigger: "schedule",
    status, error_code: null, summary, summary_source: "deterministic",
    priorities: Array.from({ length: priorities }, (_, i) => ({ ref: `a${i + 1}`, rank: i + 1, reason: "r" })),
    started_at: at(120), finished_at: at(119),
  }] });
  return ok(runs[0] ?? null);
}
const ahead = (hours) => new Date(NOW + hours * 3_600_000).toISOString();

test("the jobs tile says what runs next, what is paused and how the morning check went", () => {
  const list = jobs([
    job(MORNING, "health_review", { next: ahead(9) }),
    job("0b6f3c2e-8d1a-4f5e-9c3b-2a1d0e9f8c72", "reminder", { next: ahead(30), title: "Bins" }),
    job("0b6f3c2e-8d1a-4f5e-9c3b-2a1d0e9f8c73", "prompt", { enabled: false, title: "News" }),
  ]);
  assert.equal(list.value.jobs.length, 3);
  const fine = jobsCard(list, morningRun("ok", { priorities: 3, summary: "Nothing   urgent." }), NOW);
  assert.equal(fine.value, "2");
  assert.equal(fine.context, "Next: Morning check in 9h · 1 paused");
  assert.deepEqual(toneStatus(fine), ["ok", "On schedule"]);
  assert.equal(fine.note, "Morning check, 2h ago: OK · 3 priorities. Nothing urgent.");
  assert.equal(jobsCard(list, morningRun("failed"), NOW).note, "Morning check, 2h ago: Failed");
  assert.deepEqual(toneStatus(jobsCard(list, morningRun("failed"), NOW)), ["warn", "Morning check failed"]);
  assert.equal(jobsCard(list, ok(null), NOW).note, undefined);
  assert.equal(jobsCard(list, failed("failed"), NOW).note, "Morning check: latest run unavailable.");

  const failing = jobs([
    job(MORNING, "reminder", { failures: 1 }),
    job("0b6f3c2e-8d1a-4f5e-9c3b-2a1d0e9f8c72", "prompt", { enabled: false, reason: "paused_after_failures" }),
  ]);
  assert.deepEqual(toneStatus(jobsCard(failing, ok(null), NOW)), ["warn", "1 paused after failures"]);
  assert.equal(jobsCard(failing, ok(null), NOW).context, "Nothing scheduled · 1 paused");

  const none = jobsCard(jobs([]), ok(null), NOW);
  assert.deepEqual([none.value, none.context], ["0", "No jobs yet."]);
  assert.equal(jobsCard(jobs([], "not_configured"), ok(null), NOW).status, "Not running");
  // A long summary is cut at a word.
  const long = jobsCard(list, morningRun("ok", { summary: "word ".repeat(60) }), NOW).note;
  assert.ok(long.endsWith("word…") && long.length < 200, long);
});

test("the morning check run is read only when there is a morning check", async () => {
  const asked = [];
  const run = morningRun("ok").value;
  const newest = async (id) => { asked.push(id); return ok([run]); };
  const withCheck = jobs([job(MORNING, "health_review"), job("0b6f3c2e-8d1a-4f5e-9c3b-2a1d0e9f8c72", "reminder")]);
  const [list, morning] = await jobsWithMorning(async () => withCheck, newest);
  assert.equal(list, withCheck);
  assert.equal(morning.value.status, "ok");
  assert.deepEqual(asked, [MORNING]);

  asked.length = 0;
  assert.deepEqual((await jobsWithMorning(async () => jobs([job(MORNING, "reminder")]), newest))[1], ok(null));
  const offline = failed("network");
  assert.deepEqual(await jobsWithMorning(async () => offline, newest), [offline, offline]);
  assert.deepEqual((await jobsWithMorning(async () => ({ state: "unsupported" }), newest))[1], { state: "unsupported" });
  assert.deepEqual(asked, []);
  // A failed run read stays its own failure; no run yet is ok(null).
  assert.deepEqual((await jobsWithMorning(async () => withCheck, async () => offline))[1], offline);
  assert.deepEqual((await jobsWithMorning(async () => withCheck, async () => ok([])))[1], ok(null));
});

const usage = (fields) => ok(readSpend({ budget_eur: 0, spent_eur: 0, remaining_eur: 0, over_budget: false, ...fields }));

test("the AI spend tile compares with the monthly budget", () => {
  const fine = spendCard(usage({ budget_eur: 50, spent_eur: 12.4, remaining_eur: 37.6 }));
  assert.equal(fine.value, "€12.40");
  assert.equal(fine.context, "€37.60 left of €50.00 this month");
  assert.deepEqual(toneStatus(fine), ["ok", "Within budget"]);
  assert.deepEqual(toneStatus(spendCard(usage({ budget_eur: 50, spent_eur: 41, remaining_eur: 9, above_soft_budget: true }))), ["warn", "Above soft budget"]);
  const over = spendCard(usage({ budget_eur: 50, spent_eur: 52, remaining_eur: -2, over_budget: true, above_soft_budget: true }));
  assert.deepEqual(toneStatus(over), ["error", "Over budget"]);
  assert.equal(over.context, "The €50.00 budget is used up.");
  // A negative remainder never shows as money left.
  assert.equal(spendCard(usage({ budget_eur: 50, spent_eur: 50, remaining_eur: -0.01 })).context, "€0.00 left of €50.00 this month");
  assert.deepEqual(toneStatus(spendCard(usage({ spent_eur: 1 }))), ["idle", "No budget"]);
});

test("usage guard: missing totals fail the read, unreadable days are left out", () => {
  assert.equal(readSpend(null), null);
  assert.equal(readSpend({ budget_eur: 50, spent_eur: "12", remaining_eur: 38, over_budget: false }), null);
  assert.equal(readSpend({ budget_eur: 50, spent_eur: 12, remaining_eur: 38 }), null);
  const u = readSpend({ budget_eur: 50, spent_eur: 12, remaining_eur: 38, over_budget: false, daily: [{ day: "2026-10-01", spent_eur: 1 }, { day: 3 }, null] });
  assert.deepEqual(u.daily, [{ day: "2026-10-01", spent_eur: 1 }]);
  assert.deepEqual(readSpend({ budget_eur: 50, spent_eur: 12, remaining_eur: 38, over_budget: false }).daily, []);
});

test("vitals guards: unreadable services fail, an unreadable live host counts as none", () => {
  const body = { services: [{ label: "Core", unit: "jarvis.service", state: "active" }], disks: [disk(61)] };
  assert.deepEqual(readServices(body), body);
  assert.equal(readServices({ services: [null], disks: [] }), null);
  assert.equal(readServices({ services: [], disks: [{ label: "x" }] }), null);
  assert.equal(readServices([]), null);
  const odd = readServices({ services: [], disks: [{ ...disk(61), used_percent: "61", total_bytes: null }] });
  assert.equal(odd.disks[0].used_percent, undefined);
  assert.equal(odd.disks[0].total_bytes, undefined);
  assert.equal(odd.disks[0].free_bytes, 39 * GB);
  const live = registry().value;
  assert.deepEqual(readLiveHost(live), live);
  assert.deepEqual(readLiveHost({ live_host: { uptime_seconds: "1" } }), {});
  assert.deepEqual(readLiveHost({ software: [] }), {});
  assert.equal(readLiveHost(null), null);
});

test("daily cost bars: amounts and their spoken summary", () => {
  assert.equal(dailyEur(1.234), "€1.23");
  assert.equal(dailyEur(0.0012), "€0.0012");
  assert.equal(dailyEur(0.005), "€0.005");
  assert.equal(dailyEur(0), "€0.00");
  assert.equal(dailyCostSummary([]), "No spend recorded this calendar month.");
  assert.equal(dailyCostSummary([{ day: "2026-10-01", spent_eur: 0 }]), "No spend recorded this calendar month.");
  assert.equal(
    dailyCostSummary([{ day: "2026-10-01", spent_eur: 1.5 }, { day: "2026-10-02", spent_eur: 2 }, { day: "2026-10-03", spent_eur: 2 }]),
    "€5.50 spent this calendar month over 3 days with usage, highest day €2.00 on 2026-10-02.",
  );
});

test("waiting on you lists agent actions and pairing requests, never a false zero", () => {
  const two = waitingSummary(ok([{ action: "Write a file" }]), [{ device_name: "Pixel" }, { device_name: "iPad" }]);
  assert.deepEqual(two, { count: 3, lines: ["Write a file", "Pixel wants to pair"], empty: "" });
  assert.deepEqual(waitingSummary(ok([]), []), { count: 0, lines: [], empty: "Nothing is waiting for you." });
  assert.equal(waitingSummary(LOADING, []).empty, "Loading…");
  assert.equal(waitingSummary(failed("network"), []).empty, "Agent approvals are unavailable right now.");
  // A pairing request still shows when the agent read failed.
  assert.deepEqual(waitingSummary(failed("network"), [{ device_name: "Pixel" }]).lines, ["Pixel wants to pair"]);
});

test("a tile link has one name with every visible line and the chart summary", () => {
  const tile = memeCard(meme(), NOW);
  assert.equal(tileName(tile), "Memecoin. Paper. $103.20. Net +$3.20 on $100.00 · 12 of 30 trades. Running");
  assert.equal(tileName(memeCard(LOADING, NOW)), "Memecoin. Paper. Loading");
  assert.equal(tileName(memeCard(meme({ report: false }), NOW)), "Memecoin. Paper. No report yet. A tick runs every minute. Starting");
  assert.match(tileName(netWorthCard(total([]), NOW), "IBKR value over 1 month"), /Not set up\. IBKR value over 1 month$/);
});

test("the Overview reloads its other reads well before they would turn stale", () => {
  assert.ok(REST_REFRESH_MS > 0 && REST_REFRESH_MS * 3 <= STALE_AFTER_MS);
});
