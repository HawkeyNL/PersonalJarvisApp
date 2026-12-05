import Charts
import SwiftUI
import UIKit

// Memecoin pot (desktop TradingMemecoin.vue, TradingMemeStrategies.vue,
// TradingMemeStrategy.vue, TradingMemeCopy*.vue): Core's PAPER trader. Read-only apart from
// two tightening actions, each behind a confirmation: pause new paper entries, and disable
// one strategy or one copy wallet. A copy wallet can also be enabled again, signed with this
// device's key after Face ID or Touch ID.
// It is a simulation with no wallet; nothing here may suggest real money. Claude's text is
// shown as plain text, never as Markdown.

/// One list row: a title, a trailing figure and a detail line.
private struct MemeRow: View {
    let title: String
    var badge: Badge?
    let value: String
    var valueColor = JV.textPrimary
    let detail: String
    var muted = false

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline, spacing: JV.Space.xs) {
                Text(verbatim: title).font(JV.mono(14, .medium)).foregroundStyle(JV.textPrimary)
                if let badge { badge }
                Spacer(minLength: 4)
                Text(verbatim: value).font(JV.number(14, .medium)).foregroundStyle(valueColor)
            }
            Text(verbatim: detail).font(JV.font(12, relativeTo: .caption)).foregroundStyle(JV.textSecondary)
                .fixedSize(horizontal: false, vertical: true)
        }
        .opacity(muted ? 0.65 : 1)
        .padding(.horizontal, JV.Space.md)
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity, minHeight: 52, alignment: .leading)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }
}

/// Rows in one list card, keyed on `ids` when given (stable across prepends), else on the index.
private struct MemeList<Row: View>: View {
    private struct Keyed: Identifiable { let index: Int; let id: String }

    let count: Int
    var ids: [String]?
    @ViewBuilder let row: (Int) -> Row

    var body: some View {
        LazyVStack(spacing: 0) {
            ForEach((0..<count).map { Keyed(index: $0, id: ids?[$0] ?? String($0)) }) { item in
                if item.index > 0 { ListDivider(inset: 0) }
                row(item.index)
            }
        }
        .jvCard(padding: 0)
    }
}

/// A list read: skeleton, failure with Try again, empty text or the rows.
private struct MemeSection<Value, Content: View>: View {
    let title: String
    let source: Availability<Value>
    let what: String
    let retry: () async -> Void
    @ViewBuilder let content: (Value) -> Content

    var body: some View {
        ListSection(title: title) {
            switch source {
            case .loading: LoadingState(label: "Loading \(what)", rows: 2)
            case let .ok(value): content(value)
            case .unsupported, .error:
                UnavailableState(title: "Could not load \(what)", kind: .error, detail: Memecoin.failureText(failure(source)),
                                 symbol: "bitcoinsign.circle", action: UnavailableState.Action(label: "Try again", run: retry))
            }
        }
    }
}

/// Nil for "no such route on this Core"; else the read failure.
private func failure<Value>(_ source: Availability<Value>) -> LoadFailure? {
    if case let .error(reason) = source { return reason }
    return nil
}

/// The figures of a paper gate as meters.
private struct GateMeters: View {
    struct Row { let label: String; let have: Int; let need: Int; var met = false }

    let rows: [Row]
    let expectancy: String
    var positive: Bool?

    var body: some View {
        VStack(alignment: .leading, spacing: JV.Space.sm) {
            ForEach(rows, id: \.label) { row in
                VStack(alignment: .leading, spacing: 6) {
                    HStack {
                        Text(verbatim: row.label).font(JV.font(13)).foregroundStyle(JV.textPrimary)
                        Spacer()
                        Text(verbatim: "\(Trading.formatDecimal(String(row.have))) of \(Trading.formatDecimal(String(row.need)))\(row.met ? " · met" : "")")
                            .font(JV.mono(13)).foregroundStyle(JV.textPrimary)
                    }
                    ProgressMeter(value: Memecoin.progressPct(row.have, row.need))
                }
                .accessibilityElement(children: .combine)
            }
            VStack(alignment: .leading, spacing: 2) {
                HStack {
                    Text("Net per closed trade").font(JV.font(13)).foregroundStyle(JV.textPrimary)
                    Spacer()
                    Text(verbatim: Memecoin.usd(expectancy, sign: true)).font(JV.mono(13)).foregroundStyle(signColor(expectancy))
                }
                if let positive { tradingNote("\(positive ? "Positive" : "Not positive") after every cost") }
            }
            .accessibilityElement(children: .combine)
        }
    }
}

private func card<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
    VStack(alignment: .leading, spacing: JV.Space.sm) { content() }
        .frame(maxWidth: .infinity, alignment: .leading)
        .jvCard(padding: JV.Space.md)
}

/// One chart's read: a skeleton, the failure as a line (its list below has Try again), or the
/// chart.
@ViewBuilder private func chartState<Value, Content: View>(_ source: Availability<Value>, what: String,
                                                           @ViewBuilder content: (Value) -> Content) -> some View {
    switch source {
    case .loading: LoadingState(label: "Loading \(what)", rows: 1)
    case let .ok(value): content(value)
    case .unsupported, .error: tradingNote("Could not load \(what). \(Memecoin.failureText(failure(source)))")
    }
}

/// Dollars from a chart axis value.
private func axisUsd(_ value: Double) -> String { Memecoin.usd(String(format: "%.2f", value), sign: true) }

/// The running net of the newest closed paper trades, from 0 before the first (Swift Charts,
/// no animation). VoiceOver reads the summary; the disclosure lists every value as text.
private struct EquityCurve: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let points: [Memecoin.EquityPoint]
    let now: Date

    var body: some View {
        let summary = Memecoin.equitySummary(points)
        let values: [Double] = [0] + points.map { Trading.chartNumber($0.total) ?? 0 }
        VStack(alignment: .leading, spacing: JV.Space.sm) {
            Text(verbatim: summary).font(JV.font(14)).foregroundStyle(JV.textPrimary).fixedSize(horizontal: false, vertical: true)
            Chart {
                RuleMark(y: .value("Zero", 0)).foregroundStyle(JV.borderStrong).lineStyle(StrokeStyle(lineWidth: 1, dash: [4, 4]))
                ForEach(Array(values.enumerated()), id: \.offset) { item in
                    LineMark(x: .value("Trade", item.offset), y: .value("Running net", item.element)).foregroundStyle(JV.chartAccent)
                }
            }
            .chartXAxis(.hidden)
            .chartYAxis {
                AxisMarks { value in
                    AxisGridLine()
                    AxisValueLabel { if let usd = value.as(Double.self) { Text(verbatim: axisUsd(usd)) } }
                }
            }
            .frame(height: 180)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(Text(verbatim: "Paper equity curve. \(summary)"))
            HStack {
                Text(verbatim: Trading.asOfText(points[0].at, now: now))
                Spacer(minLength: JV.Space.xs)
                Text(verbatim: Trading.asOfText(points[points.count - 1].at, now: now))
            }
            .font(JV.font(12, relativeTo: .caption)).foregroundStyle(JV.textSecondary)
            .accessibilityHidden(true)
            DisclosureGroup("Values") {
                VStack(alignment: .leading, spacing: JV.Space.xxs) {
                    ForEach(Array(points.enumerated()), id: \.offset) { item in
                        Text(verbatim: "\(Trading.asOfText(item.element.at, now: now)) · trade \(Memecoin.usd(item.element.net, sign: true)) · running \(Memecoin.usd(item.element.total, sign: true))")
                            .font(JV.mono(12)).foregroundStyle(JV.textPrimary)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .font(JV.font(13))
            .transaction { if reduceMotion { $0.animation = nil } }
        }
    }
}

/// Counted reasons as rows with a share meter. A flagged reason says so in a badge, not by
/// colour alone.
private struct ReasonMix: View {
    let rows: [Memecoin.ReasonCount]
    let summary: String

    static func total(_ rows: [Memecoin.ReasonCount]) -> Int { rows.reduce(0) { $0 + $1.count } }
    static func flagged(_ rows: [Memecoin.ReasonCount]) -> Int { total(rows.filter { $0.flag != nil }) }

    var body: some View {
        let total = max(1, Self.total(rows))
        VStack(alignment: .leading, spacing: JV.Space.sm) {
            Text(verbatim: summary).font(JV.font(14)).foregroundStyle(JV.textPrimary).fixedSize(horizontal: false, vertical: true)
            ForEach(rows, id: \.code) { row in
                let pct = Int((Double(row.count) * 100 / Double(total)).rounded())
                VStack(alignment: .leading, spacing: 4) {
                    HStack(alignment: .firstTextBaseline, spacing: JV.Space.xs) {
                        Text(verbatim: row.label).font(JV.font(13)).foregroundStyle(JV.textPrimary)
                        if let flag = row.flag { Badge(text: flag, dot: false) }
                        Spacer(minLength: 4)
                        Text(verbatim: "\(row.count) · \(pct)%").font(JV.mono(13)).foregroundStyle(JV.textPrimary)
                    }
                    ProgressMeter(value: Double(pct), over: row.flag != nil)
                }
                .accessibilityElement(children: .combine)
            }
        }
    }
}

/// Net result per strategy as bars around zero (Swift Charts, no animation). VoiceOver reads
/// the summary; the disclosure lists each strategy's figures as text.
private struct StrategyBarsChart: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let bars: [Memecoin.StrategyBar]

    /// One strategy's figures as text.
    private static func values(_ s: MemeStrategy) -> String {
        let p = s.performance
        let traded = p.trades > 0
        let parts: [String] = [
            s.id, Memecoin.usd(p.net_usd, sign: true), s.family?.label ?? "Unknown family", Memecoin.state(s).label,
            plural(p.trades, "trade", "trades"), "win rate " + (traded ? Memecoin.bpsPct(p.win_rate_bps) : "—"),
            "per trade " + (traded ? Memecoin.usd(p.expectancy_usd, sign: true) : "—"),
            "profit factor " + (p.profit_factor.map { Trading.formatDecimal($0, places: 2) } ?? (traded ? "No losses" : "—")),
        ]
        return parts.joined(separator: " · ")
    }

    /// "2 of 4 strategies net positive; best a +$12.30, worst c −$4.10".
    private var summary: String {
        let name = { (b: Memecoin.StrategyBar) in "\(b.strategy.id) \(Memecoin.usd(b.strategy.performance.net_usd, sign: true))" }
        let best = "\(bars.filter { $0.net > 0 }.count) of \(bars.count) strategies net positive; best \(name(bars[0]))"
        return bars.count > 1 ? "\(best), worst \(name(bars[bars.count - 1]))" : best
    }

    var body: some View {
        VStack(alignment: .leading, spacing: JV.Space.sm) {
            Text(verbatim: summary).font(JV.font(14)).foregroundStyle(JV.textPrimary).fixedSize(horizontal: false, vertical: true)
            Chart {
                RuleMark(x: .value("Zero", 0)).foregroundStyle(JV.borderStrong)
                ForEach(bars, id: \.strategy.id) { bar in
                    BarMark(x: .value("Net", bar.net), y: .value("Strategy", bar.strategy.id))
                        .foregroundStyle(bar.net < 0 ? JV.negativeSolid : JV.chartAccent)
                }
            }
            .chartXAxis {
                AxisMarks { value in
                    AxisGridLine()
                    AxisValueLabel { if let usd = value.as(Double.self) { Text(verbatim: axisUsd(usd)) } }
                }
            }
            .frame(height: CGFloat(bars.count) * 32 + 32)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(Text(verbatim: "Net result by strategy. \(summary)"))
            DisclosureGroup("Values") {
                VStack(alignment: .leading, spacing: JV.Space.xxs) {
                    ForEach(bars, id: \.strategy.id) { bar in
                        Text(verbatim: Self.values(bar.strategy)).font(JV.mono(12)).foregroundStyle(JV.textPrimary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .font(JV.font(13))
            .transaction { if reduceMotion { $0.animation = nil } }
        }
    }
}

// MARK: - Memecoin

/// The paper trader: status, Claude as strategy agent, the report with its gate and goal,
/// open paper positions, candidate decisions and closed paper trades.
struct MemecoinPage: View {
    @ObservedObject var model: JarvisAppModel
    @Environment(\.scenePhase) private var scenePhase
    @State private var overview: Availability<MemeOverview> = .loading
    @State private var candidates: Availability<MemeCandidates> = .loading
    @State private var trades: Availability<MemeTrades> = .loading
    /// Set only once Core confirmed a pause, until an overview read succeeds.
    @State private var pausedHere = false
    @State private var confirming = false
    @State private var sending = false
    @State private var outcome: Memecoin.Outcome?
    @State private var strategies = false
    @State private var copyWallets = false
    @State private var now = Date()
    /// Reads already in flight must not overwrite newer answers.
    @State private var loads = 0
    @State private var overviewLoads = 0
    @State private var candidateLoads = 0
    /// The newest load of each read that finished; a background refresh never replaces a
    /// load still running.
    @State private var tradesSettled = 0
    @State private var overviewSettled = 0
    @State private var candidateSettled = 0
    /// Failures of a background refresh, shown quietly over the data that stays.
    @State private var overviewQuiet: Availability<MemeOverview>?
    @State private var candidatesQuiet: Availability<MemeCandidates>?
    @State private var tradesQuiet: Availability<MemeTrades>?
    /// "Load older": bumped by every reset, so a late page from before it is dropped.
    @State private var candidateResets = 0
    @State private var olderLoading = false
    @State private var olderFailure: Availability<MemeCandidates>?
    @State private var updatedAt: Date?
    @State private var loadedOnce = false

    private var autoRefreshes: Bool { Memecoin.autoRefreshes(active: scenePhase == .active, lock: model.lockState) }

    private var data: MemeOverview? {
        guard var value = overview.value else { return nil }
        if pausedHere { value.paused = true }
        return value
    }

    private var canPause: Bool { data.map { $0.enabled && !$0.paused } ?? false }

    var body: some View {
        let status = data.map(Memecoin.status)
        PageScaffold(title: "Memecoin", subtitle: "Solana · paper simulation") {
            HStack(spacing: JV.Space.xs) {
                if let status { Badge(text: status.label, style: status.style) }
                Badge(text: "Paper", dot: false)
                if let updatedAt {
                    Text(verbatim: Memecoin.updatedText(updatedAt)).font(JV.font(12, relativeTo: .caption)).foregroundStyle(JV.textSecondary)
                }
            }
            tradingNote("A simulation on read-only market data. It has no wallet and cannot buy or sell anything.")
            banners
            if let outcome { JobNotice(text: outcome.message, style: outcome.ok ? .accent : .negative) }
            switch overview {
            case .loading:
                LoadingState(label: "Loading the paper trader", rows: 2)
            case .unsupported, .error:
                UnavailableState(title: "Could not load the paper trader", kind: .error, detail: Memecoin.failureText(failure(overview)),
                                 symbol: "bitcoinsign.circle", action: UnavailableState.Action(label: "Try again", run: loadOverview))
            case .ok:
                if let overviewQuiet { tradingNote("Could not load the paper trader. \(Memecoin.failureText(failure(overviewQuiet)))") }
                if let data, let status { overviewContent(data, status) }
            }
            paperCharts
            candidateList
            tradeList
        }
        .toolbar {
            if canPause {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Pause paper entries") { outcome = nil; confirming = true }.disabled(sending)
                }
            }
        }
        .confirmationDialog("Pause paper entries?", isPresented: $confirming, titleVisibility: .visible) {
            Button("Pause entries now", role: .destructive) { Task { await pause() } }
            Button("Keep running", role: .cancel) {}
        } message: {
            Text("""
            The trader stops opening new paper positions at once. Exits keep running: open paper positions are still valued and can still close. \
            Core saves the pause and records it in its security audit log. There is no resume here. Resuming is a configuration change on the Home Node.
            """)
        }
        .navigationDestination(isPresented: $strategies) { MemeStrategiesPage(model: model) }
        .navigationDestination(isPresented: $copyWallets) { MemeCopyWalletsPage(model: model) }
        .refreshable { await load() }
        // Load once, then follow the trader's 60 s tick while the page is on screen, the app
        // is in the foreground and unlocked. Coming back refreshes once in the background.
        .task(id: autoRefreshes) {
            guard autoRefreshes else { return }
            let first = !loadedOnce
            loadedOnce = true
            if first { await load() }
            await Memecoin.autoRefresh(first: first, sleep: {
                (try? await Task.sleep(for: .seconds(Memecoin.autoRefreshSeconds))) != nil
            }, refresh: refresh)
        }
        .task {
            // Re-evaluate staleness while the page is open.
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(30))
                now = Date()
            }
        }
        .onChange(of: outcome) { _, outcome in
            if let outcome { AccessibilityNotification.Announcement(outcome.message).post() }
        }
    }

    @ViewBuilder private var banners: some View {
        if let data, let age = Memecoin.reportAge(data, now: now) {
            JobNotice(text: "The last report is \(Trading.ageText(age)) old. Core has not reported since; these figures may be out of date.",
                      style: .negative)
        }
        if let stuck = data?.stuck, stuck > 0 {
            JobNotice(text: "\(plural(stuck, "paper position is", "paper positions are")) stuck. "
                      + (stuck == 1 ? "Its exit failed 10 times and is no longer retried; it keeps its slot."
                         : "Their exits failed 10 times each and are no longer retried; they keep their slots.")
                      + " The Core log has the details.", style: .negative)
        }
        card {
            Text("Paper — no real money.").font(JV.font(15, .semibold)).foregroundStyle(JV.textPrimary)
            tradingNote("Every amount here is simulated: Core models fills, fees and failed attempts on public market data. No order is placed and no wallet exists.")
            if let report = data?.report {
                let gate = report.gate
                TitleBadgeRow(title: "Paper gate", badge: Badge(text: gate.passed ? "Met" : "Not met", style: gate.passed ? .positive : .neutral))
                GateMeters(rows: [
                    .init(label: "Closed trades", have: gate.closed_trades, need: gate.min_closed_trades, met: gate.enough_trades),
                    .init(label: "Days", have: gate.duration_days, need: gate.min_duration_days, met: gate.enough_time),
                    .init(label: "Trading days", have: gate.trading_days, need: gate.min_trading_days, met: gate.enough_days),
                ], expectancy: gate.net_expectancy_usd, positive: gate.positive_expectancy)
                tradingNote("What the strategy has to show on paper, after every cost. This is a report only: meeting it changes nothing, and this app cannot trade.")
            }
        }
    }

    @ViewBuilder private func overviewContent(_ data: MemeOverview, _ status: Memecoin.Status) -> some View {
        card {
            TitleBadgeRow(title: "Paper trader", badge: Badge(text: status.label, style: status.style))
            tradingNote(status.detail)
            if status.kind == .disabled {
                tradingNote("To try it, the owner sets JARVIS_MEMECOIN_PAPER_ENABLED=true in Core's configuration and restarts Core (see MEMECOIN_PAPER.md in the Core repository). It stays a paper simulation.")
            }
            if data.paused {
                tradingNote("Paused since \(data.paused_at.map { "\(Trading.asOfText($0, now: now)) (\($0))" } ?? "an unknown time").")
                tradingNote(Memecoin.resumeText)
            }
        }
        let agent = Memecoin.agentStatus(data, now: now)
        card {
            TitleBadgeRow(title: "Claude as strategy agent",
                          badge: Badge(text: agent.label + (agent.until.map { " until \(Trading.asOfText($0, now: now))" } ?? ""), style: agent.style))
            tradingNote(agent.detail)
            PanelButton(title: "Strategies and Claude's decisions") { strategies = true }
            PanelButton(title: "Copy wallets") { copyWallets = true }
        }
        if let report = data.report { reportContent(report) }
    }

    @ViewBuilder private func reportContent(_ report: MemeOverview.Report) -> some View {
        tradingNote("Strategy version \(report.strategy_version) · as of \(Trading.asOfText(report.as_of, now: now)) · all amounts in simulated US dollars")
        let stuck = report.open_positions.filter(\.stuck).count
        KpiGrid(kpis: [
            Kpi(label: "Paper equity", value: Memecoin.usd(report.equity_usd), detail: "simulated stake \(Memecoin.usd(report.stake_usd))"),
            Kpi(label: "Net result", value: Memecoin.usd(report.pnl.net_usd, sign: true), color: signColor(report.pnl.net_usd),
                detail: "after fees, failed attempts and AI cost"),
            Kpi(label: "Open paper positions", value: String(report.open_positions.count), detail: stuck > 0 ? "\(stuck) stuck" : "none stuck"),
        ])
        let goal = report.goal
        card {
            TitleBadgeRow(title: "Goal", badge: Badge(text: "\(Trading.formatDecimal(goal.multiple_target, maxPlaces: 2))× the stake", dot: false))
            if let multiple = goal.multiple {
                HStack(alignment: .firstTextBaseline) {
                    Text(verbatim: "Now \(Trading.formatDecimal(multiple, places: 2))×").font(JV.number(20, .semibold, relativeTo: .title3))
                        .foregroundStyle(JV.textPrimary)
                    Spacer()
                    Text(verbatim: goal.reached == true ? "Reached on paper" : "\(Memecoin.usd(goal.remaining_usd)) to go")
                        .font(JV.mono(13)).foregroundStyle(JV.textSecondary)
                }
                .accessibilityElement(children: .combine)
                ProgressMeter(value: Memecoin.goalPct(goal.fraction_to_goal) ?? 0)
                tradingNote("On the way to \(Trading.formatDecimal(goal.multiple_target, maxPlaces: 2))×. Progress only. Reaching it on paper triggers nothing.")
            } else {
                tradingNote("No goal progress to show yet.")
            }
        }
        card {
            Text("Result, net of every cost").font(JV.font(18, .semibold, relativeTo: .title3)).foregroundStyle(JV.textPrimary)
                .accessibilityAddTraits(.isHeader)
            let rows: [(label: String, value: String, signed: Bool)] = [
                ("Realised", report.pnl.realised_usd, true), ("Unrealised", report.pnl.unrealised_usd, true),
                ("Failed-attempt fees", report.pnl.failed_tx_fees_usd, false), ("AI cost", report.pnl.ai_cost_usd, false),
                ("Net", report.pnl.net_usd, true),
            ]
            ForEach(Array(rows.enumerated()), id: \.offset) { _, row in
                HStack {
                    Text(verbatim: row.label).font(JV.font(14, row.label == "Net" ? .semibold : .regular)).foregroundStyle(JV.textPrimary)
                    Spacer()
                    Text(verbatim: Memecoin.usd(row.value, sign: row.signed)).font(JV.number(14, row.label == "Net" ? .semibold : .regular))
                        .foregroundStyle(row.signed ? signColor(row.value) : JV.textPrimary)
                }
                .accessibilityElement(children: .combine)
            }
            tradingNote("Fees inside each trade are already in realised and unrealised.")
        }
        ListSection(title: report.open_positions.isEmpty ? "Open paper positions · nothing open" : "Open paper positions · \(report.open_positions.count) open") {
            if report.open_positions.isEmpty {
                tradingNote("No open paper positions.")
            } else {
                MemeList(count: report.open_positions.count) { index in
                    let p = report.open_positions[index]
                    let exit = p.stuck ? "Stuck" : p.exit_failures > 0 ? plural(p.exit_failures, "failed exit", "failed exits") : "Running"
                    MemeRow(title: Memecoin.shortMint(p.mint), badge: p.stuck ? Badge(text: "Stuck", style: .negative) : nil,
                            value: p.value_usd.map { Memecoin.usd($0) } ?? "No fresh price",
                            detail: ["Opened \(Trading.asOfText(p.opened_at, now: now))", "\(Trading.formatDecimal(p.tokens, maxPlaces: 6)) tokens",
                                     "cost \(Memecoin.usd(p.cost_usd))", p.strategy_version != report.strategy_version ? "strategy v\(p.strategy_version)" : "",
                                     p.stuck ? "" : exit].filter { !$0.isEmpty }.joined(separator: " · "))
                }
            }
        }
    }

    /// The equity curve and the exit and reject mixes, over the newest `Memecoin.chartLimit`
    /// rows of the lists below them. Paper only; a failed read is retried from its list.
    @ViewBuilder private var paperCharts: some View {
        card {
            TitleBadgeRow(title: "Paper equity curve", badge: Badge(text: "Paper", dot: false))
            tradingNote(Memecoin.equityNote)
            chartState(trades, what: "paper trades") { list in
                let points = Memecoin.equitySeries(list.trades)
                if points.isEmpty {
                    tradingNote("No closed paper trades yet.")
                } else {
                    EquityCurve(points: points, now: now)
                }
            }
        }
        card {
            TitleBadgeRow(title: "Why paper trades closed", badge: Badge(text: "Paper", dot: false))
            tradingNote("Newest \(Memecoin.chartLimit) closed trades")
            chartState(trades, what: "paper trades") { list in
                let rows = Memecoin.reasonCounts(list.trades.map(\.exit_reason), Memecoin.exitReasons, flags: Memecoin.exitFlags)
                if rows.isEmpty {
                    tradingNote("No closed paper trades yet.")
                } else {
                    ReasonMix(rows: rows, summary: "\(ReasonMix.total(rows)) closed · \(ReasonMix.flagged(rows)) by a rug warning or a copied wallet selling")
                }
            }
        }
        card {
            TitleBadgeRow(title: "Why tokens were rejected", badge: Badge(text: "Paper", dot: false))
            tradingNote("Newest \(Memecoin.chartLimit) candidate decisions")
            chartState(candidates, what: "decisions") { list in
                let decided = list.candidates.prefix(Memecoin.chartLimit)
                let codes: [String] = decided.filter { $0.verdict == .reject }.map { $0.reason ?? "" }
                let rows = Memecoin.reasonCounts(codes, Memecoin.rejectReasons, flags: Memecoin.rejectFlags)
                if rows.isEmpty {
                    tradingNote("No rejected tokens among the newest decisions.")
                } else {
                    ReasonMix(rows: rows, summary: "\(ReasonMix.total(rows)) of \(decided.count) decisions rejected · \(ReasonMix.flagged(rows)) by the rug filter")
                }
            }
        }
    }

    private var candidateList: some View {
        MemeSection(title: "Candidate decisions · newest first", source: candidates, what: "decisions", retry: loadCandidates) { list in
            if list.candidates.isEmpty {
                tradingNote("No decisions recorded yet. A decision is recorded when a token's verdict changes.")
            } else {
                MemeList(count: list.candidates.count, ids: Memecoin.candidateIds(list.candidates)) { index in
                    let c = list.candidates[index]
                    MemeRow(title: Memecoin.shortMint(c.mint),
                            badge: Badge(text: c.verdict == .accept ? "Accepted" : "Rejected", style: c.verdict == .accept ? .accent : .neutral, dot: false),
                            value: Trading.formatPrice(c.price_usd, "USD"),
                            detail: [Trading.asOfText(c.observed_at, now: now),
                                     c.verdict == .accept ? "Passed every filter" : Memecoin.reasonLabel(Memecoin.rejectReasons, c.reason),
                                     "liquidity \(Memecoin.usd(c.liquidity_usd))"].joined(separator: " · "))
                }
                if let quiet = olderFailure ?? candidatesQuiet {
                    tradingNote("Could not load decisions. \(Memecoin.failureText(failure(quiet)))")
                }
                if Memecoin.capped(list) {
                    tradingNote(Memecoin.capText)
                } else if list.next_before != nil {
                    Button(olderLoading ? "Loading…" : "Load older") { Task { await loadOlder() } }
                        .buttonStyle(JVButtonStyle(kind: .secondary)).disabled(olderLoading)
                }
            }
        }
    }

    private var tradeList: some View {
        MemeSection(title: "Recent paper trades · closed, newest first", source: trades, what: "paper trades", retry: loadTrades) { list in
            if list.trades.isEmpty {
                tradingNote("No closed paper trades yet.")
            } else {
                MemeList(count: list.trades.count) { index in
                    let t = list.trades[index]
                    MemeRow(title: Memecoin.shortMint(t.mint), value: Memecoin.usd(t.net_pnl_usd, sign: true), valueColor: signColor(t.net_pnl_usd),
                            detail: ["Closed \(Trading.asOfText(t.closed_at, now: now))", Memecoin.reasonLabel(Memecoin.exitReasons, t.exit_reason),
                                     "cost \(Memecoin.usd(t.cost_usd))", "out \(Memecoin.usd(t.usd_out))", "exit fees \(Memecoin.usd(t.exit_fees_usd))"]
                                .joined(separator: " · "))
                }
                if let tradesQuiet { tradingNote("Could not load paper trades. \(Memecoin.failureText(failure(tradesQuiet)))") }
            }
        }
    }

    private func pause() async {
        guard !sending, canPause else { return }
        sending = true
        let result: Result<MemeAnswer, Error>
        do { result = .success(try await model.pauseMemecoin()) } catch { result = .failure(error) }
        let next = Memecoin.pauseOutcome(result)
        outcome = next
        sending = false
        if next.ok {
            // Bridge until Core's own overview arrives; from then on it is the truth.
            pausedHere = true
            await loadOverview()
        } else if next.unsaved {
            // Core paused in memory but did not save it: show what it reports now.
            await loadOverview()
        }
    }

    private func load() async {
        now = Date()
        async let first: Void = loadOverview()
        async let second: Void = loadCandidates()
        async let third: Void = loadTrades()
        _ = await (first, second, third)
    }

    /// The auto-refresh: everything the page shows, keeping what is on screen.
    private func refresh() async {
        async let first: Void = readOverview(background: true)
        async let second: Void = readCandidates(background: true)
        async let third: Void = readTrades(background: true)
        _ = await (first, second, third)
    }

    private func loadOverview() async { await readOverview(background: false) }
    private func loadCandidates() async { await readCandidates(background: false) }
    private func loadTrades() async { await readTrades(background: false) }

    private func readOverview(background: Bool) async {
        guard !background || overviewSettled == overviewLoads else { return }
        overviewLoads += 1
        let mine = overviewLoads
        let result = await model.coreRead(Memecoin.overviewPath, as: MemeOverview.self).checked(Memecoin.valid)
        guard mine == overviewLoads else { return }
        overviewSettled = mine
        guard !Task.isCancelled else { return }
        let out = Memecoin.settle(overview, result, background: background)
        overview = out.state
        overviewQuiet = out.quiet
        // A confirmed pause is shown until Core's own overview has been read.
        if result.value != nil {
            pausedHere = false
            updatedAt = Date()
        }
    }

    /// A manual load starts again from the first page; a background one merges it on top.
    private func readCandidates(background: Bool) async {
        guard !background || candidateSettled == candidateLoads else { return }
        if !background {
            candidateResets += 1
            olderLoading = false
            olderFailure = nil
        }
        candidateLoads += 1
        let mine = candidateLoads
        let result = await model.coreRead(Memecoin.candidatesPath, as: MemeCandidates.self).checked(Memecoin.valid)
        guard mine == candidateLoads else { return }
        candidateSettled = mine
        guard !Task.isCancelled else { return }
        let out = Memecoin.settle(candidates, result, background: background, merge: Memecoin.prependCandidates)
        candidates = out.state
        candidatesQuiet = out.quiet
    }

    /// The next older page with the same limit, appended under the rows shown.
    private func loadOlder() async {
        guard case let .ok(list) = candidates, let before = list.next_before, !olderLoading,
              let path = Memecoin.olderCandidatesPath(before: before) else { return }
        let reset = candidateResets
        olderLoading = true
        olderFailure = nil
        let result = await model.coreRead(path, as: MemeCandidates.self).checked(Memecoin.valid)
        guard reset == candidateResets else { return }
        olderLoading = false
        if case let .ok(page) = result {
            candidates = Memecoin.appendOlder(candidates, before: before, page: page)
        } else {
            olderFailure = result
        }
    }

    private func readTrades(background: Bool) async {
        guard !background || tradesSettled == loads else { return }
        loads += 1
        let mine = loads
        let result = await model.coreRead(Memecoin.tradesPath, as: MemeTrades.self).checked(Memecoin.valid)
        guard mine == loads else { return }
        tradesSettled = mine
        guard !Task.isCancelled else { return }
        let out = Memecoin.settle(trades, result, background: background)
        trades = out.state
        tradesQuiet = out.quiet
    }
}

// MARK: - Strategies

/// The paper strategies side by side and Claude's decision log. Read-only: disabling
/// happens on a strategy's own page.
private struct MemeStrategiesPage: View {
    @ObservedObject var model: JarvisAppModel
    @State private var strategies: Availability<MemeStrategies> = .loading
    @State private var decisions: Availability<MemeDecisions> = .loading
    @State private var overview: Availability<MemeOverview> = .loading
    @State private var open: String?
    @State private var now = Date()
    @State private var loads = 0

    var body: some View {
        PageScaffold(title: "Strategies", subtitle: "Memecoin paper strategies · no wallet, no orders") {
            Badge(text: "Paper", dot: false)
            JobNotice(text: Memecoin.noEdgeText)
            card {
                TitleBadgeRow(title: "Net result by strategy", badge: Badge(text: "Paper", dot: false))
                tradingNote("Over all versions, net of every cost")
                chartState(strategies, what: "strategies") { list in
                    let bars = Memecoin.strategyBars(list.strategies)
                    if bars.isEmpty {
                        tradingNote("No strategies yet.")
                    } else {
                        StrategyBarsChart(bars: bars)
                    }
                }
            }
            MemeSection(title: "Strategies · results over all versions, net of every cost", source: strategies, what: "strategies",
                        retry: load) { list in
                if list.strategies.isEmpty {
                    tradingNote("No strategies yet. Core records the seed strategies when the paper trader starts.")
                } else {
                    MemeList(count: list.strategies.count) { index in
                        let s = list.strategies[index]
                        let state = Memecoin.state(s)
                        let p = s.performance
                        Button { open = s.id } label: {
                            MemeRow(title: s.id, badge: Badge(text: state.label, style: state.style),
                                    value: Memecoin.usd(p.net_usd, sign: true), valueColor: signColor(p.net_usd),
                                    detail: ["version \(s.active_version)", s.family?.label ?? "Unknown family", plural(p.trades, "trade", "trades"),
                                             "per trade \(p.trades > 0 ? Memecoin.usd(p.expectancy_usd, sign: true) : "—")",
                                             "win rate \(p.trades > 0 ? Memecoin.bpsPct(p.win_rate_bps) : "—")",
                                             "max drawdown \(Memecoin.usd(p.max_drawdown_usd))",
                                             "\(Memecoin.changedBy(s.changed_by)) · \(Trading.asOfText(s.changed_at, now: now))"].joined(separator: " · "))
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            tradingNote("Open a strategy for its versions, Claude's reasons, the backtest and its paper gate.")
            decisionList
        }
        .navigationDestination(item: $open) { id in MemeStrategyPage(model: model, id: id) }
        .refreshable { await load() }
        .task { await load() }
    }

    private var decisionList: some View {
        VStack(alignment: .leading, spacing: JV.Space.xs) {
            let agent = overview.value.map { Memecoin.agentStatus($0, now: now) }
            if let agent {
                TitleBadgeRow(title: "Claude's decisions",
                              badge: Badge(text: agent.label + (agent.until.map { " until \(Trading.asOfText($0, now: now))" } ?? ""), style: agent.style))
                tradingNote(agent.detail)
            }
            MemeSection(title: agent == nil ? "Claude's decisions" : "Log", source: decisions, what: "decisions", retry: load) { list in
                if list.decisions.isEmpty {
                    tradingNote("No decisions yet. Claude decides only when the paper profile turns it on.")
                } else {
                    MemeList(count: list.decisions.count) { index in
                        let d = list.decisions[index]
                        let view = Memecoin.decisionView(d)
                        let owner = Memecoin.versionOwner(strategies.value?.strategies ?? [], d.strategy_version)
                        let strategy = d.strategy_version.map { version in owner.map { "\($0) version \(version)" } ?? "version \(version)" }
                        MemeRow(title: view.kind, value: d.size_bps.map(Memecoin.bpsPct) ?? "—",
                                detail: [Trading.asOfText(d.at, now: now), strategy ?? "", d.mint.map(Memecoin.shortMint) ?? "", view.reason,
                                         Memecoin.plain(d.rationale).map { "Claude's note (AI-written): \($0)" } ?? "", d.model ?? ""]
                                    .filter { !$0.isEmpty }.joined(separator: " · "),
                                muted: view.muted)
                    }
                }
            }
            tradingNote("\"Claude called\" marks that a call started; it counts toward the call budget. Size is the share of what the strategy would enter. Notes are Claude's own words, shown as written and never checked by Core; Core checks every action again before it happens.")
        }
    }

    private func load() async {
        loads += 1
        let mine = loads
        now = Date()
        async let list = model.coreRead(Memecoin.strategiesPath, as: MemeStrategies.self)
        async let log = model.coreRead(Memecoin.decisionsPath, as: MemeDecisions.self)
        async let status = model.coreRead(Memecoin.overviewPath, as: MemeOverview.self)
        let (a, b, c) = (await list.checked(Memecoin.valid), await log.checked(Memecoin.valid), await status.checked(Memecoin.valid))
        guard !Task.isCancelled, mine == loads else { return }
        strategies = a
        decisions = b
        overview = c
    }
}

// MARK: - Strategy

/// One paper strategy: results, gate, version timeline with Core's diff, Claude's
/// reasoning (AI-written, plain text) and the backtest. Disable is immediate; enabling is
/// signed with Touch ID on a Mac only.
private struct MemeStrategyPage: View {
    @ObservedObject var model: JarvisAppModel
    let id: String
    @State private var detail: Availability<MemeStrategyDetail> = .loading
    @State private var confirming = false
    @State private var sending = false
    @State private var outcome: Memecoin.Outcome?
    @State private var loads = 0

    var body: some View {
        let s = detail.value?.strategy
        let state = s.map(Memecoin.state)
        PageScaffold(title: id, subtitle: s?.family.map { "Family \($0.label) · paper simulation" } ?? "Paper simulation") {
            HStack(spacing: JV.Space.xs) {
                if let state { Badge(text: state.label, style: state.style) }
                Badge(text: "Paper", dot: false)
                Spacer()
                if let s, !s.enabled { tradingNote(Memecoin.enableElsewhere) }
            }
            JobNotice(text: Memecoin.noEdgeText)
            if let outcome { JobNotice(text: outcome.message, style: outcome.ok ? .accent : .negative) }
            switch detail {
            case .loading:
                LoadingState(label: "Loading the strategy", rows: 2)
            case .unsupported:
                UnavailableState(title: "Could not load this strategy", kind: .error,
                                 detail: "Core has no strategy with this id, or this Core has no strategies yet. Update Core on your Home Node.",
                                 symbol: "bitcoinsign.circle", action: UnavailableState.Action(label: "Try again", run: load))
            case let .error(reason):
                UnavailableState(title: "Could not load this strategy", kind: .error, detail: Memecoin.failureText(reason),
                                 symbol: "bitcoinsign.circle", action: UnavailableState.Action(label: "Try again", run: load))
            case let .ok(value):
                content(value)
            }
        }
        .toolbar {
            if s?.enabled == true {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Disable") { outcome = nil; confirming = true }.disabled(sending)
                }
            }
        }
        .confirmationDialog("Disable \(id)?", isPresented: $confirming, titleVisibility: .visible) {
            Button("Disable now", role: .destructive) { Task { await disable() } }
            Button("Keep enabled", role: .cancel) {}
        } message: {
            Text("""
            It stops opening new paper positions at once. Its open paper positions keep exiting by their own rules. \
            It stays disabled until you enable it again with a signature from your Mac. Claude cannot enable it.
            """)
        }
        .refreshable { await load() }
        .task { await load() }
        .onChange(of: outcome) { _, outcome in
            if let outcome { AccessibilityNotification.Announcement(outcome.message).post() }
        }
    }

    @ViewBuilder private func content(_ d: MemeStrategyDetail) -> some View {
        let p = d.strategy.performance
        KpiGrid(kpis: [
            Kpi(label: "Net result", value: Memecoin.usd(p.net_usd, sign: true), color: signColor(p.net_usd),
                detail: "\(plural(p.trades, "closed trade", "closed trades")) · costs \(Memecoin.usd(p.costs_usd))"),
            Kpi(label: "Per trade", value: p.trades > 0 ? Memecoin.usd(p.expectancy_usd, sign: true) : "—", color: signColor(p.expectancy_usd),
                detail: "win rate \(p.trades > 0 ? Memecoin.bpsPct(p.win_rate_bps) : "—") · profit factor \(p.profit_factor.map { Trading.formatDecimal($0, places: 2) } ?? "—")"),
            Kpi(label: "Max drawdown", value: Memecoin.usd(p.max_drawdown_usd), detail: "of the cumulative net result"),
        ])
        card {
            TitleBadgeRow(title: "Paper gate, version \(d.strategy.active_version)",
                          badge: Badge(text: d.gate.map { "snapshot \(Trading.asOfText($0.at))" } ?? "No snapshot", dot: false))
            if let gate = d.gate {
                GateMeters(rows: [
                    .init(label: "Closed trades", have: gate.closed_trades, need: gate.min_closed_trades),
                    .init(label: "Days", have: gate.duration_days, need: gate.min_duration_days),
                    .init(label: "Trading days", have: gate.trading_days, need: gate.min_trading_days),
                ], expectancy: gate.net_expectancy_usd)
                tradingNote("A report only: meeting it changes nothing, and this app cannot trade.")
            } else {
                tradingNote("No gate snapshot for this version yet. Core writes one every hour.")
            }
        }
        ListSection(title: "Versions · newest first, up to 20") {
            if d.versions.isEmpty { tradingNote("No versions listed.") }
            ForEach(d.versions, id: \.version) { version in versionCard(version, active: version.version == d.strategy.active_version) }
            tradingNote("Changes are computed by Core. A backtest replays stored observations of recently migrated tokens; it is a sanity check, not a forecast.")
        }
    }

    private func versionCard(_ v: MemeStrategyDetail.Version, active: Bool) -> some View {
        card {
            HStack(spacing: JV.Space.xs) {
                Text(verbatim: "Version \(v.version)").font(JV.font(15, .semibold)).foregroundStyle(JV.textPrimary).accessibilityAddTraits(.isHeader)
                Spacer()
                Badge(text: v.author == .claude ? "Claude" : "Seed", style: v.author == .claude ? .accent : .neutral, dot: false)
                if active { Badge(text: "Active", style: .positive) }
            }
            tradingNote(Trading.asOfText(v.created_at) + (v.parent_version.map { " · from version \($0)" } ?? ""))
            if let diff = v.diff {
                if diff.isEmpty { tradingNote("No parameter changed.") }
                ForEach(Array(diff.enumerated()), id: \.offset) { _, row in
                    VStack(alignment: .leading, spacing: 2) {
                        Text(verbatim: row.field).font(JV.mono(13, .medium)).foregroundStyle(JV.textPrimary)
                        Text(verbatim: "Was \(row.from?.text ?? "—") · now \(row.to?.text ?? "—")").font(JV.mono(12)).foregroundStyle(JV.textSecondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .accessibilityElement(children: .combine)
                }
            } else {
                tradingNote(v.parent_version == nil ? "First version: nothing to compare." : "Core could not compare this version with its parent.")
            }
            if let rationale = Memecoin.plain(v.rationale) {
                VStack(alignment: .leading, spacing: 4) {
                    tradingNote("Claude's reasoning · AI-written text, shown as written; display only")
                    Text(verbatim: rationale).font(JV.font(14)).foregroundStyle(JV.textPrimary).fixedSize(horizontal: false, vertical: true)
                        .padding(.leading, JV.Space.sm)
                        .overlay(alignment: .leading) { Rectangle().fill(JV.border).frame(width: 2) }
                }
            }
            Text(verbatim: "Backtest: " + backtestText(v.backtest)).font(JV.font(13)).foregroundStyle(JV.textPrimary)
                .fixedSize(horizontal: false, vertical: true)
            if !v.parameters.isEmpty {
                DisclosureGroup("Parameters") {
                    VStack(alignment: .leading, spacing: 4) {
                        ForEach(Array(v.parameters.enumerated()), id: \.offset) { _, parameter in
                            Text(verbatim: "\(parameter.field): \(parameter.value)").font(JV.mono(12)).foregroundStyle(JV.textPrimary)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .font(JV.font(13))
            }
        }
    }

    private func backtestText(_ b: MemeStrategyDetail.Backtest?) -> String {
        guard let b else { return "none recorded." }
        switch b.status {
        case .ok:
            return "\(Trading.formatDecimal(String(b.trades ?? 0))) trades on \(b.mints) tokens · net \(Memecoin.usd(b.net_usd, sign: true)) · per trade "
                + "\(Memecoin.usd(b.expectancy_usd, sign: true)) · win rate \(Memecoin.bpsPct(b.win_rate_bps ?? 0)) · max drawdown \(Memecoin.usd(b.max_drawdown_usd))"
        case .unbacktested:
            return "unbacktested: too little stored data (\(b.mints) tokens, \(Trading.formatDecimal(String(b.points))) points)."
        case .failed:
            return "failed to run (the Core log says why)."
        }
    }

    private func disable() async {
        guard !sending, detail.value?.strategy.enabled == true else { return }
        sending = true
        let target = id
        let result: Result<MemeAnswer, Error>
        do { result = .success(try await model.disableMemeStrategy(target)) } catch { result = .failure(error) }
        outcome = Memecoin.disableOutcome(target, result)
        sending = false
        await load()
    }

    private func load() async {
        guard let path = Memecoin.strategyPath(id) else { detail = .unsupported; return }
        loads += 1
        let mine = loads
        let result = await model.coreRead(path, as: MemeStrategyDetail.self).checked { Memecoin.valid($0, id: id) }
        guard !Task.isCancelled, mine == loads else { return }
        detail = result
    }
}

// MARK: - Copy wallets

/// Copies a full public address to this device only (no Universal Clipboard). Nothing is
/// looked up anywhere else: there is no explorer link.
private struct CopyAddressButton: View {
    let address: String
    @State private var copied = false

    var body: some View {
        Button(copied ? "Copied" : "Copy address") {
            UIPasteboard.general.setItems([["public.utf8-plain-text": address]], options: [.localOnly: true])
            copied = true
            AccessibilityNotification.Announcement("Copied").post()
            Task {
                try? await Task.sleep(for: .seconds(2))
                copied = false
            }
        }
        .buttonStyle(JVButtonStyle(kind: .quiet, size: .small))
        .accessibilityLabel(Text(verbatim: "Copy the full address of wallet \(Memecoin.shortMint(address))"))
    }
}

/// A failed reload over shown data: the data stays, this line says it may be old.
private func staleText<Value>(_ quiet: Availability<Value>) -> String {
    "Could not refresh, so this is the last answer. \(Memecoin.failureText(failure(quiet)))"
}

/// One copy signal: side and token, Core's outcome, our lateness and why it was skipped.
private func copySignalRow(_ s: MemeCopySignal, showWallet: Bool, now: Date) -> some View {
    let view = Memecoin.copySignalView(s)
    return MemeRow(title: "\(view.side) \(Memecoin.shortMint(s.mint))",
                   badge: Badge(text: view.outcome, style: s.outcome == "entered" ? .accent : .neutral, dot: false),
                   value: s.lateness_bps.map { "late \(Memecoin.signedBpsPct($0))" } ?? Trading.dash,
                   detail: [Trading.asOfText(s.detected_at, now: now), showWallet ? "wallet \(Memecoin.shortMint(s.wallet))" : "", view.reason,
                            "leader \(Memecoin.usd(s.leader_price_usd))", s.our_price_usd.map { "ours \(Memecoin.usd($0))" } ?? "",
                            "strategy version \(s.strategy_version)"]
                       .filter { !$0.isEmpty }.joined(separator: " · "))
}

/// Paper copy trading: the wallets Core follows, tries out or dropped, with Core's own
/// thresholds next to their numbers, and the newest copy signals. Read-only.
private struct MemeCopyWalletsPage: View {
    @ObservedObject var model: JarvisAppModel
    @State private var wallets: Availability<MemeCopyWallets> = .loading
    @State private var signals: Availability<MemeCopySignals> = .loading
    @State private var walletsQuiet: Availability<MemeCopyWallets>?
    @State private var signalsQuiet: Availability<MemeCopySignals>?
    @State private var open: String?
    @State private var now = Date()
    @State private var loads = 0

    var body: some View {
        PageScaffold(title: "Copy wallets", subtitle: "Memecoin paper copy trading · no wallet, no orders") {
            Badge(text: "Paper", dot: false)
            if let list = wallets.value { follower(list) }
            MemeSection(title: "Wallets · dropped last", source: wallets, what: "copy wallets", retry: load) { list in
                if let walletsQuiet { tradingNote(staleText(walletsQuiet)) }
                if list.wallets.isEmpty {
                    tradingNote(Memecoin.copyEmptyText)
                } else {
                    MemeList(count: list.wallets.count) { index in walletRow(list.wallets[index], list.thresholds) }
                    tradingNote("Copy net, drawdown and losing streak are our simulated paper copies of the wallet, never added to net worth. Hold is the wallet's own median hold.")
                }
            }
            MemeSection(title: "Recent copy signals · newest 50", source: signals, what: "copy signals", retry: load) { list in
                if let signalsQuiet { tradingNote(staleText(signalsQuiet)) }
                if list.signals.isEmpty {
                    tradingNote("No copy signals yet.")
                } else {
                    MemeList(count: list.signals.count) { index in copySignalRow(list.signals[index], showWallet: true, now: now) }
                }
            }
        }
        .navigationDestination(item: $open) { address in MemeCopyWalletPage(model: model, address: address) }
        .refreshable { await load() }
        .task { await load() }
        // Core's copy_wallet_changed hint and every realtime (re)connect reload the lists.
        .onChange(of: model.copyWalletHints) { _, _ in Task { await load() } }
    }

    private func follower(_ list: MemeCopyWallets) -> some View {
        card {
            TitleBadgeRow(title: list.enabled ? "Copy follower" : Memecoin.copyOffTitle,
                          badge: Badge(text: list.enabled ? "On · paper" : "Off", style: list.enabled ? .accent : .neutral))
            if !list.enabled { tradingNote(Memecoin.copyOffText) }
            if let budget = list.budget { tradingNote(Memecoin.copyBudgetText(budget)) }
            if let rule = Memecoin.copyProbationText(list.thresholds) { tradingNote(rule) }
            if list.insider_gate_evaluated != true { tradingNote(Memecoin.copyInsiderText) }
        }
    }

    private func walletRow(_ w: MemeCopyWallet, _ thresholds: MemeCopyThresholds?) -> some View {
        let status = Memecoin.copyWalletStatus(w)
        let hold = Memecoin.copyWalletHold(w)
        return VStack(alignment: .leading, spacing: JV.Space.xs) {
            Button { open = w.address } label: {
                VStack(alignment: .leading, spacing: 4) {
                    HStack(alignment: .firstTextBaseline, spacing: JV.Space.xs) {
                        Text(verbatim: Memecoin.shortMint(w.address)).font(JV.mono(14, .medium)).foregroundStyle(JV.textPrimary)
                        Spacer(minLength: 4)
                        Text(verbatim: "net \(w.net_pnl_usd.map { Memecoin.usd($0, sign: true) } ?? Trading.dash)")
                            .font(JV.number(14, .medium)).foregroundStyle(signColor(w.net_pnl_usd))
                    }
                    HStack(spacing: JV.Space.xs) {
                        Badge(text: status.label, style: status.style)
                        if let hold { Badge(text: hold.label, style: hold.style) }
                    }
                    Text(verbatim: Memecoin.copyFiguresText(Memecoin.copyFigures(w, thresholds))
                         + " · \(Memecoin.copyChangedBy(w.changed_by)) · \(Trading.asOfText(w.changed_at, now: now))")
                        .font(JV.font(12, relativeTo: .caption)).foregroundStyle(JV.textSecondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
                .accessibilityElement(children: .combine)
                .accessibilityHint(Text("Opens the wallet's numbers and signals"))
            }
            .buttonStyle(.plain)
            CopyAddressButton(address: w.address)
        }
        .padding(.horizontal, JV.Space.md)
        .padding(.vertical, 10)
    }

    private func load() async {
        loads += 1
        let mine = loads
        now = Date()
        async let list = model.coreRead(Memecoin.copyWalletsPath, as: MemeCopyWallets.self)
        async let log = model.coreRead(Memecoin.copySignalsPath, as: MemeCopySignals.self)
        let (a, b) = (await list.checked(Memecoin.valid), await log.checked(Memecoin.valid))
        guard !Task.isCancelled, mine == loads else { return }
        let one = Memecoin.settle(wallets, a, background: false)
        wallets = one.state
        walletsQuiet = one.quiet
        let two = Memecoin.settle(signals, b, background: false)
        signals = two.state
        signalsQuiet = two.quiet
    }
}

/// One copy wallet: its numbers next to Core's thresholds, where it stands, and its newest
/// copy signals. Read-only.
private struct MemeCopyWalletPage: View {
    @ObservedObject var model: JarvisAppModel
    let address: String
    @State private var detail: Availability<MemeCopyWalletDetail> = .loading
    @State private var quiet: Availability<MemeCopyWalletDetail>?
    /// The list read, for Core's thresholds and whether copy is on.
    @State private var list: Availability<MemeCopyWallets> = .loading
    @State private var now = Date()
    @State private var loads = 0
    @State private var confirmingDisable = false
    @State private var confirmingEnable = false
    @State private var sending = false
    @State private var outcome: Memecoin.Outcome?

    /// What each figure measures, shown under it.
    private static let notes = [
        "Shadow signals": "since its probation began", "Round trips": "the wallet's own", "Median hold": "the wallet's own",
        "Median lateness": "our price against the wallet's", "Copy net": "paper, our copies", "Max drawdown": "paper, our copies",
        "Losing streak": "paper, our copies",
    ]

    var body: some View {
        let w = detail.value?.wallet
        PageScaffold(title: Memecoin.shortMint(address), subtitle: "Copy wallet · paper simulation") {
            HStack(spacing: JV.Space.xs) {
                if let w {
                    let status = Memecoin.copyWalletStatus(w)
                    Badge(text: status.label, style: status.style)
                    if let hold = Memecoin.copyWalletHold(w) { Badge(text: hold.label, style: hold.style) }
                }
                Badge(text: "Paper", dot: false)
            }
            CopyAddressButton(address: address)
            if let l = list.value, !l.enabled { JobNotice(text: "\(Memecoin.copyOffTitle). \(Memecoin.copyOffText)") }
            if let w, w.disabled_by_owner, list.value?.enabled == false { tradingNote(Memecoin.copyOffEnableText) }
            if let outcome { JobNotice(text: outcome.message, style: outcome.ok ? .accent : .negative) }
            switch detail {
            case .loading:
                LoadingState(label: "Loading the copy wallet", rows: 2)
            case .unsupported:
                UnavailableState(title: "Could not load this copy wallet", kind: .error, detail: Memecoin.copyNoWalletText,
                                 symbol: "bitcoinsign.circle", action: UnavailableState.Action(label: "Try again", run: load))
            case let .error(reason):
                UnavailableState(title: "Could not load this copy wallet", kind: .error, detail: Memecoin.failureText(reason),
                                 symbol: "bitcoinsign.circle", action: UnavailableState.Action(label: "Try again", run: load))
            case let .ok(value):
                content(value)
            }
        }
        .toolbar {
            // Disabling is never refused, also not while copy is off; enabling needs copy on.
            if w?.disabled_by_owner == false {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Disable") { outcome = nil; confirmingDisable = true }.disabled(sending)
                }
            }
            if w?.disabled_by_owner == true && list.value?.enabled == true {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Enable…") { outcome = nil; confirmingEnable = true }.disabled(sending)
                }
            }
        }
        .confirmationDialog("Stop copying \(Memecoin.shortMint(address))?", isPresented: $confirmingDisable, titleVisibility: .visible) {
            Button("Disable now", role: .destructive) { Task { await disable() } }
            Button("Keep copying", role: .cancel) {}
        } message: {
            Text(verbatim: Memecoin.copyDisableText)
        }
        .confirmationDialog("Enable copying \(Memecoin.shortMint(address))?", isPresented: $confirmingEnable, titleVisibility: .visible) {
            Button("Enable with Face ID or Touch ID") { Task { await enable() } }
            Button("Keep disabled", role: .cancel) {}
        } message: {
            Text(verbatim: (w.map(Memecoin.copyEnableNotes) ?? []).joined(separator: " ")
                 + " Face ID or Touch ID signs the enable on this iPhone; the prompt names the wallet.")
        }
        .refreshable { await load() }
        .task { await load() }
        .onChange(of: model.copyWalletHints) { _, _ in Task { await load() } }
        .onChange(of: outcome) { _, outcome in
            if let outcome { AccessibilityNotification.Announcement(outcome.message).post() }
        }
    }

    private func disable() async {
        guard !sending, detail.value?.wallet.disabled_by_owner == false else { return }
        sending = true
        let result: Result<MemeAnswer, Error>
        do { result = .success(try await model.disableMemeCopyWallet(address)) } catch { result = .failure(error) }
        outcome = Memecoin.copyDisableOutcome(address, result)
        sending = false
        await load()
    }

    private func enable() async {
        guard !sending, detail.value?.wallet.disabled_by_owner == true else { return }
        sending = true
        let result: Result<Void, Error>
        do {
            try await model.enableMemeCopyWallet(address)
            result = .success(())
        } catch {
            result = .failure(error)
        }
        outcome = Memecoin.copyEnableOutcome(result)
        sending = false
        await load()
    }

    @ViewBuilder private func content(_ d: MemeCopyWalletDetail) -> some View {
        let w = d.wallet
        if let quiet { tradingNote(staleText(quiet)) }
        if w.disabled_by_owner {
            JobNotice(text: w.changed_by == "claude"
                      ? "Claude's daily review paused this wallet: none of its swaps are copied. Only you can enable it again."
                      : "You disabled this wallet: none of its swaps are copied. It stays disabled until you enable it again.",
                      style: .negative)
        }
        KpiGrid(kpis: Memecoin.copyFigures(w, list.value?.thresholds).map { f in
            Kpi(label: f.label, value: f.value, color: f.sign == nil ? JV.textPrimary : signColor(w.net_pnl_usd),
                detail: [Self.notes[f.label], f.limit].compactMap { $0 }.joined(separator: " · "))
        })
        card {
            ForEach(Array(facts(w).enumerated()), id: \.offset) { _, fact in
                HStack(alignment: .firstTextBaseline, spacing: JV.Space.sm) {
                    Text(verbatim: fact.0).font(JV.font(13)).foregroundStyle(JV.textSecondary)
                    Spacer(minLength: 4)
                    Text(verbatim: fact.1).font(JV.mono(13)).foregroundStyle(JV.textPrimary).multilineTextAlignment(.trailing)
                }
                .accessibilityElement(children: .combine)
            }
        }
        ListSection(title: "Recent copy signals · newest 20") {
            if d.signals.isEmpty {
                tradingNote("No copy signals for this wallet in the last 90 days.")
            } else {
                MemeList(count: d.signals.count) { index in copySignalRow(d.signals[index], showWallet: false, now: now) }
            }
        }
    }

    private func facts(_ w: MemeCopyWallet) -> [(String, String)] {
        var rows = [("Status", Memecoin.copyWalletStatus(w).label)]
        if let reason = w.drop_reason { rows.append(("Dropped because", Memecoin.reasonLabel(Memecoin.copyDropReasons, reason))) }
        rows += [
            ("Source", Memecoin.reasonLabel(Memecoin.copyWalletSources, w.source)),
            ("Score", Trading.formatDecimal(w.score, maxPlaces: 2)),
            ("Median return (wallet)", Memecoin.signedBpsPct(w.median_return_bps)),
            ("Profit factor", Trading.formatDecimal(w.profit_factor, places: 2)),
            ("Active days", Trading.formatDecimal(String(w.active_days))),
            ("Tokens traded", Trading.formatDecimal(String(w.mints))),
            ("Last trade", w.last_trade_at.map { Trading.asOfText($0, now: now) } ?? Trading.dash),
            ("Scored", w.scored_at.map { Trading.asOfText($0, now: now) } ?? Trading.dash),
            ("Last change", "\(Memecoin.copyChangedBy(w.changed_by)) · \(Trading.asOfText(w.changed_at, now: now))"),
        ]
        return rows
    }

    private func load() async {
        guard let path = Memecoin.copyWalletPath(address) else { detail = .unsupported; return }
        loads += 1
        let mine = loads
        now = Date()
        async let one = model.coreRead(path, as: MemeCopyWalletDetail.self)
        async let all = model.coreRead(Memecoin.copyWalletsPath, as: MemeCopyWallets.self)
        let a = await one.checked { Memecoin.valid($0, address: address) }
        let b = await all.checked(Memecoin.valid)
        guard !Task.isCancelled, mine == loads else { return }
        if case .unsupported = a {
            // Gone from Core (a discovered wallet is removed after failing its gates).
            detail = a
            quiet = nil
        } else {
            let out = Memecoin.settle(detail, a, background: false)
            detail = out.state
            quiet = out.quiet
        }
        if b.value != nil || list.value == nil { list = b }
    }
}
