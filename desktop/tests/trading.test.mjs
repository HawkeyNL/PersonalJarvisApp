import assert from "node:assert/strict";
import test from "node:test";

import {
  STALE_AFTER_MS, ageText, changePercent, chartNumber, dataState, decimalSign, errorText, failureState, formatDecimal, formatMoney, ibkrLinkState,
  LIMITS, allocationSlices, changeRatio, cryptoShare, formatPercent, formatPrice, movingAverage, notConnectedText, parseConid, rangeChange, rangeChangeText, rangeName,
  readBars, readHistory, showToday, unrealisedPnl, unrealisedText,
  readPortfolio, signTone, skippedText, sourceLabel,
  SEVERITY_LABEL, SEVERITY_TONE, STATUS_LIMITS, clockTime, ibkrStatusFacts, ibkrStatusState, loadIbkrStatusWith, readIbkrStatus,
} from "../src/trading.ts";
import { availabilityFromError } from "../src/hubModel.ts";
import { barsFixture, historyFixture, portfolioFixture } from "../src/tradingFixtures.ts";

test("decimal strings format exactly, without floats", () => {
  assert.equal(formatDecimal("1234567.891"), "1,234,567.891");
  assert.equal(formatDecimal("0.1", { places: 2 }), "0.10");
  // 0.1 + 0.2 style float errors cannot happen: the digits are rounded as text.
  assert.equal(formatDecimal("1.005", { places: 2 }), "1.01");
  assert.equal(formatDecimal("9999999999999999.995", { places: 2 }), "10,000,000,000,000,000.00");
  assert.equal(formatDecimal("-0.004", { places: 2 }), "0.00");
  assert.equal(formatDecimal("12.50", { sign: true }), "+12.50");
  assert.equal(formatDecimal("-3", { sign: true }), "−3");
  assert.equal(formatDecimal("0.00010000", { maxPlaces: 8 }), "0.0001");
  assert.equal(formatDecimal("007"), "7");
  for (const bad of [undefined, null, "", "1e5", "1,000", "NaN", 12.5, " -", "--1"]) {
    assert.equal(formatDecimal(bad), "—", String(bad));
  }
});

test("money follows the currency and keeps its sign", () => {
  assert.equal(formatMoney("23820", "EUR"), "€23,820.00");
  assert.equal(formatMoney("-63.1", "EUR", { sign: true }), "−€63.10");
  assert.equal(formatMoney("101.6", "EUR", { sign: true }), "+€101.60");
  assert.equal(formatMoney("0.00", "EUR", { sign: true }), "€0.00");
  assert.equal(formatMoney("176.4", "USD"), "$176.40");
  assert.equal(formatMoney("2850.4", "JPY"), "¥2,850");
  assert.equal(formatMoney("0.000000412", "EUR", { places: 9 }), "€0.000000412");
  assert.equal(formatMoney("128456789012.34", "EUR"), "€128,456,789,012.34");
  assert.equal(formatMoney("10", "CHF"), "10.00 CHF");
  assert.equal(formatMoney("10", "not-a-code"), "10.00 not-a-code");
  assert.equal(formatMoney("10", ""), "10.00");
  assert.equal(formatMoney(undefined, "EUR"), "—");
  assert.equal(formatPrice("0.00041200", "USD"), "$0.000412");
  assert.equal(formatPrice("176.40", "USD"), "$176.40");
  assert.equal(formatPrice("2850.00", "JPY"), "¥2,850");
});

test("percentages, signs and chart numbers", () => {
  assert.equal(formatPercent("0.43"), "+0.43%");
  assert.equal(formatPercent("-99.9"), "−99.90%");
  assert.equal(formatPercent(undefined), "—");
  assert.deepEqual(["-1", "0.000", "3", "x"].map(decimalSign), [-1, 0, 1, null]);
  assert.deepEqual(["-1", "0", "2", undefined].map(signTone), ["neg", "flat", "pos", "flat"]);
  assert.equal(chartNumber("176.40"), 176.4);
  assert.equal(chartNumber("abc"), null);
  assert.equal(changePercent("100", "104.8"), "+4.80%");
  assert.equal(changePercent("0", "1"), "—");
  assert.equal(changeRatio("100", "95"), "-5.00");
  assert.equal(signTone(changeRatio("100", "95")), "neg");
  assert.equal(changeRatio(undefined, "1"), null);
  // A non-string currency never throws.
  for (const currency of [undefined, null, 42, {}]) assert.equal(formatMoney("1", currency), "1.00");
});

test("moving average waits for n bars and skips gaps", () => {
  assert.deepEqual(movingAverage([1, 2, 3, 4], 2), [null, 1.5, 2.5, 3.5]);
  assert.deepEqual(movingAverage([1, null, 3, 5], 2), [null, null, null, 4]);
  assert.deepEqual(movingAverage([1, 2], 50), [null, null]);
});

test("labels name the source and the delay", () => {
  assert.equal(sourceLabel({ source: "IBKR", delay_minutes: 15 }), "IBKR · delayed 15 min");
  assert.equal(sourceLabel({ source: "IBKR", delay_minutes: 0 }), "IBKR · real time");
  // Missing or nonsense delay is never shown as real time.
  for (const delay_minutes of [undefined, null, -1, NaN, Infinity, "15"]) {
    assert.equal(sourceLabel({ source: "IBKR", delay_minutes }), "IBKR · delay unknown", String(delay_minutes));
  }
  assert.equal(ageText(3 * 3_600_000), "3 h");
  assert.equal(ageText(Infinity), "an unknown time");
});

test("failed reads: not connected for 404/405/501/503 and no answer, else an error", () => {
  const api = (status) => ({ name: "ApiError", status });
  assert.deepEqual(failureState(api(404)), { kind: "not-connected", reason: "no-api" });
  assert.deepEqual(failureState(api(405)), { kind: "not-connected", reason: "no-api" });
  assert.deepEqual(failureState(api(501)), { kind: "not-connected", reason: "no-api" });
  assert.deepEqual(failureState(api(503)), { kind: "not-connected", reason: "not-synced" });
  assert.deepEqual(failureState({ name: "NetworkError" }), { kind: "not-connected", reason: "unreachable" });
  assert.deepEqual(failureState(api(401)), { kind: "error", reason: "signin" });
  assert.deepEqual(failureState(api(500)), { kind: "error", reason: "failed" });
  assert.deepEqual(failureState(new Error("boom")), { kind: "error", reason: "failed" });
  // Every not-connected reason tells the owner what to do.
  for (const reason of ["no-api", "not-synced", "unreachable"]) {
    const { title, detail } = notConnectedText(reason);
    assert.ok(detail.length > 40, reason);
    // Core reaches IBKR through its own broker now: never send the owner to a gateway.
    assert.doesNotMatch(title + detail, /gateway|client portal/i, reason);
  }
  assert.match(notConnectedText("no-api").title, /Not connected to IBKR yet/);
  assert.match(notConnectedText("not-synced").title, /IBKR not connected yet/);
});

test("bars: 404 means the instrument is no longer held, not a missing API", () => {
  const api = (status) => ({ name: "ApiError", status });
  assert.deepEqual(failureState(api(404), true), { kind: "error", reason: "not-held" });
  assert.match(errorText("not-held"), /no longer in your portfolio/);
  // Everything else classifies as for any other read.
  assert.deepEqual(failureState(api(503), true), { kind: "not-connected", reason: "not-synced" });
  assert.deepEqual(failureState(api(405), true), { kind: "not-connected", reason: "no-api" });
  assert.deepEqual(failureState(api(400), true), { kind: "error", reason: "failed" });
  assert.deepEqual(failureState(api(500), true), { kind: "error", reason: "failed" });
});

test("IBKR link state comes from the portfolio read", () => {
  const p = { source: "IBKR", as_of: "2026-11-01T12:00:00Z" };
  assert.deepEqual(ibkrLinkState({ kind: "loading" }), ["idle", "Loading…"]);
  assert.deepEqual(ibkrLinkState({ kind: "data", data: p }), ["ok", "Connected"]);
  assert.deepEqual(ibkrLinkState({ kind: "empty", data: p }), ["ok", "Connected"]);
  assert.deepEqual(ibkrLinkState({ kind: "stale", data: p, ageMs: 3_600_000, empty: false }), ["warn", "Connected, sync is old"]);
  assert.deepEqual(ibkrLinkState({ kind: "not-connected", reason: "not-synced" }), ["warn", "Not connected"]);
  assert.deepEqual(ibkrLinkState({ kind: "not-connected", reason: "no-api" }), ["idle", "Requires newer Core"]);
  assert.deepEqual(ibkrLinkState({ kind: "not-connected", reason: "unreachable" }), ["warn", "Unavailable"]);
  assert.deepEqual(ibkrLinkState({ kind: "error", reason: "failed" }), ["warn", "Unavailable"]);
});

test("successful reads: empty, data or stale", () => {
  const now = Date.parse("2026-11-01T12:00:00Z");
  const at = (ms) => ({ source: "IBKR", delay_minutes: 15, as_of: new Date(now - ms).toISOString(), items: [1] });
  const isEmpty = (d) => d.items.length === 0;
  assert.equal(dataState(at(60_000), isEmpty, now).kind, "data");
  assert.equal(dataState({ ...at(0), items: [] }, isEmpty, now).kind, "empty");
  // Stale wins over empty, and keeps the emptiness for the screen.
  assert.deepEqual(dataState({ ...at(STALE_AFTER_MS + 1), items: [] }, isEmpty, now), { kind: "stale", data: { ...at(STALE_AFTER_MS + 1), items: [] }, ageMs: STALE_AFTER_MS + 1, empty: true });
  const stale = dataState(at(STALE_AFTER_MS + 1), isEmpty, now);
  assert.equal(stale.kind, "stale");
  assert.equal(stale.ageMs, STALE_AFTER_MS + 1);
  assert.equal(dataState({ ...at(0), as_of: "garbage" }, isEmpty, now).kind, "stale");
});

test("unrealised P&L sums exactly and counts positions without a value", () => {
  const u = unrealisedPnl([{ unrealized_pnl: "1712.40" }, { unrealized_pnl: "-63.1" }, {}, { unrealized_pnl: "x" }, { unrealized_pnl: "0.005" }]);
  assert.deepEqual(u, { sum: "1649.305", counted: 3, missing: 2 });
  assert.equal(unrealisedText(u), "Calculation: 3 of 5 positions; 2 have no value");
  // Floats would give 0.30000000000000004.
  assert.equal(unrealisedPnl([{ unrealized_pnl: "0.1" }, { unrealized_pnl: "0.2" }]).sum, "0.3");
  assert.equal(unrealisedPnl([{ unrealized_pnl: "-0.5" }, { unrealized_pnl: "0.25" }]).sum, "-0.25");
  assert.equal(unrealisedText(unrealisedPnl([{ unrealized_pnl: "1" }])), "Calculation: sum of 1 position");
  assert.equal(unrealisedText(unrealisedPnl([{ unrealized_pnl: "1" }, {}])), "Calculation: 1 of 2 positions; 1 has no value");
  assert.deepEqual(unrealisedPnl([{}]), { sum: null, counted: 0, missing: 1 });
  assert.equal(unrealisedText(unrealisedPnl([{}])), "Calculation: no position has a value");
  assert.equal(unrealisedText(unrealisedPnl([])), "Calculation: no positions");
  // Positions Core left out (not in the base currency) are in no sum: say so.
  assert.equal(unrealisedText(u, 2, "EUR"), "Calculation: 3 of 5 positions; 2 have no value; 2 not in EUR left out");
  assert.equal(unrealisedText(unrealisedPnl([{ unrealized_pnl: "1" }]), 1, "EUR"), "Calculation: sum of 1 position; 1 not in EUR left out");
  assert.equal(unrealisedText(unrealisedPnl([{ unrealized_pnl: "1" }]), undefined, "EUR"), "Calculation: sum of 1 position");
});

test("range change: exact amount and percent, none without two points", () => {
  assert.deepEqual(rangeChange([{ value: "21000.00" }, { value: "20500" }, { value: "22008.5" }]), { amount: "1008.50", ratio: "4.80" });
  assert.deepEqual(rangeChange([{ value: "100" }, { value: "99.9" }]), { amount: "-0.1", ratio: "-0.10" });
  assert.deepEqual(rangeChange([{ value: "0" }, { value: "5" }]), { amount: "5", ratio: null });
  assert.equal(rangeChange([]), null);
  assert.equal(rangeChange([{ value: "1" }]), null);
  // The raw points go in: an unreadable first or last point gives no change.
  assert.equal(rangeChange([{ value: "x" }, { value: "5" }]), null);
  assert.equal(rangeChange([{ value: "5" }, { value: "1e3" }]), null);
  // Net liquidation includes deposits: the detail says so, and a zero start has no percent.
  assert.equal(rangeChangeText("4.80"), "+4.80% · net liquidation, incl. deposits");
  assert.equal(rangeChangeText(null), "Net liquidation, incl. deposits");
  assert.equal(rangeName("ALL"), "all time");
  assert.equal(rangeName("3M"), "3M");
});

test("Today shows only when Core sends a day result", () => {
  assert.equal(showToday({}), false);
  assert.equal(showToday({ day_pnl: "x" }), false);
  assert.equal(showToday({ day_pnl: "0.00" }), true);
  assert.equal(showToday({ day_pnl: "-12.3" }), true);
  assert.equal(showToday(portfolioFixture("core")), false);
  assert.equal(showToday(portfolioFixture("demo")), true);
});

test("allocation: top 5 weights plus Other, crypto scaled in from the total", () => {
  const positions = [["A", "40"], ["B", "5"], ["C", "20"], ["D", "10"], ["E", "8"], ["F", "6"], ["G", undefined], ["H", "-3"]]
    .map(([symbol, weight_pct]) => ({ symbol, weight_pct }));
  const slices = allocationSlices(positions);
  assert.deepEqual(slices.map((s) => s.label), ["A", "C", "D", "E", "F", "Other"]);
  assert.equal(slices.at(-1).kind, "other");
  assert.ok(Math.abs(slices.at(-1).pct - 16) < 1e-9);
  const withCrypto = allocationSlices(positions, 20);
  assert.deepEqual(withCrypto.map((s) => [s.label, Math.round(s.pct * 100) / 100]), [["A", 32], ["C", 16], ["D", 8], ["E", 6.4], ["F", 4.8], ["Crypto", 20], ["Other", 12.8]]);
  assert.deepEqual(allocationSlices([{ symbol: "A", weight_pct: "100" }]), [{ kind: "position", label: "A", pct: 100 }]);
  // Weights over 100 (negative cash) are scaled to 100 before crypto.
  const over = [{ symbol: "A", weight_pct: "80" }, { symbol: "B", weight_pct: "40" }];
  assert.deepEqual(allocationSlices(over).map((s) => [s.label, Math.round(s.pct * 100) / 100]), [["A", 66.67], ["B", 33.33]]);
  assert.deepEqual(allocationSlices(over, 20).map((s) => [s.label, Math.round(s.pct * 100) / 100]), [["A", 53.33], ["B", 26.67], ["Crypto", 20]]);
  assert.deepEqual(allocationSlices([{ symbol: "A" }]), []);
  assert.deepEqual(allocationSlices([]), []);
});

test("crypto share needs both the IBKR and the crypto part", () => {
  const part = (source, value) => ({ source, value, as_of: "2026-11-01T12:00:00Z" });
  assert.equal(cryptoShare({ total: "1000", parts: [part("IBKR", "750"), part("crypto", "250")] }), 25);
  assert.equal(cryptoShare({ total: "250", parts: [part("crypto", "250")] }), null);
  assert.equal(cryptoShare({ total: "750", parts: [part("IBKR", "750")] }), null);
  assert.equal(cryptoShare({ total: "0", parts: [part("IBKR", "0"), part("crypto", "0")] }), null);
  assert.equal(cryptoShare(null), null);
});

test("the Core-shaped fixture has none of the fields Core does not send", () => {
  const p = readPortfolio(portfolioFixture("core"));
  assert.ok(p);
  for (const key of ["day_pnl", "day_change_pct", "total_pnl", "total_return_pct", "allocation", "dividends_12m", "monthly_deposit", "upcoming_dividends"]) {
    assert.equal(p[key], undefined, key);
  }
  for (const x of p.positions) assert.equal(x.day_pnl ?? x.day_change_pct ?? x.exchange, undefined);
  assert.equal(unrealisedPnl(p.positions).missing, 1);
});

test("worst-case fixtures format without NaN, undefined or floats leaking", () => {
  const p = portfolioFixture("worst");
  const shown = [
    formatMoney(p.net_liquidation, p.base_currency), formatMoney(p.day_pnl, p.base_currency, { sign: true }),
    formatMoney(p.dividends_12m, p.base_currency),
    ...p.positions.flatMap((x) => [formatMoney(x.market_value, p.base_currency), formatMoney(x.unrealized_pnl, p.base_currency), formatDecimal(x.quantity, { maxPlaces: 8 }), formatPercent(x.day_change_pct)]),
  ];
  for (const text of shown) assert.doesNotMatch(text, /NaN|undefined|e\+|null/, text);
  assert.equal(formatMoney(p.dividends_12m, p.base_currency), "—"); // missing field
  assert.equal(portfolioFixture("empty").positions.length, 0);
  assert.equal(historyFixture("empty", "3M").points.length, 0);
  const bars = barsFixture("worst", 265598, "1M");
  assert.ok(bars.bars.length > 0 && bars.bars.some((b) => b.v === undefined));
  assert.ok(Date.now() - Date.parse(portfolioFixture("stale").as_of) > STALE_AFTER_MS);
});

test("parseConid accepts positive safe integers only", () => {
  assert.equal(parseConid("265598"), 265598);
  assert.equal(parseConid(265598), 265598);
  for (const bad of ["0", 0, -1, "12a", "1.5", 1.5, "", null, undefined, "9999999999999", Number.MAX_SAFE_INTEGER + 2, {}]) {
    assert.equal(parseConid(bad), null, String(bad));
  }
});

const meta = { source: "IBKR", delay_minutes: 15, as_of: "2026-11-01T12:00:00Z" };
const position = { conid: 1, symbol: "A", asset_class: "STK", currency: "EUR", quantity: "1", avg_cost: "1", last_price: "1", market_value: "1" };
const portfolio = { ...meta, base_currency: "EUR", net_liquidation: "1", cash: "0", positions: [position] };

test("portfolio guard checks required fields and element shapes", () => {
  assert.ok(readPortfolio(portfolio));
  for (const fixture of ["demo", "core", "worst", "empty", "stale"]) assert.ok(readPortfolio(portfolioFixture(fixture)), fixture);
  const bad = [
    null, [], "x", { ...portfolio, base_currency: undefined }, { ...portfolio, net_liquidation: 1 }, { ...portfolio, as_of: undefined },
    { ...portfolio, delay_minutes: -5 }, { ...portfolio, delay_minutes: "15" }, { ...portfolio, positions: "none" },
    { ...portfolio, positions: [{ ...position, symbol: 7 }] }, { ...portfolio, positions: [{ ...position, conid: "abc" }] },
    { ...portfolio, positions: [{ ...position, currency: undefined }] }, { ...portfolio, positions: [null] },
    { ...portfolio, allocation: [{ label: "x", current_pct: 5, target_pct: "5" }] },
    { ...portfolio, upcoming_dividends: [{ conid: 1, symbol: "A", ex_date: "2026-11-05" }] },
    { ...portfolio, monthly_deposit: { amount: "500" } },
    { ...portfolio, positions: Array(LIMITS.positions + 1).fill(position) },
  ];
  for (const x of bad) assert.equal(readPortfolio(x), null, JSON.stringify(x)?.slice(0, 80));
  // Delay may be absent; the label then says so.
  assert.ok(readPortfolio({ ...portfolio, delay_minutes: undefined }));
});

test("positions Core left out are guarded and named", () => {
  const portfolio = portfolioFixture("demo");
  // An older Core sends neither field.
  assert.equal(skippedText(readPortfolio(portfolio)), null);
  const skipped = { ...portfolio, skipped_count: 2, skipped_positions: [{ symbol: "AAPL", currency: "USD" }, { symbol: "NOCUR" }] };
  assert.equal(skippedText(readPortfolio(skipped)), "2 positions not shown (not in EUR): AAPL (USD), NOCUR (no currency)");
  const one = { ...portfolio, skipped_count: 1, skipped_positions: [{ symbol: "AAPL", currency: "USD" }] };
  assert.equal(skippedText(readPortfolio(one)), "1 position not shown (not in EUR): AAPL (USD)");
  const many = { ...portfolio, skipped_count: 60, skipped_positions: Array(LIMITS.skipped).fill({ symbol: "A", currency: "USD" }) };
  assert.match(skippedText(readPortfolio(many)), /^60 positions not shown .* and 10 more$/);
  assert.ok(readPortfolio(portfolioFixture("worst")).skipped_positions.length > 0);
  // 32 astral characters are 32 code points (Core's bound) but 64 UTF-16 units.
  const astral = { ...one, skipped_positions: [{ symbol: "\u{1F600}".repeat(32) }] };
  assert.ok(readPortfolio(astral));
  const bad = [
    { ...portfolio, skipped_count: 1 },
    { ...portfolio, skipped_positions: [{ symbol: "A" }] },
    { ...skipped, skipped_count: 0, skipped_positions: [] },
    { ...skipped, skipped_count: "2" },
    { ...skipped, skipped_count: 1.5 },
    { ...skipped, skipped_count: LIMITS.positions + 1 },
    { ...skipped, skipped_count: 1 },
    { ...skipped, skipped_positions: [] },
    { ...skipped, skipped_positions: "AAPL" },
    { ...skipped, skipped_positions: [null] },
    { ...skipped, skipped_positions: [{ symbol: "" }] },
    { ...skipped, skipped_positions: [{ symbol: "X".repeat(33) }] },
    { ...skipped, skipped_positions: [{ symbol: "\u{1F600}".repeat(33) }] },
    { ...skipped, skipped_positions: [{ symbol: 7 }] },
    { ...skipped, skipped_positions: [{ symbol: "A", currency: "usd" }] },
    { ...skipped, skipped_positions: [{ symbol: "A", currency: null }] },
    { ...many, skipped_positions: Array(LIMITS.skipped + 1).fill({ symbol: "A" }) },
  ];
  for (const x of bad) assert.equal(readPortfolio(x), null, JSON.stringify(x).slice(-120));
});

test("bars guard drops bars without finite prices and rejects bad shapes", () => {
  const bar = { t: "2026-11-01T12:00:00Z", o: "1", h: "2", l: "0.5", c: "1.5", v: "100" };
  const base = { ...meta, conid: 1, symbol: "A", currency: "USD", range: "1M", bars: [bar] };
  const read = readBars({ ...base, bars: [bar, { ...bar, o: undefined }, { ...bar, c: "NaN" }, { ...bar, h: 1 }, null, { ...bar, v: "x" }] });
  assert.equal(read.bars.length, 2);
  assert.equal(read.bars[1].v, undefined);
  assert.equal(readBars({ ...base, symbol: undefined }), null);
  assert.equal(readBars({ ...base, currency: 3 }), null);
  assert.equal(readBars({ ...base, bars: Array(LIMITS.bars + 1).fill(bar) }), null);
  assert.equal(readBars({ ...base, notes: [{ t: "x", kind: "rumour", text: "y" }] }), null);
  assert.equal(readBars({ ...base, notes: [{ t: "x", kind: "fact", text: "y", sources: [1] }] }), null);
  assert.equal(readBars({ ...base, notes: Array(LIMITS.notes + 1).fill({ t: "x", kind: "fact", text: "y" }) }), null);
  assert.ok(readBars(barsFixture("demo", 265598, "1Y")).notes.length > 0);
  assert.ok(readBars(barsFixture("worst", 265598, "1M")));
});

test("history guard drops unreadable points and caps the list", () => {
  const base = { ...meta, base_currency: "EUR", range: "3M" };
  assert.equal(readHistory({ ...base, points: [{ t: "a", value: "1" }, { t: "b", value: 2 }, { value: "3" }] }).points.length, 1);
  assert.equal(readHistory({ ...base, points: Array(LIMITS.points + 1).fill({ t: "a", value: "1" }) }), null);
  assert.equal(readHistory({ ...base, base_currency: null, points: [] }), null);
  assert.ok(readHistory(historyFixture("demo", "1Y")));
});

// ---- IBKR status -----------------------------------------------------------

const S_NOW = Date.parse("2026-11-14T12:00:00Z");
const at = (ms) => new Date(S_NOW + ms).toISOString();
const H = 3_600_000;
const okStatus = () => ({
  checked_at: at(0),
  overall: "ok",
  sync: { enabled: true, state: "ok", last_success_at: at(-2 * 60_000), last_attempt_at: at(-2 * 60_000), next_attempt_at: at(60_000), consecutive_failures: 0, last_error: null },
  broker: { service: "active", enabled_at_boot: true, credentials: "present", reachable: true, started_at: at(-DAY_MS) },
  token: { state: "valid", usable: true, refreshed_at: at(-3 * H), expires_at: at(21 * H), last_refresh_attempt_at: at(-3 * H), last_refresh_error: null },
  ibkr: { last_ok_at: at(-60_000), last_error: null, rate_limited_until: null, brokerage_session: "open" },
  problems: [],
});
const DAY_MS = 86_400_000;
const facts = (raw) => Object.fromEntries(ibkrStatusFacts(readIbkrStatus(raw), S_NOW).map((f) => [f.label, f]));

test("IBKR status: a healthy Core reads as connected with every row", () => {
  const s = readIbkrStatus(okStatus());
  assert.deepEqual(ibkrStatusState(s), ["ok", "Connected"]);
  const f = facts(okStatus());
  assert.deepEqual(Object.keys(f), ["Broker", "Portfolio sync", "Session token", "Last successful sync", "Brokerage session"]);
  assert.equal(f.Broker.value, "Running, reachable");
  assert.equal(f["Portfolio sync"].value, "On · Syncing");
  assert.equal(f["Session token"].value, "Valid · refreshed 3h ago · expires in 21h · usable");
  assert.equal(f["Last successful sync"].value, "2m ago");
  assert.equal(f["Brokerage session"].value, "Open");
});

test("IBKR status: header per overall", () => {
  const problem = { code: "token_expired", severity: "info", summary: "The token expired.", commands: [] };
  const state = (overall, problems = []) => ibkrStatusState(readIbkrStatus({ ...okStatus(), overall, problems }));
  assert.deepEqual(state("info", [problem]), ["idle", "Needs attention"]);
  assert.deepEqual(state("info"), ["ok", "Connected"]);
  assert.deepEqual(state("warn", [problem]), ["warn", "Needs attention"]);
  assert.deepEqual(state("error", [problem]), ["error", "Not working"]);
  assert.deepEqual(state("off"), ["idle", "Off"]);
  assert.deepEqual(state("panic"), ["idle", "Unknown"]);
});

test("IBKR status: labels per state", () => {
  const with_ = (patch) => facts({ ...okStatus(), ...patch });
  const broker = (b) => with_({ broker: { ...okStatus().broker, ...b } }).Broker.value;
  assert.equal(broker({ reachable: false }), "Running, not reachable");
  assert.equal(broker({ reachable: null }), "Running");
  assert.equal(broker({ service: "inactive", reachable: null }), "Stopped");
  assert.equal(broker({ service: "failed" }), "Failed");
  assert.equal(broker({ service: "not_found" }), "Not installed");
  assert.equal(broker({ service: "exploded" }), "Unknown");
  assert.equal(broker({ credentials: "missing" }), "Credentials missing");

  const sync = (s) => with_({ sync: { ...okStatus().sync, ...s } })["Portfolio sync"].value;
  assert.equal(sync({ enabled: false, state: "off" }), "Off");
  assert.equal(sync({ state: "refused" }), "Refused");
  assert.equal(sync({ state: "starting" }), "On · Starting");
  assert.equal(sync({ state: "failing" }), "On · Failing");
  assert.equal(sync({ state: "waiting_for_broker" }), "On · Waiting for the broker");
  assert.equal(sync({ state: "new_state" }), "On · Unknown");
  assert.equal(sync({ enabled: false, state: "new_state" }), "Off");
  assert.equal(sync({ enabled: null, state: "new_state" }), "Unknown");
  assert.equal(sync({ last_success_at: null }), "On · Syncing");
  assert.equal(with_({ sync: { ...okStatus().sync, last_success_at: null } })["Last successful sync"].value, "Never");
  assert.equal(with_({ sync: { ...okStatus().sync, last_success_at: "yesterday" } })["Last successful sync"].value, "Unknown");

  const token = (t) => with_({ token: { ...okStatus().token, ...t } })["Session token"].value;
  assert.equal(token({ state: "none", usable: false, refreshed_at: null, expires_at: null }), "Not created yet · not usable");
  assert.equal(token({ state: "refresh_due" }), "Refreshing soon · refreshed 3h ago · expires in 21h · usable");
  assert.equal(token({ state: "expired", usable: false, expires_at: at(-2 * H) }), "Expired · refreshed 3h ago · expired 2h ago · not usable");
  assert.equal(token({ state: "rejected", usable: null }), "Rejected · refreshed 3h ago · expires in 21h");
  assert.equal(with_({ token: null })["Session token"].value, "Unknown");

  const session = (b) => with_({ ibkr: { ...okStatus().ibkr, brokerage_session: b } })["Brokerage session"].value;
  assert.equal(session("closed"), "Closed");
  assert.equal(session("competing"), "In use elsewhere");
  assert.equal(session(42), "Unknown");
  assert.equal(with_({ ibkr: null })["Brokerage session"], undefined);
  const until = at(12 * 60_000);
  assert.equal(with_({ ibkr: { ...okStatus().ibkr, rate_limited_until: until } })["Rate limited until"].value, `${clockTime(until)} · in 12m`);
  assert.equal(with_({ ibkr: { ...okStatus().ibkr, rate_limited_until: at(-60_000) } })["Rate limited until"].value, `${clockTime(at(-60_000))} · now`);
  assert.equal(with_({ ibkr: { ...okStatus().ibkr, rate_limited_until: "soon" } })["Rate limited until"], undefined);
  assert.equal(facts(okStatus())["Rate limited until"], undefined);
});

test("IBKR status: last error is the more recent of the sync and broker errors", () => {
  const err = (syncErr, brokerErr) =>
    facts({ ...okStatus(), sync: { ...okStatus().sync, last_error: syncErr }, ibkr: { ...okStatus().ibkr, last_error: brokerErr } })["Last error"]?.value;
  assert.equal(err(null, null), undefined);
  assert.equal(err(null, { code: "auth_rejected", at: at(-H) }), "Rejected by IBKR · 1h ago");
  assert.equal(err({ code: "ibkr_auth", at: at(-2 * H) }, { code: "auth_rejected", at: at(-H) }), "Rejected by IBKR · 1h ago");
  assert.equal(err({ code: "ibkr_auth", at: at(-H) }, { code: "auth_rejected", at: at(-2 * H) }), "IBKR refused the login · 1h ago");
  // A tie goes to the sync error; a time beats none.
  assert.equal(err({ code: "ibkr_auth", at: at(-H) }, { code: "auth_rejected", at: at(-H) }), "IBKR refused the login · 1h ago");
  assert.equal(err({ code: "ibkr_auth", at: null }, { code: "busy", at: at(-5 * H) }), "Broker busy · 5h ago");
  assert.equal(facts({ ...okStatus(), ibkr: null, sync: { ...okStatus().sync, last_error: { code: "store_failed", at: null } } })["Last error"].value, "Could not store the portfolio");
  const labels = {
    ibkr_rate_limited: "Rate limited by IBKR", data_refused: "IBKR data refused", not_authenticated: "Not signed in to IBKR",
    rate_limited: "Rate limited by IBKR", upstream: "IBKR request failed", invalid_input: "Invalid request", broker_account_unsafe: "Broker account unsafe",
  };
  for (const [code, label] of Object.entries(labels)) assert.equal(err(null, { code, at: null }), label, code);
});

test("IBKR status: last error shows a label, or an unlisted code as itself", () => {
  const err = (e) => facts({ ...okStatus(), sync: { ...okStatus().sync, last_error: e } })["Last error"];
  assert.equal(facts(okStatus())["Last error"], undefined);
  assert.deepEqual(err({ code: "broker_timeout", at: at(-3 * H) }), { label: "Last error", value: "Broker timed out · 3h ago", at: at(-3 * H) });
  assert.deepEqual(err({ code: "brand_new_code", at: at(-H) }), { label: "Last error", code: "brand_new_code", value: " · 1h ago", at: at(-H) });
  assert.equal(err({ code: "unknown", at: null }).value, "Unknown");
  // Not a code Core could send: never shown as text.
  assert.equal(err({ code: "<b>x</b>", at: "never" }).value, "Unknown");
});

test("IBKR status: lenient reader; only a non-object fails", () => {
  for (const bad of [null, undefined, "ok", 42, []]) assert.equal(readIbkrStatus(bad), null, String(bad));
  const empty = readIbkrStatus({});
  assert.equal(empty.overall, "unknown");
  assert.deepEqual(empty.problems, []);
  assert.equal(empty.token, null);
  assert.deepEqual(Object.fromEntries(ibkrStatusFacts(empty, S_NOW).map((f) => [f.label, f.value])), {
    Broker: "Unknown", "Portfolio sync": "Unknown", "Session token": "Unknown", "Last successful sync": "Never",
  });
  // Wrong types become null/unknown instead of failing the pane.
  const odd = readIbkrStatus({ ...okStatus(), sync: "x", broker: { service: 1, credentials: null, reachable: "yes" }, token: { usable: "true", refreshed_at: 5, expires_at: "garbage" } });
  assert.equal(odd.sync.state, "unknown");
  assert.equal(odd.broker.reachable, null);
  assert.deepEqual(odd.token, { state: "unknown", usable: null, refreshed_at: null, expires_at: null });
});

test("IBKR status: problems are capped, bad entries dropped, texts bounded", () => {
  const p = (i) => ({ code: `p_${i}`, severity: "warn", summary: `Problem ${i}`, commands: [`cmd ${i}`] });
  const s = readIbkrStatus({ ...okStatus(), overall: "warn", problems: [null, "x", ...Array.from({ length: 20 }, (_, i) => p(i))] });
  assert.ok(s.problems.length <= STATUS_LIMITS.problems);
  assert.deepEqual(s.problems[0], { code: "p_0", severity: "warn", summary: "Problem 0", commands: ["cmd 0"] });

  const long = "x".repeat(10_000);
  const ok500 = "y".repeat(STATUS_LIMITS.text);
  const [q] = readIbkrStatus({ problems: [{ code: "Bad Code!", severity: "critical", summary: long, commands: [long, ok500, 7, null, ...Array(20).fill("c")] }] }).problems;
  assert.equal(q.code, "unknown");
  assert.equal(q.severity, "unknown");
  assert.equal(q.summary.length, STATUS_LIMITS.text);
  // Too long, multi-line or with a control character: dropped, never cut.
  assert.deepEqual(q.commands, [ok500, "c", "c", "c", "c"]);
  const [r] = readIbkrStatus({ problems: [{ code: "x", severity: "warn", summary: "s", commands: ["a\nrm -rf /", "b\r", "c\td", "e\u0000", "f\u009b", "", "sudo jarvis update"] }] }).problems;
  assert.deepEqual(r.commands, ["sudo jarvis update"]);
  // No summary: "Unknown".
  assert.equal(readIbkrStatus({ problems: [{ code: "sync_stale", severity: "warn" }] }).problems[0].summary, "Unknown");
  assert.equal(readIbkrStatus({ problems: [{ code: "sync_stale", summary: 5 }] }).problems[0].summary, "Unknown");
  assert.equal(SEVERITY_LABEL[q.severity], "Unknown");
  assert.equal(SEVERITY_TONE.error, "error");
});

test("IBKR status: the load asks the status route; 404/405 stays unsupported, a non-object is an error", async () => {
  const paths = [];
  const load = (result) => (path) => { paths.push(path); return Promise.resolve(result); };
  assert.deepEqual(await loadIbkrStatusWith(load(availabilityFromError({ name: "ApiError", status: 404 }))), { state: "unsupported" });
  assert.deepEqual(await loadIbkrStatusWith(load(availabilityFromError({ name: "ApiError", status: 405 }))), { state: "unsupported" });
  assert.deepEqual(await loadIbkrStatusWith(load({ state: "error", reason: "network" })), { state: "error", reason: "network" });
  assert.deepEqual(await loadIbkrStatusWith(load({ state: "ok", value: "nope" })), { state: "error", reason: "failed" });
  const ok = await loadIbkrStatusWith(load({ state: "ok", value: okStatus() }));
  assert.equal(ok.state, "ok");
  assert.equal(ok.value.overall, "ok");
  assert.deepEqual([...new Set(paths)], ["/v1/trading/ibkr/status"]);
});

test("IBKR status: an older Core without the route falls back to the portfolio", () => {
  assert.deepEqual(availabilityFromError({ name: "ApiError", status: 404 }), { state: "unsupported" });
  assert.deepEqual(availabilityFromError({ name: "ApiError", status: 405 }), { state: "unsupported" });
  // The fallback is today's portfolio inference, unchanged.
  assert.deepEqual(ibkrLinkState({ kind: "data", data: {} }), ["ok", "Connected"]);
});
