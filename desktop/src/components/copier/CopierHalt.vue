<script setup lang="ts">
import { computed, nextTick, onUnmounted, ref, watch } from "vue";
import InfoTip from "../InfoTip.vue";
import { RULES } from "../../copierRules";
import { haltKeepFacts, scopeName, type CopierStatus } from "../../copier";
import { copierHalts } from "../../copierApi";

// The halt questions and every halt on its way. Stopping new trades is one
// confirm; closing positions is a second choice with its own confirm, never a
// side effect. It only says "halted" when the broker confirmed it.
const props = defineProps<{ status: CopierStatus | null; now: number }>();
const { state } = copierHalts;
const cancelBtn = ref<HTMLButtonElement | null>(null);
const root = ref<HTMLElement | null>(null);
let opener: HTMLElement | null = null;
const ask = computed(() => state.ask);
const requests = computed(copierHalts.visible);

// Every new question starts on Cancel.
watch(ask, async (next, previous) => {
  if (!next) return;
  if (!previous) opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  await nextTick();
  cancelBtn.value?.focus();
});

// A question left open does not wait on the next visit; a sent halt does.
onUnmounted(copierHalts.cancel);

function cancel(): void {
  copierHalts.cancel();
  opener?.focus();
}
async function confirm(event: MouseEvent): Promise<void> {
  const sent = copierHalts.confirm(event.detail);
  if (!sent) return;
  await nextTick();
  root.value?.querySelector<HTMLElement>(`[data-halt="${sent.id}"]`)?.focus();
}
</script>

<template>
  <div v-if="ask || requests.length" ref="root" class="ch">
    <section v-if="ask" class="card td-col ch-confirm" role="group" aria-labelledby="ch-title" @keydown.esc="cancel">
      <div class="td-title">
        <h2 id="ch-title">{{ ask.flatten ? `Close every position in ${scopeName(ask.scope)}?` : `Halt ${scopeName(ask.scope)}?` }}</h2>
        <InfoTip :key="`${ask.flatten}`" :about="ask.flatten ? 'halting and closing' : 'halting'" :text="ask.flatten ? RULES.flatten : RULES.halt" />
        <span v-if="ask.scope !== 'simulation'" class="badge dng">Real money</span>
      </div>
      <ul class="ch-list t-sm t-2">
        <template v-if="ask.flatten">
          <li>The broker closes every copied position at the market price, with any loss it has now.</li>
          <li>It also halts: no new trades until you resume.</li>
          <li>A copied position that you added to yourself is left alone. You cannot resume until you close it on WEEX.</li>
          <li>This cannot be undone.</li>
        </template>
        <template v-else>
          <li>No new trades are opened once the broker confirms the halt.</li>
          <li v-for="fact in haltKeepFacts(ask.scope, props.status, props.now)" :key="fact">{{ fact }}</li>
          <li>Resuming needs your signature, from Jarvis on a Mac with Touch ID.</li>
        </template>
      </ul>
      <!-- The two confirms never share a spot: the second one is on the far side. -->
      <div class="ch-actions">
        <button ref="cancelBtn" type="button" class="btn btn-secondary" @click="cancel">Cancel</button>
        <button v-if="!ask.flatten" type="button" class="btn btn-danger" @click="confirm">Halt now</button>
        <button v-else type="button" class="btn btn-danger ch-far" @click="confirm">Halt and close all positions</button>
      </div>
      <p v-if="ask.held" class="err" role="alert">Not sent yet: that press was part of a double-click or came right after the question. To close all positions, pause a moment and press once.</p>
      <div v-if="!ask.flatten"><button type="button" class="btn btn-danger-quiet" @click="copierHalts.askFlatten()">Also close positions…</button></div>
    </section>
    <div v-for="r in requests" :key="r.id" :data-halt="r.id" tabindex="-1" class="td-banner t-sm" :class="{ warn: r.outcome && !r.outcome.ok }">
      <p v-if="!r.outcome" role="status"><span class="spinner" aria-hidden="true"></span> {{ r.flatten ? "Halting and closing positions in" : "Halting" }} {{ scopeName(r.scope) }}… Not confirmed yet. You can send another halt meanwhile.</p>
      <template v-else>
        <p :role="r.outcome.ok ? 'status' : 'alert'">{{ r.outcome.message }}</p>
        <button type="button" class="btn btn-ghost btn-sm" @click="copierHalts.dismiss(r.id)">Dismiss</button>
      </template>
    </div>
  </div>
</template>

<style scoped>
.ch { display: flex; flex-direction: column; gap: 12px; }
.ch-confirm { box-shadow: var(--shadow-border), 0 0 0 2px var(--danger-solid); }
.ch-list { margin: 0; padding-left: 18px; display: flex; flex-direction: column; gap: 4px; line-height: 1.55; }
.ch-actions { display: flex; gap: 8px; flex-wrap: wrap; }
.ch-far { margin-left: auto; }
</style>
