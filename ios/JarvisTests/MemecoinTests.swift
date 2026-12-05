import XCTest
@testable import Jarvis

/// Mirrors desktop/tests/memecoin.test.mjs and meme-strategies.test.mjs. Neutral test
/// data only: the mints are plausible base58, not real tokens.
final class MemecoinTests: XCTestCase {
    private let mint = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU"
    private let id = "a-survivor-momentum"
    private let at = Date(timeIntervalSince1970: 1_793_529_738) // 2026-11-01T10:42:18Z

    private func json(_ object: Any) -> Data { try! JSONSerialization.data(withJSONObject: object) }

    private func decode<T: Decodable>(_ type: T.Type, _ object: Any) -> T? { try? JSONDecoder().decode(type, from: json(object)) }

    private var position: [String: Any] {
        ["mint": mint, "strategy_version": 3, "tokens": "184211.775", "cost_usd": "25", "value_usd": "27.31",
         "opened_at": "2026-11-01T09:00:00Z", "exit_failures": 0, "stuck": false]
    }

    private var overview: [String: Any] {
        ["mode": "paper", "enabled": true, "running": true, "paused": false, "paused_at": NSNull(), "last_error": NSNull(),
         "agent": ["calling": false, "calls_last_hour": 2, "calls_last_day": 17, "max_calls_per_hour": 4, "max_calls_per_day": 48,
                   "last_call_at": NSNull(), "paused_until": NSNull(), "backoff_until": NSNull()] as [String: Any],
         "strategy_version": 3, "as_of": "2026-11-01T10:40:00Z", "stake_usd": "250", "equity_usd": "270.1158",
         "pnl": ["realised_usd": "18.4", "unrealised_usd": "2.31", "failed_tx_fees_usd": "0.38", "ai_cost_usd": "0.2142", "net_usd": "20.1158"],
         "open_positions": [position],
         "gate": ["closed_trades": 63, "min_closed_trades": 100, "duration_days": 19, "min_duration_days": 28, "trading_days": 14,
                  "min_trading_days": 7, "net_result_usd": "20.1158", "net_expectancy_usd": "0.3193", "enough_trades": false,
                  "enough_time": false, "enough_days": true, "positive_expectancy": true, "passed": false] as [String: Any],
         "goal": ["multiple_target": "2", "multiple": "1.0805", "fraction_to_goal": "0.0805", "remaining_usd": "229.8842", "reached": false] as [String: Any]]
    }

    private func read(_ object: [String: Any]) -> MemeOverview? {
        guard let value = decode(MemeOverview.self, object), Memecoin.valid(value) else { return nil }
        return value
    }

    private func merged(_ base: [String: Any], _ overrides: [String: Any]) -> [String: Any] { base.merging(overrides) { $1 } }

    func testPotSummaryShowsFiguresWithSignAndTextOrOneQuietLine() throws {
        // The fixture's report is from 10:40; two minutes later it is fresh.
        let fresh = try XCTUnwrap(parseCoreDate("2026-11-01T10:42:00Z"))
        let running = Memecoin.potSummary(try XCTUnwrap(read(overview)), now: fresh)
        XCTAssertEqual(running.state, "Running") // the badge already says paper
        XCTAssertEqual(running.style, .accent)
        XCTAssertNil(running.quiet)
        XCTAssertEqual(running.figures, Memecoin.PotSummary.Figures(
            equity: "$270.12", stake: "Stake $250.00", net: "Net +$20.12", netSign: 1, positions: "1 open position",
            gate: "Gate: 63 of 100 closed trades", asOf: nil))
        // An old report says how old.
        let old = Memecoin.potSummary(try XCTUnwrap(read(overview)), now: fresh.addingTimeInterval(Trading.staleAfter + 60))
        XCTAssertTrue(try XCTUnwrap(old.figures?.asOf).hasPrefix("as of "))

        let paused = Memecoin.potSummary(try XCTUnwrap(read(merged(overview, ["paused": true]))), now: fresh)
        XCTAssertEqual(paused.state, "Paused")
        XCTAssertEqual(paused.style, .negative)
        XCTAssertNotNil(paused.figures)

        let off = ["mode": "paper", "enabled": false, "running": false, "paused": false, "paused_at": NSNull(), "last_error": NSNull()] as [String: Any]
        XCTAssertEqual(Memecoin.potSummary(try XCTUnwrap(read(off))),
                       Memecoin.PotSummary(state: "Off", style: .neutral, quiet: "Paper trading is off.", figures: nil))
        XCTAssertEqual(Memecoin.potSummary(nil),
                       Memecoin.PotSummary(state: "Unavailable", style: .neutral, quiet: "Paper trader status unavailable right now.", figures: nil))
        // Without a report the state stays in the line: not running or stopped never reads as starting.
        let starting = Memecoin.potSummary(try XCTUnwrap(read(merged(off, ["enabled": true, "running": true]))))
        XCTAssertEqual(starting.quiet, "Starting · no paper report yet.")
        XCTAssertNil(starting.figures)
        XCTAssertEqual(Memecoin.potSummary(try XCTUnwrap(read(merged(off, ["enabled": true])))).quiet, "Not running · no paper report yet.")
        XCTAssertEqual(Memecoin.potSummary(try XCTUnwrap(read(merged(off, ["enabled": true, "running": true, "last_error": "x"])))).quiet,
                       "Tick stopped · no paper report yet.")

        let gate = try XCTUnwrap(overview["gate"] as? [String: Any])
        let pnl = try XCTUnwrap(overview["pnl"] as? [String: Any])
        let none = try XCTUnwrap(Memecoin.potSummary(try XCTUnwrap(read(merged(overview, [
            "open_positions": [Any](), "pnl": merged(pnl, ["net_usd": "-3.5"]),
            "gate": merged(gate, ["closed_trades": 0, "min_closed_trades": 30]),
        ]))), now: fresh).figures)
        XCTAssertEqual(none.positions, "No open positions")
        XCTAssertEqual(none.net, "Net −$3.50")
        XCTAssertEqual(none.netSign, -1)
        XCTAssertEqual(none.gate, "Gate: no closed trades yet, needs 30")

        let stuck = merged(position, ["stuck": true])
        let stuckPot = Memecoin.potSummary(try XCTUnwrap(read(merged(overview, ["open_positions": [stuck, position, stuck]]))), now: fresh)
        XCTAssertEqual(stuckPot.figures?.positions, "3 open positions · 2 stuck")
        let passed = Memecoin.potSummary(try XCTUnwrap(read(merged(overview, [
            "gate": merged(gate, ["closed_trades": 34, "min_closed_trades": 30, "passed": true]),
        ]))), now: fresh)
        XCTAssertEqual(passed.figures?.gate, "Gate passed · 34 closed trades")
        let short = Memecoin.potSummary(try XCTUnwrap(read(merged(overview, ["gate": merged(gate, ["closed_trades": 34, "min_closed_trades": 30])]))), now: fresh)
        XCTAssertEqual(short.figures?.gate, "Gate not passed · 34 of 30 closed trades")
    }

    func testOverviewGuardFailsClosedAndNeverShowsAnythingButPaper() throws {
        XCTAssertNotNil(read(overview))
        let off = try XCTUnwrap(read(["mode": "paper", "enabled": false, "running": false, "paused": false, "resume": "x"]))
        XCTAssertNil(off.report)
        XCTAssertEqual(Memecoin.status(off).kind, .disabled)
        var halfReport = overview
        halfReport.removeValue(forKey: "as_of")
        var noMode = overview
        noMode.removeValue(forKey: "mode")
        let gate = try XCTUnwrap(overview["gate"] as? [String: Any])
        let goal = try XCTUnwrap(overview["goal"] as? [String: Any])
        let pnl = try XCTUnwrap(overview["pnl"] as? [String: Any])
        let broken: [[String: Any]] = [
            merged(overview, ["mode": "live"]), noMode, merged(overview, ["enabled": "true"]), merged(overview, ["paused_at": "yesterday"]),
            merged(overview, ["last_error": String(repeating: "x", count: 201)]), merged(overview, ["equity_usd": 270.11]),
            merged(overview, ["equity_usd": "1e3"]), halfReport, merged(overview, ["pnl": merged(pnl, ["ai_cost_usd": NSNull()])]),
            merged(overview, ["gate": merged(gate, ["closed_trades": -1])]), merged(overview, ["gate": merged(gate, ["passed": "no"])]),
            merged(overview, ["goal": merged(goal, ["multiple": 1.08])]),
            merged(overview, ["open_positions": [merged(position, ["mint": "not base58 0OIl"])]]),
            merged(overview, ["open_positions": [position.filter { $0.key != "stuck" }]]),
            merged(overview, ["open_positions": Array(repeating: position, count: 101)]),
        ]
        for object in broken { XCTAssertNil(read(object), "\(object["mode"] ?? "no mode")") }
        // Optional fields read as nil.
        var raw = overview
        raw.removeValue(forKey: "paused_at")
        raw["goal"] = goal.filter { $0.key != "multiple" }
        raw["open_positions"] = [position.filter { $0.key != "value_usd" }]
        let o = try XCTUnwrap(read(raw))
        XCTAssertNil(o.paused_at)
        XCTAssertNil(o.report?.goal.multiple)
        XCTAssertNil(o.report?.open_positions[0].value_usd)
    }

    func testCandidateAndTradeGuardsAreDeepAndCapped() {
        let c: [String: Any] = ["mint": mint, "observed_at": "2026-11-01T10:00:00Z", "strategy_version": 3, "verdict": "reject",
                                "reason": "lp_not_secured", "price_usd": "0.0004", "liquidity_usd": "12000"]
        func candidates(_ list: [Any]) -> Bool { decode(MemeCandidates.self, ["candidates": list]).map(Memecoin.valid) ?? false }
        XCTAssertTrue(candidates([c]))
        XCTAssertTrue(candidates([]))
        XCTAssertFalse(candidates([merged(c, ["verdict": "maybe"])]))
        XCTAssertFalse(candidates([merged(c, ["reason": NSNull()])]))
        XCTAssertFalse(candidates([merged(c, ["verdict": "accept"])]))
        XCTAssertFalse(candidates([merged(c, ["price_usd": 0.02])]))
        XCTAssertFalse(candidates(Array(repeating: c, count: 101)))
        let t: [String: Any] = ["mint": mint, "strategy_version": 3, "tokens": "1", "cost_usd": "25", "opened_at": "2026-11-01T09:00:00Z",
                                "closed_at": "2026-11-01T10:00:00Z", "usd_out": "20", "exit_fees_usd": "0.1", "net_pnl_usd": "-4.92",
                                "exit_reason": "stop_loss"]
        func trades(_ list: [Any]) -> Bool { decode(MemeTrades.self, ["trades": list]).map(Memecoin.valid) ?? false }
        XCTAssertTrue(trades([t]))
        XCTAssertFalse(trades([merged(t, ["net_pnl_usd": -4.92])]))
        XCTAssertFalse(trades([merged(t, ["closed_at": ""])]))
        XCTAssertTrue(trades([merged(t, ["exit_reason": "rug_exit"])]))
        XCTAssertNil(decode(MemeTrades.self, ["trades": "none"]))
    }

    func testStatusPicksTheMostRestrictiveStateAndNeverSaysLive() throws {
        let o = try XCTUnwrap(read(overview))
        func with(_ overrides: [String: Any]) throws -> MemeOverview { try XCTUnwrap(read(merged(overview, overrides))) }
        XCTAssertEqual(Memecoin.status(o).kind, .running)
        XCTAssertEqual(Memecoin.status(try with(["enabled": false, "paused": true])).kind, .disabled)
        let stopped = Memecoin.status(try with(["running": false, "last_error": "paper trader did not start; see the Core log"]))
        XCTAssertEqual(stopped.kind, .stopped)
        XCTAssertTrue(stopped.detail.contains("did not start"))
        XCTAssertTrue(Memecoin.status(try with(["paused": true])).detail.contains("still valued and exited"))
        let pausedFailing = Memecoin.status(try with(["paused": true, "last_error": "tick timed out"]))
        XCTAssertEqual(pausedFailing.kind, .paused)
        XCTAssertTrue(pausedFailing.detail.contains("tick timed out"))
        XCTAssertFalse(pausedFailing.detail.contains("still valued"))
        XCTAssertEqual(Memecoin.status(try with(["last_error": "tick timed out"])).kind, .halted)
        var starting = overview
        for key in ["strategy_version", "as_of"] { starting.removeValue(forKey: key) }
        XCTAssertEqual(Memecoin.status(try XCTUnwrap(read(starting))).kind, .starting)
        for state in try [o, with(["enabled": false]), with(["paused": true]), with(["running": false])] {
            let status = Memecoin.status(state)
            XCTAssertNil((status.detail + status.label).range(of: "\\blive\\b", options: [.regularExpression, .caseInsensitive]))
        }
    }

    func testStaleStuckAndTheAgent() throws {
        let o = try XCTUnwrap(read(overview))
        let now = try XCTUnwrap(parseCoreDate("2026-11-01T10:41:00Z"))
        XCTAssertNil(Memecoin.reportAge(o, now: now))
        XCTAssertNotNil(Memecoin.reportAge(o, now: now.addingTimeInterval(Trading.staleAfter + 60)))
        XCTAssertEqual(o.stuck, 0)
        let stuck = try XCTUnwrap(read(merged(overview, ["open_positions": [merged(position, ["stuck": true, "exit_failures": 10]), position]])))
        XCTAssertEqual(stuck.stuck, 1)
        XCTAssertEqual(Memecoin.agentStatus(o, now: now).kind, .active)
        XCTAssertTrue(Memecoin.agentStatus(o, now: now).detail.contains("2 of 4 calls this hour, 17 of 48"))
        XCTAssertEqual(Memecoin.agentStatus(try XCTUnwrap(read(overview.filter { $0.key != "agent" })), now: now).kind, .off)
        XCTAssertEqual(Memecoin.agentStatus(try XCTUnwrap(read(merged(overview, ["paused": true]))), now: now).kind, .stopped)
        var agent = try XCTUnwrap(overview["agent"] as? [String: Any])
        agent["paused_until"] = "2026-11-01T11:00:00Z"
        agent["backoff_until"] = "2026-11-01T12:00:00Z"
        let paused = Memecoin.agentStatus(try XCTUnwrap(read(merged(overview, ["agent": agent]))), now: now)
        XCTAssertEqual(paused.kind, .paused)
        XCTAssertEqual(paused.until, "2026-11-01T11:00:00Z")
        agent["paused_until"] = NSNull()
        XCTAssertEqual(Memecoin.agentStatus(try XCTUnwrap(read(merged(overview, ["agent": agent]))), now: now).kind, .backoff)
    }

    func testPauseSucceedsOnlyOnCoresConfirmation() throws {
        func answer(_ object: Any) -> Result<MemeAnswer, Error> {
            (try? JSONSerialization.data(withJSONObject: object)).flatMap { try? JSONDecoder().decode(MemeAnswer.self, from: $0) }
                .map { .success($0) } ?? .failure(JarvisAPIError.invalidResponse)
        }
        XCTAssertEqual(Memecoin.pauseOutcome(answer(["paused": true]), now: at), Memecoin.Outcome(ok: true, at: "10:42:18 UTC",
                       message: "Paused at 10:42:18 UTC. New paper entries stopped; exits keep running."))
        for object in [["paused": false], [:], ["paused": "true"]] as [[String: Any]] {
            let outcome = Memecoin.pauseOutcome(answer(object), now: at)
            XCTAssertFalse(outcome.ok)
            XCTAssertTrue(outcome.message.contains("did not confirm"))
        }
        XCTAssertTrue(Memecoin.pauseOutcome(.failure(JarvisAPIError.invalidResponse), now: at).message.contains("did not confirm"))
        let refused = Memecoin.pauseOutcome(.failure(JarvisAPIError.unauthorized), now: at).message
        for part in ["10:42:18 UTC", "HTTP 401", "nothing changed", "Sign in"] { XCTAssertTrue(refused.contains(part), part) }
        let unsaved = Memecoin.pauseOutcome(.failure(JarvisAPIError.rejected(status: 503, message: nil)), now: at)
        XCTAssertTrue(unsaved.unsaved && unsaved.message.contains("restart would undo it"))
        XCTAssertTrue(Memecoin.pauseOutcome(.failure(JarvisAPIError.rejected(status: 404, message: nil)), now: at).message.contains("no memecoin pause"))
        XCTAssertTrue(Memecoin.pauseOutcome(.failure(JarvisAPIError.rejected(status: 500, message: "raw")), now: at).message.contains("HTTP 500"))
        XCTAssertTrue(Memecoin.pauseOutcome(.failure(JarvisAPIError.unreachable), now: at).message.contains("unknown whether the pause arrived"))
        XCTAssertTrue(Memecoin.pauseOutcome(.failure(JarvisAPIError.invalidConfiguration), now: at).message.contains("not confirmed"))
    }

    func testDisableSucceedsOnlyOnConfirmationForThatStrategy() throws {
        func answer(_ object: [String: Any]) throws -> Result<MemeAnswer, Error> {
            .success(try JSONDecoder().decode(MemeAnswer.self, from: json(object)))
        }
        XCTAssertTrue(Memecoin.disableOutcome(id, try answer(["strategy_id": id, "enabled": false]), now: at).ok)
        for object in [["strategy_id": "other", "enabled": false], ["strategy_id": id, "enabled": true], [:]] as [[String: Any]] {
            XCTAssertTrue(Memecoin.disableOutcome(id, try answer(object), now: at).message.contains("did not confirm"))
        }
        let fail = { (status: Int) in Memecoin.disableOutcome(self.id, .failure(JarvisAPIError.rejected(status: status, message: nil)), now: self.at) }
        XCTAssertTrue(fail(503).unsaved)
        XCTAssertTrue(fail(404).message.contains("no strategy"))
        XCTAssertTrue(fail(429).message.contains("Wait a minute"))
        XCTAssertTrue(Memecoin.disableOutcome(id, .failure(JarvisAPIError.unauthorized), now: at).message.contains("nothing changed"))
        XCTAssertTrue(Memecoin.disableOutcome(id, .failure(JarvisAPIError.timedOut), now: at).message.contains("unknown whether"))
    }

    func testDisplayHelpers() {
        XCTAssertEqual(Memecoin.shortMint(mint), "7xKX…gAsU")
        XCTAssertEqual(Memecoin.shortMint("short"), "short")
        XCTAssertEqual(Memecoin.usd("270.1158"), "$270.12")
        XCTAssertEqual(Memecoin.usd("-12.5", sign: true), "−$12.50")
        XCTAssertEqual(Memecoin.usd("0.0042"), "$0.0042")
        XCTAssertEqual(Memecoin.usd("0"), "$0.00")
        XCTAssertEqual(Memecoin.usd(nil), "—")
        XCTAssertEqual(Memecoin.progressPct(63, 100), 63)
        XCTAssertEqual(Memecoin.progressPct(150, 100), 100)
        XCTAssertEqual(Memecoin.progressPct(0, 0), 100)
        XCTAssertEqual(Memecoin.goalPct("0.0805") ?? 0, 8.05, accuracy: 0.0001)
        XCTAssertEqual(Memecoin.goalPct("1.5"), 100)
        XCTAssertNil(Memecoin.goalPct(nil))
        XCTAssertEqual(Memecoin.reasonLabel(Memecoin.rejectReasons, "lp_not_secured"), "Liquidity not locked or burned")
        XCTAssertEqual(Memecoin.reasonLabel(Memecoin.rejectReasons, "toString"), "Other (toString)")
        XCTAssertEqual(Memecoin.reasonLabel(Memecoin.rejectReasons, nil), "—")
        XCTAssertEqual(Memecoin.reasonLabel(Memecoin.exitReasons, "leader_exit"), "Copied wallet sold")
        XCTAssertEqual(Memecoin.reasonLabel(Memecoin.exitReasons, "rug_exit"), "Rug warning")
        XCTAssertEqual(Memecoin.bpsPct(4125), "41.25%")
        XCTAssertEqual(Memecoin.bpsPct(6000), "60%")
        XCTAssertEqual(Memecoin.bpsPct(4250), "42.5%")
        XCTAssertEqual(Memecoin.plain("a\u{202E}b\u{200B}c\nd"), "abc d")
        XCTAssertNil(Memecoin.plain("\u{200B}"))
    }

    func testCore0026CodesHaveLabelsAndUnknownCodesFallBack() {
        let cases: [([String: String], [String: String])] = [
            (Memecoin.rejectReasons, ["creator_holds_too_much": "Creator holds too much", "bundled_launch": "Bundled launch", "creator_selling": "Creator selling"]),
            (Memecoin.exitReasons, ["leader_exit": "Copied wallet sold", "rug_exit": "Rug warning"]),
            (Memecoin.copySkipReasons, ["price_ran": "Price moved up before our fill", "stale": "Signal too old", "leader_already_out": "Leader already sold", "small_leader": "Leader's trade too small", "queue_full": "Signal queue full", "filter": "Failed the token filters", "caps": "Risk limit reached", "paused": "Trading paused", "disabled": "Copying disabled"]),
            (Memecoin.copyDropReasons, ["drawdown": "Drawdown too deep", "losing_streak": "Losing streak", "rug_exposure": "Copies hit rug exits", "front_runs_copiers": "Front-runs copiers", "too_fast": "Holds too briefly to copy", "inactive": "Inactive", "clustered": "Trades in step with a better wallet", "claude_review": "Dropped after Claude review"]),
            (Memecoin.copyWalletStatuses, ["candidate": "Candidate", "probation": "On probation", "followed": "Followed", "dropped": "Dropped"]),
            (Memecoin.copyWalletSources, ["owner": "Added by you", "discovered": "Discovered"]),
        ]
        for (labels, want) in cases {
            for (code, label) in want { XCTAssertEqual(Memecoin.reasonLabel(labels, code), label, code) }
            XCTAssertEqual(Memecoin.reasonLabel(labels, "future_code"), "Other (future_code)")
            XCTAssertEqual(Memecoin.reasonLabel(labels, nil), "—")
        }
        // The copy maps hold exactly these codes: no extras, no misspellings.
        for (labels, want) in cases.dropFirst(2) { XCTAssertEqual(labels, want) }
    }

    private var strategy: [String: Any] {
        ["id": id, "family": "a", "active_version": 1_000_004, "enabled": true, "disabled_by_owner": false,
         "changed_at": "2026-11-01T09:00:00Z", "changed_by": "claude",
         "performance": ["trades": 12, "net_usd": "14.82", "costs_usd": "1.2", "expectancy_usd": "1.235", "win_rate_bps": 4125,
                         "max_drawdown_usd": "6.4", "profit_factor": "1.8"] as [String: Any]]
    }

    func testStrategyIdsAndListGuard() throws {
        XCTAssertTrue(Memecoin.isStrategyId("claude-1000005"))
        for bad in ["", "A-b", "a_b", "a/b", "..", String(repeating: "a", count: 33)] { XCTAssertFalse(Memecoin.isStrategyId(bad), bad) }
        func list(_ items: [Any]) -> MemeStrategies? {
            guard let value = decode(MemeStrategies.self, ["strategies": items]), Memecoin.valid(value) else { return nil }
            return value
        }
        XCTAssertNotNil(list([strategy]))
        let performance = try XCTUnwrap(strategy["performance"] as? [String: Any])
        let broken: [[String: Any]] = [
            merged(strategy, ["id": "Bad"]), merged(strategy, ["family": "Copy"]), merged(strategy, ["family": "<b>x</b>"]),
            merged(strategy, ["family": String(repeating: "x", count: 33)]), merged(strategy, ["family": 7]), merged(strategy, ["active_version": 0]),
            merged(strategy, ["enabled": "true"]), merged(strategy, ["changed_by": String(repeating: "x", count: 65)]),
            merged(strategy, ["performance": merged(performance, ["net_usd": 14.82])]),
            merged(strategy, ["performance": merged(performance, ["win_rate_bps": 10001])]), strategy.filter { $0.key != "performance" },
        ]
        for object in broken { XCTAssertNil(list([object]), "\(object["id"] ?? "")") }
        XCTAssertNil(list(Array(repeating: strategy, count: 21)))
        let read = try XCTUnwrap(list([merged(strategy, ["family": NSNull(), "performance": performance.filter { $0.key != "profit_factor" }])]))
        XCTAssertNil(read.strategies[0].family)
        XCTAssertNil(read.strategies[0].performance.profit_factor)
        XCTAssertEqual(Memecoin.state(read.strategies[0]).label, "Enabled")
        XCTAssertEqual(Memecoin.versionOwner(read.strategies, 1_000_004), id)
        XCTAssertNil(Memecoin.versionOwner(read.strategies, 999))
        XCTAssertNil(Memecoin.versionOwner(read.strategies, nil))
        let newer = try XCTUnwrap(list(["copy", "trend", "future_family"].map { merged(strategy, ["family": $0]) }))
        XCTAssertEqual(newer.strategies.map { $0.family?.label }, ["Copy wallets", "Trend", "future_family"])
        XCTAssertEqual(list([strategy])?.strategies[0].family?.label, "A · survivor momentum")
    }

    func testStrategyDetailGuardReadsDiffsAndOnlyTheAskedId() throws {
        let version: [String: Any] = [
            "version": 1_000_004, "parent_version": 1_000_003, "author": "claude", "created_at": "2026-11-01T09:00:00Z",
            "config": ["id": id, "version": 1_000_004, "take_profit_bps": 7500, "name": "a/b"] as [String: Any],
            "diff": [["field": "take_profit_bps", "from": 5000, "to": 7500], ["field": "trailing_stop_bps", "from": NSNull(), "to": 1500],
                     ["field": "added", "to": 1.5]] as [[String: Any]],
            "rationale": "Wider\u{202E} target", "backtest": ["status": "unbacktested", "mints": 3, "points": 40] as [String: Any],
        ]
        let good = merged(strategy, ["active_config_sha256": String(repeating: "ab", count: 32), "versions": [version], "gate": NSNull()])
        func detail(_ object: [String: Any], _ asked: String? = nil) -> MemeStrategyDetail? {
            guard let value = decode(MemeStrategyDetail.self, object), Memecoin.valid(value, id: asked ?? id) else { return nil }
            return value
        }
        let read = try XCTUnwrap(detail(good))
        let diff = try XCTUnwrap(read.versions[0].diff)
        XCTAssertEqual(diff.map { $0.from?.text ?? "—" }, ["5000", "null", "—"])
        XCTAssertEqual(diff.map { $0.to?.text ?? "—" }, ["7500", "1500", "1.5"])
        XCTAssertEqual(read.versions[0].parameters.map(\.field), ["name", "take_profit_bps"])
        XCTAssertEqual(read.versions[0].parameters.first?.value, "\"a/b\"")
        XCTAssertEqual(Memecoin.plain(read.versions[0].rationale), "Wider target")
        XCTAssertNil(detail(good, "b-base-reclaim"))
        XCTAssertEqual(detail(merged(good, ["family": "copy"]))?.strategy.family?.label, "Copy wallets")
        let broken: [[String: Any]] = [
            merged(good, ["active_config_sha256": "XYZ"]), merged(good, ["versions": [merged(version, ["author": "owner"])]]),
            merged(good, ["versions": [merged(version, ["rationale": String(repeating: "x", count: 601)])]]),
            merged(good, ["versions": [merged(version, ["diff": [["field": "x", "from": String(repeating: "a", count: 2048), "to": 1]]])]]),
            merged(good, ["versions": [merged(version, ["diff": "none"])]]),
            merged(good, ["versions": [merged(version, ["backtest": ["status": "great", "mints": 1, "points": 2]])]]),
            merged(good, ["versions": [merged(version, ["backtest": ["status": "ok", "mints": 1, "points": 2]])]]),
            merged(good, ["versions": Array(repeating: version, count: 21)]),
        ]
        for object in broken { XCTAssertNil(detail(object)) }
    }

    func testDecisionGuardAndView() throws {
        let good: [String: Any] = ["id": 7, "at": "2026-11-01T09:00:00Z", "call_id": "call_1", "kind": "enter", "strategy_version": 1_000_004,
                                   "mint": mint, "size_bps": 5000, "reason_code": "fresh_high_breakout", "rationale": "Breakout",
                                   "model": "claude-sonnet-4.5"]
        func decisions(_ list: [Any]) -> MemeDecisions? {
            guard let value = decode(MemeDecisions.self, ["decisions": list]), Memecoin.valid(value) else { return nil }
            return value
        }
        let enter = try XCTUnwrap(decisions([good])?.decisions.first)
        XCTAssertTrue(Memecoin.decisionView(enter) == ("Enter", "fresh_high_breakout", false))
        let broken: [[String: Any]] = [
            merged(good, ["kind": "Enter"]), merged(good, ["call_id": "a b"]), merged(good, ["mint": "not base58 0OIl"]),
            merged(good, ["size_bps": 0]), merged(good, ["size_bps": 10001]), merged(good, ["reason_code": "Bad-Code"]),
            merged(good, ["rationale": String(repeating: "x", count: 301)]), merged(good, ["model": "claude <script>"]),
            merged(good, ["at": "yesterday"]),
        ]
        for object in broken { XCTAssertNil(decisions([object]), "\(object)") }
        XCTAssertNil(decisions(Array(repeating: good, count: 101)))
        let started = try XCTUnwrap(decisions([merged(good, ["kind": "skip", "reason_code": "call_started"])])?.decisions.first)
        XCTAssertTrue(Memecoin.decisionView(started) == ("Claude called", "", true))
        let skipped = try XCTUnwrap(decisions([merged(good, ["kind": "skip", "reason_code": "no_slot"])])?.decisions.first)
        XCTAssertTrue(Memecoin.decisionView(skipped) == ("Skipped", "No free slot", false))
        let unknown = try XCTUnwrap(decisions([merged(good, ["kind": "a_new_kind"])])?.decisions.first)
        XCTAssertEqual(Memecoin.decisionView(unknown).kind, "Other (a_new_kind)")
    }
}

/// The pause and the disable through the app model against a fixture Core: the lock gate
/// and the id check.
@MainActor
final class MemecoinWriteModelTests: XCTestCase {
    private func signedIn() -> JarvisAppModel {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [MemeCoreProtocol.self]
        let api = JarvisAPIClient(baseURL: URL(string: "https://jarvis.example.com")!, session: URLSession(configuration: configuration))
        return JarvisAppModel(signedInChat: ChatService(api: api, tokenLoader: { "fixture-session-not-a-secret" }), api: api, realtime: false)
    }

    func testTheTighteningActionsGoToTheirRoutesAndReadCoresAnswer() async throws {
        MemeCoreProtocol.reset(status: 200, body: #"{"paused":true}"#)
        let model = signedIn()
        let paused = try await model.pauseMemecoin()
        XCTAssertEqual(paused.paused, true)
        MemeCoreProtocol.reset(status: 200, body: #"{"strategy_id":"a-survivor-momentum","enabled":false}"#)
        let disabled = try await model.disableMemeStrategy("a-survivor-momentum")
        XCTAssertTrue(Memecoin.disableOutcome("a-survivor-momentum", .success(disabled)).ok)
        do {
            _ = try await model.disableMemeStrategy("../pause")
            XCTFail("sent an unsafe id")
        } catch {}
        XCTAssertEqual(MemeCoreProtocol.requests(), ["POST /v1/trading/meme/strategies/a-survivor-momentum/disable"])
    }

    func testALockedAppSendsNoPause() async {
        MemeCoreProtocol.reset(status: 200, body: #"{"paused":true}"#)
        let model = signedIn()
        model.lockWhenBackgrounded()
        do {
            _ = try await model.pauseMemecoin()
            XCTFail("sent while locked")
        } catch {}
        XCTAssertEqual(MemeCoreProtocol.requests(), [])
    }
}

private final class MemeCoreProtocol: URLProtocol {
    private static let lock = NSLock()
    private static var log: [String] = []
    private static var status = 200
    private static var body = "{}"

    static func reset(status: Int, body: String) {
        lock.withLock { log = []; self.status = status; self.body = body }
    }
    static func requests() -> [String] { lock.withLock { log } }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let (status, body) = Self.lock.withLock {
            Self.log.append("\(request.httpMethod ?? "GET") \(request.url?.path ?? "")")
            return (Self.status, Self.body)
        }
        let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() { }
}

/// Candidate paging and the auto-refresh, as in desktop/tests/memecoin.test.mjs.
@MainActor
final class MemecoinPagingTests: XCTestCase {
    private let mint = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU"

    private func row(_ i: Int, version: Int = 3) -> MemeCandidate {
        MemeCandidate(mint: mint, observed_at: ISO8601DateFormatter().string(from: Date(timeIntervalSince1970: 1_793_529_738 - Double(i) * 60)),
                      strategy_version: version, verdict: .reject, reason: "lp_not_secured", price_usd: "0.0004", liquidity_usd: "12000")
    }

    private func page(_ from: Int, _ count: Int, next: String? = nil) -> MemeCandidates {
        MemeCandidates(candidates: (from..<from + count).map { row($0) }, next_before: next)
    }

    private func times(_ list: MemeCandidates) -> [String] { list.candidates.map(\.observed_at) }

    func testTheReaderTakesAValidNextBeforeAndDropsABadOne() throws {
        let c: [String: Any] = ["mint": mint, "observed_at": "2026-11-01T10:00:00Z", "strategy_version": 3, "verdict": "reject",
                                "reason": "lp_not_secured", "price_usd": "0.0004", "liquidity_usd": "12000"]
        func read(_ next: Any?) throws -> MemeCandidates {
            var body: [String: Any] = ["candidates": [c]]
            if let next { body["next_before"] = next }
            let list = try JSONDecoder().decode(MemeCandidates.self, from: JSONSerialization.data(withJSONObject: body))
            XCTAssertTrue(Memecoin.valid(list))
            return list
        }
        XCTAssertEqual(try read("MjAyNi0xMS0yNlQx:Mw.~_-").next_before, "MjAyNi0xMS0yNlQx:Mw.~_-")
        XCTAssertNil(try read(nil).next_before) // older Core: no paging
        for bad in [NSNull(), 7, "", "a b", "a/b", "a?b=c", "a&before=x", "é", String(repeating: "x", count: 129), ["x"]] as [Any] {
            XCTAssertNil(try read(bad).next_before, "\(bad)")
        }
        XCTAssertTrue(Memecoin.isCursor(String(repeating: "x", count: 128)))
        XCTAssertEqual(Memecoin.olderCandidatesPath(before: "c:1"), "/v1/trading/meme/candidates?limit=100&before=c%3A1")
        XCTAssertNil(Memecoin.olderCandidatesPath(before: "a&limit=100"))
    }

    func testOlderPagesAppendWithoutDuplicatesAndTheLastPageEndsPaging() {
        let have = page(0, 3, next: "c1")
        let out = Memecoin.appendCandidates(have, MemeCandidates(candidates: [row(2), row(3), row(3), row(4)], next_before: "c2"))
        XCTAssertEqual(times(out), (0...4).map { row($0).observed_at })
        XCTAssertEqual(out.next_before, "c2")
        // Same mint and time but another strategy version is another decision.
        XCTAssertEqual(Memecoin.appendCandidates(have, MemeCandidates(candidates: [row(2, version: 4)])).candidates.count, 4)
        let last = Memecoin.appendCandidates(have, page(3, 1))
        XCTAssertNil(last.next_before) // no next_before: no button
        XCTAssertFalse(Memecoin.capped(last))
    }

    func testRowsStopAtTheCapAndPagingEndsThere() {
        var list = page(0, 100, next: "c")
        for i in 1..<6 { list = Memecoin.appendCandidates(list, page(i * 100, 100, next: "c")) }
        XCTAssertEqual(list.candidates.count, Memecoin.candidateCap)
        XCTAssertNil(list.next_before)
        XCTAssertTrue(Memecoin.capped(list))
        XCTAssertEqual(Memecoin.capText, "Showing the newest 500 decisions.")
    }

    func testALateOlderPageIsAppendedOnlyWhileItsCursorIsShown() {
        let shown: Availability<MemeCandidates> = .ok(page(0, 2, next: "c1"))
        XCTAssertEqual(Memecoin.appendOlder(shown, before: "c1", page: page(2, 2)).value?.candidates.count, 4)
        XCTAssertEqual(Memecoin.appendOlder(shown, before: "c0", page: page(2, 2)).value?.candidates.count, 2)
        XCTAssertNil(Memecoin.appendOlder(.loading, before: "c1", page: page(2, 2)).value)
    }

    func testAFailedRefreshKeepsTheRowsAndReportsQuietly() {
        let shown: Availability<MemeCandidates> = .ok(page(0, 3, next: "c1"))
        let background = Memecoin.settle(shown, .error(.network), background: true, merge: Memecoin.prependCandidates)
        XCTAssertEqual(background.state.value?.candidates.count, 3)
        XCTAssertEqual(background.state.value?.next_before, "c1")
        if case .error(.network)? = background.quiet {} else { XCTFail("no quiet failure") }
        // A failed manual Refresh keeps the rows too; its success starts from the first page again.
        let manual = Memecoin.settle(shown, .error(.unavailable), background: false, merge: Memecoin.prependCandidates)
        XCTAssertEqual(manual.state.value?.candidates.count, 3)
        if case .error(.unavailable)? = manual.quiet {} else { XCTFail("no quiet failure") }
        // A failed first load has nothing to keep: the failed state shows.
        let first = Memecoin.settle(Availability<MemeCandidates>.loading, .error(.network), background: false)
        XCTAssertNil(first.quiet)
        if case .error(.network) = first.state {} else { XCTFail("no failed state") }
        XCTAssertEqual(Memecoin.settle(shown, .ok(page(0, 1)), background: false, merge: Memecoin.prependCandidates).state.value?.candidates.count, 1)
        XCTAssertNil(Memecoin.settle(Availability<MemeCandidates>.loading, .error(.network), background: true).quiet)
    }

    func testABackgroundRefreshPrependsAndKeepsOlderPagesAndTheirCursor() {
        let have = page(0, 120, next: "old-cursor")
        let merged = Memecoin.prependCandidates(have, MemeCandidates(candidates: [row(-2), row(-1), row(0), row(1)], next_before: "first"))
        XCTAssertEqual(merged.candidates.count, 122)
        XCTAssertEqual(merged.candidates.first?.observed_at, row(-2).observed_at)
        XCTAssertEqual(merged.next_before, "old-cursor")
        // No overlap with more pages behind it: a gap, so start over from that page.
        let gap = MemeCandidates(candidates: [row(-10)], next_before: "n")
        XCTAssertEqual(times(Memecoin.prependCandidates(have, gap)), times(gap))
        XCTAssertEqual(Memecoin.prependCandidates(page(0, 0), gap).next_before, "n")
        // At the cap fresh rows still go on top and the oldest drop off; paging stays off.
        let capped = page(0, Memecoin.candidateCap)
        let atCap = Memecoin.prependCandidates(capped, MemeCandidates(candidates: [row(-2), row(-1), row(0)], next_before: "x"))
        XCTAssertEqual(atCap.candidates.count, Memecoin.candidateCap)
        XCTAssertEqual(Array(times(atCap).prefix(3)), [row(-2), row(-1), row(0)].map(\.observed_at))
        XCTAssertEqual(times(atCap).last, row(Memecoin.candidateCap - 3).observed_at)
        XCTAssertNil(atCap.next_before)
        XCTAssertTrue(Memecoin.capped(atCap))
        let filled = Memecoin.prependCandidates(page(0, 499, next: "c"), MemeCandidates(candidates: [row(-2), row(-1), row(0)], next_before: "x"))
        XCTAssertEqual(filled.candidates.count, Memecoin.candidateCap)
        XCTAssertNil(filled.next_before)
    }

    func testRowIdsAreStableAndUnique() {
        let ids = Memecoin.candidateIds([row(0), row(1), row(0), row(0, version: 4)])
        XCTAssertEqual(ids[0], "\(mint)|\(row(0).observed_at)|3")
        XCTAssertEqual(ids[2], "\(ids[0])#1")
        XCTAssertEqual(Set(ids).count, 4)
        // A prepend does not change the ids of rows already shown.
        let merged = Memecoin.prependCandidates(page(0, 3, next: "c"), page(-1, 2, next: "x"))
        XCTAssertEqual(Array(Memecoin.candidateIds(merged.candidates).suffix(3)), Memecoin.candidateIds(page(0, 3).candidates))
    }

    func testTheAutoRefreshRunsOnlyWhileActiveAndUnlocked() {
        XCTAssertTrue(Memecoin.autoRefreshes(active: true, lock: .unlocked))
        XCTAssertFalse(Memecoin.autoRefreshes(active: false, lock: .unlocked)) // backgrounded or inactive
        XCTAssertFalse(Memecoin.autoRefreshes(active: true, lock: .locked))
        XCTAssertFalse(Memecoin.autoRefreshes(active: true, lock: .denied))
        XCTAssertEqual(Memecoin.autoRefreshSeconds, 60)
    }

    func testTheAutoRefreshLoopRefreshesPerTickNeverOverlapsAndStopsWhenCancelled() async {
        var ticks = 3
        var calls = 0
        var running = 0
        var most = 0
        let sleep: () async -> Bool = {
            ticks -= 1
            return ticks >= 0
        }
        let refresh: () async -> Void = {
            calls += 1
            running += 1
            most = max(most, running)
            await Task.yield()
            running -= 1
        }
        // First activation: the page has just loaded, so only the ticks refresh.
        await Memecoin.autoRefresh(first: true, sleep: sleep, refresh: refresh)
        XCTAssertEqual(calls, 3)
        XCTAssertEqual(most, 1)
        // Active again: one refresh at once, then one per tick until cancelled.
        ticks = 1
        await Memecoin.autoRefresh(first: false, sleep: sleep, refresh: refresh)
        XCTAssertEqual(calls, 5)
        // Cancelled straight away (hidden or locked): only the comeback refresh.
        ticks = 0
        await Memecoin.autoRefresh(first: false, sleep: sleep, refresh: refresh)
        XCTAssertEqual(calls, 6)
        XCTAssertEqual(most, 1)
    }

    func testTheUpdatedLabelIsHoursAndMinutesInLocalTime() {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "Europe/Amsterdam")!
        // 2026-11-01T08:05:00Z is 09:05 in Amsterdam.
        XCTAssertEqual(Memecoin.updatedText(Date(timeIntervalSince1970: 1_793_520_300), calendar: calendar), "Updated 09:05")
        calendar.timeZone = TimeZone(identifier: "UTC")!
        XCTAssertEqual(Memecoin.updatedText(Date(timeIntervalSince1970: 1_793_520_300), calendar: calendar), "Updated 08:05")
    }
}

/// Mirrors the chart tests in desktop/tests/memecoin.test.mjs.
final class MemeChartsTests: XCTestCase {
    private func trade(_ closedAt: String, _ net: String, _ exit: String = "take_profit") -> MemeTrade {
        MemeTrade(mint: "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU", strategy_version: 3, tokens: "1000", cost_usd: "25",
                  opened_at: "2026-10-31T10:00:00Z", closed_at: closedAt, usd_out: "25", exit_fees_usd: "0.02", net_pnl_usd: net, exit_reason: exit)
    }

    private func strategy(_ id: String, _ net: String) -> MemeStrategy {
        MemeStrategy(id: id, family: nil, active_version: 1, enabled: true, disabled_by_owner: false, changed_at: "2026-11-01T10:00:00Z",
                     changed_by: "seed", performance: .init(trades: 0, net_usd: net, costs_usd: "0", expectancy_usd: "0", win_rate_bps: 0,
                                                            max_drawdown_usd: "0", profit_factor: nil))
    }

    func testEquitySeriesEmptyOneUnsortedAndTies() {
        XCTAssertEqual(Memecoin.equitySeries([]), [])
        XCTAssertEqual(Memecoin.maxDrawdown([]), "0")
        XCTAssertEqual(Memecoin.equitySummary([]), "No closed paper trades yet.")

        let one = Memecoin.equitySeries([trade("2026-11-01T10:00:00Z", "2.5")])
        XCTAssertEqual(one.map(\.total), ["2.5"])
        XCTAssertEqual(Memecoin.equitySummary(one), "1 closed trade: net +$2.50, max drawdown $0.00")

        // Core sends newest first; the curve runs oldest first.
        let s = Memecoin.equitySeries([trade("2026-11-03T10:00:00Z", "0.2"), trade("2026-11-01T10:00:00Z", "0.1"), trade("2026-11-02T10:00:00Z", "-1")])
        XCTAssertEqual(s.map(\.net), ["0.1", "-1", "0.2"])
        XCTAssertEqual(s.map(\.total), ["0.1", "-0.9", "-0.7"])
        XCTAssertEqual(Memecoin.maxDrawdown(s), "1")

        // Ties keep Core's order and both count.
        let tied = Memecoin.equitySeries([trade("2026-11-01T10:00:00Z", "1", "stop_loss"), trade("2026-11-01T10:00:00Z", "2")])
        XCTAssertEqual(tied.map(\.net), ["1", "2"])
        XCTAssertEqual(tied.last?.total, "3")
    }

    func testMaxDrawdownOnNegativeCurveAndFromLaterPeak() {
        let down = Memecoin.equitySeries([trade("2026-11-01T10:00:00Z", "-5"), trade("2026-11-02T10:00:00Z", "-3")])
        XCTAssertEqual(Memecoin.maxDrawdown(down), "8")
        XCTAssertEqual(Memecoin.equitySummary(down), "2 closed trades: net −$8.00, max drawdown $8.00")
        let peak = Memecoin.equitySeries([trade("2026-11-01T10:00:00Z", "10"), trade("2026-11-02T10:00:00Z", "-4"),
                                          trade("2026-11-03T10:00:00Z", "2"), trade("2026-11-04T10:00:00Z", "-6.5")])
        XCTAssertEqual(Memecoin.maxDrawdown(peak), "8.5")
    }

    func testEquityTotalsAreExactAndRoundHalfAwayFromZeroForDisplay() {
        XCTAssertEqual(Memecoin.equitySeries([trade("2026-11-01T10:00:00Z", "0.1"), trade("2026-11-02T10:00:00Z", "0.2")]).map(\.total), ["0.1", "0.3"])
        let half = Memecoin.equitySeries([trade("2026-11-01T10:00:00Z", "0.1"), trade("2026-11-02T10:00:00Z", "0.025")])
        XCTAssertEqual(half.last?.total, "0.125")
        XCTAssertEqual(Memecoin.equitySummary(half), "2 closed trades: net +$0.13, max drawdown $0.00")
        let down = Memecoin.equitySeries([trade("2026-11-01T10:00:00Z", "-0.1"), trade("2026-11-02T10:00:00Z", "-0.025")])
        XCTAssertEqual(Memecoin.equitySummary(down), "2 closed trades: net −$0.13, max drawdown $0.13")
    }

    func testChartedReadsAskForOneHundredRows() {
        XCTAssertEqual(Memecoin.tradesPath, "/v1/trading/meme/trades?limit=100")
        XCTAssertEqual(Memecoin.candidatesPath, "/v1/trading/meme/candidates?limit=100")
        XCTAssertEqual(Memecoin.decisionsPath, "/v1/trading/meme/decisions?limit=50")
    }

    func testReasonCountsOrderUnknownCodesAndFlags() {
        XCTAssertEqual(Memecoin.reasonCounts([], Memecoin.exitReasons, flags: Memecoin.exitFlags), [])
        let rows = Memecoin.reasonCounts(["stop_loss", "rug_exit", "take_profit", "stop_loss", "future_exit", "leader_exit"],
                                         Memecoin.exitReasons, flags: Memecoin.exitFlags)
        XCTAssertEqual(rows.map(\.label), ["Stop loss", "Copied wallet sold", "Other (future_exit)", "Rug warning", "Take profit"])
        XCTAssertEqual(rows.map(\.count), [2, 1, 1, 1, 1])
        XCTAssertEqual(rows.map(\.flag), [nil, "Copy", nil, "Rug", nil])
        let rejects = Memecoin.reasonCounts(["bundled_launch", "liquidity_too_low", "creator_selling", "bundled_launch"],
                                            Memecoin.rejectReasons, flags: Memecoin.rejectFlags)
        XCTAssertEqual(rejects.map(\.code), ["bundled_launch", "creator_selling", "liquidity_too_low"])
        XCTAssertEqual(rejects.map(\.count), [2, 1, 1])
        XCTAssertEqual(rejects.map(\.flag), ["Rug filter", "Rug filter", nil])
    }

    func testStrategyBarsBestFirstAroundZeroTiesById() {
        XCTAssertTrue(Memecoin.strategyBars([]).isEmpty)
        let zero = Memecoin.strategyBars([strategy("a", "0")])
        XCTAssertEqual(zero.map(\.net), [0])
        XCTAssertEqual(zero.map(\.share), [0])
        let bars = Memecoin.strategyBars([strategy("c", "-4"), strategy("b", "2"), strategy("a", "2"), strategy("d", "8")])
        XCTAssertEqual(bars.map(\.strategy.id), ["d", "a", "b", "c"])
        XCTAssertEqual(bars.map(\.share), [1, 0.25, 0.25, -0.5])
        XCTAssertEqual(Memecoin.strategyBars([strategy("x", "-3"), strategy("y", "-1.5")]).map(\.share), [-0.5, -1])
    }

    // MARK: Copy wallets (desktop meme-copy.test.mjs)

    private let wallet = "So11111111111111111111111111111111111111112"
    private let mint = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU"

    private func json(_ object: Any) -> Data { try! JSONSerialization.data(withJSONObject: object) }

    private func decode<T: Decodable>(_ type: T.Type, _ object: Any) -> T? { try? JSONDecoder().decode(type, from: json(object)) }

    private func merged(_ base: [String: Any], _ overrides: [String: Any]) -> [String: Any] { base.merging(overrides) { $1 } }

    private var copyWallet: [String: Any] {
        ["address": wallet, "source": "owner", "status": "probation", "disabled_by_owner": false, "drop_reason": NSNull(),
         "score": "12.5", "round_trips": 1234, "mints": 40, "active_days": 9, "median_hold_secs": 5400, "median_return_bps": 310,
         "median_lateness_bps": -25, "shadow_signals": 4, "net_pnl_usd": "1.2", "max_drawdown_usd": "0.5", "profit_factor": "1.8",
         "losing_streak": 2, "last_trade_at": "2026-11-01T09:00:00Z", "scored_at": "2026-11-01T04:00:00Z",
         "changed_at": "2026-10-30T04:00:00Z", "changed_by": "score"]
    }

    private var thresholds: [String: Any] {
        ["min_leader_hold_secs": 30,
         "probation": ["min_shadow_signals": 10, "median_return_above_bps": 0, "max_median_lateness_bps": 800] as [String: Any],
         "drop": ["drawdown_usd": "100", "losing_streak": 5, "rugged_mints": 2, "front_runs": 3] as [String: Any]]
    }

    private var copyList: [String: Any] {
        ["enabled": true, "insider_gate_evaluated": false, "budget": ["used": 1234, "limit": 12000, "throttled": false] as [String: Any],
         "thresholds": thresholds, "wallets": [copyWallet]]
    }

    private var copySignal: [String: Any] {
        ["id": "s1", "wallet": wallet, "mint": mint, "side": "buy", "leader_at": "2026-11-01T09:00:00Z",
         "detected_at": "2026-11-01T09:00:02Z", "fill_at": NSNull(), "leader_price_usd": "0.0012", "our_price_usd": NSNull(),
         "lateness_bps": NSNull(), "outcome": "skipped", "skip_reason": "price_ran", "trip_id": NSNull(), "strategy_version": 7]
    }

    private func readCopy(_ object: [String: Any]) -> MemeCopyWallets? {
        guard let value = decode(MemeCopyWallets.self, object), Memecoin.valid(value) else { return nil }
        return value
    }

    func testCopyWalletListReadsCoresShapeToleratesUnknownAndMissingOptionalFields() throws {
        let list = try XCTUnwrap(readCopy(copyList))
        XCTAssertTrue(list.enabled)
        XCTAssertEqual(list.thresholds?.probation?.max_median_lateness_bps, 800)
        XCTAssertEqual(list.wallets.first?.median_lateness_bps, -25)
        // Unknown fields and later codes are fine; optional fields may be absent or null.
        let lean = copyWallet.filter { !["drop_reason", "score", "median_hold_secs", "median_return_bps", "median_lateness_bps",
                                          "net_pnl_usd", "max_drawdown_usd", "profit_factor", "last_trade_at", "scored_at"].contains($0.key) }
        let later = try XCTUnwrap(readCopy(["enabled": false, "future": [1], "wallets": [merged(lean, ["status": "retired", "future": "x"])]]))
        XCTAssertNil(later.thresholds)
        XCTAssertNil(later.budget)
        XCTAssertNil(later.wallets[0].net_pnl_usd)
        XCTAssertEqual(Memecoin.copyWalletStatus(later.wallets[0]), Memecoin.Tag(label: "Other (retired)", style: .neutral))
        XCTAssertNotNil(readCopy(merged(copyList, ["budget": NSNull(), "thresholds": NSNull()])))
        XCTAssertNotNil(readCopy(merged(copyList, ["thresholds": ["drop": ["drawdown_usd": NSNull()]]])))
    }

    func testCopyWalletListFailsClosedOnMalformedValues() {
        for bad: [String: Any] in [
            ["round_trips": "3"], ["round_trips": -1], ["address": "So1111111111111111111111111111111111111111O"],
            ["address": "So111111111111111111111111111"], ["status": "Followed"], ["net_pnl_usd": "abc"],
            ["changed_at": "yesterday"], ["changed_by": ""], ["disabled_by_owner": "no"], ["drop_reason": 3],
        ] {
            XCTAssertNil(readCopy(merged(copyList, ["wallets": [merged(copyWallet, bad)]])), "\(bad)")
        }
        XCTAssertNil(readCopy(copyList.filter { $0.key != "enabled" }))
        XCTAssertNil(readCopy(merged(copyList, ["thresholds": merged(thresholds, ["drop": ["losing_streak": "5"]])])))
        XCTAssertNil(readCopy(merged(copyList, ["thresholds": merged(thresholds, ["drop": ["drawdown_usd": "x"]])])))
        XCTAssertNil(readCopy(merged(copyList, ["budget": ["used": -1, "limit": 1, "throttled": false] as [String: Any]])))
        XCTAssertNil(readCopy(merged(copyList, ["wallets": Array(repeating: copyWallet, count: 201)])))
    }

    func testCopyWalletDetailIsOnlyTheAskedWallet() throws {
        let object = merged(copyWallet, ["signals": [copySignal]])
        let detail = try XCTUnwrap(decode(MemeCopyWalletDetail.self, object))
        XCTAssertTrue(Memecoin.valid(detail, address: wallet))
        XCTAssertEqual(detail.signals.count, 1)
        XCTAssertFalse(Memecoin.valid(detail, address: mint))
        XCTAssertNil(decode(MemeCopyWalletDetail.self, copyWallet))
        let badSignal = try XCTUnwrap(decode(MemeCopyWalletDetail.self, merged(copyWallet, ["signals": [merged(copySignal, ["mint": "0x1"])]])))
        XCTAssertFalse(Memecoin.valid(badSignal, address: wallet))
    }

    func testCopySignalsGuardAndView() throws {
        let list = try XCTUnwrap(decode(MemeCopySignals.self, ["signals": [copySignal, merged(copySignal, ["id": "s2", "side": "sell",
            "outcome": "entered", "skip_reason": NSNull(), "trip_id": "t1", "our_price_usd": "0.00125", "lateness_bps": 417])]] as [String: Any]))
        XCTAssertTrue(Memecoin.valid(list))
        XCTAssertEqual(Memecoin.copySignalView(list.signals[0]), Memecoin.CopySignalView(side: "Buy", outcome: "Skipped", reason: "Price moved up before our fill"))
        XCTAssertEqual(Memecoin.copySignalView(list.signals[1]), Memecoin.CopySignalView(side: "Sell", outcome: "Copied", reason: ""))
        let later = try XCTUnwrap(decode(MemeCopySignal.self, merged(copySignal, ["side": "swap", "outcome": "queued", "skip_reason": "future"])))
        XCTAssertTrue(Memecoin.valid(later))
        XCTAssertEqual(Memecoin.copySignalView(later), Memecoin.CopySignalView(side: "Other (swap)", outcome: "Other (queued)", reason: "Other (future)"))
        for bad: [String: Any] in [["id": ""], ["wallet": "abc"], ["mint": "0x1"], ["leader_price_usd": "1e3"], ["strategy_version": -1]] {
            XCTAssertFalse(decode(MemeCopySignal.self, merged(copySignal, bad)).map(Memecoin.valid) ?? false, "\(bad)")
        }
        XCTAssertNil(decode(MemeCopySignal.self, merged(copySignal, ["lateness_bps": "4"])))
    }

    func testCopyFiguresSitNextToCoresThresholds() throws {
        let list = try XCTUnwrap(readCopy(copyList))
        let w = list.wallets[0]
        XCTAssertEqual(Memecoin.copyFiguresText(Memecoin.copyFigures(w, list.thresholds)),
                       "Shadow signals 4 (probation needs 10) · Round trips 1,234 · Median hold 1.5 h (min 30 s) · Median lateness −0.25% (max 8%) · "
                       + "Copy net +$1.20 · Max drawdown $0.50 (drops at $100.00) · Losing streak 2 (drops at 5)")
        // Without thresholds the numbers stand alone; nothing is made up.
        let bare = Memecoin.copyFigures(w, nil)
        XCTAssertTrue(bare.allSatisfy { $0.limit == nil })
        XCTAssertEqual(bare.map(\.sign), [nil, nil, nil, nil, 1, nil, nil])
        XCTAssertEqual(Memecoin.copyProbationText(list.thresholds),
                       "A wallet on probation is followed after at least 10 shadow signals, a median return above 0%, a median lateness of at most 8%.")
        XCTAssertNil(Memecoin.copyProbationText(nil))
        XCTAssertEqual(Memecoin.copyBudgetText(.init(used: 1234, limit: 12000, throttled: true)), "1,234 of 12,000 RPC calls today · throttled")
        XCTAssertEqual(Memecoin.copyBudgetText(.init(used: 0, limit: 12000, throttled: false)), "0 of 12,000 RPC calls today")
    }

    func testCopyWordingStatusHoldAndUnits() throws {
        let w = try XCTUnwrap(readCopy(copyList)).wallets[0]
        XCTAssertEqual(Memecoin.copyWalletStatus(w), Memecoin.Tag(label: "Probation · shadow", style: .neutral))
        XCTAssertNil(Memecoin.copyWalletHold(w))
        let followed = try XCTUnwrap(readCopy(merged(copyList, ["wallets": [merged(copyWallet, ["status": "followed", "disabled_by_owner": true,
                                                                                                "changed_by": "claude"])]])))
        XCTAssertEqual(Memecoin.copyWalletStatus(followed.wallets[0]), Memecoin.Tag(label: "Followed", style: .accent))
        XCTAssertEqual(Memecoin.copyWalletHold(followed.wallets[0]), Memecoin.Tag(label: "Paused by Claude", style: .negative))
        let device = UUID().uuidString.lowercased()
        let mine = try XCTUnwrap(readCopy(merged(copyList, ["wallets": [merged(copyWallet, ["disabled_by_owner": true, "changed_by": device])]])))
        XCTAssertEqual(Memecoin.copyWalletHold(mine.wallets[0])?.label, "Disabled by you")
        XCTAssertEqual(Memecoin.copyChangedBy(device), "You")
        XCTAssertEqual(Memecoin.copyChangedBy("claude"), "Claude")
        XCTAssertEqual(Memecoin.copyChangedBy("profile"), "Profile")
        XCTAssertEqual(Memecoin.copyChangedBy("harvest"), "Discovery")
        XCTAssertEqual(Memecoin.copyChangedBy("copy-score"), "Daily scoring")
        XCTAssertEqual(Memecoin.copyChangedBy("seed"), "Core")
        XCTAssertEqual(Memecoin.copyChangedBy("score"), "Core")

        XCTAssertEqual(([nil, -1, 0, 59, 60, 90, 3599, 3600, 5400, 86_400, 129_600] as [Int?]).map(Memecoin.holdText),
                       ["—", "—", "0 s", "59 s", "1 min", "2 min", "60 min", "1 h", "1.5 h", "1 d", "1.5 d"])
        XCTAssertEqual(([nil, 0, 150, -25, 800] as [Int?]).map(Memecoin.signedBpsPct), ["—", "0%", "+1.5%", "−0.25%", "+8%"])
    }

    func testCopyPathsAndTheRealtimeHint() throws {
        XCTAssertEqual(Memecoin.copyWalletsPath, "/v1/trading/meme/copy/wallets")
        XCTAssertEqual(Memecoin.copySignalsPath, "/v1/trading/meme/copy/signals?limit=50")
        XCTAssertEqual(Memecoin.copyWalletPath(wallet), "/v1/trading/meme/copy/wallets/\(wallet)")
        for bad in ["", "../disable", "So11111111111111111111111111111111111111112/disable", "So111111111111111111111111111", String(repeating: "1", count: 45)] {
            XCTAssertNil(Memecoin.copyWalletPath(bad), bad)
        }
        XCTAssertTrue(RealtimeEvent.knownTypes.contains("trading.meme.copy_wallet_changed"))
        XCTAssertTrue(RealtimeEvent.hintTypes.contains("trading.meme.copy_wallet_changed"))
        for payload: [String: Any] in [[:], ["id": 5, "run": "x"]] {
            let event = try JSONDecoder().decode(RealtimeEvent.self, from: json([
                "protocol": 1, "epoch": UUID().uuidString, "sequence": 2, "event_id": UUID().uuidString,
                "type": "trading.meme.copy_wallet_changed", "payload": payload,
            ] as [String: Any]))
            XCTAssertEqual(event.type, "trading.meme.copy_wallet_changed")
        }
    }

    // MARK: Copy wallet disable and signed enable

    private let copyAt = Date(timeIntervalSince1970: 1_793_529_738) // 2026-11-01T10:42:18Z

    /// Same bytes as client-core `meme_copy_wallet_enable_v1_matches_golden_bytes`.
    func testCopyWalletEnableMessageMatchesTheClientCoreVector() throws {
        let device = try XCTUnwrap(UUID(uuidString: "ffeeddcc-bbaa-9988-7766-554433221100"))
        let nonce = (0..<32).map { String(format: "%02x", $0) }.joined()
        let message = try DeviceIdentityStore.memeCopyWalletEnableMessage(address: wallet, nonceHex: nonce, deviceId: device)
        XCTAssertEqual(message.hexEncodedString(),
            "6a61727669732d6d656d652d636f70792d77616c6c65742d656e61626c652d763100" + "2b"
            + "536f3131313131313131313131313131313131313131313131313131313131313131313131313131313132"
            + "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f" + "ffeeddccbbaa99887766554433221100")
        for (address, nonceHex) in [("", nonce), ("So1111111111111111111111111111111111111111O", nonce), ("So111111111111111111111111111", nonce),
                                    (String(repeating: "1", count: 45), nonce), (wallet, String(nonce.dropLast(2))), (wallet, "+0" + String(nonce.dropFirst(2)))] {
            XCTAssertThrowsError(try DeviceIdentityStore.memeCopyWalletEnableMessage(address: address, nonceHex: nonceHex, deviceId: device),
                                 "\(address) \(nonceHex)")
        }
    }

    func testACopyEnableChallengeIsCheckedBeforeAnyPrompt() throws {
        let nonce = String(repeating: "ab", count: 32)
        let good = try XCTUnwrap(decode(MemeCopyEnableChallenge.self, ["address": wallet, "nonce": nonce, "expires_at": "2026-11-01T10:47:00Z",
                                                                       "message": "meme-copy-wallet-enable-v1"]))
        XCTAssertNoThrow(try Memecoin.checkCopyEnableChallenge(good, address: wallet))
        let refusals: [(MemeCopyEnableChallenge, String)] = [
            (MemeCopyEnableChallenge(address: wallet, nonce: nonce, message: "meme-copy-wallet-enable-v2"), "Requires newer Core. Nothing was signed."),
            (MemeCopyEnableChallenge(address: mint, nonce: nonce, message: "meme-copy-wallet-enable-v1"), "Core sent a challenge for something else. Nothing was signed."),
            (MemeCopyEnableChallenge(address: wallet, nonce: "ab", message: "meme-copy-wallet-enable-v1"), "Core sent a challenge for something else. Nothing was signed."),
        ]
        for (challenge, text) in refusals {
            XCTAssertThrowsError(try Memecoin.checkCopyEnableChallenge(challenge, address: wallet)) { error in
                XCTAssertEqual((error as? LocalizedError)?.errorDescription, text)
            }
        }
    }

    func testCopyEnableRefusalsAreWordedPerStep() {
        XCTAssertEqual(Memecoin.copyEnableRefusal(503, enabling: false), "Copy is off, or Core cannot reach its database. Nothing was signed.")
        XCTAssertEqual(Memecoin.copyEnableRefusal(409, enabling: false), "This wallet is not disabled by you, so there is nothing to enable.")
        XCTAssertEqual(Memecoin.copyEnableRefusal(409, enabling: true), "The challenge expired or was used up. Nothing changed; try again.")
        XCTAssertEqual(Memecoin.copyEnableRefusal(401, enabling: true), "Core refused the signature. Nothing changed.")
        XCTAssertEqual(Memecoin.copyEnableRefusal(403, enabling: false), "This device may not approve a copy wallet enable.")
        XCTAssertEqual(Memecoin.copyEnableRefusal(429, enabling: true), "Too many copy wallet changes. Wait a minute, then try again.")
        // A 401 never ends the session: it comes back as a worded refusal.
        XCTAssertEqual(Memecoin.copyEnableError(JarvisAPIError.unauthorized, enabling: true) as? JarvisAPIError,
                       JarvisAPIError.rejected(status: 401, message: "Core refused the signature. Nothing changed."))
        XCTAssertEqual((Memecoin.copyEnableError(JarvisAPIError.unreachable, enabling: true) as? LocalizedError)?.errorDescription,
                       "No answer from the Home Node. It is unknown whether the enable arrived; reload before trying again.")
        XCTAssertEqual((Memecoin.copyEnableError(JarvisAPIError.invalidResponse, enabling: false) as? LocalizedError)?.errorDescription,
                       "Core sent a challenge this app cannot read. Nothing was signed.")
        XCTAssertTrue(Memecoin.copyEnableOutcome(.success(()), now: copyAt).ok)
        let refused = Memecoin.copyEnableOutcome(.failure(Memecoin.copyEnableError(JarvisAPIError.rejected(status: 409, message: nil), enabling: true)), now: copyAt)
        XCTAssertFalse(refused.ok)
        XCTAssertEqual(refused.message, "The challenge expired or was used up. Nothing changed; try again. Reload to see the current state.")
        // Enabling never changes the status: the success text claims no probation.
        let enabled = Memecoin.copyEnableOutcome(.success(()), now: copyAt).message
        XCTAssertTrue(enabled.hasSuffix("Your disable is cleared; enabling never promotes the wallet."))
        XCTAssertFalse(enabled.localizedCaseInsensitiveContains("probation"))
        // A refusal that already says to reload says it once.
        let unknown = Memecoin.copyEnableOutcome(.failure(Memecoin.copyEnableError(JarvisAPIError.unreachable, enabling: true)), now: copyAt)
        XCTAssertEqual(unknown.message, "No answer from the Home Node. It is unknown whether the enable arrived; reload before trying again.")
    }

    func testCopyEnableNotesNeverPromiseAPromotion() throws {
        func notes(_ overrides: [String: Any]) throws -> [String] {
            let w = try XCTUnwrap(decode(MemeCopyWallet.self, merged(copyWallet, overrides)))
            return Memecoin.copyEnableNotes(w)
        }
        let shadow = "It starts probation again in shadow mode: its shadow count resets, and it is copied again only after it passes probation anew."
        let only = "Enabling clears your disable only; it never promotes a wallet."
        XCTAssertEqual(try notes(["status": "followed"]), [only, shadow])
        XCTAssertEqual(try notes(["status": "probation"]), [only, shadow])
        XCTAssertEqual(try notes(["status": "candidate"]), [only, "It stays a candidate."])
        XCTAssertEqual(try notes(["status": "dropped"]), [only, "It stays dropped: enabling never brings a dropped wallet back."])
        XCTAssertEqual(try notes(["status": "retired"]), [only, "It keeps its status (Other (retired))."])
        XCTAssertEqual(try notes(["status": "followed", "changed_by": "claude"]),
                       ["Claude paused this wallet. Only you can resume it, here, with your device's signature.", only, shadow])
    }

    func testCopyDisableSucceedsOnlyOnConfirmationForThatWallet() throws {
        func answer(_ object: [String: Any]) throws -> MemeAnswer { try XCTUnwrap(decode(MemeAnswer.self, object)) }
        XCTAssertTrue(Memecoin.copyDisableOutcome(wallet, .success(try answer(["address": wallet, "disabled_by_owner": true])), now: copyAt).ok)
        XCTAssertFalse(Memecoin.copyDisableOutcome(wallet, .success(try answer(["address": mint, "disabled_by_owner": true])), now: copyAt).ok)
        XCTAssertFalse(Memecoin.copyDisableOutcome(wallet, .success(try answer(["address": wallet, "disabled_by_owner": false])), now: copyAt).ok)
        XCTAssertFalse(Memecoin.copyDisableOutcome(wallet, .success(try answer(["strategy_id": "a", "enabled": false])), now: copyAt).ok)
        let unsaved = Memecoin.copyDisableOutcome(wallet, .failure(JarvisAPIError.rejected(status: 503, message: nil)), now: copyAt)
        XCTAssertTrue(unsaved.unsaved)
        XCTAssertTrue(unsaved.message.contains("a restart would undo it"))
        XCTAssertTrue(Memecoin.copyDisableOutcome(wallet, .failure(JarvisAPIError.rejected(status: 404, message: nil)), now: copyAt).message
            .hasPrefix("Core has no copy wallet So11…1112"))
        XCTAssertTrue(Memecoin.copyDisableOutcome(wallet, .failure(JarvisAPIError.rejected(status: 429, message: nil)), now: copyAt).message
            .hasPrefix("Too many copy wallet changes"))
        XCTAssertTrue(Memecoin.copyDisableOutcome(wallet, .failure(JarvisAPIError.unauthorized), now: copyAt).message.contains("HTTP 401"))
        XCTAssertTrue(Memecoin.copyDisableOutcome(wallet, .failure(JarvisAPIError.unreachable), now: copyAt).message
            .contains("unknown whether the disable arrived"))
    }
}
