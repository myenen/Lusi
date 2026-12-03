mod attachments;
pub(crate) mod conversation;
pub(crate) mod correspondents;
mod credentials;
pub mod discovery;
mod gmail;
mod html;
mod imap;
mod imap_session;
pub(crate) mod notifications;
pub(crate) mod prefetch;
mod reader_parts;
mod reply;
mod requests;
pub(crate) mod scheduled;
mod search;
pub(crate) mod sent_copies;
mod setup_diagnostics;
mod smtp;
mod storage;
mod summary;
pub(crate) mod sync;

use crate::unread_badge::UnreadBadge;
use serde::{Deserialize, Serialize};
use smtp::{OutgoingMessage, SmtpSettings};
use std::{
    collections::HashMap,
    hash::Hash,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex as StdMutex, Weak,
    },
    time::Duration,
};
use tauri::{ipc::Channel, AppHandle, Manager, State};
use tokio::{sync::Mutex, time::Instant};
use zeroize::Zeroizing;

pub(crate) use attachments::AttachmentPreviews;
pub use gmail::GmailSession;
pub(crate) use imap_session::ImapSessions;
pub(crate) use requests::{ReadRequests, SearchRequests};
use search::{SearchPage, SearchRequest};

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum MailError {
    InvalidSettings,
    OAuthRequired,
    GoogleNotConfigured,
    GoogleSignIn,
    GoogleBrowser,
    GoogleConsent,
    GoogleAccountMismatch,
    GoogleGrantExpired,
    AlreadyConnected,
    NoAccount,
    AccountRemovalBusy,
    SearchCancelled,
    ReadCancelled,
    Storage,
    Credentials,
    LegacyCredentials,
    Network,
    Tls,
    Timeout,
    LoginRejected,
    SmtpSettings,
    SmtpTls,
    SmtpLoginRejected,
    SmtpUnavailable,
    NoSmtp,
    InvalidMessage,
    SendRejected,
    SendUncertain,
    InvalidSchedule,
    ScheduleUnavailable,
    ActionUnavailable,
    ActionFailed,
    Inbox,
    Folders,
    Folder,
    MailboxChanged,
    MessageMissing,
    AttachmentUnavailable,
    AttachmentTooLarge,
    AttachmentSave,
    AttachmentOpen,
    AttachmentOpenUnsupported,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Account {
    email: String,
    host: String,
    port: u16,
    username: Option<String>,
    #[serde(default, rename = "startTls")]
    start_tls: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageKey {
    uid_validity: u32,
    uid: u32,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailHeader {
    key: MessageKey,
    sender: String,
    address: String,
    subject: String,
    sent_at: Option<i64>,
    unread: bool,
    starred: bool,
    has_attachments: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OlderMessages {
    headers: Vec<MailHeader>,
    next_before: Option<MessageKey>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Inbox {
    account_id: AccountId,
    email: String,
    signature: String,
    signature_is_html: bool,
    headers: Vec<MailHeader>,
    can_send: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    oauth_provider: Option<discovery::OAuthProvider>,
}

type AccountId = i64;

#[derive(Serialize)]
pub struct ConnectedAccount {
    id: AccountId,
    email: String,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenedMessage {
    #[serde(flatten)]
    content: MessageContent,
    seen: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MessageContent {
    body: Option<String>,
    body_truncated: bool,
    html: Option<html::HtmlBody>,
    attachments: Vec<attachments::Attachment>,
    summary: Option<summary::MessageSummary>,
    reply: Option<reply::ReplyDetails>,
}

#[derive(Debug, Serialize)]
pub struct BatchActionResult {
    updated: Vec<MessageKey>,
    error: Option<MailError>,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MessageAction {
    Read,
    Unread,
    Star,
    Unstar,
    Archive,
    Trash,
    Restore,
}

impl MessageAction {
    fn affects_unread_count(self) -> bool {
        !matches!(self, Self::Star | Self::Unstar)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum FolderKind {
    Inbox,
    Sent,
    Drafts,
    Archive,
    Trash,
    Junk,
    All,
    Flagged,
    Custom,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct MailFolder {
    id: String,
    name: String,
    kind: FolderKind,
}

#[derive(Default)]
pub struct MailOperations {
    mailbox: Arc<Mutex<()>>,
    folder_revision: AtomicU64,
    delivery: KeyedLocks<AccountId>,
    sent_copy: KeyedLocks<AccountId>,
}

#[derive(Default)]
pub(crate) struct FolderSessions(ImapSessions);

fn clear_imap_sessions(app: &AppHandle) {
    app.state::<ImapSessions>().clear();
    app.state::<FolderSessions>().0.clear();
}

struct KeyedLocks<K>(StdMutex<HashMap<K, Weak<Mutex<()>>>>);

impl<K> Default for KeyedLocks<K> {
    fn default() -> Self {
        Self(StdMutex::new(HashMap::new()))
    }
}

impl<K: Eq + Hash> KeyedLocks<K> {
    fn get(&self, key: K) -> Arc<Mutex<()>> {
        let mut locks = self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(lock) = locks.get(&key).and_then(Weak::upgrade) {
            return lock;
        }
        locks.retain(|_, lock| lock.strong_count() > 0);
        let lock = Arc::new(Mutex::new(()));
        locks.insert(key, Arc::downgrade(&lock));
        lock
    }
}

enum MailAuth {
    Password(Zeroizing<String>),
    OAuth(Zeroizing<String>),
}

impl MailAuth {
    fn secret(&self) -> &str {
        match self {
            Self::Password(secret) | Self::OAuth(secret) => secret,
        }
    }
}

impl Account {
    fn uses_gmail_oauth(&self) -> bool {
        address_domain(&self.email).is_ok_and(discovery::is_gmail_domain)
    }

    fn validated(mut self) -> Result<Self, MailError> {
        self.email = self.email.trim().to_owned();
        self.host = self.host.trim().to_ascii_lowercase();
        validate_address(&self.email)?;
        if self.port == 0
            || !valid_hostname(&self.host)
            || self.username.as_ref().is_some_and(|login| {
                login.trim().is_empty() || login.len() > 254 || login.chars().any(char::is_control)
            })
        {
            return Err(MailError::InvalidSettings);
        }
        if [
            "gmail.com",
            "googlemail.com",
            "outlook.com",
            "office365.com",
            "outlook.office.com",
        ]
        .iter()
        .any(|suffix| {
            self.host == *suffix
                || self
                    .host
                    .strip_suffix(suffix)
                    .is_some_and(|prefix| prefix.ends_with('.'))
        }) {
            return Err(MailError::OAuthRequired);
        }
        Ok(self)
    }

    fn login(&self) -> &str {
        self.username.as_deref().unwrap_or(&self.email)
    }

    fn legacy_credential(&self) -> Result<keyring::Entry, MailError> {
        keyring::Entry::new(
            "dev.minimalmail.desktop.imap",
            &format!("{}:{}/{}", self.host, self.port, self.email),
        )
        .map_err(|_| MailError::LegacyCredentials)
    }
}

fn address_domain(email: &str) -> Result<&str, MailError> {
    let email = email.trim();
    let (local, domain) = email.split_once('@').ok_or(MailError::InvalidSettings)?;
    if email.len() > 254
        || local.is_empty()
        || local.len() > 64
        || !local.bytes().all(|byte| byte.is_ascii_graphic())
        || !valid_hostname(domain)
    {
        return Err(MailError::InvalidSettings);
    }
    Ok(domain)
}

fn validate_address(email: &str) -> Result<(), MailError> {
    let domain = address_domain(email)?;
    if discovery::is_gmail_domain(domain)
        || ["outlook.com", "hotmail.com", "live.com", "msn.com"]
            .iter()
            .any(|provider| domain.eq_ignore_ascii_case(provider))
    {
        return Err(MailError::OAuthRequired);
    }
    Ok(())
}

fn valid_hostname(host: &str) -> bool {
    host.len() <= 253
        && host.contains('.')
        && host.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        })
}

fn data_directory(app: &AppHandle) -> Result<PathBuf, MailError> {
    app.path()
        .app_local_data_dir()
        .map_err(|_| MailError::Storage)
}

async fn database<T: Send + 'static>(
    app: &AppHandle,
    task: impl FnOnce(&mut rusqlite::Connection, &Path) -> Result<T, MailError> + Send + 'static,
) -> Result<T, MailError> {
    let directory = data_directory(app)?;
    tauri::async_runtime::spawn_blocking(move || {
        task(
            &mut storage::open(&directory.join("mail.sqlite3"))?,
            &directory,
        )
    })
    .await
    .map_err(|_| MailError::Storage)?
}

async fn update_unread_badge(app: &AppHandle, count: Option<(AccountId, u32)>) {
    let handle = app.clone();
    let _ = database(app, move |db, _| {
        if let Some((account, unread)) = count {
            storage::remember_unread(db, account, unread)?;
        }
        handle
            .state::<UnreadBadge>()
            .publish(&handle, || storage::active_unread(db));
        Ok(())
    })
    .await;
}

#[tauri::command]
pub fn check_imap_settings(account: Account, outgoing: SmtpSettings) -> Result<(), MailError> {
    let account = account.validated()?;
    outgoing.validated(&account.email).map(|_| ())
}

#[tauri::command]
pub async fn load_connected_inbox(app: AppHandle) -> Result<Option<Inbox>, MailError> {
    let inbox = database(&app, |db, _| storage::snapshot(db)).await?;
    update_unread_badge(&app, None).await;
    Ok(inbox)
}

#[tauri::command]
pub async fn list_connected_accounts(app: AppHandle) -> Result<Vec<ConnectedAccount>, MailError> {
    database(&app, |db, _| storage::list_accounts(db)).await
}

#[tauri::command]
pub async fn switch_connected_account(
    app: AppHandle,
    account_id: AccountId,
) -> Result<Inbox, MailError> {
    let inbox = database(&app, move |db, _| storage::select_account(db, account_id)).await?;
    app.state::<prefetch::InboxPrefetch>()
        .keep_only(Some(account_id));
    app.state::<sync::InboxSync>().invalidate_snapshot();
    clear_imap_sessions(&app);
    update_unread_badge(&app, None).await;
    app.state::<sync::InboxSync>().request_refresh();
    Ok(inbox)
}

fn delete_credential(entry: keyring::Entry) -> keyring::Result<()> {
    match entry.delete_credential() {
        Err(keyring::Error::NoEntry) => Ok(()),
        result => result,
    }
}

#[tauri::command]
pub async fn remove_connected_account(
    app: AppHandle,
    operations: State<'_, MailOperations>,
    account_id: AccountId,
) -> Result<Option<Inbox>, MailError> {
    let delivery = operations.delivery.get(account_id);
    let _delivery = delivery
        .try_lock()
        .map_err(|_| MailError::AccountRemovalBusy)?;
    let sent_copy = operations.sent_copy.get(account_id);
    let _sent_copy = sent_copy
        .try_lock()
        .map_err(|_| MailError::AccountRemovalBusy)?;
    let _mailbox = operations.mailbox.lock().await;
    let account = database(&app, move |db, _| {
        storage::account(db, account_id)?.ok_or(MailError::NoAccount)
    })
    .await?;
    let remove = database(&app, move |db, _| {
        storage::remove_account(db, account_id, |account, legacy| {
            if account.uses_gmail_oauth() {
                gmail::remove_refresh(&account.email)?;
            } else if legacy {
                delete_credential(account.legacy_credential()?)
                    .map_err(|_| MailError::LegacyCredentials)?;
            }
            Ok(())
        })
    });
    let (inbox, _) = if account.uses_gmail_oauth() {
        app.state::<GmailSession>()
            .forget_account(&account.email, remove)
            .await?
    } else {
        remove.await?
    };
    app.state::<prefetch::InboxPrefetch>()
        .keep_only(inbox.as_ref().map(|inbox| inbox.account_id));
    app.state::<sync::InboxSync>().invalidate_snapshot();
    app.state::<AttachmentPreviews>()
        .cleanup_account(account_id);
    clear_imap_sessions(&app);
    update_unread_badge(&app, None).await;
    app.state::<sync::InboxSync>().request_refresh();
    scheduled::notify_change(&app);
    Ok(inbox)
}

#[tauri::command]
pub async fn connect_imap_account(
    app: AppHandle,
    operations: State<'_, MailOperations>,
    account: Account,
    outgoing: SmtpSettings,
    password: String,
) -> Result<Inbox, MailError> {
    let auth = MailAuth::Password(Zeroizing::new(password));
    let password = auth.secret();
    let account = account.validated()?;
    let outgoing = outgoing.validated(&account.email)?;
    if password.is_empty() || password.len() > 1024 || password.chars().any(char::is_control) {
        return Err(MailError::InvalidSettings);
    }
    let _operation = operations.mailbox.lock().await;
    let email = account.email.clone();
    if database(&app, move |db, _| storage::find_account(db, &email))
        .await?
        .is_some()
    {
        return Err(MailError::AlreadyConnected);
    }
    setup_diagnostics::record(format_args!("imap start"));
    let (headers, unread) = imap::inbox(&account, &auth).await.inspect_err(|error| {
        setup_diagnostics::record(format_args!("imap failed category={error:?}"));
    })?;
    setup_diagnostics::record(format_args!("imap ok"));
    smtp::verify(&outgoing, &account.email, &auth).await?;
    let result = database(&app, move |db, directory| {
        storage::save_new_account(db, directory, account, &outgoing, auth.secret(), headers)
    })
    .await;
    setup_diagnostics::record(format_args!("storage ok={}", result.is_ok()));
    let inbox = result?;
    app.state::<prefetch::InboxPrefetch>()
        .keep_only(Some(inbox.account_id));
    clear_imap_sessions(&app);
    update_unread_badge(&app, unread.map(|count| (inbox.account_id, count))).await;
    app.state::<sync::InboxSync>().request_refresh();
    Ok(inbox)
}

#[tauri::command]
pub async fn connect_gmail_account(
    app: AppHandle,
    operations: State<'_, MailOperations>,
    email: String,
    reconnect_account_id: Option<AccountId>,
) -> Result<Inbox, MailError> {
    let _operation = operations.mailbox.lock().await;
    let requested_email = email.trim().to_owned();
    let existing = database(&app, move |db, _| {
        storage::find_account(db, &requested_email)
    })
    .await?;
    match (&existing, reconnect_account_id) {
        (Some(account), Some(id)) if account.id == id => {}
        (Some(_), _) => return Err(MailError::AlreadyConnected),
        (None, Some(_)) => return Err(MailError::NoAccount),
        (None, None) => {}
    }
    let authorized = gmail::authorize(email.trim()).await?;
    let email = existing.map_or(authorized.email, |account| account.email);
    let (account, outgoing) = discovery::gmail_servers(&email);
    let auth = MailAuth::OAuth(authorized.access.value.clone());
    let (headers, unread) = imap::inbox(&account, &auth).await?;
    smtp::verify(&outgoing, &account.email, &auth).await?;
    let refresh = authorized.refresh;
    let save = database(&app, move |db, _| {
        storage::save_gmail_account(db, account, reconnect_account_id, headers, |email| {
            gmail::store_refresh(email, &refresh)
        })
    });
    let inbox = app
        .state::<GmailSession>()
        .save_authorized(email, authorized.access, save)
        .await?;
    app.state::<prefetch::InboxPrefetch>()
        .keep_only(Some(inbox.account_id));
    app.state::<sync::InboxSync>().invalidate_snapshot();
    clear_imap_sessions(&app);
    update_unread_badge(&app, unread.map(|count| (inbox.account_id, count))).await;
    app.state::<sync::InboxSync>().request_refresh();
    Ok(inbox)
}

#[tauri::command]
pub async fn refresh_connected_inbox(
    app: AppHandle,
    account_id: AccountId,
    startup: Option<bool>,
) -> Result<Inbox, MailError> {
    let mode = if startup.unwrap_or(false) {
        sync::RefreshMode::Startup
    } else {
        sync::RefreshMode::Manual
    };
    sync::refresh(&app, account_id, mode).await
}

#[tauri::command]
pub async fn save_account_signature(
    app: AppHandle,
    account_id: AccountId,
    signature: String,
    is_html: Option<bool>,
) -> Result<String, MailError> {
    let is_html = is_html.unwrap_or_default();
    let normalized = signature.replace("\r\n", "\n");
    if (is_html && normalized.len() > 750_000)
        || (!is_html && normalized.encode_utf16().count() > 2000)
        || normalized
            .chars()
            .any(|ch| ch.is_control() && !matches!(ch, '\n' | '\t'))
    {
        return Err(MailError::InvalidMessage);
    }
    let signature = if is_html {
        html::sanitize_outgoing_html(normalized.trim_end())
    } else {
        normalized.trim_end().to_owned()
    };
    if signature.len() > 750_000 {
        return Err(MailError::InvalidMessage);
    }
    database(&app, move |db, _| {
        storage::save_signature(db, account_id, &signature, is_html)?;
        Ok(signature)
    })
    .await
}

#[tauri::command]
pub async fn list_connected_folders(
    app: AppHandle,
    account_id: AccountId,
) -> Result<Vec<MailFolder>, MailError> {
    let sessions = app.state::<FolderSessions>();
    run_imap(&app, &sessions.0, account_id, None, async |connection| {
        let folders = imap::folders(connection).await?;
        let saved = folders.clone();
        let _ = database(&app, move |db, _| {
            storage::save_folder_directory(db, account_id, &saved)
        })
        .await;
        Ok(folders)
    })
    .await
}

#[tauri::command]
pub async fn load_cached_folders(
    app: AppHandle,
    account_id: AccountId,
) -> Result<Option<Vec<MailFolder>>, MailError> {
    database(&app, move |db, _| {
        storage::cached_folder_directory(db, account_id)
    })
    .await
}

#[tauri::command]
pub async fn load_cached_folder(
    app: AppHandle,
    account_id: AccountId,
    folder: String,
) -> Result<Option<Vec<MailHeader>>, MailError> {
    validate_folder(&folder)?;
    database(&app, move |db, _| {
        storage::cached_folder(db, account_id, &folder)
    })
    .await
}

#[tauri::command]
pub async fn search_cached_messages(
    app: AppHandle,
    account_id: AccountId,
    folder: String,
    mut request: SearchRequest,
) -> Result<Vec<MailHeader>, MailError> {
    validate_folder(&folder)?;
    request.validate()?;
    if request.category.is_some() || request.query.is_empty() {
        return Ok(Vec::new());
    }
    database(&app, move |db, _| {
        let headers = if folder.eq_ignore_ascii_case("INBOX") {
            storage::snapshot_for(db, account_id)?.headers
        } else {
            storage::cached_folder(db, account_id, &folder)?.unwrap_or_default()
        };
        Ok(search::match_cached(headers, &request))
    })
    .await
}

#[tauri::command]
pub async fn read_connected_folder(
    app: AppHandle,
    account_id: AccountId,
    folder: String,
    read_id: Option<String>,
) -> Result<Vec<MailHeader>, MailError> {
    validate_folder(&folder)?;
    let refresh = refresh_folder(&app, account_id, &folder);
    let headers = if let Some(id) = read_id {
        let requests = app.state::<ReadRequests>();
        let mut ticket = requests.0.start(id)?.ok_or(MailError::ReadCancelled)?;
        ticket.run(refresh, MailError::ReadCancelled).await?
    } else {
        refresh.await?
    };
    correspondents::remember_fetched(&app, account_id, &headers).await;
    Ok(headers)
}

async fn refresh_folder(
    app: &AppHandle,
    id: AccountId,
    folder: &str,
) -> Result<Vec<MailHeader>, MailError> {
    let operations = app.state::<MailOperations>();
    let sessions = app.state::<FolderSessions>();
    for _ in 0..2 {
        let revision = operations.folder_revision.load(Ordering::Acquire);
        let name = folder.to_owned();
        let previous = database(app, move |db, _| storage::cached_folder(db, id, &name))
            .await
            .ok()
            .flatten()
            .unwrap_or_default();
        let headers = run_imap(app, &sessions.0, id, None, async |connection| {
            let headers = imap::folder(connection, folder, &previous).await?;
            let guard = operations.mailbox.clone().lock_owned().await;
            if revision != operations.folder_revision.load(Ordering::Acquire) {
                return Ok(None);
            }
            if !folder.eq_ignore_ascii_case("INBOX") {
                let payload = headers.clone();
                let folder = folder.to_owned();
                let _ = database(app, move |db, _| {
                    let _guard = guard;
                    storage::save_folder(db, id, &folder, &payload)
                })
                .await;
            }
            Ok(Some(headers))
        })
        .await?;
        if let Some(headers) = headers {
            return Ok(headers);
        }
    }
    Err(MailError::Folder)
}

#[tauri::command]
pub async fn read_older_connected_messages(
    app: AppHandle,
    account_id: AccountId,
    folder: String,
    before: MessageKey,
) -> Result<OlderMessages, MailError> {
    validate_folder(&folder)?;
    if before.uid == 0 || before.uid_validity == 0 {
        return Err(MailError::MessageMissing);
    }
    let page = foreground_imap(&app, account_id, None, async |connection| {
        imap::older_messages(connection, &folder, before).await
    })
    .await?;
    correspondents::remember_fetched(&app, account_id, &page.headers).await;
    Ok(page)
}

#[tauri::command]
pub async fn search_connected_messages(
    app: AppHandle,
    searches: State<'_, SearchRequests>,
    account_id: AccountId,
    folder: String,
    mut request: SearchRequest,
    search_id: String,
) -> Result<SearchPage, MailError> {
    validate_folder(&folder)?;
    request.validate()?;
    if request.category.is_some() && !folder.eq_ignore_ascii_case("INBOX") {
        return Err(MailError::InvalidSettings);
    }
    let mut ticket = searches
        .0
        .start(search_id)?
        .ok_or(MailError::SearchCancelled)?;
    let search = foreground_imap(&app, account_id, None, async |connection| {
        if request.category.is_some()
            && !address_domain(&connection.email).is_ok_and(discovery::is_gmail_domain)
        {
            return Err(MailError::InvalidSettings);
        }
        imap::search_messages(connection, &folder, &request).await
    });
    let page = ticket.run(search, MailError::SearchCancelled).await?;
    correspondents::remember_fetched(&app, account_id, &page.headers).await;
    Ok(page)
}

#[tauri::command]
pub fn cancel_connected_search(
    searches: State<'_, SearchRequests>,
    search_id: String,
) -> Result<(), MailError> {
    searches.0.cancel(search_id)
}

fn validate_folder(folder: &str) -> Result<(), MailError> {
    if folder.is_empty() || folder.len() > 4096 || folder.chars().any(char::is_control) {
        return Err(MailError::InvalidSettings);
    }
    Ok(())
}

async fn stored_connection(
    app: &AppHandle,
    account_id: AccountId,
) -> Result<(Account, MailAuth), MailError> {
    let (account, password) = database(app, move |db, directory| {
        let account = storage::account(db, account_id)?.ok_or(MailError::NoAccount)?;
        if account.uses_gmail_oauth() {
            return Ok((discovery::gmail_servers(&account.email).0, None));
        }
        let (account, password) =
            storage::connection_details(db, directory, account_id, Account::legacy_credential)?;
        Ok((account, Some(password)))
    })
    .await?;
    let auth = match password {
        Some(password) => MailAuth::Password(password),
        None => MailAuth::OAuth(app.state::<GmailSession>().access(&account.email).await?),
    };
    Ok((account, auth))
}

async fn foreground_imap<R>(
    app: &AppHandle,
    account_id: AccountId,
    deadline: Option<Instant>,
    operation: impl AsyncFnOnce(&mut imap_session::ImapConnection) -> Result<R, MailError>,
) -> Result<R, MailError> {
    run_imap(
        app,
        &app.state::<ImapSessions>(),
        account_id,
        deadline,
        operation,
    )
    .await
}

async fn run_imap<R>(
    app: &AppHandle,
    sessions: &ImapSessions,
    account_id: AccountId,
    deadline: Option<Instant>,
    operation: impl AsyncFnOnce(&mut imap_session::ImapConnection) -> Result<R, MailError>,
) -> Result<R, MailError> {
    sessions
        .run(
            account_id,
            deadline,
            async || {
                let (account, auth) = stored_connection(app, account_id).await?;
                let session = imap::authenticate(&account, &auth).await?;
                Ok((account.email, session))
            },
            operation,
        )
        .await
}

#[tauri::command]
pub async fn read_connected_message(
    app: AppHandle,
    account_id: AccountId,
    folder: String,
    key: MessageKey,
    unread: bool,
    read_id: String,
    on_summary: Channel<Option<summary::MessageSummary>>,
) -> Result<OpenedMessage, MailError> {
    let requests = app.state::<ReadRequests>();
    let operations = app.state::<MailOperations>();
    let mut ticket = requests.0.start(read_id)?.ok_or(MailError::ReadCancelled)?;
    let read = read_message(
        &app,
        &operations,
        account_id,
        folder,
        key,
        unread,
        on_summary,
    );
    ticket.run(read, MailError::ReadCancelled).await
}

#[tauri::command]
pub fn cancel_connected_read(
    requests: State<'_, ReadRequests>,
    read_id: String,
) -> Result<(), MailError> {
    requests.0.cancel(read_id)
}

async fn read_message(
    app: &AppHandle,
    operations: &MailOperations,
    account_id: AccountId,
    folder: String,
    key: MessageKey,
    unread: bool,
    on_summary: Channel<Option<summary::MessageSummary>>,
) -> Result<OpenedMessage, MailError> {
    let started = Instant::now();
    validate_folder(&folder)?;
    if key.uid == 0 || key.uid_validity == 0 {
        return Err(MailError::MessageMissing);
    }
    if let Some(message) = cached_opened_message(app, account_id, &folder, key, unread).await {
        setup_diagnostics::reader(format_args!(
            "cache_hit ms={}",
            started.elapsed().as_millis()
        ));
        send_reader_summary(&message.content, on_summary);
        return Ok(message);
    }
    let operation = match operations.mailbox.clone().try_lock_owned() {
        Ok(guard) => guard,
        Err(_) => {
            let guard = operations.mailbox.clone().lock_owned().await;
            // A concurrent open may have populated the cache while this command waited.
            if let Some(message) =
                cached_opened_message(app, account_id, &folder, key, unread).await
            {
                send_reader_summary(&message.content, on_summary);
                return Ok(message);
            }
            guard
        }
    };
    let queued = started.elapsed();
    let acquiring = Instant::now();
    let message = foreground_imap(app, account_id, None, async |connection| {
        setup_diagnostics::reader(format_args!(
            "queue_ms={} session_ms={}",
            queued.as_millis(),
            acquiring.elapsed().as_millis()
        ));
        imap::message(connection, &folder, key).await
    })
    .await?;
    send_reader_summary(&message.content, on_summary);
    let seen = message.seen;
    let content = message.content.clone();
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        // Keep the local write ordered with moves and invalidation of cached bodies.
        let _operation = operation;
        let started = Instant::now();
        let saved = database(&app, move |db, _| {
            let payload = serde_json::to_vec(&content).map_err(|_| MailError::Storage)?;
            storage::save_message(db, account_id, &folder, key, &payload)?;
            let has_attachments = !content.attachments.is_empty();
            if folder.eq_ignore_ascii_case("INBOX") && (seen || has_attachments) {
                storage::record_opened_message(db, account_id, key, seen, has_attachments)?;
                return Ok(true);
            }
            Ok(false)
        })
        .await;
        if matches!(saved, Ok(true)) {
            app.state::<sync::InboxSync>().invalidate_snapshot();
        }
        setup_diagnostics::reader(format_args!(
            "cache_write ms={}",
            started.elapsed().as_millis()
        ));
    });
    setup_diagnostics::reader(format_args!(
        "body_ready ms={}",
        started.elapsed().as_millis()
    ));
    Ok(message)
}

fn send_reader_summary(
    content: &MessageContent,
    channel: Channel<Option<summary::MessageSummary>>,
) {
    if content.summary.is_some() {
        return;
    }
    let (body, html) = (content.body.clone(), content.html.clone());
    tauri::async_runtime::spawn_blocking(move || {
        let started = Instant::now();
        let summary = summary::MessageSummarizer::summarize(body.as_deref(), html.as_ref());
        setup_diagnostics::reader(format_args!("summary ms={}", started.elapsed().as_millis()));
        let _ = channel.send(summary);
    });
}

async fn cached_opened_message(
    app: &AppHandle,
    account_id: AccountId,
    folder: &str,
    key: MessageKey,
    unread: bool,
) -> Option<OpenedMessage> {
    let folder = folder.to_owned();
    database(app, move |db, _| {
        storage::cached_message(db, account_id, &folder, key)
    })
    .await
    .ok()
    .flatten()
    .map(|content| OpenedMessage {
        content,
        seen: !unread,
    })
}

#[tauri::command]
pub async fn download_connected_attachment(
    app: AppHandle,
    account_id: AccountId,
    folder: String,
    key: MessageKey,
    part: Vec<u32>,
) -> Result<attachments::DownloadResult, MailError> {
    let downloads = app
        .path()
        .download_dir()
        .map_err(|_| MailError::AttachmentSave)?;
    let (attachment, bytes) =
        get_connected_attachment(&app, account_id, &folder, key, part).await?;
    tauri::async_runtime::spawn_blocking(move || {
        attachments::save_download(&downloads, &attachment, &bytes, attachments::launch)
    })
    .await
    .map_err(|_| MailError::AttachmentSave)?
}

#[tauri::command]
pub async fn open_connected_attachment(
    app: AppHandle,
    operations: State<'_, MailOperations>,
    account_id: AccountId,
    folder: String,
    key: MessageKey,
    part: Vec<u32>,
) -> Result<(), MailError> {
    let _operation = operations.mailbox.lock().await;
    let (attachment, bytes) =
        get_connected_attachment(&app, account_id, &folder, key, part).await?;
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<AttachmentPreviews>()
            .open(account_id, &attachment, &bytes)
    })
    .await
    .map_err(|_| MailError::AttachmentOpen)?
}

async fn get_connected_attachment(
    app: &AppHandle,
    account_id: AccountId,
    folder: &str,
    key: MessageKey,
    part: Vec<u32>,
) -> Result<(attachments::Attachment, Vec<u8>), MailError> {
    validate_folder(folder)?;
    if key.uid_validity == 0
        || key.uid == 0
        || part.is_empty()
        || part.len() > attachments::MAX_PART_DEPTH
        || part.contains(&0)
    {
        return Err(MailError::AttachmentUnavailable);
    }
    let (account, auth) = stored_connection(app, account_id).await?;
    imap::download_attachment(&account, &auth, folder, key, part).await
}

#[tauri::command]
pub async fn send_connected_message(
    app: AppHandle,
    operations: State<'_, MailOperations>,
    account_id: AccountId,
    message: OutgoingMessage,
) -> Result<SentCopyStatus, MailError> {
    let queued_at = Instant::now();
    let delivery = operations.delivery.get(account_id);
    let _operation = delivery.lock().await;
    setup_diagnostics::delivery("queue", queued_at);
    send_from_account(&app, account_id, message).await
}

async fn send_from_account(
    app: &AppHandle,
    account_id: AccountId,
    message: OutgoingMessage,
) -> Result<SentCopyStatus, MailError> {
    let recipients = message.visible_recipients();
    let (provider_managed, sent) = tokio::time::timeout(
        Duration::from_secs(120),
        submit_from_account(app, account_id, message),
    )
    .await
    .map_err(|_| MailError::SendUncertain)??;
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        correspondents::remember_addresses(&handle, account_id, recipients).await;
    });
    if provider_managed {
        return Ok(SentCopyStatus::ProviderManaged);
    }
    // The local handoff survives a restart. Only an SMTP acceptance can enqueue a copy.
    let queued_at = Instant::now();
    let queued = sent_copies::enqueue(app, account_id, sent).await;
    setup_diagnostics::delivery("sent_copy_enqueue", queued_at);
    Ok(if queued.is_ok() {
        SentCopyStatus::Pending
    } else {
        SentCopyStatus::Unavailable
    })
}

async fn submit_from_account(
    app: &AppHandle,
    account_id: AccountId,
    message: OutgoingMessage,
) -> Result<(bool, smtp::SentMessage), MailError> {
    let (email, settings, password) = database(app, move |db, directory| {
        let account = storage::account(db, account_id)?.ok_or(MailError::NoAccount)?;
        if account.uses_gmail_oauth() {
            let outgoing = discovery::gmail_servers(&account.email).1;
            return Ok((account.email, outgoing, None));
        }
        let (email, settings, password) = storage::outgoing_connection(db, directory, account_id)?;
        Ok((email, settings, Some(password)))
    })
    .await?;
    let auth = match password {
        Some(password) => MailAuth::Password(password),
        None => MailAuth::OAuth(app.state::<GmailSession>().access(&email).await?),
    };
    let sent = smtp::send(&settings, &email, &auth, message).await?;
    Ok((matches!(auth, MailAuth::OAuth(_)), sent))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SentCopyStatus {
    Pending,
    ProviderManaged,
    Unavailable,
}

#[tauri::command]
pub async fn update_connected_message(
    app: AppHandle,
    operations: State<'_, MailOperations>,
    account_id: AccountId,
    folder: String,
    key: MessageKey,
    action: MessageAction,
    mark_opened: Option<bool>,
) -> Result<(), MailError> {
    validate_folder(&folder)?;
    if key.uid == 0 || key.uid_validity == 0 {
        return Err(MailError::MessageMissing);
    }
    let _operation = operations.mailbox.lock().await;
    let automatic = mark_opened.unwrap_or(false) && matches!(action, MessageAction::Read);
    let deadline = automatic.then(|| Instant::now() + Duration::from_secs(4));
    let result = foreground_imap(&app, account_id, deadline, async |connection| {
        imap::apply_action(connection, &folder, key, action, deadline).await
    })
    .await;
    let worker = app.state::<sync::InboxSync>();
    worker.invalidate_snapshot();
    operations.folder_revision.fetch_add(1, Ordering::AcqRel);
    if let Err(error) = result {
        reconcile_uncertain_action(&app, &error);
        if automatic && matches!(error, MailError::MailboxChanged | MailError::MessageMissing) {
            let _ = database(&app, move |db, _| {
                storage::remove_cached_message(db, account_id, &folder, key)
            })
            .await;
        }
        return Err(error);
    }
    // The server already accepted the action. A cache error must not prompt a retry.
    let _ = database(&app, move |db, _| {
        let transaction = db.transaction().map_err(|_| MailError::Storage)?;
        storage::apply_cached_action(&transaction, account_id, &folder, key, action)?;
        transaction.commit().map_err(|_| MailError::Storage)
    })
    .await;
    if action.affects_unread_count() {
        worker.request_reconciliation();
    }
    Ok(())
}

#[tauri::command]
pub async fn update_connected_messages(
    app: AppHandle,
    operations: State<'_, MailOperations>,
    account_id: AccountId,
    folder: String,
    keys: Vec<MessageKey>,
    action: MessageAction,
) -> Result<BatchActionResult, MailError> {
    validate_folder(&folder)?;
    let first = keys.first().ok_or(MailError::InvalidSettings)?;
    let mut unique = std::collections::HashSet::new();
    if keys.len() > imap::WINDOW_SIZE as usize
        || first.uid_validity == 0
        || keys.iter().any(|key| {
            key.uid == 0 || key.uid_validity != first.uid_validity || !unique.insert(key.uid)
        })
    {
        return Err(MailError::InvalidSettings);
    }
    let _operation = operations.mailbox.lock().await;
    let result = foreground_imap(&app, account_id, None, async |connection| {
        imap::apply_batch(connection, &folder, &keys, action).await
    })
    .await;
    let worker = app.state::<sync::InboxSync>();
    worker.invalidate_snapshot();
    operations.folder_revision.fetch_add(1, Ordering::AcqRel);
    let result = result.inspect_err(|error| reconcile_uncertain_action(&app, error))?;
    if let Some(error) = &result.error {
        reconcile_uncertain_action(&app, error);
    }
    if !result.updated.is_empty() {
        let updated = result.updated.clone();
        // A cache failure must not turn a confirmed server operation into a retry.
        let _ = database(&app, move |db, _| {
            let transaction = db.transaction().map_err(|_| MailError::Storage)?;
            storage::apply_cached_actions(&transaction, account_id, &folder, &updated, action)?;
            transaction.commit().map_err(|_| MailError::Storage)
        })
        .await;
    }
    if !result.updated.is_empty() && action.affects_unread_count() {
        worker.request_reconciliation();
    }
    Ok(result)
}

fn reconcile_uncertain_action(app: &AppHandle, error: &MailError) {
    if matches!(error, MailError::ActionFailed | MailError::Timeout) {
        app.state::<sync::InboxSync>().request_refresh();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_manual_accounts_and_requires_oauth_for_google_or_microsoft() {
        let account = Account {
            email: " inbox@example.test ".into(),
            host: " IMAP.Example.Test ".into(),
            port: 993,
            username: None,
            start_tls: false,
        };
        let validated = account.clone().validated().unwrap();
        assert_eq!(validated.email, "inbox@example.test");
        assert_eq!(validated.host, "imap.example.test");
        for (email, host, expected) in [
            (
                "inbox@gmail.com",
                "imap.example.test",
                MailError::OAuthRequired,
            ),
            (
                "inbox@example.test",
                "outlook.office365.com",
                MailError::OAuthRequired,
            ),
            (
                "inbox@example.test",
                "https://imap.example.test",
                MailError::InvalidSettings,
            ),
            (
                "inbox@example.test",
                "-imap.example.test",
                MailError::InvalidSettings,
            ),
            (
                "inbox@@example.test",
                "imap.example.test",
                MailError::InvalidSettings,
            ),
        ] {
            assert_eq!(
                Account {
                    email: email.into(),
                    host: host.into(),
                    ..account.clone()
                }
                .validated()
                .err(),
                Some(expected)
            );
        }
    }
}
