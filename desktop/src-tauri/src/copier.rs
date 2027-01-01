//! Signal copier approvals: a template version, the limits of one account,
//! and lifting a halt. The page says what the owner reviewed; native code
//! fetches the state from the Home Node, refuses when it is not what the page
//! showed, builds the signed bytes with client-core and names the account and
//! limits in the Touch ID prompt. No signature, nonce or bytes to sign cross
//! IPC. Only macOS signs.
use super::*;
use approvals::{
    display_name, fetch, request, session_device, sign_and_send_as, Approval, Me, APPROVE_ON_MAC,
    NAME_CHARS,
};
use jarvis_client_core::copier::{
    ConfigOperation, CopierApproval, CopierEnvironment, CopierMandate, CopierOperation,
    MandateOperation, ResumeOperation,
};
use model_control::{fresh_ids, Session};
use serde_json::value::RawValue;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;

const BASE: &str = "/v1/trading/copier";
/// Twenty versions of at most 80 KiB, each with its changes.
const CHANNEL_BYTES: usize = 16 * 1024 * 1024;
/// Covers the OS prompt (up to 120 s) and the post; client-core allows 300.
const APPROVAL_SECONDS: i64 = 240;
/// The broker refuses a mandate that lasts longer.
const MANDATE_MS: u64 = 30 * 86_400_000;
const NEWER_CORE: &str = "Requires newer Core";

/// `GET /channels/{id}`, as far as signing needs it.
#[derive(Deserialize)]
struct ChannelDetail {
    channel: Channel,
    versions: Vec<Version>,
}

#[derive(Deserialize)]
struct Channel {
    id: String,
    name: String,
    active_version: Option<u32>,
}

#[derive(Deserialize)]
struct Version {
    version: u32,
    config_sha256: String,
    /// The stored bytes, exactly as Core sent them.
    config: Box<RawValue>,
}

/// The template version on the page when the owner approved it.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct ReviewedConfig {
    version: u32,
    /// The version it was compared with.
    active_version: Option<u32>,
    /// What the page shows: the template and both contract maps.
    config: Value,
}

/// `GET /mandates/{strategy}/{environment}`: the signed limits, if any, and
/// the hash of that state.
#[derive(Deserialize)]
struct MandateState {
    mandate: Option<CopierMandate>,
    mandate_sha256: Option<String>,
}

/// `GET /status`, as far as resuming needs it.
#[derive(Deserialize)]
struct Status {
    simulation: Option<HaltState>,
    production: Option<HaltState>,
}

#[derive(Deserialize)]
struct HaltState {
    halted: bool,
    flatten_pending: bool,
    halt_sha256: Option<String>,
}

fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn channel_id(id: &str) -> Result<&str, String> {
    ((1..=20).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_digit()))
        .then_some(id)
        .ok_or_else(|| "invalid channel id".into())
}

fn account(environment: CopierEnvironment) -> &'static str {
    match environment {
        CopierEnvironment::Simulation => "SIMULATION, play money",
        CopierEnvironment::Production => "LIVE, REAL MONEY",
    }
}

/// At most four names, so what follows stays in view.
fn few(names: &[&str]) -> String {
    let shown = names.len().min(4);
    let more = names.len() - shown;
    let list = names[..shown].join(", ");
    if more > 0 {
        format!("{list} and {more} more")
    } else {
        list
    }
}

/// The contracts a config document maps for one account, each once.
fn contracts(config: &Value, environment: CopierEnvironment) -> Result<BTreeSet<&str>, String> {
    config["symbols"][slug(environment)]
        .as_object()
        .and_then(|map| map.values().map(Value::as_str).collect())
        .ok_or_else(|| "Home Node response is invalid".into())
}

/// How many signed fields the prompt does not spell out differ from `before`.
fn other_changes(before: &CopierMandate, next: &CopierMandate) -> Result<usize, String> {
    const NAMED: [&str; 10] = [
        "environment",
        "expires_at_ms",
        "instruments",
        "risk_per_trade_pct",
        "daily_loss_pct",
        "weekly_loss_pct",
        "max_open_positions",
        "max_trades_per_day",
        "max_leverage",
        "strategy",
    ];
    let value = |mandate| serde_json::to_value(mandate).map_err(|_| "invalid limits".to_string());
    let (before, next) = (value(before)?, value(next)?);
    let differ = |before: &Value, next: &Value, skip: &[&str]| {
        next.as_object().map_or(0, |fields| {
            fields
                .iter()
                .filter(|(key, value)| !skip.contains(&key.as_str()) && before[*key] != **value)
                .count()
        })
    };
    Ok(differ(&before, &next, &NAMED) + differ(&before["strategy"], &next["strategy"], &[]))
}

fn slug(environment: CopierEnvironment) -> &'static str {
    match environment {
        CopierEnvironment::Simulation => "simulation",
        CopierEnvironment::Production => "production",
    }
}

/// The hash of a listed version: its own bytes hashed here, which must be
/// what Core says it stored.
fn stored_sha256(detail: &ChannelDetail, version: u32) -> Result<(&Version, String), String> {
    let row = detail
        .versions
        .iter()
        .find(|row| row.version == version)
        .ok_or_else(|| {
            format!("Core no longer lists version {version}, so nothing can be signed.")
        })?;
    let sha256 = sha256_hex(row.config.get().as_bytes());
    if row.config_sha256 != sha256 {
        return Err("Core's template does not match its own hash. Nothing was signed.".into());
    }
    Ok((row, sha256))
}

/// Approve exactly the version the owner reviewed: the stored bytes must hold
/// the same document the page showed, and those bytes are what is hashed.
fn config_operation(
    detail: &ChannelDetail,
    channel: &str,
    reviewed: &ReviewedConfig,
) -> Result<(ConfigOperation, String), String> {
    if detail.channel.id != channel {
        return Err("Home Node response is invalid".into());
    }
    if detail.channel.active_version != reviewed.active_version {
        return Err(
            "Another version became active after you opened this page. Refresh and review it again."
                .into(),
        );
    }
    let (row, sha256) = stored_sha256(detail, reviewed.version)?;
    let stored: Value =
        serde_json::from_str(row.config.get()).map_err(|_| "Home Node response is invalid")?;
    if stored != reviewed.config {
        return Err(
            "Core's stored version is not what this page shows. Nothing was signed; refresh and review it again."
                .into(),
        );
    }
    let expected = match detail.channel.active_version {
        Some(active) => stored_sha256(detail, active)?.1,
        None => sha256_hex(b""),
    };
    let operation = ConfigOperation::new(
        channel.into(),
        reviewed.version,
        row.config.get().as_bytes(),
        expected,
    );
    let live = contracts(&stored, CopierEnvironment::Production)?;
    let (money, contracts) = if live.is_empty() {
        ("Play money only", String::new())
    } else {
        let live: Vec<&str> = live.into_iter().collect();
        (
            "REAL MONEY where live is signed",
            format!(". Live contracts: {}", few(&live)),
        )
    };
    let authors = stored["template"]["authors"]
        .as_array()
        .ok_or("Home Node response is invalid")?
        .len();
    let prompt = format!(
        "{money}: approve copy trading template version {} for channel \"{}\" (ID {channel}), hash {}…, {authors} trusted author{}{contracts}",
        reviewed.version,
        display_name(&detail.channel.name, NAME_CHARS),
        &sha256[..8],
        if authors == 1 { "" } else { "s" },
    );
    Ok((operation, prompt))
}

/// Sign the limits the page shows for one account. `seen` is the state hash
/// the page read with the limits it compared them to; `current` is Core's now.
fn mandate_operation(
    detail: &ChannelDetail,
    channel: &str,
    mandate: CopierMandate,
    seen: &str,
    state: MandateState,
    now_ms: u64,
) -> Result<(MandateOperation, String), String> {
    let current = state.mandate_sha256.ok_or(NEWER_CORE)?;
    if state.mandate.is_none() != (current == sha256_hex(b"")) {
        return Err("Home Node response is invalid".into());
    }
    if current != seen {
        return Err(
            "The signed limits changed after you opened this page. Refresh and check them again."
                .into(),
        );
    }
    if mandate.instruments.is_empty() || mandate.instruments.len() > 50 {
        return Err("The limits must name 1 to 50 contracts.".into());
    }
    let active = detail
        .channel
        .active_version
        .ok_or("No template is approved for this channel, so there is nothing to sign for.")?;
    let config: Value = serde_json::from_str(stored_sha256(detail, active)?.0.config.get())
        .map_err(|_| "Home Node response is invalid")?;
    let mapped = contracts(&config, mandate.environment)?;
    if !mandate
        .instruments
        .iter()
        .all(|name| mapped.contains(name.as_str()))
    {
        return Err(
            "The limits name a contract that the active template does not use in this account. Refresh and check them again."
                .into(),
        );
    }
    if mandate.expires_at_ms <= now_ms || mandate.expires_at_ms > now_ms + MANDATE_MS {
        return Err("The limits must end within 30 days.".into());
    }
    let until = i64::try_from(mandate.expires_at_ms / 1000)
        .ok()
        .and_then(|at| time::OffsetDateTime::from_unix_timestamp(at).ok())
        .ok_or("invalid expiry")?
        .date();
    let others = match &state.mandate {
        None => "First signature, check all limits".to_string(),
        Some(before) => match other_changes(before, &mandate)? {
            0 => "The other limits stay as signed".into(),
            1 => "1 other limit differs from the signed ones".into(),
            n => format!("{n} other limits differ from the signed ones"),
        },
    };
    let instruments: Vec<&str> = mandate.instruments.iter().map(String::as_str).collect();
    let prompt = format!(
        "{}: sign copy limits for channel \"{}\" (ID {channel}). Risk {}% a trade, loss limit {}% a day and {}% a week, {} open, {} trades a day, {}x leverage, until {until}. {others}. Contracts: {}",
        account(mandate.environment),
        display_name(&detail.channel.name, NAME_CHARS),
        mandate.risk_per_trade_pct,
        mandate.daily_loss_pct,
        mandate.weekly_loss_pct,
        mandate.max_open_positions,
        mandate.max_trades_per_day,
        mandate.max_leverage,
        few(&instruments),
    );
    Ok((
        MandateOperation {
            strategy_id: format!("dc-{channel}"),
            mandate,
            expected_state_sha256: current,
        },
        prompt,
    ))
}

/// Lift the halt the page showed, not a newer one.
fn resume_operation(
    status: Status,
    environment: CopierEnvironment,
    seen: &str,
) -> Result<(ResumeOperation, String), String> {
    let state = match environment {
        CopierEnvironment::Simulation => status.simulation,
        CopierEnvironment::Production => status.production,
    }
    .ok_or("Core cannot reach the broker, so nothing can be resumed now.")?;
    let current = state.halt_sha256.ok_or(NEWER_CORE)?;
    if !state.halted {
        return Err("This account is not halted any more. Refresh to see its state.".into());
    }
    if state.flatten_pending {
        return Err("The broker is still closing positions. Resume when it is done.".into());
    }
    if current != seen {
        return Err(
            "The halt changed after you opened this page. Refresh and check it again.".into(),
        );
    }
    Ok((
        ResumeOperation {
            environment,
            expected_state_sha256: current,
        },
        format!(
            "{}: resume copy trading. New trades can open again",
            account(environment)
        ),
    ))
}

/// The outcome in words, never Core's body. Only a confirmation of exactly
/// what was signed counts.
fn outcome(status: u16, confirmed: bool) -> Result<(), String> {
    let text = match status {
        200..=299 if confirmed => return Ok(()),
        200..=299 => {
            "Core answered, but did not confirm it. The outcome is unknown; refresh to check."
        }
        400 | 422 => NOT_VALID,
        401 | 403 => {
            "Core refused the signature, or this device may not approve. Nothing changed."
        }
        404 | 405 | 501 => "This Home Node cannot accept this signature. Nothing changed.",
        409 => {
            "Core refused it: something changed after you opened this page, the approval expired, or this account cannot be used now. Nothing was approved; refresh and review it again."
        }
        429 => "Too many changes. Nothing changed; wait a minute, then try again.",
        _ => {
            return Err(format!(
                "Core did not confirm it (HTTP {status}). The outcome is unknown; refresh to check."
            ))
        }
    };
    Err(text.into())
}

const NOT_VALID: &str = "Core refused it as not valid. Nothing changed.";
const WEEKLY_OVER_50: &str = "Core refused these limits as not valid. Nothing changed. This can be because an older Core accepts at most 50% as the 7-day loss limit: update Core, or lower that limit.";

/// Above 50%, a Core from before the 1 to 100% range can be the cause.
fn mandate_refusal(error: String, weekly_loss_pct: &str) -> String {
    if error == NOT_VALID && weekly_loss_pct.parse::<f64>().is_ok_and(|pct| pct > 50.0) {
        return WEEKLY_OVER_50.into();
    }
    error
}

const STOP_PENDING: &str = "Nothing was approved: the last stop of this channel is not finished. The broker has not confirmed that every entry order is gone. Try again later. If this stays, look on WEEX for waiting orders of this channel and cancel them there.";

/// Core's one 409 with a cause of its own. Its text is compared, never shown.
fn stop_pending(answer: &Value) -> bool {
    answer["error"]
        .as_str()
        .is_some_and(|error| error.starts_with("the last stop is not finished"))
}

fn signer(session: &Session, me: &Me) -> Result<uuid::Uuid, String> {
    let device = session_device(session)?;
    if me.device_id != device {
        return Err("device login session changed".into());
    }
    Ok(device)
}

fn approval_of<O: CopierOperation>(
    operation: O,
    user_id: uuid::Uuid,
    device_id: uuid::Uuid,
    now: i64,
) -> CopierApproval<O> {
    let (request_id, nonce_hex) = fresh_ids();
    CopierApproval {
        request_id,
        nonce_hex,
        user_id,
        device_id,
        issued_at: now,
        expires_at: now + APPROVAL_SECONDS,
        operation,
    }
}

/// Prompt, sign and post one operation. `confirms` reads Core's answer.
async fn sign<O: CopierOperation>(
    session: Session,
    (operation, prompt): (O, String),
    path: String,
    confirms: impl FnOnce(&Value) -> bool,
) -> Result<(), String> {
    let me: Me = fetch(&session, "/v1/auth/me").await?;
    let device = signer(&session, &me)?;
    let now = time::OffsetDateTime::now_utc().unix_timestamp();
    let signed = approval_of(operation, me.user_id, device, now);
    let approval = Approval {
        prompt,
        message: signed.message()?,
        expires_at: Some(signed.expires_at),
    };
    let response = sign_and_send_as(session, approval, path, |signature| {
        signed.signed_request(signature)
    })
    .await?;
    let status = response.status().as_u16();
    let body = native_response::bounded(response, 64 * 1024).await.ok();
    let answer = body.and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok());
    if status == 409 && answer.as_ref().is_some_and(stop_pending) {
        return Err(STOP_PENDING.into());
    }
    outcome(status, answer.is_some_and(|answer| confirms(&answer)))
}

async fn channel_detail(session: &Session, channel: &str) -> Result<ChannelDetail, String> {
    let path = format!("{BASE}/channels/{channel}");
    let detail: ChannelDetail =
        request(session, reqwest::Method::GET, &path, CHANNEL_BYTES).await?;
    if detail.channel.id != channel {
        return Err("Home Node response is invalid".into());
    }
    Ok(detail)
}

/// Approve one template version for a channel.
#[tauri::command]
pub(super) async fn copier_approve_config(
    app: AppHandle,
    channel: String,
    reviewed: ReviewedConfig,
) -> Result<(), String> {
    if !cfg!(target_os = "macos") {
        return Err(APPROVE_ON_MAC.into());
    }
    let id = channel_id(&channel)?;
    let session = Session::load(app)?;
    let detail = channel_detail(&session, id).await?;
    let operation = config_operation(&detail, id, &reviewed)?;
    let path = format!("{BASE}/channels/{id}/approve");
    sign(session, operation, path, |answer| {
        answer["status"] == "active"
            && answer["channel_id"] == id
            && answer["version"] == reviewed.version
    })
    .await
}

/// Sign the limits of one channel in one account.
#[tauri::command]
pub(super) async fn copier_set_mandate(
    app: AppHandle,
    channel: String,
    mandate: CopierMandate,
    seen_sha256: String,
) -> Result<(), String> {
    if !cfg!(target_os = "macos") {
        return Err(APPROVE_ON_MAC.into());
    }
    let id = channel_id(&channel)?;
    let session = Session::load(app)?;
    let environment = slug(mandate.environment);
    let state: MandateState =
        fetch(&session, &format!("{BASE}/mandates/dc-{id}/{environment}")).await?;
    let detail = channel_detail(&session, id).await?;
    let now_ms =
        u64::try_from(time::OffsetDateTime::now_utc().unix_timestamp()).unwrap_or(0) * 1000;
    let expires_at_ms = mandate.expires_at_ms;
    let weekly_loss_pct = mandate.weekly_loss_pct.clone();
    let operation = mandate_operation(&detail, id, mandate, &seen_sha256, state, now_ms)?;
    let strategy = operation.0.strategy_id.clone();
    sign(session, operation, format!("{BASE}/mandates"), |answer| {
        answer["id"] == strategy.as_str()
            && answer["environment"] == environment
            && answer["enabled"] == true
            && answer["expires_at_ms"] == expires_at_ms
    })
    .await
    .map_err(|error| mandate_refusal(error, &weekly_loss_pct))
}

/// Lift the halt of one account.
#[tauri::command]
pub(super) async fn copier_resume(
    app: AppHandle,
    environment: CopierEnvironment,
    seen_sha256: String,
) -> Result<(), String> {
    if !cfg!(target_os = "macos") {
        return Err(APPROVE_ON_MAC.into());
    }
    let session = Session::load(app)?;
    let status: Status = fetch(&session, &format!("{BASE}/status")).await?;
    let operation = resume_operation(status, environment, &seen_sha256)?;
    sign(session, operation, format!("{BASE}/resume"), |answer| {
        answer[slug(environment)]["halted"] == false
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    const CHANNEL: &str = "1234567890123456789";
    const NO_STATE: &str = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

    /// client-core's fixed vectors: the payload, and SHA-256 of the message.
    fn message_sha256<O: CopierOperation>(operation: O) -> String {
        let approval = CopierApproval {
            request_id: Uuid::from_bytes([1; 16]),
            nonce_hex: "02".repeat(32),
            user_id: Uuid::from_bytes([3; 16]),
            device_id: Uuid::from_bytes([4; 16]),
            issued_at: 1,
            expires_at: 121,
            operation,
        };
        sha256_hex(&approval.message().unwrap())
    }

    /// Spaces and key order as Core stored them: only the raw bytes hash right.
    const STORED: &str = r#"{"template": {"version":1,"b":2,"authors":["1"]},"symbols":{"simulation":{},"production":{}}}"#;

    fn detail(active: Option<u32>) -> ChannelDetail {
        let hash = |config: &str| sha256_hex(config.as_bytes());
        let body = format!(
            r#"{{"channel":{{"id":"{CHANNEL}","guild_id":"1","name":"calls\u202e \"x\"","active_version":{}}},
            "versions":[{{"version":2,"config_sha256":"{}","config":{STORED},"diff":null}},
            {{"version":1,"config_sha256":"{}","config":{{}}}}]}}"#,
            active.map_or("null".into(), |v| v.to_string()),
            hash(STORED),
            hash("{}"),
        );
        serde_json::from_str(&body).unwrap()
    }

    fn reviewed(active_version: Option<u32>) -> ReviewedConfig {
        ReviewedConfig {
            version: 2,
            active_version,
            config: serde_json::json!({
                "symbols": { "production": {}, "simulation": {} },
                "template": { "authors": ["1"], "b": 2, "version": 1 },
            }),
        }
    }

    #[test]
    fn a_template_is_signed_over_cores_exact_bytes() {
        let (operation, prompt) =
            config_operation(&detail(None), CHANNEL, &reviewed(None)).unwrap();
        assert_eq!(operation.config_sha256, sha256_hex(STORED.as_bytes()));
        assert_eq!(operation.expected_state_sha256, NO_STATE);
        assert_eq!(
            (operation.version, operation.channel_id.as_str()),
            (2, CHANNEL)
        );
        assert_eq!(
            prompt,
            format!(
                "Play money only: approve copy trading template version 2 for channel \"calls x\" (ID {CHANNEL}), hash {}…, 1 trusted author",
                &operation.config_sha256[..8]
            )
        );
        let live = r#"{"template":{"authors":["1","2"]},"symbols":{"simulation":{},"production":{"A":"AUSDT","B":"BUSDT","B2":"BUSDT","C":"CUSDT","D":"DUSDT","E":"EUSDT","F":"FUSDT"}}}"#;
        let mut real = detail(None);
        real.versions[0].config = RawValue::from_string(live.into()).unwrap();
        real.versions[0].config_sha256 = sha256_hex(live.as_bytes());
        let mut seen = reviewed(None);
        seen.config = serde_json::from_str(live).unwrap();
        let (_, prompt) = config_operation(&real, CHANNEL, &seen).unwrap();
        assert!(
            prompt.starts_with("REAL MONEY where live is signed: "),
            "{prompt}"
        );
        assert!(
            prompt.ends_with(
                "…, 2 trusted authors. Live contracts: AUSDT, BUSDT, CUSDT, DUSDT and 2 more"
            ),
            "{prompt}"
        );
        let (next, _) = config_operation(&detail(Some(1)), CHANNEL, &reviewed(Some(1))).unwrap();
        assert_eq!(next.expected_state_sha256, sha256_hex(b"{}"));

        let vector = ConfigOperation {
            config_sha256: "ab".repeat(32),
            ..operation
        };
        assert_eq!(
            message_sha256(vector),
            "0dee41c8967af69c48b132f76db83cc95d566c37960a2552e4c9917b62b1fc94"
        );
    }

    #[test]
    fn a_template_the_page_did_not_show_is_not_signed() {
        let refused = |detail: &ChannelDetail, reviewed: &ReviewedConfig| {
            config_operation(detail, CHANNEL, reviewed).unwrap_err()
        };
        // One changed value, one missing contract, one key the page left out.
        for change in [
            |c: &mut Value| c["template"]["b"] = 3.into(),
            |c: &mut Value| c["symbols"]["production"]["BTCUSD"] = "BTCUSDT".into(),
            |c: &mut Value| {
                c["template"].as_object_mut().unwrap().remove("b");
            },
        ] {
            let mut other = reviewed(None);
            change(&mut other.config);
            assert!(refused(&detail(None), &other).contains("not what this page shows"));
        }
        assert!(refused(&detail(Some(1)), &reviewed(None)).contains("became active"));
        assert!(refused(&detail(None), &reviewed(Some(1))).contains("became active"));
        let mut tampered = detail(None);
        tampered.versions[0].config_sha256 = NO_STATE.into();
        assert!(refused(&tampered, &reviewed(None)).contains("its own hash"));
        // The active version's hash is checked the same way, and it must be listed.
        let mut active = detail(Some(1));
        active.versions[1].config_sha256 = NO_STATE.into();
        assert!(refused(&active, &reviewed(Some(1))).contains("its own hash"));
        assert!(refused(&detail(Some(9)), &reviewed(Some(9))).contains("version 9"));
        let other = ReviewedConfig {
            version: 7,
            ..reviewed(None)
        };
        assert!(refused(&detail(None), &other).contains("version 7"));
        assert!(config_operation(&detail(None), "1", &reviewed(None)).is_err());
        for bad in ["", "12a", "../x", "123456789012345678901"] {
            assert!(channel_id(bad).is_err(), "{bad}");
        }
    }

    const MANDATE: &str = r#"{"environment":"production","expires_at_ms":1800000000000,"instruments":["BTCUSDT","XAUTUSDT"],"risk_per_trade_pct":"0.25","daily_loss_pct":"1","weekly_loss_pct":"2.0","max_open_positions":1,"max_trades_per_day":10,"max_leverage":5,"sl_min_distance_pct":"0.2","sl_max_distance_pct":"10","tp_max_distance_pct":"50","max_signal_age_ms":60000,"max_entry_deviation_bps":50,"slippage_bps":30,"stop_slippage_bps":100,"maintenance_margin_pct":"2.5","cooldown_after_losses":3,"cooldown_ms":14400000,"strategy":{"entry_mode":"market_if_inside","tp1_moves_sl_to_entry":true,"tp_allocation_pct":["50","25"],"trim_some":"move_sl_to_entry"}}"#;
    const BEFORE_EXPIRY: u64 = 1_800_000_000_000 - 86_400_000;

    fn mandate() -> CopierMandate {
        serde_json::from_str(MANDATE).unwrap()
    }

    /// A channel whose active template maps these contracts in both accounts.
    fn mapped(contracts: &[String]) -> ChannelDetail {
        let map: Value = contracts.iter().map(|c| (c.clone(), c.as_str())).collect();
        let config = serde_json::json!({ "symbols": { "simulation": map, "production": map } });
        let config = config.to_string();
        ChannelDetail {
            channel: Channel {
                id: "1234567890".into(),
                name: "calls".into(),
                active_version: Some(1),
            },
            versions: vec![Version {
                version: 1,
                config_sha256: sha256_hex(config.as_bytes()),
                config: RawValue::from_string(config).unwrap(),
            }],
        }
    }

    fn state(mandate: Option<CopierMandate>, sha256: &str) -> MandateState {
        MandateState {
            mandate,
            mandate_sha256: Some(sha256.into()),
        }
    }

    fn sign_limits(
        next: CopierMandate,
        state: MandateState,
    ) -> Result<(MandateOperation, String), String> {
        let detail = mapped(&mandate().instruments);
        let seen = state.mandate_sha256.clone().unwrap_or_default();
        mandate_operation(&detail, "1234567890", next, &seen, state, BEFORE_EXPIRY)
    }

    #[test]
    fn limits_are_signed_as_shown_and_the_prompt_names_the_money() {
        let (operation, prompt) = sign_limits(mandate(), state(None, NO_STATE)).unwrap();
        assert_eq!(
            prompt,
            "LIVE, REAL MONEY: sign copy limits for channel \"calls\" (ID 1234567890). Risk 0.25% a trade, loss limit 1% a day and 2.0% a week, 1 open, 10 trades a day, 5x leverage, until 2027-01-15. First signature, check all limits. Contracts: BTCUSDT, XAUTUSDT"
        );
        assert_eq!(
            message_sha256(operation),
            "b295958c52c3486f595b5a63f51d61e42a62a634e074fd38f098a3c6101d4803"
        );
        let mut play = mandate();
        play.environment = CopierEnvironment::Simulation;
        play.instruments = (0..6).map(|n| format!("A{n}USDT")).collect();
        let detail = mapped(&play.instruments);
        let (_, prompt) = mandate_operation(
            &detail,
            "1",
            play,
            NO_STATE,
            state(None, NO_STATE),
            BEFORE_EXPIRY,
        )
        .unwrap();
        assert!(prompt.starts_with("SIMULATION, play money: "), "{prompt}");
        assert!(prompt.ends_with("A3USDT and 2 more"), "{prompt}");
    }

    #[test]
    fn the_prompt_counts_changes_it_does_not_name() {
        let sha = "ab".repeat(32);
        let prompt = |change: fn(&mut CopierMandate)| {
            let mut next = mandate();
            change(&mut next);
            sign_limits(next, state(Some(mandate()), &sha)).unwrap().1
        };
        // What the prompt already names is not counted.
        assert!(prompt(|m| m.max_leverage = 9).contains(". The other limits stay as signed. "));
        assert!(prompt(|m| m.stop_slippage_bps = 1000).contains(". 1 other limit differs"));
        assert!(prompt(|m| {
            m.sl_max_distance_pct = "50".into();
            m.cooldown_ms = 0;
            m.strategy.tp_allocation_pct.clear();
            m.strategy.tp1_moves_sl_to_entry = false;
        })
        .contains(". 4 other limits differ from the signed ones. "));
        // "No limits" and the hash of a signed state do not go together.
        assert!(sign_limits(mandate(), state(None, &sha)).is_err());
        assert!(sign_limits(mandate(), state(Some(mandate()), NO_STATE)).is_err());
    }

    #[test]
    fn limits_only_name_contracts_of_the_active_template() {
        let mut other = mandate();
        other.instruments.push("DOGEUSDT".into());
        assert!(sign_limits(other, state(None, NO_STATE))
            .unwrap_err()
            .contains("active template does not use"));
        let mut inactive = mapped(&mandate().instruments);
        inactive.channel.active_version = None;
        let state = state(None, NO_STATE);
        assert!(
            mandate_operation(&inactive, "1", mandate(), NO_STATE, state, BEFORE_EXPIRY)
                .unwrap_err()
                .contains("No template is approved")
        );
    }

    #[test]
    fn limits_from_an_older_page_or_without_an_end_are_refused() {
        let detail = mapped(&mandate().instruments);
        let refused = |next, state, now| {
            mandate_operation(&detail, "1", next, NO_STATE, state, now).unwrap_err()
        };
        let older = MandateState {
            mandate: None,
            mandate_sha256: None,
        };
        assert_eq!(refused(mandate(), older, BEFORE_EXPIRY), NEWER_CORE);
        let other = state(Some(mandate()), &"ab".repeat(32));
        assert!(refused(mandate(), other, BEFORE_EXPIRY).contains("changed"));
        for now in [1_800_000_000_000, 1_800_000_000_000 - MANDATE_MS - 1, 0] {
            assert!(
                refused(mandate(), state(None, NO_STATE), now).contains("30 days"),
                "{now}"
            );
        }
        let mut none = mandate();
        none.instruments.clear();
        assert!(refused(none, state(None, NO_STATE), BEFORE_EXPIRY).contains("contracts"));
    }

    #[test]
    fn a_resume_lifts_only_the_halt_the_page_showed() {
        let halt = |halted, flatten_pending, sha: Option<&str>| {
            Some(HaltState {
                halted,
                flatten_pending,
                halt_sha256: sha.map(Into::into),
            })
        };
        let resume = |state, environment, seen: &str| {
            let (simulation, production) = match environment {
                CopierEnvironment::Simulation => (state, None),
                CopierEnvironment::Production => (None, state),
            };
            let status = Status {
                simulation,
                production,
            };
            resume_operation(status, environment, seen)
        };
        let simulation = CopierEnvironment::Simulation;
        let live = CopierEnvironment::Production;
        let (operation, prompt) =
            resume(halt(true, false, Some(NO_STATE)), simulation, NO_STATE).unwrap();
        assert!(prompt.starts_with("SIMULATION, play money: resume"));
        assert_eq!(
            message_sha256(operation),
            "569ad9189e5dd00c37a8dcb47263cd38f7fb65f1fd27292657759c63abf42214"
        );
        let (_, prompt) = resume(halt(true, false, Some(NO_STATE)), live, NO_STATE).unwrap();
        assert!(prompt.starts_with("LIVE, REAL MONEY: resume"));

        let refused = |state, seen: &str| resume(state, live, seen).unwrap_err();
        assert!(refused(None, NO_STATE).contains("cannot reach the broker"));
        assert_eq!(refused(halt(true, false, None), NO_STATE), NEWER_CORE);
        assert!(refused(halt(false, false, Some(NO_STATE)), NO_STATE).contains("not halted"));
        assert!(refused(halt(true, true, Some(NO_STATE)), NO_STATE).contains("still closing"));
        assert!(refused(halt(true, false, Some(NO_STATE)), "").contains("halt changed"));
    }

    #[test]
    fn an_approval_that_waits_for_a_stop_says_so() {
        // From Core's routes/copier.rs, PersonalJarvis #416.
        assert!(stop_pending(
            &serde_json::json!({"error": "the last stop is not finished: the broker has not confirmed that every entry order of this channel is gone. Try again when the status no longer lists the stop"})
        ));
        for other in [
            serde_json::json!({"error": "the approval expired"}),
            Value::Null,
        ] {
            assert!(!stop_pending(&other), "{other}");
        }
    }

    #[test]
    fn a_refused_7_day_limit_above_50_mentions_an_older_core() {
        let said = |status, weekly| mandate_refusal(outcome(status, false).unwrap_err(), weekly);
        for (status, weekly, older) in [
            (400, "50.5", true),
            (422, "100", true),
            (400, "50", false),
            (409, "100", false),
            (500, "100", false),
        ] {
            assert_eq!(
                said(status, weekly) == WEEKLY_OVER_50,
                older,
                "{status} {weekly}"
            );
        }
    }

    #[test]
    fn only_a_confirmation_counts_and_unknown_is_said() {
        assert!(outcome(200, true).is_ok());
        for (status, text) in [
            (200, "unknown"),
            (403, "Nothing changed"),
            (404, "Nothing changed"),
            (409, "Nothing was approved"),
            (422, "Nothing changed"),
            (500, "unknown"),
            (503, "unknown"),
        ] {
            let confirmed = status != 200;
            assert!(
                outcome(status, confirmed).unwrap_err().contains(text),
                "{status}"
            );
        }
    }
}
