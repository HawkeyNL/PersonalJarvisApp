<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { STOP_LABEL, stopCopying } from "../../copierSetup";
import { copierApi, copierSigns } from "../../copierApi";
import type { CopierChannel } from "../../copier";

// Stop copying one channel. It only reduces risk, so it needs no signature.
// The outcome is kept outside the page, like a signature's.
const props = defineProps<{ channel: CopierChannel }>();
const emit = defineEmits<{ settled: [] }>();

const id = computed(() => `stop ${props.channel.id}`);
const request = computed(() => copierSigns.get(id.value));
const busy = computed(() => request.value !== null && request.value.note === null);
const note = computed(() => request.value?.note ?? null);
const asking = ref(false);
const cancelBtn = ref<HTMLButtonElement | null>(null);
const openBtn = ref<HTMLButtonElement | null>(null);
const noteEl = ref<HTMLElement | null>(null);

async function ask(): Promise<void> {
  copierSigns.clear(id.value);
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
  const { id: channel, name } = props.channel;
  asking.value = false;
  void copierSigns.run(id.value, STOP_LABEL, `Stopped copying ${name}. No new trades open from it; open trades stay open.`, () => stopCopying(channel, () => copierApi.stop(channel)));
}
watch(busy, async (on, was) => {
  if (was && note.value) emit("settled");
  if (on || was) {
    await nextTick();
    noteEl.value?.focus();
  }
});
</script>

<template>
  <section v-if="channel.active_version !== null || request" class="card td-col cx" aria-labelledby="cx-title">
    <h2 id="cx-title">Stop copying</h2>
    <div v-if="asking" class="td-col" role="group" aria-label="Stop copying this channel?" @keydown.esc="cancel">
      <p class="t-sm"><strong>Stop copying {{ channel.name }}</strong> (ID <span class="mono">{{ channel.id }}</span>) in simulation and live?</p>
      <ul class="t-sm">
        <li>No new trades open from this channel.</li>
        <li>Trades that are open now stay open and keep the stop they have on WEEX. This closes nothing.</li>
        <li>Follow-ups in the channel can still close or protect those open trades. They can only lower the risk.</li>
        <li>To copy again you approve a template version with a signature.</li>
      </ul>
      <div class="td-title cx-wrap">
        <button ref="cancelBtn" type="button" class="btn btn-secondary" @click="cancel">Cancel</button>
        <button type="button" class="btn btn-danger" @click="confirm">Stop copying</button>
      </div>
    </div>
    <template v-else-if="!busy && channel.active_version !== null">
      <p class="t-sm t-2">Ends new trades from this channel in both accounts. It needs no signature and closes nothing.</p>
      <div><button ref="openBtn" type="button" class="btn btn-danger-quiet" @click="ask">{{ STOP_LABEL }}…</button></div>
    </template>
    <p v-if="busy" ref="noteEl" tabindex="-1" class="td-banner t-sm" role="status"><span class="spinner" aria-hidden="true"></span> Stopping… Not confirmed yet.</p>
    <div v-else-if="note" ref="noteEl" tabindex="-1" class="td-banner t-sm" :class="{ warn: !note.ok }" :role="note.ok ? 'status' : 'alert'">
      <span>{{ note.text }}</span>
      <RouterLink v-if="!note.ok" class="btn btn-secondary btn-sm" to="/trading/copier">Go to Halt</RouterLink>
    </div>
  </section>
</template>

<style scoped>
.cx { overflow-wrap: anywhere; }
.cx ul { margin: 0; padding-left: 18px; display: flex; flex-direction: column; gap: 4px; line-height: 1.55; }
.cx-wrap { flex-wrap: wrap; }
</style>
