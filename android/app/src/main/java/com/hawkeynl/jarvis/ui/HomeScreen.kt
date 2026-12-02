package com.hawkeynl.jarvis.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.hawkeynl.jarvis.network.Availability
import com.hawkeynl.jarvis.network.valueOrNull
import com.hawkeynl.jarvis.security.PairingApproval
import java.time.LocalDateTime
import java.time.format.DateTimeFormatter
import java.util.Locale
import kotlinx.coroutines.delay

private val DAY = DateTimeFormatter.ofPattern("EEEE d MMMM", Locale.ENGLISH)

/** The Jarvis tab (I-Home): today, what waits for you, the overview tiles, the trading link
 *  and the Jarvis pages, with the "Ask Jarvis" bar into chat at the bottom. Pull down to read
 *  everything again. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun HomeScreen(state: JarvisUiState, data: CoreData, onNavigate: (Screen) -> Unit, onOpen: (DeepLink) -> Unit, onRefresh: () -> Unit) {
    LaunchedEffect(Unit) { onRefresh() }
    val now = remember(state.conversations, data.loadedAt) { LocalDateTime.now() }
    val millis = remember(now) { System.currentTimeMillis() }
    var refreshing by remember { mutableStateOf(false) }
    // A finished read moves loadedAt; a read that never starts (no Home Node) ends the spinner here.
    LaunchedEffect(data.loadedAt) { refreshing = false }
    LaunchedEffect(refreshing) {
        if (refreshing) {
            delay(15_000)
            refreshing = false
        }
    }
    Column(Modifier.fillMaxSize()) {
        PullToRefreshBox(refreshing, { refreshing = true; onRefresh() }, Modifier.weight(1f).fillMaxWidth()) {
            Column(
                Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(JvSpace.lg),
                verticalArrangement = Arrangement.spacedBy(JvSpace.xl),
            ) {
                TabTitle(greeting(now.hour), DAY.format(now))
                WaitingCard(data) { onNavigate(Screen.ACTIVITY) }
                OverviewTiles(data, millis, onNavigate, onOpen)
                HomeCard({ onNavigate(Screen.TRADING) }) {
                    val (tone, label) = ibkrState(data.ibkr, data.loadedAt)
                    Text("Trading", color = JvTheme.colors.textSecondary, style = MaterialTheme.typography.labelMedium)
                    StatusDot(tone, "Interactive Brokers · $label")
                    MutedText(
                        data.ibkr.valueOrNull?.let { "${it.positions.size} positions · read-only" }
                            ?: "Read-only link. Jarvis never places orders.",
                    )
                }
                ListSection("Jarvis") {
                    linksOf(Tab.JARVIS).filter { it != Screen.CHAT }.forEachIndexed { i, screen ->
                        if (i > 0) ListDivider()
                        when (screen) {
                            Screen.CONVERSATIONS -> conversationsCard(state.conversations.map { it.updated_at }, millis).let {
                                NavRow(JvIcon.CHAT, "Conversations", it.detail, { onNavigate(screen) }, it.tone)
                            }
                            Screen.MEMORY -> NavRow(JvIcon.MEMORY, "Memory", "What Jarvis remembers about you", { onNavigate(screen) })
                            Screen.ROADMAPS -> NavRow(JvIcon.LAYERS, "Roadmaps", "Your plans: what is live, ready, in progress, planned or blocked", { onNavigate(screen) })
                            Screen.JOBS -> NavRow(JvIcon.CLOCK, "Jobs", "Work Core does by itself on a schedule you set", { onNavigate(screen) })
                            else -> MissingLinkRow(Tab.JARVIS, screen, onNavigate)
                        }
                    }
                }
            }
        }
        CommandBar { onNavigate(Screen.CHAT) }
    }
}

/** The overview tiles: net worth full width with IBKR's 1M line, then the memecoin paper pot,
 *  the Home Node, jobs and AI spend two per row (one per row at large font scales). Each tile
 *  opens its page; a memecoin trader that is off is one quiet line at the end. */
@Composable
private fun OverviewTiles(data: CoreData, now: Long, onNavigate: (Screen) -> Unit, onOpen: (DeepLink) -> Unit) {
    val net = netWorthCard(data.total, now)
    val spark = netWorthSpark(data.history)
    val meme = memeCard(data.meme, now)
    val node = nodeCard(data.ready, data.services, data.registry)
    val jobs = jobsCard(data.jobs, data.morning, now)
    val spend = spendCard(data.usage)
    val days = data.usage.valueOrNull?.daily.orEmpty()
    val grid = listOfNotNull(meme.takeUnless { it.quiet }, node, jobs, spend)
    val open: (Tile) -> Unit = { tile ->
        when {
            tile === meme -> onNavigate(Screen.MEMECOIN)
            tile === node -> onNavigate(Screen.HEALTH)
            tile === jobs -> onNavigate(Screen.JOBS)
            else -> onOpen(DeepLink(Screen.HEALTH, "usage"))
        }
    }
    val columns = tileColumns(LocalDensity.current.fontScale)
    Column(verticalArrangement = Arrangement.spacedBy(JvSpace.sm)) {
        SectionLabel("Overview")
        TileCard(net, { onNavigate(Screen.TRADING) }) {
            spark?.let {
                Sparkline(it.values, it.summary)
                MutedText(it.caption)
            }
        }
        grid.chunked(columns).forEach { row ->
            Row(Modifier.height(IntrinsicSize.Min), horizontalArrangement = Arrangement.spacedBy(JvSpace.sm)) {
                row.forEach { tile ->
                    TileCard(tile, { open(tile) }, Modifier.weight(1f).fillMaxHeight()) {
                        if (tile === spend && days.isNotEmpty()) {
                            Bars(days.map { BarPoint(it.day, it.spent_eur, dailyEur(it.spent_eur)) }, dailyCostSummary(days), height = 28)
                        }
                    }
                }
                repeat(columns - row.size) { Spacer(Modifier.weight(1f)) }
            }
        }
        if (meme.quiet) {
            Row(
                Modifier.fillMaxWidth().heightIn(min = 48.dp).clip(JvShapes.md).clickable(role = Role.Button) { onNavigate(Screen.MEMECOIN) },
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(JvSpace.sm),
            ) {
                MutedText("${meme.label}: ${meme.context}", Modifier.weight(1f))
                meme.badge?.let { StatusBadge(it) }
            }
        }
    }
}

/** One tile: label (and badge), the big number, its context line, [extra] (a small chart), the
 *  note and the status as a dot with text. TalkBack reads it as one button. */
@Composable
private fun TileCard(tile: Tile, onClick: () -> Unit, modifier: Modifier = Modifier, extra: @Composable ColumnScope.() -> Unit = {}) {
    HomeCard(onClick, modifier) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(JvSpace.xs)) {
            Text(tile.label, Modifier.weight(1f), color = JvTheme.colors.textSecondary, style = MaterialTheme.typography.labelMedium)
            tile.badge?.let { StatusBadge(it) }
        }
        Text(tile.value, style = MaterialTheme.typography.headlineSmall.tabular(), maxLines = 2, overflow = TextOverflow.Ellipsis)
        Text(tile.context, color = JvTheme.colors.textSecondary, style = MaterialTheme.typography.bodySmall)
        extra()
        tile.note?.let { Text(it, style = MaterialTheme.typography.bodySmall, maxLines = 3, overflow = TextOverflow.Ellipsis) }
        StatusDot(tile.tone, tile.status)
    }
}

/** Agent actions and pairing requests waiting for the owner; opens Activity. */
@Composable
private fun WaitingCard(data: CoreData, onClick: () -> Unit) {
    val actions = data.pending.valueOrNull?.pending
    val pairing = data.pairing.valueOrNull?.requests.orEmpty()
    val lines = remember(actions, pairing) {
        actions.orEmpty().map { pendingTitle(it) } + pairing.map { "${PairingApproval.displayName(it.device_name, 40)} wants to pair" }
    }
    HomeCard(onClick) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Box(Modifier.size(30.dp).clip(JvShapes.md).background(JvTheme.colors.accentSubtle), contentAlignment = Alignment.Center) {
                JvIconView(JvIcon.SHIELD, tint = JvTheme.colors.accentText, size = 16.dp)
            }
            Spacer(Modifier.width(JvSpace.sm))
            Text("Waiting on you", Modifier.weight(1f), style = MaterialTheme.typography.titleSmall)
            if (lines.isNotEmpty()) Text("${lines.size}", color = JvTheme.colors.accentText, style = MaterialTheme.typography.labelLarge.tabular())
        }
        when {
            lines.isNotEmpty() -> lines.take(2).forEach { Text(it, style = MaterialTheme.typography.bodySmall) }
            actions == null && data.pending !is Availability.Loading -> MutedText("Agent approvals are unavailable right now.")
            actions == null -> MutedText("Loading…")
            else -> MutedText("Nothing is waiting for you.")
        }
    }
}

/** A tappable Instrument card; TalkBack reads its text as one button. */
@Composable
private fun HomeCard(onClick: () -> Unit, modifier: Modifier = Modifier, content: @Composable ColumnScope.() -> Unit) {
    Column(
        modifier
            .fillMaxWidth()
            .pressScale()
            .shadowBorder(JvShapes.lg)
            .clip(JvShapes.lg)
            .background(JvTheme.colors.bgSurface)
            .clickable(role = Role.Button, onClick = onClick)
            .padding(JvSpace.lg),
        verticalArrangement = Arrangement.spacedBy(JvSpace.sm),
        content = content,
    )
}

/** "Ask Jarvis anything…": opens the chat. */
@Composable
private fun CommandBar(onClick: () -> Unit) {
    val c = JvTheme.colors
    Column(Modifier.fillMaxWidth().background(c.bgSurface)) {
        Box(Modifier.fillMaxWidth().height(1.dp).background(c.separator))
        Row(
            Modifier
                .padding(horizontal = JvSpace.lg, vertical = JvSpace.sm)
                .fillMaxWidth()
                .height(48.dp)
                .pressScale()
                .clip(JvShapes.pill)
                .background(c.bgSunken)
                .border(1.dp, c.border, JvShapes.pill)
                .clickable(onClickLabel = "Open chat", role = Role.Button, onClick = onClick)
                .padding(horizontal = JvSpace.lg),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(JvSpace.md),
        ) {
            JvIconView(JvIcon.WAVE, tint = c.textSecondary)
            Text("Ask Jarvis anything…", color = c.textSecondary, style = MaterialTheme.typography.bodyMedium)
        }
    }
}
