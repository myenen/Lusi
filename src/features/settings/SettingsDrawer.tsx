import { Bell, Check, Plus, Settings2, Signature, Trash2, UserRound, X } from 'lucide-react';
import { useLayoutEffect, useRef, useState } from 'react';
import { useLabels } from '../../app/i18n';
import { LanguageSelect } from '../../app/LanguageSelect';
import { ThemePresetSelect } from '../../app/ThemePresetSelect';
import { ThemeSelect } from '../../app/ThemeSelect';
import type { Preferences } from '../../app/ui-preferences';
import { Checkbox } from '../../components/ui/Checkbox';
import { IconButton } from '../../components/ui/Controls';
import { ScrollArea } from '../../components/ui/ScrollArea';
import { AccountSignature, type SignatureSetting } from './AccountSignature';
import { SettingsSection } from './SettingsSection';
import { RemoveAccountDialog } from './RemoveAccountDialog';
import { AccountSetup } from '../accounts/AccountSetup';
import { connectGmailAccount, imapErrorMessage, type ConnectedAccount, type ConnectedInbox } from '../accounts/imap-api';

export function SettingsDrawer({ accountId, signature, onSignatureSaved, connectedEmail, accounts, accountsLoadFailed, preferences, themeId, onUpdate, onClose, onAccountChanged, onAccountSwitch, onAccountRemove, onGoogleReconnected }: {
  accountId: number;
  signature: SignatureSetting;
  onSignatureSaved: (signature: SignatureSetting) => void;
  connectedEmail: string;
  accounts: ConnectedAccount[];
  accountsLoadFailed: boolean;
  preferences: Preferences;
  themeId: string;
  onUpdate: (patch: Partial<Preferences>) => void;
  onClose: () => void;
  onAccountChanged: (inbox: ConnectedInbox) => void;
  onAccountSwitch: (id: number) => Promise<void>;
  onAccountRemove: (id: number) => Promise<void>;
  onGoogleReconnected?: (inbox: ConnectedInbox) => void;
}) {
  const labels = useLabels();
  const dialog = useRef<HTMLDialogElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const accountPending = useRef(false);
  const [accountOperation, setAccountOperation] = useState<'switch' | 'reconnect'>();
  const [addingAccount, setAddingAccount] = useState(false);
  const [removingAccount, setRemovingAccount] = useState<ConnectedAccount>();
  const [reconnected, setReconnected] = useState(false);
  const [accountError, setAccountError] = useState<unknown>();

  useLayoutEffect(() => {
    const panel = dialog.current;
    panel?.showModal();
    closeButton.current?.focus();
    return () => { if (panel?.open) panel.close(); };
  }, []);

  function close() {
    if (accountPending.current || addingAccount || removingAccount) return;
    dialog.current?.close();
    onClose();
  }

  async function runAccountOperation(operation: 'switch' | 'reconnect', task: () => Promise<void>) {
    if (accountPending.current || addingAccount) return;
    accountPending.current = true;
    setAccountOperation(operation);
    setReconnected(false);
    setAccountError(undefined);
    try {
      await task();
    } catch (error) {
      setAccountError(error ?? 'unknown');
    } finally {
      accountPending.current = false;
      setAccountOperation(undefined);
    }
  }

  return <>
    <dialog id="settings-drawer" className="settings-drawer" ref={dialog} aria-labelledby="settings-title"
      onCancel={(event) => { event.preventDefault(); close(); }}
      onClick={(event) => { if (event.target === event.currentTarget) close(); }}>
      <div className="settings-panel">
        <header className="settings-header">
          <h2 id="settings-title">{labels.settings}</h2>
          <IconButton ref={closeButton} label={labels.closeSettings} icon={X} onClick={close} disabled={Boolean(accountOperation)} />
        </header>
        <ScrollArea className="settings-scroll" contentClassName="settings-body" label={labels.settings}>
          <SettingsSection id="account-center" title={labels.accountCenter} icon={UserRound}>
            <div className="settings-accounts">
              <IconButton ref={addButton} className="settings-add-account" label={labels.accountSetup.addAccount}
                icon={Plus} aria-haspopup="dialog" disabled={Boolean(accountOperation)} onClick={() => setAddingAccount(true)} />
              <div className="settings-account-list" role="group" aria-label={labels.selectAccount}>
                {accounts.map((account) => (
                  <div key={account.id} className="settings-account-row">
                    <button type="button" className="settings-account" aria-pressed={account.id === accountId}
                      disabled={Boolean(accountOperation)} onClick={() => {
                        if (account.id !== accountId) void runAccountOperation('switch', () => onAccountSwitch(account.id));
                      }}>
                      <span className="account-icon" aria-hidden="true"><UserRound size={19} /></span>
                      <span className="account-copy"><strong>{account.email}</strong>
                        {account.id === accountId && <small>{labels.activeAccount}</small>}</span>
                      {account.id === accountId && <Check size={16} className="settings-account-check" aria-hidden="true" />}
                    </button>
                    <IconButton label={labels.removeAccountLabel(account.email)} tooltip="bottom"
                      icon={Trash2} aria-haspopup="dialog" disabled={Boolean(accountOperation)}
                      onClick={() => setRemovingAccount(account)} />
                  </div>
                ))}
              </div>
              {accountsLoadFailed && <p className="account-setup-hint" role="status">{labels.accountsLoadFailed}</p>}
              {accountOperation === 'switch' && <p className="account-setup-hint" role="status">{labels.switchingAccount}</p>}
              {onGoogleReconnected && <button type="button" className="text-button"
                onClick={() => void runAccountOperation('reconnect', async () => {
                  onGoogleReconnected(await connectGmailAccount(connectedEmail, accountId));
                  setReconnected(true);
                })} disabled={Boolean(accountOperation)}>
                {accountOperation === 'reconnect' ? labels.accountSetup.providers.gmail.waiting : labels.googleReconnect}
              </button>}
              {reconnected && <p role="status" className="account-setup-hint">{labels.googleReconnected}</p>}
              {accountError !== undefined && <p role="alert" className="account-setup-error">
                {imapErrorMessage(accountError, labels.imapErrors)}
              </p>}
            </div>
          </SettingsSection>
          <SettingsSection id="account-signature" title={labels.accountSignature} icon={Signature}>
            <AccountSignature signature={signature} accountId={accountId} onSaved={onSignatureSaved} disabled={Boolean(accountOperation)} />
          </SettingsSection>
          <SettingsSection id="system-settings" title={labels.systemSettings} icon={Settings2}>
            <div className="settings-system">
              <p className="settings-appearance-label" aria-hidden="true">{labels.appearance}</p>
              <ThemeSelect theme={preferences.theme} onChange={(theme) => onUpdate({ theme })} disabled={false} />
              <ThemePresetSelect value={themeId} onChange={(themeId) => onUpdate({ themeId })} disabled={false} />
              <LanguageSelect value={preferences.language} onChange={(language) => onUpdate({ language })} disabled={false} />
              <label className="background-setting">
                <Checkbox checked={preferences.keepRunningOnClose}
                  onCheckedChange={(keepRunningOnClose) => onUpdate({ keepRunningOnClose })} />
                {labels.keepRunningOnClose}
              </label>
            </div>
          </SettingsSection>
          <SettingsSection id="notification-settings" title={labels.notifications} icon={Bell}>
            <div className="settings-system notification-settings">
              <label>
                <Checkbox checked={preferences.mailNotifications}
                  onCheckedChange={(mailNotifications) => onUpdate({ mailNotifications })} />
                {labels.notifyNewMail}
              </label>
              <label>
                <Checkbox checked={preferences.notificationDetails} disabled={!preferences.mailNotifications}
                  onCheckedChange={(notificationDetails) => onUpdate({ notificationDetails })} />
                {labels.showNotificationDetails}
              </label>
            </div>
          </SettingsSection>
        </ScrollArea>
      </div>
    </dialog>
    {addingAccount && <AccountSetup desktop onConnected={onAccountChanged} onClose={() => {
      setAddingAccount(false);
      requestAnimationFrame(() => addButton.current?.focus());
    }} />}
    {removingAccount && <RemoveAccountDialog email={removingAccount.email} onClose={() => setRemovingAccount(undefined)}
      onRemove={async () => {
        await onAccountRemove(removingAccount.id);
        setRemovingAccount(undefined);
        requestAnimationFrame(() => addButton.current?.focus());
      }} />}
  </>;
}
