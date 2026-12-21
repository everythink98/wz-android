import { useCallback } from 'react';
import { CancelledError } from '@tanstack/react-query';
import { appQueryClient, forumQueryKeys } from '@/platform/query/serverState';
import { nodeSeekAttendanceQuery } from '@/sources/accountAttendance';
import { authenticatedReadAt } from '@/domain/forum/readPlan';
import type { NodeSeekAccountOverview, NodeSeekAttendanceBoard } from '@/domain/forum/accountData';
import {
  isConfirmedWritableSnapshot,
  type SessionRuntimeSnapshot,
  type WritableSessionTicket
} from '@/domain/session/writableSessionGate';
import { useNodeSeekCheckInController } from './useNodeSeekCheckInController';
import type { ReadGateway } from '@/sources/readGateway';

export function useNodeSeekAttendance({
  readGateway,
  readSessionRuntimeSnapshot,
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
  readSessionRuntimeSnapshot: (source: 'nodeseek') => SessionRuntimeSnapshot;
  handleSessionExpired: (source: 'nodeseek', epoch: number) => void;
}) {
  const readAttendance = useCallback(
    async (ticket: WritableSessionTicket, signal: AbortSignal) => {
      if (ticket.source !== 'nodeseek' || signal.aborted || !isWritableSessionTicketCurrent(ticket))
        throw new CancelledError();
      const plan = readGateway.getReadPlan(ticket.source, 'account-data');
      if (!authenticatedReadAt(plan, ticket.sessionEpoch)) throw new CancelledError();
      const options = nodeSeekAttendanceQuery({
        gateway: readGateway,
        userId: ticket.identityKey.slice('nodeseek:'.length),
        plan
      });
      const cancel = () => appQueryClient.cancelQueries({ queryKey: options.queryKey, exact: true });
      // The mutation needs a GET started after this check, even when the account page is already refreshing.
      await cancel();
      if (signal.aborted || !isWritableSessionTicketCurrent(ticket)) throw new CancelledError();
      signal.addEventListener('abort', cancel, { once: true });
      try {
        return await appQueryClient.fetchQuery({ ...options, staleTime: 0 });
      } finally {
        signal.removeEventListener('abort', cancel);
      }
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
        appQueryClient.setQueryData<NodeSeekAccountOverview>(overviewKey, (previous) =>
          previous ? { ...previous, coin: current } : previous
        );
      void appQueryClient.invalidateQueries({ queryKey: overviewKey, exact: true });
      void appQueryClient.invalidateQueries({ queryKey: accountKey('credits'), exact: true });
    },
    [isWritableSessionTicketCurrent, readGateway]
  );
  const readAttendanceTicket = useCallback((): WritableSessionTicket | null => {
    const snapshot = readSessionRuntimeSnapshot('nodeseek');
    if (!isConfirmedWritableSnapshot(snapshot)) return null;
    return { source: 'nodeseek', identityKey: snapshot.identityKey, sessionEpoch: snapshot.sessionEpoch };
  }, [readSessionRuntimeSnapshot]);
  const nodeSeekCheckIn = useNodeSeekCheckInController({
    currentSessionTicket: readAttendanceTicket(),
    ensureWritableSession,
    fetcher,
    isWritableSessionTicketCurrent,
    getNodeSeekUserAgent,
    notify,
    onConfirmed: onAttendanceConfirmed,
    readAttendance,
    onSessionExpired: handleSessionExpired
  });
  const { observeBoard: observeNodeSeekBoard } = nodeSeekCheckIn;
  const observeAttendance = useCallback(
    (board: NodeSeekAttendanceBoard) => {
      const ticket = readAttendanceTicket();
      if (ticket) observeNodeSeekBoard(board, ticket);
    },
    [observeNodeSeekBoard, readAttendanceTicket]
  );
  return {
    busy: nodeSeekCheckIn.busy,
    state: nodeSeekCheckIn.state,
    checkIn: nodeSeekCheckIn.checkIn,
    observeBoard: observeAttendance
  };
}
