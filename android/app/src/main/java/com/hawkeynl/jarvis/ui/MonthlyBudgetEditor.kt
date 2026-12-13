package com.hawkeynl.jarvis.ui

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.input.KeyboardType
import com.hawkeynl.jarvis.security.*
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

/** Owner monthly budget. The service re-checks the snapshot, names the amounts in the OS
 *  prompt and signs; this only collects the typed amounts. Hidden on a Core without
 *  signed budgets. [onChanged] reloads usage. */
@Composable
fun MonthlyBudgetEditor(controller: ModelControlService, spentEur: Double, onChanged: () -> Unit) {
    var policy by remember { mutableStateOf<ModelPolicySnapshot?>(null) }
    var busy by remember { mutableStateOf(false) }
    var notice by remember { mutableStateOf("") }
    var editing by remember { mutableStateOf(false) }
    var hardText by remember { mutableStateOf("") }
    var softText by remember { mutableStateOf("") }
    val scope = rememberCoroutineScope()

    suspend fun refresh() { policy = controller.policy() }
    LaunchedEffect(Unit) {
        try { refresh() } catch (cancelled: CancellationException) { throw cancelled } catch (_: Exception) { policy = null }
    }

    val current = policy ?: return
    if (current.budget_mutation == null) return
    val editable = budgetEditable(current)
    val max = minOf(current.budget_max_cents ?: MAX_MONTHLY_BUDGET_CENTS, MAX_MONTHLY_BUDGET_CENTS)
    val spentCents = Math.round(spentEur * 100)

    Column(Modifier.fillMaxWidth().padding(horizontal = JvSpace.lg, vertical = JvSpace.sm), verticalArrangement = Arrangement.spacedBy(JvSpace.xs)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            MutedText(
                (current.budget?.let { "Soft ${formatCents(it.monthly_soft_cents)} · " } ?: "") + budgetSourceLabel(current.budget_source),
                Modifier.weight(1f),
            )
            if (editable) GhostButton("Change", {
                hardText = current.budget?.let { centsInput(it.monthly_hard_cents) }.orEmpty()
                softText = current.budget?.let { centsInput(it.monthly_soft_cents) }.orEmpty()
                notice = ""
                editing = true
            }, enabled = !busy)
        }
        budgetReason(current.budget_unavailable_reason)?.let { ErrorText(it) }
        if (!editable) MutedText("Budget changes are unavailable on this Core right now.")
        if (notice.isNotEmpty()) MutedText(notice)
    }

    if (editing) {
        val hard = parseEuroCents(hardText)
        val soft = parseEuroCents(softText)
        val issue = budgetIssue(hard, soft, max)
        AlertDialog(onDismissRequest = { editing = false }, title = { Text("Change monthly budget", style = MaterialTheme.typography.titleLarge) },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(JvSpace.sm)) {
                    MutedText("Applies to all devices. Paid APIs stop when spend reaches the hard budget; the soft budget only warns.")
                    OutlinedTextField(hardText, { hardText = it }, Modifier.fillMaxWidth(), label = { Text("Hard budget (€)") }, singleLine = true,
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal))
                    OutlinedTextField(softText, { softText = it }, Modifier.fillMaxWidth(), label = { Text("Soft budget (€)") }, singleLine = true,
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal))
                    MutedText("At most ${formatCents(max)}. €0 turns paid APIs off.")
                    when {
                        issue != null -> ErrorText(issue, live = false)
                        hard != null && hard <= spentCents -> Text(
                            "This month's spend (${formatCents(spentCents)}) already reaches this budget. Paid APIs stop immediately.",
                            color = JvTheme.colors.negativeText, style = MaterialTheme.typography.bodySmall,
                        )
                    }
                }
            },
            dismissButton = { TextButton(onClick = { editing = false }) { Text("Cancel") } },
            confirmButton = { TextButton(enabled = issue == null, onClick = {
                val hash = current.budget_sha256 ?: return@TextButton
                if (busy || hard == null || soft == null || issue != null) return@TextButton
                editing = false
                scope.launch {
                    busy = true
                    try { controller.setBudget(hard, soft, hash); notice = "Budget verified and updated." }
                    catch (cancelled: CancellationException) { throw cancelled }
                    catch (error: Exception) { notice = error.message ?: "Budget change not confirmed; refresh to see the current budget" }
                    finally {
                        try { refresh() } catch (cancelled: CancellationException) { throw cancelled }
                        catch (_: Exception) { policy = null }
                        busy = false
                        onChanged()
                    }
                }
            }) { Text("Apply budget") } })
    }
}
