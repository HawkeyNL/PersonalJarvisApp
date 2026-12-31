//! Fixed-path model administration. OS authentication, keys, signatures and
//! bearer HTTP remain native; JavaScript supplies only the requested toggle,
//! the typed routing document or the budget amounts, never bytes to sign.
use super::*;
use jarvis_client_core::model_control::{
    ModelRoutingApproval, ModelToggleApproval, MonthlyBudget, MonthlyBudgetApproval, PaidApi,
    ResearchWebSearch, RoutingDocument,
};

#[derive(Deserialize)]
struct Snapshot {
    mutation: String,
    policy_sha256: Option<String>,
    // Absent on a Core without signed routing.
    routing_mutation: Option<String>,
    routing_sha256: Option<String>,
    // Kept untyped so a newer routing shape never breaks model toggles.
    routing: Option<serde_json::Value>,
    routing_unavailable_reason: Option<String>,
    // Absent on a Core without the signed monthly budget.
    budget_mutation: Option<String>,
    budget_sha256: Option<String>,
    user_id: uuid::Uuid,
    device_id: uuid::Uuid,
    server_time: i64,
    models: Vec<Entry>,
}

#[derive(Deserialize)]
struct Entry {
    provider: String,
    model: String,
    enabled: bool,
}

fn validate_snapshot(
    snapshot: &Snapshot,
    provider: &str,
    model: &str,
    hash: &str,
    device: &str,
    now: i64,
) -> Result<(), String> {
    if snapshot.mutation != "device-signed-model-toggle-v1"
        || snapshot.policy_sha256.as_deref() != Some(hash)
        || snapshot.device_id.to_string() != device
        || now.abs_diff(snapshot.server_time) > 30
        || !snapshot
            .models
            .iter()
            .any(|entry| entry.provider == provider && entry.model == model)
    {
        return Err("Model policy, device or clock changed; refresh and try again.".into());
    }
    Ok(())
}

/// Providers a routed chain may name (Core `jarvis_llm::ROUTING_PROVIDERS`).
const ROUTING_PROVIDERS: [&str; 11] = [
    "anthropic-api",
    "openai-api",
    "deepseek-api",
    "xai-api",
    "zai-api",
    "ollama",
    "ollama-cloud",
    "openrouter-api",
    "huggingface",
    "claude-cli",
    "codex-cli",
];

fn is_subscription(provider: &str) -> bool {
    matches!(provider, "claude-cli" | "codex-cli")
}

/// Same rules as Core's `ModelRouting::validate` plus the broker's
/// "every pair is discovered" check, so a bad document fails before OS auth.
fn validate_routing(routing: &RoutingDocument, models: &[Entry]) -> Result<(), &'static str> {
    if routing.version != 1 {
        return Err("Unsupported routing version");
    }
    let tiers = &routing.tiers;
    for route in [&tiers.cheap, &tiers.default, &tiers.hard]
        .into_iter()
        .flatten()
    {
        if route.chain.is_empty() || route.chain.len() > 9 {
            return Err("Each routed tier needs 1 to 9 models");
        }
        let mut seen = std::collections::BTreeSet::new();
        let mut after_subscription = false;
        for entry in &route.chain {
            if !ROUTING_PROVIDERS.contains(&entry.provider.as_str()) {
                return Err("Routing names an unknown provider");
            }
            if entry.model.is_empty()
                || entry.model.chars().count() > 256
                || entry.model.chars().any(char::is_control)
            {
                return Err("Routing names an invalid model");
            }
            if !seen.insert((entry.provider.as_str(), entry.model.as_str())) {
                return Err("A tier lists the same model twice");
            }
            let metered = !matches!(
                entry.provider.as_str(),
                "ollama" | "claude-cli" | "codex-cli"
            );
            if after_subscription && metered && !route.metered_after_subscription {
                return Err("A paid API after a subscription needs explicit approval");
            }
            if !models
                .iter()
                .any(|known| known.provider == entry.provider && known.model == entry.model)
            {
                return Err("Routing names a model the Home Node has not discovered");
            }
            after_subscription |= is_subscription(&entry.provider);
        }
    }
    Ok(())
}

fn validate_routing_snapshot(
    snapshot: &Snapshot,
    hash: &str,
    device: &str,
    now: i64,
) -> Result<(), String> {
    if snapshot.routing_mutation.as_deref() != Some("device-signed-model-route-v1")
        || snapshot.routing_sha256.as_deref() != Some(hash)
        || snapshot.device_id.to_string() != device
        || now.abs_diff(snapshot.server_time) > 30
    {
        return Err("Model routing, device or clock changed; refresh and try again.".into());
    }
    Ok(())
}

fn validate_budget_snapshot(
    snapshot: &Snapshot,
    hash: &str,
    device: &str,
    now: i64,
) -> Result<(), String> {
    if snapshot.budget_mutation.as_deref() != Some("device-signed-budget-v1")
        || snapshot.budget_sha256.as_deref() != Some(hash)
        || snapshot.device_id.to_string() != device
        || now.abs_diff(snapshot.server_time) > 30
    {
        return Err("Monthly budget, device or clock changed; refresh and try again.".into());
    }
    Ok(())
}

fn cents(value: u64) -> String {
    format!("€{}.{:02}", value / 100, value % 100)
}

/// Built natively from the signed amounts, never from webview text.
fn budget_prompt(budget: &MonthlyBudget) -> String {
    format!(
        "Jarvis: set monthly budget to {} (soft {})",
        cents(budget.monthly_hard_cents),
        cents(budget.monthly_soft_cents)
    )
}

/// Ways a routing change lets Jarvis spend more than the routing it replaces.
#[derive(Debug, Default, PartialEq, Eq)]
struct Relaxation {
    paid_api: bool,
    paid_fallback: bool,
    paid_models: bool,
    /// The loosened web search setting, named in the prompt.
    research_web_search: Option<ResearchWebSearch>,
}

impl Relaxation {
    fn prompt(&self) -> String {
        let mut prompt = String::from("Jarvis: replace model routing");
        for (relaxed, text) in [
            (self.paid_api, "; allow paid APIs"),
            (
                self.paid_fallback,
                "; allow paid fallback after subscription",
            ),
            (self.paid_models, "; add paid API models"),
        ] {
            if relaxed {
                prompt.push_str(text);
            }
        }
        match self.research_web_search {
            Some(ResearchWebSearch::On) => prompt.push_str("; allow research web search"),
            Some(ResearchWebSearch::Auto) => prompt.push_str("; allow automatic web search"),
            Some(ResearchWebSearch::Off) | None => {}
        }
        prompt
    }
}

/// The routing Core currently runs. `None` when it cannot be known or Core
/// failed closed (paid APIs off): every paid permission then counts as new.
fn current_routing(snapshot: &Snapshot) -> Option<RoutingDocument> {
    if snapshot.routing_unavailable_reason.is_some() {
        return None;
    }
    match &snapshot.routing {
        // No routing file: built-in order with paid APIs allowed.
        None | Some(serde_json::Value::Null) => serde_json::from_str(r#"{"version":1}"#).ok(),
        Some(value) => serde_json::from_value(value.clone()).ok(),
    }
}

fn relaxation(current: Option<&RoutingDocument>, next: &RoutingDocument) -> Relaxation {
    // Web search sends questions to a provider tool, whatever the paid API
    // setting, so any loosening (off -> on, off -> auto, on -> auto; the enum
    // is ordered strictest first) is always named in the prompt.
    let current_search = current.map_or(ResearchWebSearch::Off, |current| {
        current.research_web_search
    });
    let research_web_search = Some(next.research_web_search).filter(|&next| next > current_search);
    if next.paid_api == PaidApi::Off {
        // No metered backend can run at all.
        return Relaxation {
            research_web_search,
            ..Relaxation::default()
        };
    }
    let mut result = Relaxation {
        paid_api: current.is_none_or(|current| current.paid_api == PaidApi::Off),
        research_web_search,
        ..Relaxation::default()
    };
    let tier = |routing: &RoutingDocument, index: usize| {
        let tiers = &routing.tiers;
        [&tiers.cheap, &tiers.default, &tiers.hard][index].clone()
    };
    for index in 0..3 {
        let Some(next) = tier(next, index) else {
            // Resetting a customised tier to the built-in order may put paid
            // APIs back after the subscriptions, so it always needs a prompt.
            if current.and_then(|current| tier(current, index)).is_some() {
                result.paid_fallback = true;
                result.paid_models = true;
            }
            continue;
        };
        // A built-in (absent) tier counts as no paid fallback and no pinned
        // paid models, so opting in is always treated as new.
        let before = current.and_then(|current| tier(current, index));
        if next.metered_after_subscription
            && !before
                .as_ref()
                .is_some_and(|before| before.metered_after_subscription)
        {
            result.paid_fallback = true;
        }
        if next.chain.iter().any(|entry| {
            !matches!(
                entry.provider.as_str(),
                "ollama" | "claude-cli" | "codex-cli"
            ) && !before
                .as_ref()
                .is_some_and(|before| before.chain.contains(entry))
        }) {
            result.paid_models = true;
        }
    }
    result
}

/// Approval lifetime: covers the OS prompt (up to 120 s) and the post, within
/// Core's 300 s maximum.
const ROUTING_APPROVAL_SECONDS: i64 = 240;
/// Broker frame limit; the broker counts the trailing newline.
const BROKER_FRAME_BYTES: usize = 16 * 1024;

const USE_PHONE: &str = "Change models from your phone or the Home Node";

/// Login binding captured before any network call; revalidated before signing
/// and before posting.
pub(super) struct Session {
    pub(super) app: AppHandle,
    pub(super) origin: String,
    pub(super) device: String,
    pub(super) token: String,
    pub(super) epoch: u64,
    pub(super) client: reqwest::Client,
}

impl Session {
    pub(super) fn load(app: AppHandle) -> Result<Self, String> {
        let (auth, epoch) = {
            let guard = auth_storage()?;
            (load_secure_auth_unlocked(&app)?, *guard)
        };
        Ok(Self {
            origin: auth
                .metadata
                .home_node_origin
                .ok_or("Home Node not configured")?,
            device: auth.metadata.device_id.ok_or("Device not paired")?,
            token: auth.token.ok_or("Not signed in")?,
            epoch,
            client: native_http_client()?,
            app,
        })
    }

    async fn snapshot(&self) -> Result<Snapshot, String> {
        let response = self
            .client
            .get(api_url(Some(&self.origin), "/v1/system/models")?)
            .bearer_auth(&self.token)
            .send()
            .await
            .map_err(|_| "Model policy unreachable")?;
        if !response.status().is_success() {
            return Err("Model policy request refused".into());
        }
        let bytes = native_response::bounded(response, 8 * 1024 * 1024)
            .await
            .map_err(|_| "Invalid model policy")?;
        serde_json::from_slice(&bytes).map_err(|_| "Invalid model policy".into())
    }

    /// Require a fresh biometric prompt, revalidate the login binding, sign
    /// the fixed approval and post it to the fixed privileged route.
    async fn approve<F>(
        self,
        prompt: String,
        message: Vec<u8>,
        expires_at: i64,
        signed_request: F,
        refused: fn(u16) -> &'static str,
    ) -> Result<(), String>
    where
        F: FnOnce(&str) -> Result<serde_json::Value, &'static str> + Send + 'static,
    {
        let Session {
            app,
            origin,
            device,
            token,
            epoch,
            client,
        } = self;
        let signing_app = app.clone();
        let signing_origin = origin.clone();
        let body =
            tauri::async_runtime::spawn_blocking(move || -> Result<serde_json::Value, String> {
                let _prompt = model_authorization::prompt();
                model_authorization::touch_id(cfg!(target_os = "macos"), USE_PHONE, || {
                    authenticate_owner(&prompt, false)
                })?;
                let guard = auth_storage()?;
                let current = load_metadata(&signing_app)?;
                validate_login_binding(
                    *guard,
                    epoch,
                    current.home_node_origin.as_deref(),
                    &signing_origin,
                )?;
                if current.device_id.as_deref() != Some(device.as_str())
                    || time::OffsetDateTime::now_utc().unix_timestamp() >= expires_at
                {
                    return Err("Approval expired or device changed".into());
                }
                let signature = hex::encode(
                    signing_key_unlocked(&signing_app, false)?
                        .sign(&message)
                        .to_bytes(),
                );
                signed_request(&signature).map_err(str::to_string)
            })
            .await
            .map_err(|_| "OS authentication failed")??;
        {
            let guard = auth_storage()?;
            let current = load_metadata(&app)?;
            validate_login_binding(*guard, epoch, current.home_node_origin.as_deref(), &origin)?;
        }
        // Use the captured origin and token. Changing Home Node cannot forward an
        // old credential/signature to a newly selected host.
        let response = client
            .post(api_url(Some(&origin), "/v1/system/config/privileged")?)
            .bearer_auth(token)
            .json(&body)
            .send()
            .await
            .map_err(|_| "Outcome unknown; refresh the model status")?;
        if !response.status().is_success() {
            return Err(refused(response.status().as_u16()).into());
        }
        let bytes = native_response::bounded(response, 4096)
            .await
            .map_err(|_| "Activation not confirmed")?;
        let result: serde_json::Value =
            serde_json::from_slice(&bytes).map_err(|_| "Activation not confirmed")?;
        if result.get("status").and_then(|v| v.as_str()) != Some("active") {
            return Err("Activation not confirmed".into());
        }
        Ok(())
    }
}

pub(super) fn fresh_ids() -> (uuid::Uuid, String) {
    let mut nonce = [0; 32];
    let mut request_id = [0; 16];
    UnwrapErr(SysRng).fill_bytes(&mut nonce);
    UnwrapErr(SysRng).fill_bytes(&mut request_id);
    (
        uuid::Builder::from_random_bytes(request_id).into_uuid(),
        hex::encode(nonce),
    )
}

#[tauri::command]
pub(super) async fn set_model_enabled(
    app: AppHandle,
    provider: String,
    model: String,
    enabled: bool,
    policy_sha256: String,
) -> Result<(), String> {
    let session = Session::load(app)?;
    let snapshot = session.snapshot().await?;
    let now = time::OffsetDateTime::now_utc().unix_timestamp();
    validate_snapshot(
        &snapshot,
        &provider,
        &model,
        &policy_sha256,
        &session.device,
        now,
    )?;
    if snapshot
        .models
        .iter()
        .any(|entry| entry.provider == provider && entry.model == model && entry.enabled == enabled)
    {
        return Err("Model status already changed; refresh the list".into());
    }
    let (request_id, nonce_hex) = fresh_ids();
    let approval = ModelToggleApproval {
        request_id,
        nonce_hex,
        user_id: snapshot.user_id,
        device_id: snapshot.device_id,
        issued_at: now,
        expires_at: now + 120,
        provider,
        model,
        enabled,
        expected_policy_sha256: policy_sha256,
    };
    let message = approval.message().map_err(str::to_string)?;
    let prompt = format!(
        "Jarvis: {} {}/{}",
        if approval.enabled {
            "enable"
        } else {
            "disable"
        },
        approval.provider,
        approval.model,
    );
    session
        .approve(
            prompt,
            message,
            approval.expires_at,
            move |signature| approval.signed_request(signature),
            |_| "Model change refused or not activated; refresh the list",
        )
        .await
}

/// Replace the owner routing document. The webview supplies the typed document
/// and the `routing_sha256` it was edited against; the signed bytes are built
/// here from Core's canonical payload.
#[tauri::command]
pub(super) async fn set_model_routing(
    app: AppHandle,
    routing: RoutingDocument,
    routing_sha256: String,
) -> Result<(), String> {
    let session = Session::load(app)?;
    let snapshot = session.snapshot().await?;
    let now = time::OffsetDateTime::now_utc().unix_timestamp();
    validate_routing_snapshot(&snapshot, &routing_sha256, &session.device, now)?;
    validate_routing(&routing, &snapshot.models)?;
    let relaxed = relaxation(current_routing(&snapshot).as_ref(), &routing);
    let (request_id, nonce_hex) = fresh_ids();
    let approval = ModelRoutingApproval {
        request_id,
        nonce_hex,
        user_id: snapshot.user_id,
        device_id: snapshot.device_id,
        issued_at: now,
        expires_at: now + ROUTING_APPROVAL_SECONDS,
        routing,
        expected_routing_sha256: routing_sha256,
    };
    let message = approval.message().map_err(str::to_string)?;
    // The broker reads one 16 KiB frame; refuse before prompting.
    let sized = approval
        .signed_request(&"00".repeat(64))
        .map_err(str::to_string)?;
    if serde_json::to_vec(&serde_json::json!({ "request": sized }))
        .map_err(|_| "Invalid routing")?
        .len()
        >= BROKER_FRAME_BYTES
    {
        return Err("Routing is too large to send".into());
    }
    session
        .approve(
            relaxed.prompt(),
            message,
            approval.expires_at,
            move |signature| approval.signed_request(signature),
            routing_refused,
        )
        .await
}

fn routing_refused(status: u16) -> &'static str {
    // A 503 can mean the broker is down or that Core failed closed; the
    // refreshed `routing_unavailable_reason` tells which.
    match status {
        409 => "Routing changed or names an undiscovered model; refresh and try again",
        503 => "Routing not applied or not verified; refresh to see the current state",
        _ => "Routing change refused; refresh and try again",
    }
}

/// Replace the monthly hard and soft budget (EUR cents). The webview supplies
/// the typed amounts and the `budget_sha256` it was edited against.
#[tauri::command]
pub(super) async fn set_monthly_budget(
    app: AppHandle,
    hard_cents: u64,
    soft_cents: u64,
    budget_sha256: String,
) -> Result<(), String> {
    let budget = MonthlyBudget {
        monthly_hard_cents: hard_cents,
        monthly_soft_cents: soft_cents,
    };
    budget.validate().map_err(|_| {
        "Soft budget must not exceed the hard budget, and the hard budget is at most €500"
    })?;
    let session = Session::load(app)?;
    let snapshot = session.snapshot().await?;
    let now = time::OffsetDateTime::now_utc().unix_timestamp();
    validate_budget_snapshot(&snapshot, &budget_sha256, &session.device, now)?;
    let (request_id, nonce_hex) = fresh_ids();
    let approval = MonthlyBudgetApproval {
        request_id,
        nonce_hex,
        user_id: snapshot.user_id,
        device_id: snapshot.device_id,
        issued_at: now,
        // Same lifetime as routing: it must outlive the OS prompt.
        expires_at: now + ROUTING_APPROVAL_SECONDS,
        budget,
        expected_budget_sha256: budget_sha256,
    };
    let message = approval.message().map_err(str::to_string)?;
    session
        .approve(
            budget_prompt(&budget),
            message,
            approval.expires_at,
            move |signature| approval.signed_request(signature),
            budget_refused,
        )
        .await
}

fn budget_refused(status: u16) -> &'static str {
    // A refused lowering may still be live (Core keeps the lower of the live
    // and signed values), so a 403 is "not confirmed", never "unchanged".
    match status {
        409 => "Budget changed; refresh and try again",
        503 => "Budget not applied or not verified; refresh to see the current state",
        _ => "Budget change not confirmed; refresh to see the current budget",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn stale_policy_wrong_device_and_clock_fail_before_os_auth() {
        let device = uuid::Uuid::from_bytes([1; 16]);
        let snapshot = Snapshot {
            mutation: "device-signed-model-toggle-v1".into(),
            policy_sha256: Some("ab".repeat(32)),
            routing_mutation: None,
            routing_sha256: None,
            routing: None,
            routing_unavailable_reason: None,
            budget_mutation: None,
            budget_sha256: None,
            user_id: device,
            device_id: device,
            server_time: 100,
            models: vec![Entry {
                provider: "ollama-cloud".into(),
                model: "fixture".into(),
                enabled: false,
            }],
        };
        assert!(validate_snapshot(
            &snapshot,
            "ollama-cloud",
            "fixture",
            &"ab".repeat(32),
            &device.to_string(),
            100
        )
        .is_ok());
        for (hash, device, now) in [
            ("cd".repeat(32), device.to_string(), 100),
            ("ab".repeat(32), "other".into(), 100),
            ("ab".repeat(32), device.to_string(), 131),
        ] {
            assert!(
                validate_snapshot(&snapshot, "ollama-cloud", "fixture", &hash, &device, now)
                    .is_err()
            );
        }
    }

    fn entry(provider: &str, model: &str) -> Entry {
        Entry {
            provider: provider.into(),
            model: model.into(),
            enabled: false,
        }
    }

    // Core's fixed vector (crates/client-core/src/model_control.rs).
    const ROUTING_CANONICAL_PAYLOAD: &str = r#"{"action":"model_routing_set","routing":{"version":1,"paid_api":"off","tiers":{"cheap":{"chain":[{"provider":"huggingface","model":"org/modèl"},{"provider":"claude-cli","model":"claude-haiku-4-5"}],"metered_after_subscription":false},"hard":{"chain":[{"provider":"claude-cli","model":"claude-opus-5"},{"provider":"anthropic-api","model":"claude-opus-5"}],"metered_after_subscription":true}}},"expected_routing_sha256":"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"}"#;
    const ROUTING_CANONICAL_PAYLOAD_SHA256: &str =
        "a9c73476991bb884fbaf43378882c25f4403a8ce3daa44d1012221ce15e30a59";

    fn vector_routing() -> RoutingDocument {
        // Shaped like the webview's invoke argument: other key order, no
        // `metered_after_subscription` on one tier.
        serde_json::from_value(serde_json::json!({
            "tiers": {
                "hard": {"metered_after_subscription": true, "chain": [
                    {"model": "claude-opus-5", "provider": "claude-cli"},
                    {"provider": "anthropic-api", "model": "claude-opus-5"}]},
                "cheap": {"chain": [
                    {"provider": "huggingface", "model": "org/modèl"},
                    {"provider": "claude-cli", "model": "claude-haiku-4-5"}]}},
            "paid_api": "off",
            "version": 1
        }))
        .unwrap()
    }

    #[test]
    fn routing_canonical_bytes_match_core_fixed_vector() {
        let approval = ModelRoutingApproval {
            request_id: uuid::Uuid::from_bytes([1; 16]),
            nonce_hex: "02".repeat(32),
            user_id: uuid::Uuid::from_bytes([3; 16]),
            device_id: uuid::Uuid::from_bytes([4; 16]),
            issued_at: 1,
            expires_at: 121,
            routing: vector_routing(),
            expected_routing_sha256:
                "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855".into(),
        };
        assert_eq!(
            String::from_utf8(approval.canonical_payload().unwrap()).unwrap(),
            ROUTING_CANONICAL_PAYLOAD
        );
        let message = approval.message().unwrap();
        let action = b"model.routing_set";
        assert!(message.starts_with(b"jarvis-privileged-config-v1\0"));
        assert_eq!(&message[30..30 + action.len()], action);
        assert_eq!(
            hex::encode(&message[30 + action.len()..30 + action.len() + 32]),
            ROUTING_CANONICAL_PAYLOAD_SHA256
        );
        let body = approval.signed_request(&"00".repeat(64)).unwrap();
        assert_eq!(body["operation"]["action"], "model_routing_set");
    }

    #[test]
    fn routing_validation_mirrors_core_rules() {
        let models = vec![
            entry("huggingface", "org/modèl"),
            entry("claude-cli", "claude-haiku-4-5"),
            entry("claude-cli", "claude-opus-5"),
            entry("anthropic-api", "claude-opus-5"),
            entry("ollama", "llama3.2"),
            entry("codex-cli", "gpt-6-luna"),
            entry("openai-api", "gpt-6-luna"),
        ];
        assert_eq!(validate_routing(&vector_routing(), &models), Ok(()));
        let empty: RoutingDocument = serde_json::from_str(r#"{"version":1}"#).unwrap();
        assert_eq!(validate_routing(&empty, &[]), Ok(()));
        let tier = |chain: &[(&str, &str)], metered: bool| -> RoutingDocument {
            let chain: Vec<_> = chain
                .iter()
                .map(|(provider, model)| serde_json::json!({"provider": provider, "model": model}))
                .collect();
            serde_json::from_value(serde_json::json!({"version": 1, "tiers": {"default": {
                "chain": chain, "metered_after_subscription": metered}}}))
            .unwrap()
        };
        let ok = [
            tier(
                &[
                    ("claude-cli", "claude-opus-5"),
                    ("anthropic-api", "claude-opus-5"),
                ],
                true,
            ),
            tier(
                &[
                    ("anthropic-api", "claude-opus-5"),
                    ("claude-cli", "claude-opus-5"),
                ],
                false,
            ),
            tier(
                &[("claude-cli", "claude-opus-5"), ("ollama", "llama3.2")],
                false,
            ),
        ];
        for routing in ok {
            assert_eq!(validate_routing(&routing, &models), Ok(()));
        }
        let many: Vec<String> = (0..10).map(|i| format!("m{i}")).collect();
        let many_models: Vec<Entry> = many.iter().map(|m| entry("ollama", m)).collect();
        let ten: Vec<(&str, &str)> = many.iter().map(|m| ("ollama", m.as_str())).collect();
        assert!(validate_routing(&tier(&ten[..9], false), &many_models).is_ok());
        let openrouter = [entry("openrouter-api", "vendor/model")];
        assert_eq!(
            validate_routing(
                &tier(&[("openrouter-api", "vendor/model")], false),
                &openrouter
            ),
            Ok(())
        );
        assert!(validate_routing(&tier(&ten, false), &many_models).is_err());
        let long = "m".repeat(257);
        let bad = [
            tier(&[], false),
            tier(&[("jev", "a")], false),
            tier(&[("Claude-CLI", "claude-opus-5")], false),
            tier(&[("ollama", "")], false),
            tier(&[("ollama", &long)], false),
            tier(&[("ollama", "a\nb")], false),
            tier(&[("ollama", "llama3.2"), ("ollama", "llama3.2")], false),
            tier(
                &[
                    ("claude-cli", "claude-opus-5"),
                    ("anthropic-api", "claude-opus-5"),
                ],
                false,
            ),
            tier(
                &[("codex-cli", "gpt-6-luna"), ("openai-api", "gpt-6-luna")],
                false,
            ),
            tier(
                &[
                    ("claude-cli", "claude-opus-5"),
                    ("ollama", "llama3.2"),
                    ("huggingface", "org/modèl"),
                ],
                false,
            ),
            tier(&[("ollama", "not-discovered")], false),
        ];
        for routing in bad {
            assert!(validate_routing(&routing, &models).is_err(), "{routing:?}");
        }
        let mut wrong_version = empty;
        wrong_version.version = 2;
        assert!(validate_routing(&wrong_version, &models).is_err());
        assert!(serde_json::from_str::<RoutingDocument>(r#"{"version":1,"x":1}"#).is_err());
    }

    #[test]
    fn routing_requires_signed_route_support_and_fresh_hash() {
        let device = uuid::Uuid::from_bytes([1; 16]);
        let mut snapshot = Snapshot {
            mutation: "unavailable".into(),
            policy_sha256: None,
            routing_mutation: Some("device-signed-model-route-v1".into()),
            routing_sha256: Some("ab".repeat(32)),
            routing: None,
            routing_unavailable_reason: None,
            budget_mutation: None,
            budget_sha256: None,
            user_id: device,
            device_id: device,
            server_time: 100,
            models: vec![],
        };
        let hash = "ab".repeat(32);
        let id = device.to_string();
        assert!(validate_routing_snapshot(&snapshot, &hash, &id, 100).is_ok());
        assert!(validate_routing_snapshot(&snapshot, &"cd".repeat(32), &id, 100).is_err());
        assert!(validate_routing_snapshot(&snapshot, &hash, "other", 100).is_err());
        assert!(validate_routing_snapshot(&snapshot, &hash, &id, 131).is_err());
        snapshot.routing_mutation = Some("unavailable".into());
        assert!(validate_routing_snapshot(&snapshot, &hash, &id, 100).is_err());
        snapshot.routing_mutation = None;
        assert!(validate_routing_snapshot(&snapshot, &hash, &id, 100).is_err());
    }

    fn doc(json: serde_json::Value) -> RoutingDocument {
        serde_json::from_value(json).unwrap()
    }

    #[test]
    fn cost_relaxing_routing_is_named_in_the_prompt() {
        let sub = serde_json::json!({"provider": "claude-cli", "model": "claude-opus-5"});
        let paid = serde_json::json!({"provider": "anthropic-api", "model": "claude-opus-5"});
        let local = serde_json::json!({"provider": "ollama", "model": "llama3.2"});
        let routed = |paid_api: &str, chain: serde_json::Value, fallback: bool| {
            doc(
                serde_json::json!({"version": 1, "paid_api": paid_api, "tiers": {"hard": {
                "chain": chain, "metered_after_subscription": fallback}}}),
            )
        };
        let off = doc(serde_json::json!({"version": 1, "paid_api": "off"}));
        let allowed = doc(serde_json::json!({"version": 1}));
        let with_paid = routed("allowed", serde_json::json!([sub, paid]), true);
        let relaxed = |paid_api, paid_fallback, paid_models| Relaxation {
            paid_api,
            paid_fallback,
            paid_models,
            research_web_search: None,
        };

        // Relaxing: paid API back on (also from an unknown or failed-closed state).
        assert_eq!(
            relaxation(Some(&off), &allowed),
            relaxed(true, false, false)
        );
        assert_eq!(relaxation(None, &allowed), relaxed(true, false, false));
        // Relaxing: paid fallback switched on, paid model added.
        let no_fallback = routed("allowed", serde_json::json!([paid, sub]), false);
        assert_eq!(
            relaxation(Some(&no_fallback), &with_paid),
            relaxed(false, true, false)
        );
        let only_sub = routed("allowed", serde_json::json!([sub]), false);
        assert_eq!(
            relaxation(
                Some(&only_sub),
                &routed("allowed", serde_json::json!([sub, local, paid]), true)
            ),
            relaxed(false, true, true)
        );
        assert_eq!(
            relaxation(
                Some(&allowed),
                &routed("allowed", serde_json::json!([paid]), false)
            ),
            relaxed(false, false, true)
        );

        // Tightening or neutral: nothing extra to name.
        for (current, next) in [
            (&with_paid, &off),
            (&with_paid, &only_sub),
            (&with_paid, &with_paid),
            (
                &with_paid,
                &routed("allowed", serde_json::json!([paid, sub]), true),
            ),
            (
                &allowed,
                &routed("allowed", serde_json::json!([sub, local]), false),
            ),
        ] {
            assert_eq!(
                relaxation(Some(current), next),
                Relaxation::default(),
                "{next:?}"
            );
        }
        assert_eq!(relaxation(None, &off), Relaxation::default());

        assert_eq!(
            relaxed(false, false, false).prompt(),
            "Jarvis: replace model routing"
        );
        let prompt = relaxed(true, true, true).prompt();
        assert!(prompt.contains("allow paid APIs"));
        assert!(prompt.contains("allow paid fallback after subscription"));
    }

    #[test]
    fn resetting_a_tier_to_the_built_in_order_is_named_in_the_prompt() {
        let pinned = doc(serde_json::json!({"version": 1, "tiers": {"hard": {
            "chain": [{"provider": "claude-cli", "model": "claude-opus-5"}],
            "metered_after_subscription": false}}}));
        let built_in = doc(serde_json::json!({"version": 1}));
        let relaxed = relaxation(Some(&pinned), &built_in);
        assert!(relaxed.paid_fallback && relaxed.paid_models);
        // Nothing to reset: built-in stays built-in.
        assert_eq!(
            relaxation(Some(&built_in), &built_in),
            Relaxation::default()
        );
        // Paid APIs off: the built-in order cannot reach a metered backend.
        let off = doc(serde_json::json!({"version": 1, "paid_api": "off"}));
        assert!(!relaxation(Some(&pinned), &off).paid_fallback);
    }

    #[test]
    fn loosening_web_search_is_always_named_in_the_prompt() {
        use ResearchWebSearch::{Auto, Off, On};
        let research = |paid_api: &str, state: ResearchWebSearch| {
            doc(
                serde_json::json!({"version": 1, "paid_api": paid_api, "research_web_search": state}),
            )
        };
        let loosened = |state| Relaxation {
            research_web_search: Some(state),
            ..Relaxation::default()
        };
        // Loosening even with paid APIs off: off -> on, off -> auto, on -> auto.
        for (current, next) in [(Off, On), (Off, Auto), (On, Auto)] {
            assert_eq!(
                relaxation(Some(&research("off", current)), &research("off", next)),
                loosened(next),
                "{current:?} -> {next:?}"
            );
        }
        // From an unknown state any search counts as new.
        assert_eq!(relaxation(None, &research("off", On)), loosened(On));
        assert_eq!(relaxation(None, &research("off", Auto)), loosened(Auto));
        // Unchanged or tightened: no web search relaxation.
        for (current, next) in [
            (Off, Off),
            (On, On),
            (Auto, Auto),
            (On, Off),
            (Auto, Off),
            (Auto, On),
        ] {
            assert_eq!(
                relaxation(Some(&research("off", current)), &research("off", next)),
                Relaxation::default(),
                "{current:?} -> {next:?}"
            );
        }
        assert_eq!(
            relaxation(None, &research("off", Off)),
            Relaxation::default()
        );

        assert_eq!(
            loosened(On).prompt(),
            "Jarvis: replace model routing; allow research web search"
        );
        assert_eq!(
            loosened(Auto).prompt(),
            "Jarvis: replace model routing; allow automatic web search"
        );
    }

    #[test]
    fn current_routing_fails_closed() {
        let device = uuid::Uuid::from_bytes([1; 16]);
        let mut snapshot = Snapshot {
            mutation: "unavailable".into(),
            policy_sha256: None,
            routing_mutation: Some("device-signed-model-route-v1".into()),
            routing_sha256: Some("ab".repeat(32)),
            routing: None,
            routing_unavailable_reason: None,
            budget_mutation: None,
            budget_sha256: None,
            user_id: device,
            device_id: device,
            server_time: 100,
            models: vec![],
        };
        // No file: built-in order, paid APIs allowed.
        assert_eq!(
            current_routing(&snapshot).unwrap().paid_api,
            PaidApi::Allowed
        );
        snapshot.routing = Some(serde_json::json!({"version": 1, "paid_api": "off"}));
        assert_eq!(current_routing(&snapshot).unwrap().paid_api, PaidApi::Off);
        snapshot.routing = Some(serde_json::json!({"version": 1, "future": true}));
        assert!(current_routing(&snapshot).is_none());
        snapshot.routing = Some(serde_json::json!({"version": 1, "research_web_search": "auto"}));
        assert_eq!(
            current_routing(&snapshot).unwrap().research_web_search,
            ResearchWebSearch::Auto
        );
        snapshot.routing = None;
        snapshot.routing_unavailable_reason = Some("routing_invalid".into());
        assert!(current_routing(&snapshot).is_none());
    }

    #[test]
    fn approval_outlives_the_os_prompt_within_core_limits() {
        // authenticate_owner waits up to 120 s; Core accepts at most 300 s.
        const _: () = assert!(ROUTING_APPROVAL_SECONDS > 120 + 60);
        let approval = ModelRoutingApproval {
            request_id: uuid::Uuid::from_bytes([1; 16]),
            nonce_hex: "02".repeat(32),
            user_id: uuid::Uuid::from_bytes([3; 16]),
            device_id: uuid::Uuid::from_bytes([4; 16]),
            issued_at: 1,
            expires_at: 1 + ROUTING_APPROVAL_SECONDS,
            routing: vector_routing(),
            expected_routing_sha256: "00".repeat(32),
        };
        assert!(approval.message().is_ok());
    }

    // Core's fixed vector (crates/client-core/src/model_control.rs).
    const BUDGET_CANONICAL_PAYLOAD: &str = r#"{"action":"budget_monthly_set","monthly_hard_cents":12000,"monthly_soft_cents":10000,"expected_budget_sha256":"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"}"#;
    const BUDGET_CANONICAL_PAYLOAD_SHA256: &str =
        "414ab78a2b9811eda7d2c203d758c3c03957e607d8c0ae7e41e9c9b7330e7c5a";

    #[test]
    fn budget_canonical_bytes_match_core_fixed_vector() {
        let budget = MonthlyBudget {
            monthly_hard_cents: 12_000,
            monthly_soft_cents: 10_000,
        };
        let approval = MonthlyBudgetApproval {
            request_id: uuid::Uuid::from_bytes([1; 16]),
            nonce_hex: "02".repeat(32),
            user_id: uuid::Uuid::from_bytes([3; 16]),
            device_id: uuid::Uuid::from_bytes([4; 16]),
            issued_at: 1,
            expires_at: 121,
            budget,
            expected_budget_sha256:
                "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855".into(),
        };
        assert_eq!(
            String::from_utf8(approval.canonical_payload().unwrap()).unwrap(),
            BUDGET_CANONICAL_PAYLOAD
        );
        let message = approval.message().unwrap();
        let action = b"budget.monthly_set";
        assert!(message.starts_with(b"jarvis-privileged-config-v1\0"));
        assert_eq!(&message[30..30 + action.len()], action);
        assert_eq!(
            hex::encode(&message[30 + action.len()..30 + action.len() + 32]),
            BUDGET_CANONICAL_PAYLOAD_SHA256
        );
        let body = approval.signed_request(&"00".repeat(64)).unwrap();
        assert_eq!(body["operation"]["action"], "budget_monthly_set");
        assert_eq!(
            budget_prompt(&budget),
            "Jarvis: set monthly budget to €120.00 (soft €100.00)"
        );
        assert_eq!(cents(5), "€0.05");
    }

    #[test]
    fn budget_requires_signed_budget_support_fresh_hash_device_and_clock() {
        let device = uuid::Uuid::from_bytes([1; 16]);
        let mut snapshot = Snapshot {
            mutation: "unavailable".into(),
            policy_sha256: None,
            routing_mutation: None,
            routing_sha256: None,
            routing: None,
            routing_unavailable_reason: None,
            budget_mutation: Some("device-signed-budget-v1".into()),
            budget_sha256: Some("ab".repeat(32)),
            user_id: device,
            device_id: device,
            server_time: 100,
            models: vec![],
        };
        let hash = "ab".repeat(32);
        let id = device.to_string();
        assert!(validate_budget_snapshot(&snapshot, &hash, &id, 100).is_ok());
        assert!(validate_budget_snapshot(&snapshot, &"cd".repeat(32), &id, 100).is_err());
        assert!(validate_budget_snapshot(&snapshot, &hash, "other", 100).is_err());
        assert!(validate_budget_snapshot(&snapshot, &hash, &id, 131).is_err());
        assert!(validate_budget_snapshot(&snapshot, &hash, &id, 69).is_err());
        snapshot.budget_mutation = Some("unavailable".into());
        assert!(validate_budget_snapshot(&snapshot, &hash, &id, 100).is_err());
        snapshot.budget_mutation = None;
        assert!(validate_budget_snapshot(&snapshot, &hash, &id, 100).is_err());
    }

    #[test]
    fn budget_refusals_never_claim_the_budget_is_unchanged() {
        assert!(budget_refused(409).contains("refresh"));
        assert!(budget_refused(503).contains("not verified"));
        assert!(budget_refused(403).starts_with("Budget change not confirmed"));
    }
}
