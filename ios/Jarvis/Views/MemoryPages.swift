import SwiftUI

/// Memory: the facts Jarvis keeps about the owner, newest-changed first, with "Load older"
/// paging. The owner edits a fact's text and sensitivity or deletes it. Fact text is shown
/// as plain text, never as markup or links. The app lock drops the facts and any draft and
/// sends nothing; unlocking reads again.
struct MemoryPage: View {
    @ObservedObject var model: JarvisAppModel
    @State private var facts: MemoryFacts?
    @State private var failure: Memory.Failure?
    @State private var olderLoading = false
    @State private var olderFailure: Memory.Failure?
    @State private var notice: String?
    @State private var editing: MemoryFact?
    @State private var confirming: MemoryFact?
    @State private var busy = false
    @State private var now = Date()
    /// Bumped by every reload and lock; only the newest answer lands.
    @State private var loads = 0

    private var unlocked: Bool { model.lockState == .unlocked }

    var body: some View {
        PageScaffold(title: "Memory", subtitle: "What Jarvis remembers about you") {
            if let failure {
                failureState(failure)
            } else if let facts {
                content(facts)
            } else {
                LoadingState(label: "Loading what Jarvis remembers…", rows: 2)
            }
        }
        .sheet(item: $editing) { fact in
            EditMemorySheet(model: model, fact: fact) { outcome in
                notice = outcome
                await load()
            }
        }
        .confirmationDialog(Memory.deleteConfirm, isPresented: Binding(get: { confirming != nil }, set: { if !$0 { confirming = nil } }),
                            titleVisibility: .visible, presenting: confirming) { fact in
            Button("Delete", role: .destructive) { Task { await remove(fact) } }
            Button("Cancel", role: .cancel) {}
        }
        .refreshable { await load() }
        .task { await load() }
        // Core's memory.changed hint and every realtime (re)connect start again from the first page.
        .onChange(of: model.memoryHints) { _, _ in Task { await load() } }
        .onChange(of: model.lockState) { _, _ in
            loads += 1
            if unlocked {
                Task { await load() }
            } else {
                facts = nil; failure = nil; olderLoading = false; olderFailure = nil
                notice = nil; editing = nil; confirming = nil
            }
        }
        .onChange(of: notice) { _, notice in
            if let notice { AccessibilityNotification.Announcement(notice).post() }
        }
    }

    @ViewBuilder private func failureState(_ failure: Memory.Failure) -> some View {
        let retry = UnavailableState.Action(label: "Try again", run: load)
        switch failure {
        case .off:
            UnavailableState(title: Memory.offTitle, kind: .empty, detail: Memory.offDetail, symbol: "brain", action: retry)
        case .noApi:
            UnavailableState(title: Memory.noApiTitle, kind: .empty, detail: Memory.noApiDetail, symbol: "brain", action: retry)
        default:
            UnavailableState(title: "Could not load what Jarvis remembers", kind: .error, detail: Memory.failureText(failure), symbol: "brain", action: retry)
        }
    }

    @ViewBuilder private func content(_ facts: MemoryFacts) -> some View {
        if let notice { JobNotice(text: notice) }
        if facts.rows.isEmpty {
            UnavailableState(title: Memory.emptyTitle, kind: .empty, detail: Memory.emptyDetail, symbol: "brain")
        } else {
            tradingNote(Memory.privateNote)
            LazyVStack(spacing: JV.Space.sm) {
                ForEach(facts.rows) { fact in row(fact) }
            }
            if let olderFailure { tradingNote("Could not load older facts. \(Memory.failureText(olderFailure))") }
            if Memory.capped(facts) {
                tradingNote(Memory.capText)
            } else if facts.next != nil {
                Button(olderLoading ? "Loading…" : "Load older") { Task { await loadOlder() } }
                    .buttonStyle(JVButtonStyle(kind: .secondary)).disabled(olderLoading)
            }
        }
    }

    private func row(_ fact: MemoryFact) -> some View {
        VStack(alignment: .leading, spacing: JV.Space.xs) {
            Text(verbatim: fact.text)
                .font(JV.font(15))
                .foregroundStyle(JV.textPrimary)
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)
            HStack(alignment: .firstTextBaseline, spacing: JV.Space.xs) {
                if fact.isPrivate { Badge(text: "Private", style: .danger, dot: false) }
                Text(verbatim: Memory.metaText(fact, now: now))
                    .font(JV.font(12, relativeTo: .caption))
                    .foregroundStyle(JV.textSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            HStack(spacing: JV.Space.xs) {
                Spacer(minLength: 0)
                Button("Edit") { notice = nil; editing = fact }
                    .buttonStyle(JVButtonStyle(kind: .quiet, size: .small)).disabled(busy)
                Button("Delete") { notice = nil; confirming = fact }
                    .buttonStyle(JVButtonStyle(kind: .quiet, size: .small)).disabled(busy)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .jvCard(padding: JV.Space.md)
    }

    /// Start again from the first page.
    private func load() async {
        guard unlocked else { return }
        loads += 1
        let mine = loads
        olderLoading = false
        olderFailure = nil
        var next: MemoryFacts?
        var failed: Memory.Failure?
        do { next = try await model.memories() } catch { failed = Memory.failure(error) }
        // Only the newest read lands, and none behind the app lock.
        guard mine == loads, unlocked, !Task.isCancelled else { return }
        facts = next
        failure = failed
        now = Date()
    }

    /// The next older page, appended under the facts shown.
    private func loadOlder() async {
        guard unlocked, let before = facts?.next, !olderLoading else { return }
        let mine = loads
        olderLoading = true
        olderFailure = nil
        var page: MemoryFacts?
        var failed: Memory.Failure?
        do { page = try await model.memories(before: before) } catch { failed = Memory.failure(error) }
        guard mine == loads, unlocked else { return }
        olderLoading = false
        olderFailure = failed
        if let page, let facts { self.facts = Memory.append(facts, before: before, page: page) }
    }

    private func remove(_ fact: MemoryFact) async {
        guard unlocked, !busy else { return }
        busy = true
        notice = nil
        do {
            try await model.deleteMemory(fact.id)
            guard unlocked else { busy = false; return }
            notice = Memory.deleted
        } catch {
            guard unlocked else { busy = false; return }
            notice = Memory.deleteFailureText(error) ?? Memory.deleted
        }
        busy = false
        await load()
    }
}

/// One fact's text and sensitivity, saved against the revision it was opened on.
private struct EditMemorySheet: View {
    @ObservedObject var model: JarvisAppModel
    let fact: MemoryFact
    /// Called when the list must reload, with the page's notice.
    let done: (String) async -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var text: String
    @State private var sensitivity: Int
    @State private var error: String?
    @State private var busy = false

    init(model: JarvisAppModel, fact: MemoryFact, done: @escaping (String) async -> Void) {
        self.model = model
        self.fact = fact
        self.done = done
        _text = State(initialValue: fact.text)
        _sensitivity = State(initialValue: fact.sensitivity)
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: JV.Space.md) {
                    TextField("Fact", text: $text)
                        .textFieldStyle(.roundedBorder)
                        .autocorrectionDisabled()
                        .privacySensitive()
                        .disabled(busy)
                        .accessibilityLabel("Fact")
                    LabeledContent("Sensitivity") {
                        Picker("Sensitivity", selection: $sensitivity) {
                            ForEach(Memory.sensitivities, id: \.self) { n in Text(verbatim: Memory.sensitivityLabel(n)).tag(n) }
                        }
                        .labelsHidden()
                        .disabled(busy)
                    }
                    tradingNote("9 or 10 makes the fact private.")
                    if let error { JobNotice(text: error, style: .danger) }
                    HStack(spacing: JV.Space.xs) {
                        Spacer(minLength: 0)
                        Button("Cancel") { dismiss() }.buttonStyle(JVButtonStyle(kind: .secondary)).disabled(busy)
                        Button("Save") { Task { await save() } }.buttonStyle(JVButtonStyle(kind: .primary)).disabled(busy)
                    }
                }
                .font(JV.font(15))
                .foregroundStyle(JV.textPrimary)
                .padding(JV.Space.md)
            }
            .navigationTitle("Edit fact")
            .navigationBarTitleDisplayMode(.inline)
        }
        .interactiveDismissDisabled(busy)
        .privacyCover()
        .onChange(of: error) { _, error in
            if let error { AccessibilityNotification.Announcement(error).post() }
        }
    }

    private func save() async {
        guard !busy, model.lockState == .unlocked else { return }
        error = nil
        let body: MemoryEdit
        switch Memory.edit(text: text, sensitivity: sensitivity) {
        case let .failure(issue): error = issue.message; return
        case let .success(edit): body = edit
        }
        busy = true
        do {
            try await model.updateMemory(fact.id, revision: fact.revision, edit: body)
            busy = false
            guard model.lockState == .unlocked else { return }
            dismiss()
            await done(Memory.saved)
        } catch {
            busy = false
            guard model.lockState == .unlocked else { return }
            let failure = Memory.editFailure(error)
            if failure.reload {
                dismiss()
                await done(failure.message)
            } else {
                self.error = failure.message
            }
        }
    }
}
