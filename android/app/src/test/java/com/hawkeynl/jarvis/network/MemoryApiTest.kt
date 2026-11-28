package com.hawkeynl.jarvis.network

import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpMethod
import io.ktor.http.HttpStatusCode
import io.ktor.http.content.TextContent
import io.ktor.http.headersOf
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class MemoryApiTest {
    private val endpoint = (HomeNodeEndpoint.parse("https://jarvis.test") as EndpointValidation.Valid).endpoint
    private val f1 = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b"

    private fun api(status: HttpStatusCode = HttpStatusCode.OK, body: String = """{"memories":[]}"""): Pair<KtorJarvisApi, MockEngine> {
        val engine = MockEngine { respond(body, status, headersOf(HttpHeaders.ContentType, "application/json")) }
        return KtorJarvisApi(HttpClient(engine) { expectSuccess = false }) to engine
    }

    @Test fun `the list asks for 50 and sends before only as Core sent it`() = runTest {
        val (memory, engine) = api()
        assertEquals(ApiResult.Success(FactPage(emptyList(), null)), memory.memories(endpoint, "token"))
        val first = engine.requestHistory.single()
        assertEquals(HttpMethod.Get, first.method)
        assertEquals("/v1/memories", first.url.encodedPath)
        assertEquals("50", first.url.parameters["limit"])
        assertNull(first.url.parameters["before"])
        assertEquals("Bearer token", first.headers[HttpHeaders.Authorization])

        val (older, olderEngine) = api(body = """{"memories":[],"next_before":"c2"}""")
        assertEquals(ApiResult.Success(FactPage(emptyList(), "c2")), older.memories(endpoint, "t", "MjAy:Mw.~_-"))
        assertEquals("MjAy:Mw.~_-", olderEngine.requestHistory.single().url.parameters["before"])
        for (bad in listOf("", "a b", "a&limit=1", "é", "x".repeat(129))) {
            val (m, e) = api()
            assertTrue(bad, m.memories(endpoint, "t", bad) is ApiResult.InvalidResponse)
            assertTrue(bad, e.requestHistory.isEmpty())
        }
    }

    @Test fun `Core's fixed error text comes along, so the page can tell off from another 503`() = runTest {
        val off = api(HttpStatusCode.ServiceUnavailable, """{"error":"memory is not enabled"}""").first.memories(endpoint, "t")
        assertEquals(ApiResult.HttpError(503, "memory is not enabled"), off)
        assertEquals(MemoryFailure.OFF, Memory.failureOf(off))
        assertEquals(ApiResult.HttpError(503, null), api(HttpStatusCode.ServiceUnavailable, "<html>proxy</html>").first.memories(endpoint, "t"))
        assertEquals(MemoryFailure.NO_API, Memory.failureOf(api(HttpStatusCode.MethodNotAllowed, "").first.memories(endpoint, "t")))
        assertEquals(ApiResult.Unauthorized, api(HttpStatusCode.Unauthorized, "").first.memories(endpoint, "t"))
        assertTrue(api(body = """{"memories":[{"id":"x"}]}""").first.memories(endpoint, "t") is ApiResult.InvalidResponse)
    }

    @Test fun `an edit patches both fields on the expected revision`() = runTest {
        val (memory, engine) = api(body = "{}")
        assertEquals(ApiResult.Success(Unit), memory.updateMemory(endpoint, "t", f1, 4, FactEdit("Likes tea", 9)))
        val patch = engine.requestHistory.single()
        assertEquals(HttpMethod.Patch, patch.method)
        assertEquals("/v1/memories/$f1", patch.url.encodedPath)
        assertEquals("4", patch.url.parameters["expected_revision"])
        assertEquals("""{"text":"Likes tea","sensitivity":9}""", (patch.body as TextContent).text)
        val refused = api(HttpStatusCode.Conflict, """{"error":"this fact is saved already"}""").first
        assertEquals(ApiResult.HttpError(409, "this fact is saved already"), refused.updateMemory(endpoint, "t", f1, 4, FactEdit("x", 1)))
    }

    @Test fun `ids and revisions that are off never leave the phone`() = runTest {
        val (memory, engine) = api(body = "{}")
        assertTrue(memory.updateMemory(endpoint, "t", "../x", 1, FactEdit("x", 1)) is ApiResult.InvalidResponse)
        assertTrue(memory.updateMemory(endpoint, "t", f1, -1, FactEdit("x", 1)) is ApiResult.InvalidResponse)
        assertTrue(memory.deleteMemory(endpoint, "t", "$f1/x") is ApiResult.InvalidResponse)
        assertTrue(engine.requestHistory.isEmpty())
    }

    @Test fun `a delete is a bearer DELETE of one fact`() = runTest {
        val (memory, engine) = api(body = """{"deleted":true}""")
        assertEquals(ApiResult.Success(Unit), memory.deleteMemory(endpoint, "t", f1))
        val request = engine.requestHistory.single()
        assertEquals(HttpMethod.Delete, request.method)
        assertEquals("/v1/memories/$f1", request.url.encodedPath)
        val gone = api(HttpStatusCode.NotFound, """{"error":"not found"}""").first.deleteMemory(endpoint, "t", f1)
        assertNull(Memory.deleteFailureText(gone))
    }
}
