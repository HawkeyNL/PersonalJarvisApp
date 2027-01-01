// The copier signatures on their way and how they ended. They live outside the
// pages, so choosing another version or leaving the page never loses one. Kept
// per Home Node: an outcome says nothing about another. No Tauri imports, so
// tests load this file.
import { reactive } from "vue";

/** `facts`: what Core answered, from the moment it was asked. */
export type SignNote = { ok: boolean; text: string; facts?: string[] };
/** One signature that was asked for; without a note it is still on its way. */
export type SignRequest = {
  label: string;
  note: SignNote | null;
  /** The reported state it was asked in, and the first other one after it. */
  from: string | null;
  after: string | null;
  /** When the outcome came, on this device's clock. */
  at: number | null;
};
/** What Core reports now: `reported` identifies the state (null: not known),
 *  `agrees` says that it is what a signature with text `done` led to. */
export type SignState = { done: string; reported: string | null; agrees: boolean };

const sentence = (error: unknown) => (typeof error === "string" ? error.replace(/[^.]$/, "$&.") : "It is not confirmed. Refresh to see the current state.");

export function createSigns(origin: () => string | null, clock: () => number = Date.now) {
  const state = reactive({ requests: {} as Record<string, SignRequest> });
  const at = (id: string) => `${origin()} ${id}`;
  const get = (id: string): SignRequest | null => state.requests[at(id)] ?? null;
  const isBusy = (id: string) => get(id)?.note === null;

  /** Only for a question, never over one that is on its way. */
  function clear(id: string, note: SignNote | null = null): void {
    if (isBusy(id)) return;
    if (note) state.requests[at(id)] = { label: "", note, from: null, after: null, at: clock() };
    else delete state.requests[at(id)];
  }
  /** `label` names what is signed, so a late outcome still says what it is about. */
  async function run(id: string, label: string, done: string, sign: () => Promise<string[] | void>, from: string | null = null): Promise<void> {
    if (isBusy(id)) return;
    const key = at(id); // the Home Node it was asked for, whatever comes next
    state.requests[key] = { label, note: null, from, after: null, at: null };
    let note: SignNote;
    try {
      const facts = await sign();
      note = { ok: true, text: done, ...(facts ? { facts } : {}) };
    } catch (error) {
      // Native errors are fixed sentences without secrets.
      note = { ok: false, text: `${label}: ${sentence(error)}` };
    }
    state.requests[key] = { label, note, from, after: null, at: clock() };
  }

  /** Each newly reported state. A success goes once Core reports another state
   *  than the one it led to, so it never describes what is no longer so. */
  function report(id: string, reported: string | null): void {
    const r = get(id);
    if (!r?.note?.ok || reported === null) return;
    if (r.after === null) {
      if (reported !== r.from) r.after = reported;
    } else if (reported !== r.after) clear(id);
  }
  /** What to show now. A failure or unknown outcome always stays; a success
   *  only reads as the state while Core reports that state. */
  function shown(id: string, now: SignState): SignNote | null {
    const r = get(id);
    if (!r?.note?.ok) return r?.note ?? null;
    if (r.after === null) return { ...r.note, text: "Core confirmed it. Refresh if this page does not show it yet." };
    return r.note.text === now.done && r.after === now.reported && now.agrees ? r.note : null;
  }
  return { get, isBusy, clear, run, report, shown };
}
