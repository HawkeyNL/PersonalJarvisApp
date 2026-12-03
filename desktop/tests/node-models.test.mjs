import assert from "node:assert/strict";
import test from "node:test";

import {
  agentStatus, canSignApproval, countOf, diskState, filterConversations, formatMs, groupAgents, isTrader, measuredCount,
  modelUsageRows, resourceMeters, serviceState, servicesSummary, sessionState,
} from "../src/nodeModels.ts";

const NOW = Date.parse("2026-10-04T12:00:00Z");
const ago = (days) => new Date(NOW - days * 86_400_000).toISOString();

test("conversation filter matches the title case-insensitively and by period", () => {
  const list = [
    { id: "a", title: "PR #59 review", updated_at: ago(0.1) },
    { id: "b", title: "Morning brief", updated_at: ago(3) },
    { id: "c", title: "Old review", updated_at: ago(30) },
    { id: "d", title: "", updated_at: "not a date" },
  ];
  assert.deepEqual(filterConversations(list, "", null, NOW).map((c) => c.id), ["a", "b", "c", "d"]);
  assert.deepEqual(filterConversations(list, "  REVIEW ", null, NOW).map((c) => c.id), ["a", "c"]);
  assert.deepEqual(filterConversations(list, "", 7, NOW).map((c) => c.id), ["a", "b"]);
  assert.deepEqual(filterConversations(list, "review", 7, NOW).map((c) => c.id), ["a"]);
});

test("coding session states have honest labels", () => {
  assert.deepEqual(sessionState("active"), ["ok", "Running"]);
  assert.deepEqual(sessionState("suspended"), ["warn", "Paused"]);
  assert.deepEqual(sessionState("weird"), ["idle", "weird"]);
  assert.deepEqual(sessionState("constructor"), ["idle", "constructor"]);
  assert.deepEqual(sessionState(""), ["idle", "Unknown"]);
});

test("countOf counts items with a truthy flag", () => {
  assert.equal(countOf([{ a: true }, { a: false }, { a: true }], (x) => x.a), "2 of 3");
  assert.equal(countOf([], () => true), "0 of 0");
});

test("agents group alphabetically with ungrouped agents last", () => {
  const groups = groupAgents([
    { name: "Trader", group: "Markets" },
    { name: "Coder", group: null },
    { name: "Researcher", group: "Knowledge" },
    { name: "Clipper", group: "Knowledge" },
    { name: "Voice", group: "  " },
  ]);
  assert.deepEqual(groups.map((g) => [g.group, g.agents.map((a) => a.name)]), [
    ["Knowledge", ["Clipper", "Researcher"]],
    ["Markets", ["Trader"]],
    ["Other", ["Coder", "Voice"]],
  ]);
});

test("agent status reports usage, never a fake live state", () => {
  assert.deepEqual(agentStatus(null), ["idle", "Usage unavailable"]);
  assert.deepEqual(agentStatus(null, "usage_query_failed"), ["idle", "Usage unavailable"]);
  assert.deepEqual(agentStatus(null, "agent_usage_not_instrumented"), ["idle", "Not measured yet"]);
  assert.deepEqual(agentStatus({ requests: 0 }), ["idle", "Not used this month"]);
  assert.deepEqual(agentStatus({ requests: 1 }), ["ok", "1 request this month"]);
  assert.deepEqual(agentStatus({ requests: 12 }), ["ok", "12 requests this month"]);
  assert.equal(isTrader({ id: "trader", name: "Markets" }), true);
  assert.equal(isTrader({ id: "x", name: "Trading Desk" }), true);
  assert.equal(isTrader({ id: "researcher", name: "Research Agent" }), false);
  assert.equal(formatMs(null), "—");
  assert.equal(formatMs(850.4), "850 ms");
  assert.equal(formatMs(1234), "1.2 s");
});

test("service and disk states are labelled from what Core reports", () => {
  assert.deepEqual(serviceState("active"), ["ok", "Running"]);
  assert.deepEqual(serviceState("failed"), ["error", "Failed"]);
  assert.deepEqual(serviceState("not_found"), ["idle", "Not installed"]);
  assert.deepEqual(serviceState("unknown"), ["idle", "Unknown"]);
  assert.deepEqual(serviceState("activating"), ["warn", "Activating"]);
  assert.deepEqual(servicesSummary([]), ["idle", "No services reported"]);
  assert.deepEqual(servicesSummary([{ state: "active" }, { state: "active" }]), ["ok", "2 of 2 running"]);
  assert.deepEqual(servicesSummary([{ state: "active" }, { state: "inactive" }]), ["warn", "1 of 2 running"]);
  assert.deepEqual(servicesSummary([{ state: "active" }, { state: "failed" }]), ["error", "1 failed"]);
  assert.deepEqual(diskState({ label: "data", state: "unknown" }), ["idle", "Unknown"]);
  const GiB = 1024 ** 3;
  assert.deepEqual(diskState({ label: "system", state: "ok", total_bytes: 100 * GiB, free_bytes: 40 * GiB, used_percent: 60 }),
    ["ok", "60% used · 40.0 GiB free of 100.0 GiB"]);
  assert.equal(diskState({ label: "system", state: "ok", total_bytes: 100 * GiB, free_bytes: 15 * GiB, used_percent: 85 })[0], "warn");
  assert.equal(diskState({ label: "system", state: "ok", total_bytes: 100 * GiB, free_bytes: 5 * GiB, used_percent: 95 })[0], "error");
});

test("uninstrumented usage counts read 'Not measured yet', never 0", () => {
  assert.equal(measuredCount(null), "Not measured yet");
  assert.equal(measuredCount(undefined), "—");
  assert.equal(measuredCount(0), "0");
  assert.equal(measuredCount(1234), "1,234");
});

test("only agent-approval-v1 pending actions with an action hash can be signed", () => {
  const hash = "8d2dd02e0f1e485d0be7f748f2fdd0d2160dd245b000ca1bff1ca15cd043dbe5";
  assert.equal(canSignApproval({ approval_message: "agent-approval-v1", action_sha256: hash }), true);
  assert.equal(canSignApproval({}), false, "older Core: raw nonce only");
  assert.equal(canSignApproval({ approval_message: "agent-approval-v2", action_sha256: hash }), false);
  assert.equal(canSignApproval({ approval_message: "agent-approval-v1" }), false);
  assert.equal(canSignApproval({ approval_message: "agent-approval-v1", action_sha256: hash.slice(2) }), false);
  assert.equal(canSignApproval({ approval_message: "agent-approval-v1", action_sha256: hash.toUpperCase() }), false);
});

test("resource meters show CPU, memory and every disk with used and free space", () => {
  const GiB = 1024 ** 3;
  const live = { sampled_at: 1, cpu_percent: 12.34, memory_total_bytes: 32 * GiB, memory_used_bytes: 28 * GiB, uptime_seconds: 60 };
  const disks = [
    { label: "system", state: "ok", total_bytes: 100 * GiB, free_bytes: 5 * GiB, used_percent: 95 },
    { label: "data", state: "unknown" },
  ];
  assert.deepEqual(resourceMeters(live, disks), [
    { id: "cpu", label: "CPU", percent: 12, tone: "ok", detail: "12.3% in use" },
    { id: "memory", label: "Memory", percent: 88, tone: "warn", detail: "28.0 GiB used · 4.0 GiB free of 32.0 GiB" },
    { id: "disk-system-0", label: "Disk · system", percent: 95, tone: "error", detail: "95.0 GiB used · 5.0 GiB free of 100.0 GiB" },
    { id: "disk-data-1", label: "Disk · data", percent: null, tone: "idle", detail: "Unknown" },
  ]);
  // The first CPU sample and an older Core without live vitals have no reading.
  assert.deepEqual(resourceMeters({ ...live, cpu_percent: null, memory_total_bytes: 0 }, []).map((m) => [m.percent, m.detail]),
    [[null, "First sample…"], [null, "Unknown"]]);
  assert.deepEqual(resourceMeters(undefined, []), []);
  assert.equal(resourceMeters(undefined, [{ ...disks[0], used_percent: 85.27 }])[0].percent, 85);
});

test("by_model rows name the model, backend, tokens and spend; an older Core has none", () => {
  assert.deepEqual(modelUsageRows([
    { backend: "anthropic", model: "claude-x", spent_eur: 1.25, total_tokens: 1200 },
    { backend: "local", model: null, spent_eur: 0 },
  ]), [
    { id: "0-anthropic-claude-x", title: "claude-x", detail: "anthropic · 1.2K tokens", time: "€1.25", tone: "ok", status: "Used this month" },
    { id: "1-local-", title: "Unknown model", detail: "local · 0 tokens", time: "€0.00", tone: "ok", status: "Used this month" },
  ]);
  assert.deepEqual(modelUsageRows(undefined), []);
});
