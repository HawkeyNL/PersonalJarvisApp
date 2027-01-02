// The halt of the signal copier: what is being asked, what is on its way and
// how it ended. It lives outside the pages, so leaving one or a poll that says
// "switched off" never hides a halt. No Tauri imports, so tests load this file.
import { reactive } from "vue";
import { sendHalt, type HaltOutcome, type HaltScope } from "./copier.ts";

/** The open question. Closing positions is a second question of its own. */
export type HaltAsk = { scope: HaltScope; flatten: boolean; since: number; /** A press on the closing confirm was held back. */ held: boolean };
/** One halt that was sent; without an outcome it is still on its way. `origin`
 *  is the Home Node it was sent to: its result says nothing about another. */
export type HaltRequest = { id: number; origin: string | null; scope: HaltScope; flatten: boolean; outcome: HaltOutcome | null };

/** A pointer press on the closing confirm this soon after the question came up
 *  was meant for what was there before. */
export const HALT_HOLD_MS = 500;

/** `a` asks for at least everything `b` asked for. */
const covers = (a: HaltRequest, b: HaltRequest) => a.origin === b.origin && (a.scope === "all" || a.scope === b.scope) && (a.flatten || !b.flatten);

export function createHalts(post: (scope: HaltScope, flatten: boolean) => Promise<unknown>, origin: () => string | null, now: () => number = () => performance.now()) {
  const state = reactive({ ask: null as HaltAsk | null, requests: [] as HaltRequest[], /** Counts finished requests. */ settled: 0 });
  let last = 0;

  /** What was sent to the Home Node this app uses now. */
  const visible = () => state.requests.filter((r) => r.origin === origin());

  /** Also while another halt is on its way: a wider one must never wait. */
  function ask(scope: HaltScope, flatten = false): void {
    state.ask = { scope, flatten, since: now(), held: false };
  }
  function askFlatten(): void {
    if (state.ask) ask(state.ask.scope, true);
  }
  function cancel(): void {
    state.ask = null;
  }

  /** Send what is asked. Null when nothing was sent. A plain halt only reduces
   *  risk, so it always goes at the first press. Closing positions is held
   *  back for the rest of a double-click and for a press that came too soon.
   *  `detail` is the event's click count: 0 from the keyboard, never held. */
  function confirm(detail: number): { id: number; done: Promise<void> } | null {
    if (!state.ask) return null;
    if (state.ask.flatten && (detail > 1 || (detail === 1 && now() - state.ask.since < HALT_HOLD_MS))) {
      state.ask.held = true;
      return null;
    }
    const { scope, flatten } = state.ask;
    const id = ++last;
    state.ask = null;
    state.requests.unshift({ id, origin: origin(), scope, flatten, outcome: null });
    return { id, done: sendHalt(scope, flatten, () => post(scope, flatten)).then((outcome) => settle(id, outcome)) };
  }

  function settle(id: number, outcome: HaltOutcome): void {
    const request = state.requests.find((r) => r.id === id);
    if (!request) return; // cleared meanwhile
    request.outcome = outcome;
    // An outcome goes once a newer one covers it, never because of another account's.
    state.requests = state.requests.filter((r) => !r.outcome || !state.requests.some((n) => n.id > r.id && n.outcome && covers(n, r)));
    state.settled++;
  }

  function dismiss(id: number): void {
    state.requests = state.requests.filter((r) => r.id !== id || !r.outcome);
  }
  function reset(): void {
    state.ask = null;
    state.requests = [];
  }
  return { state, visible, ask, askFlatten, cancel, confirm, dismiss, reset };
}
