package com.hawkeynl.jarvis.network

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

// Jarvis's memory: the facts Core keeps about the owner, as desktop src/memory.ts and iOS
// Memory.swift. Core's contract, the answer checks, paging and the fixed owner-facing wording.
// Pure, so tests load it directly.
//
//   GET    /v1/memories?limit=50&before=<cursor>  -> { memories: [Fact], next_before? }
//          newest-changed first; next_before only when older facts exist
//   PATCH  /v1/memories/{id}?expected_revision=N  {text, sensitivity} -> Fact
//   DELETE /v1/memories/{id}                      -> { deleted: true }
//
// 503 {"error":"memory is not enabled"} means the Home Node has memory off; a Core without the
// routes answers 404 or 405. Fact text is plain text: never rendered as markup or links.

data class MemoryFact(
    val id: String,
    val text: String,
    val sensitivity: Int,
    /** True when Jarvis saved it, false when the owner did. */
    val byJarvis: Boolean,
    val revision: Long,
    val createdAt: String,
    val updatedAt: String,
) {
    val isPrivate: Boolean get() = sensitivity >= Memory.PRIVATE_FROM
}

/** The facts on screen and Core's cursor for older ones; [next] is null when Core sent none or
 *  one that is not a valid cursor: both mean "no more pages". */
data class FactPage(val rows: List<MemoryFact>, val next: String?)

/** The PATCH body: always both fields. */
data class FactEdit(val text: String, val sensitivity: Int) {
    fun json(): JsonObject = buildJsonObject {
        put("text", text)
        put("sensitivity", sensitivity)
    }
}

sealed interface EditCheck {
    data class Ok(val edit: FactEdit) : EditCheck
    data class Refused(val message: String) : EditCheck
}

enum class MemoryFailure { OFF, NO_API, UNREACHABLE, SIGNIN, FAILED }

/** After a failed edit: the message, and whether the list must reload (and the editor close)
 *  because the fact is not what was edited any more. */
data class EditFailure(val message: String, val reload: Boolean)

object Memory {
    const val PATH = "/v1/memories"
    const val MAX_TEXT = 300
    /** Facts in one answer at most (Core's limit cap). */
    const val PAGE_MAX = 100
    /** Facts per page asked of Core. */
    const val PAGE_SIZE = 50
    /** Facts kept on screen across "Load older" pages (Core keeps 200 per owner). */
    const val CAP = 500
    /** From this sensitivity on a fact is private: only the Home Node's local brain uses it. */
    const val PRIVATE_FROM = 9
    val SENSITIVITIES = 1..10

    fun isSensitivity(value: Int): Boolean = value in SENSITIVITIES

    // ---- answer checks: anything off fails the whole page (fail closed) ----

    private fun time(o: JsonObject, key: String): String = o.str(key, 64).also { require(isoMillis(it) != null) }

    private fun readFact(x: JsonElement): MemoryFact {
        val o = x.obj()
        val id = o.str("id").also { require(isJobId(it)) }
        val text = o.str("text").also { require(it.isNotEmpty() && it.codePointCount(0, it.length) <= MAX_TEXT) }
        val sensitivity = o.int("sensitivity").also { require(it in 1L..10L) }.toInt()
        val byJarvis = when (o.str("created_by")) {
            "jarvis" -> true
            "owner" -> false
            else -> throw IllegalArgumentException()
        }
        return MemoryFact(id, text, sensitivity, byJarvis, o.int("revision"), time(o, "created_at"), time(o, "updated_at"))
    }

    /** GET /v1/memories; null when anything is off. A repeated id shows once. */
    fun readPage(x: JsonElement): FactPage? = guarded {
        val o = x.obj()
        val rows = unseen(o.array("memories", PAGE_MAX).map(::readFact), emptyList())
        val next = (o["next_before"] as? JsonPrimitive)?.takeIf { it.isString }?.content
        FactPage(rows, next?.takeIf(::isCursor))
    }

    /** Fact ids go into URL paths; Core's are UUIDs. */
    fun isFactId(id: String): Boolean = isJobId(id)

    // ---- paging ----

    /** Facts whose id is not shown yet, each once. */
    fun unseen(rows: List<MemoryFact>, have: List<MemoryFact>): List<MemoryFact> {
        val seen = have.mapTo(HashSet()) { it.id }
        return rows.filter { seen.add(it.id) }
    }

    /** Append the older page fetched with cursor [before], only while that cursor is still the
     *  shown one (a reload may have moved on). Facts already shown are dropped; at the cap
     *  paging stops. */
    fun append(have: FactPage, before: String, page: FactPage): FactPage {
        if (have.next != before) return have
        val rows = (have.rows + unseen(page.rows, have.rows)).take(CAP)
        return FactPage(rows, if (rows.size >= CAP) null else page.next)
    }

    fun capped(page: FactPage): Boolean = page.rows.size >= CAP

    /** A realtime event that means "read the facts again": Core's `memory.changed` hint (its
     *  payload is never read) or a (re)connect, after which hints may have been missed. */
    fun isHint(type: String): Boolean = type == "memory.changed" || type == "connection.ready"

    // ---- edit ----

    const val TEXT_RULE = "A fact is one line of 1 to 300 visible characters."

    /** The PATCH body (trimmed text and the sensitivity, always both), or why it cannot be sent. */
    fun edit(text: String, sensitivity: Int): EditCheck {
        val trimmed = text.trim()
        if (!validText(trimmed, MAX_TEXT)) return EditCheck.Refused(TEXT_RULE)
        if (!isSensitivity(sensitivity)) return EditCheck.Refused("Sensitivity must be 1 to 10.")
        return EditCheck.Ok(FactEdit(trimmed, sensitivity))
    }

    // ---- failures ----

    /** A failed read or write. */
    fun failureOf(result: ApiResult<*>): MemoryFailure = when (result) {
        is ApiResult.Unreachable -> MemoryFailure.UNREACHABLE
        ApiResult.Unauthorized -> MemoryFailure.SIGNIN
        is ApiResult.HttpError -> when {
            result.status == 401 -> MemoryFailure.SIGNIN
            result.status == 404 || result.status == 405 -> MemoryFailure.NO_API
            result.status == 503 && result.message == "memory is not enabled" -> MemoryFailure.OFF
            else -> MemoryFailure.FAILED
        }
        else -> MemoryFailure.FAILED
    }

    const val OFF_TITLE = "Memory is off"
    const val OFF_DETAIL = "Enable JARVIS_MEMORY_ENABLED on the Home Node to let Jarvis keep facts about you."
    const val NO_API_TITLE = "This Core has no memory store yet"
    const val NO_API_DETAIL = "Update Core on your Home Node to see and edit what Jarvis remembers."

    fun failureText(failure: MemoryFailure): String = when (failure) {
        MemoryFailure.OFF -> "$OFF_TITLE. $OFF_DETAIL"
        MemoryFailure.NO_API -> "$NO_API_TITLE. $NO_API_DETAIL"
        MemoryFailure.UNREACHABLE -> "No answer from your Home Node. Check the connection."
        MemoryFailure.SIGNIN -> "Your session is not valid. Sign this device in again."
        MemoryFailure.FAILED -> "Core returned an answer this app does not understand, or an error. Try again later."
    }

    /** Core's fixed refusals of an edit (400), shown as Core words them. Any other text from
     *  Core is never shown. */
    val REFUSALS = listOf(
        "sensitivity must be 1 to 10",
        "a fact is one line of 1 to 300 visible characters",
        "a fact holds no markup or links",
        "memory never keeps passwords, keys, tokens or seed phrases",
        "a fact needs visible words and fewer special letters",
    )

    private fun sentence(text: String) = "${text.take(1).uppercase()}${text.drop(1)}."

    const val CHANGED_TEXT = "This fact changed meanwhile, so your edit was not saved. The list is reloaded: check the fact and edit it again."
    const val DUPLICATE_TEXT = "Jarvis already has this fact saved."
    const val GONE_TEXT = "This fact is gone. The list is reloaded."
    const val REFUSED_TEXT = "Core refused this edit. Check the text and try again."
    const val SAVED = "Saved."
    const val DELETED = "Deleted."
    const val DELETE_CONFIRM = "Delete this fact? Jarvis forgets it."

    fun editFailure(result: ApiResult<*>): EditFailure {
        if (result is ApiResult.Unreachable) {
            return EditFailure("No answer from your Home Node. It is unknown whether the edit was saved; reloaded to check.", true)
        }
        val status = (result as? ApiResult.HttpError)?.status
        val message = (result as? ApiResult.HttpError)?.message
        return when (status) {
            409 -> if (message == "this fact is saved already") EditFailure(DUPLICATE_TEXT, false) else EditFailure(CHANGED_TEXT, true)
            404 -> EditFailure(GONE_TEXT, true)
            400 -> EditFailure(message?.takeIf { it in REFUSALS }?.let(::sentence) ?: REFUSED_TEXT, false)
            413 -> EditFailure(TEXT_RULE, false)
            else -> EditFailure("Not saved. ${failureText(failureOf(result))}", false)
        }
    }

    /** The notice after a failed delete; null when the fact is already gone. */
    fun deleteFailureText(result: ApiResult<*>): String? = when {
        result is ApiResult.HttpError && result.status == 404 -> null
        result is ApiResult.Unreachable -> "No answer from your Home Node. It is unknown whether the fact was deleted; reloaded to check."
        else -> "Not deleted. ${failureText(failureOf(result))}"
    }

    // ---- wording ----

    fun authorText(fact: MemoryFact): String = if (fact.byJarvis) "Saved by Jarvis" else "Saved by you"

    /** "Sensitivity 3/10 · Saved by Jarvis · Updated 2h ago"; [relative] is the updated time
     *  as "2h ago", or "" when it does not parse. */
    fun metaText(fact: MemoryFact, relative: String): String =
        listOf("Sensitivity ${fact.sensitivity}/10", authorText(fact), "Updated ${relative.ifEmpty { "at an unknown time" }}").joinToString(" · ")

    fun sensitivityLabel(n: Int): String = when (n) {
        1 -> "1 (not sensitive)"
        10 -> "10 (very sensitive)"
        else -> n.toString()
    }

    const val PRIVATE_NOTE = "Facts with sensitivity $PRIVATE_FROM or 10 are private: only the local brain on your Home Node uses them, never a cloud model."
    const val EMPTY_TITLE = "Nothing saved yet"
    const val EMPTY_DETAIL = "When you tell Jarvis something worth keeping, it shows here."
    const val CAP_TEXT = "Showing the newest 500 facts."
}
