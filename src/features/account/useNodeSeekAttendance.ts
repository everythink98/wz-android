import { useCallback } from 'react';
import { CancelledError, useQueryClient } from '@tanstack/react-query';
import { forumQueryKeys } from '@/platform/query/serverState';
import { authenticatedReadAt } from '@/domain/forum/readPlan';
import type { NodeSeekAccountOverview } from '@/domain/forum/accountData';
import {
  isConfirmedWritableSnapshot,
  type SessionRuntimeSnapshot,
  type WritableSessionTicket
} from '@/domain/session/writableSessionGate';
import { useNodeSeekCheckInController } from './useNodeSeekCheckInController';
import type { ReadGateway } from '@/sources/readGateway';

export function useNodeSeekAttendance({
  readGateway,
  snapshot,
  ensureWritableSession,
  isWritableSessionTicketCurrent,
  fetcher,
  getNodeSeekUserAgent,
  notify,
  handleSessionExpired
}: Pick<
  Parameters<typeof useNodeSeekCheckInController>[0],
  'ensureWritableSession' | 'isWritableSessionTicketCurrent' | 'fetcher' | 'getNodeSeekUserAgent' | 'notify'
> & {
  readGateway: Pick<ReadGateway, 'getReadPlan' | 'getNodeSeekAttendanceBoard'>;
  snapshot: SessionRuntimeSnapshot;
  handleSessionExpired: (source: 'nodeseek', epoch: number) => void;
}) {
  const client = useQueryClient();
  const readAttendance = useCallback(
    async (ticket: WritableSessionTicket, signal: AbortSignal) => {
      if (ticket.source !== 'nodeseek' || signal.aborted || !isWritableSessionTicketCurrent(ticket))
        throw new CancelledError();
      const plan = readGateway.getReadPlan(ticket.source, 'account-data');
      if (!authenticatedReadAt(plan, ticket.sessionEpoch)) throw new CancelledError();
      // The panel can cancel its query and roll back to yesterday's data. Only this operation's GET is evidence.
      const userId = ticket.identityKey.slice('nodeseek:'.length);
      return readGateway.getNodeSeekAttendanceBoard({ userId, signal }, { plan });
    },
    [isWritableSessionTicketCurrent, readGateway]
  );
  const onAttendanceConfirmed = useCallback(
    (ticket: WritableSessionTicket, current?: number) => {
      if (ticket.source !== 'nodeseek' || !isWritableSessionTicketCurrent(ticket)) return;
      const userId = ticket.identityKey.slice('nodeseek:'.length);
      const plan = readGateway.getReadPlan(ticket.source, 'account-data');
      if (!authenticatedReadAt(plan, ticket.sessionEpoch)) return;
      const accountKey = (kind: 'overview' | 'credits') => forumQueryKeys.accountData({ plan, kind, userId });
      const overviewKey = accountKey('overview');
      if (current !== undefined)
        client.setQueryData<NodeSeekAccountOverview>(overviewKey, (previous) =>
          previous ? { ...previous, coin: current } : previous
        );
      void client.invalidateQueries({ queryKey: overviewKey, exact: true });
      void client.invalidateQueries({ queryKey: accountKey('credits'), exact: true });
    },
    [client, isWritableSessionTicketCurrent, readGateway]
  );
  return useNodeSeekCheckInController({
    currentSessionTicket: isConfirmedWritableSnapshot(snapshot)
      ? { source: 'nodeseek', identityKey: snapshot.identityKey, sessionEpoch: snapshot.sessionEpoch }
      : null,
    ensureWritableSession,
    fetcher,
    isWritableSessionTicketCurrent,
    getNodeSeekUserAgent,
    notify,
    onConfirmed: onAttendanceConfirmed,
    readAttendance,
    onSessionExpired: handleSessionExpired
  });
}
