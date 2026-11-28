import Foundation

// Jarvis's memory: the facts Core keeps about the owner, as in desktop memory.ts. Core's
// contract, the answer checks, paging and the fixed owner-facing wording.
//
//   GET    /v1/memories?limit=50&before=<cursor>  -> { memories: [Fact], next_before? }
//          newest-changed first; next_before only when older facts exist
//   PATCH  /v1/memories/{id}?expected_revision=N  {text, sensitivity} -> Fact
//   DELETE /v1/memories/{id}                      -> { deleted: true }
//
// 503 {"error":"memory is not enabled"} means the Home Node has memory off; a Core without
// the routes answers 404 or 405. Fact text is plain text: never rendered as markup or links.

struct MemoryFact: Decodable, Equatable, Identifiable {
    enum Author: String, Decodable { case jarvis, owner }

    let id: String
    let text: String
    let sensitivity: Int
    let created_by: Author
    let revision: Int
    let created_at: String
    let updated_at: String

    private enum Keys: String, CodingKey { case id, text, sensitivity, created_by, revision, created_at, updated_at }

    /// Fails on anything off, which fails the whole page.
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        id = try c.decode(String.self, forKey: .id)
        text = try c.decode(String.self, forKey: .text)
        sensitivity = try c.decode(Int.self, forKey: .sensitivity)
        created_by = try c.decode(Author.self, forKey: .created_by)
        revision = try c.decode(Int.self, forKey: .revision)
        created_at = try c.decode(String.self, forKey: .created_at)
        updated_at = try c.decode(String.self, forKey: .updated_at)
        guard Crypto.isId(id), !text.isEmpty, text.unicodeScalars.count <= Memory.maxText, Memory.isSensitivity(sensitivity),
              revision >= 0, Crypto.isTime(created_at), Crypto.isTime(updated_at) else {
            throw DecodingError.dataCorruptedError(forKey: .id, in: c, debugDescription: "not a memory fact")
        }
    }

    var isPrivate: Bool { sensitivity >= Memory.privateFrom }
}

/// The facts on screen and Core's cursor for older ones. `next` is nil when Core sent none
/// or one that is not a valid cursor: both mean "no more pages".
struct MemoryFacts: Decodable, Equatable {
    var rows: [MemoryFact]
    var next: String?

    private enum Keys: String, CodingKey { case memories, next_before }

    init(rows: [MemoryFact], next: String? = nil) {
        self.rows = rows
        self.next = next
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        let rows = try c.decode([MemoryFact].self, forKey: .memories)
        guard rows.count <= Memory.pageMax else {
            throw DecodingError.dataCorruptedError(forKey: .memories, in: c, debugDescription: "too many facts")
        }
        self.rows = Memory.unseen(rows, over: [])
        next = (try? c.decodeIfPresent(String.self, forKey: .next_before)).flatMap { Memecoin.isCursor($0) ? $0 : nil }
    }
}

/// The PATCH body: always both fields.
struct MemoryEdit: Encodable, Equatable {
    let text: String
    let sensitivity: Int
}

struct MemoryEditIssue: Error, Equatable { let message: String }

enum Memory {
    static let path = "/v1/memories"
    static let maxText = 300
    /// Facts in one answer at most (Core's limit cap).
    static let pageMax = 100
    /// Facts per page asked of Core.
    static let pageSize = 50
    /// Facts kept on screen across "Load older" pages (Core keeps 200 per owner).
    static let cap = 500
    /// From this sensitivity on a fact is private: only the Home Node's local brain uses it.
    static let privateFrom = 9
    static let sensitivities = Array(1...10)

    static func isSensitivity(_ value: Int) -> Bool { sensitivities.contains(value) }

    /// The first page, or an older one from a cursor Core sent; nil for anything else.
    static func listPath(before: String? = nil) -> String? {
        let first = "\(path)?limit=\(pageSize)"
        guard let before else { return first }
        guard Memecoin.isCursor(before),
              let cursor = before.addingPercentEncoding(withAllowedCharacters: CharacterSet(charactersIn: "-._~").union(.alphanumerics))
        else { return nil }
        return "\(first)&before=\(cursor)"
    }

    static func factPath(_ id: String) -> String? { Crypto.isId(id) ? "\(path)/\(id)" : nil }

    // MARK: Paging

    /// Facts whose id is not shown yet, each once.
    static func unseen(_ rows: [MemoryFact], over have: [MemoryFact]) -> [MemoryFact] {
        var seen = Set(have.map(\.id))
        return rows.filter { seen.insert($0.id).inserted }
    }

    /// Append the older page fetched with cursor `before`, only while that cursor is still
    /// the shown one (a reload may have moved on). Facts already shown are dropped; at the
    /// cap paging stops.
    static func append(_ have: MemoryFacts, before: String, page: MemoryFacts) -> MemoryFacts {
        guard have.next == before else { return have }
        let rows = Array((have.rows + unseen(page.rows, over: have.rows)).prefix(cap))
        return MemoryFacts(rows: rows, next: rows.count >= cap ? nil : page.next)
    }

    static func capped(_ facts: MemoryFacts) -> Bool { facts.rows.count >= cap }

    // MARK: Edit

    static let textRule = "A fact is one line of 1 to 300 visible characters."

    /// The PATCH body (trimmed text and the sensitivity, always both), or why it cannot be sent.
    static func edit(text: String, sensitivity: Int) -> Result<MemoryEdit, MemoryEditIssue> {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard Roadmaps.validText(trimmed, max: maxText) else { return .failure(MemoryEditIssue(message: textRule)) }
        guard isSensitivity(sensitivity) else { return .failure(MemoryEditIssue(message: "Sensitivity must be 1 to 10.")) }
        return .success(MemoryEdit(text: trimmed, sensitivity: sensitivity))
    }

    // MARK: Failures

    enum Failure: Equatable { case off, noApi, unreachable, signin, failed }

    /// A failed read or write.
    static func failure(_ error: Error) -> Failure {
        if Jobs.isNetwork(error) { return .unreachable }
        switch error as? JarvisAPIError {
        case .unauthorized?: return .signin
        case let .rejected(status, message)?:
            if status == 404 || status == 405 { return .noApi }
            return status == 503 && message == "memory is not enabled" ? .off : .failed
        default: return .failed
        }
    }

    static let offTitle = "Memory is off"
    static let offDetail = "Enable JARVIS_MEMORY_ENABLED on the Home Node to let Jarvis keep facts about you."
    static let noApiTitle = "This Core has no memory store yet"
    static let noApiDetail = "Update Core on your Home Node to see and edit what Jarvis remembers."

    static func failureText(_ failure: Failure) -> String {
        switch failure {
        case .off: "\(offTitle). \(offDetail)"
        case .noApi: "\(noApiTitle). \(noApiDetail)"
        case .unreachable: "No answer from your Home Node. Check the connection."
        case .signin: "Your session is not valid. Sign in again from Settings."
        case .failed: "Core returned an answer this app does not understand, or an error. Try again later."
        }
    }

    /// Core's fixed refusals of an edit (400), shown as Core words them. Any other text from
    /// Core is never shown.
    static let refusals = [
        "sensitivity must be 1 to 10",
        "a fact is one line of 1 to 300 visible characters",
        "a fact holds no markup or links",
        "memory never keeps passwords, keys, tokens or seed phrases",
        "a fact needs visible words and fewer special letters",
    ]

    private static func sentence(_ text: String) -> String { "\(text.prefix(1).uppercased())\(text.dropFirst())." }

    static let changedText = "This fact changed meanwhile, so your edit was not saved. The list is reloaded: check the fact and edit it again."
    static let duplicateText = "Jarvis already has this fact saved."
    static let goneText = "This fact is gone. The list is reloaded."
    static let refusedText = "Core refused this edit. Check the text and try again."
    static let saved = "Saved."
    static let deleted = "Deleted."
    static let deleteConfirm = "Delete this fact? Jarvis forgets it."

    /// After a failed edit: the message, and whether the list must reload (and the editor
    /// close) because the fact is not what was edited any more.
    static func editFailure(_ error: Error) -> (message: String, reload: Bool) {
        if Jobs.isNetwork(error) {
            return ("No answer from your Home Node. It is unknown whether the edit was saved; reloaded to check.", true)
        }
        guard case let .rejected(status, message)? = error as? JarvisAPIError else {
            return ("Not saved. \(failureText(failure(error)))", false)
        }
        switch status {
        case 409: return message == "this fact is saved already" ? (duplicateText, false) : (changedText, true)
        case 404: return (goneText, true)
        case 400: return (message.flatMap { refusals.contains($0) ? sentence($0) : nil } ?? refusedText, false)
        case 413: return (textRule, false)
        default: return ("Not saved. \(failureText(failure(error)))", false)
        }
    }

    /// The notice after a failed delete; nil when the fact is already gone.
    static func deleteFailureText(_ error: Error) -> String? {
        if Jobs.status(error) == 404 { return nil }
        if Jobs.isNetwork(error) { return "No answer from your Home Node. It is unknown whether the fact was deleted; reloaded to check." }
        return "Not deleted. \(failureText(failure(error)))"
    }

    // MARK: Wording

    static func authorText(_ fact: MemoryFact) -> String { fact.created_by == .jarvis ? "Saved by Jarvis" : "Saved by you" }

    static func updatedText(_ fact: MemoryFact, now: Date) -> String {
        let when = relativeTime(fact.updated_at, now: now)
        return "Updated \(when.isEmpty ? "at an unknown time" : when)"
    }

    static func metaText(_ fact: MemoryFact, now: Date) -> String {
        ["Sensitivity \(fact.sensitivity)/10", authorText(fact), updatedText(fact, now: now)].joined(separator: " · ")
    }

    static func sensitivityLabel(_ n: Int) -> String { n == 1 ? "1 (not sensitive)" : n == 10 ? "10 (very sensitive)" : String(n) }

    static let privateNote =
        "Facts with sensitivity \(privateFrom) or 10 are private: only the local brain on your Home Node uses them, never a cloud model."
    static let emptyTitle = "Nothing saved yet"
    static let emptyDetail = "When you tell Jarvis something worth keeping, it shows here."
    static let capText = "Showing the newest 500 facts."
}
