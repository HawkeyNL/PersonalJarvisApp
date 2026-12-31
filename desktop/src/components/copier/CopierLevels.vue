<script setup lang="ts">
import { computed } from "vue";
import { isFilled, ladder, levelsText, type Trade } from "../../copier";

// Where the price is between the stop (left) and the last target (right). The
// line below says the same in numbers, so the bar itself is decoration.
const props = defineProps<{ trade: Trade }>();
const bar = computed(() => ladder(props.trade));
const fill = computed(() => {
  if (!bar.value || bar.value.now === null || !isFilled(props.trade)) return null;
  const { entry, now } = bar.value;
  return { left: `${Math.min(entry, now)}%`, width: `${Math.abs(now - entry)}%`, good: now >= entry };
});
</script>

<template>
  <div class="cl">
    <div v-if="bar" class="cl-bar" aria-hidden="true">
      <span class="cl-track"></span>
      <span v-if="fill" class="cl-fill" :class="{ good: fill.good }" :style="{ left: fill.left, width: fill.width }"></span>
      <span class="cl-tick stop" style="left: 0"></span>
      <span class="cl-tick" :style="{ left: `${bar.entry}%` }"></span>
      <span v-for="(t, i) in bar.targets" :key="i" class="cl-tick target" :style="{ left: `${t}%` }"></span>
      <span v-if="bar.now !== null" class="cl-now" :style="{ left: `${bar.now}%` }"></span>
    </div>
    <span class="t-xs t-2 num">{{ levelsText(trade) }}</span>
  </div>
</template>

<style scoped>
.cl { display: flex; flex-direction: column; gap: 4px; min-width: 0; overflow-wrap: anywhere; }
.cl-bar { position: relative; height: 18px; margin: 0 6px; }
.cl-track, .cl-fill { position: absolute; top: 7px; height: 4px; border-radius: 2px; }
.cl-track { left: 0; right: 0; background: var(--bg-sunken); box-shadow: inset 0 0 0 1px var(--separator); }
.cl-fill { background: var(--negative-solid); }
.cl-fill.good { background: var(--positive-solid); }
.cl-tick { position: absolute; top: 2px; width: 2px; height: 14px; margin-left: -1px; border-radius: 1px; background: var(--border-strong); }
.cl-tick.stop { background: var(--danger-solid); }
.cl-tick.target { background: var(--positive-solid); }
.cl-now { position: absolute; top: 3px; width: 12px; height: 12px; margin-left: -6px; border-radius: var(--r-pill); background: var(--chart-accent); border: 2px solid var(--bg-surface); }
</style>
