<script setup lang="ts">
import { computed, onUnmounted, ref, shallowRef, useId, watch } from "vue";
import CopierSign from "./CopierSign.vue";
import InfoTip from "../InfoTip.vue";
import { RULES } from "../../copierRules";
import { ENVIRONMENTS, ENV_TEXT, LIVE_LATER, approvalWaitsText, copierFailureText, isoTime, outcomeText, sendsNothing, timeText, type CopierStatus } from "../../copier";
import {
  DRAFT_UNKNOWN, HISTORY_DAYS, REPLAY_FILTERS, buildConfig, contractIssue, draftError, editorState, printConfig, instrumentsOf, openVersion, parseTemplate, prettyJson, readNewVersion, readReplay, readSymbols, replayKind, setupError, showHidden, templateWarnings,
  unmappedIn, type ChannelDetail, type Config, type HistoryDays, type Replay, type ReplayFilter, type Version,
} from "../../copierSetup";
import { copierApi, copierSigns, useCopierRead } from "../../copierApi";
import { devDataSet } from "../../tradingApi";

// One channel's template versions: edit, map names to contracts, compare with
// the active version and test on past messages. Saving makes a new draft;
// a draft trades nothing.
const props = defineProps<{ detail: ChannelDetail; status: CopierStatus | null; now: number }>();
const emit = defineEmits<{ saved: [] }>();
const uid = useId();

const sim = useCopierRead({ live: () => copierApi.symbols("simulation"), fixture: (f, set) => f.symbolsFixture(set, "simulation"), read: readSymbols });
const live = useCopierRead({ live: () => copierApi.symbols("production"), fixture: (f, set) => f.symbolsFixture(set, "production"), read: readSymbols });
const listed = computed(() => ({
  simulation: sim.state.value.kind === "ok" ? sim.state.value.data : null,
  production: live.state.value.kind === "ok" ? live.state.value.data : null,
}));

// ---- which version, and the edits on top of it ---------------------------------
const selected = ref<number | null>(null);
const opened = shallowRef<Version | null>(null);
const version = computed(() => openVersion(props.detail.versions, selected.value, opened.value));
watch(version, (v) => { if (v) opened.value = v; }, { flush: "sync" });
const choices = computed(() => (version.value && !props.detail.versions.some((v) => v.version === version.value?.version) ? [...props.detail.versions, version.value] : props.detail.versions));
const text = ref("");
const symbols = ref<Config["symbols"]>({ simulation: {}, production: {} });

function reset(): void {
  const c = version.value?.config;
  text.value = c ? prettyJson(c.template) : "";
  symbols.value = { simulation: { ...c?.symbols.simulation }, production: { ...c?.symbols.production } };
}
const parsed = computed(() => parseTemplate(text.value));
const config = computed(() => (parsed.value.template ? buildConfig(parsed.value.template, symbols.value) : null));
const instruments = computed(() => instrumentsOf(parsed.value.template));
const warnings = computed(() => templateWarnings(parsed.value.template));
const malformed = computed(() => ENVIRONMENTS.some((env) => instruments.value.some((i) => contractIssue(symbols.value[env][i.name] ?? "", null))));
const shown = computed(() => (config.value ? printConfig(config.value) : null));
/** The last draft Core saved and exactly what was sent for it. */
const saved = ref<{ version: number; content: string } | null>(null);
const editor = computed(() => editorState(shown.value, version.value, saved.value));
const isSaved = computed(() => editor.value.isSaved);
const differs = computed(() => editor.value.differs);
const dirty = computed(() => editor.value.dirty);
defineExpose({ dirty });

// Newest first. A reload never throws away edits, and opens a saved draft
// only while the editor still holds what was saved.
watch(() => props.detail.versions, (list) => {
  if (isSaved.value) {
    if (list.some((v) => v.version === saved.value?.version)) selected.value = saved.value?.version ?? null;
    return;
  }
  if (version.value) return; // what Core holds of a version never changes
  selected.value = list[0]?.version ?? null;
  reset();
}, { immediate: true });
watch(selected, reset);

// ---- save, test ------------------------------------------------------------------
const busy = ref<"" | "save" | "test">("");
const error = ref<{ at: "save" | "test"; text: string } | null>(null);
const days = ref<HistoryDays>(30);
const replay = ref<Replay | null>(null);
let turn = 0;
onUnmounted(() => turn++);

// A result only stands for exactly what was tested.
watch([text, symbols, days, devDataSet], () => {
  if (busy.value === "test") {
    turn++;
    busy.value = "";
  }
  replay.value = null;
  error.value = null;
}, { deep: true });

async function save(): Promise<void> {
  if (busy.value || !config.value || malformed.value) return;
  const mine = ++turn;
  busy.value = "save";
  error.value = null;
  saved.value = null;
  // The editor is read-only until Core answers, so this is what it holds then.
  const content = printConfig(config.value);
  let failed = "";
  let made: number | null = null;
  try {
    made = readNewVersion(await copierApi.saveVersion(props.detail.channel.id, props.detail.channel.guild_id, config.value));
    if (made === null) failed = DRAFT_UNKNOWN;
  } catch (e) {
    failed = draftError(e);
  }
  if (mine !== turn) return;
  busy.value = "";
  if (made === null) {
    error.value = { at: "save", text: failed };
    return;
  }
  saved.value = { version: made, content };
  emit("saved");
}

const filter = ref<ReplayFilter>("All");
const PAGE = 50;
const limit = ref(PAGE);
watch([filter, replay], () => (limit.value = PAGE));
async function test(): Promise<void> {
  if (busy.value || !config.value || malformed.value) return;
  const mine = ++turn;
  busy.value = "test";
  error.value = null;
  replay.value = null;
  let failed = "";
  let result: Replay | null = null;
  try {
    result = readReplay(await copierApi.preview(props.detail.channel.id, days.value, config.value));
    if (!result) failed = copierFailureText("failed");
  } catch (e) {
    failed = setupError(e);
  }
  if (mine !== turn) return;
  busy.value = "";
  replay.value = result;
  if (!result) error.value = { at: "test", text: failed };
}
const count = (f: ReplayFilter) => (replay.value?.rows ?? []).filter((r) => f === "All" || replayKind(r.outcome) === f).length;
const rows = computed(() => (replay.value?.rows ?? []).filter((r) => filter.value === "All" || replayKind(r.outcome) === filter.value));
const TONE: Record<ReplayFilter, string> = { All: "", Signals: "pos", "Follow-ups": "acc", Skipped: "" };
const missingIn = (instrument: string) => unmappedIn(instrument, config.value?.symbols ?? symbols.value).map((env) => ENV_TEXT[env].name.toLowerCase()).join(" and ");
const sourceText = (id: string) => replay.value?.rows.find((r) => r.message_id === id)?.content ?? null;

// ---- approve ---------------------------------------------------------------------
const signing = ref(false);
const approved = computed(() => version.value?.version === props.detail.channel.active_version && props.detail.channel.approval_valid);
const approveBlocked = computed(() => {
  if (differs.value || !config.value) return `${isSaved.value ? "Refresh to open the draft you saved" : "Save or discard your changes"} before you approve. A signature covers a saved version, not what is in the editor.`;
  return busy.value ? "Wait until the test is done." : approvalWaitsText(props.detail.channel, props.status, props.now);
});
/** Per account the instruments that have no contract there. */
const unmapped = computed(() => ENVIRONMENTS.map((env) => ({ env, names: instruments.value.filter((i) => unmappedIn(i.name, symbols.value).includes(env)).map((i) => i.name) })).filter((u) => u.names.length));
/** Part of what is reviewed, so a change closes the question. */
const notLive = computed(() => sendsNothing("production", props.status, props.now));
const realMoney = computed(() => Object.keys(version.value?.config.symbols.production ?? {}).length > 0);
/** Sends what is on the page; native code signs only when Core's bytes hold the same. */
const approve = async () => {
  if (!version.value || !config.value) throw "Nothing was signed.";
  await copierApi.approve(props.detail.channel.id, { version: version.value.version, activeVersion: props.detail.channel.active_version, config: config.value });
};
/** A new approval replaces a stop, also one that was never confirmed. */
function settled(ok: boolean): void {
  if (ok) copierSigns.clear(`stop ${props.detail.channel.id}`);
  emit("saved");
}
const versionLabel = (n: number, author: string) => `Version ${n}, by ${author === "jarvis" ? "Jarvis" : "you"}${n === props.detail.channel.active_version ? " (active)" : ""}`;
</script>

<template>
  <div class="ct">
    <p v-if="!detail.versions.length" class="card empty t-sm">No template yet. <RouterLink to="/trading/copier/add">Add this channel</RouterLink> again to make a first draft.</p>
    <template v-else-if="version">
      <section class="card td-col" :inert="signing" :aria-labelledby="`${uid}-v`">
        <div class="td-card-head">
          <h2 :id="`${uid}-v`">Template</h2>
          <span v-if="dirty" class="badge neg"><span class="dot" aria-hidden="true"></span>Unsaved changes</span>
        </div>
        <label class="field ct-version"><span class="label">Version</span>
          <select v-model="selected" class="input" :disabled="dirty || isSaved || busy === 'save'">
            <option v-for="v in choices" :key="v.version" :value="v.version">{{ versionLabel(v.version, v.author) }}</option>
          </select>
        </label>
        <p class="td-note">Made <time :datetime="isoTime(version.created_at_ms)">{{ timeText(version.created_at_ms, now) }}</time>.<template v-if="dirty"> Save or discard your changes to open another version.</template></p>

        <label class="field"><span class="label">Rules as JSON</span>
          <textarea v-model="text" class="input mono ct-json" :readonly="busy === 'save'" rows="18" spellcheck="false" autocomplete="off" :aria-invalid="!!parsed.error" :aria-describedby="`${uid}-json`"></textarea>
        </label>
        <p :id="`${uid}-json`" :class="parsed.error ? 'err' : 'td-note'" role="status">{{ parsed.error ?? "Core checks the patterns when you test or save." }}</p>
        <p class="td-note">A word such as "cancelled" cancels a waiting entry only when a follow-up pattern with the action "cancel" matches it. Test a message that has it.</p>
        <p v-for="w in warnings" :key="w" class="td-banner warn t-sm" role="alert">{{ w }}</p>

        <h3>Names and WEEX contracts</h3>
        <p v-if="!instruments.length" class="t-sm t-2">The template has no instruments yet.</p>
        <div v-else class="td-scroll" tabindex="0" role="region" aria-label="Names and contracts table">
          <table class="tbl ct-map">
            <thead><tr><th scope="col">In the channel</th><th v-for="env in ENVIRONMENTS" :key="env" scope="col">{{ ENV_TEXT[env].name }} <span class="badge" :class="ENV_TEXT[env].badge">{{ ENV_TEXT[env].money }}</span></th></tr></thead>
            <tbody>
              <tr v-for="i in instruments" :key="i.name">
                <td class="ct-name"><span class="mono">{{ i.name }}</span><span class="t-xs t-2">{{ showHidden(i.aliases.join(", ")) }}</span></td>
                <td v-for="env in ENVIRONMENTS" :key="env">
                  <input
                    v-model="symbols[env][i.name]" class="input mono" type="text" autocomplete="off" spellcheck="false" placeholder="Not traded" :readonly="busy === 'save'" :list="`${uid}-${env}`"
                    :aria-label="`${i.name} contract, ${ENV_TEXT[env].name}, ${ENV_TEXT[env].money}`" :aria-invalid="!!contractIssue(symbols[env][i.name] ?? '', listed[env])"
                  />
                  <span v-if="contractIssue(symbols[env][i.name] ?? '', listed[env])" class="err">{{ contractIssue(symbols[env][i.name] ?? "", listed[env]) }}</span>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <datalist v-for="env in ENVIRONMENTS" :id="`${uid}-${env}`" :key="env"><option v-for="s in listed[env] ?? []" :key="s" :value="s"></option></datalist>
        <p class="td-note">An instrument without a contract is skipped in that account.<template v-if="!listed.simulation || !listed.production"> The list of WEEX contracts is not complete right now, so names are not checked against it everywhere.</template></p>

        <div class="ct-actions">
          <button type="button" class="btn btn-primary" :disabled="!dirty || !config || malformed" :aria-busy="busy === 'save'" @click="save">
            <span v-if="busy === 'save'" class="spinner" aria-hidden="true"></span>{{ busy === "save" ? "Saving…" : "Save as a new draft" }}
          </button>
          <button v-if="dirty" type="button" class="btn btn-secondary" :disabled="busy === 'save'" @click="reset">Discard changes</button>
          <span v-if="saved && busy !== 'save'" class="t-sm" role="status">Saved as version {{ saved.version }}. It trades nothing until you approve it.{{ isSaved ? " It is not in the list yet; refresh to open it." : dirty ? " The changes you made after that are not saved." : "" }}</span>
        </div>
        <p v-if="error?.at === 'save'" class="err" role="alert">{{ error.text }}</p>
      </section>

      <section class="card td-col" :aria-labelledby="`${uid}-d`">
        <h2 :id="`${uid}-d`">Changes from the active version</h2>
        <p v-if="version.version === detail.channel.active_version" class="t-sm t-2">Version {{ version.version }} is the active version.</p>
        <p v-else-if="detail.channel.active_version === null" class="t-sm t-2">No version is active yet, so there is nothing to compare with.</p>
        <p v-else-if="version.diff === null" class="t-sm td-neg">Core sent no comparison with active version {{ detail.channel.active_version }}. Compare them yourself before you approve.</p>
        <p v-else-if="!version.diff.length" class="t-sm t-2">Nothing changed.</p>
        <div v-else class="td-scroll" tabindex="0" role="region" :aria-label="`Changes in version ${version.version}`">
          <table class="tbl" style="min-width: 560px">
            <thead><tr><th scope="col">Field</th><th scope="col">Active</th><th scope="col">Version {{ version.version }}</th></tr></thead>
            <tbody><tr v-for="d in version.diff" :key="d.field"><td class="mono t-sm ct-val">{{ d.field }}</td><td class="mono t-sm ct-val">{{ d.from }}</td><td class="mono t-sm ct-val">{{ d.to }}</td></tr></tbody>
          </table>
        </div>
        <p v-if="dirty" class="td-note">This compares the saved version. Your unsaved changes show here after you save them.</p>
      </section>

      <section class="card td-col" :aria-labelledby="`${uid}-t`">
        <div class="td-title"><h2 :id="`${uid}-t`">Test on past messages</h2><InfoTip about="which messages are follow-ups" :text="RULES.followups" /></div>
        <p class="t-sm t-2">See what these rules{{ dirty ? ", with your unsaved changes," : "" }} would have read in each message. It places no orders and does not check prices or limits. It reads Discord with your own account.</p>
        <div class="ct-actions">
          <div class="seg" role="group" aria-label="Days to test"><button v-for="d in HISTORY_DAYS" :key="d" type="button" :aria-pressed="days === d" @click="days = d">{{ d }} days</button></div>
          <button type="button" class="btn btn-secondary" :disabled="!config || malformed" :aria-busy="busy === 'test'" @click="test">
            <span v-if="busy === 'test'" class="spinner" aria-hidden="true"></span>{{ busy === "test" ? "Testing…" : "Test" }}
          </button>
        </div>
        <p v-if="error?.at === 'test'" class="err" role="alert">{{ error.text }}</p>
        <template v-if="replay">
          <p v-if="!replay.complete" class="td-banner warn t-sm" role="status">Not every message in this period could be read. A follow-up may belong to a signal that is missing here, so do not rely on the links below.</p>
          <div class="seg ct-filters" role="group" aria-label="Filter tested messages">
            <button v-for="f in REPLAY_FILTERS" :key="f" type="button" :aria-pressed="filter === f" @click="filter = f">{{ f }} ({{ count(f) }})</button>
          </div>
          <p v-if="!rows.length" class="empty t-sm" role="status">No messages here.</p>
          <ul v-else class="ct-rows">
            <li v-for="r in rows.slice(0, limit)" :key="r.message_id">
              <div class="ct-row-head">
                <span class="badge" :class="TONE[replayKind(r.outcome)]"><span class="dot" aria-hidden="true"></span>{{ r.outcome.kind === "entry" ? "Signal" : r.outcome.kind === "followup" ? "Follow-up" : "Skipped" }}</span>
                <span class="t-xs t-2">{{ r.author_name ?? `Author ${r.author_id}` }} · <time :datetime="isoTime(r.created_at_ms)">{{ timeText(r.created_at_ms, now) }}</time><template v-if="r.edited_at_ms !== null"> · edited <time :datetime="isoTime(r.edited_at_ms)">{{ timeText(r.edited_at_ms, now) }}</time></template><template v-if="r.has_attachments"> · has an attachment</template></span>
                <span v-if="r.forwarded" class="badge">Forwarded</span>
                <span v-if="r.outcome.kind === 'entry' && missingIn(r.outcome.intent.instrument)" class="badge neg"><span class="dot" aria-hidden="true"></span>No contract</span>
              </div>
              <p class="ct-message t-sm">{{ r.content || "(no text)" }}</p>
              <p class="t-sm"><strong>Read as:</strong> {{ outcomeText(r.outcome) }}.</p>
              <p v-if="r.outcome.kind === 'entry' && missingIn(r.outcome.intent.instrument)" class="t-sm td-neg">No contract in {{ missingIn(r.outcome.intent.instrument) }}, so it is skipped there.</p>
              <template v-if="r.outcome.kind === 'followup'">
                <p v-if="r.target_message_id === null" class="t-sm td-neg">It could not be linked to a signal, so it would do nothing.</p>
                <p v-else class="t-sm ct-target"><strong>{{ replay.complete ? "Applies to:" : "May apply to:" }}</strong> {{ sourceText(r.target_message_id) ?? `message ${r.target_message_id}, from before this period` }}</p>
              </template>
            </li>
          </ul>
          <button v-if="rows.length > limit" type="button" class="btn btn-ghost btn-sm ct-filters" @click="limit += PAGE">Show {{ Math.min(PAGE, rows.length - limit) }} more</button>
        </template>
      </section>

      <section class="card td-col" :aria-labelledby="`${uid}-a`">
        <h2 :id="`${uid}-a`">Approve version {{ version.version }}</h2>
        <p v-if="approved" class="t-sm t-2">You already approved this version.</p>
        <template v-else>
          <p class="t-sm">For channel <strong>{{ detail.channel.name }}</strong>, ID <span class="mono">{{ detail.channel.id }}</span>. One template serves both accounts; it trades only where you also signed limits.</p>
          <p v-for="u in unmapped" :key="u.env" class="t-sm td-neg ct-hash">No contract in {{ ENV_TEXT[u.env].name.toLowerCase() }}, so skipped there: {{ u.names.join(", ") }}.</p>
          <p class="t-sm t-2">You sign this hash: <code class="mono ct-hash">{{ version.config_sha256 }}</code></p>
        </template>
        <CopierSign
          :id="`template ${detail.channel.id}`" :label="`Approve version ${version.version}`" :title="`Approve version ${version.version}?`" :live="realMoney" :finished="approved" :agrees="approved" :reported="`${detail.channel.active_version} ${detail.channel.approval_valid}`" :blocked="approveBlocked"
          :subject="`${version.version} ${detail.channel.active_version} ${notLive} ${shown}`" :sign="approve" :done="`Version ${version.version} is approved and active.`" @busy="signing = $event" @settled="settled"
        >
          <li>Channel: {{ detail.channel.name }} (ID <span class="mono">{{ detail.channel.id }}</span>)</li>
          <li>{{ detail.channel.active_version === null ? "It becomes the active version." : `It replaces version ${detail.channel.active_version}.` }} Only messages posted after this can open a trade.</li>
          <li>{{ !realMoney ? "It has no contracts for live, so it cannot trade real money." : notLive ? `It has contracts for live. ${LIVE_LATER}` : "It has contracts for live: with signed live limits it trades real money." }}</li>
          <li>Trades that are open now stay open. Of the messages posted after this, only replies can still change them, in simulation only. A message without a reply, such as "SL to entry", no longer reaches them. Editing or deleting their own signal still counts, also in simulation only.</li>
        </CopierSign>
      </section>
    </template>
  </div>
</template>

<style scoped>
.ct { display: flex; flex-direction: column; gap: 16px; min-width: 0; }
.ct-version { max-width: 360px; }
.ct-json { font-family: var(--font-mono); font-size: 13px; white-space: pre; overflow: auto; min-height: 240px; }
.ct-map { min-width: 620px; }
.ct-map .badge { margin-left: 4px; }
.ct-name > span { display: block; overflow-wrap: anywhere; }
.ct-actions { display: flex; flex-wrap: wrap; gap: 8px 12px; align-items: center; }
.ct-filters { align-self: flex-start; max-width: 100%; overflow-x: auto; }
.ct-filters button { flex: none; }
.ct-val { max-width: 320px; overflow-wrap: anywhere; }
.ct-rows { margin: 0; padding: 0; list-style: none; }
.ct-rows li { display: flex; flex-direction: column; gap: 6px; padding: 14px 0; border-top: 1px solid var(--separator); overflow-wrap: anywhere; }
.ct-row-head { display: flex; flex-wrap: wrap; gap: 4px 10px; align-items: center; }
.ct-message { padding: 10px 12px; border-radius: var(--r-md); background: var(--bg-sunken); white-space: pre-wrap; }
.ct-target { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 3; overflow: hidden; }
.ct-hash { overflow-wrap: anywhere; }
</style>
