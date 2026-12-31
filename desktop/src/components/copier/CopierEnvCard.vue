<script setup lang="ts">
import { computed } from "vue";
import { ENV_TEXT, disabledText, envState, liveOff, mandateText, openTrades, usdt, type CopierChannel, type CopierEnv, type CopierStatus } from "../../copier";
import { chartNumber, formatDecimal, signTone } from "../../trading";

// One account. Simulation and live never share a card, a total or a button.
const props = defineProps<{ env: CopierEnv; status: CopierStatus; channels: CopierChannel[]; now: number }>();
defineEmits<{ halt: [close: boolean] }>();

const text = computed(() => ENV_TEXT[props.env]);
const e = computed(() => props.status[props.env]);
const st = computed(() => envState(props.env, props.status, props.now));
const off = computed(() => liveOff(props.env, props.status));
const open = computed(() => openTrades(e.value).length);
const account = computed(() => e.value?.account ?? null);
const limits = computed(() => {
  const a = account.value;
  if (!a) return [];
  return [
    { label: "24-hour loss limit used", used: a.daily_used_pct, limit: a.daily_limit_pct },
    { label: "7-day loss limit used", used: a.weekly_used_pct, limit: a.weekly_limit_pct },
  ].map(({ label, used, limit }) => {
    const u = chartNumber(used), l = chartNumber(limit);
    if (u === null || l === null || l <= 0) return { label, text: u === null ? "unknown" : `${formatDecimal(used, { maxPlaces: 2 })}% of an unknown limit`, pct: null, over: false };
    return { label, text: `${formatDecimal(used, { maxPlaces: 2 })} of ${formatDecimal(limit, { maxPlaces: 2 })}%`, pct: Math.min(100, Math.max(0, (u / l) * 100)), over: u >= l };
  });
});
const disabled = computed(() => (e.value?.strategies ?? []).filter((s) => s.disabled_reason !== null).map((s) => {
  const name = props.channels.find((c) => c.id === s.channel_id)?.name ?? `Channel ${s.channel_id}`;
  return `${name}: switched off by the broker, ${disabledText(s.disabled_reason ?? "")}.`;
}));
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
        <button type="button" class="btn btn-danger-quiet btn-sm" @click="$emit('halt', false)">Halt {{ text.name.toLowerCase() }}</button>
        <button v-if="e?.halted && open && !e.flatten_pending" type="button" class="btn btn-danger-quiet btn-sm" @click="$emit('halt', true)">Close {{ text.name.toLowerCase() }} positions…</button>
      </div>
    </div>
    <p v-if="st.detail" class="t-sm t-2">{{ st.detail }}</p>
    <template v-if="e && !off">
      <dl class="ce-figures">
        <div class="ce-wide"><dt class="t-sm t-2">Equity</dt><dd class="big">{{ usdt(account?.equity ?? null) }}</dd></div>
        <div><dt class="t-sm t-2">Last 24 hours</dt><dd class="ce-mid" :class="`td-${signTone(account?.pnl_24h)}`">{{ usdt(account?.pnl_24h ?? null, true) }}</dd></div>
        <div><dt class="t-sm t-2">Last 7 days</dt><dd class="ce-mid" :class="`td-${signTone(account?.pnl_7d)}`">{{ usdt(account?.pnl_7d ?? null, true) }}</dd></div>
        <div><dt class="t-sm t-2">Open trades</dt><dd class="ce-mid">{{ open }}<template v-if="account?.max_open_trades != null"> of {{ account.max_open_trades }}</template></dd></div>
      </dl>
      <div v-if="limits.length" class="ce-limits">
        <div v-for="l in limits" :key="l.label" class="td-kpi">
          <div class="td-card-head t-sm"><span class="t-2">{{ l.label }}</span><span class="num">{{ l.text }}</span></div>
          <div v-if="l.pct !== null" class="td-meter" aria-hidden="true"><i :class="{ over: l.over }" :style="{ width: `${l.pct}%` }"></i></div>
        </div>
      </div>
      <p v-if="!account" class="td-note">Core has no account figures for this yet.</p>
      <p v-if="mandateText(e, now)" class="td-note">{{ mandateText(e, now) }}</p>
      <p v-for="d in disabled" :key="d" class="t-sm td-neg ce-any">{{ d }}</p>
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
