import { useLayoutEffect, useRef, useState } from 'react';
import { useLabels } from '../../app/i18n';
import { Checkbox } from '../../components/ui/Checkbox';
import { imapErrorMessage } from '../accounts/imap-api';

export function RemoveAccountDialog({ email, onClose, onRemove }: {
  email: string;
  onClose: () => void;
  onRemove: () => Promise<void>;
}) {
  const labels = useLabels();
  const dialog = useRef<HTMLDialogElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [error, setError] = useState<unknown>();

  useLayoutEffect(() => {
    const panel = dialog.current;
    panel?.showModal();
    cancelButton.current?.focus();
    return () => { if (panel?.open) panel.close(); };
  }, []);

  async function remove() {
    if (!confirmed || pending.current) return;
    pending.current = true;
    setBusy(true);
    setError(undefined);
    try {
      await onRemove();
    } catch (reason) {
      pending.current = false;
      setBusy(false);
      setError(reason ?? 'unknown');
    }
  }

  return <dialog ref={dialog} className="composer remove-account-dialog" aria-labelledby="remove-account-title"
    aria-describedby="remove-account-description" onCancel={(event) => {
      event.preventDefault();
      if (!pending.current) onClose();
    }}>
    <form onSubmit={(event) => { event.preventDefault(); void remove(); }}>
      <header className="composer-header"><h2 id="remove-account-title">{labels.removeAccount}</h2></header>
      <div className="remove-account-body">
        <strong>{email}</strong>
        <p id="remove-account-description">{labels.removeAccountDescription}</p>
        <label>
          <Checkbox checked={confirmed} onCheckedChange={setConfirmed} required disabled={busy} />
          {labels.confirmAccountRemoval}
        </label>
        {error !== undefined && <p role="alert" className="account-setup-error">{imapErrorMessage(error, labels.imapErrors)}</p>}
      </div>
      <footer className="composer-footer">
        <button ref={cancelButton} type="button" className="text-button" disabled={busy} onClick={onClose}>{labels.cancelAccountRemoval}</button>
        <button type="submit" className="compose-button" disabled={!confirmed || busy}>
          {busy ? labels.removingAccount : labels.removeAccount}
        </button>
      </footer>
    </form>
  </dialog>;
}
