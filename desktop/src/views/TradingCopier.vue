<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import CopierEnvCard from "../components/copier/CopierEnvCard.vue";
import CopierHalt from "../components/copier/CopierHalt.vue";
import CopierLevels from "../components/copier/CopierLevels.vue";
import CopierSignals from "../components/copier/CopierSignals.vue";
import NavIcon from "../components/NavIcon.vue";
import PageShell from "../components/PageShell.vue";
import DevDataToggle from "../components/trading/DevDataToggle.vue";
import "../components/trading/trading.css";
import { coalesce } from "../coalesce";
import {
  ENVIRONMENTS, ENV_TEXT, STOPS_UNKNOWN, UNAVAILABLE_TEXT, UNKNOWN_CHANNEL, ageNotice, channelAccounts, channelState, copierFailureText, copierMissing, entryOrderText, isCurrent, isFilled, issueText, lastSeen, lastSeenText, partFailureText, quantity, readChannels, readSignals, readStatus,
  readerIssueText, readerState, shownTrades, sideText, tradeIssue, tradePnl, tradeState, unfinishedStops, usdt, type CopierEnv,
} from "../copier";
import { COPIER_REFRESH_MS, copierApi, copierHalts, useCopierRead } from "../copierApi";
import { locked } from "../lock";
import { autoRefresher } from "../memecoin";
import { signTone } from "../trading";
import { COPIER_DATA_SETS } from "../tradingApi";

// The signal copier at a glance. Halting stays possible whenever Core may have
// a copier, also when its status cannot be read.
const status = useCopierRead({ live: copierApi.status, fixture: (f, set) => f.statusFixture(set), read: readStatus, keepShown: true });
const channels = useCopierRead({ live: copierApi.channels, fixture: (f, set) => f.channelsFixture(set), read: readChannels, keepShown: true });
const signals = useCopierRead({ live: copierApi.signals, fixture: (f, set) => f.signalsFixture(set), read: readSignals, keepShown: true });
const reads = [status, channels, signals];
const reload = coalesce(() => Promise.all(reads.map((r) => r.reload())).then(() => {}));

// After a halt the accounts are read at once, whatever else is still loading.
watch(() => copierHalts.state.settled, () => void status.reload());

const now = ref(Date.now());
const timer = window.setInterval(() => (now.value = Date.now()), 15_000);
watch(status.state, () => (now.value = Date.now()));
const auto = autoRefresher(() => Promise.all(reads.map((r) => r.refresh())), COPIER_REFRESH_MS);
const syncAuto = () => auto.setActive(document.visibilityState === "visible" && !locked.value);
watch(locked, syncAuto);
onMounted(() => {
  document.addEventListener("visibilitychange", syncAuto);
  syncAuto();
});
onUnmounted(() => {
  window.clearInterval(timer);
  document.removeEventListener("visibilitychange", syncAuto);
  auto.setActive(false);
});

const answer = computed(() => (status.state.value.kind === "ok" ? status.state.value.data : null));
const s = computed(() => (answer.value?.enabled ? answer.value : null));
const failure = computed(() => (status.state.value.kind === "failed" ? status.state.value.failure : null));
/** No copier at all. Without only the broker, the channels and Halt stay. */
const missing = computed(() => copierMissing(status.state.value, channels.state.value));
const old = computed(() => (s.value ? ageNotice(s.value.as_of_ms, now.value) : null));
const trust = (env: CopierEnv) => ({ current: !!s.value && isCurrent(s.value.as_of_ms, now.value), reconciled: s.value?.[env]?.reconciled === true, as_of_ms: asOf.value });
const asOf = computed(() => s.value?.as_of_ms ?? 0);
const quiet = computed(() => reads.map((r) => r.quietFailure.value).find((f) => f !== null) ?? null);
const problems = computed(() => (s.value ? [...new Set([...s.value.issues.map(issueText), ...(s.value.reader?.issues ?? []).map(readerIssueText)])] : []));
const channelList = computed(() => (channels.state.value.kind === "ok" ? channels.state.value.data : []));
const stops = computed(() => unfinishedStops(s.value).map((x) => ({ ...x, name: channelList.value.find((c) => c.id === x.channel_id)?.name ?? `Channel ${x.channel_id}` })));
/** Accounts without a report: their trades are not "none". */
const unread = computed(() => ENVIRONMENTS.filter((env) => s.value && (!s.value[env] || s.value[env].ledger_too_new)).map((env) => ENV_TEXT[env].name.toLowerCase()).join(" and "));
const trades = computed(() => ENVIRONMENTS.flatMap((env) => shownTrades(s.value?.[env] ?? null).map((t) => ({ env, t }))));
/** Core may not report results of open trades. */
const results = computed(() => trades.value.some(({ t }) => tradePnl(t) !== null));
</script>

<template>
  <PageShell class="td-page" title="Copy trading" subtitle="Signals from your Discord channels, placed on WEEX by rules you signed.">
    <template #crumb><p class="td-crumb"><RouterLink to="/trading">Trading</RouterLink></p></template>
    <template #badges>
      <span v-if="s" class="badge" :class="readerState(s.reader, s.issues).tone"><span class="dot" aria-hidden="true"></span>{{ readerState(s.reader, s.issues).label }}</span>
    </template>
    <template #actions>
      <button type="button" class="btn btn-secondary" @click="reload">Refresh</button>
      <RouterLink v-if="!missing" class="btn btn-secondary" to="/trading/copier/add">Add channel</RouterLink>
      <button v-if="!missing" type="button" class="btn btn-danger" @click="copierHalts.ask('all')">Halt everything</button>
    </template>

    <CopierHalt :status="s" :now="now" />

    <section v-if="missing" class="card empty" role="status">
      <span class="tile" aria-hidden="true"><NavIcon name="repeat" /></span>
      <h2>Copy trading is not available</h2>
      <p class="t-sm">{{ UNAVAILABLE_TEXT }}</p>
    </section>
    <template v-else>
      <!-- One account can always be halted, also when its card cannot be shown. -->
      <div v-if="!s" class="tc-halts"><button v-for="env in ENVIRONMENTS" :key="env" type="button" class="btn btn-danger-quiet btn-sm" @click="copierHalts.ask(env)">Halt {{ ENV_TEXT[env].name.toLowerCase() }}</button></div>

      <div v-if="status.state.value.kind === 'loading'" class="card td-col" role="status">
        <span class="sr-only">Loading copy trading…</span>
        <span class="skel" style="width: 40%; height: 14px" aria-hidden="true"></span>
        <span class="skel" style="width: 70%; height: 28px" aria-hidden="true"></span>
      </div>
      <div v-else-if="failure === 'no-api'" class="card td-col" role="status">
        <h2>The accounts are not available</h2>
        <p class="t-sm t-2">This Core cannot show the broker yet, or the broker is switched off there. Jarvis does not know whether copied trades are open; check WEEX if you need to be sure.</p>
      </div>
      <div v-else-if="failure" class="card td-col" role="alert">
        <div class="td-title"><span class="tile neg" aria-hidden="true"><NavIcon name="alert" /></span><h2>The copier's state is unknown</h2></div>
        <p class="t-sm t-2">{{ copierFailureText(failure) }} It may still be trading. Check WEEX if you need to be sure.</p>
        <div><button type="button" class="btn btn-secondary btn-sm" @click="reload">Try again</button></div>
      </div>
      <template v-else-if="s">
        <div v-if="old || quiet" class="td-banner warn" role="status">
          <span class="t-sm">
            <strong>{{ old ?? "Could not refresh." }}</strong>
            {{ quiet ? copierFailureText(quiet) : "Core sent no usable newer report." }} The real state may differ.
          </span>
          <button type="button" class="btn btn-secondary btn-sm" @click="reload">Try again</button>
        </div>
        <section v-if="problems.length" class="td-banner warn" aria-label="Needs your attention">
          <ul class="td-list t-sm"><li v-for="p in problems" :key="p">{{ p }}</li></ul>
        </section>
        <section v-if="stops.length" class="td-banner warn t-sm" aria-labelledby="tc-stops">
          <div>
            <h2 id="tc-stops">Stopped channels that need your attention</h2>
            <template v-for="x in stops" :key="x.channel_id">
              <p class="tc-stop"><RouterLink :to="`/trading/copier/${x.channel_id}`">{{ x.name }}</RouterLink></p>
              <ul class="td-list"><li v-for="fact in x.facts" :key="fact">{{ fact }}</li></ul>
            </template>
          </div>
        </section>
        <p v-else-if="!s.stops && !s.issues.includes('stops_unknown')" class="t-sm t-2">{{ STOPS_UNKNOWN }}</p>

        <div class="tc-accounts">
          <CopierEnvCard v-for="env in ENVIRONMENTS" :key="env" :env="env" :status="s" :channels="channelList" :channels-known="channels.state.value.kind === 'ok' && !channels.quietFailure.value" :now="now" @halt="(close) => copierHalts.ask(env, close)" @resumed="status.reload" />
        </div>

        <section class="card td-tight" aria-labelledby="tc-open">
          <div class="td-card-head"><h2 id="tc-open">Open trades</h2><span v-if="trades.length" class="t-sm t-2">Bar: stop on the left, last target on the right</span></div>
          <p v-if="unread" class="td-inline t-sm td-neg" role="status">Open trades in {{ unread }} are unknown: the broker did not report them. Check WEEX.</p>
          <p v-else-if="!trades.length" class="empty t-sm">No open trades.</p>
          <div v-if="trades.length" class="td-scroll" tabindex="0" role="region" aria-label="Open trades table">
            <table class="tbl" style="min-width: 820px">
              <thead><tr><th scope="col">Trade</th><th scope="col">Account</th><th scope="col">Stop to target</th><th v-if="results" scope="col" class="r">Open result</th><th scope="col">Protection</th></tr></thead>
              <tbody>
                <tr v-for="{ env, t } in trades" :key="`${env}-${t.strategy}-${t.message_id}`">
                  <td class="tc-symbol"><RouterLink v-if="t.channel_id !== null" class="mono" :to="`/trading/copier/trades/${env}/${t.message_id}`">{{ t.symbol }}</RouterLink><span v-else class="mono">{{ t.symbol }}</span><span v-if="t.channel_id === null" class="t-xs td-neg">{{ UNKNOWN_CHANNEL }} ({{ t.strategy }})</span><span class="t-xs t-2">{{ sideText(t.side) }}, {{ isFilled(t) ? quantity(t.remaining) : "not filled yet" }}</span></td>
                  <td><span class="badge" :class="ENV_TEXT[env].badge">{{ env === "production" ? "Live, real money" : "Simulation" }}</span></td>
                  <td class="tc-levels"><CopierLevels :trade="t" /></td>
                  <td v-if="results" class="r" :class="`td-${signTone(tradePnl(t))}`">{{ usdt(tradePnl(t), true) }}</td>
                  <td class="tc-protection"><span class="badge" :class="tradeState(t, trust(env)).tone"><span class="dot" aria-hidden="true"></span>{{ tradeState(t, trust(env)).label }}</span><span v-if="entryOrderText(t)" class="t-xs t-2">{{ entryOrderText(t) }}</span><span v-if="lastSeenText(t, asOf)" class="t-xs" :class="lastSeen(t, asOf)?.late ? 'td-neg' : 't-2'">{{ lastSeenText(t, asOf) }}</span><span v-if="tradeIssue(t, env)" class="t-xs td-neg">{{ tradeIssue(t, env) }}</span></td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>
      </template>

      <div v-if="status.state.value.kind !== 'loading'" class="td-grid">
        <section class="card td-tight td-wide" aria-labelledby="tc-signals">
          <div class="td-card-head"><h2 id="tc-signals">Latest messages</h2><span class="t-sm t-2">newest first, up to 50</span></div>
          <p v-if="signals.state.value.kind === 'loading'" class="td-inline t-sm t-2" role="status">Loading messages…</p>
          <p v-else-if="signals.state.value.kind === 'failed'" class="td-inline t-sm" role="status">{{ partFailureText("Messages", signals.state.value.failure) }}</p>
          <CopierSignals v-else :signals="signals.state.value.data" :channels="channelList" :now="now" />
        </section>
        <section class="card td-tight" aria-labelledby="tc-channels">
          <div class="td-card-head"><h2 id="tc-channels">Channels</h2></div>
          <p v-if="channels.state.value.kind === 'loading'" class="td-inline t-sm t-2" role="status">Loading channels…</p>
          <p v-else-if="channels.state.value.kind === 'failed'" class="td-inline t-sm" role="status">{{ partFailureText("Channels", channels.state.value.failure) }}</p>
          <p v-else-if="!channelList.length" class="empty t-sm">No channels yet.</p>
          <ul v-else class="tc-channels">
            <li v-for="c in channelList" :key="c.id">
              <div class="tc-channel">
                <RouterLink class="tc-name" :to="`/trading/copier/${c.id}`">{{ c.name }}</RouterLink>
                <span v-if="c.guild_name" class="t-xs t-2">{{ c.guild_name }}</span>
                <span class="t-xs t-2">{{ channelState(c).detail }} {{ channelAccounts(c.id, s, now) }}</span>
              </div>
              <span class="badge" :class="channelState(c).tone"><span class="dot" aria-hidden="true"></span>{{ channelState(c).label }}</span>
            </li>
          </ul>
          <p class="td-note">Discord is read-only. Jarvis never posts, reacts or joins.</p>
        </section>
      </div>
    </template>
    <DevDataToggle :sets="COPIER_DATA_SETS" />
  </PageShell>
</template>

<style scoped>
.tc-accounts { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 400px), 1fr)); gap: 16px; }
.tc-halts { display: flex; flex-wrap: wrap; gap: 8px; }
.tc-stop { margin-top: 8px; overflow-wrap: anywhere; }
.tc-symbol { max-width: 220px; overflow-wrap: anywhere; }
.tc-symbol > span, .tc-protection > .t-xs { display: block; }
.tc-levels { width: 36%; min-width: 260px; }
.tc-protection { max-width: 260px; overflow-wrap: anywhere; }
.tc-channels { margin: 0; padding: 0 20px; list-style: none; }
.tc-channels li { display: flex; gap: 12px; align-items: flex-start; justify-content: space-between; padding: 12px 0; border-bottom: 1px solid var(--separator); }
.tc-channels li:last-child { border-bottom: 0; }
.tc-channel { display: flex; flex-direction: column; gap: 2px; min-width: 0; overflow-wrap: anywhere; }
.tc-name { font-weight: 600; }
</style>
