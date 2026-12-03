package com.hawkeynl.jarvis.network

import com.hawkeynl.jarvis.storage.SessionRepository
import com.hawkeynl.jarvis.testing.InMemorySecureValueStore
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.client.plugins.contentnegotiation.ContentNegotiation
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.headersOf
import io.ktor.serialization.kotlinx.json.json
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class CoreReaderTest {
    private val endpoint = (HomeNodeEndpoint.parse("https://jarvis.test") as EndpointValidation.Valid).endpoint

    private fun reader(status: HttpStatusCode = HttpStatusCode.OK, body: String = "{}", token: String? = "token"): Pair<CoreReader, MockEngine> {
        val engine = MockEngine { respond(body, status, headersOf(HttpHeaders.ContentType, "application/json")) }
        val client = HttpClient(engine) {
            expectSuccess = false
            install(ContentNegotiation) { json(Json { ignoreUnknownKeys = true; explicitNulls = false }) }
        }
        val sessions = SessionRepository(InMemorySecureValueStore())
        if (token != null) sessions.saveLogin("device", token, Long.MAX_VALUE)
        return CoreReader(KtorJarvisApi(client), sessions) to engine
    }

    @Test
    fun `missing session token asks to sign in without calling Core`() = runTest {
        val (core, engine) = reader(token = null)
        assertEquals(Availability.Failed(LoadFailure.SIGNIN), core.read(endpoint, "/v1/agents", AgentsResponse.serializer()))
        assertTrue(engine.requestHistory.isEmpty())
    }

    @Test
    fun `an older Core without the route is unsupported, not an error`() = runTest {
        val expected = mapOf(
            HttpStatusCode.NotFound to Availability.Unsupported,
            HttpStatusCode.MethodNotAllowed to Availability.Unsupported,
            HttpStatusCode.Unauthorized to Availability.Failed(LoadFailure.SIGNIN),
            HttpStatusCode.Forbidden to Availability.Failed(LoadFailure.FORBIDDEN),
            HttpStatusCode.ServiceUnavailable to Availability.Failed(LoadFailure.UNAVAILABLE),
            HttpStatusCode.InternalServerError to Availability.Failed(LoadFailure.FAILED),
        )
        for ((status, availability) in expected) {
            assertEquals(availability, reader(status).first.read(endpoint, "/v1/agents", AgentsResponse.serializer()))
        }
    }

    @Test
    fun `reads send the bearer token and tolerate unknown keys and nulls`() = runTest {
        val (core, engine) = reader(
            body = """{"agent_count":1,"future":true,"agents":[{"id":"a","name":"Coder","description":null,"usage":null,"extra":[1]}]}""",
        )
        val result = core.read(endpoint, "/v1/agents", AgentsResponse.serializer())
        val agent = (result as Availability.Ok).value.agents.single()
        assertEquals("Coder", agent.name)
        assertEquals("", agent.description)
        assertEquals(null, agent.usage)
        val request = engine.requestHistory.single()
        assertEquals("https://jarvis.test/v1/agents", request.url.toString())
        assertEquals("Bearer token", request.headers[HttpHeaders.Authorization])
    }

    @Test
    fun `a typed call goes through the api guards and maps failures like a read`() = runTest {
        val body = """{"source":"Jarvis","as_of":"2026-12-03T10:00:00Z","base_currency":"EUR","total":"12.50","parts":[],"partial":false}"""
        val (core, engine) = reader(body = body)
        val result = core.call(endpoint) { e, t -> portfolioTotal(e, t) }
        assertEquals("12.50", (result as Availability.Ok).value.total)
        assertEquals("Bearer token", engine.requestHistory.single().headers[HttpHeaders.Authorization])
        assertEquals(Availability.Failed(LoadFailure.UNAVAILABLE), reader(HttpStatusCode.ServiceUnavailable).first.call(endpoint) { e, t -> portfolioTotal(e, t) })
        assertEquals(Availability.Unsupported, reader(HttpStatusCode.NotFound).first.call(endpoint) { e, t -> portfolioTotal(e, t) })
        // An answer the guards refuse is a failure.
        assertEquals(Availability.Failed(LoadFailure.FAILED), reader(body = "{}").first.call(endpoint) { e, t -> portfolioTotal(e, t) })
        val (signedOut, none) = reader(token = null)
        assertEquals(Availability.Failed(LoadFailure.SIGNIN), signedOut.call(endpoint) { e, t -> portfolioTotal(e, t) })
        assertTrue(none.requestHistory.isEmpty())
    }

    @Test
    fun `an unreadable shape is a failure, not a crash`() = runTest {
        val (core, _) = reader(body = """{"agents":"not a list"}""")
        assertEquals(Availability.Failed(LoadFailure.FAILED), core.read(endpoint, "/v1/agents", AgentsResponse.serializer()))
    }

    @Test
    fun `usage decodes daily and by_model, and an older Core without them reads as empty`() = runTest {
        val (core, _) = reader(
            body = """{"period":"current_calendar_month","budget_eur":20.0,"spent_eur":1.5,"by_backend":[],
                "by_model":[{"backend":"anthropic","model":"claude-x","spent_eur":1.25,"requests":3,"total_tokens":900,"failures":null},
                            {"backend":"local","model":null,"spent_eur":0.25,"total_tokens":100}],
                "daily":[{"day":"2026-12-01","spent_eur":0.5,"requests":1,"total_tokens":400,"input_tokens":300},
                         {"day":"2026-12-02","spent_eur":1.0,"total_tokens":600}]}""",
        )
        val usage = (core.read(endpoint, "/v1/system/usage", SystemUsage.serializer()) as Availability.Ok).value
        assertEquals(listOf(ModelUsage("anthropic", "claude-x", 1.25, 900), ModelUsage("local", "", 0.25, 100)), usage.by_model)
        assertEquals(listOf(DailyUsage("2026-12-01", 0.5, 400), DailyUsage("2026-12-02", 1.0, 600)), usage.daily)

        val (older, _) = reader(body = """{"budget_eur":20.0,"spent_eur":0.0,"by_backend":[]}""")
        val old = (older.read(endpoint, "/v1/system/usage", SystemUsage.serializer()) as Availability.Ok).value
        assertEquals(emptyList<ModelUsage>(), old.by_model)
        assertEquals(emptyList<DailyUsage>(), old.daily)
    }

    @Test
    fun `usage with badly typed daily or by_model is a failure`() = runTest {
        for (body in listOf(
            """{"daily":"not a list"}""",
            """{"daily":[{"day":"2026-12-01","spent_eur":[1]}]}""",
            """{"by_model":{"model":"x"}}""",
            """{"by_model":[{"model":"x","total_tokens":"many"}]}""",
            """{"daily":[{"day":20261201}]}""",
        )) {
            assertEquals(Availability.Failed(LoadFailure.FAILED), reader(body = body).first.read(endpoint, "/v1/system/usage", SystemUsage.serializer()))
        }
    }

    @Test
    fun `only fixed owner paths are requested`() = runTest {
        val (core, engine) = reader()
        for (path in listOf("/v1/../admin", "/v1/agents?x=1", "https://evil.test/v1/agents", "/readyz", "/v1/")) {
            assertEquals(Availability.Failed(LoadFailure.FAILED), core.read(endpoint, path, AgentsResponse.serializer()))
        }
        assertTrue(engine.requestHistory.isEmpty())
    }
}
