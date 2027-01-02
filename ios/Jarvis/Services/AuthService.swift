import CryptoKit
import Foundation
import LocalAuthentication
import Security

enum DeviceLoginError: LocalizedError, Equatable {
    case deviceRejected
    case loginRejected

    var errorDescription: String? {
        switch self {
        case .deviceRejected:
            "Device challenge refused (HTTP 401). Check whether this iPhone is still approved in Core Admin. If revoked, explicitly reset its local binding and request approval again."
        case .loginRejected:
            "Password/device login refused (HTTP 401). Check the account password. If correct, this installation's key may not match the approved device. No settings or keys were erased."
        }
    }
}

/// The signed approval was sent, but no clear answer came: Core may or may not have done it.
struct ApprovalOutcomeUnknown: LocalizedError {
    var errorDescription: String? { "The Home Node did not confirm it, so the outcome is unknown. Refresh, or sign in again if asked." }
}

/// An approval stopped on this device before anything was signed or sent.
enum ApprovalInterrupted: LocalizedError, Equatable {
    case busy, cancelled, denied

    var errorDescription: String? {
        switch self {
        case .busy: "Another approval is in progress."
        case .cancelled: "Cancelled; Face ID or Touch ID is required."
        case .denied: "Face ID or Touch ID did not recognise you. Try again."
        }
    }
}

enum AuthServiceOutcome: Equatable {
    case needsEnrollment
    case needsPassword
    case needsActivation
    case awaitingApproval(expiresAt: Date)
    case authenticated
    case signedOut
}

actor AuthService {
    private var approvalRunning = false
    private var renewal: Task<AuthServiceOutcome, Error>?
    /// Core or Face ID refused a renewal. Until a sign-in succeeds or the binding is
    /// erased, restore asks for the password without a prompt, so returning to the app
    /// does not prompt again and spend one of Core's per-IP login attempts.
    private var renewalRefused = false
    private let api: JarvisAPIClient
    private let identity: DeviceIdentityStore
    private let credentials: SecureCredentialStore
    private let authenticateBiometric: @Sendable (String) async -> (result: LocalUnlockResult, context: LAContext?)

    init(
        api: JarvisAPIClient,
        identity: DeviceIdentityStore = DeviceIdentityStore(),
        credentials: SecureCredentialStore = SecureCredentialStore(),
        authenticateBiometric: @escaping @Sendable (String) async -> (result: LocalUnlockResult, context: LAContext?) = {
            await BiometricLock().biometricOnly(reason: $0)
        }
    ) {
        self.api = api
        self.identity = identity
        self.credentials = credentials
        self.authenticateBiometric = authenticateBiometric
    }

    /// `renew: false` skips the Face ID-only renewal and asks for the password
    /// when Core requires one (a just-paired device has no password sign-in yet).
    func restore(password: String? = nil, renew: Bool = true) async throws -> AuthServiceOutcome {
        if let session = try await credentials.session() {
            do {
                let _: AuthenticatedIdentity = try await api.get("/v1/auth/me", token: session.token)
                return .authenticated
            } catch JarvisAPIError.unauthorized {
                try await credentials.clearSession()
            }
        }
        if let deviceId = try await credentials.deviceId() {
            let status: AccountStatus = try await api.get("/v1/auth/account/status")
            if status.passwordRequired && password == nil {
                guard renew, !renewalRefused else { return .needsPassword }
                // A restore that starts while one is renewing shares its prompt and result.
                if let renewal { return try await renewal.value }
                let task = Task { try await renewWithoutPassword(deviceId: deviceId) }
                renewal = task
                defer { renewal = nil }
                return try await task.value
            }
            try await login(deviceId: deviceId, password: password)
            return .authenticated
        }
        if let ticket = try await credentials.pairingTicket() {
            return try await poll(ticket: ticket)
        }
        let status: AccountStatus = try await api.get("/v1/auth/account/status")
        return status.bootstrapRequired ? .needsActivation : .needsEnrollment
    }

    func requestEnrollment(deviceName: String, password: String? = nil) async throws -> AuthServiceOutcome {
        if try await credentials.deviceId() != nil { return try await restore(password: password) }
        if let ticket = try await credentials.pairingTicket() {
            return try await poll(ticket: ticket)
        }
        let request = EnrollmentRequest(
            name: deviceName.prefix(128).description,
            platform: "ios",
            publicKey: try await identity.publicKeyHex(),
            password: password
        )
        let response: PairingRequestResponse = try await api.post(
            "/v1/auth/pairing/requests",
            body: request
        )
        let ticket = PairingTicket(
            requestId: response.requestId,
            nonce: response.nonce,
            expiresAt: response.expiresAt
        )
        try await credentials.save(pairingTicket: ticket)
        return .awaitingApproval(expiresAt: Date(timeIntervalSince1970: TimeInterval(ticket.expiresAt)))
    }

    func refreshEnrollment() async throws -> AuthServiceOutcome {
        guard let ticket = try await credentials.pairingTicket() else { return .needsEnrollment }
        return try await poll(ticket: ticket)
    }

    func activateFirstDevice(deviceName: String, code: String, password: String) async throws -> AuthServiceOutcome {
        guard password.count >= 15, password.utf8.count <= 1024 else { throw JarvisAPIError.invalidAccountPassword }
        let response = try await api.activateFirstDevice(EnrollmentRequest(name: String(deviceName.prefix(128)),
            platform: "ios", publicKey: try await identity.publicKeyHex(), password: password), code: code)
        try await credentials.save(deviceId: response.deviceId)
        try await login(deviceId: response.deviceId, password: password)
        return .authenticated
    }

    func sessionToken() async throws -> String? { try await credentials.session()?.token }

    func homeNodeRegistry() async throws -> HomeNodeRegistry {
        let binding = await api.binding()
        guard let token = try await credentials.session()?.token else { throw JarvisAPIError.unauthorized }
        return try await api.get("/v1/system/registry", token: token, expectedBinding: binding)
    }

    func modelPolicy() async throws -> ModelPolicySnapshot {
        let binding = await api.binding()
        guard let token = try await credentials.session()?.token else { throw JarvisAPIError.unauthorized }
        return try await api.get("/v1/system/models", token: token, expectedBinding: binding)
    }

    func ibkrStatus() async throws -> IbkrStatus {
        let binding = await api.binding()
        guard let token = try await credentials.session()?.token else { throw JarvisAPIError.unauthorized }
        return try await api.ibkrStatus(token: token, expectedBinding: binding)
    }

    /// Authenticated GET for read-only owner routes, bound to the current origin.
    func ownerGet<Response: Decodable>(_ path: String) async throws -> Response {
        let binding = await api.binding()
        guard let token = try await credentials.session()?.token else { throw JarvisAPIError.unauthorized }
        return try await api.get(path, token: token, expectedBinding: binding)
    }

    func registeredDeviceID() async -> UUID? { try? await credentials.deviceId() }

    /// PUT or DELETE this device's own APNs push target. Core binds it to the
    /// session's device; no other device can be named.
    func setPushTarget(_ target: (token: String, environment: String)?) async throws {
        let binding = await api.binding()
        guard let token = try await credentials.session()?.token else { throw JarvisAPIError.unauthorized }
        if let target {
            try await api.put("/v1/devices/self/push", body: ["apns_token": target.token, "apns_env": target.environment],
                              token: token, expectedBinding: binding)
        } else {
            try await api.deletePushTarget(token: token, expectedBinding: binding)
        }
    }

    /// This installation's key fingerprint, shown while it waits for pairing approval.
    func ownKeyFingerprint() async throws -> String {
        try PairingFingerprint.of(publicKeyHex: try await identity.existingPublicKeyHex())
    }

    /// Approve one pairing request: verify the fingerprint locally, build the exact
    /// v1 message, then sign with the context of that one Face ID / Touch ID prompt.
    func approvePairing(_ item: PairingApprovalItem) async throws { try await exclusive {
        let fingerprint = try PairingFingerprint.verified(item)
        let binding = await api.binding()
        guard let token = try await credentials.session()?.token,
              let device = try await credentials.deviceId() else { throw JarvisAPIError.unauthorized }
        // Core owns the user binding; learn it from the authenticated session.
        let me: AuthenticatedIdentity = try await api.get("/v1/auth/me", token: token, expectedBinding: binding)
        guard me.deviceId == device else { throw JarvisAPIError.unauthorized }
        // Built once before prompting, so a malformed request never prompts.
        _ = try DeviceIdentityStore.pairingApprovalMessage(
            requestId: item.id, nonceHex: item.nonce, candidatePublicKeyHex: item.candidate_public_key,
            userId: me.userId, approverDeviceId: device, expiresAt: item.expires_at)
        try requireUnexpired(item)
        // The verified key comes first, so a candidate-chosen name cannot pose as it.
        let context = try await requireBiometric("Pair key \(PairingFingerprint.grouped(String(fingerprint.prefix(16)))): "
            + "\"\(PairingFingerprint.displayName(item.device_name, max: 40))\" (\(PairingFingerprint.displayName(item.platform, max: 16)))")
        defer { context.invalidate() }
        guard await api.binding() == binding, try await credentials.session()?.token == token,
              try await credentials.deviceId() == device else { throw JarvisAPIError.unauthorized }
        try requireUnexpired(item)
        try Task.checkCancellation()
        let signature = try await identity.signPairingApproval(
            requestId: item.id, nonceHex: item.nonce, candidatePublicKeyHex: item.candidate_public_key,
            userId: me.userId, approverDeviceId: device, expiresAt: item.expires_at, context: context)
        try await pairingDecision("/v1/auth/pairing/requests/\(item.id.uuidString)/approve",
                                  body: ["signature": signature], token: token, binding: binding)
    } }

    /// Deny one pairing request. Also gated on Face ID / Touch ID.
    func denyPairing(_ item: PairingApprovalItem) async throws { try await exclusive {
        let binding = await api.binding()
        guard let token = try await credentials.session()?.token else { throw JarvisAPIError.unauthorized }
        try await requireBiometric("Deny pairing of \"\(PairingFingerprint.displayName(item.device_name, max: 40))\"").invalidate()
        guard await api.binding() == binding, try await credentials.session()?.token == token else { throw JarvisAPIError.unauthorized }
        try await pairingDecision("/v1/auth/pairing/requests/\(item.id.uuidString)/deny",
                                  body: [String: String](), token: token, binding: binding)
    } }

    /// One approval (fetch, prompt, sign, send) at a time across the app. A second one
    /// is refused rather than queued, so prompts never stack up behind each other.
    private func exclusive<T>(_ body: () async throws -> T) async throws -> T {
        guard !approvalRunning else { throw ApprovalInterrupted.busy }
        approvalRunning = true
        defer { approvalRunning = false }
        return try await body()
    }

    private func requireUnexpired(_ item: PairingApprovalItem) throws {
        guard item.expires_at > Int64(Date().timeIntervalSince1970) else {
            throw JarvisAPIError.rejected(status: 410, message: "This pairing request has expired.")
        }
    }

    /// Face ID / Touch ID only; returns the evaluated context that unlocks the device key.
    private func requireBiometric(_ reason: String) async throws -> LAContext {
        let (result, context) = await authenticateBiometric(reason)
        if case let .unavailable(message) = result { throw JarvisAPIError.rejected(status: 403, message: message) }
        if result == .denied { throw ApprovalInterrupted.denied }
        guard result == .unlocked, let context else {
            throw ApprovalInterrupted.cancelled
        }
        return context
    }

    /// Core answers 401 for an unknown, handled or expired request too; report that
    /// as a refusal instead of ending the session (the next read still detects a real 401).
    private func pairingDecision(_ path: String, body: [String: String], token: String, binding: UUID) async throws {
        do {
            try await api.postDiscardingResponse(path, body: body, token: token, expectedBinding: binding)
        } catch JarvisAPIError.unauthorized {
            throw JarvisAPIError.rejected(status: 401, message: "Core refused this decision. The request may have expired or been handled already.")
        }
    }

    func setModelEnabled(_ entry: ModelAccessEntry, policyHash: String) async throws { try await exclusive {
        let binding = await api.binding()
        guard let token = try await credentials.session()?.token,
              let device = try await credentials.deviceId() else { throw JarvisAPIError.unauthorized }
        let snapshot: ModelPolicySnapshot = try await api.get("/v1/system/models", token: token, expectedBinding: binding)
        let now = Int64(Date().timeIntervalSince1970)
        guard snapshot.mutable, snapshot.policy_sha256 == policyHash, snapshot.device_id == device,
              snapshot.server_time >= now - 30, snapshot.server_time <= now + 30,
              snapshot.models.contains(where: { $0.provider == entry.provider && $0.model == entry.model && $0.enabled == entry.enabled })
        else { throw JarvisAPIError.rejected(status: 409, message: "Model policy changed. Refresh before approving.") }
        var bytes = [UInt8](repeating: 0, count: 32)
        guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else { throw JarvisAPIError.invalidResponse }
        let approval = ModelToggleApproval(request: UUID(), nonce: Data(bytes), user: snapshot.user_id, device: device,
            issued: now, expires: now + 120, provider: entry.provider, model: entry.model, enabled: !entry.enabled, hash: policyHash)
        _ = try approval.message()
        let key = try await identity.existingPublicKeyHex()
        try Task.checkCancellation()
        // Every change gets its own Face ID / Touch ID prompt; nothing is remembered.
        let context = try await requireBiometric("\(entry.enabled ? "Disable" : "Enable") a Jarvis model")
        defer { context.invalidate() }
        guard await api.binding() == binding, try await credentials.session()?.token == token,
              try await credentials.deviceId() == device, try await identity.existingPublicKeyHex() == key,
              Int64(Date().timeIntervalSince1970) < approval.expires else { throw JarvisAPIError.unauthorized }
        try Task.checkCancellation()
        let signature = try await identity.signModelToggle(approval, context: context)
        let result: StatusResponse = try await api.post("/v1/system/config/privileged", body: approval.signed(signature), token: token, expectedBinding: binding)
        guard result.status == "active" else { throw JarvisAPIError.rejected(status: 503, message: "Model activation was not confirmed. Refresh its status.") }
    } }
    /// Replace the owner routing document. Mirrors desktop `set_model_routing`: validate
    /// against a fresh snapshot, then sign bytes built here from the typed document. Any
    /// change gets its own Face ID / Touch ID prompt naming any cost relaxation or
    /// web-search opt-in.
    func setModelRouting(_ routing: RoutingDocument, routingHash: String) async throws { try await exclusive {
        let binding = await api.binding()
        guard let token = try await credentials.session()?.token,
              let device = try await credentials.deviceId() else { throw JarvisAPIError.unauthorized }
        let snapshot: ModelPolicySnapshot = try await api.get("/v1/system/models", token: token, expectedBinding: binding)
        let now = Int64(Date().timeIntervalSince1970)
        guard snapshot.routingMode == .editable, snapshot.routing_sha256 == routingHash, snapshot.device_id == device,
              snapshot.server_time >= now - 30, snapshot.server_time <= now + 30
        else { throw JarvisAPIError.rejected(status: 409, message: "Model routing, device or clock changed; refresh and try again.") }
        if let issue = RoutingRules.issue(routing, discovered: snapshot.models.map { RouteEntry($0.provider, $0.model) }) {
            throw JarvisAPIError.rejected(status: 400, message: issue)
        }
        let relaxed = RoutingRules.relaxation(current: snapshot.currentRouting, next: routing)
        var bytes = [UInt8](repeating: 0, count: 32)
        guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else { throw JarvisAPIError.invalidResponse }
        let approval = ModelRoutingApproval(request: UUID(), nonce: Data(bytes), user: snapshot.user_id, device: device,
            issued: now, expires: now + RoutingRules.approvalSeconds, routing: routing, hash: routingHash)
        _ = try approval.message()
        // The broker reads one 16 KiB frame; refuse before prompting.
        let sized = try approval.signed(String(repeating: "00", count: 64))
        guard try JSONEncoder().encode(["request": sized]).count < 16 * 1024 else {
            throw JarvisAPIError.rejected(status: 400, message: "Routing is too large to send")
        }
        let key = try await identity.existingPublicKeyHex()
        try Task.checkCancellation()
        let context = try await requireBiometric(relaxed.prompt)
        defer { context.invalidate() }
        guard await api.binding() == binding, try await credentials.session()?.token == token,
              try await credentials.deviceId() == device, try await identity.existingPublicKeyHex() == key,
              Int64(Date().timeIntervalSince1970) < approval.expires else { throw JarvisAPIError.unauthorized }
        try Task.checkCancellation()
        let signature = try await identity.signModelRouting(approval, context: context)
        let result: StatusResponse
        do {
            result = try await api.post("/v1/system/config/privileged", body: approval.signed(signature), token: token, expectedBinding: binding)
        } catch JarvisAPIError.rejected(let status, _) {
            throw JarvisAPIError.rejected(status: status, message: RoutingRules.refused(status: status))
        } catch JarvisAPIError.unreachable, JarvisAPIError.timedOut {
            throw JarvisAPIError.rejected(status: 503, message: "Outcome unknown; refresh the model status")
        }
        guard result.status == "active" else { throw JarvisAPIError.rejected(status: 503, message: "Activation not confirmed. Refresh the routing status.") }
    } }

    /// Replace the monthly hard and soft budget (EUR cents). Mirrors desktop
    /// `set_monthly_budget`: checks a fresh snapshot, then signs bytes built here from the
    /// typed amounts behind a Face ID / Touch ID prompt that names them.
    func setMonthlyBudget(hardCents: Int64, softCents: Int64, budgetHash: String) async throws { try await exclusive {
        if let issue = BudgetRules.issue(hard: hardCents, soft: softCents) { throw JarvisAPIError.rejected(status: 400, message: issue) }
        let binding = await api.binding()
        guard let token = try await credentials.session()?.token,
              let device = try await credentials.deviceId() else { throw JarvisAPIError.unauthorized }
        let snapshot: ModelPolicySnapshot = try await api.get("/v1/system/models", token: token, expectedBinding: binding)
        let now = Int64(Date().timeIntervalSince1970)
        guard snapshot.budgetEditable, snapshot.budget_sha256 == budgetHash, snapshot.device_id == device,
              snapshot.server_time >= now - 30, snapshot.server_time <= now + 30
        else { throw JarvisAPIError.rejected(status: 409, message: "Monthly budget, device or clock changed; refresh and try again.") }
        var bytes = [UInt8](repeating: 0, count: 32)
        guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else { throw JarvisAPIError.invalidResponse }
        let budget = MonthlyBudget(monthly_hard_cents: hardCents, monthly_soft_cents: softCents)
        // Same lifetime as routing: it must outlive the biometric prompt.
        let approval = MonthlyBudgetApproval(request: UUID(), nonce: Data(bytes), user: snapshot.user_id, device: device,
            issued: now, expires: now + RoutingRules.approvalSeconds, budget: budget, hash: budgetHash)
        _ = try approval.message()
        let key = try await identity.existingPublicKeyHex()
        try Task.checkCancellation()
        let context = try await requireBiometric(BudgetRules.prompt(budget))
        defer { context.invalidate() }
        guard await api.binding() == binding, try await credentials.session()?.token == token,
              try await credentials.deviceId() == device, try await identity.existingPublicKeyHex() == key,
              Int64(Date().timeIntervalSince1970) < approval.expires else { throw JarvisAPIError.unauthorized }
        try Task.checkCancellation()
        let signature = try await identity.signMonthlyBudget(approval, context: context)
        let result: StatusResponse
        do {
            result = try await api.post("/v1/system/config/privileged", body: approval.signed(signature), token: token, expectedBinding: binding)
        } catch JarvisAPIError.rejected(let status, _) {
            throw JarvisAPIError.rejected(status: status, message: BudgetRules.refused(status: status))
        } catch JarvisAPIError.unreachable, JarvisAPIError.timedOut {
            throw JarvisAPIError.rejected(status: 503, message: "Outcome unknown; refresh the budget")
        }
        guard result.status == "active" else { throw JarvisAPIError.rejected(status: 503, message: "Activation not confirmed. Refresh the budget.") }
    } }

    // Origin changes must clear server-specific state before the new host is
    // configured. No revocation request is sent to the replacement host.
    func clearLocalBinding() async throws {
        renewalRefused = false
        try await credentials.reset(); try await identity.reset()
    }

    /// Silent launch-time move of an older device key behind Face ID / Touch ID.
    func migrateIdentity() async throws { try await identity.migrateIfNeeded() }

    func requiresLocalUnlock() async throws -> Bool {
        let hasSession = try await credentials.session() != nil
        let hasRegisteredDevice = try await credentials.deviceId() != nil
        return hasSession || hasRegisteredDevice
    }

    func logout() async throws -> AuthServiceOutcome {
        if let token = try await credentials.session()?.token {
            let _: StatusResponse? = try? await api.post(
                "/v1/auth/logout",
                token: token,
                response: StatusResponse.self
            )
        }
        try await credentials.clearSession()
        return .signedOut
    }

    /// Revokes this device on Core with a signed device-revoke approval. Throws unless
    /// Core confirmed; erases nothing (the user decides, see `eraseLocally`). Returns Core's
    /// warning about a revoke that is done, or nil.
    @discardableResult
    func unlinkDevice() async throws -> String? { try await exclusive {
        let signedIn = try await signedIn()
        return try await revoke(signedIn, target: signedIn.device, reason: "Unlink this device from Jarvis")
    } }

    /// Revokes another device of this account. The prompt names it from a fresh device
    /// list, with its short id; an id Core does not list as active is refused before
    /// anything is signed. `unlocked` is checked again after Face ID, before signing.
    /// Returns Core's warning about a revoke that is done, or nil.
    @discardableResult
    func revokeDevice(_ id: UUID, unlocked: @Sendable () async -> Bool = { true }) async throws -> String? { try await exclusive {
        let signedIn = try await signedIn()
        guard id != signedIn.device else {
            throw JarvisAPIError.rejected(status: 409, message: "Use Reset this device to remove this iPhone.")
        }
        let list: DeviceListResponse = try await accountDecision {
            try await api.get("/v1/devices", token: signedIn.token, expectedBinding: signedIn.binding)
        }
        let matches = list.devices.filter { UUID(uuidString: $0.id) == id && $0.status == "active" }
        guard matches.count == 1, let target = matches.first else {
            throw JarvisAPIError.rejected(status: 404, message: "Core no longer lists this device as active.")
        }
        return try await revoke(signedIn, target: id, reason: "Revoke \"\(PairingFingerprint.displayName(target.name, max: 40))\" "
            + "(\(PairingFingerprint.displayName(target.platform, max: 16)), \(Self.shortId(id)))", unlocked: unlocked)
    } }

    /// Changes the account password with the current one. Core binds the new verifier to
    /// this device's signed approval and then ends every session, so this session is
    /// cleared here and the user signs in again with the new password.
    func changePassword(current: String, new: String) async throws { try await exclusive {
        guard Self.acceptableCurrentPassword(current) else {
            throw JarvisAPIError.rejected(status: 400, message: "Enter the current account password.")
        }
        guard Self.acceptablePassword(new) else {
            throw JarvisAPIError.rejected(status: 400, message: "Choose a new password of at least 15 characters and at most 1024 bytes, without control characters.")
        }
        let signedIn = try await signedIn()
        let approval: AccountApproval
        do {
            approval = try await accountDecision {
                try await api.post("/v1/auth/account/password/requests", body: ["password": new, "current_password": current],
                                   token: signedIn.token, expectedBinding: signedIn.binding)
            }
        } catch JarvisAPIError.rejected(let status, _) where status == 401 {
            throw JarvisAPIError.rejected(status: 401, message: "The current password was not accepted, or the session expired.")
        }
        // Sign only the request Core just issued for this account's own password.
        try approval.require(action: AccountApproval.passwordSet, user: signedIn.user, device: signedIn.device,
                             target: signedIn.user, now: Int64(Date().timeIntervalSince1970))
        try await signAndApprove(approval, signedIn: signedIn, reason: "Change the Jarvis account password")
        // Core already ended every session; a local clearing failure must not report "not changed".
        try? await credentials.clearSession()
    } }

    /// Forgotten-password recovery from this signed-in device: no current password. The
    /// signed request only waits on Core until the owner confirms it as root on the Home Node;
    /// Core then ends every session. Returns the request id to confirm there.
    func resetPassword(new: String) async throws -> UUID { try await exclusive {
        guard Self.acceptablePassword(new) else {
            throw JarvisAPIError.rejected(status: 400, message: "Choose a new password of at least 15 characters and at most 1024 bytes, without control characters.")
        }
        let signedIn = try await signedIn()
        let approval: AccountApproval
        do {
            approval = try await accountDecision {
                try await api.post("/v1/auth/account/password/reset-requests", body: ["password": new],
                                   token: signedIn.token, expectedBinding: signedIn.binding)
            }
        } catch JarvisAPIError.rejected(let status, _) where status == 401 {
            throw JarvisAPIError.rejected(status: 401, message: "Not accepted on this device, or the session expired.")
        }
        // Sign only the reset Core just issued for this account's own password.
        try approval.require(action: AccountApproval.passwordReset, user: signedIn.user, device: signedIn.device,
                             target: signedIn.user, now: Int64(Date().timeIntervalSince1970))
        try await signAndApprove(approval, signedIn: signedIn, reason: "Reset Jarvis account password",
                                 expectedStatus: "pending_confirmation")
        return approval.request_id
    } }

    /// The current password is only checked by Core; here just non-empty, bounded, no controls.
    static func acceptableCurrentPassword(_ password: String) -> Bool {
        !password.isEmpty && password.utf8.count <= 1024
            && !password.unicodeScalars.contains { $0.properties.generalCategory == .control }
    }

    /// First 8 hex digits of a device id, shown next to its (server-chosen) name.
    static func shortId(_ id: UUID) -> String { String(id.uuidString.lowercased().prefix(8)) }

    /// Core's account password rules: at least 15 characters, at most 1024 UTF-8 bytes, no controls.
    static func acceptablePassword(_ password: String) -> Bool {
        password.unicodeScalars.count >= 15 && password.utf8.count <= 1024
            && !password.unicodeScalars.contains { $0.properties.generalCategory == .control }
    }

    /// Core first settles a copied trade that is being sent, which can take over 20 s.
    private static let revokeTimeout: TimeInterval = 45

    private struct SignedIn { let binding: UUID; let token: String; let device: UUID; let user: UUID }

    /// The signed-in session, confirmed by Core to belong to this device.
    private func signedIn() async throws -> SignedIn {
        let binding = await api.binding()
        guard let device = try await credentials.deviceId() else {
            throw JarvisAPIError.rejected(status: 409, message: "This device is not paired, so there is nothing to revoke on Core.")
        }
        guard let token = try await credentials.session()?.token else {
            throw JarvisAPIError.rejected(status: 401, message: "Not signed in, so Core cannot be asked for this change.")
        }
        let me: AuthenticatedIdentity = try await accountDecision {
            try await api.get("/v1/auth/me", token: token, expectedBinding: binding)
        }
        guard me.deviceId == device else { throw JarvisAPIError.rejected(status: 401, message: "Session does not belong to this device.") }
        return SignedIn(binding: binding, token: token, device: device, user: me.userId)
    }

    private func revoke(_ signedIn: SignedIn, target: UUID, reason: String,
                        unlocked: @Sendable () async -> Bool = { true }) async throws -> String? {
        let approval: AccountApproval = try await accountDecision {
            try await api.post("/v1/devices/\(target.uuidString)/revoke-request", body: [String: String](),
                               token: signedIn.token, expectedBinding: signedIn.binding)
        }
        try approval.require(action: AccountApproval.deviceRevoke, user: signedIn.user, device: signedIn.device, target: target,
                             now: Int64(Date().timeIntervalSince1970))
        let warning = try await signAndApprove(approval, signedIn: signedIn, reason: reason, timeout: Self.revokeTimeout, unlocked: unlocked)
        // Core's text is data: sanitised and bounded.
        guard let warning, !warning.allSatisfy(\.isWhitespace) else { return nil }
        return PairingFingerprint.displayName(warning, max: 300)
    }

    /// One Face ID / Touch ID prompt, then the approval, only while nothing changed
    /// (including `unlocked`, where the caller needs the app unlocked). Returns the raw
    /// warning Core may add to a completed approval.
    @discardableResult
    private func signAndApprove(_ approval: AccountApproval, signedIn: SignedIn, reason: String,
                                expectedStatus: String = "completed", timeout: TimeInterval? = nil,
                                unlocked: @Sendable () async -> Bool = { true }) async throws -> String? {
        let context = try await requireBiometric(reason)
        defer { context.invalidate() }
        guard await unlocked(), await api.binding() == signedIn.binding, try await credentials.session()?.token == signedIn.token,
              try await credentials.deviceId() == signedIn.device, approval.expires_at > Int64(Date().timeIntervalSince1970) else {
            throw JarvisAPIError.rejected(status: 409, message: "Approval expired or session changed.")
        }
        try Task.checkCancellation()
        let signature = try await identity.signAccountApproval(approval, context: context)
        let revoke = approval.action == AccountApproval.deviceRevoke
        let result: StatusResponse
        do {
            result = try await accountDecision {
                try await api.post("/v1/auth/account/requests/\(approval.request_id.uuidString)/approve",
                                   body: ["signature": signature], token: signedIn.token, expectedBinding: signedIn.binding,
                                   timeout: timeout)
            }
        } catch JarvisAPIError.rejected(let status, _) where status == 503 {
            // The signed approval may have reached Core before the connection failed.
            throw ApprovalOutcomeUnknown()
        } catch let error where revoke {
            // Once a signed revoke is sent, only a 4xx says that it did not happen.
            if case let JarvisAPIError.rejected(status, _) = error, (400..<500).contains(status) { throw error }
            throw ApprovalOutcomeUnknown()
        }
        if revoke, result.status != expectedStatus { throw ApprovalOutcomeUnknown() }
        // A pending reset must name the request this device signed.
        guard result.status == expectedStatus, expectedStatus == "completed" || result.request_id == approval.request_id else {
            throw JarvisAPIError.rejected(status: 503, message: "Core did not confirm the change.")
        }
        return result.warning
    }

    /// Unlock requests waiting for this device, held up to `wait` seconds until one appears.
    /// Callers poll only while the app is in the foreground and unlocked. Staleness is
    /// checked when deciding, not here.
    func pendingUnlocks(wait: Int) async throws -> [UnlockRequestItem] {
        let binding = await api.binding()
        guard let token = try await credentials.session()?.token else { throw JarvisAPIError.unauthorized }
        // Stay inside the 15 s request timeout; Core holds the call at most 25 s.
        let list: UnlockRequestList = try await api.get("/v1/auth/unlock/pending?wait=\(min(max(wait, 0), 10))",
                                                        token: token, expectedBinding: binding)
        return list.requests
    }

    /// Choice sets by request id, kept until decided or expired. Fresh decoys on every look
    /// would leak the code: it is the one number in every set.
    private var unlockChoiceSets: [UUID: (createdAt: Int64, choices: [Int])] = [:]

    /// Three numbers for the owner to pick from, built here from the request Core lists for
    /// this id; one of them is the code the other device shows. Asking again for the same
    /// request returns the same three.
    func unlockChoices(_ id: UUID) async throws -> [Int] {
        let (_, _, item) = try await currentUnlock(id)
        let code = try UnlockCode.code(requestId: item.id, nonceHex: item.nonce)
        let now = Int64(Date().timeIntervalSince1970)
        unlockChoiceSets = unlockChoiceSets.filter { now - $0.value.createdAt <= 130 }
        if let cached = unlockChoiceSets[item.id]?.choices, cached.contains(code) { return cached }
        // Never evict a live set: that would hand out new decoys for it.
        guard unlockChoiceSets[item.id] != nil || unlockChoiceSets.count < Self.maxUnlockChoiceSets else { throw UnlockChoicesFull() }
        var random = SystemRandomNumberGenerator()
        let choices = UnlockCode.choices(for: code, using: &random)
        unlockChoiceSets[item.id] = (item.created_at, choices)
        return choices
    }

    static let maxUnlockChoiceSets = 16

    /// Approve another device's unlock with the owner's number pick: re-read the request by
    /// id and refuse a stale one. A wrong pick denies it without any prompt or signature;
    /// the right one signs the exact v1 unlock message after one Face ID / Touch ID prompt,
    /// only if `unlocked` still holds once the prompt is done.
    func approveUnlock(_ id: UUID, choice: Int, unlocked: @Sendable () async -> Bool = { true }) async throws { try await exclusive {
        let (binding, token, item) = try await currentUnlock(id)
        let code = try UnlockCode.code(requestId: item.id, nonceHex: item.nonce)
        guard choice == code else {
            try await postUnlockDeny(item.id, token: token, binding: binding)
            unlockChoiceSets[item.id] = nil
            throw UnlockWrongNumber()
        }
        guard let device = try await credentials.deviceId() else { throw JarvisAPIError.unauthorized }
        // Built once before prompting, so a malformed request never prompts.
        _ = try DeviceIdentityStore.unlockApprovalMessage(requestId: item.id, approverDeviceId: device, nonceHex: item.nonce)
        let context = try await requireBiometric("Unlock \"\(PairingFingerprint.displayName(item.device_name, max: 40))\" "
            + "(\(PairingFingerprint.displayName(item.platform, max: 16)))")
        defer { context.invalidate() }
        guard await unlocked(), await api.binding() == binding, try await credentials.session()?.token == token,
              try await credentials.deviceId() == device, Self.fresh(item) else {
            throw JarvisAPIError.rejected(status: 409, message: "Request expired, session changed or Jarvis locked.")
        }
        try Task.checkCancellation()
        let signature = try await identity.signUnlockApproval(requestId: item.id, approverDeviceId: device, nonceHex: item.nonce, context: context)
        let result: StatusResponse = try await accountDecision {
            try await api.post("/v1/auth/unlock/\(item.id.uuidString)/approve", body: ["signature": signature],
                               token: token, expectedBinding: binding)
        }
        guard result.status == "approved" else { throw JarvisAPIError.rejected(status: 503, message: "Core did not confirm the decision.") }
        unlockChoiceSets[item.id] = nil
    } }

    /// Deny another device's unlock. Also re-read by id and gated on Face ID / Touch ID; `unlocked`
    /// is checked again after the prompt.
    func denyUnlock(_ id: UUID, unlocked: @Sendable () async -> Bool = { true }) async throws { try await exclusive {
        let (binding, token, item) = try await currentUnlock(id)
        try await requireBiometric("Deny unlock of \"\(PairingFingerprint.displayName(item.device_name, max: 40))\"").invalidate()
        guard await unlocked(), await api.binding() == binding, try await credentials.session()?.token == token else {
            throw JarvisAPIError.rejected(status: 409, message: "Session changed or Jarvis locked; try again.")
        }
        try await postUnlockDeny(item.id, token: token, binding: binding)
        unlockChoiceSets[item.id] = nil
    } }

    private func postUnlockDeny(_ id: UUID, token: String, binding: UUID) async throws {
        let result: StatusResponse = try await accountDecision {
            try await api.post("/v1/auth/unlock/\(id.uuidString)/deny", body: [String: String](), token: token, expectedBinding: binding)
        }
        guard result.status == "denied" else { throw JarvisAPIError.rejected(status: 503, message: "Core did not confirm the decision.") }
    }

    /// The request as Core lists it right now, never a copy the UI held on to.
    private func currentUnlock(_ id: UUID) async throws -> (UUID, String, UnlockRequestItem) {
        let binding = await api.binding()
        guard let token = try await credentials.session()?.token else { throw JarvisAPIError.unauthorized }
        let list: UnlockRequestList = try await accountDecision {
            try await api.get("/v1/auth/unlock/pending?wait=0", token: token, expectedBinding: binding)
        }
        let matches = list.requests.filter { $0.id == id }
        guard matches.count == 1, let item = matches.first else {
            throw JarvisAPIError.rejected(status: 404, message: "This unlock request is no longer pending.")
        }
        guard Self.fresh(item) else {
            throw JarvisAPIError.rejected(status: 410, message: "This unlock request is too old; ask again on the other device.")
        }
        return (binding, token, item)
    }

    /// Core expires unlock requests after two minutes; anything older is refused here too.
    static func fresh(_ item: UnlockRequestItem, now: Int64 = Int64(Date().timeIntervalSince1970)) -> Bool {
        (-30...130).contains(now - item.created_at)
    }

    /// Core answers 401 for a refused account action too; report it instead of ending
    /// the session here.
    private func accountDecision<T>(_ call: () async throws -> T) async throws -> T {
        do { return try await call() }
        catch JarvisAPIError.unauthorized { throw JarvisAPIError.rejected(status: 401, message: "Core refused this change.") }
        catch JarvisAPIError.unreachable, JarvisAPIError.timedOut {
            throw JarvisAPIError.rejected(status: 503, message: "Home Node unreachable; the change was not confirmed.")
        }
    }

    /// Approve a pending agent action: re-read the list, take the one entry with this id,
    /// and sign only if it still reviews as approvable with the hash the owner was shown.
    /// One Face ID / Touch ID prompt; `unlocked` is checked again once it is done.
    func approveAgentAction(_ id: UUID, shownSha256: String, unlocked: @Sendable () async -> Bool = { true }) async throws { try await exclusive {
        let (binding, token, item) = try await currentAgentAction(id)
        guard case let .approvable(action, sha256) = AgentReview.of(item) else {
            throw JarvisAPIError.rejected(status: 409, message: "This action cannot be approved on this iPhone.")
        }
        guard sha256 == shownSha256.lowercased() else {
            throw JarvisAPIError.rejected(status: 409, message: "The action changed since it was shown. Review it again.")
        }
        guard let device = try await credentials.deviceId() else { throw JarvisAPIError.unauthorized }
        let nonce = item.nonce ?? ""
        // Built once before prompting, so a malformed entry never prompts.
        _ = try DeviceIdentityStore.agentApprovalMessage(pendingId: id, nonceHex: nonce, actionSha256Hex: sha256, deviceId: device)
        let context = try await requireBiometric(Self.agentPrompt(action))
        defer { context.invalidate() }
        guard await unlocked(), await api.binding() == binding, try await credentials.session()?.token == token,
              try await credentials.deviceId() == device else {
            throw JarvisAPIError.rejected(status: 409, message: "Session changed or Jarvis locked; nothing was approved.")
        }
        try Task.checkCancellation()
        let signature = try await identity.signAgentApproval(pendingId: id, nonceHex: nonce, actionSha256Hex: sha256,
                                                             deviceId: device, context: context)
        let result: AgentApprovalResult
        do {
            result = try await accountDecision {
                try await api.post("/v1/agent/pending/\(id.uuidString)/approve", body: ["signature": signature],
                                   token: token, expectedBinding: binding)
            }
        } catch JarvisAPIError.rejected(let status, let message) where status == 400 && message == "agent action failed" {
            // Core claims the action before it runs: a failed run is not pending any more.
            throw JarvisAPIError.rejected(status: 400, message: "Approved, but the action failed on the Home Node.")
        } catch JarvisAPIError.unauthorized, JarvisAPIError.rejected(401, _) {
            throw JarvisAPIError.rejected(status: 401, message: "Core refused this approval. The action may have expired or been handled already.")
        } catch {
            // A refusal is final; anything else may have reached Core before the answer failed.
            if let refusal = error as? JarvisAPIError, case let .rejected(status, _) = refusal, status != 503 { throw error }
            throw JarvisAPIError.rejected(status: 503, message: "The outcome is unknown. Refresh to see whether it ran.")
        }
        guard result.action == item.action else { throw JarvisAPIError.rejected(status: 503, message: "Core did not confirm the approval.") }
    } }

    /// Enable a memecoin copy wallet the owner disabled: Core's single-use challenge, checked
    /// to be for this wallet before any prompt, then one Face ID / Touch ID prompt naming it
    /// and the device signature over client-core `meme_copy_wallet_enable_message`.
    /// `unlocked` is checked again once the prompt is done. Every refusal is worded here.
    func enableMemeCopyWallet(_ address: String, unlocked: @Sendable () async -> Bool = { true }) async throws { try await exclusive {
        guard Memecoin.isWalletAddress(address) else { throw JarvisAPIError.invalidConfiguration }
        let binding = await api.binding()
        guard let token = try await credentials.session()?.token,
              let device = try await credentials.deviceId() else { throw JarvisAPIError.unauthorized }
        let challenge: MemeCopyEnableChallenge
        do { challenge = try await api.memeCopyEnableChallenge(address: address, token: token, expectedBinding: binding) }
        catch { throw Memecoin.copyEnableError(error, enabling: false) }
        try Memecoin.checkCopyEnableChallenge(challenge, address: address)
        // Built once before prompting, so a malformed challenge never prompts.
        _ = try DeviceIdentityStore.memeCopyWalletEnableMessage(address: address, nonceHex: challenge.nonce, deviceId: device)
        let context = try await requireBiometric("Enable copying paper wallet \(address)")
        defer { context.invalidate() }
        guard await unlocked(), await api.binding() == binding, try await credentials.session()?.token == token,
              try await credentials.deviceId() == device else {
            throw JarvisAPIError.rejected(status: 409, message: "Session changed or Jarvis locked; nothing was enabled.")
        }
        try Task.checkCancellation()
        let signature = try await identity.signMemeCopyWalletEnable(address: address, nonceHex: challenge.nonce, deviceId: device, context: context)
        let answer: MemeAnswer
        do { answer = try await api.enableMemeCopyWallet(address: address, signature: signature, token: token, expectedBinding: binding) }
        catch { throw Memecoin.copyEnableError(error, enabling: true) }
        guard answer.address == address, answer.disabled_by_owner == false else {
            throw JarvisAPIError.rejected(status: 502, message: "Core answered, but did not confirm the enable. Reload to check it.")
        }
    } }

    /// Deny a pending agent action, re-read by id and gated on Face ID / Touch ID; `unlocked`
    /// is checked again after the prompt. Also offered for actions this app cannot show.
    /// The prompt guards the phone UI; Core deny is unsigned by design: any owner session
    /// can cancel a pending action.
    func denyAgentAction(_ id: UUID, unlocked: @Sendable () async -> Bool = { true }) async throws { try await exclusive {
        let (binding, token, item) = try await currentAgentAction(id)
        try await requireBiometric("Deny agent action \(PairingFingerprint.displayName(item.action, max: 32))").invalidate()
        guard await unlocked(), await api.binding() == binding, try await credentials.session()?.token == token else {
            throw JarvisAPIError.rejected(status: 409, message: "Session changed or Jarvis locked; try again.")
        }
        let result: StatusResponse = try await accountDecision {
            try await api.post("/v1/agent/pending/\(id.uuidString)/deny", body: [String: String](), token: token, expectedBinding: binding)
        }
        guard result.status == "denied" else { throw JarvisAPIError.rejected(status: 503, message: "Core did not confirm the denial.") }
    } }

    /// The entry as Core lists it right now, never a copy the UI held on to.
    private func currentAgentAction(_ id: UUID) async throws -> (UUID, String, PendingAction) {
        let binding = await api.binding()
        guard let token = try await credentials.session()?.token else { throw JarvisAPIError.unauthorized }
        let list: PendingActionList = try await accountDecision {
            try await api.get("/v1/agent/pending", token: token, expectedBinding: binding)
        }
        let matches = list.pending.filter { UUID(uuidString: $0.pending_id) == id }
        guard matches.count == 1, let item = matches.first else {
            throw JarvisAPIError.rejected(status: 404, message: "This agent action is no longer pending.")
        }
        return (binding, token, item)
    }

    static func agentPrompt(_ action: ReviewedAgentAction) -> String {
        switch action {
        case let .writeFile(path, content):
            "Write \(PairingFingerprint.displayName(AgentReview.asciiPath(path), max: 60)) (\(content.utf8.count) bytes)"
        }
    }

    /// Erases this device's session, binding and key here only.
    func eraseLocally() async throws {
        renewalRefused = false
        var resetError: Error?
        do { try await credentials.reset() }
        catch { resetError = error }
        do { try await identity.reset() }
        catch { if resetError == nil { resetError = error } }
        if let resetError { throw resetError }
    }

    private func poll(ticket: PairingTicket) async throws -> AuthServiceOutcome {
        guard ticket.expiresAt > Int64(Date().timeIntervalSince1970) else {
            try await credentials.clearPairingTicket()
            return .needsEnrollment
        }
        let status: PairingStatusResponse = try await api.get(
            "/v1/auth/pairing/requests/\(ticket.requestId.uuidString)/status",
            headers: ["X-Jarvis-Pairing-Nonce": ticket.nonce]
        )
        switch status.status {
        case .pending:
            return .awaitingApproval(expiresAt: Date(timeIntervalSince1970: TimeInterval(ticket.expiresAt)))
        case .approved:
            guard let deviceId = status.deviceId else { throw JarvisAPIError.invalidResponse }
            try await credentials.save(deviceId: deviceId)
            try await credentials.clearPairingTicket()
            return try await restore(renew: false)
        case .denied, .expired:
            try await credentials.clearPairingTicket()
            return .needsEnrollment
        }
    }

    /// Face ID and the device signature alone. Core accepts that within 30 days of
    /// the last password sign-in and answers 401 otherwise (older Core always does).
    /// A Face ID mismatch also goes to the password screen, which still needs Face ID
    /// to sign: iOS reports it only after retrying inside its own prompt, so another
    /// round would run into the system lockout. Cancel, lockout and unavailable
    /// biometrics throw as before.
    private func renewWithoutPassword(deviceId: UUID) async throws -> AuthServiceOutcome {
        do {
            try await login(deviceId: deviceId, password: nil)
            return .authenticated
        } catch DeviceLoginError.loginRejected, ApprovalInterrupted.denied {
            renewalRefused = true
            return .needsPassword
        }
    }

    private func login(deviceId: UUID, password: String? = nil) async throws {
        // Prompt before fetching the challenge so a slow prompt cannot expire it.
        let context = try await requireBiometric("Sign in to Jarvis")
        defer { context.invalidate() }
        let challenge: ChallengeResponse
        do {
            challenge = try await api.post("/v1/auth/challenge", body: ChallengeRequest(deviceId: deviceId))
        } catch JarvisAPIError.unauthorized {
            throw DeviceLoginError.deviceRejected
        }
        let signature = try await identity.signLogin(challengeId: challenge.challengeId, deviceId: deviceId,
                                                     nonceHex: challenge.nonce, context: context)
        let response: LoginResponse
        do {
            response = try await api.post(
                "/v1/auth/login",
                body: LoginRequest(
                    deviceId: deviceId,
                    challengeId: challenge.challengeId,
                    signature: signature,
                    password: password
                )
            )
        } catch JarvisAPIError.unauthorized {
            throw DeviceLoginError.loginRejected
        }
        try await credentials.save(session: SecureSession(token: response.token, expiresAt: response.expiresAt))
        renewalRefused = false
    }
}

private struct StatusResponse: Decodable {
    let status: String
    let request_id: UUID?
    let warning: String?

    private enum CodingKeys: String, CodingKey { case status, request_id, warning }

    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        status = try values.decode(String.self, forKey: .status)
        request_id = try values.decodeIfPresent(UUID.self, forKey: .request_id)
        // A warning that is not text never turns a completed change into a failure.
        warning = try? values.decode(String.self, forKey: .warning)
    }
}
private struct AgentApprovalResult: Decodable { let action: String }

/// Too many unlock requests have live choice sets; deny some before picking another.
struct UnlockChoicesFull: LocalizedError {
    var errorDescription: String? { "Too many unlock requests; deny some first." }
}

/// The owner picked the wrong number; the unlock request has been denied.
struct UnlockWrongNumber: LocalizedError {
    var errorDescription: String? { "Wrong number. The unlock request was denied." }
}

/// Unlock number matching, mirroring client-core `unlock_code`: the first two bytes
/// (big-endian) of SHA-256("jarvis-unlock-code-v1\0" || request id || 32-byte nonce),
/// modulo 100. The requesting device shows it; the owner must pick it here.
enum UnlockCode {
    static func code(requestId: UUID, nonceHex: String) throws -> Int {
        guard let nonce = Data(strictHex: nonceHex), nonce.count == 32 else { throw DeviceIdentityError.invalidChallenge }
        var input = Data("jarvis-unlock-code-v1\0".utf8)
        input.append(requestId.rawBytes); input.append(nonce)
        let digest = Array(SHA256.hash(data: input))
        return (Int(digest[0]) << 8 | Int(digest[1])) % 100
    }

    /// The code and two distinct random decoys, shuffled.
    static func choices<R: RandomNumberGenerator>(for code: Int, using random: inout R) -> [Int] {
        var choices = [code]
        while choices.count < 3 {
            let decoy = Int.random(in: 0..<100, using: &random)
            if !choices.contains(decoy) { choices.append(decoy) }
        }
        return choices.shuffled(using: &random)
    }

    static func display(_ code: Int) -> String { String(format: "%02d", code) }
}
