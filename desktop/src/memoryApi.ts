// Memory calls (contract and guards in memory.ts). They go through the native
// auth_request command like every other owner endpoint; Vue never sees the
// session bearer. Answers are raw: the page passes them through the guards.
import { onMounted, onUnmounted } from "vue";
import { listen } from "@tauri-apps/api/event";
import { deleteAuth, getJsonAuth, patchJsonAuth } from "./api";
import { currentAuthStatus } from "./auth";
import { isId } from "./crypto";
import { isCursor } from "./memecoin";
import { PAGE_SIZE, isMemoryChanged, type FactEdit } from "./memory";

/** No call without a session: the page shows "sign in again" instead. */
async function signedIn(): Promise<void> {
  if (!(await currentAuthStatus()).authenticated) throw { name: "ApiError", status: 401 };
}

function factPath(id: string): string {
  if (!isId(id)) throw new Error("invalid memory id");
  return `/v1/memories/${id}`;
}

export const memoryApi = {
  /** `before` only as Core sent it in next_before. */
  list: async (before?: string) => {
    if (before !== undefined && !isCursor(before)) throw new Error("invalid cursor");
    await signedIn();
    return getJsonAuth<unknown>(`/v1/memories?limit=${PAGE_SIZE}${before ? `&before=${encodeURIComponent(before)}` : ""}`);
  },
  update: async (id: string, revision: number, body: FactEdit) => {
    const path = `${factPath(id)}?expected_revision=${revision}`;
    await signedIn();
    return patchJsonAuth<unknown>(path, body);
  },
  remove: async (id: string) => {
    const path = factPath(id);
    await signedIn();
    return deleteAuth(path);
  },
};

/** Reload when the realtime socket (re)connects or Core says the facts
 *  changed (`memory.changed`). No reload on focus: it would drop the older
 *  pages the owner loaded. */
export function useMemoryRefetch(reload: () => void): void {
  let unlisten: (() => void) | undefined;
  let gone = false;
  onMounted(() => {
    // Promise.resolve first: outside Tauri, listen throws instead of rejecting.
    Promise.resolve().then(() => listen<{ type?: unknown }>("jarvis-realtime", (event) => {
      if (event.payload?.type === "connection.ready" || isMemoryChanged(event.payload)) reload();
    })).then((stop) => (gone ? stop() : (unlisten = stop)), () => { /* browser preview: no realtime */ });
  });
  onUnmounted(() => {
    gone = true;
    unlisten?.();
  });
}
