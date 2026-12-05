package com.hawkeynl.jarvis.ui

import android.content.ClipData
import android.content.ClipboardManager
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.hawkeynl.jarvis.network.COPY_DROP_REASONS
import com.hawkeynl.jarvis.network.COPY_EMPTY_TEXT
import com.hawkeynl.jarvis.network.COPY_ENABLED_TEXT
import com.hawkeynl.jarvis.network.COPY_OFF_ENABLE_TEXT
import com.hawkeynl.jarvis.network.COPY_OFF_TEXT
import com.hawkeynl.jarvis.network.COPY_WALLET_SOURCES
import com.hawkeynl.jarvis.network.CopySignal
import com.hawkeynl.jarvis.network.CopyThresholds
import com.hawkeynl.jarvis.network.CopyWallet
import com.hawkeynl.jarvis.network.DASH
import com.hawkeynl.jarvis.network.INSIDER_GATE_TEXT
import com.hawkeynl.jarvis.network.MemeFailure
import com.hawkeynl.jarvis.network.MemeRead
import com.hawkeynl.jarvis.network.WriteOutcome
import com.hawkeynl.jarvis.network.asOfText
import com.hawkeynl.jarvis.network.budgetText
import com.hawkeynl.jarvis.network.clock
import com.hawkeynl.jarvis.network.copyDisableOutcome
import com.hawkeynl.jarvis.network.copyEnableFailureText
import com.hawkeynl.jarvis.network.copyEnableNotes
import com.hawkeynl.jarvis.network.copyChangedBy
import com.hawkeynl.jarvis.network.copyFigures
import com.hawkeynl.jarvis.network.copySignalView
import com.hawkeynl.jarvis.network.copyWalletHold
import com.hawkeynl.jarvis.network.copyWalletStatus
import com.hawkeynl.jarvis.network.formatDecimal
import com.hawkeynl.jarvis.network.formatPrice
import com.hawkeynl.jarvis.network.memeFailureText
import com.hawkeynl.jarvis.network.reasonLabel
import com.hawkeynl.jarvis.network.shortMint
import com.hawkeynl.jarvis.network.signedBpsPct
import com.hawkeynl.jarvis.network.thresholdsText
import com.hawkeynl.jarvis.network.unconfirmedOutcome
import com.hawkeynl.jarvis.network.updatedText
import com.hawkeynl.jarvis.network.usd
import com.hawkeynl.jarvis.security.CopyWalletEnableService
import com.hawkeynl.jarvis.security.PairingApproval
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

// Copy wallets (as on desktop and iOS): the wallets Core
// follows on PAPER, with Core's own thresholds next to their numbers, and the copy signals.
// Read-only. Core's trading.meme.copy_wallet_changed hint and every realtime reconnect read
// again; a failed reload keeps what is shown and says so. No address leaves for another host.

@Composable
internal fun CopyWalletsPage(actions: JarvisViewModel, back: () -> Unit, open: (String) -> Unit) {
    val wallets = remember { MemeLoader(actions, keepShown = true) { e, t -> memeCopyWallets(e, t) } }
    val signals = remember { MemeLoader(actions, keepShown = true) { e, t -> memeCopySignals(e, t) } }
    val hints by actions.copyWalletHints.collectAsStateWithLifecycle()
    // The first read, then one per hint; a newer hint cancels the read before it.
    LaunchedEffect(wallets, hints) { wallets.load() }
    LaunchedEffect(signals, hints) { signals.load() }
    val scope = rememberCoroutineScope()
    val now = rememberNow()

    fun refresh() {
        scope.launch { wallets.load() }
        scope.launch { signals.load() }
    }

    PushedPage(
        "Copy wallets", "Wallets Core follows on paper, and what copying them would have done. A simulation: no wallet, no orders.", back,
        trailing = { GhostButton("Refresh", ::refresh) },
    ) {
        Row(horizontalArrangement = Arrangement.spacedBy(JvSpace.sm), verticalAlignment = Alignment.CenterVertically) {
            StatusBadge("Paper")
            wallets.updatedAt?.let { MutedText(updatedText(it)) }
        }
        when (val state = wallets.state) {
            MemeRead.Loading -> Skeleton("Loading copy wallets…")
            is MemeRead.Failed -> Unavailable(
                "Copy wallets", JvIcon.ALERT, kind = UnavailableKind.ERROR, detail = copyFailureText(state.failure), onRetry = ::refresh,
            )
            is MemeRead.Ok -> {
                val data = state.data
                wallets.quiet?.let { StaleBanner(it, ::refresh) }
                if (!data.enabled) Banner("Copy is off. $COPY_OFF_TEXT", warn = true)
                val notes = listOfNotNull(
                    data.budget?.let(::budgetText), INSIDER_GATE_TEXT.takeIf { data.insiderGateEvaluated != true }, thresholdsText(data.thresholds),
                )
                ListSection(null) {
                    Column(Modifier.padding(JvSpace.lg), verticalArrangement = Arrangement.spacedBy(JvSpace.xs)) { notes.forEach { MutedText(it) } }
                }
                ListSection("Wallets · dropped last") {
                    if (data.wallets.isEmpty()) EmptyState(COPY_EMPTY_TEXT, compact = true)
                    data.wallets.forEachIndexed { i, w ->
                        if (i > 0) ListDivider()
                        WalletRow(w, data.thresholds, now) { open(w.address) }
                    }
                }
            }
        }

        ListSection("Recent copy signals · newest first") {
            when (val state = signals.state) {
                MemeRead.Loading -> Skeleton("Loading copy signals…")
                is MemeRead.Failed -> FailedLine("copy signals", state.failure) { scope.launch { signals.load() } }
                is MemeRead.Ok -> {
                    if (state.data.isEmpty()) EmptyState("No copy signals in the last 90 days.", compact = true)
                    state.data.forEachIndexed { i, s ->
                        if (i > 0) ListDivider()
                        SignalRow(s, now, withWallet = true)
                    }
                    signals.quiet?.let { MutedText("Could not refresh copy signals. ${memeFailureText(it)}", Modifier.padding(JvSpace.lg)) }
                }
            }
        }
        MutedText("Paper only: copy amounts are simulated and never part of net worth. Lateness is our fill price against the leader's.")
    }
}

/** One wallet in the list: the row opens it; the copy button sits outside the row. */
@Composable
private fun WalletRow(w: CopyWallet, thresholds: CopyThresholds?, now: Long, open: () -> Unit) {
    val (status, statusTone) = copyWalletStatus(w)
    val figures = copyFigures(w, thresholds)
    val net = figures.first { it.label == "Copy net" }
    Row(Modifier.fillMaxWidth().padding(end = JvSpace.sm), verticalAlignment = Alignment.Top) {
        Column(
            Modifier.weight(1f).clickable(role = Role.Button, onClickLabel = "Open wallet", onClick = open)
                .padding(start = JvSpace.lg, top = JvSpace.md, bottom = JvSpace.md, end = JvSpace.sm),
            verticalArrangement = Arrangement.spacedBy(JvSpace.xxs),
        ) {
            Row(horizontalArrangement = Arrangement.spacedBy(JvSpace.sm), verticalAlignment = Alignment.CenterVertically) {
                Mono(shortMint(w.address), "Wallet ${shortMint(w.address)}")
                StatusBadge(status, tone = tone(statusTone))
                copyWalletHold(w)?.let { (label, t) -> StatusBadge(label, tone = tone(t)) }
            }
            Text("${net.label} ${net.value} · paper", color = signColor(net.signed), style = MaterialTheme.typography.bodyMedium.tabular())
            MutedText(figures.filter { it !== net }.joinToString(" · ") { f -> "${f.label} ${f.value}" + (f.limit?.let { " ($it)" } ?: "") })
            MutedText("${copyChangedBy(w.changedBy)} · ${asOfText(w.changedAt, now)}")
        }
        CopyAddressButton(w.address)
    }
}

/** One copy signal; [withWallet] adds the leader's address (the list of every wallet). */
@Composable
private fun SignalRow(s: CopySignal, now: Long, withWallet: Boolean) {
    val view = copySignalView(s)
    Column(
        Modifier.fillMaxWidth().semantics(mergeDescendants = true) {}.padding(horizontal = JvSpace.lg, vertical = JvSpace.md),
        verticalArrangement = Arrangement.spacedBy(JvSpace.xxs),
    ) {
        Row(horizontalArrangement = Arrangement.spacedBy(JvSpace.sm), verticalAlignment = Alignment.CenterVertically) {
            Text("${view.side} · ${view.outcome}", Modifier.weight(1f), style = MaterialTheme.typography.titleSmall)
            MutedText(asOfText(s.detectedAt, now))
        }
        if (view.reason.isNotEmpty()) Text(view.reason, style = MaterialTheme.typography.bodyMedium)
        MutedText(
            listOfNotNull(
                if (withWallet) "wallet ${shortMint(s.wallet)}" else null, "token ${shortMint(s.mint)}",
                "leader ${formatPrice(s.leaderPriceUsd, "USD")}", s.ourPriceUsd?.let { "ours ${formatPrice(it, "USD")}" },
                s.latenessBps?.let { "lateness ${signedBpsPct(it)}" }, "version ${s.strategyVersion}",
            ).joinToString(" · "),
        )
    }
}

/** Copies the full address; the shown one is shortened. A failed copy stays "Copy". */
@Composable
private fun CopyAddressButton(address: String) {
    val context = LocalContext.current
    var copied by remember(address) { mutableStateOf(false) }
    GhostButton(
        if (copied) "Copied" else "Copy",
        {
            copied = runCatching {
                val clipboard = context.getSystemService(ClipboardManager::class.java) ?: return@runCatching false
                clipboard.setPrimaryClip(ClipData.newPlainText("Address", address))
                true
            }.getOrDefault(false)
        },
        Modifier.semantics { contentDescription = "Copy the full address of wallet ${shortMint(address)}" },
    )
}

@Composable
private fun StaleBanner(failure: MemeFailure, retry: () -> Unit) =
    Banner("Could not refresh; showing the last answer. ${memeFailureText(failure)}", warn = true, retry = retry)

private fun copyFailureText(f: MemeFailure): String =
    if (f == MemeFailure.NO_API) "This Core has no copy wallets yet. Update Core on your Home Node." else memeFailureText(f)

/** One copy wallet: its numbers against Core's thresholds, what Core knows of it, and its
 *  newest copy signals with the reason each skip was skipped. Disable is immediate, works also
 *  while copy is off and is confirmed first; enable is signed with the device key by
 *  [enabler] behind the strong-biometric prompt, only while copy is on. */
@Composable
internal fun CopyWalletPage(address: String, actions: JarvisViewModel, left: Unconfirmed, enabler: CopyWalletEnableService?, back: () -> Unit) {
    val detail = remember { MemeLoader(actions, keepShown = true) { e, t -> memeCopyWallet(e, t, address) } }
    // The list carries the thresholds and whether copy is on.
    val list = remember { MemeLoader(actions, keepShown = true) { e, t -> memeCopyWallets(e, t) } }
    val hints by actions.copyWalletHints.collectAsStateWithLifecycle()
    LaunchedEffect(detail, hints) { detail.load() }
    LaunchedEffect(list, hints) { list.load() }
    val scope = rememberCoroutineScope()
    val now = rememberNow()
    val w = (detail.state as? MemeRead.Ok)?.data?.wallet
    val overall = (list.state as? MemeRead.Ok)?.data

    var disableStep by remember { mutableStateOf(Step.IDLE) }
    var disableNote by remember { mutableStateOf<WriteOutcome?>(null) }
    var enableStep by remember { mutableStateOf(Step.IDLE) }
    var enableNote by remember { mutableStateOf<Pair<Boolean, String>?>(null) }
    val short = shortMint(address)

    fun refresh() {
        left.set(null)
        scope.launch { detail.load() }
        scope.launch { list.load() }
    }

    fun confirmDisable() {
        if (disableStep != Step.CONFIRM) return
        disableStep = Step.SENDING
        val sentAt = clock(System.currentTimeMillis())
        scope.launch {
            guardedWrite(left, sentAt, { disableStep == Step.SENDING }) {
                val result = actions.jobs { e, t -> memeCopyDisable(e, t, address) }
                disableNote = if (result == null) unconfirmedOutcome(sentAt) else copyDisableOutcome(address, result, clock(System.currentTimeMillis()))
                disableStep = Step.IDLE
                detail.load()
            }
        }
    }

    fun confirmEnable() {
        val service = enabler ?: return
        if (enableStep != Step.CONFIRM) return
        enableStep = Step.SENDING
        val sentAt = clock(System.currentTimeMillis())
        scope.launch {
            guardedWrite(left, sentAt, { enableStep == Step.SENDING }) {
                enableNote = try {
                    service.enable(address)
                    true to "Enabled at ${clock(System.currentTimeMillis())}. $COPY_ENABLED_TEXT"
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (failure: Exception) {
                    // Messages are fixed text; Core's own words are shown sanitised and bounded.
                    false to copyEnableFailureText(PairingApproval.displayName(failure.message ?: "The enable was not confirmed.", 200))
                }
                enableStep = Step.IDLE
                detail.load()
            }
        }
    }

    // Enabled or disabled elsewhere while a card is open: close it, so the owner reviews again.
    LaunchedEffect(w?.disabledByOwner) {
        if (enableStep == Step.CONFIRM && w?.disabledByOwner != true) enableStep = Step.IDLE
        if (disableStep == Step.CONFIRM && w?.disabledByOwner != false) disableStep = Step.IDLE
    }

    PushedPage(short, "Copy wallet · paper simulation", back, trailing = { GhostButton("Refresh", ::refresh) }) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                address, Modifier.weight(1f).semantics { contentDescription = "Wallet address $address" },
                style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
            )
            CopyAddressButton(address)
        }
        Row(horizontalArrangement = Arrangement.spacedBy(JvSpace.sm), verticalAlignment = Alignment.CenterVertically) {
            w?.let { val (label, t) = copyWalletStatus(it); StatusBadge(label, tone = tone(t)) }
            w?.let(::copyWalletHold)?.let { (label, t) -> StatusBadge(label, tone = tone(t)) }
            StatusBadge("Paper")
        }
        if (overall?.enabled == false) Banner("Copy is off. $COPY_OFF_TEXT", warn = true)
        left.note?.let { Banner(it, warn = true) }
        when {
            w == null -> {}
            // A kill switch: never refused for copy being off.
            !w.disabledByOwner -> GhostButton("Disable", { disableNote = null; enableStep = Step.IDLE; disableStep = Step.CONFIRM }, enabled = disableStep != Step.SENDING)
            overall?.enabled == false -> MutedText(COPY_OFF_ENABLE_TEXT)
            overall?.enabled == true && enabler != null ->
                GhostButton("Enable…", { enableNote = null; disableStep = Step.IDLE; enableStep = Step.CONFIRM }, enabled = enableStep != Step.SENDING)
        }
        if (disableStep != Step.IDLE) {
            ConfirmCard(
                "Stop copying $short?",
                listOf(
                    "Its copy entries stop at once.",
                    "Its held copy positions keep exiting by their own rules.",
                    "It stays disabled until you enable it again with your device's signature. Claude cannot enable it.",
                ),
                "Keep copying", "Disable now", "Disabling…", disableStep, { if (disableStep != Step.SENDING) disableStep = Step.IDLE }, ::confirmDisable,
            )
        }
        disableNote?.let { Banner(if (it.ok) "Disabled at ${it.at}. Copying stopped; held copy positions keep exiting." else it.message.orEmpty(), warn = !it.ok) }
        if (enableStep != Step.IDLE && w != null) {
            ConfirmCard(
                "Enable $short again?",
                copyEnableNotes(w) + "Your fingerprint or face signs the request with this phone's device key; Core checks the signature.",
                "Keep disabled", "Enable with biometrics", "Waiting for the prompt…", enableStep,
                { if (enableStep != Step.SENDING) enableStep = Step.IDLE }, ::confirmEnable,
            )
        }
        enableNote?.let { (ok, text) -> Banner(text, warn = !ok) }

        when (val state = detail.state) {
            MemeRead.Loading -> Skeleton("Loading the wallet…")
            is MemeRead.Failed -> Unavailable(
                "This copy wallet", JvIcon.ALERT, kind = UnavailableKind.ERROR,
                detail = if (state.failure == MemeFailure.NO_API) {
                    "Core has no copy wallet with this address, or this Core has no copy wallets yet. Update Core on your Home Node."
                } else {
                    memeFailureText(state.failure)
                },
                onRetry = ::refresh,
            )
            is MemeRead.Ok -> {
                val wallet = state.data.wallet
                detail.quiet?.let { StaleBanner(it, ::refresh) }
                if (wallet.disabledByOwner && wallet.changedBy == "claude") {
                    Banner("Claude's daily review paused this wallet. Only you can resume it, with your device's signature.")
                }
                ListSection("Key numbers · paper") {
                    Column(Modifier.padding(JvSpace.lg), verticalArrangement = Arrangement.spacedBy(JvSpace.sm)) {
                        copyFigures(wallet, overall?.thresholds).forEach { f ->
                            AmountRow(f.label, f.value + (f.limit?.let { " · $it" } ?: ""), if (f.signed != null) signColor(f.signed) else JvTheme.colors.textPrimary)
                        }
                        (list.state as? MemeRead.Failed)?.let { MutedText("Core's thresholds could not be loaded. ${memeFailureText(it.failure)}") }
                        MutedText("Shadow signals, lateness, net, drawdown and losing streak are our paper copies of it; hold and round trips are the leader's own.")
                    }
                }
                ListSection("About this wallet") {
                    Column(Modifier.padding(JvSpace.lg), verticalArrangement = Arrangement.spacedBy(JvSpace.sm)) {
                        AmountRow("Source", reasonLabel(COPY_WALLET_SOURCES, wallet.source))
                        wallet.dropReason?.let { AmountRow("Dropped because", reasonLabel(COPY_DROP_REASONS, it)) }
                        AmountRow("Score", wallet.score?.let { formatDecimal(it, maxPlaces = 2) } ?: DASH)
                        AmountRow("Leader's median return", signedBpsPct(wallet.medianReturnBps))
                        AmountRow("Profit factor", wallet.profitFactor?.let { formatDecimal(it, places = 2) } ?: DASH)
                        AmountRow("Active days", formatDecimal(wallet.activeDays.toString()))
                        AmountRow("Tokens traded", formatDecimal(wallet.mints.toString()))
                        AmountRow("Last trade", wallet.lastTradeAt?.let { asOfText(it, now) } ?: DASH)
                        AmountRow("Scored", wallet.scoredAt?.let { asOfText(it, now) } ?: "Not yet")
                        AmountRow("Last change", "${copyChangedBy(wallet.changedBy)} · ${asOfText(wallet.changedAt, now)}")
                    }
                }
                ListSection("Recent copy signals · newest first, up to 20") {
                    if (state.data.signals.isEmpty()) EmptyState("No copy signals for this wallet in the last 90 days.", compact = true)
                    state.data.signals.forEachIndexed { i, s ->
                        if (i > 0) ListDivider()
                        SignalRow(s, now, withWallet = false)
                    }
                }
            }
        }
    }
}
