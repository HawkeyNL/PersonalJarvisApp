//! Jarvis client — native (Rust) side.
//!
//! Holds device key material and does the signing. Private keys and session
//! tokens live in the operating system credential store and never enter the
//! app's ordinary metadata file. The private key is never exposed to JS.

use ed25519_dalek::{Signer, SigningKey};
use rand::{rand_core::UnwrapErr, rngs::SysRng, Rng};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Manager};

#[cfg(desktop)]
mod app_updates;
mod approvals;
mod copier;
mod local_speech;
mod local_speech_engine;
mod local_voices;
mod model_authorization;
mod model_control;
mod native_response;
mod photos;
mod realtime;
mod speech_playback;
#[cfg(desktop)]
mod tray;
mod voice_control;

// Serialize metadata/token transitions. Never hold this guard across an await.
static AUTH_STORAGE: Mutex<u64> = Mutex::new(0);
fn auth_storage() -> Result<std::sync::MutexGuard<'static, u64>, String> {
    AUTH_STORAGE
        .lock()
        .map_err(|_| "native auth storage unavailable".to_string())
}
fn advance_auth_epoch(epoch: &mut u64) -> Result<(), String> {
    *epoch = epoch
        .checked_add(1)
        .ok_or("native auth generation exhausted")?;
    Ok(())
}
fn validate_login_binding(
    current: u64,
    expected: u64,
    origin: Option<&str>,
    expected_origin: &str,
) -> Result<(), String> {
    if current != expected || origin != Some(expected_origin) {
        return Err("device login session changed".into());
    }
    Ok(())
}

/// Legacy desktop auth file. It is read only to migrate existing installs.
#[derive(Debug, Default, Serialize, Deserialize)]
struct LegacyAuthStore {
    private_key: Option<String>,
    device_id: Option<String>,
    token: Option<String>,
    #[serde(default)]
    update_endpoint: Option<String>,
    #[serde(default)]
    home_node_origin: Option<String>,
}

/// Ordinary, non-secret metadata that may remain in the app data directory.
#[derive(Debug, Default, Serialize, Deserialize)]
struct AuthMetadata {
    device_id: Option<String>,
    #[serde(default)]
    home_node_origin: Option<String>,
}

#[derive(Debug, Serialize)]
struct HomeNodeConfig {
    origin: Option<String>,
    configured: bool,
}

fn store_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    Ok(dir.join("auth.json"))
}

fn load_legacy_store(app: &AppHandle) -> Result<LegacyAuthStore, String> {
    let path = store_path(app)?;
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(LegacyAuthStore::default())
        }
        Err(_) => return Err("authentication metadata is unreadable".to_string()),
    };
    serde_json::from_slice(&bytes).map_err(|_| "authentication metadata is corrupt".to_string())
}

fn metadata_bytes(metadata: &AuthMetadata) -> Result<Vec<u8>, String> {
    serde_json::to_vec_pretty(metadata).map_err(|e| e.to_string())
}

fn load_metadata(app: &AppHandle) -> Result<AuthMetadata, String> {
    let legacy = load_legacy_store(app)?;
    let home_node_origin = validated_stored_origin(&legacy);
    Ok(AuthMetadata {
        device_id: legacy.device_id,
        home_node_origin,
    })
}

fn validated_stored_origin(legacy: &LegacyAuthStore) -> Option<String> {
    legacy
        .home_node_origin
        .as_deref()
        .and_then(|origin| normalize_home_node_origin(origin, cfg!(debug_assertions)).ok())
        .or_else(|| {
            legacy
                .update_endpoint
                .as_deref()
                .and_then(origin_from_legacy_update_endpoint)
        })
}

fn save_metadata(app: &AppHandle, metadata: &AuthMetadata) -> Result<(), String> {
    let path = store_path(app)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let bytes = metadata_bytes(metadata)?;
    let temporary = path.with_extension("json.tmp");
    std::fs::write(&temporary, bytes).map_err(|e| e.to_string())?;
    std::fs::rename(temporary, path).map_err(|e| e.to_string())
}

#[cfg(not(feature = "realtime-acceptance"))]
const KEY_SERVICE: &str = "com.hawkeynl.jarvis";
#[cfg(feature = "realtime-acceptance")]
const KEY_SERVICE: &str = "com.hawkeynl.jarvis.realtime-acceptance";

fn validate_acceptance_identity(identifier: &str) -> Result<(), &'static str> {
    if cfg!(feature = "realtime-acceptance")
        != (identifier == "com.hawkeynl.jarvis.realtime-acceptance")
    {
        return Err("acceptance app identity and credential isolation must be enabled together");
    }
    Ok(())
}
const KEY_ACCOUNT: &str = "device-private-key";
const TOKEN_ACCOUNT: &str = "session-token";
/// Both the device key and the bearer belong to one Home Node. Reusing the key
/// for another origin would let that host obtain login signatures it can
/// replay to the original node, so an origin change drops both.
const ORIGIN_BOUND_CREDENTIALS: [&str; 2] = [KEY_ACCOUNT, TOKEN_ACCOUNT];

fn credential(account: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(KEY_SERVICE, account)
        .map_err(|_| "secure credential storage is unavailable".to_string())
}

fn load_credential(account: &str) -> Result<Option<String>, String> {
    match credential(account)?.get_password() {
        Ok(value) => Ok(Some(value)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(_) => Err("secure credential storage is unavailable".to_string()),
    }
}

fn save_credential(account: &str, value: &str) -> Result<(), String> {
    credential(account)?
        .set_password(value)
        .map_err(|_| "secure credential storage is unavailable".to_string())
}

fn delete_credential(account: &str) -> Result<(), String> {
    match credential(account)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(_) => Err("secure credential storage is unavailable".to_string()),
    }
}

struct SecureAuth {
    metadata: AuthMetadata,
    private_key: Option<String>,
    token: Option<String>,
}

/// Migrate both legacy secrets as one operation. The plaintext file is only
/// rewritten after every present secret is safely in the OS credential store,
/// so a partial migration can never discard the device identity.
fn load_secure_auth(app: &AppHandle) -> Result<SecureAuth, String> {
    let _guard = auth_storage()?;
    load_secure_auth_unlocked(app)
}
fn load_secure_auth_unlocked(app: &AppHandle) -> Result<SecureAuth, String> {
    let legacy = load_legacy_store(app)?;
    let home_node_origin = validated_stored_origin(&legacy);
    let metadata = AuthMetadata {
        device_id: legacy.device_id.clone(),
        home_node_origin,
    };
    let had_legacy_secrets = legacy.private_key.is_some() || legacy.token.is_some();
    let mut private_key = load_credential(KEY_ACCOUNT)?;
    let mut token = load_credential(TOKEN_ACCOUNT)?;
    if private_key.is_none() {
        if let Some(value) = legacy.private_key {
            save_credential(KEY_ACCOUNT, &value)?;
            private_key = Some(value);
        }
    }
    if token.is_none() {
        if let Some(value) = legacy.token {
            save_credential(TOKEN_ACCOUNT, &value)?;
            token = Some(value);
        }
    }
    if had_legacy_secrets {
        save_metadata(app, &metadata)?;
    }
    Ok(SecureAuth {
        metadata,
        private_key,
        token,
    })
}

/// Caller holds AUTH_STORAGE. Signing must never manufacture a replacement
/// identity, nor recursively acquire the same non-reentrant mutex.
fn signing_key_unlocked(app: &AppHandle, allow_create: bool) -> Result<SigningKey, String> {
    let auth = load_secure_auth_unlocked(app)?;
    let key_hex = match auth.private_key {
        Some(key) => key,
        None => {
            if !allow_create || load_metadata(app)?.device_id.is_some() {
                return Err("Original device key unavailable; restore the original OS credential store or explicitly re-enroll this device".into());
            }
            let mut seed = [0u8; 32];
            UnwrapErr(SysRng).fill_bytes(&mut seed);
            let key_hex = hex::encode(seed);
            save_credential(KEY_ACCOUNT, &key_hex)?;
            key_hex
        }
    };
    let seed = hex::decode(&key_hex).map_err(|e| e.to_string())?;
    let seed: [u8; 32] = seed
        .try_into()
        .map_err(|_| "invalid stored key".to_string())?;
    Ok(SigningKey::from_bytes(&seed))
}

#[tauri::command]
fn device_info() -> serde_json::Value {
    let platform = if cfg!(target_os = "ios") {
        "ios"
    } else if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(target_os = "windows") {
        "windows"
    } else if cfg!(target_os = "android") {
        "android"
    } else {
        "linux"
    };
    serde_json::json!({ "platform": platform, "name": format!("Jarvis ({platform})") })
}

/// Return the device public key (hex), generating a keypair on first call.
#[tauri::command]
fn auth_public_key(app: AppHandle) -> Result<String, String> {
    let _guard = auth_storage()?;
    let key = signing_key_unlocked(&app, true)?;
    Ok(hex::encode(key.verifying_key().to_bytes()))
}

type ChallengeMessage =
    fn(uuid::Uuid, uuid::Uuid, &[u8]) -> Result<Vec<u8>, jarvis_client_core::ProtocolError>;

/// Callers pass the server's id and nonce; the domain and this device's id
/// are fixed here, so no command signs caller-chosen bytes.
fn sign_challenge(
    app: &AppHandle,
    id: &str,
    nonce_hex: &str,
    message: ChallengeMessage,
    expected_device_id: Option<&str>,
) -> Result<String, String> {
    let _guard = auth_storage()?;
    let id = uuid::Uuid::parse_str(id).map_err(|_| "invalid challenge".to_string())?;
    let device_id = load_metadata(app)?
        .device_id
        .and_then(|device_id| uuid::Uuid::parse_str(&device_id).ok())
        .ok_or("this device is not enrolled")?;
    if expected_device_id.is_some_and(|expected| expected != device_id.to_string()) {
        return Err("device login session changed".into());
    }
    let nonce = hex::decode(nonce_hex).map_err(|_| "invalid challenge".to_string())?;
    let message = message(id, device_id, &nonce).map_err(|_| "invalid challenge".to_string())?;
    let key = signing_key_unlocked(app, false)?;
    Ok(hex::encode(key.sign(&message).to_bytes()))
}

/// Persist the device id and session token after a successful login.
fn save_auth(
    app: &AppHandle,
    device_id: String,
    token: &str,
    origin: &str,
    epoch: u64,
) -> Result<(), String> {
    let mut guard = auth_storage()?;
    let current = load_metadata(app)?;
    validate_login_binding(*guard, epoch, current.home_node_origin.as_deref(), origin)?;
    advance_auth_epoch(&mut guard)?;
    load_secure_auth_unlocked(app)?;
    save_credential(TOKEN_ACCOUNT, token)?;
    let metadata = AuthMetadata {
        device_id: Some(device_id),
        home_node_origin: current.home_node_origin,
    };
    if let Err(error) = save_metadata(app, &metadata) {
        let _ = delete_credential(TOKEN_ACCOUNT);
        return Err(error);
    }
    Ok(())
}

fn native_http_client() -> Result<reqwest::Client, String> {
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(60))
        .build()
        .map_err(|_| "native HTTP client is unavailable".to_string())
}

fn authenticated_api_path(path: &str) -> bool {
    let route = path.split('?').next().unwrap_or(path);
    // URL parsing decodes `%2e%2e` into a dot segment and strips tabs,
    // newlines and trailing spaces before resolving dot segments, so the
    // checked route must already be the final one: visible ASCII only, no
    // percent-escapes and no dot segments in the path (route ids are UUIDs).
    if path.len() > 2048
        || !path.bytes().all(|byte| byte.is_ascii_graphic())
        || !path.starts_with("/v1/")
        || path.starts_with("//")
        || path.contains(['\\', '#'])
        || route.contains('%')
        || route.split('/').any(|part| part == "." || part == "..")
    {
        return false;
    }
    // Owner read models used by the Agents, Tasks and device pages. Exact routes only:
    // coding session lifecycle and agent actions stay outside this proxy.
    if [
        "/v1/agents",
        "/v1/coding/sessions",
        "/v1/agent/audit",
        "/v1/devices",
    ]
    .contains(&route)
    {
        return true;
    }
    let shared: &[&str] = &[
        "/v1/assistant",
        "/v1/events/capability",
        "/v1/conversations",
        "/v1/auth/logout",
        "/v1/auth/me",
        "/v1/auth/pairing/requests",
        "/v1/auth/unlock",
        "/v1/system",
        "/v1/holdings",
        "/v1/broker",
        "/v1/trading",
        "/v1/agent/pending",
        "/v1/voice",
        "/v1/roadmaps",
        "/v1/jobs",
        "/v1/photos",
        "/v1/memories",
    ];
    shared.iter().chain(ACCOUNT_ADMIN_ROUTES).any(|prefix| {
        route == *prefix
            || route
                .strip_prefix(prefix)
                .is_some_and(|remainder| remainder.starts_with('/'))
    })
}

/// Account administration signs its approval in this app behind Touch ID, so
/// only macOS proxies its routes. Elsewhere the page only lists devices; a
/// revocation runs on the Home Node.
const ACCOUNT_ADMIN_ROUTES: &[&str] = if cfg!(target_os = "macos") {
    &[
        "/v1/devices",
        "/v1/auth/account/password/requests",
        "/v1/auth/account/requests",
    ]
} else {
    &[]
};

/// The path below `/v1/trading/copier`, in lower case and without empty
/// segments, so neither spelling nor extra slashes slip past a route check.
fn copier_route(path: &str) -> Option<String> {
    let route = path.split('?').next().unwrap_or(path).to_ascii_lowercase();
    let segments: Vec<&str> = route.split('/').filter(|s| !s.is_empty()).collect();
    match segments.as_slice() {
        ["v1", "trading", "copier", rest @ ..] => Some(rest.join("/")),
        _ => None,
    }
}

/// Core may take about 150 s for a proposal: it reads the messages and asks the
/// AI model. Only that route waits longer than the client's own 60 s.
fn request_timeout(method: &reqwest::Method, path: &str) -> Option<Duration> {
    let route = copier_route(path)?;
    let segments: Vec<&str> = route.split('/').collect();
    matches!(segments.as_slice(), ["channels", id, "proposals"] if id.bytes().all(|b| b.is_ascii_digit()))
        .then_some(Duration::from_secs(180))
        .filter(|_| method == reqwest::Method::POST)
}

/// Routes the webview proxy may only read: devices, and the signal copier's
/// signed limits.
fn read_only_route(path: &str) -> bool {
    path.split('?').next() == Some("/v1/devices")
        || copier_route(path).is_some_and(|route| route.starts_with("mandates"))
}

/// Approve routes that only native code may call, with a signature it made,
/// the memecoin strategy and copy wallet enable routes (challenge and signed
/// enable) and the signal copier's resume, mandate and approve routes,
/// matched on non-empty segments so extra slashes do not slip past.
fn native_only_route(path: &str) -> bool {
    let route = path.split('?').next().unwrap_or(path);
    let segments: Vec<&str> = route.split('/').filter(|s| !s.is_empty()).collect();
    if segments.starts_with(&["v1", "trading", "meme", "strategies"])
        && segments.get(5) == Some(&"enable")
    {
        return true;
    }
    if segments.starts_with(&["v1", "trading", "meme", "copy", "wallets"])
        && segments.get(6) == Some(&"enable")
    {
        return true;
    }
    if let Some(copier) = copier_route(path) {
        // Reading `mandates/{strategy}/{environment}` stays proxied.
        return matches!(
            copier.split('/').collect::<Vec<_>>().as_slice(),
            ["resume", ..] | ["mandates"] | ["channels", _, "approve", ..]
        );
    }
    route.ends_with("/approve")
        && [
            "/v1/auth/pairing/requests/",
            "/v1/auth/unlock/",
            "/v1/agent/pending/",
        ]
        .iter()
        .any(|prefix| route.starts_with(prefix))
}

/// Whether the webview proxy may send `method` to `path`: never to a
/// native-only route, only GET to a read-only one, and PATCH only to the
/// roadmap, job, photo and memory routes, so a PATCH route Core adds
/// elsewhere needs a review here. Photo bytes go through `photo_upload` and
/// `photo_get`; the proxy only keeps (PATCH) or deletes one photo.
fn proxy_method_allowed(method: &reqwest::Method, path: &str) -> bool {
    let route = path.split('?').next().unwrap_or(path);
    if route == "/v1/memories" || route.starts_with("/v1/memories/") {
        // List the facts, or edit or delete exactly one: Core has no create
        // route, and a memory sub-route it adds later needs a review here.
        return match route.strip_prefix("/v1/memories/") {
            None => method == reqwest::Method::GET,
            // Hyphenated ids only: no simple, braced or urn form.
            Some(id) => {
                id.len() == 36
                    && uuid::Uuid::try_parse(id).is_ok()
                    && (method == reqwest::Method::PATCH || method == reqwest::Method::DELETE)
            }
        };
    }
    if route == "/v1/photos" || route.starts_with("/v1/photos/") {
        // Exactly one photo id: a photo sub-route Core adds later needs a review here.
        return route
            .strip_prefix("/v1/photos/")
            .is_some_and(|id| uuid::Uuid::try_parse(id).is_ok())
            && (method == reqwest::Method::PATCH || method == reqwest::Method::DELETE);
    }
    !native_only_route(path)
        && (method == reqwest::Method::GET || !read_only_route(path))
        && (method != reqwest::Method::PATCH
            || ["/v1/roadmaps/", "/v1/jobs/"]
                .iter()
                .any(|prefix| route.starts_with(prefix)))
}

/// The webview lists unlock requests but never needs their nonces: native code
/// re-fetches a request by id to build the number choices and the signed bytes.
/// Every unlock route is covered (`/v1/auth/unlock` and below, any query,
/// trailing or repeated slashes), and nonces are removed at any depth.
fn strip_unlock_nonces(path: &str, body: &mut serde_json::Value) {
    let route = path.split('?').next().unwrap_or(path);
    let segments = route.split('/').filter(|segment| !segment.is_empty());
    if segments.take(3).eq(["v1", "auth", "unlock"]) {
        strip_nonces(body);
    }
}

fn strip_nonces(value: &mut serde_json::Value) {
    match value {
        serde_json::Value::Object(map) => {
            map.remove("nonce");
            map.values_mut().for_each(strip_nonces);
        }
        serde_json::Value::Array(items) => items.iter_mut().for_each(strip_nonces),
        _ => {}
    }
}

fn api_url(origin: Option<&str>, path: &str) -> Result<String, String> {
    if !authenticated_api_path(path) {
        return Err("authenticated API path is invalid".to_string());
    }
    let origin = origin.ok_or_else(|| "Home Node is not configured".to_string())?;
    Ok(format!("{origin}{path}"))
}

fn contains_secret_response_field(value: &serde_json::Value) -> bool {
    match value {
        serde_json::Value::Object(fields) => fields.iter().any(|(key, value)| {
            matches!(
                key.to_ascii_lowercase().as_str(),
                "token" | "access_token" | "refresh_token" | "private_key"
            ) || contains_secret_response_field(value)
        }),
        serde_json::Value::Array(values) => values.iter().any(contains_secret_response_field),
        _ => false,
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LoginResponse {
    token: String,
    expires_at: i64,
}

#[cfg(test)]
mod login_response_tests {
    use super::{parse_login_challenge, LoginResponse};

    #[test]
    fn accepts_canonical_login_challenge() {
        let nonce = "ab".repeat(32);
        let body = format!(
            r#"{{"challenge_id":"10213243-5465-7687-98a9-bacbdcedfe0f","nonce":"{nonce}"}}"#
        );
        let challenge = parse_login_challenge(body.as_bytes()).expect("canonical challenge");
        assert_eq!(
            challenge.challenge_id.to_string(),
            "10213243-5465-7687-98a9-bacbdcedfe0f"
        );
        assert_eq!(challenge.nonce, nonce);
    }

    #[test]
    fn rejects_malformed_login_challenges() {
        let id = "10213243-5465-7687-98a9-bacbdcedfe0f";
        for body in [
            format!(
                r#"{{"challenge_id":"not-a-uuid","nonce":"{}"}}"#,
                "ab".repeat(32)
            ),
            format!(r#"{{"challenge_id":"{id}","nonce":"{}"}}"#, "ab".repeat(31)),
            format!(r#"{{"challenge_id":"{id}","nonce":"{}"}}"#, "ab".repeat(33)),
            format!(r#"{{"challenge_id":"{id}","nonce":"{}"}}"#, "zz".repeat(32)),
            format!(r#"{{"challenge_id":"{id}"}}"#),
            "not json".to_string(),
        ] {
            assert!(parse_login_challenge(body.as_bytes()).is_err(), "{body}");
        }
    }

    #[test]
    fn accepts_canonical_core_login_response() {
        let response: LoginResponse =
            serde_json::from_str(r#"{"token":"fixture-session-only","expires_at":2000000000}"#)
                .expect("Core includes expires_at alongside token");
        assert_eq!(response.token, "fixture-session-only");
        assert_eq!(response.expires_at, 2000000000);
    }

    #[test]
    fn rejects_malformed_or_unexpected_login_metadata() {
        for body in [
            r#"{"token":"fixture-session-only"}"#,
            r#"{"token":"fixture-session-only","expires_at":"later"}"#,
            r#"{"token":"fixture-session-only","expires_at":2000000000,"private_key":"fixture"}"#,
        ] {
            assert!(serde_json::from_str::<LoginResponse>(body).is_err());
        }
    }
}

/// Complete device login and persist the returned bearer without ever
/// serializing it through Tauri IPC or the webview.
#[tauri::command]
fn auth_remember_enrolled_device(
    app: AppHandle,
    device_id: String,
    expected_origin: String,
) -> Result<(), String> {
    uuid::Uuid::parse_str(&device_id).map_err(|_| "invalid device id".to_string())?;
    let _guard = auth_storage()?;
    let mut metadata = load_metadata(&app)?;
    if metadata.home_node_origin.as_deref() != Some(expected_origin.as_str())
        || metadata.device_id.is_some()
    {
        return Err("Home Node or device binding changed".into());
    }
    // Metadata only, never authentication. Login still requires this device's
    // private-key signature and the account password. Keep the ID if a network
    // failure occurs after the one-use activation has already committed.
    metadata.device_id = Some(device_id);
    save_metadata(&app, &metadata)
}

/// Parse the Home Node's login challenge. Only the server's id and a 32-byte
/// nonce are accepted, so the signed bytes stay the canonical login message.
fn parse_login_challenge(bytes: &[u8]) -> Result<jarvis_client_core::ChallengeResponse, String> {
    let challenge: jarvis_client_core::ChallengeResponse = serde_json::from_slice(bytes)
        .map_err(|_| "Home Node login challenge is invalid".to_string())?;
    if !jarvis_client_core::is_hex_of_len(&challenge.nonce, 64) {
        return Err("Home Node login challenge is invalid".to_string());
    }
    Ok(challenge)
}

/// Run the whole device login natively: fetch a challenge from the stored
/// Home Node, sign it, post the login and persist the bearer. The signature
/// and the bearer never cross Tauri IPC.
#[tauri::command]
async fn auth_login(
    app: AppHandle,
    password: Option<String>,
    expected_origin: String,
) -> Result<(), String> {
    if password
        .as_ref()
        .is_some_and(|value| value.len() > 1024 || value.chars().any(char::is_control))
    {
        return Err("account password is invalid".to_string());
    }
    // Windows always signs in with the account password (no Windows Hello).
    if cfg!(target_os = "windows") && password.as_deref().is_none_or(str::is_empty) {
        return Err("account password is required".to_string());
    }
    let (origin, device_id, epoch) = {
        let guard = auth_storage()?;
        let metadata = load_metadata(&app)?;
        let origin = metadata
            .home_node_origin
            .ok_or_else(|| "Home Node is not configured".to_string())?;
        if origin != expected_origin {
            return Err("Home Node changed; sign in again".into());
        }
        let device_id = metadata
            .device_id
            .and_then(|device_id| uuid::Uuid::parse_str(&device_id).ok())
            .ok_or("this device is not enrolled")?;
        (origin, device_id.to_string(), *guard)
    };
    let client = native_http_client()?;
    let response = client
        .post(format!("{origin}/v1/auth/challenge"))
        .json(&serde_json::json!({ "device_id": device_id }))
        .send()
        .await
        .map_err(|_| "Home Node login is unavailable".to_string())?;
    if !response.status().is_success() {
        return Err("Home Node rejected the login challenge".to_string());
    }
    let bytes = native_response::bounded(response, 16 * 1024)
        .await
        .map_err(|_| "Home Node login challenge is invalid".to_string())?;
    let challenge = parse_login_challenge(&bytes)?;
    let challenge_id = challenge.challenge_id.to_string();
    let signature = sign_challenge(
        &app,
        &challenge_id,
        &challenge.nonce,
        jarvis_client_core::login_message,
        Some(&device_id),
    )?;
    let response = client
        .post(format!("{origin}/v1/auth/login"))
        .json(&serde_json::json!({
            "device_id": device_id,
            "challenge_id": challenge_id,
            "signature": signature,
            "password": password,
        }))
        .send()
        .await
        .map_err(|_| "Home Node login is unavailable".to_string())?;
    if !response.status().is_success() {
        return Err("Home Node rejected the device login".to_string());
    }
    let bytes = native_response::bounded(response, 16 * 1024)
        .await
        .map_err(|_| "Home Node login response is invalid".to_string())?;
    let result: LoginResponse = serde_json::from_slice(&bytes)
        .map_err(|_| "Home Node login response is invalid".to_string())?;
    if result.token.is_empty()
        || result.token.len() > 4096
        || result.token.chars().any(char::is_whitespace)
        || result.expires_at <= time::OffsetDateTime::now_utc().unix_timestamp()
    {
        return Err("Home Node login response is invalid".to_string());
    }
    save_auth(&app, device_id, &result.token, &origin, epoch)
}

#[derive(Serialize)]
struct NativeApiResponse {
    status: u16,
    body: Option<serde_json::Value>,
}

/// Proxy authenticated JSON calls through Rust so the webview never receives
/// or constructs a bearer credential. Only relative Jarvis API paths and the
/// small method set used by the desktop client are accepted.
#[tauri::command]
async fn auth_request(
    app: AppHandle,
    method: String,
    path: String,
    body: Option<serde_json::Value>,
) -> Result<NativeApiResponse, String> {
    let auth = load_secure_auth(&app)?;
    let token = auth
        .token
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "device is not authenticated".to_string())?;
    let method = match method.as_str() {
        "GET" => reqwest::Method::GET,
        "POST" => reqwest::Method::POST,
        "PATCH" => reqwest::Method::PATCH,
        "DELETE" => reqwest::Method::DELETE,
        _ => return Err("authenticated API method is invalid".to_string()),
    };
    if !proxy_method_allowed(&method, &path) {
        return Err("authenticated API path is invalid".to_string());
    }
    let sends_body = method == reqwest::Method::POST || method == reqwest::Method::PATCH;
    if !sends_body && body.is_some() {
        return Err("authenticated API body is invalid".to_string());
    }
    let mut request = native_http_client()?
        .request(
            method.clone(),
            api_url(auth.metadata.home_node_origin.as_deref(), &path)?,
        )
        .bearer_auth(token)
        .header(reqwest::header::ACCEPT, "application/json");
    if let Some(limit) = request_timeout(&method, &path) {
        request = request.timeout(limit);
    }
    if sends_body {
        request = request.json(&body.unwrap_or_else(|| serde_json::json!({})));
    }
    let response = request
        .send()
        .await
        .map_err(|_| "Home Node is unreachable".to_string())?;
    let status = response.status().as_u16();
    let bytes = native_response::bounded(response, 16 * 1024 * 1024)
        .await
        .map_err(|error| match error {
            native_response::ReadError::TooLarge => "Home Node response is too large".to_string(),
            native_response::ReadError::Transport => "Home Node response is invalid".to_string(),
        })?;
    let body = if bytes.is_empty() {
        None
    } else {
        let mut value = serde_json::from_slice(&bytes)
            .map_err(|_| "Home Node response is not valid JSON".to_string())?;
        if contains_secret_response_field(&value) {
            return Err("Home Node response contains a forbidden secret field".to_string());
        }
        strip_unlock_nonces(&path, &mut value);
        Some(value)
    };
    Ok(NativeApiResponse { status, body })
}

/// Non-secret auth metadata for reactive UI. Use this instead of retaining a
/// bearer token in Vue state.
#[tauri::command]
fn auth_status(app: AppHandle) -> Result<serde_json::Value, String> {
    let auth = load_secure_auth(&app)?;
    Ok(serde_json::json!({
        "device_id": auth.metadata.device_id,
        "authenticated": auth.token.is_some(),
        "has_key": auth.private_key.is_some(),
    }))
}

/// Clear the session token (keeps the device key and id).
#[tauri::command]
fn auth_logout(app: AppHandle) -> Result<(), String> {
    realtime::stop(&app);
    let mut guard = auth_storage()?;
    advance_auth_epoch(&mut guard)?;
    #[cfg(desktop)]
    app_updates::forget(&app);
    let auth = load_secure_auth_unlocked(&app)?;
    delete_credential(TOKEN_ACCOUNT)?;
    save_metadata(&app, &auth.metadata)
}

/// Fully deregister this device locally: wipe the device key (keychain + file),
/// the device id, and the session token. The next `login()` enrolls a fresh
/// device. Pair with a server-side revocation: a signed account approval on
/// macOS, or `jarvis devices revoke <id>` on the Home Node.
#[tauri::command]
fn auth_reset(app: AppHandle) -> Result<(), String> {
    realtime::stop(&app);
    let mut guard = auth_storage()?;
    advance_auth_epoch(&mut guard)?;
    #[cfg(desktop)]
    app_updates::forget(&app);
    let home_node_origin = load_metadata(&app)?.home_node_origin;
    delete_credential(KEY_ACCOUNT)?;
    delete_credential(TOKEN_ACCOUNT)?;
    save_metadata(
        &app,
        &AuthMetadata {
            device_id: None,
            home_node_origin,
        },
    )
}

/// Return only ordinary, non-secret Home Node connection metadata.
#[tauri::command]
fn home_node_config(app: AppHandle) -> Result<HomeNodeConfig, String> {
    let origin = load_metadata(&app)?.home_node_origin;
    Ok(HomeNodeConfig {
        configured: origin.is_some(),
        origin,
    })
}

/// Persist a credential-free origin before enrollment. Release builds require
/// HTTPS; loopback HTTP is accepted only by debug builds for local development.
#[tauri::command]
fn home_node_configure(app: AppHandle, origin: String) -> Result<HomeNodeConfig, String> {
    realtime::stop(&app);
    let origin = normalize_home_node_origin(&origin, cfg!(debug_assertions))?;
    let mut guard = auth_storage()?;
    advance_auth_epoch(&mut guard)?;
    let mut metadata = load_metadata(&app)?;
    if origin_changed(metadata.home_node_origin.as_deref(), &origin) {
        // The bearer and the device key are scoped to the Home Node that
        // enrolled them. Clear both, and the server-side device id, before
        // persisting a different origin so neither can be used against a
        // newly entered host. The next enrolment generates a fresh key.
        #[cfg(desktop)]
        app_updates::forget(&app);
        for account in ORIGIN_BOUND_CREDENTIALS {
            delete_credential(account)?;
        }
        metadata.device_id = None;
    }
    metadata.home_node_origin = Some(origin.clone());
    save_metadata(&app, &metadata)?;
    Ok(HomeNodeConfig {
        origin: Some(origin),
        configured: true,
    })
}

fn origin_changed(current: Option<&str>, requested: &str) -> bool {
    current != Some(requested)
}

fn normalize_home_node_origin(value: &str, allow_local_http: bool) -> Result<String, String> {
    let parsed =
        url::Url::parse(value.trim()).map_err(|_| "Home Node origin is invalid".to_string())?;
    let is_loopback = match parsed.host() {
        Some(url::Host::Domain(host)) => host.eq_ignore_ascii_case("localhost"),
        Some(url::Host::Ipv4(address)) => address.is_loopback(),
        Some(url::Host::Ipv6(address)) => address.is_loopback(),
        None => false,
    };
    let secure_scheme = parsed.scheme() == "https"
        || (allow_local_http && parsed.scheme() == "http" && is_loopback);
    if !secure_scheme
        || parsed.host_str().is_none()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
        || !matches!(parsed.path(), "" | "/")
    {
        return Err(
            "Home Node requires an HTTPS origin without credentials (local HTTP only in development)"
                .to_string(),
        );
    }
    Ok(parsed.origin().ascii_serialization())
}

fn origin_from_legacy_update_endpoint(value: &str) -> Option<String> {
    let parsed = url::Url::parse(value).ok()?;
    if !parsed.path().starts_with("/v1/app-updates/") {
        return None;
    }
    normalize_home_node_origin(
        &parsed.origin().ascii_serialization(),
        cfg!(debug_assertions),
    )
    .ok()
}

/// Prompt the OS for local verification (Touch ID / Face ID) to unlock the
/// app. The prompt text is fixed here so the webview cannot show a lookalike
/// approval prompt.
///
/// `allow_password` controls the device-password fallback. The app lock only
/// hides the screen and signs nothing, so the desktop passes `true`. Signing
/// prompts never allow it (see `model_authorization::touch_id`).
/// Returns `Ok(())` only on a successful verification; any failure,
/// cancellation, or lack of hardware is an `Err`.
#[tauri::command]
fn biometric_unlock(allow_password: bool) -> Result<(), String> {
    authenticate_owner("Unlock Jarvis", allow_password)
}

/// Lock: advance the auth epoch so a model change or approval still waiting
/// for its OS prompt fails its login binding check instead of signing.
#[tauri::command]
fn revoke_model_authorization() -> Result<(), String> {
    let mut guard = auth_storage()?;
    advance_auth_epoch(&mut guard)
}

fn authenticate_owner(reason: &str, allow_password: bool) -> Result<(), String> {
    // Windows Hello stays off: its prompt did not receive keyboard input and
    // input could stay broken after it. Windows uses the account password.
    if cfg!(target_os = "windows") {
        return Err("Windows Hello is not used; sign in with your account password".into());
    }
    use std::sync::mpsc;
    use std::time::Duration;

    use robius_authentication::{
        AndroidText, BiometricStrength, Context, PolicyBuilder, Text, WindowsText,
    };

    let policy = PolicyBuilder::new()
        .biometrics(Some(BiometricStrength::Strong))
        .password(allow_password)
        .companion(false)
        .build()
        .ok_or_else(|| "biometrics not supported".to_string())?;

    let text = Text {
        android: AndroidText {
            title: "Jarvis",
            subtitle: None,
            description: None,
        },
        apple: reason,
        windows: WindowsText::new("Jarvis", reason)
            .ok_or_else(|| "invalid prompt text".to_string())?,
    };

    // `authenticate` is callback-based (synchronous on Apple, async elsewhere);
    // bridge it to a blocking result so the command returns the verdict.
    let (tx, rx) = mpsc::channel();
    Context::new(())
        .authenticate(text, &policy, move |res| {
            let _ = tx.send(res.is_ok());
        })
        .map_err(|e| format!("{e:?}"))?;

    match rx.recv_timeout(Duration::from_secs(120)) {
        Ok(true) => Ok(()),
        Ok(false) => Err("authentication failed".into()),
        Err(_) => Err("authentication timed out".into()),
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_http::init())
        .setup(|app| {
            validate_acceptance_identity(&app.config().identifier)
                .map_err(std::io::Error::other)?;
            app.manage(realtime::Runtime::default());
            #[cfg(desktop)]
            {
                app.manage(app_updates::Updates::default());
                let enabled = app_updates::updater_public_key().is_some();
                app.manage(app_updates::UpdateRuntime { enabled });
                if let Some(public_key) = app_updates::updater_public_key() {
                    app.handle().plugin(
                        tauri_plugin_updater::Builder::new()
                            .pubkey(public_key)
                            .build(),
                    )?;
                    app_updates::spawn_periodic_check(app.handle());
                }
                tray::init(app.handle());
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            realtime::realtime_start,
            realtime::realtime_stop,
            realtime::realtime_voice_enabled,
            realtime::realtime_voice_rate,
            realtime::realtime_voice_catalog,
            realtime::realtime_voice_select,
            realtime::realtime_stop_speech,
            device_info,
            auth_public_key,
            approvals::auth_unlock_choices,
            approvals::auth_approve_unlock,
            approvals::auth_approve_pairing,
            approvals::auth_approve_agent,
            approvals::auth_sign_account_approval,
            approvals::meme_enable_strategy,
            approvals::meme_enable_copy_wallet,
            copier::copier_approve_config,
            copier::copier_set_mandate,
            copier::copier_resume,
            model_control::set_model_enabled,
            model_control::set_model_routing,
            model_control::set_monthly_budget,
            auth_remember_enrolled_device,
            auth_login,
            auth_request,
            photos::photo_upload,
            photos::photo_get,
            auth_status,
            auth_logout,
            auth_reset,
            home_node_config,
            home_node_configure,
            biometric_unlock,
            revoke_model_authorization,
            #[cfg(desktop)]
            app_updates::app_update_status,
            #[cfg(desktop)]
            app_updates::app_update_check,
            #[cfg(desktop)]
            app_updates::app_update_install,
            #[cfg(desktop)]
            app_updates::app_update_restart,
            #[cfg(desktop)]
            app_updates::app_update_set_session_active,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    #[test]
    fn acceptance_identity_cannot_share_production_credentials() {
        let isolated = "com.hawkeynl.jarvis.realtime-acceptance";
        let production = "com.hawkeynl.jarvis";
        assert_eq!(
            super::validate_acceptance_identity(isolated).is_ok(),
            cfg!(feature = "realtime-acceptance")
        );
        assert_eq!(
            super::validate_acceptance_identity(production).is_ok(),
            !cfg!(feature = "realtime-acceptance")
        );
        if cfg!(feature = "realtime-acceptance") {
            assert_eq!(super::KEY_SERVICE, isolated);
            assert!(super::app_updates::updater_public_key().is_none());
        } else {
            assert_eq!(super::KEY_SERVICE, production);
        }
    }
    #[test]
    fn late_login_cannot_cross_logout_or_origin_round_trip() {
        let origin = "https://jarvis.example.com";
        let mut epoch = 7;
        assert!(super::validate_login_binding(epoch, 7, Some(origin), origin).is_ok());
        super::advance_auth_epoch(&mut epoch).unwrap();
        super::advance_auth_epoch(&mut epoch).unwrap();
        assert!(super::validate_login_binding(epoch, 7, Some(origin), origin).is_err());
        assert!(
            super::validate_login_binding(7, 7, Some("https://home.example.org"), origin).is_err()
        );
        let mut exhausted = u64::MAX;
        assert!(super::advance_auth_epoch(&mut exhausted).is_err());
        assert_eq!(exhausted, u64::MAX);
    }
    #[test]
    fn authenticated_url_uses_snapshot_origin_and_rejects_absolute_paths() {
        let origin = Some("https://jarvis.example.com");
        assert_eq!(
            super::api_url(origin, "/v1/conversations").unwrap(),
            "https://jarvis.example.com/v1/conversations"
        );
        assert!(super::api_url(origin, "https://home.example.org/v1/conversations").is_err());
        assert!(super::api_url(None, "/v1/conversations").is_err());
    }
    use super::*;

    #[test]
    fn metadata_serialization_never_contains_legacy_secrets() {
        let legacy: LegacyAuthStore = serde_json::from_str(
            r#"{"private_key":"private","device_id":"device","token":"token"}"#,
        )
        .unwrap();
        let metadata = AuthMetadata {
            device_id: legacy.device_id,
            home_node_origin: None,
        };
        let encoded = String::from_utf8(metadata_bytes(&metadata).unwrap()).unwrap();
        assert!(encoded.contains("device"));
        assert!(!encoded.contains("private"));
        assert!(!encoded.contains("token"));
    }

    #[test]
    fn signing_key_round_trip_signs_without_exposing_seed() {
        let seed = [7_u8; 32];
        let signing_key = SigningKey::from_bytes(&seed);
        let signature = signing_key.sign(&[9_u8; 32]);
        assert!(signing_key
            .verifying_key()
            .verify_strict(&[9_u8; 32], &signature)
            .is_ok());
    }

    /// RFC 8032 section 7.1 tests 1 and 2: the device key derives the same
    /// public key and signs the same bytes across ed25519-dalek upgrades, and
    /// strict verification still refuses tampering and malleated signatures.
    #[test]
    fn device_signatures_match_rfc8032_known_answers() {
        use ed25519_dalek::{Signature, VerifyingKey};
        let decode = |value: &str| hex::decode(value).unwrap();
        for (seed, public, message, expected) in [
            (
                "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60",
                "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a",
                "",
                "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b",
            ),
            (
                "4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb",
                "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c",
                "72",
                "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00",
            ),
        ] {
            let key = SigningKey::from_bytes(&decode(seed).try_into().unwrap());
            let public = VerifyingKey::from_bytes(&decode(public).try_into().unwrap()).unwrap();
            let message = decode(message);
            let signature = key.sign(&message);
            assert_eq!(key.verifying_key(), public);
            assert_eq!(hex::encode(signature.to_bytes()), expected);
            assert!(public.verify_strict(&message, &signature).is_ok());

            let mut tampered = message.clone();
            tampered.push(0);
            assert!(public.verify_strict(&tampered, &signature).is_err());
            let other = SigningKey::from_bytes(&[7; 32]).verifying_key();
            assert!(other.verify_strict(&message, &signature).is_err());
            // S + L encodes the same scalar; strict verification must refuse it.
            let mut malleated = signature.to_bytes();
            let mut carry = 0_u16;
            for (byte, l) in malleated[32..].iter_mut().zip(ED25519_ORDER) {
                let sum = u16::from(*byte) + u16::from(l) + carry;
                *byte = sum as u8;
                carry = sum >> 8;
            }
            assert_eq!(carry, 0);
            let malleated = Signature::from_bytes(&malleated);
            assert!(public.verify_strict(&message, &malleated).is_err());
        }
        // Identity key with R = identity and S = 0 satisfies the cofactorless
        // equation for any message; strict verification refuses small order.
        let mut identity = [0; 64];
        identity[0] = 1;
        let key = VerifyingKey::from_bytes(identity[..32].try_into().unwrap()).unwrap();
        let signature = Signature::from_bytes(&identity);
        assert!(key.verify_strict(b"any message", &signature).is_err());
    }

    /// The Ed25519 group order L, little endian (RFC 8032 section 5.1).
    const ED25519_ORDER: [u8; 32] = [
        0xed, 0xd3, 0xf5, 0x5c, 0x1a, 0x63, 0x12, 0x58, 0xd6, 0x9c, 0xf7, 0xa2, 0xde, 0xf9, 0xde,
        0x14, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x10,
    ];

    #[test]
    fn home_node_origin_has_no_production_localhost_fallback_or_credentials() {
        assert_eq!(
            normalize_home_node_origin("https://home.example/", false).unwrap(),
            "https://home.example"
        );
        assert!(normalize_home_node_origin("http://localhost:8080", false).is_err());
        assert!(normalize_home_node_origin("http://home.example", true).is_err());
        assert!(normalize_home_node_origin("https://token@home.example", false).is_err());
        assert!(normalize_home_node_origin("https://home.example/other", false).is_err());
        assert!(normalize_home_node_origin("https://home.example?token=x", false).is_err());
    }

    #[test]
    fn local_http_is_an_explicit_debug_only_option() {
        assert_eq!(
            normalize_home_node_origin("http://127.0.0.1:8080", true).unwrap(),
            "http://127.0.0.1:8080"
        );
        assert_eq!(
            normalize_home_node_origin("http://[::1]:8080", true).unwrap(),
            "http://[::1]:8080"
        );
    }

    #[test]
    fn legacy_updater_endpoint_migrates_only_its_origin() {
        assert_eq!(
            origin_from_legacy_update_endpoint(
                "https://home.example/v1/app-updates/stable/{{target}}/{{arch}}/{{current_version}}"
            ),
            Some("https://home.example".to_string())
        );
        assert_eq!(
            origin_from_legacy_update_endpoint("https://home.example/not-updates"),
            None
        );
    }

    #[test]
    fn changing_home_node_requires_a_fresh_server_binding() {
        assert!(!origin_changed(
            Some("https://home.example"),
            "https://home.example"
        ));
        assert!(origin_changed(
            Some("https://old.example"),
            "https://new.example"
        ));
        assert!(origin_changed(None, "https://home.example"));
        // Without the device key, signing for a re-entered device id fails
        // ("Original device key unavailable") instead of serving the new host.
        assert!(super::ORIGIN_BOUND_CREDENTIALS.contains(&super::KEY_ACCOUNT));
        assert!(super::ORIGIN_BOUND_CREDENTIALS.contains(&super::TOKEN_ACCOUNT));
    }

    #[test]
    fn stored_home_node_origin_is_revalidated_before_native_use() {
        let legacy = LegacyAuthStore {
            home_node_origin: Some("https://token@home.example".to_string()),
            ..LegacyAuthStore::default()
        };
        assert_eq!(validated_stored_origin(&legacy), None);
    }

    #[test]
    fn native_authenticated_proxy_is_bounded_and_excludes_updater_routes() {
        assert!(authenticated_api_path("/v1/conversations"));
        assert!(authenticated_api_path("/v1/auth/unlock/pending?wait=20"));
        // Trading pages: IBKR portfolio and the memecoin paper trader.
        assert!(authenticated_api_path("/v1/trading/portfolio"));
        assert!(authenticated_api_path("/v1/trading/meme/overview"));
        assert!(authenticated_api_path("/v1/trading/meme/pause"));
        assert!(!authenticated_api_path("/v1/tradingx"));
        // Only macOS signs account approvals, so only it proxies their routes.
        for path in [
            "/v1/auth/account/password/requests",
            "/v1/auth/account/requests/fixture/approve",
            "/v1/devices/fixture/revoke-request",
        ] {
            assert_eq!(
                authenticated_api_path(path),
                cfg!(target_os = "macos"),
                "{path}"
            );
        }
        assert!(!authenticated_api_path("/v1/auth/bootstrap"));
        assert!(!authenticated_api_path("/v1/auth/login"));
        assert!(!authenticated_api_path("/v1/app-updates/capability"));
        assert!(!authenticated_api_path("https://other.example/v1/devices"));
        assert!(!authenticated_api_path("/v1/devices/../auth/login"));
        // Encoded or single dot segments resolve after this check.
        for path in [
            "/v1/system/%2e%2e/agent/action",
            "/v1/system/.%2E/agent/action",
            "/v1/system/%2E./agent/action",
            "/v1/system/./status",
            "/v1/devices/%2fsecret",
            "/v1/system/.\t./agent/action",
            "/v1/system/.\n./agent/action",
            "/v1/system/.. ",
            "/v1/system/\u{0}../agent/action",
        ] {
            assert!(!authenticated_api_path(path), "{path}");
        }
        assert!(authenticated_api_path("/v1/conversations?q=a%20b"));
        assert!(authenticated_api_path("/v1/roadmaps"));
        assert!(authenticated_api_path(
            "/v1/roadmaps/0b6f3c2e-8d1a-4f5e-9c3b-2a1d0e9f8c7b/items?expected_revision=3"
        ));
        assert!(!authenticated_api_path("/v1/roadmapsx"));
        assert!(authenticated_api_path("/v1/jobs"));
        assert!(authenticated_api_path(
            "/v1/jobs/0b6f3c2e-8d1a-4f5e-9c3b-2a1d0e9f8c7b?expected_revision=3"
        ));
        assert!(authenticated_api_path(
            "/v1/jobs/0b6f3c2e-8d1a-4f5e-9c3b-2a1d0e9f8c7b/runs?limit=20"
        ));
        assert!(authenticated_api_path(
            "/v1/jobs/runs/0b6f3c2e-8d1a-4f5e-9c3b-2a1d0e9f8c7b"
        ));
        assert!(!authenticated_api_path("/v1/jobsx"));
        assert!(!authenticated_api_path("/v1/jobs/%2e%2e/auth/login"));
    }

    #[test]
    fn native_authenticated_proxy_allows_agent_and_task_read_models() {
        assert!(authenticated_api_path("/v1/agents"));
        assert!(authenticated_api_path("/v1/coding/sessions"));
        assert!(authenticated_api_path("/v1/agent/audit"));
        assert!(authenticated_api_path("/v1/agent/pending"));
        assert!(authenticated_api_path("/v1/agent/pending/fixture/approve"));
        assert!(authenticated_api_path("/v1/agent/pending/fixture/deny"));
        assert!(!authenticated_api_path("/v1/agent/action"));
        assert!(!authenticated_api_path("/v1/coding/sessions/fixture/start"));
        assert!(!authenticated_api_path("/v1/agents/fixture"));
    }

    #[test]
    fn webview_proxy_only_reads_the_device_list() {
        assert!(authenticated_api_path("/v1/devices"));
        assert!(read_only_route("/v1/devices"));
        assert!(read_only_route("/v1/devices?x=1"));
        assert!(!read_only_route("/v1/conversations"));
        assert!(!read_only_route("/v1/devices/fixture/revoke-request"));
    }

    #[test]
    fn webview_proxy_strips_unlock_nonces() {
        let list = || {
            serde_json::json!({ "requests": [
                { "id": "a", "device_name": "Mac", "nonce": "00", "created_at": 1 },
                { "id": "b", "nonce": "11", "inner": { "nonce": "22", "keep": 1 } },
            ], "nonce": "33" })
        };
        let stripped = serde_json::json!({ "requests": [
            { "id": "a", "device_name": "Mac", "created_at": 1 },
            { "id": "b", "inner": { "keep": 1 } },
        ]});
        for path in [
            "/v1/auth/unlock/pending?wait=20",
            "/v1/auth/unlock/pending/",
            "/v1/auth/unlock//pending",
            "/v1/auth/unlock/00112233-4455-6677-8899-aabbccddeeff",
            "/v1/auth/unlock/00112233-4455-6677-8899-aabbccddeeff/?wait=20",
            "/v1/auth/unlock",
            "/v1/auth/unlock/",
            "/v1/auth/unlock?x=1",
        ] {
            let mut body = list();
            strip_unlock_nonces(path, &mut body);
            assert_eq!(body, stripped, "{path}");
        }
        for path in [
            "/v1/auth/pairing/requests",
            "/v1/auth/unlocked",
            "/v1/auth/me",
        ] {
            let mut other = list();
            strip_unlock_nonces(path, &mut other);
            assert_eq!(other, list(), "{path}");
        }
    }

    #[test]
    fn webview_proxy_cannot_post_native_only_approvals() {
        for path in [
            "/v1/auth/pairing/requests/fixture/approve",
            "/v1/auth/unlock/fixture/approve",
            "/v1/agent/pending/fixture/approve",
            "/v1/agent/pending/fixture/approve?x=1",
            "/v1/trading/meme/strategies/a-survivor-momentum/enable",
            "/v1/trading/meme/strategies/a-survivor-momentum/enable/challenge",
            "/v1/trading/meme/strategies/a-survivor-momentum/enable/",
            "/v1/trading/meme/strategies/a-survivor-momentum/enable?x=1",
            "/v1/trading/meme/strategies//a-survivor-momentum//enable/challenge",
            "/v1/trading//meme/strategies/x/enable",
            "/v1/trading/meme/copy/wallets/So11111111111111111111111111111111111111112/enable",
            "/v1/trading/meme/copy/wallets/So11111111111111111111111111111111111111112/enable/challenge",
            "/v1/trading/meme/copy/wallets//So11111111111111111111111111111111111111112/enable?x=1",
        ] {
            assert!(native_only_route(path), "{path}");
        }
        for path in [
            "/v1/auth/pairing/requests/fixture/deny",
            "/v1/auth/unlock/fixture/deny",
            "/v1/agent/pending/fixture/deny",
            "/v1/agent/pending",
            // Account approvals are signed natively and posted by the page.
            "/v1/auth/account/requests/fixture/approve",
            // Disabling needs only the owner's session; reads stay proxied.
            "/v1/trading/meme/strategies/a-survivor-momentum/disable",
            "/v1/trading/meme/strategies/a-survivor-momentum",
            "/v1/trading/meme/strategies",
            "/v1/trading/meme/decisions",
            // The copy wallet kill switch and reads stay proxied.
            "/v1/trading/meme/copy/wallets/So11111111111111111111111111111111111111112/disable",
            "/v1/trading/meme/copy/wallets/So11111111111111111111111111111111111111112",
            "/v1/trading/meme/copy/wallets",
            "/v1/trading/meme/copy/signals?limit=50",
        ] {
            assert!(!native_only_route(path), "{path}");
        }
    }

    #[test]
    fn only_a_proposal_waits_longer() {
        use reqwest::Method;
        let channel = "/v1/trading/copier/channels/1234567890123456789";
        let proposal = format!("{channel}/proposals");
        assert_eq!(
            request_timeout(&Method::POST, &proposal),
            Some(Duration::from_secs(180))
        );
        for path in [
            format!("{proposal}?x=1"),
            format!("{channel}//proposals/"),
            "/v1/trading//copier/Channels/1/Proposals".into(),
        ] {
            let limit = request_timeout(&Method::POST, &path);
            assert_eq!(limit, Some(Duration::from_secs(180)), "{path}");
        }
        assert_eq!(request_timeout(&Method::GET, &proposal), None);
        for path in [
            // An encoded spelling only loses the longer wait.
            format!("{channel}/%70roposals"),
            format!("{channel}%2Fproposals"),
            "/v1/trading/copier/channels//proposals".into(),
            channel.to_string(),
            format!("{channel}/preview"),
            format!("{channel}/versions"),
            format!("{channel}/proposals/1"),
            "/v1/trading/copier/channels/x/proposals".into(),
            "/v1/trading/copier/halt".into(),
            "/v1/other/channels/1/proposals".into(),
        ] {
            assert_eq!(request_timeout(&Method::POST, &path), None, "{path}");
        }
    }

    #[test]
    fn webview_proxy_never_sends_what_the_copier_signs() {
        use reqwest::Method;
        let channel = "/v1/trading/copier/channels/1234567890123456789";
        let sent = |method: &Method, path: &str| {
            authenticated_api_path(path) && proxy_method_allowed(method, path)
        };
        for path in [
            "/v1/trading/copier/resume".to_string(),
            "/v1/trading/copier/resume/".into(),
            "/v1/trading/copier/resume?x=1".into(),
            "/v1/trading/copier/resume/production".into(),
            "/v1/trading//copier///resume".into(),
            "/v1/trading/copier/RESUME".into(),
            "/v1/Trading/Copier/Resume".into(),
            "/v1/trading/copier/mandates".into(),
            "/v1/trading/copier/mandates/".into(),
            "/v1/trading/copier//mandates?x=1".into(),
            "/v1/trading/copier/Mandates".into(),
            format!("{channel}/approve"),
            format!("{channel}/approve/"),
            format!("{channel}//approve?x=1"),
            format!("{channel}/approve/3"),
            format!("{channel}/Approve"),
        ] {
            assert!(native_only_route(&path), "{path}");
            for method in [Method::GET, Method::POST, Method::PATCH, Method::DELETE] {
                assert!(!sent(&method, &path), "{method} {path}");
            }
        }
        // Encoded and dotted spellings never reach the route check's answer.
        for path in [
            "/v1/trading/copier/%72esume".to_string(),
            "/v1/trading/copier%2Fresume".into(),
            "/v1/trading/copier/halt/../resume".into(),
            "/v1/trading/copier/./resume".into(),
            "/v1/trading/copier/%6dandates".into(),
            "/v1/trading/copier\\resume".into(),
            "/v1/trading/copier/resume#x".into(),
            "/v1/trading/copier/res\tume".into(),
            format!("{channel}/%61pprove"),
            format!("{channel}%2fapprove"),
            format!("{channel}/preview/../approve"),
        ] {
            assert!(!sent(&Method::POST, &path), "{path}");
        }
        // The signed limits are read here, and only read.
        let limits = "/v1/trading/copier/mandates/dc-1234567890123456789/production";
        assert!(sent(&Method::GET, limits));
        for path in [
            limits,
            "/v1/trading/copier/mandates/x/",
            "/v1/trading/copier//Mandates/x/y",
        ] {
            for method in [Method::POST, Method::PATCH, Method::DELETE] {
                assert!(!sent(&method, path), "{method} {path}");
            }
        }
        // Reads, drafts and the halt need no signature.
        assert!(sent(&Method::GET, channel));
        assert!(sent(&Method::POST, "/v1/trading/copier/halt"));
        assert!(sent(&Method::DELETE, channel));
        for route in ["preview", "proposals", "versions"] {
            assert!(sent(&Method::POST, &format!("{channel}/{route}")));
        }
    }

    #[test]
    fn webview_proxy_patches_only_roadmaps_and_jobs() {
        use reqwest::Method;
        let item = "/v1/roadmaps/r1/items/i1?expected_revision=3";
        let job = "/v1/jobs/j1?expected_revision=3";
        assert!(proxy_method_allowed(&Method::PATCH, item));
        assert!(proxy_method_allowed(&Method::PATCH, "/v1/roadmaps/r1"));
        assert!(proxy_method_allowed(&Method::PATCH, job));
        for path in [
            "/v1/roadmaps",
            "/v1/roadmapsx/r1",
            "/v1/jobs",
            "/v1/jobs?expected_revision=3",
            "/v1/jobsx/j1",
            "/v1/conversations/c1",
            "/v1/devices",
            "/v1/agent/pending/fixture/approve",
        ] {
            assert!(!proxy_method_allowed(&Method::PATCH, path), "{path}");
        }
        assert!(proxy_method_allowed(&Method::GET, "/v1/devices"));
        assert!(!proxy_method_allowed(&Method::POST, "/v1/devices"));
        assert!(!proxy_method_allowed(
            &Method::POST,
            "/v1/agent/pending/fixture/approve"
        ));
        assert!(proxy_method_allowed(&Method::DELETE, item));
        // Jobs: create, run now and delete follow the general rules.
        assert!(proxy_method_allowed(&Method::POST, "/v1/jobs"));
        assert!(proxy_method_allowed(&Method::POST, "/v1/jobs/j1/run"));
        assert!(proxy_method_allowed(&Method::DELETE, job));
        assert!(proxy_method_allowed(&Method::GET, "/v1/jobs/runs/r1"));
    }

    #[test]
    fn webview_proxy_only_keeps_or_deletes_photos() {
        use reqwest::Method;
        let photo = "/v1/photos/0b6f3c2e-8d1a-4f5e-9c3b-2a1d0e9f8c7b";
        assert!(authenticated_api_path("/v1/photos"));
        assert!(authenticated_api_path(photo));
        assert!(!authenticated_api_path("/v1/photosx"));
        assert!(!authenticated_api_path("/v1/photos/%2e%2e/auth/login"));
        assert!(proxy_method_allowed(&Method::PATCH, photo));
        assert!(proxy_method_allowed(&Method::DELETE, photo));
        // Bytes travel only through the native photo commands.
        assert!(!proxy_method_allowed(&Method::GET, photo));
        assert!(!proxy_method_allowed(&Method::POST, photo));
        for method in [Method::GET, Method::POST, Method::PATCH, Method::DELETE] {
            for path in [
                "/v1/photos",
                "/v1/photos?x=1",
                "/v1/photos/",
                "/v1/photos/a/b",
                "/v1/photos/0b6f3c2e-8d1a-4f5e-9c3b-2a1d0e9f8c7b/x",
            ] {
                assert!(!proxy_method_allowed(&method, path), "{method} {path}");
            }
        }
    }

    #[test]
    fn webview_proxy_lists_edits_or_deletes_memories() {
        use reqwest::Method;
        let fact = "/v1/memories/0b6f3c2e-8d1a-4f5e-9c3b-2a1d0e9f8c7b";
        let edit = format!("{fact}?expected_revision=3");
        assert!(authenticated_api_path("/v1/memories?limit=50&before=abc"));
        assert!(authenticated_api_path(fact));
        assert!(!authenticated_api_path("/v1/memoriesx"));
        assert!(proxy_method_allowed(&Method::GET, "/v1/memories?limit=50"));
        assert!(proxy_method_allowed(&Method::PATCH, &edit));
        assert!(proxy_method_allowed(&Method::DELETE, fact));
        for method in [Method::POST, Method::PATCH, Method::DELETE] {
            assert!(!proxy_method_allowed(&method, "/v1/memories"), "{method}");
        }
        for method in [Method::GET, Method::POST, Method::PATCH, Method::DELETE] {
            for path in [
                "/v1/memories/",
                "/v1/memories/a",
                "/v1/memories/0b6f3c2e-8d1a-4f5e-9c3b-2a1d0e9f8c7b/x",
                "/v1/memories/0b6f3c2e8d1a4f5e9c3b2a1d0e9f8c7b",
                "/v1/memories/{0b6f3c2e-8d1a-4f5e-9c3b-2a1d0e9f8c7b}",
                "/v1/memories/urn:uuid:0b6f3c2e-8d1a-4f5e-9c3b-2a1d0e9f8c7b",
            ] {
                assert!(!proxy_method_allowed(&method, path), "{method} {path}");
            }
        }
        assert!(!proxy_method_allowed(&Method::GET, fact));
        assert!(!proxy_method_allowed(&Method::POST, fact));
        // Path tricks: refused by the path check or the method rule.
        let sent = |method: &Method, path: &str| {
            authenticated_api_path(path) && proxy_method_allowed(method, path)
        };
        let id = "0b6f3c2e-8d1a-4f5e-9c3b-2a1d0e9f8c7b";
        for method in [Method::GET, Method::POST, Method::PATCH, Method::DELETE] {
            for path in [
                "/v1/memories/%2e%2e".to_string(),
                format!("/v1/memories//{id}"),
                "/v1/Memories".to_string(),
                format!("/v1/memories/{id}/../x"),
            ] {
                assert!(!sent(&method, &path), "{method} {path}");
            }
        }
        assert!(!sent(&Method::POST, "/v1/memories?x=1"));
    }

    #[test]
    fn native_proxy_refuses_secret_response_fields() {
        assert!(contains_secret_response_field(
            &serde_json::json!({"token": "secret"})
        ));
        assert!(contains_secret_response_field(
            &serde_json::json!({"nested": [{"private_key": "secret"}]})
        ));
        assert!(!contains_secret_response_field(
            &serde_json::json!({"authenticated": true, "device_id": "id"})
        ));
    }
}
