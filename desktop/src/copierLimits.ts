// The signed limits beside the loss figures of each account. The status does
// not hold them, so each signature's mandate is read once and kept; one that
// failed is tried again with the next status. No Tauri imports, so tests load
// this file.
import { reactive } from "vue";
import { type CopierEnv, type CopierStrategy } from "./copier.ts";
import { readMandate, type Mandate } from "./copierSetup.ts";

/** Per account; with more channels their limits are not shown. */
export const LIMIT_CHANNELS = 5;
/** Core allows 30 a minute per device, shared with the channel page. */
export const LIMIT_READS_PER_MINUTE = 20;

export function createSignedLimits(read: (channel: string, env: CopierEnv) => Promise<unknown>, origin: () => string | null, now: () => number = Date.now) {
  const known = reactive<Record<string, Mandate>>({});
  const busy = new Set<string>();
  let sent: number[] = [];
  /** Per Home Node, and per signature by its end date. */
  const key = (env: CopierEnv, s: CopierStrategy) => `${origin()} ${env} ${s.strategy} ${s.expires_at_ms}`;

  /** With every new status: read what is not known yet, within the budget. */
  async function load(env: CopierEnv, active: CopierStrategy[]): Promise<void> {
    if (active.length > LIMIT_CHANNELS) return;
    await Promise.all(active.map(async (s) => {
      const k = key(env, s);
      sent = sent.filter((at) => now() - at < 60_000);
      if (s.channel_id === null || known[k] || busy.has(k) || sent.length >= LIMIT_READS_PER_MINUTE) return;
      sent.push(now());
      busy.add(k);
      try {
        const signed = readMandate(await read(s.channel_id, env), env)?.signed;
        // Another end date: signed again meanwhile, so not the one in use.
        if (signed?.expires_at_ms === s.expires_at_ms) known[k] = signed.mandate;
      } catch {
        // The next status tries again; until then no limit is shown.
      } finally {
        busy.delete(k);
      }
    }));
  }
  /** One limit of every active channel; null unless all are known. */
  function of(env: CopierEnv, active: CopierStrategy[], field: "daily_loss_pct" | "weekly_loss_pct"): string[] | null {
    const all = active.map((s) => known[key(env, s)]);
    return all.every(Boolean) ? all.map((m) => String(m[field])) : null;
  }
  function reset(): void {
    for (const k of Object.keys(known)) delete known[k];
    sent = [];
  }
  return { load, of, reset };
}
