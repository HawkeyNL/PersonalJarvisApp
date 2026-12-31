// The copier signatures on their way and how they ended. They live outside the
// pages, so choosing another version or leaving the page never loses one. Kept
// per Home Node: an outcome says nothing about another. No Tauri imports, so
// tests load this file.
import { reactive } from "vue";

export type SignNote = { ok: boolean; text: string };
/** One signature that was asked for; without a note it is still on its way. */
export type SignRequest = { label: string; note: SignNote | null };

const sentence = (error: unknown) => (typeof error === "string" ? error.replace(/[^.]$/, "$&.") : "It is not confirmed. Refresh to see the current state.");

export function createSigns(origin: () => string | null) {
  const state = reactive({ requests: {} as Record<string, SignRequest> });
  const at = (id: string) => `${origin()} ${id}`;
  const get = (id: string): SignRequest | null => state.requests[at(id)] ?? null;
  const isBusy = (id: string) => get(id)?.note === null;

  /** Only for a question, never over one that is on its way. */
  function clear(id: string, note: SignNote | null = null): void {
    if (isBusy(id)) return;
    if (note) state.requests[at(id)] = { label: "", note };
    else delete state.requests[at(id)];
  }
  /** `label` names what is signed, so a late outcome still says what it is about. */
  async function run(id: string, label: string, done: string, sign: () => Promise<void>): Promise<void> {
    if (isBusy(id)) return;
    const key = at(id); // the Home Node it was asked for, whatever comes next
    state.requests[key] = { label, note: null };
    let note: SignNote;
    try {
      await sign();
      note = { ok: true, text: done };
    } catch (error) {
      // Native errors are fixed sentences without secrets.
      note = { ok: false, text: `${label}: ${sentence(error)}` };
    }
    state.requests[key] = { label, note };
  }
  return { get, isBusy, clear, run };
}
