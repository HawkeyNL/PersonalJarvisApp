// Signal copier API (contract, guards and states in copier.ts) and the loader
// its pages use. Calls go through the native auth_request command like every
// other owner endpoint; Vue never sees the session bearer. Only reads and the
// halt: raising risk needs a device signature, which is native work.
import { getJsonAuth, postJsonAuth } from "./api";
import { watch } from "vue";
import { type CopierEnv, type HaltScope } from "./copier";
import { createHalts } from "./copierHalt";
import { homeNodeConfig } from "./homeNode";
import { signedIn, useRead } from "./memecoinApi";
import { COPIER_DATA_SETS, devDataSet, keepDevDataSet, type FixtureSet } from "./tradingApi";

const BASE = "/v1/trading/copier";
export const SIGNAL_LIMIT = 50;
/** The pages follow the copier this often while they are in view. */
export const COPIER_REFRESH_MS = 15_000;

export const copierApi = {
  status: () => getJsonAuth<unknown>(`${BASE}/status`),
  channels: () => getJsonAuth<unknown>(`${BASE}/channels`),
  signals: () => getJsonAuth<unknown>(`${BASE}/signals?limit=${SIGNAL_LIMIT}`),
  /** Both are checked (isEnvironment, isSnowflake) before they reach a path. */
  trade: (environment: CopierEnv, message: string) => getJsonAuth<unknown>(`${BASE}/trades/${environment}/${message}`),
  /** Immediate and unsigned: it only reduces risk, so repeating it is safe. */
  halt: async (scope: HaltScope, flatten: boolean) => {
    if (import.meta.env.DEV && devDataSet.value !== "live") return (await import("./copierFixtures")).haltFixture(devDataSet.value, flatten);
    await signedIn();
    return postJsonAuth<unknown>(`${BASE}/halt`, { ...(scope === "all" ? {} : { environment: scope }), flatten });
  },
};

/** One for the whole app: a halt outlives the page that sent it. */
export const copierHalts = createHalts(copierApi.halt, () => homeNodeConfig.value.origin);
watch(devDataSet, copierHalts.reset);

type Fixtures = typeof import("./copierFixtures");

/** Load one copier read (see useRead). */
export function useCopierRead<T>(opts: {
  live: () => Promise<unknown>;
  fixture: (f: Fixtures, set: FixtureSet) => unknown;
  /** Response guard from copier.ts; null = invalid. */
  read: (x: unknown) => T | null;
  keepShown?: boolean;
}) {
  keepDevDataSet(COPIER_DATA_SETS);
  return useRead<T>({
    read: opts.read,
    keepShown: opts.keepShown,
    load: async () => {
      const set = devDataSet.value;
      if (import.meta.env.DEV && set !== "live") {
        if (set === "loading") return new Promise(() => {}); // held until the switch moves
        if (set === "offline") throw { name: "NetworkError" };
        return opts.fixture(await import("./copierFixtures"), set);
      }
      await signedIn();
      return opts.live();
    },
  });
}
