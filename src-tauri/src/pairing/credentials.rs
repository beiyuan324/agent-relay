use anyhow::{anyhow, Result};

#[cfg(target_os = "android")]
use {crate::mobile, serde_json::json};

#[cfg(not(target_os = "android"))]
fn entry(id: &str) -> Result<keyring::Entry> {
    keyring::Entry::new("app.agent-relay.desktop", id)
        .map_err(|_| anyhow!("无法访问系统凭据存储"))
}

pub(super) fn read(id: &str) -> Result<String> {
    #[cfg(target_os = "android")]
    {
        mobile::call("readSecret", json!({"id": id}))?
            .as_str()
            .map(str::to_owned)
            .ok_or_else(|| anyhow!("系统凭据不可用"))
    }
    #[cfg(not(target_os = "android"))]
    {
        entry(id)?.get_password().map_err(|_| anyhow!("系统凭据不可用"))
    }
}

pub(super) fn write(id: &str, code: &str) -> Result<()> {
    #[cfg(target_os = "android")]
    {
        mobile::call("writeSecret", json!({"id": id, "code": code})).map(|_| ())
    }
    #[cfg(not(target_os = "android"))]
    {
        entry(id)?.set_password(code).map_err(|_| anyhow!("无法保存配对密钥到系统凭据存储"))
    }
}

pub(super) fn delete(id: &str) -> Result<()> {
    #[cfg(target_os = "android")]
    {
        mobile::call("deleteSecret", json!({"id": id})).map(|_| ())
    }
    #[cfg(not(target_os = "android"))]
    {
        match entry(id)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err(anyhow!("设备已断开，但系统凭据删除失败，请在凭据管理器中删除此配对项")),
        }
    }
}
