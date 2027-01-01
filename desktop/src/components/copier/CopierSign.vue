<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { copierSigns } from "../../copierApi";
import { platformCapabilities } from "../../platform";

// One signature: review, confirm, Touch ID. Native code re-reads Core's state,
// names the account in its own prompt, signs and posts; this only asks. The
// button stays visible and says why it cannot be used.
const props = defineProps<{
  /** What this signs for: its outcome is kept under this name. */
  id: string;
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
  /** The outcome in words, shown only while `agrees`. */
  done: string;
  /** Identifies the state Core reports now; null: not known. */
  reported: string | null;
  /** That state is what signing leads to. */
  agrees: boolean;
}>();
const emit = defineEmits<{ busy: [on: boolean]; settled: [ok: boolean] }>();

const signer = computed(() => platformCapabilities.value.supportsBiometricSigning);
const reason = computed(() => (signer.value ? props.blocked : "This computer cannot sign. Use Jarvis on a Mac with Touch ID."));
const asking = ref(false);
const accepted = ref(false);
const request = computed(() => copierSigns.get(props.id));
const busy = computed(() => request.value !== null && request.value.note === null);
const note = computed(() => copierSigns.shown(props.id, props));
const cancelBtn = ref<HTMLButtonElement | null>(null);
const openBtn = ref<HTMLButtonElement | null>(null);
const noteEl = ref<HTMLElement | null>(null);

async function ask(): Promise<void> {
  if (reason.value || busy.value) return;
  copierSigns.clear(props.id);
  accepted.value = false;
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
  if (!asking.value || reason.value || (props.live && !accepted.value)) return;
  asking.value = false;
  void copierSigns.run(props.id, props.label, props.done, props.sign, props.reported);
}
// Also for a page opened again while the signature is on its way.
watch(busy, (on, was) => {
  emit("busy", on);
  const ended = request.value?.note;
  if (was && ended) emit("settled", ended.ok);
}, { immediate: true });
watch([() => request.value?.note, () => props.reported], () => copierSigns.report(props.id, props.reported), { immediate: true });
// A new message takes the focus its button had, never another control's.
watch([busy, note], async () => {
  await nextTick();
  if (document.activeElement === document.body) noteEl.value?.focus();
});

watch([() => props.subject, reason], () => {
  if (!asking.value) return;
  asking.value = false;
  copierSigns.clear(props.id, { ok: false, text: "This changed while you were reviewing it. Nothing was signed; review it again." });
});
</script>

<template>
  <div v-if="!finished || busy || note" class="cg">
    <section v-if="asking" class="cg-ask" :class="{ live }" role="group" :aria-label="title" @keydown.esc="cancel">
      <div class="td-title cg-wrap"><h3>{{ title }}</h3><span v-if="live" class="badge dng">Real money</span></div>
      <ul class="t-sm"><slot></slot></ul>
      <label v-if="live" class="cg-accept t-sm"><input v-model="accepted" type="checkbox" /><span>I understand that this can trade with <strong>real money</strong>.</span></label>
      <div class="cg-wrap td-title">
        <button ref="cancelBtn" type="button" class="btn btn-secondary" @click="cancel">Cancel</button>
        <button type="button" class="btn" :class="live ? 'btn-danger' : 'btn-primary'" :disabled="live && !accepted" @click="confirm">{{ live ? "Sign for real money" : "Sign with Touch ID" }}</button>
      </div>
      <p class="td-note">Check the Touch ID prompt: it names the account and what you sign.</p>
    </section>
    <template v-else-if="!finished && !busy">
      <p v-if="reason" class="t-sm" role="status">{{ reason }}</p>
      <div><button ref="openBtn" type="button" class="btn" :class="live ? 'btn-danger' : 'btn-primary'" :disabled="!!reason" @click="ask">{{ label }}…</button></div>
    </template>
    <p v-if="busy" ref="noteEl" tabindex="-1" class="td-banner t-sm" role="status"><span class="spinner" aria-hidden="true"></span> {{ request?.label }}: waiting for Touch ID and Core. Nothing is confirmed yet.</p>
    <p v-else-if="note" ref="noteEl" tabindex="-1" class="td-banner t-sm" :class="{ warn: !note.ok }" :role="note.ok ? 'status' : 'alert'">{{ note.text }}</p>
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
