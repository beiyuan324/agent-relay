use serde_json::Value;
use std::{collections::HashMap, sync::{Mutex, MutexGuard}};
use tokio::sync::oneshot;

#[derive(Debug, PartialEq)]
pub(crate) enum ReplyError {
    Relay(String),
    Codex(crate::model::CodexRpcError),
}

impl From<ReplyError> for anyhow::Error {
    fn from(error: ReplyError) -> Self {
        match error {
            ReplyError::Relay(message) => anyhow::Error::msg(message),
            ReplyError::Codex(error) => anyhow::Error::new(error),
        }
    }
}

pub(crate) type Reply = Result<Value, ReplyError>;
type Waiters = HashMap<String, oneshot::Sender<Reply>>;

#[derive(Default)]
pub(crate) struct PendingRequests {
    waiters: Mutex<Waiters>,
}

pub(crate) struct PendingRequest<'a> {
    owner: &'a PendingRequests,
    id: String,
    receiver: oneshot::Receiver<Reply>,
}

impl PendingRequests {
    fn waiters(&self) -> MutexGuard<'_, Waiters> {
        self.waiters.lock().unwrap_or_else(|error| error.into_inner())
    }

    #[cfg(feature = "local-executor")]
    pub(crate) fn register(&self) -> PendingRequest<'_> {
        self.insert(&mut self.waiters())
    }

    pub(crate) fn register_bounded(&self, capacity: usize) -> Option<PendingRequest<'_>> {
        let mut waiters = self.waiters();
        (waiters.len() < capacity).then(|| self.insert(&mut waiters))
    }

    fn insert(&self, waiters: &mut Waiters) -> PendingRequest<'_> {
        let id = uuid::Uuid::new_v4().to_string();
        let (sender, receiver) = oneshot::channel();
        waiters.insert(id.clone(), sender);
        PendingRequest { owner: self, id, receiver }
    }

    pub(crate) fn resolve(&self, id: &str, reply: impl FnOnce() -> Reply) {
        let waiter = self.waiters().remove(id);
        if let Some(waiter) = waiter {
            let _ = waiter.send(reply());
        }
    }

    pub(crate) fn fail_all(&self, message: &str) {
        for (_, waiter) in self.waiters().drain() {
            let _ = waiter.send(Err(ReplyError::Relay(message.to_owned())));
        }
    }

    #[cfg(any(feature = "local-executor", test))]
    pub(crate) fn is_empty(&self) -> bool {
        self.waiters().is_empty()
    }
}

impl PendingRequest<'_> {
    pub(crate) fn id(&self) -> &str {
        &self.id
    }

    pub(crate) async fn response(mut self) -> Result<Reply, oneshot::error::RecvError> {
        (&mut self.receiver).await
    }
}

impl Drop for PendingRequest<'_> {
    fn drop(&mut self) {
        self.owner.waiters().remove(&self.id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn capacity_recovers_and_replies_are_delivered_once() {
        let pending = PendingRequests::default();
        let first = pending.register_bounded(2).unwrap();
        let second = pending.register_bounded(2).unwrap();
        assert!(pending.register_bounded(2).is_none());

        let cancelled = first.id().to_owned();
        drop(first);
        let third = pending.register_bounded(2).unwrap();
        pending.resolve(&cancelled, || panic!("已取消的请求不应解析迟到的结果"));
        pending.resolve(third.id(), || Ok(Value::Bool(true)));
        pending.resolve(third.id(), || panic!("同一请求只接收一次回复"));
        pending.fail_all("连接结束");

        assert_eq!(third.response().await.unwrap(), Ok(Value::Bool(true)));
        assert_eq!(second.response().await.unwrap(), Err(ReplyError::Relay("连接结束".into())));
        assert!(pending.is_empty());
    }
}
