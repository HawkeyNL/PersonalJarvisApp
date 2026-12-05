package com.hawkeynl.jarvis.security

import com.hawkeynl.jarvis.network.ApiResult
import com.hawkeynl.jarvis.network.HomeNodeEndpoint
import com.hawkeynl.jarvis.network.JarvisApi
import com.hawkeynl.jarvis.network.isCopyWalletAddress
import com.hawkeynl.jarvis.network.shortMint
import com.hawkeynl.jarvis.storage.SessionRepository
import java.nio.ByteBuffer
import java.util.UUID
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** Exact v1 client-core `meme_copy_wallet_enable_message`: domain, the address's length (one
 *  byte), the address (base58 ASCII, 32 to 44 characters), the 32-byte challenge nonce, the
 *  signing device's id. */
data class MemeCopyWalletEnableMessage(val address: String, val nonceHex: String, val deviceId: String) : DeviceMessage {
    override fun message(): ByteArray {
        require(isCopyWalletAddress(address)) { "Invalid wallet address" }
        require(HEX64.matches(nonceHex)) { "Invalid enable challenge" }
        require(PairingApproval.canonicalUuid.matches(deviceId)) { "Invalid UUID" }
        val domain = DOMAIN.toByteArray(Charsets.US_ASCII)
        val wallet = address.toByteArray(Charsets.US_ASCII)
        val device = UUID.fromString(deviceId)
        return ByteBuffer.allocate(domain.size + 1 + wallet.size + 32 + 16)
            .put(domain).put(wallet.size.toByte()).put(wallet).put(Hex.decode(nonceHex))
            .putLong(device.mostSignificantBits).putLong(device.leastSignificantBits).array()
    }

    companion object {
        const val DOMAIN = "jarvis-meme-copy-wallet-enable-v1\u0000"
        /** The challenge's `message`: the version of the bytes above. */
        const val VERSION = "meme-copy-wallet-enable-v1"
        private val HEX64 = Regex("^[0-9a-fA-F]{64}$")
    }
}

/** The nonce of Core's enable challenge, once it is for [address] and the message version this
 *  app signs; anything else fails before any prompt. */
fun copyEnableNonce(challenge: JsonElement, address: String): String {
    val c = challenge as? JsonObject ?: error(INVALID_CHALLENGE)
    fun text(key: String) = (c[key] as? JsonPrimitive)?.takeIf { it.isString }?.content
    if (text("message") != MemeCopyWalletEnableMessage.VERSION) error("Requires newer Core")
    if (text("address") != address) error(INVALID_CHALLENGE)
    return text("nonce")?.takeIf { Regex("^[0-9a-f]{64}$").matches(it) } ?: error(INVALID_CHALLENGE)
}

private const val INVALID_CHALLENGE = "Core sent an invalid enable challenge. Nothing was signed."

/** Core's refusal of an enable challenge, in words; never Core's body. Nothing was signed. */
fun copyChallengeRefusal(result: ApiResult<*>): String = when (result) {
    is ApiResult.Success -> INVALID_CHALLENGE
    ApiResult.Unauthorized -> "Your session is not valid, so nothing was signed. Sign this device in again."
    is ApiResult.Unreachable -> "No answer from the Home Node. Nothing was signed."
    is ApiResult.InvalidResponse -> INVALID_CHALLENGE
    is ApiResult.HttpError -> when (result.status) {
        503 -> "Copy is off, or Core could not reach its database. Nothing was signed."
        409 -> "This wallet is not disabled by you, so there is nothing to enable."
        403 -> "This device may not approve a copy wallet enable."
        404 -> "Core has no copy wallet with this address."
        429 -> "Too many copy wallet changes. Wait a minute, then try again."
        else -> "Core refused the enable challenge (HTTP ${result.status}). Nothing was signed."
    }
}

/** Core's refusal of the signed enable, in words. The challenge is used up either way. */
fun copyEnableRefusal(result: ApiResult<*>): String = when (result) {
    is ApiResult.Success -> "Core did not confirm the enable. Reload to check it."
    // Core answers 401 for a refused signature too: report it, do not sign out here.
    ApiResult.Unauthorized -> "Core refused the signature, so nothing changed."
    // The signed enable may have reached Core before the answer failed.
    is ApiResult.Unreachable, is ApiResult.InvalidResponse -> "The outcome is unknown. Reload to see whether the wallet was enabled."
    is ApiResult.HttpError -> when (result.status) {
        409 -> "The challenge expired, so nothing changed. Enable again."
        503 -> "Copy is off, or Core could not save the enable. Reload to check it, then try again."
        404 -> "Core has no copy wallet with this address."
        429 -> "Too many copy wallet changes. Wait a minute, then try again."
        else -> "Core refused the enable (HTTP ${result.status}). Reload to check it."
    }
}

/** Enable a paper copy wallet the owner disabled (or Claude paused): fetch Core's challenge,
 *  check it is for this wallet, sign `meme_copy_wallet_enable_message` after the strong-
 *  biometric prompt and post the signature. [unlocked], the endpoint and the session are
 *  checked before and again after the prompt. Throws with a message for the owner on anything
 *  but Core's confirmation. */
class CopyWalletEnableService(
    private val api: JarvisApi,
    private val sessions: SessionRepository,
    private val endpoint: suspend () -> HomeNodeEndpoint?,
    private val identity: DeviceIdentity,
    private val approvals: ApprovalLock,
    private val unlocked: () -> Boolean,
) {
    suspend fun enable(address: String) = approvals.exclusive {
        check(unlocked()) { "App locked" }
        require(isCopyWalletAddress(address)) { "Invalid wallet address" }
        val origin = endpoint() ?: error("Home Node missing")
        val session = sessions.session()
        val token = session.token ?: error("Sign in again")
        val device = session.deviceId ?: error("Device not paired")
        val path = "/v1/trading/meme/copy/wallets/$address/enable"
        val challenge = when (val result = api.postAuthorizedJson(origin, token, "$path/challenge", JsonObject(emptyMap()))) {
            is ApiResult.Success -> result.value
            else -> error(copyChallengeRefusal(result))
        }
        // Built once before prompting, so a malformed challenge never prompts.
        val message = MemeCopyWalletEnableMessage(address, copyEnableNonce(challenge, address), device).also { it.message() }
        val signature = identity.sign(message, "Enable paper copy wallet ${shortMint(address)}")
        currentCoroutineContext().ensureActive()
        check(unlocked() && endpoint() == origin && sessions.session() == session) { "Session changed or Jarvis locked; nothing was enabled." }
        when (val result = api.postAuthorizedJson(origin, token, path, JsonObject(mapOf("signature" to JsonPrimitive(signature))))) {
            is ApiResult.Success -> {
                val answer = result.value as? JsonObject
                check(answer?.get("address") == JsonPrimitive(address) && answer["disabled_by_owner"] == JsonPrimitive(false)) {
                    copyEnableRefusal(result)
                }
            }
            else -> error(copyEnableRefusal(result))
        }
    }
}
