#[cfg(feature = "local-executor")]
use crate::codex::Codex;
use crate::{crypto, model::*, net::{self, Transport, Wire}, pending::{PendingRequests, ReplyError}, remote, tunnel};
use anyhow::{anyhow, bail, ensure, Result};
use serde_json::Value;
use std::{collections::HashMap, sync::{Arc, Mutex as StdMutex, atomic::{AtomicBool, Ordering}}, time::{Duration, Instant}};
use tokio::{net::TcpListener, sync::{broadcast, mpsc, Mutex, RwLock, Semaphore}};
use tokio_tungstenite::tungstenite::handshake::server::{Request, Response};
use tokio_util::sync::CancellationToken;
use zeroize::Zeroizing;

struct Connection {
    outgoing: mpsc::Sender<Control>,
    pending: PendingRequests,
    ready: AtomicBool,
    cancel: CancellationToken,
    requests: Arc<Semaphore>,
}
struct Peer {
    config: RwLock<PairConfig>,
    code: Zeroizing<String>,
    view: RwLock<DeviceView>,
    cancel: CancellationToken,
    session_lock: Mutex<()>,
    connection: RwLock<Option<Arc<Connection>>>,
}
enum Reconnect {
    Backoff,
    ResetBackoff,
    Stop,
}

impl Reconnect {
    const INITIAL_DELAY_SECS: u64 = 1;
    const MAX_DELAY_SECS: u64 = 30;

    fn delay(self, backoff: &mut u64) -> Option<Duration> {
        match self {
            Self::Backoff => {}
            Self::ResetBackoff => *backoff = Self::INITIAL_DELAY_SECS,
            Self::Stop => return None,
        }
        let delay = Duration::from_secs(*backoff);
        *backoff = (*backoff * 2).min(Self::MAX_DELAY_SECS);
        Some(delay)
    }
}

#[derive(Default)]
struct Publication {
    position: u64,
    codex_sequence: u64,
}

pub struct Host {
    #[cfg(feature = "local-executor")]
    pub codex: Arc<Codex>,
    local_events: broadcast::Sender<Value>,
    listening: Mutex<bool>,
    active: AtomicBool,
    network: tokio::sync::Notify,
    events: broadcast::Sender<AppEvent>,
    publication: StdMutex<Publication>,
    settings: RwLock<Settings>,
    peers: RwLock<HashMap<String,Arc<Peer>>>,
    cancel: CancellationToken,
    listener_error: RwLock<Option<String>>,
    operations: Arc<RwLock<()>>,
}
impl Host {
    pub fn new(settings: Settings) -> Arc<Self> {
        let (events, _) = broadcast::channel(2048);
        #[cfg(feature = "local-executor")]
        let codex = Codex::new(settings.codex_path.clone());
        #[cfg(feature = "local-executor")]
        let local_events = codex.events.clone();
        #[cfg(not(feature = "local-executor"))]
        let (local_events, _) = broadcast::channel(16);
        Arc::new(Self { #[cfg(feature = "local-executor")] codex, local_events, listening: Mutex::new(false), active: AtomicBool::new(true), network: tokio::sync::Notify::new(), events, publication: StdMutex::default(),settings:RwLock::new(settings),peers:RwLock::new(HashMap::new()),cancel:CancellationToken::new(),listener_error:RwLock::new(None),operations:Arc::new(RwLock::new(()))})
    }
    pub async fn start(self: &Arc<Self>) {
        let host = self.clone();
        tokio::spawn(async move {
            let mut events = host.local_events.subscribe();
            loop {
                tokio::select! {
                    _ = host.cancel.cancelled()=>break,
                    event = events.recv()=>match event {
                        Ok(message)=>{host.codex_event("local".into(),message);},
                        Err(broadcast::error::RecvError::Lagged(_))=>host.report_diagnostic("本机事件过快，请刷新会话以同步历史".into()),
                        Err(_)=>break,
                    }
                }
            }
        });
        #[cfg(not(target_os = "android"))]
        let _ = self.start_listener().await;
    }
    pub async fn start_listener(self: &Arc<Self>) -> Result<()> {
        let mut listening = self.listening.lock().await;
        if *listening { return Ok(()); }
        let port = self.settings.read().await.listen_port;
        let listener = match TcpListener::bind(("0.0.0.0", port)).await {
            Ok(listener) => listener,
            Err(_) => {
                let message = format!("局域网端口 {port} 无法监听。请关闭占用程序后重启 Relay，异地连接仍可使用。");
                *self.listener_error.write().await = Some(message.clone());
                self.report_diagnostic(message.clone());
                bail!(message);
            }
        };
        *self.listener_error.write().await = None;
        *listening = true;
        let host=self.clone();
        tokio::spawn(async move {
            loop {
                let accepted=tokio::select!{_=host.cancel.cancelled()=>break,result=listener.accept()=>result};
                let Ok((stream,_))=accepted else {continue};
                let host=host.clone();
                tokio::spawn(async move {
                    let route=Arc::new(StdMutex::new(String::new()));
                    let capture=route.clone();
                    let config = net::websocket_config();
                    let socket=tokio::time::timeout(Duration::from_secs(10),tokio_tungstenite::accept_hdr_async_with_config(stream,move |request:&Request,response:Response| {
                        *capture.lock().unwrap_or_else(|e|e.into_inner())=request.uri().path().to_string(); Ok(response)
                    },Some(config))).await;
                    let Ok(Ok(socket))=socket else {return};
                    let path=route.lock().unwrap_or_else(|e|e.into_inner()).clone();
                    let peers:Vec<_>=host.peers.read().await.values().cloned().collect();
                    for peer in peers {
                        let cfg=peer.config.read().await.clone();
                        if !peer.code.is_empty() && cfg.mode==ConnectionMode::Lan && cfg.role==Role::Responder && crypto::routing_token(&peer.code).is_ok_and(|token| path == net::client_path(&token)) {
                            host.session(peer.clone(),net::bridge(socket,peer.cancel.child_token()),false).await;return;
                        }
                    }
                });
            }
        });
        Ok(())
    }
    pub async fn add(self: &Arc<Self>, config: PairConfig, code: String) -> Result<()> {
        let code = Zeroizing::new(code);
        let mut peers = self.peers.write().await;
        ensure!(!peers.contains_key(&config.id), "此设备邀请已经添加");
        self.install_peer(&mut peers, config, code);
        Ok(())
    }
    fn install_peer(self: &Arc<Self>, peers: &mut HashMap<String, Arc<Peer>>, config: PairConfig, code: Zeroizing<String>) {
        let initiator = config.role == Role::Initiator;
        let relayed = config.mode == ConnectionMode::Relay;
        let has_credentials = !code.is_empty();
        let mut view = DeviceView::from(&config);
        if !has_credentials {
            view.state = "credentialMissing".into();
            view.error = Some("系统凭据不可用，请取消配对后重新添加设备".into());
        } else if !initiator && !relayed {
            view.state = "waiting".into();
        }
        let peer = Arc::new(Peer {
            view: RwLock::new(view.clone()),
            config: RwLock::new(config),
            code,
            cancel: self.cancel.child_token(),
            session_lock: Mutex::new(()),
            connection: RwLock::new(None),
        });
        if let Some(previous) = peers.insert(view.id.clone(), peer.clone()) {
            previous.cancel.cancel();
        }
        self.publish_device(&view, true);
        if has_credentials && (initiator || relayed) {
            tokio::spawn(self.clone().connect_peer(peer));
        }
    }
    async fn connect_peer(self: Arc<Self>, peer: Arc<Peer>) {
        let mut backoff = Reconnect::INITIAL_DELAY_SECS;
        while !peer.cancel.is_cancelled() {
            let resumed = self.network.notified();
            tokio::pin!(resumed);
            resumed.as_mut().enable();
            if !self.active.load(Ordering::Acquire) {
                tokio::select! { _ = peer.cancel.cancelled() => break, _ = &mut resumed => {} }
                continue;
            }
            self.update(&peer, "connecting", None).await;
            let config = peer.config.read().await.clone();
            let next = match config.role {
                Role::Initiator => self.connect_to_peer(&peer, &config).await,
                Role::Responder => self.register_tunnels(&peer, &config.endpoint).await,
            };
            let Some(delay) = next.delay(&mut backoff) else { break };
            tokio::select! {
                _ = peer.cancel.cancelled() => break,
                _ = tokio::time::sleep(delay) => {},
            }
        }
    }
    async fn connect_to_peer(self: &Arc<Self>, peer: &Arc<Peer>, config: &PairConfig) -> Reconnect {
        let transport: Result<Transport> = async {
            let mut url = net::endpoint(&config.endpoint, config.mode == ConnectionMode::Relay)?;
            url.set_path(&net::client_path(&crypto::routing_token(&peer.code)?));
            net::connect(url, peer.cancel.child_token()).await
        }.await;
        match transport {
            Ok(transport) => {
                self.clone().session(peer.clone(), transport, true).await;
                Reconnect::ResetBackoff
            }
            Err(error) => {
                self.update(peer, "offline", Some(error.to_string())).await;
                Reconnect::Backoff
            }
        }
    }
    async fn register_tunnels(self: &Arc<Self>, peer: &Arc<Peer>, endpoint: &str) -> Reconnect {
        let name = self.settings.read().await.identity.name.clone();
        let (incoming, mut tunnels) = mpsc::channel::<Transport>(4);
        let host = self.clone();
        let session_peer = peer.clone();
        let accept = tokio::spawn(async move {
            while let Some(transport) = tunnels.recv().await {
                tokio::spawn(host.clone().session(session_peer.clone(), transport, false));
            }
        });
        let mut registered = false;
        let result = {
            let ready = async { registered = true; self.update(peer, "waiting", None).await; };
            tokio::select! {
                _ = peer.cancel.cancelled() => Ok(()),
                result = tunnel::register(endpoint, &peer.code, &name, incoming, ready, peer.cancel.child_token()) => result,
                _ = self.network.notified() => Err(anyhow!("网络连接状态已变化")),
            }
        };
        accept.abort();
        if peer.cancel.is_cancelled() { return Reconnect::Stop; }
        if result.as_ref().is_err_and(|error| error.is::<tunnel::RegistrationReplaced>()) {
            self.update(peer, "replaced", Some("此配对已被另一实例注册，请手动重新连接".into())).await;
            return Reconnect::Stop;
        }
        let message = result.err().map(|error| error.to_string()).unwrap_or_else(|| "中继连接已断开，正在等待重连".into());
        self.update(peer, "offline", Some(message)).await;
        if registered { Reconnect::ResetBackoff } else { Reconnect::Backoff }
    }
    // 发布外部可见的状态或事件前持有设备表读锁，与移除及替换保持同一顺序。
    fn is_current_peer(peers: &HashMap<String, Arc<Peer>>, id: &str, peer: &Arc<Peer>) -> bool {
        peers.get(id).is_some_and(|current| Arc::ptr_eq(current, peer))
    }
    async fn update(&self, peer: &Arc<Peer>, state: &str, error: Option<String>) {
        let peers = self.peers.read().await;
        let mut view = peer.view.write().await;
        if !Self::is_current_peer(&peers, &view.id, peer) { return; }
        let changed = view.state != state || view.error != error;
        view.state = state.into();
        view.error = error;
        self.publish_device(&view, changed);
    }
    async fn publish(&self, peer: &Arc<Peer>) {
        let peers = self.peers.read().await;
        let view = peer.view.read().await;
        if Self::is_current_peer(&peers, &view.id, peer) {
            self.publish_device(&view, false);
        }
    }
    fn publish_device(&self, view: &DeviceView, report_error: bool) {
        self.publish_event(AppEvent::Device { device: view.clone() });
        if let Some(error) = view.error.as_ref().filter(|_| report_error) {
            self.publish_event(AppEvent::Diagnostic { message: format!("配对 {}：{error}", view.id), device: Some(view.id.clone()) });
        }
    }
    async fn session(self:Arc<Self>,peer:Arc<Peer>,mut transport:Transport,initiator:bool) {
        let Ok(_guard)=peer.session_lock.try_lock() else{return};
        if peer.cancel.is_cancelled() || !self.active.load(Ordering::Acquire){return;}
        self.update(&peer,"handshaking",None).await;
        let result:Result<()>=async {
            let (mut send_cipher,mut receive_cipher)=tokio::select! {
                _=peer.cancel.cancelled()=>return Ok(()),
                result=tokio::time::timeout(Duration::from_secs(45),remote::handshake(&mut transport,&peer.code,initiator))=>result.map_err(|_|anyhow!("设备加密握手超时"))??,
            };
            let cfg=peer.config.read().await.clone();
            let id=cfg.id.clone();
            let (outgoing,mut outbound)=mpsc::channel::<Control>(128);
            let connection=Arc::new(Connection{outgoing,pending:PendingRequests::default(),ready:AtomicBool::new(false),cancel:peer.cancel.child_token(),requests:Arc::new(Semaphore::new(16))});
            *peer.connection.write().await=Some(connection.clone());
            let settings=self.settings.read().await;
            let hello=Control::Hello{version:CONTROL_VERSION,identity:settings.identity.clone(),approved:cfg.approved,sharing:settings.sharing};
            drop(settings);
            remote::send(&transport.outgoing,&mut send_cipher,&hello).await?;
            let wire_outgoing=transport.outgoing.clone();
            let writer_cancel=connection.cancel.clone();
            let writer_host=self.clone();let writer_connection=connection.clone();
            tokio::spawn(async move {
                loop {
                    tokio::select! {
                        _=writer_cancel.cancelled()=>break,
                        frame=outbound.recv()=>{
                            let Some(frame)=frame else{break};
                            if matches!(&frame,Control::Event{..}|Control::Response{result:Some(_),..}|Control::Response{rpc_error:Some(_),..}) && (!writer_host.settings.read().await.sharing || !writer_connection.ready.load(Ordering::Acquire)){continue;}
                            if remote::send(&wire_outgoing,&mut send_cipher,&frame).await.is_err(){writer_cancel.cancel();break;}
                        }
                    }
                }
            });
            let mut local_events=self.local_events.subscribe();
            let mut heartbeat=tokio::time::interval(Duration::from_secs(15));
            heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            let mut last=Instant::now();
            let mut hello_received=false;
            let identity_deadline=tokio::time::sleep(Duration::from_secs(15));
            tokio::pin!(identity_deadline);
            let mut assembler=remote::Assembler::default();
            loop {
                tokio::select! {
                    _=connection.cancel.cancelled()=>break,
                    _=&mut identity_deadline,if !hello_received=>bail!("设备身份交换超时，请检查另一台电脑的 Relay 状态"),
                    _=heartbeat.tick()=>{
                        ensure!(last.elapsed()<Duration::from_secs(50),"设备心跳超时");
                        connection.outgoing.try_send(Control::Ping).map_err(|_|anyhow!("设备发送队列已满"))?;
                    }
                    event=local_events.recv()=>{
                        match event {
                            Ok(message) if connection.ready.load(Ordering::Acquire) && self.settings.read().await.sharing=>{
                                connection.outgoing.try_send(Control::Event{message}).map_err(|_|anyhow!("事件流背压超限"))?;
                            },
                            Err(broadcast::error::RecvError::Lagged(_))=>bail!("事件流背压超限，请重连并刷新会话"),
                            _=>{}
                        }
                    }
                    incoming=transport.incoming.recv()=>{
                        let bytes=match incoming {
                            Some(Wire::Binary(bytes))=>bytes,
                            Some(Wire::Close(4404))=>bail!("中继未找到邀请电脑，请确认邀请电脑正在运行 Relay 且使用同一配对链接"),
                            _=>bail!("设备连接已断开"),
                        };
                        let plaintext=receive_cipher.open(&bytes)?;
                        let control=assembler.consume(serde_json::from_slice(&plaintext)?)?;
                        last=Instant::now();
                        let Some(control)=control else{continue};
                        match control {
                            Control::Hello{version,identity,approved,sharing}=>{
                                ensure!(!hello_received && version==CONTROL_VERSION,"控制协议版本或顺序不兼容");
                                ensure!(uuid::Uuid::parse_str(&identity.id).is_ok() && !identity.name.trim().is_empty() && identity.name.len()<=200,"设备身份无效");
                                ensure!(identity.id!=self.settings.read().await.identity.id,"不能连接本机");
                                let mut config=peer.config.write().await;
                                if let Some(expected)=config.peer.as_ref(){ensure!(expected.id==identity.id,"配对设备身份已改变，请重新配对");}
                                config.peer=Some(identity.clone());
                                let mut view=peer.view.write().await;view.peer=Some(identity);view.peer_approved=approved;view.peer_sharing=sharing;view.approved=config.approved;
                                view.state=if config.approved && approved{"connected"}else{"pending"}.into();
                                connection.ready.store(config.approved && approved,Ordering::Release);
                                hello_received=true;drop(config);drop(view);
                                self.publish_event(AppEvent::Persist);
                                self.publish(&peer).await;
                            }
                            Control::Trust{approved}=>{
                                ensure!(hello_received,"缺少设备身份");
                                let local=peer.config.read().await.approved;
                                let mut view=peer.view.write().await;view.peer_approved=approved;view.state=if local&&approved{"connected"}else{"pending"}.into();
                                connection.ready.store(local&&approved,Ordering::Release);drop(view);self.publish(&peer).await;
                            }
                            Control::Sharing{enabled}=>{
                                ensure!(hello_received,"缺少设备身份");peer.view.write().await.peer_sharing=enabled;self.publish(&peer).await;
                                if !enabled {
                                    connection.pending.fail_all("对方已暂停共享；请重新读取会话确认提交状态");
                                }
                            }
                            Control::Request{id:request_id,method,params}=>{
                                ensure!(connection.ready.load(Ordering::Acquire),"设备尚未获得双方确认");
                                if !self.settings.read().await.sharing {
                                    connection.outgoing.try_send(Control::Response{id:request_id,result:None,error:Some("此电脑已暂停共享".into()),rpc_error:None}).map_err(|_|anyhow!("设备请求队列已满"))?;continue;
                                }
                                let permit=connection.requests.clone().try_acquire_owned();
                                let Ok(permit)=permit else{
                                    connection.outgoing.try_send(Control::Response{id:request_id,result:None,error:Some("执行电脑当前请求过多，请稍后重试".into()),rpc_error:None}).map_err(|_|anyhow!("设备请求队列已满"))?;
                                    continue;
                                };
                                let host=self.clone();let connection=connection.clone();
                                tokio::spawn(async move {
                                    let _permit=permit;
                                    // Finish accepted calls even if the peer disconnects, so local
                                    // approval and turn bookkeeping reaches a consistent state.
                                    let _operation=host.operations.read().await;
                                    let result=host.local_call(&method,params).await;
                                    if connection.cancel.is_cancelled() || !host.settings.read().await.sharing || !connection.ready.load(Ordering::Acquire){return;}
                                    let frame = match result {
                                        Ok(value) => Control::Response { id: request_id, result: Some(value), error: None, rpc_error: None },
                                        Err(error) => Control::Response {
                                            id: request_id, result: None, error: Some(format!("{error:#}")),
                                            rpc_error: error.downcast_ref::<CodexRpcError>().cloned(),
                                        },
                                    };
                                    let _=connection.outgoing.send(frame).await;
                                });
                            }
                            Control::Response{id:request_id,result,error,rpc_error}=>{
                                ensure!(connection.ready.load(Ordering::Acquire),"设备尚未获得双方确认");
                                connection.pending.resolve(&request_id, || match (rpc_error, error) {
                                    (Some(error), _) => Err(ReplyError::Codex(error)),
                                    (None, Some(error)) => Err(ReplyError::Relay(error)),
                                    (None, None) => Ok(result.unwrap_or(Value::Null)),
                                });
                            }
                            Control::Event{message}=>{
                                let peers = self.peers.read().await;
                                if !Self::is_current_peer(&peers, &id, &peer) { break; }
                                ensure!(connection.ready.load(Ordering::Acquire) && peer.view.read().await.peer_sharing,"设备未共享");
                                ensure!(message.is_object(), "设备事件格式无效");
                                self.codex_event(id.clone(),message);
                            }
                            Control::Ping=>{connection.outgoing.try_send(Control::Pong).map_err(|_|anyhow!("设备发送队列已满"))?;}
                            Control::Pong=>{}
                            Control::Fragment{..}=>unreachable!(),
                        }
                    }
                }
            }
            Ok(())
        }.await;
        if let Some(connection)=peer.connection.write().await.take(){
            connection.ready.store(false,Ordering::Release);connection.cancel.cancel();
            connection.pending.fail_all("设备已断开；不会自动重发，请刷新会话确认提交状态");
        }
        let mut view=peer.view.write().await;view.peer_approved=false;view.peer_sharing=false;drop(view);
        let error=result.err().map(|error|error.to_string());
        if !peer.cancel.is_cancelled() && peer.view.read().await.state!="replaced"{self.update(&peer,"offline",error).await;}
    }
    pub async fn prepare_update(&self)->Result<tokio::sync::OwnedRwLockWriteGuard<()>> {
        let guard=self.operations.clone().try_write_owned().map_err(|_|anyhow!("还有设备请求正在处理，请稍后安装更新"))?;
        #[cfg(feature = "local-executor")]
        ensure!(!self.codex.has_pending_work().await,"本机还有运行中的回合或待处理审批，请完成后再安装更新");
        Ok(guard)
    }
    pub async fn call(&self,device:&str,method:&str,params:Value)->Result<Value>{
        let _operation=self.operations.read().await;
        ensure!(self.active.load(Ordering::Acquire),"后台连接已停止，请打开 Relay 后重试");
        if device=="local"{return self.local_call(method,params).await;}
        let peer=self.peers.read().await.get(device).cloned().ok_or_else(||anyhow!("设备不存在"))?;
        let connection=peer.connection.read().await.clone().ok_or_else(||anyhow!("设备未连接"))?;
        ensure!(connection.ready.load(Ordering::Acquire),"需要双方确认配对");
        ensure!(peer.view.read().await.peer_sharing,"对方已暂停共享");
        let pending = connection.pending.register_bounded(128).ok_or_else(|| anyhow!("等待中的设备请求过多"))?;
        let frame = Control::Request { id: pending.id().into(), method: method.into(), params };
        ensure!(matches!(tokio::time::timeout(Duration::from_secs(10), connection.outgoing.send(frame)).await,
            Ok(Ok(()))), "设备请求未能发送");
        match tokio::time::timeout(Duration::from_secs(100), pending.response()).await {
            Ok(Ok(value)) => value.map_err(anyhow::Error::from),
            _ => bail!("设备请求超时或中断；不会自动重发，请刷新会话确认提交结果"),
        }
    }
    pub async fn approve(&self,id:&str)->Result<()> {
        let peer=self.peers.read().await.get(id).cloned().ok_or_else(||anyhow!("设备不存在"))?;
        ensure!(peer.view.read().await.peer.is_some(),"请等待对方连接并显示设备身份");
        peer.config.write().await.approved=true;
        let mut view=peer.view.write().await;view.approved=true;view.state=if view.peer_approved{"connected"}else{"pending"}.into();
        if let Some(connection)=peer.connection.read().await.as_ref(){connection.ready.store(view.peer_approved,Ordering::Release);if connection.outgoing.try_send(Control::Trust{approved:true}).is_err(){connection.cancel.cancel();}}
        drop(view);
        self.publish(&peer).await;
        Ok(())
    }
    pub async fn remove(&self, id: &str) -> Result<()> {
        let mut peers = self.peers.write().await;
        if let Some(peer) = peers.remove(id) {
            peer.cancel.cancel();
            self.publish_event(AppEvent::DeviceRemoved { id: id.into() });
        }
        Ok(())
    }
    pub async fn reconnect(self: &Arc<Self>, id: &str) -> Result<()> {
        let mut peers = self.peers.write().await;
        let peer = peers.get(id).ok_or_else(|| anyhow!("设备不存在"))?;
        ensure!(!peer.code.is_empty(), "系统凭据不可用，请重新配对");
        let config = peer.config.read().await.clone();
        let code = peer.code.clone();
        self.install_peer(&mut peers, config, code);
        Ok(())
    }
    pub async fn snapshot(&self)->Settings {
        let mut settings=self.settings.read().await.clone();
        let peers:Vec<_>=self.peers.read().await.values().cloned().collect();
        settings.devices.clear();for peer in peers{settings.devices.push(peer.config.read().await.clone());}
        settings.devices.sort_by(|a,b|a.id.cmp(&b.id));settings
    }
    pub async fn has_paired_devices(&self) -> bool {
        !self.peers.read().await.is_empty()
    }
    pub async fn views(&self)->Vec<DeviceView> {
        let peers:Vec<_>=self.peers.read().await.values().cloned().collect();
        let mut views=Vec::new();for peer in peers{views.push(peer.view.read().await.clone());}views.sort_by(|a,b|a.id.cmp(&b.id));views
    }
    pub async fn update_settings(&self,codex_path:String,relay_url:String,theme:String,name:String)->Result<()> {
        ensure!(matches!(theme.as_str(),"system"|"light"|"dark"),"外观设置无效");
        ensure!(!name.trim().is_empty() && name.len()<=200,"设备名称无效");
        if !relay_url.is_empty(){net::endpoint(&relay_url,true)?;}
        let mut settings=self.settings.write().await;
        let changed=settings.codex_path!=codex_path;
        settings.codex_path=codex_path.clone();settings.relay_url=relay_url;settings.theme=theme;settings.identity.name=name.trim().into();drop(settings);
        #[cfg(feature = "local-executor")]
        if changed{self.codex.set_path(codex_path).await;}
        #[cfg(not(feature = "local-executor"))]
        let _ = changed;
        Ok(())
    }
    pub async fn share(&self,enabled:bool) {
        let enabled = enabled && cfg!(feature = "local-executor");
        self.settings.write().await.sharing=enabled;
        let peers:Vec<_>=self.peers.read().await.values().cloned().collect();
        for peer in peers {
            if let Some(connection)=peer.connection.read().await.as_ref(){
                if connection.outgoing.try_send(Control::Sharing{enabled}).is_err(){connection.cancel.cancel();}
            }
        }
    }
    pub fn subscribe(&self) -> broadcast::Receiver<AppEvent> {
        self.events.subscribe()
    }
    pub(crate) fn subscribe_from_current_position(&self) -> (broadcast::Receiver<AppEvent>, u64) {
        let publication = self.publication.lock().expect("事件发布锁已损坏");
        (self.subscribe(), publication.position)
    }
    pub(crate) fn published_event_position(&self) -> u64 {
        self.publication.lock().expect("事件发布锁已损坏").position
    }
    pub(crate) fn report_diagnostic(&self, message: String) {
        self.publish_event(AppEvent::Diagnostic { message, device: None });
    }
    fn codex_event(&self, device: String, message: Value) {
        match message["method"].as_str() {
            // 已发布的旧版 Relay 在完成事件之后还会转发 Codex 的原始编号。
            Some(CODEX_REQUEST_RESOLVED) => return,
            Some(APPROVAL_RESOLVED) if message.get("id").is_some()
                || message["params"]["id"].as_str().is_none_or(str::is_empty) => return,
            _ => {}
        }
        self.publish_event(AppEvent::Codex { device, message });
    }
    fn publish_event(&self, mut event: AppEvent) {
        // 订阅位置与发送顺序使用同一把锁，界面的 Codex 序列仍单独连续编号。
        let mut publication = self.publication.lock().expect("事件发布锁已损坏");
        if let AppEvent::Codex { message, .. } = &mut event {
            publication.codex_sequence += 1;
            message["relaySequence"] = serde_json::json!(publication.codex_sequence);
        }
        if self.events.send(event).is_ok() {
            publication.position += 1;
        }
    }
    pub async fn set_active(&self, active: bool) {
        if self.active.swap(active, Ordering::AcqRel)==active {return;}
        if !active {
            for peer in self.peers.read().await.values() {
                if let Some(connection)=peer.connection.read().await.as_ref(){connection.cancel.cancel();}
            }
        }
        self.network.notify_waiters();
    }
    pub async fn listener_error(&self)->Option<String>{self.listener_error.read().await.clone()}
    async fn local_call(&self, method: &str, params: Value) -> Result<Value> {
        #[cfg(feature = "local-executor")]
        { self.codex.call(method, params).await }
        #[cfg(not(feature = "local-executor"))]
        { let _ = (method, params); bail!("此设备仅用于远程操作，请选择执行电脑") }
    }
    pub async fn shutdown(&self){
        self.cancel.cancel();
        #[cfg(feature = "local-executor")]
        self.codex.shutdown().await;
    }
}


#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reconnect_delay_is_bounded_and_resets_after_a_successful_attempt() {
        let mut backoff = Reconnect::INITIAL_DELAY_SECS;
        for seconds in [1, 2, 4, 8, 16, 30, 30] {
            assert_eq!(Reconnect::Backoff.delay(&mut backoff), Some(Duration::from_secs(seconds)));
        }
        assert_eq!(Reconnect::ResetBackoff.delay(&mut backoff), Some(Duration::from_secs(1)));
        assert_eq!(Reconnect::Backoff.delay(&mut backoff), Some(Duration::from_secs(2)));
        assert_eq!(Reconnect::Stop.delay(&mut backoff), None);
    }

    #[test]
    fn codex_events_are_received_in_sequence_order() {
        const PRODUCERS: usize = 8;
        const EVENTS_PER_PRODUCER: usize = 128;
        let host = Host::new(Settings::default());
        let mut receiver = host.subscribe();
        let start = std::sync::Barrier::new(PRODUCERS);
        std::thread::scope(|scope| {
            for producer in 0..PRODUCERS {
                let (host, start) = (&host, &start);
                scope.spawn(move || {
                    start.wait();
                    for index in 0..EVENTS_PER_PRODUCER {
                        host.codex_event(producer.to_string(), serde_json::json!({"params": {"index": index}}));
                    }
                });
            }
        });
        let published = host.published_event_position();
        assert_eq!(published, (PRODUCERS * EVENTS_PER_PRODUCER) as u64);
        for expected in 1..=published {
            let AppEvent::Codex { message, .. } = receiver.try_recv().unwrap() else { panic!("预期收到 Codex 事件"); };
            assert_eq!(message["relaySequence"], expected);
        }
    }

    #[test]
    fn older_peer_approval_events_only_publish_the_relay_id() {
        let host = Host::new(Settings::default());
        let mut receiver = host.subscribe();
        host.codex_event("peer".into(), serde_json::json!({
            "method": "serverRequest/resolved", "params": {"requestId": "approval", "threadId": "thread"}
        }));
        host.codex_event("peer".into(), serde_json::json!({
            "method": "relay/approvalResolved", "params": {"requestId": "approval"}
        }));
        host.codex_event("peer".into(), serde_json::json!({
            "id": "unexpected-request-id", "method": "relay/approvalResolved", "params": {"id": "approval"}
        }));
        assert!(matches!(receiver.try_recv(), Err(broadcast::error::TryRecvError::Empty)));

        host.codex_event("peer".into(), serde_json::json!({
            "method": "relay/approvalResolved", "params": {"id": "approval"}
        }));
        let AppEvent::Codex { device, message } = receiver.try_recv().unwrap() else { panic!("预期收到设备审批完成事件"); };
        assert_eq!(device, "peer");
        assert_eq!(message["params"]["id"], "approval");
        assert_eq!(message["relaySequence"], 1);
    }

    #[test]
    fn publication_cursor_tracks_broadcast_positions_without_changing_codex_numbering() {
        let host = Host::new(Settings::default());
        host.report_diagnostic("没有订阅者".into());
        assert_eq!(host.published_event_position(), 0);
        let _existing = host.subscribe();
        host.report_diagnostic("较早的事件".into());
        let (mut receiver, position) = host.subscribe_from_current_position();
        assert_eq!(position, 1);
        assert!(matches!(receiver.try_recv(), Err(broadcast::error::TryRecvError::Empty)));

        host.report_diagnostic("当前诊断".into());
        host.codex_event("local".into(), serde_json::json!({"method": "turn/started"}));
        assert_eq!(host.published_event_position(), 3);
        assert!(matches!(receiver.try_recv().unwrap(), AppEvent::Diagnostic { .. }));
        let AppEvent::Codex { message, .. } = receiver.try_recv().unwrap() else { panic!("预期收到 Codex 事件"); };
        assert_eq!(message["relaySequence"], 1);
    }

    #[tokio::test]
    async fn explicit_settings_mutations_only_publish_device_changes() {
        let host = Host::new(Settings::default());
        let (mut config, _, _) = crate::relay::create_invitation("ws://127.0.0.1:47321", ConnectionMode::Lan).unwrap();
        config.peer = Some(Identity::default());
        let id = config.id.clone();
        host.add(config, String::new()).await.unwrap();
        let mut events = host.subscribe();

        host.update_settings(String::new(), String::new(), "dark".into(), "执行电脑".into()).await.unwrap();
        host.share(true).await;
        assert!(matches!(events.try_recv(), Err(broadcast::error::TryRecvError::Empty)));

        host.approve(&id).await.unwrap();
        assert!(matches!(events.try_recv(), Ok(AppEvent::Device { device }) if device.id == id && device.approved));
        host.remove(&id).await.unwrap();
        assert!(matches!(events.try_recv(), Ok(AppEvent::DeviceRemoved { id: removed }) if removed == id));
        assert!(matches!(events.try_recv(), Err(broadcast::error::TryRecvError::Empty)));
    }

    #[tokio::test]
    async fn restored_devices_count_even_when_their_credentials_are_missing() {
        let host = Host::new(Settings::default());
        assert!(!host.has_paired_devices().await);
        let (config, _, _) = crate::relay::create_invitation("ws://127.0.0.1:47321", ConnectionMode::Lan).unwrap();
        let id = config.id.clone();
        host.add(config, String::new()).await.unwrap();
        assert!(host.has_paired_devices().await);
        assert_eq!(host.views().await[0].state, "credentialMissing");
        host.remove(&id).await.unwrap();
        assert!(!host.has_paired_devices().await);
    }

    #[tokio::test]
    async fn concurrent_adds_accept_the_pair_once() {
        let host = Host::new(Settings::default());
        let (config, _, _) = crate::relay::create_invitation("ws://127.0.0.1:47321", ConnectionMode::Lan).unwrap();
        let guard = host.peers.write().await;
        let mut first = Box::pin(host.add(config.clone(), String::new()));
        let mut second = Box::pin(host.add(config, String::new()));
        assert!(futures_util::poll!(&mut first).is_pending());
        assert!(futures_util::poll!(&mut second).is_pending());
        drop(guard);

        let (first, second) = tokio::join!(first, second);
        assert_ne!(first.is_ok(), second.is_ok());
        assert_eq!(host.views().await.len(), 1);
    }

    #[tokio::test]
    async fn reconnect_keeps_the_pair_and_ignores_updates_from_the_retired_peer() {
        let host = Host::new(Settings::default());
        let (config, code, _) = crate::relay::create_invitation("ws://127.0.0.1:47321", ConnectionMode::Lan).unwrap();
        let id = config.id.clone();
        host.add(config, code).await.unwrap();
        let previous = host.peers.read().await[&id].clone();
        let mut events = host.subscribe();

        host.reconnect(&id).await.unwrap();
        assert!(previous.cancel.is_cancelled());
        let view = host.views().await;
        assert_eq!(view.len(), 1);
        assert_eq!(view[0].id, id);
        assert_eq!(view[0].state, "waiting");
        assert!(matches!(events.try_recv(), Ok(AppEvent::Device { device }) if device.id == id && device.state == "waiting"));
        host.update(&previous, "offline", Some("旧连接已经结束".into())).await;
        assert!(matches!(events.try_recv(), Err(broadcast::error::TryRecvError::Empty)));
    }

    #[tokio::test]
    async fn cancelled_remote_request_releases_slot_before_or_after_send() {
        let host = Host::new(Settings::default());
        let (config, code, _) = crate::relay::create_invitation("ws://127.0.0.1:47321", ConnectionMode::Lan).unwrap();
        let device = config.id.clone();
        host.add(config, code).await.unwrap();
        let peer = host.peers.read().await[&device].clone();
        let (outgoing, mut frames) = mpsc::channel(1);
        let connection = Arc::new(Connection {
            outgoing,
            pending: PendingRequests::default(),
            ready: AtomicBool::new(true),
            cancel: peer.cancel.child_token(),
            requests: Arc::new(Semaphore::new(16)),
        });
        *peer.connection.write().await = Some(connection.clone());
        peer.view.write().await.peer_sharing = true;

        for wait_to_send in [true, false] {
            if wait_to_send {
                connection.outgoing.try_send(Control::Ping).ok().unwrap();
            }
            let mut call = Box::pin(host.call(&device, "thread/read", Value::Null));
            assert!(futures_util::poll!(&mut call).is_pending());
            assert!(!connection.pending.is_empty());
            drop(call);
            assert!(connection.pending.is_empty(), "仍有等待项，wait_to_send={wait_to_send}");
            let frame = frames.try_recv().unwrap();
            assert!(match frame {
                Control::Ping => wait_to_send,
                Control::Request { .. } => !wait_to_send,
                _ => false,
            });
            assert!(frames.try_recv().is_err());
        }
    }
}
