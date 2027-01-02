package com.hawkeynl.jarvis.ui

import com.hawkeynl.jarvis.network.AgentsResponse
import com.hawkeynl.jarvis.network.AgentUsage
import com.hawkeynl.jarvis.network.Availability
import com.hawkeynl.jarvis.network.CodingSession
import com.hawkeynl.jarvis.network.ConnectionState
import com.hawkeynl.jarvis.network.DailyUsage
import com.hawkeynl.jarvis.network.DiskStatus
import com.hawkeynl.jarvis.network.Freshness
import com.hawkeynl.jarvis.network.HistoryPoint
import com.hawkeynl.jarvis.network.IbkrError
import com.hawkeynl.jarvis.network.IbkrLink
import com.hawkeynl.jarvis.network.IbkrPortfolio
import com.hawkeynl.jarvis.network.IbkrProblem
import com.hawkeynl.jarvis.network.IbkrStatus
import com.hawkeynl.jarvis.network.IbkrToken
import com.hawkeynl.jarvis.network.JobRun
import com.hawkeynl.jarvis.network.LinkedDevice
import com.hawkeynl.jarvis.network.LiveHost
import com.hawkeynl.jarvis.network.LoadFailure
import com.hawkeynl.jarvis.network.MemeOverview
import com.hawkeynl.jarvis.network.PortfolioHistory
import com.hawkeynl.jarvis.network.PortfolioTotal
import com.hawkeynl.jarvis.network.readJobList
import com.hawkeynl.jarvis.network.readOverview
import com.hawkeynl.jarvis.network.readRuns
import com.hawkeynl.jarvis.network.Registry
import com.hawkeynl.jarvis.network.ServicesResponse
import com.hawkeynl.jarvis.network.RunStatus
import com.hawkeynl.jarvis.network.ServiceStatus
import com.hawkeynl.jarvis.network.SoftwareItem
import com.hawkeynl.jarvis.network.SystemUsage
import com.hawkeynl.jarvis.network.TotalPart
import com.hawkeynl.jarvis.network.UnreachableReason
import com.hawkeynl.jarvis.network.valueOrNull
import java.time.Instant
import java.time.ZoneId
import java.util.Locale
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class HubModelTest {
    private val now = Instant.parse("2026-10-04T12:00:00Z").toEpochMilli()

    @Test
    fun `deep links only map the supported routes`() {
        assertEquals(DeepLink(Screen.PAIRING_APPROVALS), parseDeepLink("jarvis://approvals/pairing"))
        assertEquals(DeepLink(Screen.ACTIVITY), parseDeepLink("jarvis://approvals/unlock"))
        assertNull(parseDeepLink("jarvis://approvals/unlock/approve"))
        assertEquals(DeepLink(Screen.HEALTH, "usage"), parseDeepLink("JARVIS://Health/usage"))
        assertEquals(DeepLink(Screen.HEALTH, "usage"), parseDeepLink("jarvis://health/usage?approve=1"))
        assertNull(parseDeepLink("jarvis://approvals/pairing/approve"))
        assertNull(parseDeepLink("jarvis://approvals"))
        assertNull(parseDeepLink("jarvis://health/models"))
        assertNull(parseDeepLink("https://approvals/pairing"))
        assertNull(parseDeepLink("not a uri"))
        assertNull(parseDeepLink(null))
    }

    @Test
    fun `relative time covers minutes hours days and bad input`() {
        assertEquals("just now", relativeTime("2026-10-04T11:59:30Z", now))
        assertEquals("4m ago", relativeTime("2026-10-04T11:56:00Z", now))
        assertEquals("2h ago", relativeTime("2026-10-04T10:00:00+00:00", now))
        assertEquals("3d ago", relativeTime("2026-10-01T11:00:00Z", now))
        assertEquals("just now", relativeTime("2026-10-05T12:00:00Z", now))
        assertEquals("", relativeTime("yesterday", now))
        assertEquals("", relativeTime(null, now))
    }

    @Test
    fun `uptime and week counts`() {
        assertEquals("14d 2h", formatUptime(14 * 86_400L + 2 * 3600 + 59))
        assertEquals("3h 12m", formatUptime(3 * 3600L + 12 * 60))
        assertEquals("5m", formatUptime(300))
        assertEquals("0m", formatUptime(-5))
        assertEquals(2, countSince(listOf("2026-10-04T08:00:00Z", "2026-09-30T08:00:00Z", "2026-09-01T08:00:00Z", "bad"), 7, now))
    }

    @Test
    fun `cards say why data is missing instead of showing numbers`() {
        assertEquals(CardSummary("Loading…", "", Tone.IDLE), agentsCard(Availability.Loading))
        assertEquals(CardSummary("Requires newer Core", "", Tone.IDLE), agentsCard(Availability.Unsupported))
        assertEquals(CardSummary("Unavailable", "Check the connection", Tone.WARN), agentsCard(Availability.Failed(LoadFailure.NETWORK)))
        assertEquals(CardSummary("1 agent", "Configured on Core", Tone.OK), agentsCard(Availability.Ok(AgentsResponse(agent_count = 1))))
        assertEquals(CardSummary("No conversations yet", "Start one above", Tone.IDLE), conversationsCard(emptyList(), now))
        assertEquals(
            CardSummary("1 this week", "Last: 2h ago", Tone.OK),
            conversationsCard(listOf("2026-10-04T10:00:00Z", "2026-08-01T10:00:00Z"), now),
        )
    }

    @Test
    fun `tasks card warns when approvals wait`() {
        val sessions = Availability.Ok(listOf(CodingSession("a", state = "active"), CodingSession("b", state = "completed")))
        assertEquals(CardSummary("1 active", "2 awaiting approval", Tone.WARN), tasksCard(sessions, Availability.Ok(2)))
        assertEquals(CardSummary("1 active", "Approvals unavailable", Tone.OK), tasksCard(sessions, Availability.Unsupported))
        assertEquals(CardSummary("0 active", "0 awaiting approval", Tone.IDLE), tasksCard(Availability.Ok(emptyList()), Availability.Ok(0)))
    }

    @Test
    fun `integrations context and health cards`() {
        val registry = Registry(software = listOf(SoftwareItem("git", present = true), SoftwareItem("node")))
        assertEquals(CardSummary("1 of 2 present", "1 missing", Tone.WARN), integrationsCard(Availability.Ok(registry)))
        assertEquals(CardSummary("2 devices linked", "Modes not yet available", Tone.OK), contextCard(Availability.Ok(2)))
        assertEquals(CardSummary("Checking…", "", Tone.IDLE), healthCard(null, Availability.Loading))
        assertEquals(CardSummary("Core unreachable", "Check the Home Node", Tone.ERROR), healthCard(false, Availability.Loading))
        assertEquals(CardSummary("Core ready", "Live vitals need newer Core", Tone.OK), healthCard(true, Availability.Ok(registry)))
        val live = registry.copy(live_host = LiveHost(cpu_percent = 12.4, uptime_seconds = 90_000))
        assertEquals(CardSummary("Up 1d 1h", "Core ready · CPU 12%", Tone.OK), healthCard(true, Availability.Ok(live)))
    }

    @Test
    fun `connection mapping and orb speed`() {
        assertEquals(true, onlineOf(ConnectionState.Reachable("ready")))
        assertEquals(false, onlineOf(ConnectionState.Unreachable(UnreachableReason.DNS)))
        assertEquals(null, onlineOf(ConnectionState.Checking))
    }

    @Test
    fun `IBKR link state comes from the portfolio read`() {
        val synced = IbkrPortfolio(as_of = "2026-10-04T11:55:00Z")
        assertEquals(Tone.OK to "Connected", ibkrState(Availability.Ok(synced), now))
        assertEquals(Tone.WARN to "Connected, sync is old", ibkrState(Availability.Ok(IbkrPortfolio(as_of = "2026-10-04T11:00:00Z")), now))
        assertEquals(Tone.WARN to "Connected, sync is old", ibkrState(Availability.Ok(IbkrPortfolio(as_of = "not a date")), now))
        assertEquals(Tone.WARN to "Not connected", ibkrState(Availability.Failed(LoadFailure.UNAVAILABLE), now))
        assertEquals(Tone.WARN to "Unavailable", ibkrState(Availability.Failed(LoadFailure.FAILED), now))
        assertEquals(Tone.IDLE to "Requires newer Core", ibkrState(Availability.Unsupported, now))
        assertEquals(Tone.IDLE to "Loading…", ibkrState(Availability.Loading, now))
        assertFalse(IBKR_NOT_SYNCED.contains("gateway", ignoreCase = true))
    }

    @Test
    fun `future time helper`() {
        assertEquals("now", untilTime("2026-10-04T12:00:30Z", now))
        assertEquals("in 4m", untilTime("2026-10-04T12:04:00Z", now))
        assertEquals("in 3h", untilTime("2026-10-04T15:00:00+00:00", now))
        assertEquals("in 2d", untilTime("2026-10-06T12:00:00Z", now))
        assertEquals("now", untilTime("2026-10-04T11:00:00Z", now))
        assertEquals("", untilTime("tomorrow", now))
        assertEquals("", untilTime(null, now))
    }

    private val status = IbkrStatus(
        overall = "ok", syncEnabled = true, syncState = "ok", lastSuccessAt = "2026-10-04T11:58:00Z", syncError = null,
        service = "active", credentials = "present", reachable = true, token = null, ibkr = null, problems = emptyList(),
    )
    private val problem = IbkrProblem("token_expired", "info", "The IBKR session token expired.", emptyList())

    @Test
    fun `IBKR status header follows overall`() {
        assertEquals(Tone.OK to "Connected", ibkrOverall(status))
        assertEquals(Tone.OK to "Connected", ibkrOverall(status.copy(overall = "info")))
        assertEquals(Tone.IDLE to "Needs attention", ibkrOverall(status.copy(overall = "info", problems = listOf(problem))))
        assertEquals(Tone.WARN to "Needs attention", ibkrOverall(status.copy(overall = "warn")))
        assertEquals(Tone.ERROR to "Not working", ibkrOverall(status.copy(overall = "error")))
        assertEquals(Tone.IDLE to "Off", ibkrOverall(status.copy(overall = "off")))
        assertEquals(Tone.IDLE to "Unknown", ibkrOverall(status.copy(overall = "later")))
        assertEquals(Tone.IDLE to "Unknown", ibkrOverall(status.copy(overall = null)))
    }

    @Test
    fun `IBKR broker and sync rows`() {
        assertEquals(Tone.OK to "Running, reachable", ibkrBroker(status))
        assertEquals(Tone.ERROR to "Running, not reachable", ibkrBroker(status.copy(reachable = false)))
        assertEquals(Tone.OK to "Running", ibkrBroker(status.copy(reachable = null)))
        assertEquals(Tone.WARN to "Stopped", ibkrBroker(status.copy(service = "inactive")))
        assertEquals(Tone.IDLE to "Stopped", ibkrBroker(status.copy(service = "inactive", syncEnabled = false)))
        assertEquals(Tone.ERROR to "Failed", ibkrBroker(status.copy(service = "failed")))
        assertEquals(Tone.WARN to "Not installed", ibkrBroker(status.copy(service = "not_found")))
        assertEquals(Tone.IDLE to "Unknown", ibkrBroker(status.copy(service = null)))
        assertEquals(Tone.ERROR to "Credentials missing", ibkrBroker(status.copy(service = "failed", credentials = "missing")))

        assertEquals(Tone.OK to "On · Syncing", ibkrSync(status))
        assertEquals(Tone.IDLE to "On · Starting", ibkrSync(status.copy(syncState = "starting")))
        assertEquals(Tone.WARN to "On · Failing", ibkrSync(status.copy(syncState = "failing")))
        assertEquals(Tone.WARN to "On · Waiting for the broker", ibkrSync(status.copy(syncState = "waiting_for_broker")))
        assertEquals(Tone.IDLE to "Off", ibkrSync(status.copy(syncState = "off", syncEnabled = false)))
        assertEquals(Tone.ERROR to "Refused", ibkrSync(status.copy(syncState = "refused")))
        assertEquals(Tone.IDLE to "On · Unknown", ibkrSync(status.copy(syncState = "later")))
        assertEquals(Tone.IDLE to "Unknown", ibkrSync(status.copy(syncState = null, syncEnabled = null)))
    }

    @Test
    fun `IBKR token, sync time, error, session and rate limit`() {
        val token = IbkrToken("valid", true, "2026-10-04T09:00:00Z", "2026-10-05T09:00:00Z")
        assertEquals("Valid · refreshed 3h ago · expires in 21h · usable", ibkrToken(token, now))
        assertEquals("Refreshing soon", ibkrToken(IbkrToken("refresh_due", null, null, null), now))
        assertEquals("Expired · expired 1h ago · not usable", ibkrToken(IbkrToken("expired", false, null, "2026-10-04T11:00:00Z"), now))
        assertEquals("Rejected", ibkrToken(IbkrToken("rejected", null, null, null), now))
        assertEquals("Not created yet", ibkrToken(IbkrToken("none", null, null, null), now))
        assertEquals("Unknown", ibkrToken(IbkrToken("later", null, null, null), now))
        assertEquals("Unknown", ibkrToken(null, now))

        assertEquals("2m ago", ibkrLastSync(status, now))
        assertEquals("Never", ibkrLastSync(status.copy(lastSuccessAt = null), now))

        assertNull(ibkrLastError(status))
        val sync = IbkrError("broker_timeout", "2026-10-04T10:00:00Z")
        val broker = IbkrError("rate_limited", "2026-10-04T11:00:00Z")
        assertEquals(broker, ibkrLastError(status.copy(syncError = sync, ibkr = IbkrLink(broker, null, "open"))))
        assertEquals(sync, ibkrLastError(status.copy(syncError = sync)))
        // A parseable time beats none; a tie keeps the sync's error.
        assertEquals(broker, ibkrLastError(status.copy(syncError = IbkrError("broker_busy", null), ibkr = IbkrLink(broker, null, "open"))))
        assertEquals(sync, ibkrLastError(status.copy(syncError = sync, ibkr = IbkrLink(sync.copy(code = "busy"), null, "open"))))
        assertEquals("IBKR refused the login", ibkrErrorLabel("ibkr_auth"))
        assertEquals("Unreadable broker answer", ibkrErrorLabel("broker_protocol"))
        assertEquals("IBKR data refused", ibkrErrorLabel("data_refused"))
        assertEquals("IBKR request failed", ibkrErrorLabel("upstream"))
        assertEquals("Broker timed out", ibkrErrorLabel("broker_timeout"))
        assertEquals("Rejected by IBKR", ibkrErrorLabel("auth_rejected"))
        assertEquals("Unknown", ibkrErrorLabel("unknown"))
        assertEquals("Unknown", ibkrErrorLabel(null))
        assertNull(ibkrErrorLabel("future_code"))

        assertEquals("Open", ibkrBrokerage("open"))
        assertEquals("Closed", ibkrBrokerage("closed"))
        assertEquals("In use elsewhere", ibkrBrokerage("competing"))
        assertEquals("Unknown", ibkrBrokerage(null))

        val utc = ZoneId.of("UTC")
        assertNull(ibkrRateLimit(status, now, utc, Locale.UK))
        assertNull(ibkrRateLimit(status.copy(ibkr = IbkrLink(null, null, "open")), now, utc, Locale.UK))
        assertEquals("12:05 · in 5m", ibkrRateLimit(status.copy(ibkr = IbkrLink(null, "2026-10-04T12:05:00Z", "open")), now, utc, Locale.UK))
        assertEquals("14:05 · in 5m", ibkrRateLimit(status.copy(ibkr = IbkrLink(null, "2026-10-04T12:05:00Z", "open")), now, ZoneId.of("Europe/Amsterdam"), Locale.UK))
        assertEquals("11:59 · now", ibkrRateLimit(status.copy(ibkr = IbkrLink(null, "2026-10-04T11:59:00Z", "open")), now, utc, Locale.UK))
        assertNull(ibkrRateLimit(status.copy(ibkr = IbkrLink(null, "soon", "open")), now, utc, Locale.UK))

        assertEquals(Tone.ERROR to "Error", problemSeverity("error"))
        assertEquals(Tone.WARN to "Warning", problemSeverity("warn"))
        assertEquals(Tone.IDLE to "Info", problemSeverity("info"))
        assertEquals(Tone.IDLE to "Unknown", problemSeverity("later"))
    }

    @Test
    fun `node page state mapping`() {
        assertEquals(Tone.WARN to "Paused", sessionState("suspended"))
        assertEquals(Tone.IDLE to "weird", sessionState("weird"))
        val (open, finished) = splitSessions(listOf(CodingSession("a", state = "completed"), CodingSession("b", state = "suspended")))
        assertEquals(listOf("b"), open.map { it.id })
        assertEquals(listOf("a"), finished.map { it.id })
        assertEquals(Tone.IDLE to "Not measured yet", agentStatus(null, AGENT_USAGE_NOT_INSTRUMENTED))
        assertEquals(Tone.OK to "1 request this month", agentStatus(AgentUsage(requests = 1), null))
        assertEquals(Tone.ERROR to "1 failed", servicesSummary(listOf(ServiceStatus(state = "active"), ServiceStatus(state = "failed"))))
        assertEquals(Tone.WARN to "Activating", serviceState("activating"))
        assertEquals(Tone.IDLE to "Unknown", diskState(DiskStatus(state = "ok")))
        val disk = DiskStatus(state = "ok", total_bytes = 100L * 1024 * 1024 * 1024, free_bytes = 15L * 1024 * 1024 * 1024, used_percent = 85.0)
        assertEquals(Tone.WARN to "85% used · 15.0 GiB free of 100.0 GiB", diskState(disk))
    }

    @Test
    fun `resource meters show CPU, memory and every disk with used and free space`() {
        val g = 1024L * 1024 * 1024
        val live = LiveHost(sampled_at = 1, cpu_percent = 12.34, memory_total_bytes = 32 * g, memory_used_bytes = 28 * g, uptime_seconds = 60)
        val disks = listOf(
            DiskStatus(label = "system", state = "ok", total_bytes = 100 * g, free_bytes = 5 * g, used_percent = 95.0),
            DiskStatus(label = "data", state = "unknown"),
        )
        assertEquals(
            listOf(
                Meter("cpu", "CPU", 12, Tone.OK, "12.3% in use"),
                Meter("memory", "Memory", 88, Tone.WARN, "28.0 GiB used · 4.0 GiB free of 32.0 GiB"),
                Meter("disk-system-0", "Disk · system", 95, Tone.ERROR, "95.0 GiB used · 5.0 GiB free of 100.0 GiB"),
                Meter("disk-data-1", "Disk · data", null, Tone.IDLE, "Unknown"),
            ),
            resourceMeters(live, disks),
        )
        // The first CPU sample and an older Core without live vitals have no reading.
        assertEquals(
            listOf(null to "First sample…", null to "Unknown"),
            resourceMeters(live.copy(cpu_percent = null, memory_total_bytes = 0), emptyList()).map { it.percent to it.detail },
        )
        assertEquals(emptyList<Meter>(), resourceMeters(null, emptyList()))
    }

    @Test
    fun `title filter respects query and period`() {
        val rows = listOf("Budget plan" to "2026-10-04T10:00:00Z", "Old budget" to "2026-08-01T10:00:00Z", "Trip" to "2026-10-03T10:00:00Z")
        val week = filterByTitle(rows, " BUDGET ", 7, now, { it.first }, { it.second })
        assertEquals(listOf("Budget plan"), week.map { it.first })
        assertEquals(3, filterByTitle(rows, "", null, now, { it.first }, { it.second }).size)
    }

    @Test
    fun `health opens on the view a deep link names, else on status`() {
        assertEquals("usage", healthView(parseDeepLink("jarvis://health/usage")!!.healthNode))
        assertEquals("usage", healthView("usage"))
        assertEquals("models", healthView("models"))
        for (node in listOf("core", "node", "services", "events", "", "bogus")) assertEquals(node, "status", healthView(node))
    }

    @Test
    fun `revoking a Mac names what is left to do on the Home Node`() {
        for (platform in listOf("macos", "macOS"))
            assertTrue(copierRevokeText(LinkedDevice("ab12", platform = platform))!!.endsWith("sudo jarvis devices revoke ab12"))
        for (platform in listOf("ios", "android", "windows", "")) assertNull(copierRevokeText(LinkedDevice("ab12", platform = platform)))
    }

    @Test
    fun `revoke is never offered for this phone or before its id is known`() {
        val other = LinkedDevice("AB12", status = "active")
        val mine = LinkedDevice("cd34", status = "active")
        assertTrue(revocable(other, "CD34"))
        assertFalse(revocable(mine, "CD34"))
        assertTrue(isOwnDevice(mine, "CD34"))
        assertFalse(isOwnDevice(other, "CD34"))
        // Own id unknown: nothing is offered and nothing is marked as this device.
        assertFalse(revocable(other, null))
        assertFalse(isOwnDevice(mine, null))
        // Only active devices.
        assertFalse(revocable(LinkedDevice("ef56", status = "revoked"), "CD34"))
        assertFalse(revocable(LinkedDevice("ef56"), "CD34"))
    }

    @Test
    fun `daily cost summary names the month total and the first highest day`() {
        assertEquals("No spend recorded this calendar month.", dailyCostSummary(emptyList()))
        assertEquals("No spend recorded this calendar month.", dailyCostSummary(listOf(DailyUsage("2026-12-01", 0.0, 10))))
        assertEquals(
            "€0.40 spent this calendar month over 1 day with usage, highest day €0.40 on 2026-12-01.",
            dailyCostSummary(listOf(DailyUsage("2026-12-01", 0.4, 10))),
        )
        assertEquals(
            "€0.0042 spent this calendar month over 1 day with usage, highest day €0.0042 on 2026-12-01.",
            dailyCostSummary(listOf(DailyUsage("2026-12-01", 0.0042, 10))),
        )
        assertEquals(
            "€2.50 spent this calendar month over 3 days with usage, highest day €1.00 on 2026-12-02.",
            dailyCostSummary(listOf(DailyUsage("2026-12-01", 0.5), DailyUsage("2026-12-02", 1.0), DailyUsage("2026-12-03", 1.0))),
        )
    }

    @Test
    fun `daily amounts show up to four decimals below one cent`() {
        assertEquals("€1.25", dailyEur(1.25))
        assertEquals("€0.01", dailyEur(0.01))
        assertEquals("€0.0042", dailyEur(0.0042))
        assertEquals("€0.005", dailyEur(0.005))
        assertEquals("€0.00", dailyEur(0.0))
        assertEquals("€0.00", dailyEur(0.00001))
    }

    // --- Overview tiles ---------------------------------------------------------------------

    private fun json(text: String) = kotlinx.serialization.json.Json.parseToJsonElement(text)
    private fun at(minutesAgo: Long) = Instant.ofEpochMilli(now - minutesAgo * 60_000).toString()

    @Test
    fun `every tile shows loading, an older Core and a failed read the same way`() {
        val tiles = listOf(
            { s: Availability<Nothing> -> netWorthCard(s, now) },
            { s: Availability<Nothing> -> memeCard(s, now) },
            { s: Availability<Nothing> -> jobsCard(s, Availability.Loading, now) },
            { s: Availability<Nothing> -> spendCard(s) },
        )
        for (tile in tiles) {
            assertEquals(Tone.IDLE to "Loading", tile(Availability.Loading).let { it.tone to it.status })
            assertEquals("Requires newer Core", tile(Availability.Unsupported).status)
            val failed = tile(Availability.Failed(LoadFailure.NETWORK))
            assertEquals(Tone.WARN to "Unavailable", failed.tone to failed.status)
            assertEquals("—", failed.value)
            assertEquals("Check the connection to your Home Node.", failed.context)
        }
        // Paper stays on the memecoin tile in every state.
        assertEquals("Paper", memeCard(Availability.Failed(LoadFailure.FAILED), now).badge)
    }

    private fun total(parts: List<TotalPart>, partial: Boolean = false, total: String = "1234.5") =
        Availability.Ok(PortfolioTotal(at(1), "EUR", total, parts, partial))

    @Test
    fun `net worth names the parts, a missing part and a stale part`() {
        val ibkr = TotalPart("IBKR", "1000", at(2))
        val crypto = TotalPart("crypto", "234.5", at(20))
        val ok = netWorthCard(total(listOf(ibkr, crypto)), now)
        assertEquals("€1,234.50", ok.value)
        assertEquals("IBKR + Crypto · updated 1m ago", ok.context)
        assertEquals(Tone.OK to "Up to date", ok.tone to ok.status)

        val partial = netWorthCard(total(listOf(ibkr), partial = true, total = "1000"), now)
        assertEquals("€1,000.00", partial.value)
        assertEquals("Without Crypto: no value right now.", partial.context)
        assertEquals(Tone.WARN to "Partial", partial.tone to partial.status)
        assertEquals("Without IBKR: no value right now.", netWorthCard(total(listOf(crypto), partial = true), now).context)
        val nothing = netWorthCard(total(emptyList(), partial = true, total = "0"), now)
        assertEquals("—" to "No part has a value right now.", nothing.value to nothing.context)

        val empty = netWorthCard(total(emptyList(), total = "0"), now)
        assertEquals(Tone.IDLE to "Not set up", empty.tone to empty.status)
        assertEquals("Connect IBKR or add a crypto wallet.", empty.context)

        // IBKR is stale after 10 minutes, the wallets after an hour (Core's own limit).
        val oldIbkr = netWorthCard(total(listOf(ibkr.copy(asOf = at(11)), crypto)), now)
        assertEquals(Tone.WARN to "Stale", oldIbkr.tone to oldIbkr.status)
        assertEquals("IBKR value from 11m ago.", oldIbkr.context)
        assertEquals("Stale", netWorthCard(total(listOf(ibkr, crypto.copy(asOf = at(61)))), now).status)
        val noTime = netWorthCard(total(listOf(ibkr.copy(asOf = "not a time"))), now)
        assertEquals("Stale" to "IBKR value has no time.", noTime.status to noTime.context)
    }

    @Test
    fun `the net worth line needs two readable points and says the change`() {
        fun history(vararg values: String) = Availability.Ok(
            PortfolioHistory(Freshness("IBKR", null, at(1)), "EUR", values.mapIndexed { i, v -> HistoryPoint("2026-09-0${i + 1}T00:00:00Z", v) }),
        )
        val spark = netWorthSpark(history("1000", "x", "1048"))!!
        assertEquals(listOf(1000.0, 1048.0), spark.values)
        assertEquals("IBKR, 1M", spark.caption)
        assertEquals("IBKR value over 1 month: €1,000.00 to €1,048.00, +4.80%", spark.summary)
        assertNull(netWorthSpark(history("1000")))
        assertNull(netWorthSpark(Availability.Failed(LoadFailure.UNAVAILABLE)))
    }

    private val gate = """{"closed_trades":12,"min_closed_trades":30,"duration_days":5,"min_duration_days":28,"trading_days":4,
        "min_trading_days":7,"net_result_usd":"3.2","net_expectancy_usd":"0.26","enough_trades":false,"enough_time":false,
        "enough_days":false,"positive_expectancy":true,"passed":false}"""

    private fun meme(enabled: Boolean = true, running: Boolean = true, paused: Boolean = false, report: Boolean = true, stuck: Boolean = false,
                     asOf: String = at(0), passed: Boolean = false): Availability<MemeOverview> {
        val position = """{"mint":"7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU","strategy_version":3,"tokens":"10","cost_usd":"20",
            "value_usd":"21","opened_at":"${at(30)}","exit_failures":${if (stuck) 3 else 0},"stuck":$stuck}"""
        val fields = if (!report) "" else ""","strategy_version":3,"as_of":"$asOf","stake_usd":"100","equity_usd":"103.2",
            "pnl":{"realised_usd":"3","unrealised_usd":"1","failed_tx_fees_usd":"0.5","ai_cost_usd":"0.3","net_usd":"3.2"},
            "open_positions":[$position],"gate":${gate.replace("\"passed\":false", "\"passed\":$passed")},
            "goal":{"multiple_target":"2","multiple":null,"fraction_to_goal":null,"remaining_usd":null,"reached":null}"""
        val body = """{"mode":"paper","enabled":$enabled,"running":$running,"paused":$paused,"paused_at":null,"last_error":null,"resume":"x"$fields}"""
        return Availability.Ok(requireNotNull(readOverview(json(body))))
    }

    @Test
    fun `the memecoin tile is paper money with its gate, and one quiet line when off`() {
        val ok = memeCard(meme(), now)
        assertEquals("$103.20", ok.value)
        assertEquals("Net +$3.20 on $100.00 · 12 of 30 trades", ok.context)
        assertEquals(Tone.OK to "Running", ok.tone to ok.status)
        assertEquals("Paper", ok.badge)
        assertFalse(ok.quiet)
        assertEquals("Net +$3.20 on $100.00 · gate passed", memeCard(meme(passed = true), now).context)

        val off = memeCard(meme(enabled = false, running = false, report = false), now)
        assertTrue(off.quiet)
        assertEquals("Paper trading is off.", off.context)
        assertEquals("Paper", off.badge)

        assertEquals(Tone.WARN to "1 stuck", memeCard(meme(stuck = true), now).let { it.tone to it.status })
        assertEquals(Tone.WARN to "Paused", memeCard(meme(paused = true, stuck = true), now).let { it.tone to it.status })
        assertEquals(Tone.ERROR to "Not running", memeCard(meme(running = false), now).let { it.tone to it.status })
        assertEquals(Tone.WARN to "Stale", memeCard(meme(asOf = at(30)), now).let { it.tone to it.status })
        val starting = memeCard(meme(report = false), now)
        assertEquals("—" to "Starting", starting.value to starting.status)
        assertEquals("No report yet. A tick runs every minute.", starting.context)
    }

    private val gb = 1024L * 1024 * 1024
    private fun disk(used: Double?) = DiskStatus("system", if (used == null) "unknown" else "ok", 100 * gb, ((100 - (used ?: 0.0)) * gb).toLong(), used)
    private fun services(vararg states: String, used: Double? = 61.0) =
        Availability.Ok(ServicesResponse(states.mapIndexed { i, s -> ServiceStatus("Unit $i", "u$i.service", s) }, listOf(disk(used))))
    private fun registry(cpu: Double? = 12.0, memUsed: Long = 48) =
        Availability.Ok(Registry(live_host = LiveHost(0, cpu, 100 * gb, memUsed * gb, 3L * 86_400 + 2 * 3600)))

    @Test
    fun `the Home Node tile takes the worst finding as its tone and says what it is`() {
        val ok = nodeCard(true, services("active", "inactive"), registry())
        assertEquals("3d 2h", ok.value)
        assertEquals("Uptime · CPU 12% · Memory 48% · Disk 61%", ok.context)
        assertEquals(Tone.OK to "All OK", ok.tone to ok.status)

        assertEquals(Tone.ERROR to "Core not ready", nodeCard(false, services("active"), registry()).let { it.tone to it.status })
        assertEquals(Tone.ERROR to "2 services failed", nodeCard(true, services("failed", "failed"), registry()).let { it.tone to it.status })
        assertEquals(Tone.WARN to "Disk system filling up", nodeCard(true, services("active", used = 85.0), registry()).let { it.tone to it.status })
        // The worst wins over an earlier, milder finding.
        assertEquals(Tone.ERROR to "Memory at 95%", nodeCard(true, services("active", used = 85.0), registry(memUsed = 95)).let { it.tone to it.status })
        assertEquals(Tone.WARN to "CPU at 81%", nodeCard(true, services("active"), registry(cpu = 81.0)).let { it.tone to it.status })

        val loading = nodeCard(null, Availability.Loading, Availability.Loading)
        assertEquals(Tone.IDLE to "Loading", loading.tone to loading.status)
        // One failed read keeps what the others say.
        val partial = nodeCard(true, Availability.Failed(LoadFailure.FAILED), registry(cpu = null))
        assertEquals(Tone.WARN to "Some readings unavailable", partial.tone to partial.status)
        assertEquals("Uptime · Memory 48%", partial.context)
        // No answer at all is the connection, not Core: an offline phone never reads "Core not ready".
        val offline = Availability.Failed(LoadFailure.NETWORK)
        for (ready in listOf(null, false)) {
            val unreachable = nodeCard(ready, offline, offline)
            assertEquals(Tone.WARN to "Home Node unreachable", unreachable.tone to unreachable.status)
            assertEquals("Check the connection to your Home Node.", unreachable.context)
        }
        assertEquals("Some readings unavailable", nodeCard(true, offline, offline).status)
        assertEquals("Core not ready", nodeCard(false, offline, registry()).status)
        val none = nodeCard(true, Availability.Unsupported, Availability.Ok(Registry()))
        assertEquals("—" to "No live readings", none.value to none.context)
        assertEquals("All OK", none.status)
    }

    private val morningId = "0b6f3c2e-8d1a-4f5e-9c3b-2a1d0e9f8c71"
    private fun job(id: String, kind: String, enabled: Boolean = true, next: String? = null, failures: Int = 0, reason: String? = null, title: String? = null) =
        """{"id":"$id","kind":"$kind","cadence":"daily","at_minute":420,"enabled":$enabled,"revision":1,
            "params":${if (title == null) "{}" else "{\"title\":\"$title\"}"},"next_run_at":${next?.let { "\"$it\"" } ?: "null"},
            "failure_count":$failures,"paused_reason":${reason?.let { "\"$it\"" } ?: "null"}}"""
    private fun jobs(vararg list: String, status: String = "ok") =
        Availability.Ok(requireNotNull(readJobList(json("""{"status":"$status","time_zone":"Europe/Amsterdam","jobs":[${list.joinToString(",")}]}"""))))
    private fun morningRun(status: String, priorities: Int = 0, summary: String? = null): Availability<JobRun?> {
        val p = (1..priorities).joinToString(",") { """{"ref":"a$it","rank":$it,"reason":"r"}""" }
        val body = """{"runs":[{"id":"0b6f3c2e-8d1a-4f5e-9c3b-2a1d0e9f8c79","job_id":"$morningId","kind":"health_review","slot_at":"${at(120)}",
            "trigger":"schedule","status":"$status","error_code":null,"summary":${summary?.let { "\"$it\"" } ?: "null"},"summary_source":"deterministic",
            "priorities":[$p],"started_at":"${at(120)}","finished_at":"${at(119)}"}]}"""
        return Availability.Ok(requireNotNull(readRuns(json(body))).firstOrNull())
    }

    @Test
    fun `the jobs tile says what runs next, what is paused and how the morning check went`() {
        val list = jobs(
            job(morningId, "health_review", next = Instant.ofEpochMilli(now + 9 * 3_600_000).toString()),
            job("0b6f3c2e-8d1a-4f5e-9c3b-2a1d0e9f8c72", "reminder", next = Instant.ofEpochMilli(now + 30 * 3_600_000).toString(), title = "Bins"),
            job("0b6f3c2e-8d1a-4f5e-9c3b-2a1d0e9f8c73", "prompt", enabled = false, title = "News"),
        )
        val ok = jobsCard(list, morningRun("ok", priorities = 3, summary = "Nothing   urgent."), now)
        assertEquals("2", ok.value)
        assertEquals("Next: Morning check in 9h · 1 paused", ok.context)
        assertEquals(Tone.OK to "On schedule", ok.tone to ok.status)
        assertEquals("Morning check, 2h ago: OK · 3 priorities. Nothing urgent.", ok.note)
        assertEquals("Morning check, 2h ago: Failed", jobsCard(list, morningRun("failed"), now).note)
        assertEquals(Tone.WARN to "Morning check failed", jobsCard(list, morningRun("failed"), now).let { it.tone to it.status })
        assertNull(jobsCard(list, Availability.Ok(null), now).note)
        assertEquals("Morning check: latest run unavailable.", jobsCard(list, Availability.Failed(LoadFailure.FAILED), now).note)

        val failing = jobs(job(morningId, "reminder", failures = 1), job("0b6f3c2e-8d1a-4f5e-9c3b-2a1d0e9f8c72", "prompt", enabled = false, reason = "paused_after_failures"))
        assertEquals(Tone.WARN to "1 paused after failures", jobsCard(failing, Availability.Ok(null), now).let { it.tone to it.status })
        assertEquals("Nothing scheduled · 1 paused", jobsCard(failing, Availability.Ok(null), now).context)

        assertEquals("0" to "No jobs yet.", jobsCard(jobs(), Availability.Ok(null), now).let { it.value to it.context })
        assertEquals("Not running", jobsCard(jobs(status = "not_configured"), Availability.Ok(null), now).status)
        // A long summary is cut at a word.
        val long = jobsCard(list, morningRun("ok", summary = "word ".repeat(60)), now).note!!
        assertTrue(long, long.endsWith("word…") && long.length < 200)
    }

    @Test
    fun `the morning check run is read only when there is a morning check`() = runTest {
        val asked = mutableListOf<String>()
        val newest: suspend (String) -> Availability<List<JobRun>> = { id ->
            asked += id
            Availability.Ok(listOfNotNull((morningRun("ok") as Availability.Ok).value))
        }
        val withCheck = jobs(job(morningId, "health_review"), job("0b6f3c2e-8d1a-4f5e-9c3b-2a1d0e9f8c72", "reminder"))
        val (list, morning) = jobsWithMorning({ withCheck }, newest)
        assertEquals(withCheck, list)
        assertEquals(RunStatus.OK, morning.valueOrNull?.status)
        assertEquals(listOf(morningId), asked)

        asked.clear()
        assertEquals(Availability.Ok(null), jobsWithMorning({ jobs(job(morningId, "reminder")) }, newest).second)
        val failed = Availability.Failed(LoadFailure.NETWORK)
        assertEquals(failed to failed, jobsWithMorning({ failed }, newest))
        assertEquals(Availability.Unsupported, jobsWithMorning({ Availability.Unsupported }, newest).second)
        assertTrue(asked.isEmpty())
        // A failed run read stays its own failure; no run yet is Ok(null).
        assertEquals(failed, jobsWithMorning({ withCheck }, { failed }).second)
        assertEquals(Availability.Ok(null), jobsWithMorning({ withCheck }, { Availability.Ok(emptyList()) }).second)
    }

    @Test
    fun `the AI spend tile compares with the monthly budget`() {
        val ok = spendCard(Availability.Ok(SystemUsage(budget_eur = 50.0, spent_eur = 12.4, remaining_eur = 37.6)))
        assertEquals("€12.40", ok.value)
        assertEquals("€37.60 left of €50.00 this month", ok.context)
        assertEquals(Tone.OK to "Within budget", ok.tone to ok.status)
        val soft = spendCard(Availability.Ok(SystemUsage(budget_eur = 50.0, spent_eur = 41.0, remaining_eur = 9.0, above_soft_budget = true)))
        assertEquals(Tone.WARN to "Above soft budget", soft.tone to soft.status)
        val over = spendCard(Availability.Ok(SystemUsage(budget_eur = 50.0, spent_eur = 52.0, remaining_eur = -2.0, over_budget = true, above_soft_budget = true)))
        assertEquals(Tone.ERROR to "Over budget", over.tone to over.status)
        assertEquals("The €50.00 budget is used up.", over.context)
        // A negative remainder never shows as money left.
        assertEquals("€0.00 left of €50.00 this month", spendCard(Availability.Ok(SystemUsage(budget_eur = 50.0, spent_eur = 50.0, remaining_eur = -0.01))).context)
        assertEquals(Tone.IDLE to "No budget", spendCard(Availability.Ok(SystemUsage(spent_eur = 1.0))).let { it.tone to it.status })
    }

    @Test
    fun `tiles stack to one column at large font scales`() {
        assertEquals(2, tileColumns(1f))
        assertEquals(2, tileColumns(1.3f))
        assertEquals(1, tileColumns(1.5f))
        assertEquals(1, tileColumns(2f))
    }
}
