<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch, type Ref } from "vue";
import PageShell from "../components/PageShell.vue";
import "../components/trading/trading.css";
import { ApiError, getJson } from "../api";
import { loadOptional } from "../coreStatus";
import { readTotal, type PortfolioTotal } from "../crypto";
import { readJobList, readRuns, type JobList, type Run } from "../jobs";
import { locked } from "../lock";
import { autoRefresher, readOverview, updatedText, type MemeOverview } from "../memecoin";
import type { LiveHost } from "../nodeModels";
import { pairingRequests } from "../pairingApprovals";
import { readHistory, type PortfolioHistory } from "../trading";
import {
  TONE_BADGE, dailyCostSummary, dailyEur, jobsCard, jobsWithMorning, memeCard, netWorthCard, netWorthSpark, nodeCard,
  REST_REFRESH_MS, readLiveHost, readServices, readSpend, sparkPoints, spendCard, tileName, waitingSummary,
  type Availability, type ServicesResponse, type SpendUsage, type Tile,
} from "../hubModel";

// Overview: one tile per area, each a link to its page. Every tile has its
// own reads, so one failing read never blanks another tile. All reads run in
// parallel on open and on Refresh. While the page is in view and the app is
// unlocked, the Home Node vitals poll every 30 s and the other reads every
// REST_REFRESH_MS; both reload on becoming visible or unlocked. This is the
// landing page (/).

const LOADING = { state: "loading" } as const;
const total = ref<Availability<PortfolioTotal>>(LOADING);
const history = ref<Availability<PortfolioHistory>>(LOADING);
const meme = ref<Availability<MemeOverview>>(LOADING);
const jobs = ref<[Availability<JobList>, Availability<Run | null>]>([LOADING, LOADING]);
const usage = ref<Availability<SpendUsage>>(LOADING);
const pending = ref<Availability<{ action: string }[]>>(LOADING);
const ready = ref<boolean | null>(null);
const services = ref<Availability<ServicesResponse>>(LOADING);
const registry = ref<Availability<{ live_host?: LiveHost }>>(LOADING);
const now = ref(Date.now());
const updated = ref<Date | null>(null);

/** An owner read through its response guard; an unreadable answer is a failed read. */
async function read<T>(path: string, guard: (x: unknown) => T | null): Promise<Availability<T>> {
  const answer = await loadOptional<unknown>(path);
  if (answer.state !== "ok") return answer;
  const value = guard(answer.value);
  return value === null ? { state: "error", reason: "failed" } : { state: "ok", value };
}

/** Sets `target` from `load`; only the newest call of each read lands. */
function into<T>(target: Ref<T>, load: () => Promise<T>): () => Promise<void> {
  let seq = 0;
  return async () => {
    const id = ++seq;
    const value = await load();
    if (id === seq) target.value = value;
  };
}

/** GET /readyz: true when ready, false when Core answered with an error, null without an answer. */
async function readyz(): Promise<boolean | null> {
  try {
    await getJson("/readyz");
    return true;
  } catch (error) {
    return error instanceof ApiError ? false : null;
  }
}

const loadVitals = [
  into(ready, readyz),
  into(services, () => read("/v1/system/services", readServices)),
  into(registry, () => read("/v1/system/registry", readLiveHost)),
];
const loadRest = [
  into(total, () => read("/v1/trading/total", readTotal)),
  into(history, () => read("/v1/trading/portfolio/history?range=1M", readHistory)),
  into(meme, () => read("/v1/trading/meme/overview", readOverview)),
  into(jobs, () => jobsWithMorning(
    () => read("/v1/jobs", readJobList),
    (id) => read(`/v1/jobs/${encodeURIComponent(id)}/runs?limit=1`, readRuns),
  )),
  into(usage, () => read("/v1/system/usage", readSpend)),
  into(pending, () => read("/v1/agent/pending", (x) => {
    const list = (x as { pending?: unknown } | null)?.pending;
    return Array.isArray(list) && list.every((p) => typeof p?.action === "string") ? (list as { action: string }[]) : null;
  })),
];

const refreshing = ref(false);
async function refreshAll(): Promise<void> {
  if (refreshing.value) return;
  refreshing.value = true;
  try {
    await Promise.all([...loadVitals, ...loadRest].map((load) => load()));
    now.value = Date.now();
    updated.value = new Date();
  } finally {
    refreshing.value = false;
  }
}

// Each runs while in view and unlocked, never two at once, and ticks again on
// becoming active (back in view, unlocked). "Updated" is the age of the oldest
// data, so only the slower poller (every read but the vitals) moves it.
const poll = (loads: (() => Promise<void>)[], everyMs: number, stamps = false) => autoRefresher(async () => {
  await Promise.all(loads.map((load) => load()));
  now.value = Date.now();
  if (stamps) updated.value = new Date();
}, everyMs);
const pollers = [poll(loadVitals, 30_000), poll(loadRest, REST_REFRESH_MS, true)];
const syncPolling = () => {
  const on = document.visibilityState === "visible" && !locked.value;
  for (const p of pollers) p.setActive(on);
};
watch(locked, syncPolling);
onMounted(() => {
  void refreshAll();
  document.addEventListener("visibilitychange", syncPolling);
  syncPolling();
});
onUnmounted(() => {
  document.removeEventListener("visibilitychange", syncPolling);
  for (const p of pollers) p.setActive(false);
});

// ---- tiles ----------------------------------------------------------------
const SPARK_W = 200;
const SPARK_H = 36;
const BAR_H = 28;

const spark = computed(() => netWorthSpark(history.value));
const days = computed(() => (usage.value.state === "ok" ? usage.value.value.daily ?? [] : []));
const bars = computed(() => {
  const top = Math.max(0, ...days.value.map((d) => d.spent_eur)) || 1;
  // At least 1 unit high, so a day with spend never vanishes.
  return days.value.map((d, i) => ({ x: i * 4, h: d.spent_eur > 0 ? Math.max(1, (d.spent_eur / top) * BAR_H) : 0, day: d.day, text: dailyEur(d.spent_eur) }));
});

type Shown = { key: string; to: string; tile: Tile; loading: boolean; chart?: "spark" | "bars"; summary?: string };
const memeTile = computed(() => memeCard(meme.value, now.value));
const tiles = computed<Shown[]>(() => {
  const list: Shown[] = [
    {
      key: "net", to: "/trading", tile: netWorthCard(total.value, now.value), loading: total.value.state === "loading",
      ...(spark.value ? { chart: "spark" as const, summary: spark.value.summary } : {}),
    },
  ];
  if (!memeTile.value.quiet) list.push({ key: "meme", to: "/trading/memecoin", tile: memeTile.value, loading: meme.value.state === "loading" });
  list.push(
    {
      key: "node", to: "/health", tile: nodeCard(ready.value, services.value, registry.value),
      loading: ready.value === null && services.value.state === "loading" && registry.value.state === "loading",
    },
    { key: "jobs", to: "/jobs", tile: jobsCard(jobs.value[0], jobs.value[1], now.value), loading: jobs.value[0].state === "loading" },
    {
      key: "spend", to: "/health?node=usage", tile: spendCard(usage.value), loading: usage.value.state === "loading",
      ...(days.value.length ? { chart: "bars" as const, summary: dailyCostSummary(days.value) } : {}),
    },
  );
  return list;
});

const waiting = computed(() => waitingSummary(pending.value, pairingRequests.value));
const waitingName = computed(() =>
  ["Waiting on you", waiting.value.count ? `${waiting.value.count}` : "", ...waiting.value.lines, waiting.value.empty].filter(Boolean).join(". "));
</script>

<template>
  <PageShell title="Overview" subtitle="Money, the Home Node, jobs and AI spend at a glance. Open a tile for its page.">
    <template #actions>
      <span v-if="updated" class="t-xs t-2">{{ updatedText(updated) }}</span>
      <button type="button" class="btn btn-secondary btn-sm" :aria-busy="refreshing" @click="refreshAll">
        <span v-if="refreshing" class="spinner" aria-hidden="true"></span>Refresh
      </button>
    </template>

    <RouterLink to="/approvals" class="card ov-tile ov-waiting" :aria-label="waitingName">
      <span class="ov-head">
        <span class="ov-title">Waiting on you</span>
        <span v-if="waiting.count" class="badge acc num">{{ waiting.count }}</span>
      </span>
      <span v-for="(line, i) in waiting.lines" :key="i" class="ov-line t-sm">{{ line }}</span>
      <span v-if="waiting.empty" class="t-sm t-2">{{ waiting.empty }}</span>
    </RouterLink>

    <ul class="ov-grid" aria-label="Overview tiles">
      <li v-for="t in tiles" :key="t.key" :class="{ 'ov-wide': t.key === 'net' }">
        <RouterLink :to="t.to" class="card ov-tile" :aria-label="tileName(t.tile, t.summary)">
          <span class="ov-head">
            <span class="t-sm t-2">{{ t.tile.label }}</span>
            <span v-if="t.tile.badge" class="badge td-outline">{{ t.tile.badge }}</span>
          </span>
          <template v-if="t.loading">
            <span class="skel" style="width: 55%; height: 32px" aria-hidden="true"></span>
            <span class="skel" style="width: 80%; height: 14px" aria-hidden="true"></span>
          </template>
          <template v-else>
            <span class="big ov-value">{{ t.tile.value }}</span>
            <span class="t-sm t-2">{{ t.tile.context }}</span>
          </template>
          <span v-if="t.chart === 'spark' && spark" class="ov-chart">
            <svg :viewBox="`0 0 ${SPARK_W} ${SPARK_H}`" preserveAspectRatio="none" class="ov-spark" aria-hidden="true">
              <polyline :points="sparkPoints(spark.values, SPARK_W, SPARK_H)" vector-effect="non-scaling-stroke" />
            </svg>
            <span class="t-xs t-2">{{ spark.caption }} · {{ spark.summary }}</span>
          </span>
          <svg v-if="t.chart === 'bars'" :viewBox="`0 0 ${bars.length * 4} ${BAR_H}`" preserveAspectRatio="none"
            class="ov-bars" aria-hidden="true">
            <rect v-for="(b, i) in bars" :key="i" :x="b.x" :y="BAR_H - b.h" width="3" :height="b.h" />
          </svg>
          <span v-if="t.tile.note" class="t-sm ov-note">{{ t.tile.note }}</span>
          <span class="badge ov-status" :class="TONE_BADGE[t.tile.tone]"><span class="dot" aria-hidden="true"></span>{{ t.tile.status }}</span>
        </RouterLink>
        <details v-if="t.chart === 'spark' && spark" class="ov-values">
          <summary>Show net worth values</summary>
          <ul><li v-for="(row, i) in spark.rows" :key="i">{{ row.when }} · {{ row.text }}</li></ul>
        </details>
        <details v-if="t.chart === 'bars'" class="ov-values">
          <summary>Show daily spend values</summary>
          <p>Only days with usage are listed.</p>
          <ul><li v-for="(b, i) in bars" :key="i">{{ b.day }} · {{ b.text }}</li></ul>
        </details>
      </li>
    </ul>

    <RouterLink v-if="memeTile.quiet" to="/trading/memecoin" class="ov-quiet t-sm t-2">
      {{ memeTile.label }}: {{ memeTile.context }}
      <span class="badge td-outline">{{ memeTile.badge }}</span>
    </RouterLink>
  </PageShell>
</template>

<style scoped>
.ov-grid {
  margin: 0; padding: 0; list-style: none;
  display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 260px), 1fr)); gap: 16px;
}
.ov-grid > li { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.ov-wide { grid-column: 1 / -1; }
.ov-tile {
  flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 8px;
  color: var(--text-primary); text-decoration: none; overflow-wrap: anywhere;
}
.ov-tile:focus-visible, .ov-quiet:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 2px; }
@media (hover: hover) and (pointer: fine) {
  .ov-tile:hover { box-shadow: var(--shadow-border-hover); }
}
/* Badge height (components.css .badge), so a tile with a badge keeps its label and value in line with its neighbours. */
.ov-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-width: 0; min-height: 24px; }
.ov-title { font-weight: 600; }
.ov-line { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ov-value { min-width: 0; }
.ov-note { display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
.ov-status { align-self: flex-start; margin-top: auto; }
.ov-chart { display: flex; flex-direction: column; gap: 4px; }
.ov-spark { width: 100%; height: 40px; overflow: visible; }
.ov-spark polyline { fill: none; stroke: var(--accent-solid); stroke-width: 1.5; stroke-linejoin: round; stroke-linecap: round; }
.ov-bars { width: 100%; height: 28px; }
.ov-bars rect { fill: var(--accent-solid); }
.ov-values { color: var(--text-secondary); font-size: 12px; }
.ov-values summary { cursor: pointer; width: max-content; }
.ov-values p { margin: 8px 0 0; }
.ov-values ul { padding-left: 18px; line-height: 1.8; }
.ov-quiet {
  display: inline-flex; align-items: center; gap: 8px; align-self: flex-start; min-height: 40px;
  text-decoration: none; border-radius: var(--r-md);
}
</style>
