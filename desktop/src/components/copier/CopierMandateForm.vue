<script setup lang="ts">
import { computed, ref, useId, watch } from "vue";
import { ENV_TEXT, copierFailureText, type CopierEnv } from "../../copier";
import { ENTRY_MODES, LIMIT_FIELDS, defaultForm, formIssues, readMandate, runnerPct } from "../../copierSetup";
import { copierApi, useCopierRead } from "../../copierApi";
import { formatDateTime } from "../../timeFormat";

// The limits of one channel in one account. Each account has its own form and
// its own signature, so a value can never land in the other one by accident.
const props = defineProps<{ channel: string; env: CopierEnv; contracts: string[] }>();
const uid = useId();
const text = computed(() => ENV_TEXT[props.env]);
const { state, reload } = useCopierRead({
  live: () => copierApi.mandate(props.channel, props.env), fixture: (f, set) => f.mandateFixture(set, props.env), read: (x) => readMandate(x, props.env),
});
const form = ref(defaultForm(props.env));
const signed = computed(() => (state.value.kind === "ok" && state.value.data.form ? state.value.data : null));
watch(state, () => (form.value = signed.value ? JSON.parse(JSON.stringify(signed.value.form)) : defaultForm(props.env)), { immediate: true });

const issues = computed(() => formIssues(form.value));
const runner = computed(() => runnerPct(form.value.targets));
const groups = [
  { title: "Limits", fields: LIMIT_FIELDS.filter((f) => !f.more) },
  { title: "More limits", fields: LIMIT_FIELDS.filter((f) => f.more) },
];
const moreWrong = computed(() => groups[1].fields.some((f) => issues.value[f.key]));
const setTargets = (...t: string[]) => (form.value.targets = [...t, "", "", "", "", ""].slice(0, 5));
</script>

<template>
  <section class="card td-col cm" :class="env" :aria-labelledby="`${uid}-h`">
    <div class="td-title cm-wrap">
      <h2 :id="`${uid}-h`">{{ text.name }}</h2>
      <span class="badge" :class="text.badge">{{ text.money }}</span>
    </div>
    <p v-if="state.kind === 'loading'" class="t-sm t-2" role="status">Loading the signed limits…</p>
    <div v-else-if="state.kind === 'failed'" class="td-col" role="alert">
      <p class="err">Could not load the signed limits. {{ copierFailureText(state.failure) }}</p>
      <div><button type="button" class="btn btn-secondary btn-sm" @click="reload">Try again</button></div>
    </div>
    <template v-else>
      <p class="t-sm t-2">{{ signed ? `Signed now, valid until ${formatDateTime(new Date(signed.expires_at_ms ?? 0))}. These are the signed values.` : "Nothing is signed for this account. These are suggested values." }}</p>

      <template v-for="(g, i) in groups" :key="g.title">
        <component :is="i ? 'details' : 'div'" class="cm-group">
          <component :is="i ? 'summary' : 'h3'">{{ g.title }}<span v-if="i && moreWrong" class="err"> Check the values in here.</span></component>
          <div v-for="f in g.fields" :key="f.key" class="cm-row">
            <label :for="`${uid}-${f.key}`">{{ f.label }}<span class="t-xs t-2">{{ f.help }}</span></label>
            <span class="cm-value">
              <input
                :id="`${uid}-${f.key}`" v-model="form.limits[f.key]" class="input" type="text" inputmode="decimal" autocomplete="off"
                :aria-invalid="!!issues[f.key]" :aria-describedby="`${uid}-${f.key}-e`"
              /><span class="cm-unit t-sm t-2">{{ f.unit }}</span>
            </span>
            <span :id="`${uid}-${f.key}-e`" class="err">{{ issues[f.key] }}</span>
          </div>
        </component>
      </template>

      <fieldset class="cm-set">
        <legend>When a signal has two entry prices</legend>
        <label v-for="m in ENTRY_MODES" :key="m.id" class="cm-option"><input v-model="form.entry_mode" type="radio" :name="`${uid}-mode`" :value="m.id" /><span>{{ m.label }}<span class="t-xs t-2">{{ m.help }}</span></span></label>
      </fieldset>

      <fieldset class="cm-set">
        <legend>Percent to close at each target</legend>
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
        <label class="cm-switch"><span>Target 1 moves the stop to entry</span><input v-model="form.tp1_moves_sl_to_entry" class="switch" type="checkbox" role="switch" /></label>
        <label class="cm-switch"><span>"Trim some" moves the stop to entry<span class="t-xs t-2">When the poster gives no percentage. Off means the message is ignored.</span></span><input v-model="form.trim_moves_sl_to_entry" class="switch" type="checkbox" role="switch" /></label>
      </fieldset>

      <div class="cm-row">
        <label :for="`${uid}-days`">Valid for<span class="t-xs t-2">then copying stops until you sign again</span></label>
        <span class="cm-value"><input :id="`${uid}-days`" v-model="form.days" class="input" type="text" inputmode="numeric" autocomplete="off" :aria-invalid="!!issues.days" :aria-describedby="`${uid}-days-e`" /><span class="cm-unit t-sm t-2">days</span></span>
        <span :id="`${uid}-days-e`" class="err">{{ issues.days }}</span>
      </div>

      <p class="t-sm cm-any"><strong>May trade:</strong> {{ contracts.length ? contracts.join(", ") : `nothing. The active template has no contracts for ${text.name.toLowerCase()}.` }}</p>
      <p class="t-sm"><strong>Signing is not possible yet.</strong> The limits need a signature from this device, and this version of the app cannot sign them. Nothing you change here is saved or used.<template v-if="env === 'production'"> Live trading must also be switched on at the Home Node.</template></p>
      <div><button type="button" class="btn" :class="env === 'production' ? 'btn-danger' : 'btn-primary'" disabled>Sign {{ text.name.toLowerCase() }} limits</button></div>
    </template>
  </section>
</template>

<style scoped>
.cm.production { box-shadow: var(--shadow-border), inset 0 3px 0 var(--danger-solid); }
.cm-wrap { flex-wrap: wrap; }
.cm-any { overflow-wrap: anywhere; }
.cm-group { display: flex; flex-direction: column; }
.cm-group summary .err { display: inline; font-weight: 400; }
.cm-group summary { cursor: pointer; font-weight: 600; color: var(--accent-text); padding: 4px 0; }
.cm-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 2px 12px; align-items: center; padding: 8px 0; border-top: 1px solid var(--separator); font-size: 14px; }
.cm-row label > span, .cm-option > span > span, .cm-switch > span > span { display: block; }
.cm-row .err { grid-column: 1 / -1; }
.cm-row .err:empty { display: none; }
.cm-value { display: flex; align-items: center; gap: 6px; }
.cm-value .input { width: 84px; text-align: right; font-variant-numeric: tabular-nums; }
.cm-unit { width: 30px; }
.cm-set { margin: 0; padding: 12px 0 0; border: 0; border-top: 1px solid var(--separator); display: flex; flex-direction: column; gap: 10px; min-width: 0; font-size: 14px; }
.cm-set legend { float: left; width: 100%; padding: 0; font-weight: 600; } /* float: inside the border and the flex gap */
.cm-option { display: flex; gap: 10px; align-items: flex-start; cursor: pointer; }
.cm-option input { flex: none; min-width: 0; width: 18px; height: 18px; margin: 2px 0 0; accent-color: var(--accent-solid); }
.cm-targets { display: grid; grid-template-columns: repeat(auto-fit, minmax(64px, 1fr)); gap: 8px; }
.cm-targets .input { padding: 0 8px; margin-top: 4px; }
.cm-switch { display: flex; align-items: center; justify-content: space-between; gap: 16px; cursor: pointer; }
</style>
