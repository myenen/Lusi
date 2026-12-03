use super::{
    database, foreground_imap, imap, notifications, prefetch::InboxPrefetch, storage,
    stored_connection, update_unread_badge, AccountId, Inbox, MailError, MailOperations,
};
use std::{
    sync::atomic::{AtomicU64, Ordering},
    time::{Duration, SystemTime},
};
use tauri::{AppHandle, Emitter, Manager};
use tokio::{
    sync::Notify,
    time::{sleep, sleep_until, timeout, Instant},
};

const POLL_INTERVAL: Duration = Duration::from_secs(120);
const IDLE_LIMIT: Duration = Duration::from_secs(10 * 60);
const MIN_IDLE_INTERVAL: Duration = Duration::from_secs(10);
const RETRY_MAX: Duration = Duration::from_secs(10 * 60);
const INBOX_CHANGED: &str = "mail:inbox-changed";
const WAKE_SAMPLE_INTERVAL: Duration = Duration::from_secs(30);
const RECONCILE_WINDOW: Duration = Duration::from_millis(750);

#[derive(Default)]
pub(crate) struct InboxSync {
    changed: Notify,
    reconcile: Notify,
    revision: AtomicU64,
}

impl InboxSync {
    pub(crate) fn request_refresh(&self) {
        self.changed.notify_one();
    }

    pub(super) fn request_reconciliation(&self) {
        self.reconcile.notify_one();
    }

    pub(super) fn invalidate_snapshot(&self) {
        self.revision.fetch_add(1, Ordering::AcqRel);
    }

    fn snapshot_revision(&self) -> u64 {
        self.revision.load(Ordering::Acquire)
    }

    fn can_commit_snapshot(&self, revision: u64) -> bool {
        if revision == self.snapshot_revision() {
            return true;
        }
        self.request_reconciliation();
        false
    }

    async fn wait_for_reconciliation(&self, window: Duration) {
        self.reconcile.notified().await;
        let deadline = Instant::now() + window;
        loop {
            tokio::select! {
                biased;
                _ = sleep_until(deadline) => return,
                _ = self.reconcile.notified() => {}
            }
        }
    }
}

pub(crate) async fn coalesce_reconciliations(app: AppHandle) {
    let worker = app.state::<InboxSync>();
    loop {
        worker.wait_for_reconciliation(RECONCILE_WINDOW).await;
        worker.request_refresh();
    }
}

pub(crate) async fn watch_for_wake(app: AppHandle) {
    // Sample wall time only; IMAP IDLE remains the normal source of mail updates.
    let mut last_sample = SystemTime::now();
    loop {
        sleep(WAKE_SAMPLE_INTERVAL).await;
        let now = SystemTime::now();
        if missed_wake_sample(last_sample, now) {
            super::clear_imap_sessions(&app);
            app.state::<InboxSync>().request_refresh();
        }
        last_sample = now;
    }
}

fn missed_wake_sample(previous: SystemTime, now: SystemTime) -> bool {
    now.duration_since(previous)
        .is_ok_and(|elapsed| elapsed >= WAKE_SAMPLE_INTERVAL * 2)
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum RefreshMode {
    Manual,
    Startup,
    Background,
}

pub(super) async fn refresh(
    app: &AppHandle,
    account_id: AccountId,
    mode: RefreshMode,
) -> Result<Inbox, MailError> {
    let operations = app.state::<MailOperations>();
    let worker = app.state::<InboxSync>();
    let separate_session = mode != RefreshMode::Manual;
    let guard = if separate_session {
        None
    } else {
        Some(operations.mailbox.lock().await)
    };
    let revision = worker.snapshot_revision();
    if separate_session && !database(app, move |db, _| storage::is_active(db, account_id)).await? {
        return Err(MailError::NoAccount);
    }
    let cached = database(app, move |db, _| storage::snapshot_for(db, account_id)).await?;
    let (cursor, headers, unread) = if separate_session {
        let (account, auth) = stored_connection(app, account_id).await?;
        imap::sync_inbox(&account, &auth, &cached.headers).await?
    } else {
        foreground_imap(app, account_id, None, async |connection| {
            imap::refresh_inbox(connection, &cached.headers).await
        })
        .await?
    };
    // Background IMAP runs independently. Serialize only the commit and discard a
    // snapshot if a foreground update could have changed its headers or unread count.
    let _operation = match guard {
        Some(guard) => guard,
        None => {
            let guard = operations.mailbox.lock().await;
            if !database(app, move |db, _| storage::is_active(db, account_id)).await? {
                return Err(MailError::NoAccount);
            }
            if !worker.can_commit_snapshot(revision) {
                return database(app, move |db, _| storage::snapshot_for(db, account_id)).await;
            }
            guard
        }
    };
    let changed = headers != cached.headers;
    let (headers, newly_unread) = database(app, move |db, _| {
        let newly_unread = storage::commit_inbox_sync(db, account_id, &headers, cursor, changed)?;
        Ok((headers, newly_unread))
    })
    .await?;
    worker.invalidate_snapshot();
    let inbox = Inbox { headers, ..cached };
    if let Some(count) = unread {
        update_unread_badge(app, Some((account_id, count))).await;
    }
    if database(app, move |db, _| storage::is_active(db, account_id))
        .await
        .unwrap_or(false)
    {
        if mode == RefreshMode::Background {
            let _ = app.emit_to("main", INBOX_CHANGED, &inbox);
        }
        if !newly_unread.is_empty() {
            notifications::deliver(app, account_id, &newly_unread);
        }
        app.state::<InboxPrefetch>()
            .request(account_id, &inbox.headers);
    }
    Ok(inbox)
}

pub(crate) async fn run(app: AppHandle) {
    let worker = app.state::<InboxSync>();
    let mut previous_account = None;
    let mut failures = 0u32;
    loop {
        let account = match database(&app, |db, _| storage::active_account_id(db)).await {
            Ok(Some(account)) => account,
            Ok(None) => {
                previous_account = None;
                failures = 0;
                worker.changed.notified().await;
                continue;
            }
            Err(_) => {
                tokio::select! { _ = worker.changed.notified() => {}, _ = sleep(POLL_INTERVAL) => {} }
                continue;
            }
        };
        if previous_account != Some(account) {
            previous_account = Some(account);
            failures = 0;
        }
        tokio::select! {
            biased;
            _ = worker.changed.notified() => {
                previous_account = None;
                // Synchronize whichever account is current, not the one that was waiting.
                if let Ok(Some(current)) = database(&app, |db, _| storage::active_account_id(db)).await {
                    failures = u32::from(refresh(&app, current, RefreshMode::Background).await.is_err());
                    previous_account = Some(current);
                }
                continue;
            }
            _ = wait_until_check(&app, account, failures) => {}
        }
        failures = if refresh(&app, account, RefreshMode::Background)
            .await
            .is_ok()
        {
            0
        } else {
            failures.saturating_add(1)
        };
    }
}

async fn wait_until_check(app: &AppHandle, account_id: AccountId, failures: u32) {
    if failures > 0 {
        sleep(retry_delay(failures)).await;
        return;
    }
    let started = tokio::time::Instant::now();
    let result = async {
        let (account, auth) = timeout(Duration::from_secs(20), stored_connection(app, account_id))
            .await
            .map_err(|_| MailError::Timeout)??;
        imap::idle_inbox(&account, &auth, IDLE_LIMIT).await
    }
    .await;
    match result {
        Ok(true) => sleep(MIN_IDLE_INTERVAL.saturating_sub(started.elapsed())).await,
        Ok(false) => sleep(POLL_INTERVAL).await,
        Err(_) => sleep(retry_delay(1)).await,
    }
}

fn retry_delay(failures: u32) -> Duration {
    (Duration::from_secs(15) * 2u32.pow(failures.min(6))).min(RETRY_MAX)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reconnects_with_a_bounded_backoff() {
        assert_eq!(retry_delay(1), Duration::from_secs(30));
        assert_eq!(retry_delay(2), Duration::from_secs(60));
        assert_eq!(retry_delay(u32::MAX), RETRY_MAX);
    }

    #[tokio::test]
    async fn rejects_an_inflight_snapshot_after_a_local_change_and_requests_a_new_one() {
        let worker = InboxSync::default();
        let revision = worker.snapshot_revision();
        assert!(worker.can_commit_snapshot(revision));
        worker.invalidate_snapshot();
        assert!(!worker.can_commit_snapshot(revision));
        timeout(Duration::from_secs(1), worker.reconcile.notified())
            .await
            .unwrap();
        assert!(worker.can_commit_snapshot(worker.snapshot_revision()));
    }

    #[tokio::test]
    async fn drains_multiple_requests_into_one_reconciliation_window() {
        let worker = InboxSync::default();
        worker.request_reconciliation();
        let (_, ()) = tokio::join!(
            worker.wait_for_reconciliation(Duration::from_millis(30)),
            async {
                worker.request_reconciliation();
                worker.request_reconciliation();
            }
        );
        assert!(
            timeout(Duration::from_millis(15), worker.reconcile.notified())
                .await
                .is_err()
        );
        worker.request_reconciliation();
        timeout(
            Duration::from_secs(1),
            worker.wait_for_reconciliation(Duration::ZERO),
        )
        .await
        .unwrap();
    }

    #[test]
    fn requests_reconnection_after_a_sleep_gap_but_not_normal_timer_ticks() {
        let now = SystemTime::UNIX_EPOCH + Duration::from_secs(120);
        assert!(!missed_wake_sample(now, now + WAKE_SAMPLE_INTERVAL));
        assert!(!missed_wake_sample(now, now - WAKE_SAMPLE_INTERVAL));
        assert!(missed_wake_sample(now, now + Duration::from_secs(3600)));
    }
}
