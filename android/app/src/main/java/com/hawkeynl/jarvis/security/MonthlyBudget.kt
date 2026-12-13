package com.hawkeynl.jarvis.security

import java.security.MessageDigest
import java.time.Instant
import java.util.UUID
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.*

/** Core `MAX_MONTHLY_BUDGET_CENTS` (€500): the highest hard budget a signed change may set. */
const val MAX_MONTHLY_BUDGET_CENTS = 50_000L
const val BUDGET_MUTATION = "device-signed-budget-v1"

/** Monthly paid-API budget in EUR cents, as Core reports and signs it. */
@Serializable
data class MonthlyBudget(val monthly_hard_cents: Long, val monthly_soft_cents: Long)

/** Shown only to a Core that accepts the signed budget. */
fun budgetEditable(policy: ModelPolicySnapshot) = policy.budget_mutation == BUDGET_MUTATION && policy.budget_sha256 != null

/** Whole euros with at most two decimals, "," or "." as separator, to cents; null otherwise. */
fun parseEuroCents(text: String): Long? {
    val match = Regex("""(\d{1,7})(?:[.,](\d{1,2}))?""").matchEntire(text.trim()) ?: return null
    return match.groupValues[1].toLong() * 100 + match.groupValues[2].padEnd(2, '0').toLong()
}

fun formatCents(cents: Long) = "€${cents / 100}.${(cents % 100).toString().padStart(2, '0')}"

/** Text for an input: whole euros stay short. */
fun centsInput(cents: Long) = if (cents % 100 == 0L) (cents / 100).toString() else formatCents(cents).drop(1)

/** First reason the amounts cannot be signed, or null. Mirrors Core's `MonthlyBudget::validate`. */
fun budgetIssue(hard: Long?, soft: Long?, max: Long = MAX_MONTHLY_BUDGET_CENTS): String? = when {
    hard == null || soft == null -> "Enter amounts in euros, with at most two decimals."
    hard < 0 || soft < 0 -> "Amounts cannot be negative."
    hard > max -> "The hard budget can be at most ${formatCents(max)}."
    soft > hard -> "The soft budget cannot be higher than the hard budget."
    else -> null
}

/** OS prompt text, built from the signed amounts. */
fun budgetPrompt(budget: MonthlyBudget) =
    "Set monthly budget to ${formatCents(budget.monthly_hard_cents)} (soft ${formatCents(budget.monthly_soft_cents)})"

/** A refused lowering may still be live (Core keeps the lower of the live and signed
 *  values), so a 403 is "not confirmed", never "unchanged". */
fun budgetRefused(status: Int) = when (status) {
    409 -> "Budget changed; refresh and try again"
    503 -> "Budget not applied or not verified; refresh to see the current state"
    else -> "Budget change not confirmed; refresh to see the current budget"
}

fun budgetSourceLabel(source: String?) = when (source) {
    "file" -> "Set in app"
    "core_env" -> "Core default"
    else -> "Unknown"
}

/** Why Core reports no usable saved budget, or null. */
fun budgetReason(reason: String?): String? = when (reason) {
    null -> null
    "budget_reload_required" -> "The live budget differs from the saved budget. Set the budget again to make them match."
    "budget_invalid" -> "The saved budget is invalid, so paid APIs are off. Set the budget again to repair it."
    else -> "The saved budget cannot be read safely, so paid APIs are off. Repair it on the Home Node."
}

/** client-core `MonthlyBudgetApproval` (`budget.monthly_set`). */
data class MonthlyBudgetApproval(
    val request: UUID, val nonce: ByteArray, val user: UUID, val device: UUID,
    val issued: Long, val expires: Long, val budget: MonthlyBudget, val hash: String,
) : DeviceMessage {
    /** Canonical payload: compact JSON of the operation, in client-core field order. */
    fun canonicalPayload(): String {
        require(budgetIssue(budget.monthly_hard_cents, budget.monthly_soft_cents) == null)
        require(hash.matches(Regex("[0-9a-fA-F]{64}")))
        return "{\"action\":\"budget_monthly_set\",\"monthly_hard_cents\":${budget.monthly_hard_cents}," +
            "\"monthly_soft_cents\":${budget.monthly_soft_cents},\"expected_budget_sha256\":\"$hash\"}"
    }

    fun operation(): JsonObject = Json.parseToJsonElement(canonicalPayload()).jsonObject

    override fun message(): ByteArray = approvalMessage(
        "budget.monthly_set", MessageDigest.getInstance("SHA-256").digest(canonicalPayload().toByteArray(Charsets.UTF_8)),
        request, nonce, user, device, issued, expires, Hex.decode(hash),
    )

    fun signed(signature: String): JsonObject {
        message()
        require(signature.matches(Regex("[0-9a-fA-F]{128}")))
        return buildJsonObject {
            put("request_id", request.toString()); put("nonce_hex", Hex.encode(nonce))
            put("user_id", user.toString()); put("device_id", device.toString())
            put("issued_at", Instant.ofEpochSecond(issued).toString())
            put("expires_at", Instant.ofEpochSecond(expires).toString())
            put("operation", operation()); put("signature_hex", signature)
        }
    }
}
