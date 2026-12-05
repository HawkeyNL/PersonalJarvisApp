<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from "vue";
import PageShell from "../components/PageShell.vue";
import DevDataToggle from "../components/trading/DevDataToggle.vue";
import "../components/trading/trading.css";
import { asOfText, signTone } from "../trading";
import { failureText, shortMint, updatedText } from "../memecoin";
import {
  COPY_EMPTY_TEXT, COPY_OFF_TEXT, INSIDER_GATE_TEXT, budgetText, copyChangedBy, copyFigures, copySignalView, copyWalletHold, copyWalletStatus,
  readCopySignals, readCopyWallets, signedBpsPct, thresholdsText,
} from "../memeCopy";
import { coalesce } from "../coalesce";
import { memeApi, onMemeHint, useMemeRead } from "../memecoinApi";
import { MEME_DATA_SETS } from "../tradingApi";

// The paper copy wallets Core follows, with the thresholds its code applies,
// and the newest copy signals. Read-only here: a wallet's own page has more.
const { state: wallets, quietFailure: walletsQuiet, reload: reloadWallets } = useMemeRead({
  live: memeApi.copyWallets, fixture: (f, set) => f.copyWalletsFixture(set), read: readCopyWallets, keepShown: true,
});
const { state: signals, quietFailure: signalsQuiet, reload: reloadSignals } = useMemeRead({
  live: memeApi.copySignals, fixture: (f, set) => f.copySignalsFixture(set), read: readCopySignals, keepShown: true,
});

const reload = coalesce(() => Promise.all([reloadWallets(), reloadSignals()]).then(() => {}));
onMemeHint((hint) => {
  if (hint.kind === "copy" || hint.kind === "reconcile") void reload();
});

const now = ref(Date.now());
const timer = window.setInterval(() => (now.value = Date.now()), 30_000);
onUnmounted(() => window.clearInterval(timer));

// "Updated HH:MM": the last list Core answered.
const updatedAt = ref<Date | null>(null);
watch(wallets, (w) => { if (w.kind === "ok" && !walletsQuiet.value) updatedAt.value = new Date(); });

const list = computed(() => (wallets.value.kind === "ok" ? wallets.value.data : null));
/** Column heads: the figures' labels with Core's thresholds. */
const heads = computed(() => (list.value?.wallets.length ? copyFigures(list.value.wallets[0], list.value.thresholds) : []));
const rules = computed(() => (list.value ? thresholdsText(list.value.thresholds) : ""));
const quiet = computed(() => walletsQuiet.value ?? signalsQuiet.value);

// ---- copy the full address -----------------------------------------------------
const copied = ref<string | null>(null);
let copyTimer: ReturnType<typeof setTimeout> | undefined;
async function copyAddress(address: string): Promise<void> {
  clearTimeout(copyTimer);
  try {
    await navigator.clipboard.writeText(address);
    copied.value = address;
    copyTimer = setTimeout(() => (copied.value = null), 2000);
  } catch {
    copied.value = null; // the full address stays in the link's tooltip
  }
}
onUnmounted(() => clearTimeout(copyTimer));
</script>

<template>
  <PageShell class="td-page" title="Copy wallets" subtitle="Wallets Core follows on paper, and what copying them would have done. A simulation: no wallet, no orders.">
    <template #crumb><p class="td-crumb"><RouterLink to="/trading">Trading</RouterLink> / <RouterLink to="/trading/memecoin">Memecoin</RouterLink></p></template>
    <template #badges>
      <span v-if="list && !list.enabled" class="badge neutral"><span class="dot" aria-hidden="true"></span>Copy is off</span>
      <span class="badge td-outline">Paper</span>
      <span v-if="updatedAt" class="t-xs t-2">{{ updatedText(updatedAt) }}</span>
    </template>
    <template #actions><button type="button" class="btn btn-secondary" @click="reload">Refresh</button></template>

    <div v-if="quiet" class="td-banner warn" role="status">
      <span class="t-sm"><strong>Could not refresh.</strong> {{ failureText(quiet) }} Showing the last answer.</span>
      <button type="button" class="btn btn-secondary btn-sm" @click="reload">Try again</button>
    </div>
    <div v-if="list && !list.enabled" class="td-banner warn" role="note">
      <span class="t-sm"><strong>Copy is off.</strong> {{ COPY_OFF_TEXT }}</span>
    </div>

    <section v-if="list" class="card td-col" aria-labelledby="mcw-rules">
      <div class="td-card-head">
        <h2 id="mcw-rules">How wallets are judged</h2>
        <span v-if="list.budget" class="t-sm t-2" :class="{ 'td-neg': list.budget.throttled }">{{ budgetText(list.budget) }}</span>
      </div>
      <p v-if="rules" class="t-sm">{{ rules }}</p>
      <p class="td-note">
        Candidates are scored once a day; passing ones go on probation, where their swaps are only shadowed. Every amount is a paper
        copy: simulated, never added to your net worth.<template v-if="!list.insider_gate_evaluated"> {{ INSIDER_GATE_TEXT }}</template>
      </p>
    </section>

    <section class="card td-tight" aria-labelledby="mcw-list">
      <div class="td-card-head">
        <h2 id="mcw-list">Wallets</h2>
        <span class="badge td-outline">Paper</span>
      </div>
      <div v-if="wallets.kind === 'loading'" class="td-col td-inline" role="status">
        <span class="sr-only">Loading copy wallets…</span>
        <span class="skel" style="width: 100%; height: 14px" aria-hidden="true"></span>
        <span class="skel" style="width: 85%; height: 14px" aria-hidden="true"></span>
      </div>
      <div v-else-if="wallets.kind === 'failed'" class="td-inline mcw-failed" role="alert">
        <span class="t-sm">Could not load copy wallets. {{ wallets.failure === "no-api" ? "This Core has no copy wallets yet. Update Core on your Home Node." : failureText(wallets.failure) }}</span>
        <button type="button" class="btn btn-secondary btn-sm" @click="reloadWallets">Try again</button>
      </div>
      <p v-else-if="!wallets.data.wallets.length" class="empty t-sm">{{ COPY_EMPTY_TEXT }}</p>
      <div v-else class="td-scroll" tabindex="0" role="region" aria-label="Copy wallets table">
        <table class="tbl" style="min-width: 1180px">
          <thead>
            <tr>
              <th scope="col">Wallet</th><th scope="col">Status</th>
              <th v-for="h in heads" :key="h.label" scope="col" class="r">{{ h.label }}<span v-if="h.limit" class="mcw-limit">{{ h.limit }}</span></th>
              <th scope="col">Last change</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="w in wallets.data.wallets" :key="w.address">
              <td>
                <span class="mcw-addr">
                  <RouterLink class="mono" :to="`/trading/memecoin/copy/${w.address}`" :title="w.address" :aria-label="`Wallet ${w.address}`">{{ shortMint(w.address) }}</RouterLink>
                  <button type="button" class="btn btn-ghost btn-sm" :aria-label="`Copy the full address ${w.address}`" @click="copyAddress(w.address)">
                    {{ copied === w.address ? "Copied" : "Copy" }}
                  </button>
                </span>
              </td>
              <td>
                <span class="mcw-badges">
                  <span class="badge" :class="copyWalletStatus(w).tone"><span class="dot" aria-hidden="true"></span>{{ copyWalletStatus(w).label }}</span>
                  <span v-if="copyWalletHold(w)" class="badge neg"><span class="dot" aria-hidden="true"></span>{{ copyWalletHold(w)?.label }}</span>
                </span>
              </td>
              <td v-for="f in copyFigures(w, wallets.data.thresholds)" :key="f.label" class="r" :class="f.signed ? `td-${signTone(f.signed)}` : ''">{{ f.value }}</td>
              <td class="t-sm">{{ copyChangedBy(w.changed_by) }} · <time :datetime="w.changed_at">{{ asOfText(w.changed_at, now) }}</time></td>
            </tr>
          </tbody>
        </table>
      </div>
      <p class="td-note">Dropped wallets are listed last. Median hold is the leader's own; lateness, net, drawdown and streak are our paper copies of it. Open a wallet for its signals.</p>
    </section>

    <section class="card td-tight" aria-labelledby="mcw-signals">
      <div class="td-card-head">
        <h2 id="mcw-signals">Recent copy signals</h2>
        <span class="t-sm t-2">newest first, up to 50</span>
      </div>
      <div v-if="signals.kind === 'loading'" class="td-col td-inline" role="status">
        <span class="sr-only">Loading copy signals…</span>
        <span class="skel" style="width: 100%; height: 14px" aria-hidden="true"></span>
      </div>
      <div v-else-if="signals.kind === 'failed'" class="td-inline mcw-failed" role="alert">
        <span class="t-sm">Could not load copy signals. {{ failureText(signals.failure) }}</span>
        <button type="button" class="btn btn-secondary btn-sm" @click="reloadSignals">Try again</button>
      </div>
      <p v-else-if="!signals.data.length" class="empty t-sm">No copy signals in the last 90 days.</p>
      <div v-else class="td-scroll" tabindex="0" role="region" aria-label="Copy signals table">
        <table class="tbl" style="min-width: 820px">
          <thead>
            <tr>
              <th scope="col">Time</th><th scope="col">Wallet</th><th scope="col">Token</th><th scope="col">Side</th>
              <th scope="col">Outcome</th><th scope="col">Why skipped</th><th scope="col" class="r">Lateness</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="s in signals.data" :key="s.key">
              <td class="t-sm"><time :datetime="s.detected_at">{{ asOfText(s.detected_at, now) }}</time></td>
              <td><RouterLink class="mono" :to="`/trading/memecoin/copy/${s.wallet}`" :title="s.wallet">{{ shortMint(s.wallet) }}</RouterLink></td>
              <td><span class="mono" :title="s.mint">{{ shortMint(s.mint) }}</span></td>
              <td class="t-sm">{{ copySignalView(s).side }}</td>
              <td class="t-sm">{{ copySignalView(s).outcome }}</td>
              <td class="t-sm mcw-reason">{{ copySignalView(s).reason || "—" }}</td>
              <td class="r">{{ signedBpsPct(s.lateness_bps) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <p class="td-note">Lateness is our quoted price against the leader's; positive means we would have paid more. Shadow signals are quoted but open nothing.</p>
    </section>
    <DevDataToggle :sets="MEME_DATA_SETS" />
  </PageShell>
</template>

<style scoped>
.mcw-failed { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.mcw-addr { display: inline-flex; align-items: center; gap: 4px; }
.mcw-badges { display: flex; flex-wrap: wrap; gap: 4px; }
.mcw-limit { display: block; font-weight: 400; font-size: 11px; color: var(--text-secondary); }
.mcw-reason { min-width: 160px; overflow-wrap: anywhere; }
</style>
