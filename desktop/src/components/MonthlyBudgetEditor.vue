<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { getJsonAuth } from "../api";
import { platformCapabilities } from "../platform";
import {
  MAX_MONTHLY_BUDGET_CENTS, budgetEditable, budgetIssue, budgetReason, budgetSourceLabel, centsInput, formatCents,
  parseEuroCents, type BudgetPolicy,
} from "../monthlyBudget";

// Owner monthly budget. The native command re-validates the amounts, shows
// them in the Touch ID prompt and signs Core's canonical payload; this view
// only collects the typed amounts. Hidden on a Core without signed budgets.
const props = defineProps<{ spentEur: number }>();
const emit = defineEmits<{ changed: [] }>();

const policy = ref<BudgetPolicy | null>(null);
const busy = ref(false);
const notice = ref("");
const editing = ref(false);
const hardText = ref("");
const softText = ref("");

const editable = computed(() => budgetEditable(policy.value));
const signer = computed(() => platformCapabilities.value.supportsBiometricSigning);
const max = computed(() => Math.min(policy.value?.budget_max_cents ?? MAX_MONTHLY_BUDGET_CENTS, MAX_MONTHLY_BUDGET_CENTS));
const hard = computed(() => parseEuroCents(hardText.value));
const soft = computed(() => parseEuroCents(softText.value));
const issue = computed(() => budgetIssue(hard.value, soft.value, max.value));
const stopsNow = computed(() => hard.value !== null && hard.value <= Math.round(props.spentEur * 100));
const reason = computed(() => budgetReason(policy.value?.budget_unavailable_reason));

async function refresh() {
  policy.value = await getJsonAuth<BudgetPolicy>("/v1/system/models");
}
async function reload() {
  try { await refresh(); } catch { policy.value = null; }
}
function open() {
  const budget = policy.value?.budget;
  hardText.value = budget ? centsInput(budget.monthly_hard_cents) : "";
  softText.value = budget ? centsInput(budget.monthly_soft_cents) : "";
  notice.value = "";
  editing.value = true;
}
async function apply() {
  const hash = policy.value?.budget_sha256;
  if (!hash || busy.value || issue.value || hard.value === null || soft.value === null) return;
  editing.value = false;
  busy.value = true;
  try {
    await invoke("set_monthly_budget", { hardCents: hard.value, softCents: soft.value, budgetSha256: hash });
    notice.value = "Budget verified and updated.";
  } catch (error) { notice.value = String(error); }
  finally {
    try { await refresh(); } catch { policy.value = null; notice.value += " Reloading the budget failed."; }
    busy.value = false;
    emit("changed");
  }
}
onMounted(reload);
</script>

<template>
  <div v-if="policy && policy.budget_mutation !== undefined" class="mb">
    <div class="mb-row t-sm">
      <span class="t-2">
        <template v-if="policy.budget">Soft {{ formatCents(policy.budget.monthly_soft_cents) }} · </template>{{ budgetSourceLabel(policy.budget_source) }}
      </span>
      <button v-if="editable && signer" type="button" class="btn btn-secondary btn-sm" :disabled="busy" @click="open">Change</button>
    </div>
    <p v-if="reason" class="warn t-sm" role="alert">{{ reason }}</p>
    <p v-if="!editable" class="t-2 t-sm">Budget changes are unavailable on this Core right now.</p>
    <p v-else-if="!signer" class="t-2 t-sm">Change the budget from your phone or the Home Node.</p>
    <p v-if="notice" class="t-sm" role="status">{{ notice }}</p>

    <div v-if="editing" class="model-confirm" role="dialog" aria-modal="true" aria-labelledby="mb-title" @keydown.esc="editing = false">
      <form @submit.prevent="apply">
        <h3 id="mb-title">Change monthly budget</h3>
        <p class="t-2">Applies to all devices. Paid APIs stop when spend reaches the hard budget; the soft budget only warns.</p>
        <label>Hard budget (€)
          <input v-model="hardText" inputmode="decimal" autocomplete="off" autofocus aria-describedby="mb-issue" />
        </label>
        <label>Soft budget (€)
          <input v-model="softText" inputmode="decimal" autocomplete="off" aria-describedby="mb-issue" />
        </label>
        <p class="t-2 t-sm">At most {{ formatCents(max) }}. €0 turns paid APIs off.</p>
        <p v-if="issue" id="mb-issue" class="err t-sm" role="alert">{{ issue }}</p>
        <p v-else-if="stopsNow" class="warn t-sm" role="alert">
          This month's spend ({{ formatCents(Math.round(spentEur * 100)) }}) already reaches this budget. Paid APIs stop immediately.
        </p>
        <div class="actions">
          <button type="button" class="btn btn-secondary" @click="editing = false">Cancel</button>
          <button type="submit" class="btn btn-primary" :disabled="!!issue">Apply budget</button>
        </div>
      </form>
    </div>
  </div>
</template>

<style scoped>
.mb { display: flex; flex-direction: column; gap: 6px; }
.mb p { margin: 0; overflow-wrap: anywhere; }
.mb-row { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 8px; }
.warn { color: var(--negative-text); }
.err { color: var(--danger-text); }
.model-confirm { position: fixed; inset: 0; z-index: 100; background: var(--bg-scrim); display: grid; place-items: center; padding: 20px; }
.model-confirm form { display: flex; flex-direction: column; gap: 12px; width: min(420px, 100%); background: var(--bg-raised); border: 1px solid var(--border); padding: 24px; border-radius: 12px; }
.model-confirm h3 { margin: 0; }
label { display: flex; flex-direction: column; gap: 4px; font-size: 13px; }
input { padding: 8px; font-variant-numeric: tabular-nums; }
.actions { display: flex; gap: 12px; justify-content: flex-end; flex-wrap: wrap; }
</style>
