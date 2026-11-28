package com.hawkeynl.jarvis.network

import com.hawkeynl.jarvis.ui.relativeTime
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

// Mirrors desktop tests/memory.test.mjs and iOS MemoryTests.swift.
class MemoryTest {
    private fun id(n: Int) = "0190a1b2-c3d4-7e5f-8a9b-%012d".format(n)

    private fun factJson(n: Int) =
        """{"id":"${id(n)}","text":"Fact $n","sensitivity":3,"created_by":"jarvis","source_conversation_id":null,"revision":1,
            "created_at":"2026-11-20T10:00:00Z","updated_at":"2026-11-27T10:00:00Z"}"""

    /** Fact 1 with each field replaced by its raw JSON value. */
    private fun factWith(vararg fields: Pair<String, String>) =
        JsonObject(Json.parseToJsonElement(factJson(1)).jsonObject + fields.map { (k, v) -> k to Json.parseToJsonElement(v) }).toString()

    private fun body(facts: List<String>, next: String? = null) =
        Json.parseToJsonElement("""{"memories":[${facts.joinToString(",")}]${if (next == null) "" else ",\"next_before\":$next"}}""")

    private fun page(ns: List<Int>, next: String? = null): FactPage = Memory.readPage(body(ns.map { factJson(it) }, next))!!

    private fun fact(n: Int, sensitivity: Int = 3, byJarvis: Boolean = true) =
        MemoryFact(id(n), "Fact $n", sensitivity, byJarvis, 1, "2026-11-20T10:00:00Z", "2026-11-27T10:00:00Z")

    private fun http(status: Int, message: String? = null) = ApiResult.HttpError(status, message)

    @Test fun `a fact reads and anything off fails the whole page`() {
        assertEquals(listOf(fact(1)), page(listOf(1)).rows)
        val bad = listOf(
            "id" to "\"x\"", "text" to "\"\"", "text" to "\"${"a".repeat(301)}\"", "text" to "5", "sensitivity" to "0",
            "sensitivity" to "11", "sensitivity" to "2.5", "sensitivity" to "\"9\"", "created_by" to "\"web\"", "revision" to "-1",
            "revision" to "\"1\"", "updated_at" to "\"soon\"", "created_at" to "null",
        )
        for ((field, value) in bad) assertNull("$field=$value", Memory.readPage(body(listOf(factJson(2), factWith(field to value)))))
        // 300 characters (not UTF-16 units), the top sensitivity and the owner as author are fine.
        val ok = Memory.readPage(body(listOf(factWith("text" to "\"${"\uD835\uDC00".repeat(300)}\"", "sensitivity" to "10", "created_by" to "\"owner\""))))!!
        assertEquals(10, ok.rows.single().sensitivity)
        assertFalse(ok.rows.single().byJarvis)
    }

    @Test fun `the page takes a valid cursor, drops a bad one and refuses a bad shape`() {
        assertEquals("MjAyNi0xMS0yNlQx:Mw.~_-", page(listOf(1, 2), "\"MjAyNi0xMS0yNlQx:Mw.~_-\"").next)
        assertNull(page(listOf(1)).next)
        for (bad in listOf("\"\"", "\"a b\"", "\"a/b\"", "\"a&before=x\"", "\"${"x".repeat(129)}\"", "\"é\"", "5", "null", "true")) {
            assertNull(bad, page(listOf(1), bad).next)
        }
        assertNull(Memory.readPage(body((0..100).map { factJson(it) }))) // more than Core's page cap
        assertNull(Memory.readPage(Json.parseToJsonElement("""{"next_before":"abc"}""")))
        assertNull(Memory.readPage(Json.parseToJsonElement("""[]""")))
        assertEquals(FactPage(emptyList(), null), page(emptyList()))
        // A repeated id within one page shows once.
        assertEquals(listOf(id(1), id(2)), page(listOf(1, 1, 2)).rows.map { it.id })
    }

    @Test fun `older pages append without duplicates, only on the shown cursor`() {
        val first = page(listOf(1, 2), "\"c1\"")
        val next = Memory.append(first, "c1", page(listOf(2, 3), "\"c2\""))
        assertEquals(listOf(id(1), id(2), id(3)), next.rows.map { it.id })
        assertEquals("c2", next.next)
        // A reload moved the cursor on: the late page is dropped.
        assertSame(next, Memory.append(next, "c1", page(listOf(9))))
        assertNull(Memory.append(next, "c2", page(listOf(4))).next) // last page: no button
    }

    @Test fun `paging stops at the cap`() {
        val big = FactPage((0 until Memory.CAP - 1).map { fact(it) }, "c")
        val full = Memory.append(big, "c", FactPage(listOf(fact(Memory.CAP), fact(Memory.CAP + 1)), "d"))
        assertEquals(Memory.CAP, full.rows.size)
        assertNull(full.next)
        assertTrue(Memory.capped(full))
        assertFalse(Memory.capped(big))
    }

    @Test fun `private from nine, who saved it and when`() {
        assertEquals(9, Memory.PRIVATE_FROM)
        assertFalse(fact(1, sensitivity = 8).isPrivate)
        assertTrue(fact(1, sensitivity = 9).isPrivate)
        assertTrue(fact(1, sensitivity = 10).isPrivate)
        assertEquals("Saved by Jarvis", Memory.authorText(fact(1)))
        assertEquals("Saved by you", Memory.authorText(fact(1, byJarvis = false)))
        val now = java.time.Instant.parse("2026-11-27T12:00:00Z").toEpochMilli()
        assertEquals("Sensitivity 3/10 · Saved by Jarvis · Updated 2h ago", Memory.metaText(fact(1), relativeTime(fact(1).updatedAt, now)))
        assertEquals("Sensitivity 3/10 · Saved by Jarvis · Updated at an unknown time", Memory.metaText(fact(1), ""))
        assertEquals("1 (not sensitive)", Memory.sensitivityLabel(1))
        assertEquals("10 (very sensitive)", Memory.sensitivityLabel(10))
        assertEquals("5", Memory.sensitivityLabel(5))
    }

    @Test fun `an edit always sends the trimmed text and the sensitivity`() {
        val edit = (Memory.edit("  Likes tea  ", 9) as EditCheck.Ok).edit
        assertEquals(FactEdit("Likes tea", 9), edit)
        val json: JsonObject = edit.json()
        assertEquals(setOf("sensitivity", "text"), json.keys)
        assertEquals("Likes tea", json.getValue("text").jsonPrimitive.content)
        assertEquals(9, json.getValue("sensitivity").jsonPrimitive.int)
        for (text in listOf("", "   ", "a\nb", "a\u200Bb", "a".repeat(301))) {
            assertEquals(text, EditCheck.Refused(Memory.TEXT_RULE), Memory.edit(text, 3))
        }
        for (s in listOf(0, 11)) assertEquals(EditCheck.Refused("Sensitivity must be 1 to 10."), Memory.edit("ok", s))
    }

    @Test fun `read failures`() {
        assertEquals(MemoryFailure.OFF, Memory.failureOf(http(503, "memory is not enabled")))
        assertEquals(MemoryFailure.FAILED, Memory.failureOf(http(503, "busy")))
        assertEquals(MemoryFailure.FAILED, Memory.failureOf(http(503)))
        assertEquals(MemoryFailure.NO_API, Memory.failureOf(http(404)))
        assertEquals(MemoryFailure.NO_API, Memory.failureOf(http(405)))
        assertEquals(MemoryFailure.SIGNIN, Memory.failureOf(ApiResult.Unauthorized))
        assertEquals(MemoryFailure.UNREACHABLE, Memory.failureOf(ApiResult.Unreachable(UnreachableReason.TIMEOUT)))
        assertEquals(MemoryFailure.FAILED, Memory.failureOf(http(500, "internal error")))
        assertEquals(MemoryFailure.FAILED, Memory.failureOf(ApiResult.InvalidResponse("x")))
        assertTrue(Memory.failureText(MemoryFailure.OFF).startsWith(Memory.OFF_TITLE))
        assertTrue(Memory.failureText(MemoryFailure.OFF).contains("JARVIS_MEMORY_ENABLED"))
        assertTrue(Memory.failureText(MemoryFailure.NO_API).contains("no memory store yet"))
    }

    @Test fun `edit failures show only fixed text`() {
        assertEquals(EditFailure(Memory.CHANGED_TEXT, true), Memory.editFailure(http(409, "memory fact changed meanwhile")))
        assertEquals(EditFailure("Jarvis already has this fact saved.", false), Memory.editFailure(http(409, "this fact is saved already")))
        assertEquals(EditFailure(Memory.GONE_TEXT, true), Memory.editFailure(http(404, "not found")))
        assertEquals(EditFailure("A fact holds no markup or links.", false), Memory.editFailure(http(400, "a fact holds no markup or links")))
        assertEquals("Memory never keeps passwords, keys, tokens or seed phrases.",
            Memory.editFailure(http(400, "memory never keeps passwords, keys, tokens or seed phrases")).message)
        assertEquals("Sensitivity must be 1 to 10.", Memory.editFailure(http(400, "sensitivity must be 1 to 10")).message)
        assertEquals("A fact is one line of 1 to 300 visible characters.", Memory.editFailure(http(400, "a fact is one line of 1 to 300 visible characters")).message)
        assertEquals("A fact needs visible words and fewer special letters.",
            Memory.editFailure(http(400, "a fact needs visible words and fewer special letters")).message)
        // Unknown server text is never shown as is.
        assertEquals(Memory.REFUSED_TEXT, Memory.editFailure(http(400, "<b>owned</b>")).message)
        assertEquals(Memory.REFUSED_TEXT, Memory.editFailure(http(400)).message)
        assertFalse(Memory.editFailure(http(500, "<b>owned</b>")).message.contains("owned"))
        assertEquals(EditFailure(Memory.TEXT_RULE, false), Memory.editFailure(http(413)))
        assertTrue(Memory.editFailure(ApiResult.Unreachable(UnreachableReason.NETWORK)).reload)
        assertTrue(Memory.editFailure(http(503, "memory is not enabled")).message.startsWith("Not saved. Memory is off"))
        // The same list as desktop and iOS.
        assertEquals(5, Memory.REFUSALS.size)
    }

    @Test fun `delete failures`() {
        assertNull(Memory.deleteFailureText(http(404, "not found")))
        assertTrue(Memory.deleteFailureText(ApiResult.Unreachable(UnreachableReason.TIMEOUT))!!.contains("unknown whether the fact was deleted"))
        assertTrue(Memory.deleteFailureText(http(500, "internal error"))!!.startsWith("Not deleted."))
    }

    @Test fun `memory changed and every reconnect are hints to reload`() {
        assertTrue(Memory.isHint("memory.changed"))
        assertTrue(Memory.isHint("connection.ready"))
        assertFalse(Memory.isHint("conversation.updated"))
        assertFalse(Memory.isHint("memory.changed.extra"))
    }
}
