mod credentials;

use crate::{Desktop, error};
use anyhow::{Result, ensure};
use relay_core::{ConnectionMode, PairConfig, Role, relay};
use serde_json::{Value, json};
use std::sync::Arc;
use tauri::State;

const MAX_SAVED_PAIRS: usize = 32;

pub(super) async fn restore(state: &Desktop, devices: Vec<PairConfig>) -> Result<()> {
    #[cfg(target_os = "android")]
    if devices.iter().any(|config| config.mode == ConnectionMode::Lan && config.role == Role::Responder) {
        if crate::mobile::call("lanStatus", Value::Null)? == true {
            let _ = state.host.start_listener().await;
        } else {
            state.report_diagnostic("局域网访问权限未开启，请打开设备详情授权并重新连接".into(), None).await;
        }
    }
    for config in devices {
        let code = credentials::read(&config.id).unwrap_or_default();
        state.host.add(config, code).await?;
    }
    Ok(())
}

fn ensure_pair_available(devices: &[PairConfig], id: &str) -> Result<()> {
    ensure!(!devices.iter().any(|device| device.id == id), "此配对已经添加，请在设备详情中重新连接");
    ensure!(devices.len() < MAX_SAVED_PAIRS, "最多保存 {MAX_SAVED_PAIRS} 对设备，请先移除不用的邀请");
    Ok(())
}

async fn save_new_pair(state: &Desktop, config: PairConfig, code: String) -> Result<String> {
    if config.mode == ConnectionMode::Lan {
        ensure_lan_permission().await?;
    }
    let _guard = state.mutation.lock().await;
    let id = config.id.clone();
    ensure_pair_available(&state.host.snapshot().await.devices, &id)?;
    if config.mode == ConnectionMode::Lan && config.role == Role::Responder {
        state.host.start_listener().await?;
    }
    credentials::write(&id, &code)?;
    if let Err(failure) = state.host.add(config, code).await {
        let _ = credentials::delete(&id);
        return Err(failure);
    }
    if let Err(failure) = state.save().await {
        let _ = state.host.remove(&id).await;
        let _ = credentials::delete(&id);
        return Err(failure);
    }
    #[cfg(target_os = "android")]
    crate::mobile::start_background()?;
    Ok(id)
}

async fn ensure_lan_permission() -> Result<()> {
    #[cfg(target_os = "android")]
    {
        let allowed = tauri::async_runtime::spawn_blocking(|| crate::mobile::call("lan", Value::Null)).await??;
        ensure!(allowed == true, "允许局域网访问后才能连接此电脑");
    }
    Ok(())
}

#[tauri::command]
pub(super) async fn create_invitation(state: State<'_, Arc<Desktop>>, endpoint: String, mode: ConnectionMode) -> Result<Value, String> {
    let (config, code, uri) = relay::create_invitation(&endpoint, mode).map_err(error)?;
    let id = save_new_pair(&state, config, code).await.map_err(error)?;
    Ok(json!({"id": id, "uri": uri}))
}

#[tauri::command]
pub(super) async fn join_invitation(state: State<'_, Arc<Desktop>>, uri: String) -> Result<String, String> {
    let (config, code) = relay::parse_invitation(&uri).map_err(error)?;
    save_new_pair(&state, config, code).await.map_err(error)
}

#[tauri::command]
pub(super) async fn approve_device(state: State<'_, Arc<Desktop>>, id: String) -> Result<(), String> {
    let _guard = state.mutation.lock().await;
    state.host.approve(&id).await.map_err(error)?;
    state.save().await.map_err(error)
}

#[tauri::command]
pub(super) async fn remove_device(state: State<'_, Arc<Desktop>>, id: String) -> Result<(), String> {
    let _guard = state.mutation.lock().await;
    state.host.remove(&id).await.map_err(error)?;
    let deleted = credentials::delete(&id).map_err(error);
    state.save().await.map_err(error)?;
    deleted
}

#[tauri::command]
pub(super) async fn reconnect_device(state: State<'_, Arc<Desktop>>, id: String) -> Result<(), String> {
    let _guard = state.mutation.lock().await;
    let settings = state.host.snapshot().await;
    if let Some(config) = settings.devices.iter().find(|config| config.id == id && config.mode == ConnectionMode::Lan) {
        ensure_lan_permission().await.map_err(error)?;
        if config.role == Role::Responder {
            state.host.start_listener().await.map_err(error)?;
        }
    }
    state.host.reconnect(&id).await.map_err(error)?;
    state.save().await.map_err(error)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn duplicate_and_full_pair_lists_reject_new_saves() {
        let device = |index: usize| PairConfig {
            id: index.to_string(),
            endpoint: "ws://127.0.0.1:47321".into(),
            mode: ConnectionMode::Lan,
            role: Role::Responder,
            peer: None,
            approved: false,
        };
        let mut devices: Vec<_> = (0..31).map(device).collect();
        assert!(ensure_pair_available(&devices, "31").is_ok());
        devices.push(device(31));
        assert_eq!(ensure_pair_available(&devices, "32").unwrap_err().to_string(), "最多保存 32 对设备，请先移除不用的邀请");
        assert_eq!(ensure_pair_available(&devices, "0").unwrap_err().to_string(), "此配对已经添加，请在设备详情中重新连接");
    }
}
