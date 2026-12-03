<script setup lang="ts">
import { computed, ref, watch } from "vue";
import NavIcon from "../components/NavIcon.vue";
import PageShell from "../components/PageShell.vue";
import JvSegmented from "../components/jv/JvSegmented.vue";
import AllocationBar from "../components/trading/AllocationBar.vue";
import DevDataToggle from "../components/trading/DevDataToggle.vue";
import TradingChart from "../components/trading/TradingChart.vue";
import TradingStatus from "../components/trading/TradingStatus.vue";
import "../components/trading/trading.css";
import {
  HISTORY_RANGES, allocationSlices, asOfText, cryptoShare, decimalSign, readHistory, readPortfolio, formatMoney, formatPercent, rangeChange, rangeName,
  rangeChangeText, showToday, signTone, skippedText, sourceLabel, unrealisedPnl, unrealisedText,
  type HistoryRange, type Portfolio, type PortfolioHistory,
} from "../trading";
import { devDataSet, tradingApi, useTradingRead } from "../tradingApi";
import { PARTIAL_TEXT, TOTAL_FAILED_TEXT, partLabel, readTotal, totalFailed, type PortfolioTotal } from "../crypto";
import { cryptoApi, useCryptoRefetch } from "../cryptoApi";
import { memePotSummary, readOverview } from "../memecoin";
import { memeApi, useMemeRead } from "../memecoinApi";

// Trading dashboard: every pot on one desk. Read-only. The memecoin pot is
// paper money: shown on its own card, never added to a total.
const { state: portfolio, reload: reloadPortfolio } = useTradingRead<Portfolio>({
  live: tradingApi.portfolio,
  fixture: (f, set) => f.portfolioFixture(set),
  read: readPortfolio,
  isEmpty: (p) => p.positions.length === 0 && decimalSign(p.net_liquidation) === 0,
});

// The total over IBKR and the crypto wallets (GET /v1/trading/total). A Core
// before v0.0.90 has no such route: the IBKR net liquidation is the total then.
const total = ref<{ kind: "loading" } | { kind: "ok"; total: PortfolioTotal } | { kind: "ibkr-only"; failed: boolean }>({ kind: "loading" });
let totalSeq = 0;
async function loadTotal(): Promise<void> {
  const id = ++totalSeq;
  let next: typeof total.value;
  if (devDataSet.value !== "live") next = { kind: "ibkr-only", failed: false }; // dev fixtures: IBKR only
  else {
    try {
      const read = readTotal(await cryptoApi.total());
      next = read ? { kind: "ok", total: read } : { kind: "ibkr-only", failed: true };
    } catch (error) {
      next = { kind: "ibkr-only", failed: totalFailed(error) };
    }
  }
  if (id === totalSeq) total.value = next;
}
watch(devDataSet, () => void loadTotal(), { immediate: true });
useCryptoRefetch(() => void loadTotal());
// The memecoin paper trader's overview, for its pot card.
const { state: meme, reload: reloadMeme } = useMemeRead({ live: memeApi.overview, fixture: (f, set) => f.overviewFixture(set), read: readOverview });
/** Try again on the portfolio reads the total and the memecoin pot again too. */
function retryPortfolio(): void {
  void reloadPortfolio();
  void loadTotal();
  void reloadMeme();
}
const memePot = computed(() => (meme.value.kind === "loading" ? null : memePotSummary(meme.value.kind === "ok" ? meme.value.data : null)));

/** The total card: shown once a part is set up (else IBKR's own state says why). */
const totalShown = computed(() => (total.value.kind === "ok" && (total.value.total.parts.length > 0 || total.value.total.partial) ? total.value.total : null));

const range = ref<HistoryRange>("3M");
const RANGES = HISTORY_RANGES.map((id) => ({ id, label: id === "ALL" ? "All" : id }));
const { state: history, reload: reloadHistory } = useTradingRead<PortfolioHistory>({
  live: () => tradingApi.history(range.value),
  fixture: (f, set) => f.historyFixture(set, range.value),
  read: readHistory,
  isEmpty: (h) => h.points.length < 2,
  key: () => range.value,
});

const historyData = computed(() => (history.value.kind === "data" || history.value.kind === "stale" ? history.value.data : null));
const series = computed(() => (historyData.value?.points ?? []).map((p) => ({ t: p.t, o: p.value, h: p.value, l: p.value, c: p.value })));
const change = computed(() => rangeChange(historyData.value?.points ?? []));
const rangeRatio = computed(() => change.value?.ratio ?? null);
const rangePercent = computed(() => (rangeRatio.value === null ? null : formatPercent(rangeRatio.value)));
const chartLabel = computed(() => `IBKR value over ${rangeName(range.value)}: ${rangePercent.value ?? "no change data"}`);
const changeTone = computed(() => ({ pos: "pos", neg: "neg", flat: "" })[signTone(rangeRatio.value)]);
/** Why the range-change card has no amount. */
const changeMissing = computed(() => (history.value.kind === "loading" ? "Loading…" : historyData.value ? "Not enough history yet" : "No history right now"));

/** Allocation bar over the IBKR positions, plus crypto when the total has it. */
const allocation = computed(() => {
  const p = portfolio.value.kind === "data" || portfolio.value.kind === "stale" ? portfolio.value.data : null;
  return p ? allocationSlices(p.positions, cryptoShare(total.value.kind === "ok" ? total.value.total : null)) : [];
});
const unrealised = computed(() => (portfolio.value.kind === "data" || portfolio.value.kind === "stale" ? unrealisedPnl(portfolio.value.data.positions) : null));
</script>

<template>
  <PageShell class="td-page" title="Trading">
    <template #subtitle>
      <p class="td-sub">All pots in one place. Read-only: this app places no orders.</p>
      <p v-if="portfolio.kind === 'data' || portfolio.kind === 'stale' || portfolio.kind === 'empty'" class="td-note">
        {{ sourceLabel(portfolio.data) }} · as of {{ asOfText(portfolio.data.as_of) }}
      </p>
    </template>

    <div v-if="totalShown" class="card td-kpi" role="group" aria-labelledby="desk-total">
      <span id="desk-total" class="t-sm t-2">Total value</span>
      <span class="big">{{ formatMoney(totalShown.total, totalShown.base_currency) }}</span>
      <ul class="desk-parts t-xs t-2">
        <li v-for="p in totalShown.parts" :key="p.source">
          {{ partLabel(p.source) }} {{ formatMoney(p.value, totalShown.base_currency) }} · as of {{ asOfText(p.as_of) }}
        </li>
      </ul>
      <span v-if="totalShown.partial" class="t-xs t-2">{{ PARTIAL_TEXT }}</span>
    </div>

    <TradingStatus :state="portfolio" what="your portfolio" @retry="retryPortfolio">
      <template #default="{ data, empty }">
        <div v-if="empty" class="card empty">
          <span class="tile acc" aria-hidden="true"><NavIcon name="stocks" /></span>
          <h3>Nothing in your IBKR account yet</h3>
          <p class="t-sm">Core is connected, but the account holds no positions and no cash.</p>
        </div>
        <div v-else class="td-kpis">
          <div class="card td-kpi">
            <span class="t-sm t-2">{{ total.kind === "ok" ? "IBKR value" : "Total value" }}</span>
            <span class="big">{{ formatMoney(data.net_liquidation, data.base_currency) }}</span>
            <span class="t-xs t-2">incl. {{ formatMoney(data.cash, data.base_currency) }} cash</span>
            <span v-if="total.kind === 'ibkr-only' && total.failed" class="t-xs t-2">{{ TOTAL_FAILED_TEXT }}</span>
          </div>
          <div v-if="showToday(data)" class="card td-kpi">
            <span class="t-sm t-2">Today</span>
            <span class="big" :class="`td-${signTone(data.day_pnl)}`">{{ formatMoney(data.day_pnl, data.base_currency, { sign: true }) }}</span>
            <span class="t-xs t-2">{{ formatPercent(data.day_change_pct) }}</span>
          </div>
          <div v-if="unrealised" class="card td-kpi">
            <span class="t-sm t-2">Unrealised P&amp;L</span>
            <span class="big" :class="`td-${signTone(unrealised.sum)}`">{{ formatMoney(unrealised.sum, data.base_currency, { sign: true }) }}</span>
            <span class="t-xs t-2">{{ unrealisedText(unrealised, data.skipped_count, data.base_currency) }}</span>
          </div>
          <div class="card td-kpi">
            <span class="t-sm t-2">Change over {{ rangeName(range) }}</span>
            <template v-if="change">
              <span class="big">{{ formatMoney(change.amount, historyData?.base_currency, { sign: true }) }}</span>
              <span class="t-xs t-2">{{ rangeChangeText(change.ratio) }}</span>
            </template>
            <template v-else>
              <span class="big td-flat">—</span>
              <span class="t-xs t-2">{{ changeMissing }}</span>
            </template>
          </div>
          <div class="card td-kpi">
            <span class="t-sm t-2">Positions</span>
            <span class="big">{{ data.positions.length }}</span>
            <span class="t-xs t-2">{{ data.positions.length === 1 ? "1 instrument" : `${data.positions.length} instruments` }} at IBKR</span>
          </div>
        </div>
        <p v-if="!empty && skippedText(data)" class="td-note" role="note">{{ skippedText(data) }}</p>
      </template>
    </TradingStatus>

    <section class="card td-col" aria-labelledby="desk-value">
      <div class="td-card-head">
        <div class="td-title">
          <h2 id="desk-value">IBKR value</h2>
          <span v-if="rangePercent" class="badge" :class="changeTone"><span class="dot" aria-hidden="true"></span>{{ rangePercent }}</span>
        </div>
        <JvSegmented v-model="range" :items="RANGES" label="Period" controls="desk-chart" class="td-seg" />
      </div>
      <div id="desk-chart" class="td-col">
        <TradingStatus :state="history" what="the value history" compact @retry="reloadHistory">
          <template #default="{ data, empty }">
            <p v-if="empty" class="empty t-sm">Not enough history for this period yet.</p>
            <TradingChart v-else :bars="series" :currency="data.base_currency" :label="chartLabel" :height="220" />
          </template>
        </TradingStatus>
      </div>
    </section>

    <section class="td-col" aria-labelledby="desk-pots">
      <h2 id="desk-pots">Pots</h2>
      <div class="td-grid">
        <article class="card td-col">
          <div class="td-card-head">
            <div class="td-title">
              <span class="tile acc" aria-hidden="true"><NavIcon name="stocks" /></span>
              <div class="pot-name"><h3>Stocks</h3><span class="t-xs t-2">IBKR · read-only</span></div>
            </div>
          </div>
          <template v-if="portfolio.kind === 'data' || portfolio.kind === 'stale'">
            <div class="td-card-head pot-value">
              <span class="big">{{ formatMoney(portfolio.data.net_liquidation, portfolio.data.base_currency) }}</span>
              <span v-if="showToday(portfolio.data)" class="num today" :class="`td-${signTone(portfolio.data.day_pnl)}`">{{ formatMoney(portfolio.data.day_pnl, portfolio.data.base_currency, { sign: true }) }} today</span>
            </div>
            <AllocationBar v-if="allocation.length" id="desk-alloc" :slices="allocation" />
          </template>
          <p v-else-if="portfolio.kind === 'empty'" class="t-sm t-2">Connected; nothing held yet.</p>
          <span v-else-if="portfolio.kind === 'loading'" class="skel" style="width: 60%; height: 28px" aria-hidden="true"></span>
          <p v-else class="t-sm t-2">No IBKR data yet; see above.</p>
          <RouterLink to="/trading/stocks" class="btn btn-quiet pot-open">Open stocks</RouterLink>
        </article>
        <article class="card td-col">
          <div class="td-card-head">
            <div class="td-title">
              <span class="tile acc" aria-hidden="true"><NavIcon name="coin" /></span>
              <div class="pot-name"><h3>Memecoin</h3><span class="t-xs t-2">Solana · paper</span></div>
            </div>
            <span class="badge td-outline">Paper</span>
          </div>
          <template v-if="memePot?.figures">
            <div class="td-card-head pot-value">
              <span class="big">{{ memePot.figures.equity }}</span>
              <span class="num today" :class="`td-${signTone(memePot.figures.netUsd)}`">{{ memePot.figures.net }}</span>
            </div>
            <span class="badge pot-state" :class="memePot.tone"><span class="dot" aria-hidden="true"></span>{{ memePot.state }}</span>
            <ul class="pot-facts t-sm t-2">
              <li>{{ memePot.figures.stake }}<template v-if="memePot.figures.asOf"> · {{ memePot.figures.asOf }}</template></li>
              <li>{{ memePot.figures.positions }}</li>
              <li>{{ memePot.figures.gate }}</li>
            </ul>
          </template>
          <p v-else-if="memePot" class="t-sm t-2">{{ memePot.quiet }}</p>
          <span v-else class="skel" style="width: 60%; height: 28px" aria-hidden="true"></span>
          <RouterLink to="/trading/memecoin" class="btn btn-quiet pot-open">Open memecoin</RouterLink>
        </article>
        <article class="card td-col">
          <div class="td-card-head"><h3>Futures</h3><span class="badge">Later</span></div>
          <p class="t-sm t-2">Futures through IBKR come later: paper and read-only first, then a signed mandate.</p>
        </article>
      </div>
    </section>

    <p class="td-note">
      Also here: <RouterLink to="/trading/holdings">manual holdings</RouterLink> and the
      <RouterLink to="/trading/ibkr">IBKR status</RouterLink>.
    </p>
    <DevDataToggle />
  </PageShell>
</template>

<style scoped>
.desk-parts { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 2px; }
.pot-name { display: flex; flex-direction: column; min-width: 0; }
.pot-value { align-items: flex-end; }
.pot-value .big { overflow-wrap: anywhere; min-width: 0; }
.today { font-weight: 500; }
.pot-open { margin-top: auto; }
.pot-state { align-self: flex-start; }
.pot-facts { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 2px; }
</style>
