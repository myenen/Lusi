import { isTauri } from '@tauri-apps/api/core';
import { Settings } from 'lucide-react';
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type Dispatch, type SetStateAction } from 'react';
import { IconButton, type Filter } from '../components/ui/Controls';
import { TooltipProvider } from '../components/ui/Tooltip';
import { AccountSetup } from '../features/accounts/AccountSetup';
import {
  cancelConnectedRead, imapErrorMessage, inboxFolder, listConnectedAccounts, listConnectedFolders, loadCachedFolder, loadCachedFolders, loadConnectedInbox, newMailRequestId, onInboxSync, onNotificationOpen, onNotificationReady, readConnectedFolder,
  onScheduledChanged, onSentCopyFinished, takeNotificationOpen,
  refreshConnectedInbox, removeConnectedAccount, switchConnectedAccount, updateConnectedMessage, updateConnectedMessages,
  type ConnectedAccount, type ConnectedInbox, type GmailCategory, type ImapHeader, type MessageAction, type MessageKey, type NotificationOpen, type OpenedMessage, type SentCopyStatus,
} from '../features/accounts/imap-api';
import { draftBodyWithSignature } from '../features/mail/compose-html';
import { Composer, emptyDraft, type ComposeMode, type ComposerHandle, type Draft, type ResponseMode } from '../features/mail/Composer';
import { ConnectedMessageBody } from '../features/mail/ConnectedMessageBody';
import { connectedMessageId, connectedMessageRows, folderDisplayName } from '../features/mail/connected-mail';
import { MailList } from '../features/mail/MailList';
import { MessageConversation } from '../features/mail/MessageConversation';
import { MessageReader } from '../features/mail/MessageReader';
import { ScheduledMail } from '../features/mail/ScheduledMail';
import { Sidebar } from '../features/mail/Sidebar';
import { SidebarAccount } from '../features/mail/SidebarAccount';
import { useMailSounds } from '../features/mail/send-sound';
import { useOlderMessages, type SavedMessagePages } from '../features/mail/useOlderMessages';
import { mergeMessageResults, useMessageSearch } from '../features/mail/useMessageSearch';
import { SettingsDrawer } from '../features/settings/SettingsDrawer';
import { onDesktopMenuAction, type DesktopMenuAction } from './desktop-events';
import { catalog, LocaleContext } from './i18n';
import { PaneDivider } from './PaneDivider';
import { ThemeSelect } from './ThemeSelect';
import { defaultThemeId, resolveThemeId, useColorScheme } from './themes';
import { useUiPreferences } from './ui-preferences';

const hasMacTitleBar = /\bMacintosh\b/.test(navigator.userAgent) && navigator.maxTouchPoints < 2;
const folderOrder = ['inbox', 'flagged', 'sent', 'drafts', 'archive', 'trash', 'junk', 'all', 'custom'];
const noDrafts: Record<string, Draft> = {};
const emptyHeaders: ImapHeader[] = [];

function applyMessageAction(headers: ImapHeader[], ids: ReadonlySet<string>, action: MessageAction) {
  return headers.flatMap((header) => {
    if (!ids.has(connectedMessageId(header.key))) return [header];
    switch (action) {
      case 'read': return [{ ...header, unread: false }];
      case 'unread': return [{ ...header, unread: true }];
      case 'star': return [{ ...header, starred: true }];
      case 'unstar': return [{ ...header, starred: false }];
      default: return [];
    }
  });
}

type PendingAction = { folder: string; ids: Set<string>; action: MessageAction };
type Delivery = { id: string; accountId: number; mode: ComposeMode; draft: Draft; error?: string };
type SubmitDelivery = (mode: ComposeMode, draft: Draft, replacedId: string, submit: () => Promise<SentCopyStatus>,
  confirmed: (copy: SentCopyStatus) => void) => void;

type FolderPosition = { top: number; selectedId?: string; oldestFirst?: boolean; pages?: SavedMessagePages };
type MailboxPosition = { folder: string; views: Map<string, FolderPosition> };

export function App() {
  const desktop = isTauri();
  const [inbox, setInbox] = useState<ConnectedInbox | null | undefined>(() => desktop ? undefined : null);
  const [startupAccountId, setStartupAccountId] = useState<number>();
  const [accountDrafts, setAccountDrafts] = useState<Record<number, Record<string, Draft>>>({});
  const [positions] = useState(() => new Map<number, MailboxPosition>());
  const [deliveries, setDeliveries] = useState<Delivery[]>([]);
  const [sentRevisions, setSentRevisions] = useState<Record<number, number>>({});
  const [sentCopyWarnings, setSentCopyWarnings] = useState<Record<number, boolean>>({});
  const deliverySequence = useRef(0);
  const removedAccounts = useRef(new Set<number>());
  const [accountLoadFailed, setAccountLoadFailed] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [notification, setNotification] = useState<NotificationOpen>();
  const [scheduledOpen, setScheduledOpen] = useState(false);
  const openingNotification = useRef(false);
  const ui = useUiPreferences();
  const { preferences, locale, error, ready } = ui;
  const hasMailbox = Boolean(inbox);
  const appearance = hasMailbox ? preferences.theme : 'light';
  const themeId = hasMailbox ? resolveThemeId(preferences.themeId) : defaultThemeId;
  const colorScheme = useColorScheme(appearance);
  const labels = catalog[locale];

  useEffect(() => { document.documentElement.lang = locale; }, [locale]);

  useEffect(() => {
    if (!desktop) return;
    let current = true;
    loadConnectedInbox().then(
      (loaded) => {
        if (!current || openingNotification.current) return;
        setStartupAccountId(loaded?.accountId);
        setInbox(loaded);
      },
      () => { if (current && !openingNotification.current) setAccountLoadFailed(true); },
    );
    return () => { current = false; };
  }, [desktop, loadAttempt]);

  useEffect(() => {
    if (!desktop) return;
    let active = true;
    function applyTarget(target: NotificationOpen) {
      if (!active || removedAccounts.current.has(target.inbox.accountId)) return;
      openingNotification.current = true;
      setAccountLoadFailed(false);
      setNotification(target);
      setScheduledOpen(false);
      setStartupAccountId(undefined);
      setInbox(target.inbox);
    }
    function takePending() {
      if (!active) return;
      void takeNotificationOpen().then((target) => { if (target) applyTarget(target); }).catch(() => {});
    }
    const registrations = [onNotificationOpen(applyTarget), onNotificationReady(takePending)];
    void registrations[1].then(takePending).catch(() => {});
    void registrations[0].catch(() => {});
    return () => {
      active = false;
      for (const registration of registrations) {
        void registration.then((unlisten) => unlisten()).catch(() => {});
      }
    };
  }, [desktop]);

  useEffect(() => {
    if (!desktop) return;
    let active = true;
    const warningTimers = new Map<number, number>();
    const registration = onSentCopyFinished(({ accountId, saved }) => {
      if (!active || removedAccounts.current.has(accountId)) return;
      if (saved) {
        setSentRevisions((current) => ({ ...current, [accountId]: (current[accountId] ?? 0) + 1 }));
        return;
      }
      setSentCopyWarnings((current) => ({ ...current, [accountId]: true }));
      window.clearTimeout(warningTimers.get(accountId));
      warningTimers.set(accountId, window.setTimeout(() => {
        warningTimers.delete(accountId);
        setSentCopyWarnings((current) => {
          const remaining = { ...current };
          delete remaining[accountId];
          return remaining;
        });
      }, 7000));
    });
    void registration.catch(() => {});
    return () => {
      active = false;
      for (const timer of warningTimers.values()) window.clearTimeout(timer);
      void registration.then((unlisten) => unlisten()).catch(() => {});
    };
  }, [desktop]);

  function queueDelivery(
    accountId: number, mode: ComposeMode, draft: Draft, replacedId: string,
    submit: () => Promise<SentCopyStatus>, confirmed: (copy: SentCopyStatus) => void,
  ) {
    const job: Delivery = { id: `delivery-${++deliverySequence.current}`, accountId, mode, draft };
    setDeliveries((current) => [...current.filter(({ id }) => id !== replacedId), job]);
    void submit().then((copy) => {
      setDeliveries((current) => current.filter((entry) => entry !== job));
      if (removedAccounts.current.has(accountId)) return;
      if (copy !== 'pending' && copy !== 'unavailable') {
        setSentRevisions((current) => ({ ...current, [accountId]: (current[accountId] ?? 0) + 1 }));
      }
      confirmed(copy);
    }, (error: unknown) => {
      setDeliveries((current) => current.map((entry) => entry === job
        ? { ...job, error: typeof error === 'string' ? error : 'unknown' } : entry));
    });
  }

  async function removeAccount(accountId: number) {
    const next = await removeConnectedAccount(accountId);
    removedAccounts.current.add(accountId);
    positions.delete(accountId);
    setAccountDrafts((current) => {
      const remaining = { ...current };
      delete remaining[accountId];
      return remaining;
    });
    setSentRevisions((current) => {
      const remaining = { ...current };
      delete remaining[accountId];
      return remaining;
    });
    setDeliveries((current) => current.filter((job) => job.accountId !== accountId));
    setNotification((current) => current?.inbox.accountId === accountId ? undefined : current);
    setStartupAccountId((current) => current === accountId ? undefined : current);
    if (!next) setScheduledOpen(false);
    setInbox((current) => current?.accountId === next?.accountId ? current : next);
  }

  return (
    <TooltipProvider><LocaleContext value={locale}>
      <div className="workspace" data-theme={appearance} data-theme-id={themeId} data-color-scheme={colorScheme}
        data-window-chrome={hasMacTitleBar ? 'macos' : undefined}>
        {ready && accountLoadFailed && <main className="account-setup">
          {hasMacTitleBar && <div className="window-drag-area" data-tauri-drag-region="" aria-hidden="true" />}
          <div className="account-setup-card glass-panel">
            <p role="alert">{labels.accountSetup.loadFailed}</p>
            <button className="compose-button" type="button" onClick={() => {
              setAccountLoadFailed(false);
              setLoadAttempt((attempt) => attempt + 1);
            }}>{labels.accountSetup.retry}</button>
          </div>
        </main>}
        {ready && inbox !== undefined && (inbox
          ? <MailboxWorkspace key={inbox.accountId} ui={ui} themeId={themeId} colorScheme={colorScheme} positions={positions}
            inbox={inbox} notification={notification?.inbox.accountId === inbox.accountId ? notification : undefined}
            scheduledOpen={scheduledOpen} onScheduledViewChange={setScheduledOpen}
            onAccountRemove={removeAccount}
            syncOnOpen={startupAccountId === inbox.accountId} onAccountChanged={(updated) => {
              setNotification(undefined);
              setStartupAccountId(undefined);
              setInbox(updated);
            }}
            onRefresh={(update) => setInbox((current) => current?.accountId === inbox.accountId
              ? (typeof update === 'function' ? update(current) : update) : current)}
            deliveries={deliveries.filter(({ accountId }) => accountId === inbox.accountId)}
            queueDelivery={(mode, draft, replacedId, submit, confirmed) =>
              queueDelivery(inbox.accountId, mode, draft, replacedId, submit, confirmed)}
            forgetDelivery={(id) => setDeliveries((current) => current.filter((entry) => entry.id !== id))}
            sentRevision={sentRevisions[inbox.accountId] ?? 0}
            sentCopyWarning={sentCopyWarnings[inbox.accountId] ?? false}
            drafts={accountDrafts[inbox.accountId] ?? noDrafts}
            setDrafts={(update) => {
              if (removedAccounts.current.has(inbox.accountId)) return;
              setAccountDrafts((current) => ({
                ...current, [inbox.accountId]: update(current[inbox.accountId] ?? noDrafts),
              }));
            }} />
          : <AccountSetup hasMacTitleBar={hasMacTitleBar} desktop={desktop}
            onConnected={setInbox} />)}
        {error && <p className="preference-error" role="status">{labels.preferenceErrors[error]}</p>}
      </div>
    </LocaleContext></TooltipProvider>
  );
}

function MailboxWorkspace({ ui, themeId, colorScheme, inbox, notification, syncOnOpen, onAccountChanged, onAccountRemove, onRefresh, drafts, setDrafts, scheduledOpen, onScheduledViewChange, deliveries, queueDelivery, forgetDelivery, sentRevision, sentCopyWarning, positions }: {
  ui: ReturnType<typeof useUiPreferences>;
  themeId: string;
  colorScheme: 'light' | 'dark';
  inbox: ConnectedInbox;
  notification?: NotificationOpen;
  syncOnOpen: boolean;
  scheduledOpen: boolean;
  onScheduledViewChange: (open: boolean) => void;
  onAccountChanged: (inbox: ConnectedInbox) => void;
  onAccountRemove: (id: number) => Promise<void>;
  onRefresh: Dispatch<SetStateAction<ConnectedInbox>>;
  drafts: Record<string, Draft>;
  deliveries: Delivery[];
  queueDelivery: SubmitDelivery;
  forgetDelivery: (id: string) => void;
  sentRevision: number;
  sentCopyWarning: boolean;
  setDrafts: (update: (current: Record<string, Draft>) => Record<string, Draft>) => void;
  positions: Map<number, MailboxPosition>;
}) {
  const { preferences, locale, update } = ui;
  const labels = catalog[locale];
  const accountId = inbox.accountId;
  const [position] = useState<MailboxPosition>(() => positions.get(accountId) ?? { folder: inboxFolder.id, views: new Map() });
  const [restoreTop, setRestoreTop] = useState(() => position.views.get(position.folder)?.top ?? 0);
  const [initialPages] = useState(() => position.views.get(position.folder)?.pages);
  const [signature, setSignature] = useState({ value: inbox.signature ?? '', isHtml: inbox.signatureIsHtml ?? false });
  const [accounts, setAccounts] = useState<ConnectedAccount[]>();
  const [accountsLoadFailed, setAccountsLoadFailed] = useState(false);
  const [accountsAttempt, setAccountsAttempt] = useState(0);
  const [quickSwitching, setQuickSwitching] = useState(false);
  const [folders, setFolders] = useState([inboxFolder]);
  const [folder, setFolder] = useState(position.folder);
  const [folderError, setFolderError] = useState<unknown>();
  const [foldersLoading, setFoldersLoading] = useState(true);
  const [foldersAttempt, setFoldersAttempt] = useState(0);
  const [folderResult, setFolderResult] = useState<{ folder: string; headers?: ImapHeader[]; before?: MessageKey; error?: unknown }>();
  const [folderAttempt, setFolderAttempt] = useState(0);
  const [scheduledSentRevision, setScheduledSentRevision] = useState(0);
  const [folderRefreshing, setFolderRefreshing] = useState(position.folder !== inboxFolder.id);
  const [readerAttempt, setReaderAttempt] = useState(0);
  const [inboxRefreshing, setInboxRefreshing] = useState(false);
  const [startupSyncing, setStartupSyncing] = useState(syncOnOpen);
  const startupRequest = useRef<Promise<ConnectedInbox>>(undefined);
  const [inboxBefore, setInboxBefore] = useState(() => inbox.headers.at(-1)?.key);
  const [inboxError, setInboxError] = useState<unknown>();
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [gmailCategory, setGmailCategory] = useState<GmailCategory>();
  const [oldestFirst, setOldestFirst] = useState(() => position.views.get(position.folder)?.oldestFirst ?? false);
  const [selectedId, setSelectedId] = useState(() => position.views.get(position.folder)?.selectedId);
  const [notificationHeader, setNotificationHeader] = useState<ImapHeader>();
  const [selection, setSelection] = useState<Set<string>>();
  const [mobilePane, setMobilePane] = useState<'list' | 'reader'>('list');
  const [showFolders, setShowFolders] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [composer, setComposer] = useState<{ id: string; mode: ComposeMode }>();
  const [opened, setOpened] = useState<{ id: string; message: OpenedMessage }>();
  const [notice, setNotice] = useState<'sent' | 'sentWithoutCopy' | 'scheduled' | 'archive' | 'trash' | 'restore' | 'notificationMissing' | { count: number } | { switchError: unknown }>();
  const [flight, setFlight] = useState(0);
  const [pendingActions, setPendingActions] = useState<PendingAction[]>([]);
  const [actionError, setActionError] = useState<{ folder: string; source: 'list' | 'reader'; error: unknown }>();
  const actionQueue = useRef<PendingAction[]>([]);
  const composeTrigger = useRef<HTMLElement>(null);
  const composerPanel = useRef<ComposerHandle>(null);
  const sounds = useMailSounds();
  const mailShell = useRef<HTMLDivElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const folderToggle = useRef<HTMLButtonElement>(null);
  const settingsTrigger = useRef<HTMLButtonElement>(null);
  const messageTrigger = useRef<HTMLButtonElement>(null);
  const readerHeading = useRef<HTMLHeadingElement>(null);

  const savedAccounts = accounts ?? [{ id: accountId, email: inbox.email }];
  const isInbox = folder === inboxFolder.id;
  const result = folderResult?.folder === folder ? folderResult : undefined;
  const folderPage = result?.headers ? result : undefined;
  const baseHeaders = isInbox ? inbox.headers : folderPage?.headers ?? emptyHeaders;
  const older = useOlderMessages(accountId, folder, isInbox ? inboxBefore : folderPage?.before, initialPages);
  const loadedHeaders = useMemo(() => {
    if (!older.headers.length) return baseHeaders;
    const generation = baseHeaders[0]?.key.uidValidity;
    const known = new Set(baseHeaders.map(({ key }) => connectedMessageId(key)));
    return [...baseHeaders, ...older.headers.filter(({ key }) =>
      (generation === undefined || key.uidValidity === generation) && !known.has(connectedMessageId(key)))];
  }, [baseHeaders, older.headers]);
  const busy = isInbox ? inboxRefreshing : !folderPage && (!result || folderRefreshing);
  const failure = isInbox ? inboxError : result?.error;
  const searchText = query.trim();
  const hasGmailCategories = isInbox && inbox.oauthProvider === 'gmail';
  const category = hasGmailCategories ? gmailCategory : undefined;
  const serverFiltered = Boolean(searchText || category);
  const rememberPosition = !serverFiltered && filter === 'all';
  const search = useMessageSearch(accountId, folder, searchText, filter === 'unread', oldestFirst, category);
  const sourceHeaders = useMemo(() => {
    if (!searchText || category) return search.headers ?? (category ? emptyHeaders : loadedHeaders);
    const needle = searchText.toLocaleLowerCase(locale);
    const addressNeedle = searchText.toLowerCase();
    const matches = loadedHeaders.filter(({ address, sender, subject }) => address.toLowerCase().includes(addressNeedle)
      || sender.toLocaleLowerCase(locale).includes(needle) || subject.toLocaleLowerCase(locale).includes(needle));
    return mergeMessageResults(matches, search.headers ?? [], oldestFirst);
  }, [category, loadedHeaders, locale, oldestFirst, search.headers, searchText]);
  const headers = useMemo(() => pendingActions.reduce((rows, operation) => operation.folder === folder
    ? applyMessageAction(rows, operation.ids, operation.action) : rows, sourceHeaders), [pendingActions, folder, sourceHeaders]);
  const pendingIds = new Set(pendingActions.filter((operation) => operation.folder === folder).flatMap(({ ids }) => [...ids]));
  const rows = useMemo(() => connectedMessageRows(headers, locale, { unknownSender: labels.connectedInbox.unknownSender, untitled: labels.untitled }),
    [headers, labels, locale]);
  const messages = rows.filter((message) => filter === 'all' || message.unread);
  if (oldestFirst && !serverFiltered) messages.reverse();
  const selectedHeader = headers.find(({ key }) => connectedMessageId(key) === selectedId)
    ?? (isInbox && notificationHeader && connectedMessageId(notificationHeader.key) === selectedId
      ? pendingActions.reduce((rows, operation) => operation.folder === folder
        ? applyMessageAction(rows, operation.ids, operation.action) : rows, [notificationHeader])[0] : undefined);
  const selected = rows.find(({ id }) => id === selectedId)
    ?? (selectedHeader && connectedMessageRows([selectedHeader], locale, {
      unknownSender: labels.connectedInbox.unknownSender, untitled: labels.untitled,
    })[0]);
  const messageId = JSON.stringify([folder, selected?.id]);
  const openedMessage = opened?.id === messageId ? opened.message : undefined;
  const selectedBody = selectedHeader && <ConnectedMessageBody key={`${connectedMessageId(selectedHeader.key)}:${readerAttempt}`}
    accountId={accountId} folder={folder} messageKey={selectedHeader.key} unread={selectedHeader.unread}
    themeId={themeId} colorScheme={colorScheme}
    onOpened={(message) => {
      setOpened(message ? { id: messageId, message } : undefined);
      if (message?.attachments?.length && !selectedHeader.hasAttachments) {
        patchHeaders(folder, (current) => current.map((header) => connectedMessageId(header.key) === selected?.id
          ? { ...header, hasAttachments: true } : header));
      }
    }}
    onSeen={(source, key) => applyHeaderActions(source, [key], 'read')} />;
  const canRespond = inbox.canSend && Boolean(openedMessage?.reply?.to.length);
  const canForward = inbox.canSend && Boolean(openedMessage);
  const visiblePane = scheduledOpen || selected ? mobilePane : 'list';
  const currentFolder = folders.find(({ id }) => id === folder);
  const sentRefresh = currentFolder?.kind === 'sent' ? sentRevision + scheduledSentRevision : 0;
  const hasOtherFolder = (kind: 'archive' | 'trash') => folders.some((entry) => entry.kind === kind && entry.id !== folder);
  const inTrash = currentFolder?.kind === 'trash';
  const canArchive = !inTrash && hasOtherFolder('archive');
  const canTrash = hasOtherFolder('trash');

  useLayoutEffect(() => {
    positions.set(accountId, position);
    position.folder = folder;
    const view = position.views.get(folder) ?? { top: 0 };
    if (rememberPosition) {
      view.selectedId = selectedId;
      view.oldestFirst = oldestFirst;
    }
    if (older.folder === folder) {
      view.pages = { folder, headers: older.headers, nextBefore: older.nextBefore };
    } else {
      view.pages = undefined;
    }
    position.views.set(folder, view);
  }, [positions, accountId, position, folder, selectedId, oldestFirst, rememberPosition, older.folder, older.headers, older.nextBefore]);
  const switchFailed = typeof notice === 'object' && 'switchError' in notice;
  const failedDelivery = deliveries.find(({ error }) => error !== undefined);
  const sending = deliveries.some(({ error }) => error === undefined);
  const noticeText = typeof notice === 'object'
    ? 'count' in notice ? labels.bulkUpdated(notice.count) : imapErrorMessage(notice.switchError, labels.imapErrors) :
    notice === 'scheduled' ? labels.messageScheduled :
    notice === 'archive' ? labels.messageArchived :
    notice === 'trash' ? labels.messageTrashed : notice === 'restore' ? labels.messageRestored :
    notice === 'notificationMissing' ? labels.notificationMissing : undefined;
  const deliveryNotice = sentCopyWarning || notice === 'sentWithoutCopy' ? labels.sentWithoutCopy
    : notice === 'sent' ? labels.messageSent : undefined;

  useEffect(() => {
    let current = true;
    listConnectedAccounts().then(
      (result) => { if (current) setAccounts(result); },
      () => { if (current) setAccountsLoadFailed(true); },
    );
    return () => { current = false; };
  }, [accountsAttempt]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(undefined), switchFailed || notice === 'sentWithoutCopy' ? 7000 : 3600);
    return () => window.clearTimeout(timer);
  }, [notice, switchFailed]);

  useEffect(() => {
    let current = true;
    function applyDirectory(result: typeof folders) {
      const list = result.some(({ id }) => id === inboxFolder.id) ? result : [inboxFolder, ...result];
      setFolders([...list].sort((first, second) => folderOrder.indexOf(first.kind) - folderOrder.indexOf(second.kind)
        || first.name.localeCompare(second.name)));
    }
    void (async () => {
      const cached = await loadCachedFolders(accountId).catch(() => null);
      if (!current) return;
      if (cached) applyDirectory(cached);
      try {
        const fresh = await listConnectedFolders(accountId);
        if (current) applyDirectory(fresh);
      } catch (error) {
        if (current) setFolderError(error ?? 'unknown');
      } finally {
        if (current) setFoldersLoading(false);
      }
    })();
    return () => { current = false; };
  }, [accountId, foldersAttempt]);

  useEffect(() => {
    let active = true;
    const registration = onScheduledChanged((sentAccountId) => {
      if (active && sentAccountId === accountId) setScheduledSentRevision((revision) => revision + 1);
    });
    void registration.catch(() => {});
    return () => {
      active = false;
      void registration.then((unlisten) => unlisten()).catch(() => {});
    };
  }, [accountId]);

  const applyFolderHeaders = useEffectEvent((source: string, headers: ImapHeader[], cached = false) => {
    const previous = folderPage?.headers;
    if (cached && previous) return;
    if (!cached && (!previous || previous.length !== headers.length ||
      headers.some(({ key }, index) => connectedMessageId(key) !== connectedMessageId(previous[index].key)))) {
      older.reset(source);
    }
    setFolderResult({ folder: source, headers, before: headers.at(-1)?.key });
  });

  useEffect(() => {
    if (isInbox) return;
    let current = true;
    let readId: string | undefined;
    void (async () => {
      const cached = await loadCachedFolder(accountId, folder).catch(() => null);
      if (!current) return;
      if (cached) applyFolderHeaders(folder, cached, true);
      readId = newMailRequestId();
      try {
        const headers = await readConnectedFolder(accountId, folder, readId);
        if (current) applyFolderHeaders(folder, headers);
      } catch (error) {
        if (current) setFolderResult((previous) => ({
          ...(previous?.folder === folder ? previous : { folder }), error: error ?? 'unknown',
        }));
      } finally {
        readId = undefined;
        if (current) setFolderRefreshing(false);
      }
    })();
    return () => {
      current = false;
      if (readId) void cancelConnectedRead(readId).catch(() => {});
    };
  }, [accountId, folder, folderAttempt, isInbox, sentRefresh]);

  function replaceInbox(updated: ConnectedInbox) {
    setInboxBefore(updated.headers.at(-1)?.key);
    onRefresh(updated);
  }

  const openNotification = useEffectEvent(({ inbox: updated, header }: NotificationOpen) => {
    const id = header && connectedMessageId(header.key);
    const inSnapshot = updated.headers.some(({ key }) => connectedMessageId(key) === id);
    chooseFolder(inboxFolder.id);
    older.reset(inboxFolder.id);
    setInboxBefore(updated.headers.at(-1)?.key);
    setSettingsOpen(false);
    setComposer(undefined);
    setQuery('');
    setFilter('all');
    setGmailCategory(undefined);
    setSelection(undefined);
    setSelectedId(id ?? undefined);
    setNotificationHeader(inSnapshot ? undefined : header ?? undefined);
    setMobilePane(header ? 'reader' : 'list');
    setNotice(header ? undefined : 'notificationMissing');
  });

  useEffect(() => {
    if (!notification) return;
    let current = true;
    // Apply the event after React has mounted the destination account's workspace.
    queueMicrotask(() => { if (current) openNotification(notification); });
    return () => { current = false; };
  }, [notification]);

  const applyBackgroundSnapshot = useEffectEvent((updated: ConnectedInbox) => {
    if (updated.accountId !== accountId) return;
    const changedWindow = updated.headers.length !== inbox.headers.length
      || updated.headers.some(({ key }, index) => connectedMessageId(key) !== connectedMessageId(inbox.headers[index].key));
    if (changedWindow) {
      older.reset(inboxFolder.id);
      if (isInbox && !serverFiltered) {
        const visibleIds = new Set<string>(updated.headers.map(({ key }) => connectedMessageId(key)));
        setSelection((current) => current && new Set([...current].filter((id) => visibleIds.has(id))));
      }
    }
    const failedSearch = serverFiltered && search.serverFailed;
    const changedCategory = category && (changedWindow || updated.headers.some((header, index) =>
      header.unread !== inbox.headers[index]?.unread || header.starred !== inbox.headers[index]?.starred));
    if (!scheduledOpen && (failedSearch || changedCategory)) {
      search.retry();
    }
    replaceInbox(updated);
    setInboxError(undefined);
  });

  useEffect(() => {
    let active = true;
    const registration = onInboxSync((updated) => { if (active) applyBackgroundSnapshot(updated); });
    void registration.catch(() => {});
    return () => {
      active = false;
      void registration.then((unlisten) => unlisten()).catch(() => {});
    };
  }, []);

  useEffect(() => {
    if (!syncOnOpen) return;
    let current = true;
    // React may replay effects on startup. Reuse the same IMAP request.
    startupRequest.current ??= refreshConnectedInbox(accountId, true);
    void startupRequest.current.then(
      (updated) => { if (current) applyBackgroundSnapshot(updated); },
      (error: unknown) => { if (current) setInboxError(error ?? 'unknown'); },
    ).finally(() => {
      if (!current) return;
      startupRequest.current = undefined;
      setStartupSyncing(false);
    });
    return () => { current = false; };
  }, [accountId, syncOnOpen]);

  function refresh() {
    if (busy || (isInbox ? startupSyncing : folderRefreshing) || actionQueue.current.length) return;
    if (selection) setSelection(new Set());
    if (serverFiltered) search.retry();
    setActionError(undefined);
    if (!foldersLoading) {
      setFolderError(undefined);
      setFoldersLoading(true);
      setFoldersAttempt((attempt) => attempt + 1);
    }
    if (!isInbox) {
      setFolderRefreshing(true);
      setFolderResult((previous) => previous && { ...previous, error: undefined });
      setFolderAttempt((attempt) => attempt + 1);
      return;
    }
    setInboxRefreshing(true);
    setInboxError(undefined);
    void refreshConnectedInbox(accountId).then((updated) => {
      // An unrelated folder may have started paging while Inbox refreshed.
      older.reset(inboxFolder.id);
      replaceInbox(updated);
    }, (error: unknown) => setInboxError(error ?? 'unknown'))
      .finally(() => setInboxRefreshing(false));
  }

  function applyHeaderActions(source: string, keys: MessageKey[], action: MessageAction) {
    const ids = new Set(keys.map(connectedMessageId));
    patchHeaders(source, (rows) => applyMessageAction(rows, ids, action));
  }

  function patchHeaders(source: string, updateHeaders: (headers: ImapHeader[]) => ImapHeader[]) {
    older.patch(source, updateHeaders);
    search.patch(source, updateHeaders);
    if (source === inboxFolder.id) {
      setNotificationHeader((current) => current && updateHeaders([current])[0]);
      onRefresh((current) => ({ ...current, headers: updateHeaders(current.headers) }));
    } else {
      setFolderResult((current) => current?.folder === source && current.headers
        ? { ...current, headers: updateHeaders(current.headers) } : current);
    }
  }

  async function handleAction(action: MessageAction, source: 'list' | 'reader', key?: MessageKey) {
    if (busy || (!key && !selection)) return;
    const selectedIds = new Set(messages.filter((message) => selection?.has(message.id)
      && (action !== 'read' || message.unread) && (action !== 'unread' || !message.unread)).map(({ id }) => id));
    const locked = new Set(actionQueue.current.filter((operation) => operation.folder === folder).flatMap(({ ids }) => [...ids]));
    const keys = (key ? [key] : headers.filter((header) => selectedIds.has(connectedMessageId(header.key))).map((header) => header.key))
      .filter((item) => !locked.has(connectedMessageId(item)));
    if (!keys.length) return;
    const isMove = action === 'archive' || action === 'trash' || action === 'restore';
    const operation = { folder, ids: new Set(keys.map(connectedMessageId)), action };
    actionQueue.current = [...actionQueue.current, operation];
    setPendingActions(actionQueue.current);
    setNotice(undefined);
    setActionError(undefined);
    if (action === 'archive' || action === 'trash') {
      sounds.prepare();
      void sounds.play(action);
    }
    try {
      let updated = keys;
      if (key) {
        await updateConnectedMessage(accountId, folder, key, action);
      } else {
        const result = await updateConnectedMessages(accountId, folder, keys, action);
        updated = result.updated;
        if (result.error) {
          setActionError({ folder, source, error: result.error });
          if (result.error === 'actionFailed' || result.error === 'timeout') {
            // A timed-out MOVE may have changed the source folder. Reconcile without replaying it.
            if (!isInbox) {
              void readConnectedFolder(accountId, folder).then((headers) => {
                older.reset(folder);
                setFolderResult((current) => current?.folder === folder
                  ? { folder, headers, before: headers.at(-1)?.key } : current);
              }).catch(() => {});
            }
            if (serverFiltered) search.retry();
          }
        }
      }
      if (!updated.length) return;
      applyHeaderActions(folder, updated, action);
      if (!key) {
        const updatedIds = new Set<string>(updated.map(connectedMessageId));
        setSelection((current) => current && current === selection ? new Set([...current].filter((id) => !updatedIds.has(id))) : current);
        setNotice({ count: updated.length });
      } else if (isMove) {
        setNotice(action);
      }
      if (isMove) {
        if (action === 'restore') {
          await refreshConnectedInbox(accountId).then(replaceInbox, (error: unknown) => setInboxError(error ?? 'unknown'));
        }
      }
    } catch (error) {
      setActionError({ folder, source, error: error ?? 'unknown' });
    } finally {
      actionQueue.current = actionQueue.current.filter((entry) => entry !== operation);
      setPendingActions(actionQueue.current);
    }
  }

  function closeComposer() {
    setComposer(undefined);
    requestAnimationFrame(() => {
      const trigger = composeTrigger.current;
      if (trigger?.getClientRects().length) trigger.focus();
      else (folderToggle.current?.getClientRects().length ? folderToggle.current : searchInput.current)?.focus();
    });
  }

  function completeComposer() {
    if (!composer) return;
    setDrafts((current) => {
      if (current[composer.id] !== drafts[composer.id]) return current;
      const next = { ...current };
      delete next[composer.id];
      return next;
    });
    setComposer((current) => current === composer ? undefined : current);
  }

  function respond(mode: ResponseMode, trigger: HTMLButtonElement) {
    if (!selectedHeader || !openedMessage) return;
    respondToMessage(mode, trigger, folder, selectedHeader, openedMessage);
  }

  function respondToMessage(mode: ResponseMode, trigger: HTMLButtonElement, source: string, header: ImapHeader, message: OpenedMessage) {
    if (composer || !inbox.canSend || (mode !== 'forward' && !message.reply?.to.length)) return;
    const id = JSON.stringify([JSON.stringify([source, connectedMessageId(header.key)]), mode]);
    const forward = mode === 'forward';
    const originalSubject = header.subject;
    const prefix = forward ? 'Fwd:' : 'Re:';
    const hasPrefix = forward ? /^(?:fw|fwd):\s*/i.test(originalSubject) : /^re:\s*/i.test(originalSubject);
    const subject = hasPrefix ? originalSubject : `${prefix} ${originalSubject}`.trimEnd();
    const senderName = header.sender || header.address || labels.connectedInbox.unknownSender;
    const sender = header.address && header.address !== senderName ? `${senderName} <${header.address}>` : senderName;
    const originalBody = message.body?.slice(0, 200_000) ?? '';
    const intro = forward ? labels.forwardedMessage : labels.originalMessage;
    const original = `— ${intro} —\n${labels.from}: ${sender}\n${labels.subject}: ${originalSubject}\n\n${originalBody}`;
    const reply = message.reply;
    setDrafts((current) => current[id] ? current : {
      ...current,
      [id]: {
        ...emptyDraft,
        to: forward ? '' : reply?.to.join(', ') ?? '',
        cc: mode === 'replyAll' ? reply?.cc.join(', ') ?? '' : '',
        subject: Array.from(subject).slice(0, 240).join(''),
        ...draftBodyWithSignature(
          forward ? original : original.split('\n').map((line) => `> ${line}`).join('\n'),
          signature.value, signature.isHtml,
        ),
        replyThread: forward ? undefined : reply?.thread ?? undefined,
      },
    });
    composeTrigger.current = trigger;
    setComposer({ id, mode });
  }

  useLayoutEffect(() => {
    const shell = mailShell.current;
    const motion = window.matchMedia?.('(prefers-reduced-motion: no-preference)');
    if (!shell?.animate || !motion?.matches) return;

    const visiblePanes = Array.from(shell.querySelectorAll<HTMLElement>(':scope > :is(.sidebar, .mail-list, .reader)'))
      .filter((pane) => pane.getClientRects().length > 0);
    const revealMask = {
      maskImage: 'linear-gradient(to bottom, black 45%, transparent 55%)',
      maskRepeat: 'no-repeat',
      maskSize: '100% 225%',
    };
    const animations = visiblePanes.map((pane, index) => pane.animate(
      [
        { ...revealMask, maskPosition: '50% 100%', filter: 'blur(6px)' },
        { ...revealMask, maskPosition: '50% 0%', filter: 'blur(0px)' },
      ],
      { duration: 450, delay: index * 125, easing: 'ease-out', fill: 'backwards' },
    ));
    const cancel = () => animations.forEach((animation) => animation.cancel());
    motion.addEventListener('change', cancel);
    return () => {
      motion.removeEventListener('change', cancel);
      cancel();
    };
  }, [themeId, colorScheme]);


  useEffect(() => {
    if (scheduledOpen || !messageTrigger.current || !window.matchMedia?.('(max-width: 46rem)').matches) return;
    if (visiblePane === 'reader') readerHeading.current?.focus();
    else if (messageTrigger.current.isConnected) messageTrigger.current.focus();
    else searchInput.current?.focus();
  }, [scheduledOpen, visiblePane]);

  useEffect(() => {
    if (!showFolders) return;
    const compact = window.matchMedia('(max-width: 64rem)');
    const closeOnExpand = () => { if (!compact.matches) setShowFolders(false); };
    compact.addEventListener('change', closeOnExpand);
    return () => compact.removeEventListener('change', closeOnExpand);
  }, [showFolders]);

  function closeFolders() {
    setShowFolders(false);
    requestAnimationFrame(() => folderToggle.current?.focus());
  }

  const startCompose = useCallback((trigger: HTMLElement | null) => {
    if (composer) {
      composerPanel.current?.reveal();
      return;
    }
    composeTrigger.current = trigger;
    setShowFolders(false);
    if (signature.value) {
      const draft = { ...emptyDraft, ...draftBodyWithSignature('', signature.value, signature.isHtml) };
      setDrafts((current) => current.new ? current : { ...current, new: draft });
    }
    setComposer({ id: 'new', mode: 'new' });
  }, [composer, setDrafts, signature]);

  function openSettings() {
    if (accountsLoadFailed) {
      setAccountsLoadFailed(false);
      setAccountsAttempt((attempt) => attempt + 1);
    }
    setShowFolders(false);
    setSettingsOpen(true);
  }

  const runMenuAction = useEffectEvent((action: DesktopMenuAction) => {
    if (composer || settingsOpen || document.querySelector('.mail-print-dialog[open]') || quickSwitching) return;
    switch (action) {
      case 'inbox': chooseFolder(inboxFolder.id); break;
      case 'compose': if (inbox.canSend) startCompose(null); break;
      case 'settings': openSettings(); break;
    }
  });

  useEffect(() => {
    let active = true;
    const registration = onDesktopMenuAction((action) => { if (active) runMenuAction(action); });
    void registration.catch(() => {});
    return () => {
      active = false;
      void registration.then((unlisten) => unlisten()).catch(() => {});
    };
  }, []);

  useEffect(() => {
    function onShortcut(event: KeyboardEvent) {
      if (event.defaultPrevented || settingsOpen || composer || document.activeElement?.closest('.mail-print-dialog')) return;
      if (showFolders && event.key === 'Escape') {
        event.preventDefault();
        closeFolders();
      } else if (!event.repeat && inbox.canSend && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key === 'n') {
        event.preventDefault();
        startCompose(document.activeElement instanceof HTMLElement ? document.activeElement : null);
      } else if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key === 'k') {
        event.preventDefault();
        if (showFolders) closeFolders();
        setMobilePane('list');
        requestAnimationFrame(() => searchInput.current?.focus());
      }
    }
    window.addEventListener('keydown', onShortcut);
    return () => window.removeEventListener('keydown', onShortcut);
  }, [composer, inbox.canSend, settingsOpen, showFolders, startCompose]);

  async function switchAccount(id: number) {
    if (id !== accountId) onAccountChanged(await switchConnectedAccount(id));
  }

  async function quickSwitchAccount(id: number) {
    if (quickSwitching || id === accountId) return;
    setNotice(undefined);
    setQuickSwitching(true);
    try {
      await switchAccount(id);
    } catch (error) {
      setNotice({ switchError: error ?? 'unknown' });
    } finally {
      setQuickSwitching(false);
    }
  }

  function chooseFolder(next: string) {
    onScheduledViewChange(false);
    if (scheduledOpen && next === folder) setRestoreTop(position.views.get(folder)?.top ?? 0);
    if (next !== folder) {
      const saved = position.views.get(next);
      older.restore(saved?.pages);
      setRestoreTop(saved?.top ?? 0);
      if (saved?.oldestFirst !== undefined) setOldestFirst(saved.oldestFirst);
      setActionError(undefined);
      setFolderRefreshing(next !== inboxFolder.id);
      setFolderResult(undefined);
      setFolder(next);
      setSelectedId(saved?.selectedId);
      setNotificationHeader(undefined);
      setSelection(undefined);
      setQuery('');
      setFilter('all');
      setGmailCategory(undefined);
    }
    setMobilePane('list');
    if (showFolders) closeFolders();
  }

  return (
    <>
      <div ref={mailShell} className="mail-shell" data-pane={visiblePane} data-sidebar-collapsed={preferences.sidebarCollapsed} style={{
        '--sidebar-width': `${preferences.sidebarWidth}px`,
        '--list-width': `${preferences.listWidth}px`,
      } as CSSProperties}>
        {hasMacTitleBar && <div className="window-drag-area" data-tauri-drag-region="" aria-hidden="true" />}
        {showFolders && <div className="drawer-backdrop" onClick={closeFolders} />}
        <Sidebar folder={folder} folders={folders} inboxUnread={inbox.headers.filter(({ unread }) => unread).length}
          open={showFolders} collapsed={preferences.sidebarCollapsed} account={
            <SidebarAccount tooltip={preferences.sidebarCollapsed && !showFolders} accountId={accountId} email={inbox.email} accounts={savedAccounts}
              disabled={quickSwitching || pendingActions.length > 0} onSwitch={(id) => void quickSwitchAccount(id)} />
          }
          onToggle={() => update({ sidebarCollapsed: !preferences.sidebarCollapsed })}
          onClose={closeFolders} onSelect={chooseFolder}
          scheduledOpen={scheduledOpen} onOpenScheduled={() => {
            onScheduledViewChange(true);
            setMobilePane('list');
            if (showFolders) closeFolders();
          }}
          canSend={inbox.canSend} onCompose={startCompose}
          status={foldersLoading ? <p className="mailbox-status sidebar-copy" role="status">{labels.connectedInbox.loadingFolders}</p> :
            folderError !== undefined && <p className="mailbox-status sidebar-copy" role="alert">{imapErrorMessage(folderError, labels.imapErrors)}</p>}
          appearance={<ThemeSelect tooltip={preferences.sidebarCollapsed && !showFolders} theme={preferences.theme} onChange={(theme) => update({ theme })} disabled={false} />}
          divider={<PaneDivider pane="sidebarWidth" width={preferences.sidebarWidth} disabled={false} onResize={(sidebarWidth, save) => update({ sidebarWidth }, save)} />}
        />
        {scheduledOpen ? <ScheduledMail foldersOpen={showFolders} folderToggleRef={folderToggle} themeId={themeId} colorScheme={colorScheme}
          onPaneChange={setMobilePane} onToggleFolders={() => setShowFolders(!showFolders)}
          divider={<PaneDivider pane="listWidth" width={preferences.listWidth} disabled={false} onResize={(listWidth, save) => update({ listWidth }, save)} />} /> : <>
          <MailList key={`list:${folder}`} title={currentFolder ? folderDisplayName(currentFolder, labels) : folder} messages={messages} selectedId={selected?.id}
            initialScroll={restoreTop} restoreReady={isInbox || Boolean(folderPage)}
            onScrollPosition={(top) => {
              const view = position.views.get(folder);
              if (rememberPosition && view) view.top = top;
            }}
            search={query} filter={filter} searchRef={searchInput} folderToggleRef={folderToggle} foldersOpen={showFolders}
            oldestFirst={oldestFirst} onSort={setOldestFirst}
            onSearch={(value) => { setQuery(value); if (selection) setSelection(new Set()); }}
            onFilter={(value) => { setFilter(value); if (value !== filter && selection) setSelection(new Set()); }}
            gmailCategories={hasGmailCategories ? { active: category, onChange: (value) => {
              if (value === category) return;
              setGmailCategory(value);
              setSelection(undefined);
              setSelectedId(undefined);
              setNotificationHeader(undefined);
              setActionError(undefined);
              setMobilePane('list');
            } } : undefined}
            selection={selection} onSelectionChange={setSelection} onBulkAction={(action) => void handleAction(action, 'list')}
            onToggleFolders={() => setShowFolders(!showFolders)}
            onSelect={(id, trigger) => {
              messageTrigger.current = trigger; setSelectedId(id); setMobilePane('reader');
            }}
            canArchive={canArchive} canTrash={canTrash} inTrash={inTrash}
            onAction={(id, action) => {
              const header = headers.find(({ key }) => connectedMessageId(key) === id);
              if (header) void handleAction(action, 'list', header.key);
            }}
            busy={busy} pendingIds={pendingIds} refreshing={isInbox ? startupSyncing || inboxRefreshing : folderRefreshing} onRefresh={refresh}
            older={serverFiltered ? (search.nextCursor ? {
              cursor: connectedMessageId(search.nextCursor), loading: Boolean(search.loadingMore),
              onLoad: () => { if (!actionQueue.current.length) void search.loadMore(); },
              error: search.error === undefined ? undefined : imapErrorMessage(search.error, labels.imapErrors),
              searchResults: true,
            } : undefined) : older.cursor && failure === undefined ? {
              cursor: connectedMessageId(older.cursor), loading: older.loading, onLoad: () => { if (!busy && !actionQueue.current.length) void older.load(); },
              error: older.error === undefined ? undefined : imapErrorMessage(older.error, labels.imapErrors),
            } : undefined}
            searchStatus={search.pending ? <p className="mailbox-status" role="status">{category ? labels.loadingGmailCategory : labels.searchingMessages}</p> :
              serverFiltered && search.serverFailed ? <div className="mailbox-status" role="status">
                {category ? labels.gmailCategoryUnavailable : labels.searchUnavailable} <button type="button" className="text-button" onClick={search.retry}>{labels.retrySearch}</button>
              </div> : undefined}
            status={busy || (isInbox && startupSyncing) ? <p className="mailbox-status" role="status">{labels.connectedInbox.refreshing}</p> :
              failure !== undefined ? <p className="account-setup-error" role="alert">{imapErrorMessage(failure, labels.imapErrors)}</p> :
                actionError?.folder === folder && actionError.source === 'list' &&
                  <p className="account-setup-error" role="alert">{imapErrorMessage(actionError.error, labels.imapErrors)}</p>}
            divider={<PaneDivider pane="listWidth" width={preferences.listWidth} disabled={false} onResize={(listWidth, save) => update({ listWidth }, save)} />}
          />
          <MessageReader key={`reader:${folder}`} message={selected} opened={openedMessage} headingRef={readerHeading} inert={showFolders} onBack={() => setMobilePane('list')}
            onRespond={respond} canRespond={canRespond} canForward={canForward}
            onAction={(action) => { if (selectedHeader) void handleAction(action, 'reader', selectedHeader.key); }} actionBusy={busy || Boolean(selected && pendingIds.has(selected.id))}
            actionError={actionError?.folder === folder && actionError.source === 'reader' ? imapErrorMessage(actionError.error, labels.imapErrors) : undefined}
            canArchive={canArchive} canTrash={canTrash} inTrash={inTrash}
            conversation={selectedHeader && <MessageConversation key={messageId} accountId={accountId}
              folder={folder} messageKey={selectedHeader.key} body={selectedBody} locale={locale} themeId={themeId}
              colorScheme={colorScheme} onSeen={(source, key) => applyHeaderActions(source, [key], 'read')}
              onRespond={inbox.canSend ? respondToMessage : undefined} />} />
        </>}
        <IconButton ref={settingsTrigger} className="settings-trigger" label={labels.settings} icon={Settings} tooltip="bottom"
          aria-haspopup="dialog" aria-expanded={settingsOpen} aria-controls={settingsOpen ? 'settings-drawer' : undefined}
          disabled={showFolders || quickSwitching} onClick={openSettings} />
      </div>
      {settingsOpen && <SettingsDrawer accountId={accountId} signature={signature} onSignatureSaved={setSignature} connectedEmail={inbox.email} preferences={preferences} themeId={themeId} onUpdate={update} onAccountChanged={onAccountChanged}
        accounts={savedAccounts} accountsLoadFailed={accountsLoadFailed} onAccountSwitch={switchAccount}
        onAccountRemove={async (id) => {
          await onAccountRemove(id);
          setAccounts((current) => current?.filter((account) => account.id !== id));
          setAccountsAttempt((attempt) => attempt + 1);
        }}
        onGoogleReconnected={inbox.oauthProvider === 'gmail' ? (updated) => {
          older.reset();
          replaceInbox(updated);
          setInboxError(undefined);
          setFoldersAttempt((attempt) => attempt + 1);
          setFolderAttempt((attempt) => attempt + 1);
          setReaderAttempt((attempt) => attempt + 1);
        } : undefined}
        onClose={() => { setSettingsOpen(false); settingsTrigger.current?.focus(); }} />}
      {composer && <Composer ref={composerPanel} key={composer.id} accountId={accountId} mode={composer.mode} draft={drafts[composer.id] ?? emptyDraft}
        onChange={(draft) => setDrafts((current) => ({ ...current, [composer.id]: draft }))}
        onClose={closeComposer} sendFailure={deliveries.find(({ id }) => id === composer.id)?.error}
        onSend={(submit) => {
          sounds.prepare();
          queueDelivery(composer.mode, drafts[composer.id] ?? emptyDraft, composer.id, submit, (copy) => {
            setNotice(copy === 'unavailable' ? 'sentWithoutCopy' : 'sent');
            setFlight((value) => value + 1);
            void sounds.play('send');
          });
          completeComposer();
        }}
        onDiscard={() => {
          setDrafts((current) => {
            const next = { ...current };
            delete next[composer.id];
            return next;
          });
          forgetDelivery(composer.id);
          closeComposer();
        }}
        onScheduled={() => {
          forgetDelivery(composer.id);
          completeComposer();
          setNotice('scheduled');
        }} />}
      {!composer && failedDelivery ? <div className="mail-notice" role="alert">
        {imapErrorMessage(failedDelivery.error, labels.imapErrors)}
        <button type="button" className="text-button" onClick={(event) => {
          composeTrigger.current = event.currentTarget;
          setDrafts((current) => current[failedDelivery.id] ? current : { ...current, [failedDelivery.id]: failedDelivery.draft });
          setComposer({ id: failedDelivery.id, mode: failedDelivery.mode });
        }}>{labels.reopenFailedDraft}</button>
      </div> : (quickSwitching || deliveryNotice || noticeText || sending || pendingActions.length > 0) && <div className="mail-notice" role={switchFailed ? 'alert' : 'status'}>
        {quickSwitching ? labels.switchingAccount : deliveryNotice ?? (sending ? labels.sendingMessage : noticeText ?? labels.syncingActions)}
      </div>}
      {flight > 0 && <span key={flight} className="send-bird" aria-hidden="true" />}
    </>
  );
}
