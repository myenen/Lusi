import { useEffect, useEffectEvent, useState } from 'react';
import { useLabels } from '../../app/i18n';
import { cancelConnectedRead, imapErrorMessage, markOpenedMessageSeen, newMailRequestId, readConnectedMessage, type MessageKey, type MessageSummary as Summary, type OpenedMessage } from '../accounts/imap-api';
import { MessageBody } from './MessageBody';
import { MessageSummary } from './MessageSummary';
import { MessageAttachments } from './MessageAttachments';

export function ConnectedMessageBody({ accountId, folder, messageKey: { uidValidity, uid }, unread, onSeen, onOpened, themeId, colorScheme }: {
  accountId: number;
  folder: string;
  messageKey: MessageKey;
  unread: boolean;
  onSeen: (folder: string, key: MessageKey) => void;
  onOpened: (message: OpenedMessage | undefined) => void;
  themeId: string;
  colorScheme: 'light' | 'dark';
}) {
  const labels = useLabels();
  const [reading, setReading] = useState<OpenedMessage | { error: unknown }>();
  const [seenFailed, setSeenFailed] = useState(false);
  const [summary, setSummary] = useState<Summary | null>(null);
  const markSeen = useEffectEvent(onSeen);
  const recordOpened = useEffectEvent(onOpened);
  const loadMessage = useEffectEvent((key: MessageKey, readId: string, onSummary: (value: Summary | null) => void) =>
    readConnectedMessage(accountId, folder, key, unread, readId, onSummary));

  useEffect(() => {
    let active = true;
    let pending = true;
    const readId = newMailRequestId();
    const key = { uidValidity, uid };
    loadMessage(key, readId, (value) => { if (active) setSummary(value); }).then(
      (message) => {
        pending = false;
        if (!active) return;
        setReading(message);
        recordOpened(message);
        if (message.seen) {
          markSeen(folder, key);
          return;
        }
        void markOpenedMessageSeen(accountId, folder, key).then(
          () => { if (active) markSeen(folder, key); },
          (error: unknown) => {
            if (!active) return;
            if (error === 'messageMissing' || error === 'mailboxChanged') {
              setReading({ error });
              recordOpened(undefined);
            } else {
              setSeenFailed(true);
            }
          },
        );
      },
      (error: unknown) => {
        pending = false;
        if (active) setReading({ error });
      },
    );
    return () => {
      active = false;
      if (pending) void cancelConnectedRead(readId).catch(() => {});
    };
  }, [accountId, folder, uidValidity, uid]);

  if (!reading) return <p role="status">{labels.connectedInbox.reading}</p>;
  if ('error' in reading) return <p role="alert" className="account-setup-error">{imapErrorMessage(reading.error, labels.imapErrors)}</p>;
  const visibleSummary = summary ?? reading.summary;
  return <>
    {seenFailed && <p role="status" className="account-setup-error">{labels.connectedInbox.seenFailed}</p>}
    {visibleSummary?.points?.length ? <MessageSummary summary={visibleSummary} /> : null}
    {reading.attachments?.length ? <MessageAttachments attachments={reading.attachments} accountId={accountId}
      folder={folder} messageKey={{ uidValidity, uid }} /> : null}
    {reading.bodyTruncated && <p className="mailbox-status" role="status">{labels.bodyTruncated}</p>}
    <MessageBody body={reading.body} html={reading.html?.content} themeId={themeId} colorScheme={colorScheme} />
  </>;
}
