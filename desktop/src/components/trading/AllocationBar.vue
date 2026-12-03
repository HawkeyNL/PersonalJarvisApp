<script setup lang="ts">
import { OTHER_SLICE_TEXT, type AllocationSlice } from "../../trading";

// Allocation bar: one segment per slice, sized by its share. The bar is hidden
// from assistive tech; the list below names every value, so colour is never
// the only key. Positions get the accent at falling strength; crypto and the
// rest stay neutral. `header` false: the page shows its own heading, whose
// id is `id`.
withDefaults(defineProps<{ slices: AllocationSlice[]; id: string; header?: boolean }>(), { header: true });
const sliceClass = (s: AllocationSlice, i: number) => (s.kind === "position" ? `s${i}` : s.kind);
</script>

<template>
  <div class="alloc-wrap">
    <div v-if="header" class="td-card-head t-sm"><span :id="id">Allocation</span><span class="t-xs t-2">Calculation from position weights</span></div>
    <div class="alloc-bar" aria-hidden="true">
      <i v-for="(s, i) in slices" :key="s.label + i" class="sw" :class="sliceClass(s, i)" :style="{ flexGrow: s.pct }"></i>
    </div>
    <ul class="alloc-list t-xs" :aria-labelledby="id">
      <li v-for="(s, i) in slices" :key="s.label + i">
        <span class="alloc-key sw" :class="sliceClass(s, i)" aria-hidden="true"></span>
        <span class="alloc-name">{{ s.label }}<span v-if="s.kind === 'other'" class="t-2"> · {{ OTHER_SLICE_TEXT }}</span></span>
        <span class="mono t-2">{{ s.pct.toFixed(1) }}%</span>
      </li>
    </ul>
  </div>
</template>

<style scoped>
.alloc-wrap { display: flex; flex-direction: column; gap: 6px; }
.alloc-bar { display: flex; gap: 2px; height: 8px; border-radius: 4px; overflow: hidden; background: var(--bg-sunken); }
.alloc-bar > i { flex: 0 1 0; min-width: 2px; }
.alloc-list { margin: 0; padding: 0; list-style: none; display: flex; flex-wrap: wrap; gap: 4px 14px; }
.alloc-list li { display: inline-flex; align-items: center; gap: 6px; min-width: 0; }
.alloc-name { overflow-wrap: anywhere; }
.alloc-key { flex: none; width: 8px; height: 8px; border-radius: 2px; }
.sw { background: var(--accent-solid); }
.sw.s1 { opacity: 0.8; }
.sw.s2 { opacity: 0.64; }
.sw.s3 { opacity: 0.5; }
.sw.s4 { opacity: 0.38; }
.sw.crypto { background: var(--chart-ma); }
.sw.other { background: var(--border-strong); }
</style>
