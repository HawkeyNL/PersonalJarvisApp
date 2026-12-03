package com.hawkeynl.jarvis.network

import com.hawkeynl.jarvis.storage.SessionRepository
import kotlinx.serialization.KSerializer
import kotlinx.serialization.json.Json

/**
 * Read-only owner endpoints for the hub and node pages, with the same session
 * token as the chat. Agent decisions go through `AgentApprovalService`.
 */
class CoreReader(
    private val api: JarvisApi,
    private val sessions: SessionRepository,
) {
    private val json = Json { ignoreUnknownKeys = true; explicitNulls = false; coerceInputValues = true }

    suspend fun <T> read(endpoint: HomeNodeEndpoint, path: String, serializer: KSerializer<T>): Availability<T> {
        val token = sessions.session().token ?: return Availability.Failed(LoadFailure.SIGNIN)
        val result = api.getAuthorized(endpoint, token, path)
        if (result !is ApiResult.Success) return result.failure()
        return try {
            Availability.Ok(json.decodeFromJsonElement(serializer, result.value))
        } catch (_: IllegalArgumentException) {
            // SerializationException included: a shape this app cannot read.
            Availability.Failed(LoadFailure.FAILED)
        }
    }

    /** One typed [JarvisApi] read (its guards included) with the session token, as an [Availability]. */
    suspend fun <T> call(endpoint: HomeNodeEndpoint, call: suspend JarvisApi.(HomeNodeEndpoint, String) -> ApiResult<T>): Availability<T> {
        val token = sessions.session().token ?: return Availability.Failed(LoadFailure.SIGNIN)
        val result = api.call(endpoint, token)
        return if (result is ApiResult.Success) Availability.Ok(result.value) else result.failure()
    }

    /** GET /v1/trading/ibkr/status; 404/405 (an older Core) is [Availability.Unsupported]. */
    suspend fun ibkrStatus(endpoint: HomeNodeEndpoint): Availability<IbkrStatus> {
        val token = sessions.session().token ?: return Availability.Failed(LoadFailure.SIGNIN)
        val result = api.ibkrStatus(endpoint, token)
        return if (result is ApiResult.Success) Availability.Ok(result.value) else result.failure()
    }
}
