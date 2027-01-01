<script lang="ts">
/** Closes the one that is open: two explanations would cover each other. */
let closeOpen: (() => void) | null = null;
</script>

<script setup lang="ts">
import { computed, nextTick, onUnmounted, ref, useId, watch } from "vue";
import NavIcon from "./NavIcon.vue";
import { CLOSED, isOpen, nextTip, tipPlace, type TipEvent } from "../infoTip";

// An "i" button that explains what is next to it, on hover, focus and press.
// It only adds: what somebody needs to decide stays on the page.
const props = defineProps<{ /** What it is about, for "About …". */ about: string; text: string }>();
const id = useId();
const root = ref<HTMLElement | null>(null);
const button = ref<HTMLElement | null>(null);
const bubble = ref<HTMLElement | null>(null);
const tip = ref(CLOSED);
const open = computed(() => isOpen(tip.value));
const at = ref({ left: 0, top: 0 });
let leaving = 0;

function on(event: TipEvent): void {
  window.clearTimeout(leaving);
  tip.value = nextTip(tip.value, event);
}
const close = () => on("close");
function enter(event: PointerEvent): void {
  if (event.pointerType === "mouse") on("enter"); // a tap is a press
}
/** Time to cross from the button to the text. */
function leave(): void {
  window.clearTimeout(leaving);
  leaving = window.setTimeout(() => on("leave"), 150);
}
function focus(): void {
  if (button.value?.matches(":focus-visible")) on("focus");
}
function place(): void {
  if (!button.value || !bubble.value) return;
  const { offsetWidth: width, offsetHeight: height } = bubble.value;
  at.value = tipPlace(button.value.getBoundingClientRect(), { width, height }, { width: document.documentElement.clientWidth, height: window.innerHeight });
}
/** Before the page hears it: Escape then closes only this, not a question around it. */
function escape(event: KeyboardEvent): void {
  if (event.key !== "Escape") return;
  event.preventDefault();
  event.stopPropagation();
  close();
}
function outside(event: PointerEvent): void {
  if (![root.value, bubble.value].some((e) => e?.contains(event.target as Node))) close();
}
function listen(active: boolean): void {
  const change = active ? "addEventListener" : "removeEventListener";
  document[change]("keydown", escape as EventListener, true);
  document[change]("pointerdown", outside as EventListener, true);
  window[change]("scroll", place, true);
  window[change]("resize", place);
}
watch(open, async (now) => {
  listen(now);
  if (!now) return void (closeOpen === close && (closeOpen = null));
  closeOpen?.();
  closeOpen = close;
  await nextTick();
  place();
});
watch(() => props.text, () => void nextTick(place));
onUnmounted(() => {
  window.clearTimeout(leaving);
  listen(false);
  if (closeOpen === close) closeOpen = null;
});
</script>

<template>
  <span ref="root" class="it" @pointerenter="enter" @pointerleave="leave">
    <button ref="button" type="button" :aria-label="`About ${about}`" :aria-describedby="id" @click="on('press')" @focus="focus" @blur="on('blur')"><NavIcon name="info" /></button>
    <!-- In the body: inside a <details> the window is not what "fixed" measures from. -->
    <Teleport to="body">
      <div v-show="open" :id="id" ref="bubble" role="tooltip" class="it-text" :style="{ left: `${at.left}px`, top: `${at.top}px` }" @pointerenter="enter" @pointerleave="leave">{{ text }}</div>
    </Teleport>
  </span>
</template>

<style scoped>
.it { display: inline-flex; vertical-align: middle; }
button {
  position: relative; display: inline-flex; align-items: center; justify-content: center; width: 24px; height: 24px; padding: 0;
  border: 0; border-radius: 50%; background: transparent; color: var(--text-secondary); cursor: pointer;
}
button :deep(svg) { width: 16px; height: 16px; }
button:hover { color: var(--accent-text); background: var(--bg-hover); }
.it-text {
  position: fixed; z-index: 200; box-sizing: border-box; width: max-content; max-width: min(320px, calc(100vw - 16px)); max-height: calc(100vh - 16px); overflow-y: auto;
  padding: 10px 12px; border-radius: var(--r-md); background: var(--bg-surface); color: var(--text-primary); box-shadow: var(--shadow-border), var(--shadow-pop);
  font-size: 13px; font-weight: 400; line-height: 1.5; text-align: left; white-space: normal; overflow-wrap: anywhere; cursor: auto;
}
</style>
