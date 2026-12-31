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

/// `GET /mandates/{strategy}/{environment}`: the hash beside the signed limits.
#[derive(Deserialize)]
struct MandateState {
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
    let live = stored["symbols"]["production"]
        .as_object()
        .is_none_or(|contracts| !contracts.is_empty());
    let money = if live {
        "REAL MONEY where live is signed"
    } else {
        "Play money only"
    };
    let prompt = format!(
        "{money}: approve copy trading template version {} for channel \"{}\" (ID {channel}), hash {}…",
        reviewed.version,
        display_name(&detail.channel.name, NAME_CHARS),
        &sha256[..8],
    );
    Ok((operation, prompt))
}

/// Sign the limits the page shows for one account. `seen` is the state hash
/// the page read with the limits it compared them to; `current` is Core's now.
fn mandate_operation(
    name: &str,
    channel: &str,
    mandate: CopierMandate,
    seen: &str,
    current: Option<String>,
    now_ms: u64,
) -> Result<(MandateOperation, String), String> {
    let current = current.ok_or(NEWER_CORE)?;
    if current != seen {
        return Err(
            "The signed limits changed after you opened this page. Refresh and check them again."
                .into(),
        );
    }
    if mandate.instruments.is_empty() || mandate.instruments.len() > 50 {
        return Err("The limits must name 1 to 50 contracts.".into());
    }
    if mandate.expires_at_ms <= now_ms || mandate.expires_at_ms > now_ms + MANDATE_MS {
        return Err("The limits must end within 30 days.".into());
    }
    let until = i64::try_from(mandate.expires_at_ms / 1000)
        .ok()
        .and_then(|at| time::OffsetDateTime::from_unix_timestamp(at).ok())
        .ok_or("invalid expiry")?
        .date();
    let more = mandate.instruments.len().saturating_sub(4);
    let mut contracts = mandate.instruments[..mandate.instruments.len() - more].join(", ");
    if more > 0 {
        contracts.push_str(&format!(" and {more} more"));
    }
    let prompt = format!(
        "{}: sign copy limits for channel \"{}\" (ID {channel}). Risk {}% a trade, loss limit {}% a day and {}% a week, {} open, {} trades a day, {}x leverage, {contracts}, until {until}",
        account(mandate.environment),
        display_name(name, NAME_CHARS),
        mandate.risk_per_trade_pct,
        mandate.daily_loss_pct,
        mandate.weekly_loss_pct,
        mandate.max_open_positions,
        mandate.max_trades_per_day,
        mandate.max_leverage,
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
        400 | 422 => "Core refused it as not valid. Nothing changed.",
        401 | 403 => {
            "Core refused the signature, or this device may not approve. Nothing changed."
        }
        404 | 405 | 501 => "This Home Node cannot accept this signature. Nothing changed.",
        409 => {
            "Something changed after you opened this page, or the approval expired. Nothing was approved; refresh and review it again."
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
    let name = channel_detail(&session, id).await?.channel.name;
    let now_ms =
        u64::try_from(time::OffsetDateTime::now_utc().unix_timestamp()).unwrap_or(0) * 1000;
    let expires_at_ms = mandate.expires_at_ms;
    let operation = mandate_operation(
        &name,
        id,
        mandate,
        &seen_sha256,
        state.mandate_sha256,
        now_ms,
    )?;
    let strategy = operation.0.strategy_id.clone();
    sign(session, operation, format!("{BASE}/mandates"), |answer| {
        answer["id"] == strategy.as_str()
            && answer["environment"] == environment
            && answer["enabled"] == true
            && answer["expires_at_ms"] == expires_at_ms
    })
    .await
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
    const STORED: &str =
        r#"{"template": {"version":1,"b":2,"a":[1]},"symbols":{"simulation":{},"production":{}}}"#;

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
                "template": { "a": [1], "b": 2, "version": 1 },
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
                "Play money only: approve copy trading template version 2 for channel \"calls x\" (ID {CHANNEL}), hash {}…",
                &operation.config_sha256[..8]
            )
        );
        let live =
            r#"{"template":{},"symbols":{"simulation":{},"production":{"BTCUSD":"BTCUSDT"}}}"#;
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
                c["template"].as_object_mut().unwrap().remove("a");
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

    #[test]
    fn limits_are_signed_as_shown_and_the_prompt_names_the_money() {
        let current = || Some(NO_STATE.to_string());
        let sign = |id: &str, mandate| {
            mandate_operation("calls", id, mandate, NO_STATE, current(), BEFORE_EXPIRY)
        };
        let (operation, prompt) = sign("1234567890", mandate()).unwrap();
        assert_eq!(
            prompt,
            "LIVE, REAL MONEY: sign copy limits for channel \"calls\" (ID 1234567890). Risk 0.25% a trade, loss limit 1% a day and 2.0% a week, 1 open, 10 trades a day, 5x leverage, BTCUSDT, XAUTUSDT, until 2027-01-15"
        );
        assert_eq!(
            message_sha256(operation),
            "b295958c52c3486f595b5a63f51d61e42a62a634e074fd38f098a3c6101d4803"
        );

        let mut play = mandate();
        play.environment = CopierEnvironment::Simulation;
        play.instruments = (0..6).map(|n| format!("A{n}USDT")).collect();
        let (_, prompt) = sign("1", play).unwrap();
        assert!(prompt.starts_with("SIMULATION, play money: "), "{prompt}");
        assert!(prompt.contains("A3USDT and 2 more, until"), "{prompt}");
    }

    #[test]
    fn limits_from_an_older_page_or_without_an_end_are_refused() {
        let refused = |mandate, current: Option<&str>, now| {
            mandate_operation("x", "1", mandate, NO_STATE, current.map(Into::into), now)
                .unwrap_err()
        };
        assert_eq!(refused(mandate(), None, BEFORE_EXPIRY), NEWER_CORE);
        let other = "ab".repeat(32);
        assert!(refused(mandate(), Some(&other), BEFORE_EXPIRY).contains("changed"));
        for now in [1_800_000_000_000, 1_800_000_000_000 - MANDATE_MS - 1, 0] {
            assert!(
                refused(mandate(), Some(NO_STATE), now).contains("30 days"),
                "{now}"
            );
        }
        let mut none = mandate();
        none.instruments.clear();
        assert!(refused(none, Some(NO_STATE), BEFORE_EXPIRY).contains("contracts"));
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
