package com.hawkeynl.jarvis.network

import org.junit.Assert.assertEquals
import org.junit.Test

// Mirrors the chart tests in desktop tests/memecoin.test.mjs.
class MemeChartsTest {
    private fun trade(closedAt: String, net: String, exit: String = "take_profit") = ClosedTrade(
        "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU", 3, "1000", "25", "2026-10-31T10:00:00Z", closedAt, "25", "0.02", net, exit,
    )

    private fun strategy(id: String, net: String) =
        Strategy(id, "a", 1, true, false, "2026-11-01T10:00:00Z", "seed", Performance(0, net, "0", "0", 0, "0", null))

    @Test fun `equity series - empty, one trade, unsorted input, ties`() {
        assertEquals(emptyList<EquityPoint>(), equitySeries(emptyList()))
        assertEquals("0", maxDrawdown(emptyList()))
        assertEquals("No closed paper trades yet.", equitySummary(emptyList()))

        val one = equitySeries(listOf(trade("2026-11-01T10:00:00Z", "2.5")))
        assertEquals(listOf("2.5"), one.map { it.total })
        assertEquals("1 closed trade: net +$2.50, max drawdown $0.00", equitySummary(one))

        // Core sends newest first; the curve runs oldest first.
        val s = equitySeries(listOf(trade("2026-11-03T10:00:00Z", "0.2"), trade("2026-11-01T10:00:00Z", "0.1"), trade("2026-11-02T10:00:00Z", "-1")))
        assertEquals(listOf("0.1", "-1", "0.2"), s.map { it.net })
        assertEquals(listOf("0.1", "-0.9", "-0.7"), s.map { it.total })
        assertEquals("1.0", maxDrawdown(s))

        // Ties keep Core's order and both count.
        val tied = equitySeries(listOf(trade("2026-11-01T10:00:00Z", "1", "stop_loss"), trade("2026-11-01T10:00:00Z", "2")))
        assertEquals(listOf("1", "2"), tied.map { it.net })
        assertEquals("3", tied[1].total)
    }

    @Test fun `max drawdown - from zero on a negative curve, and from a later peak`() {
        val down = equitySeries(listOf(trade("2026-11-01T10:00:00Z", "-5"), trade("2026-11-02T10:00:00Z", "-3")))
        assertEquals("8", maxDrawdown(down))
        assertEquals("2 closed trades: net −$8.00, max drawdown $8.00", equitySummary(down))
        val peak = equitySeries(
            listOf(trade("2026-11-01T10:00:00Z", "10"), trade("2026-11-02T10:00:00Z", "-4"), trade("2026-11-03T10:00:00Z", "2"), trade("2026-11-04T10:00:00Z", "-6.5")),
        )
        assertEquals("8.5", maxDrawdown(peak))
    }

    @Test fun `equity totals are exact and round half away from zero only for display`() {
        assertEquals(listOf("0.1", "0.3"), equitySeries(listOf(trade("2026-11-01T10:00:00Z", "0.1"), trade("2026-11-02T10:00:00Z", "0.2"))).map { it.total })
        val half = equitySeries(listOf(trade("2026-11-01T10:00:00Z", "0.1"), trade("2026-11-02T10:00:00Z", "0.025")))
        assertEquals("0.125", half[1].total)
        assertEquals("0.13", equityCents(half[1].total))
        assertEquals("2 closed trades: net +$0.13, max drawdown $0.00", equitySummary(half))
        val down = equitySeries(listOf(trade("2026-11-01T10:00:00Z", "-0.1"), trade("2026-11-02T10:00:00Z", "-0.025")))
        assertEquals("-0.13", equityCents(down[1].total))
        assertEquals("2 closed trades: net −$0.13, max drawdown $0.13", equitySummary(down))
    }

    @Test fun `reason counts - most frequent first, ties by label, unknown codes and flags`() {
        assertEquals(emptyList<ReasonCount>(), reasonCounts(emptyList(), EXIT_REASONS, EXIT_FLAGS))
        val rows = reasonCounts(listOf("stop_loss", "rug_exit", "take_profit", "stop_loss", "future_exit", "leader_exit"), EXIT_REASONS, EXIT_FLAGS)
        assertEquals(
            listOf(
                Triple("Stop loss", 2, null), Triple("Copied wallet sold", 1, "Copy"), Triple("Other (future_exit)", 1, null),
                Triple("Rug warning", 1, "Rug"), Triple("Take profit", 1, null),
            ),
            rows.map { Triple(it.label, it.count, it.flag) },
        )
        val rejects = reasonCounts(listOf("bundled_launch", "liquidity_too_low", "creator_selling", "bundled_launch"), REJECT_REASONS, REJECT_FLAGS)
        assertEquals(
            listOf(Triple("bundled_launch", 2, "Rug filter"), Triple("creator_selling", 1, "Rug filter"), Triple("liquidity_too_low", 1, null)),
            rejects.map { Triple(it.code, it.count, it.flag) },
        )
    }

    @Test fun `strategy bars - best first around zero, ties by id`() {
        assertEquals(emptyList<StrategyBar>(), strategyBars(emptyList()))
        assertEquals(listOf(0.0 to 0.0), strategyBars(listOf(strategy("a", "0"))).map { it.net to it.share })
        val bars = strategyBars(listOf(strategy("c", "-4"), strategy("b", "2"), strategy("a", "2"), strategy("d", "8")))
        assertEquals(listOf("d", "a", "b", "c"), bars.map { it.strategy.id })
        assertEquals(listOf(1.0, 0.25, 0.25, -0.5), bars.map { it.share })
        assertEquals(listOf(-0.5, -1.0), strategyBars(listOf(strategy("x", "-3"), strategy("y", "-1.5"))).map { it.share })
    }
}
