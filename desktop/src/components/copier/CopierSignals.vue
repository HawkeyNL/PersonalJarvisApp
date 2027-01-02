<script setup lang="ts">
import { computed, ref } from "vue";
import { ENV_TEXT, dispatchText, isoTime, outcomeText, reasonText, signalState, timeText, wasTraded, type CopierChannel, type Signal } from "../../copier";

// What the template read in each message and what happened with it. Core keeps
// no message text, so this shows its reading, never the message itself.
const props = defineProps<{ signals: Signal[]; channels: CopierChannel[]; now: number; hideChannel?: boolean }>();
const FILTERS = ["All", "Traded", "Not traded"] as const;
const filter = ref<(typeof FILTERS)[number]>("All");
const shown = computed(() => props.signals.filter((s) => filter.value === "All" || wasTraded(s) === (filter.value === "Traded")));
/** A short list first; the rest is one press away. */
const SHORT = 10;
const all = ref(false);
const rows = computed(() => (all.value ? shown.value : shown.value.slice(0, SHORT)));
const channelName = (id: string) => props.channels.find((c) => c.id === id)?.name ?? `Channel ${id}`;
</script>

<template>
  <div class="cs">
    <div class="seg cs-seg" role="group" aria-label="Filter messages">
      <button v-for="f in FILTERS" :key="f" type="button" :aria-pressed="filter === f" @click="filter = f">{{ f }}</button>
    </div>
    <p v-if="!shown.length" class="empty t-sm" role="status">{{ signals.length ? "No messages match this filter." : "No messages from your trusted authors yet." }}</p>
    <ul v-else>
      <li v-for="s in rows" :key="s.message_id">
        <div class="cs-text">
          <span class="cs-main">{{ outcomeText(s.outcome) }}</span>
          <span class="t-xs t-2">
            <time :datetime="isoTime(s.posted_at_ms)">{{ timeText(s.posted_at_ms, now) }}</time><template v-if="!hideChannel"> · {{ channelName(s.channel_id) }}</template><template v-if="s.edited_at_ms !== null"> · edited</template>
          </span>
          <span v-if="s.reason !== null && !s.dispatches.some((d) => d.reason === s.reason)" class="t-xs">{{ reasonText(s.reason) }}.</span>
          <span v-for="d in s.dispatches" :key="d.environment" class="t-xs">
            <strong>{{ ENV_TEXT[d.environment].name }}</strong> {{ dispatchText(d, s.posted_at_ms) }}.
          </span>
        </div>
        <span class="badge" :class="signalState(s).tone"><span class="dot" aria-hidden="true"></span>{{ signalState(s).label }}</span>
      </li>
    </ul>
    <button v-if="shown.length > SHORT" type="button" class="btn btn-ghost btn-sm cs-seg" :aria-expanded="all" @click="all = !all">{{ all ? "Show fewer" : `Show all ${shown.length}` }}</button>
  </div>
</template>

<style scoped>
.cs { display: flex; flex-direction: column; gap: 4px; min-width: 0; padding: 0 20px 8px; }
.cs-seg { align-self: flex-start; }
ul { margin: 0; padding: 0; list-style: none; }
li { display: flex; gap: 12px; align-items: flex-start; justify-content: space-between; padding: 12px 0; border-bottom: 1px solid var(--separator); }
li:last-child { border-bottom: 0; }
.cs-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; overflow-wrap: anywhere; }
.cs-main { font-size: 14px; }
.cs-text strong { font-weight: 600; }
</style>
