<script setup lang="ts">
import { computed, ref, useId, watch } from "vue";
import CopierSign from "./CopierSign.vue";
import InfoTip from "../InfoTip.vue";
import { ENV_TEXT, copierFailureText, LIVE_LATER, limitsState, partFailureText, sendsNothing, type KnownUse, type CopierEnv, type CopierStatus } from "../../copier";
import { ENTRY_MODES, LIMIT_FIELDS, buildMandate, changedFrom, defaultForm, formIssues, readMandate, runnerPct, signSummary, weeklyNote, type MandateForm } from "../../copierSetup";
import { copierApi, useCopierRead } from "../../copierApi";
import { RULES, limitRule, targetsRule } from "../../copierRules";

// The limits of one channel in one account. Each account has its own form and
// its own signature, so a value can never land in the other one by accident.
const props = defineProps<{ channel: string; name: string; env: CopierEnv; now: number; /** The active template's contracts; null: not known. */ contracts: string[] | null; /** What the channel may do. */ use: KnownUse; /** The status is not from before the last stop. */ afterStop: boolean; /** The template tab holds edits. */ unsaved: boolean; /** Says whether the limits are switched on; null: not known. */ status: CopierStatus | null }>();
const emit = defineEmits<{ settled: [] }>();
const uid = useId();
const text = computed(() => ENV_TEXT[props.env]);
const { state, quietFailure, reload } = useCopierRead({
  live: () => copierApi.mandate(props.channel, props.env), fixture: (f, set) => f.mandateFixture(set, props.env), read: (x) => readMandate(x, props.env), keepShown: true,
});
/** This Core sends nothing to the account of this form. */
const notLive = computed(() => sendsNothing(props.env, props.status, props.now));
const signed = computed(() => (state.value.kind === "ok" ? state.value.data.signed : null));
const limits = computed(() => limitsState(props.env, props.channel, signed.value, props.status, props.now, props.use, props.afterStop));
const start = () => JSON.stringify(signed.value?.form ?? defaultForm(props.env));
/** What the form started from, to know whether it was edited. */
const base = ref(start());
const form = ref<MandateForm>(JSON.parse(base.value));
const edited = computed(() => JSON.stringify(form.value) !== base.value);
function discard(): void {
  form.value = JSON.parse(base.value);
}
// A refresh brings new signed values, but never replaces edits.
watch(state, (s) => {
  const keep = edited.value && s.kind === "ok";
  base.value = start();
  if (!keep) discard();
});
const changed = computed(() => (signed.value ? changedFrom(signed.value.form, form.value) : {}));
const isChanged = computed(() => Object.keys(changed.value).length > 0);
defineExpose({ reload });

const issues = computed(() => formIssues(form.value));
/** Notes under a field without an issue. */
const notes = computed<Record<string, string | null>>(() => ({ weekly_loss_pct: issues.value.weekly_loss_pct || issues.value.daily_loss_pct ? null : weeklyNote(form.value) }));
const runner = computed(() => runnerPct(form.value.targets));
const groups = [
  { title: "Limits", fields: LIMIT_FIELDS.filter((f) => !f.more) },
  { title: "More limits", fields: LIMIT_FIELDS.filter((f) => f.more) },
];
const moreChanged = computed(() => groups[1].fields.some((f) => changed.value[f.key]));
const moreWrong = computed(() => groups[1].fields.some((f) => issues.value[f.key]));

// ---- sign ----------------------------------------------------------------------
const busy = ref(false);
const sha256 = computed(() => (state.value.kind === "ok" ? state.value.data.sha256 : null));
const blocked = computed(() => {
  if (props.unsaved) return "The Template tab has unsaved changes. Save or discard them first: these limits only cover the active template.";
  if (Object.keys(issues.value).length) return "Correct the values marked above first.";
  if (!props.contracts?.length) return `There is no active template with contracts for ${text.value.name.toLowerCase()}, so there is nothing to sign for.`;
  if (quietFailure.value) return "The signed limits could not be refreshed. Refresh first.";
  return sha256.value ? null : "This Home Node cannot accept signed limits yet.";
});
const summary = computed(() => signSummary(form.value, signed.value?.form ?? null));
const sign = () => copierApi.signMandate(props.channel, buildMandate(form.value, props.env, props.contracts ?? [], signed.value, Date.now()), sha256.value ?? "");
async function settled(ok: boolean): Promise<void> {
  emit("settled");
  await reload();
  if (ok) discard(); // the signed values are the form now
}
const setTargets = (...t: string[]) => (form.value.targets = [...t, "", "", "", "", ""].slice(0, 5));
</script>

<template>
  <section class="card td-col cm" :class="env" :aria-labelledby="`${uid}-h`">
    <div class="td-title cm-wrap">
      <h2 :id="`${uid}-h`">{{ text.name }}</h2>
      <span class="badge" :class="text.badge">{{ text.money }}</span>
      <template v-if="state.kind === 'ok'">
        <span v-if="limits.badge" class="badge" :class="limits.badge.tone"><span class="dot" aria-hidden="true"></span>{{ limits.badge.label }}</span>
        <span v-if="isChanged" class="badge neg"><span class="dot" aria-hidden="true"></span>Changed, not signed</span>
      </template>
    </div>
    <p v-if="state.kind === 'loading'" class="t-sm t-2" role="status">Loading the signed limits…</p>
    <div v-else-if="state.kind === 'failed'" class="td-col" :role="state.failure === 'no-api' ? 'status' : 'alert'">
      <p class="t-sm" :class="{ err: state.failure !== 'no-api' }">{{ partFailureText("Signed limits", state.failure) }}</p>
      <div><button type="button" class="btn btn-secondary btn-sm" @click="reload">Try again</button></div>
    </div>
    <template v-else>
      <p v-if="quietFailure" class="t-sm td-neg" role="status">Could not refresh the signed limits. {{ copierFailureText(quietFailure) }}</p>
      <p v-if="!signed" class="t-sm t-2">Nothing is signed for this account. These are {{ edited ? "your unsigned values" : "suggested values" }}.</p>
      <p v-else class="t-sm t-2">
        {{ limits.text }}
        {{ isChanged ? "Your changes are not signed; the signed value is next to each." : "These are the signed values." }}
      </p>
      <div class="td-col" :inert="busy">
      <div v-if="edited"><button type="button" class="btn btn-secondary btn-sm" @click="discard">Discard changes</button></div>

      <template v-for="(g, i) in groups" :key="g.title">
        <component :is="i ? 'details' : 'div'" class="cm-group">
          <component :is="i ? 'summary' : 'h3'">{{ g.title }}<span v-if="i && moreWrong" class="err"> Check the values in here.</span><span v-else-if="i && moreChanged" class="td-neg"> Changed.</span></component>
          <div v-for="f in g.fields" :key="f.key" class="cm-row">
            <div><label :for="`${uid}-${f.key}`">{{ f.label }}</label> <InfoTip :about="f.label" :text="limitRule(f.key, form)" />
              <div :id="`${uid}-${f.key}-h`" class="t-xs"><span class="t-2">{{ f.help }}</span><span v-if="changed[f.key]" class="td-neg">Signed: {{ changed[f.key] }}</span></div></div>
            <span class="cm-value">
              <input
                :id="`${uid}-${f.key}`" v-model="form.limits[f.key]" class="input" type="text" inputmode="decimal" autocomplete="off"
                :aria-invalid="!!issues[f.key]" :aria-describedby="`${uid}-${f.key}-h ${uid}-${f.key}-e`"
              /><span class="cm-unit t-sm t-2">{{ f.unit }}</span>
            </span>
            <span :id="`${uid}-${f.key}-e`" :class="notes[f.key] ? 'td-note' : 'err'">{{ issues[f.key] ?? notes[f.key] }}</span>
          </div>
        </component>
      </template>

      <fieldset class="cm-set" :aria-labelledby="`${uid}-mode`">
        <div class="cm-legend"><span :id="`${uid}-mode`">When a signal has two entry prices<span v-if="changed.entry_mode" class="t-xs td-neg">Signed: {{ changed.entry_mode }}</span></span><InfoTip about="signals with two entry prices" :text="RULES.entry_mode" /></div>
        <label v-for="m in ENTRY_MODES" :key="m.id" class="cm-option"><input v-model="form.entry_mode" type="radio" :name="`${uid}-mode`" :value="m.id" /><span>{{ m.label }}<span class="t-xs t-2">{{ m.help }}</span></span></label>
      </fieldset>

      <fieldset class="cm-set" :aria-labelledby="`${uid}-tps`">
        <div class="cm-legend"><span :id="`${uid}-tps`">Percent to close at each target<span v-if="changed.targets" class="t-xs td-neg">Signed: {{ changed.targets }}</span></span><InfoTip about="closing at each target" :text="targetsRule(form)" /></div>
        <div class="cm-targets">
          <label v-for="(_, i) in form.targets" :key="i" class="t-xs t-2">Target {{ i + 1 }}<input v-model="form.targets[i]" class="input" type="text" inputmode="decimal" autocomplete="off" placeholder="0" :aria-invalid="!!issues.targets" :aria-describedby="`${uid}-targets`" /></label>
        </div>
        <p :id="`${uid}-targets`" :class="issues.targets ? 'err' : 'td-note'" role="status">{{ issues.targets ?? (runner ? `${runner}% keeps running with the stop.` : "Nothing keeps running after the last target.") }}</p>
        <div class="cm-wrap td-title">
          <button type="button" class="btn btn-secondary btn-sm" @click="setTargets('20', '80')">20 / 80</button>
          <button type="button" class="btn btn-secondary btn-sm" @click="setTargets('50', '30')">50 / 30, 20 runs</button>
        </div>
      </fieldset>

      <fieldset class="cm-set">
        <legend>After the entry</legend>
        <div class="cm-switch">
          <div><label :for="`${uid}-tp1`">Target 1 moves the stop to entry</label> <InfoTip about="target 1 moving the stop to entry" :text="RULES.tp1" />
            <div :id="`${uid}-tp1-h`" class="t-xs"><span v-if="changed.tp1" class="td-neg">Signed: {{ changed.tp1 }}</span></div></div>
          <input :id="`${uid}-tp1`" v-model="form.tp1_moves_sl_to_entry" class="switch" type="checkbox" role="switch" :aria-describedby="`${uid}-tp1-h`" />
        </div>
        <div class="cm-switch">
          <div><label :for="`${uid}-trim`">"Trim some" moves the stop to entry</label> <InfoTip about="&quot;trim some&quot; moving the stop to entry" :text="RULES.trim" />
            <div :id="`${uid}-trim-h`" class="t-xs"><span class="t-2">When the poster gives no percentage. Off means the message is ignored.</span><span v-if="changed.trim" class="td-neg">Signed: {{ changed.trim }}</span></div></div>
          <input :id="`${uid}-trim`" v-model="form.trim_moves_sl_to_entry" class="switch" type="checkbox" role="switch" :aria-describedby="`${uid}-trim-h`" />
        </div>
      </fieldset>

      <div class="cm-row">
        <div><label :for="`${uid}-days`">Valid for</label> <InfoTip about="how long the limits are valid" :text="RULES.days" />
          <div :id="`${uid}-days-h`" class="t-xs"><span class="t-2">then no new trades until you sign again; open trades stay open</span></div></div>
        <span class="cm-value"><input :id="`${uid}-days`" v-model="form.days" class="input" type="text" inputmode="numeric" autocomplete="off" :aria-invalid="!!issues.days" :aria-describedby="`${uid}-days-h ${uid}-days-e`" /><span class="cm-unit t-sm t-2">days</span></span>
        <span :id="`${uid}-days-e`" class="err">{{ issues.days }}</span>
      </div>

      <p class="t-sm cm-any"><strong>May trade now:</strong> {{ limits.trades }}</p>
      <p class="t-sm cm-any"><strong>Would be signed:</strong> {{ contracts === null ? "unknown. Core did not list the active template version." : contracts.length ? `${contracts.join(", ")}, from the active template.` : `nothing. There is no active template with contracts for ${text.name.toLowerCase()}.` }}</p>
      <p class="t-sm t-2">Nothing you change here is saved or used until you sign it.<template v-if="env === 'production'"> Live trading must also be switched on at the Home Node.{{ notLive ? ` ${LIVE_LATER}` : "" }}</template></p>
      </div>
      <CopierSign
        :id="`limits ${channel} ${env}`"
        :label="`Sign ${text.name.toLowerCase()} limits`" :title="`Sign ${text.name.toLowerCase()} limits?`" :live="env === 'production'" :blocked="blocked" agrees :reported="sha256" :subject="JSON.stringify([form, contracts, sha256, notLive])" :sign="sign"
        :done="`The ${text.name.toLowerCase()} limits are signed.`" @busy="busy = $event" @settled="settled"
      >
        <li>Only for {{ text.name.toLowerCase() }}, {{ text.money.toLowerCase() }}. The other account keeps its own limits.</li>
        <li v-if="notLive">{{ LIVE_LATER }}</li>
        <li>Channel: {{ name }} (ID <span class="mono">{{ channel }}</span>)</li>
        <li>May trade: {{ (contracts ?? []).join(", ") }}</li>
        <li v-if="!signed"><strong>First signature for this account: check every limit below.</strong></li>
        <li v-for="line in summary" :key="line">{{ line }}</li>
        <li>Valid for {{ form.days.trim() }} days. Trades that are open now stay open.</li>
      </CopierSign>
    </template>
  </section>
</template>

<style scoped>
.cm.production { box-shadow: var(--shadow-border), inset 0 3px 0 var(--danger-solid); }
.cm-wrap { flex-wrap: wrap; }
.cm-any { overflow-wrap: anywhere; }
.cm-group { display: flex; flex-direction: column; }
.cm-group summary span { display: inline; font-weight: 400; }
.cm-group summary { cursor: pointer; font-weight: 600; color: var(--accent-text); padding: 4px 0; }
.cm-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 2px 12px; align-items: center; padding: 8px 0; border-top: 1px solid var(--separator); font-size: 14px; }
.cm-legend > span > span, .cm-row .t-xs > span, .cm-option > span > span, .cm-switch .t-xs > span { display: block; }
.cm-row > :is(.err, .td-note) { grid-column: 1 / -1; }
.cm-row .err:empty { display: none; }
.cm-value { display: flex; align-items: center; gap: 6px; }
.cm-value .input { width: 84px; text-align: right; font-variant-numeric: tabular-nums; }
.cm-unit { width: 30px; }
.cm-set { margin: 0; padding: 12px 0 0; border: 0; border-top: 1px solid var(--separator); display: flex; flex-direction: column; gap: 10px; min-width: 0; font-size: 14px; }
.cm-set legend { float: left; width: 100%; padding: 0; font-weight: 600; } /* float: inside the border and the flex gap */
.cm-legend { display: flex; gap: 4px; align-items: flex-start; font-weight: 600; }
.cm-option { display: flex; gap: 10px; align-items: flex-start; cursor: pointer; }
.cm-option input { flex: none; min-width: 0; width: 18px; height: 18px; margin: 2px 0 0; accent-color: var(--accent-solid); }
.cm-targets { display: grid; grid-template-columns: repeat(auto-fit, minmax(64px, 1fr)); gap: 8px; }
.cm-targets .input { padding: 0 8px; margin-top: 4px; }
.cm-switch { display: flex; align-items: center; justify-content: space-between; gap: 16px; }
.cm-switch label { cursor: pointer; }
</style>
