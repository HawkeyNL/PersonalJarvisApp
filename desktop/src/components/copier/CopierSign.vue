<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { platformCapabilities } from "../../platform";

// One signature: review, confirm, Touch ID. Native code re-reads Core's state,
// names the account in its own prompt, signs and posts; this only asks. The
// button stays visible and says why it cannot be used.
const props = defineProps<{
  /** The button, such as "Approve version 3". */
  label: string;
  title: string;
  /** Real money: needs its own tick and says so on the button. */
  live: boolean;
  /** Why this cannot be signed now; null when it can. */
  blocked: string | null;
  /** Nothing left to sign: only the last outcome stays. */
  finished?: boolean;
  /** Everything the owner reviews. Any change closes the question. */
  subject: string;
  /** Rejects with a message. */
  sign: () => Promise<void>;
  done: string;
}>();
const emit = defineEmits<{ busy: [on: boolean]; settled: [ok: boolean] }>();

const signer = computed(() => platformCapabilities.value.supportsBiometricSigning);
const reason = computed(() => (signer.value ? props.blocked : "This computer cannot sign. Use Jarvis on a Mac with Touch ID."));
const step = ref<"idle" | "confirm" | "signing">("idle");
const accepted = ref(false);
const note = ref<{ ok: boolean; text: string } | null>(null);
const cancelBtn = ref<HTMLButtonElement | null>(null);
const openBtn = ref<HTMLButtonElement | null>(null);
const noteEl = ref<HTMLElement | null>(null);

async function ask(): Promise<void> {
  if (reason.value || step.value !== "idle") return;
  note.value = null;
  accepted.value = false;
  step.value = "confirm";
  await nextTick();
  cancelBtn.value?.focus();
}
async function cancel(): Promise<void> {
  if (step.value !== "confirm") return;
  step.value = "idle";
  await nextTick();
  openBtn.value?.focus();
}
async function confirm(): Promise<void> {
  if (step.value !== "confirm" || reason.value || (props.live && !accepted.value)) return;
  const text = props.done;
  step.value = "signing";
  emit("busy", true);
  let ok = false;
  try {
    await props.sign();
    ok = true;
    note.value = { ok, text };
  } catch (error) {
    // Native errors are fixed sentences without secrets.
    note.value = { ok, text: typeof error === "string" ? error.replace(/[^.]$/, "$&.") : "It is not confirmed. Refresh to see the current state." };
  }
  step.value = "idle";
  emit("busy", false);
  emit("settled", ok);
  await nextTick();
  noteEl.value?.focus();
}

watch([() => props.subject, reason], () => {
  if (step.value === "confirm") {
    step.value = "idle";
    note.value = { ok: false, text: "This changed while you were reviewing it. Nothing was signed; review it again." };
  }
});
</script>

<template>
  <div v-if="!finished || note || step !== 'idle'" class="cg">
    <section v-if="step !== 'idle'" class="cg-ask" :class="{ live }" role="group" :aria-label="title" @keydown.esc="cancel">
      <div class="td-title cg-wrap"><h3>{{ title }}</h3><span v-if="live" class="badge dng">Real money</span></div>
      <ul class="t-sm"><slot></slot></ul>
      <label v-if="live" class="cg-accept t-sm"><input v-model="accepted" type="checkbox" :disabled="step === 'signing'" /><span>I understand that this can trade with <strong>real money</strong>.</span></label>
      <div class="cg-wrap td-title">
        <button ref="cancelBtn" type="button" class="btn btn-secondary" :disabled="step === 'signing'" @click="cancel">Cancel</button>
        <button type="button" class="btn" :class="live ? 'btn-danger' : 'btn-primary'" :disabled="live && !accepted" :aria-busy="step === 'signing'" @click="confirm">
          <span v-if="step === 'signing'" class="spinner" aria-hidden="true"></span>{{ step === "signing" ? "Waiting for Touch ID…" : live ? "Sign for real money" : "Sign with Touch ID" }}
        </button>
      </div>
      <p class="td-note">Check the Touch ID prompt: it names the account and what you sign.</p>
    </section>
    <template v-else-if="!finished">
      <p v-if="reason" class="t-sm" role="status">{{ reason }}</p>
      <div><button ref="openBtn" type="button" class="btn" :class="live ? 'btn-danger' : 'btn-primary'" :disabled="!!reason" @click="ask">{{ label }}…</button></div>
    </template>
    <p v-if="note" ref="noteEl" tabindex="-1" class="td-banner t-sm" :class="{ warn: !note.ok }" :role="note.ok ? 'status' : 'alert'">{{ note.text }}</p>
  </div>
</template>

<style scoped>
.cg { display: flex; flex-direction: column; gap: 10px; min-width: 0; overflow-wrap: anywhere; }
.cg-ask { display: flex; flex-direction: column; gap: 12px; padding: 14px; border-radius: var(--r-md); box-shadow: 0 0 0 1px var(--separator); }
.cg-ask.live { box-shadow: 0 0 0 2px var(--danger-solid); }
.cg-ask ul { margin: 0; padding-left: 18px; display: flex; flex-direction: column; gap: 4px; line-height: 1.55; }
.cg-wrap { flex-wrap: wrap; }
.cg-accept { display: flex; gap: 10px; align-items: flex-start; cursor: pointer; }
.cg-accept input { flex: none; min-width: 0; width: 18px; height: 18px; margin: 1px 0 0; accent-color: var(--danger-solid); }
</style>
