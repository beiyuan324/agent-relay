use crate::{host::Host, model::{conflicting_turn_ids, terminal_turn_status}, storage, AppEvent, APPROVAL_RESOLVED};
use anyhow::{anyhow, ensure, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{borrow::Cow, collections::HashMap, path::PathBuf, sync::Arc};
use tokio::sync::{broadcast, watch, Mutex, Notify};

pub fn key(device: &str, thread: &str) -> String { json!([device, thread]).to_string() }

fn completed_turn_pause(status: &str) -> Option<&'static str> {
    match status {
        "completed" => None,
        "interrupted" => Some("当前回合已停止，队列已暂停"),
        _ => Some("当前回合未正常完成，队列已暂停"),
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueuedMessage {
    pub id: String,
    pub draft: Value,
    pub input: Vec<Value>,
    pub model: String,
    pub effort: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub collaboration_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub service_tier: Option<String>,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}
#[derive(Deserialize)]
pub struct DraftTransition {
    key: String,
    expected: Value,
    next: Value,
}

#[derive(Clone, Default, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Queue {
    pub device: String,
    pub thread_id: String,
    pub thread: Value,
    pub items: Vec<QueuedMessage>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub paused: Option<String>,
}
#[derive(Clone, Default, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub revision: u64,
    pub queues: HashMap<String, Queue>,
    pub drafts: HashMap<String, Value>,
    #[serde(default)]
    pub draft_threads: HashMap<String, Value>,
    pub created: HashMap<String, Value>,
}
struct MigrationTarget<'a> {
    device: &'a str,
    thread_id: &'a str,
    thread: &'a Value,
}
impl Snapshot {
    fn migration_target(&self, queue_key: &str) -> Result<Option<MigrationTarget<'_>>> {
        let Some(record) = self.created.get(queue_key) else { return Ok(None); };
        let device = record["device"].as_str().context("会话迁移记录缺少设备标识")?;
        let thread = &record["thread"];
        let thread_id = thread["id"].as_str().context("会话迁移记录缺少会话标识")?;
        Ok(Some(MigrationTarget { device, thread_id, thread }))
    }

    fn current_queue_key<'a>(&self, queue_key: &'a str) -> Result<Cow<'a, str>> {
        Ok(match self.migration_target(queue_key)? {
            Some(target) => Cow::Owned(key(target.device, target.thread_id)),
            None => Cow::Borrowed(queue_key),
        })
    }
}
#[derive(Default)]
enum TurnActivity {
    #[default]
    Idle,
    Running(Option<String>),
}
#[derive(Default)]
struct Session { synced: bool, activity: TurnActivity, blocked: bool, sequence: u64, epoch: u64 }
impl Session {
    fn is_running(&self) -> bool { matches!(self.activity, TurnActivity::Running(_)) }

    fn reset(&mut self) {
        self.synced = false;
        self.activity = TurnActivity::Idle;
        self.blocked = false;
    }

    fn invalidate(&mut self) {
        self.reset();
        self.epoch += 1;
    }
}
struct ApprovalRead {
    device: String,
    thread_id: String,
    updates: HashMap<String, bool>,
}
impl ApprovalRead {
    fn request_id(value: &Value) -> String {
        value.as_str().map(str::to_owned).unwrap_or_else(|| value.to_string())
    }

    fn blocks_thread(request: &Value, thread_id: &str) -> bool {
        request["params"]["threadId"].as_str().is_none_or(|id| id == thread_id)
    }
}
#[derive(Default)]
struct State {
    snapshot: Snapshot,
    sessions: HashMap<String, HashMap<String, Session>>,
    approval_read: Option<ApprovalRead>,
}
impl State {
    fn session(&self, device: &str, thread: &str) -> Option<&Session> {
        self.sessions.get(device)?.get(thread)
    }

    fn session_mut(&mut self, device: &str, thread: &str) -> &mut Session {
        self.sessions.entry(device.into()).or_default().entry(thread.into()).or_default()
    }

    fn device_sessions_mut(&mut self, device: &str) -> impl Iterator<Item = &mut Session> {
        self.sessions.get_mut(device).into_iter().flat_map(HashMap::values_mut)
    }
}
pub struct Workbench {
    host: Arc<Host>,
    state: Mutex<State>,
    path: Option<PathBuf>,
    wake: Notify,
    processed: watch::Sender<u64>,
    pub events: broadcast::Sender<Snapshot>,
}
impl Workbench {
    pub fn new(host: Arc<Host>, path: Option<PathBuf>) -> Result<Arc<Self>> {
        let mut snapshot: Snapshot = match path.as_ref().map(std::fs::read) {
            Some(Ok(bytes)) => serde_json::from_slice(&bytes).context("草稿和待发消息文件损坏，原文件已保留")?,
            Some(Err(error)) if error.kind() != std::io::ErrorKind::NotFound => return Err(error.into()),
            _ => Snapshot::default(),
        };
        for queue in snapshot.queues.values_mut() {
            queue.paused = Some("已恢复待发消息，请同步会话后继续".into());
            for item in &mut queue.items {
                if item.status == "sending" {
                    item.status = "failed".into();
                    item.error = Some("上次发送结果未知，请查看会话后决定是否重试".into());
                }
            }
        }
        let (events, _) = broadcast::channel(64);
        Ok(Arc::new(Self { host, state: Mutex::new(State { snapshot, ..State::default() }), path, wake: Notify::new(), processed: watch::Sender::new(0), events }))
    }
    async fn consume_events(&self, mut events: broadcast::Receiver<AppEvent>, mut position: u64) {
        self.processed.send_replace(position);
        loop {
            position += match events.recv().await {
                Ok(event) => {
                    if let Err(error) = self.observe(event).await { self.report(error); }
                    1
                }
                Err(broadcast::error::RecvError::Lagged(skipped)) => {
                    if let Err(error) = self.pause_all("事件流已中断，请重新同步后继续").await { self.report(error); }
                    skipped
                }
                Err(broadcast::error::RecvError::Closed) => break,
            };
            self.processed.send_replace(position);
        }
    }
    pub fn start(self: &Arc<Self>) {
        let (events, position) = self.host.subscribe_from_current_position();
        let this = self.clone();
        tokio::spawn(async move { this.consume_events(events, position).await });
        let this = self.clone();
        tokio::spawn(async move {
            loop {
                this.wake.notified().await;
                while let Some(mut queue) = this.next().await {
                    if let Err(error) = this.dispatch(&mut queue).await {
                        let mut state = this.state.lock().await;
                        let Some(current) = state.snapshot.queues.get_mut(&key(&queue.device, &queue.thread_id)) else { continue; };
                        let Some(item) = current.items.first_mut().filter(|item| item.id == queue.items[0].id) else { continue; };
                        let detail = format!("{error:#}");
                        if item.status == "sending" {
                            item.status = "failed".into();
                            item.error = Some(detail.clone());
                        }
                        current.paused = Some(detail);
                        if let Err(save_error) = this.publish(&mut state) { this.report(save_error); }
                    }
                }
            }
        });
    }
    async fn synchronize_events(&self) {
        let target = self.host.published_event_position();
        self.processed.subscribe().wait_for(|position| *position >= target).await.expect("工作台仍持有事件进度");
    }
    fn report(&self, error: anyhow::Error) {
        self.host.report_diagnostic(error.to_string());
    }
    fn update_snapshot(&self, state: &mut State, rollback: Option<Snapshot>) -> Result<()> {
        state.snapshot.revision += 1;
        state.snapshot.queues.retain(|_, queue| !queue.items.is_empty());
        let saved = self.path.as_ref().map_or(Ok(()), |path| {
            storage::replace_file(path, |file| Ok(serde_json::to_writer(file, &state.snapshot)?))
                .context("无法保存草稿和待发消息")
        });
        match (saved, rollback) {
            (Err(error), Some(previous)) => {
                state.snapshot = previous;
                Err(error)
            }
            (saved, _) => {
                let _ = self.events.send(state.snapshot.clone());
                saved
            }
        }
    }
    fn commit(&self, state: &mut State, previous: Snapshot) -> Result<()> {
        self.update_snapshot(state, Some(previous))
    }
    fn publish(&self, state: &mut State) -> Result<()> {
        // 外部事件或安全暂停已经生效，保存失败仍要同步内存中的实际状态。
        self.update_snapshot(state, None)
    }
    pub async fn snapshot(&self) -> Snapshot { self.state.lock().await.snapshot.clone() }
    fn store_draft(snapshot: &mut Snapshot, draft_key: String, draft: Value, thread: Option<Value>) {
        if draft["text"].as_str().is_some_and(|text| !text.is_empty()) {
            if let Some(thread) = thread.filter(|thread| thread["relayDraft"] == true) {
                snapshot.draft_threads.insert(draft_key.clone(), thread);
            }
            if let Some(thread) = snapshot.draft_threads.get_mut(&draft_key) {
                thread["preview"] = draft["text"].clone();
            }
            snapshot.drafts.insert(draft_key, draft);
        } else {
            snapshot.drafts.remove(&draft_key);
            snapshot.draft_threads.remove(&draft_key);
        }
    }
    pub async fn save_draft(&self, draft_key: String, draft: Value, thread: Option<Value>) -> Result<()> {
        let mut state = self.state.lock().await;
        let previous = state.snapshot.clone();
        Self::store_draft(&mut state.snapshot, draft_key, draft, thread);
        self.commit(&mut state, previous)
    }
    pub async fn enqueue(&self, device: String, thread: Value, mut item: QueuedMessage, draft: Option<DraftTransition>) -> Result<Snapshot> {
        let id = thread["id"].as_str().ok_or_else(|| anyhow!("缺少会话标识"))?.to_owned();
        ensure!(item.draft["text"].as_str().is_some_and(|text| !text.trim().is_empty()) && !item.input.is_empty(), "消息不能为空");
        ensure!(item.collaboration_mode.is_none() || !item.model.is_empty(), "请选择模型后再使用协作模式");
        let mut state = self.state.lock().await;
        let queue_key = key(&device, &id);
        let (queue_key, device, id, thread) = match state.snapshot.migration_target(&queue_key)? {
            Some(target) => (key(target.device, target.thread_id), target.device.into(), target.thread_id.into(), target.thread.clone()),
            None => (queue_key, device, id, thread),
        };
        let previous=state.snapshot.clone();
        let queue = state.snapshot.queues.entry(queue_key).or_insert_with(|| Queue { device, thread_id: id, thread, ..Queue::default() });
        ensure!(!queue.items.iter().any(|row| row.id == item.id), "消息已经在队列中");
        item.status = "queued".into(); item.error = None;
        queue.items.push(item);
        if let Some(draft) = draft {
            if state.snapshot.drafts.get(&draft.key) == Some(&draft.expected) {
                Self::store_draft(&mut state.snapshot, draft.key, draft.next, None);
            }
        }
        self.commit(&mut state, previous)?;
        self.wake.notify_one();
        Ok(state.snapshot.clone())
    }
    pub async fn remove(&self, queue_key: &str, id: &str, restore_draft: Option<String>) -> Result<QueuedMessage> {
        let mut state = self.state.lock().await;
        if let Some(key) = &restore_draft {
            ensure!(!state.snapshot.drafts.contains_key(key), "输入框已有草稿，请先处理后再编辑待发消息");
        }
        let queue_key = state.snapshot.current_queue_key(queue_key)?;
        let previous = state.snapshot.clone();
        let queue = state.snapshot.queues.get_mut(queue_key.as_ref()).ok_or_else(|| anyhow!("待发消息不存在"))?;
        let index = queue.items.iter().position(|item| item.id == id).ok_or_else(|| anyhow!("待发消息不存在"))?;
        ensure!(queue.items[index].status != "sending", "消息正在发送，请先查看提交结果");
        let item = queue.items.remove(index);
        if let Some(key) = restore_draft {
            let thread = queue.thread.clone();
            Self::store_draft(&mut state.snapshot, key, item.draft.clone(), Some(thread));
        }
        self.commit(&mut state, previous)?;
        Ok(item)
    }
    pub async fn pause(&self, queue_key: &str, reason: String) -> Result<()> {
        let mut state = self.state.lock().await;
        let queue_key = state.snapshot.current_queue_key(queue_key)?;
        if let Some(queue) = state.snapshot.queues.get_mut(queue_key.as_ref()) {
            if queue.paused.as_ref() == Some(&reason) { return Ok(()); }
            queue.paused = Some(reason);
            self.publish(&mut state)?;
        }
        Ok(())
    }
    pub async fn resume(&self, queue_key: &str, retry: Option<String>) -> Result<()> {
        let mut state = self.state.lock().await;
        let queue_key = state.snapshot.current_queue_key(queue_key)?;
        let previous=state.snapshot.clone();
        let queue = state.snapshot.queues.get_mut(queue_key.as_ref()).ok_or_else(|| anyhow!("待发消息不存在"))?;
        if let Some(id) = retry {
            let item = queue.items.iter_mut().find(|item| item.id == id).ok_or_else(|| anyhow!("待发消息不存在"))?;
            ensure!(item.status == "failed", "此消息不需要重试");
            item.status = "queued".into(); item.error = None;
        }
        queue.paused = None;
        let (device, thread) = (queue.device.clone(), queue.thread_id.clone());
        self.commit(&mut state, previous)?;
        state.session_mut(&device, &thread).reset();
        self.wake.notify_one();
        Ok(())
    }
    async fn has_queue(&self, queue_key: &str) -> Result<bool> {
        let state = self.state.lock().await;
        let queue_key = state.snapshot.current_queue_key(queue_key)?;
        Ok(state.snapshot.queues.contains_key(queue_key.as_ref()))
    }
    pub async fn call(&self, device: &str, method: &str, params: Value) -> Result<Value> {
        if let Some(thread) = params["threadId"].as_str() {
            match method {
                "turn/interrupt" => self.pause(&key(device, thread), "已停止当前回合，队列已暂停".into()).await?,
                "thread/archive" | "thread/compact/start" | "review/start" | "thread/fork" => {
                    let queue_key = key(device, thread);
                    if method == "thread/archive" {
                        self.pause(&queue_key, "操作已暂停待发队列".into()).await?;
                    }
                    ensure!(!self.has_queue(&queue_key).await?, "请先处理待发消息后执行此操作");
                }
                _ => {}
            }
        }
        self.host.call(device, method, params).await
    }
    pub async fn pause_all(&self, reason: &str) -> Result<()> {
        let mut state = self.state.lock().await;
        for queue in state.snapshot.queues.values_mut() { queue.paused = Some(reason.into()); }
        for session in state.sessions.values_mut().flat_map(HashMap::values_mut) { session.invalidate(); }
        self.publish(&mut state)
    }
    async fn next(&self) -> Option<Queue> {
        let views = self.host.views().await;
        let state = self.state.lock().await;
        state.snapshot.queues.values().find(|queue| {
            queue.paused.is_none() && queue.items.first().is_some_and(|item| item.status == "queued")
                && !state.session(&queue.device, &queue.thread_id).is_some_and(|session| session.is_running() || session.blocked)
                && (queue.device == "local" || views.iter().any(|view| view.id == queue.device && view.state == "connected" && view.peer_sharing))
        }).cloned()
    }
    fn invalidate_device(state: &mut State, device: &str) -> bool {
        let mut changed = false;
        for queue in state.snapshot.queues.values_mut().filter(|queue| queue.device == device) {
            queue.paused = Some("连接已中断或共享已暂停，请同步会话后继续".into());
            changed = true;
        }
        for session in state.device_sessions_mut(device) { session.invalidate(); }
        changed
    }
    async fn observe(&self, event: AppEvent) -> Result<()> {
        let mut state = self.state.lock().await;
        let mut changed = false;
        match event {
            AppEvent::Device { device } => {
                if device.state != "connected" || !device.peer_sharing {
                    changed = Self::invalidate_device(&mut state, &device.id);
                }
            },
            AppEvent::DeviceRemoved { id } => changed = Self::invalidate_device(&mut state, &id),
            AppEvent::Codex { device, message } => {
                let method = message["method"].as_str().unwrap_or("");
                let read = state.approval_read.as_mut().filter(|read| read.device == device);
                if let Some(id) = message.get("id") {
                    if let Some(read) = read {
                        read.updates.insert(ApprovalRead::request_id(id), ApprovalRead::blocks_thread(&message, &read.thread_id));
                    }
                    return Ok(());
                }
                let params = &message["params"];
                match method {
                    APPROVAL_RESOLVED => {
                        if let Some(read) = read {
                            let id = params["id"].as_str().expect("Host 发布的审批完成事件应包含 Relay 审批编号");
                            read.updates.insert(id.into(), false);
                        }
                        for session in state.device_sessions_mut(&device) { session.blocked = false; }
                    }
                    "relay/codexExited" => {
                        for queue in state.snapshot.queues.values_mut().filter(|queue| queue.device == device) {
                            queue.paused = Some("Codex 已退出，重新接续会话后可继续队列".into());
                            changed = true;
                        }
                        for session in state.device_sessions_mut(&device) {
                            session.epoch += 1;
                            session.synced = false;
                        }
                    }
                    "turn/started" | "turn/completed" | "thread/status/changed" | "thread/closed" | "thread/archived" => {
                        let Some(thread) = params["threadId"].as_str().or_else(|| params["thread"]["id"].as_str()) else { return Ok(()); };
                        let session = state.session_mut(&device, thread);
                        let reason = match method {
                            "turn/started" | "turn/completed" | "thread/status/changed" => {
                                let turn_id = params["turn"]["id"].as_str();
                                if method == "turn/completed" && matches!(&session.activity,
                                    TurnActivity::Running(active) if conflicting_turn_ids(active.as_deref(), turn_id)) {
                                    return Ok(());
                                }
                                session.sequence += 1;
                                if method == "turn/started" {
                                    session.activity = TurnActivity::Running(turn_id.map(str::to_owned));
                                } else if method == "thread/status/changed" && params["status"]["type"] == "active" {
                                    if !session.is_running() { session.activity = TurnActivity::Running(None); }
                                } else {
                                    session.activity = TurnActivity::Idle;
                                }
                                if method == "turn/completed" {
                                    params["turn"]["status"].as_str().and_then(completed_turn_pause)
                                } else { None }
                            }
                            _ => {
                                session.synced = false;
                                session.epoch += 1;
                                Some(if method == "thread/closed" { "会话已关闭，重新接续后可继续队列" } else { "会话已归档，恢复会话后可继续队列" })
                            }
                        };
                        if let Some(reason) = reason {
                            if let Some(queue) = state.snapshot.queues.get_mut(&key(&device, thread)) {
                                queue.paused = Some(reason.into());
                                changed = true;
                            }
                        }
                    }
                    _ => return Ok(()),
                }
            },
            _ => return Ok(()),
        }
        if changed { self.publish(&mut state)?; }
        drop(state);
        self.wake.notify_one();
        Ok(())
    }
    async fn dispatch(&self, queue: &mut Queue) -> Result<()> {
        let mut queue_key = key(&queue.device, &queue.thread_id);
        let (epoch, sequence, synced) = {
            let mut state = self.state.lock().await;
            let session = state.session_mut(&queue.device, &queue.thread_id);
            (session.epoch, session.sequence, session.synced)
        };
        if !synced && queue.thread["relayDraft"] != true {
            let response = self.host.call(&queue.device, "thread/resume", json!({"threadId":queue.thread_id})).await?;
            self.synchronize_events().await;
            ensure!(response["thread"].is_object(), "会话接续返回无效数据");
            let mut state = self.state.lock().await;
            let session = state.session_mut(&queue.device, &queue.thread_id);
            ensure!(session.epoch == epoch, "连接或会话已变化，请重新读取后继续");
            if session.sequence == sequence {
                session.activity = if response["thread"]["status"]["type"] == "active" { TurnActivity::Running(None) } else { TurnActivity::Idle };
            }
            session.synced = true;
            if session.is_running() { return Ok(()); }
        }
        // 调度循环串行读取待办审批，仅保留这次读取可能覆盖的事件。
        self.state.lock().await.approval_read = Some(ApprovalRead {
            device: queue.device.clone(), thread_id: queue.thread_id.clone(), updates: HashMap::new(),
        });
        let pending = self.host.call(&queue.device, "relay/pending", json!({})).await;
        if pending.is_ok() { self.synchronize_events().await; }
        let requests = pending.and_then(|pending| {
            let requests = pending["requests"].as_array().ok_or_else(|| anyhow!("无法确认待处理审批"))?;
            Ok(requests.iter().map(|request| {
                (ApprovalRead::request_id(&request["id"]), ApprovalRead::blocks_thread(request, &queue.thread_id))
            }).collect::<HashMap<_, _>>())
        });
        let item = {
            let mut state = self.state.lock().await;
            let read = state.approval_read.take().expect("调度循环应持有这次审批读取记录");
            let mut requests = requests?;
            requests.extend(read.updates);
            let session = state.session_mut(&queue.device, &queue.thread_id);
            if requests.values().any(|&blocked| blocked) {
                session.blocked = true;
                return Ok(());
            }
            ensure!(session.epoch == epoch, "连接或会话已变化，请重新读取后继续");
            if session.is_running() { return Ok(()); }
            let Some(current) = state.snapshot.queues.get_mut(&queue_key) else { return Ok(()); };
            if current.paused.is_some() { return Ok(()); }
            let Some(item) = current.items.first_mut().filter(|item| item.id == queue.items[0].id && item.status == "queued") else { return Ok(()); };
            item.status = "sending".into();
            let item = item.clone();
            self.publish(&mut state)?;
            item
        };
        if queue.thread["relayDraft"] == true {
            let mut params = json!({"cwd":queue.thread["cwd"]});
            if !item.model.is_empty() { params["model"] = json!(item.model); }
            if let Some(project) = queue.thread.get("projectId") { params["projectId"] = project.clone(); }
            let response = self.host.call(&queue.device, "thread/start", params).await?;
            self.synchronize_events().await;
            let id = response["thread"]["id"].as_str().ok_or_else(|| anyhow!("新会话返回无效标识"))?.to_owned();
            let mut state = self.state.lock().await;
            let session = state.session(&queue.device, &queue.thread_id).expect("迁移前应存在草稿的会话状态");
            ensure!(session.epoch == epoch, "Codex 已退出，请重新读取会话确认创建结果");
            let old_key = queue_key.clone();
            queue_key = key(&queue.device, &id);
            let mut migrated = state.snapshot.queues.remove(&old_key).ok_or_else(|| anyhow!("新会话队列已移除"))?;
            migrated.thread_id = id.clone();
            migrated.thread = response["thread"].clone();
            migrated.thread["relayDraft"] = json!(false);
            migrated.thread["relayHistoryPending"] = json!(true);
            migrated.thread["relayDraftId"] = queue.thread["relayDraftId"].clone();
            state.snapshot.created.insert(old_key.clone(), json!({"device":queue.device,"from":queue.thread_id,"thread":migrated.thread,"response":response}));
            state.snapshot.draft_threads.remove(&old_key);
            // 草稿沿用 relayDraftId，与输入框在首次创建会话后的稳定标识一致。
            let threads = state.sessions.get_mut(&queue.device).expect("调度期间应存在设备的会话状态");
            let session = threads.remove(&queue.thread_id).expect("迁移前应存在草稿的会话状态");
            threads.insert(id, session);
            *queue = migrated.clone();
            state.snapshot.queues.insert(queue_key.clone(), migrated);
            self.publish(&mut state)?;
        }
        let mut params = json!({"threadId":queue.thread_id,"input":item.input});
        if !item.model.is_empty() { params["model"] = json!(item.model); }
        if !item.effort.is_empty() { params["effort"] = json!(item.effort); }
        if let Some(mode) = item.collaboration_mode {
            params["collaborationMode"] = json!({"mode":mode,"settings":{"model":item.model,"reasoning_effort":if item.effort.is_empty() { Value::Null } else { json!(item.effort) },"developer_instructions":null}});
        }
        if let Some(tier) = item.service_tier { params["serviceTier"] = json!(tier); }
        let sequence = self.state.lock().await.session_mut(&queue.device, &queue.thread_id).sequence;
        let response = self.host.call(&queue.device, "turn/start", params).await;
        self.synchronize_events().await;
        let response = response?;
        let turn_id = response["turn"]["id"].as_str().ok_or_else(|| anyhow!("未收到回合确认，请查看会话后决定是否重试"))?;
        let mut state = self.state.lock().await;
        let session = state.session_mut(&queue.device, &queue.thread_id);
        ensure!(session.epoch == epoch, "发送时连接已变化，请查看会话确认提交结果");
        let terminal = terminal_turn_status(&response["turn"]);
        if session.sequence == sequence {
            session.activity = if terminal.is_some() { TurnActivity::Idle } else { TurnActivity::Running(Some(turn_id.to_owned())) };
        } else if terminal.is_some() && matches!(&session.activity, TurnActivity::Running(Some(active)) if active == turn_id) {
            session.activity = TurnActivity::Idle;
        }
        if let Some(draft_id) = queue.thread["relayDraftId"].as_str() {
            if let Some(created) = state.snapshot.created.get_mut(&key(&queue.device, draft_id)) {
                created["thread"]["relayHistoryPending"] = json!(false);
            }
        }
        if let Some(current) = state.snapshot.queues.get_mut(&queue_key) {
            current.thread["relayHistoryPending"] = json!(false);
            current.items.retain(|row| row.id != item.id);
            if let Some(reason) = terminal.and_then(completed_turn_pause) {
                current.paused.get_or_insert_with(|| reason.into());
            }
        }
        // 已确认的消息从内存移除。保存失败作为诊断发布。
        if let Err(error) = self.publish(&mut state) { self.report(error); }
        Ok(())
    }
}

#[cfg(test)]
#[path = "workbench_tests.rs"]
mod tests;
