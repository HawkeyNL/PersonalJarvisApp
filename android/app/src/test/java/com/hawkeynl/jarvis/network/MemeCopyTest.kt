package com.hawkeynl.jarvis.network

import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpMethod
import io.ktor.http.HttpStatusCode
import io.ktor.http.headersOf
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

// Copy wallets: Core's shapes as sent by jarvis-api routes/meme.rs. Neutral test data only; the
// address is the wrapped-SOL mint, used as a plausible base58 address.
class MemeCopyTest {
    private fun json(text: String): JsonElement = Json.parseToJsonElement(text)
    private fun with(base: String, field: String, value: String?): String =
        JsonObject(if (value == null) json(base).jsonObject - field else json(base).jsonObject + (field to json(value))).toString()

    private val address = "So11111111111111111111111111111111111111112"
    private val mint = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU"
    private val wallet = """{"address":"$address","source":"owner","status":"probation","disabled_by_owner":false,"drop_reason":null,
        "score":"412.5","round_trips":14,"mints":9,"active_days":6,"median_hold_secs":5400,"median_return_bps":320,
        "median_lateness_bps":-25,"shadow_signals":4,"net_pnl_usd":"-1.2","max_drawdown_usd":"3.4","profit_factor":"1.31",
        "losing_streak":2,"last_trade_at":"2026-11-30T10:00:00Z","scored_at":"2026-11-30T03:00:00Z",
        "changed_at":"2026-11-29T12:00:00Z","changed_by":"seed","future_field":{"x":1}}"""
    private val thresholds = """{"min_leader_hold_secs":30,"probation":{"min_shadow_signals":10,"median_return_above_bps":0,
        "max_median_lateness_bps":800},"drop":{"drawdown_usd":"100","losing_streak":5,"rugged_mints":2,"front_runs":3}}"""
    private val list = """{"enabled":true,"insider_gate_evaluated":false,"budget":{"used":1234,"limit":12000,"throttled":false},
        "thresholds":$thresholds,"wallets":[$wallet]}"""
    private val signal = """{"id":"memecoin_copy_signals:abc","wallet":"$address","mint":"$mint","side":"buy",
        "leader_at":"2026-11-30T09:59:58Z","detected_at":"2026-11-30T10:00:01Z","fill_at":null,"leader_price_usd":"0.00012",
        "our_price_usd":"0.000123","lateness_bps":250,"outcome":"skipped","skip_reason":"price_ran","trip_id":null,"strategy_version":7}"""

    @Test fun `the list reads Core's shape, ignores unknown fields and keeps absent optionals as null`() {
        val read = readCopyWallets(json(list))!!
        assertTrue(read.enabled)
        assertEquals(false, read.insiderGateEvaluated)
        assertEquals(CopyBudget(1234, 12000, false), read.budget)
        assertEquals(CopyThresholds(30, 10, 0, 800, "100", 5), read.thresholds)
        val w = read.wallets.single()
        assertEquals(address, w.address)
        assertEquals(-25L, w.medianLatenessBps)
        assertNull(w.dropReason)
        // Copy off: no budget, a null drawdown threshold, no wallets.
        val off = readCopyWallets(json("""{"enabled":false,"budget":null,"thresholds":{"drop":{"drawdown_usd":null}},"wallets":[]}"""))!!
        assertNull(off.budget)
        assertNull(off.insiderGateEvaluated)
        assertEquals(CopyThresholds(), off.thresholds)
        assertNull(readCopyWallets(json("""{"enabled":true,"wallets":[]}"""))!!.thresholds)
        // Optional wallet fields may be missing.
        val bare = readCopyWallets(json(with(list, "wallets", "[${with(with(wallet, "score", null), "median_hold_secs", null)}]")))!!
        assertNull(bare.wallets.single().score)
        assertNull(bare.wallets.single().medianHoldSecs)
    }

    @Test fun `malformed values fail the whole read`() {
        val bad = listOf(
            "address" to "\"So1111111111111111111111111111111111111111O\"", "address" to "\"short\"", "status" to "\"Followed\"",
            "round_trips" to "-1", "round_trips" to "\"14\"", "disabled_by_owner" to "null", "median_lateness_bps" to "\"-25\"",
            "net_pnl_usd" to "1.2", "changed_at" to "\"yesterday\"", "shadow_signals" to "null",
        )
        for ((field, value) in bad) {
            assertNull("$field=$value", readCopyWallets(json(with(list, "wallets", "[${with(wallet, field, value)}]"))))
        }
        assertNull(readCopyWallets(json(with(list, "enabled", null))))
        assertNull(readCopyWallets(json(with(list, "budget", """{"used":1,"limit":"2","throttled":false}"""))))
        assertNull(readCopyWallets(json(with(list, "thresholds", """{"probation":{"min_shadow_signals":"10"}}"""))))
        assertNull(readCopyWallets(json(with(list, "thresholds", "[]"))))
        assertNull(readCopyWallets(json(with(list, "wallets", "[${List(201) { wallet }.joinToString(",")}]"))))
    }

    @Test fun `unknown codes stay readable as their code`() {
        val w = readCopyWallets(json(with(list, "wallets", "[${with(wallet, "status", "\"watching\"")}]")))!!.wallets.single()
        assertEquals("Other (watching)" to MemeTone.NEUTRAL, copyWalletStatus(w))
        val s = readCopySignals(json("""{"signals":[${with(with(signal, "outcome", "\"queued\""), "side", "\"swap\"")}]}"""))!!.single()
        assertEquals(CopySignalView("Other (swap)", "Other (queued)", "Price moved up before our fill"), copySignalView(s))
    }

    @Test fun `one wallet carries its signals and must be the wallet asked for`() {
        val body = with(wallet, "signals", "[$signal]")
        val detail = readCopyWallet(json(body), address)!!
        assertEquals(1, detail.signals.size)
        assertEquals(250L, detail.signals.single().latenessBps)
        assertNull(readCopyWallet(json(body), "So11111111111111111111111111111111111111113"))
        assertNull(readCopyWallet(json(wallet), address)) // signals are required here
        assertNull(readCopySignals(json("""{"signals":[${with(signal, "mint", "\"not base58!\"")}]}""")))
        assertNull(readCopySignals(json("""{"signals":[${with(signal, "strategy_version", null)}]}""")))
    }

    @Test fun `figures sit next to Core's thresholds, with signs in the text`() {
        val read = readCopyWallets(json(list))!!
        val figures = copyFigures(read.wallets.single(), read.thresholds)
        assertEquals(
            listOf(
                CopyFigure("Shadow signals", "4", "probation needs 10"),
                CopyFigure("Round trips", "14"),
                CopyFigure("Median hold", "1.5 h", "min 30 s"),
                CopyFigure("Median lateness", "−0.25%", "max 8%"),
                CopyFigure("Copy net", "−$1.20", signed = "-1.2"),
                CopyFigure("Max drawdown", "$3.40", "drops at $100.00"),
                CopyFigure("Losing streak", "2", "drops at 5"),
            ),
            figures,
        )
        // Without thresholds there are no limits.
        assertTrue(copyFigures(read.wallets.single(), null).all { it.limit == null })
        assertNotNull(thresholdsText(read.thresholds))
        assertNull(thresholdsText(null))
        assertNull(thresholdsText(CopyThresholds()))
    }

    @Test fun `holds, lateness and the budget read as text`() {
        assertEquals(listOf("—", "—", "45 s", "10 min", "1 h", "1.5 h", "2 d", "1.5 d"),
            listOf(null, -1L, 45L, 600L, 3_600L, 5_400L, 172_800L, 129_600L).map(::holdText))
        assertEquals(listOf("+1.5%", "−0.25%", "0%", "—"), listOf(150L, -25L, 0L, null).map(::signedBpsPct))
        assertEquals("1,234 of 12,000 RPC calls today", budgetText(CopyBudget(1234, 12000, false)))
        assertEquals("12,000 of 12,000 RPC calls today · throttled", budgetText(CopyBudget(12000, 12000, true)))
    }

    @Test fun `a disable reads as the owner's, a pause as Claude's`() {
        val w = readCopyWallets(json(list))!!.wallets.single()
        assertNull(copyWalletHold(w))
        assertEquals("Disabled by you" to MemeTone.NEGATIVE, copyWalletHold(w.copy(disabledByOwner = true, changedBy = "0f5c3b1e-2a4d-4c6e-8f90-123456789abc")))
        assertEquals("Paused by Claude" to MemeTone.NEGATIVE, copyWalletHold(w.copy(disabledByOwner = true, changedBy = "claude")))
        assertNull(copyWalletHoldNote(w))
        assertNull(copyWalletHoldNote(w.copy(changedBy = "claude")))
        assertEquals("You disabled this wallet. Nothing of it is copied until you enable it again.",
            copyWalletHoldNote(w.copy(disabledByOwner = true, changedBy = "0f5c3b1e-2a4d-4c6e-8f90-123456789abc")))
        assertEquals("Claude's daily review paused this wallet. Only you can resume it, with your device's signature.",
            copyWalletHoldNote(w.copy(disabledByOwner = true, changedBy = "claude")))
        assertEquals("You", copyChangedBy("0f5c3b1e-2a4d-4c6e-8f90-123456789abc"))
        assertEquals("Claude", copyChangedBy("claude"))
        assertEquals(listOf("Daily scoring", "Profile", "Discovery", "Core", "Core", "Core"), listOf("copy-score", "profile", "harvest", "seed", "score", "").map(::copyChangedBy))
    }

    @Test fun `the copy hint and every reconnect ask for a reload`() {
        assertTrue(isCopyWalletHint("trading.meme.copy_wallet_changed"))
        assertTrue(isCopyWalletHint("connection.ready"))
        assertTrue(!isCopyWalletHint("trading.meme.strategy_changed"))
    }

    @Test fun `enable notes never promise a promotion`() {
        val w = readCopyWallets(json(list))!!.wallets.single()
        val never = "Enabling clears your disable only; it never promotes a wallet."
        val probation = copyEnableNotes(w.copy(disabledByOwner = true, changedBy = "0f5c3b1e-2a4d-4c6e-8f90-123456789abc"))
        assertEquals(never, probation.first())
        assertTrue(probation[1].startsWith("It starts probation again in shadow mode"))
        assertEquals(2, probation.size)
        assertEquals(probation, copyEnableNotes(w.copy(status = "followed", disabledByOwner = true, changedBy = "0f5c3b1e-2a4d-4c6e-8f90-123456789abc")))
        assertEquals(listOf(never, "It stays a candidate."), copyEnableNotes(w.copy(status = "candidate")))
        assertEquals(listOf(never, "It stays dropped: enabling never brings a dropped wallet back."), copyEnableNotes(w.copy(status = "dropped")))
        assertEquals("It keeps the status Core gave it.", copyEnableNotes(w.copy(status = "watching"))[1])
        assertEquals(
            listOf("Claude paused this wallet. Only you can resume it, here, with your device's signature.", never),
            copyEnableNotes(w.copy(disabledByOwner = true, changedBy = "claude")).take(2),
        )
    }

    @Test fun `the enable outcome never claims a status change and says to reload once`() {
        assertTrue(listOf("probation", "shadow", "followed", "candidate").none { COPY_ENABLED_TEXT.contains(it, ignoreCase = true) })
        assertEquals(
            "Core refused the signature, so nothing changed. Reload to see the current state.",
            copyEnableFailureText("Core refused the signature, so nothing changed."),
        )
        assertEquals("App locked. Reload to see the current state.", copyEnableFailureText("App locked"))
        val told = "The outcome is unknown. Reload to see whether the wallet was enabled."
        assertEquals(told, copyEnableFailureText(told))
        assertEquals("Core refused the enable (HTTP 500). Reload to check it.", copyEnableFailureText("Core refused the enable (HTTP 500). Reload to check it."))
    }

    @Test fun `a disable counts only when Core confirms it for this wallet`() {
        val at = "10:42:18 UTC"
        val ok = ApiResult.Success(json("""{"address":"$address","disabled_by_owner":true}"""))
        assertEquals(WriteOutcome(true, at), copyDisableOutcome(address, ok, at))
        val other = ApiResult.Success(json("""{"address":"So11111111111111111111111111111111111111113","disabled_by_owner":true}"""))
        assertTrue(copyDisableOutcome(address, other, at).message!!.contains("did not confirm"))
        val notSaved = copyDisableOutcome(address, ApiResult.HttpError(503, null), at)
        assertEquals(503, notSaved.status)
        assertTrue(notSaved.message!!.contains("a restart would undo it"))
        assertTrue(copyDisableOutcome(address, ApiResult.HttpError(404, null), at).message!!.contains("HTTP 404"))
        assertTrue(copyDisableOutcome(address, ApiResult.HttpError(429, null), at).message!!.startsWith("Too many"))
        assertTrue(copyDisableOutcome(address, ApiResult.Unauthorized, at).message!!.contains("HTTP 401"))
        assertTrue(copyDisableOutcome(address, ApiResult.Unreachable(UnreachableReason.TIMEOUT), at).message!!.contains("unknown whether"))
        assertTrue(!copyDisableOutcome(address, ApiResult.InvalidResponse("x"), at).ok)
    }

    private val endpoint = (HomeNodeEndpoint.parse("https://jarvis.test") as EndpointValidation.Valid).endpoint

    private fun api(body: String): Pair<KtorJarvisApi, MockEngine> {
        val engine = MockEngine { respond(body, HttpStatusCode.OK, headersOf(HttpHeaders.ContentType, "application/json")) }
        return KtorJarvisApi(HttpClient(engine) { expectSuccess = false }) to engine
    }

    @Test fun `copy reads are bearer GETs and a bad address never leaves`() = runTest {
        val (wallets, wEngine) = api(list)
        assertTrue((wallets.memeCopyWallets(endpoint, "t") as ApiResult.Success).value.enabled)
        val listRequest = wEngine.requestHistory.single()
        assertEquals(HttpMethod.Get, listRequest.method)
        assertEquals("/v1/trading/meme/copy/wallets", listRequest.url.encodedPath)
        assertEquals("Bearer t", listRequest.headers[HttpHeaders.Authorization])
        val (one, oEngine) = api(with(wallet, "signals", "[$signal]"))
        assertTrue(one.memeCopyWallet(endpoint, "t", address) is ApiResult.Success)
        assertEquals("/v1/trading/meme/copy/wallets/$address", oEngine.requestHistory.single().url.encodedPath)
        val (bad, bEngine) = api("{}")
        assertTrue(bad.memeCopyWallet(endpoint, "t", "../strategies") is ApiResult.InvalidResponse)
        assertTrue(bEngine.requestHistory.isEmpty())
        val (signals, sEngine) = api("""{"signals":[$signal]}""")
        assertEquals(1, (signals.memeCopySignals(endpoint, "t") as ApiResult.Success).value.size)
        assertEquals("/v1/trading/meme/copy/signals", sEngine.requestHistory.single().url.encodedPath)
        assertEquals("50", sEngine.requestHistory.single().url.parameters["limit"])
        val (disable, xEngine) = api("""{"address":"$address","disabled_by_owner":true}""")
        assertTrue(disable.memeCopyDisable(endpoint, "t", address) is ApiResult.Success)
        assertEquals(HttpMethod.Post, xEngine.requestHistory.single().method)
        assertEquals("/v1/trading/meme/copy/wallets/$address/disable", xEngine.requestHistory.single().url.encodedPath)
        assertTrue(disable.memeCopyDisable(endpoint, "t", "../x") is ApiResult.InvalidResponse)
        assertEquals(1, xEngine.requestHistory.size)
        // A malformed answer is a failed read.
        assertTrue(api("""{"enabled":"yes","wallets":[]}""").first.memeCopyWallets(endpoint, "t") is ApiResult.InvalidResponse)
    }
}
