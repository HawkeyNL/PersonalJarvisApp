package com.hawkeynl.jarvis.security

import com.hawkeynl.jarvis.network.ApiResult
import com.hawkeynl.jarvis.network.EndpointValidation
import com.hawkeynl.jarvis.network.HomeNodeEndpoint
import com.hawkeynl.jarvis.network.KtorJarvisApi
import com.hawkeynl.jarvis.network.UnreachableReason
import com.hawkeynl.jarvis.storage.SessionRepository
import com.hawkeynl.jarvis.testing.FakeDeviceKeyVault
import com.hawkeynl.jarvis.testing.InMemorySecureValueStore
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.client.engine.mock.toByteArray
import io.ktor.client.plugins.contentnegotiation.ContentNegotiation
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.headersOf
import io.ktor.serialization.kotlinx.json.json
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.bouncycastle.crypto.params.Ed25519PublicKeyParameters
import org.bouncycastle.crypto.signers.Ed25519Signer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class CopyWalletEnableTest {
    private val endpoint = (HomeNodeEndpoint.parse("https://jarvis.test") as EndpointValidation.Valid).endpoint

    /** Same bytes and refusals as client-core `meme_copy_wallet_enable_v1_matches_golden_bytes`. */
    @Test fun messageMatchesTheClientCoreVector() {
        val message = MemeCopyWalletEnableMessage(ADDRESS, NONCE, "ffeeddcc-bbaa-9988-7766-554433221100").message()
        assertEquals(
            "6a61727669732d6d656d652d636f70792d77616c6c65742d656e61626c652d763100" +
                "2b" +
                "536f3131313131313131313131313131313131313131313131313131313131313131313131313131313132" +
                NONCE + "ffeeddccbbaa99887766554433221100",
            Hex.encode(message),
        )
        for ((address, nonce) in listOf(
            "" to NONCE,
            "So1111111111111111111111111111111111111111O" to NONCE,
            "So111111111111111111111111111" to NONCE,
            "1".repeat(45) to NONCE,
            ADDRESS to NONCE.dropLast(2),
        )) {
            assertTrue("$address $nonce", runCatching { MemeCopyWalletEnableMessage(address, nonce, DEVICE_ID).message() }.isFailure)
        }
        assertTrue(runCatching { MemeCopyWalletEnableMessage(ADDRESS, NONCE, "not-a-device").message() }.isFailure)
    }

    @Test fun onlyAChallengeForThisWalletAndVersionIsSigned() {
        assertEquals(NONCE, copyEnableNonce(Json.parseToJsonElement(challenge()), ADDRESS))
        assertEquals("Requires newer Core", runCatching { copyEnableNonce(Json.parseToJsonElement(challenge(message = "meme-copy-wallet-enable-v2")), ADDRESS) }.exceptionOrNull()?.message)
        for (bad in listOf(challenge(address = OTHER), challenge(nonce = NONCE.dropLast(2)), challenge(nonce = NONCE.uppercase()), "[]", """{"message":"meme-copy-wallet-enable-v1"}""")) {
            assertTrue(bad, runCatching { copyEnableNonce(Json.parseToJsonElement(bad), ADDRESS) }.isFailure)
        }
    }

    @Test fun refusalsReadAsWords() {
        assertEquals("This wallet is not disabled by you, so there is nothing to enable.", copyChallengeRefusal(ApiResult.HttpError(409, null)))
        assertTrue(copyChallengeRefusal(ApiResult.HttpError(503, null)).startsWith("Copy is off"))
        assertEquals("This device may not approve a copy wallet enable.", copyChallengeRefusal(ApiResult.HttpError(403, null)))
        assertEquals("The challenge expired, so nothing changed. Enable again.", copyEnableRefusal(ApiResult.HttpError(409, null)))
        assertEquals("Core refused the signature, so nothing changed.", copyEnableRefusal(ApiResult.Unauthorized))
        assertTrue(copyEnableRefusal(ApiResult.Unreachable(UnreachableReason.TIMEOUT)).startsWith("The outcome is unknown"))
        assertTrue(copyEnableRefusal(ApiResult.HttpError(429, null)).startsWith("Too many"))
    }

    @Test fun enableFetchesTheChallengeAndSignsTheClientCoreBytes() = runTest {
        val fixture = Fixture()
        fixture.service.enable(ADDRESS)
        assertEquals(1, fixture.prompts)
        assertEquals("Enable paper copy wallet So11111111111111111111111111111111111111112", fixture.reason)
        val base = "/v1/trading/meme/copy/wallets/$ADDRESS/enable"
        assertEquals(listOf("$base/challenge", base), fixture.paths)
        val signature = Json.parseToJsonElement(fixture.bodies.last()).jsonObject["signature"]!!.jsonPrimitive.content
        val message = MemeCopyWalletEnableMessage(ADDRESS, NONCE, DEVICE_ID).message()
        val verifier = Ed25519Signer().apply {
            init(false, Ed25519PublicKeyParameters(Hex.decode(fixture.publicKey), 0))
            update(message, 0, message.size)
        }
        assertTrue(verifier.verifySignature(Hex.decode(signature)))
    }

    @Test fun aWrongOrRefusedChallengeNeverPrompts() = runTest {
        for (fixture in listOf(
            Fixture(challengeBody = challenge(address = OTHER)),
            Fixture(challengeBody = challenge(message = "meme-copy-wallet-enable-v0")),
            Fixture(challengeStatus = HttpStatusCode.ServiceUnavailable),
            Fixture(challengeStatus = HttpStatusCode.Conflict),
        )) {
            assertTrue(runCatching { fixture.service.enable(ADDRESS) }.isFailure)
            assertEquals(0, fixture.prompts)
            assertTrue(fixture.paths.none { it.endsWith("/enable") })
        }
        val bad = Fixture()
        assertTrue(runCatching { bad.service.enable("../strategies") }.isFailure)
        assertTrue(bad.paths.isEmpty())
    }

    @Test fun aRefusedOrUnconfirmedEnableFails() = runTest {
        val refused = runCatching { Fixture(enableStatus = HttpStatusCode.Unauthorized).service.enable(ADDRESS) }.exceptionOrNull()?.message
        assertEquals("Core refused the signature, so nothing changed.", refused)
        val unconfirmed = Fixture(enableBody = """{"address":"$ADDRESS","disabled_by_owner":true}""")
        assertTrue(runCatching { unconfirmed.service.enable(ADDRESS) }.isFailure)
    }

    @Test fun lockingDuringThePromptSendsNothing() = runTest {
        var unlocked = true
        val fixture = Fixture(onPrompt = { unlocked = false }, unlocked = { unlocked })
        unlocked = true // creating the fixture's key prompted once
        assertTrue(runCatching { fixture.service.enable(ADDRESS) }.isFailure)
        assertEquals(1, fixture.prompts)
        assertTrue(fixture.paths.none { it.endsWith("/enable") })
    }

    private fun challenge(address: String = ADDRESS, nonce: String = NONCE, message: String = "meme-copy-wallet-enable-v1") =
        """{"address":"$address","nonce":"$nonce","expires_at":"2026-12-05T12:05:00Z","message":"$message"}"""

    private inner class Fixture(
        private val challengeBody: String = challenge(),
        private val challengeStatus: HttpStatusCode = HttpStatusCode.OK,
        private val enableBody: String = """{"address":"$ADDRESS","disabled_by_owner":false}""",
        private val enableStatus: HttpStatusCode = HttpStatusCode.OK,
        onPrompt: () -> Unit = {},
        unlocked: () -> Boolean = { true },
    ) {
        val paths = mutableListOf<String>()
        val bodies = mutableListOf<String>()
        var prompts = 0
        var reason: String? = null
        private val store = InMemorySecureValueStore()
        private val vault = FakeDeviceKeyVault()
        private val identity = KeystoreBackedEd25519Identity(store, vault).apply {
            prompt = { text, cipher -> prompts++; reason = text; onPrompt(); cipher.also(vault::authorise) }
        }
        val publicKey: String = kotlinx.coroutines.runBlocking { identity.enrollmentKeyHex("fixture") }.also { prompts = 0; reason = null }
        private val sessions = SessionRepository(store).apply { saveLogin(DEVICE_ID, "fixture-session-not-a-secret", Long.MAX_VALUE) }
        private val api = KtorJarvisApi(
            HttpClient(MockEngine { request ->
                val path = request.url.encodedPath
                paths += path
                bodies += request.body.toByteArray().decodeToString()
                if (path.endsWith("/challenge")) respond(challengeBody, challengeStatus, JSON) else respond(enableBody, enableStatus, JSON)
            }) {
                expectSuccess = false
                install(ContentNegotiation) { json(Json { ignoreUnknownKeys = true; explicitNulls = false }) }
            },
        )
        val service = CopyWalletEnableService(api, sessions, { endpoint }, identity, ApprovalLock(), unlocked)
    }

    private companion object {
        const val ADDRESS = "So11111111111111111111111111111111111111112"
        const val OTHER = "So11111111111111111111111111111111111111113"
        const val DEVICE_ID = "04040404-0404-0404-0404-040404040404"
        const val NONCE = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"
        val JSON = headersOf(HttpHeaders.ContentType, "application/json")
    }
}
