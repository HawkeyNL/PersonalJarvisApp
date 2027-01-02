<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import { useRoute } from "vue-router";
import InfoTip from "../components/InfoTip.vue";
import CopierMandateForm from "../components/copier/CopierMandateForm.vue";
import CopierSignals from "../components/copier/CopierSignals.vue";
import CopierStop from "../components/copier/CopierStop.vue";
import CopierTemplate from "../components/copier/CopierTemplate.vue";
import JvSegmented from "../components/jv/JvSegmented.vue";
import PageShell from "../components/PageShell.vue";
import DevDataToggle from "../components/trading/DevDataToggle.vue";
import "../components/trading/trading.css";
import { ENVIRONMENTS, STOPS_UNKNOWN, ageNotice, channelState, copierFailureText, isAfterStop, isCurrent, isSnowflake, partFailureText, readSignals, readStatus, statusFailureText, unfinishedStops, type CopierEnv, type KnownUse } from "../copier";
import { RULES } from "../copierRules";
import { activeContracts, readChannelDetail, stopUnclear, stopUnconfirmed } from "../copierSetup";
import { COPIER_REFRESH_MS, copierApi, copierSigns, useCopierRead } from "../copierApi";
import { locked } from "../lock";
import { autoRefresher } from "../memecoin";
import { COPIER_DATA_SETS } from "../tradingApi";

// One channel: its template, its limits per account and its messages. Tabs
// stay mounted, so switching never loses an edit.
const route = useRoute();
const id = computed(() => (isSnowflake(route.params.channel) ? route.params.channel : ""));
/** When the newest request went out. Only that one may set what is shown. */
const asked = { channel: 0, status: 0 };
const { state, quietFailure, reload, refresh: follow } = useCopierRead({
  live: () => ((asked.channel = Date.now()), id.value ? copierApi.channel(id.value) : Promise.reject({ name: "ApiError", status: 404 })),
  fixture: (f, set) => ((asked.channel = Date.now()), f.channelFixture(set, id.value)), read: (x) => readChannelDetail(x, id.value), keepShown: true,
});
const signals = useCopierRead({ live: copierApi.signals, fixture: (f, set) => f.signalsFixture(set), read: readSignals, keepShown: true });
// Whether the signed limits are switched on, kept recent while in view.
const status = useCopierRead({ live: () => ((asked.status = Date.now()), copierApi.status()), fixture: (f, set) => ((asked.status = Date.now()), f.statusFixture(set)), read: readStatus, keepShown: true });
const statusFailure = computed(() => status.quietFailure.value ?? (status.state.value.kind === "failed" ? status.state.value.failure : null));
const report = computed(() => (status.state.value.kind === "ok" && status.state.value.data.enabled ? status.state.value.data : null));
/** After a stop: the channel, and what is left of it. */
const settled = () => Promise.all([reload(), status.reload()]);
/** An earlier stop that is not finished, in view until it is. */
const stop = computed(() => unfinishedStops(report.value).find((x) => x.channel_id === id.value) ?? null);
watch(id, () => {
  state.value = { kind: "loading" };
  void reload();
});

const TABS = [{ id: "template", label: "Template" }, { id: "settings", label: "Settings" }, { id: "signals", label: "Messages" }];
const tab = ref("template");
const template = ref<InstanceType<typeof CopierTemplate> | null>(null);
const forms = ref<InstanceType<typeof CopierMandateForm>[]>([]);
const d = computed(() => (state.value.kind === "ok" ? state.value.data : null));
/** When what is shown was asked for; a failed refresh changes neither. */
const channelAt = ref(0), statusAt = ref(0);
watch(d, () => (channelAt.value = asked.channel), { flush: "sync" });
watch(report, () => (statusAt.value = asked.status), { flush: "sync" });
const lastStop = computed(() => copierSigns.get(`stop ${id.value}`));
/** What the channel may do in an account; null while that is not known now. */
const use = (env: CopierEnv): KnownUse =>
  stopUnclear(lastStop.value) || d.value?.channel.stop_unconfirmed ? "stop-unconfirmed"
    : !d.value || quietFailure.value || !isCurrent(channelAt.value, now.value) || stopUnconfirmed(lastStop.value) ? null
    : { active_version: d.value.channel.active_version, approval_valid: d.value.channel.approval_valid, contracts: activeContracts(d.value, env) };
const own = computed(() => (signals.state.value.kind === "ok" ? signals.state.value.data.filter((s) => s.channel_id === id.value) : []));
const refresh = () => Promise.all([reload(), signals.reload(), status.reload(), ...forms.value.map((f) => f.reload())]);

const now = ref(Date.now());
const timer = window.setInterval(() => (now.value = Date.now()), 30_000);
watch(status.state, () => (now.value = Date.now()));
// Everything follows, so an approval from another device shows here too.
const auto = autoRefresher(() => Promise.all([status.refresh(), follow(), signals.refresh()]), COPIER_REFRESH_MS);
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
</script>

<template>
  <PageShell class="td-page" :title="d?.channel.name ?? 'Channel'" :subtitle="d?.channel.guild_name ?? undefined">
    <template #crumb><p class="td-crumb"><RouterLink to="/trading">Trading</RouterLink> / <RouterLink to="/trading/copier">Copy trading</RouterLink></p></template>
    <template #badges><span v-if="d" class="badge" :class="channelState(d.channel).tone"><span class="dot" aria-hidden="true"></span>{{ channelState(d.channel).label }}</span></template>
    <template #actions><button type="button" class="btn btn-secondary" @click="refresh">Refresh</button></template>

    <div v-if="state.kind === 'loading'" class="card td-col" role="status">
      <span class="sr-only">Loading the channel…</span>
      <span class="skel" style="width: 40%; height: 14px" aria-hidden="true"></span>
      <span class="skel" style="width: 80%; height: 14px" aria-hidden="true"></span>
    </div>
    <div v-else-if="state.kind === 'failed'" class="card td-col" role="alert">
      <h2>Could not load this channel</h2>
      <p class="t-sm t-2">{{ state.failure === "no-api" ? "Core does not copy this channel, or the signal copier is not available on this Home Node." : copierFailureText(state.failure) }}</p>
      <div><button type="button" class="btn btn-secondary btn-sm" @click="reload">Try again</button></div>
    </div>
    <template v-else-if="d">
      <div v-if="quietFailure" class="td-banner warn" role="status"><span class="t-sm"><strong>Could not refresh.</strong> {{ copierFailureText(quietFailure) }} Showing the last answer.</span></div>
      <div v-if="statusFailure" class="td-banner warn" role="status"><span class="t-sm">{{ statusFailureText(statusFailure, report, now) }}</span></div>
      <section v-if="stop" class="td-banner warn t-sm" aria-labelledby="tc-stop">
        <div>
          <p><strong id="tc-stop">The stop of this channel needs your attention</strong><template v-if="report && ageNotice(report.as_of_ms, now)">, from an old report</template></p>
          <ul class="td-list"><li v-for="fact in stop.facts" :key="fact">{{ fact }}</li></ul>
        </div>
      </section>
      <p v-else-if="report && !report.stops && d.channel.active_version === null" class="t-sm t-2">{{ STOPS_UNKNOWN }}</p>
      <p class="t-sm t-2">{{ channelState(d.channel).detail }} Channel ID <span class="mono">{{ d.channel.id }}</span>.</p>
      <JvSegmented v-model="tab" class="td-seg tc-tabs" :items="TABS" label="Channel" controls="tc-panel" />
      <div id="tc-panel" role="tabpanel" :aria-label="TABS.find((t) => t.id === tab)?.label">
        <CopierTemplate v-show="tab === 'template'" ref="template" :key="`t-${id}`" :detail="d" :status="report" :now="now" @saved="reload" />
        <div v-show="tab === 'settings'" class="td-col">
          <p class="t-sm t-2">Each account has its own limits and its own signature. The broker checks them on every order. A follow-up can only lower the risk of an open trade, and is carried out in simulation only. In simulation, an edited signal can only move the stop of an open trade to a lower risk, which also cancels its entry orders that still wait. Deleting a signal, editing it into a cancellation or changing its stop before anything has filled only cancels those orders. None of these closes a position. Halting or letting limits expire stops new trades; it does not close open ones.</p>
          <p class="t-sm tc-more"><span>Follow-ups <InfoTip about="follow-ups" :text="RULES.followups" /></span><span>Edited and deleted signals <InfoTip about="edited and deleted signals" :text="RULES.changes" /></span><span>Revoked devices <InfoTip about="revoked devices" :text="RULES.approval" /></span></p>
          <div class="tc-forms"><CopierMandateForm v-for="env in ENVIRONMENTS" :key="`${id}-${env}`" ref="forms" :channel="id" :name="d.channel.name" :env="env" :now="now" :unsaved="template?.dirty ?? false" :contracts="activeContracts(d, env)" :use="use(env)" :after-stop="!lastStop || isAfterStop(statusAt, lastStop.at)" :status="report" @settled="status.reload" /></div>
          <CopierStop :key="id" :channel="d.channel" :status="report" :now="now" :asked-at="statusAt" @settled="settled" />
        </div>
        <section v-show="tab === 'signals'" class="card td-tight" aria-labelledby="tc-messages">
          <div class="td-card-head"><h2 id="tc-messages">Messages</h2><span class="t-sm t-2">from the newest 50 of all channels</span></div>
          <p v-if="signals.state.value.kind === 'failed'" class="td-inline t-sm" role="status">{{ partFailureText("Messages", signals.state.value.failure) }}</p>
          <p v-else-if="signals.state.value.kind === 'loading'" class="td-inline t-sm t-2" role="status">Loading messages…</p>
          <template v-else>
            <p v-if="signals.quietFailure.value" class="td-inline t-sm td-neg" role="status">Could not refresh the messages. {{ copierFailureText(signals.quietFailure.value) }} Showing the last answer.</p>
            <CopierSignals :signals="own" :channels="[d.channel]" :now="now" hide-channel />
          </template>
        </section>
      </div>
    </template>
    <DevDataToggle :sets="COPIER_DATA_SETS" />
  </PageShell>
</template>

<style scoped>
.tc-more { display: flex; flex-wrap: wrap; gap: 4px 16px; }
.tc-tabs { align-self: flex-start; }
.tc-forms { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 380px), 1fr)); gap: 16px; align-items: start; }
</style>
