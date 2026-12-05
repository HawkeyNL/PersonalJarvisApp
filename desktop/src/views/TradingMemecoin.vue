<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import NavIcon from "../components/NavIcon.vue";
import PageShell from "../components/PageShell.vue";
import DevDataToggle from "../components/trading/DevDataToggle.vue";
import "../components/trading/trading.css";
import { ageText, asOfText, formatDecimal, formatPrice, signTone } from "../trading";
import {
  CHART_LIMIT, EQUITY_NOTE, EXIT_FLAGS, EXIT_REASONS, REJECT_FLAGS, REJECT_REASONS, RESUME_TEXT, agentStatus, autoRefresher, candidateKey, candidatesCapped, failureText, goalPct, memeStatus,
  equitySeries, equitySummary, progressPct, readOverview, readTrades, reasonCounts, reasonLabel, reportAge, sendPause, shortMint, stuckCount,
  updatedText, usd, type PauseOutcome, type ReasonCount,
} from "../memecoin";
import { memeApi, useCandidates, useMemeRead } from "../memecoinApi";
import { locked } from "../lock";
import { MEME_DATA_SETS, devDataSet } from "../tradingApi";

// Memecoin pot: Core's PAPER trader, read-only apart from the pause. It is a
// simulation with no wallet; nothing here may suggest real money or live
// trading. Off by default, so "Off" is the state most owners see first.
const { state: overview, quietFailure: overviewQuiet, reload: reloadOverview, refresh: refreshOverview } = useMemeRead({
  live: memeApi.overview, fixture: (f, set) => f.overviewFixture(set), read: readOverview, keepShown: true,
});
const {
  state: candidates, quietFailure: candidatesQuiet, older, reload: reloadCandidates, refresh: refreshCandidates, loadOlder,
} = useCandidates();
const { state: trades, quietFailure: tradesQuiet, reload: reloadTrades, refresh: refreshTrades } = useMemeRead({
  live: memeApi.trades, fixture: (f, set) => f.tradesFixture(set), read: readTrades, keepShown: true,
});
const candidatesNote = computed(() => older.value.failure ?? candidatesQuiet.value);

// Charts over the newest CHART_LIMIT rows of each read. Paper only.
const equity = computed(() => (trades.value.kind === "ok" ? equitySeries(trades.value.data) : []));
/** The curve in a 600 x 160 box, from 0 before the first trade; `zero` is the baseline. */
const curve = computed(() => {
  const totals = [0, ...equity.value.map((p) => Number(p.total))];
  const top = Math.max(...totals);
  const span = top - Math.min(...totals) || 1;
  const y = (v: number) => 4 + ((top - v) / span) * 152;
  return { line: totals.map((v, i) => `${(i / (totals.length - 1)) * 600},${y(v)}`).join(" "), zero: y(0) };
});
const exits = computed(() => (trades.value.kind === "ok" ? reasonCounts(trades.value.data.map((t) => t.exit_reason), EXIT_REASONS, EXIT_FLAGS) : []));
const decided = computed(() => (candidates.value.kind === "ok" ? candidates.value.data.rows.slice(0, CHART_LIMIT) : []));
const rejects = computed(() => reasonCounts(decided.value.filter((c) => c.verdict === "reject").map((c) => c.reason ?? ""), REJECT_REASONS, REJECT_FLAGS));
const total = (rows: ReasonCount[]) => rows.reduce((n, r) => n + r.count, 0);
const share = (r: ReasonCount, rows: ReasonCount[]) => Math.round((r.count / total(rows)) * 100);
const flagged = (rows: ReasonCount[]) => total(rows.filter((r) => r.flag));

// "Updated HH:MM": the last overview Core answered.
const updatedAt = ref<Date | null>(null);
watch(overview, (o) => { if (o.kind === "ok") updatedAt.value = new Date(); });

// Set only once Core confirmed a pause, until the following overview read.
const pausedHere = ref(false);
const data = computed(() => {
  if (overview.value.kind !== "ok") return null;
  const o = overview.value.data;
  return pausedHere.value && !o.paused ? { ...o, paused: true } : o;
});
const status = computed(() => (data.value ? memeStatus(data.value) : null));
const report = computed(() => data.value?.report ?? null);
const stuck = computed(() => (data.value ? stuckCount(data.value) : 0));

// Re-evaluate staleness while the page is open.
const now = ref(Date.now());
const timer = window.setInterval(() => (now.value = Date.now()), 30_000);
onUnmounted(() => window.clearInterval(timer));
const agent = computed(() => (data.value ? agentStatus(data.value, now.value) : null));
const staleMs = computed(() => (data.value ? reportAge(data.value, now.value) : null));

function refresh(): void {
  pausedHere.value = false;
  void reloadOverview();
  void reloadCandidates();
  void reloadTrades();
}

// Follow the trader's 60 s tick while this page is in view and the app is
// unlocked. A background refresh keeps what is shown, failures included.
const auto = autoRefresher(() => Promise.all([refreshOverview(), refreshCandidates(), refreshTrades()]));
const syncAuto = () => auto.setActive(document.visibilityState === "visible" && !locked.value);
watch(locked, syncAuto);
onMounted(() => {
  document.addEventListener("visibilitychange", syncAuto);
  syncAuto();
});
onUnmounted(() => {
  document.removeEventListener("visibilitychange", syncAuto);
  auto.setActive(false);
});

// ---- pause: confirm, send, and only then show it as paused ----------------
const pauseStep = ref<"idle" | "confirm" | "sending">("idle");
const pauseNote = ref<PauseOutcome | null>(null);
const pauseBtn = ref<HTMLButtonElement | null>(null);
const keepBtn = ref<HTMLButtonElement | null>(null);
const noteEl = ref<HTMLElement | null>(null);
const canPause = computed(() => !!data.value && data.value.enabled && !data.value.paused);

async function askPause(): Promise<void> {
  pauseNote.value = null;
  pauseStep.value = "confirm";
  await nextTick();
  keepBtn.value?.focus();
}

async function keepRunning(): Promise<void> {
  if (pauseStep.value === "sending") return;
  pauseStep.value = "idle";
  await nextTick();
  pauseBtn.value?.focus();
}

async function confirmPause(): Promise<void> {
  if (pauseStep.value !== "confirm") return;
  pauseStep.value = "sending";
  const outcome = await sendPause(memeApi.pause);
  pauseNote.value = outcome;
  pauseStep.value = "idle";
  await nextTick();
  noteEl.value?.focus();
  if (outcome.ok) {
    // Bridge until Core's own overview arrives; from then on it is the truth.
    pausedHere.value = true;
    await reloadOverview();
    pausedHere.value = false;
  } else if (outcome.status === 503) {
    // Core paused in memory but did not save it: show what it reports now.
    await reloadOverview();
  }
}

watch(devDataSet, () => {
  pausedHere.value = false;
  pauseNote.value = null;
  pauseStep.value = "idle";
});

const plural = (n: number, one: string, many: string) => `${formatDecimal(String(n))} ${n === 1 ? one : many}`;
</script>

<template>
  <PageShell class="td-page" title="Memecoin" subtitle="Solana · a simulation on read-only market data. It has no wallet and cannot buy or sell anything.">
    <template #crumb><p class="td-crumb"><RouterLink to="/trading">Trading</RouterLink></p></template>
    <template #badges>
      <span v-if="status" class="badge" :class="status.tone"><span class="dot" aria-hidden="true"></span>{{ status.label }}</span>
      <span class="badge td-outline">Paper</span>
      <span v-if="updatedAt" class="t-xs t-2">{{ updatedText(updatedAt) }}</span>
    </template>
    <template #actions>
      <button type="button" class="btn btn-secondary" @click="refresh">Refresh</button>
      <button
        v-if="canPause" ref="pauseBtn" type="button" class="btn btn-secondary"
        :aria-expanded="pauseStep !== 'idle'" aria-controls="mc-pause" :disabled="pauseStep === 'sending'" @click="askPause"
      >Pause paper entries</button>
    </template>

    <!-- Above every report figure, the paper gate included. -->
    <div v-if="staleMs !== null" class="td-banner warn" role="status">
      <span class="t-sm"><strong>The last report is {{ ageText(staleMs) }} old.</strong> Core has not reported since; these figures may be out of date.</span>
      <button type="button" class="btn btn-secondary btn-sm" @click="refresh">Try again</button>
    </div>
    <div v-if="stuck" class="td-banner warn" role="status">
      <span class="t-sm">
        <strong>{{ plural(stuck, "paper position is", "paper positions are") }} stuck.</strong>
        {{ stuck === 1 ? "Its exit failed 10 times and is no longer retried; it keeps its slot." : "Their exits failed 10 times each and are no longer retried; they keep their slots." }}
        The Core log has the details.
      </span>
    </div>
    <div class="td-banner mc-paper" role="note">
      <div class="mc-paper-text">
        <strong class="mc-paper-title">Paper — no real money.</strong>
        <span class="t-sm">Every amount here is simulated: Core models fills, fees and failed attempts on public market data. No order is placed and no wallet exists.</span>
      </div>
      <section v-if="report" class="mc-gate" aria-labelledby="mc-gate">
        <div class="td-card-head">
          <h2 id="mc-gate" class="t-sm mc-gate-title">Paper gate</h2>
          <span class="badge" :class="report.gate.passed ? 'pos' : ''"><span class="dot" aria-hidden="true"></span>{{ report.gate.passed ? "Met" : "Not met" }}</span>
        </div>
        <div class="mc-meters">
          <div v-for="row in [
            { label: 'Closed trades', have: report.gate.closed_trades, need: report.gate.min_closed_trades, ok: report.gate.enough_trades },
            { label: 'Days', have: report.gate.duration_days, need: report.gate.min_duration_days, ok: report.gate.enough_time },
            { label: 'Trading days', have: report.gate.trading_days, need: report.gate.min_trading_days, ok: report.gate.enough_days },
          ]" :key="row.label" class="mc-meter">
            <div class="td-card-head t-sm">
              <span>{{ row.label }}</span>
              <span class="mono">{{ formatDecimal(String(row.have)) }} of {{ formatDecimal(String(row.need)) }}{{ row.ok ? " · met" : "" }}</span>
            </div>
            <div class="td-meter" aria-hidden="true"><i :style="{ width: `${progressPct(row.have, row.need)}%` }"></i></div>
          </div>
          <div class="mc-meter">
            <div class="td-card-head t-sm">
              <span>Net per closed trade</span>
              <span class="mono" :class="`td-${signTone(report.gate.net_expectancy_usd)}`">{{ usd(report.gate.net_expectancy_usd, { sign: true }) }}</span>
            </div>
            <span class="t-xs t-2">{{ report.gate.positive_expectancy ? "Positive" : "Not positive" }} after every cost</span>
          </div>
        </div>
        <p class="td-note">What the strategy has to show on paper, after every cost. This is a report only: meeting it changes nothing, and this app cannot trade.</p>
      </section>
    </div>

    <section
      v-if="pauseStep !== 'idle'" id="mc-pause" class="card td-col mc-confirm" role="group" aria-labelledby="mc-pause-title"
      @keydown.esc="keepRunning"
    >
      <h2 id="mc-pause-title">Pause paper entries?</h2>
      <ul class="mc-list t-sm t-2">
        <li>The trader stops opening new paper positions at once.</li>
        <li>Exits keep running: open paper positions are still valued and can still close.</li>
        <li>Core saves the pause and records it in its security audit log.</li>
        <li>There is no resume here. Resuming is a configuration change on the Home Node.</li>
      </ul>
      <div class="mc-actions">
        <button ref="keepBtn" type="button" class="btn btn-secondary" :disabled="pauseStep === 'sending'" @click="keepRunning">Keep running</button>
        <button type="button" class="btn btn-primary" :aria-busy="pauseStep === 'sending'" @click="confirmPause">
          <span v-if="pauseStep === 'sending'" class="spinner" aria-hidden="true"></span>
          {{ pauseStep === "sending" ? "Pausing…" : "Pause entries now" }}
        </button>
      </div>
    </section>

    <p v-if="pauseNote" ref="noteEl" tabindex="-1" class="td-banner t-sm" :class="{ warn: !pauseNote.ok }" :role="pauseNote.ok ? 'status' : 'alert'">
      <template v-if="pauseNote.ok"><span><strong>Paused at {{ pauseNote.at }}.</strong> New paper entries stopped; exits keep running.</span></template>
      <template v-else><span>{{ pauseNote.message }}</span></template>
    </p>

    <div v-if="overview.kind === 'loading'" class="card td-col" role="status">
      <span class="sr-only">Loading the paper trader…</span>
      <span class="skel" style="width: 40%; height: 14px" aria-hidden="true"></span>
      <span class="skel" style="width: 70%; height: 28px" aria-hidden="true"></span>
      <span class="skel" style="width: 92%; height: 14px" aria-hidden="true"></span>
    </div>
    <div v-else-if="overview.kind === 'failed'" class="card td-col" role="alert">
      <div class="td-title">
        <span class="tile neg" aria-hidden="true"><NavIcon name="alert" /></span>
        <h3>Could not load the paper trader</h3>
      </div>
      <p class="t-sm t-2">{{ failureText(overview.failure) }}</p>
      <div><button type="button" class="btn btn-secondary btn-sm" @click="reloadOverview">Try again</button></div>
    </div>
    <template v-else-if="data && status">
      <p v-if="overviewQuiet" class="t-sm t-2" role="status">Could not load the paper trader. {{ failureText(overviewQuiet) }}</p>
      <section class="card td-col" aria-labelledby="mc-status-title">
        <div class="td-title">
          <span class="tile" :class="status.tone" aria-hidden="true"><NavIcon :name="status.tone === 'neg' ? 'alert' : 'coin'" /></span>
          <h2 id="mc-status-title">{{ status.label }}</h2>
        </div>
        <p class="t-sm t-2">{{ status.detail }}</p>
        <p v-if="status.kind === 'disabled'" class="t-sm t-2">To try it, the owner sets JARVIS_MEMECOIN_PAPER_ENABLED=true in Core's configuration and restarts Core (see MEMECOIN_PAPER.md in the Core repository). It stays a paper simulation.</p>
        <template v-if="data.paused">
          <p class="t-sm t-2">
            Paused since
            <time v-if="data.paused_at" :datetime="data.paused_at">{{ asOfText(data.paused_at, now) }} <span class="mono">({{ data.paused_at }})</span></time>
            <template v-else>an unknown time</template>.
          </p>
          <p class="t-sm t-2">{{ RESUME_TEXT }}</p>
        </template>
      </section>

      <section v-if="agent" class="card td-col" aria-labelledby="mc-agent">
        <div class="td-card-head">
          <h2 id="mc-agent">Claude as strategy agent</h2>
          <span class="badge" :class="agent.tone"><span class="dot" aria-hidden="true"></span>{{ agent.label }}<template v-if="agent.until"> until <time :datetime="agent.until">{{ asOfText(agent.until, now) }}</time></template></span>
        </div>
        <p class="t-sm t-2">{{ agent.detail }}</p>
        <p class="t-sm"><RouterLink to="/trading/memecoin/strategies">Strategies and Claude's decisions</RouterLink> · <RouterLink to="/trading/memecoin/copy">Copy wallets</RouterLink></p>
      </section>


      <template v-if="report">
        <p class="td-note">Strategy version {{ report.strategy_version }} · as of {{ asOfText(report.as_of, now) }} · all amounts in simulated US dollars</p>
        <div class="td-kpis">
          <div class="card td-kpi">
            <span class="t-sm t-2">Paper equity</span>
            <span class="big">{{ usd(report.equity_usd) }}</span>
            <span class="t-xs t-2">simulated stake {{ usd(report.stake_usd) }}</span>
          </div>
          <div class="card td-kpi">
            <span class="t-sm t-2">Net result</span>
            <span class="big" :class="`td-${signTone(report.pnl.net_usd)}`">{{ usd(report.pnl.net_usd, { sign: true }) }}</span>
            <span class="t-xs t-2">after fees, failed attempts and AI cost</span>
          </div>
          <div class="card td-kpi">
            <span class="t-sm t-2">Open paper positions</span>
            <span class="big">{{ report.open_positions.length }}</span>
            <span class="t-xs" :class="stuck ? 'td-neg' : 't-2'">{{ stuck ? `${stuck} stuck` : "none stuck" }}</span>
          </div>
        </div>

        <div class="td-grid">
          <section class="card td-col td-wide mc-goal" aria-labelledby="mc-goal">
            <div class="td-card-head">
              <h2 id="mc-goal">Goal</h2>
              <span class="badge">{{ formatDecimal(report.goal.multiple_target, { maxPlaces: 2 }) }}× the stake</span>
            </div>
            <template v-if="report.goal.multiple !== null">
              <div class="mc-goal-row">
                <div class="mc-now"><span class="t-sm t-2">Now</span><span class="big mc-multiple">{{ formatDecimal(report.goal.multiple, { places: 2 }) }}×</span></div>
                <div class="mc-goal-bar">
                  <div class="td-card-head t-sm">
                    <span>On the way to {{ formatDecimal(report.goal.multiple_target, { maxPlaces: 2 }) }}×</span>
                    <span class="mono t-2">{{ report.goal.reached ? "Reached on paper" : `${usd(report.goal.remaining_usd)} to go` }}</span>
                  </div>
                  <div class="td-meter mc-goal-meter" aria-hidden="true"><i :style="{ width: `${goalPct(report.goal.fraction_to_goal) ?? 0}%` }"></i></div>
                </div>
              </div>
              <p class="td-note">Progress only. Reaching it on paper triggers nothing.</p>
            </template>
            <p v-else class="t-sm t-2">No goal progress to show yet.</p>
          </section>

          <section class="card td-col" aria-labelledby="mc-pnl">
            <h2 id="mc-pnl">Result, net of every cost</h2>
            <dl class="mc-dl t-sm">
              <div><dt>Realised</dt><dd :class="`td-${signTone(report.pnl.realised_usd)}`">{{ usd(report.pnl.realised_usd, { sign: true }) }}</dd></div>
              <div><dt>Unrealised</dt><dd :class="`td-${signTone(report.pnl.unrealised_usd)}`">{{ usd(report.pnl.unrealised_usd, { sign: true }) }}</dd></div>
              <div><dt>Failed-attempt fees</dt><dd>{{ usd(report.pnl.failed_tx_fees_usd) }}</dd></div>
              <div><dt>AI cost</dt><dd>{{ usd(report.pnl.ai_cost_usd) }}</dd></div>
              <div class="total"><dt>Net</dt><dd :class="`td-${signTone(report.pnl.net_usd)}`">{{ usd(report.pnl.net_usd, { sign: true }) }}</dd></div>
            </dl>
            <p class="td-note">Fees inside each trade are already in realised and unrealised.</p>
          </section>
        </div>

        <section class="card td-tight" aria-labelledby="mc-open">
          <div class="td-card-head">
            <h2 id="mc-open">Open paper positions</h2>
            <span class="t-sm t-2">{{ report.open_positions.length ? `${report.open_positions.length} open` : "Nothing open" }}</span>
          </div>
          <p v-if="!report.open_positions.length" class="empty t-sm">No open paper positions.</p>
          <div v-else class="td-scroll" tabindex="0" role="region" aria-label="Open paper positions table">
            <table class="tbl" style="min-width: 640px">
              <thead>
                <tr><th scope="col">Token</th><th scope="col">Opened</th><th scope="col" class="r">Tokens</th><th scope="col" class="r">Cost</th><th scope="col" class="r">Value now</th><th scope="col">Exit</th></tr>
              </thead>
              <tbody>
                <tr v-for="(p, i) in report.open_positions" :key="`${p.mint}-${i}`">
                  <td><span class="mono" :title="p.mint">{{ shortMint(p.mint) }}</span><span v-if="p.strategy_version !== report.strategy_version" class="t-xs t-2 mc-sub">strategy v{{ p.strategy_version }}</span></td>
                  <td class="t-sm"><time :datetime="p.opened_at">{{ asOfText(p.opened_at, now) }}</time></td>
                  <td class="r">{{ formatDecimal(p.tokens, { maxPlaces: 6 }) }}</td>
                  <td class="r">{{ usd(p.cost_usd) }}</td>
                  <td class="r">{{ p.value_usd === null ? "No fresh price" : usd(p.value_usd) }}</td>
                  <td>
                    <span v-if="p.stuck" class="badge neg"><span class="dot" aria-hidden="true"></span>Stuck</span>
                    <span v-else-if="p.exit_failures" class="t-sm t-2">{{ plural(p.exit_failures, "failed exit", "failed exits") }}</span>
                    <span v-else class="t-sm t-2">Running</span>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>
      </template>
    </template>

    <section class="card td-col" aria-labelledby="mc-equity">
      <div class="td-card-head">
        <h2 id="mc-equity">Paper equity curve</h2>
        <span class="badge td-outline">Paper</span>
      </div>
      <p class="td-note">{{ EQUITY_NOTE }}</p>
      <div v-if="trades.kind === 'loading'" class="td-col" role="status">
        <span class="sr-only">Loading paper trades…</span>
        <span class="skel" style="width: 100%; height: 120px" aria-hidden="true"></span>
      </div>
      <p v-else-if="trades.kind === 'failed'" class="t-sm t-2">Could not load paper trades. {{ failureText(trades.failure) }}</p>
      <p v-else-if="!equity.length" class="empty t-sm">No closed paper trades yet.</p>
      <template v-else>
        <p class="t-sm">{{ equitySummary(equity) }}</p>
        <svg class="mc-curve" viewBox="0 0 600 160" preserveAspectRatio="none" role="img" :aria-label="`Paper equity curve. ${equitySummary(equity)}`">
          <line class="mc-zero" x1="0" x2="600" :y1="curve.zero" :y2="curve.zero" />
          <polyline class="mc-line" :points="curve.line" />
        </svg>
        <div class="td-card-head t-xs t-2" aria-hidden="true">
          <span>{{ asOfText(equity[0].at, now) }}</span><span>{{ asOfText(equity[equity.length - 1].at, now) }}</span>
        </div>
        <details class="mc-values">
          <summary>Show the values as a table</summary>
          <div class="td-scroll" tabindex="0" role="region" aria-label="Paper equity curve, values">
            <table class="tbl">
              <thead><tr><th scope="col">Closed</th><th scope="col" class="r">Trade net</th><th scope="col" class="r">Running net</th></tr></thead>
              <tbody>
                <tr v-for="(p, i) in equity" :key="`${p.at}-${i}`">
                  <td class="t-sm"><time :datetime="p.at">{{ asOfText(p.at, now) }}</time></td>
                  <td class="r">{{ usd(p.net, { sign: true }) }}</td>
                  <td class="r">{{ usd(p.total, { sign: true }) }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </details>
        <p v-if="tradesQuiet" class="t-sm t-2" role="status">Could not refresh paper trades. {{ failureText(tradesQuiet) }}</p>
      </template>
    </section>

    <div class="td-grid">
      <section class="card td-col" aria-labelledby="mc-exits">
        <div class="td-card-head">
          <h2 id="mc-exits">Why paper trades closed</h2>
          <span class="badge td-outline">Paper</span>
        </div>
        <p class="td-note">Newest 100 closed trades</p>
        <div v-if="trades.kind === 'loading'" class="td-col" role="status">
          <span class="sr-only">Loading paper trades…</span>
          <span class="skel" style="width: 100%; height: 14px" aria-hidden="true"></span>
        </div>
        <p v-else-if="trades.kind === 'failed'" class="t-sm t-2">Could not load paper trades. {{ failureText(trades.failure) }}</p>
        <p v-else-if="!exits.length" class="empty t-sm">No closed paper trades yet.</p>
        <template v-else>
          <p class="t-sm">{{ total(exits) }} closed · {{ flagged(exits) }} by a rug warning or a copied wallet selling</p>
          <ul class="mc-mix">
            <li v-for="r in exits" :key="r.code">
              <div class="td-card-head t-sm">
                <span class="mc-reason">{{ r.label }} <span v-if="r.flag" class="badge td-outline">{{ r.flag }}</span></span>
                <span class="mono">{{ r.count }} · {{ share(r, exits) }}%</span>
              </div>
              <div class="td-meter" aria-hidden="true"><i :class="{ over: r.flag }" :style="{ width: `${share(r, exits)}%` }"></i></div>
            </li>
          </ul>
        </template>
      </section>

      <section class="card td-col" aria-labelledby="mc-rejects">
        <div class="td-card-head">
          <h2 id="mc-rejects">Why tokens were rejected</h2>
          <span class="badge td-outline">Paper</span>
        </div>
        <p class="td-note">Newest 100 candidate decisions</p>
        <div v-if="candidates.kind === 'loading'" class="td-col" role="status">
          <span class="sr-only">Loading decisions…</span>
          <span class="skel" style="width: 100%; height: 14px" aria-hidden="true"></span>
        </div>
        <p v-else-if="candidates.kind === 'failed'" class="t-sm t-2">Could not load decisions. {{ failureText(candidates.failure) }}</p>
        <p v-else-if="!rejects.length" class="empty t-sm">No rejected tokens among the newest decisions.</p>
        <template v-else>
          <p class="t-sm">{{ total(rejects) }} of {{ decided.length }} decisions rejected · {{ flagged(rejects) }} by the rug filter</p>
          <ul class="mc-mix">
            <li v-for="r in rejects" :key="r.code">
              <div class="td-card-head t-sm">
                <span class="mc-reason">{{ r.label }} <span v-if="r.flag" class="badge td-outline">{{ r.flag }}</span></span>
                <span class="mono">{{ r.count }} · {{ share(r, rejects) }}%</span>
              </div>
              <div class="td-meter" aria-hidden="true"><i :class="{ over: r.flag }" :style="{ width: `${share(r, rejects)}%` }"></i></div>
            </li>
          </ul>
        </template>
      </section>
    </div>

    <section class="card td-tight" aria-labelledby="mc-cand">
      <div class="td-card-head">
        <h2 id="mc-cand">Candidate decisions</h2>
        <span class="t-sm t-2">newest first</span>
      </div>
      <div v-if="candidates.kind === 'loading'" class="td-col td-inline" role="status">
        <span class="sr-only">Loading decisions…</span>
        <span class="skel" style="width: 100%; height: 14px" aria-hidden="true"></span>
        <span class="skel" style="width: 85%; height: 14px" aria-hidden="true"></span>
      </div>
      <div v-else-if="candidates.kind === 'failed'" class="td-inline mc-failed" role="alert">
        <span class="t-sm">Could not load decisions. {{ failureText(candidates.failure) }}</span>
        <button type="button" class="btn btn-secondary btn-sm" @click="reloadCandidates">Try again</button>
      </div>
      <p v-else-if="!candidates.data.rows.length" class="empty t-sm">No decisions recorded yet. A decision is recorded when a token's verdict changes.</p>
      <div v-else class="td-scroll" tabindex="0" role="region" aria-label="Candidate decisions table">
        <table class="tbl" style="min-width: 720px">
          <thead>
            <tr><th scope="col">Seen</th><th scope="col">Token</th><th scope="col">Decision</th><th scope="col">Reason</th><th scope="col" class="r">Price</th><th scope="col" class="r">Liquidity</th></tr>
          </thead>
          <tbody>
            <tr v-for="c in candidates.data.rows" :key="candidateKey(c)">
              <td class="t-sm"><time :datetime="c.observed_at">{{ asOfText(c.observed_at, now) }}</time></td>
              <td><span class="mono" :title="c.mint">{{ shortMint(c.mint) }}</span></td>
              <td><span class="badge" :class="{ acc: c.verdict === 'accept' }">{{ c.verdict === "accept" ? "Accepted" : "Rejected" }}</span></td>
              <td class="t-sm mc-reason">{{ c.verdict === "accept" ? "Passed every filter" : reasonLabel(REJECT_REASONS, c.reason) }}</td>
              <td class="r">{{ formatPrice(c.price_usd, "USD") }}</td>
              <td class="r">{{ usd(c.liquidity_usd) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <template v-if="candidates.kind === 'ok'">
        <p v-if="candidatesNote" class="t-sm t-2 mc-more" role="status">Could not load decisions. {{ failureText(candidatesNote) }}</p>
        <p v-if="candidatesCapped(candidates.data)" class="td-note mc-more">Showing the newest 500 decisions.</p>
        <div v-else-if="candidates.data.next" class="mc-more">
          <button type="button" class="btn btn-secondary btn-sm" :disabled="older.loading" :aria-busy="older.loading" @click="loadOlder">
            {{ older.loading ? "Loading…" : "Load older" }}
          </button>
        </div>
      </template>
    </section>

    <section class="card td-tight" aria-labelledby="mc-trades">
      <div class="td-card-head">
        <h2 id="mc-trades">Recent paper trades</h2>
        <span class="t-sm t-2">closed, newest first</span>
      </div>
      <div v-if="trades.kind === 'loading'" class="td-col td-inline" role="status">
        <span class="sr-only">Loading paper trades…</span>
        <span class="skel" style="width: 100%; height: 14px" aria-hidden="true"></span>
        <span class="skel" style="width: 85%; height: 14px" aria-hidden="true"></span>
      </div>
      <div v-else-if="trades.kind === 'failed'" class="td-inline mc-failed" role="alert">
        <span class="t-sm">Could not load paper trades. {{ failureText(trades.failure) }}</span>
        <button type="button" class="btn btn-secondary btn-sm" @click="reloadTrades">Try again</button>
      </div>
      <p v-else-if="!trades.data.length" class="empty t-sm">No closed paper trades yet.</p>
      <div v-else class="td-scroll" tabindex="0" role="region" aria-label="Paper trades table">
        <table class="tbl" style="min-width: 720px">
          <thead>
            <tr><th scope="col">Closed</th><th scope="col">Token</th><th scope="col" class="r">Cost</th><th scope="col" class="r">Out</th><th scope="col" class="r">Exit fees</th><th scope="col" class="r">Net</th><th scope="col">Exit</th></tr>
          </thead>
          <tbody>
            <tr v-for="(t, i) in trades.data" :key="`${t.mint}-${t.closed_at}-${i}`">
              <td class="t-sm"><time :datetime="t.closed_at">{{ asOfText(t.closed_at, now) }}</time></td>
              <td><span class="mono" :title="t.mint">{{ shortMint(t.mint) }}</span></td>
              <td class="r">{{ usd(t.cost_usd) }}</td>
              <td class="r">{{ usd(t.usd_out) }}</td>
              <td class="r">{{ usd(t.exit_fees_usd) }}</td>
              <td class="r" :class="`td-${signTone(t.net_pnl_usd)}`">{{ usd(t.net_pnl_usd, { sign: true }) }}</td>
              <td class="t-sm mc-reason">{{ reasonLabel(EXIT_REASONS, t.exit_reason) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <p v-if="trades.kind === 'ok' && tradesQuiet" class="t-sm t-2 mc-more" role="status">Could not load paper trades. {{ failureText(tradesQuiet) }}</p>
    </section>
    <DevDataToggle :sets="MEME_DATA_SETS" />
  </PageShell>
</template>

<style scoped>
.mc-paper { align-items: flex-start; }
.mc-paper-text { display: flex; flex-direction: column; gap: 2px; flex: 1 1 420px; min-width: 0; }
.mc-paper-title { color: var(--accent-text); }
.mc-gate { flex: 1 1 100%; display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.mc-gate-title { font-weight: 600; }
.mc-meters { display: flex; flex-wrap: wrap; gap: 12px 20px; }
.mc-meter { flex: 1 1 200px; display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.mc-confirm { box-shadow: var(--shadow-border), 0 0 0 2px var(--focus-ring); }
.mc-list { margin: 0; padding-left: 18px; display: flex; flex-direction: column; gap: 4px; line-height: 1.55; }
.mc-actions { display: flex; gap: 8px; flex-wrap: wrap; }
.mc-goal { gap: 16px; }
.mc-goal-row { display: flex; flex-wrap: wrap; gap: 24px; align-items: flex-end; }
.mc-now { display: flex; flex-direction: column; }
.mc-multiple { font-size: 40px; overflow-wrap: anywhere; }
.mc-goal-bar { flex: 1 1 220px; display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.mc-goal-meter { height: 10px; border-radius: 5px; }
.mc-dl { margin: 0; display: flex; flex-direction: column; gap: 6px; }
.mc-dl > div { display: flex; justify-content: space-between; gap: 12px; }
.mc-dl dt { color: var(--text-secondary); }
.mc-dl dd { margin: 0; font-variant-numeric: tabular-nums; text-align: right; overflow-wrap: anywhere; }
.mc-dl .total { padding-top: 6px; border-top: 1px solid var(--separator); font-weight: 600; }
.mc-dl .total dt { color: var(--text-primary); }
.mc-failed { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.mc-sub { display: block; margin-top: 2px; }
.mc-reason { min-width: 160px; overflow-wrap: anywhere; }
.mc-more { margin: 12px 0 0; }
.mc-curve { display: block; width: 100%; height: 160px; }
.mc-zero { stroke: var(--border-strong); stroke-width: 1; stroke-dasharray: 4 4; vector-effect: non-scaling-stroke; }
.mc-line { fill: none; stroke: var(--chart-accent); stroke-width: 2; stroke-linejoin: round; vector-effect: non-scaling-stroke; }
.mc-values summary { width: max-content; cursor: pointer; font-size: 12px; color: var(--text-secondary); }
.mc-values .td-scroll { max-height: 280px; overflow: auto; margin-top: 8px; }
.mc-mix { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 10px; }
.mc-mix li { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
</style>
