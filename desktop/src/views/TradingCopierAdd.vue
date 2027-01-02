<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from "vue";
import { useRouter } from "vue-router";
import PageShell from "../components/PageShell.vue";
import DevDataToggle from "../components/trading/DevDataToggle.vue";
import "../components/trading/trading.css";
import { UNAVAILABLE_TEXT, copierFailureText, timeText } from "../copier";
import { DRAFT_UNKNOWN, HISTORY_DAYS, authorsOf, draftError, exampleConfig, readGuildChannels, readGuilds, readHistory, readNewVersion, setupError, type History, type HistoryDays, type Named } from "../copierSetup";
import { copierApi, useCopierRead } from "../copierApi";
import { COPIER_DATA_SETS, devDataSet } from "../tradingApi";

// Server, channel, days, authors, then a first draft. Nothing here trades: the
// draft opens on the channel's own page, where it is tested and approved.
const router = useRouter();
const guilds = useCopierRead({ live: copierApi.guilds, fixture: (f, set) => f.guildsFixture(set), read: readGuilds });
const find = ref("");
const shownGuilds = computed(() => {
  const list = guilds.state.value.kind === "ok" ? guilds.state.value.data : [];
  const q = find.value.trim().toLowerCase();
  return q ? list.filter((g) => g.name.toLowerCase().includes(q)) : list;
});

const guild = ref("");
const channel = ref("");
const days = ref<HistoryDays>(30);
const authors = ref<string[]>([]);
const channels = ref<Named[] | null>(null);
const history = ref<History | null>(null);
const busy = ref<"" | "channels" | "history" | "draft">("");
const error = ref<{ at: "channels" | "history" | "draft"; text: string } | null>(null);
const found = computed(() => (history.value ? authorsOf(history.value.messages) : []));

/** Busiest first, so the rest of a busy channel is a press away. */
const AUTHOR_PAGE = 50;
const authorLimit = ref(AUTHOR_PAGE);

/** Bumped by every new choice, so an answer to an older one is dropped. */
let turn = 0;
onUnmounted(() => turn++);

async function run<T>(at: "channels" | "history" | "draft", ask: () => Promise<unknown>, read: (x: unknown) => T | null, done: (value: T) => void, missing?: string): Promise<void> {
  const mine = ++turn;
  busy.value = at;
  error.value = null;
  let failed = "";
  let value: T | null = null;
  try {
    value = read(await ask());
    if (value === null) failed = at === "draft" ? DRAFT_UNKNOWN : copierFailureText("failed");
  } catch (e) {
    failed = at === "draft" ? draftError(e, missing) : setupError(e);
  }
  if (mine !== turn) return;
  busy.value = "";
  if (value === null) error.value = { at, text: failed };
  else done(value);
}

function loadChannels(): void {
  if (guild.value) void run("channels", () => copierApi.guildChannels(guild.value), readGuildChannels, (list) => (channels.value = list));
}
watch(guild, () => {
  channel.value = "";
  channels.value = null;
  loadChannels();
});
watch([channel, days], () => {
  if (busy.value === "history" || busy.value === "draft") {
    turn++;
    busy.value = "";
  }
  if (error.value?.at !== "channels") error.value = null;
  history.value = null;
  authors.value = [];
  authorLimit.value = AUTHOR_PAGE;
});
watch(devDataSet, () => {
  turn++;
  busy.value = "";
  guild.value = "";
  error.value = null;
});

function readMessages(): void {
  if (!busy.value && channel.value) void run("history", () => copierApi.history(channel.value, days.value), readHistory, (h) => (history.value = h));
}
function draft(ask: () => Promise<unknown>, missing?: string): void {
  if (busy.value || !authors.value.length) return;
  const target = channel.value;
  void run("draft", ask, readNewVersion, () => void router.push(`/trading/copier/${target}`), missing);
}
const propose = () => draft(() => copierApi.propose(channel.value, guild.value, days.value, [...authors.value]), "Proposals are not available yet on this Home Node. Start from an example instead.");
const startFromExample = () => draft(() => copierApi.saveVersion(channel.value, guild.value, exampleConfig([...authors.value])));
const now = Date.now();
const oldest = computed(() => {
  const times = history.value?.messages.map((m) => m.created_at_ms) ?? [];
  return times.length ? times.reduce((a, b) => Math.min(a, b)) : null;
});
</script>

<template>
  <PageShell class="td-page" title="Add a channel" subtitle="Choose what Jarvis reads and whose messages count. This trades nothing yet.">
    <template #crumb><p class="td-crumb"><RouterLink to="/trading">Trading</RouterLink> / <RouterLink to="/trading/copier">Copy trading</RouterLink></p></template>

    <div class="td-banner warn" role="note">
      <p class="t-sm"><strong>Reading uses your own Discord account.</strong> Discord does not allow automated use of personal accounts and may suspend or delete yours. Jarvis only reads; it never posts, reacts or joins.</p>
    </div>

    <div v-if="guilds.state.value.kind === 'failed'" class="card td-col" role="alert">
      <h2>{{ guilds.state.value.failure === "no-api" ? "Copy trading is not available" : "Could not load your servers" }}</h2>
      <p class="t-sm t-2">{{ guilds.state.value.failure === "no-api" ? UNAVAILABLE_TEXT : copierFailureText(guilds.state.value.failure) }}</p>
      <div><button type="button" class="btn btn-secondary btn-sm" @click="guilds.reload">Try again</button></div>
    </div>
    <template v-else>
      <div class="td-grid">
        <fieldset class="card ta-set">
          <legend class="sr-only">Server</legend>
          <h2 aria-hidden="true">1. Server</h2>
          <p v-if="guilds.state.value.kind === 'loading'" class="t-sm t-2" role="status">Loading your servers…</p>
          <p v-else-if="!guilds.state.value.data.length" class="t-sm t-2">Your Discord account is in no servers.</p>
          <template v-else>
            <label class="field"><span class="label">Find a server</span><input v-model="find" class="input" type="search" autocomplete="off" /></label>
            <p v-if="!shownGuilds.length" class="t-sm t-2" role="status">No server matches this name.</p>
            <div class="ta-options">
              <label v-for="g in shownGuilds" :key="g.id" class="ta-option"><input v-model="guild" type="radio" name="guild" :value="g.id" /><span>{{ g.name }}</span></label>
            </div>
          </template>
        </fieldset>

        <fieldset class="card ta-set">
          <legend class="sr-only">Channel</legend>
          <h2 aria-hidden="true">2. Channel</h2>
          <p v-if="!guild" class="t-sm t-2">Choose a server first.</p>
          <p v-else-if="busy === 'channels'" class="t-sm t-2" role="status">Loading channels…</p>
          <div v-else-if="error?.at === 'channels'" class="ta-set" role="alert">
            <p class="err">{{ error.text }}</p>
            <div><button type="button" class="btn btn-secondary btn-sm" @click="loadChannels">Try again</button></div>
          </div>
          <p v-else-if="channels && !channels.length" class="t-sm t-2">There is no channel here that you can read.</p>
          <div v-else class="ta-options">
            <label v-for="c in channels ?? []" :key="c.id" class="ta-option"><input v-model="channel" type="radio" name="channel" :value="c.id" /><span>#{{ c.name }}</span></label>
          </div>
        </fieldset>

        <section class="card ta-set" aria-labelledby="ta-history">
          <h2 id="ta-history">3. Messages</h2>
          <p class="t-sm t-2">Jarvis reads recent messages once, so you can see who posts and what the signals look like.</p>
          <div class="seg ta-seg" role="group" aria-label="Days of history">
            <button v-for="d in HISTORY_DAYS" :key="d" type="button" :aria-pressed="days === d" @click="days = d">{{ d }} days</button>
          </div>
          <div>
            <button type="button" class="btn btn-secondary" :disabled="!channel" :aria-busy="busy === 'history'" @click="readMessages">
              <span v-if="busy === 'history'" class="spinner" aria-hidden="true"></span>{{ busy === "history" ? "Reading…" : "Read messages" }}
            </button>
          </div>
          <p v-if="error?.at === 'history'" class="err" role="alert">{{ error.text }}</p>
          <p v-if="history" class="t-sm" role="status">{{ history.messages.length }} messages<template v-if="oldest !== null"> since {{ timeText(oldest, now) }}</template>.<template v-if="!history.complete"> Not every message in this period could be read.</template></p>
        </section>
      </div>

      <section v-if="history" class="card td-col" aria-labelledby="ta-authors">
        <h2 id="ta-authors">4. Whose messages count</h2>
        <p v-if="!found.length" class="t-sm t-2">Nobody posted in this period. Choose more days or another channel.</p>
        <template v-else>
          <p class="t-sm t-2">Only messages from the people you choose can ever lead to a trade. Their text is shown as plain text.</p>
          <div class="ta-options">
            <label v-for="a in found.slice(0, authorLimit)" :key="a.id" class="ta-option">
              <input v-model="authors" type="checkbox" :value="a.id" />
              <span class="ta-author">
                <span><strong>{{ a.label }}</strong> <span class="t-sm t-2">{{ a.count }} {{ a.count === 1 ? "message" : "messages" }}</span></span>
                <span class="t-xs t-2 mono">ID {{ a.id }}</span>
                <span v-if="a.sample" class="t-sm t-2 ta-sample">{{ a.sample }}</span>
              </span>
            </label>
          </div>
          <div v-if="found.length > authorLimit"><button type="button" class="btn btn-ghost btn-sm" @click="authorLimit += AUTHOR_PAGE">Show {{ Math.min(AUTHOR_PAGE, found.length - authorLimit) }} more of {{ found.length }}</button></div>
          <div class="ta-actions">
            <button type="button" class="btn btn-primary" :disabled="!authors.length || busy === 'draft'" @click="propose">Let Jarvis propose a template</button>
            <button type="button" class="btn btn-secondary" :disabled="!authors.length || busy === 'draft'" @click="startFromExample">Start from an example</button>
            <span v-if="busy === 'draft'" class="t-sm t-2" role="status">Making a draft. This can take a minute…</span>
            <span v-else-if="!authors.length" class="t-sm t-2">Choose at least one person.</span>
          </div>
          <p v-if="error?.at === 'draft'" class="err" role="alert">{{ error.text }}</p>
          <p class="td-note">A proposal sends the chosen people's messages to the AI model once and uses your monthly AI budget. After you approve a template, live messages are read by its fixed rules, without AI.</p>
        </template>
      </section>
    </template>
    <DevDataToggle :sets="COPIER_DATA_SETS" />
  </PageShell>
</template>

<style scoped>
.ta-set { display: flex; flex-direction: column; gap: 12px; min-width: 0; margin: 0; }
.ta-seg { align-self: flex-start; }
.ta-options { display: flex; flex-direction: column; gap: 2px; max-height: 340px; overflow-y: auto; padding: 3px; margin: -3px; }
.ta-option { display: flex; align-items: flex-start; gap: 10px; padding: 9px 10px; border-radius: var(--r-md); cursor: pointer; overflow-wrap: anywhere; }
.ta-option:has(:checked) { background: var(--bg-selected); }
.ta-option input { flex: none; min-width: 0; width: 18px; height: 18px; margin: 2px 0 0; accent-color: var(--accent-solid); }
.ta-option > span { min-width: 0; }
.ta-author { display: flex; flex-direction: column; gap: 2px; }
.ta-sample { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 3; overflow: hidden; white-space: pre-wrap; }
.ta-actions { display: flex; flex-wrap: wrap; gap: 8px 12px; align-items: center; }
@media (hover: hover) and (pointer: fine) {
  .ta-option:not(:has(:checked)):hover { background: var(--bg-hover); }
}
</style>
