import Foundation

// Memecoin PAPER trader (/v1/trading/meme/*), as in desktop memecoin.ts and
// memeStrategies.ts: the reads, their checks, the status wording and the outcomes of the
// two tightening actions (pause entries, disable a strategy), and the copy wallets (read
// only, apart from disabling a wallet and enabling it again with this device's signature).
// It is a simulation: no wallet and no execution path. Resuming needs the Home Node and
// enabling a strategy a signature on a Mac, so this app has neither. Required fields are
// checked strictly and anything that is not "paper" fails closed.

struct MemeOverview: Decodable {
    struct Agent: Decodable {
        let calling: Bool
        let calls_last_hour: Int
        let calls_last_day: Int
        let max_calls_per_hour: Int
        let max_calls_per_day: Int
        let last_call_at: String?
        /// Three invalid replies in a row pause decisions.
        let paused_until: String?
        /// A plan limit backs every call off.
        let backoff_until: String?
    }

    struct Position: Decodable {
        let mint: String
        let strategy_version: Int
        let tokens: String
        let cost_usd: String
        /// Executable value along the pool curve; nil without a fresh mark.
        let value_usd: String?
        let opened_at: String
        let exit_failures: Int
        /// Exits stopped after repeated failures; the position keeps its slot.
        let stuck: Bool
    }

    struct Gate: Decodable {
        let closed_trades: Int
        let min_closed_trades: Int
        let duration_days: Int
        let min_duration_days: Int
        let trading_days: Int
        let min_trading_days: Int
        let net_result_usd: String
        let net_expectancy_usd: String
        let enough_trades: Bool
        let enough_time: Bool
        let enough_days: Bool
        let positive_expectancy: Bool
        let passed: Bool
    }

    struct Goal: Decodable {
        let multiple_target: String
        let multiple: String?
        let fraction_to_goal: String?
        let remaining_usd: String?
        let reached: Bool?
    }

    struct Pnl: Decodable {
        let realised_usd: String
        let unrealised_usd: String
        let failed_tx_fees_usd: String
        let ai_cost_usd: String
        let net_usd: String
    }

    /// The trader's report; Core sends its fields together once a tick produced one.
    struct Report: Decodable {
        let strategy_version: Int
        let as_of: String
        let stake_usd: String
        let equity_usd: String
        let pnl: Pnl
        let open_positions: [Position]
        let gate: Gate
        let goal: Goal
    }

    let mode: String
    let enabled: Bool
    let running: Bool
    var paused: Bool
    let paused_at: String?
    /// A fixed reason from Core, never error detail.
    let last_error: String?
    /// Nil: Claude does not decide.
    let agent: Agent?
    let report: Report?

    private enum Keys: String, CodingKey { case mode, enabled, running, paused, paused_at, last_error, agent, as_of, strategy_version }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: Keys.self)
        mode = try container.decode(String.self, forKey: .mode)
        enabled = try container.decode(Bool.self, forKey: .enabled)
        running = try container.decode(Bool.self, forKey: .running)
        paused = try container.decode(Bool.self, forKey: .paused)
        paused_at = try container.decodeIfPresent(String.self, forKey: .paused_at)
        last_error = try container.decodeIfPresent(String.self, forKey: .last_error)
        agent = try container.decodeIfPresent(Agent.self, forKey: .agent)
        report = container.contains(.as_of) || container.contains(.strategy_version) ? try Report(from: decoder) : nil
    }

    var stuck: Int { report?.open_positions.filter(\.stuck).count ?? 0 }
}

struct MemeCandidate: Decodable {
    enum Verdict: String, Decodable { case accept, reject }

    let mint: String
    let observed_at: String
    let strategy_version: Int
    let verdict: Verdict
    let reason: String?
    let price_usd: String?
    let liquidity_usd: String?
}

struct MemeCandidates: Decodable {
    var candidates: [MemeCandidate]
    /// Core's cursor for older rows. Nil when Core sent none (older Core, last page) or one
    /// that is not a valid cursor: both mean "no more pages".
    var next_before: String?

    private enum Keys: String, CodingKey { case candidates, next_before }

    init(candidates: [MemeCandidate], next_before: String? = nil) {
        self.candidates = candidates
        self.next_before = next_before
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: Keys.self)
        candidates = try container.decode([MemeCandidate].self, forKey: .candidates)
        next_before = (try? container.decodeIfPresent(String.self, forKey: .next_before)).flatMap { Memecoin.isCursor($0) ? $0 : nil }
    }
}

struct MemeTrade: Decodable {
    let mint: String
    let strategy_version: Int
    let tokens: String
    let cost_usd: String
    let opened_at: String
    let closed_at: String
    let usd_out: String
    let exit_fees_usd: String
    let net_pnl_usd: String
    let exit_reason: String
}

struct MemeTrades: Decodable { let trades: [MemeTrade] }

struct MemeStrategy: Decodable, Identifiable {
    /// Core's family code; a family this app predates reads as its code.
    struct Family: Decodable {
        let rawValue: String
        init(from decoder: Decoder) throws { rawValue = try decoder.singleValueContainer().decode(String.self) }
        var label: String {
            switch rawValue {
            case "a": "A · survivor momentum"
            case "b": "B · base reclaim"
            case "c": "C · established trend"
            case "copy": "Copy wallets"
            case "trend": "Trend"
            default: rawValue
            }
        }
    }

    struct Performance: Decodable {
        let trades: Int
        let net_usd: String
        let costs_usd: String
        let expectancy_usd: String
        let win_rate_bps: Int
        let max_drawdown_usd: String
        let profit_factor: String?
    }

    let id: String
    let family: Family?
    let active_version: Int
    let enabled: Bool
    /// Only a device signature enables it again.
    let disabled_by_owner: Bool
    let changed_at: String
    let changed_by: String
    let performance: Performance
}

struct MemeStrategies: Decodable { let strategies: [MemeStrategy] }

/// Any JSON value, for parameters shown as compact JSON text.
indirect enum JSONValue: Decodable, Equatable {
    case null, bool(Bool), number(Double), string(String), array([JSONValue]), object([String: JSONValue])

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() { self = .null }
        else if let value = try? container.decode(Bool.self) { self = .bool(value) }
        else if let value = try? container.decode(Double.self) { self = .number(value) }
        else if let value = try? container.decode(String.self) { self = .string(value) }
        else if let value = try? container.decode([JSONValue].self) { self = .array(value) }
        else { self = .object(try container.decode([String: JSONValue].self)) }
    }

    private static let encoder: JSONEncoder = {
        let encoder = JSONEncoder()
        encoder.outputFormatting = .withoutEscapingSlashes
        return encoder
    }()

    /// Compact JSON, keys sorted.
    var text: String {
        switch self {
        case .null: return "null"
        case let .bool(value): return value ? "true" : "false"
        case let .number(value):
            return value == value.rounded() && abs(value) < 1e15 ? String(Int64(value)) : String(value)
        case let .string(value):
            return (try? Self.encoder.encode(value)).map { String(decoding: $0, as: UTF8.self) } ?? "\"\""
        case let .array(values): return "[" + values.map(\.text).joined(separator: ",") + "]"
        case let .object(values):
            return "{" + values.keys.sorted().map { key in JSONValue.string(key).text + ":" + (values[key]?.text ?? "null") }.joined(separator: ",") + "}"
        }
    }
}

struct MemeStrategyDetail: Decodable {
    struct DiffRow: Decodable {
        let field: String
        /// Nil when the field is absent on that side.
        let from: JSONValue?
        let to: JSONValue?

        private enum Keys: String, CodingKey { case field, from, to }

        init(from decoder: Decoder) throws {
            let container = try decoder.container(keyedBy: Keys.self)
            field = try container.decode(String.self, forKey: .field)
            from = container.contains(.from) ? try container.decode(JSONValue.self, forKey: .from) : nil
            to = container.contains(.to) ? try container.decode(JSONValue.self, forKey: .to) : nil
        }
    }

    struct Backtest: Decodable {
        enum Status: String, Decodable { case ok, unbacktested, failed }
        let status: Status
        let mints: Int
        let points: Int
        let trades: Int?
        let net_usd: String?
        let expectancy_usd: String?
        let win_rate_bps: Int?
        let max_drawdown_usd: String?
        let profit_factor: String?
    }

    struct Version: Decodable {
        enum Author: String, Decodable { case seed, claude }
        let version: Int
        let parent_version: Int?
        let author: Author
        let created_at: String
        let config: [String: JSONValue]?
        /// Core's per-field diff to the parent; nil without a parent.
        let diff: [DiffRow]?
        /// Written by Claude; display only, through `Memecoin.plain`.
        let rationale: String?
        let backtest: Backtest?

        /// Parameter fields as compact JSON text, without the identity fields.
        var parameters: [(field: String, value: String)] {
            (config ?? [:]).keys.sorted().filter { !["id", "version", "parent", "family"].contains($0) }
                .map { ($0, config?[$0]?.text ?? "null") }
        }
    }

    struct Gate: Decodable {
        let at: String
        let closed_trades: Int
        let min_closed_trades: Int
        let duration_days: Int
        let min_duration_days: Int
        let trading_days: Int
        let min_trading_days: Int
        let net_result_usd: String
        let net_expectancy_usd: String
    }

    let strategy: MemeStrategy
    let active_config_sha256: String?
    let versions: [Version]
    let gate: Gate?

    private enum Keys: String, CodingKey { case active_config_sha256, versions, gate }

    init(from decoder: Decoder) throws {
        strategy = try MemeStrategy(from: decoder)
        let container = try decoder.container(keyedBy: Keys.self)
        active_config_sha256 = try container.decodeIfPresent(String.self, forKey: .active_config_sha256)
        versions = try container.decode([Version].self, forKey: .versions)
        gate = try container.decodeIfPresent(Gate.self, forKey: .gate)
    }
}

struct MemeDecision: Decodable {
    let at: String
    let call_id: String
    let kind: String
    let strategy_version: Int?
    let mint: String?
    let size_bps: Int?
    let reason_code: String?
    /// Written by Claude; display only, through `Memecoin.plain`.
    let rationale: String?
    let model: String?
}

struct MemeDecisions: Decodable { let decisions: [MemeDecision] }

/// Core's answer to the pause and the disables and enables: only an exact confirmation counts.
struct MemeAnswer: Decodable {
    let paused: Bool?
    let strategy_id: String?
    let enabled: Bool?
    /// A copy wallet's disable or enable.
    let address: String?
    let disabled_by_owner: Bool?

    private enum Keys: String, CodingKey { case paused, strategy_id, enabled, address, disabled_by_owner }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: Keys.self)
        paused = try? container.decodeIfPresent(Bool.self, forKey: .paused)
        strategy_id = try? container.decodeIfPresent(String.self, forKey: .strategy_id)
        enabled = try? container.decodeIfPresent(Bool.self, forKey: .enabled)
        address = try? container.decodeIfPresent(String.self, forKey: .address)
        disabled_by_owner = try? container.decodeIfPresent(Bool.self, forKey: .disabled_by_owner)
    }
}

/// Core's single-use challenge for enabling a copy wallet the owner disabled.
struct MemeCopyEnableChallenge: Decodable {
    let address: String
    let nonce: String
    let message: String
}

/// One copy wallet from GET /v1/trading/meme/copy/wallets. Codes Core may add later stay
/// readable (shown as "Other (code)"); a value of the wrong type fails the whole read.
struct MemeCopyWallet: Decodable {
    let address: String
    let source: String
    let status: String
    /// Set by the owner or by Claude's review (`changed_by` "claude"); only the owner clears it.
    let disabled_by_owner: Bool
    let drop_reason: String?
    let score: String?
    let round_trips: Int
    let mints: Int
    let active_days: Int
    /// The leader's own round trips.
    let median_hold_secs: Int?
    let median_return_bps: Int?
    /// Our paper copies of it.
    let median_lateness_bps: Int?
    let shadow_signals: Int
    let net_pnl_usd: String?
    let max_drawdown_usd: String?
    let profit_factor: String?
    let losing_streak: Int
    let last_trade_at: String?
    let scored_at: String?
    let changed_at: String
    let changed_by: String
}

/// The thresholds Core applies, so this app hard-codes none of them. Each may be absent.
struct MemeCopyThresholds: Decodable {
    struct Probation: Decodable {
        let min_shadow_signals: Int?
        let median_return_above_bps: Int?
        let max_median_lateness_bps: Int?
    }

    struct Drop: Decodable {
        /// Nil while copy is off.
        let drawdown_usd: String?
        let losing_streak: Int?
    }

    let min_leader_hold_secs: Int?
    let probation: Probation?
    let drop: Drop?
}

struct MemeCopyWallets: Decodable {
    struct Budget: Decodable { let used: Int; let limit: Int; let throttled: Bool }

    /// The paper profile has a `copy` section and the follower runs.
    let enabled: Bool
    let insider_gate_evaluated: Bool?
    let budget: Budget?
    let thresholds: MemeCopyThresholds?
    let wallets: [MemeCopyWallet]
}

struct MemeCopySignal: Decodable {
    let id: String
    let wallet: String
    let mint: String
    let side: String
    let leader_at: String
    let detected_at: String
    let fill_at: String?
    let leader_price_usd: String
    let our_price_usd: String?
    let lateness_bps: Int?
    let outcome: String
    let skip_reason: String?
    let trip_id: String?
    let strategy_version: Int
}

struct MemeCopySignals: Decodable { let signals: [MemeCopySignal] }

/// One copy wallet with its newest signals.
struct MemeCopyWalletDetail: Decodable {
    let wallet: MemeCopyWallet
    let signals: [MemeCopySignal]

    private enum Keys: String, CodingKey { case signals }

    init(from decoder: Decoder) throws {
        wallet = try MemeCopyWallet(from: decoder)
        signals = try decoder.container(keyedBy: Keys.self).decode([MemeCopySignal].self, forKey: .signals)
    }
}

enum Memecoin {
    /// Rows asked for Claude's decisions; Core allows 1..100. The charted lists use `chartLimit`.
    static let listLimit = 50
    static let overviewPath = "/v1/trading/meme/overview"
    static let candidatesPath = "/v1/trading/meme/candidates?limit=\(chartLimit)"
    /// The next older page; nil for anything that is not a cursor Core could have sent.
    static func olderCandidatesPath(before: String) -> String? {
        guard isCursor(before),
              let cursor = before.addingPercentEncoding(withAllowedCharacters: CharacterSet(charactersIn: alphanumerics + "-._~"))
        else { return nil }
        return "\(candidatesPath)&before=\(cursor)"
    }
    static let tradesPath = "/v1/trading/meme/trades?limit=\(chartLimit)"
    static let strategiesPath = "/v1/trading/meme/strategies"
    static let decisionsPath = "/v1/trading/meme/decisions?limit=\(listLimit)"

    static func strategyPath(_ id: String) -> String? { isStrategyId(id) ? "\(strategiesPath)/\(id)" : nil }

    // MARK: Response checks: anything unexpected reads as failed (fail closed).

    private static func text(_ value: String?, _ max: Int = 200) -> Bool { (value?.count ?? 0) <= max }
    private static func time(_ value: String) -> Bool { value.count <= 64 && parseCoreDate(value) != nil }
    private static func optTime(_ value: String?) -> Bool { value.map(time) ?? true }
    private static func dec(_ value: String) -> Bool { value.count <= 64 && Trading.parse(value) != nil }
    private static func optDec(_ value: String?) -> Bool { value.map(dec) ?? true }
    private static func counts(_ values: Int...) -> Bool { values.allSatisfy { $0 >= 0 } }
    private static func validVersion(_ value: Int) -> Bool { (1...0xFFFF_FFFF).contains(value) }

    static func isMint(_ value: String) -> Bool {
        (1...64).contains(value.count) && value.unicodeScalars.allSatisfy {
            "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz".unicodeScalars.contains($0)
        }
    }

    /// Core's strategy id rule; checked before an id reaches a path.
    static func isStrategyId(_ value: String) -> Bool {
        (1...32).contains(value.utf8.count) && value.utf8.allSatisfy { (97...122).contains($0) || (48...57).contains($0) || $0 == 45 }
    }

    private static func isCode(_ value: String, _ max: Int = 32) -> Bool {
        guard let first = value.utf8.first, (97...122).contains(first), value.utf8.count <= max else { return false }
        return value.utf8.allSatisfy { (97...122).contains($0) || (48...57).contains($0) || $0 == 95 }
    }

    private static func matches(_ value: String, _ allowed: String, max: Int) -> Bool {
        (1...max).contains(value.utf8.count) && value.unicodeScalars.allSatisfy { allowed.unicodeScalars.contains($0) }
    }

    private static let alphanumerics = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"

    /// Core's opaque paging cursor: URL-safe ASCII, at most 128 bytes.
    static func isCursor(_ value: String) -> Bool { matches(value, alphanumerics + "._~:-", max: 128) }

    // MARK: Candidate paging and auto-refresh (desktop memecoin.ts)

    /// Rows of candidate decisions kept on screen across "Load older" pages.
    static let candidateCap = 500
    static let capText = "Showing the newest 500 decisions."

    static func capped(_ list: MemeCandidates) -> Bool { list.candidates.count >= candidateCap }

    private static func candidateKey(_ c: MemeCandidate) -> String { "\(c.mint)|\(c.observed_at)|\(c.strategy_version)" }

    /// Stable row ids (mint|observed_at|strategy_version). A repeat inside one page from
    /// Core gets a "#n" suffix, so the ids stay unique.
    static func candidateIds(_ rows: [MemeCandidate]) -> [String] {
        var seen: [String: Int] = [:]
        return rows.map { c in
            let key = candidateKey(c)
            let n = seen[key, default: 0]
            seen[key] = n + 1
            return n == 0 ? key : "\(key)#\(n)"
        }
    }

    private static func fresh(_ rows: [MemeCandidate], over have: [MemeCandidate]) -> [MemeCandidate] {
        var seen = Set(have.map(candidateKey))
        return rows.filter { seen.insert(candidateKey($0)).inserted }
    }

    /// Append an older page: drop rows already shown, keep at most the cap and stop paging there.
    static func appendCandidates(_ have: MemeCandidates, _ page: MemeCandidates) -> MemeCandidates {
        let rows = Array((have.candidates + fresh(page.candidates, over: have.candidates)).prefix(candidateCap))
        return MemeCandidates(candidates: rows, next_before: rows.count >= candidateCap ? nil : page.next_before)
    }

    /// Merge a fresh first page into what is shown: new rows go on top, loaded older pages
    /// and their cursor stay. At the cap the oldest rows drop off and paging ends. A fresh
    /// page with no overlap and more pages behind it leaves a gap: start over from it.
    static func prependCandidates(_ have: MemeCandidates, _ page: MemeCandidates) -> MemeCandidates {
        let new = fresh(page.candidates, over: have.candidates)
        if have.candidates.isEmpty || (page.next_before != nil && new.count == page.candidates.count) { return page }
        let rows = Array((new + have.candidates).prefix(candidateCap))
        return MemeCandidates(candidates: rows, next_before: rows.count >= candidateCap ? nil : have.next_before)
    }

    /// Append an older page fetched from cursor `before`, only while that cursor is still the
    /// shown one (a refresh or reset may have moved on).
    static func appendOlder(_ have: Availability<MemeCandidates>, before: String, page: MemeCandidates) -> Availability<MemeCandidates> {
        guard case let .ok(list) = have, list.next_before == before else { return have }
        return .ok(appendCandidates(list, page))
    }

    /// Settle a finished read. A failure over shown data keeps it (returned as `quiet`, shown
    /// without an alert). A background success merges with `merge`; a manual one replaces.
    static func settle<Value>(_ have: Availability<Value>, _ next: Availability<Value>, background: Bool,
                              merge: ((Value, Value) -> Value)? = nil) -> (state: Availability<Value>, quiet: Availability<Value>?) {
        guard case let .ok(old) = have else { return (next, nil) }
        guard case let .ok(new) = next else { return (have, next) }
        return (.ok(background ? merge?(old, new) ?? new : new), nil)
    }

    /// The trader ticks every 60 s; the page follows while it is on screen, the app is in
    /// the foreground and unlocked.
    static let autoRefreshSeconds = 60
    static func autoRefreshes(active: Bool, lock: AppLockState) -> Bool { active && lock == .unlocked }

    /// The auto-refresh loop for one active stretch; it ends when `sleep` returns false
    /// (the task was cancelled). Becoming active again refreshes once first, the first
    /// activation does not because the page has just loaded. Sequential: never two at once.
    @MainActor
    static func autoRefresh(first: Bool, sleep: () async -> Bool, refresh: () async -> Void) async {
        if !first { await refresh() }
        while await sleep() { await refresh() }
    }

    /// "Updated 14:05", in local time.
    static func updatedText(_ date: Date, calendar: Calendar = .current) -> String {
        let parts = calendar.dateComponents([.hour, .minute], from: date)
        func pad(_ n: Int?) -> String { n.map { $0 < 10 ? "0\($0)" : "\($0)" } ?? "00" }
        return "Updated \(pad(parts.hour)):\(pad(parts.minute))"
    }

    static func valid(_ o: MemeOverview) -> Bool {
        guard o.mode == "paper", optTime(o.paused_at), text(o.last_error) else { return false }
        if let a = o.agent {
            guard counts(a.calls_last_hour, a.calls_last_day, a.max_calls_per_hour, a.max_calls_per_day),
                  optTime(a.last_call_at), optTime(a.paused_until), optTime(a.backoff_until) else { return false }
        }
        guard let r = o.report else { return true }
        let p = r.pnl, g = r.gate
        return r.strategy_version >= 0 && time(r.as_of) && dec(r.stake_usd) && dec(r.equity_usd)
            && [p.realised_usd, p.unrealised_usd, p.failed_tx_fees_usd, p.ai_cost_usd, p.net_usd].allSatisfy(dec)
            && r.open_positions.count <= 100 && r.open_positions.allSatisfy { position in
                isMint(position.mint) && counts(position.strategy_version, position.exit_failures) && dec(position.tokens)
                    && dec(position.cost_usd) && optDec(position.value_usd) && time(position.opened_at)
            }
            && counts(g.closed_trades, g.min_closed_trades, g.duration_days, g.min_duration_days, g.trading_days, g.min_trading_days)
            && dec(g.net_result_usd) && dec(g.net_expectancy_usd)
            && dec(r.goal.multiple_target) && optDec(r.goal.multiple) && optDec(r.goal.fraction_to_goal) && optDec(r.goal.remaining_usd)
    }

    static func valid(_ list: MemeCandidates) -> Bool {
        list.candidates.count <= 100 && list.candidates.allSatisfy { c in
            isMint(c.mint) && time(c.observed_at) && c.strategy_version >= 0 && optDec(c.price_usd) && optDec(c.liquidity_usd)
                && (c.verdict == .accept ? c.reason == nil : c.reason.map { $0.count <= 64 } ?? false)
        }
    }

    static func valid(_ list: MemeTrades) -> Bool {
        list.trades.count <= 100 && list.trades.allSatisfy { t in
            isMint(t.mint) && t.strategy_version >= 0 && time(t.opened_at) && time(t.closed_at)
                && [t.tokens, t.cost_usd, t.usd_out, t.exit_fees_usd, t.net_pnl_usd].allSatisfy(dec) && t.exit_reason.count <= 64
        }
    }

    static func valid(_ s: MemeStrategy) -> Bool {
        let p = s.performance
        return isStrategyId(s.id) && (s.family.map { isCode($0.rawValue) } ?? true) && validVersion(s.active_version)
            && time(s.changed_at) && text(s.changed_by, 64)
            && p.trades >= 0 && (0...10_000).contains(p.win_rate_bps)
            && [p.net_usd, p.costs_usd, p.expectancy_usd, p.max_drawdown_usd].allSatisfy(dec) && optDec(p.profit_factor)
    }

    static func valid(_ list: MemeStrategies) -> Bool { list.strategies.count <= 20 && list.strategies.allSatisfy(valid) }

    /// One strategy; also invalid when Core answers for another id.
    static func valid(_ d: MemeStrategyDetail, id: String) -> Bool {
        guard valid(d.strategy), d.strategy.id == id, d.versions.count <= 20 else { return false }
        if let hash = d.active_config_sha256, !(hash.count == 64 && hash.allSatisfy { $0.isHexDigit && !$0.isUppercase }) { return false }
        if let g = d.gate {
            guard time(g.at), counts(g.closed_trades, g.min_closed_trades, g.duration_days, g.min_duration_days, g.trading_days, g.min_trading_days),
                  dec(g.net_result_usd), dec(g.net_expectancy_usd) else { return false }
        }
        return d.versions.allSatisfy { v in
            validVersion(v.version) && (v.parent_version.map(validVersion) ?? true) && time(v.created_at)
                && (v.config.map { JSONValue.object($0).text.count <= 8192 } ?? true)
                && (v.diff.map { rows in
                    rows.count <= 64 && rows.allSatisfy { $0.field.count <= 64 && ($0.from?.text.count ?? 0) <= 2048 && ($0.to?.text.count ?? 0) <= 2048 }
                } ?? true)
                && (v.rationale?.unicodeScalars.count ?? 0) <= 600 && (v.backtest.map(valid) ?? true)
        }
    }

    private static func valid(_ b: MemeStrategyDetail.Backtest) -> Bool {
        guard counts(b.mints, b.points) else { return false }
        guard b.status == .ok else { return true }
        guard let trades = b.trades, let rate = b.win_rate_bps, let net = b.net_usd, let expectancy = b.expectancy_usd,
              let drawdown = b.max_drawdown_usd else { return false }
        return trades >= 0 && rate >= 0 && [net, expectancy, drawdown].allSatisfy(dec) && optDec(b.profit_factor)
    }

    static func valid(_ list: MemeDecisions) -> Bool {
        list.decisions.count <= 100 && list.decisions.allSatisfy { d in
            time(d.at) && matches(d.call_id, alphanumerics + "_-", max: 64) && isCode(d.kind)
                && (d.strategy_version.map(validVersion) ?? true) && (d.mint.map(isMint) ?? true)
                && (d.size_bps.map { (1...10_000).contains($0) } ?? true) && (d.reason_code.map { isCode($0) } ?? true)
                && (d.rationale?.unicodeScalars.count ?? 0) <= 300 && (d.model.map { matches($0, alphanumerics + "_.:-", max: 64) } ?? true)
        }
    }

    // MARK: Status

    struct Status: Equatable {
        enum Kind: Equatable { case disabled, stopped, paused, halted, starting, running }
        let kind: Kind
        let label: String
        let style: Badge.Style
        let detail: String
    }

    /// One honest headline for the trader, most restrictive first: off, not running,
    /// paused, last tick stopped, no report yet, running.
    static func status(_ o: MemeOverview) -> Status {
        if !o.enabled {
            return Status(kind: .disabled, label: "Off", style: .neutral,
                          detail: "Paper trading is off, which is the default. Only the owner can turn it on, in Core's configuration on the Home Node; this app cannot.")
        }
        if !o.running {
            return Status(kind: .stopped, label: "Not running", style: .negative,
                          detail: o.last_error.map { "\($0)." } ?? "Paper trading is turned on, but the trader is not running. The Core log says why.")
        }
        if o.paused {
            // A failing tick also stops exits, so do not claim they run.
            return Status(kind: .paused, label: "Paused", style: .negative, detail: o.last_error.map {
                "No new paper entries. The last tick also stopped: \($0). Open paper positions may not be valued or exited until it recovers; the Core log has the details."
            } ?? "No new paper entries. Open paper positions are still valued and exited.")
        }
        if let error = o.last_error {
            return Status(kind: .halted, label: "Tick stopped", style: .negative,
                          detail: "The last tick stopped: \(error). Core tries again every minute; the Core log has the details.")
        }
        if o.report == nil {
            return Status(kind: .starting, label: "Starting", style: .neutral,
                          detail: "The trader is running but has not reported yet. A tick runs every minute.")
        }
        return Status(kind: .running, label: "Running · paper", style: .accent,
                      detail: "Simulating on read-only market data. Exits and entries run every minute.")
    }

    struct AgentStatus: Equatable {
        enum Kind: Equatable { case off, stopped, paused, backoff, calling, active }
        let kind: Kind
        let label: String
        let style: Badge.Style
        let detail: String
        let until: String?
    }

    private static func later(_ time: String?, _ now: Date) -> Bool { time.flatMap(parseCoreDate).map { $0 > now } ?? false }

    /// Claude's state as the strategy agent, most restrictive first. Code exits run in every state.
    static func agentStatus(_ o: MemeOverview, now: Date) -> AgentStatus {
        guard let a = o.agent else {
            return AgentStatus(kind: .off, label: "Off", style: .neutral,
                               detail: "Claude does not decide. Each enabled strategy enters on its own signal. The paper profile's agent section on the Home Node turns Claude on.",
                               until: nil)
        }
        let exits = "Code exits (stop loss, trailing stop, take profit, liquidity drop, time stop) keep running."
        if !o.enabled || !o.running || o.paused {
            return AgentStatus(kind: .stopped, label: "Not deciding", style: .neutral,
                               detail: "The trader is \(o.paused ? "paused" : "not running"), so Claude makes no new calls. \(exits)", until: nil)
        }
        if later(a.paused_until, now) {
            return AgentStatus(kind: .paused, label: "Paused", style: .negative,
                               detail: "Three invalid replies in a row paused Claude's decisions. \(exits)", until: a.paused_until)
        }
        if later(a.backoff_until, now) {
            return AgentStatus(kind: .backoff, label: "Backing off", style: .negative, detail: "A plan limit was hit, so calls wait. \(exits)",
                               until: a.backoff_until)
        }
        let budget = "\(a.calls_last_hour) of \(a.max_calls_per_hour) calls this hour, \(a.calls_last_day) of \(a.max_calls_per_day) in the last day."
        if a.calling { return AgentStatus(kind: .calling, label: "Deciding now", style: .accent, detail: "A call is running. \(budget)", until: nil) }
        return AgentStatus(kind: .active, label: "Active", style: .accent,
                           detail: "Claude decides paper entries and early exits, at most every 15 minutes. \(budget)", until: nil)
    }

    /// How old the report is when that is past the stale limit; else nil.
    static func reportAge(_ o: MemeOverview, now: Date) -> TimeInterval? {
        guard let report = o.report else { return nil }
        let age = parseCoreDate(report.as_of).map { now.timeIntervalSince($0) } ?? .infinity
        return age > Trading.staleAfter ? age : nil
    }

    static let resumeText = "Resuming is configuration-only, on the Home Node: copy the paused-at time into JARVIS_MEMECOIN_PAPER_RESUME_PAUSED_AT in core.env and restart Core. This app cannot resume."
    static let noEdgeText = "Paper results are a filter, not proof. Even 100 closed trades cannot prove an edge: memecoin results hang on a few outliers, and paper fills are simulated."
    /// Enabling is signed with Touch ID on a Mac; this app cannot sign it.
    static let enableElsewhere = "Enable from your Mac"

    /// Why a read failed, in desktop's words.
    static func failureText(_ reason: LoadFailure?) -> String {
        switch reason {
        case nil: "This Core has no memecoin paper trader yet. Update Core on your Home Node."
        case .network?: "No answer from your Home Node. Check the connection."
        case .signin?: "Your session is not valid. Sign in again from Settings."
        case .unavailable?: "Core could not read the paper trader's data just now. Try again in a minute."
        default: "Core returned an answer this app does not understand, or an error. Try again later."
        }
    }

    // MARK: Pause and disable outcomes

    struct Outcome: Equatable {
        let ok: Bool
        let at: String
        let message: String
        /// 503: Core acted in memory but could not store it.
        var unsaved = false
    }

    private static let clock: DateFormatter = {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(identifier: "UTC")
        formatter.dateFormat = "HH:mm:ss 'UTC'"
        return formatter
    }()

    /// The pause's outcome for the owner. Every message says when, what Core answered and
    /// whether the pause is in effect, so it matches Core's audit log.
    static func pauseOutcome(_ result: Result<MemeAnswer, Error>, now: Date = Date()) -> Outcome {
        let at = clock.string(from: now)
        switch result {
        case let .success(answer):
            return answer.paused == true ? Outcome(ok: true, at: at, message: "Paused at \(at). New paper entries stopped; exits keep running.")
                : Outcome(ok: false, at: at, message: "Core answered at \(at), but did not confirm the pause. Reload the status to check it.")
        case let .failure(error):
            if let known = error as? JarvisAPIError, known == .invalidResponse || known == .responseTooLarge {
                return Outcome(ok: false, at: at, message: "Core answered at \(at), but did not confirm the pause. Reload the status to check it.")
            }
            if Jobs.isNetwork(error) {
                return Outcome(ok: false, at: at, message: "No answer from the Home Node at \(at). It is unknown whether the pause arrived; reload the status before trying again.")
            }
            switch Jobs.status(error) {
            case 401?:
                return Outcome(ok: false, at: at, message: "Pause refused at \(at) (HTTP 401): your session is not valid, so nothing changed. Sign in again from Settings, then pause again.")
            case 503?:
                return Outcome(ok: false, at: at, message: "Pause not saved at \(at) (HTTP 503): Core stopped new entries, but could not store the pause, so a restart would undo it. Pause again until it is confirmed.", unsaved: true)
            case let status? where [404, 405, 501].contains(status):
                return Outcome(ok: false, at: at, message: "Pause not available at \(at) (HTTP \(status)): this Core has no memecoin pause, so nothing changed.")
            case let status?:
                return Outcome(ok: false, at: at, message: "Pause failed at \(at) (HTTP \(status)). The pause is not confirmed; try again.")
            case nil:
                return Outcome(ok: false, at: at, message: "Pause not confirmed at \(at). Reload the status before trying again.")
            }
        }
    }

    /// The disable's outcome; every message says when and whether it holds.
    static func disableOutcome(_ id: String, _ result: Result<MemeAnswer, Error>, now: Date = Date()) -> Outcome {
        let at = clock.string(from: now)
        switch result {
        case let .success(answer):
            return answer.strategy_id == id && answer.enabled == false
                ? Outcome(ok: true, at: at, message: "Disabled at \(at). No new paper entries; open positions keep exiting.")
                : Outcome(ok: false, at: at, message: "Core answered at \(at), but did not confirm the disable. Reload to check it.")
        case let .failure(error):
            if let known = error as? JarvisAPIError, known == .invalidResponse || known == .responseTooLarge {
                return Outcome(ok: false, at: at, message: "Core answered at \(at), but did not confirm the disable. Reload to check it.")
            }
            if Jobs.isNetwork(error) {
                return Outcome(ok: false, at: at, message: "No answer from the Home Node at \(at). It is unknown whether the disable arrived; reload before trying again.")
            }
            switch Jobs.status(error) {
            case 401?:
                return Outcome(ok: false, at: at, message: "Disable refused at \(at) (HTTP 401): your session is not valid, so nothing changed. Sign in again from Settings.")
            case 503?:
                return Outcome(ok: false, at: at, message: "Disable not saved at \(at) (HTTP 503): Core stopped this strategy's entries, but a restart would undo it. Disable again until it is confirmed.", unsaved: true)
            case 404?:
                return Outcome(ok: false, at: at, message: "Core has no strategy \(id) (HTTP 404), so nothing changed.")
            case 429?:
                return Outcome(ok: false, at: at, message: "Too many strategy changes at \(at) (HTTP 429). Wait a minute, then try again.")
            case let status?:
                return Outcome(ok: false, at: at, message: "Disable failed at \(at) (HTTP \(status)). It is not confirmed; try again.")
            case nil:
                return Outcome(ok: false, at: at, message: "Disable not confirmed at \(at). Reload before trying again.")
            }
        }
    }

    // MARK: Pot card

    /// The trading desk's memecoin pot card (desktop memePotSummary). Paper money: shown on its
    /// own and never added to net worth. `state` is the trader's state as text ("Running",
    /// "Paused", "Off"; the card's badge already says paper) with its badge `style`. `figures` is
    /// nil when there is nothing to show (off, no report yet, or no answer); `quiet` then says
    /// why in one line.
    struct PotSummary: Equatable {
        struct Figures: Equatable {
            let equity: String
            /// "Stake $250.00".
            let stake: String
            /// "Net +$20.12": the sign is in the text; `netSign` only picks a colour.
            let net: String
            let netSign: Int
            /// "No open positions", "3 open positions · 1 stuck".
            let positions: String
            /// "Gate passed · 34 closed trades", "Gate: 12 of 30 closed trades".
            let gate: String
            /// "as of 10:42" when the report is older than the stale limit; else nil.
            let asOf: String?
        }

        let state: String
        let style: Badge.Style
        let quiet: String?
        let figures: Figures?
    }

    /// Summary for the pot card; `o` nil when the overview could not be read.
    static func potSummary(_ o: MemeOverview?, now: Date = Date()) -> PotSummary {
        guard let o else {
            return PotSummary(state: "Unavailable", style: .neutral, quiet: "Paper trader status unavailable right now.", figures: nil)
        }
        let current = status(o)
        let state = current.kind == .running ? "Running" : current.label
        guard o.enabled else { return PotSummary(state: state, style: current.style, quiet: "Paper trading is off.", figures: nil) }
        // Keep the state: "Not running" or "Tick stopped" must not read as "Starting".
        guard let r = o.report else {
            return PotSummary(state: state, style: current.style, quiet: "\(state) · no paper report yet.", figures: nil)
        }
        let open = r.open_positions.count
        let positions = (open == 0 ? "No open positions" : open == 1 ? "1 open position" : "\(open) open positions")
            + (o.stuck > 0 ? " · \(o.stuck) stuck" : "")
        let g = r.gate
        let gate: String = if g.passed {
            "Gate passed · \(g.closed_trades) closed trades"
        } else if g.closed_trades == 0 {
            "Gate: no closed trades yet, needs \(g.min_closed_trades)"
        } else if g.closed_trades < g.min_closed_trades {
            "Gate: \(g.closed_trades) of \(g.min_closed_trades) closed trades"
        } else {
            // Enough trades, but time, trading days or expectancy still short.
            "Gate not passed · \(g.closed_trades) of \(g.min_closed_trades) closed trades"
        }
        return PotSummary(state: state, style: current.style, quiet: nil, figures: PotSummary.Figures(
            equity: usd(r.equity_usd), stake: "Stake \(usd(r.stake_usd))", net: "Net \(usd(r.pnl.net_usd, sign: true))",
            netSign: Trading.sign(r.pnl.net_usd) ?? 0, positions: positions, gate: gate,
            asOf: reportAge(o, now: now) == nil ? nil : "as of \(Trading.asOfText(r.as_of, now: now))"
        ))
    }

    // MARK: Display

    /// "7xKX…gAsU": a mint is long and unreadable.
    static func shortMint(_ mint: String) -> String { mint.count > 12 ? "\(mint.prefix(4))…\(mint.suffix(4))" : mint }

    /// Dollars; amounts below a cent keep their digits so a fee never reads $0.00.
    static func usd(_ value: String?, sign: Bool = false) -> String {
        var fraction = value?.components(separatedBy: ".").dropFirst().first ?? ""
        while fraction.hasSuffix("0") { fraction.removeLast() }
        let tiny = Trading.chartNumber(value).map { $0 != 0 && abs($0) < 0.01 } ?? false
        return Trading.formatMoney(value, "USD", sign: sign, places: tiny ? min(8, max(2, fraction.count)) : 2)
    }

    /// Share of a minimum reached, 0..100, for a meter.
    static func progressPct(_ have: Int, _ need: Int) -> Double { need <= 0 ? 100 : min(100, max(0, Double(have) / Double(need) * 100)) }

    /// fraction_to_goal (0..1 as a decimal string) as 0..100; nil when unknown.
    static func goalPct(_ fraction: String?) -> Double? { Trading.chartNumber(fraction).map { min(100, max(0, $0 * 100)) } }

    /// Basis points as a percentage: 4250 -> "42.5%".
    static func bpsPct(_ bps: Int) -> String {
        var text = String(format: "%.2f", Double(bps) / 100)
        while text.hasSuffix("0") { text.removeLast() }
        if text.hasSuffix(".") { text.removeLast() }
        return "\(text)%"
    }

    /// Claude's text as it reads: control characters become spaces, format characters
    /// (bidi overrides, zero-width, tags) are dropped. Nil when nothing is left.
    static func plain(_ text: String?) -> String? {
        guard let text else { return nil }
        var out = String.UnicodeScalarView()
        for scalar in text.unicodeScalars {
            switch scalar.properties.generalCategory {
            case .control: out.append(" ")
            case .format: continue
            default: out.append(scalar.value == 0x2028 || scalar.value == 0x2029 ? " " : scalar)
            }
        }
        return out.isEmpty ? nil : String(out)
    }

    static let rejectReasons: [String: String] = [
        "data_unavailable": "Market data unavailable", "stale_snapshot": "Market data too old", "invalid_snapshot": "Market data inconsistent",
        "denied": "On the deny list", "mint_authority_active": "Mint authority still active",
        "freeze_authority_active": "Freeze authority still active", "unknown_extension": "Unknown token extension",
        "extension_not_allowed": "Token extension not allowed", "extension_authority_active": "Extension authority active",
        "lp_not_secured": "Liquidity not locked or burned", "lp_unlocks_too_soon": "Liquidity unlocks too soon",
        "liquidity_too_low": "Liquidity too low", "pool_too_young": "Pool too young",
        "holder_concentration_too_high": "Top holders own too much", "no_sell_route": "No route to sell",
        "sell_impact_too_high": "Selling moves the price too much", "creator_holds_too_much": "Creator holds too much",
        "bundled_launch": "Bundled launch", "creator_selling": "Creator selling",
    ]

    static let exitReasons: [String: String] = [
        "liquidity_drop": "Liquidity dropped", "stop_loss": "Stop loss", "take_profit": "Take profit", "time_stop": "Time stop",
        "trailing_stop": "Trailing stop", "agent_exit": "Exited by Claude", "leader_exit": "Copied wallet sold", "rug_exit": "Rug warning",
    ]

    /// Why a copy wallet's swap was not copied.
    static let copySkipReasons: [String: String] = [
        "price_ran": "Price moved up before our fill", "stale": "Signal too old", "leader_already_out": "Leader already sold",
        "small_leader": "Leader's trade too small", "queue_full": "Signal queue full", "filter": "Failed the token filters",
        "caps": "Risk limit reached", "paused": "Trading paused", "disabled": "Copying disabled",
    ]

    /// Why a copy wallet was dropped.
    static let copyDropReasons: [String: String] = [
        "drawdown": "Drawdown too deep", "losing_streak": "Losing streak", "rug_exposure": "Copies hit rug exits",
        "front_runs_copiers": "Front-runs copiers", "too_fast": "Holds too briefly to copy", "inactive": "Inactive",
        "clustered": "Trades in step with a better wallet", "claude_review": "Dropped after Claude review",
    ]

    static let copyWalletStatuses: [String: String] = [
        "candidate": "Candidate", "probation": "On probation", "followed": "Followed", "dropped": "Dropped",
    ]

    static let copyWalletSources: [String: String] = ["owner": "Added by you", "discovered": "Discovered"]

    /// A known code's label; an unknown one is shown as its code, marked as such.
    static func reasonLabel(_ labels: [String: String], _ code: String?) -> String {
        guard let code else { return Trading.dash }
        return labels[code] ?? "Other (\(code))"
    }

    private static let kinds: [String: String] = [
        "enter": "Enter", "exit": "Exit", "hold": "Hold", "skip": "Skipped", "propose": "Proposal",
        "worker_unavailable": "Worker busy", "invalid_output": "Invalid reply",
    ]

    private static let reasons: [String: String] = rejectReasons.merging([
        "accepted": "Accepted", "strategy_limit": "Strategy limit reached", "strategy_disabled": "Strategy disabled",
        "strategy_changed": "Strategy changed", "no_slot": "No free slot", "no_price": "No price", "apply_deadline": "Too late to apply",
        "book_unavailable": "Paper ledger unavailable", "plan_limit": "Plan limit", "malformed_reply": "Malformed reply",
        "out_of_bounds": "Outside the bounds", "loosening": "Would loosen the filters", "parent_mismatch": "Wrong parent version",
        "family_changed": "Family changed", "unchanged": "No change", "version_cap": "Daily version limit", "strategy_cap": "Strategy limit",
    ]) { $1 }

    /// A decision row for display. skip / call_started only marks that a call began, so it
    /// reads as "Claude called" and is de-emphasised. Unknown kinds and codes stay visible.
    static func decisionView(_ d: MemeDecision) -> (kind: String, reason: String, muted: Bool) {
        if d.kind == "skip" && d.reason_code == "call_started" { return ("Claude called", "", true) }
        return (kinds[d.kind] ?? "Other (\(d.kind))", d.reason_code.map { reasons[$0] ?? $0 } ?? "", false)
    }

    /// Which strategy a version belongs to, when it is a strategy's active one.
    static func versionOwner(_ strategies: [MemeStrategy], _ version: Int?) -> String? {
        version.flatMap { version in strategies.first { $0.active_version == version }?.id }
    }

    /// Strategy state, most restrictive first.
    static func state(_ s: MemeStrategy) -> (label: String, style: Badge.Style) {
        if s.enabled { return ("Enabled", .accent) }
        return s.disabled_by_owner ? ("Disabled by you", .negative) : ("Disabled", .neutral)
    }

    static func changedBy(_ by: String) -> String { by == "seed" ? "Seed" : by == "claude" ? "Claude" : "You" }

    // MARK: Charts (desktop memecoin.ts). Paper money only: never added to net worth.

    /// Rows the charts read (Core's maximum), so each chart covers a known window.
    static let chartLimit = 100
    static let equityNote = "Newest 100 closed trades · excludes AI and failed-transaction costs"

    /// One closed trade on the curve; `total` is the exact running net. The curve itself
    /// starts at 0, before the first trade.
    struct EquityPoint: Equatable { let at: String; let net: String; let total: String }

    private static func decimal(_ value: String) -> Decimal { Decimal(string: value, locale: Locale(identifier: "en_US_POSIX")) ?? 0 }

    /// Running sum of net_pnl_usd, oldest close first, summed exactly in `Decimal`. Trades
    /// that closed at the same time keep the order Core sent them in (newest first; the
    /// offset breaks the tie); Core breaks no such ties, so they may swap between reads,
    /// which never changes the final total.
    static func equitySeries(_ trades: [MemeTrade]) -> [EquityPoint] {
        let closed = { (t: MemeTrade) in parseCoreDate(t.closed_at)?.timeIntervalSince1970 ?? 0 }
        var sum = Decimal.zero
        return trades.enumerated()
            .sorted { closed($0.element) != closed($1.element) ? closed($0.element) < closed($1.element) : $0.offset < $1.offset }
            .map { _, t in
                sum += decimal(t.net_pnl_usd)
                return EquityPoint(at: t.closed_at, net: t.net_pnl_usd, total: "\(sum)")
            }
    }

    /// The largest fall from a running peak, exactly; the peak starts at 0.
    static func maxDrawdown(_ points: [EquityPoint]) -> String {
        var peak = Decimal.zero
        var worst = Decimal.zero
        for p in points {
            let v = decimal(p.total)
            peak = max(peak, v)
            worst = max(worst, peak - v)
        }
        return "\(worst)"
    }

    /// "12 closed trades: net +$4.20, max drawdown $3.10".
    static func equitySummary(_ points: [EquityPoint]) -> String {
        guard let last = points.last else { return "No closed paper trades yet." }
        return "\(points.count) closed \(points.count == 1 ? "trade" : "trades"): net \(usd(last.total, sign: true)), max drawdown \(usd(maxDrawdown(points)))"
    }

    /// Exit codes called out in text as well as colour.
    static let exitFlags = ["rug_exit": "Rug", "leader_exit": "Copy"]
    /// The rug filter's reject codes.
    static let rejectFlags = ["creator_holds_too_much": "Rug filter", "bundled_launch": "Rug filter", "creator_selling": "Rug filter"]

    struct ReasonCount: Equatable { let code: String; let label: String; let count: Int; let flag: String? }

    /// Codes counted, most frequent first, then by label; unknown codes keep their code.
    static func reasonCounts(_ codes: [String], _ labels: [String: String], flags: [String: String] = [:]) -> [ReasonCount] {
        var counts: [String: Int] = [:]
        for code in codes { counts[code, default: 0] += 1 }
        return counts.map { ReasonCount(code: $0.key, label: reasonLabel(labels, $0.key), count: $0.value, flag: flags[$0.key]) }
            .sorted { $0.count != $1.count ? $0.count > $1.count : $0.label < $1.label }
    }

    /// Net result per strategy for bars around zero: `share` is -1...1 of the largest |net|.
    struct StrategyBar { let strategy: MemeStrategy; let net: Double; let share: Double }

    /// Best first, ties by id.
    static func strategyBars(_ list: [MemeStrategy]) -> [StrategyBar] {
        let nets = list.map { ($0, Trading.chartNumber($0.performance.net_usd) ?? 0) }
        let top = nets.map { abs($0.1) }.max() ?? 0
        return nets.map { StrategyBar(strategy: $0.0, net: $0.1, share: top > 0 ? $0.1 / top : 0) }
            .sorted { $0.net != $1.net ? $0.net > $1.net : $0.strategy.id < $1.strategy.id }
    }
}

// MARK: - Copy wallets (desktop memeCopy.ts). Paper only: never added to net worth.

extension Memecoin {
    static let copyWalletsPath = "/v1/trading/meme/copy/wallets"
    static let copySignalsPath = "/v1/trading/meme/copy/signals?limit=\(listLimit)"

    /// Nil for anything that is not a wallet address, so nothing else reaches a path.
    static func copyWalletPath(_ address: String) -> String? { isWalletAddress(address) ? "\(copyWalletsPath)/\(address)" : nil }

    /// A Solana address as Core and client-core take it: base58, 32 to 44 characters.
    static func isWalletAddress(_ value: String) -> Bool { (32...44).contains(value.count) && isMint(value) }

    /// Core clamps basis points to its schema; this bound only keeps the arithmetic safe.
    private static func bounded(_ value: Int?) -> Bool { value.map { abs($0) <= 100_000_000 } ?? true }
    private static func optCode(_ value: String?) -> Bool { value.map { isCode($0) } ?? true }

    static func valid(_ w: MemeCopyWallet) -> Bool {
        isWalletAddress(w.address) && isCode(w.source) && isCode(w.status) && optCode(w.drop_reason) && optDec(w.score)
            && counts(w.round_trips, w.mints, w.active_days, w.shadow_signals, w.losing_streak)
            && bounded(w.median_hold_secs) && bounded(w.median_return_bps) && bounded(w.median_lateness_bps)
            && optDec(w.net_pnl_usd) && optDec(w.max_drawdown_usd) && optDec(w.profit_factor)
            && optTime(w.last_trade_at) && optTime(w.scored_at) && time(w.changed_at) && !w.changed_by.isEmpty && text(w.changed_by, 64)
    }

    static func valid(_ list: MemeCopyWallets) -> Bool {
        if let b = list.budget, !counts(b.used, b.limit) { return false }
        if let t = list.thresholds {
            guard counts(t.min_leader_hold_secs ?? 0, t.probation?.min_shadow_signals ?? 0, t.probation?.max_median_lateness_bps ?? 0,
                         t.drop?.losing_streak ?? 0),
                  bounded(t.probation?.median_return_above_bps), optDec(t.drop?.drawdown_usd) else { return false }
        }
        return list.wallets.count <= 200 && list.wallets.allSatisfy(valid)
    }

    static func valid(_ s: MemeCopySignal) -> Bool {
        !s.id.isEmpty && text(s.id, 128) && isWalletAddress(s.wallet) && isMint(s.mint) && isCode(s.side)
            && time(s.leader_at) && time(s.detected_at) && optTime(s.fill_at) && dec(s.leader_price_usd) && optDec(s.our_price_usd)
            && bounded(s.lateness_bps) && isCode(s.outcome) && optCode(s.skip_reason) && text(s.trip_id, 128) && s.strategy_version >= 0
    }

    static func valid(_ list: MemeCopySignals) -> Bool { list.signals.count <= 200 && list.signals.allSatisfy(valid) }

    /// One wallet; also invalid when Core answers for another address.
    static func valid(_ d: MemeCopyWalletDetail, address: String) -> Bool {
        valid(d.wallet) && d.wallet.address == address && d.signals.count <= 200 && d.signals.allSatisfy(valid)
    }

    // MARK: Wording

    struct Tag: Equatable { let label: String; let style: Badge.Style }

    /// Where the wallet stands in Core's pipeline.
    static func copyWalletStatus(_ w: MemeCopyWallet) -> Tag {
        switch w.status {
        case "followed": Tag(label: "Followed", style: .accent)
        case "probation": Tag(label: "Probation · shadow", style: .neutral)
        case "candidate": Tag(label: "Candidate", style: .neutral)
        case "dropped": Tag(label: "Dropped", style: .neutral)
        default: Tag(label: "Other (\(w.status))", style: .neutral)
        }
    }

    /// Whether copying it is stopped by hand: by the owner, or by Claude's review.
    static func copyWalletHold(_ w: MemeCopyWallet) -> Tag? {
        guard w.disabled_by_owner else { return nil }
        return Tag(label: w.changed_by == "claude" ? "Paused by Claude" : "Disabled by you", style: .negative)
    }

    /// Who made the wallet's last change, in words.
    static func copyChangedBy(_ by: String) -> String {
        switch by {
        case "claude": "Claude"
        case "profile": "Profile"
        case "harvest": "Discovery"
        case "copy-score": "Daily scoring"
        default: UUID(uuidString: by) != nil ? "You" : "Core"
        }
    }

    private static func oneDecimal(_ value: Double) -> String {
        let text = String(format: "%.1f", value)
        return text.hasSuffix(".0") ? String(text.dropLast(2)) : text
    }

    /// "45 s", "12 min", "3.5 h", "2 d"; "—" when unknown.
    static func holdText(_ secs: Int?) -> String {
        guard let secs, secs >= 0 else { return Trading.dash }
        if secs < 60 { return "\(secs) s" }
        if secs < 3600 { return "\(Int((Double(secs) / 60).rounded())) min" }
        if secs < 86_400 { return "\(oneDecimal(Double(secs) / 3600)) h" }
        return "\(oneDecimal(Double(secs) / 86_400)) d"
    }

    /// Basis points as a signed percentage: "+1.5%", "−0.25%", "0%"; "—" when unknown.
    static func signedBpsPct(_ bps: Int?) -> String {
        guard let bps else { return Trading.dash }
        return bps == 0 ? "0%" : (bps < 0 ? "−" : "+") + bpsPct(abs(bps))
    }

    /// One key figure; `limit` is Core's threshold for it, when Core sent one.
    struct CopyFigure: Equatable {
        let label: String
        let value: String
        let limit: String?
        /// -1, 0 or 1 for a colour; the sign is also in `value`.
        var sign: Int?
    }

    static func copyFigures(_ w: MemeCopyWallet, _ t: MemeCopyThresholds?) -> [CopyFigure] {
        [
            CopyFigure(label: "Shadow signals", value: Trading.formatDecimal(String(w.shadow_signals)),
                       limit: t?.probation?.min_shadow_signals.map { "probation needs \(Trading.formatDecimal(String($0)))" }),
            CopyFigure(label: "Round trips", value: Trading.formatDecimal(String(w.round_trips)), limit: nil),
            CopyFigure(label: "Median hold", value: holdText(w.median_hold_secs), limit: t?.min_leader_hold_secs.map { "min \(holdText($0))" }),
            CopyFigure(label: "Median lateness", value: signedBpsPct(w.median_lateness_bps),
                       limit: t?.probation?.max_median_lateness_bps.map { "max \(bpsPct($0))" }),
            CopyFigure(label: "Copy net", value: w.net_pnl_usd.map { usd($0, sign: true) } ?? Trading.dash, limit: nil,
                       sign: Trading.sign(w.net_pnl_usd)),
            CopyFigure(label: "Max drawdown", value: w.max_drawdown_usd.map { usd($0) } ?? Trading.dash,
                       limit: t?.drop?.drawdown_usd.map { "drops at \(usd($0))" }),
            CopyFigure(label: "Losing streak", value: Trading.formatDecimal(String(w.losing_streak)),
                       limit: t?.drop?.losing_streak.map { "drops at \(Trading.formatDecimal(String($0)))" }),
        ]
    }

    /// The figures in one line: "Shadow signals 4 (probation needs 10) · Round trips 12 · …".
    static func copyFiguresText(_ figures: [CopyFigure]) -> String {
        figures.map { "\($0.label) \($0.value)" + ($0.limit.map { " (\($0))" } ?? "") }.joined(separator: " · ")
    }

    /// The probation rule as Core states it; nil without thresholds.
    static func copyProbationText(_ t: MemeCopyThresholds?) -> String? {
        guard let p = t?.probation else { return nil }
        var parts: [String] = []
        if let n = p.min_shadow_signals { parts.append("at least \(Trading.formatDecimal(String(n))) shadow signals") }
        if let r = p.median_return_above_bps { parts.append("a median return above \(signedBpsPct(r))") }
        if let l = p.max_median_lateness_bps { parts.append("a median lateness of at most \(bpsPct(l))") }
        return parts.isEmpty ? nil : "A wallet on probation is followed after " + parts.joined(separator: ", ") + "."
    }

    struct CopySignalView: Equatable { let side: String; let outcome: String; let reason: String }

    static func copySignalView(_ s: MemeCopySignal) -> CopySignalView {
        let side = switch s.side {
        case "buy": "Buy"
        case "sell": "Sell"
        default: "Other (\(s.side))"
        }
        let outcome = switch s.outcome {
        case "entered": "Copied"
        case "shadow": "Shadow"
        case "skipped": "Skipped"
        default: "Other (\(s.outcome))"
        }
        return CopySignalView(side: side, outcome: outcome, reason: s.skip_reason.map { reasonLabel(copySkipReasons, $0) } ?? "")
    }

    /// "1,234 of 12,000 RPC calls today", plus " · throttled".
    static func copyBudgetText(_ b: MemeCopyWallets.Budget) -> String {
        "\(Trading.formatDecimal(String(b.used))) of \(Trading.formatDecimal(String(b.limit))) RPC calls today" + (b.throttled ? " · throttled" : "")
    }

    static let copyOffTitle = "Copy is off"
    static let copyOffText = "The paper profile on the Home Node has no copy section, so no wallet is followed or copied. The list shows what Core stored. You can still disable a wallet; enabling waits until copy is on."
    static let copyInsiderText = "The insider gate is not evaluated yet: it passes every wallet."
    static let copyEmptyText = "No copy wallets yet. With a copy section Core adds the owner's seed wallets and finds candidates once a day."
    static let copyNoWalletText = "Core has no copy wallet with this address, or this Core has no copy wallets yet. Update Core on your Home Node."

    // MARK: Disable and enable

    static let copyEnableMessageV1 = "meme-copy-wallet-enable-v1"

    /// What the disable does, for its confirmation.
    static let copyDisableText = """
    Its copy entries stop at once. Its held copy positions keep exiting by their own rules. \
    It stays disabled until you enable it again with your device's signature. Claude cannot enable it.
    """

    /// What enabling `w` does, for its confirmation. Enabling only clears the disable.
    static func copyEnableNotes(_ w: MemeCopyWallet) -> [String] {
        var notes: [String] = []
        if w.changed_by == "claude" { notes.append("Claude paused this wallet. Only you can resume it, here, with your device's signature.") }
        notes.append("Enabling clears your disable only; it never promotes a wallet.")
        switch w.status {
        case "followed", "probation":
            notes.append("It starts probation again in shadow mode: its shadow count resets, and it is copied again only after it passes probation anew.")
        case "candidate": notes.append("It stays a candidate.")
        case "dropped": notes.append("It stays dropped: enabling never brings a dropped wallet back.")
        default: notes.append("It keeps its status (\(copyWalletStatus(w).label)).")
        }
        return notes
    }

    /// The disable's outcome; every message says when and whether it holds.
    static func copyDisableOutcome(_ address: String, _ result: Result<MemeAnswer, Error>, now: Date = Date()) -> Outcome {
        let at = clock.string(from: now)
        let unconfirmed = Outcome(ok: false, at: at, message: "Core answered at \(at), but did not confirm the disable. Reload to check it.")
        switch result {
        case let .success(answer):
            return answer.address == address && answer.disabled_by_owner == true
                ? Outcome(ok: true, at: at, message: "Disabled at \(at). None of its swaps are copied; its held copy positions keep exiting.")
                : unconfirmed
        case let .failure(error):
            if let known = error as? JarvisAPIError, known == .invalidResponse || known == .responseTooLarge { return unconfirmed }
            if Jobs.isNetwork(error) {
                return Outcome(ok: false, at: at, message: "No answer from the Home Node at \(at). It is unknown whether the disable arrived; reload before trying again.")
            }
            switch Jobs.status(error) {
            case 401?:
                return Outcome(ok: false, at: at, message: "Disable refused at \(at) (HTTP 401): your session is not valid, so nothing changed. Sign in again from Settings.")
            case 503?:
                return Outcome(ok: false, at: at, message: "Disable not saved at \(at) (HTTP 503): Core stopped copying it, but a restart would undo it. Disable again until it is confirmed.", unsaved: true)
            case 404?:
                return Outcome(ok: false, at: at, message: "Core has no copy wallet \(shortMint(address)) (HTTP 404), so nothing changed.")
            case 429?:
                return Outcome(ok: false, at: at, message: "Too many copy wallet changes at \(at) (HTTP 429). Wait a minute, then try again.")
            case let status?:
                return Outcome(ok: false, at: at, message: "Disable failed at \(at) (HTTP \(status)). It is not confirmed; try again.")
            case nil:
                return Outcome(ok: false, at: at, message: "Disable not confirmed at \(at). Reload before trying again.")
            }
        }
    }

    /// Refuse a challenge for anything but the reviewed wallet, before any prompt.
    static func checkCopyEnableChallenge(_ c: MemeCopyEnableChallenge, address: String) throws {
        guard c.message == copyEnableMessageV1 else { throw JarvisAPIError.rejected(status: 426, message: "Requires newer Core. Nothing was signed.") }
        guard c.address == address, isWalletAddress(address), let nonce = Data(strictHex: c.nonce), nonce.count == 32 else {
            throw JarvisAPIError.rejected(status: 409, message: "Core sent a challenge for something else. Nothing was signed.")
        }
    }

    /// A refused enable in words. `enabling`: the signed enable, else the challenge.
    static func copyEnableRefusal(_ status: Int, enabling: Bool) -> String {
        switch status {
        case 503: enabling ? "Not enabled (HTTP 503): copy is off, or Core could not save it. Reload to check."
            : "Copy is off, or Core cannot reach its database. Nothing was signed."
        case 409: enabling ? "The challenge expired or was used up. Nothing changed; try again." : "This wallet is not disabled by you, so there is nothing to enable."
        case 401: enabling ? "Core refused the signature. Nothing changed." : "Your session is not valid. Sign in again from Settings."
        case 403: "This device may not approve a copy wallet enable."
        case 404: "Core has no such copy wallet."
        case 429: "Too many copy wallet changes. Wait a minute, then try again."
        default: "Enable failed (HTTP \(status)). It is not confirmed; reload to check."
        }
    }

    /// Any failure of the challenge or the enable call, as a refusal the page shows. A 401
    /// never ends the session here: on the enable it is a refused signature.
    static func copyEnableError(_ error: Error, enabling: Bool) -> Error {
        if enabling, error is CancellationError {
            return JarvisAPIError.rejected(status: 503, message: "Stopped while sending. It is unknown whether the enable arrived; reload before trying again.")
        }
        if Jobs.isNetwork(error) {
            return JarvisAPIError.rejected(status: 503, message: enabling
                ? "No answer from the Home Node. It is unknown whether the enable arrived; reload before trying again."
                : "No answer from the Home Node. Nothing was signed.")
        }
        guard let status = Jobs.status(error) else {
            return JarvisAPIError.rejected(status: 502, message: enabling
                ? "Core answered, but did not confirm the enable. Reload to check it."
                : "Core sent a challenge this app cannot read. Nothing was signed.")
        }
        return JarvisAPIError.rejected(status: status, message: copyEnableRefusal(status, enabling: enabling))
    }

    /// After an enable Core confirmed. Core starts probation over only for a followed or
    /// probation wallet; any other status stays, so say neither.
    static let copyEnabledText = "Your disable is cleared; enabling never promotes the wallet."

    /// The enable's outcome for the page.
    static func copyEnableOutcome(_ result: Result<Void, Error>, now: Date = Date()) -> Outcome {
        let at = clock.string(from: now)
        switch result {
        case .success:
            return Outcome(ok: true, at: at, message: "Enabled at \(at). \(copyEnabledText)")
        case let .failure(error):
            let text = (error as? LocalizedError)?.errorDescription ?? "The enable was not confirmed."
            // Most refusals already say to reload; say it once.
            return Outcome(ok: false, at: at, message: text.localizedCaseInsensitiveContains("reload") ? text : "\(text) Reload to see the current state.")
        }
    }
}
