// Jarvis's memory: the facts Core keeps about the owner. Core's contract,
// response guards, paging and the fixed owner-facing wording. Pure: no Vue or
// Tauri imports, so tests load this file directly.
//
//   GET    /v1/memories?limit=1..100&before=<cursor>
//          -> { memories: Fact[], next_before?: cursor } (newest-changed first;
//             next_before only when older facts exist)
//   PATCH  /v1/memories/{id}?expected_revision=N  {text, sensitivity} -> Fact
//   DELETE /v1/memories/{id}                      -> { deleted: true }
//
// 503 {"error":"memory is not enabled"} means the Home Node has memory off; a
// Core without the routes answers 404 or 405. Fact text is plain text: never
// rendered as markup or links.
import { isId } from "./crypto.ts";
import { isCursor } from "./memecoin.ts";
import { validText } from "./roadmaps.ts";

export type Author = "jarvis" | "owner";
export type Fact = {
  id: string; text: string; sensitivity: number; created_by: Author; revision: number; created_at: string; updated_at: string;
};
export type FactPage = { rows: Fact[]; next: string | null };

export const LIMITS = { text: 300, page: 100, min: 1, max: 10 } as const;
/** Facts per page asked of Core. */
export const PAGE_SIZE = 50;
/** Facts kept on screen across "Load older" pages (Core keeps 200 per owner). */
export const MEMORY_CAP = 500;
/** From this sensitivity on a fact is private: only the Home Node's local brain uses it. */
export const PRIVATE_FROM = 9;
export const isPrivate = (f: Fact) => f.sensitivity >= PRIVATE_FROM;

// ---- response guards ----------------------------------------------------------

type Obj = Record<string, unknown>;
const isObj = (x: unknown): x is Obj => typeof x === "object" && x !== null && !Array.isArray(x);
const isTime = (x: unknown): x is string => typeof x === "string" && x.length <= 64 && !Number.isNaN(Date.parse(x));
export const isSensitivity = (x: unknown): x is number => Number.isInteger(x) && (x as number) >= LIMITS.min && (x as number) <= LIMITS.max;

/** One fact, or null when anything is off. */
export function readFact(x: unknown): Fact | null {
  if (!isObj(x) || !isId(x.id) || typeof x.text !== "string" || !x.text || [...x.text].length > LIMITS.text) return null;
  if (!isSensitivity(x.sensitivity) || (x.created_by !== "jarvis" && x.created_by !== "owner")) return null;
  if (!Number.isSafeInteger(x.revision) || (x.revision as number) < 0 || !isTime(x.created_at) || !isTime(x.updated_at)) return null;
  return {
    id: x.id, text: x.text, sensitivity: x.sensitivity, created_by: x.created_by, revision: x.revision as number,
    created_at: x.created_at, updated_at: x.updated_at,
  };
}

/** GET /v1/memories. Any fact this build cannot read fails the whole page. */
export function readFactPage(x: unknown): FactPage | null {
  if (!isObj(x) || !Array.isArray(x.memories) || x.memories.length > LIMITS.page) return null;
  const rows = x.memories.map(readFact);
  if (rows.includes(null)) return null;
  return { rows: unseen(new Set(), rows as Fact[]), next: isCursor(x.next_before) ? x.next_before : null };
}

/** Facts whose id is not in `seen` yet; adds their ids. */
const unseen = (seen: Set<string>, rows: Fact[]) => rows.filter((f) => !seen.has(f.id) && !!seen.add(f.id));

/** Append the older page fetched with cursor `before`, only while that cursor
 *  is still the shown one (a reload may have moved on). Facts already shown are
 *  dropped; at MEMORY_CAP paging stops. */
export function appendFacts(have: FactPage, before: string, page: FactPage): FactPage {
  if (have.next !== before) return have;
  const rows = [...have.rows, ...unseen(new Set(have.rows.map((f) => f.id)), page.rows)].slice(0, MEMORY_CAP);
  return { rows, next: rows.length >= MEMORY_CAP ? null : page.next };
}

export const factsCapped = (p: FactPage) => p.rows.length >= MEMORY_CAP;

/** A `memory.changed` hint: reload; Core's list is the authority. */
export const isMemoryChanged = (event: unknown) => isObj(event) && event.type === "memory.changed";

// ---- edit -----------------------------------------------------------------

export type FactEdit = { text: string; sensitivity: number };

export const TEXT_RULE = "A fact is one line of 1 to 300 visible characters.";

/** The PATCH body (both fields, always), or the reason it cannot be sent. */
export function factEdit(text: string, sensitivity: number): { ok: true; body: FactEdit } | { ok: false; message: string } {
  const t = text.trim();
  if (!validText(t, LIMITS.text)) return { ok: false, message: TEXT_RULE };
  if (!isSensitivity(sensitivity)) return { ok: false, message: "Sensitivity must be 1 to 10." };
  return { ok: true, body: { text: t, sensitivity } };
}

// ---- failures ----------------------------------------------------------------

export type Failure = "off" | "no-api" | "unreachable" | "signin" | "failed";
type ErrorShape = { name?: string; status?: number; body?: unknown } | null;
const coreMessage = (e: ErrorShape) => (isObj(e?.body) && typeof e.body.error === "string" ? e.body.error : "");
const isApi = (e: ErrorShape, ...status: number[]) => e?.name === "ApiError" && status.includes(e.status as number);

/** A failed read or write. */
export function failureOf(error: unknown): Failure {
  const e = error as ErrorShape;
  if (e?.name === "NetworkError") return "unreachable";
  if (isApi(e, 401)) return "signin";
  if (isApi(e, 404, 405)) return "no-api";
  if (isApi(e, 503) && coreMessage(e) === "memory is not enabled") return "off";
  return "failed";
}

export const OFF_TITLE = "Memory is off";
export const OFF_DETAIL = "Enable JARVIS_MEMORY_ENABLED on the Home Node to let Jarvis keep facts about you.";
export const NO_API_TITLE = "This Core has no memory store yet";
export const NO_API_DETAIL = "Update Core on your Home Node to see and edit what Jarvis remembers.";

export function failureText(f: Failure): string {
  switch (f) {
    case "off": return `${OFF_TITLE}. ${OFF_DETAIL}`;
    case "no-api": return `${NO_API_TITLE}. ${NO_API_DETAIL}`;
    case "unreachable": return "No answer from your Home Node. Check the connection.";
    case "signin": return "Your session is not valid. Sign in again on the Core page.";
    case "failed": return "Core returned an answer this app does not understand, or an error. Try again later.";
  }
}

/** Core's fixed refusals of an edit (400), shown as Core words them. */
const REFUSALS = [
  "sensitivity must be 1 to 10",
  "a fact is one line of 1 to 300 visible characters",
  "a fact holds no markup or links",
  "memory never keeps passwords, keys, tokens or seed phrases",
  "a fact needs visible words and fewer special letters",
];
const sentence = (s: string) => `${s[0].toUpperCase()}${s.slice(1)}.`;

export const CHANGED_TEXT = "This fact changed meanwhile, so your edit was not saved. The list is reloaded: check the fact and edit it again.";
export const GONE_TEXT = "This fact is gone. The list is reloaded.";
export const SAVED = "Saved.";
export const DELETED = "Deleted.";
export const DELETE_CONFIRM = "Delete this fact? Jarvis forgets it.";

/** After a failed edit: the message, and whether the list must reload (and
 *  the editor close) because the fact is not what was edited any more. */
export function editFailure(error: unknown): { message: string; reload: boolean } {
  const e = error as ErrorShape;
  const message = coreMessage(e);
  if (isApi(e, 409)) {
    if (message === "this fact is saved already") return { message: "Jarvis already has this fact saved.", reload: false };
    return { message: CHANGED_TEXT, reload: true };
  }
  if (isApi(e, 404)) return { message: GONE_TEXT, reload: true };
  if (isApi(e, 400)) return { message: REFUSALS.includes(message) ? sentence(message) : "Core refused this edit. Check the text and try again.", reload: false };
  if (isApi(e, 413)) return { message: TEXT_RULE, reload: false };
  if (e?.name === "NetworkError") return { message: "No answer from your Home Node. It is unknown whether the edit was saved; reloaded to check.", reload: true };
  return { message: `Not saved. ${failureText(failureOf(error))}`, reload: false };
}

/** The notice after a failed delete; null when the fact is already gone. */
export function deleteFailureText(error: unknown): string | null {
  const e = error as ErrorShape;
  if (isApi(e, 404)) return null;
  if (e?.name === "NetworkError") return "No answer from your Home Node. It is unknown whether the fact was deleted; reloaded to check.";
  return `Not deleted. ${failureText(failureOf(error))}`;
}

// ---- wording ------------------------------------------------------------------

export const authorText = (f: Fact) => (f.created_by === "jarvis" ? "Saved by Jarvis" : "Saved by you");
export const PRIVATE_NOTE = `Facts with sensitivity ${PRIVATE_FROM} or 10 are private: only the local brain on your Home Node uses them, never a cloud model.`;
export const EMPTY_TEXT = "Nothing saved yet. When you tell Jarvis something worth keeping, it shows here.";
