import Foundation

actor ChatService {
    private let api: JarvisAPIClient
    private let loadToken: @Sendable () async throws -> String?

    init(api: JarvisAPIClient, auth: AuthService) {
        self.api = api
        self.loadToken = { try await auth.sessionToken() }
    }

    // Native test seam: no token loader is exposed through the application UI.
    init(api: JarvisAPIClient, tokenLoader: @escaping @Sendable () async throws -> String?) {
        self.api = api
        self.loadToken = tokenLoader
    }

    func conversations() async throws -> [ConversationSummary] {
        let binding = await api.binding()
        let token = try await requiredToken()
        let response: ConversationListResponse = try await api.get("/v1/conversations", token: token, expectedBinding: binding)
        return response.conversations
    }

    func realtimeAvailable() async -> Bool {
        let binding = await api.binding()
        guard let token = try? await requiredToken(), let capability: RealtimeCapability = try? await api.get("/v1/events/capability", token: token, expectedBinding: binding) else { return false }
        return capability.protocol == 1 && capability.asynchronous_chat
    }

    func submit(requestId: UUID, text: String, conversationId: UUID?, history: [ConversationMessage],
                research: Bool = false, attachments: [UUID] = []) async throws -> RealtimeRun {
        let binding = await api.binding()
        let token = try await requiredToken()
        let turns = history.suffix(19).map { ChatTurn(role: $0.isAssistant ? "assistant" : "user", content: $0.content) } + [ChatTurn(role: "user", content: text)]
        let request = AsyncChatRequest(request_id: requestId, conversation_id: conversationId, messages: turns,
                                       mode: research ? "research" : nil, attachments: attachments.isEmpty ? nil : attachments)
        return try await api.post("/v1/assistant/runs", body: request, token: token, expectedBinding: binding)
    }

    func deleteConversation(id: UUID) async throws {
        let binding = await api.binding()
        let token = try await requiredToken()
        try await api.deleteConversation(id: id, token: token, expectedBinding: binding)
    }

    /// The new photo's id, and the Home Node binding it was uploaded under.
    func uploadPhoto(_ jpeg: Data) async throws -> (id: UUID, binding: UUID) {
        let binding = await api.binding()
        let token = try await requiredToken()
        return (try await api.uploadPhoto(jpeg, token: token, expectedBinding: binding).id, binding)
    }

    /// Keep (or stop keeping) a photo past its 90 days.
    func setPhotoSaved(id: UUID, saved: Bool) async throws -> PhotoMeta {
        let binding = await api.binding()
        let token = try await requiredToken()
        return try await api.setPhotoSaved(id: id, saved: saved, token: token, expectedBinding: binding)
    }

    /// With `binding`, the delete is refused once the Home Node changed since the upload.
    func deletePhoto(id: UUID, binding: UUID? = nil) async throws {
        let expected: UUID
        if let binding { expected = binding } else { expected = await api.binding() }
        let token = try await requiredToken()
        try await api.deletePhoto(id: id, token: token, expectedBinding: expected)
    }

    func conversation(id: UUID) async throws -> ConversationResponse {
        let binding = await api.binding()
        let token = try await requiredToken()
        return try await api.get("/v1/conversations/\(id.uuidString)", token: token, expectedBinding: binding)
    }

    func photo(id: UUID) async throws -> Data {
        let binding = await api.binding()
        let token = try await requiredToken()
        return try await api.photo(id: id, token: token, expectedBinding: binding)
    }

    func releaseVoice(run: UUID, origin: URL) async throws {
        let binding = try await api.binding(for: origin)
        let token = try await requiredToken()
        let _: VoiceReleaseResult = try await api.post("/v1/voice/release",
            body: VoiceReleaseRequest(run_id: run), token: token, expectedBinding: binding)
    }

    func recover(requests: [UUID]) async throws -> [(UUID, RecoveredChatRun)] {
        // Capture endpoint generation BEFORE loading credentials. API refuses
        // dispatch if configure() ran in between, including origin A -> B -> A.
        let binding = await api.binding()
        let token = try await requiredToken()
        let api = self.api
        return try await withThrowingTaskGroup(of: (UUID, RecoveredChatRun)?.self) { group in
            for request in requests.prefix(32) {
                group.addTask {
                    do {
                        let run: RecoveredChatRun = try await api.get("/v1/assistant/requests/\(request.uuidString)", token: token, expectedBinding: binding)
                        return (request, run)
                    } catch is CancellationError { throw CancellationError() }
                    catch { return nil }
                }
            }
            var results: [(UUID, RecoveredChatRun)] = []
            for try await result in group { if let result { results.append(result) } }
            return results
        }
    }

    func send(text: String, conversationId: UUID?, history: [ConversationMessage]) async throws -> ChatResponse {
        let binding = await api.binding()
        let token = try await requiredToken()
        let turns = history.suffix(19).map {
            ChatTurn(role: $0.isAssistant ? "assistant" : "user", content: $0.content)
        } + [ChatTurn(role: "user", content: text)]
        return try await api.post(
            "/v1/assistant/chat",
            body: ChatRequest(messages: turns, conversationId: conversationId),
            token: token, expectedBinding: binding
        )
    }

    // Scheduled job writes (Jobs pages), bound to the current Home Node. Bearer only, like
    // desktop: they change a schedule, never an identity.
    @discardableResult
    func createJob(_ body: NewJob) async throws -> ScheduledJob {
        let binding = await api.binding()
        let token = try await requiredToken()
        return try await api.createJob(body, token: token, expectedBinding: binding)
    }

    @discardableResult
    func updateJob(_ id: UUID, revision: Int, patch: JobPatch) async throws -> ScheduledJob {
        let binding = await api.binding()
        let token = try await requiredToken()
        return try await api.updateJob(id: id, revision: revision, patch: patch, token: token, expectedBinding: binding)
    }

    func runJobNow(_ id: UUID) async throws {
        let binding = await api.binding()
        let token = try await requiredToken()
        try await api.runJobNow(id: id, token: token, expectedBinding: binding)
    }

    func deleteJob(_ id: UUID, revision: Int) async throws {
        let binding = await api.binding()
        let token = try await requiredToken()
        try await api.deleteJob(id: id, revision: revision, token: token, expectedBinding: binding)
    }

    // Roadmap writes (Roadmaps pages), bound to the current Home Node like the job writes.
    func createRoadmap(_ body: NewRoadmap) async throws -> CreatedRoadmap {
        let binding = await api.binding()
        let token = try await requiredToken()
        return try await api.createRoadmap(body, token: token, expectedBinding: binding)
    }

    /// A chat card's new roadmap, with its items.
    func createRoadmap(_ body: ChatRoadmapBody) async throws -> CreatedRoadmap {
        let binding = await api.binding()
        let token = try await requiredToken()
        return try await api.createRoadmap(body, token: token, expectedBinding: binding)
    }

    func createRoadmapItems(_ roadmap: UUID, revision: Int, body: ChatRoadmapBody) async throws -> CreatedRoadmap {
        let binding = await api.binding()
        let token = try await requiredToken()
        return try await api.createRoadmapItems(roadmap: roadmap, revision: revision, body: body, token: token, expectedBinding: binding)
    }

    func updateRoadmap(_ roadmap: UUID, revision: Int, patch: RoadmapPatch) async throws {
        let binding = await api.binding()
        let token = try await requiredToken()
        try await api.updateRoadmap(roadmap, revision: revision, patch: patch, token: token, expectedBinding: binding)
    }

    func archiveRoadmap(_ roadmap: UUID, revision: Int) async throws {
        let binding = await api.binding()
        let token = try await requiredToken()
        try await api.archiveRoadmap(roadmap, revision: revision, token: token, expectedBinding: binding)
    }

    func decideRoadmapProposal(_ roadmap: UUID, proposal: String, accept: Bool) async throws {
        let binding = await api.binding()
        let token = try await requiredToken()
        try await api.decideRoadmapProposal(roadmap, proposal: proposal, accept: accept, token: token, expectedBinding: binding)
    }

    func createRoadmapItem(_ roadmap: UUID, revision: Int, item: NewRoadmapItem) async throws {
        let binding = await api.binding()
        let token = try await requiredToken()
        try await api.createRoadmapItem(roadmap: roadmap, revision: revision, item: item, token: token, expectedBinding: binding)
    }

    func updateRoadmapItem(_ roadmap: UUID, revision: Int, item: String, patch: RoadmapItemPatch) async throws {
        let binding = await api.binding()
        let token = try await requiredToken()
        try await api.updateRoadmapItem(roadmap: roadmap, revision: revision, item: item, patch: patch, token: token, expectedBinding: binding)
    }

    func deleteRoadmapItem(_ roadmap: UUID, revision: Int, item: String) async throws {
        let binding = await api.binding()
        let token = try await requiredToken()
        try await api.deleteRoadmapItem(roadmap: roadmap, revision: revision, item: item, token: token, expectedBinding: binding)
    }

    // Manual holdings (Trading › Holdings), bound to the current Home Node like the job writes.
    func addHolding(_ body: NewHolding) async throws {
        let binding = await api.binding()
        let token = try await requiredToken()
        try await api.addHolding(body, token: token, expectedBinding: binding)
    }

    func deleteHolding(id: String) async throws {
        let binding = await api.binding()
        let token = try await requiredToken()
        try await api.deleteHolding(id: id, token: token, expectedBinding: binding)
    }

    // Read-only crypto wallets (Trading › Crypto), bound like the job writes.
    func addCryptoWallet(_ body: NewCryptoWallet) async throws {
        let binding = await api.binding()
        let token = try await requiredToken()
        try await api.addCryptoWallet(body, token: token, expectedBinding: binding)
    }

    func deleteCryptoWallet(_ id: UUID) async throws {
        let binding = await api.binding()
        let token = try await requiredToken()
        try await api.deleteCryptoWallet(id: id, token: token, expectedBinding: binding)
    }

    func refreshCrypto() async throws {
        let binding = await api.binding()
        let token = try await requiredToken()
        try await api.refreshCrypto(token: token, expectedBinding: binding)
    }

    // Memecoin paper trader (Trading › Memecoin): tightening only, bound like the job writes.
    func pauseMemecoin() async throws -> MemeAnswer {
        let binding = await api.binding()
        let token = try await requiredToken()
        return try await api.pauseMemecoin(token: token, expectedBinding: binding)
    }

    func disableMemeStrategy(_ id: String) async throws -> MemeAnswer {
        let binding = await api.binding()
        let token = try await requiredToken()
        return try await api.disableMemeStrategy(id: id, token: token, expectedBinding: binding)
    }

    func disableMemeCopyWallet(_ address: String) async throws -> MemeAnswer {
        let binding = await api.binding()
        let token = try await requiredToken()
        return try await api.disableMemeCopyWallet(address: address, token: token, expectedBinding: binding)
    }

    // Memory (Jarvis › Memory), bound like the job writes.
    func memories(before: String?) async throws -> MemoryFacts {
        let binding = await api.binding()
        let token = try await requiredToken()
        return try await api.memories(before: before, token: token, expectedBinding: binding)
    }

    func updateMemory(_ id: String, revision: Int, edit: MemoryEdit) async throws {
        let binding = await api.binding()
        let token = try await requiredToken()
        try await api.updateMemory(id: id, revision: revision, edit: edit, token: token, expectedBinding: binding)
    }

    func deleteMemory(_ id: String) async throws {
        let binding = await api.binding()
        let token = try await requiredToken()
        try await api.deleteMemory(id: id, token: token, expectedBinding: binding)
    }

    private func requiredToken() async throws -> String {
        guard let token = try await loadToken() else { throw JarvisAPIError.unauthorized }
        return token
    }
}
