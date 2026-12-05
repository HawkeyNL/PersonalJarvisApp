<script setup lang="ts">
import { computed, nextTick, onUnmounted, ref, watch } from "vue";
import { useRoute } from "vue-router";
import NavIcon from "../components/NavIcon.vue";
import PageShell from "../components/PageShell.vue";
import DevDataToggle from "../components/trading/DevDataToggle.vue";
import "../components/trading/trading.css";
import { asOfText, formatDecimal, signTone } from "../trading";
import { COPY_DROP_REASONS, COPY_WALLET_SOURCES, failureText, reasonLabel, shortMint } from "../memecoin";
import {
  COPY_ENABLED_TEXT, COPY_OFF_ENABLE_TEXT, COPY_OFF_TEXT, NO_THRESHOLDS, canDisable, copyChangedBy, copyEnableFailureText, copyEnableNotes, copyFigures, copySignalView, copyWalletHold,
  copyWalletStatus, isAddress, readCopyWallet, readCopyWallets, sendCopyDisable, signedBpsPct, type CopyDisableOutcome,
} from "../memeCopy";
import { ENABLE_ELSEWHERE } from "../memeStrategies";
import { coalesce } from "../coalesce";
import { memeApi, onMemeHint, useMemeRead } from "../memecoinApi";
import { initPlatformCapabilities, platformCapabilities } from "../platform";
import { MEME_DATA_SETS, devDataSet } from "../tradingApi";

// One paper copy wallet: its numbers against Core's thresholds and its newest
// copy signals. The list read supplies the thresholds and whether copy is on.
// Disable is immediate; enable is signed natively behind Touch ID, on a Mac.
const route = useRoute();
const address = computed(() => (isAddress(route.params.address) ? route.params.address : null));
const { state, quietFailure, reload: reloadWallet } = useMemeRead({
  live: () => (address.value ? memeApi.copyWallet(address.value) : Promise.reject({ name: "ApiError", status: 404 })),
  fixture: (f, set) => f.copyWalletFixture(set, address.value ?? ""),
  read: (x) => (address.value ? readCopyWallet(x, address.value) : null),
  keepShown: true,
});
const { state: listState, reload: reloadList } = useMemeRead({
  live: memeApi.copyWallets, fixture: (f, set) => f.copyWalletsFixture(set), read: readCopyWallets, keepShown: true,
});
// Another wallet: never show the previous one's numbers under it.
watch(address, () => {
  state.value = { kind: "loading" };
  void reloadWallet();
});

const reload = coalesce(() => Promise.all([reloadWallet(), reloadList()]).then(() => {}));
onMemeHint((hint) => {
  if (hint.kind === "copy" || hint.kind === "reconcile") void reload();
});

const now = ref(Date.now());
const timer = window.setInterval(() => (now.value = Date.now()), 30_000);
onUnmounted(() => window.clearInterval(timer));

const w = computed(() => (state.value.kind === "ok" ? state.value.data : null));
const list = computed(() => (listState.value.kind === "ok" ? listState.value.data : null));
const figures = computed(() => (w.value ? copyFigures(w.value, list.value?.thresholds ?? NO_THRESHOLDS) : []));
const status = computed(() => (w.value ? copyWalletStatus(w.value) : null));
const hold = computed(() => (w.value ? copyWalletHold(w.value) : null));

const copied = ref(false);
let copyTimer: ReturnType<typeof setTimeout> | undefined;
async function copyAddress(): Promise<void> {
  if (!address.value) return;
  clearTimeout(copyTimer);
  try {
    await navigator.clipboard.writeText(address.value);
    copied.value = true;
    copyTimer = setTimeout(() => (copied.value = false), 2000);
  } catch {
    copied.value = false; // the full address stays on the page
  }
}
onUnmounted(() => clearTimeout(copyTimer));

const optTime = (t: string | null) => (t === null ? "—" : asOfText(t, now.value));

void initPlatformCapabilities();
const signer = computed(() => platformCapabilities.value.supportsBiometricSigning);
/** Enabling needs copy on: offered only once the list says it is. */
const copyOff = computed(() => list.value?.enabled === false);
const copyOn = computed(() => list.value?.enabled === true);

// ---- disable: confirm, send, then reload ------------------------------------
const disableStep = ref<"idle" | "confirm" | "sending">("idle");
const disableNote = ref<CopyDisableOutcome | null>(null);
const keepBtn = ref<HTMLButtonElement | null>(null);
const noteEl = ref<HTMLElement | null>(null);

async function askDisable(): Promise<void> {
  disableNote.value = null;
  enableStep.value = "idle";
  disableStep.value = "confirm";
  await nextTick();
  keepBtn.value?.focus();
}

async function confirmDisable(): Promise<void> {
  if (disableStep.value !== "confirm" || !address.value) return;
  const target = address.value;
  disableStep.value = "sending";
  disableNote.value = await sendCopyDisable(target, () => memeApi.copyDisable(target));
  disableStep.value = "idle";
  await nextTick();
  noteEl.value?.focus();
  await reload();
}

// ---- enable: native challenge, Touch ID, signature --------------------------
const enableStep = ref<"idle" | "confirm" | "signing">("idle");
const enableNote = ref<{ ok: boolean; text: string } | null>(null);
const keepDisabledBtn = ref<HTMLButtonElement | null>(null);
const enableNoteEl = ref<HTMLElement | null>(null);

async function askEnable(): Promise<void> {
  enableNote.value = null;
  disableStep.value = "idle";
  enableStep.value = "confirm";
  await nextTick();
  keepDisabledBtn.value?.focus();
}

async function confirmEnable(): Promise<void> {
  if (enableStep.value !== "confirm" || !address.value) return;
  const target = address.value;
  enableStep.value = "signing";
  try {
    await memeApi.copyEnable(target);
    enableNote.value = { ok: true, text: `Enabled ${shortMint(target)}. ${COPY_ENABLED_TEXT}` };
  } catch (error) {
    // Native errors are fixed strings without secrets.
    enableNote.value = { ok: false, text: copyEnableFailureText(typeof error === "string" ? error : "The enable was not confirmed.") };
  }
  enableStep.value = "idle";
  await nextTick();
  enableNoteEl.value?.focus();
  await reload();
}

// Enabled elsewhere while the card is open: close it.
watch(w, (current) => {
  if (enableStep.value === "confirm" && current && !current.disabled_by_owner) enableStep.value = "idle";
});

watch([devDataSet, address], () => {
  disableStep.value = "idle";
  enableStep.value = "idle";
  disableNote.value = null;
  enableNote.value = null;
});
</script>

<template>
  <PageShell class="td-page" :title="address ? shortMint(address) : 'Copy wallet'" subtitle="Copy wallet · paper simulation">
    <template #crumb><p class="td-crumb"><RouterLink to="/trading/memecoin">Memecoin</RouterLink> / <RouterLink to="/trading/memecoin/copy">Copy wallets</RouterLink></p></template>
    <template #badges>
      <span v-if="status" class="badge" :class="status.tone"><span class="dot" aria-hidden="true"></span>{{ status.label }}</span>
      <span v-if="hold" class="badge neg"><span class="dot" aria-hidden="true"></span>{{ hold.label }}</span>
      <span class="badge td-outline">Paper</span>
    </template>
    <template #actions>
      <button type="button" class="btn btn-secondary" @click="reload">Refresh</button>
      <button
        v-if="w && canDisable(w)" type="button" class="btn btn-secondary"
        :aria-expanded="disableStep !== 'idle'" aria-controls="cw-disable" :disabled="disableStep === 'sending'" @click="askDisable"
      >Disable</button>
      <template v-else-if="w">
        <span v-if="copyOff" class="t-sm t-2">Copy is off</span>
        <button
          v-else-if="signer && copyOn" type="button" class="btn btn-secondary"
          :aria-expanded="enableStep !== 'idle'" aria-controls="cw-enable" :disabled="enableStep === 'signing'" @click="askEnable"
        >Enable…</button>
        <span v-else-if="!signer" class="t-sm t-2">{{ ENABLE_ELSEWHERE }}</span>
      </template>
    </template>

    <div v-if="quietFailure" class="td-banner warn" role="status">
      <span class="t-sm"><strong>Could not refresh.</strong> {{ failureText(quietFailure) }} Showing the last answer.</span>
      <button type="button" class="btn btn-secondary btn-sm" @click="reload">Try again</button>
    </div>
    <div v-if="list && !list.enabled" class="td-banner warn" role="note">
      <span class="t-sm"><strong>Copy is off.</strong> {{ COPY_OFF_TEXT }} {{ COPY_OFF_ENABLE_TEXT }}</span>
    </div>

    <section v-if="disableStep !== 'idle' && address" id="cw-disable" class="card td-col cw-confirm" role="group" aria-labelledby="cw-disable-title" @keydown.esc="disableStep === 'confirm' && (disableStep = 'idle')">
      <h2 id="cw-disable-title">Stop copying {{ shortMint(address) }}?</h2>
      <ul class="cw-list t-sm t-2">
        <li>Its copy entries stop at once.</li>
        <li>Its held copy positions keep exiting by their own rules.</li>
        <li>It stays disabled until you enable it again with your device's signature. Claude cannot enable it.</li>
      </ul>
      <div class="cw-actions">
        <button ref="keepBtn" type="button" class="btn btn-secondary" :disabled="disableStep === 'sending'" @click="disableStep = 'idle'">Keep copying</button>
        <button type="button" class="btn btn-primary" :aria-busy="disableStep === 'sending'" @click="confirmDisable">
          <span v-if="disableStep === 'sending'" class="spinner" aria-hidden="true"></span>
          {{ disableStep === "sending" ? "Disabling…" : "Disable now" }}
        </button>
      </div>
    </section>
    <p v-if="disableNote" ref="noteEl" tabindex="-1" class="td-banner t-sm" :class="{ warn: !disableNote.ok }" :role="disableNote.ok ? 'status' : 'alert'">
      <template v-if="disableNote.ok"><span><strong>Disabled at {{ disableNote.at }}.</strong> Nothing new is copied from it; held copy positions keep exiting.</span></template>
      <template v-else><span>{{ disableNote.message }}</span></template>
    </p>

    <section v-if="enableStep !== 'idle' && w" id="cw-enable" class="card td-col cw-confirm" role="group" aria-labelledby="cw-enable-title" @keydown.esc="enableStep === 'confirm' && (enableStep = 'idle')">
      <h2 id="cw-enable-title">Enable {{ shortMint(w.address) }} again?</h2>
      <code class="mono cw-address t-sm">{{ w.address }}</code>
      <ul class="cw-list t-sm t-2">
        <li v-for="n in copyEnableNotes(w)" :key="n">{{ n }}</li>
        <li>Touch ID signs the request on this Mac. Check that the prompt shows this full address.</li>
      </ul>
      <div class="cw-actions">
        <button ref="keepDisabledBtn" type="button" class="btn btn-secondary" :disabled="enableStep === 'signing'" @click="enableStep = 'idle'">Keep disabled</button>
        <button type="button" class="btn btn-primary" :aria-busy="enableStep === 'signing'" @click="confirmEnable">
          <span v-if="enableStep === 'signing'" class="spinner" aria-hidden="true"></span>
          {{ enableStep === "signing" ? "Waiting for Touch ID…" : "Enable with Touch ID" }}
        </button>
      </div>
    </section>
    <p v-if="enableNote" ref="enableNoteEl" tabindex="-1" class="td-banner t-sm" :class="{ warn: !enableNote.ok }" :role="enableNote.ok ? 'status' : 'alert'">{{ enableNote.text }}</p>

    <section v-if="address" class="card td-col" aria-labelledby="cw-address">
      <div class="td-card-head">
        <h2 id="cw-address">Address</h2>
        <button type="button" class="btn btn-ghost btn-sm" :aria-label="`Copy the full address ${address}`" @click="copyAddress">{{ copied ? "Copied" : "Copy" }}</button>
      </div>
      <code class="mono cw-address">{{ address }}</code>
    </section>

    <div v-if="state.kind === 'loading'" class="card td-col" role="status">
      <span class="sr-only">Loading the copy wallet…</span>
      <span class="skel" style="width: 40%; height: 14px" aria-hidden="true"></span>
      <span class="skel" style="width: 80%; height: 14px" aria-hidden="true"></span>
    </div>
    <div v-else-if="state.kind === 'failed'" class="card td-col" role="alert">
      <div class="td-title">
        <span class="tile neg" aria-hidden="true"><NavIcon name="alert" /></span>
        <h3>Could not load this copy wallet</h3>
      </div>
      <p class="t-sm t-2">{{ state.failure === "no-api" ? "Core has no copy wallet with this address, or this Core has no copy wallets yet." : failureText(state.failure) }}</p>
      <div><button type="button" class="btn btn-secondary btn-sm" @click="reload">Try again</button></div>
    </div>
    <template v-else-if="w">
      <p v-if="hold" class="td-banner warn t-sm" role="note">
        <span v-if="hold.label === 'Paused by Claude'">Claude's daily review paused this wallet. Nothing of it is copied until you enable it again, here; Claude cannot.</span>
        <span v-else>You disabled this wallet. Nothing of it is copied until you enable it again.</span>
      </p>
      <div class="td-kpis">
        <div v-for="f in figures" :key="f.label" class="card td-kpi">
          <span class="t-sm t-2">{{ f.label }}</span>
          <span class="big" :class="f.signed ? `td-${signTone(f.signed)}` : ''">{{ f.value }}</span>
          <span class="t-xs t-2">{{ f.limit ?? (f.label === "Copy net" ? "paper copies, net of costs" : "—") }}</span>
        </div>
      </div>
      <p v-if="listState.kind === 'failed'" class="td-note">Core's thresholds could not be read, so none are shown next to the numbers.</p>

      <section class="card td-col" aria-labelledby="cw-facts">
        <h2 id="cw-facts">About this wallet</h2>
        <dl class="cw-facts t-sm">
          <div><dt>Source</dt><dd>{{ reasonLabel(COPY_WALLET_SOURCES, w.source) }}</dd></div>
          <div v-if="w.drop_reason"><dt>Dropped because</dt><dd>{{ reasonLabel(COPY_DROP_REASONS, w.drop_reason) }}</dd></div>
          <div><dt>Score</dt><dd class="mono">{{ w.score === null ? "—" : formatDecimal(w.score, { places: 1 }) }}</dd></div>
          <div><dt>Leader's median return</dt><dd class="mono">{{ signedBpsPct(w.median_return_bps) }}</dd></div>
          <div><dt>Profit factor</dt><dd class="mono">{{ w.profit_factor === null ? "—" : formatDecimal(w.profit_factor, { places: 2 }) }}</dd></div>
          <div><dt>Active days · tokens</dt><dd class="mono">{{ formatDecimal(String(w.active_days)) }} · {{ formatDecimal(String(w.mints)) }}</dd></div>
          <div><dt>Last trade</dt><dd><time v-if="w.last_trade_at" :datetime="w.last_trade_at">{{ optTime(w.last_trade_at) }}</time><template v-else>—</template></dd></div>
          <div><dt>Last scored</dt><dd><time v-if="w.scored_at" :datetime="w.scored_at">{{ optTime(w.scored_at) }}</time><template v-else>Not yet</template></dd></div>
          <div><dt>Last change</dt><dd>{{ copyChangedBy(w.changed_by) }} · <time :datetime="w.changed_at">{{ optTime(w.changed_at) }}</time></dd></div>
        </dl>
      </section>

      <section class="card td-tight" aria-labelledby="cw-signals">
        <div class="td-card-head">
          <h2 id="cw-signals">Recent copy signals</h2>
          <span class="t-sm t-2">newest first, up to 20</span>
        </div>
        <p v-if="!w.signals.length" class="empty t-sm">No copy signals from this wallet in the last 90 days.</p>
        <div v-else class="td-scroll" tabindex="0" role="region" aria-label="Copy signals of this wallet">
          <table class="tbl" style="min-width: 760px">
            <thead>
              <tr>
                <th scope="col">Time</th><th scope="col">Token</th><th scope="col">Side</th><th scope="col">Outcome</th>
                <th scope="col">Why skipped</th><th scope="col" class="r">Lateness</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="s in w.signals" :key="s.key">
                <td class="t-sm"><time :datetime="s.detected_at">{{ asOfText(s.detected_at, now) }}</time></td>
                <td><span class="mono" :title="s.mint">{{ shortMint(s.mint) }}</span></td>
                <td class="t-sm">{{ copySignalView(s).side }}</td>
                <td class="t-sm">{{ copySignalView(s).outcome }}</td>
                <td class="t-sm cw-reason">{{ copySignalView(s).reason || "—" }}</td>
                <td class="r">{{ signedBpsPct(s.lateness_bps) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <p class="td-note">Lateness is our quoted price against the leader's; positive means we would have paid more. Every amount is a paper copy, never added to your net worth.</p>
      </section>
    </template>
    <DevDataToggle :sets="MEME_DATA_SETS" />
  </PageShell>
</template>

<style scoped>
.cw-address { display: block; overflow-wrap: anywhere; }
.cw-confirm { box-shadow: var(--shadow-border), 0 0 0 2px var(--focus-ring); }
.cw-list { margin: 0; padding-left: 18px; display: flex; flex-direction: column; gap: 4px; line-height: 1.55; }
.cw-actions { display: flex; gap: 8px; flex-wrap: wrap; }
.cw-facts { margin: 0; display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 8px 20px; }
.cw-facts > div { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.cw-facts dt { color: var(--text-secondary); }
.cw-facts dd { margin: 0; overflow-wrap: anywhere; }
.cw-reason { min-width: 160px; overflow-wrap: anywhere; }
</style>
