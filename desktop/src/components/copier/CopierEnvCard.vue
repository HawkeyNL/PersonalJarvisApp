<script setup lang="ts">
import { computed, watch } from "vue";
import CopierSign from "./CopierSign.vue";
import InfoTip from "../InfoTip.vue";
import { RULES, limitRule } from "../../copierRules";
import { ENV_TEXT, LIVE_LATER, ageNotice, disabledText, envState, haltKeepFacts, activeStrategies, isCurrent, isoTime, limitUse, liveOff, mandateText, openTrades, sendsOrders, timeText, unknownStrategyText, unsavedHaltText, usdt, type CopierChannel, type CopierEnv, type CopierStatus } from "../../copier";
import { copierApi, signedLimits } from "../../copierApi";
import { signTone } from "../../trading";

// One account. Simulation and live never share a card, a total or a button.
const props = defineProps<{ env: CopierEnv; status: CopierStatus; channels: CopierChannel[]; /** That list is from now. */ channelsKnown: boolean; now: number }>();
defineEmits<{ halt: [close: boolean]; resumed: [] }>();

const text = computed(() => ENV_TEXT[props.env]);
const e = computed(() => props.status[props.env]);
const st = computed(() => envState(props.env, props.status, props.now, props.channelsKnown ? props.channels : null));
/** Core sends orders to this account at all. */
const sends = computed(() => sendsOrders(props.env, props.status));
const off = computed(() => liveOff(props.env, props.status));
const open = computed(() => openTrades(e.value).length);
const account = computed(() => e.value?.account ?? null);
const figuresAt = computed(() => account.value?.as_of_ms ?? props.status.as_of_ms);
const resumeBlocked = computed(() => {
  if (!isCurrent(props.status.as_of_ms, props.now)) return "Resuming needs a recent report. Refresh first.";
  if (e.value?.ledger_too_new) return "The broker is too old for its record of trades. Install the newer version first.";
  return e.value?.halt_sha256 ? null : "This Home Node cannot accept a signed resume yet.";
});
// The loss limits are in each channel's mandate, not in the status.
const active = computed(() => (e.value ? activeStrategies(e.value, props.now) : []));
watch(() => props.status, () => void signedLimits.load(props.env, active.value), { immediate: true });
const limits = computed(() => {
  const a = account.value;
  if (!a) return [];
  return [
    { key: "daily_loss_pct", label: "24-hour loss and open risk", ...limitUse(a.daily_used_pct, a.daily_limit_pct === null ? signedLimits.of(props.env, active.value, "daily_loss_pct") : [a.daily_limit_pct]) },
    { key: "weekly_loss_pct", label: "7-day loss and open risk", ...limitUse(a.weekly_used_pct, a.weekly_limit_pct === null ? signedLimits.of(props.env, active.value, "weekly_loss_pct") : [a.weekly_limit_pct]) },
  ];
});
const disabled = computed(() => (e.value?.strategies ?? []).filter((s) => s.channel_id !== null && s.disabled_reason !== null).map((s) => {
  const name = props.channels.find((c) => c.id === s.channel_id)?.name ?? `Channel ${s.channel_id}`;
  return `${name}: switched off by the broker, ${disabledText(s.disabled_reason ?? "")}.`;
}));
const unknown = computed(() => (e.value?.strategies ?? []).filter((s) => s.channel_id === null));
</script>

<template>
  <section class="card td-col ce" :class="env" :aria-labelledby="`ce-${env}`">
    <div class="td-card-head">
      <div class="td-title ce-wrap">
        <h2 :id="`ce-${env}`">{{ text.name }}</h2>
        <span class="badge" :class="text.badge">{{ text.money }}</span>
        <span class="badge" :class="st.tone"><span class="dot" aria-hidden="true"></span>{{ st.label }}</span>
      </div>
      <div class="ce-wrap td-title">
        <InfoTip :about="`halting ${text.name.toLowerCase()}`" :text="RULES.halt" />
        <button type="button" class="btn btn-danger-quiet btn-sm" @click="$emit('halt', false)">Halt {{ text.name.toLowerCase() }}</button>
        <button v-if="e?.halted && open && !e.flatten_pending" type="button" class="btn btn-danger-quiet btn-sm" @click="$emit('halt', true)">Close {{ text.name.toLowerCase() }} positions…</button>
        <InfoTip v-if="e?.halted && open && !e.flatten_pending" :about="`closing ${text.name.toLowerCase()} positions`" :text="RULES.flatten" />
      </div>
    </div>
    <p v-if="st.detail" class="t-sm t-2">{{ st.detail }}</p>
    <p v-if="unsavedHaltText(env, e)" class="t-sm td-neg">{{ unsavedHaltText(env, e) }}</p>
    <p v-for="x in unknown" :key="x.strategy" class="t-sm td-neg ce-any">{{ unknownStrategyText(x, now) }}</p>
    <template v-if="e && !off">
      <dl class="ce-figures">
        <div class="ce-wide"><dt class="t-sm t-2">Equity</dt><dd class="big">{{ usdt(account?.equity ?? null) }}</dd></div>
        <div><dt class="t-sm t-2">Last 24 hours</dt><dd class="ce-mid" :class="`td-${signTone(account?.pnl_24h)}`">{{ usdt(account?.pnl_24h ?? null, true) }}</dd></div>
        <div><dt class="t-sm t-2">Last 7 days</dt><dd class="ce-mid" :class="`td-${signTone(account?.pnl_7d)}`">{{ usdt(account?.pnl_7d ?? null, true) }}</dd></div>
        <div><dt class="t-sm t-2">Open trades</dt><dd class="ce-mid">{{ e.ledger_too_new ? "unknown" : open }}<template v-if="account?.max_open_trades != null"> of {{ account.max_open_trades }}</template></dd></div>
      </dl>
      <div v-if="limits.length" class="ce-limits">
        <div v-for="l in limits" :key="l.label" class="td-kpi">
          <div class="td-card-head t-sm"><span class="t-2">{{ l.label }} <InfoTip :about="l.label" :text="limitRule(l.key)" /></span><span class="num">{{ l.text }}</span></div>
          <div v-if="l.pct !== null" class="td-meter" aria-hidden="true"><i :class="{ over: l.over }" :style="{ width: `${l.pct}%` }"></i></div>
        </div>
      </div>
      <p v-if="limits.some((l) => l.over)" class="t-sm td-neg">A loss limit is reached, so the broker refuses new trades for the channels with that limit. Only a channel named here as switched off stays off until you sign its limits again.</p>
      <p v-if="account" class="t-sm" :class="isCurrent(figuresAt, now) ? 't-2' : 'td-neg'">Figures from <time :datetime="isoTime(figuresAt)">{{ timeText(figuresAt, now) }}</time>.<template v-if="ageNotice(figuresAt, now)"> They are old; check WEEX for the amounts now.</template></p>
      <p v-if="!account" class="td-note">Core has no account figures for this yet.</p>
      <p v-if="mandateText(e, now)" class="td-note">{{ mandateText(e, now) }}</p>
      <p v-for="d in disabled" :key="d" class="t-sm td-neg ce-any">{{ d }}</p>
      <CopierSign
        :id="`resume ${env}`"
        :finished="!e.halted || e.flatten_pending" :agrees="!e.halted" :reported="`${e.halted} ${e.halt_sha256}`" :label="`Resume ${text.name.toLowerCase()}`" :title="`Resume ${text.name.toLowerCase()}?`" :live="env === 'production'" :blocked="resumeBlocked"
        :subject="`${e.halt_sha256} ${sends}`" :sign="() => copierApi.resume(env, e?.halt_sha256 ?? '')" :done="`${text.name} is resumed. ${sends ? 'New trades can open again.' : LIVE_LATER}`" @settled="$emit('resumed')"
      >
        <li>{{ sends ? "New trades can open again in this account only." : `Only for this account. ${LIVE_LATER}` }}</li>
        <li v-for="fact in haltKeepFacts(env, status, now)" :key="fact">{{ fact }}</li>
        <li>A channel the broker switched off stays off until you sign its limits again.</li>
      </CopierSign>
    </template>
  </section>
</template>

<style scoped>
/* Real money carries its own edge, on top of the words. */
.ce.production { box-shadow: var(--shadow-border), inset 0 3px 0 var(--danger-solid); }
.ce-wrap { flex-wrap: wrap; }
.ce-any { overflow-wrap: anywhere; }
.ce-figures { margin: 0; display: grid; grid-template-columns: repeat(auto-fit, minmax(130px, 1fr)); gap: 12px 24px; }
.ce-figures > .ce-wide { grid-column: 1 / -1; }
.ce-figures > div { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.ce-figures dd { margin: 0; overflow-wrap: anywhere; }
.ce-mid { font-size: 18px; line-height: 1.3; font-weight: 600; font-variant-numeric: tabular-nums; }
.ce-limits { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 12px 24px; }
</style>
