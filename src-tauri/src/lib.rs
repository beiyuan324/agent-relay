use anyhow::{anyhow, Context, Result};
use relay_core::{host::Host, relay, storage, workbench::{Workbench, QueuedMessage}, AppEvent, Settings};
use serde::Serialize;
use serde_json::Value;
use std::{collections::{HashSet, VecDeque}, io::Write, path::PathBuf, sync::{Arc, OnceLock}};
use tauri::{Emitter, Manager, State};
use tokio::sync::Mutex;

mod pairing;

#[cfg(not(target_os = "android"))]
mod tray;
#[cfg(not(target_os = "android"))]
mod updater;
#[cfg(target_os = "android")]
mod mobile;
#[cfg(target_os = "android")]
#[path = "mobile_updater.rs"]
mod updater;

static RUNTIME: OnceLock<Arc<Desktop>> = OnceLock::new();
static INITIALIZING: Mutex<()> = Mutex::const_new(());
static APP: std::sync::Mutex<Option<tauri::AppHandle>> = std::sync::Mutex::new(None);

struct Desktop {
    host: Arc<Host>,
    workbench: Arc<Workbench>,
    path: PathBuf,
    mutation: Mutex<()>,
    saved: Mutex<Option<Vec<u8>>>,
    diagnostics: Mutex<Diagnostics>,
}

#[derive(Default)]
struct Diagnostics {
    revision: u64,
    messages: VecDeque<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DiagnosticSnapshot {
    diagnostics_revision: u64,
    diagnostics: Vec<String>,
}

impl Diagnostics {
    fn record(&mut self, message: String) {
        if self.messages.len() == 100 {
            self.messages.pop_front();
        }
        self.messages.push_back(message);
        self.revision += 1;
    }

    fn snapshot(&self) -> DiagnosticSnapshot {
        DiagnosticSnapshot {
            diagnostics_revision: self.revision,
            diagnostics: self.messages.iter().cloned().collect(),
        }
    }
}

#[derive(Clone, Serialize)]
struct DiagnosticEvent {
    #[serde(flatten)]
    event: AppEvent,
    #[serde(flatten)]
    snapshot: DiagnosticSnapshot,
}

#[derive(Serialize)]
#[serde(rename_all="camelCase")]
struct Capabilities { local_execution: bool, host_sharing: bool, background_connection: bool }
#[derive(Serialize)]
#[serde(rename_all="camelCase")]
struct Snapshot {
    settings: Settings,
    devices: Vec<relay_core::DeviceView>,
    addresses: Vec<relay::Address>,
    #[serde(flatten)]
    diagnostics: DiagnosticSnapshot,
    listener_error: Option<String>,
    capabilities: Capabilities,
}
impl Desktop {
    async fn save(&self)->Result<()> {
        let mut saved=self.saved.lock().await;
        let bytes=serde_json::to_vec_pretty(&self.host.snapshot().await)?;
        if saved.as_ref()==Some(&bytes){return Ok(());}
        let path=self.path.clone();
        let bytes=tokio::task::spawn_blocking(move || -> Result<Vec<u8>> {
            storage::replace_file(&path, |file| Ok(file.write_all(&bytes)?))
                .context("无法原子保存设置，请检查目录权限")?;
            Ok(bytes)
        }).await??;
        *saved=Some(bytes); Ok(())
    }
    async fn snapshot(&self)->Snapshot {
        let settings=self.host.snapshot().await;
        let devices = self.host.views().await;
        let diagnostics = self.diagnostics.lock().await.snapshot();
        Snapshot {
            addresses: relay::addresses(settings.listen_port),
            settings, devices, diagnostics,
            listener_error: self.host.listener_error().await,
            capabilities: Capabilities {
                local_execution: !cfg!(target_os = "android"),
                host_sharing: !cfg!(target_os = "android"),
                background_connection: cfg!(target_os = "android"),
            },
        }
    }
    async fn report_diagnostic(&self, message: String, device: Option<String>) {
        let mut diagnostics = self.diagnostics.lock().await;
        diagnostics.record(message.clone());
        emit("relay:event", DiagnosticEvent {
            event: AppEvent::Diagnostic { message, device },
            snapshot: diagnostics.snapshot(),
        });
    }
}
fn error(error:anyhow::Error)->String{error.to_string()}
fn emit<T: Serialize+Clone>(name:&str,event:T) {
    #[cfg(target_os="android")]
    if !mobile::foreground() { return; }
    if let Some(app)=APP.lock().unwrap().as_ref() { let _=app.emit(name,event); }
}
async fn initialize(path:PathBuf)->Result<Arc<Desktop>> {
    let _guard=INITIALIZING.lock().await;
    if let Some(state)=RUNTIME.get() {return Ok(state.clone());}
    let mut settings=match std::fs::read(&path) {
        Ok(bytes)=>serde_json::from_slice::<Settings>(&bytes).context("设置文件损坏。原文件已保留，请修复或重命名后重新启动")?,
        Err(error)if error.kind()==std::io::ErrorKind::NotFound=>Settings::default(),
        Err(error)=>return Err(error.into()),
    };
    #[cfg(target_os="android")]
    {
        settings.sharing=false; settings.codex_path.clear();
        if settings.identity.name == "localhost" || settings.identity.name == "这台电脑" { settings.identity.name=mobile::device_name()?; }
    }
    let devices=std::mem::take(&mut settings.devices);
    let host=Host::new(settings);
    let workspace_path=if cfg!(target_os="android"){Some(path.with_file_name("workbench.json"))}else{None};
    let workbench=Workbench::new(host.clone(),workspace_path)?;
    let state=Arc::new(Desktop {host:host.clone(),workbench:workbench.clone(),path,mutation:Mutex::new(()),saved:Mutex::new(None),diagnostics:Mutex::default()});
    let mut events=host.subscribe();
    let event_state=state.clone();
    tauri::async_runtime::spawn(async move {
        let mut prompted_pairs=HashSet::new();
        loop {
            match events.recv().await {
                Ok(AppEvent::Persist)=>{
                    let _guard=event_state.mutation.lock().await;
                    if let Err(error)=event_state.save().await {
                        event_state.report_diagnostic(error.to_string(), None).await;
                    }
                },
                Ok(AppEvent::Diagnostic { message, device }) => {
                    event_state.report_diagnostic(message, device).await;
                },
                Ok(event)=>{
                    if let AppEvent::Device{device}=&event {
                        if device.state=="pending" && !device.approved && device.peer.is_some() && prompted_pairs.insert(device.id.clone()) {
                            #[cfg(not(target_os="android"))]
                            if let Some(app)=APP.lock().unwrap().as_ref() {tray::show_window(app);}
                        }
                    }
                    #[cfg(target_os="android")]
                    mobile::notify(&event);
                    emit("relay:event",event);
                },
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_))=>{
                    event_state.report_diagnostic("事件流需要重新同步，请刷新当前会话".into(), None).await;
                },
                Err(_)=>break,
            }
        }
    });
    let mut queue_events=workbench.events.subscribe();
    tauri::async_runtime::spawn(async move {
        loop {
            match queue_events.recv().await {
                Ok(snapshot)=>emit("relay:queue",snapshot),
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_))=>{
                    emit("relay:queue",workbench.snapshot().await);
                },
                Err(_)=>break,
            }
        }
    });
    state.workbench.start();
    host.start().await;
    pairing::restore(&state, devices).await?;
    RUNTIME.set(state.clone()).map_err(|_|anyhow!("应用运行时已初始化"))?;
    Ok(state)
}
#[tauri::command]
async fn snapshot(state:State<'_,Arc<Desktop>>)->Result<Snapshot,String>{Ok(state.snapshot().await)}
#[tauri::command]
async fn detect_codex()->Result<Value,String>{
    #[cfg(not(target_os="android"))] {
        let installation=tauri::async_runtime::spawn_blocking(||relay_core::discovery::detect("")).await.map_err(|_|"Codex 自动检测未完成，请重试".to_string())?.map_err(error)?;
        serde_json::to_value(installation).map_err(|error|error.to_string())
    }
    #[cfg(target_os="android")] { Err("请在执行电脑上配置 Codex".into()) }
}
#[tauri::command]
async fn codex_call(state:State<'_,Arc<Desktop>>,device:String,method:String,params:Value)->Result<Value,Value>{
    state.workbench.call(&device, &method, params).await.map_err(|failure| {
        if let Some(rpc) = failure.downcast_ref::<relay_core::CodexRpcError>() {
            serde_json::json!(rpc)
        } else {
            Value::String(error(failure))
        }
    })
}
#[tauri::command]
async fn set_sharing(state:State<'_,Arc<Desktop>>,enabled:bool)->Result<(),String>{
    if cfg!(target_os="android"){return Err("手机用于远程操作，请在执行电脑上开启共享".into());}
    let _guard=state.mutation.lock().await;
    state.host.share(enabled).await;state.save().await.map_err(error)
}
#[tauri::command]
async fn save_settings(state:State<'_,Arc<Desktop>>,codex_path:String,relay_url:String,theme:String,name:String)->Result<(),String>{
    let _guard=state.mutation.lock().await;
    state.host.update_settings(codex_path,relay_url,theme,name).await.map_err(error)?;state.save().await.map_err(error)
}
#[tauri::command]
async fn workbench_snapshot(state:State<'_,Arc<Desktop>>)->Result<relay_core::workbench::Snapshot,String>{Ok(state.workbench.snapshot().await)}
#[tauri::command]
async fn save_draft(state:State<'_,Arc<Desktop>>,key:String,draft:Value,thread:Option<Value>)->Result<(),String>{state.workbench.save_draft(key,draft,thread).await.map_err(error)}
#[tauri::command]
async fn queue_enqueue(state: State<'_, Arc<Desktop>>, device: String, thread: Value, item: QueuedMessage, draft: Option<relay_core::workbench::DraftTransition>) -> Result<relay_core::workbench::Snapshot, String> {
    state.workbench.enqueue(device, thread, item, draft).await.map_err(error)
}
#[tauri::command]
async fn queue_remove(state: State<'_, Arc<Desktop>>, key: String, id: String, restore_draft: Option<String>) -> Result<QueuedMessage, String> {
    state.workbench.remove(&key, &id, restore_draft).await.map_err(error)
}
#[tauri::command]
async fn queue_pause(state:State<'_,Arc<Desktop>>,key:String,reason:String)->Result<(),String>{state.workbench.pause(&key,reason).await.map_err(error)}
#[tauri::command]
async fn queue_resume(state:State<'_,Arc<Desktop>>,key:String,retry:Option<String>)->Result<(),String>{state.workbench.resume(&key,retry).await.map_err(error)}

#[cfg(any(target_os = "android", test))]
fn webview_mobile_action(action: &str) -> Result<(), String> {
    match action {
        "status" | "launchTarget" | "lan" | "background" | "notifications" | "battery" | "autostart" | "theme" | "share" => Ok(()),
        _ => Err("未知安卓系统操作".into()),
    }
}

#[tauri::command]
async fn mobile_action(action:String,value:Option<Value>)->Result<Value,String>{
    #[cfg(target_os="android")] {
        webview_mobile_action(&action)?;
        tauri::async_runtime::spawn_blocking(move||mobile::call(&action,value.unwrap_or(Value::Null))).await.map_err(|error|error.to_string())?.map_err(error)
    }
    #[cfg(not(target_os="android"))] { let _=(action,value);Err("此操作仅适用于安卓应用".into()) }
}
#[cfg(any(not(target_os="android"),test))]
fn settings_path(config_dir: PathBuf, platform: &str) -> PathBuf {
    let subdirectory = match platform {"windows"=>"agent-relay/Relay/config","macos"=>"app.agent-relay.Relay",_=>"relay"};
    config_dir.join(subdirectory).join("settings.json")
}
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder=tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init());
    #[cfg(not(target_os="android"))]
    let builder=builder.plugin(tauri_plugin_updater::Builder::new().build()).on_window_event(tray::on_window_event);
    #[cfg(target_os="android")]
    let builder=builder.plugin(mobile::init());
    builder.setup(|app|{
        *APP.lock().unwrap()=Some(app.handle().clone());
        #[cfg(target_os="android")]
        let state = tauri::async_runtime::block_on(mobile::initialize_runtime())?;
        #[cfg(not(target_os="android"))]
        let state = {
            let path = settings_path(app.path().config_dir().context("无法定位用户设置目录")?, std::env::consts::OS);
            tauri::async_runtime::block_on(initialize(path))?
        };
        app.manage(state);
        #[cfg(not(target_os="android"))] {
            app.manage(updater::Updates::new(app.package_info().version.to_string()));
            tray::setup(app)?;
        }
        Ok(())
    })
    .invoke_handler(tauri::generate_handler![snapshot,detect_codex,codex_call,pairing::create_invitation,pairing::join_invitation,pairing::approve_device,pairing::remove_device,pairing::reconnect_device,set_sharing,save_settings,workbench_snapshot,save_draft,queue_enqueue,queue_remove,queue_pause,queue_resume,mobile_action,updater::update_status,updater::check_for_updates,updater::download_update,updater::install_update])
    .build(tauri::generate_context!()).expect("Relay 无法启动")
    .run(|app,event|{
        #[cfg(not(target_os="android"))]
        if let tauri::RunEvent::Exit=event {
            if let Some(state)=app.try_state::<Arc<Desktop>>(){
                tauri::async_runtime::block_on(async {
                    state.host.shutdown().await;
                    let _guard=state.mutation.lock().await;
                    if let Err(error)=state.save().await {eprintln!("退出时保存设置失败：{error}");}
                });
            }
        }
        #[cfg(target_os="android")] let _=(app,event);
    });
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mobile_dispatch_keeps_native_operations_outside_the_webview() {
        for action in ["status", "launchTarget", "lan", "background", "notifications", "battery", "autostart", "theme", "share"] {
            assert!(webview_mobile_action(action).is_ok(), "{action}");
        }
        for action in ["readSecret", "writeSecret", "deleteSecret", "event", "startBackground", "dataPath", "deviceName", "lanStatus", "installUpdate"] {
            assert!(webview_mobile_action(action).is_err(), "{action}");
        }
    }

    #[test]
    fn product_version_drives_tauri_and_matches_package_metadata() {
        let package: Value = serde_json::from_str(include_str!("../../package.json")).unwrap();
        let npm_lock: Value = serde_json::from_str(include_str!("../../package-lock.json")).unwrap();
        let config: Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let version = package["version"].as_str().unwrap();
        assert_eq!(config["version"], "../package.json");
        assert_eq!(npm_lock["version"], version);
        assert_eq!(npm_lock["packages"][""]["version"], version);
        assert_eq!(env!("CARGO_PKG_VERSION"), version);
        let context: tauri::Context<tauri::Wry> = tauri::generate_context!();
        assert_eq!(context.package_info().version.to_string(), version);
    }

    #[test]
    fn settings_path_preserves_platform_layouts() {
        let root=PathBuf::from("用户 配置");
        for (platform, suffix) in [
            ("windows", "agent-relay/Relay/config/settings.json"),
            ("macos", "app.agent-relay.Relay/settings.json"),
            ("linux", "relay/settings.json"),
        ] {
            assert_eq!(settings_path(root.clone(),platform),root.join(suffix));
        }
    }

    fn desktop(path: PathBuf) -> Desktop {
        let host = Host::new(Settings::default());
        Desktop { workbench: relay_core::workbench::Workbench::new(host.clone(), None).unwrap(), host, path, mutation: Mutex::new(()),
            saved: Mutex::new(None), diagnostics: Mutex::default() }
    }

    #[tokio::test]
    async fn diagnosis_retains_the_latest_hundred_messages() {
        let directory = tempfile::tempdir().unwrap();
        let state = desktop(directory.path().join("settings.json"));
        for number in 0..103 {
            state.report_diagnostic(format!("记录 {number}"), None).await;
        }
        let snapshot = serde_json::to_value(state.snapshot().await).unwrap();
        assert_eq!(snapshot["diagnosticsRevision"], 103);
        assert_eq!(snapshot["diagnostics"], serde_json::json!((3..103).map(|number| format!("记录 {number}")).collect::<Vec<_>>()));
    }

    #[test]
    fn diagnostic_event_carries_the_native_revision_and_preserves_its_shape() {
        let mut diagnostics = Diagnostics::default();
        diagnostics.record("连接中断".into());
        diagnostics.record("连接中断".into());
        let event = DiagnosticEvent {
            event: AppEvent::Diagnostic { message: "连接中断".into(), device: Some("peer".into()) },
            snapshot: diagnostics.snapshot(),
        };
        assert_eq!(serde_json::to_value(event).unwrap(), serde_json::json!({
            "type": "diagnostic", "device": "peer", "message": "连接中断",
            "diagnosticsRevision": 2, "diagnostics": ["连接中断", "连接中断"],
        }));
    }

    #[tokio::test]
    async fn settings_save_is_atomic_and_skips_identical_snapshots() {
        let directory=tempfile::tempdir().unwrap();
        let state=desktop(directory.path().join("settings.json"));
        state.save().await.unwrap();
        let initial=std::fs::read(&state.path).unwrap();
        let timestamp=std::time::UNIX_EPOCH+std::time::Duration::from_secs(1_000_000);
        std::fs::File::options().write(true).open(&state.path).unwrap().set_modified(timestamp).unwrap();
        let before=std::fs::metadata(&state.path).unwrap().modified().unwrap();
        state.save().await.unwrap();
        assert_eq!(std::fs::metadata(&state.path).unwrap().modified().unwrap(),before);
        assert_eq!(std::fs::read(&state.path).unwrap(),initial);
        state.host.update_settings(String::new(),String::new(),"dark".into(),"Updated device".into()).await.unwrap();
        state.save().await.unwrap();
        let settings:Settings=serde_json::from_slice(&std::fs::read(&state.path).unwrap()).unwrap();
        assert_eq!(settings.identity.name,"Updated device");
        assert_eq!(settings.theme,"dark");
        assert_eq!(std::fs::read_dir(directory.path()).unwrap().count(),1);
    }

    #[tokio::test]
    async fn failed_persistence_can_be_retried_without_changing_settings() {
        let directory=tempfile::tempdir().unwrap();
        let state=desktop(directory.path().join("settings.json"));
        std::fs::create_dir(&state.path).unwrap();
        assert!(state.save().await.is_err());
        assert!(state.saved.lock().await.is_none());
        std::fs::remove_dir(&state.path).unwrap();
        state.save().await.unwrap();
        assert!(serde_json::from_slice::<Settings>(&std::fs::read(&state.path).unwrap()).is_ok());
    }
}
