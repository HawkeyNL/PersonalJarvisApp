<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import { useRoute } from "vue-router";
import { openUrl } from "@tauri-apps/plugin-opener";
import CopierLevels from "../components/copier/CopierLevels.vue";
import PageShell from "../components/PageShell.vue";
import DevDataToggle from "../components/trading/DevDataToggle.vue";
import "../components/trading/trading.css";
import {
  ENV_TEXT, ageNotice, copierFailureText, discordUrl, dispatchText, endedText, entryOrderText, followupTitle, isCurrent, isEnvironment, isSnowflake, isoTime, lastSeen, lastSeenText, outcomeText, preciseTime, price, quantity, readTradeDetail,
  sideText, tradeIssue, tradePnl, tradeState, usdt, type Signal,
} from "../copier";
import { COPIER_REFRESH_MS, copierApi, useCopierRead } from "../copierApi";
import { locked } from "../lock";
import { autoRefresher } from "../memecoin";
import { signTone } from "../trading";
import { COPIER_DATA_SETS } from "../tradingApi";

// One copied trade in one account: levels, state and what happened to it.
// Read-only: the broker has no request to close or change a single trade.
const route = useRoute();
const target = computed(() => {
  const { environment, message } = route.params;
  return isEnvironment(environment) && isSnowflake(message) ? { environment, message } : null;
});
const key = computed(() => (target.value ? `${target.value.environment}/${target.value.message}` : ""));
const { state, quietFailure, reload, refresh } = useCopierRead({
  live: () => (target.value ? copierApi.trade(target.value.environment, target.value.message) : Promise.reject({ name: "ApiError", status: 404 })),
  fixture: (f, set) => (target.value ? f.tradeFixture(set, target.value.environment, target.value.message) : null),
  read: (x) => (target.value ? readTradeDetail(x, target.value.environment, target.value.message) : null),
});
// Another trade: never show the previous one under this heading.
watch(key, () => {
  state.value = { kind: "loading" };
  void reload();
});

const auto = autoRefresher(refresh, COPIER_REFRESH_MS);
const syncAuto = () => auto.setActive(document.visibilityState === "visible" && !locked.value);
watch(locked, syncAuto);
const now = ref(Date.now());
const timer = window.setInterval(() => (now.value = Date.now()), 15_000);
watch(state, () => (now.value = Date.now()));
onMounted(() => {
  document.addEventListener("visibilitychange", syncAuto);
  syncAuto();
});
onUnmounted(() => {
  window.clearInterval(timer);
  document.removeEventListener("visibilitychange", syncAuto);
  auto.setActive(false);
});

const env = computed(() => (target.value ? ENV_TEXT[target.value.environment] : null));
const d = computed(() => (state.value.kind === "ok" ? state.value.data : null));
const t = computed(() => d.value?.trade ?? null);
const old = computed(() => (d.value && t.value?.phase !== "closed" ? ageNotice(d.value.as_of_ms, now.value) : null));
const st = computed(() => (d.value ? tradeState(d.value.trade, { current: isCurrent(d.value.as_of_ms, now.value), reconciled: d.value.reconciled, as_of_ms: d.value.as_of_ms }) : null));
const issue = computed(() => (t.value && target.value ? tradeIssue(t.value, target.value.environment) : null));
const seen = computed(() => (d.value ? lastSeen(d.value.trade, d.value.as_of_ms) : null));
const seenText = computed(() => (d.value ? lastSeenText(d.value.trade, d.value.as_of_ms) : null));
/** The broker has no levels of a trade it never had. */
const level = (x: string) => (Number(x) === 0 ? "unknown" : price(x));
const link = computed(() => (d.value?.channel ? discordUrl(d.value.channel.guild_id, d.value.channel.id, d.value.trade.message_id) : null));

type Event = { at: number; title: string; detail: string };
const events = computed<Event[]>(() => {
  const x = d.value;
  if (!x) return [];
  const here = (s: Signal) => s.dispatches.find((o) => o.environment === target.value?.environment);
  const of = (s: Signal, title: string): Event => {
    const o = here(s);
    return { at: s.posted_at_ms, title, detail: `${outcomeText(s.outcome)}. ${o ? `This account: ${dispatchText(o, s.posted_at_ms)}.` : "Not sent to this account."}` };
  };
  const list = [
    ...(x.signal ? [of(x.signal, "Signal posted")] : []),
    { at: x.trade.opened_at_ms, title: "Trade started", detail: `Orders sent to WEEX in ${env.value?.name.toLowerCase()}.` },
    ...x.followups.map((s) => of(s, followupTitle(s, x.trade.message_id))),
    ...(x.trade.closed_at_ms !== null ? [{ at: x.trade.closed_at_ms, ...(x.trade.ended_by_owner !== null ? { title: "Ended by you", detail: endedText(x.trade) } : { title: "Trade closed", detail: `Result ${usdt(x.trade.realized_pnl, true)}, fees included.` }) }] : []),
  ];
  return list.sort((a, b) => a.at - b.at);
});
</script>

<template>
  <PageShell class="td-page" :title="t?.symbol ?? 'Copied trade'">
    <template #crumb><p class="td-crumb"><RouterLink to="/trading">Trading</RouterLink> / <RouterLink to="/trading/copier">Copy trading</RouterLink></p></template>
    <template #badges>
      <span v-if="env" class="badge" :class="env.badge">{{ env.name }}, {{ env.money.toLowerCase() }}</span>
      <template v-if="t">
        <span class="badge">{{ sideText(t.side) }}</span>
        <span v-if="st" class="badge" :class="st.tone"><span class="dot" aria-hidden="true"></span>{{ st.label }}</span>
      </template>
    </template>
    <template #subtitle><p v-if="d" class="td-sub">{{ d.channel ? `From ${d.channel.name}` : "From a channel you removed" }}, started {{ preciseTime(d.trade.opened_at_ms) }}</p></template>
    <template #actions><button type="button" class="btn btn-secondary" @click="reload">Refresh</button></template>

    <div v-if="state.kind === 'loading'" class="card td-col" role="status">
      <span class="sr-only">Loading the trade…</span>
      <span class="skel" style="width: 40%; height: 14px" aria-hidden="true"></span>
      <span class="skel" style="width: 70%; height: 28px" aria-hidden="true"></span>
    </div>
    <div v-else-if="state.kind === 'failed'" class="card td-col" :role="state.failure === 'no-api' ? 'status' : 'alert'">
      <h2>{{ state.failure === "no-api" ? "Details are not available" : "Could not load this trade" }}</h2>
      <p class="t-sm t-2">{{ state.failure === "no-api" ? "This Core cannot show the details of a trade yet, or has no such trade in this account. The Copy trading page shows every open trade, and Halt." : copierFailureText(state.failure) }}</p>
      <div><button type="button" class="btn btn-secondary btn-sm" @click="reload">Try again</button></div>
    </div>
    <template v-else-if="t && d">
      <div v-if="old || quietFailure" class="td-banner warn" role="status"><span class="t-sm"><strong>{{ old ?? "Could not refresh." }}</strong> {{ quietFailure ? copierFailureText(quietFailure) : "The real state may differ." }} Showing the last answer.</span></div>
      <p v-if="issue" class="td-banner warn t-sm" role="alert">{{ issue }}</p>
      <p v-if="seenText" class="t-sm" :class="{ 'td-banner warn': seen?.late }" :role="seen?.late ? 'alert' : undefined">{{ seenText }}</p>

      <p v-if="entryOrderText(t)" class="t-sm">{{ entryOrderText(t) }}</p>

      <dl class="card tt-figures">
        <div><dt class="t-sm t-2">{{ t.ended_by_owner !== null ? "Assumed result" : t.phase === "closed" ? "Result" : "Open result" }}</dt><dd class="big" :class="`td-${signTone(tradePnl(t))}`">{{ usdt(tradePnl(t), true) }}</dd></div>
        <div v-if="t.mark_price !== null"><dt class="t-sm t-2">Price now</dt><dd class="tt-mid">{{ price(t.mark_price) }}</dd></div>
        <div><dt class="t-sm t-2">Still open</dt><dd class="tt-mid">{{ quantity(t.remaining) }}</dd></div>
        <div><dt class="t-sm t-2">Filled in total</dt><dd class="tt-mid">{{ quantity(t.filled) }}</dd></div>
        <div v-if="t.leverage !== null"><dt class="t-sm t-2">Leverage</dt><dd class="tt-mid">{{ t.leverage }}×, isolated</dd></div>
      </dl>

      <div class="td-grid">
        <section class="card td-col td-wide" aria-labelledby="tt-levels">
          <h2 id="tt-levels">Levels</h2>
          <CopierLevels :trade="t" />
          <div class="td-scroll" tabindex="0" role="region" aria-label="Levels table">
            <table class="tbl">
              <thead><tr><th scope="col">Level</th><th scope="col" class="r">Price</th></tr></thead>
              <tbody>
                <tr v-for="(tp, i) in [...(t.take_profits ?? [])].reverse()" :key="i"><td>Target {{ (t.take_profits?.length ?? 0) - i }}</td><td class="r">{{ price(tp) }}</td></tr>
                <tr><td>Entry</td><td class="r">{{ level(t.entry) }}</td></tr>
                <tr><td>Stop<span v-if="t.moving_stop_to !== null" class="t-xs t-2"> · moving to {{ price(t.moving_stop_to) }}</span></td><td class="r">{{ level(t.stop_loss) }}</td></tr>
              </tbody>
            </table>
          </div>
          <p v-if="t.take_profits === null" class="td-note">Core did not send the targets.</p>
        </section>
        <section class="card td-col" aria-labelledby="tt-events">
          <h2 id="tt-events">What happened</h2>
          <ol class="tt-events">
            <li v-for="(e, i) in events" :key="i">
              <h3 class="t-sm">{{ e.title }}</h3>
              <p class="t-sm t-2">{{ e.detail }}</p>
              <time class="t-xs t-2 num" :datetime="isoTime(e.at)">{{ preciseTime(e.at) }}</time>
            </li>
          </ol>
        </section>
      </div>

      <section class="card td-col" aria-labelledby="tt-message">
        <h2 id="tt-message">Original message</h2>
        <p class="t-sm t-2">Jarvis does not keep message text. The message stays in Discord.</p>
        <p v-if="link"><a class="t-sm" :href="link" @click.prevent="void openUrl(link)">Open in Discord</a></p>
      </section>
    </template>
    <DevDataToggle :sets="COPIER_DATA_SETS" />
  </PageShell>
</template>

<style scoped>
.tt-figures { margin: 0; display: flex; flex-wrap: wrap; gap: 14px 36px; align-items: flex-end; }
.tt-figures > div { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.tt-figures dd { margin: 0; overflow-wrap: anywhere; }
.tt-mid { font-size: 18px; line-height: 1.3; font-weight: 600; font-variant-numeric: tabular-nums; }
.tt-events { margin: 0; padding: 0; list-style: none; }
.tt-events li { position: relative; padding: 0 0 16px 18px; border-left: 2px solid var(--separator); overflow-wrap: anywhere; }
.tt-events li::before { content: ""; position: absolute; left: -5px; top: 6px; width: 8px; height: 8px; border-radius: var(--r-pill); background: var(--accent-solid); }
.tt-events li:last-child { padding-bottom: 0; }
</style>
