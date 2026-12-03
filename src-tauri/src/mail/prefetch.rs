use super::{
    database, imap, storage, stored_connection, AccountId, MailError, MailHeader, MailOperations,
    MessageKey,
};
use std::time::Duration;
use tauri::{AppHandle, Manager};
use tokio::{
    sync::watch,
    time::{sleep, timeout},
};

const BODY_WINDOW: usize = 20;
const QUIET_START: Duration = Duration::from_millis(250);
const CREDENTIAL_TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Clone, Debug, PartialEq, Eq)]
struct Batch {
    account_id: AccountId,
    keys: Vec<MessageKey>,
}

impl Batch {
    fn new(account_id: AccountId, headers: &[MailHeader]) -> Option<Self> {
        // The Inbox snapshot is ordered by most recently added UID.
        let keys: Vec<_> = headers
            .iter()
            .take(BODY_WINDOW)
            .map(|header| header.key)
            .collect();
        (!keys.is_empty()).then_some(Self { account_id, keys })
    }
}

#[derive(Default)]
pub(crate) struct InboxPrefetch(watch::Sender<Option<Batch>>);

impl InboxPrefetch {
    pub(super) fn request(&self, account_id: AccountId, headers: &[MailHeader]) {
        self.0.send_if_modified(|current| {
            let next = Batch::new(account_id, headers);
            if *current == next {
                return false;
            }
            *current = next;
            true
        });
    }

    pub(super) fn keep_only(&self, account_id: Option<AccountId>) {
        self.0.send_if_modified(|current| {
            if current
                .as_ref()
                .is_some_and(|batch| Some(batch.account_id) != account_id)
            {
                *current = None;
                return true;
            }
            false
        });
    }

    fn retry_on_next_sync(&self, batch: &Batch) {
        self.0.send_if_modified(|current| {
            if current.as_ref() != Some(batch) {
                return false;
            }
            *current = None;
            true
        });
    }
}

pub(crate) async fn run(app: AppHandle) {
    let worker = app.state::<InboxPrefetch>();
    let mut requests = worker.0.subscribe();
    loop {
        let batch = requests.borrow_and_update().clone();
        if let Some(batch) = batch {
            let result = tokio::select! {
                biased;
                _ = requests.changed() => continue,
                result = fetch(&app, &batch) => result,
            };
            if result.is_err() {
                worker.retry_on_next_sync(&batch);
            }
        }
        if requests.changed().await.is_err() {
            return;
        }
    }
}

async fn fetch(app: &AppHandle, batch: &Batch) -> Result<(), MailError> {
    sleep(QUIET_START).await;
    let id = batch.account_id;
    let operations = app.state::<MailOperations>();
    let mut mailbox = None;
    for &key in &batch.keys {
        // Give queued foreground work a turn before starting another IMAP read.
        drop(operations.mailbox.lock().await);
        if !database(app, move |db, _| storage::needs_inbox_body(db, id, key)).await? {
            continue;
        }
        let (email, session) = match &mut mailbox {
            Some(open) => open,
            None => {
                let (account, auth) = timeout(CREDENTIAL_TIMEOUT, stored_connection(app, id))
                    .await
                    .map_err(|_| MailError::Timeout)??;
                let session = imap::open_read_only_inbox(&account, &auth, key.uid_validity).await?;
                mailbox.insert((account.email, session))
            }
        };
        let content = match imap::prefetch_selected_body(session, key.uid, email).await {
            Ok(content) => content,
            Err(MailError::MessageMissing) => continue,
            Err(error) => return Err(error),
        };
        // Serialize the cache write with foreground moves. Keep the lock until
        // the SQLite task exits even when the network batch is cancelled.
        let guard = operations.mailbox.clone().lock_owned().await;
        database(app, move |db, _| {
            let _guard = guard;
            let payload = serde_json::to_vec(&content).map_err(|_| MailError::Storage)?;
            storage::save_prefetched_body(db, id, key, &payload)
        })
        .await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn keeps_the_newest_twenty_and_cancels_only_when_the_active_account_changes() {
        let worker = InboxPrefetch::default();
        let mut requests = worker.0.subscribe();
        let mut headers: Vec<_> = (1..=25)
            .rev()
            .map(|uid| MailHeader {
                key: MessageKey {
                    uid_validity: 7,
                    uid,
                },
                sender: String::new(),
                address: String::new(),
                subject: String::new(),
                sent_at: None,
                unread: true,
                starred: false,
                has_attachments: false,
            })
            .collect();
        worker.request(1, &headers);
        requests.changed().await.unwrap();
        let first = requests.borrow_and_update().clone().unwrap();
        assert_eq!(
            first.keys.iter().map(|key| key.uid).collect::<Vec<_>>(),
            (6..=25).rev().collect::<Vec<_>>()
        );
        headers[0].unread = false;
        worker.request(1, &headers);
        worker.keep_only(Some(1));
        assert!(!requests.has_changed().unwrap());

        worker.keep_only(Some(2));
        requests.changed().await.unwrap();
        assert!(requests.borrow_and_update().is_none());
        worker.request(2, &headers);
        worker.retry_on_next_sync(&first);
        requests.changed().await.unwrap();
        let second = requests.borrow_and_update().clone().unwrap();
        assert_eq!(second.account_id, 2);
        worker.retry_on_next_sync(&second);
        assert!(requests.borrow_and_update().is_none());
        worker.request(2, &headers);
        assert!(requests.has_changed().unwrap());
    }
}
