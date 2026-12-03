package com.hawkeynl.jarvis.network

import java.math.BigDecimal
import java.math.RoundingMode
import java.time.Instant
import java.time.ZoneId
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

// Memecoin PAPER trader (desktop src/memecoin.ts): the read contract, response guards, status
// selection and the pause call's outcome. Pure, so tests load it directly. Formatters and
// decimal rules come from Trading.kt.
//
//   GET  /v1/trading/meme/overview          -> MemeOverview (raw shape below)
//   GET  /v1/trading/meme/candidates?limit=&before=
//        -> { candidates: Candidate[], next_before?: cursor } (next_before only when older
//           rows exist; older Core never sends it)
//   GET  /v1/trading/meme/trades?limit=     -> { trades: ClosedTrade[] }
//   POST /v1/trading/meme/pause             -> { paused: true }
// It is a simulation: no wallet, no signer, no execution path. The pause only stops new paper
// entries; exits keep running. Resuming is configuration-only on the Home Node, so this app
// has no resume action.

data class OpenPosition(
    val mint: String, val strategyVersion: Long, val tokens: String, val costUsd: String,
    /** Executable value along the pool curve; null without a fresh mark. */
    val valueUsd: String?, val openedAt: String, val exitFailures: Long,
    /** Exits stopped after repeated failures; the position keeps its slot. */
    val stuck: Boolean,
)

data class Gate(
    val closedTrades: Long, val minClosedTrades: Long, val durationDays: Long, val minDurationDays: Long,
    val tradingDays: Long, val minTradingDays: Long, val netResultUsd: String, val netExpectancyUsd: String,
    val enoughTrades: Boolean, val enoughTime: Boolean, val enoughDays: Boolean, val positiveExpectancy: Boolean, val passed: Boolean,
)

/** All but [multipleTarget] null until there is progress to report. */
data class Goal(val multipleTarget: String, val multiple: String?, val fractionToGoal: String?, val remainingUsd: String?, val reached: Boolean?)

data class Pnl(val realisedUsd: String, val unrealisedUsd: String, val failedTxFeesUsd: String, val aiCostUsd: String, val netUsd: String)

/** The trader's report; Core sends it only once a tick has produced one. */
data class MemeReport(
    val strategyVersion: Long, val asOf: String, val stakeUsd: String, val equityUsd: String, val pnl: Pnl,
    val openPositions: List<OpenPosition>, val gate: Gate, val goal: Goal,
)

/** Claude's call budget; Core sends it only when the paper profile has an agent section. */
data class AgentBudget(
    val calling: Boolean, val callsLastHour: Long, val callsLastDay: Long, val maxCallsPerHour: Long, val maxCallsPerDay: Long,
    val lastCallAt: String?,
    /** Three invalid replies in a row pause decisions. */
    val pausedUntil: String?,
    /** A plan limit backs every call off. */
    val backoffUntil: String?,
)

data class MemeOverview(
    val enabled: Boolean, val running: Boolean, val paused: Boolean, val pausedAt: String?,
    /** A fixed reason from Core, never error detail. */
    val lastError: String?, val agent: AgentBudget?, val report: MemeReport?,
)

data class Candidate(
    val mint: String, val observedAt: String, val strategyVersion: Long, val accepted: Boolean, val reason: String?,
    val priceUsd: String?, val liquidityUsd: String?,
)

data class ClosedTrade(
    val mint: String, val strategyVersion: Long, val tokens: String, val costUsd: String, val openedAt: String, val closedAt: String,
    val usdOut: String, val exitFeesUsd: String, val netPnlUsd: String, val exitReason: String,
)

/** Rows asked for Claude's decisions; Core allows 1..100. The charted lists use [MEME_CHART_LIMIT]. */
const val MEME_LIST_LIMIT = 50

object MemeLimits {
    const val POSITIONS = 100
    const val LIST = 100
    const val TEXT = 200
    const val MINT = 64
}

// ---- response guards ----------------------------------------------------
// Fail closed: anything that is not exactly Core's shape, or claims a mode other than
// "paper", is an error state, never a partly drawn screen.

private val MINT = Regex("^[1-9A-HJ-NP-Za-km-z]+$")

internal fun JsonObject.has(key: String) = this[key] != null && this[key] != JsonNull
internal fun JsonObject.time(key: String): String = str(key, 64).also { require(isoMillis(it) != null) }
internal fun JsonObject.optTime(key: String): String? = optStr(key, 64)?.also { require(isoMillis(it) != null) }
internal fun JsonObject.dec(key: String): String = str(key, 64).also { require(decimalSign(it) != null) }
internal fun JsonObject.optDec(key: String): String? = optStr(key, 64)?.also { require(decimalSign(it) != null) }
internal fun JsonObject.mint(key: String): String = str(key, MemeLimits.MINT).also { require(MINT.matches(it)) }
internal fun JsonObject.optMint(key: String): String? = optStr(key, MemeLimits.MINT)?.also { require(MINT.matches(it)) }

private fun parsePosition(x: JsonElement): OpenPosition {
    val p = x.obj()
    return OpenPosition(p.mint("mint"), p.int("strategy_version"), p.dec("tokens"), p.dec("cost_usd"), p.optDec("value_usd"), p.time("opened_at"), p.int("exit_failures"), p.bool("stuck"))
}

private fun parseGate(x: JsonElement?): Gate {
    val g = x.obj()
    return Gate(
        g.int("closed_trades"), g.int("min_closed_trades"), g.int("duration_days"), g.int("min_duration_days"),
        g.int("trading_days"), g.int("min_trading_days"), g.dec("net_result_usd"), g.dec("net_expectancy_usd"),
        g.bool("enough_trades"), g.bool("enough_time"), g.bool("enough_days"), g.bool("positive_expectancy"), g.bool("passed"),
    )
}

private fun parseAgent(x: JsonElement?): AgentBudget? {
    if (x == null || x == JsonNull) return null
    val a = x.obj()
    return AgentBudget(
        a.bool("calling"), a.int("calls_last_hour"), a.int("calls_last_day"), a.int("max_calls_per_hour"), a.int("max_calls_per_day"),
        a.optTime("last_call_at"), a.optTime("paused_until"), a.optTime("backoff_until"),
    )
}

fun readOverview(x: JsonElement): MemeOverview? = guarded {
    val o = x.obj()
    require(o.optStr("mode") == "paper")
    val status = MemeOverview(
        o.bool("enabled"), o.bool("running"), o.bool("paused"), o.optTime("paused_at"), o.optStr("last_error", MemeLimits.TEXT),
        parseAgent(o["agent"]), null,
    )
    // Core adds the report fields together, or none of them.
    if ("as_of" !in o && "strategy_version" !in o) return@guarded status
    val pnl = o["pnl"].obj()
    val goal = o["goal"].obj()
    status.copy(
        report = MemeReport(
            o.int("strategy_version"), o.time("as_of"), o.dec("stake_usd"), o.dec("equity_usd"),
            Pnl(pnl.dec("realised_usd"), pnl.dec("unrealised_usd"), pnl.dec("failed_tx_fees_usd"), pnl.dec("ai_cost_usd"), pnl.dec("net_usd")),
            o.array("open_positions", MemeLimits.POSITIONS).map(::parsePosition), parseGate(o["gate"]),
            Goal(goal.dec("multiple_target"), goal.optDec("multiple"), goal.optDec("fraction_to_goal"), goal.optDec("remaining_usd"),
                if (goal.has("reached")) goal.bool("reached") else null),
        ),
    )
}

fun readCandidates(x: JsonElement): List<Candidate>? = guarded {
    x.obj().array("candidates", MemeLimits.LIST).map {
        val c = it.obj()
        val accepted = when (c.optStr("verdict")) {
            "accept" -> true.also { require(!c.has("reason")) }
            "reject" -> false
            else -> throw IllegalArgumentException()
        }
        Candidate(
            c.mint("mint"), c.time("observed_at"), c.int("strategy_version"), accepted, if (accepted) null else c.str("reason", 64),
            c.optDec("price_usd"), c.optDec("liquidity_usd"),
        )
    }
}

/** Rows of candidate decisions kept on screen across "Load older" pages. */
const val CANDIDATE_CAP = 500

data class CandidatePage(val rows: List<Candidate>, val next: String?)

private val CURSOR = Regex("^[A-Za-z0-9._~:-]{1,128}$")

/** Core's opaque paging cursor. Anything else means "no more pages". */
fun isCursor(x: String?): Boolean = x != null && CURSOR.matches(x)

fun readCandidatePage(x: JsonElement): CandidatePage? {
    val rows = readCandidates(x) ?: return null
    val next = ((x as JsonObject)["next_before"] as? JsonPrimitive)?.takeIf { it.isString }?.content
    return CandidatePage(rows, next?.takeIf(::isCursor))
}

private fun Candidate.key() = Triple(mint, observedAt, strategyVersion)

fun candidatesCapped(p: CandidatePage) = p.rows.size >= CANDIDATE_CAP

/** Append an older page: drop rows already shown, keep at most [CANDIDATE_CAP] and stop
 *  paging once the cap is reached. */
fun appendCandidates(have: CandidatePage, page: CandidatePage): CandidatePage {
    val seen = have.rows.mapTo(HashSet()) { it.key() }
    val rows = (have.rows + page.rows.filter { seen.add(it.key()) }).take(CANDIDATE_CAP)
    return CandidatePage(rows, if (rows.size >= CANDIDATE_CAP) null else page.next)
}

/** Merge a fresh first page into what is shown: new rows go on top, loaded older pages and
 *  their cursor stay. At the cap the oldest rows are trimmed and paging ends. A fresh page
 *  with no overlap and more pages behind it leaves a gap: start over from it. */
fun prependCandidates(have: CandidatePage, page: CandidatePage): CandidatePage {
    val seen = have.rows.mapTo(HashSet()) { it.key() }
    val fresh = page.rows.filter { seen.add(it.key()) }
    if (have.rows.isEmpty() || (page.next != null && fresh.size == page.rows.size)) return page
    val rows = (fresh + have.rows).take(CANDIDATE_CAP)
    return CandidatePage(rows, if (rows.size >= CANDIDATE_CAP) null else have.next)
}

/** One read's state on a memecoin page. */
sealed interface MemeRead<out T> {
    data object Loading : MemeRead<Nothing>
    data class Failed(val failure: MemeFailure) : MemeRead<Nothing>
    data class Ok<T>(val data: T) : MemeRead<T>
}

data class Settled<T>(val state: MemeRead<T>, val quiet: MemeFailure?)

/** Settle a finished read. With [keep], a failure over shown data keeps it (reported as
 *  `quiet`); a success is merged with [merge] when given, else replaces it. */
fun <T> settleRead(have: MemeRead<T>, next: MemeRead<T>, keep: Boolean, merge: ((T, T) -> T)? = null): Settled<T> {
    if (have !is MemeRead.Ok) return Settled(next, null)
    if (next is MemeRead.Failed) return if (keep) Settled(have, next.failure) else Settled(next, null)
    if (next is MemeRead.Ok && merge != null) return Settled(MemeRead.Ok(merge(have.data, next.data)), null)
    return Settled(next, null)
}

/** Append an older page fetched from cursor [before], only while that cursor is still the
 *  shown one (a refresh or reset may have moved on). */
fun appendOlder(have: MemeRead<CandidatePage>, before: String, page: CandidatePage): MemeRead<CandidatePage> =
    if (have is MemeRead.Ok && have.data.next == before) MemeRead.Ok(appendCandidates(have.data, page)) else have

// ---- auto-refresh -------------------------------------------------------

/** The trader ticks every 60 s; the page follows while it is in view. */
const val AUTO_REFRESH_MS = 60_000L

/** Run [refresh] every [everyMs] while active; one loop, so never two at once. Becoming
 *  active again refreshes once, then restarts the timer; the first activation does not,
 *  because the page has just loaded. Inactive cancels the loop. */
class AutoRefresher(private val scope: CoroutineScope, private val everyMs: Long = AUTO_REFRESH_MS, private val refresh: suspend () -> Unit) {
    private var loop: kotlinx.coroutines.Job? = null
    private var started = false

    /** Call whenever visibility or the lock changes; false also stops it. */
    fun setActive(on: Boolean) {
        if (on == (loop != null)) return
        if (!on) {
            loop?.cancel()
            loop = null
            return
        }
        val now = started
        started = true
        loop = scope.launch {
            if (now) tick()
            while (true) {
                delay(everyMs)
                tick()
            }
        }
    }

    /** One refresh; an exception ends neither the loop nor the app. */
    private suspend fun tick() {
        try {
            refresh()
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            // The reads keep their own failure state.
        }
    }
}

private val HHMM = DateTimeFormatter.ofPattern("HH:mm")

/** "Updated 14:05", in local time. */
fun updatedText(millis: Long, zone: ZoneId = ZoneId.systemDefault()): String = "Updated ${HHMM.format(Instant.ofEpochMilli(millis).atZone(zone))}"

fun readTrades(x: JsonElement): List<ClosedTrade>? = guarded {
    x.obj().array("trades", MemeLimits.LIST).map {
        val t = it.obj()
        ClosedTrade(
            t.mint("mint"), t.int("strategy_version"), t.dec("tokens"), t.dec("cost_usd"), t.time("opened_at"), t.time("closed_at"),
            t.dec("usd_out"), t.dec("exit_fees_usd"), t.dec("net_pnl_usd"), t.str("exit_reason", 64),
        )
    }
}

// ---- status -------------------------------------------------------------

enum class MemeTone { NEUTRAL, ACCENT, NEGATIVE }

enum class MemeStatusKind { DISABLED, STOPPED, PAUSED, HALTED, STARTING, RUNNING }
data class MemeStatus(val kind: MemeStatusKind, val label: String, val tone: MemeTone, val detail: String)

/** One honest headline for the trader, most restrictive first: off, not running, paused, last
 *  tick stopped, no report yet, running. */
fun memeStatus(o: MemeOverview): MemeStatus = when {
    !o.enabled -> MemeStatus(
        MemeStatusKind.DISABLED, "Off", MemeTone.NEUTRAL,
        "Paper trading is off, which is the default. Only the owner can turn it on, in Core's configuration on the Home Node; this app cannot.",
    )
    !o.running -> MemeStatus(
        MemeStatusKind.STOPPED, "Not running", MemeTone.NEGATIVE,
        o.lastError?.let { "$it." } ?: "Paper trading is turned on, but the trader is not running. The Core log says why.",
    )
    // A failing tick also stops exits, so do not claim they run.
    o.paused -> MemeStatus(
        MemeStatusKind.PAUSED, "Paused", MemeTone.NEGATIVE,
        o.lastError?.let {
            "No new paper entries. The last tick also stopped: $it. Open paper positions may not be valued or exited until it recovers; the Core log has the details."
        } ?: "No new paper entries. Open paper positions are still valued and exited.",
    )
    o.lastError != null -> MemeStatus(
        MemeStatusKind.HALTED, "Tick stopped", MemeTone.NEGATIVE,
        "The last tick stopped: ${o.lastError}. Core tries again every minute; the Core log has the details.",
    )
    o.report == null -> MemeStatus(
        MemeStatusKind.STARTING, "Starting", MemeTone.NEUTRAL, "The trader is running but has not reported yet. A tick runs every minute.",
    )
    else -> MemeStatus(
        MemeStatusKind.RUNNING, "Running · paper", MemeTone.ACCENT, "Simulating on read-only market data. Exits and entries run every minute.",
    )
}

enum class AgentStatusKind { OFF, STOPPED, PAUSED, BACKOFF, CALLING, ACTIVE }
data class AgentStatus(val kind: AgentStatusKind, val label: String, val tone: MemeTone, val detail: String, val until: String?)

private fun later(t: String?, now: Long) = t != null && (isoMillis(t) ?: Long.MIN_VALUE) > now

/** Claude's state as the strategy agent, most restrictive first: off, stopped by the trader's
 *  state, paused after invalid replies, backing off after a plan limit, calling, active. Code
 *  exits run in every state. */
fun agentStatus(o: MemeOverview, now: Long): AgentStatus {
    val a = o.agent ?: return AgentStatus(
        AgentStatusKind.OFF, "Off", MemeTone.NEUTRAL,
        "Claude does not decide. Each enabled strategy enters on its own signal. The paper profile's agent section on the Home Node turns Claude on.", null,
    )
    val exits = "Code exits (stop loss, trailing stop, take profit, liquidity drop, time stop) keep running."
    if (!o.enabled || !o.running || o.paused) {
        return AgentStatus(
            AgentStatusKind.STOPPED, "Not deciding", MemeTone.NEUTRAL,
            "The trader is ${if (o.paused) "paused" else "not running"}, so Claude makes no new calls. $exits", null,
        )
    }
    if (later(a.pausedUntil, now)) {
        return AgentStatus(AgentStatusKind.PAUSED, "Paused", MemeTone.NEGATIVE, "Three invalid replies in a row paused Claude's decisions. $exits", a.pausedUntil)
    }
    if (later(a.backoffUntil, now)) {
        return AgentStatus(AgentStatusKind.BACKOFF, "Backing off", MemeTone.NEGATIVE, "A plan limit was hit, so calls wait. $exits", a.backoffUntil)
    }
    val budget = "${a.callsLastHour} of ${a.maxCallsPerHour} calls this hour, ${a.callsLastDay} of ${a.maxCallsPerDay} in the last day."
    if (a.calling) return AgentStatus(AgentStatusKind.CALLING, "Deciding now", MemeTone.ACCENT, "A call is running. $budget", null)
    return AgentStatus(AgentStatusKind.ACTIVE, "Active", MemeTone.ACCENT, "Claude decides paper entries and early exits, at most every 15 minutes. $budget", null)
}

/** How old the report is when that is past the stale limit; else null. */
fun reportAge(o: MemeOverview, now: Long): Long? {
    val report = o.report ?: return null
    val age = isoMillis(report.asOf)?.let { now - it } ?: Long.MAX_VALUE
    return age.takeIf { it > STALE_AFTER_MS }
}

fun stuckCount(o: MemeOverview): Int = o.report?.openPositions?.count { it.stuck } ?: 0

/** The trading desk's memecoin pot card (desktop memePotSummary). Paper money: shown on its own
 *  and never added to net worth. [state] is the trader's state as text ("Running", "Paused",
 *  "Off"; the card's badge already says paper) with its [tone]. [figures] is null when there is
 *  nothing to show (off, no report yet, or no answer); [quiet] then says why in one line. */
data class MemePotSummary(val state: String, val tone: MemeTone, val quiet: String?, val figures: MemePotFigures?)

/** [net] carries its sign as text ("Net +$20.12"); [netSign] only picks a colour. [asOf] is
 *  "as of 10:42" when the report is older than STALE_AFTER_MS, else null. */
data class MemePotFigures(
    val equity: String, val stake: String, val net: String, val netSign: Int, val positions: String, val gate: String, val asOf: String?,
)

/** Summary for the pot card; [o] null when the overview could not be read. */
fun memePotSummary(o: MemeOverview?, now: Long = System.currentTimeMillis()): MemePotSummary {
    if (o == null) return MemePotSummary("Unavailable", MemeTone.NEUTRAL, "Paper trader status unavailable right now.", null)
    val status = memeStatus(o)
    val state = if (status.kind == MemeStatusKind.RUNNING) "Running" else status.label
    if (!o.enabled) return MemePotSummary(state, status.tone, "Paper trading is off.", null)
    // Keep the state: "Not running" or "Tick stopped" must not read as "Starting".
    val r = o.report ?: return MemePotSummary(state, status.tone, "$state · no paper report yet.", null)
    val open = r.openPositions.size
    val stuck = stuckCount(o)
    val g = r.gate
    val positions = (if (open == 0) "No open positions" else if (open == 1) "1 open position" else "$open open positions") +
        (if (stuck > 0) " · $stuck stuck" else "")
    val gate = when {
        g.passed -> "Gate passed · ${g.closedTrades} closed trades"
        g.closedTrades == 0L -> "Gate: no closed trades yet, needs ${g.minClosedTrades}"
        g.closedTrades < g.minClosedTrades -> "Gate: ${g.closedTrades} of ${g.minClosedTrades} closed trades"
        // Enough trades, but time, trading days or expectancy still short.
        else -> "Gate not passed · ${g.closedTrades} of ${g.minClosedTrades} closed trades"
    }
    return MemePotSummary(
        state, status.tone, null,
        MemePotFigures(
            usd(r.equityUsd), "Stake ${usd(r.stakeUsd)}", "Net ${usd(r.pnl.netUsd, sign = true)}", decimalSign(r.pnl.netUsd) ?: 0,
            positions, gate, reportAge(o, now)?.let { "as of ${asOfText(r.asOf, now)}" },
        ),
    )
}

const val RESUME_TEXT =
    "Resuming is configuration-only, on the Home Node: copy the paused-at time into JARVIS_MEMECOIN_PAPER_RESUME_PAUSED_AT in core.env and restart Core. This app cannot resume."

// ---- read failures ------------------------------------------------------

enum class MemeFailure { NO_API, UNREACHABLE, SIGNIN, UNAVAILABLE, FAILED }

fun memeFailure(result: ApiResult<*>): MemeFailure = when {
    result is ApiResult.Unreachable -> MemeFailure.UNREACHABLE
    result == ApiResult.Unauthorized -> MemeFailure.SIGNIN
    result is ApiResult.HttpError -> when (result.status) {
        404, 405, 501 -> MemeFailure.NO_API
        401 -> MemeFailure.SIGNIN
        503 -> MemeFailure.UNAVAILABLE
        else -> MemeFailure.FAILED
    }
    else -> MemeFailure.FAILED
}

fun memeFailureText(f: MemeFailure): String = when (f) {
    MemeFailure.NO_API -> "This Core has no memecoin paper trader yet. Update Core on your Home Node."
    MemeFailure.UNREACHABLE -> "No answer from your Home Node. Check the connection."
    MemeFailure.SIGNIN -> "Your session is not valid. Sign this device in again."
    MemeFailure.UNAVAILABLE -> "Core could not read the paper trader's data just now. Try again in a minute."
    MemeFailure.FAILED -> "Core returned an answer this app does not understand, or an error. Try again later."
}

// ---- pause --------------------------------------------------------------

/** The outcome of a pause or a disable: when, and whether it holds. [status] 503 means Core
 *  acted in memory but did not save it. */
data class WriteOutcome(val ok: Boolean, val at: String, val message: String? = null, val status: Int? = null)

private val CLOCK = DateTimeFormatter.ofPattern("HH:mm:ss").withZone(ZoneOffset.UTC)

/** "10:42:18 UTC", to match Core's audit log. */
fun clock(millis: Long): String = "${CLOCK.format(Instant.ofEpochMilli(millis))} UTC"

/** Word the pause's outcome for the owner. Every message says when, what Core answered and
 *  whether the pause is in effect, so it can be matched with Core's audit log (event
 *  memecoin.paper.pause). It succeeds only on Core's confirmation. */
fun pauseOutcome(result: ApiResult<JsonElement>, at: String): WriteOutcome = when (result) {
    is ApiResult.Success ->
        if ((result.value as? JsonObject)?.get("paused") == JsonPrimitive(true)) WriteOutcome(true, at)
        else WriteOutcome(false, at, "Core answered at $at, but did not confirm the pause. Reload the status to check it.")
    is ApiResult.Unreachable ->
        WriteOutcome(false, at, "No answer from the Home Node at $at. It is unknown whether the pause arrived; reload the status before trying again.")
    ApiResult.Unauthorized -> WriteOutcome(false, at, signinRefused("Pause", at))
    is ApiResult.HttpError -> when (result.status) {
        401 -> WriteOutcome(false, at, signinRefused("Pause", at))
        503 -> WriteOutcome(
            false, at,
            "Pause not saved at $at (HTTP 503): Core stopped new entries, but could not store the pause, so a restart would undo it. Pause again until it is confirmed.",
            503,
        )
        404, 405, 501 -> WriteOutcome(false, at, "Pause not available at $at (HTTP ${result.status}): this Core has no memecoin pause, so nothing changed.")
        else -> WriteOutcome(false, at, "Pause failed at $at (HTTP ${result.status}). The pause is not confirmed; try again.")
    }
    // A 2xx whose answer is oversized or unreadable: the pause may have landed.
    is ApiResult.InvalidResponse -> unconfirmedOutcome(at)
}

/** A pause or disable whose answer never came back to this page: the sign-in changed, the app
 *  locked, or the page was left while it ran. It may have landed. */
fun unconfirmedOutcome(at: String): WriteOutcome = WriteOutcome(false, at, "Sent at $at but not confirmed; reload to check.")

private fun signinRefused(what: String, at: String) =
    "$what refused at $at (HTTP 401): your session is not valid, so nothing changed. Sign this device in again, then ${what.lowercase()} again."

// ---- display --------------------------------------------------------------

/** "7xKX…gAsU": a mint is long and unreadable. */
fun shortMint(mint: String): String = if (mint.length > 12) "${mint.take(4)}…${mint.takeLast(4)}" else mint

/** Dollars; amounts below a cent keep their digits so a fee never reads $0.00. */
fun usd(value: String?, sign: Boolean = false): String {
    val n = chartNumber(value)
    val frac = value?.substringAfter('.', "")?.trimEnd('0')?.length ?: 0
    val tiny = n != null && n != 0.0 && kotlin.math.abs(n) < 0.01
    return formatMoney(value, "USD", sign = sign, places = if (tiny) minOf(8, maxOf(2, frac)) else 2)
}

/** Share of a minimum reached, 0..100, for a meter. */
fun progressPct(have: Long, need: Long): Double = if (need <= 0) 100.0 else (have * 100.0 / need).coerceIn(0.0, 100.0)

/** fraction_to_goal (0..1 as a decimal string) as 0..100; null when unknown. */
fun goalPct(fraction: String?): Double? = chartNumber(fraction)?.let { (it * 100).coerceIn(0.0, 100.0) }

val REJECT_REASONS = mapOf(
    "data_unavailable" to "Market data unavailable",
    "stale_snapshot" to "Market data too old",
    "invalid_snapshot" to "Market data inconsistent",
    "denied" to "On the deny list",
    "mint_authority_active" to "Mint authority still active",
    "freeze_authority_active" to "Freeze authority still active",
    "unknown_extension" to "Unknown token extension",
    "extension_not_allowed" to "Token extension not allowed",
    "extension_authority_active" to "Extension authority active",
    "lp_not_secured" to "Liquidity not locked or burned",
    "lp_unlocks_too_soon" to "Liquidity unlocks too soon",
    "liquidity_too_low" to "Liquidity too low",
    "pool_too_young" to "Pool too young",
    "holder_concentration_too_high" to "Top holders own too much",
    "no_sell_route" to "No route to sell",
    "sell_impact_too_high" to "Selling moves the price too much",
    "creator_holds_too_much" to "Creator holds too much",
    "bundled_launch" to "Bundled launch",
    "creator_selling" to "Creator selling",
)

val EXIT_REASONS = mapOf(
    "liquidity_drop" to "Liquidity dropped",
    "stop_loss" to "Stop loss",
    "take_profit" to "Take profit",
    "time_stop" to "Time stop",
    "trailing_stop" to "Trailing stop",
    "agent_exit" to "Exited by Claude",
    "leader_exit" to "Copied wallet sold",
    "rug_exit" to "Rug warning",
)

/** Why a copy wallet's swap was not copied. */
val COPY_SKIP_REASONS = mapOf(
    "price_ran" to "Price moved up before our fill",
    "stale" to "Signal too old",
    "leader_already_out" to "Leader already sold",
    "small_leader" to "Leader's trade too small",
    "queue_full" to "Signal queue full",
    "filter" to "Failed the token filters",
    "caps" to "Risk limit reached",
    "paused" to "Trading paused",
    "disabled" to "Copying disabled",
)

/** Why a copy wallet was dropped. */
val COPY_DROP_REASONS = mapOf(
    "drawdown" to "Drawdown too deep",
    "losing_streak" to "Losing streak",
    "rug_exposure" to "Copies hit rug exits",
    "front_runs_copiers" to "Front-runs copiers",
    "too_fast" to "Holds too briefly to copy",
    "inactive" to "Inactive",
    "clustered" to "Trades in step with a better wallet",
    "claude_review" to "Dropped after Claude review",
)

val COPY_WALLET_STATUSES = mapOf(
    "candidate" to "Candidate",
    "probation" to "On probation",
    "followed" to "Followed",
    "dropped" to "Dropped",
)

val COPY_WALLET_SOURCES = mapOf(
    "owner" to "Added by you",
    "discovered" to "Discovered",
)

/** A known code's label; an unknown one is shown as its code, marked as such. */
fun reasonLabel(labels: Map<String, String>, code: String?): String = if (code == null) DASH else labels[code] ?: "Other ($code)"

// ---- charts -------------------------------------------------------------------
// Paper money only: never added to net worth or mixed with real amounts.

/** Rows the charts read (Core's maximum), so each chart covers a known window. */
const val MEME_CHART_LIMIT = 100
const val EQUITY_NOTE = "Newest 100 closed trades · excludes AI and failed-transaction costs"

/** One closed trade on the curve; [total] is the exact running net. The curve itself starts at
 *  0, before the first trade. */
data class EquityPoint(val at: String, val net: String, val total: String)

/** Running sum of net_pnl_usd, oldest close first, summed exactly. Trades that closed at the
 *  same time keep the order Core sent them in (newest first, sortedBy is stable); Core breaks no
 *  such ties, so they may swap between reads, which never changes the final total. */
fun equitySeries(trades: List<ClosedTrade>): List<EquityPoint> {
    var sum = BigDecimal.ZERO
    return trades.sortedBy { isoMillis(it.closedAt) ?: 0L }.map {
        sum += it.netPnlUsd.trim().toBigDecimalOrNull() ?: BigDecimal.ZERO
        EquityPoint(it.closedAt, it.netPnlUsd, sum.toPlainString())
    }
}

/** The running net in cents for drawing, rounded half away from zero like [usd]. */
fun equityCents(total: String): String = BigDecimal(total).setScale(2, RoundingMode.HALF_UP).toPlainString()

/** The largest fall from a running peak, exactly; the peak starts at 0. */
fun maxDrawdown(points: List<EquityPoint>): String {
    var peak = BigDecimal.ZERO
    var worst = BigDecimal.ZERO
    for (p in points) {
        val v = BigDecimal(p.total)
        peak = peak.max(v)
        if (peak - v > worst) worst = peak - v
    }
    return worst.toPlainString()
}

/** "12 closed trades: net +$4.20, max drawdown $3.10". */
fun equitySummary(points: List<EquityPoint>): String {
    if (points.isEmpty()) return "No closed paper trades yet."
    val n = points.size
    return "$n closed ${if (n == 1) "trade" else "trades"}: net ${usd(points.last().total, sign = true)}, max drawdown ${usd(maxDrawdown(points))}"
}

/** Exit codes called out in text as well as colour. */
val EXIT_FLAGS = mapOf("rug_exit" to "Rug", "leader_exit" to "Copy")

/** The rug filter's reject codes. */
val REJECT_FLAGS = mapOf("creator_holds_too_much" to "Rug filter", "bundled_launch" to "Rug filter", "creator_selling" to "Rug filter")

data class ReasonCount(val code: String, val label: String, val count: Int, val flag: String?)

/** Codes counted, most frequent first, then by label; unknown codes keep their code. */
fun reasonCounts(codes: List<String>, labels: Map<String, String>, flags: Map<String, String> = emptyMap()): List<ReasonCount> =
    codes.groupingBy { it }.eachCount().map { (code, count) -> ReasonCount(code, reasonLabel(labels, code), count, flags[code]) }
        .sortedWith(compareByDescending<ReasonCount> { it.count }.thenBy { it.label })

/** Net result per strategy for bars around zero: [share] is -1..1 of the largest |net|. */
data class StrategyBar(val strategy: Strategy, val net: Double, val share: Double)

/** Best first, ties by id. */
fun strategyBars(list: List<Strategy>): List<StrategyBar> {
    val nets = list.map { it to (chartNumber(it.performance.netUsd) ?: 0.0) }
    val max = nets.maxOfOrNull { kotlin.math.abs(it.second) } ?: 0.0
    return nets.map { (s, net) -> StrategyBar(s, net, if (max > 0) net / max else 0.0) }
        .sortedWith(compareByDescending<StrategyBar> { it.net }.thenBy { it.strategy.id })
}
