use super::{MailError, MessageKey};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, VecDeque},
    sync::Mutex,
};
use tokio::sync::oneshot;

const MAX_EARLY_CANCELLATIONS: usize = 64;

#[derive(Default)]
pub(crate) struct SearchRequests(Mutex<RequestState>);

#[derive(Default)]
struct RequestState {
    active: HashMap<String, Option<oneshot::Sender<()>>>,
    cancelled: VecDeque<String>,
}

pub(super) struct SearchTicket<'a> {
    requests: &'a SearchRequests,
    id: String,
    pub(super) cancelled: oneshot::Receiver<()>,
}

impl Drop for SearchTicket<'_> {
    fn drop(&mut self) {
        if let Ok(mut state) = self.requests.0.lock() {
            state.active.remove(&self.id);
        }
    }
}

impl SearchRequests {
    pub(super) fn start(&self, id: String) -> Result<SearchTicket<'_>, MailError> {
        validate_search_id(&id)?;
        let mut state = self.0.lock().map_err(|_| MailError::Inbox)?;
        if let Some(position) = state.cancelled.iter().position(|entry| entry == &id) {
            state.cancelled.remove(position);
            return Err(MailError::SearchCancelled);
        }
        if state.active.contains_key(&id) {
            return Err(MailError::InvalidSettings);
        }
        let (cancel, cancelled) = oneshot::channel();
        state.active.insert(id.clone(), Some(cancel));
        Ok(SearchTicket {
            requests: self,
            id,
            cancelled,
        })
    }

    pub(super) fn cancel(&self, id: String) -> Result<(), MailError> {
        validate_search_id(&id)?;
        let mut state = self.0.lock().map_err(|_| MailError::Inbox)?;
        if let Some(active) = state.active.get_mut(&id) {
            if let Some(cancel) = active.take() {
                let _ = cancel.send(());
            }
        } else if !state.cancelled.contains(&id) {
            // The webview can cancel before the async search command starts.
            if state.cancelled.len() == MAX_EARLY_CANCELLATIONS {
                state.cancelled.pop_front();
            }
            state.cancelled.push_back(id);
        }
        Ok(())
    }
}

fn validate_search_id(id: &str) -> Result<(), MailError> {
    if id.len() == 32 && id.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        Ok(())
    } else {
        Err(MailError::InvalidSettings)
    }
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum GmailCategory {
    Primary,
    Promotions,
    Social,
    Updates,
    Forums,
}

impl GmailCategory {
    pub(super) fn name(self) -> &'static str {
        match self {
            Self::Primary => "primary",
            Self::Promotions => "promotions",
            Self::Social => "social",
            Self::Updates => "updates",
            Self::Forums => "forums",
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SearchRequest {
    pub(super) query: String,
    pub(super) category: Option<GmailCategory>,
    pub(super) unread_only: bool,
    pub(super) oldest_first: bool,
    pub(super) cursor: Option<MessageKey>,
}

impl SearchRequest {
    pub(super) fn validate(&mut self) -> Result<(), MailError> {
        if self.query.chars().any(char::is_control)
            || self
                .cursor
                .is_some_and(|key| key.uid == 0 || key.uid_validity == 0)
        {
            return Err(MailError::InvalidSettings);
        }
        let query = self.query.trim();
        if (query.is_empty() && self.category.is_none()) || query.len() > 1024 {
            return Err(MailError::InvalidSettings);
        }
        self.query = query.to_owned();
        Ok(())
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchPage {
    pub(super) headers: Vec<super::MailHeader>,
    pub(super) next_cursor: Option<MessageKey>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cancellation_is_scoped_to_its_request_and_can_arrive_before_registration() {
        let requests = SearchRequests::default();
        let first = "1".repeat(32);
        let second = "2".repeat(32);
        let mut in_flight = requests.start(first.clone()).unwrap();
        requests.cancel(second.clone()).unwrap();
        assert!(matches!(
            requests.start(second),
            Err(MailError::SearchCancelled)
        ));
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

    #[test]
    fn rejects_multiline_queries_and_invalid_cursors() {
        let mut request = SearchRequest {
            query: "name\r\n".into(),
            category: None,
            unread_only: false,
            oldest_first: false,
            cursor: None,
        };
        assert_eq!(request.validate(), Err(MailError::InvalidSettings));
        request.query = "  name@example.test  ".into();
        request.validate().unwrap();
        assert_eq!(request.query, "name@example.test");
        request.cursor = Some(MessageKey {
            uid_validity: 1,
            uid: 0,
        });
        assert_eq!(request.validate(), Err(MailError::InvalidSettings));
    }
}
