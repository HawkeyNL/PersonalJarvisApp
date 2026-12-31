<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { scopeName, sendHalt, type HaltOutcome, type HaltScope } from "../../copier";
import { copierApi } from "../../copierApi";
import { devDataSet } from "../../tradingApi";

// The halt, for one account or both. Stopping new trades is one confirm;
// closing positions is a second choice with its own confirm, never a side
// effect. The outcome only says "halted" when the broker confirmed it.
const emit = defineEmits<{ done: [] }>();
const scope = ref<HaltScope>("all");
const step = ref<"idle" | "halt" | "flatten" | "sending">("idle");
const flatten = ref(false);
const outcome = ref<HaltOutcome | null>(null);
const cancelBtn = ref<HTMLButtonElement | null>(null);
const noteEl = ref<HTMLElement | null>(null);
let opener: HTMLElement | null = null;

const real = computed(() => scope.value !== "simulation");
const asksFlatten = computed(() => step.value === "flatten" || (step.value === "sending" && flatten.value));

async function show(next: "halt" | "flatten"): Promise<void> {
  step.value = next;
  await nextTick();
  cancelBtn.value?.focus();
}

/** `close` goes straight to the question about positions. */
function ask(target: HaltScope, close = false): void {
  if (step.value === "sending") return;
  opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  scope.value = target;
  outcome.value = null;
  void show(close ? "flatten" : "halt");
}

function cancel(): void {
  if (step.value === "sending") return;
  step.value = "idle";
  opener?.focus();
}

async function send(close: boolean): Promise<void> {
  if (step.value === "sending") return;
  flatten.value = close;
  step.value = "sending";
  const target = scope.value;
  outcome.value = await sendHalt(target, close, () => copierApi.halt(target, close));
  step.value = "idle";
  await nextTick();
  noteEl.value?.focus();
  emit("done");
}

watch(devDataSet, () => {
  step.value = "idle";
  outcome.value = null;
});
defineExpose({ ask });
</script>

<template>
  <section v-if="step !== 'idle'" class="card td-col ch-confirm" role="group" aria-labelledby="ch-title" @keydown.esc="cancel">
    <div class="td-title">
      <h2 id="ch-title">{{ asksFlatten ? `Close every position in ${scopeName(scope)}?` : `Halt ${scopeName(scope)}?` }}</h2>
      <span v-if="real" class="badge dng">Real money</span>
    </div>
    <ul class="ch-list t-sm t-2">
      <template v-if="asksFlatten">
        <li>The broker closes every copied position at the market price, with any loss it has now.</li>
        <li>It also halts: no new trades until you resume.</li>
        <li>This cannot be undone.</li>
      </template>
      <template v-else>
        <li>No new trades are opened, starting now.</li>
        <li>Open positions stay open and keep their stop and targets on WEEX.</li>
        <li>Resuming needs your signature. This version of the app cannot sign that yet.</li>
      </template>
    </ul>
    <div class="ch-actions">
      <button ref="cancelBtn" type="button" class="btn btn-secondary" :disabled="step === 'sending'" @click="cancel">Cancel</button>
      <button v-if="!asksFlatten" type="button" class="btn btn-danger" :aria-busy="step === 'sending'" @click="send(false)">
        <span v-if="step === 'sending'" class="spinner" aria-hidden="true"></span>{{ step === "sending" ? "Halting…" : "Halt now" }}
      </button>
      <button v-else type="button" class="btn btn-danger" :aria-busy="step === 'sending'" @click="send(true)">
        <span v-if="step === 'sending'" class="spinner" aria-hidden="true"></span>{{ step === "sending" ? "Halting and closing…" : "Halt and close all positions" }}
      </button>
      <button v-if="step === 'halt'" type="button" class="btn btn-danger-quiet" @click="show('flatten')">Also close positions…</button>
    </div>
  </section>
  <p v-if="outcome" ref="noteEl" tabindex="-1" class="td-banner t-sm" :class="{ warn: !outcome.ok }" :role="outcome.ok ? 'status' : 'alert'">{{ outcome.message }}</p>
</template>

<style scoped>
.ch-confirm { box-shadow: var(--shadow-border), 0 0 0 2px var(--danger-solid); }
.ch-list { margin: 0; padding-left: 18px; display: flex; flex-direction: column; gap: 4px; line-height: 1.55; }
.ch-actions { display: flex; gap: 8px; flex-wrap: wrap; }
</style>
