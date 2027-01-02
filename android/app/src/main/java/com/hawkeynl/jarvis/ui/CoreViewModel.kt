package com.hawkeynl.jarvis.ui

import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.viewModelScope
import com.hawkeynl.jarvis.AppContainer
import com.hawkeynl.jarvis.network.AgentAuditResponse
import com.hawkeynl.jarvis.network.AgentsResponse
import com.hawkeynl.jarvis.network.ApiResult
import com.hawkeynl.jarvis.network.Availability
import com.hawkeynl.jarvis.network.CodingSessionsResponse
import com.hawkeynl.jarvis.network.DevicesResponse
import com.hawkeynl.jarvis.network.HomeNodeEndpoint
import com.hawkeynl.jarvis.network.IbkrPortfolio
import com.hawkeynl.jarvis.network.IbkrStatus
import com.hawkeynl.jarvis.network.JarvisApi
import com.hawkeynl.jarvis.network.JobList
import com.hawkeynl.jarvis.network.JobRun
import com.hawkeynl.jarvis.network.MemeOverview
import com.hawkeynl.jarvis.network.ModelPolicyList
import com.hawkeynl.jarvis.network.PairingRequestList
import com.hawkeynl.jarvis.network.PendingResponse
import com.hawkeynl.jarvis.network.PortfolioHistory
import com.hawkeynl.jarvis.network.PortfolioTotal
import com.hawkeynl.jarvis.network.Registry
import com.hawkeynl.jarvis.network.ServicesResponse
import com.hawkeynl.jarvis.network.SystemAuditResponse
import com.hawkeynl.jarvis.network.SystemUsage
import com.hawkeynl.jarvis.security.ApprovalOutcomeUnknownException
import com.hawkeynl.jarvis.security.PairingApproval
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.serialization.KSerializer

/** Everything the tab roots and node pages read from Core; each source loads on its own. */
data class CoreData(
    val agents: Availability<AgentsResponse> = Availability.Loading,
    val devices: Availability<DevicesResponse> = Availability.Loading,
    val pending: Availability<PendingResponse> = Availability.Loading,
    val sessions: Availability<CodingSessionsResponse> = Availability.Loading,
    val agentAudit: Availability<AgentAuditResponse> = Availability.Loading,
    val registry: Availability<Registry> = Availability.Loading,
    val models: Availability<ModelPolicyList> = Availability.Loading,
    val ibkr: Availability<IbkrPortfolio> = Availability.Loading,
    /** Unsupported on an older Core: the IBKR pane then infers the link from [ibkr]. */
    val ibkrStatus: Availability<IbkrStatus> = Availability.Loading,
    val usage: Availability<SystemUsage> = Availability.Loading,
    val services: Availability<ServicesResponse> = Availability.Loading,
    val systemAudit: Availability<SystemAuditResponse> = Availability.Loading,
    val pairing: Availability<PairingRequestList> = Availability.Loading,
    /** GET /readyz: true when ready, false when Core answered with an error status, null until
     *  checked or when no answer came (the phone or the Home Node is offline). */
    val ready: Boolean? = null,
    val total: Availability<PortfolioTotal> = Availability.Loading,
    /** IBKR's value over [NET_WORTH_RANGE], for the net worth sparkline. */
    val history: Availability<PortfolioHistory> = Availability.Loading,
    val meme: Availability<MemeOverview> = Availability.Loading,
    val jobs: Availability<JobList> = Availability.Loading,
    /** The morning check's newest run; Ok(null) without a morning check or a run. */
    val morning: Availability<JobRun?> = Availability.Loading,
    val loadedAt: Long = System.currentTimeMillis(),
    /** This phone's device id, so the device list never offers to revoke it. */
    val ownDevice: String? = null,
    val revoking: String? = null,
    val revokeError: String? = null,
    /** A revoke that is done with a warning, or whose outcome is unknown. */
    val revokeNotice: String? = null,
)

/** What a finished revoke leaves on the device list. Only a real refusal says "Not revoked". */
internal fun afterRevoke(data: CoreData, warning: String?, failure: Exception?): CoreData = when (failure) {
    null -> data.copy(revoking = null, revokeNotice = warning?.let { "Device revoked. Warning: $it" })
    is ApprovalOutcomeUnknownException -> data.copy(revoking = null, revokeNotice = failure.message)
    else -> data.copy(revoking = null, revokeError = "Not revoked: " + PairingApproval.displayName(failure.message ?: "Core did not confirm.", 160))
}

/**
 * Read-only Core data for the tab roots and node pages. Pages ask for a refresh when
 * they open; [clear] drops all data and cancels running reads when the app
 * locks or signs out.
 */
class CoreViewModel(private val container: AppContainer) : ViewModel() {
    private val _state = MutableStateFlow(CoreData())
    val state: StateFlow<CoreData> = _state.asStateFlow()
    private var scope = childScope()
    private var inFlight = mutableSetOf<String>()
    private var pairingReadAt: Long? = null

    private fun childScope() = CoroutineScope(viewModelScope.coroutineContext + SupervisorJob(viewModelScope.coroutineContext[Job]))

    private fun <T> source(path: String, serializer: KSerializer<T>, set: CoreData.(Availability<T>) -> CoreData): suspend (HomeNodeEndpoint) -> Unit =
        { endpoint ->
            val result = container.core.read(endpoint, path, serializer)
            _state.update { it.set(result) }
        }

    private val agents = source("/v1/agents", AgentsResponse.serializer()) { copy(agents = it) }
    private val devices: suspend (HomeNodeEndpoint) -> Unit = { endpoint ->
        val result = container.core.read(endpoint, "/v1/devices", DevicesResponse.serializer())
        val own = container.sessions.session().deviceId
        _state.update { it.copy(devices = result, ownDevice = own) }
    }
    private val pending = source("/v1/agent/pending", PendingResponse.serializer()) { copy(pending = it) }
    private val sessions = source("/v1/coding/sessions", CodingSessionsResponse.serializer()) { copy(sessions = it) }
    private val agentAudit = source("/v1/agent/audit", AgentAuditResponse.serializer()) { copy(agentAudit = it) }
    private val registry = source("/v1/system/registry", Registry.serializer()) { copy(registry = it) }
    private val models = source("/v1/system/models", ModelPolicyList.serializer()) { copy(models = it) }
    private val ibkr = source("/v1/trading/portfolio", IbkrPortfolio.serializer()) { copy(ibkr = it) }
    // The page and the pane can read the status at once; only the latest read lands.
    private var ibkrStatusRead = 0L
    private val ibkrStatus: suspend (HomeNodeEndpoint) -> Unit = { endpoint ->
        val read = ++ibkrStatusRead
        val result = container.core.ibkrStatus(endpoint)
        if (read == ibkrStatusRead) _state.update { it.copy(ibkrStatus = result) }
    }
    private val usage = source("/v1/system/usage", SystemUsage.serializer()) { copy(usage = it) }
    private val services = source("/v1/system/services", ServicesResponse.serializer()) { copy(services = it) }
    private val systemAudit = source("/v1/system/audit", SystemAuditResponse.serializer()) { copy(systemAudit = it) }
    private val pairing = source("/v1/auth/pairing/requests", PairingRequestList.serializer()) { copy(pairing = it) }

    /** A typed read through [JarvisApi] and its guards (routes with a query or a byte limit). */
    private fun <T> apiSource(call: suspend JarvisApi.(HomeNodeEndpoint, String) -> ApiResult<T>, set: CoreData.(Availability<T>) -> CoreData): suspend (HomeNodeEndpoint) -> Unit =
        { endpoint ->
            val result = container.core.call(endpoint, call)
            _state.update { it.set(result) }
        }

    private val ready: suspend (HomeNodeEndpoint) -> Unit = { endpoint ->
        // Only an HTTP answer says Core is not ready; no answer is the connection.
        val answer = when (container.api.ready(endpoint)) {
            is ApiResult.Success -> true
            is ApiResult.HttpError -> false
            else -> null
        }
        _state.update { it.copy(ready = answer) }
    }
    private val total = apiSource({ e, t -> portfolioTotal(e, t) }) { copy(total = it) }
    private val history = apiSource({ e, t -> valueHistory(e, t, NET_WORTH_RANGE) }) { copy(history = it) }
    private val meme = apiSource({ e, t -> memeOverview(e, t) }) { copy(meme = it) }
    private val jobList: suspend (HomeNodeEndpoint) -> Unit = { endpoint ->
        val (list, morning) = jobsWithMorning({ container.core.call(endpoint) { e, t -> jobs(e, t) } }) { id ->
            container.core.call(endpoint) { e, t -> jobRuns(e, t, id, limit = 1) }
        }
        _state.update { it.copy(jobs = list, morning = morning) }
    }

    private val _homeRefreshing = MutableStateFlow(false)
    /** True while the Jarvis tab's reads run, for its pull-to-refresh indicator. */
    val homeRefreshing: StateFlow<Boolean> = _homeRefreshing.asStateFlow()

    /** The Jarvis tab: what waits on you and the overview tiles, all read in parallel. */
    fun refreshHome() = refresh("home", pending, ibkr, ready, total, history, meme, jobList, usage, services, registry)
    fun refreshActivity() = refresh("activity", pending, sessions, agentAudit, agents)
    fun refreshSettings() = refresh("settings", registry, devices, services)
    fun refreshAgents() = refresh("agents", agents)
    fun refreshTasks() = refresh("tasks", sessions, pending, agentAudit)
    fun refreshIntegrations() = refresh("integrations", registry, models, ibkr, ibkrStatus)
    /** The IBKR pane's own refresh: only the status route (Core caches it 5 s). */
    fun refreshIbkrStatus() = refresh("ibkr-status", ibkrStatus)
    fun refreshHealth() = refresh("health", registry, usage, services, systemAudit)
    fun refreshContext() = refresh("context", devices)

    fun refreshPairing() {
        pairingReadAt = System.nanoTime()
        refresh("pairing", pairing)
    }

    /** For the tab roots: at most one pairing-list read per 30 seconds, since list reads
     *  share Core's five-per-minute pairing budget with candidates creating requests. */
    fun refreshPairingIfStale() {
        val last = pairingReadAt
        if (last == null || System.nanoTime() - last >= PAIRING_READ_GAP_NANOS) refreshPairing()
    }

    /** Drop a decided request locally: list reads share Core's five-per-minute
     *  pairing budget with candidates creating requests. */
    fun dropPairing(id: String) = _state.update { state ->
        val current = state.pairing
        if (current !is Availability.Ok) return@update state
        state.copy(pairing = Availability.Ok(current.value.copy(requests = current.value.requests.filter { it.id != id })))
    }

    private fun refresh(page: String, vararg loads: suspend (HomeNodeEndpoint) -> Unit) {
        // A run cancelled by clear() releases its key in the old set only.
        val flight = inFlight
        if (!flight.add(page)) return
        if (page == "home") _homeRefreshing.value = true
        scope.launch {
            try {
                val endpoint = container.settings.endpoint.first() ?: return@launch
                coroutineScope { loads.forEach { load -> launch { load(endpoint) } } }
                _state.update { it.copy(loadedAt = System.currentTimeMillis()) }
            } finally {
                flight.remove(page)
                // A run cancelled by clear() leaves the new set's indicator alone.
                if (page == "home" && flight === inFlight) _homeRefreshing.value = false
            }
        }
    }

    /** Revoke another device with a signed approval (one strong-biometric prompt), only
     *  while [unlocked] holds before and after the prompt. */
    fun revokeDevice(id: String, unlocked: () -> Boolean) {
        if (_state.value.revoking != null) return
        _state.update { it.copy(revoking = id, revokeError = null, revokeNotice = null) }
        scope.launch {
            var warning: String? = null
            val failure = try {
                warning = container.accountApprovals.revokeDevice(id, unlocked)
                null
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                error
            }
            _state.update { afterRevoke(it, warning, failure) }
            refreshContext()
        }
    }

    fun clear() {
        scope.cancel()
        scope = childScope()
        inFlight = mutableSetOf()
        _homeRefreshing.value = false
        pairingReadAt = null
        _state.value = CoreData()
    }

    companion object {
        private const val PAIRING_READ_GAP_NANOS = 30_000_000_000L

        fun factory(container: AppContainer): ViewModelProvider.Factory =
            object : ViewModelProvider.Factory {
                @Suppress("UNCHECKED_CAST")
                override fun <T : ViewModel> create(modelClass: Class<T>): T = CoreViewModel(container) as T
            }
    }
}
