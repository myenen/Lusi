use super::MailError;
use std::{
    collections::{HashMap, VecDeque},
    future::Future,
    sync::Mutex,
};
use tokio::sync::oneshot;

const MAX_EARLY_CANCELLATIONS: usize = 64;

#[derive(Default)]
pub(crate) struct SearchRequests(pub(super) RequestRegistry);

#[derive(Default)]
pub(crate) struct ReadRequests(pub(super) RequestRegistry);

#[derive(Default)]
pub(super) struct RequestRegistry(Mutex<RequestState>);

#[derive(Default)]
struct RequestState {
    active: HashMap<String, Option<oneshot::Sender<()>>>,
    cancelled: VecDeque<String>,
}

pub(super) struct RequestTicket<'a> {
    requests: &'a RequestRegistry,
    id: String,
    cancelled: oneshot::Receiver<()>,
}

impl RequestTicket<'_> {
    pub(super) async fn run<T>(
        &mut self,
        work: impl Future<Output = Result<T, MailError>>,
        cancellation: MailError,
    ) -> Result<T, MailError> {
        tokio::select! {
            biased;
            _ = &mut self.cancelled => Err(cancellation),
            result = work => result,
        }
    }
}

impl Drop for RequestTicket<'_> {
    fn drop(&mut self) {
        if let Ok(mut state) = self.requests.0.lock() {
            state.active.remove(&self.id);
        }
    }
}

impl RequestRegistry {
    pub(super) fn start(&self, id: String) -> Result<Option<RequestTicket<'_>>, MailError> {
        validate_request_id(&id)?;
        let mut state = self.0.lock().map_err(|_| MailError::Inbox)?;
        if let Some(position) = state.cancelled.iter().position(|entry| entry == &id) {
            state.cancelled.remove(position);
            return Ok(None);
        }
        if state.active.contains_key(&id) {
            return Err(MailError::InvalidSettings);
        }
        let (cancel, cancelled) = oneshot::channel();
        state.active.insert(id.clone(), Some(cancel));
        Ok(Some(RequestTicket {
            requests: self,
            id,
            cancelled,
        }))
    }

    pub(super) fn cancel(&self, id: String) -> Result<(), MailError> {
        validate_request_id(&id)?;
        let mut state = self.0.lock().map_err(|_| MailError::Inbox)?;
        if let Some(active) = state.active.get_mut(&id) {
            if let Some(cancel) = active.take() {
                let _ = cancel.send(());
            }
        } else if !state.cancelled.contains(&id) {
            // The webview can cancel before the async request command starts.
            if state.cancelled.len() == MAX_EARLY_CANCELLATIONS {
                state.cancelled.pop_front();
            }
            state.cancelled.push_back(id);
        }
        Ok(())
    }
}

fn validate_request_id(id: &str) -> Result<(), MailError> {
    if id.len() == 32 && id.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        Ok(())
    } else {
        Err(MailError::InvalidSettings)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cancellation_is_scoped_to_its_request_and_can_arrive_before_registration() {
        let requests = RequestRegistry::default();
        let first = "1".repeat(32);
        let second = "2".repeat(32);
        let mut in_flight = requests.start(first.clone()).unwrap().unwrap();
        requests.cancel(second.clone()).unwrap();
        assert!(requests.start(second).unwrap().is_none());
        assert_eq!(
            in_flight.cancelled.try_recv(),
            Err(oneshot::error::TryRecvError::Empty)
        );
        requests.cancel(first.clone()).unwrap();
        assert_eq!(in_flight.cancelled.try_recv(), Ok(()));
        assert!(matches!(
            requests.start(first.clone()),
            Err(MailError::InvalidSettings)
        ));
        drop(in_flight);
        assert!(requests.0.lock().unwrap().active.is_empty());
    }
}
