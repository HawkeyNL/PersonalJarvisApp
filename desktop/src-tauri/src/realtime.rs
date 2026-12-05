//! Authenticated native socket. The WebView receives only decoded public
//! events, never credentials or websocket request headers.
use futures_util::{SinkExt, StreamExt};
use jarvis_client_core::{
    realtime::{Event, EventCursor, EventEnvelope, MAX_EVENT_BYTES},
    speech::VoiceGate,
};
use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use tauri::{AppHandle, Emitter, Manager};
use tokio_tungstenite::{
    connect_async_with_config,
    tungstenite::{
        client::IntoClientRequest,
        protocol::{Message, WebSocketConfig},
    },
};

// Bound the write side too: a peer/network that stops reading must not keep
// the socket and its speech worker alive indefinitely during heartbeat reply.
async fn send_pong<S: futures_util::Sink<Message> + Unpin>(
    socket: &mut S,
    bytes: impl Into<tokio_tungstenite::tungstenite::Bytes>,
    deadline: Duration,
) -> bool {
    matches!(
        tokio::time::timeout(deadline, socket.send(Message::Pong(bytes.into()))).await,
        Ok(Ok(()))
    )
}

/// `Ok(None)` is a well-formed envelope with an event type this build does not
/// know (added by a newer Core): skip it and keep the socket. Anything else
/// that does not decode is malformed and must disconnect.
fn decode(text: &str) -> Result<Option<EventEnvelope>, ()> {
    if let Ok(event) = serde_json::from_str::<EventEnvelope>(text) {
        return Ok(Some(event));
    }
    // The envelope identity must still be valid; only the event body is opaque.
    #[derive(serde::Deserialize)]
    #[allow(dead_code)] // Decoded only to validate the envelope.
    struct Header {
        protocol: u16,
        epoch: uuid::Uuid,
        event_id: uuid::Uuid,
        sequence: u64,
        #[serde(rename = "type")]
        kind: String,
    }
    let header = serde_json::from_str::<Header>(text).map_err(|_| ())?;
    // A known type with a bad payload stays malformed. Asking serde about the
    // tag alone keeps the known set in client-core instead of a copy here.
    match serde_json::from_value::<Event>(serde_json::json!({ "type": header.kind })) {
        Err(error) if error.to_string().starts_with("unknown variant") => Ok(None),
        _ => Err(()),
    }
}

#[derive(Default)]
pub(crate) struct Runtime {
    task: Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
    speech_stop: Mutex<Option<tokio::sync::watch::Sender<()>>>,
    pub voice_enabled: Arc<AtomicBool>,
    speech_rate: Arc<super::local_speech_engine::SpeechRate>,
    speech_voice: Arc<super::local_voices::Selection>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use jarvis_client_core::{
        realtime::{Event, RunIdentity},
        speech::SpeechAction,
    };

    fn frame(sequence: u64, kind: &str, payload: serde_json::Value) -> String {
        serde_json::json!({
            "protocol": 1,
            "epoch": uuid::Uuid::from_u128(9),
            "event_id": uuid::Uuid::from_u128(sequence.into()),
            "sequence": sequence,
            "at": "2026-11-08T12:00:00Z",
            "type": kind,
            "payload": payload,
        })
        .to_string()
    }

    #[test]
    fn unknown_event_type_is_skipped_and_the_stream_continues() {
        let mut cursor = EventCursor::default();
        let ready = frame(
            1,
            "connection.ready",
            serde_json::json!({ "device_id": uuid::Uuid::from_u128(1), "reconcile": true }),
        );
        assert!(cursor.accept(&decode(&ready).unwrap().unwrap()));
        for kind in ["trading.meme.future_event", "roadmap.future_event"] {
            assert_eq!(
                decode(&frame(2, kind, serde_json::json!({ "id": 5 }))),
                Ok(None)
            );
        }
        let delta = frame(
            3,
            "assistant.delta",
            serde_json::json!({
                "run": {
                    "run_id": uuid::Uuid::from_u128(2),
                    "request_id": uuid::Uuid::from_u128(3),
                    "conversation_id": uuid::Uuid::from_u128(4),
                },
                "text": "Hi",
            }),
        );
        let delta = decode(&delta).unwrap().unwrap();
        assert!(matches!(&delta.event, Event::AssistantDelta { text, .. } if text == "Hi"));
        assert!(cursor.accept(&delta));
        assert!(!cursor.accept(&delta), "sequence advanced to 3");
    }

    #[test]
    fn memecoin_roadmap_job_and_crypto_hints_decode() {
        for (kind, payload) in [
            (
                "trading.meme.strategy_changed",
                serde_json::json!({ "strategy_id": "b-base", "version": 7, "enabled": false }),
            ),
            ("trading.meme.decision", serde_json::json!({ "id": "d1" })),
            ("trading.meme.copy_wallet_changed", serde_json::json!({})),
            (
                "roadmap.changed",
                serde_json::json!({ "id": "r1", "revision": 3 }),
            ),
            (
                "jobs.run_finished",
                serde_json::json!({ "job_id": "j1", "run_id": "u1", "status": "ok" }),
            ),
            (
                "trading.crypto.updated",
                serde_json::json!({ "as_of": "2026-11-15T10:00:00Z" }),
            ),
        ] {
            let event = decode(&frame(2, kind, payload.clone())).unwrap().unwrap();
            // The webview reads `type` and `payload` from the emitted envelope.
            let emitted = serde_json::to_value(&event).unwrap();
            assert_eq!(emitted["type"], kind);
            assert_eq!(emitted["payload"], payload);
        }
    }

    #[test]
    fn memory_changed_reaches_the_webview_without_text() {
        let id = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
        for (revision, payload) in [
            (Some(3), serde_json::json!({ "id": id, "revision": 3 })),
            (None, serde_json::json!({ "id": id, "revision": null })),
        ] {
            let event = decode(&frame(2, "memory.changed", payload.clone()))
                .unwrap()
                .unwrap();
            assert_eq!(
                event.event,
                Event::MemoryChanged {
                    id: id.into(),
                    revision
                }
            );
            // The Memory page reloads on `type`; nothing else is passed on.
            let emitted = serde_json::to_value(&event).unwrap();
            assert_eq!(emitted["type"], "memory.changed");
            assert_eq!(emitted["payload"], payload);
        }
        // A known type with a bad payload stays malformed.
        assert_eq!(
            decode(&frame(
                3,
                "memory.changed",
                serde_json::json!({ "revision": 1 })
            )),
            Err(())
        );
    }

    #[test]
    fn chat_proposals_reach_the_webview() {
        let payload = serde_json::json!({
            "run": {
                "run_id": uuid::Uuid::from_u128(2),
                "request_id": uuid::Uuid::from_u128(3),
                "conversation_id": uuid::Uuid::from_u128(4),
            },
            "message": {
                "id": uuid::Uuid::from_u128(5),
                "conversation_id": uuid::Uuid::from_u128(4),
                "role": "assistant",
                "content": "Tap Add below to create it.",
                "model": null,
                "created_at": "2026-11-16T10:00:00Z",
            },
            "roadmap_proposals": [{
                "id": uuid::Uuid::from_u128(6),
                "roadmap_id": uuid::Uuid::from_u128(7).to_string(),
                "title": "Example",
                "body": { "items": [{ "title": "Card", "status": "planned" }] },
            }],
        });
        let event = decode(&frame(2, "assistant.completed", payload.clone()))
            .unwrap()
            .unwrap();
        let emitted = serde_json::to_value(&event).unwrap();
        assert_eq!(emitted["payload"], payload);

        // A new roadmap has no `roadmap_id`: it stays absent, never null.
        let mut new_roadmap = payload;
        new_roadmap["roadmap_proposals"] = serde_json::json!([{
            "id": uuid::Uuid::from_u128(8),
            "title": "Example",
            "body": { "title": "Example", "phases": [], "items": [] },
        }]);
        let event = decode(&frame(3, "assistant.completed", new_roadmap.clone()))
            .unwrap()
            .unwrap();
        let emitted = serde_json::to_value(&event).unwrap();
        assert_eq!(emitted["payload"], new_roadmap);
        let proposal = emitted["payload"]["roadmap_proposals"][0]
            .as_object()
            .unwrap();
        assert!(!proposal.contains_key("roadmap_id"));
    }

    #[test]
    fn malformed_frames_still_disconnect() {
        let unknown = || -> serde_json::Value {
            serde_json::from_str(&frame(2, "roadmap.future_event", serde_json::json!({}))).unwrap()
        };
        let mut no_identity = unknown();
        no_identity.as_object_mut().unwrap().remove("epoch");
        let mut numeric_type = unknown();
        numeric_type["type"] = 7.into();
        for text in [
            "{".to_owned(),
            no_identity.to_string(),
            numeric_type.to_string(),
            frame(2, "assistant.delta", serde_json::json!({ "text": 5 })),
            frame(2, "trading.meme.decision", serde_json::json!({ "id": 5 })),
            frame(
                2,
                "roadmap.changed",
                serde_json::json!({ "id": "r", "revision": -1 }),
            ),
            frame(
                2,
                "jobs.run_finished",
                serde_json::json!({ "job_id": "j1", "run_id": "u1" }),
            ),
        ] {
            assert_eq!(decode(&text), Err(()), "{text}");
        }
    }

    #[tokio::test]
    async fn heartbeat_write_is_bounded_when_peer_stops_reading() {
        let mut stalled = Box::pin(futures_util::sink::unfold((), |(), _: Message| {
            std::future::pending::<Result<(), std::io::Error>>()
        }));
        let result = tokio::time::timeout(
            Duration::from_secs(1),
            send_pong(&mut stalled, Vec::new(), Duration::from_millis(10)),
        )
        .await
        .expect("heartbeat timeout must return control to the reconnect loop");
        assert!(!result);
        let mut writable = futures_util::sink::drain();
        assert!(send_pong(&mut writable, Vec::new(), Duration::from_secs(1)).await);
    }

    #[test]
    fn stop_discards_late_speech_without_muting_next_run() {
        let device = uuid::Uuid::from_u128(1);
        let mut gate = VoiceGate::new(device);
        gate.set_enabled(true);
        let run = RunIdentity {
            run_id: uuid::Uuid::from_u128(2),
            request_id: uuid::Uuid::from_u128(3),
            conversation_id: uuid::Uuid::from_u128(4),
        };
        gate.event(&Event::VoiceOwnerChanged {
            device_id: Some(device),
            run_id: Some(run.run_id),
        });
        gate.event(&Event::AssistantStarted {
            run: run.clone(),
            web_search: false,
        });
        assert_eq!(gate.set_enabled(true), SpeechAction::Stop);
        assert!(gate
            .event(&Event::AssistantDelta {
                run: run.clone(),
                text: "Late sentence. ".into()
            })
            .is_empty());
        let next = RunIdentity {
            run_id: uuid::Uuid::from_u128(5),
            ..run
        };
        gate.event(&Event::VoiceOwnerChanged {
            device_id: Some(device),
            run_id: Some(next.run_id),
        });
        gate.event(&Event::AssistantStarted {
            run: next.clone(),
            web_search: false,
        });
        assert_eq!(
            gate.event(&Event::AssistantDelta {
                run: next,
                text: "New sentence. ".into()
            }),
            vec![SpeechAction::Speak("New sentence.".into())]
        );
    }
}

pub(crate) fn stop(app: &AppHandle) {
    let runtime = app.state::<Runtime>();
    if let Ok(mut task) = runtime.task.lock() {
        if let Some(task) = task.take() {
            task.abort();
        }
    };
}

#[tauri::command]
pub(crate) fn realtime_stop(app: AppHandle) {
    stop(&app);
}

/// Stops presentation only. The shared run, socket and saved preference remain intact.
#[tauri::command]
pub(crate) fn realtime_stop_speech(app: AppHandle) {
    if let Ok(sender) = app.state::<Runtime>().speech_stop.lock() {
        if let Some(sender) = sender.as_ref() {
            let _ = sender.send(());
        }
    };
}

#[tauri::command]
pub(crate) fn realtime_voice_enabled(app: AppHandle, enabled: bool) {
    if app
        .state::<Runtime>()
        .voice_enabled
        .swap(enabled, Ordering::SeqCst)
        == enabled
    {
        return;
    }
    if let Ok(sender) = app.state::<Runtime>().speech_stop.lock() {
        if let Some(sender) = sender.as_ref() {
            let _ = sender.send(());
        }
    }
    // Preference changes do not tear down the shared text connection.
    let _ = realtime_start(app);
}

#[tauri::command]
pub(crate) fn realtime_voice_rate(app: AppHandle, rate: f64) -> Result<(), &'static str> {
    // Local presentation only: do not restart the socket, claim voice or run a model.
    app.state::<Runtime>().speech_rate.set(rate)
}

#[tauri::command]
pub(crate) async fn realtime_voice_catalog() -> Result<Vec<super::local_voices::Voice>, &'static str>
{
    super::local_voices::discover().await
}
#[tauri::command]
pub(crate) async fn realtime_voice_select(app: AppHandle, id: String) -> Result<(), &'static str> {
    if !id.is_empty()
        && !super::local_voices::discover()
            .await?
            .iter()
            .any(|v| v.id == id)
    {
        return Err("selected local voice is unavailable");
    }
    app.state::<Runtime>().speech_voice.set(id)
}

#[tauri::command]
pub(crate) fn realtime_start(app: AppHandle) -> Result<(), String> {
    super::native_http_client()?; // Installs the reviewed Rustls provider.
    let runtime = app.state::<Runtime>();
    let mut task = runtime.task.lock().map_err(|_| "realtime unavailable")?;
    if task
        .as_ref()
        .is_some_and(|task| !task.inner().is_finished())
    {
        return Ok(());
    }
    let voice = runtime.voice_enabled.clone();
    let (sender, receiver) = tokio::sync::watch::channel(());
    *runtime
        .speech_stop
        .lock()
        .map_err(|_| "realtime unavailable")? = Some(sender);
    let handle = app.clone();
    *task = Some(tauri::async_runtime::spawn(async move {
        run(handle, voice, receiver).await;
    }));
    Ok(())
}

async fn run(
    app: AppHandle,
    voice: Arc<AtomicBool>,
    mut speech_stop: tokio::sync::watch::Receiver<()>,
) {
    let mut attempt = 0u32;
    loop {
        let Ok(auth) = super::load_secure_auth(&app) else {
            return;
        };
        let Some(token) = auth.token else { return };
        let Some(origin) = auth.metadata.home_node_origin else {
            return;
        };
        let Some(device) = auth
            .metadata
            .device_id
            .and_then(|id| uuid::Uuid::parse_str(&id).ok())
        else {
            return;
        };
        let Ok(mut url) = url::Url::parse(&origin) else {
            return;
        };
        let scheme = if url.scheme() == "https" {
            "wss"
        } else if cfg!(debug_assertions) {
            "ws"
        } else {
            return;
        };
        if url.set_scheme(scheme).is_err() {
            return;
        }
        url.set_path("/v1/events");
        let Ok(mut request) = url.as_str().into_client_request() else {
            return;
        };
        let Ok(header) = format!("Bearer {token}").parse() else {
            return;
        };
        request.headers_mut().insert("authorization", header);
        let config = WebSocketConfig::default()
            .max_message_size(Some(MAX_EVENT_BYTES))
            .max_frame_size(Some(MAX_EVENT_BYTES));
        let connected = tokio::time::timeout(
            Duration::from_secs(15),
            connect_async_with_config(request, Some(config), false),
        )
        .await;
        if let Ok(Ok((mut socket, _))) = connected {
            let Ok(client) = super::native_http_client() else {
                return;
            };
            let controls = super::voice_control::VoiceControl::new(client, origin, token);
            let started = tokio::time::Instant::now();
            let mut cursor = EventCursor::default();
            let mut gate = VoiceGate::new(device);
            let mut owned_run = None;
            gate.set_enabled(voice.load(Ordering::SeqCst));
            let speech_app = app.clone();
            let speech = super::local_speech::Worker::new(
                move |status| {
                    let _ = speech_app.emit("jarvis-local-speech", status);
                },
                controls.reporter(),
                app.state::<Runtime>().speech_rate.clone(),
                app.state::<Runtime>().speech_voice.clone(),
            );
            loop {
                let incoming = tokio::select! {
                    biased;
                    result = speech_stop.changed() => {
                        if result.is_err() { return; }
                        // Clear the run buffer without muting the next prompt. Late
                        // deltas/completion cannot restart this stopped run.
                        let enabled = voice.load(Ordering::SeqCst);
                        speech.action(gate.set_enabled(enabled));
                        // Every policy change stops this run; enabling applies
                        // to the next answer, never replays an earlier answer.
                        if let Some(run) = owned_run { controls.release(run); }
                        continue;
                    }
                    incoming = tokio::time::timeout(Duration::from_secs(80), socket.next()) => incoming,
                };
                match incoming {
                    Ok(Some(Ok(Message::Text(text)))) => {
                        // The cursor needs only strictly increasing sequences (no
                        // gap check), so a skipped event cannot stall later ones.
                        let event = match decode(&text) {
                            Ok(Some(event)) => event,
                            Ok(None) => continue,
                            Err(()) => break,
                        };
                        if !cursor.accept(&event) {
                            continue;
                        }
                        if let Event::VoiceOwnerChanged { device_id, run_id } = &event.event {
                            owned_run = if *device_id == Some(device) {
                                *run_id
                            } else {
                                None
                            };
                        }
                        for action in gate.event(&event.event) {
                            speech.action(action);
                        }
                        match &event.event {
                            Event::AssistantStarted { run, .. }
                                if owned_run == Some(run.run_id)
                                    && voice.load(Ordering::SeqCst) =>
                            {
                                speech.begin(run.run_id);
                            }
                            Event::AssistantCompleted { run, .. } => speech.seal(run.run_id),
                            _ => {}
                        }
                        if app.emit("jarvis-realtime", &event).is_err() {
                            break;
                        }
                    }
                    Ok(Some(Ok(Message::Ping(bytes)))) => {
                        if !send_pong(&mut socket, bytes, Duration::from_secs(5)).await {
                            break;
                        }
                    }
                    Ok(Some(Ok(Message::Pong(_)))) => {}
                    _ => break,
                }
            }
            drop(speech);
            if started.elapsed() > Duration::from_secs(30) {
                attempt = 0;
            }
        }
        // No provider error/URL/header is exposed. Native reload on each retry
        // means an origin switch can never forward an old server's token.
        let _ = app.emit("jarvis-realtime-disconnected", ());
        attempt = attempt.saturating_add(1).min(6);
        let jitter = rand::random::<u64>() % 750;
        tokio::time::sleep(Duration::from_millis(
            (500u64 << attempt).min(30_000) + jitter,
        ))
        .await;
    }
}
