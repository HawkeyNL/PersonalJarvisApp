package com.hawkeynl.jarvis.security

import java.security.MessageDigest
import java.util.UUID
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.*
import org.junit.Test

class MonthlyBudgetTest {
    // Core's fixed vector (crates/client-core/src/model_control.rs).
    private val payload = """{"action":"budget_monthly_set","monthly_hard_cents":12000,"monthly_soft_cents":10000,"expected_budget_sha256":"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"}"""
    private val payloadSha = "414ab78a2b9811eda7d2c203d758c3c03957e607d8c0ae7e41e9c9b7330e7c5a"

    private fun approval() = MonthlyBudgetApproval(
        UUID.fromString("01010101-0101-0101-0101-010101010101"), ByteArray(32) { 2 },
        UUID.fromString("03030303-0303-0303-0303-030303030303"), UUID.fromString("04040404-0404-0404-0404-040404040404"),
        1, 121, MonthlyBudget(12_000, 10_000), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    )

    @Test fun sharedRustPayloadAndMessageVector() {
        val approval = approval()
        assertEquals(payload, approval.canonicalPayload())
        assertEquals(payloadSha, Hex.encode(MessageDigest.getInstance("SHA-256").digest(payload.toByteArray())))
        val expected = Hex.encode("jarvis-privileged-config-v1\u0000".toByteArray()) + "0012" + Hex.encode("budget.monthly_set".toByteArray()) + payloadSha +
            "01".repeat(16) + "02".repeat(32) + "03".repeat(16) + "04".repeat(16) + "00000000000000010000000000000079" + approval.hash
        assertEquals(expected, Hex.encode(approval.message()))
        val signed = approval.signed("00".repeat(64))
        assertEquals("budget_monthly_set", signed["operation"]!!.jsonObject["action"]!!.jsonPrimitive.content)
        assertEquals("12000", signed["operation"]!!.jsonObject["monthly_hard_cents"]!!.jsonPrimitive.content)
        assertEquals("Set monthly budget to €120.00 (soft €100.00)", budgetPrompt(approval.budget))
    }

    @Test fun alteredOrInvalidBudgetCannotReuseSignatureBytes() {
        val original = approval()
        assertFalse(original.message().contentEquals(original.copy(budget = MonthlyBudget(12_001, 10_000)).message()))
        assertFalse(original.message().contentEquals(original.copy(budget = MonthlyBudget(12_000, 9_999)).message()))
        assertFalse(original.message().contentEquals(original.copy(hash = "00".repeat(32)).message()))
        for (invalid in listOf(
            original.copy(budget = MonthlyBudget(100, 101)), original.copy(budget = MonthlyBudget(50_001, 0)),
            original.copy(budget = MonthlyBudget(-1, -1)), original.copy(hash = "00".repeat(31)), original.copy(expires = 302),
        )) {
            assertThrows(IllegalArgumentException::class.java) { invalid.message() }
        }
        original.copy(budget = MonthlyBudget(0, 0)).message()
        original.copy(budget = MonthlyBudget(MAX_MONTHLY_BUDGET_CENTS, MAX_MONTHLY_BUDGET_CENTS)).message()
    }

    @Test fun eurosParseToCentsWithAtMostTwoDecimals() {
        for ((text, cents) in listOf("120" to 12_000L, "12,50" to 1_250L, "12.5" to 1_250L, "0" to 0L, "0.01" to 1L, " 500.00 " to 50_000L)) {
            assertEquals(text, cents, parseEuroCents(text))
        }
        for (text in listOf("", "12.505", "-1", "+1", "1e3", "1,000.00", "12.", ".5", "€12", "12 50", "12345678")) {
            assertNull(text, parseEuroCents(text))
        }
        for (cents in listOf(0L, 5L, 1_250L, 12_000L, 50_000L)) assertEquals(cents, parseEuroCents(centsInput(cents)))
        assertEquals("€0.05", formatCents(5))
    }

    @Test fun limitsMirrorCore() {
        assertNull(budgetIssue(0, 0))
        assertNull(budgetIssue(50_000, 50_000))
        assertNull(budgetIssue(12_000, 0))
        assertNotNull(budgetIssue(50_001, 0))
        assertNotNull(budgetIssue(100, 101))
        assertNotNull(budgetIssue(null, 0))
        assertNotNull(budgetIssue(10_000, 0, max = 5_000))
    }

    @Test fun refusalsNeverClaimTheBudgetIsUnchanged() {
        assertTrue(budgetRefused(409).contains("refresh"))
        assertTrue(budgetRefused(503).contains("not verified"))
        assertTrue(budgetRefused(403).startsWith("Budget change not confirmed"))
    }

    @Test fun snapshotDecodesBudgetFieldsAndOlderCores() {
        val json = Json { ignoreUnknownKeys = true }
        val base = """"models":[],"mutation":"unavailable","user_id":"u","device_id":"d","server_time":1"""
        val old = json.decodeFromString<ModelPolicySnapshot>("{$base}")
        assertNull(old.budget_mutation)
        assertFalse(budgetEditable(old))
        val new = json.decodeFromString<ModelPolicySnapshot>(
            """{$base,"budget":{"monthly_hard_cents":12000,"monthly_soft_cents":10000},"budget_source":null,""" +
                """"budget_sha256":"ab","budget_unavailable_reason":null,"budget_mutation":"device-signed-budget-v1","budget_max_cents":50000}""",
        )
        assertEquals(MonthlyBudget(12_000, 10_000), new.budget)
        assertTrue(budgetEditable(new))
        assertFalse(budgetEditable(new.copy(budget_mutation = "unavailable")))
        assertFalse(budgetEditable(new.copy(budget_sha256 = null)))
    }
}
