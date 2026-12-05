<script setup lang="ts">
import { nextTick, ref, watch } from "vue";
import NavIcon from "../components/NavIcon.vue";
import PageShell from "../components/PageShell.vue";
import { relativeTime } from "../hubModel";
import { formatDateTime } from "../timeFormat";
import { locked } from "../lock";
import {
  DELETED, DELETE_CONFIRM, EMPTY_TEXT, LIMITS, NO_API_DETAIL, NO_API_TITLE, OFF_DETAIL, OFF_TITLE, PRIVATE_NOTE, SAVED, appendFacts, authorText,
  deleteFailureText, editFailure, factEdit, factsCapped, failureOf, failureText, isPrivate, readFactPage, type Failure, type Fact, type FactPage,
} from "../memory";
import { memoryApi, useMemoryRefetch } from "../memoryApi";

// Memory: the facts Jarvis keeps about the owner, newest-changed first, with
// "Load older" paging. The owner edits a fact's text and sensitivity or
// deletes it. Fact text is shown as plain text, never as markup or links.
const state = ref<{ kind: "loading" } | { kind: "failed"; failure: Failure } | { kind: "ok"; data: FactPage }>({ kind: "loading" });
const older = ref<{ loading: boolean; failure: Failure | null }>({ loading: false, failure: null });
const now = ref(Date.now());
const notice = ref("");
let seq = 0; // bumped by every reload; only the newest answer lands

/** Start again from the first page. */
async function load(): Promise<void> {
  if (locked.value) return; // unlocking reads again
  const id = ++seq;
  older.value = { loading: false, failure: null };
  let next: typeof state.value;
  try {
    const data = readFactPage(await memoryApi.list());
    next = data ? { kind: "ok", data } : { kind: "failed", failure: "failed" };
  } catch (error) {
    next = { kind: "failed", failure: failureOf(error) };
  }
  // Only the newest read lands, and none behind the app lock.
  if (id !== seq || locked.value) return;
  state.value = next;
  now.value = Date.now();
}
void load();
useMemoryRefetch(() => void load());

async function loadOlder(): Promise<void> {
  if (locked.value) return;
  const before = state.value.kind === "ok" ? state.value.data.next : null;
  if (!before || older.value.loading) return;
  const id = seq;
  older.value = { loading: true, failure: null };
  let page: FactPage | null = null;
  let failure: Failure | null = null;
  try {
    page = readFactPage(await memoryApi.list(before));
    if (!page) failure = "failed";
  } catch (error) {
    failure = failureOf(error);
  }
  if (id !== seq || locked.value) return;
  older.value = { loading: false, failure };
  if (page && state.value.kind === "ok") state.value = { kind: "ok", data: appendFacts(state.value.data, before, page) };
}

// ---- edit: one fact at a time, against the revision it was opened on --------
const editing = ref<{ id: string; revision: number; text: string; sensitivity: number } | null>(null);
const editError = ref("");
const busy = ref(false);
const confirming = ref<string | null>(null);

async function startEdit(fact: Fact): Promise<void> {
  editing.value = { id: fact.id, revision: fact.revision, text: fact.text, sensitivity: fact.sensitivity };
  editError.value = "";
  confirming.value = null;
  notice.value = "";
  await nextTick();
  document.getElementById(`mm-text-${fact.id}`)?.focus();
}

async function save(): Promise<void> {
  if (locked.value) return;
  const draft = editing.value;
  if (!draft || busy.value) return;
  const edit = factEdit(draft.text, draft.sensitivity);
  if (!edit.ok) {
    editError.value = edit.message;
    return;
  }
  busy.value = true;
  editError.value = "";
  let reload = true;
  try {
    await memoryApi.update(draft.id, draft.revision, edit.body);
    if (locked.value) return;
    editing.value = null;
    notice.value = SAVED;
  } catch (error) {
    if (locked.value) return;
    const failure = editFailure(error);
    reload = failure.reload;
    if (failure.reload) {
      editing.value = null;
      notice.value = failure.message;
    } else editError.value = failure.message;
  } finally {
    busy.value = false;
    if (reload) await load();
  }
}

async function remove(fact: Fact): Promise<void> {
  if (locked.value) return;
  if (busy.value) return;
  busy.value = true;
  notice.value = "";
  try {
    await memoryApi.remove(fact.id);
    if (locked.value) return;
    notice.value = DELETED;
  } catch (error) {
    if (locked.value) return;
    notice.value = deleteFailureText(error) ?? DELETED;
  } finally {
    busy.value = false;
    confirming.value = null;
    await load();
  }
}

// Locking drops the facts and any draft (fail closed); unlocking reads again.
watch(locked, (isLocked) => {
  seq++;
  if (isLocked) {
    state.value = { kind: "loading" };
    older.value = { loading: false, failure: null };
    editing.value = null;
    confirming.value = null;
    notice.value = "";
    editError.value = "";
  } else void load();
});

const updatedText = (f: Fact) => `Updated ${relativeTime(f.updated_at, now.value) || "at an unknown time"}`;
const when = (iso: string) => formatDateTime(new Date(iso));
const SENSITIVITIES = Array.from({ length: LIMITS.max }, (_, i) => i + 1);
</script>

<template>
  <PageShell title="Memory" subtitle="What Jarvis remembers about you">
    <div v-if="state.kind === 'loading'" class="card mm-col" role="status">
      <span class="mm-sr">Loading what Jarvis remembers…</span>
      <span class="skel" style="width: 40%; height: 16px" aria-hidden="true"></span>
      <span class="skel" style="width: 70%; height: 14px" aria-hidden="true"></span>
    </div>

    <section v-else-if="state.kind === 'failed' && (state.failure === 'off' || state.failure === 'no-api')" class="card empty" role="status">
      <span class="tile acc" aria-hidden="true"><NavIcon name="memory" /></span>
      <h2>{{ state.failure === "off" ? OFF_TITLE : NO_API_TITLE }}</h2>
      <p class="t-sm mm-detail">{{ state.failure === "off" ? OFF_DETAIL : NO_API_DETAIL }}</p>
      <div><button type="button" class="btn btn-secondary btn-sm" @click="load">Try again</button></div>
    </section>

    <div v-else-if="state.kind === 'failed'" class="card mm-col" role="alert">
      <div class="mm-title"><span class="tile neg" aria-hidden="true"><NavIcon name="alert" /></span><h2>Could not load what Jarvis remembers</h2></div>
      <p class="t-sm t-2 mm-detail">{{ failureText(state.failure) }}</p>
      <div><button type="button" class="btn btn-secondary btn-sm" @click="load">Try again</button></div>
    </div>

    <template v-else>
      <p v-if="notice" class="mm-banner t-sm" role="status">{{ notice }}</p>
      <section v-if="!state.data.rows.length" class="card empty">
        <span class="tile acc" aria-hidden="true"><NavIcon name="memory" /></span>
        <p class="t-sm mm-detail">{{ EMPTY_TEXT }}</p>
      </section>
      <template v-else>
        <p class="t-sm t-2 mm-detail">{{ PRIVATE_NOTE }}</p>
        <ul class="mm-list" aria-label="Saved facts">
          <li v-for="f in state.data.rows" :key="f.id" class="card mm-col">
            <form v-if="editing?.id === f.id" class="mm-col" novalidate @submit.prevent="save" @keydown.esc="editing = null">
              <label class="field"><span class="label">Fact</span>
                <input
                  :id="`mm-text-${f.id}`" v-model="editing.text" class="input" type="text" autocomplete="off"
                  :maxlength="LIMITS.text * 2" :aria-invalid="!!editError"
                />
              </label>
              <label class="field mm-sens"><span class="label">Sensitivity</span>
                <select v-model.number="editing.sensitivity" class="input">
                  <option v-for="n in SENSITIVITIES" :key="n" :value="n">{{ n }}{{ n === 1 ? " (not sensitive)" : n === 10 ? " (very sensitive)" : "" }}</option>
                </select>
                <span class="help">9 or 10 makes the fact private.</span>
              </label>
              <p v-if="editError" class="err" role="alert">{{ editError }}</p>
              <div class="mm-actions">
                <button type="submit" class="btn btn-primary btn-sm" :disabled="busy" :aria-busy="busy">Save</button>
                <button type="button" class="btn btn-secondary btn-sm" :disabled="busy" @click="editing = null">Cancel</button>
              </div>
            </form>
            <template v-else>
              <p class="mm-text">{{ f.text }}</p>
              <div class="mm-meta t-xs t-2">
                <span v-if="isPrivate(f)" class="badge dng">Private</span>
                <span>Sensitivity {{ f.sensitivity }}/10</span>
                <span>{{ authorText(f) }}</span>
                <span :title="when(f.updated_at)">{{ updatedText(f) }}</span>
              </div>
              <div class="mm-actions" @keydown.esc="confirming = null">
                <template v-if="confirming === f.id">
                  <span class="t-sm" role="alert">{{ DELETE_CONFIRM }}</span>
                  <button type="button" class="btn btn-danger-quiet btn-sm" :disabled="busy" :aria-busy="busy" @click="remove(f)">Delete</button>
                  <button type="button" class="btn btn-secondary btn-sm" :disabled="busy" @click="confirming = null">Cancel</button>
                </template>
                <template v-else>
                  <button type="button" class="btn btn-ghost btn-sm" :disabled="busy" @click="startEdit(f)">Edit</button>
                  <button type="button" class="btn btn-ghost btn-sm" :disabled="busy" @click="confirming = f.id; editing = null">Delete</button>
                </template>
              </div>
            </template>
          </li>
        </ul>
        <p v-if="older.failure" class="t-sm t-2" role="status">Could not load older facts. {{ failureText(older.failure) }}</p>
        <p v-if="factsCapped(state.data)" class="t-xs t-2">Showing the newest 500 facts.</p>
        <div v-else-if="state.data.next">
          <button type="button" class="btn btn-secondary btn-sm" :disabled="older.loading" :aria-busy="older.loading" @click="loadOlder">
            {{ older.loading ? "Loading…" : "Load older" }}
          </button>
        </div>
      </template>
    </template>
  </PageShell>
</template>

<style scoped>
p, h2 { margin: 0; }
.empty h2 { font-size: 15px; line-height: 1.4; color: var(--text-primary); }
.mm-sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.mm-col { display: flex; flex-direction: column; gap: 12px; min-width: 0; }
.mm-title { display: flex; align-items: center; gap: 10px; }
.mm-detail { max-width: 64ch; line-height: 1.55; overflow-wrap: anywhere; }
.mm-banner { padding: 12px 16px; border-radius: var(--r-lg); background: var(--accent-subtle); color: var(--text-primary); }
.mm-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 12px; }
.mm-text { font-size: 14px; line-height: 1.5; color: var(--text-primary); overflow-wrap: anywhere; white-space: pre-wrap; }
.mm-meta { display: flex; align-items: center; gap: 6px 14px; flex-wrap: wrap; }
.mm-sens { max-width: 240px; }
.mm-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; justify-content: flex-end; }
</style>
