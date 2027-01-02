import Foundation

private final class RejectAPIRedirects: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

enum JarvisAPIError: LocalizedError, Equatable {
    case invalidConfiguration
    case invalidActivationCode
    case invalidAccountPassword
    case unreachable
    case timedOut
    case unauthorized
    case rejected(status: Int, message: String?)
    case invalidResponse
    case responseTooLarge

    var errorDescription: String? {
        switch self {
        case .invalidConfiguration: "The Home Node address is not configured."
        case .invalidActivationCode: "Enter the case-sensitive 12-character activation code from your Home Node (legacy 64-character codes are also supported)."
        case .invalidAccountPassword: "Choose an account password of at least 15 characters and at most 1024 UTF-8 bytes."
        case .unreachable: "The Home Node could not be reached. Check its address and your network."
        case .timedOut: "The Home Node did not respond in time."
        case .unauthorized: "This session is no longer authorized."
        case let .rejected(status, message): message ?? "The Home Node rejected the request (HTTP \(status))."
        case .invalidResponse: "The Home Node returned an unexpected response."
        case .responseTooLarge: "The Home Node response exceeds the safe size limit."
        }
    }
}

enum BoundedAPIResponse {
    static let maximumBytes = 16 * 1024 * 1024

    static func read(session: URLSession, request: URLRequest,
                     limit: Int = maximumBytes, requestTimeout: TimeInterval? = nil,
                     resourceTimeout: TimeInterval? = nil) async throws -> (Data, URLResponse) {
        guard limit >= 0 else { throw JarvisAPIError.responseTooLarge }
        let receiver = BoundedAPIReceiver(limit: limit, requestTimeout: requestTimeout, resourceTimeout: resourceTimeout)
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                receiver.start(session: session, request: request, continuation: continuation)
            }
        } onCancel: {
            receiver.finish(error: CancellationError())
        }
    }
}

// Bound headers when Foundation delivers the response, and each body chunk
// before accumulation. A peer sending headers without body bytes may not trigger
// the response callback; the session resource timeout bounds that case.
// All state is protected by this lock;
// continuation completion and cancellation happen outside the lock.
private final class BoundedAPIReceiver: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    private let lock = NSLock()
    private let limit: Int
    private let requestTimeout: TimeInterval?
    private let resourceTimeout: TimeInterval?
    private var finished = false
    private var task: URLSessionDataTask?
    private var transport: URLSession?
    private var continuation: CheckedContinuation<(Data, URLResponse), Error>?
    private var response: URLResponse?
    private var data = Data()

    init(limit: Int, requestTimeout: TimeInterval?, resourceTimeout: TimeInterval?) {
        self.limit = limit; self.requestTimeout = requestTimeout; self.resourceTimeout = resourceTimeout
    }

    func start(session: URLSession, request: URLRequest,
               continuation: CheckedContinuation<(Data, URLResponse), Error>) {
        lock.lock()
        guard !finished else {
            lock.unlock()
            continuation.resume(throwing: CancellationError())
            return
        }
        self.continuation = continuation
        // Data/response callbacks belong to the session delegate, not merely
        // the task-specific progress delegate. Preserve all transport settings.
        // `configuration` is a copy: changing it leaves the shared session alone.
        let configuration = session.configuration
        if let requestTimeout { configuration.timeoutIntervalForRequest = requestTimeout }
        if let resourceTimeout { configuration.timeoutIntervalForResource = resourceTimeout }
        let transport = URLSession(configuration: configuration, delegate: self, delegateQueue: nil)
        self.transport = transport
        let task = transport.dataTask(with: request)
        self.task = task
        lock.unlock()
        task.resume()
    }

    func finish(error: Error?) {
        lock.lock()
        guard !finished else { lock.unlock(); return }
        finished = true
        let result: Result<(Data, URLResponse), Error>
        if let error { result = .failure(error) }
        else if let response { result = .success((data, response)) }
        else { result = .failure(JarvisAPIError.invalidResponse) }
        let continuation = self.continuation
        let task = self.task
        let transport = self.transport
        self.continuation = nil
        self.task = nil
        self.transport = nil
        data = Data()
        lock.unlock()
        task?.cancel()
        transport?.invalidateAndCancel()
        continuation?.resume(with: result)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask,
                    didReceive response: URLResponse,
                    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        if response.expectedContentLength > Int64(limit) {
            finish(error: JarvisAPIError.responseTooLarge)
            completionHandler(.cancel)
            return
        }
        lock.lock()
        let active = !finished
        if active { self.response = response }
        lock.unlock()
        completionHandler(active ? .allow : .cancel)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive chunk: Data) {
        lock.lock()
        guard !finished else { lock.unlock(); return }
        let oversized = chunk.count > limit - data.count
        if !oversized { data.append(chunk) }
        lock.unlock()
        if oversized { finish(error: JarvisAPIError.responseTooLarge) }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        finish(error: error)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

actor JarvisAPIClient {
    private var baseURL: URL?
    private var bindingID = UUID()
    private let session: URLSession
    private let encoder = JSONEncoder()
    private let decoder = JSONDecoder()

    init(baseURL: URL? = nil, session: URLSession? = nil) {
        self.baseURL = baseURL
        if let session {
            self.session = session
        } else {
            let configuration = URLSessionConfiguration.ephemeral
            configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
            configuration.urlCache = nil
            configuration.urlCredentialStorage = nil
            configuration.httpCookieStorage = nil
            configuration.httpShouldSetCookies = false
            configuration.timeoutIntervalForRequest = 15
            configuration.timeoutIntervalForResource = 30
            self.session = URLSession(configuration: configuration, delegate: RejectAPIRedirects(), delegateQueue: nil)
        }
    }

    func configure(baseURL: URL) { bindingID = UUID(); self.baseURL = baseURL }
    func binding() -> UUID { bindingID }
    func binding(for origin: URL) throws -> UUID {
        guard baseURL == origin else { throw JarvisAPIError.invalidConfiguration }
        return bindingID
    }

    func checkReadiness() async throws {
        _ = try await request(path: "/readyz", method: "GET", response: EmptyOrJSON.self)
    }

    func get<Response: Decodable>(
        _ path: String,
        token: String? = nil,
        headers: [String: String] = [:],
        expectedBinding: UUID? = nil,
        response: Response.Type = Response.self
    ) async throws -> Response {
        try await request(path: path, method: "GET", token: token, headers: headers, expectedBinding: expectedBinding, response: response)
    }

    func post<Body: Encodable, Response: Decodable>(
        _ path: String,
        body: Body,
        token: String? = nil,
        expectedBinding: UUID? = nil,
        timeout: TimeInterval? = nil,
        response: Response.Type = Response.self
    ) async throws -> Response {
        try await request(path: path, method: "POST", body: body, token: token, expectedBinding: expectedBinding,
                          requestTimeout: timeout, resourceTimeout: timeout, response: response)
    }

    func activateFirstDevice(_ body: EnrollmentRequest, code: String) async throws -> FirstDeviceResponse {
        guard Self.validActivationCode(code) else { throw JarvisAPIError.invalidActivationCode }
        return try await request(path: "/v1/auth/bootstrap", method: "POST", body: body,
            headers: ["X-Jarvis-Bootstrap-Secret": code], expectedBinding: bindingID, response: FirstDeviceResponse.self)
    }

    static func validActivationCode(_ code: String) -> Bool {
        let bytes = Array(code.utf8)
        let alphabet = Set("ABCDEFGHJKLMNPQRSTUVWXYZ23456789".utf8)
        let hex = Set("0123456789abcdefABCDEF".utf8)
        return (bytes.count == 12 && bytes.allSatisfy { alphabet.contains($0) }) ||
            (bytes.count == 64 && bytes.allSatisfy { hex.contains($0) })
    }

    func post<Response: Decodable>(
        _ path: String,
        token: String? = nil,
        response: Response.Type = Response.self
    ) async throws -> Response {
        try await request(path: path, method: "POST", token: token, response: response)
    }

    /// POST whose response body (empty or any JSON object) is not needed.
    func postDiscardingResponse<Body: Encodable>(
        _ path: String,
        body: Body,
        token: String,
        expectedBinding: UUID
    ) async throws {
        _ = try await request(path: path, method: "POST", body: body, token: token,
                              expectedBinding: expectedBinding, response: EmptyOrJSON.self)
    }

    func put<Body: Encodable>(_ path: String, body: Body, token: String, expectedBinding: UUID) async throws {
        _ = try await request(path: path, method: "PUT", body: body, token: token,
                              expectedBinding: expectedBinding, response: EmptyOrJSON.self)
    }

    // The only bearer-only DELETEs: this device's own APNs push target, the owner's own chat
    // data (a conversation, a photo), scheduled jobs, roadmap items, manual holdings, and
    // archiving a roadmap (Core deletes nothing). A device is revoked with a signed approval, never with a
    // bearer-only DELETE.
    func deletePushTarget(token: String, expectedBinding: UUID) async throws {
        try await delete("/v1/devices/self/push", token: token, expectedBinding: expectedBinding)
    }

    func deleteConversation(id: UUID, token: String, expectedBinding: UUID) async throws {
        try await delete("/v1/conversations/\(id.uuidString.lowercased())", token: token, expectedBinding: expectedBinding)
    }

    func deletePhoto(id: UUID, token: String, expectedBinding: UUID) async throws {
        try await delete("/v1/photos/\(id.uuidString.lowercased())", token: token, expectedBinding: expectedBinding)
    }

    /// Keep (or stop keeping) a photo past its 90 days.
    func setPhotoSaved(id: UUID, saved: Bool, token: String, expectedBinding: UUID) async throws -> PhotoMeta {
        try await request(path: "/v1/photos/\(id.uuidString.lowercased())", method: "PATCH", body: PhotoSaved(saved: saved),
                          token: token, expectedBinding: expectedBinding, response: PhotoMeta.self)
    }

    /// One chat photo, already shrunk to a JPEG, as raw bytes. The reply is a few fields; a
    /// slow uplink gets two minutes instead of the usual 30 seconds.
    func uploadPhoto(_ jpeg: Data, token: String, expectedBinding: UUID) async throws -> PhotoUpload {
        try await request(path: "/v1/photos", method: "POST", upload: jpeg, token: token,
                          expectedBinding: expectedBinding, limit: 4 * 1024, resourceTimeout: 120, response: PhotoUpload.self)
    }

    // Scheduled jobs (desktop jobsApi.ts). A create or change answers with the job; one
    // that does not read as a job throws `invalidResponse` ("Not confirmed"). The page reloads.
    @discardableResult
    func createJob(_ body: NewJob, token: String, expectedBinding: UUID) async throws -> ScheduledJob {
        let job = try await request(path: "/v1/jobs", method: "POST", body: body, token: token,
                                    expectedBinding: expectedBinding, limit: 64 * 1024, response: ScheduledJob.self)
        guard Jobs.valid(job) else { throw JarvisAPIError.invalidResponse }
        return job
    }

    /// Core answers 409 when the job moved past `revision`. The answer is the job as saved.
    @discardableResult
    func updateJob(id: UUID, revision: Int, patch: JobPatch, token: String, expectedBinding: UUID) async throws -> ScheduledJob {
        let job = try await request(path: "\(Jobs.jobPath(id))?expected_revision=\(revision)", method: "PATCH",
                                    body: patch, token: token, expectedBinding: expectedBinding, limit: 64 * 1024, response: ScheduledJob.self)
        guard Jobs.valid(job), job.id == id else { throw JarvisAPIError.invalidResponse }
        return job
    }

    /// Deletes the job and its runs; its conversation stays. Core answers 409 when the job
    /// moved past `revision`.
    func deleteJob(id: UUID, revision: Int, token: String, expectedBinding: UUID) async throws {
        try await delete("\(Jobs.jobPath(id))?expected_revision=\(revision)", token: token, expectedBinding: expectedBinding)
    }

    /// 202 when queued; 429 within an hour of the last owner run.
    func runJobNow(id: UUID, token: String, expectedBinding: UUID) async throws {
        _ = try await request(path: "\(Jobs.jobPath(id))/run", method: "POST", body: [String: String](),
                              token: token, expectedBinding: expectedBinding, limit: 64 * 1024, response: EmptyOrJSON.self)
    }

    // Roadmaps (desktop roadmapsApi.ts). Each write names the revision it builds on; Core
    // answers 409 when the roadmap moved on. The answers are not needed: the page reloads.
    /// The answer names the new roadmap, so the app can open it.
    func createRoadmap(_ body: NewRoadmap, token: String, expectedBinding: UUID) async throws -> CreatedRoadmap {
        try await request(path: "/v1/roadmaps", method: "POST", body: body, token: token,
                          expectedBinding: expectedBinding, response: CreatedRoadmap.self)
    }

    /// A chat card's new roadmap, with its items.
    func createRoadmap(_ body: ChatRoadmapBody, token: String, expectedBinding: UUID) async throws -> CreatedRoadmap {
        try await request(path: "/v1/roadmaps", method: "POST", body: body, token: token,
                          expectedBinding: expectedBinding, response: CreatedRoadmap.self)
    }

    /// A chat card's 1 to 100 items in one write. The answer is the snapshot plus `item_ids`;
    /// a Core without this route answers 405.
    func createRoadmapItems(roadmap: UUID, revision: Int, body: ChatRoadmapBody, token: String,
                            expectedBinding: UUID) async throws -> CreatedRoadmap {
        try await request(path: "\(Roadmaps.path(roadmap))/items/batch?expected_revision=\(revision)", method: "POST", body: body,
                          token: token, expectedBinding: expectedBinding, response: CreatedRoadmap.self)
    }

    func updateRoadmap(_ roadmap: UUID, revision: Int, patch: RoadmapPatch, token: String, expectedBinding: UUID) async throws {
        _ = try await request(path: "\(Roadmaps.path(roadmap))?expected_revision=\(revision)", method: "PATCH", body: patch,
                              token: token, expectedBinding: expectedBinding, response: EmptyOrJSON.self)
    }

    /// Archives; Core deletes nothing.
    func archiveRoadmap(_ roadmap: UUID, revision: Int, token: String, expectedBinding: UUID) async throws {
        try await delete("\(Roadmaps.path(roadmap))?expected_revision=\(revision)", token: token, expectedBinding: expectedBinding)
    }

    /// Accepting or rejecting takes no revision: Core marks a proposal made on an older one stale (409).
    func decideRoadmapProposal(_ roadmap: UUID, proposal: String, accept: Bool, token: String, expectedBinding: UUID) async throws {
        guard isSafePathSegment(proposal) else { throw JarvisAPIError.invalidConfiguration }
        _ = try await request(path: "\(Roadmaps.proposalsPath(roadmap))/\(proposal)/\(accept ? "accept" : "reject")", method: "POST",
                              body: [String: String](), token: token, expectedBinding: expectedBinding, response: EmptyOrJSON.self)
    }

    func createRoadmapItem(roadmap: UUID, revision: Int, item: NewRoadmapItem, token: String, expectedBinding: UUID) async throws {
        _ = try await request(path: "\(Roadmaps.path(roadmap))/items?expected_revision=\(revision)", method: "POST", body: item,
                              token: token, expectedBinding: expectedBinding, response: EmptyOrJSON.self)
    }

    func updateRoadmapItem(roadmap: UUID, revision: Int, item: String, patch: RoadmapItemPatch,
                           token: String, expectedBinding: UUID) async throws {
        guard isSafePathSegment(item) else { throw JarvisAPIError.invalidConfiguration }
        _ = try await request(path: "\(Roadmaps.path(roadmap))/items/\(item)?expected_revision=\(revision)", method: "PATCH",
                              body: patch, token: token, expectedBinding: expectedBinding, response: EmptyOrJSON.self)
    }

    func deleteRoadmapItem(roadmap: UUID, revision: Int, item: String, token: String, expectedBinding: UUID) async throws {
        guard isSafePathSegment(item) else { throw JarvisAPIError.invalidConfiguration }
        try await delete("\(Roadmaps.path(roadmap))/items/\(item)?expected_revision=\(revision)", token: token, expectedBinding: expectedBinding)
    }

    // Manual holdings (desktop portfolio.ts). The answers are not needed: the page reloads.
    func addHolding(_ body: NewHolding, token: String, expectedBinding: UUID) async throws {
        _ = try await request(path: "/v1/holdings", method: "POST", body: body, token: token,
                              expectedBinding: expectedBinding, limit: 64 * 1024, response: EmptyOrJSON.self)
    }

    func deleteHolding(id: String, token: String, expectedBinding: UUID) async throws {
        guard isSafePathSegment(id) else { throw JarvisAPIError.invalidConfiguration }
        try await delete("/v1/holdings/\(id)", token: token, expectedBinding: expectedBinding)
    }

    /// IBKR sync status (desktop trading.ts): a small body, read with a small limit.
    func ibkrStatus(token: String, expectedBinding: UUID) async throws -> IbkrStatus {
        try await request(path: "/v1/trading/ibkr/status", method: "GET", token: token,
                          expectedBinding: expectedBinding, limit: 64 * 1024, response: IbkrStatus.self)
    }

    // Memecoin paper trader (desktop memecoinApi.ts): tightening only, no resume or strategy enable.
    // Core's answer is read; only an exact confirmation counts.
    func pauseMemecoin(token: String, expectedBinding: UUID) async throws -> MemeAnswer {
        try await request(path: "/v1/trading/meme/pause", method: "POST", body: [String: String](), token: token,
                          expectedBinding: expectedBinding, limit: 64 * 1024, response: MemeAnswer.self)
    }

    func disableMemeStrategy(id: String, token: String, expectedBinding: UUID) async throws -> MemeAnswer {
        guard Memecoin.isStrategyId(id) else { throw JarvisAPIError.invalidConfiguration }
        return try await request(path: "/v1/trading/meme/strategies/\(id)/disable", method: "POST", body: [String: String](), token: token,
                                 expectedBinding: expectedBinding, limit: 64 * 1024, response: MemeAnswer.self)
    }

    // Memecoin copy wallets: the disable needs only the session; the enable needs Core's
    // challenge and this device's signature (AuthService.enableMemeCopyWallet).
    func disableMemeCopyWallet(address: String, token: String, expectedBinding: UUID) async throws -> MemeAnswer {
        guard let path = Memecoin.copyWalletPath(address) else { throw JarvisAPIError.invalidConfiguration }
        return try await request(path: "\(path)/disable", method: "POST", body: [String: String](), token: token,
                                 expectedBinding: expectedBinding, limit: 64 * 1024, response: MemeAnswer.self)
    }

    func memeCopyEnableChallenge(address: String, token: String, expectedBinding: UUID) async throws -> MemeCopyEnableChallenge {
        guard let path = Memecoin.copyWalletPath(address) else { throw JarvisAPIError.invalidConfiguration }
        return try await request(path: "\(path)/enable/challenge", method: "POST", body: [String: String](), token: token,
                                 expectedBinding: expectedBinding, limit: 64 * 1024, response: MemeCopyEnableChallenge.self)
    }

    func enableMemeCopyWallet(address: String, signature: String, token: String, expectedBinding: UUID) async throws -> MemeAnswer {
        guard let path = Memecoin.copyWalletPath(address) else { throw JarvisAPIError.invalidConfiguration }
        return try await request(path: "\(path)/enable", method: "POST", body: ["signature": signature], token: token,
                                 expectedBinding: expectedBinding, limit: 64 * 1024, response: MemeAnswer.self)
    }

    // Read-only crypto wallets (desktop cryptoApi.ts). The answers are not needed: the page reloads.
    func addCryptoWallet(_ body: NewCryptoWallet, token: String, expectedBinding: UUID) async throws {
        _ = try await request(path: "\(Crypto.path)/wallets", method: "POST", body: body, token: token,
                              expectedBinding: expectedBinding, limit: 64 * 1024, response: EmptyOrJSON.self)
    }

    func deleteCryptoWallet(id: UUID, token: String, expectedBinding: UUID) async throws {
        try await delete(Crypto.walletPath(id), token: token, expectedBinding: expectedBinding)
    }

    /// A 429 within Core's cooldown throws `CryptoCooldown` with Core's wait.
    func refreshCrypto(token: String, expectedBinding: UUID) async throws {
        _ = try await request(path: "\(Crypto.path)/refresh", method: "POST", body: [String: String](), token: token,
                              expectedBinding: expectedBinding, limit: 64 * 1024, cooldown: true, response: EmptyOrJSON.self)
    }

    // Memory (desktop memoryApi.ts): `before` only as Core sent it in next_before. The
    // answers to a change are not needed: the page reloads.
    func memories(before: String?, token: String, expectedBinding: UUID) async throws -> MemoryFacts {
        guard let path = Memory.listPath(before: before) else { throw JarvisAPIError.invalidConfiguration }
        return try await request(path: path, method: "GET", token: token, expectedBinding: expectedBinding,
                                 limit: 512 * 1024, response: MemoryFacts.self)
    }

    func updateMemory(id: String, revision: Int, edit: MemoryEdit, token: String, expectedBinding: UUID) async throws {
        guard let path = Memory.factPath(id) else { throw JarvisAPIError.invalidConfiguration }
        _ = try await request(path: "\(path)?expected_revision=\(revision)", method: "PATCH", body: edit, token: token,
                              expectedBinding: expectedBinding, limit: 64 * 1024, response: EmptyOrJSON.self)
    }

    func deleteMemory(id: String, token: String, expectedBinding: UUID) async throws {
        guard let path = Memory.factPath(id) else { throw JarvisAPIError.invalidConfiguration }
        try await delete(path, token: token, expectedBinding: expectedBinding)
    }

    private func delete(_ path: String, token: String, expectedBinding: UUID) async throws {
        _ = try await request(path: path, method: "DELETE", token: token,
                              expectedBinding: expectedBinding, response: EmptyOrJSON.self)
    }

    static let maximumPhotoBytes = 2 * 1024 * 1024

    /// One chat photo: a 200 `image/jpeg` of at most 2 MiB starting FF D8 FF. A deleted or
    /// expired photo is `.rejected(status: 404, …)`.
    func photo(id: UUID, token: String, expectedBinding: UUID) async throws -> Data {
        try Task.checkCancellation()
        guard expectedBinding == bindingID, let baseURL,
              let url = URL(string: "/v1/photos/\(id.uuidString.lowercased())", relativeTo: baseURL)?.absoluteURL else {
            throw JarvisAPIError.invalidConfiguration
        }
        var request = URLRequest(url: url)
        request.setValue("image/jpeg", forHTTPHeaderField: "Accept")
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        do {
            let (data, rawResponse) = try await BoundedAPIResponse.read(session: session, request: request, limit: Self.maximumPhotoBytes)
            try Task.checkCancellation()
            guard expectedBinding == bindingID else { throw JarvisAPIError.invalidConfiguration }
            guard let http = rawResponse as? HTTPURLResponse else { throw JarvisAPIError.invalidResponse }
            if http.statusCode == 401 { throw JarvisAPIError.unauthorized }
            guard http.statusCode == 200 else { throw JarvisAPIError.rejected(status: http.statusCode, message: nil) }
            guard Self.isJPEG(data, contentType: http.value(forHTTPHeaderField: "Content-Type")) else {
                throw JarvisAPIError.invalidResponse
            }
            return data
        } catch let error as JarvisAPIError {
            throw error
        } catch is CancellationError {
            throw CancellationError()
        } catch let error as URLError where error.code == .timedOut {
            throw JarvisAPIError.timedOut
        } catch {
            throw JarvisAPIError.unreachable
        }
    }

    static func isJPEG(_ data: Data, contentType: String?) -> Bool {
        let type = contentType?.split(separator: ";").first?.trimmingCharacters(in: .whitespaces).lowercased()
        return type == "image/jpeg" && data.count <= maximumPhotoBytes && data.starts(with: [0xFF, 0xD8, 0xFF])
    }

    private func request<Response: Decodable>(
        path: String,
        method: String,
        body: (any Encodable)? = nil,
        upload: Data? = nil,
        token: String? = nil,
        headers: [String: String] = [:],
        expectedBinding: UUID? = nil,
        limit: Int = BoundedAPIResponse.maximumBytes,
        requestTimeout: TimeInterval? = nil,
        resourceTimeout: TimeInterval? = nil,
        cooldown: Bool = false,
        response: Response.Type
    ) async throws -> Response {
        try Task.checkCancellation()
        if let expectedBinding, expectedBinding != bindingID { throw JarvisAPIError.invalidConfiguration }
        guard let baseURL else { throw JarvisAPIError.invalidConfiguration }
        guard let url = URL(string: path, relativeTo: baseURL)?.absoluteURL else {
            throw JarvisAPIError.invalidConfiguration
        }
        var request = URLRequest(url: url)
        request.httpMethod = method
        if let requestTimeout { request.timeoutInterval = requestTimeout }
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let body {
            request.httpBody = try encoder.encode(AnyEncodable(body))
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        } else if let upload {
            request.httpBody = upload
            request.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
        }
        if let token { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        headers.forEach { request.setValue($1, forHTTPHeaderField: $0) }

        do {
            let (data, rawResponse) = try await BoundedAPIResponse.read(session: session, request: request, limit: limit,
                                                                           requestTimeout: requestTimeout, resourceTimeout: resourceTimeout)
            try Task.checkCancellation()
            if let expectedBinding, expectedBinding != bindingID { throw JarvisAPIError.invalidConfiguration }
            guard let http = rawResponse as? HTTPURLResponse else { throw JarvisAPIError.invalidResponse }
            guard (200..<300).contains(http.statusCode) else {
                if http.statusCode == 401 { throw JarvisAPIError.unauthorized }
                let body = try? decoder.decode(APIErrorBody.self, from: data)
                if cooldown, http.statusCode == 429, let seconds = body?.retry_after_secs, seconds >= 1 {
                    throw CryptoCooldown(seconds: min(seconds, Crypto.maxRetrySecs))
                }
                if body?.code == "pairing_password_not_set" {
                    throw JarvisAPIError.rejected(status: http.statusCode, message: "Set an account password on an active device first.")
                }
                throw JarvisAPIError.rejected(status: http.statusCode, message: body?.error)
            }
            if Response.self == EmptyOrJSON.self, data.isEmpty {
                return EmptyOrJSON() as! Response
            }
            return try decoder.decode(Response.self, from: data)
        } catch let error as JarvisAPIError {
            throw error
        } catch let error as CryptoCooldown {
            throw error
        } catch is CancellationError {
            throw CancellationError()
        } catch let error as URLError where error.code == .timedOut {
            throw JarvisAPIError.timedOut
        } catch is DecodingError {
            throw JarvisAPIError.invalidResponse
        } catch {
            throw JarvisAPIError.unreachable
        }
    }
}

private struct EmptyOrJSON: Codable {}

private struct AnyEncodable: Encodable {
    private let encodeValue: (Encoder) throws -> Void
    init(_ value: any Encodable) { encodeValue = { try value.encode(to: $0) } }
    func encode(to encoder: Encoder) throws { try encodeValue(encoder) }
}
