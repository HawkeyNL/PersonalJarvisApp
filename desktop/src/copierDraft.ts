// The draft of a template that Jarvis is asked for: which channel it is for and
// how it ended. A proposal can take minutes, so this lives outside the page:
// leaving it neither loses the outcome nor allows a second request. No Tauri
// imports, so tests load this file.
import { reactive } from "vue";
import { DRAFT_UNKNOWN, draftError, readNewVersion } from "./copierSetup.ts";

export type DraftFor = { id: string; name: string; /** Jarvis writes it with AI. */ proposal: boolean };
/** Without an outcome it is still on its way. `version`: saved as that one. */
export type Draft = DraftFor & { outcome: { version: number | null; text: string } | null };

/** Core's own limit is about 150 s; the native request waits a little longer. */
export const PROPOSAL_WAIT = "This can take up to two and a half minutes.";

export function createDrafts(origin: () => string | null) {
  /** One per Home Node: an outcome says nothing about another. */
  const last = reactive<Record<string, Draft>>({});
  const at = () => `${origin()}`;
  const shown = (): Draft | null => last[at()] ?? null;
  const isBusy = () => shown()?.outcome === null;
  function clear(): void {
    if (!isBusy()) delete last[at()];
  }
  /** `missing`: said when Core does not have the route yet. */
  async function run(what: DraftFor, ask: () => Promise<unknown>, missing?: string): Promise<void> {
    if (isBusy()) return;
    const key = at(); // the Home Node it was asked for, whatever comes next
    last[key] = { ...what, outcome: null };
    let outcome: Draft["outcome"];
    try {
      const version = readNewVersion(await ask());
      outcome = { version, text: version === null ? DRAFT_UNKNOWN : `Version ${version} is saved as a draft. It trades nothing until you test and approve it.` };
    } catch (error) {
      outcome = { version: null, text: draftError(error, missing) };
    }
    last[key] = { ...what, outcome };
  }
  return { shown, isBusy, clear, run };
}
