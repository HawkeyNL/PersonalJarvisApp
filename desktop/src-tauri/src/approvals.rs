//! Pending approvals by id. The webview only names a pending item; native code
//! fetches it from the Home Node with the stored bearer, validates it, builds
//! the OS prompt and the signed bytes from that server data, and posts the
//! approval itself. No prompt text, nonce or signature crosses IPC. Only
//! macOS signs, and only after Touch ID (see `model_authorization::touch_id`).
use super::*;
use jarvis_client_core::account::{account_approval_message, AccountAction, AccountApproval};
use model_control::Session;
use rand::{seq::SliceRandom, Rng, RngExt};
use serde::de::DeserializeOwned;
use sha2::{Digest, Sha256};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// Pending lists are small; agent previews are their largest field.
const LIST_BYTES: usize = 1024 * 1024;
pub(super) const NAME_CHARS: usize = 40;
const PLATFORM_CHARS: usize = 16;
const PREVIEW_CHARS: usize = 80;
/// Mirrors client-core `UNLOCK_CODE_DOMAIN` (newer than the pinned revision).
const UNLOCK_CODE_DOMAIN: &[u8] = b"jarvis-unlock-code-v1\0";
const WRONG_CODE: &str = "Wrong number. The unlock request was denied.";
const DENY_UNCONFIRMED: &str = "Wrong number, but Core did not confirm the deny. Deny it again.";
/// Core expires unlock requests after two minutes.
const UNLOCK_TTL: Duration = Duration::from_secs(130);
const CHOICE_SETS: usize = 16;

type ChoiceSet = (uuid::Uuid, Instant, [u8; 3]);
/// Choice sets by request id, kept until decided or expired. Fresh decoys on
/// every look would leak the code: it is the one number in every set.
static UNLOCK_CHOICES: Mutex<Vec<ChoiceSet>> = Mutex::new(Vec::new());

#[derive(Deserialize)]
struct StatusReply {
    status: String,
}

#[derive(Deserialize)]
pub(super) struct Me {
    pub(super) user_id: uuid::Uuid,
    pub(super) device_id: uuid::Uuid,
}

#[derive(Deserialize)]
struct PairingList {
    requests: Vec<PairingItem>,
}

#[derive(Deserialize)]
struct PairingItem {
    id: uuid::Uuid,
    device_name: String,
    platform: String,
    fingerprint: String,
    nonce: String,
    candidate_public_key: String,
    expires_at: i64,
    // Absent from older Cores.
    fingerprint_full: Option<String>,
}

#[derive(Deserialize)]
struct UnlockList {
    requests: Vec<UnlockItem>,
}

#[derive(Deserialize)]
struct UnlockItem {
    id: uuid::Uuid,
    device_name: String,
    platform: String,
    nonce: String,
}

#[derive(Deserialize)]
struct AgentList {
    pending: Vec<AgentItem>,
}

#[derive(Deserialize)]
struct AgentItem {
    pending_id: uuid::Uuid,
    action: String,
    preview: String,
    nonce: String,
    // Older Cores omit these; their actions cannot be approved here.
    action_sha256: Option<String>,
    approval_message: Option<String>,
}

/// OS prompt text and signed bytes, both built from one server item.
#[derive(Debug)]
pub(super) struct Approval {
    pub(super) prompt: String,
    pub(super) message: Vec<u8>,
    pub(super) expires_at: Option<i64>,
}

/// Unicode general category Cf (bidi controls, zero-width, tags) plus other
/// invisible or blank-looking default-ignorable and private-use characters.
fn is_hidden(c: char) -> bool {
    matches!(
        c as u32,
        0xAD | 0x34F
            | 0x600..=0x605
            | 0x61C
            | 0x6DD
            | 0x70F
            | 0x890..=0x891
            | 0x8E2
            | 0x115F..=0x1160
            | 0x17B4..=0x17B5
            | 0x180B..=0x180F
            | 0x200B..=0x200F
            | 0x202A..=0x202E
            | 0x2060..=0x2064
            | 0x2066..=0x206F
            // Quotation marks (Pi/Pf and fullwidth): prompts quote server text.
            | 0xAB
            | 0xBB
            | 0x2018..=0x201F
            | 0x2039..=0x203A
            | 0x2E02..=0x2E05
            | 0x2E09..=0x2E0A
            | 0x2E0C..=0x2E0D
            | 0x2E1C..=0x2E1D
            | 0x2E20..=0x2E21
            | 0xFF02
            | 0x2800
            | 0x3164
            | 0xE000..=0xF8FF
            | 0xFE00..=0xFE0F
            | 0xFEFF
            | 0xFFA0
            | 0xFFF9..=0xFFFC
            | 0x110BD
            | 0x110CD
            | 0x13430..=0x1343F
            | 0x1BCA0..=0x1BCA3
            | 0x1D173..=0x1D17A
            | 0xE0000..=0xE0FFF
            | 0xF0000..=0x10FFFF
    )
}

/// Common combining-mark blocks. ponytail: script-specific marks (for
/// example Devanagari) are not counted; add a table if names need them.
fn is_combining(c: char) -> bool {
    matches!(
        c as u32,
        0x300..=0x36F | 0x1AB0..=0x1AFF | 0x1DC0..=0x1DFF | 0x20D0..=0x20FF | 0xFE20..=0xFE2F
    )
}

/// Server text for an OS prompt: control, hidden and quote characters
/// dropped (prompts quote it), at most two combining marks per character,
/// whitespace collapsed, at most `max` characters. Longer text keeps its
/// start and end, so a long path cannot push its outcome out of view.
pub(super) fn display_name(value: &str, max: usize) -> String {
    let mut marks = 0;
    let clean: String = value
        .chars()
        .map(|c| if c.is_whitespace() { ' ' } else { c })
        .filter(|c| !c.is_control() && !is_hidden(*c) && *c != '"')
        .filter(|c| {
            marks = if is_combining(*c) { marks + 1 } else { 0 };
            marks <= 2
        })
        .collect();
    let chars: Vec<char> = clean
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .collect();
    if chars.is_empty() {
        return "unknown".into();
    }
    if chars.len() <= max {
        return chars.into_iter().collect();
    }
    let head = max / 2;
    let tail = max - head - 1;
    let mut name: String = chars[..head].iter().collect();
    name.push('…');
    name.extend(&chars[chars.len() - tail..]);
    name
}

fn hex32(value: &str) -> Option<[u8; 32]> {
    if !jarvis_client_core::is_hex_of_len(value, 64) {
        return None;
    }
    hex::decode(value).ok()?.try_into().ok()
}

/// Mirrors the iOS and webview pairing fingerprint check: lowercase hex
/// SHA-256 of the 32-byte candidate key must match both server fields.
fn pairing_approval(
    items: &[PairingItem],
    request_id: uuid::Uuid,
    user_id: uuid::Uuid,
    approver: uuid::Uuid,
    now: i64,
) -> Result<Approval, String> {
    let item = items
        .iter()
        .find(|item| item.id == request_id)
        .ok_or("pairing request is no longer pending")?;
    if item.expires_at <= now {
        return Err("pairing request expired".into());
    }
    let (Some(key), Some(nonce)) = (hex32(&item.candidate_public_key), hex32(&item.nonce)) else {
        return Err("invalid pairing request".into());
    };
    let fingerprint = hex::encode(Sha256::digest(key));
    if item.fingerprint != fingerprint[..16]
        || item
            .fingerprint_full
            .as_ref()
            .is_some_and(|full| *full != fingerprint)
    {
        return Err("The Home Node's fingerprint does not match the candidate key. Do not approve; check the Home Node.".into());
    }
    let expires_at = time::OffsetDateTime::from_unix_timestamp(item.expires_at)
        .map_err(|_| "invalid pairing request")?;
    let message = jarvis_client_core::pairing_approval_message(
        item.id, &nonce, &key, user_id, approver, expires_at,
    )
    .map_err(|_| "invalid pairing request")?;
    // The verified key comes first: the candidate-chosen name is quoted after
    // it, so a name cannot pose as the fingerprint the owner compares.
    let short = (0..16)
        .step_by(4)
        .map(|i| &fingerprint[i..i + 4])
        .collect::<Vec<_>>()
        .join(" ");
    Ok(Approval {
        prompt: format!(
            "Pair key {short} … {}: \"{}\" ({})",
            &fingerprint[60..],
            display_name(&item.device_name, NAME_CHARS),
            display_name(&item.platform, PLATFORM_CHARS)
        ),
        message,
        expires_at: Some(item.expires_at),
    })
}

/// Mirrors client-core `unlock_code`: the two-digit number the requesting
/// device shows and the owner must pick here before approving.
fn unlock_code(request_id: uuid::Uuid, nonce: &[u8; 32]) -> u8 {
    let digest = Sha256::new()
        .chain_update(UNLOCK_CODE_DOMAIN)
        .chain_update(request_id.as_bytes())
        .chain_update(nonce)
        .finalize();
    (u16::from_be_bytes([digest[0], digest[1]]) % 100) as u8
}

/// The code and two distinct random decoys, shuffled.
fn unlock_choices<R: Rng + ?Sized>(code: u8, rng: &mut R) -> [u8; 3] {
    let mut choices = [code; 3];
    let mut filled = 1;
    while filled < 3 {
        let decoy = rng.random_range(0..100);
        if !choices[..filled].contains(&decoy) {
            choices[filled] = decoy;
            filled += 1;
        }
    }
    choices.shuffle(rng);
    choices
}

/// The request's choice set: the cached one while it lives, else a new one.
/// Refused when `CHOICE_SETS` live sets exist: evicting a live set would hand
/// out new decoys for it.
fn cached_unlock_choices<R: Rng + ?Sized>(
    sets: &mut Vec<ChoiceSet>,
    request_id: uuid::Uuid,
    code: u8,
    now: Instant,
    rng: &mut R,
) -> Result<[u8; 3], &'static str> {
    sets.retain(|(id, at, choices)| {
        now.duration_since(*at) < UNLOCK_TTL && (*id != request_id || choices.contains(&code))
    });
    if let Some((_, _, choices)) = sets.iter().find(|(id, _, _)| *id == request_id) {
        return Ok(*choices);
    }
    if sets.len() >= CHOICE_SETS {
        return Err("too many unlock requests; deny some first");
    }
    let choices = unlock_choices(code, rng);
    sets.push((request_id, now, choices));
    Ok(choices)
}

fn forget_unlock_choices(request_id: uuid::Uuid) {
    if let Ok(mut sets) = UNLOCK_CHOICES.lock() {
        sets.retain(|(id, _, _)| *id != request_id);
    }
}

fn unlock_item(
    items: &[UnlockItem],
    request_id: uuid::Uuid,
) -> Result<(&UnlockItem, [u8; 32]), String> {
    // Exactly one: a duplicated id is refused rather than guessed.
    let mut matches = items.iter().filter(|item| item.id == request_id);
    let item = match (matches.next(), matches.next()) {
        (Some(item), None) => item,
        _ => return Err("unlock request is no longer pending".into()),
    };
    let nonce = hex32(&item.nonce).ok_or("invalid unlock request")?;
    Ok((item, nonce))
}

/// What the owner's pick on an unlock request leads to.
#[derive(Debug)]
enum UnlockDecision {
    Approve(Approval),
    /// A wrong pick: deny without prompting or signing.
    Deny,
}

fn unlock_decision(
    items: &[UnlockItem],
    request_id: uuid::Uuid,
    approver: uuid::Uuid,
    choice: u8,
) -> Result<UnlockDecision, String> {
    let (item, nonce) = unlock_item(items, request_id)?;
    if choice != unlock_code(item.id, &nonce) {
        return Ok(UnlockDecision::Deny);
    }
    let message = jarvis_client_core::unlock_approval_message(item.id, approver, &nonce)
        .map_err(|_| "invalid unlock request")?;
    Ok(UnlockDecision::Approve(Approval {
        prompt: format!(
            "Unlock \"{}\" ({})",
            display_name(&item.device_name, NAME_CHARS),
            display_name(&item.platform, PLATFORM_CHARS)
        ),
        message,
        expires_at: None,
    }))
}

/// The action type is shown in the OS prompt, so it must be a short identifier.
fn agent_approval(
    items: &[AgentItem],
    pending_id: uuid::Uuid,
    device: uuid::Uuid,
) -> Result<Approval, String> {
    let item = items
        .iter()
        .find(|item| item.pending_id == pending_id)
        .ok_or("agent action is no longer pending")?;
    if item.approval_message.as_deref() != Some(jarvis_client_core::AGENT_APPROVAL_MESSAGE_V1) {
        return Err("Requires newer Core".into());
    }
    let action = &item.action;
    if action.is_empty()
        || action.len() > 64
        || !action
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
    {
        return Err("invalid agent action".into());
    }
    let (Some(nonce), Some(action_sha256)) = (
        hex32(&item.nonce),
        item.action_sha256.as_deref().and_then(hex32),
    ) else {
        return Err("invalid agent approval payload".into());
    };
    let message =
        jarvis_client_core::agent_approval_message(item.pending_id, &nonce, &action_sha256, device)
            .map_err(|_| "invalid agent approval payload")?;
    Ok(Approval {
        prompt: format!(
            "Approve agent action {action}: \"{}\"",
            // Core puts the summary (path, verb, size) on the first line.
            display_name(item.preview.lines().next().unwrap_or(""), PREVIEW_CHARS)
        ),
        message,
        expires_at: None,
    })
}

pub(super) fn session_device(session: &Session) -> Result<uuid::Uuid, String> {
    uuid::Uuid::parse_str(&session.device).map_err(|_| "Device not paired".into())
}

fn parse_id(id: &str) -> Result<uuid::Uuid, String> {
    uuid::Uuid::parse_str(id).map_err(|_| "invalid approval id".into())
}

fn refused(status: u16) -> String {
    format!("Home Node refused the request (HTTP {status})")
}

pub(super) async fn fetch<T: DeserializeOwned>(session: &Session, path: &str) -> Result<T, String> {
    request(session, reqwest::Method::GET, path, LIST_BYTES).await
}

/// A bodyless GET, or a POST of `{}`, read as `T` from at most `limit` bytes.
pub(super) async fn request<T: DeserializeOwned>(
    session: &Session,
    method: reqwest::Method,
    path: &str,
    limit: usize,
) -> Result<T, String> {
    let mut builder = session
        .client
        .request(method.clone(), api_url(Some(&session.origin), path)?)
        .bearer_auth(&session.token)
        .header(reqwest::header::ACCEPT, "application/json");
    if method == reqwest::Method::POST {
        builder = builder.json(&serde_json::json!({}));
    }
    let response = builder
        .send()
        .await
        .map_err(|_| "Home Node is unreachable")?;
    if !response.status().is_success() {
        return Err(refused(response.status().as_u16()));
    }
    let bytes = native_response::bounded(response, limit)
        .await
        .map_err(|_| "Home Node response is invalid")?;
    serde_json::from_slice(&bytes).map_err(|_| "Home Node response is invalid".into())
}

/// Shown when this computer cannot approve: approvals need Touch ID.
pub(super) const APPROVE_ON_MAC: &str = "Approve on a Mac with Touch ID";

/// Touch ID prompt off the main thread, then login binding revalidation and
/// signing. A lock, logout or Home Node change during the prompt advances the
/// epoch, so the approval is not signed.
async fn sign_after_touch_id(session: &Session, approval: Approval) -> Result<String, String> {
    let app = session.app.clone();
    let origin = session.origin.clone();
    let device = session.device.clone();
    let epoch = session.epoch;
    let Approval {
        prompt,
        message,
        expires_at,
    } = approval;
    tauri::async_runtime::spawn_blocking(move || -> Result<String, String> {
        let _prompt = model_authorization::try_prompt()?;
        model_authorization::touch_id(cfg!(target_os = "macos"), APPROVE_ON_MAC, || {
            authenticate_owner(&prompt, false)
        })?;
        let guard = auth_storage()?;
        let current = load_metadata(&app)?;
        validate_login_binding(*guard, epoch, current.home_node_origin.as_deref(), &origin)?;
        if current.device_id.as_deref() != Some(device.as_str())
            || expires_at.is_some_and(|at| at <= time::OffsetDateTime::now_utc().unix_timestamp())
        {
            return Err("Approval expired or device changed".into());
        }
        Ok(hex::encode(
            signing_key_unlocked(&app, false)?.sign(&message).to_bytes(),
        ))
    })
    .await
    .map_err(|_| "OS authentication failed")?
}

/// Sign after Touch ID, then a native POST of the signature with the
/// captured origin and bearer.
async fn sign_and_post(session: Session, approval: Approval, path: String) -> Result<(), String> {
    let response = sign_and_send(session, approval, path).await?;
    if !response.status().is_success() {
        return Err(format!(
            "Home Node did not confirm the approval (HTTP {}); refresh",
            response.status().as_u16()
        ));
    }
    Ok(())
}

/// [`sign_and_post`] without reading Core's answer.
async fn sign_and_send(
    session: Session,
    approval: Approval,
    path: String,
) -> Result<reqwest::Response, String> {
    sign_and_send_as(session, approval, path, |signature| {
        Ok(serde_json::json!({ "signature": signature }))
    })
    .await
}

/// [`sign_and_send`] with the body `signed` makes from the signature (hex).
pub(super) async fn sign_and_send_as(
    session: Session,
    approval: Approval,
    path: String,
    signed: impl FnOnce(&str) -> Result<serde_json::Value, &'static str>,
) -> Result<reqwest::Response, String> {
    let body = signed(&sign_after_touch_id(&session, approval).await?)?;
    let Session {
        app,
        origin,
        token,
        epoch,
        client,
        ..
    } = session;
    {
        let guard = auth_storage()?;
        let current = load_metadata(&app)?;
        validate_login_binding(*guard, epoch, current.home_node_origin.as_deref(), &origin)?;
    }
    client
        .post(api_url(Some(&origin), &path)?)
        .bearer_auth(token)
        .json(&body)
        .send()
        .await
        .map_err(|_| "Approval outcome unknown; refresh".into())
}

#[tauri::command]
pub(super) async fn auth_approve_pairing(app: AppHandle, request_id: String) -> Result<(), String> {
    let request_id = parse_id(&request_id)?;
    let session = Session::load(app)?;
    let device = session_device(&session)?;
    let me: Me = fetch(&session, "/v1/auth/me").await?;
    if me.device_id != device {
        return Err("device login session changed".into());
    }
    let list: PairingList = fetch(&session, "/v1/auth/pairing/requests").await?;
    let now = time::OffsetDateTime::now_utc().unix_timestamp();
    let approval = pairing_approval(&list.requests, request_id, me.user_id, device, now)?;
    let path = format!("/v1/auth/pairing/requests/{request_id}/approve");
    sign_and_post(session, approval, path).await
}

/// Three numbers for the owner to pick from, built here from the request
/// Core lists for this id; one of them is the code the other device shows.
/// Asking again for the same request returns the same three.
#[tauri::command]
pub(super) async fn auth_unlock_choices(
    app: AppHandle,
    request_id: String,
) -> Result<[u8; 3], String> {
    let request_id = parse_id(&request_id)?;
    let session = Session::load(app)?;
    let list: UnlockList = fetch(&session, "/v1/auth/unlock/pending?wait=0").await?;
    let (item, nonce) = unlock_item(&list.requests, request_id)?;
    let mut sets = UNLOCK_CHOICES
        .lock()
        .map_err(|_| "unlock choices unavailable")?;
    Ok(cached_unlock_choices(
        &mut sets,
        item.id,
        unlock_code(item.id, &nonce),
        Instant::now(),
        &mut UnwrapErr(SysRng),
    )?)
}

/// Approve with the owner's pick. A wrong pick denies the request and never
/// reaches the OS prompt or the signing key.
#[tauri::command]
pub(super) async fn auth_approve_unlock(
    app: AppHandle,
    request_id: String,
    choice: u8,
) -> Result<(), String> {
    let request_id = parse_id(&request_id)?;
    let session = Session::load(app)?;
    let device = session_device(&session)?;
    let list: UnlockList = fetch(&session, "/v1/auth/unlock/pending?wait=0").await?;
    match unlock_decision(&list.requests, request_id, device, choice)? {
        UnlockDecision::Approve(approval) => {
            let path = format!("/v1/auth/unlock/{request_id}/approve");
            sign_and_post(session, approval, path).await?;
            forget_unlock_choices(request_id);
            Ok(())
        }
        UnlockDecision::Deny => {
            let response = session
                .client
                .post(api_url(
                    Some(&session.origin),
                    &format!("/v1/auth/unlock/{request_id}/deny"),
                )?)
                .bearer_auth(&session.token)
                .json(&serde_json::json!({}))
                .send()
                .await
                .map_err(|_| DENY_UNCONFIRMED)?;
            if !response.status().is_success() {
                return Err(DENY_UNCONFIRMED.into());
            }
            let body = native_response::bounded(response, 4096)
                .await
                .map_err(|_| DENY_UNCONFIRMED)?;
            match serde_json::from_slice::<StatusReply>(&body) {
                Ok(reply) if reply.status == "denied" => {
                    forget_unlock_choices(request_id);
                    Err(WRONG_CODE.into())
                }
                _ => Err(DENY_UNCONFIRMED.into()),
            }
        }
    }
}

#[tauri::command]
pub(super) async fn auth_approve_agent(app: AppHandle, pending_id: String) -> Result<(), String> {
    let pending_id = parse_id(&pending_id)?;
    let session = Session::load(app)?;
    let device = session_device(&session)?;
    let list: AgentList = fetch(&session, "/v1/agent/pending").await?;
    let approval = agent_approval(&list.pending, pending_id, device)?;
    let path = format!("/v1/agent/pending/{pending_id}/approve");
    sign_and_post(session, approval, path).await
}

/// Core's answer to `POST /v1/trading/meme/strategies/{id}/enable/challenge`.
/// `expires_at` is not read: Core enforces it, and signing is bounded locally
/// by `MEME_ENABLE_TTL_SECS`.
#[derive(Deserialize)]
struct MemeEnableChallenge {
    strategy_id: String,
    version: u32,
    config_sha256: String,
    /// The exact bytes `config_sha256` covers, hashed here before signing.
    config_json: String,
    nonce: String,
    message: String,
}

/// Core keeps an enable challenge five minutes. Counted here from when the
/// challenge arrives, so it can end a little after Core's expiry; Core's is
/// the one that holds.
const MEME_ENABLE_TTL_SECS: i64 = 300;

/// Core's refusals of an enable challenge, in words; never Core's body.
fn meme_challenge_error(error: String) -> String {
    let text = match error {
        e if e == refused(403) => "This device may not approve a strategy enable.",
        e if e == refused(404) => "Core has no such strategy.",
        e if e == refused(409) => "This strategy is already enabled.",
        e if e == refused(429) => "Too many strategy changes. Wait a minute, then try again.",
        e => return e,
    };
    text.into()
}

fn meme_strategy_id(id: &str) -> Result<&str, String> {
    let valid = (1..=32).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
    valid
        .then_some(id)
        .ok_or_else(|| "invalid strategy id".into())
}

/// The signed bytes and Touch ID prompt for enabling `strategy_id` at the
/// `version` and parameter hash `config_sha256` the owner reviewed, from
/// Core's challenge. A challenge for another strategy, version or parameter
/// hash, or whose parameters do not hash to its `config_sha256`, is refused
/// before any prompt.
fn meme_enable_approval(
    challenge: &MemeEnableChallenge,
    strategy_id: &str,
    version: u32,
    config_sha256: &str,
    device: uuid::Uuid,
    now: i64,
) -> Result<Approval, String> {
    if challenge.message != jarvis_client_core::MEME_STRATEGY_ENABLE_MESSAGE_V1 {
        return Err("Requires newer Core".into());
    }
    if challenge.strategy_id != strategy_id {
        return Err("invalid enable challenge".into());
    }
    if challenge.version != version {
        return Err(
            "The strategy has a new version since you opened it. Review it, then enable again."
                .into(),
        );
    }
    let (Some(sha), Some(nonce)) = (hex32(&challenge.config_sha256), hex32(&challenge.nonce))
    else {
        return Err("invalid enable challenge".into());
    };
    if <[u8; 32]>::from(Sha256::digest(challenge.config_json.as_bytes())) != sha {
        return Err("invalid enable challenge".into());
    }
    if hex32(config_sha256) != Some(sha) {
        return Err(
            "The strategy's parameters changed since you opened it. Review them, then enable again."
                .into(),
        );
    }
    let message = jarvis_client_core::meme_strategy_enable_message(
        strategy_id,
        version,
        &sha,
        &nonce,
        device,
    )
    .map_err(|_| "invalid enable challenge")?;
    // The id is `[a-z0-9-]` only (checked by the message builder above).
    Ok(Approval {
        prompt: format!(
            "Enable paper strategy {strategy_id}, version {version} (parameters {}…)",
            &challenge.config_sha256[..8]
        ),
        message,
        expires_at: Some(now + MEME_ENABLE_TTL_SECS),
    })
}

/// Enable a memecoin paper strategy again: fetch Core's challenge natively,
/// check it is for the strategy, version and parameter hash the owner
/// reviewed, sign
/// `meme_strategy_enable_message` after Touch ID and post the signature.
/// Only macOS signs; the challenge is not even requested elsewhere.
#[tauri::command]
pub(super) async fn meme_enable_strategy(
    app: AppHandle,
    strategy_id: String,
    version: u32,
    config_sha256: String,
) -> Result<(), String> {
    if !cfg!(target_os = "macos") {
        return Err("Enable from your Mac or phone".into());
    }
    let id = meme_strategy_id(&strategy_id)?;
    let session = Session::load(app)?;
    let device = session_device(&session)?;
    let base = format!("/v1/trading/meme/strategies/{id}/enable");
    let challenge: MemeEnableChallenge = request(
        &session,
        reqwest::Method::POST,
        &format!("{base}/challenge"),
        LIST_BYTES,
    )
    .await
    .map_err(meme_challenge_error)?;
    let now = time::OffsetDateTime::now_utc().unix_timestamp();
    let approval = meme_enable_approval(&challenge, id, version, &config_sha256, device, now)?;
    sign_and_post(session, approval, base).await
}

/// Core's answer to
/// `POST /v1/trading/meme/copy/wallets/{address}/enable/challenge`.
/// `expires_at` is not read, as for strategies.
#[derive(Deserialize)]
struct MemeCopyEnableChallenge {
    address: String,
    nonce: String,
    message: String,
}

/// Core's refusals of a copy wallet enable challenge, in words.
fn meme_copy_challenge_error(error: String) -> String {
    let text = match error {
        e if e == refused(403) => "This device may not approve a copy wallet enable.",
        e if e == refused(404) => "Core has no such copy wallet.",
        e if e == refused(409) => {
            "This wallet is not disabled by you, so there is nothing to enable."
        }
        e if e == refused(429) => "Too many copy wallet changes. Wait a minute, then try again.",
        e if e == refused(503) => {
            "Copy is off, or Core cannot reach its database. Nothing was enabled."
        }
        e => return e,
    };
    text.into()
}

/// Core's answer to a signed copy wallet enable.
#[derive(Deserialize)]
struct MemeCopyEnableReply {
    address: String,
    disabled_by_owner: bool,
}

/// The signed enable's outcome: only Core's confirmation for the reviewed
/// wallet counts. A refusal is put in words; a 401 is a refused signature,
/// never a reason to sign out. The challenge is used up either way.
fn meme_copy_enable_outcome(status: u16, body: Option<&[u8]>, address: &str) -> Result<(), String> {
    let text = match status {
        200..=299 => match body.and_then(|b| serde_json::from_slice::<MemeCopyEnableReply>(b).ok()) {
            Some(reply) if reply.address == address && !reply.disabled_by_owner => return Ok(()),
            _ => "Core answered, but did not confirm the enable; the outcome is unknown. Reload to check it.",
        },
        401 => "Core refused the signature. Nothing changed.",
        409 => "The challenge expired or was used up. Nothing changed; try again.",
        404 => "Core has no such copy wallet.",
        429 => "Too many copy wallet changes. Wait a minute, then try again.",
        503 => "Not enabled (HTTP 503): copy is off, or Core could not save it. Reload to check.",
        _ => return Err(format!("Enable failed (HTTP {status}). It is not confirmed; reload to check.")),
    };
    Err(text.into())
}

/// A base58 Solana address of 32 to 44 characters, as client-core signs it.
fn meme_copy_address(address: &str) -> Result<&str, String> {
    let valid = (32..=44).contains(&address.len())
        && address
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() && !b"0OIl".contains(&b));
    valid
        .then_some(address)
        .ok_or_else(|| "invalid wallet address".into())
}

/// The signed bytes and Touch ID prompt for enabling the copy wallet the
/// owner reviewed, from Core's challenge. A challenge for another wallet or
/// format is refused before any prompt.
fn meme_copy_enable_approval(
    challenge: &MemeCopyEnableChallenge,
    address: &str,
    device: uuid::Uuid,
    now: i64,
) -> Result<Approval, String> {
    if challenge.message != jarvis_client_core::MEME_COPY_WALLET_ENABLE_MESSAGE_V1 {
        return Err("Requires newer Core".into());
    }
    if challenge.address != address {
        return Err("invalid enable challenge".into());
    }
    let nonce = hex32(&challenge.nonce).ok_or("invalid enable challenge")?;
    let message = jarvis_client_core::meme_copy_wallet_enable_message(address, &nonce, device)
        .map_err(|_| "invalid enable challenge")?;
    // The address is base58 only (checked by the message builder above) and
    // shown in full: the prompt is the only display the webview cannot change.
    Ok(Approval {
        prompt: format!("Enable paper copy wallet {address}"),
        message,
        expires_at: Some(now + MEME_ENABLE_TTL_SECS),
    })
}

/// Clear the owner's disable of a memecoin paper copy wallet: fetch Core's
/// challenge natively, check it is for the wallet the owner reviewed, sign
/// `meme_copy_wallet_enable_message` after Touch ID and post the signature.
/// Only macOS signs; the challenge is not even requested elsewhere.
#[tauri::command]
pub(super) async fn meme_enable_copy_wallet(app: AppHandle, address: String) -> Result<(), String> {
    if !cfg!(target_os = "macos") {
        return Err("Enable from your Mac or phone".into());
    }
    let address = meme_copy_address(&address)?;
    let session = Session::load(app)?;
    let device = session_device(&session)?;
    let base = format!("/v1/trading/meme/copy/wallets/{address}/enable");
    let challenge: MemeCopyEnableChallenge = request(
        &session,
        reqwest::Method::POST,
        &format!("{base}/challenge"),
        LIST_BYTES,
    )
    .await
    .map_err(meme_copy_challenge_error)?;
    let now = time::OffsetDateTime::now_utc().unix_timestamp();
    let approval = meme_copy_enable_approval(&challenge, address, device, now)?;
    let response = sign_and_send(session, approval, base).await?;
    let status = response.status().as_u16();
    let body = native_response::bounded(response, 4096).await.ok();
    meme_copy_enable_outcome(status, body.as_deref(), address)
}

#[derive(Deserialize)]
struct DeviceList {
    devices: Vec<DeviceItem>,
}

#[derive(Deserialize)]
struct DeviceItem {
    id: uuid::Uuid,
    name: String,
    platform: String,
}

/// Touch ID prompt for an account approval. A revocation names the target as
/// the Home Node lists it, not as the page shows it.
fn account_prompt(approval: &AccountApproval, devices: &[DeviceItem]) -> Result<String, String> {
    match approval.action {
        AccountAction::PasswordSet if approval.target == approval.user_id => {
            Ok("Change Jarvis account password".into())
        }
        AccountAction::PasswordSet => Err("invalid password approval target".into()),
        // Recovery is confirmed by root on the Home Node, never signed here.
        AccountAction::PasswordReset => Err("password reset is confirmed on the Home Node".into()),
        AccountAction::DeviceRevoke => {
            let device = devices
                .iter()
                .find(|device| device.id == approval.target)
                .ok_or("device to revoke is not listed")?;
            Ok(format!(
                "Revoke Jarvis device \"{}\" ({})",
                display_name(&device.name, NAME_CHARS),
                display_name(&device.platform, PLATFORM_CHARS)
            ))
        }
    }
}

/// Account administration is always explicitly owner-approved, action-bound,
/// expiring, and signed natively after Touch ID. A password/session alone is
/// insufficient. The signed message binds the action and target id.
#[tauri::command]
pub(super) async fn auth_sign_account_approval(
    app: AppHandle,
    approval: AccountApproval,
) -> Result<String, String> {
    let now = time::OffsetDateTime::now_utc().unix_timestamp();
    if approval.expires_at <= now || approval.expires_at > now + 300 {
        return Err("account approval expired or invalid".into());
    }
    let session = Session::load(app)?;
    if session_device(&session)? != approval.device_id {
        return Err("account approver does not match this device".into());
    }
    let devices = match approval.action {
        AccountAction::DeviceRevoke => fetch::<DeviceList>(&session, "/v1/devices").await?.devices,
        AccountAction::PasswordSet | AccountAction::PasswordReset => Vec::new(),
    };
    let prompt = account_prompt(&approval, &devices)?;
    let message = account_approval_message(&approval).map_err(str::to_string)?;
    let approval = Approval {
        prompt,
        message,
        expires_at: Some(approval.expires_at),
    };
    sign_after_touch_id(&session, approval).await
}

#[cfg(test)]
mod tests {
    use super::*;

    const REQUEST: &str = "00112233-4455-6677-8899-aabbccddeeff";
    const DEVICE: &str = "ffeeddcc-bbaa-9988-7766-554433221100";
    const USER: &str = "10213243-5465-7687-98a9-bacbdcedfe0f";
    const NONCE: &str = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";

    fn id(value: &str) -> uuid::Uuid {
        uuid::Uuid::parse_str(value).unwrap()
    }

    fn pairing(name: &str) -> PairingItem {
        let key = "ab".repeat(32);
        let fingerprint = hex::encode(Sha256::digest(hex::decode(&key).unwrap()));
        PairingItem {
            id: id(REQUEST),
            device_name: name.into(),
            platform: "ios".into(),
            fingerprint: fingerprint[..16].into(),
            nonce: NONCE.into(),
            candidate_public_key: key,
            expires_at: 2_000_000_000,
            fingerprint_full: Some(fingerprint),
        }
    }

    /// SHA-256 of `{}`, the parameters in `meme_challenge`.
    const REVIEWED: &str = "44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a";

    fn meme_challenge() -> MemeEnableChallenge {
        MemeEnableChallenge {
            strategy_id: "b-base".into(),
            version: 1_000_002,
            config_sha256: hex::encode(Sha256::digest(b"{}")),
            config_json: "{}".into(),
            nonce: NONCE.into(),
            message: "meme-strategy-enable-v1".into(),
        }
    }

    #[test]
    fn meme_enable_signs_the_client_core_bytes_for_the_reviewed_version() {
        let approval = meme_enable_approval(
            &meme_challenge(),
            "b-base",
            1_000_002,
            REVIEWED,
            id(DEVICE),
            100,
        )
        .unwrap();
        assert_eq!(
            hex::encode(&approval.message),
            concat!(
                "6a61727669732d6d656d652d73747261746567792d656e61626c652d763100",
                "06",
                "622d62617365",
                "000f4242",
                "44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a",
                "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f",
                "ffeeddccbbaa99887766554433221100"
            )
        );
        assert_eq!(
            approval.prompt,
            "Enable paper strategy b-base, version 1000002 (parameters 44136fa3…)"
        );
        assert_eq!(approval.expires_at, Some(400));
    }

    #[test]
    fn meme_enable_refuses_a_challenge_it_did_not_ask_for() {
        let device = id(DEVICE);
        let refused = |challenge: MemeEnableChallenge, strategy: &str, version: u32| {
            meme_enable_approval(&challenge, strategy, version, REVIEWED, device, 0).unwrap_err()
        };
        let other = MemeEnableChallenge {
            strategy_id: "c-trend".into(),
            ..meme_challenge()
        };
        assert_eq!(
            refused(other, "b-base", 1_000_002),
            "invalid enable challenge"
        );
        assert!(refused(meme_challenge(), "b-base", 1_000_001).contains("new version"));
        // Parameters other than the ones the owner saw are not signed.
        for seen in [&"0".repeat(64), "", "44136fa3"] {
            assert!(
                meme_enable_approval(&meme_challenge(), "b-base", 1_000_002, seen, device, 0)
                    .unwrap_err()
                    .contains("parameters changed"),
                "{seen}"
            );
        }
        let tampered = MemeEnableChallenge {
            config_json: "{\"take_profit_bps\":1}".into(),
            ..meme_challenge()
        };
        assert_eq!(
            refused(tampered, "b-base", 1_000_002),
            "invalid enable challenge"
        );
        let short_nonce = MemeEnableChallenge {
            nonce: NONCE[..62].into(),
            ..meme_challenge()
        };
        assert_eq!(
            refused(short_nonce, "b-base", 1_000_002),
            "invalid enable challenge"
        );
        let older = MemeEnableChallenge {
            message: "meme-strategy-enable-v0".into(),
            ..meme_challenge()
        };
        assert_eq!(refused(older, "b-base", 1_000_002), "Requires newer Core");
        let upper = MemeEnableChallenge {
            strategy_id: "B-base".into(),
            ..meme_challenge()
        };
        assert_eq!(
            refused(upper, "B-base", 1_000_002),
            "invalid enable challenge"
        );
    }

    #[test]
    fn meme_challenge_refusals_read_as_words() {
        assert_eq!(
            meme_challenge_error(refused(409)),
            "This strategy is already enabled."
        );
        assert!(meme_challenge_error(refused(429)).starts_with("Too many"));
        assert_eq!(meme_challenge_error(refused(500)), refused(500));
        assert_eq!(
            meme_challenge_error("Home Node is unreachable".into()),
            "Home Node is unreachable"
        );
    }

    const COPY_WALLET: &str = "So11111111111111111111111111111111111111112";

    fn copy_challenge() -> MemeCopyEnableChallenge {
        MemeCopyEnableChallenge {
            address: COPY_WALLET.into(),
            nonce: "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f".into(),
            message: "meme-copy-wallet-enable-v1".into(),
        }
    }

    /// client-core's `meme_copy_wallet_enable_v1_matches_golden_bytes` vector.
    #[test]
    fn meme_copy_enable_signs_the_client_core_golden_bytes() {
        let device = uuid::Uuid::parse_str("ffeeddcc-bbaa-9988-7766-554433221100").unwrap();
        let approval =
            meme_copy_enable_approval(&copy_challenge(), COPY_WALLET, device, 1_000).unwrap();
        assert_eq!(
            hex::encode(&approval.message),
            concat!(
                "6a61727669732d6d656d652d636f70792d77616c6c65742d656e61626c652d763100",
                "2b",
                "536f3131313131313131313131313131313131313131313131313131313131313131313131313131313132",
                "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f",
                "ffeeddccbbaa99887766554433221100"
            )
        );
        assert_eq!(
            approval.prompt,
            "Enable paper copy wallet So11111111111111111111111111111111111111112"
        );
        assert_eq!(approval.expires_at, Some(1_000 + MEME_ENABLE_TTL_SECS));
    }

    #[test]
    fn meme_copy_enable_refuses_a_challenge_it_did_not_ask_for() {
        let device = uuid::Uuid::from_u128(7);
        let refused = |challenge: MemeCopyEnableChallenge| {
            meme_copy_enable_approval(&challenge, COPY_WALLET, device, 0).unwrap_err()
        };
        let other = MemeCopyEnableChallenge {
            address: "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU".into(),
            ..copy_challenge()
        };
        assert_eq!(refused(other), "invalid enable challenge");
        let short_nonce = MemeCopyEnableChallenge {
            nonce: "00".repeat(31),
            ..copy_challenge()
        };
        assert_eq!(refused(short_nonce), "invalid enable challenge");
        let older = MemeCopyEnableChallenge {
            message: "meme-copy-wallet-enable-v0".into(),
            ..copy_challenge()
        };
        assert_eq!(refused(older), "Requires newer Core");
        // A strategy challenge never signs a copy wallet enable.
        let strategy = MemeCopyEnableChallenge {
            message: "meme-strategy-enable-v1".into(),
            ..copy_challenge()
        };
        assert_eq!(refused(strategy), "Requires newer Core");
    }

    #[test]
    fn meme_copy_addresses_are_checked_before_any_request() {
        assert_eq!(meme_copy_address(COPY_WALLET), Ok(COPY_WALLET));
        let long = "1".repeat(45);
        for bad in [
            "",
            "So1111111111111111111111111111111111111111O",
            "So111111111111111111111111111",
            long.as_str(),
            "So11111111111111111111111111111111111111/12",
            "../../v1/auth/pairing/requests/x/approve11",
        ] {
            assert!(meme_copy_address(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn meme_copy_challenge_refusals_read_as_words() {
        assert!(meme_copy_challenge_error(refused(409)).contains("not disabled by you"));
        assert!(meme_copy_challenge_error(refused(503)).starts_with("Copy is off"));
        assert_eq!(meme_copy_challenge_error(refused(500)), refused(500));
    }

    #[test]
    fn meme_copy_enable_counts_only_a_confirmation_for_the_wallet() {
        let outcome = |status: u16, body: &str| {
            meme_copy_enable_outcome(status, Some(body.as_bytes()), COPY_WALLET)
        };
        let ok = format!(r#"{{"address":"{COPY_WALLET}","disabled_by_owner":false}}"#);
        assert_eq!(outcome(200, &ok), Ok(()));
        let unknown = |r: Result<(), String>| r.unwrap_err().contains("outcome is unknown");
        let still = format!(r#"{{"address":"{COPY_WALLET}","disabled_by_owner":true}}"#);
        assert!(unknown(outcome(200, &still)));
        let other = r#"{"address":"7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU","disabled_by_owner":false}"#;
        assert!(unknown(outcome(200, other)));
        assert!(unknown(outcome(200, "{}")));
        assert!(unknown(outcome(200, "not json")));
        assert!(unknown(meme_copy_enable_outcome(200, None, COPY_WALLET)));
        // A refused signature is reported, not a session to end.
        assert_eq!(
            outcome(401, &ok),
            Err("Core refused the signature. Nothing changed.".into())
        );
        assert!(outcome(409, "")
            .unwrap_err()
            .starts_with("The challenge expired or was used up"));
        assert!(outcome(500, "").unwrap_err().contains("HTTP 500"));
    }

    #[test]
    fn meme_strategy_ids_are_checked_before_any_request() {
        assert_eq!(
            meme_strategy_id("a-survivor-momentum"),
            Ok("a-survivor-momentum")
        );
        for bad in ["", "A", "a/../b", "a?x=1", "a b", &"a".repeat(33)] {
            assert!(meme_strategy_id(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn display_names_drop_control_and_format_characters() {
        assert_eq!(display_name("Owner's iPhone", 40), "Owner's iPhone");
        assert_eq!(
            display_name("Evil\u{202E}enohPi\u{200B}\u{2066}", 40),
            "EvilenohPi"
        );
        assert_eq!(display_name("a\nApprove\u{2028}all\t", 40), "a Approve all");
        assert_eq!(display_name("\u{0}\u{7}\u{FEFF} ", 40), "unknown");
        assert_eq!(
            display_name(
                "A\u{34F}\u{3164}\u{2800}\u{FE0F}\u{E0100}\u{F0000}\u{E000}\"B",
                40
            ),
            "AB"
        );
        assert_eq!(
            display_name(
                "\u{201C}A\u{2019}\u{AB}B\u{BB}\u{FF02}\u{2039}C\u{203A}",
                40
            ),
            "ABC"
        );
        // At most two combining marks per base character.
        assert_eq!(
            display_name("e\u{301}\u{302}\u{303}\u{304} o\u{308}", 40),
            "e\u{301}\u{302} o\u{308}"
        );
        let long = display_name(&format!("{}{}", "a".repeat(60), "z".repeat(40)), 40);
        assert_eq!(long.chars().count(), 40);
        assert_eq!(long, format!("{}…{}", "a".repeat(20), "z".repeat(19)));
        assert_eq!(display_name(&"x".repeat(40), 40), "x".repeat(40));
    }

    #[test]
    fn pairing_prompt_and_message_come_from_the_server_item() {
        let item = pairing("Owner's\u{202E} iPhone");
        let key = hex::decode(&item.candidate_public_key).unwrap();
        let approval =
            pairing_approval(&[item], id(REQUEST), id(USER), id(DEVICE), 1_900_000_000).unwrap();
        assert_eq!(
            approval.prompt,
            "Pair key 9a2d b2e2 3f15 04cd … f885: \"Owner's iPhone\" (ios)"
        );
        assert_eq!(approval.expires_at, Some(2_000_000_000));
        let expected = jarvis_client_core::pairing_approval_message(
            id(REQUEST),
            &hex::decode(NONCE).unwrap(),
            &key,
            id(USER),
            id(DEVICE),
            time::OffsetDateTime::from_unix_timestamp(2_000_000_000).unwrap(),
        )
        .unwrap();
        assert_eq!(approval.message, expected);
        // A name cannot pose as the fingerprint: the verified key comes first
        // and the quoted name cannot close its quotes.
        let forged = pairing("x\" (ios) key 1a2b 3c4d 5e6f 7a8b");
        let prompt = pairing_approval(&[forged], id(REQUEST), id(USER), id(DEVICE), 0)
            .unwrap()
            .prompt;
        assert_eq!(
            prompt,
            "Pair key 9a2d b2e2 3f15 04cd … f885: \"x (ios) key 1a2b 3c4d 5e6f 7a8b\" (ios)"
        );
        // Older Cores omit fingerprint_full; the short fingerprint still binds.
        let mut legacy = pairing("Phone");
        legacy.fingerprint_full = None;
        assert!(pairing_approval(&[legacy], id(REQUEST), id(USER), id(DEVICE), 0).is_ok());
    }

    #[test]
    fn pairing_refuses_unknown_expired_or_mismatched_requests() {
        let approve = |item: PairingItem, now: i64| {
            pairing_approval(&[item], id(REQUEST), id(USER), id(DEVICE), now)
        };
        assert!(
            pairing_approval(&[pairing("Phone")], id(DEVICE), id(USER), id(DEVICE), 0)
                .unwrap_err()
                .contains("no longer pending")
        );
        assert!(approve(pairing("Phone"), 2_000_000_000)
            .unwrap_err()
            .contains("expired"));
        let mut item = pairing("Phone");
        item.fingerprint = "0".repeat(16);
        assert!(approve(item, 0).unwrap_err().contains("does not match"));
        let mut item = pairing("Phone");
        item.fingerprint_full = Some("0".repeat(64));
        assert!(approve(item, 0).unwrap_err().contains("does not match"));
        let mut item = pairing("Phone");
        item.fingerprint_full = item.fingerprint_full.map(|f| f.to_uppercase());
        assert!(approve(item, 0).is_err());
        let mut item = pairing("Phone");
        item.candidate_public_key = "ab".repeat(33);
        assert!(approve(item, 0).is_err());
        let mut item = pairing("Phone");
        item.nonce = "ab".repeat(31);
        assert!(approve(item, 0).is_err());
    }

    fn unlock_list(name: &str) -> UnlockList {
        serde_json::from_value(serde_json::json!({ "requests": [{
            "id": REQUEST, "device_name": name, "platform": "macos",
            "nonce": NONCE, "created_at": 1,
        }]}))
        .unwrap()
    }

    /// Same vectors as client-core and the TypeScript, Swift and Kotlin clients.
    #[test]
    fn unlock_code_matches_the_client_core_vectors() {
        assert_eq!(unlock_code(id(REQUEST), &hex32(NONCE).unwrap()), 89);
        assert_eq!(unlock_code(id(DEVICE), &[0x0b; 32]), 0);
    }

    /// FIPS 180-2 "abc": one-shot and chained hashing give the known digest,
    /// pinned across sha2 upgrades.
    #[test]
    fn sha256_matches_the_fips_known_answer() {
        let expected = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
        assert_eq!(hex::encode(Sha256::digest(b"abc")), expected);
        let chained = Sha256::new()
            .chain_update(b"a")
            .chain_update(b"bc")
            .finalize();
        assert_eq!(hex::encode(<[u8; 32]>::from(chained)), expected);
    }

    #[test]
    fn unlock_choices_hold_the_code_and_two_distinct_decoys() {
        let mut rng = UnwrapErr(SysRng);
        let mut positions = [0; 3];
        for code in (0..100).cycle().take(3000) {
            let choices = unlock_choices(code, &mut rng);
            assert!(choices.iter().all(|c| *c < 100));
            assert!(
                choices[0] != choices[1] && choices[1] != choices[2] && choices[0] != choices[2]
            );
            positions[choices.iter().position(|c| *c == code).unwrap()] += 1;
        }
        // Shuffled: the code is not stuck in one place (each slot ~1000 of 3000).
        assert!(positions.iter().all(|n| *n > 800), "{positions:?}");
    }

    #[test]
    fn a_request_keeps_its_choice_set_until_it_expires() {
        let (mut sets, mut rng, start) = (Vec::new(), UnwrapErr(SysRng), Instant::now());
        let first = cached_unlock_choices(&mut sets, id(REQUEST), 89, start, &mut rng).unwrap();
        for _ in 0..20 {
            assert_eq!(
                cached_unlock_choices(&mut sets, id(REQUEST), 89, start, &mut rng),
                Ok(first)
            );
        }
        // Expired: dropped from the cache (a new set is built on the next look).
        cached_unlock_choices(&mut sets, id(USER), 1, start + UNLOCK_TTL, &mut rng).unwrap();
        assert!(sets.iter().all(|(set, _, _)| *set != id(REQUEST)));
    }

    #[test]
    fn a_full_choice_cache_refuses_instead_of_re_rolling() {
        let (mut sets, mut rng, start) = (Vec::new(), UnwrapErr(SysRng), Instant::now());
        let ids: Vec<_> = (1..=CHOICE_SETS as u128)
            .map(uuid::Uuid::from_u128)
            .collect();
        let first: Vec<_> = ids
            .iter()
            .map(|id| cached_unlock_choices(&mut sets, *id, 7, start, &mut rng).unwrap())
            .collect();
        assert_eq!(
            cached_unlock_choices(&mut sets, id(REQUEST), 89, start, &mut rng),
            Err("too many unlock requests; deny some first")
        );
        for (id, set) in ids.iter().zip(&first) {
            assert_eq!(
                cached_unlock_choices(&mut sets, *id, 7, start, &mut rng),
                Ok(*set)
            );
        }
        // Expired sets free room.
        assert!(
            cached_unlock_choices(&mut sets, id(REQUEST), 89, start + UNLOCK_TTL, &mut rng).is_ok()
        );
    }

    #[test]
    fn a_duplicated_unlock_id_is_refused() {
        let item = serde_json::json!({
            "id": REQUEST, "device_name": "Mac", "platform": "macos", "nonce": NONCE, "created_at": 1,
        });
        let items: UnlockList =
            serde_json::from_value(serde_json::json!({ "requests": [item.clone(), item] }))
                .unwrap();
        assert!(unlock_item(&items.requests, id(REQUEST)).is_err());
        assert!(unlock_decision(&items.requests, id(REQUEST), id(DEVICE), 89).is_err());
        assert!(unlock_item(&unlock_list("Mac").requests, id(REQUEST)).is_ok());
    }

    #[test]
    fn a_wrong_pick_denies_without_building_an_approval() {
        let items = unlock_list("Mac");
        for choice in (0..=u8::MAX).filter(|c| *c != 89) {
            assert!(matches!(
                unlock_decision(&items.requests, id(REQUEST), id(DEVICE), choice),
                Ok(UnlockDecision::Deny)
            ));
        }
        assert!(matches!(
            unlock_decision(&items.requests, id(REQUEST), id(DEVICE), 89),
            Ok(UnlockDecision::Approve(_))
        ));
        // An unlisted request is refused before any pick is judged.
        assert!(unlock_decision(&items.requests, id(USER), id(DEVICE), 89).is_err());
    }

    #[test]
    fn unlock_prompt_uses_the_sanitised_server_name() {
        let items = unlock_list("Mac\u{202E}koob\nApprove");
        let Ok(UnlockDecision::Approve(approval)) =
            unlock_decision(&items.requests, id(REQUEST), id(DEVICE), 89)
        else {
            panic!("the right pick must approve");
        };
        assert_eq!(approval.prompt, "Unlock \"Mackoob Approve\" (macos)");
        assert_eq!(
            approval.message,
            jarvis_client_core::unlock_approval_message(
                id(REQUEST),
                id(DEVICE),
                &hex::decode(NONCE).unwrap()
            )
            .unwrap()
        );
        assert!(unlock_decision(&items.requests, id(USER), id(DEVICE), 89)
            .unwrap_err()
            .contains("no longer pending"));
    }

    #[test]
    fn account_prompt_names_the_listed_device_and_refuses_others() {
        let approval = |action, target: &str| {
            serde_json::from_value::<AccountApproval>(serde_json::json!({
                "request_id": REQUEST, "user_id": USER, "device_id": DEVICE,
                "action": action, "target": target, "nonce": NONCE, "expires_at": 1,
            }))
            .unwrap()
        };
        let devices = [DeviceItem {
            id: id(REQUEST),
            name: "Old\u{202E} iPad\nApprove".into(),
            platform: "ios".into(),
        }];
        assert_eq!(
            account_prompt(&approval("device-revoke", REQUEST), &devices).unwrap(),
            "Revoke Jarvis device \"Old iPad Approve\" (ios)"
        );
        assert!(account_prompt(&approval("device-revoke", DEVICE), &devices)
            .unwrap_err()
            .contains("not listed"));
        assert_eq!(
            account_prompt(&approval("password-set", USER), &[]).unwrap(),
            "Change Jarvis account password"
        );
        assert!(account_prompt(&approval("password-set", DEVICE), &[]).is_err());
        assert!(account_prompt(&approval("password-reset", USER), &[]).is_err());
    }

    fn agent(action: &str) -> serde_json::Value {
        serde_json::json!({
            "pending_id": REQUEST, "action": action, "preview": "write /tmp/x", "nonce": NONCE,
            "action_sha256": "8d2dd02e0f1e485d0be7f748f2fdd0d2160dd245b000ca1bff1ca15cd043dbe5",
            "approval_message": "agent-approval-v1", "created_at": "2026-10-12T00:00:00Z",
        })
    }

    fn agents(items: Vec<serde_json::Value>) -> Vec<AgentItem> {
        serde_json::from_value::<AgentList>(serde_json::json!({ "pending": items }))
            .unwrap()
            .pending
    }

    #[test]
    fn agent_prompt_keeps_the_outcome_of_a_long_preview_visible() {
        let mut item = agent("write_file");
        item["preview"] = format!(
            "WriteFile notes/{}/plan.md (OVERWRITES, 512 bytes)\n--- content ---\nsecret",
            "deep/".repeat(30)
        )
        .into();
        let prompt = agent_approval(&agents(vec![item]), id(REQUEST), id(DEVICE))
            .unwrap()
            .prompt;
        assert!(prompt.starts_with("Approve agent action write_file: \"WriteFile notes/deep/"));
        assert!(
            prompt.ends_with("/plan.md (OVERWRITES, 512 bytes)\""),
            "{prompt}"
        );
        assert!(!prompt.contains("content"));
    }

    #[test]
    fn agent_prompt_takes_the_action_type_from_server_data() {
        let approval =
            agent_approval(&agents(vec![agent("write_file")]), id(REQUEST), id(DEVICE)).unwrap();
        assert_eq!(
            approval.prompt,
            "Approve agent action write_file: \"write /tmp/x\""
        );
        assert_eq!(
            hex::encode(&approval.message),
            concat!(
                "6a61727669732f6167656e742d617070726f76616c2f763100",
                "00112233445566778899aabbccddeeff",
                "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f",
                "8d2dd02e0f1e485d0be7f748f2fdd0d2160dd245b000ca1bff1ca15cd043dbe5",
                "ffeeddccbbaa99887766554433221100"
            )
        );
        assert!(
            agent_approval(&agents(vec![agent("write_file")]), id(USER), id(DEVICE))
                .unwrap_err()
                .contains("no longer pending")
        );
        let mut legacy = agent("write_file");
        legacy.as_object_mut().unwrap().remove("approval_message");
        let mut newer = agent("write_file");
        newer["approval_message"] = "agent-approval-v2".into();
        let mut short_hash = agent("write_file");
        short_hash["action_sha256"] = "ab".into();
        for item in [
            agent(""),
            agent("write file\nApprove"),
            agent(&"a".repeat(65)),
            legacy,
            newer,
            short_hash,
        ] {
            assert!(agent_approval(&agents(vec![item]), id(REQUEST), id(DEVICE)).is_err());
        }
    }
}
