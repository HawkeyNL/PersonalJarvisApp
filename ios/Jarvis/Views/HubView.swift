import Charts
import SwiftUI

/// Every screen reachable from the Core hub.
enum HubRoute: Hashable, CaseIterable {
    case chat, voice, settings, models
    case conversations, agents, tasks, jobs, roadmaps, integrations, health, memory, context
    /// Pending new-device pairing requests (Context › Devices).
    case pairingApprovals
    /// System Health opened on its Usage node.
    case healthUsage
}

/// Route for a notification deep link. Links only navigate, never act; any
/// other URL returns nil and is ignored.
func deepLinkRoute(_ url: URL) -> HubRoute? {
    guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
          components.scheme?.lowercased() == "jarvis" else { return nil }
    switch (components.host?.lowercased(), components.path) {
    case ("approvals", "/pairing"): return .pairingApprovals
    // Activity's root (see AppTab.root); unlock requests open as a sheet over it.
    case ("approvals", "/unlock"): return AppTab.activity.root
    case ("health", "/usage"): return .healthUsage
    default: return nil
    }
}

/// What the root shows. The hub, and every route behind it, needs an unlocked
/// app, a reachable Home Node and a signed-in session; anything else enrolls.
enum RootScreen: Equatable { case lock, enrollment, hub }

func rootScreen(lock: AppLockState, connection: ConnectionState, authenticated: Bool) -> RootScreen {
    if lock != .unlocked { return .lock }
    return connection == .reachable && authenticated ? .hub : .enrollment
}

extension HubRoute {
    var title: String {
        switch self {
        case .chat: "Chat"
        case .voice: "Voice"
        case .settings: "Settings"
        case .models: "Models"
        case .conversations: "Conversations"
        case .agents: "Agents"
        case .tasks: "Tasks"
        case .jobs: "Jobs"
        case .roadmaps: "Roadmaps"
        case .integrations: "Integrations"
        case .health: "System health"
        case .healthUsage: "Usage"
        case .memory: "Memory"
        case .context: "Devices and context"
        case .pairingApprovals: "Pairing requests"
        }
    }

    var symbol: String {
        switch self {
        case .chat: "bubble.left"
        case .voice: "mic"
        case .settings: "gearshape"
        case .models: "square.stack.3d.up"
        case .conversations: "bubble.left.and.bubble.right"
        case .agents: "person.2"
        case .tasks: "checkmark.circle"
        case .jobs: "clock"
        case .roadmaps: "map"
        case .integrations: "powerplug"
        case .health: "waveform.path.ecg"
        case .healthUsage: "eurosign.circle"
        case .memory: "brain"
        case .context: "desktopcomputer"
        case .pairingApprovals: "person.badge.key"
        }
    }
}

/// Jarvis tab (I-Home): what waits on you, the overview tiles, the update notice and the
/// Jarvis pages, with the ask bar at the bottom. Every number comes from Core.
struct HomeView: View {
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.dynamicTypeSize) private var typeSize
    @ObservedObject var model: JarvisAppModel
    let unlocks: [UnlockRequestItem]
    let openActivity: () -> Void
    /// Opens a tab with these pages pushed (as a deep link does).
    let openTab: (AppTab, [HubRoute]) -> Void
    @State private var pending: Availability<[PendingAction]> = .loading
    @State private var now = Date()
    /// Result of the last /readyz probe; nil until the first one returns.
    @State private var ready: Bool?
    // The overview tiles' reads; each tile shows its own state.
    @State private var total: Availability<PortfolioTotal> = .loading
    @State private var history: Availability<PortfolioHistory> = .loading
    @State private var meme: Availability<MemeOverview> = .loading
    @State private var jobs: Availability<JobList> = .loading
    @State private var morning: Availability<JobRun?> = .loading
    @State private var usage: Availability<UsageSummary> = .loading
    @State private var services: Availability<ServicesResponse> = .loading
    @State private var registry: Availability<HomeNodeRegistry> = .loading
    @State private var showMemecoin = false
    /// When the tiles were read: their ages (stale, next run) count from here, not from the
    /// 30 s vitals refresh, so data that is not read again never turns stale on screen.
    @State private var tilesAt = Date()

    private var online: Bool? {
        switch model.connectionState {
        case .reachable: ready
        case .unreachable: false
        case .checking, .unconfigured: nil
        }
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                header
                waitingCard
                overview
                UpdateNotice(model: model)
                VStack(alignment: .leading, spacing: JV.Space.xs) {
                    Eyebrow(text: "Jarvis")
                    // Chat and Voice open from the ask bar.
                    RouteList(routes: AppTab.jarvis.links.filter { $0 != .chat && $0 != .voice }) { route in
                        switch route {
                        case .conversations: return conversationsCard(model.conversations.map(\.updatedAt), now: now).line1
                        default: return nil
                        }
                    }
                }
            }
            .padding(.horizontal, JV.Space.md)
            .padding(.top, JV.Space.xs)
            .padding(.bottom, JV.Space.xl)
        }
        .background(JV.bgPage)
        .safeAreaInset(edge: .bottom, spacing: 0) { askBar }
        .toolbar(.hidden, for: .navigationBar)
        .navigationDestination(isPresented: $showMemecoin) { MemecoinPage(model: model) }
        .refreshable { await load(tiles: true) }
        .task(id: scenePhase) {
            guard scenePhase == .active else { return }
            await model.checkForAppUpdate()
            // Everything on appear; then only the vitals (and approvals) every 30 s while shown.
            var tiles = true
            while !Task.isCancelled {
                await load(tiles: tiles)
                tiles = false
                try? await Task.sleep(for: .seconds(30))
            }
        }
    }

    private enum Cell: Hashable { case meme, node, jobs, spend }

    /// Net worth full width with IBKR's 1M line, then the memecoin paper pot, the Home Node,
    /// jobs and AI spend two per row (one at accessibility sizes). A memecoin trader that is
    /// off is one quiet line at the end.
    @ViewBuilder private var overview: some View {
        let memeTile = memeCard(meme, now: tilesAt)
        let cells: [Cell] = (memeTile.quiet ? [] : [.meme]) + [.node, .jobs, .spend]
        let columns = typeSize.isAccessibilitySize ? 1 : 2
        VStack(alignment: .leading, spacing: JV.Space.xs) {
            Eyebrow(text: "Overview")
            TileCard(tile: netWorthCard(total, now: tilesAt), action: { openTab(.trading, []) }) {
                if let spark = netWorthSpark(history) {
                    Chart(Array(spark.values.enumerated()), id: \.offset) { point in
                        LineMark(x: .value("Day", point.offset), y: .value("Value", point.element)).foregroundStyle(JV.chartAccent)
                    }
                    .chartXAxis(.hidden)
                    .chartYAxis(.hidden)
                    .chartYScale(domain: .automatic(includesZero: false))
                    .frame(height: 32)
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(Text(verbatim: spark.summary))
                    Text(verbatim: spark.caption).font(JV.font(12, relativeTo: .caption)).foregroundStyle(JV.textSecondary)
                        .accessibilityHidden(true)
                }
            }
            Grid(horizontalSpacing: 12, verticalSpacing: 12) {
                ForEach(Array(stride(from: 0, to: cells.count, by: columns)), id: \.self) { start in
                    GridRow {
                        ForEach(cells[start..<min(start + columns, cells.count)], id: \.self) { cell($0, meme: memeTile) }
                        if start + columns > cells.count { Color.clear.gridCellUnsizedAxes([.horizontal, .vertical]) }
                    }
                }
            }
            if memeTile.quiet {
                Button { showMemecoin = true } label: {
                    HStack(spacing: JV.Space.xs) {
                        Text(verbatim: "\(memeTile.label): \(memeTile.context)").font(JV.font(13)).foregroundStyle(JV.textSecondary)
                        Spacer(minLength: 0)
                        if let badge = memeTile.badge { Badge(text: badge, dot: false) }
                    }
                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityElement(children: .combine)
            }
        }
    }

    @ViewBuilder private func cell(_ cell: Cell, meme memeTile: Tile) -> some View {
        switch cell {
        case .meme:
            TileCard(tile: memeTile, action: { showMemecoin = true }) { EmptyView() }
        case .node:
            TileCard(tile: nodeCard(ready: ready, services: services, registry: registry), action: { openTab(.settings, [.health]) }) { EmptyView() }
        case .jobs:
            TileCard(tile: jobsCard(jobs, morning: morning, now: tilesAt), action: {
                let destination = tabDestination(.jobs)
                openTab(destination.tab, destination.path)
            }) { EmptyView() }
        case .spend:
            TileCard(tile: spendCard(usage), action: { openTab(.settings, [.healthUsage]) }) {
                if let days = usage.value?.daily, !days.isEmpty {
                    Chart(days, id: \.day) { day in
                        BarMark(x: .value("Day", day.day), y: .value("Cost", day.spent_eur)).foregroundStyle(JV.chartAccent)
                    }
                    .chartXAxis(.hidden)
                    .chartYAxis(.hidden)
                    .frame(height: 28)
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(Text(verbatim: dailyCostSummary(days)))
                }
            }
        }
    }

    private var header: some View {
        let status = statusPill(mood: model.mood, online: online)
        return VStack(alignment: .leading, spacing: 2) {
            Text(now.formatted(.dateTime.weekday(.wide).day().month(.wide)))
                .font(JV.font(13, relativeTo: .subheadline))
                .foregroundStyle(JV.textSecondary)
            HStack(alignment: .firstTextBaseline, spacing: JV.Space.sm) {
                Text("Jarvis")
                    .font(JV.font(30, .semibold, relativeTo: .largeTitle))
                    .foregroundStyle(JV.textPrimary)
                    .accessibilityAddTraits(.isHeader)
                Spacer(minLength: 0)
                StatusLabel(tone: status.tone, text: online == true ? "Core online" : status.label)
            }
        }
        .padding(.horizontal, JV.Space.xxs)
    }

    /// Unlock requests and agent approvals; pairing requests are read on
    /// Activity only (they share Core's pairing rate budget).
    @ViewBuilder private var waitingCard: some View {
        let actions = pending.value ?? []
        let lines = unlocks.map { "\"\(PairingFingerprint.displayName($0.device_name, max: 40))\" asks to unlock Jarvis" }
            + actions.map(pendingTitle)
        if !lines.isEmpty {
            Button(action: openActivity) {
                VStack(alignment: .leading, spacing: JV.Space.xs) {
                    HStack(spacing: 10) {
                        IconBadge(symbol: "checkmark.shield", size: 30)
                        Text("Waiting on you").font(JV.font(15, .semibold)).foregroundStyle(JV.textPrimary)
                        Spacer(minLength: 0)
                        Text(verbatim: "\(lines.count)")
                            .font(JV.number(13, .semibold))
                            .foregroundStyle(JV.accentText)
                            .padding(.horizontal, JV.Space.xs)
                            .padding(.vertical, 2)
                            .background(JV.accentSubtle, in: Capsule())
                    }
                    ForEach(Array(lines.prefix(3).enumerated()), id: \.offset) { _, line in
                        Text(verbatim: line)
                            .font(JV.font(13))
                            .foregroundStyle(JV.textSecondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .jvCard(padding: JV.Space.md, border: JV.accentBorder)
                .contentShape(RoundedRectangle(cornerRadius: JV.Radius.lg, style: .continuous))
            }
            .buttonStyle(.plain)
            .accessibilityElement(children: .combine)
            .accessibilityHint("Opens Activity")
        }
    }

    private var askBar: some View {
        HStack(spacing: JV.Space.xs) {
            NavigationLink(value: HubRoute.chat) {
                Text("Ask Jarvis anything…")
                    .font(JV.font(16))
                    .foregroundStyle(JV.textSecondary)
                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                    .padding(.leading, 14)
                    .contentShape(Rectangle())
            }
            .accessibilityLabel("Ask Jarvis anything")
            NavigationLink(value: HubRoute.voice) {
                Image(systemName: "mic")
                    .font(.system(size: 17, weight: .medium))
                    .foregroundStyle(JV.textOnAccent)
                    .frame(width: 44, height: 44)
                    .background(JV.accentSolid, in: Circle())
                    .contentShape(Circle())
            }
            .accessibilityLabel("Voice")
        }
        .buttonStyle(.plain)
        .padding(JV.Space.xxs)
        .background(JV.bgSunken, in: Capsule())
        .padding(.horizontal, JV.Space.md)
        .padding(.vertical, JV.Space.xs)
        .background(JV.bgSurface)
        .overlay(alignment: .top) { Rectangle().fill(JV.separator).frame(height: 1) }
    }

    /// Approvals and the Home Node vitals; with `tiles` also the other tiles' reads, all in parallel.
    private func load(tiles: Bool) async {
        async let pending = model.coreRead("/v1/agent/pending", as: PendingActionList.self)
        async let probe = model.probe("/readyz")
        async let services = model.coreRead("/v1/system/services", as: ServicesResponse.self)
        async let registry = model.coreRead("/v1/system/registry", as: HomeNodeRegistry.self)
        async let tilesRead: Void = loadTiles(tiles)
        let result = await pending
        let readiness = await probe
        let vitals = (await services, await registry)
        // A cancelled load (page pushed, tab left, app inactive) keeps the last values.
        if !Task.isCancelled {
            self.pending = result.map(\.pending)
            ready = readiness != nil
            self.services = vitals.0
            self.registry = vitals.1
            now = Date()
        }
        // Approvals and vitals show without waiting for the slower tile reads.
        await tilesRead
    }

    private func loadTiles(_ wanted: Bool) async {
        guard wanted else { return }
        async let total = model.coreRead(Crypto.totalPath, as: PortfolioTotal.self).checked(Crypto.valid)
        async let history = model.coreRead("/v1/trading/portfolio/history?range=\(netWorthRange)", as: PortfolioHistory.self).checked(Trading.valid)
        async let meme = model.coreRead(Memecoin.overviewPath, as: MemeOverview.self).checked(Memecoin.valid)
        async let usage = model.coreRead("/v1/system/usage", as: UsageSummary.self)
        async let jobs = loadJobs()
        let results = (await total, await history, await meme, await usage, await jobs)
        guard !Task.isCancelled else { return }
        self.total = results.0
        self.history = results.1
        self.meme = results.2
        self.usage = results.3
        self.jobs = results.4.0
        morning = results.4.1
        tilesAt = Date()
    }

    /// The job list, then only the morning check's newest run (one extra read, when there is one).
    private func loadJobs() async -> (Availability<JobList>, Availability<JobRun?>) {
        let list = await model.coreRead("/v1/jobs", as: JobList.self).checked(Jobs.valid)
        guard let check = list.value?.jobs.first(where: { $0.kind == .healthReview }) else {
            return (list, list.map { _ -> JobRun? in nil })
        }
        let runs = await model.coreRead(Jobs.runsPath(check.id, limit: 1), as: JobRunList.self).checked(Jobs.valid)
        return (list, runs.map { $0.runs.first })
    }
}

/// One overview tile: label (and badge), the big number, its context line, `extra` (a small
/// chart), the note and the status as text with its tone. VoiceOver reads it as one button.
private struct TileCard<Extra: View>: View {
    let tile: Tile
    let action: () -> Void
    @ViewBuilder let extra: Extra

    var body: some View {
        Button(action: action) {
            VStack(alignment: .leading, spacing: JV.Space.xxs) {
                HStack(spacing: JV.Space.xs) {
                    Text(verbatim: tile.label).font(JV.font(13)).foregroundStyle(JV.textSecondary)
                    Spacer(minLength: 0)
                    if let badge = tile.badge { Badge(text: badge, dot: false) }
                }
                Text(verbatim: tile.value)
                    .font(JV.number(22, .semibold, relativeTo: .title2))
                    .foregroundStyle(JV.textPrimary)
                    .lineLimit(2)
                    .minimumScaleFactor(0.7)
                Text(verbatim: tile.context)
                    .font(JV.font(12, relativeTo: .caption))
                    .foregroundStyle(JV.textSecondary)
                    .fixedSize(horizontal: false, vertical: true)
                extra
                if let note = tile.note {
                    Text(verbatim: note).font(JV.font(12, relativeTo: .caption)).foregroundStyle(JV.textPrimary).lineLimit(3)
                }
                Spacer(minLength: 0)
                StatusLabel(tone: tile.tone, text: tile.status)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .jvCard(padding: JV.Space.md)
            .contentShape(RoundedRectangle(cornerRadius: JV.Radius.lg, style: .continuous))
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
    }
}

/// New iOS version notice; informational only, the app never installs.
struct UpdateNotice: View {
    @Environment(\.openURL) private var openURL
    @ObservedObject var model: JarvisAppModel

    var body: some View {
        if let update = model.iosUpdate {
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    Text("Jarvis \(update.version) is available")
                        .font(JV.font(15, .semibold)).foregroundStyle(JV.textPrimary)
                    Spacer()
                    Button { model.dismissAppUpdate() } label: {
                        Image(systemName: "xmark").frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
                    }
                    .foregroundStyle(JV.textSecondary)
                    .accessibilityLabel("Dismiss update notice")
                }
                // One row when it fits, stacked otherwise (narrow width, large text).
                ViewThatFits {
                    HStack(spacing: JV.Space.xs) { links(update) }
                    VStack(alignment: .leading, spacing: JV.Space.xs) { links(update) }
                }
                // Large: 48 pt targets (regular is 40 pt, under the 44 pt minimum).
                .buttonStyle(JVButtonStyle(kind: .secondary, size: .large))
            }
            .jvCard(padding: JV.Space.sm)
        }
    }

    @ViewBuilder private func links(_ update: IOSUpdateNotice) -> some View {
        Button("Open in AltStore") { openURL(update.altstoreURL) }
        Button("Open in SideStore") { openURL(update.sidestoreURL) }
        Button("Downloads page") { openURL(update.downloadsURL) }
    }
}
