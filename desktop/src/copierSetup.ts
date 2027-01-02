// Signal copier setup: servers, channels, history, template versions, replay
// and the limits form. Same rules as copier.ts; pure, so tests load it.
//
// Core serves (owner session), base /v1/trading/copier:
//   GET  /guilds                        -> { guilds: [{ id, name }] }
//   GET  /guilds/{id}/channels          -> { channels: [{ id, name }] }
//   GET  /channels/{id}/history?days=   -> { messages: HistoryMessage[], complete }
//   GET  /channels/{id}                 -> { channel, versions: Version[] }, newest first
//   POST /channels/{id}/preview { days, config }              -> Replay (below)
//   POST /channels/{id}/proposals { guild_id, days, authors } -> { version }
//   POST /channels/{id}/versions { guild_id, config }         -> { version }
//   DELETE /channels/{id}                -> { status: "inactive", channel_id, simulation, production }, no new
//     trades; each account a StopState or null. 503: the stop is not confirmed
//   GET  /mandates/dc-{channel id}/{environment}              -> { mandate: Mandate | null, mandate_sha256 }
//   GET  /symbols?environment=                                -> { symbols: string[] }
// A 4xx with { error } carries a reason in plain text, such as the template
// compiler's. Message text passes through Core and is shown as text only.
import {
  ENVIRONMENTS, copierFailure, copierFailureText, isEnvironment, isMs, isSha256, isSnowflake, isVersionNumber, readChannel, readList, readOutcome, readStopReport, stopFacts,
  type CopierChannel, type CopierEnv, type Outcome,
} from "./copier.ts";
import { isBool, isCount, isDec, isList, isObj, isText, nullable, type Obj } from "./memecoin.ts";
import type { SignRequest } from "./copierSign.ts";
import { plain, type DiffRow } from "./memeStrategies.ts";

export const HISTORY_DAYS = [7, 30, 60] as const;
export type HistoryDays = (typeof HISTORY_DAYS)[number];
export const SETUP_LIMITS = { guilds: 200, channels: 500, messages: 5000, text: 4096, versions: 20, diff: 64, value: 4096, config: 80 * 1024, symbols: 5000, map: 50 } as const;

export type Named = { id: string; name: string };
export type HistoryMessage = {
  message_id: string;
  author_id: string;
  author_name: string | null;
  content: string;
  created_at_ms: number;
  /** Set when the text is not the one first posted. */
  edited_at_ms: number | null;
  has_attachments: boolean;
  /** `content` is only what the author added to someone's message. */
  forwarded: boolean;
};
export type History = { messages: HistoryMessage[]; complete: boolean };
export type Config = { template: Obj; symbols: Record<CopierEnv, Record<string, string>> };
export type Version = {
  version: number;
  author: "owner" | "jarvis";
  created_at_ms: number;
  config_sha256: string;
  config: Config;
  /** Core's per-field diff to the active version; null when none is active. */
  diff: DiffRow[] | null;
};
export type ChannelDetail = { channel: CopierChannel; versions: Version[] };
export type ReplayRow = HistoryMessage & { outcome: Outcome; target_message_id: string | null };
export type Replay = { rows: ReplayRow[]; complete: boolean };

// ---- guards -----------------------------------------------------------------

/** Message text for display: line breaks stay, other control and format
 *  characters (bidi overrides, zero-width) go, so it reads as what it holds. */
export const cleanText = (text: string) => text.replace(/\r\n?/g, "\n").replace(/[^\P{Cc}\n]|[\u2028\u2029]/gu, " ").replace(/\p{Cf}/gu, "");

const readNamed = (x: unknown): Named | null =>
  isObj(x) && isSnowflake(x.id) && isText(x.name, 100) ? { id: x.id, name: plain(x.name) ?? "Without a name" } : null;
export const readGuilds = (x: unknown) => (isObj(x) ? readList(x.guilds, SETUP_LIMITS.guilds, readNamed) : null);
export const readGuildChannels = (x: unknown) => (isObj(x) ? readList(x.channels, SETUP_LIMITS.channels, readNamed) : null);

function readMessage(m: unknown): HistoryMessage | null {
  if (!isObj(m) || !isSnowflake(m.message_id) || !isSnowflake(m.author_id) || !nullable(m.author_name, (n) => isText(n, 100))) return null;
  if (!isText(m.content, SETUP_LIMITS.text) || !isMs(m.created_at_ms) || !isBool(m.has_attachments)) return null;
  if (!nullable(m.edited_at_ms, isMs) || !isBool(m.forwarded)) return null;
  return {
    message_id: m.message_id, author_id: m.author_id, author_name: plain(m.author_name), content: cleanText(m.content),
    created_at_ms: m.created_at_ms as number, has_attachments: m.has_attachments,
    edited_at_ms: (m.edited_at_ms as number | null | undefined) ?? null, forwarded: m.forwarded,
  };
}

export function readHistory(x: unknown): History | null {
  const messages = isObj(x) ? readList(x.messages, SETUP_LIMITS.messages, readMessage) : null;
  return messages && isBool((x as Obj).complete) ? { messages, complete: (x as Obj).complete as boolean } : null;
}

const isContract = (x: unknown) => typeof x === "string" && /^[A-Z0-9]{2,32}$/.test(x);
const readMap = (x: unknown): Record<string, string> | null =>
  isObj(x) && Object.keys(x).length <= SETUP_LIMITS.map && Object.entries(x).every(([k, v]) => isContract(k) && isContract(v)) ? ({ ...x } as Record<string, string>) : null;

export function readConfig(x: unknown): Config | null {
  if (!isObj(x) || !isObj(x.template) || !isObj(x.symbols) || JSON.stringify(x).length > SETUP_LIMITS.config) return null;
  const simulation = readMap(x.symbols.simulation);
  const production = readMap(x.symbols.production);
  return simulation && production ? { template: x.template, symbols: { simulation, production } } : null;
}

/** JSON with every invisible character as its \u escape: the same value, but
 *  the owner sees what a pattern really holds before signing it. */
export const showHidden = (json: string) =>
  json.replace(/[\x7f-\x9f\p{Cf}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}\p{Co}\p{Cn}\u2800]|(?! )\p{Zs}/gu, (c) => c.split("").map((u) => `\\u${u.charCodeAt(0).toString(16).padStart(4, "0")}`).join(""));
export const prettyJson = (x: object) => showHidden(JSON.stringify(x, null, 2));
const asJson = (x: unknown) => (x === undefined ? "—" : showHidden(JSON.stringify(x)));
const readDiffRow = (d: unknown): DiffRow | null =>
  isObj(d) && isText(d.field, 200) && [d.from, d.to].every((v) => asJson(v).length <= SETUP_LIMITS.value) ? { field: d.field, from: asJson(d.from), to: asJson(d.to) } : null;

function readVersion(v: unknown): Version | null {
  if (!isObj(v) || !isVersionNumber(v.version) || (v.author !== "owner" && v.author !== "jarvis") || !isMs(v.created_at_ms)) return null;
  if (!isSha256(v.config_sha256)) return null;
  const config = readConfig(v.config);
  const diff = v.diff == null ? null : readList(v.diff, SETUP_LIMITS.diff, readDiffRow);
  if (!config || (v.diff != null && !diff)) return null;
  return { version: v.version as number, author: v.author, created_at_ms: v.created_at_ms as number, config_sha256: v.config_sha256, config, diff };
}

/** Null also when Core answers for another channel. */
export function readChannelDetail(x: unknown, id: string): ChannelDetail | null {
  if (!isObj(x)) return null;
  const channel = readChannel(x.channel);
  const versions = readList(x.versions, SETUP_LIMITS.versions, readVersion);
  return channel && channel.id === id && versions ? { channel, versions } : null;
}

export function readReplay(x: unknown): Replay | null {
  if (!isObj(x) || !isBool(x.complete)) return null;
  const rows = readList(x.messages, SETUP_LIMITS.messages, (m): ReplayRow | null => {
    const message = readMessage(m);
    const outcome = isObj(m) ? readOutcome(m.outcome) : null;
    if (!message || !outcome || !nullable((m as Obj).target_message_id, isSnowflake)) return null;
    return { ...message, outcome, target_message_id: ((m as Obj).target_message_id as string | undefined) ?? null };
  });
  return rows ? { rows, complete: x.complete } : null;
}

export const readNewVersion = (x: unknown) => (isObj(x) && isVersionNumber(x.version) ? (x.version as number) : null);
export const readSymbols = (x: unknown) => (isObj(x) && isList(x.symbols, SETUP_LIMITS.symbols, isContract) ? (x.symbols as string[]) : null);

// ---- failures of a setup call -------------------------------------------------

/** A refused call in words. Core's own reason is shown as text. */
export function setupError(error: unknown): string {
  const e = error as { name?: string; status?: number; body?: unknown } | null;
  const reason = isObj(e?.body) && typeof e.body.error === "string" ? plain(e.body.error.slice(0, 500)) : null;
  if (e?.name === "ApiError" && typeof e.status === "number" && e.status >= 400 && e.status < 500 && ![401, 404, 405].includes(e.status)) {
    if (reason) return `Refused: ${reason}`;
    if (e.status === 429) return "Too many requests. Wait a minute, then try again.";
  }
  return copierFailureText(copierFailure(error));
}

/** Why a draft was not made. Only a refusal proves that nothing was saved;
 *  after a timeout or a server error it may be there. */
export function draftError(error: unknown, /** Said when Core does not have this route yet. */ missing?: string): string {
  const e = error as { name?: string; status?: number; body?: unknown } | null;
  if (missing && e?.name === "ApiError" && [404, 405].includes(e.status ?? 0) && !(isObj(e.body) && e.body.error)) return `Not saved. ${missing}`;
  if (e?.name === "ApiError" && typeof e.status === "number" && e.status >= 400 && e.status < 500) return `Not saved. ${setupError(error)}`;
  return `${DRAFT_UNKNOWN} ${setupError(error)}`;
}
export const DRAFT_UNKNOWN = "It is unknown whether the draft was saved. It may still appear in the channel's version list, so look there before you try again.";

export const STOP_LABEL = "Stop copying this channel";
/** What a stop does: in the confirm step and again in its outcome. */
export const STOP_FACTS = [
  "No new signals are copied. An entry that was already sent can still open.",
  "Trades that are open now stay open, with the stop they have on WEEX. Stopping closes nothing.",
  'Follow-ups for these trades, such as "SL to entry" or "close all", and edits or deletions of their signals may still be carried out, in simulation only. Check the trades on WEEX yourself.',
];
/** The outcome of a stop and whether Core still reports it: a new approval ends it. */
export const stopState = (c: { name: string; active_version: number | null }) => ({
  done: `Stopped copying ${c.name}. ${STOP_FACTS.join(" ")}`, reported: `${c.active_version}`, agrees: c.active_version === null,
});
/** Stop one channel. Rejects with a sentence unless Core confirms this one;
 *  returns what Core knows per account. `earlier`: the stop before this one is
 *  still not confirmed, so a refusal of this one does not settle that. */
export async function stopCopying(channel: string, send: () => Promise<unknown>, earlier = false): Promise<string[]> {
  let answer: unknown;
  try {
    answer = await send();
  } catch (error) {
    const e = error as { name?: string; status?: number } | null;
    if (e?.name === "ApiError" && typeof e.status === "number" && e.status >= 400 && e.status < 500) {
      throw earlier ? `This attempt was refused. The earlier stop is still not confirmed. ${setupError(error)} Stop again, or use Halt to stop all new trades now.`
        : `${NOT_STOPPED} ${setupError(error)} New trades can still open; use Halt to stop them all.`;
    }
    if (e?.name === "ApiError" && e.status === 503) throw "The stop could not be confirmed. Core may already refuse new entries of this channel, but after a restart they may still open, and so may an entry that was already sent. Stop again, which is safe, or use Halt to stop all new trades now.";
    throw STOP_UNKNOWN;
  }
  if (!isObj(answer) || answer.status !== "inactive" || answer.channel_id !== channel) throw STOP_UNKNOWN;
  return stopFacts(readStopReport(answer));
}
const NOT_STOPPED = "Not stopped.";
/** A stop ended without a clear answer. Only a refusal with none before it
 *  starts with NOT_STOPPED, so this lasts until a stop is confirmed. */
export const stopUnclear = (r: SignRequest | null) => !!r?.note && !r.note.ok && !r.note.text.startsWith(`${r.label}: ${NOT_STOPPED}`);
/** The last stop of this channel may or may not hold: it is on its way, had no
 *  clear answer, or was confirmed after the channel was last read. */
export const stopUnconfirmed = (r: SignRequest | null) => !!r && (!r.note || (r.note.ok ? r.after === null : stopUnclear(r)));
const STOP_UNKNOWN = "Core did not confirm it, so new trades may still open. Refresh to see the channel's state, or use Halt to stop all new trades now.";

// ---- authors ------------------------------------------------------------------

export type Author = { id: string; label: string; count: number; sample: string };
/** Who posted, busiest first; `sample` is their newest message with text. */
export function authorsOf(messages: HistoryMessage[]): Author[] {
  const by = new Map<string, Author>();
  for (const m of messages) {
    const a = by.get(m.author_id) ?? { id: m.author_id, label: m.author_name ?? `Author ${m.author_id}`, count: 0, sample: "" };
    a.count++;
    a.sample ||= m.content.trim();
    by.set(m.author_id, a);
  }
  return [...by.values()].sort((a, b) => b.count - a.count);
}

// ---- config editing -------------------------------------------------------------

const PRICE = "[0-9][0-9.,]*";
/** A small working template to start from, for "BTC long 94200, SL 93200, TP 95400". */
export const exampleConfig = (authors: string[]): Config => ({
  template: {
    version: 1,
    authors,
    instruments: { BTCUSD: ["btc", "btcusd", "bitcoin"] },
    entry_patterns: [`(?P<instrument>[a-z]+) (?P<side>long|short) (?P<entry>${PRICE}),? sl:? (?P<sl>${PRICE}),? tp:? (?P<tp1>${PRICE})(?: / (?P<tp2>${PRICE}))?`],
    side_words: { buy: ["long"], sell: ["short"] },
    market_words: [],
    followups: [{ actions: ["move_sl_to_entry"], pattern: "sl to entry" }],
    decimal_separator: ".",
    thousands_separator: ",",
  },
  symbols: { simulation: {}, production: {} },
});

export type Parsed = { template: Obj; error: null } | { template: null; error: string };
/** The editor's text as a template. Core compiles it; this only catches what
 *  is not JSON or too large. */
export function parseTemplate(text: string): Parsed {
  if (new TextEncoder().encode(text).length > 64 * 1024) return { template: null, error: "The template is larger than 64 KB." };
  try {
    const x: unknown = JSON.parse(text);
    return isObj(x) ? { template: x, error: null } : { template: null, error: "The template must be a JSON object, between { and }." };
  } catch (error) {
    return { template: null, error: `This is not valid JSON. ${error instanceof Error ? error.message : ""}`.trim() };
  }
}

/** The template's instruments with their names in messages; Core's own rule
 *  (capitals and digits) keeps any other key out of the map. */
export const instrumentsOf = (template: Obj | null): { name: string; aliases: string[] }[] =>
  isObj(template?.instruments)
    ? Object.entries(template.instruments).filter(([name]) => isContract(name)).slice(0, SETUP_LIMITS.map).map(([name, a]) => ({ name, aliases: Array.isArray(a) ? a.filter((s): s is string => typeof s === "string") : [] }))
    : [];

/** Only filled-in contracts of instruments the template still has. */
export function buildConfig(template: Obj, symbols: Config["symbols"]): Config {
  const names = instrumentsOf(template).map((i) => i.name);
  const keep = (env: CopierEnv) => Object.fromEntries(names.flatMap((n) => { const s = (symbols[env][n] ?? "").trim().toUpperCase(); return s ? [[n, s]] : []; }));
  return { template, symbols: { simulation: keep("simulation"), production: keep("production") } };
}

/** One text per content, whatever the order of the contract map. */
export const printConfig = (c: Config) => JSON.stringify([c.template, ENVIRONMENTS.map((env) => Object.entries(c.symbols[env]).sort())]);

/** The chosen version. Core lists only the newest ones, so the one that was
 *  `opened` stays open, with the edits on it, when it drops off that list. */
export const openVersion = (list: Version[], chosen: number | null, opened: Version | null): Version | null =>
  list.find((v) => v.version === chosen) ?? (list.length && opened?.version === chosen ? opened : null);

/** What the editor holds. `shown` is its content (null: not valid JSON),
 *  `open` the version it started from, `saved` the last draft Core saved with
 *  exactly the content that was sent. */
export function editorState(shown: string | null, open: Version | null, saved: { version: number; content: string } | null) {
  const differs = open !== null && shown !== printConfig(buildConfig(open.config.template, open.config.symbols));
  /** It holds the saved draft, but that version is not open yet. */
  const isSaved = differs && saved !== null && shown === saved.content && open?.version !== saved.version;
  return { differs, isSaved, dirty: differs && !isSaved };
}

/** What is wrong with one contract name, or null. `listed` null: not known. */
export function contractIssue(value: string, listed: string[] | null): string | null {
  const v = value.trim().toUpperCase();
  if (!v) return null;
  if (!isContract(v)) return "Use letters and digits only, such as BTCUSDT.";
  return listed && !listed.includes(v) ? "WEEX does not list this contract here." : null;
}

/** Things Core accepts but the owner should look at before approving. */
export function templateWarnings(template: Obj | null): string[] {
  const followups = Array.isArray(template?.followups) ? template.followups : [];
  // Letters of other alphabets, and wide forms of Latin ones, can look the same.
  const foreign = [...new Set(JSON.stringify(template ?? {}).match(/[\uff21-\uff5a]|(?!\p{Script=Latin})\p{L}/gu) ?? [])];
  const letters = foreign.slice(0, 8).map((c) => `${c} (U+${c.codePointAt(0)?.toString(16).toUpperCase().padStart(4, "0")})`).join(", ");
  const lookalike = letters ? [`The template has letters that are not Latin: ${letters}${foreign.length > 8 ? " and more" : ""}. They can look like Latin letters and match other messages than you expect.`] : [];
  return [...lookalike, ...followups.flatMap((f, i) =>
    isObj(f) && Array.isArray(f.actions) && f.actions.length > 1 && typeof f.pattern === "string" && /\.[*+]\??\)*\$?$/.test(f.pattern.trim())
      ? [`Follow-up ${i + 1} combines actions and its pattern ends in ".*" or ".+". It can then match a message that says more, such as "SL to entry, close all later", and act on only part of it. End the pattern after the last word you expect.`]
      : [])];;
}

export const REPLAY_FILTERS = ["All", "Signals", "Follow-ups", "Skipped"] as const;
export type ReplayFilter = (typeof REPLAY_FILTERS)[number];
export const replayKind = (o: Outcome): ReplayFilter => (o.kind === "entry" ? "Signals" : o.kind === "followup" ? "Follow-ups" : "Skipped");

/** Accounts without a contract for this instrument: they would skip it. */
export const unmappedIn = (instrument: string, symbols: Config["symbols"]) => ENVIRONMENTS.filter((env) => !Object.prototype.hasOwnProperty.call(symbols[env], instrument));

// ---- mandate form ---------------------------------------------------------------

export type LimitField = {
  /** The mandate's own field name. */
  key: string;
  label: string;
  help: string;
  unit: string;
  min: number;
  max: number;
  /** Zero itself is refused. */
  above?: boolean;
  whole?: boolean;
  /** Milliseconds in the mandate for one unit in the form. */
  scale?: number;
  more?: boolean;
};

/** Every limit of the mandate with the broker's own bounds. */
export const LIMIT_FIELDS: LimitField[] = [
  { key: "risk_per_trade_pct", label: "Risk per trade", help: "of equity, fees and slippage included", unit: "%", min: 0, max: 5, above: true },
  { key: "daily_loss_pct", label: "24-hour loss limit", help: "losses plus open risk, all channels together", unit: "%", min: 0, max: 20, above: true },
  { key: "weekly_loss_pct", label: "7-day loss limit", help: "reaching it switches the channel off", unit: "%", min: 1, max: 100 },
  { key: "max_open_positions", label: "Open trades", help: "at once, all channels together", unit: "", min: 1, max: 20, whole: true },
  { key: "max_trades_per_day", label: "Trades per day", help: "accepted signals", unit: "", min: 1, max: 100, whole: true },
  { key: "max_leverage", label: "Highest leverage", help: "isolated margin", unit: "×", min: 1, max: 20, whole: true },
  { key: "max_signal_age_ms", label: "Oldest signal", help: "older messages are skipped", unit: "s", min: 0, max: 600, above: true, scale: 1000 },
  { key: "sl_min_distance_pct", label: "Closest stop", help: "from every entry and the live price", unit: "%", min: 0, max: 50, above: true, more: true },
  { key: "sl_max_distance_pct", label: "Farthest stop", help: "from every entry and the live price", unit: "%", min: 0, max: 50, above: true, more: true },
  { key: "tp_max_distance_pct", label: "Farthest target", help: "catches misread prices", unit: "%", min: 0, max: 100, above: true, more: true },
  { key: "max_entry_deviation_bps", label: "Entry distance", help: "live price from the signal's entry", unit: "bps", min: 1, max: 1000, whole: true, more: true },
  { key: "slippage_bps", label: "Entry slippage", help: "price cap of an immediate entry", unit: "bps", min: 0, max: 500, whole: true, more: true },
  { key: "stop_slippage_bps", label: "Stop slippage", help: "budgeted for the stop fill", unit: "bps", min: 1, max: 1000, whole: true, more: true },
  { key: "maintenance_margin_pct", label: "Maintenance margin", help: "assumed when choosing leverage", unit: "%", min: 0, max: 10, above: true, more: true },
  { key: "cooldown_after_losses", label: "Losses before a break", help: "in a row", unit: "", min: 1, max: 50, whole: true, more: true },
  { key: "cooldown_ms", label: "Length of the break", help: "after the last loss", unit: "min", min: 0, max: 10_080, scale: 60_000, more: true },
];

export const ENTRY_MODES = [
  { id: "split", label: "Split", help: "Half of the risk at each price." },
  { id: "best_price", label: "Best price", help: "One order at the better price: the lower for a buy, the higher for a sell." },
  { id: "market_if_inside", label: "Market if inside", help: "Enter now when the price is between the two. Otherwise wait at the first price it reaches." },
] as const;
export type EntryMode = (typeof ENTRY_MODES)[number]["id"];

export type MandateForm = {
  limits: Record<string, string>;
  /** Days until it expires, from the moment of signing. */
  days: string;
  entry_mode: EntryMode;
  /** Percent closed at targets 1 to 5; blank is none. */
  targets: string[];
  tp1_moves_sl_to_entry: boolean;
  trim_moves_sl_to_entry: boolean;
};

const DEFAULT_LIMITS: Record<string, string> = {
  risk_per_trade_pct: "1", daily_loss_pct: "3", weekly_loss_pct: "10", max_open_positions: "3", max_trades_per_day: "10", max_leverage: "5", max_signal_age_ms: "60",
  sl_min_distance_pct: "0.2", sl_max_distance_pct: "10", tp_max_distance_pct: "50", max_entry_deviation_bps: "50", slippage_bps: "30", stop_slippage_bps: "100",
  maintenance_margin_pct: "2.5", cooldown_after_losses: "3", cooldown_ms: "240",
};
/** Starting values: the broker's defaults, and much smaller ones for real money. */
export const defaultForm = (env: CopierEnv): MandateForm => ({
  limits: env === "simulation" ? { ...DEFAULT_LIMITS } : { ...DEFAULT_LIMITS, risk_per_trade_pct: "0.25", daily_loss_pct: "1", max_open_positions: "1" },
  days: "30", entry_mode: "split", targets: ["50", "50", "", "", ""], tp1_moves_sl_to_entry: true, trim_moves_sl_to_entry: true,
});

/** The broker's own fields; percentages as plain decimal strings. */
export type Mandate = Record<string, unknown> & {
  environment: CopierEnv; expires_at_ms: number; instruments: string[];
  strategy: { entry_mode: EntryMode; tp1_moves_sl_to_entry: boolean; tp_allocation_pct: string[]; trim_some: "move_sl_to_entry" | "ignore" };
};
export type Signed = { form: MandateForm; /** Exactly as signed. */ mandate: Mandate; expires_at_ms: number; /** The contracts it covers. */ instruments: string[] };
/** "2.500" as "2.5"; the value stays the same. */
const trimZeros = (d: string) => (d.includes(".") ? d.replace(/\.?0+$/, "") : d);

/** The signed mandate as form values (`signed` null: there is none); null
 *  when it is not Core's shape or is for the other account. */
export function readMandate(x: unknown, env: CopierEnv): { signed: Signed | null; /** What new limits are signed against; null when Core does not send it. */ sha256: string | null } | null {
  if (!isObj(x) || !nullable(x.mandate_sha256, isSha256)) return null;
  const sha256 = (x.mandate_sha256 as string | null | undefined) ?? null;
  if (x.mandate === null) return { signed: null, sha256 };
  const m = x.mandate;
  if (!isObj(m) || !isEnvironment(m.environment) || m.environment !== env || !isMs(m.expires_at_ms) || !isObj(m.strategy)) return null;
  if (!isList(m.instruments, SETUP_LIMITS.map, isContract)) return null;
  const limits: Record<string, string> = {};
  for (const f of LIMIT_FIELDS) {
    const v = m[f.key];
    // Percentages are decimal strings, counts and durations are numbers.
    if (f.unit === "%" ? !isDec(v) : !isCount(v)) return null;
    const text = f.scale ? String(Number(((v as number) / f.scale).toFixed(4))) : trimZeros(String(v));
    limits[f.key] = isAmbiguous(text, f.max) ? `${text}0` : text; // a signed value is never in doubt
  }
  const s = m.strategy;
  const mode = ENTRY_MODES.find((e) => e.id === s.entry_mode)?.id;
  if (!mode || !isBool(s.tp1_moves_sl_to_entry) || !isList(s.tp_allocation_pct, 5, isDec) || (s.trim_some !== "move_sl_to_entry" && s.trim_some !== "ignore")) return null;
  const targets = (s.tp_allocation_pct as string[]).map(trimZeros);
  return { sha256, signed: {
    mandate: m as Mandate, expires_at_ms: m.expires_at_ms as number, instruments: m.instruments as string[],
    form: {
      limits, days: "30", entry_mode: mode, targets: [...targets, "", "", "", "", ""].slice(0, 5),
      tp1_moves_sl_to_entry: s.tp1_moves_sl_to_entry, trim_moves_sl_to_entry: s.trim_some === "move_sl_to_entry",
    },
  } };
}

const same = (a: string, b: string, max = 0) => a.trim() === b.trim() || (parseNumber(a, max) !== null && parseNumber(a, max) === parseNumber(b, max));

/** The signed value of every field that now differs from it, as text. The
 *  number of days is no part of it: it only starts at the next signature. */
export function changedFrom(signed: MandateForm, form: MandateForm): Record<string, string> {
  const onOff = (on: boolean) => (on ? "on" : "off");
  const out: Record<string, string> = {};
  for (const f of LIMIT_FIELDS) if (!same(signed.limits[f.key], form.limits[f.key] ?? "", f.max)) out[f.key] = `${signed.limits[f.key]} ${f.unit}`.trim();
  if (signed.entry_mode !== form.entry_mode) out.entry_mode = ENTRY_MODES.find((m) => m.id === signed.entry_mode)?.label ?? signed.entry_mode;
  if (!signed.targets.every((t, i) => same(t || "0", form.targets[i]?.trim() || "0"))) out.targets = signed.targets.filter((t) => t).join(" / ") || "none";
  if (signed.tp1_moves_sl_to_entry !== form.tp1_moves_sl_to_entry) out.tp1 = onOff(signed.tp1_moves_sl_to_entry);
  if (signed.trim_moves_sl_to_entry !== form.trim_moves_sl_to_entry) out.trim = onOff(signed.trim_moves_sl_to_entry);
  return out;
}

const KEY_LIMITS = ["risk_per_trade_pct", "daily_loss_pct", "weekly_loss_pct", "max_open_positions", "max_trades_per_day", "max_leverage"];
/** What the confirm step lists: the main limits and all that changes, or every
 *  limit and choice when nothing was signed before. */
export function signSummary(form: MandateForm, signed: MandateForm | null): string[] {
  const changed = signed ? changedFrom(signed, form) : {};
  const was = (key: string) => (changed[key] ? `, was ${changed[key]}` : "");
  const unit = (u: string) => (u === "%" || u === "×" ? u : u && ` ${u}`);
  const choices = {
    entry_mode: `Two entry prices: ${ENTRY_MODES.find((m) => m.id === form.entry_mode)?.label ?? form.entry_mode}`,
    targets: `Percent closed at each target: ${form.targets.map((t) => t.trim() || "0").join(" / ")}; ${runnerPct(form.targets) ?? "?"}% keeps running`,
    tp1: `Target 1 moves the stop to entry: ${form.tp1_moves_sl_to_entry ? "on" : "off"}`,
    trim: `"Trim some" moves the stop to entry: ${form.trim_moves_sl_to_entry ? "on" : "off"}`,
  };
  return [
    ...LIMIT_FIELDS.filter((f) => !signed || KEY_LIMITS.includes(f.key) || changed[f.key]).map((f) => `${f.label}: ${form.limits[f.key].trim()}${unit(f.unit)}${was(f.key)}`),
    ...Object.entries(choices).filter(([key]) => !signed || changed[key]).map(([key, text]) => text + was(key)),
  ];
}

/** "0,250" as "0.250" and "05" as "5": the only spelling that is signed. */
const plainDecimal = (text: string) => text.trim().replace(",", ".").replace(/^0+(?=\d)/, "");

/** The limits to sign, from a form without issues. A field that still reads as
 *  the signed one keeps its exact signed value: the form may have rounded it. */
export function buildMandate(form: MandateForm, env: CopierEnv, contracts: string[], signed: Signed | null, now: number): Mandate {
  const changed = signed ? changedFrom(signed.form, form) : null;
  const limits = LIMIT_FIELDS.map((f) => {
    const text = form.limits[f.key];
    const value = f.unit === "%" ? plainDecimal(text) : Math.round((parseNumber(text, f.max) ?? NaN) * (f.scale ?? 1));
    return [f.key, signed && !changed?.[f.key] ? signed.mandate[f.key] : value];
  });
  const targets = form.targets.map((t) => plainDecimal(t) || "0");
  while (targets.length && Number(targets[targets.length - 1]) === 0) targets.pop();
  return {
    ...Object.fromEntries(limits), environment: env, instruments: contracts,
    // A minute less, so a clock that is a little ahead stays within 30 days.
    expires_at_ms: now + Number(form.days) * 86_400_000 - 60_000,
    strategy: {
      entry_mode: form.entry_mode, tp1_moves_sl_to_entry: form.tp1_moves_sl_to_entry,
      tp_allocation_pct: signed && !changed?.targets ? signed.mandate.strategy.tp_allocation_pct : targets,
      trim_some: form.trim_moves_sl_to_entry ? "move_sl_to_entry" : "ignore",
    },
  };
}

/** The active version's contracts for an account: [] when no version is
 *  active, null when Core did not list the active one. */
export function activeContracts(d: ChannelDetail, env: CopierEnv): string[] | null {
  if (d.channel.active_version === null) return [];
  const active = d.versions.find((v) => v.version === d.channel.active_version);
  return active ? [...new Set(Object.values(active.config.symbols[env]))] : null;
}

/** "1,000" and "1.000" may mean a thousand. In a field that goes that high,
 *  so may every other group of three, such as "1.440". */
const isAmbiguous = (text: string, max = 0) =>
  /^0*[1-9]\d*(?:,\d{3}|\.000)$/.test(text) || (max >= 1000 && /^[1-9]\d{0,2}\.\d{3}$/.test(text));
const ambiguousText = (text: string) =>
  `Unclear: this can mean ${text.replace(/[.,]/, "")} or ${Number(text.replace(",", "."))}. Leave out the separator, or use at most 2 decimals.`;

/** A typed number with "." or "," before the decimals; null for anything
 *  else, also when it can mean two numbers in a field up to `max`. More than
 *  13 decimals would not fit what can be signed. */
export function parseNumber(text: string, max = 0): number | null {
  const t = text.trim();
  return /^\d{1,6}(?:[.,]\d{1,13})?$/.test(t) && !isAmbiguous(t, max) ? Number(t.replace(",", ".")) : null;
}

/** What still runs after the targets, in percent; null when a value is wrong. */
export function runnerPct(targets: string[]): number | null {
  const values = targets.map((t) => (t.trim() ? parseNumber(t) : 0));
  if (values.some((v) => v === null || v > 100)) return null;
  const left = 100 - values.reduce<number>((sum, v) => sum + (v ?? 0), 0);
  return left < -1e-9 ? null : Number(Math.max(0, left).toFixed(4));
}

/** Said under a valid 7-day limit that hardly protects; null when it does. Core
 *  compares a loss with the equity that is left after it, so seven days at a
 *  24-hour limit of d add up to (1 + d)^7 - 1, and 100% is half of the start. */
export function weeklyNote(form: MandateForm): string | null {
  const daily = parseNumber(form.limits.daily_loss_pct, 20), weekly = parseNumber(form.limits.weekly_loss_pct, 100);
  if (weekly === 100) return "At 100%, this limit only switches the channel off after about half of the equity is lost.";
  return daily && weekly && weekly > ((1 + daily / 100) ** 7 - 1) * 100 ? `With a 24-hour limit of ${daily}%, this 7-day limit will normally not be the one that stops trading.` : null;
}

/** Per field what the broker would refuse; empty when all of it is valid. */
export function formIssues(form: MandateForm): Record<string, string> {
  const issues: Record<string, string> = {};
  const n: Record<string, number | null> = {};
  for (const f of LIMIT_FIELDS) {
    const text = (form.limits[f.key] ?? "").trim();
    const v = (n[f.key] = parseNumber(text, f.max));
    const range = `${f.above ? "above 0, at most" : `${f.min} to`} ${f.max}`;
    if (isAmbiguous(text, f.max)) issues[f.key] = ambiguousText(text);
    else if (v === null) issues[f.key] = `Enter a number, ${range}.`;
    else if (v < f.min || v > f.max || (f.above && v === 0)) issues[f.key] = `Must be ${range}.`;
    else if (f.whole && !Number.isInteger(v)) issues[f.key] = "Must be a whole number.";
  }
  const less = (a: string, b: string, text: string, orEqual = true) => {
    const x = n[a], y = n[b];
    if (!issues[a] && !issues[b] && x != null && y != null && (orEqual ? y < x : y <= x)) issues[b] = text;
  };
  less("risk_per_trade_pct", "daily_loss_pct", "Cannot be below the risk per trade.");
  less("daily_loss_pct", "weekly_loss_pct", "Cannot be below the 24-hour limit.");
  less("sl_min_distance_pct", "sl_max_distance_pct", "Must be farther than the closest stop.", false);
  const days = form.days.trim();
  if (!/^\d{1,2}$/.test(days) || Number(days) < 1 || Number(days) > 30) issues.days = "Must be 1 to 30 whole days.";
  const unclear = form.targets.map((t) => t.trim()).find((t) => isAmbiguous(t));
  if (unclear) issues.targets = ambiguousText(unclear);
  else if (runnerPct(form.targets) === null) issues.targets = "Use numbers that add up to at most 100.";
  return issues;
}
