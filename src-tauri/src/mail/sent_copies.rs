use super::{
    database, imap, setup_diagnostics, smtp::SentMessage, stored_connection, AccountId, MailError,
    MailOperations,
};
use rusqlite::{params, OptionalExtension};
use serde::Serialize;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};
use tokio::{sync::Notify, time::Instant};

#[derive(Default)]
pub(crate) struct SentCopies {
    queued: Notify,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct CopyFinished {
    account_id: AccountId,
    saved: bool,
}

pub(super) fn notify_finished(app: &AppHandle, account_id: AccountId, saved: bool) {
    let _ = app.emit_to(
        "main",
        "mail:sent-copy-finished",
        CopyFinished { account_id, saved },
    );
}

pub(super) async fn enqueue(
    app: &AppHandle,
    account_id: AccountId,
    message: SentMessage,
) -> Result<(), MailError> {
    database(app, move |db, _| {
        db.execute(
            "INSERT INTO pending_sent_copies (account_id, message_id, mime) VALUES (?, ?, ?)",
            params![account_id, message.id, message.mime],
        )
        .map_err(|_| MailError::Storage)?;
        Ok(())
    })
    .await?;
    app.state::<SentCopies>().queued.notify_one();
    Ok(())
}

pub(crate) async fn run(app: AppHandle) {
    let copies = app.state::<SentCopies>();
    loop {
        match save_next(&app).await {
            Ok(true) => {}
            Ok(false) => copies.queued.notified().await,
            Err(_) => tokio::time::sleep(Duration::from_secs(10)).await,
        }
    }
}

async fn save_next(app: &AppHandle) -> Result<bool, MailError> {
    let next =
        database(app, |db, _| {
            db.query_row(
            "SELECT id, account_id, message_id, mime FROM pending_sent_copies ORDER BY id LIMIT 1",
            [],
            |row| Ok((row.get::<_, i64>(0)?, row.get::<_, AccountId>(1)?, SentMessage {
                id: row.get(2)?,
                mime: row.get(3)?,
            })),
        ).optional().map_err(|_| MailError::Storage)
        })
        .await?;
    let Some((id, account_id, message)) = next else {
        return Ok(false);
    };

    let lock = app.state::<MailOperations>().sent_copy.get(account_id);
    let _copy = lock.lock().await;
    let started_at = Instant::now();
    let saved = match stored_connection(app, account_id).await {
        Ok((account, auth)) => imap::save_sent_copy(&account, &auth, &message)
            .await
            .is_ok(),
        Err(MailError::Storage) => return Err(MailError::Storage),
        Err(_) => false,
    };
    setup_diagnostics::delivery(
        if saved {
            "sent_copy_saved"
        } else {
            "sent_copy_failed"
        },
        started_at,
    );
    let deleted = database(app, move |db, _| {
        db.execute("DELETE FROM pending_sent_copies WHERE id = ?", [id])
            .map_err(|_| MailError::Storage)
    })
    .await?;
    if deleted != 0 {
        notify_finished(app, account_id, saved);
    }
    Ok(true)
}
