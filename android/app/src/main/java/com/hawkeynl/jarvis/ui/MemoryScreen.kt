package com.hawkeynl.jarvis.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.State
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.semantics
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.hawkeynl.jarvis.network.ApiResult
import com.hawkeynl.jarvis.network.EditCheck
import com.hawkeynl.jarvis.network.FactPage
import com.hawkeynl.jarvis.network.Memory
import com.hawkeynl.jarvis.network.MemoryFact
import com.hawkeynl.jarvis.network.MemoryFailure
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

/** The facts on screen with "Load older" paging. Only the newest read lands: [load] bumps the
 *  sequence, so an answer (first page or older) from before a reload is dropped. A null answer
 *  (locked or signed out) leaves the state: the page is about to go. */
private class FactsLoader(private val actions: JarvisViewModel) {
    var page by mutableStateOf<FactPage?>(null)
        private set
    var failure by mutableStateOf<MemoryFailure?>(null)
        private set
    var olderLoading by mutableStateOf(false)
        private set
    var olderFailure by mutableStateOf<MemoryFailure?>(null)
        private set
    private var seq = 0

    /** One read; an exception reads as a failed answer, so a reload never ends the page. */
    private suspend fun read(before: String?): ApiResult<FactPage>? = try {
        actions.jobs { e, t -> memories(e, t, before) }
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (_: Exception) {
        ApiResult.InvalidResponse("Could not read the facts")
    }

    /** Start again from the first page. */
    suspend fun load() {
        val mine = ++seq
        olderLoading = false
        olderFailure = null
        val result = read(null) ?: return
        if (mine != seq) return
        page = (result as? ApiResult.Success)?.value
        failure = if (result is ApiResult.Success) null else Memory.failureOf(result)
    }

    /** The next older page, appended under the facts shown. */
    suspend fun loadOlder() {
        val before = page?.next ?: return
        if (olderLoading) return
        val mine = seq
        olderLoading = true
        olderFailure = null
        val result = (try { read(before) } finally { if (mine == seq) olderLoading = false }) ?: return
        if (mine != seq) return
        val shown = page ?: return
        if (result is ApiResult.Success) page = Memory.append(shown, before, result.value) else olderFailure = Memory.failureOf(result)
    }
}

/** Memory (desktop Memory.vue, iOS MemoryPages.swift): the facts Jarvis keeps about the owner,
 *  newest-changed first, with "Load older" paging. The owner edits a fact's text and sensitivity
 *  or deletes it. Fact text is plain text, never markup or links. Locking leaves this page, which
 *  drops the facts and any draft and cancels its requests; it reads again when shown. Core's
 *  memory.changed hint and every realtime reconnect start again from the first page. */
@Composable
fun MemoryScreen(actions: JarvisViewModel, onNavigate: (Screen) -> Unit) {
    val loader = remember(actions) { FactsLoader(actions) }
    val hints by actions.memoryHints.collectAsStateWithLifecycle()
    // The first read, then one per hint; a newer hint cancels the read before it.
    LaunchedEffect(loader, hints) { loader.load() }
    val scope = rememberCoroutineScope()
    val clock = rememberClock()
    var notice by remember { mutableStateOf("") }
    // The fact as it was when its editor opened: the save builds on that revision.
    var editing by remember { mutableStateOf<MemoryFact?>(null) }
    var editError by remember { mutableStateOf("") }
    var confirming by remember { mutableStateOf<MemoryFact?>(null) }
    var busy by remember { mutableStateOf(false) }

    fun reload() {
        scope.launch { loader.load() }
    }

    fun startEdit(fact: MemoryFact) {
        editing = fact
        editError = ""
        confirming = null
        notice = ""
    }

    fun save(fact: MemoryFact, text: String, sensitivity: Int) {
        if (busy) return
        val edit = when (val check = Memory.edit(text, sensitivity)) {
            is EditCheck.Refused -> { editError = check.message; return }
            is EditCheck.Ok -> check.edit
        }
        busy = true
        editError = ""
        scope.launch {
            var again = true
            try {
                val result = actions.jobs { e, t -> updateMemory(e, t, fact.id, fact.revision, edit) } ?: return@launch
                if (result is ApiResult.Success) {
                    editing = null
                    notice = Memory.SAVED
                } else {
                    val failure = Memory.editFailure(result)
                    again = failure.reload
                    if (failure.reload) {
                        editing = null
                        notice = failure.message
                    } else {
                        editError = failure.message
                    }
                }
            } finally {
                busy = false
            }
            if (again) loader.load()
        }
    }

    fun remove(fact: MemoryFact) {
        if (busy) return
        busy = true
        notice = ""
        scope.launch {
            try {
                val result = actions.jobs { e, t -> deleteMemory(e, t, fact.id) } ?: return@launch
                notice = if (result is ApiResult.Success) Memory.DELETED else Memory.deleteFailureText(result) ?: Memory.DELETED
            } finally {
                busy = false
                confirming = null
            }
            loader.load()
        }
    }

    PushedPage(screenTitle(Screen.MEMORY), "What Jarvis remembers about you", { onNavigate(backOf(Screen.MEMORY)) }) {
        val failed = loader.failure
        val shown = loader.page
        when {
            failed == MemoryFailure.OFF || failed == MemoryFailure.NO_API -> ListSection(null) {
                val off = failed == MemoryFailure.OFF
                EmptyState(
                    if (off) Memory.OFF_TITLE else Memory.NO_API_TITLE, body = if (off) Memory.OFF_DETAIL else Memory.NO_API_DETAIL,
                    icon = JvIcon.MEMORY, action = "Try again" to ::reload,
                )
            }
            failed != null -> Unavailable(
                "Could not load what Jarvis remembers", JvIcon.MEMORY, kind = UnavailableKind.ERROR, detail = Memory.failureText(failed), onRetry = ::reload,
            )
            shown == null -> Skeleton("Loading what Jarvis remembers…")
            else -> {
                if (notice.isNotEmpty()) Banner(notice)
                if (shown.rows.isEmpty()) {
                    ListSection(null) { EmptyState(Memory.EMPTY_TITLE, body = Memory.EMPTY_DETAIL, icon = JvIcon.MEMORY) }
                } else {
                    MutedText(Memory.PRIVATE_NOTE, Modifier.padding(horizontal = JvSpace.xs))
                    ListSection(null) {
                        // ponytail: a keyed Column, not a LazyColumn: PushedPage scrolls as one Column, and
                        // the rows are capped at 500. Move the page to a LazyColumn if that is too slow.
                        shown.rows.forEachIndexed { i, fact ->
                            key(fact.id) {
                                if (i > 0) ListDivider()
                                val draft = editing
                                if (draft?.id == fact.id) {
                                    FactEditor(draft, busy, editError, onCancel = { editing = null }) { text, s -> save(draft, text, s) }
                                } else {
                                    MemoryFactRow(fact, clock, busy, { startEdit(it) }) { notice = ""; editing = null; confirming = it }
                                }
                            }
                        }
                    }
                    loader.olderFailure?.let { MutedText("Could not load older facts. ${Memory.failureText(it)}", Modifier.padding(horizontal = JvSpace.xs)) }
                    if (Memory.capped(shown)) {
                        MutedText(Memory.CAP_TEXT, Modifier.padding(horizontal = JvSpace.xs))
                    } else if (shown.next != null) {
                        GhostButton(
                            if (loader.olderLoading) "Loading…" else "Load older", { scope.launch { loader.loadOlder() } },
                            enabled = !loader.olderLoading,
                        )
                    }
                }
            }
        }
    }

    confirming?.let { fact ->
        AlertDialog(
            onDismissRequest = { if (!busy) confirming = null },
            title = { Text(Memory.DELETE_CONFIRM) },
            text = { Text(fact.text) },
            dismissButton = { TextButton(onClick = { confirming = null }, enabled = !busy) { Text("Cancel") } },
            confirmButton = { TextButton(onClick = { remove(fact) }, enabled = !busy) { Text("Delete", color = JvTheme.colors.dangerText) } },
        )
    }
}

/** One fact. Keyed by its id and skipped while unchanged; only the meta line follows the clock. */
@Composable
private fun MemoryFactRow(fact: MemoryFact, clock: State<Long>, busy: Boolean, onEdit: (MemoryFact) -> Unit, onDelete: (MemoryFact) -> Unit) {
    Column(Modifier.fillMaxWidth().padding(horizontal = JvSpace.lg, vertical = JvSpace.md), verticalArrangement = Arrangement.spacedBy(JvSpace.xs)) {
        // Plain Text: no links, no markup.
        Text(fact.text, style = MaterialTheme.typography.bodyMedium)
        Row(Modifier.semantics(mergeDescendants = true) {}, horizontalArrangement = Arrangement.spacedBy(JvSpace.sm), verticalAlignment = Alignment.CenterVertically) {
            if (fact.isPrivate) StatusBadge("Private", tone = Tone.ERROR)
            FactMeta(fact, clock, Modifier.weight(1f))
        }
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(JvSpace.sm, Alignment.End)) {
            GhostButton("Edit", { onEdit(fact) }, enabled = !busy)
            GhostButton("Delete", { onDelete(fact) }, enabled = !busy, danger = true)
        }
    }
}

@Composable
private fun FactMeta(fact: MemoryFact, clock: State<Long>, modifier: Modifier) =
    MutedText(Memory.metaText(fact, relativeTime(fact.updatedAt, clock.value)), modifier)

/** The text and sensitivity of one fact; both are always sent. */
@Composable
private fun FactEditor(fact: MemoryFact, busy: Boolean, error: String, onCancel: () -> Unit, onSave: (String, Int) -> Unit) {
    var text by remember(fact.id) { mutableStateOf(fact.text) }
    var sensitivity by remember(fact.id) { mutableIntStateOf(fact.sensitivity) }
    Column(Modifier.padding(JvSpace.lg), verticalArrangement = Arrangement.spacedBy(JvSpace.md)) {
        OutlinedTextField(
            value = text,
            onValueChange = { text = it.take(Memory.MAX_TEXT * 2) },
            modifier = Modifier.fillMaxWidth(),
            enabled = !busy,
            label = { Text("Fact") },
            isError = error.isNotEmpty(),
            keyboardOptions = KeyboardOptions(autoCorrectEnabled = false),
            singleLine = true,
            shape = JvShapes.md,
        )
        Picker("Sensitivity", Memory.SENSITIVITIES.map { it to Memory.sensitivityLabel(it) }, sensitivity, { sensitivity = it }, enabled = !busy)
        MutedText("9 or 10 makes the fact private.")
        if (error.isNotEmpty()) ErrorText(error)
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(JvSpace.sm, Alignment.End), verticalAlignment = Alignment.CenterVertically) {
            GhostButton("Cancel", onCancel, enabled = !busy)
            ActionButton("Save", { onSave(text, sensitivity) }, enabled = !busy)
        }
    }
}
