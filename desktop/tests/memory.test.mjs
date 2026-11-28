import assert from "node:assert/strict";
import test from "node:test";

import {
  CHANGED_TEXT, GONE_TEXT, MEMORY_CAP, OFF_TITLE, PRIVATE_FROM, TEXT_RULE, appendFacts, authorText, deleteFailureText, editFailure, factEdit,
  factsCapped, failureOf, failureText, isMemoryChanged, isPrivate, readFact, readFactPage,
} from "../src/memory.ts";

const id = (n) => `0190a1b2-c3d4-7e5f-8a9b-${String(n).padStart(12, "0")}`;
const fact = (n, extra = {}) => ({
  id: id(n), text: `Fact ${n}`, sensitivity: 3, created_by: "jarvis", source_conversation_id: null, revision: 1,
  created_at: "2026-11-20T10:00:00Z", updated_at: "2026-11-27T10:00:00Z", ...extra,
});
const page = (ns, next) => ({ memories: ns.map((n) => fact(n)), ...(next === undefined ? {} : { next_before: next }) });
const apiError = (status, error) => ({ name: "ApiError", status, body: error === undefined ? undefined : { error } });

test("a fact reads with its fields and fails closed on anything off", () => {
  assert.deepEqual(readFact(fact(1)), {
    id: id(1), text: "Fact 1", sensitivity: 3, created_by: "jarvis", revision: 1, created_at: "2026-11-20T10:00:00Z", updated_at: "2026-11-27T10:00:00Z",
  });
  for (const bad of [
    { id: "x" }, { text: "" }, { text: "a".repeat(301) }, { text: 5 }, { sensitivity: 0 }, { sensitivity: 11 }, { sensitivity: 2.5 },
    { sensitivity: "9" }, { created_by: "web" }, { revision: -1 }, { revision: "1" }, { updated_at: "soon" },
  ]) assert.equal(readFact(fact(1, bad)), null, JSON.stringify(bad));
  assert.ok(readFact(fact(1, { text: "é".repeat(300), sensitivity: 10, created_by: "owner" })));
});

test("a page takes a valid cursor, drops a bad one and fails on a bad row", () => {
  assert.equal(readFactPage(page([1, 2], "MjAyNi0xMS0yNlQx:Mw.~_-")).next, "MjAyNi0xMS0yNlQx:Mw.~_-");
  assert.equal(readFactPage(page([1])).next, null);
  for (const bad of ["", "a b", "a/b", "a&before=x", "x".repeat(129), 5, null]) {
    assert.equal(readFactPage(page([1], bad)).next, null, JSON.stringify(bad));
  }
  assert.equal(readFactPage({ memories: [fact(1), { id: "x" }] }), null);
  assert.equal(readFactPage({ memories: Array.from({ length: 101 }, (_, i) => fact(i)) }), null);
  assert.equal(readFactPage({ next_before: "abc" }), null);
  assert.deepEqual(readFactPage({ memories: [] }), { rows: [], next: null });
  // A repeated id within one page shows once.
  assert.deepEqual(readFactPage(page([1, 1, 2])).rows.map((f) => f.id), [id(1), id(2)]);
});

test("older pages append without duplicates, only on the shown cursor", () => {
  const first = readFactPage(page([1, 2], "c1"));
  const next = appendFacts(first, "c1", readFactPage(page([2, 3], "c2")));
  assert.deepEqual(next.rows.map((f) => f.id), [id(1), id(2), id(3)]);
  assert.equal(next.next, "c2");
  // A reload moved the cursor on: the late page is dropped.
  assert.equal(appendFacts(next, "c1", readFactPage(page([9]))), next);
  assert.equal(appendFacts(next, "c2", readFactPage(page([4]))).next, null);
});

test("the list stops paging at the cap", () => {
  const big = { rows: Array.from({ length: MEMORY_CAP - 1 }, (_, i) => readFact(fact(i))), next: "c" };
  const full = appendFacts(big, "c", readFactPage(page([MEMORY_CAP, MEMORY_CAP + 1], "d")));
  assert.equal(full.rows.length, MEMORY_CAP);
  assert.equal(full.next, null);
  assert.ok(factsCapped(full));
  assert.ok(!factsCapped(big));
});

test("private from sensitivity 9, and who saved it", () => {
  assert.equal(PRIVATE_FROM, 9);
  assert.equal(isPrivate(readFact(fact(1, { sensitivity: 8 }))), false);
  assert.equal(isPrivate(readFact(fact(1, { sensitivity: 9 }))), true);
  assert.equal(isPrivate(readFact(fact(1, { sensitivity: 10 }))), true);
  assert.equal(authorText(readFact(fact(1))), "Saved by Jarvis");
  assert.equal(authorText(readFact(fact(1, { created_by: "owner" }))), "Saved by you");
});

test("an edit always sends trimmed text and the sensitivity", () => {
  assert.deepEqual(factEdit("  Likes tea  ", 9), { ok: true, body: { text: "Likes tea", sensitivity: 9 } });
  for (const text of ["", "   ", "a\nb", "a​b", "a".repeat(301)]) assert.deepEqual(factEdit(text, 3), { ok: false, message: TEXT_RULE }, JSON.stringify(text));
  for (const s of [0, 11, 2.5, Number.NaN]) assert.equal(factEdit("ok", s).ok, false, String(s));
});

test("read failures: off, no store, session, network, other", () => {
  assert.equal(failureOf(apiError(503, "memory is not enabled")), "off");
  assert.equal(failureOf(apiError(503, "busy")), "failed");
  assert.equal(failureOf(apiError(404)), "no-api");
  assert.equal(failureOf(apiError(405)), "no-api");
  assert.equal(failureOf(apiError(401)), "signin");
  assert.equal(failureOf({ name: "NetworkError" }), "unreachable");
  assert.equal(failureOf(apiError(500, "internal error")), "failed");
  assert.equal(failureOf(new Error("x")), "failed");
  assert.match(failureText("off"), new RegExp(`^${OFF_TITLE}`));
  assert.match(failureText("off"), /JARVIS_MEMORY_ENABLED/);
  assert.match(failureText("no-api"), /no memory store yet/);
});

test("edit failures: a changed fact reloads, Core's fixed refusals show, others do not", () => {
  assert.deepEqual(editFailure(apiError(409, "memory fact changed meanwhile")), { message: CHANGED_TEXT, reload: true });
  assert.deepEqual(editFailure(apiError(409, "this fact is saved already")), { message: "Jarvis already has this fact saved.", reload: false });
  assert.deepEqual(editFailure(apiError(404, "not found")), { message: GONE_TEXT, reload: true });
  assert.deepEqual(editFailure(apiError(400, "a fact holds no markup or links")), { message: "A fact holds no markup or links.", reload: false });
  assert.equal(editFailure(apiError(400, "memory never keeps passwords, keys, tokens or seed phrases")).message,
    "Memory never keeps passwords, keys, tokens or seed phrases.");
  assert.equal(editFailure(apiError(400, "sensitivity must be 1 to 10")).message, "Sensitivity must be 1 to 10.");
  assert.equal(editFailure(apiError(400, "a fact needs visible words and fewer special letters")).message,
    "A fact needs visible words and fewer special letters.");
  // Unknown server text is never shown as is.
  assert.equal(editFailure(apiError(400, "<b>owned</b>")).message, "Core refused this edit. Check the text and try again.");
  assert.equal(editFailure(apiError(413)).message, TEXT_RULE);
  assert.equal(editFailure({ name: "NetworkError" }).reload, true);
  assert.match(editFailure(apiError(503, "memory is not enabled")).message, /^Not saved\. Memory is off/);
});

test("delete failures: already gone counts as deleted", () => {
  assert.equal(deleteFailureText(apiError(404, "not found")), null);
  assert.match(deleteFailureText({ name: "NetworkError" }), /unknown whether the fact was deleted/);
  assert.match(deleteFailureText(apiError(500, "internal error")), /^Not deleted\./);
});

test("memory.changed is a reload hint; other events are not", () => {
  assert.ok(isMemoryChanged({ type: "memory.changed", payload: { id: id(1), revision: 2 } }));
  assert.ok(isMemoryChanged({ type: "memory.changed", payload: { id: id(1), revision: null } }));
  for (const e of [{ type: "memory.future" }, { type: "roadmap.changed" }, null, "memory.changed"]) assert.equal(isMemoryChanged(e), false);
});
