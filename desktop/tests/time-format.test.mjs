import assert from "node:assert/strict";
import test from "node:test";

import { formatDateTime, formatTime } from "../src/timeFormat.ts";
import { asOfText, clockTime } from "../src/trading.ts";
import { zonedText } from "../src/jobs.ts";

test("times are 24-hour with English wording", () => {
  const pm = new Date(2026, 10, 26, 15, 4);
  assert.equal(formatTime(pm), "15:04");
  assert.equal(formatTime(new Date(2026, 10, 26, 0, 5)), "00:05");
  assert.equal(formatTime(pm, { second: "2-digit" }), "15:04:00");
  assert.equal(formatTime(pm, { day: "numeric", month: "short" }), "Nov 26, 15:04");
  assert.equal(formatDateTime(pm), "Nov 26, 2026, 15:04");
  assert.doesNotMatch(formatDateTime(pm), /AM|PM/);
});

test("trading and jobs use the shared 24-hour clock", () => {
  const pm = new Date(2026, 10, 26, 15, 31);
  assert.equal(asOfText(pm.toISOString(), pm.getTime()), "15:31");
  assert.equal(asOfText(pm.toISOString(), pm.getTime() + 3 * 86_400_000), "Nov 26, 15:31");
  assert.equal(clockTime(pm.toISOString()), "15:31");
  assert.equal(zonedText("2026-11-16T14:00:00Z"), "Mon, Nov 16, 15:00");
});
