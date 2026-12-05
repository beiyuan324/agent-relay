use super::*;
use crate::{crypto, model::*, net::{self, Wire}, remote};
use tokio::{net::TcpListener, sync::mpsc, time::{sleep, timeout, Duration}};
use tokio_util::sync::CancellationToken;

fn item(id: &str) -> QueuedMessage {
    QueuedMessage { id: id.into(), draft: json!({"text":"你好 @文件","mentions":[{"kind":"file","path":"/项目/a.ts","start":3,"end":6}]}),
        input: vec![json!({"type":"text","text":"你好"})], model:"model".into(), effort:"high".into(),
        collaboration_mode:None, service_tier:None, status:"queued".into(), error:None }
}
async fn until(mut condition: impl AsyncFnMut() -> bool) {
    timeout(Duration::from_secs(5), async { while !condition().await {sleep(Duration::from_millis(5)).await;} }).await.unwrap();
}
#[tokio::test]
async fn restores_drafts_and_pauses_unknown_submissions() {
    let dir=tempfile::tempdir().unwrap();
    let path=dir.path().join("workbench.json");
    let host=Host::new(Settings::default());
    let bench=Workbench::new(host.clone(),Some(path.clone())).unwrap();
    bench.save_draft(key("peer","thread"),json!({"text":"中文草稿","mentions":[]}),Some(json!({"id":"thread","relayDraft":true,"cwd":"/draft-project"}))).await.unwrap();
    bench.enqueue("peer".into(),json!({"id":"thread"}),item("first"),None).await.unwrap();
    {
        let mut state=bench.state.lock().await;
        state.snapshot.queues.get_mut(&key("peer","thread")).unwrap().items[0].status="sending".into();
        bench.publish(&mut state).unwrap();
    }
    let restored=Workbench::new(host,Some(path)).unwrap().snapshot().await;
    assert_eq!(restored.drafts[&key("peer","thread")]["text"],"中文草稿");
    assert_eq!(restored.draft_threads[&key("peer","thread")]["cwd"],"/draft-project");
    let queue = &restored.queues[r#"["peer","thread"]"#];
    assert!(queue.paused.is_some());
    assert_eq!(queue.items[0].status,"failed");
    assert!(queue.items[0].error.as_ref().unwrap().contains("未知"));
    assert_eq!(queue.items[0].draft["mentions"][0]["path"],"/项目/a.ts");
}
#[tokio::test]
async fn enqueue_updates_the_preview_of_a_remaining_temporary_draft() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("workbench.json");
    let bench = Workbench::new(Host::new(Settings::default()), Some(path.clone())).unwrap();
    let draft_key = key("peer", "draft");
    let thread = json!({"id":"draft","cwd":"/draft-project","relayDraft":true});
    let expected = json!({"text":"/ 继续写这段草稿","mentions":[]});
    let remaining = json!({"text":"继续写这段草稿","mentions":[]});
    bench.save_draft(draft_key.clone(), expected.clone(), Some(thread.clone())).await.unwrap();

    let changes = DraftTransition { key: draft_key.clone(), expected, next: remaining.clone() };
    bench.enqueue("peer".into(), thread, item("queued"), Some(changes)).await.unwrap();

    let restored = Workbench::new(Host::new(Settings::default()), Some(path)).unwrap().snapshot().await;
    assert_eq!(restored.drafts[&draft_key], remaining);
    assert_eq!(restored.draft_threads[&draft_key]["preview"], remaining["text"]);
    assert_eq!(restored.draft_threads[&draft_key]["cwd"], "/draft-project");
    assert_eq!(restored.queues[&draft_key].items[0].id, "queued");
}

#[tokio::test]
async fn failed_persistence_does_not_accept_or_send_the_message() {
    let dir=tempfile::tempdir().unwrap();
    let path=dir.path().join("workbench.json");
    let bench=Workbench::new(Host::new(Settings::default()),Some(path.clone())).unwrap();
    std::fs::create_dir(path).unwrap();
    assert!(bench.enqueue("peer".into(),json!({"id":"thread"}),item("first"),None).await.is_err());
    assert!(bench.snapshot().await.queues.is_empty());
}
#[tokio::test]
async fn publishes_an_observed_pause_even_when_the_snapshot_cannot_be_saved() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("workbench.json");
    let bench = Workbench::new(Host::new(Settings::default()), Some(path.clone())).unwrap();
    bench.enqueue("peer".into(), json!({"id":"thread"}), item("first"), None).await.unwrap();
    let saved = dir.path().join("last-good.json");
    std::fs::rename(&path, &saved).unwrap();
    std::fs::create_dir(&path).unwrap();
    let mut events = bench.events.subscribe();
    let queue_key = key("peer", "thread");
    let event = AppEvent::Codex { device: "peer".into(), message: json!({"method":"thread/closed","params":{"threadId":"thread"}}) };
    bench.state.lock().await.session_mut("peer", "thread").blocked = true;
    assert!(bench.observe(event).await.is_err());
    let updated = events.try_recv().unwrap();
    assert!(updated.queues[&queue_key].paused.is_some());
    let original: Snapshot = serde_json::from_slice(&std::fs::read(saved).unwrap()).unwrap();
    assert_eq!(updated.revision, original.revision + 1);
    assert_eq!(original.queues[&queue_key].paused, None);

    assert!(bench.resume(&queue_key, None).await.is_err());
    assert!(matches!(events.try_recv(), Err(broadcast::error::TryRecvError::Empty)));
    let after = bench.snapshot().await;
    assert_eq!(after.revision, updated.revision);
    assert_eq!(after.queues[&queue_key].paused, updated.queues[&queue_key].paused);
    assert!(bench.state.lock().await.sessions["peer"]["thread"].blocked);
}

#[tokio::test]
async fn cannot_remove_a_message_being_submitted() {
    let bench=Workbench::new(Host::new(Settings::default()),None).unwrap();
    bench.enqueue("peer".into(),json!({"id":"thread"}),item("first"),None).await.unwrap();
    bench.state.lock().await.snapshot.queues.get_mut(&key("peer","thread")).unwrap().items[0].status="sending".into();
    assert!(bench.remove(&key("peer","thread"),"first",None).await.is_err());
    assert_eq!(bench.snapshot().await.queues[&key("peer","thread")].items.len(),1);
}
#[tokio::test]
async fn event_lag_pauses_the_queue_and_only_skips_lost_positions() {
    let bench = Workbench::new(Host::new(Settings::default()), None).unwrap();
    let queue_key = key("peer", "thread");
    bench.enqueue("peer".into(), json!({"id":"thread"}), item("first"), None).await.unwrap();
    let (events, receiver) = broadcast::channel(2);
    for _ in 0..4 {
        events.send(AppEvent::Persist).unwrap();
    }

    let guard = bench.state.lock().await;
    let mut consume = Box::pin(bench.consume_events(receiver, 10));
    assert!(futures_util::poll!(&mut consume).is_pending());
    let mut after_pause = Box::pin(bench.state.lock());
    assert!(futures_util::poll!(&mut after_pause).is_pending());
    drop(guard);

    // 缓冲区保留的事件仍需等待状态锁，先前的暂停只确认跳过的两项。
    assert!(futures_util::poll!(&mut consume).is_pending());
    let guard = after_pause.await;
    assert_eq!(*bench.processed.borrow(), 12);
    assert_eq!(guard.snapshot.queues[&queue_key].paused.as_deref(), Some("事件流已中断，请重新同步后继续"));
    drop(guard);
    drop(events);
    consume.await;
    assert_eq!(*bench.processed.borrow(), 14);
}

#[tokio::test]
async fn event_sync_waits_for_a_published_device_event() {
    let host = Host::new(Settings::default());
    let bench = Workbench::new(host.clone(), None).unwrap();
    let (config, _, _) = crate::relay::create_invitation("ws://127.0.0.1:47321", ConnectionMode::Lan).unwrap();
    let queue_key = key(&config.id, "thread");
    bench.enqueue(config.id.clone(), json!({"id":"thread"}), item("first"), None).await.unwrap();
    host.report_diagnostic("订阅前的事件".into());
    let (receiver, position) = host.subscribe_from_current_position();
    host.add(config, String::new()).await.unwrap();

    let mut synchronize = Box::pin(bench.synchronize_events());
    assert!(futures_util::poll!(&mut synchronize).is_pending());
    let mut consume = Box::pin(bench.consume_events(receiver, position));
    assert!(futures_util::poll!(&mut consume).is_pending());
    assert!(futures_util::poll!(&mut synchronize).is_ready());
    assert!(bench.snapshot().await.queues[&queue_key].paused.is_some());
}

#[tokio::test]
async fn removing_a_pair_pauses_only_the_removed_devices_queue() {
    let host = Host::new(Settings::default());
    let (config, code, _) = crate::relay::create_invitation("ws://127.0.0.1:47321", ConnectionMode::Lan).unwrap();
    let id = config.id.clone();
    host.add(config, code).await.unwrap();
    let bench = Workbench::new(host.clone(), None).unwrap();
    let queue_key = key(&id, "thread");
    bench.enqueue(id.clone(), json!({"id":"thread"}), item("removed-peer"), None).await.unwrap();
    bench.enqueue("other".into(), json!({"id":"thread"}), item("other-peer"), None).await.unwrap();
    let (events, position) = host.subscribe_from_current_position();
    let mut consume = Box::pin(bench.consume_events(events, position));

    host.remove(&id).await.unwrap();
    assert!(futures_util::poll!(&mut consume).is_pending());
    bench.synchronize_events().await;
    let snapshot = bench.snapshot().await;
    assert!(snapshot.queues[&queue_key].paused.is_some());
    assert_eq!(snapshot.queues[&queue_key].items.len(), 1);
    assert!(snapshot.queues[&key("other", "thread")].paused.is_none());
}

#[tokio::test]
async fn native_queue_publishes_pauses_for_execution_events() {
    let cases = [
        ("relay/codexExited", json!({}), "Codex 已退出，重新接续会话后可继续队列"),
        ("thread/closed", json!({"threadId":"thread"}), "会话已关闭，重新接续后可继续队列"),
        ("thread/archived", json!({"threadId":"thread"}), "会话已归档，恢复会话后可继续队列"),
        ("turn/completed", json!({"threadId":"thread","turn":{"status":"interrupted"}}), "当前回合已停止，队列已暂停"),
        ("turn/completed", json!({"threadId":"thread","turn":{"status":"failed"}}), "当前回合未正常完成，队列已暂停"),
    ];
    for (method, params, reason) in cases {
        let bench = Workbench::new(Host::new(Settings::default()), None).unwrap();
        bench.enqueue("peer".into(), json!({"id":"thread"}), item("first"), None).await.unwrap();
        bench.enqueue("other".into(), json!({"id":"thread"}), item("other"), None).await.unwrap();
        let mut events = bench.events.subscribe();
        bench.observe(AppEvent::Codex { device: "peer".into(), message: json!({"method":method,"params":params}) }).await.unwrap();
        let snapshot = events.try_recv().unwrap_or_else(|error| panic!("{method}: {error}"));
        assert_eq!(snapshot.queues[&key("peer", "thread")].paused.as_deref(), Some(reason));
        assert_eq!(snapshot.queues[&key("other", "thread")].paused, None);
    }
}

#[tokio::test]
async fn a_completion_only_changes_the_queue_of_the_matching_turn() {
    let bench = Workbench::new(Host::new(Settings::default()), None).unwrap();
    let queue_key = key("peer", "thread");
    bench.enqueue("peer".into(), json!({"id":"thread"}), item("queued"), None).await.unwrap();
    for (method, id, status) in [
        ("turn/started", "current", "inProgress"),
        ("turn/completed", "previous", "failed"),
        ("turn/completed", "current", "interrupted"),
    ] {
        bench.observe(AppEvent::Codex {
            device: "peer".into(),
            message: json!({"method": method, "params": {"threadId": "thread", "turn": {"id": id, "status": status}}}),
        }).await.unwrap();

        let state = bench.state.lock().await;
        let session = state.session("peer", "thread").unwrap();
        if status == "interrupted" {
            assert!(!session.is_running());
            assert_eq!(state.snapshot.queues[&queue_key].paused.as_deref(), Some("当前回合已停止，队列已暂停"));
        } else {
            assert!(matches!(&session.activity, TurnActivity::Running(Some(id)) if id == "current"));
            assert_eq!(session.sequence, 1);
            assert!(state.snapshot.queues[&queue_key].paused.is_none());
        }
    }
}

#[tokio::test]
async fn device_events_only_modify_their_own_session_state() {
    let bench = Workbench::new(Host::new(Settings::default()), None).unwrap();
    let device = "电脑\"一";
    let other = "电脑二";
    {
        let mut state = bench.state.lock().await;
        for peer in [device, other] {
            *state.session_mut(peer, "相同会话") = Session { synced: true, activity: TurnActivity::Running(None), blocked: true, sequence: 4, epoch: 6 };
        }
    }
    bench.observe(AppEvent::Codex { device: device.into(), message: json!({"method": APPROVAL_RESOLVED, "params": {"id": "approval"}}) }).await.unwrap();
    bench.observe(AppEvent::Codex { device: device.into(), message: json!({"method": "relay/codexExited"}) }).await.unwrap();
    {
        let state = bench.state.lock().await;
        let session = &state.sessions[device]["相同会话"];
        assert!(!session.synced && session.is_running() && !session.blocked);
        assert_eq!((session.sequence, session.epoch), (4, 7));
    }
    bench.observe(AppEvent::DeviceRemoved { id: device.into() }).await.unwrap();
    let state = bench.state.lock().await;
    let session = &state.sessions[device]["相同会话"];
    assert!(!session.synced && !session.is_running() && !session.blocked);
    assert_eq!((session.sequence, session.epoch), (4, 8));
    let unchanged = &state.sessions[other]["相同会话"];
    assert!(unchanged.synced && unchanged.is_running() && unchanged.blocked);
    assert_eq!((unchanged.sequence, unchanged.epoch), (4, 6));
}

#[tokio::test]
async fn queue_aware_commands_apply_policy_before_the_host_call() {
    let bench = Workbench::new(Host::new(Settings::default()), None).unwrap();
    bench.enqueue("peer".into(), json!({"id":"thread"}), item("first"), None).await.unwrap();
    let params = json!({"threadId":"thread"});
    let queue_key = key("peer", "thread");
    for method in ["thread/compact/start", "review/start", "thread/fork"] {
        let error = bench.call("peer", method, params.clone()).await.unwrap_err();
        assert_eq!(error.to_string(), "请先处理待发消息后执行此操作");
        assert_eq!(bench.snapshot().await.queues[&queue_key].paused, None);
    }
    let error = bench.call("peer", "thread/archive", params.clone()).await.unwrap_err();
    assert_eq!(error.to_string(), "请先处理待发消息后执行此操作");
    assert_eq!(bench.snapshot().await.queues[&queue_key].paused.as_deref(), Some("操作已暂停待发队列"));
    let error = bench.call("peer", "turn/interrupt", params).await.unwrap_err();
    assert_eq!(error.to_string(), "设备不存在");
    assert_eq!(bench.snapshot().await.queues[&queue_key].paused.as_deref(), Some("已停止当前回合，队列已暂停"));
}

#[derive(Clone,Copy)]
enum Scenario { Fast, Approval, StaleApproval, InvalidApprovalSnapshot, ClosedAfterMigration, Lost, TerminalReply { status: &'static str, before_reply: Option<&'static str> } }
struct Fixture {
    host: Arc<Host>,
    bench: Arc<Workbench>,
    turns: Arc<Mutex<Vec<Value>>>,
    controls: mpsc::Sender<Control>,
    cancel: CancellationToken,
    pending_reply: Arc<Notify>,
}
async fn fixture(scenario:Scenario)->Fixture {
    let listener=TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint=format!("ws://{}",listener.local_addr().unwrap());
    let code=crypto::new_code();
    let server_code=code.clone();
    let turns=Arc::new(Mutex::new(Vec::new()));
    let recorded=turns.clone();
    let cancel=CancellationToken::new();
    let server_cancel=cancel.clone();
    let pending_reply = Arc::new(Notify::new());
    let server_pending_reply = pending_reply.clone();
    let (controls,mut commands)=mpsc::channel::<Control>(8);
    tokio::spawn(async move {
        let (stream,_)=listener.accept().await.unwrap();
        let socket=tokio_tungstenite::accept_async(stream).await.unwrap();
        let mut transport=net::bridge(socket,server_cancel.clone());
        let (mut send,mut receive)=remote::handshake(&mut transport,&server_code,false).await.unwrap();
        remote::send(&transport.outgoing,&mut send,&Control::Hello {version:CONTROL_VERSION,identity:Identity{id:uuid::Uuid::new_v4().to_string(),name:"验收电脑".into(),platform:"test".into()},approved:true,sharing:true}).await.unwrap();
        let mut first_pending=true;
        loop {
            let incoming=tokio::select! {
                _=server_cancel.cancelled()=>break,
                command=commands.recv()=>{
                    if let Some(command)=command {remote::send(&transport.outgoing,&mut send,&command).await.unwrap();}
                    continue;
                },
                incoming=transport.incoming.recv()=>incoming,
            };
            let Some(Wire::Binary(bytes))=incoming else {break};
            let control:Control=serde_json::from_slice(&receive.open(&bytes).unwrap()).unwrap();
            let (id,method,params)=match control {
                Control::Request{id,method,params}=>(id,method,params),
                Control::Ping=>{remote::send(&transport.outgoing,&mut send,&Control::Pong).await.unwrap();continue;},
                _=>continue,
            };
            let response=match method.as_str() {
                "thread/resume"=>json!({"thread":{"id":params["threadId"],"status":{"type":"idle"}}}),
                "thread/start"=>json!({"thread":{"id":"created","status":{"type":"idle"}}}),
                "relay/pending"=>{
                    let request=json!({"id":"approval","method":"item/commandExecution/requestApproval","params":{"threadId":"thread"}});
                    if first_pending && matches!(scenario, Scenario::Approval | Scenario::StaleApproval | Scenario::InvalidApprovalSnapshot) {
                        first_pending = false;
                        let message = if matches!(scenario, Scenario::StaleApproval) {
                            json!({"method": APPROVAL_RESOLVED, "params": {"id": "approval"}})
                        } else {
                            request.clone()
                        };
                        remote::send(&transport.outgoing, &mut send, &Control::Event { message }).await.unwrap();
                        match scenario {
                            Scenario::StaleApproval => json!({"requests": [request]}),
                            Scenario::InvalidApprovalSnapshot => {
                                server_pending_reply.notified().await;
                                json!({})
                            },
                            _ => json!({"requests": []}),
                        }
                    } else {json!({"requests":[]})}
                },
                "turn/start"=>{
                    recorded.lock().await.push(params.clone());
                    if matches!(scenario,Scenario::Lost){server_cancel.cancel();break;}
                    let count = recorded.lock().await.len();
                    let turn_id = format!("turn-{count}");
                    if let (1, Scenario::TerminalReply { status, before_reply }) = (count, scenario) {
                        if let Some(started) = before_reply {
                            let started_id = if started == "same" { turn_id.as_str() } else { "another-turn" };
                            remote::send(&transport.outgoing, &mut send, &Control::Event { message: json!({
                                "method": "turn/started", "params": {"threadId": params["threadId"], "turn": {"id": started_id, "status": "inProgress"}}
                            }) }).await.unwrap();
                        }
                        remote::send(&transport.outgoing, &mut send, &Control::Response {
                            id, result: Some(json!({"turn":{"id":turn_id,"status":status,"items":[]}})), error: None, rpc_error: None,
                        }).await.unwrap();
                        continue;
                    }
                    if matches!(scenario, Scenario::ClosedAfterMigration) {
                        remote::send(&transport.outgoing, &mut send, &Control::Event { message: json!({
                            "method": "thread/closed", "params": {"threadId": params["threadId"]}
                        }) }).await.unwrap();
                    } else {
                        for (method,status) in [("turn/started","inProgress"),("turn/completed","completed")] {
                            remote::send(&transport.outgoing,&mut send,&Control::Event{message:json!({"method":method,"params":{"threadId":params["threadId"],"turn":{"id":turn_id,"status":status,"items":[]}}})}).await.unwrap();
                        }
                    }
                    json!({"turn":{"id":turn_id,"status":"inProgress","items":[]}})
                },
                _=>json!({}),
            };
            remote::send(&transport.outgoing,&mut send,&Control::Response{id,result:Some(response),error:None,rpc_error:None}).await.unwrap();
        }
    });
    let host=Host::new(Settings::default());
    let bench=Workbench::new(host.clone(),None).unwrap();
    bench.start();
    host.add(PairConfig{id:"peer".into(),endpoint,mode:ConnectionMode::Lan,role:Role::Initiator,peer:None,approved:true},code).await.unwrap();
    until(async || host.views().await[0].state=="connected").await;
    Fixture{host,bench,turns,controls,cancel,pending_reply}
}
#[tokio::test]
async fn native_queue_drains_without_a_webview_when_completion_precedes_response() {
    let f=fixture(Scenario::Fast).await;
    for id in ["first","second"] {f.bench.enqueue("peer".into(),json!({"id":"thread"}),item(id),None).await.unwrap();}
    until(async || f.bench.snapshot().await.queues.is_empty()).await;
    assert_eq!(f.turns.lock().await.len(),2);
    assert_eq!(f.turns.lock().await[0]["effort"],"high");
    f.cancel.cancel();f.host.shutdown().await;
}
#[tokio::test]
async fn native_queue_pauses_on_terminal_reply_without_waiting_for_completion_event() {
    for (status, reason) in [
        ("failed", "当前回合未正常完成，队列已暂停"),
        ("interrupted", "当前回合已停止，队列已暂停"),
    ] {
        let f = fixture(Scenario::TerminalReply { status, before_reply: None }).await;
        let queue_key = key("peer", "thread");
        for id in ["first", "second"] {
            f.bench.enqueue("peer".into(), json!({"id":"thread"}), item(id), None).await.unwrap();
        }
        until(async || f.bench.snapshot().await.queues[&queue_key].items[0].id == "second").await;
        {
            let state = f.bench.state.lock().await;
            let queue = &state.snapshot.queues[&queue_key];
            assert_eq!(queue.paused.as_deref(), Some(reason));
            assert_eq!(queue.items[0].status, "queued");
            assert!(!state.session("peer", "thread").unwrap().is_running());
        }
        assert_eq!(f.turns.lock().await.len(), 1);
        f.bench.resume(&queue_key, None).await.unwrap();
        until(async || f.bench.snapshot().await.queues.is_empty()).await;
        assert_eq!(f.turns.lock().await.len(), 2);
        f.cancel.cancel();
        f.host.shutdown().await;
    }
}

#[tokio::test]
async fn terminal_reply_only_clears_the_matching_started_turn() {
    for (started, running) in [("same", false), ("different", true)] {
        let f = fixture(Scenario::TerminalReply { status: "failed", before_reply: Some(started) }).await;
        f.bench.enqueue("peer".into(), json!({"id":"thread"}), item("first"), None).await.unwrap();
        until(async || f.bench.snapshot().await.queues.is_empty()).await;
        assert_eq!(f.bench.state.lock().await.session("peer", "thread").unwrap().is_running(), running, "{started}");
        f.cancel.cancel();
        f.host.shutdown().await;
    }
}

#[tokio::test]
async fn does_not_retain_approval_events_without_a_pending_read() {
    let bench = Workbench::new(Host::new(Settings::default()), None).unwrap();
    for message in [
        json!({"id": "approval", "method": "item/commandExecution/requestApproval"}),
        json!({"method": APPROVAL_RESOLVED, "params": {"id": "approval"}}),
    ] {
        bench.observe(AppEvent::Codex { device: "peer".into(), message }).await.unwrap();
    }
    assert!(bench.state.lock().await.approval_read.is_none());
}

#[tokio::test]
async fn waits_for_approval_then_continues_once() {
    let f=fixture(Scenario::Approval).await;
    f.bench.enqueue("peer".into(),json!({"id":"thread"}),item("first"),None).await.unwrap();
    until(async || f.bench.state.lock().await.session("peer", "thread").is_some_and(|session| session.blocked)).await;
    assert!(f.bench.state.lock().await.approval_read.is_none());
    assert!(f.turns.lock().await.is_empty());
    f.controls.send(Control::Event{message:json!({"method":APPROVAL_RESOLVED,"params":{"id":"approval"}})}).await.unwrap();
    until(async || f.bench.snapshot().await.queues.is_empty()).await;
    assert_eq!(f.turns.lock().await.len(),1);
    f.cancel.cancel();f.host.shutdown().await;
}
#[tokio::test]
async fn ignores_an_approval_snapshot_resolved_before_its_response() {
    let f=fixture(Scenario::StaleApproval).await;
    f.bench.enqueue("peer".into(),json!({"id":"thread"}),item("first"),None).await.unwrap();
    until(async || f.bench.snapshot().await.queues.is_empty()).await;
    assert_eq!(f.turns.lock().await.len(),1);
    f.cancel.cancel();f.host.shutdown().await;
}
#[tokio::test]
async fn invalid_approval_snapshot_releases_the_read_and_pauses_the_queue() {
    let f = fixture(Scenario::InvalidApprovalSnapshot).await;
    f.pending_reply.notify_one();
    f.bench.enqueue("peer".into(), json!({"id": "thread"}), item("first"), None).await.unwrap();
    until(async || f.bench.snapshot().await.queues[&key("peer", "thread")].paused.is_some()).await;
    let state = f.bench.state.lock().await;
    assert!(state.approval_read.is_none());
    assert_eq!(state.snapshot.queues[&key("peer", "thread")].paused.as_deref(), Some("无法确认待处理审批"));
    drop(state);
    assert!(f.turns.lock().await.is_empty());
    f.cancel.cancel();
    f.host.shutdown().await;
}

#[tokio::test]
async fn a_failed_read_cannot_pause_another_queue_with_the_same_item_id() {
    let f = fixture(Scenario::InvalidApprovalSnapshot).await;
    let target = key("peer", "thread");
    let other = key("other", "thread");
    f.bench.enqueue("other".into(), json!({"id": "thread"}), item("same"), None).await.unwrap();
    f.bench.enqueue("peer".into(), json!({"id": "thread"}), item("same"), None).await.unwrap();
    until(async || f.bench.state.lock().await.approval_read.is_some()).await;
    f.bench.remove(&target, "same", None).await.unwrap();
    f.bench.enqueue("peer".into(), json!({"id": "thread"}), item("next"), None).await.unwrap();
    f.pending_reply.notify_one();

    until(async || !f.bench.snapshot().await.queues.contains_key(&target)).await;
    assert_eq!(f.bench.snapshot().await.queues[&other].paused, None);
    assert_eq!(f.turns.lock().await.len(), 1);
    f.cancel.cancel();
    f.host.shutdown().await;
}

#[tokio::test]
async fn migrates_a_new_thread_and_its_entire_queue() {
    let f=fixture(Scenario::Fast).await;
    for id in ["first","second"] {f.bench.enqueue("peer".into(),json!({"id":"draft","relayDraft":true,"relayDraftId":"draft","cwd":"/project"}),item(id),None).await.unwrap();}
    until(async || f.bench.snapshot().await.queues.is_empty()).await;
    assert_eq!(f.turns.lock().await.len(),2);
    assert!(f.turns.lock().await.iter().all(|turn|turn["threadId"]=="created"));
    {
        let state = f.bench.state.lock().await;
        assert_eq!(state.snapshot.created[&key("peer", "draft")]["thread"]["id"], "created");
        assert!(state.session("peer", "draft").is_none());
        assert_eq!(state.session("peer", "created").unwrap().sequence, 4);
    }
    f.cancel.cancel();f.host.shutdown().await;
}
#[tokio::test]
async fn a_failed_dispatch_follows_its_queue_to_the_created_thread() {
    let f = fixture(Scenario::ClosedAfterMigration).await;
    let draft = key("peer", "draft");
    let created = key("peer", "created");
    let other = key("other", "created");
    f.bench.enqueue("other".into(), json!({"id": "created"}), item("same"), None).await.unwrap();
    f.bench.enqueue("peer".into(), json!({"id": "draft", "relayDraft": true, "relayDraftId": "draft", "cwd": "/project"}), item("same"), None).await.unwrap();

    until(async || f.bench.snapshot().await.queues.get(&created).is_some_and(|queue| queue.items[0].status == "failed")).await;
    let snapshot = f.bench.snapshot().await;
    assert!(!snapshot.queues.contains_key(&draft));
    assert_eq!(snapshot.queues[&created].items[0].error.as_deref(), Some("发送时连接已变化，请查看会话确认提交结果"));
    assert_eq!(snapshot.queues[&other].paused, None);
    assert_eq!(f.turns.lock().await.len(), 1);
    f.cancel.cancel();
    f.host.shutdown().await;
}

#[tokio::test]
async fn queue_commands_using_the_draft_key_follow_the_migrated_queue() {
    let f = fixture(Scenario::ClosedAfterMigration).await;
    let draft_key = key("peer", "draft");
    let created_key = key("peer", "created");
    let other_key = key("other", "created");
    let thread = json!({"id": "draft", "relayDraft": true, "relayDraftId": "draft", "cwd": "/project"});
    f.bench.enqueue("other".into(), json!({"id": "created"}), item("second"), None).await.unwrap();
    f.bench.enqueue("peer".into(), thread.clone(), item("first"), None).await.unwrap();
    until(async || f.bench.snapshot().await.queues.get(&created_key).is_some_and(|queue| queue.items[0].status == "failed")).await;
    f.bench.enqueue("peer".into(), thread, item("second"), None).await.unwrap();

    let archive = f.bench.call("peer", "thread/archive", json!({"threadId": "draft"})).await.unwrap_err();
    assert_eq!(archive.to_string(), "请先处理待发消息后执行此操作");
    let restored = f.bench.remove(&draft_key, "second", Some(draft_key.clone())).await.unwrap();
    assert_eq!(restored.id, "second");
    f.bench.pause(&draft_key, "先核对已发送消息".into()).await.unwrap();
    let snapshot = f.bench.snapshot().await;
    assert_eq!(snapshot.drafts[&draft_key], restored.draft);
    assert!(!snapshot.queues.contains_key(&draft_key));
    assert_eq!(snapshot.queues[&created_key].paused.as_deref(), Some("先核对已发送消息"));
    assert_eq!(snapshot.queues[&other_key].items[0].id, "second");
    assert!(snapshot.queues[&other_key].paused.is_none());

    f.bench.resume(&draft_key, None).await.unwrap();
    let snapshot = f.bench.snapshot().await;
    assert!(snapshot.queues[&created_key].paused.is_none());
    assert_eq!(snapshot.queues[&created_key].items[0].status, "failed");
    assert_eq!(f.turns.lock().await.len(), 1);
    f.cancel.cancel();
    f.host.shutdown().await;
}

#[tokio::test]
async fn unknown_submission_is_failed_and_never_replayed() {
    let f=fixture(Scenario::Lost).await;
    f.bench.enqueue("peer".into(),json!({"id":"thread"}),item("first"),None).await.unwrap();
    until(async || f.bench.snapshot().await.queues[&key("peer","thread")].items[0].status=="failed").await;
    assert!(f.bench.snapshot().await.queues[&key("peer","thread")].paused.is_some());
    assert_eq!(f.turns.lock().await.len(),1);
    f.host.shutdown().await;
}
