<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import InfoTip from "../InfoTip.vue";
import { RULES } from "../../copierRules";
import { STOP_FACTS, STOP_LABEL, stopCopying, stopState, stopUnclear, stopUnconfirmed } from "../../copierSetup";
import { copierApi, copierSigns } from "../../copierApi";
import { channelEntriesText, entriesAfterStop, type CopierChannel, type CopierStatus } from "../../copier";

// Stop copying one channel. It only reduces risk, so it needs no signature.
// The outcome is kept outside the page, like a signature's.
const props = defineProps<{ channel: CopierChannel; status: CopierStatus | null; now: number; /** When that status was asked for. */ askedAt: number }>();
/** Kept apart from the outcome: it follows each new report. */
const entries = computed(() => channelEntriesText(props.channel.id, props.status, props.now));
const after = computed(() => entriesAfterStop(props.channel.id, props.status, props.now, props.askedAt, request.value?.at ?? null));
const emit = defineEmits<{ settled: [] }>();

const id = computed(() => `stop ${props.channel.id}`);
const request = computed(() => copierSigns.get(id.value));
const busy = computed(() => request.value !== null && request.value.note === null);
const state = computed(() => stopState(props.channel));
const note = computed(() => copierSigns.shown(id.value, state.value));
const asking = ref(false);
const cancelBtn = ref<HTMLButtonElement | null>(null);
const openBtn = ref<HTMLButtonElement | null>(null);
const noteEl = ref<HTMLElement | null>(null);

async function ask(): Promise<void> {
  // A stop without a clear answer stays said, also when this one is cancelled.
  if (!stopUnconfirmed(request.value)) copierSigns.clear(id.value);
  asking.value = true;
  await nextTick();
  cancelBtn.value?.focus();
}
async function cancel(): Promise<void> {
  asking.value = false;
  await nextTick();
  openBtn.value?.focus();
}
function confirm(): void {
  const channel = props.channel.id, earlier = stopUnclear(request.value);
  asking.value = false;
  void copierSigns.run(id.value, STOP_LABEL, state.value.done, () => stopCopying(channel, () => copierApi.stop(channel), earlier),
    // Already inactive: there is no other state to wait for.
    props.channel.active_version === null ? null : state.value.reported);
}
watch(busy, (_, was) => {
  if (was) emit("settled");
});
watch([() => request.value?.note, () => state.value.reported], () => copierSigns.report(id.value, state.value.reported), { immediate: true });
// A new message takes the focus its button had, never another control's.
watch([busy, note], async () => {
  await nextTick();
  if (document.activeElement === document.body) noteEl.value?.focus();
});
</script>

<template>
  <section v-if="channel.active_version !== null || busy || note" class="card td-col cx" aria-labelledby="cx-title">
    <div class="td-title"><h2 id="cx-title">Stop copying</h2><InfoTip about="stopping a channel" :text="RULES.stop" /></div>
    <div v-if="asking" class="td-col" role="group" aria-label="Stop copying this channel?" @keydown.esc="cancel">
      <p class="t-sm"><strong>Stop copying {{ channel.name }}</strong> (ID <span class="mono">{{ channel.id }}</span>) in simulation and live?</p>
      <ul class="t-sm">
        <li v-for="fact in STOP_FACTS" :key="fact">{{ fact }}</li>
        <li>{{ entries }}</li>
        <li>Do not count on waiting orders being cancelled. The result says what Core knows for each account.</li>
        <li>To copy again you approve a template version with a signature.</li>
      </ul>
      <div class="td-title cx-wrap">
        <button ref="cancelBtn" type="button" class="btn btn-secondary" @click="cancel">Cancel</button>
        <button type="button" class="btn btn-danger" @click="confirm">Stop copying</button>
      </div>
    </div>
    <template v-else-if="!busy && (channel.active_version !== null || stopUnclear(request))">
      <p v-if="channel.stop_unconfirmed" class="t-sm td-neg">Your last stop is not saved. Nothing new is copied until Core restarts; after that it may be. Stop again, which is safe.</p>
      <p v-else-if="channel.active_version !== null && !stopUnclear(request)" class="t-sm t-2">This channel is being copied. Stopping ends the copying of new signals in both accounts. It needs no signature and closes nothing.</p>
      <div><button ref="openBtn" type="button" class="btn btn-danger-quiet" @click="ask">{{ STOP_LABEL }}…</button></div>
    </template>
    <p v-if="busy" ref="noteEl" tabindex="-1" class="td-banner t-sm" role="status"><span class="spinner" aria-hidden="true"></span> Stopping… Not confirmed yet.</p>
    <div v-else-if="note" ref="noteEl" tabindex="-1" class="td-banner t-sm" :class="{ warn: !note.ok }" :role="note.ok ? 'status' : 'alert'">
      <span>{{ note.text }}</span>
      <RouterLink v-if="!note.ok" class="btn btn-secondary btn-sm" to="/trading/copier">Go to Halt</RouterLink>
    </div>
    <template v-if="note?.ok && note.facts">
      <p class="t-sm"><strong>When you stopped:</strong></p>
      <ul class="t-sm"><li v-for="fact in note.facts" :key="fact">{{ fact }}</li></ul>
    </template>
    <p v-if="note?.ok && after" class="t-sm"><strong>Now:</strong> {{ after }}</p>
  </section>
</template>

<style scoped>
.cx { overflow-wrap: anywhere; }
.cx ul { margin: 0; padding-left: 18px; display: flex; flex-direction: column; gap: 4px; line-height: 1.55; }
.cx-wrap { flex-wrap: wrap; }
</style>
