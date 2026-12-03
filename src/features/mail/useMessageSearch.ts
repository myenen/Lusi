import { useEffect, useMemo, useRef, useState } from 'react';
import { cancelConnectedSearch, newMailRequestId, searchCachedMessages, searchConnectedMessages, type GmailCategory, type ImapHeader, type MessageSearchPage } from '../accounts/imap-api';
import { connectedMessageId } from './connected-mail';

type SearchResult = Partial<MessageSearchPage> & {
  loadingMore?: boolean;
  error?: unknown;
  serverFailed?: boolean;
  pending?: boolean;
};

export function mergeMessageResults(local: ImapHeader[], server: ImapHeader[], oldestFirst: boolean) {
  const generation = server[0]?.key.uidValidity;
  const unique = new Map(local.filter(({ key }) => generation === undefined || key.uidValidity === generation)
    .map((header) => [connectedMessageId(header.key), header]));
  for (const header of server) unique.set(connectedMessageId(header.key), header);
  const direction = oldestFirst ? 1 : -1;
  return [...unique.values()].sort((first, second) => direction * (first.key.uid - second.key.uid));
}

function beginRequest() {
  const id = newMailRequestId();
  const patches: ((headers: ImapHeader[]) => ImapHeader[])[] = [];
  return { id, patches };
}

export function useMessageSearch(
  accountId: number, folder: string, query: string, unreadOnly: boolean, oldestFirst: boolean, category?: GmailCategory,
) {
  const [attempt, setAttempt] = useState(0);
  const criteria = useMemo(() => ({ query, unreadOnly, oldestFirst, ...(category && { category }) }), [query, unreadOnly, oldestFirst, category]);
  const scope = useMemo(() => ({ accountId, folder, criteria, attempt }), [accountId, folder, criteria, attempt]);
  type SearchRun = {
    scope: typeof scope;
    result: SearchResult;
    request?: ReturnType<typeof beginRequest>;
    localPatches?: ReturnType<typeof beginRequest>['patches'];
  };
  const current = useRef<SearchRun | undefined>(undefined);
  const [state, setState] = useState<{ scope: typeof scope; result: SearchResult }>();
  const active = Boolean(query || category);
  const currentResult = state?.scope === scope ? state.result : undefined;
  const previousCategory = category && state?.scope.accountId === accountId
    && state.scope.folder === folder && state.scope.criteria === criteria ? state.result.headers : undefined;
  const displayed = currentResult ?? (previousCategory && { headers: previousCategory });

  useEffect(() => {
    if (!active) return;
    const run: SearchRun = { scope, result: { pending: true } };
    current.current = run;
    if (criteria.query && !criteria.category) {
      const patches: NonNullable<SearchRun['localPatches']> = [];
      run.localPatches = patches;
      void searchCachedMessages(accountId, folder, criteria).then((matches) => {
        if (current.current !== run || !matches.length) return;
        const local = patches.reduce((rows, patch) => patch(rows), matches);
        run.result = { ...run.result, headers: mergeMessageResults(local, run.result.headers ?? [], oldestFirst) };
        setState({ scope, result: run.result });
      }).catch(() => {}).finally(() => { run.localPatches = undefined; });
    }
    const timer = window.setTimeout(async () => {
      const request = run.request = beginRequest();
      try {
        const page = await searchConnectedMessages(accountId, folder, criteria, request.id);
        if (current.current !== run) return;
        const headers = request.patches.reduce((rows, patch) => patch(rows), page.headers);
        run.result = { ...page, headers: mergeMessageResults(run.result.headers ?? [], headers, oldestFirst) };
      } catch (error) {
        run.result = { ...run.result, pending: false, error: error ?? 'unknown', serverFailed: true };
      } finally {
        run.request = undefined;
        if (current.current === run) setState({ scope, result: run.result });
      }
    }, criteria.query ? 320 : 0);
    return () => {
      window.clearTimeout(timer);
      current.current = undefined;
      if (run.request) void cancelConnectedSearch(run.request.id).catch(() => {});
    };
  }, [scope, accountId, folder, criteria, active, oldestFirst]);

  async function loadMore() {
    const run = current.current;
    const cursor = currentResult?.nextCursor;
    if (run?.scope !== scope || !cursor || run.request) return;
    const request = run.request = beginRequest();
    run.result = { ...run.result, loadingMore: true, error: undefined };
    setState({ scope, result: run.result });
    try {
      const page = await searchConnectedMessages(accountId, folder, { ...criteria, cursor }, request.id);
      if (current.current !== run) return;
      const newHeaders = request.patches.reduce((rows, patch) => patch(rows), page.headers);
      run.result = { headers: mergeMessageResults(run.result.headers ?? [], newHeaders, oldestFirst), nextCursor: page.nextCursor };
    } catch (error) {
      run.result = { ...run.result, loadingMore: false, error: error ?? 'unknown' };
    } finally {
      run.request = undefined;
      if (current.current === run) setState({ scope, result: run.result });
    }
  }

  function patch(source: string, update: (rows: ImapHeader[]) => ImapHeader[]) {
    const run = current.current;
    if (run?.scope.folder !== source) return;
    run.request?.patches.push(update);
    run.localPatches?.push(update);
    if (!run.result.headers) return;
    run.result = { ...run.result, headers: update(run.result.headers) };
    setState({ scope: run.scope, result: run.result });
  }

  return {
    ...displayed,
    pending: active && (currentResult?.pending ?? !currentResult),
    loadMore, patch,
    retry: () => setAttempt((value) => value + 1),
  };
}
