//! Realtime signal: WebSocket `/realtime/` of the stack, subscribed to `io.cozy.files`.
//!
//! The events are used as a **signal only** ("something changed, pull now"): the changes
//! feed stays the single source of truth, so a lost event or a dropped connection costs at
//! most one polling interval, never a missed change. After every (re)connection the caller
//! is told to pull too, to cover what happened while disconnected.
//!
//! Blocking implementation (tungstenite over rustls, native roots) on its own thread:
//! `run` never returns; it reconnects with a capped exponential backoff.

use std::net::TcpStream;
use std::time::{Duration, Instant};
use tungstenite::stream::MaybeTlsStream;
use tungstenite::{Message, WebSocket};

/// Ping interval: keeps proxies (nginx: 60 s idle timeout by default) from closing the socket.
const PING_EVERY: Duration = Duration::from_secs(25);
/// Connection considered dead when nothing (not even a pong) came for this long.
const DEAD_AFTER: Duration = Duration::from_secs(60);

/// What the realtime thread tells its consumer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Signal {
    /// Connected and subscribed (pull to catch up with what happened before).
    Connected,
    /// A file or directory was created, updated or deleted on the server.
    Changed,
    /// Connection lost; polling remains the fallback.
    Disconnected,
}

fn ws_url(instance: &str) -> String {
    let base = instance.trim_end_matches('/');
    if let Some(rest) = base.strip_prefix("https://") {
        format!("wss://{rest}/realtime/")
    } else if let Some(rest) = base.strip_prefix("http://") {
        format!("ws://{rest}/realtime/")
    } else {
        format!("wss://{base}/realtime/")
    }
}

fn connect(instance: &str, token: &str) -> Result<WebSocket<MaybeTlsStream<TcpStream>>, String> {
    use tungstenite::client::IntoClientRequest;
    let mut req = ws_url(instance)
        .into_client_request()
        .map_err(|e| e.to_string())?;
    req.headers_mut().insert(
        "Sec-WebSocket-Protocol",
        "io.cozy.websocket".parse().unwrap(),
    );
    let (mut ws, _resp) = tungstenite::connect(req).map_err(|e| e.to_string())?;
    let tcp = match ws.get_ref() {
        MaybeTlsStream::Plain(s) => s,
        MaybeTlsStream::Rustls(s) => s.get_ref(),
        _ => return Err("unexpected stream type".into()),
    };
    tcp.set_read_timeout(Some(Duration::from_secs(5)))
        .map_err(|e| e.to_string())?;
    let auth = serde_json::json!({"method": "AUTH", "payload": token}).to_string();
    let sub = serde_json::json!({"method": "SUBSCRIBE", "payload": {"type": "io.cozy.files"}})
        .to_string();
    ws.send(Message::text(auth)).map_err(|e| e.to_string())?;
    ws.send(Message::text(sub)).map_err(|e| e.to_string())?;
    Ok(ws)
}

fn is_timeout(e: &tungstenite::Error) -> bool {
    matches!(e, tungstenite::Error::Io(io) if matches!(io.kind(),
        std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut))
}

/// Connects, subscribes and forwards signals to `notify` forever.
/// `notify` returning false stops the thread (consumer gone). `token` gives the current
/// access token at each (re)connection (it changes when the HTTP client refreshes it).
pub fn run(instance: &str, token: impl Fn() -> String, notify: impl Fn(Signal) -> bool) {
    let mut backoff = Duration::from_secs(1);
    loop {
        match connect(instance, &token()) {
            Ok(mut ws) => {
                tracing::info!("realtime: connected, subscribed to io.cozy.files");
                backoff = Duration::from_secs(1);
                if !notify(Signal::Connected) {
                    return;
                }
                let mut last_rx = Instant::now();
                let mut last_ping = Instant::now();
                let reason = loop {
                    if last_ping.elapsed() >= PING_EVERY {
                        if let Err(e) = ws.send(Message::Ping(Vec::new().into())) {
                            break e.to_string();
                        }
                        last_ping = Instant::now();
                    }
                    if last_rx.elapsed() >= DEAD_AFTER {
                        break "no traffic".into();
                    }
                    match ws.read() {
                        Ok(Message::Text(t)) => {
                            last_rx = Instant::now();
                            let v: serde_json::Value =
                                serde_json::from_str(t.as_str()).unwrap_or_default();
                            match v.get("event").and_then(|e| e.as_str()) {
                                Some("CREATED" | "UPDATED" | "DELETED") => {
                                    if !notify(Signal::Changed) {
                                        return;
                                    }
                                }
                                Some("error") => {
                                    // e.g. an expired token: reconnect later with the
                                    // current one (the HTTP client refreshes it).
                                    tracing::error!("realtime: server error: {t}");
                                    break "server error".into();
                                }
                                _ => {}
                            }
                        }
                        Ok(_) => last_rx = Instant::now(), // pong, ping, binary
                        Err(e) if is_timeout(&e) => {}
                        Err(e) => break e.to_string(),
                    }
                };
                tracing::warn!("realtime: disconnected ({reason})");
                if !notify(Signal::Disconnected) {
                    return;
                }
            }
            Err(e) => tracing::debug!("realtime: cannot connect: {e}"),
        }
        std::thread::sleep(backoff);
        backoff = (backoff * 2).min(Duration::from_secs(60));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn url() {
        assert_eq!(ws_url("https://a.example/"), "wss://a.example/realtime/");
        assert_eq!(
            ws_url("http://127.0.0.1:8080"),
            "ws://127.0.0.1:8080/realtime/"
        );
    }
}
