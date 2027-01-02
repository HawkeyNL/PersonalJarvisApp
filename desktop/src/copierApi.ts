// Signal copier API (contract, guards and states in copier.ts) and the loader
// its pages use. Calls go through the native auth_request command like every
// other owner endpoint; Vue never sees the session bearer. Only reads, drafts
// and the halt go out from here. Raising risk is signed by a native command,
// which re-reads Core's state itself; the page only says what it showed.
import { invoke } from "@tauri-apps/api/core";
import { deleteJsonAuth, getJsonAuth, postJsonAuth } from "./api";
import { watch } from "vue";
import { copierFailure, readStatus, type CopierEnv, type HaltScope } from "./copier";
import { createHalts } from "./copierHalt";
import { createSignedLimits } from "./copierLimits";
import { createDrafts } from "./copierDraft";
import { createSigns } from "./copierSign";
import { type Config, type HistoryDays, type Mandate } from "./copierSetup";
import { homeNodeConfig } from "./homeNode";
import { signedIn, useRead } from "./memecoinApi";
import { COPIER_DATA_SETS, devDataSet, keepDevDataSet, type FixtureSet } from "./tradingApi";

const BASE = "/v1/trading/copier";
export const SIGNAL_LIMIT = 50;
/** The pages follow the copier this often while they are in view. */
export const COPIER_REFRESH_MS = 15_000;

/** One write or on-demand read; a dev data set answers from the fixtures. */
async function call(fixture: (f: Fixtures, set: FixtureSet) => unknown, live: () => Promise<unknown>): Promise<unknown> {
  const set = devDataSet.value;
  if (import.meta.env.DEV && set !== "live") {
    if (set === "loading") return new Promise(() => {}); // held until the switch moves
    if (set === "offline") throw { name: "NetworkError" };
    return fixture(await import("./copierFixtures"), set);
  }
  await signedIn();
  return live();
}

/** macOS only: prompts for Touch ID, signs and posts. Rejects with a message.
 *  A dev data set signs nothing. */
async function sign(command: string, args: Record<string, unknown>): Promise<void> {
  const set = devDataSet.value;
  if (import.meta.env.DEV && set !== "live") {
    if (set === "demo" || set === "halted") return;
    throw "Core did not confirm it (HTTP 503). The outcome is unknown; refresh to check.";
  }
  await signedIn();
  await invoke(command, args);
}

export const copierApi = {
  status: () => getJsonAuth<unknown>(`${BASE}/status`),
  channels: () => getJsonAuth<unknown>(`${BASE}/channels`),
  signals: () => getJsonAuth<unknown>(`${BASE}/signals?limit=${SIGNAL_LIMIT}`),
  /** Both are checked (isEnvironment, isSnowflake) before they reach a path. */
  trade: (environment: CopierEnv, message: string) => getJsonAuth<unknown>(`${BASE}/trades/${environment}/${message}`),
  /** Immediate and unsigned: it only reduces risk, so repeating it is safe. */
  halt: (scope: HaltScope, flatten: boolean) => call(
    (f, set) => f.haltFixture(set, flatten),
    () => postJsonAuth<unknown>(`${BASE}/halt`, { ...(scope === "all" ? {} : { environment: scope }), flatten }),
  ),

  // Setup. Every id is checked with isSnowflake before it reaches a path.
  guilds: () => getJsonAuth<unknown>(`${BASE}/guilds`),
  guildChannels: (guild: string) => call((f, set) => f.guildChannelsFixture(set, guild), () => getJsonAuth(`${BASE}/guilds/${guild}/channels`)),
  /** Reads Discord with the owner's account, so only ever on a press. */
  history: (channel: string, days: HistoryDays) => call((f, set) => f.historyFixture(set), () => getJsonAuth(`${BASE}/channels/${channel}/history?days=${days}`)),
  channel: (channel: string) => getJsonAuth<unknown>(`${BASE}/channels/${channel}`),
  preview: (channel: string, days: HistoryDays, config: Config) => call((f, set) => f.previewFixture(set), () => postJsonAuth(`${BASE}/channels/${channel}/preview`, { days, config })),
  /** Jarvis writes a draft from the chosen authors' messages. */
  propose: (channel: string, guild_id: string, days: HistoryDays, authors: string[]) =>
    call((f, set) => f.newVersionFixture(set), () => postJsonAuth(`${BASE}/channels/${channel}/proposals`, { guild_id, days, authors })),
  /** Stores a draft; it trades nothing until it is approved with a signature. */
  saveVersion: (channel: string, guild_id: string, config: Config) => call((f, set) => f.newVersionFixture(set), () => postJsonAuth(`${BASE}/channels/${channel}/versions`, { guild_id, config })),
  /** Immediate and unsigned: it only ends new trades from this channel. */
  stop: (channel: string) => call((f, set) => f.stopFixture(set, channel), () => deleteJsonAuth(`${BASE}/channels/${channel}`)),
  mandate: (channel: string, environment: CopierEnv) => getJsonAuth<unknown>(`${BASE}/mandates/dc-${channel}/${environment}`),
  /** `config` is what the page shows; native code compares it with the bytes it signs. */
  approve: (channel: string, reviewed: { version: number; activeVersion: number | null; config: Config }) => sign("copier_approve_config", { channel, reviewed }),
  /** `seenSha256`: the state these limits were compared with. */
  signMandate: (channel: string, mandate: Mandate, seenSha256: string) => sign("copier_set_mandate", { channel, mandate, seenSha256 }),
  resume: (environment: CopierEnv, seenSha256: string) => sign("copier_resume", { environment, seenSha256 }),
  symbols: (environment: CopierEnv) => getJsonAuth<unknown>(`${BASE}/symbols?environment=${environment}`),
};

/** Whether limits can be signed on this Home Node; true while that is unknown. */
export const mayHaveCopier = () => copierApi.status().then((x) => readStatus(x)?.enabled !== false, (error) => copierFailure(error) !== "no-api");

/** One for the whole app: a halt outlives the page that sent it. */
export const copierHalts = createHalts(copierApi.halt, () => homeNodeConfig.value.origin);
watch(devDataSet, copierHalts.reset);
export const signedLimits = createSignedLimits((channel, env) => call((f, set) => f.mandateFixture(set, env), () => copierApi.mandate(channel, env)), () => homeNodeConfig.value.origin);
watch(devDataSet, signedLimits.reset, { flush: "sync" });
/** Likewise for signatures. */
export const copierSigns = createSigns(() => homeNodeConfig.value.origin);
/** And for the one draft that can be on its way: asking again while Core may
 *  still be working on it would cost a second AI request. */
export const copierDrafts = createDrafts(() => homeNodeConfig.value.origin);
watch(devDataSet, copierDrafts.clear);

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
    load: () => call(opts.fixture, opts.live),
  });
}
