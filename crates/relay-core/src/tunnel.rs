//! relay-kit agent-side wmsg multiplexing. The client connects directly to /c/<rt>/__alma_e2e__.
use crate::{crypto, net::{self, Transport, Wire}};
use anyhow::{anyhow, bail, ensure, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::{collections::HashMap, time::Duration};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

enum Out { Frame(String,Wire), Closed(String) }

#[derive(Debug)]
pub(crate) struct RegistrationReplaced;

impl std::fmt::Display for RegistrationReplaced {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("replaced")
    }
}

impl std::error::Error for RegistrationReplaced {}

pub async fn register(endpoint: &str, code: &str, name: &str, incoming: mpsc::Sender<Transport>, registered: impl std::future::Future<Output = ()>, cancel: CancellationToken) -> Result<()> {
    let mut url = net::endpoint(endpoint,true)?;
    let token_hash = crypto::token_hash(code)?;
    url.set_path("/agent");
    url.query_pairs_mut().append_pair("th", &token_hash);
    let config = net::websocket_config();
    let (socket, _) = tokio::time::timeout(Duration::from_secs(20),tokio_tungstenite::connect_async_with_config(url.as_str(),Some(config),false)).await.map_err(|_|anyhow!("中继连接超时"))?.map_err(|error|anyhow!("无法连接 Workers 中继：{error}"))?;
    let stop = cancel.child_token();
    let _stop = stop.clone().drop_guard();
    let mut transport = net::bridge(socket, stop.clone());
    net::send_json(&transport.outgoing, &json!({"t":"register","tokenHash":token_hash,"name":name})).await?;
    let first = tokio::time::timeout(Duration::from_secs(15),transport.incoming.recv()).await.map_err(|_|anyhow!("中继注册确认超时"))?;
    if matches!(first, Some(Wire::Close(4000))) { return Err(RegistrationReplaced.into()); }
    ensure!(matches!(first,Some(Wire::Text(ref s)) if serde_json::from_str::<Value>(s).is_ok_and(|v|v["t"]=="registered")), "中继未确认注册");
    registered.await;
    let (commands, mut command_rx) = mpsc::channel::<Out>(64);
    let mut tunnels: HashMap<String,mpsc::Sender<Wire>> = HashMap::new();
    let result: Result<()> = async {
        loop {
            tokio::select! {
                _ = cancel.cancelled() => break,
                command = command_rx.recv() => {
                    let Some(command) = command else { break };
                    let value = match command {
                        Out::Frame(id,Wire::Text(s)) if tunnels.contains_key(&id) => json!({"t":"wmsg","id":id,"s":s}),
                        Out::Frame(id,Wire::Binary(b)) if tunnels.contains_key(&id) => json!({"t":"wmsg","id":id,"b":STANDARD.encode(b)}),
                        Out::Closed(id) => { tunnels.remove(&id); json!({"t":"wclose","id":id,"code":1000}) },
                        _ => continue,
                    };
                    net::send_json(&transport.outgoing, &value).await?;
                }
                message = transport.incoming.recv() => {
                    let message = match message {
                        Some(Wire::Text(s)) => s,
                        Some(Wire::Close(4000)) => return Err(RegistrationReplaced.into()),
                        _ => bail!("中继连接已中断"),
                    };
                    let frame: Value = serde_json::from_str(&message)?;
                    let id = frame["id"].as_str().unwrap_or_default().to_string();
                    match frame["t"].as_str().unwrap_or_default() {
                        "wopen" => {
                            if frame["path"] != net::E2E_PATH || !tunnels.is_empty() {
                                net::send_json(&transport.outgoing, &json!({"t":"wclose","id":id,"code":4003,"reason":"busy"})).await?; continue;
                            }
                            let (outgoing, mut outgoing_rx) = mpsc::channel(64);
                            let (receive, incoming_rx) = mpsc::channel(64);
                            tunnels.insert(id.clone(),receive);
                            net::send_json(&transport.outgoing, &json!({"t":"wopened","id":id})).await?;
                            incoming.try_send(Transport {outgoing,incoming:incoming_rx}).map_err(|_|anyhow!("设备连接已停止或忙碌"))?;
                            let commands = commands.clone(); let stop = stop.clone(); let tunnel_id = id.clone();
                            tokio::spawn(async move {
                                loop {
                                    tokio::select! {
                                        _ = stop.cancelled() => break,
                                        wire = outgoing_rx.recv() => {
                                            let Some(wire) = wire else { break };
                                            if commands.send(Out::Frame(tunnel_id.clone(),wire)).await.is_err() { return; }
                                        }
                                    }
                                }
                                let _ = commands.send(Out::Closed(tunnel_id)).await;
                            });
                        }
                        "wmsg" => {
                            if let Some(tx) = tunnels.get(&id) {
                                let wire = if let Some(s) = frame["s"].as_str() { Wire::Text(s.into()) }
                                else { Wire::Binary(STANDARD.decode(frame["b"].as_str().ok_or_else(||anyhow!("中继帧无效"))?)?) };
                                tx.try_send(wire).map_err(|_|anyhow!("中继通道背压超限"))?;
                            }
                        }
                        "wclose"|"werr" => { tunnels.remove(&id); }
                        "error" => bail!("中继拒绝连接"),
                        _=>{}
                    }
                }
            }
        }
        Ok(())
    }.await;
    tunnels.clear();
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::{SinkExt, StreamExt};
    use tokio::{net::{TcpListener, TcpStream}, time::timeout};
    use tokio_tungstenite::{
        tungstenite::{handshake::server::{Request, Response}, protocol::{frame::coding::CloseCode, CloseFrame}, Message},
        WebSocketStream,
    };

    async fn frame(socket: &mut WebSocketStream<TcpStream>) -> Value {
        loop {
            match socket.next().await.unwrap().unwrap() {
                Message::Text(text) => return serde_json::from_str(&text).unwrap(),
                Message::Ping(_) | Message::Pong(_) => continue,
                other => panic!("预期收到隧道文本帧，实际为 {other:?}"),
            }
        }
    }

    #[tokio::test]
    async fn agent_matches_the_shared_worker_tunnel_contract() {
        let fixture: Value = serde_json::from_str(include_str!("../../../tests/fixtures/tunnel-v1.json")).unwrap();
        let code = fixture["testPairingCode"].as_str().unwrap();
        assert_eq!(net::client_path(&crypto::routing_token(code).unwrap()), fixture["clientPath"]);

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("ws://{}", listener.local_addr().unwrap());
        let cancel = CancellationToken::new();
        let (accepted, mut tunnels) = mpsc::channel(1);
        let agent = register(&endpoint, code, fixture["register"]["name"].as_str().unwrap(), accepted, std::future::ready(()), cancel.clone());
        let worker = async {
            let (stream, _) = listener.accept().await.unwrap();
            let mut worker = tokio_tungstenite::accept_hdr_async(stream, |request: &Request, response: Response| {
                assert_eq!(request.uri().to_string(), fixture["agentPath"]);
                Ok(response)
            }).await.unwrap();
            assert_eq!(frame(&mut worker).await, fixture["register"]);
            for kind in ["registered", "open"] {
                worker.send(Message::Text(fixture[kind].to_string().into())).await.unwrap();
            }
            assert_eq!(frame(&mut worker).await, fixture["opened"]);

            let mut tunnel = tunnels.recv().await.unwrap();
            worker.send(Message::Text(fixture["clientText"].to_string().into())).await.unwrap();
            assert!(matches!(tunnel.incoming.recv().await, Some(Wire::Text(text)) if text == fixture["clientText"]["s"]));
            let bytes: Vec<u8> = serde_json::from_value(fixture["binaryBytes"].clone()).unwrap();
            tunnel.outgoing.send(Wire::Binary(bytes)).await.unwrap();
            assert_eq!(frame(&mut worker).await, fixture["agentBinary"]);
            drop(tunnel);
            assert_eq!(frame(&mut worker).await, fixture["close"]);
            worker.close(Some(CloseFrame {
                code: CloseCode::Library(4000), reason: "agent replaced".into(),
            })).await.unwrap();
            // 完成关闭握手，避免仍有未读心跳时直接丢弃 TCP 连接。
            loop {
                match worker.next().await {
                    Some(Ok(Message::Close(Some(frame)))) => {
                        assert_eq!(frame.code, CloseCode::Library(4000));
                        break;
                    }
                    Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
                    other => panic!("预期收到中继关闭确认，实际为 {other:?}"),
                }
            }
        };
        let (result, ()) = timeout(Duration::from_secs(5), async { tokio::join!(agent, worker) }).await.unwrap();
        let error = result.unwrap_err();
        assert!(error.is::<RegistrationReplaced>());
        assert_eq!(error.to_string(), "replaced");
    }
}
