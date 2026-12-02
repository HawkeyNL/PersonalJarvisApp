import CryptoKit
import Foundation

struct AccountStatus: Decodable, Equatable {
    let protocolVersion: Int
    let passwordRequired: Bool
    let bootstrapRequired: Bool
    enum CodingKeys: String, CodingKey {
        case protocolVersion = "protocol"
        case passwordRequired = "password_required"
        case bootstrapRequired = "bootstrap_required"
    }
}

struct FirstDeviceResponse: Decodable {
    let deviceId: UUID
    enum CodingKeys: String, CodingKey { case deviceId = "device_id" }
}

// Client-local mirrors of the current v1 API. Replace these with generated or
// shared contract types once Jarvis publishes an authoritative mobile schema.

struct EnrollmentRequest: Encodable, Equatable {
    let name: String
    let platform: String
    let publicKey: String
    var password: String? = nil

    enum CodingKeys: String, CodingKey {
        case name, platform, password
        case publicKey = "public_key"
    }
}

struct PairingRequestResponse: Decodable, Equatable {
    let requestId: UUID
    let nonce: String
    let expiresAt: Int64

    enum CodingKeys: String, CodingKey {
        case requestId = "request_id"
        case nonce
        case expiresAt = "expires_at"
    }
}

struct PairingStatusResponse: Decodable, Equatable {
    enum Status: String, Decodable, Equatable {
        case pending, approved, denied, expired
    }

    let status: Status
    let deviceId: UUID?

    enum CodingKeys: String, CodingKey {
        case status
        case deviceId = "device_id"
    }
}

/// `GET /v1/auth/pairing/requests`. Fields after `expires_at` are absent from
/// Cores before the pairing-details release; the candidate details are
/// unauthenticated hints. Display `PairingFingerprint.verified`, never the
/// server's fingerprint fields.
struct PairingApprovalList: Decodable { let requests: [PairingApprovalItem] }

struct PairingApprovalItem: Decodable, Identifiable, Equatable {
    let id: UUID
    let device_name: String
    let platform: String
    let fingerprint: String
    let nonce: String
    let candidate_public_key: String
    let created_at: Int64
    let expires_at: Int64
    var fingerprint_full: String? = nil
    var ip: String? = nil
    var user_agent: String? = nil
    var app_version: String? = nil
    var model: String? = nil
}

/// `GET /v1/auth/unlock/pending`: other devices of this account waiting to be unlocked.
struct UnlockRequestList: Decodable { let requests: [UnlockRequestItem] }

struct UnlockRequestItem: Decodable, Identifiable, Equatable {
    let id: UUID
    let device_name: String
    let platform: String
    let nonce: String
    let created_at: Int64
}

struct ChallengeRequest: Encodable, Equatable {
    let deviceId: UUID

    enum CodingKeys: String, CodingKey { case deviceId = "device_id" }
}

struct ChallengeResponse: Decodable, Equatable {
    let challengeId: UUID
    let nonce: String

    enum CodingKeys: String, CodingKey {
        case challengeId = "challenge_id"
        case nonce
    }
}

struct LoginRequest: Encodable, Equatable {
    let deviceId: UUID
    let challengeId: UUID
    let signature: String
    var password: String? = nil

    enum CodingKeys: String, CodingKey {
        case deviceId = "device_id"
        case challengeId = "challenge_id"
        case signature, password
    }
}

struct LoginResponse: Decodable, Equatable {
    let token: String
    let expiresAt: Int64

    enum CodingKeys: String, CodingKey {
        case token
        case expiresAt = "expires_at"
    }
}

struct AuthenticatedIdentity: Decodable, Equatable {
    let userId: UUID
    let deviceId: UUID

    enum CodingKeys: String, CodingKey {
        case userId = "user_id"
        case deviceId = "device_id"
    }
}

struct ConversationSummary: Decodable, Identifiable, Equatable {
    let id: UUID
    let title: String
    let updatedAt: String

    enum CodingKeys: String, CodingKey {
        case id, title
        case updatedAt = "updated_at"
    }
}

struct ConversationListResponse: Decodable, Equatable {
    let conversations: [ConversationSummary]
}

struct ConversationMessage: Decodable, Identifiable, Equatable {
    let role: String
    let content: String
    let model: String?
    let at: String
    var canonicalId: String? = nil
    /// Chat photo ids, fetched with the session token.
    var attachments: [String]? = nil

    enum CodingKeys: String, CodingKey { case role, content, model, at, attachments; case canonicalId = "id" }

    var id: String { canonicalId ?? "\(at)-\(role)-\(content)" }
    var isAssistant: Bool { role == "assistant" || role == "jarvis" }
    /// Core stores a Research answer with model "web:<model>".
    var isWeb: Bool { model?.hasPrefix("web:") == true }
}

/// A web answer ends with a "Sources:" (or "Bronnen:") list of https URLs, bare or
/// titled as `[Title](url)`.
enum WebAnswer {
    /// One Sources entry: an https URL and the plain-text title Core's research gave it.
    struct Source: Equatable, Hashable {
        let url: URL
        var title: String? = nil
        /// The host without "www.", for a link card.
        var host: String { (url.host ?? "").replacingOccurrences(of: "^www\\.", with: "", options: .regularExpression) }
        /// The path, shortened to 40 characters; empty for "/".
        var shortPath: String {
            let path = URLComponents(url: url, resolvingAgainstBaseURL: false)?.percentEncodedPath ?? ""
            if path == "/" { return "" }
            return path.count > 40 ? String(path.prefix(39)) + "…" : path
        }
    }

    /// The answer without its trailing Sources list, and that list's distinct https
    /// sources (the first of a URL wins).
    /// Core's rule: the last line that, without `# * _ :` and spaces, reads Sources.
    static func split(_ text: String) -> (body: String, sources: [Source]) {
        let lines = text.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline)
        let label = CharacterSet(charactersIn: "#*_: ")
        guard let header = lines.lastIndex(where: {
            ["sources", "bronnen"].contains($0.trimmingCharacters(in: .whitespaces).trimmingCharacters(in: label).lowercased())
        }) else { return (text, []) }
        let body = lines[..<header].joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
        var seen = Set<URL>()
        return (body, lines[(header + 1)...].compactMap(httpsSource).filter { seen.insert($0.url).inserted })
    }

    /// One https URL with an ASCII host and no user info, bare or titled, like Core's Sources
    /// filter. A non-ASCII (IDN) host is refused, as on Android, so a look-alike host never
    /// shows on a card.
    static func httpsSource(_ line: Substring) -> Source? {
        let candidate = line.trimmingCharacters(in: .whitespaces).drop(while: { $0 == "-" || $0 == "*" }).drop(while: \.isWhitespace)
        let titled = titledLink(candidate)
        let text = titled?.url ?? candidate
        guard !text.isEmpty, !text.contains(where: \.isWhitespace),
              let url = URL(string: String(text)), url.scheme?.lowercased() == "https",
              url.host?.isEmpty == false, url.host?.allSatisfy(\.isASCII) == true, url.user == nil, url.password == nil,
              var components = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return nil }
        components.scheme = "https"
        return components.url.map { Source(url: $0, title: titled?.title) }
    }

    /// A whole `[Title](url)` line, like Core: a plain title of 1 to 120 characters
    /// without brackets, parentheses, control or invisible format characters. The
    /// title is only ever shown as verbatim text.
    private static func titledLink(_ candidate: Substring) -> (title: String, url: Substring)? {
        guard candidate.hasPrefix("["), candidate.hasSuffix(")"), let end = candidate.range(of: "](") else { return nil }
        let title = candidate[candidate.index(after: candidate.startIndex)..<end.lowerBound]
        let plain = (1...120).contains(title.unicodeScalars.count) && !title.unicodeScalars.contains {
            "[]()".unicodeScalars.contains($0) || $0.properties.generalCategory == .control || invisibleFormat($0)
        }
        return plain ? (String(title), candidate[end.upperBound..<candidate.index(before: candidate.endIndex)]) : nil
    }

    /// Bidi controls, zero-width, fillers, variation selectors, line/paragraph separators,
    /// tags and other invisible characters: exactly Core's validation::no_hidden_chars list
    /// (control characters are checked apart). A title could hide or reorder text with them.
    private static func invisibleFormat(_ scalar: Unicode.Scalar) -> Bool {
        switch scalar.value {
        case 0x00AD, 0x034F, 0x061C, 0x115F, 0x1160, 0x180E, 0x200B...0x200F, 0x2028...0x202E,
             0x2060...0x2069, 0x3164, 0xFE00...0xFE0F, 0xFEFF, 0xFFF9...0xFFFB, 0xE0000...0xE007F: return true
        default: return false
        }
    }

    /// A run that starts right after a finished Jarvis reply, with no new question
    /// in between, is one Core started itself: its automatic web search.
    static func startsAfterReply(_ messages: [ConversationMessage]) -> Bool {
        guard let last = messages.last else { return false }
        return last.isAssistant && !last.content.isEmpty
    }
}

struct ConversationResponse: Decodable, Equatable {
    let id: UUID
    let title: String
    let messages: [ConversationMessage]
    let assistantRunning: Bool?
    /// Its photos that still exist; absent on an older Core.
    var photos: [PhotoMeta]? = nil
    enum CodingKeys: String, CodingKey {
        case id, title, messages, photos
        case assistantRunning = "assistant_running"
    }
}

struct ChatTurn: Encodable, Equatable {
    let role: String
    let content: String
}

struct ChatRequest: Encodable, Equatable {
    let messages: [ChatTurn]
    let conversationId: UUID?

    enum CodingKeys: String, CodingKey {
        case messages
        case conversationId = "conversation_id"
    }
}

struct ChatResponse: Decodable, Equatable {
    let reply: String
    let model: String?
    let stopReason: String?
    let conversationId: UUID
    let conversationTitle: String
    let newTopic: Bool

    enum CodingKeys: String, CodingKey {
        case reply, model
        case stopReason = "stop_reason"
        case conversationId = "conversation_id"
        case conversationTitle = "conversation_title"
        case newTopic = "new_topic"
    }
}

struct APIErrorBody: Decodable {
    let error: String?
    let hint: String?
    var code: String? = nil
    /// A 429's wait, on Core's crypto refresh.
    var retry_after_secs: Int? = nil
}

// Read-only subset of /v1/system/registry used by the Resources, Health and
// Integrations pages. Older Cores omit brains.
struct HomeNodeRegistry: Decodable {
    let host: Host
    let liveHost: LiveHost?
    let software: [Software]
    let brains: [Brain]?
    // Newer and display-only (Integrations): a value that does not fit reads as absent or
    // is skipped, so it never fails the registry that Health and Settings also read.
    /// The model catalog Core probed; set up means a key or local install exists.
    let models: ModelCatalog?
    private let activeBrainText: LenientText?
    var activeBrain: String? { activeBrainText?.value.map { String($0.prefix(64)) } }

    enum CodingKeys: String, CodingKey {
        case host, software, brains, models
        case liveHost = "live_host"
        case activeBrainText = "active_brain"
    }

    /// The catalog entries that fit, at most 500; anything but a list is empty.
    struct ModelCatalog: Decodable {
        let entries: [CatalogModel]

        init(from decoder: Decoder) throws {
            var entries: [CatalogModel] = []
            if var list = try? decoder.unkeyedContainer() {
                while !list.isAtEnd, entries.count < 500 {
                    if let entry = try? list.decode(CatalogModel.self) { entries.append(entry) }
                    // A failed decode does not advance the list; this always does.
                    else if (try? list.decode(Skipped.self)) == nil { break }
                }
            }
            self.entries = entries
        }

        private struct Skipped: Decodable { init(from decoder: Decoder) throws {} }
    }

    /// One catalog model; only its id is required.
    struct CatalogModel: Decodable {
        let id: String
        let backend: String
        let modelClass: String
        let cost: String
        let available: Bool

        enum CodingKeys: String, CodingKey { case id, backend, cost, available; case modelClass = "class" }

        init(from decoder: Decoder) throws {
            let container = try decoder.container(keyedBy: CodingKeys.self)
            id = String(try container.decode(String.self, forKey: .id).prefix(200))
            let text = { (key: CodingKeys) in String(((try? container.decode(String.self, forKey: key)) ?? "").prefix(64)) }
            backend = text(.backend)
            modelClass = text(.modelClass)
            cost = text(.cost)
            available = (try? container.decode(Bool.self, forKey: .available)) ?? false
        }
    }

    struct Brain: Decodable {
        let id: String
        let label: String
        let cost: String
        let available: Bool
        let note: String?
    }

    struct Host: Decodable {
        let os: String
        let arch: String
        let cpu: String
        let cpuCores: Int
        let memTotalGB: Double
        let gpu: String

        enum CodingKeys: String, CodingKey {
            case os, arch, cpu, gpu
            case cpuCores = "cpu_cores"
            case memTotalGB = "mem_total_gb"
        }
    }

    struct LiveHost: Decodable {
        let sampledAt: Int64
        let cpuPercent: Double?
        let memoryTotalBytes: Int64
        let memoryUsedBytes: Int64
        let uptimeSeconds: Int64

        enum CodingKeys: String, CodingKey {
            case sampledAt = "sampled_at"
            case cpuPercent = "cpu_percent"
            case memoryTotalBytes = "memory_total_bytes"
            case memoryUsedBytes = "memory_used_bytes"
            case uptimeSeconds = "uptime_seconds"
        }
    }

    struct Software: Decodable {
        let name: String
        let present: Bool
        let version: String?
        let detail: String?
    }
}

// Owner-only reads for the hub and node pages (same routes as the desktop
// app). Fields the UI can live without are optional so that one missing value
// does not hide a whole page.

struct DeviceListResponse: Decodable { let devices: [LinkedDevice] }

/// An optional display string: any other JSON value reads as nil instead of failing the
/// surrounding answer.
struct LenientText: Decodable {
    let value: String?
    init(from decoder: Decoder) throws { value = try? decoder.singleValueContainer().decode(String.self) }
}

struct LinkedDevice: Decodable, Identifiable {
    let id: String
    let name: String
    let platform: String
    let status: String
    let created_at: Double?
}

struct PendingActionList: Decodable { let pending: [PendingAction] }

/// An agent action waiting for the owner. `action_json` is the exact JSON whose
/// SHA-256 (`action_sha256`) the agent-approval-v1 signature binds; Core leaves it
/// out (null) when it is too large to review here, and older Cores omit it.
struct PendingAction: Decodable, Identifiable, Equatable {
    let pending_id: String
    let action: String
    let preview: String?
    let created_at: String
    var nonce: String? = nil
    var action_sha256: String? = nil
    var action_json: String? = nil
    var approval_message: String? = nil
    var id: String { pending_id }
}

/// An agent action this app can show in full. Only this kind and exactly these
/// fields are accepted (client-core `MOBILE_APPROVABLE_AGENT_ACTIONS`); Core refuses
/// other kinds from a phone too.
enum ReviewedAgentAction: Equatable {
    case writeFile(path: String, content: String)

    var kind: String {
        switch self {
        case .writeFile: "write_file"
        }
    }

    /// The compact serde_json bytes Core stores for this action and hashes.
    var canonicalJSON: String {
        switch self {
        case let .writeFile(path, content):
            "{\"type\":\(Self.quote(kind)),\"path\":\(Self.quote(path)),\"content\":\(Self.quote(content))}"
        }
    }

    /// serde_json string escaping: quote, backslash, \b \f \n \r \t, other C0 controls as
    /// lowercase \u00xx; everything else stays raw UTF-8.
    private static func quote(_ value: String) -> String {
        var out = "\""
        for scalar in value.unicodeScalars {
            switch scalar.value {
            case 0x22: out += "\\\""
            case 0x5C: out += "\\\\"
            case 0x08: out += "\\b"
            case 0x0C: out += "\\f"
            case 0x0A: out += "\\n"
            case 0x0D: out += "\\r"
            case 0x09: out += "\\t"
            case 0x00...0x1F: out += String(format: "\\u%04x", scalar.value)
            default: out.unicodeScalars.append(scalar)
            }
        }
        return out + "\""
    }
}

/// What this app shows for one pending agent action, and whether it may approve it.
enum AgentReview: Equatable {
    /// `sha256` is computed here from the shown action: the hash the approval signs.
    case approvable(ReviewedAgentAction, sha256: String)
    /// Shown with `raw` (escaped) when present; only deny is offered.
    case refused(reason: String, raw: String?)

    /// client-core `MAX_REVIEWABLE_ACTION_JSON_LEN`.
    static let maxActionJSONBytes = 16 * 1024
    private static let fields: [String: Set<String>] = ["write_file": ["type", "path", "content"]]

    /// Approvable only if the listed JSON is one known kind with exactly its string
    /// fields, re-encodes to the same bytes, and those bytes hash to Core's `action_sha256`.
    static func of(_ item: PendingAction) -> AgentReview {
        guard let raw = item.action_json else {
            return .refused(reason: "This iPhone cannot review this action. Approve it in the macOS app, or deny it.", raw: nil)
        }
        guard item.approval_message == "agent-approval-v1" else {
            return .refused(reason: "This Home Node uses an approval format this app does not know.", raw: raw)
        }
        let bytes = Data(raw.utf8)
        guard bytes.count <= maxActionJSONBytes else { return .refused(reason: "Too large to review on this iPhone.", raw: raw) }
        guard let action = parse(bytes) else {
            return .refused(reason: "Phones approve only file writes they can show in full. Approve it in the macOS app, or deny it.", raw: raw)
        }
        // Bytes, not String ==: Swift compares strings by canonical equivalence.
        guard action.kind == item.action, Data(action.canonicalJSON.utf8) == bytes else {
            return .refused(reason: "Core listed this action inconsistently. Do not approve it.", raw: raw)
        }
        let sha256 = Data(SHA256.hash(data: bytes)).hexEncodedString()
        guard sha256 == item.action_sha256?.lowercased() else {
            return .refused(reason: "The action does not match its hash. Do not approve it.", raw: raw)
        }
        return .approvable(action, sha256: sha256)
    }

    private static func parse(_ bytes: Data) -> ReviewedAgentAction? {
        guard let object = (try? JSONSerialization.jsonObject(with: bytes)) as? [String: Any] else { return nil }
        var values: [String: String] = [:]
        for (key, value) in object {
            guard let text = value as? String else { return nil }
            values[key] = text
        }
        guard let type = values["type"], fields[type] == Set(values.keys) else { return nil }
        switch type {
        case "write_file":
            guard let path = values["path"], let content = values["content"] else { return nil }
            return .writeFile(path: path, content: content)
        default:
            return nil
        }
    }

    /// Server text shown in full, with every invisible, control, bidi or private-use
    /// character (and stacked combining marks past two) as a visible \u{XXXX}.
    /// Newlines stay only where `keepNewlines`.
    /// A path as printable ASCII: every other scalar as a visible \u{XXXX}, so look-alike,
    /// right-to-left or invisible characters cannot disguise it.
    static func asciiPath(_ path: String) -> String {
        var out = ""
        for scalar in path.unicodeScalars {
            if (0x20...0x7E).contains(scalar.value) { out.unicodeScalars.append(scalar) } else { out += String(format: "\\u{%04X}", scalar.value) }
        }
        return out
    }

    /// Each line in a left-to-right isolate (LRI ... PDI) for display only, so right-to-left
    /// text cannot reorder or move text across lines. The hashed bytes are not touched.
    static func ltrLines(_ text: String) -> String {
        text.split(separator: "\n", omittingEmptySubsequences: false)
            .map { "\u{2066}\($0)\u{2069}" }
            .joined(separator: "\n")
    }

    static func visible(_ text: String, keepNewlines: Bool = true) -> String {
        let invisible: [Unicode.GeneralCategory] = [.control, .format, .privateUse, .surrogate, .unassigned,
                                                       .lineSeparator, .paragraphSeparator, .spaceSeparator]
        var marks = 0
        var out = ""
        for scalar in text.unicodeScalars {
            let category = scalar.properties.generalCategory
            marks = category == .nonspacingMark || category == .enclosingMark ? marks + 1 : 0
            let plain = (scalar.value == 0x0A && keepNewlines) || scalar.value == 0x09 || scalar.value == 0x20
                || (!invisible.contains(category) && !PairingFingerprint.isHidden(scalar.value) && marks <= 2)
            if plain { out.unicodeScalars.append(scalar) } else { out += String(format: "\\u{%04X}", scalar.value) }
        }
        return out
    }
}

struct CodingSessionList: Decodable { let sessions: [CodingSession] }

struct CodingSession: Decodable, Identifiable {
    let id: String
    let repository: String?
    let objective: String?
    let state: String
    let updated_at: String?
}

struct AgentAuditResponse: Decodable { let entries: [AgentAuditEntry] }

struct AgentAuditEntry: Decodable {
    let action: String
    let risk: String?
    let outcome: String
    let note: String?
    let ts: String
}

struct SystemAuditResponse: Decodable { let entries: [SystemAuditEntry] }

struct SystemAuditEntry: Decodable {
    let event: String
    let outcome: String
    let ts: String
}

/// GET /v1/agents: metadata and this month's usage; never agent instructions.
struct AgentsResponse: Decodable {
    let agent_count: Int?
    let unavailable_reason: String?
    let usage_unavailable_reason: String?
    let agents: [AgentInfo]
}

struct AgentInfo: Decodable, Identifiable {
    let id: String
    let name: String
    let group: String?
    let description: String?
    let model_policy: String?
    let allowed_tools: [String]?
    let usage: AgentUsage?
}

/// `nil` measurements mean Core does not measure that yet (never a zero).
struct AgentUsage: Decodable {
    let requests: Int
    let total_tokens: Int?
    let spent_eur: Double?
    let failures: Int?
    let latency_p95_ms: Double?
    let last_used: String?
}

struct UsageSummary: Decodable {
    let budget_eur: Double
    let spent_eur: Double
    let remaining_eur: Double?
    let over_budget: Bool
    let reserved_eur: Double?
    let above_soft_budget: Bool?
    let requests: Int?
    let total_tokens: Int?
    let failures: Int?
    let latency_p95_ms: Double?
    let by_backend: [BackendUsage]?
    /// Absent on an older Core; read as empty. Core keeps only the current calendar month.
    let daily: [DailyUsage]?
    let by_model: [ModelUsage]?
}

struct BackendUsage: Decodable {
    let backend: String
    let spent_eur: Double
    let total_tokens: Int?
}

/// One `daily` row; `day` is `YYYY-MM-DD`.
struct DailyUsage: Decodable, Equatable {
    let day: String
    let spent_eur: Double
    let total_tokens: Int?
}

/// One `by_model` row; Core sends `model: null` when the call had no model id.
struct ModelUsage: Decodable, Equatable {
    let backend: String
    let model: String?
    let spent_eur: Double
    let total_tokens: Int?
}

struct ServicesResponse: Decodable {
    let services: [ServiceStatus]
    let disks: [DiskStatus]
}

struct ServiceStatus: Decodable {
    let label: String
    let unit: String
    let state: String
}

struct DiskStatus: Decodable {
    let label: String
    let state: String
    let total_bytes: Int64?
    let free_bytes: Int64?
    let used_percent: Double?
}

/// The part of GET /v1/trading/portfolio the Integrations page shows.
struct IbkrPortfolio: Decodable {
    struct Position: Decodable {}
    let asOf: String
    let positions: [Position]
    enum CodingKeys: String, CodingKey { case asOf = "as_of", positions }
}

/// GET /v1/trading/ibkr/status: whether the IBKR sync works and what to fix.
/// Every field may be null, missing, of another type or a value this app does
/// not know; such a field reads as nil and the labels say "Unknown". Codes
/// must match `^[a-z0-9_]{1,64}$`. Only the fields the Integrations pane shows
/// are read, and texts are capped.
struct IbkrStatus: Decodable, Equatable {
    /// `last_error`: a code and when it happened.
    struct Failure: Decodable, Equatable {
        let code: String?
        let at: String?
        enum CodingKeys: String, CodingKey { case code, at }
        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            code = c.lenientCode(.code); at = c.lenientText(.at)
        }
    }

    struct Sync: Decodable, Equatable {
        let enabled: Bool?
        let state: String?
        let lastSuccessAt: String?
        let lastError: Failure?
        enum CodingKeys: String, CodingKey { case enabled, state, last_success_at, last_error }
        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            enabled = c.lenient(.enabled); state = c.lenientCode(.state)
            lastSuccessAt = c.lenientText(.last_success_at); lastError = c.lenient(.last_error)
        }
    }

    struct Broker: Decodable, Equatable {
        let service: String?
        let credentials: String?
        /// Nil: not asked (sync off or configuration refused).
        let reachable: Bool?
        enum CodingKeys: String, CodingKey { case service, credentials, reachable }
        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            service = c.lenientCode(.service); credentials = c.lenientCode(.credentials); reachable = c.lenient(.reachable)
        }
    }

    struct Token: Decodable, Equatable {
        let state: String?
        let usable: Bool?
        let refreshedAt: String?
        let expiresAt: String?
        enum CodingKeys: String, CodingKey { case state, usable, refreshed_at, expires_at }
        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            state = c.lenientCode(.state); usable = c.lenient(.usable)
            refreshedAt = c.lenientText(.refreshed_at); expiresAt = c.lenientText(.expires_at)
        }
    }

    struct Ibkr: Decodable, Equatable {
        let lastError: Failure?
        let rateLimitedUntil: String?
        let brokerageSession: String?
        enum CodingKeys: String, CodingKey { case last_error, rate_limited_until, brokerage_session }
        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            lastError = c.lenient(.last_error)
            rateLimitedUntil = c.lenientText(.rate_limited_until); brokerageSession = c.lenientCode(.brokerage_session)
        }
    }

    /// Something to fix. The commands are for the owner to copy; the app never runs them.
    struct Problem: Decodable, Equatable {
        let code: String?
        let severity: String?
        let summary: String?
        let commands: [String]
        enum CodingKeys: String, CodingKey { case code, severity, summary, commands }
        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            code = c.lenientCode(.code); severity = c.lenientCode(.severity)
            summary = (c.lenient(.summary) as String?).flatMap { $0.count <= IbkrStatus.maxText ? $0 : nil }
            // Dropped, never cut: a shortened or multi-line command could paste as another command.
            commands = Array(((try? c.decode([Lenient<String>].self, forKey: .commands)) ?? []).compactMap(\.value)
                .filter { $0.count <= IbkrStatus.maxText && !$0.unicodeScalars.contains { CharacterSet.controlCharacters.contains($0) } }
                .prefix(IbkrStatus.maxCommands))
        }
    }

    /// Core sends at most 8 problems; a few commands each.
    static let maxProblems = 8
    static let maxCommands = 8
    /// Longest summary or command; a longer one reads as missing.
    static let maxText = 500

    let overall: String?
    let sync: Sync?
    let broker: Broker?
    /// Nil when the broker did not answer.
    let token: Token?
    let ibkr: Ibkr?
    let problems: [Problem]

    enum CodingKeys: String, CodingKey { case overall, sync, broker, token, ibkr, problems }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        overall = c.lenientCode(.overall)
        sync = c.lenient(.sync); broker = c.lenient(.broker); token = c.lenient(.token); ibkr = c.lenient(.ibkr)
        problems = Array(((try? c.decode([Lenient<Problem>].self, forKey: .problems)) ?? []).compactMap(\.value).prefix(Self.maxProblems))
    }
}

extension KeyedDecodingContainer {
    /// The value, or nil when it is missing, null or of another type.
    func lenient<T: Decodable>(_ key: Key) -> T? { (try? decodeIfPresent(T.self, forKey: key)) ?? nil }

    /// A string capped at `max` characters, nil like `lenient`.
    func lenientText(_ key: Key, max: Int = 64) -> String? {
        (lenient(key) as String?).map { String($0.prefix(max)) }
    }

    /// A code matching `^[a-z0-9_]{1,64}$`; anything else is nil.
    func lenientCode(_ key: Key) -> String? {
        (lenient(key) as String?).flatMap { code in
            let scalars = code.unicodeScalars
            return (1...64).contains(scalars.count)
                && scalars.allSatisfy { ("a"..."z").contains($0) || ("0"..."9").contains($0) || $0 == "_" } ? code : nil
        }
    }
}

/// Public /livez and /readyz bodies.
struct HealthProbe: Decodable {
    let status: String?
    let environment: String?
}

// MARK: - iOS update notice (informational only; the app never downloads or installs)

/// `GET /v1/app-updates/ios/{running version}`; 204 means no update.
struct IOSUpdateResponse: Decodable, Equatable {
    let schemaVersion: Int
    let platform: String
    let version: String
    let releasedAt: String
    let notes: String
    let downloadsPageUrl: String
    let altstoreSourceUrl: String
    let altstoreAddSourceUrl: String
    let sidestoreAddSourceUrl: String

    enum CodingKeys: String, CodingKey {
        case schemaVersion = "schema_version", platform, version
        case releasedAt = "released_at", notes
        case downloadsPageUrl = "downloads_page_url"
        case altstoreSourceUrl = "altstore_source_url"
        case altstoreAddSourceUrl = "altstore_add_source_url"
        case sidestoreAddSourceUrl = "sidestore_add_source_url"
    }
}

/// A validated update: newer numeric semver and only altstore/sidestore/https links.
struct IOSUpdateNotice: Equatable {
    let version: String
    let altstoreURL: URL
    let sidestoreURL: URL
    let downloadsURL: URL

    /// Numeric `X.Y.Z` only; anything else (pre-release, build metadata) is rejected.
    static func parseVersion(_ text: String) -> [Int]? {
        let parts = text.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 3 else { return nil }
        let numbers = parts.compactMap { part -> Int? in
            part.isEmpty || !part.allSatisfy({ $0 >= "0" && $0 <= "9" }) ? nil : Int(part)
        }
        return numbers.count == 3 ? numbers : nil
    }

    private static func url(_ text: String, scheme: String) -> URL? {
        guard let url = URL(string: text), url.scheme?.lowercased() == scheme else { return nil }
        return url
    }

    static func validated(_ response: IOSUpdateResponse, running: String) -> IOSUpdateNotice? {
        guard response.schemaVersion == 1, response.platform == "ios",
              let offered = parseVersion(response.version), let current = parseVersion(running),
              offered.lexicographicallyPrecedes(current) == false, offered != current,
              let altstore = url(response.altstoreAddSourceUrl, scheme: "altstore"),
              let sidestore = url(response.sidestoreAddSourceUrl, scheme: "sidestore"),
              let downloads = url(response.downloadsPageUrl, scheme: "https")
        else { return nil }
        return IOSUpdateNotice(version: response.version, altstoreURL: altstore, sidestoreURL: sidestore, downloadsURL: downloads)
    }
}
