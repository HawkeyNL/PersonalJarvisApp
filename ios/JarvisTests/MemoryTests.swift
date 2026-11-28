import XCTest
@testable import Jarvis

/// Mirrors desktop/tests/memory.test.mjs.
final class MemoryTests: XCTestCase {
    private func id(_ n: Int) -> String { "0190a1b2-c3d4-7e5f-8a9b-\(String(format: "%012d", n))" }

    private func fact(_ n: Int, _ overrides: [String: Any] = [:]) -> [String: Any] {
        ([
            "id": id(n), "text": "Fact \(n)", "sensitivity": 3, "created_by": "jarvis", "source_conversation_id": NSNull(), "revision": 1,
            "created_at": "2026-11-20T10:00:00Z", "updated_at": "2026-11-27T10:00:00Z",
        ] as [String: Any]).merging(overrides) { $1 }
    }

    private func decode<T: Decodable>(_ object: Any, as type: T.Type = T.self) throws -> T {
        try JSONDecoder().decode(T.self, from: JSONSerialization.data(withJSONObject: object))
    }

    private func page(_ ns: [Int], _ next: Any? = nil) throws -> MemoryFacts {
        var body: [String: Any] = ["memories": ns.map { fact($0) }]
        if let next { body["next_before"] = next }
        return try decode(body)
    }

    private func rejected(_ status: Int, _ message: String? = nil) -> JarvisAPIError { .rejected(status: status, message: message) }

    func testFactReadsAndFailsClosed() throws {
        let read: MemoryFact = try decode(fact(1))
        XCTAssertEqual(read.id, id(1))
        XCTAssertEqual(read.text, "Fact 1")
        XCTAssertEqual(read.sensitivity, 3)
        XCTAssertEqual(read.created_by, .jarvis)
        XCTAssertEqual(read.revision, 1)
        let bad: [[String: Any]] = [
            ["id": "x"], ["text": ""], ["text": String(repeating: "a", count: 301)], ["text": 5], ["sensitivity": 0], ["sensitivity": 11],
            ["sensitivity": 2.5], ["sensitivity": "9"], ["created_by": "web"], ["revision": -1], ["revision": "1"], ["updated_at": "soon"],
        ]
        for overrides in bad {
            XCTAssertThrowsError(try decode(fact(1, overrides), as: MemoryFact.self), "\(overrides)")
        }
        XCTAssertNoThrow(try decode(fact(1, ["text": String(repeating: "é", count: 300), "sensitivity": 10, "created_by": "owner"]),
                                    as: MemoryFact.self))
    }

    func testPageCursorAndBadRows() throws {
        XCTAssertEqual(try page([1, 2], "MjAyNi0xMS0yNlQx:Mw.~_-").next, "MjAyNi0xMS0yNlQx:Mw.~_-")
        XCTAssertNil(try page([1]).next)
        let bads: [Any] = ["", "a b", "a/b", "a&before=x", String(repeating: "x", count: 129), 5, NSNull()]
        for bad in bads {
            XCTAssertNil(try page([1], bad).next, "\(bad)")
        }
        XCTAssertThrowsError(try decode(["memories": [fact(1), ["id": "x"]]], as: MemoryFacts.self))
        XCTAssertThrowsError(try decode(["memories": (0...100).map { fact($0) }], as: MemoryFacts.self))
        XCTAssertThrowsError(try decode(["next_before": "abc"], as: MemoryFacts.self))
        XCTAssertEqual(try page([]), MemoryFacts(rows: [], next: nil))
        // A repeated id within one page shows once.
        XCTAssertEqual(try page([1, 1, 2]).rows.map(\.id), [id(1), id(2)])
    }

    func testListPathSendsOnlyCursorsCoreSent() {
        XCTAssertEqual(Memory.listPath(), "/v1/memories?limit=50")
        XCTAssertEqual(Memory.listPath(before: "MjAy:Mw.~_-"), "/v1/memories?limit=50&before=MjAy%3AMw.~_-")
        for bad in ["", "a b", "a&before=x", String(repeating: "x", count: 129), "é"] { XCTAssertNil(Memory.listPath(before: bad), bad) }
        XCTAssertEqual(Memory.factPath(id(1)), "/v1/memories/\(id(1))")
        XCTAssertNil(Memory.factPath("../x"))
    }

    func testOlderPagesAppendWithoutDuplicatesOnlyOnTheShownCursor() throws {
        let first = try page([1, 2], "c1")
        let next = Memory.append(first, before: "c1", page: try page([2, 3], "c2"))
        XCTAssertEqual(next.rows.map(\.id), [id(1), id(2), id(3)])
        XCTAssertEqual(next.next, "c2")
        // A reload moved the cursor on: the late page is dropped.
        XCTAssertEqual(Memory.append(next, before: "c1", page: try page([9])), next)
        XCTAssertNil(Memory.append(next, before: "c2", page: try page([4])).next)
    }

    func testPagingStopsAtTheCap() throws {
        let big = MemoryFacts(rows: try (0..<(Memory.cap - 1)).map { try decode(fact($0), as: MemoryFact.self) }, next: "c")
        let full = Memory.append(big, before: "c", page: try page([Memory.cap, Memory.cap + 1], "d"))
        XCTAssertEqual(full.rows.count, Memory.cap)
        XCTAssertNil(full.next)
        XCTAssertTrue(Memory.capped(full))
        XCTAssertFalse(Memory.capped(big))
    }

    func testPrivateFromNineAndWhoSavedIt() throws {
        XCTAssertEqual(Memory.privateFrom, 9)
        XCTAssertFalse(try decode(fact(1, ["sensitivity": 8]), as: MemoryFact.self).isPrivate)
        XCTAssertTrue(try decode(fact(1, ["sensitivity": 9]), as: MemoryFact.self).isPrivate)
        XCTAssertTrue(try decode(fact(1, ["sensitivity": 10]), as: MemoryFact.self).isPrivate)
        let jarvis: MemoryFact = try decode(fact(1))
        XCTAssertEqual(Memory.authorText(jarvis), "Saved by Jarvis")
        XCTAssertEqual(Memory.authorText(try decode(fact(1, ["created_by": "owner"]))), "Saved by you")
        let now = parseCoreDate("2026-11-27T12:00:00Z")!
        XCTAssertEqual(Memory.metaText(jarvis, now: now), "Sensitivity 3/10 · Saved by Jarvis · Updated 2h ago")
    }

    func testEditAlwaysSendsTrimmedTextAndSensitivity() throws {
        XCTAssertEqual(try Memory.edit(text: "  Likes tea  ", sensitivity: 9).get(), MemoryEdit(text: "Likes tea", sensitivity: 9))
        let body = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(MemoryEdit(text: "Likes tea", sensitivity: 9)))
            as? [String: Any])
        XCTAssertEqual(body.keys.sorted(), ["sensitivity", "text"])
        XCTAssertEqual(body["text"] as? String, "Likes tea")
        XCTAssertEqual(body["sensitivity"] as? Int, 9)
        for text in ["", "   ", "a\nb", "a\u{200B}b", String(repeating: "a", count: 301)] {
            guard case let .failure(issue) = Memory.edit(text: text, sensitivity: 3) else { return XCTFail(text) }
            XCTAssertEqual(issue.message, Memory.textRule)
        }
        for s in [0, 11] {
            guard case .failure = Memory.edit(text: "ok", sensitivity: s) else { return XCTFail(String(s)) }
        }
    }

    func testReadFailures() {
        XCTAssertEqual(Memory.failure(rejected(503, "memory is not enabled")), .off)
        XCTAssertEqual(Memory.failure(rejected(503, "busy")), .failed)
        XCTAssertEqual(Memory.failure(rejected(404)), .noApi)
        XCTAssertEqual(Memory.failure(rejected(405)), .noApi)
        XCTAssertEqual(Memory.failure(JarvisAPIError.unauthorized), .signin)
        XCTAssertEqual(Memory.failure(JarvisAPIError.unreachable), .unreachable)
        XCTAssertEqual(Memory.failure(JarvisAPIError.timedOut), .unreachable)
        XCTAssertEqual(Memory.failure(rejected(500, "internal error")), .failed)
        XCTAssertEqual(Memory.failure(JarvisAPIError.invalidResponse), .failed)
        XCTAssertTrue(Memory.failureText(.off).hasPrefix(Memory.offTitle))
        XCTAssertTrue(Memory.failureText(.off).contains("JARVIS_MEMORY_ENABLED"))
        XCTAssertTrue(Memory.failureText(.noApi).contains("no memory store yet"))
    }

    private func assertEdit(_ error: Error, _ message: String, reload: Bool, line: UInt = #line) {
        let out = Memory.editFailure(error)
        XCTAssertEqual(out.message, message, line: line)
        XCTAssertEqual(out.reload, reload, line: line)
    }

    func testEditFailures() {
        assertEdit(rejected(409, "memory fact changed meanwhile"), Memory.changedText, reload: true)
        assertEdit(rejected(409, "this fact is saved already"), "Jarvis already has this fact saved.", reload: false)
        assertEdit(rejected(404, "not found"), Memory.goneText, reload: true)
        assertEdit(rejected(400, "a fact holds no markup or links"), "A fact holds no markup or links.", reload: false)
        XCTAssertEqual(Memory.editFailure(rejected(400, "memory never keeps passwords, keys, tokens or seed phrases")).message,
                       "Memory never keeps passwords, keys, tokens or seed phrases.")
        XCTAssertEqual(Memory.editFailure(rejected(400, "sensitivity must be 1 to 10")).message, "Sensitivity must be 1 to 10.")
        XCTAssertEqual(Memory.editFailure(rejected(400, "a fact needs visible words and fewer special letters")).message,
                       "A fact needs visible words and fewer special letters.")
        // Unknown server text is never shown as is.
        XCTAssertEqual(Memory.editFailure(rejected(400, "<b>owned</b>")).message, Memory.refusedText)
        XCTAssertEqual(Memory.editFailure(rejected(400)).message, Memory.refusedText)
        XCTAssertFalse(Memory.editFailure(rejected(500, "<b>owned</b>")).message.contains("owned"))
        XCTAssertEqual(Memory.editFailure(rejected(413)).message, Memory.textRule)
        XCTAssertTrue(Memory.editFailure(JarvisAPIError.unreachable).reload)
        XCTAssertTrue(Memory.editFailure(rejected(503, "memory is not enabled")).message.hasPrefix("Not saved. Memory is off"))
    }

    func testDeleteFailures() {
        XCTAssertNil(Memory.deleteFailureText(rejected(404, "not found")))
        XCTAssertTrue(Memory.deleteFailureText(JarvisAPIError.unreachable)?.contains("unknown whether the fact was deleted") == true)
        XCTAssertTrue(Memory.deleteFailureText(rejected(500, "internal error"))?.hasPrefix("Not deleted.") == true)
    }

    func testMemoryChangedIsAKnownHintWhosePayloadIsNotRead() throws {
        XCTAssertTrue(RealtimeEvent.knownTypes.contains("memory.changed"))
        let payloads: [[String: Any]] = [["id": id(1), "revision": 2], ["id": "not-a-uuid", "revision": NSNull()]]
        for payload in payloads {
            let event: RealtimeEvent = try decode([
                "protocol": 1, "epoch": UUID().uuidString, "sequence": 2, "event_id": UUID().uuidString,
                "type": "memory.changed", "payload": payload,
            ])
            XCTAssertEqual(event.type, "memory.changed")
            XCTAssertNil(event.payload.id)
        }
    }
}
