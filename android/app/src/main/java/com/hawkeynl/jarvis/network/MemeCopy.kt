package com.hawkeynl.jarvis.network

import java.math.BigDecimal
import java.math.RoundingMode
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

// Memecoin PAPER copy wallets (as on desktop and iOS): the read contract, the response
// guards and the display helpers. Pure, so tests load it.
//
//   GET /v1/trading/meme/copy/wallets             -> { enabled, budget?, insider_gate_evaluated?, thresholds?, wallets }
//   GET /v1/trading/meme/copy/wallets/{address}   -> CopyWallet + { signals }
//   GET /v1/trading/meme/copy/signals?limit=      -> { signals }
// Realtime `trading.meme.copy_wallet_changed` (no fields) asks for a reload.

data class CopyBudget(val used: Long, val limit: Long, val throttled: Boolean)

/** The thresholds Core applies, so the app hard-codes none; each null when Core leaves it out. */
data class CopyThresholds(
    val minLeaderHoldSecs: Long? = null, val minShadowSignals: Long? = null, val medianReturnAboveBps: Long? = null,
    val maxMedianLatenessBps: Long? = null, val dropDrawdownUsd: String? = null, val dropLosingStreak: Long? = null,
)

/** One copy wallet. The leader's own numbers: round trips, mints, active days, median hold and
 *  return. Our paper copies of it: shadow signals, median lateness, net, drawdown, losing streak. */
data class CopyWallet(
    val address: String, val source: String, val status: String,
    /** Only the owner's device signature clears it; `changedBy == "claude"` is Claude's pause. */
    val disabledByOwner: Boolean, val dropReason: String?, val score: String?,
    val roundTrips: Long, val mints: Long, val activeDays: Long,
    val medianHoldSecs: Long?, val medianReturnBps: Long?, val medianLatenessBps: Long?, val shadowSignals: Long,
    val netPnlUsd: String?, val maxDrawdownUsd: String?, val profitFactor: String?, val losingStreak: Long,
    val lastTradeAt: String?, val scoredAt: String?, val changedAt: String, val changedBy: String,
)

data class CopyWallets(
    /** The paper profile has a `copy` section and the follower runs. */
    val enabled: Boolean, val insiderGateEvaluated: Boolean?, val budget: CopyBudget?, val thresholds: CopyThresholds?,
    val wallets: List<CopyWallet>,
)

data class CopySignal(
    val id: String, val wallet: String, val mint: String, val side: String, val leaderAt: String, val detectedAt: String,
    val fillAt: String?, val leaderPriceUsd: String, val ourPriceUsd: String?, val latenessBps: Long?, val outcome: String,
    val skipReason: String?, val tripId: String?, val strategyVersion: Long,
)

data class CopyWalletDetail(val wallet: CopyWallet, val signals: List<CopySignal>)

/** Copy signals asked for on the list page; Core allows 1..200. */
const val COPY_SIGNALS_LIMIT = 50

object CopyLimits {
    const val WALLETS = 200
    const val SIGNALS = 200
}

// ---- guards -----------------------------------------------------------------
// Fail closed: a value of the wrong shape fails the read. Unknown fields are ignored and an
// absent optional reads as null. Unknown but well-formed codes stay, shown as their code.

private val ADDRESS = Regex("^[1-9A-HJ-NP-Za-km-z]{32,44}$")
private val CODE = Regex("^[a-z][a-z0-9_]{0,31}$")
private const val MAX_SAFE = 9_007_199_254_740_991L

/** A base58 Solana address as client-core accepts it; also what reaches a URL path. */
fun isCopyWalletAddress(address: String): Boolean = ADDRESS.matches(address)

private fun JsonObject.address(key: String): String = str(key, 44).also { require(isCopyWalletAddress(it)) }
private fun JsonObject.code(key: String): String = str(key, 32).also { require(CODE.matches(it)) }
private fun JsonObject.optCode(key: String): String? = optStr(key, 32)?.also { require(CODE.matches(it)) }

/** A safe integer that may be negative (returns, lateness). */
private fun JsonObject.optSigned(key: String): Long? = when (val v = this[key]) {
    null, JsonNull -> null
    is JsonPrimitive -> v.content.toLongOrNull()?.takeIf { !v.isString && it in -MAX_SAFE..MAX_SAFE } ?: throw IllegalArgumentException()
    else -> throw IllegalArgumentException()
}

private fun JsonObject.optObj(key: String): JsonObject? = if (has(key)) this[key].obj() else null

private fun parseWallet(o: JsonObject): CopyWallet = CopyWallet(
    o.address("address"), o.code("source"), o.code("status"), o.bool("disabled_by_owner"), o.optCode("drop_reason"), o.optDec("score"),
    o.int("round_trips"), o.int("mints"), o.int("active_days"),
    o.optInt("median_hold_secs"), o.optSigned("median_return_bps"), o.optSigned("median_lateness_bps"), o.int("shadow_signals"),
    o.optDec("net_pnl_usd"), o.optDec("max_drawdown_usd"), o.optDec("profit_factor"), o.int("losing_streak"),
    o.optTime("last_trade_at"), o.optTime("scored_at"), o.time("changed_at"), o.str("changed_by", 64),
)

private fun parseThresholds(t: JsonObject): CopyThresholds {
    val probation = t.optObj("probation")
    val drop = t.optObj("drop")
    return CopyThresholds(
        t.optInt("min_leader_hold_secs"), probation?.optInt("min_shadow_signals"), probation?.optSigned("median_return_above_bps"),
        probation?.optInt("max_median_lateness_bps"), drop?.optDec("drawdown_usd"), drop?.optInt("losing_streak"),
    )
}

fun readCopyWallets(x: JsonElement): CopyWallets? = guarded {
    val o = x.obj()
    val budget = o.optObj("budget")?.let { CopyBudget(it.int("used"), it.int("limit"), it.bool("throttled")) }
    CopyWallets(
        o.bool("enabled"), o.optBool("insider_gate_evaluated"), budget, o.optObj("thresholds")?.let(::parseThresholds),
        o.array("wallets", CopyLimits.WALLETS).map { parseWallet(it.obj()) },
    )
}

private fun parseSignal(x: JsonElement): CopySignal {
    val s = x.obj()
    return CopySignal(
        s.str("id", 128), s.address("wallet"), s.mint("mint"), s.code("side"), s.time("leader_at"), s.time("detected_at"),
        s.optTime("fill_at"), s.dec("leader_price_usd"), s.optDec("our_price_usd"), s.optSigned("lateness_bps"), s.code("outcome"),
        s.optCode("skip_reason"), s.optStr("trip_id", 128), s.int("strategy_version"),
    )
}

fun readCopySignals(x: JsonElement): List<CopySignal>? = guarded { x.obj().array("signals", CopyLimits.SIGNALS).map(::parseSignal) }

/** One wallet with its newest signals; null also when Core answers for another address. */
fun readCopyWallet(x: JsonElement, address: String): CopyWalletDetail? = guarded {
    val o = x.obj()
    val wallet = parseWallet(o).also { require(it.address == address) }
    CopyWalletDetail(wallet, o.array("signals", CopyLimits.SIGNALS).map(::parseSignal))
}

/** A realtime event that means "read the copy wallets again": Core's hint (no payload) or a
 *  (re)connect, after which hints may have been missed. */
fun isCopyWalletHint(type: String): Boolean = type == "trading.meme.copy_wallet_changed" || type == "connection.ready"

// ---- display ------------------------------------------------------------------

/** The wallet's place in the funnel. */
fun copyWalletStatus(w: CopyWallet): Pair<String, MemeTone> = when (w.status) {
    "followed" -> "Followed" to MemeTone.ACCENT
    "probation" -> "Probation · shadow" to MemeTone.NEUTRAL
    "candidate" -> "Candidate" to MemeTone.NEUTRAL
    "dropped" -> "Dropped" to MemeTone.NEUTRAL
    else -> "Other (${w.status})" to MemeTone.NEUTRAL
}

/** Why the wallet is not copied whatever its status: the owner's disable or Claude's pause. */
fun copyWalletHold(w: CopyWallet): Pair<String, MemeTone>? = when {
    !w.disabledByOwner -> null
    w.changedBy == "claude" -> "Paused by Claude" to MemeTone.NEGATIVE
    else -> "Disabled by you" to MemeTone.NEGATIVE
}

/** The detail page's explanation of [copyWalletHold]; null when the wallet is not held. */
fun copyWalletHoldNote(w: CopyWallet): String? = when {
    !w.disabledByOwner -> null
    w.changedBy == "claude" -> "Claude's daily review paused this wallet. Only you can resume it, with your device's signature."
    else -> "You disabled this wallet. Nothing of it is copied until you enable it again."
}

private fun oneDecimal(value: Long, unit: Long): String =
    BigDecimal(value).divide(BigDecimal(unit), 1, RoundingMode.HALF_UP).stripTrailingZeros().toPlainString()

/** "45 s", "12 min", "3.5 h", "2 d"; unknown or negative is "—". */
fun holdText(secs: Long?): String = when {
    secs == null || secs < 0 -> DASH
    secs < 60 -> "$secs s"
    secs < 3_600 -> "${(secs + 30) / 60} min"
    secs < 86_400 -> "${oneDecimal(secs, 3_600)} h"
    else -> "${oneDecimal(secs, 86_400)} d"
}

/** Signed basis points as a percentage: 150 -> "+1.5%", -25 -> "−0.25%", 0 -> "0%". */
fun signedBpsPct(bps: Long?): String =
    if (bps == null) DASH else "${formatDecimal(BigDecimal(bps).movePointLeft(2).stripTrailingZeros().toPlainString(), sign = true)}%"

/** One key number with Core's threshold for it, when Core sent one. [signed] colours the value
 *  by its sign (the sign is in the text too). */
data class CopyFigure(val label: String, val value: String, val limit: String? = null, val signed: String? = null)

private fun count(n: Long) = formatDecimal(n.toString())

/** The key numbers in a fixed order; amounts are paper. */
fun copyFigures(w: CopyWallet, t: CopyThresholds?): List<CopyFigure> = listOf(
    CopyFigure("Shadow signals", count(w.shadowSignals), t?.minShadowSignals?.let { "probation needs ${count(it)}" }),
    CopyFigure("Round trips", count(w.roundTrips)),
    CopyFigure("Median hold", holdText(w.medianHoldSecs), t?.minLeaderHoldSecs?.let { "min ${holdText(it)}" }),
    CopyFigure("Median lateness", signedBpsPct(w.medianLatenessBps), t?.maxMedianLatenessBps?.let { "max ${bpsPct(it)}" }),
    CopyFigure("Copy net", usd(w.netPnlUsd, sign = true), signed = w.netPnlUsd),
    CopyFigure("Max drawdown", usd(w.maxDrawdownUsd), t?.dropDrawdownUsd?.let { "drops at ${usd(it)}" }),
    CopyFigure("Losing streak", count(w.losingStreak), t?.dropLosingStreak?.let { "drops at ${count(it)}" }),
)

/** Core's rules in one sentence each, from what it sent; null when it sent none. */
fun thresholdsText(t: CopyThresholds?): String? {
    if (t == null) return null
    val probation = listOfNotNull(
        t.minShadowSignals?.let { "at least ${count(it)} shadow signals" },
        t.medianReturnAboveBps?.let { "a median return above ${signedBpsPct(it)}" },
        t.maxMedianLatenessBps?.let { "a median lateness of at most ${bpsPct(it)}" },
    )
    val drop = listOfNotNull(
        t.dropDrawdownUsd?.let { "a drawdown of ${usd(it)}" },
        t.dropLosingStreak?.let { "${count(it)} losing copies in a row" },
    )
    return listOfNotNull(
        probation.takeIf { it.isNotEmpty() }?.let { "Followed after probation with ${it.joinToString(", ")}." },
        drop.takeIf { it.isNotEmpty() }?.let { "Dropped at ${it.joinToString(" or ")}." },
        t.minLeaderHoldSecs?.let { "Leaders that hold under ${holdText(it)} are not copied." },
    ).joinToString(" ").ifEmpty { null }
}

private val DEVICE_ID = Regex("^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")

private val CHANGERS = mapOf("claude" to "Claude", "profile" to "Profile", "harvest" to "Discovery", "copy-score" to "Daily scoring")

/** Who made the last status change: a device id is the owner; anything unknown is "Core". */
fun copyChangedBy(by: String): String = if (DEVICE_ID.matches(by)) "You" else CHANGERS[by] ?: "Core"

data class CopySignalView(val side: String, val outcome: String, val reason: String)

fun copySignalView(s: CopySignal): CopySignalView = CopySignalView(
    when (s.side) { "buy" -> "Buy"; "sell" -> "Sell"; else -> "Other (${s.side})" },
    when (s.outcome) { "entered" -> "Copied"; "shadow" -> "Shadow"; "skipped" -> "Skipped"; else -> "Other (${s.outcome})" },
    s.skipReason?.let { reasonLabel(COPY_SKIP_REASONS, it) }.orEmpty(),
)

/** "1,234 of 12,000 RPC calls today", plus " · throttled". */
fun budgetText(b: CopyBudget): String = "${count(b.used)} of ${count(b.limit)} RPC calls today" + if (b.throttled) " · throttled" else ""

const val COPY_OFF_TEXT =
    "The paper profile on the Home Node has no copy section, so no wallet is followed or copied. The list shows what Core stored."

const val INSIDER_GATE_TEXT = "The insider gate is not evaluated yet: it passes every wallet."

const val COPY_EMPTY_TEXT =
    "No copy wallets yet. With a copy section Core adds the owner's seed wallets and finds candidates once a day."

// ---- disable and enable -------------------------------------------------------

/** What the owner reads before signing an enable. Enable clears only the owner's disable; it
 *  never promotes a wallet. */
fun copyEnableNotes(w: CopyWallet): List<String> = listOfNotNull(
    "Claude paused this wallet. Only you can resume it, here, with your device's signature.".takeIf { w.changedBy == "claude" },
    "Enabling clears your disable only; it never promotes a wallet.",
    when (w.status) {
        "followed", "probation" ->
            "It starts probation again in shadow mode: its shadow count resets, and it is copied again only after it passes probation anew."
        "candidate" -> "It stays a candidate."
        "dropped" -> "It stays dropped: enabling never brings a dropped wallet back."
        else -> "It keeps the status Core gave it."
    },
)

/** After an enable Core confirmed. Core starts probation over only for a followed or probation
 *  wallet; any other status stays, so say neither. */
const val COPY_ENABLED_TEXT = "Your disable is cleared; enabling never promotes the wallet."

/** A refused or unconfirmed enable in words, pointing to a reload unless it already does. */
fun copyEnableFailureText(message: String): String {
    val text = if (message.endsWith(".")) message else "$message."
    return if (text.contains("reload", ignoreCase = true)) text else "$text Reload to see the current state."
}

const val COPY_OFF_ENABLE_TEXT = "Copy is off: enabling waits until copy is on. You can still disable a wallet."

/** Word the disable's outcome; every message says when and whether it holds (audit event
 *  memecoin.copy_wallet.disable). It succeeds only on Core's confirmation for that wallet. */
fun copyDisableOutcome(address: String, result: ApiResult<JsonElement>, at: String): WriteOutcome = when (result) {
    is ApiResult.Success -> {
        val answer = result.value as? JsonObject
        if (answer?.get("address") == JsonPrimitive(address) && answer["disabled_by_owner"] == JsonPrimitive(true)) WriteOutcome(true, at)
        else WriteOutcome(false, at, "Core answered at $at, but did not confirm the disable. Reload to check it.")
    }
    is ApiResult.Unreachable ->
        WriteOutcome(false, at, "No answer from the Home Node at $at. It is unknown whether the disable arrived; reload before trying again.")
    ApiResult.Unauthorized ->
        WriteOutcome(false, at, "Disable refused at $at (HTTP 401): your session is not valid, so nothing changed. Sign this device in again.")
    is ApiResult.HttpError -> when (result.status) {
        401 -> WriteOutcome(false, at, "Disable refused at $at (HTTP 401): your session is not valid, so nothing changed. Sign this device in again.")
        503 -> WriteOutcome(
            false, at,
            "Disable not saved at $at (HTTP 503): Core stopped copying this wallet, but a restart would undo it. Disable again until it is confirmed.",
            503,
        )
        404 -> WriteOutcome(false, at, "Core has no copy wallet with this address (HTTP 404), so nothing changed.")
        429 -> WriteOutcome(false, at, "Too many copy wallet changes at $at (HTTP 429). Wait a minute, then try again.")
        else -> WriteOutcome(false, at, "Disable failed at $at (HTTP ${result.status}). It is not confirmed; try again.")
    }
    // A 2xx whose answer is oversized or unreadable: the disable may have landed.
    is ApiResult.InvalidResponse -> unconfirmedOutcome(at)
}
