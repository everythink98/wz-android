import { submitNodeSeekAttendance } from '@/sources/accountAttendance';
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import type { NodeSeekAttendanceBoard, NodeSeekCheckInState } from '@/domain/forum/accountData';
import { isRecord } from '@/domain/forum/html';
import { errorMessage } from '@/platform/network/errors';
import {
  rejectUnauthorizedResponse,
  withRequestBeforeSend,
  type Fetcher,
  type RequestDispatchState
} from '@/platform/network/request';
import { forumMutationKeys } from '@/platform/query/serverState';
import {
  beginDiagnosticTrace,
  finishDiagnosticTrace,
  markDiagnosticStage,
  withDiagnosticFetcher
} from '@/platform/diagnostics/diagnostics';
import {
  normalizeDiagnosticReason,
  type DiagnosticReason,
  type DiagnosticTrace
} from '@/platform/diagnostics/diagnosticPolicy';
import { WritableSessionBlockedError, type WritableSessionTicket } from '@/domain/session/writableSessionGate';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { useScopedVisit, type ScopedVisit } from '@/ui/hooks/useScopedVisit';

type AttendanceVariables = {
  random: boolean;
  ticket: WritableSessionTicket;
  trace: DiagnosticTrace;
  signal: AbortSignal;
};
type AttendanceResult = {
  state: NodeSeekCheckInState;
  serverConfirmed: boolean;
  serverDayId: number | null;
  reason?: DiagnosticReason;
};
type ScopedAttendanceState = {
  ticket: WritableSessionTicket;
  state: NodeSeekCheckInState;
  serverDayId: number | null;
};
type AttendanceOperation = {
  phase: 'authorizing' | 'mutating';
  cancellation: AbortController;
};
const IDLE: NodeSeekCheckInState = { kind: 'idle' };

class AttendanceError extends Error {
  constructor(
    message: string,
    readonly reason: DiagnosticReason,
    readonly serverConfirmed = false
  ) {
    super(message);
  }
}

function sameTicket(left: WritableSessionTicket, right: WritableSessionTicket) {
  return (
    left.source === right.source && left.identityKey === right.identityKey && left.sessionEpoch === right.sessionEpoch
  );
}

function sameAttendanceState(left: NodeSeekCheckInState, right: NodeSeekCheckInState) {
  if (left.kind !== right.kind) return false;
  if (left.kind !== 'signed' || right.kind !== 'signed') return true;
  return (
    left.order === right.order &&
    left.record.id === right.record.id &&
    left.record.memberId === right.record.memberId &&
    left.record.dayId === right.record.dayId &&
    left.record.gain === right.record.gain &&
    left.record.createdAt === right.record.createdAt
  );
}

function signedState(board: NodeSeekAttendanceBoard): NodeSeekCheckInState {
  return board.record ? { kind: 'signed', record: board.record, order: board.order } : IDLE;
}

function attendanceDay(board: NodeSeekAttendanceBoard) {
  if (board.record) return board.record.dayId;
  const firstDay = board.list[0]?.dayId;
  return firstDay !== undefined && board.list.every((entry) => entry.dayId === firstDay) ? firstDay : null;
}

function canRetryAttendanceRead(error: unknown) {
  if (
    !isRecord(error) ||
    error.verificationRequired ||
    error.loginRequired ||
    (error.kind !== undefined && error.kind !== 'ordinary')
  )
    return false;
  const reason = normalizeDiagnosticReason(error);
  const status = Number(error.status ?? error.statusCode);
  if ([401, 403, 429].includes(status) || error.reason === 'cloudflare') {
    return false;
  }
  return (
    reason === 'network_error' ||
    reason === 'timeout' ||
    ((status === 408 || status >= 500) && (reason === 'http_error' || reason === 'unknown'))
  );
}

function waitForAttendanceRead(signal: AbortSignal, delayMs: number) {
  return new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, delayMs);
    if (signal.aborted) finish();
    else signal.addEventListener('abort', finish, { once: true });
  });
}

export function useNodeSeekCheckInController({
  currentSessionTicket,
  ensureWritableSession,
  fetcher,
  isWritableSessionTicketCurrent,
  getNodeSeekUserAgent,
  notify,
  onConfirmed,
  onSessionExpired,
  readAttendance
}: {
  currentSessionTicket: WritableSessionTicket | null;
  ensureWritableSession: (source: 'nodeseek') => Promise<WritableSessionTicket>;
  fetcher: Fetcher;
  isWritableSessionTicketCurrent: (ticket: WritableSessionTicket) => boolean;
  getNodeSeekUserAgent: () => string;
  notify: (message: string) => void;
  onConfirmed?: (ticket: WritableSessionTicket, current?: number) => void;
  onSessionExpired: (source: 'nodeseek', requestSessionEpoch: number) => void;
  readAttendance: (ticket: WritableSessionTicket, signal: AbortSignal) => Promise<NodeSeekAttendanceBoard>;
}) {
  const sessionTicketRef = useCommittedRef(currentSessionTicket);
  const visit = useScopedVisit(
    currentSessionTicket
      ? JSON.stringify([
          currentSessionTicket.source,
          currentSessionTicket.identityKey,
          currentSessionTicket.sessionEpoch
        ])
      : null
  );
  const operationRef = useRef<AttendanceOperation | null>(null);
  const [busyVisit, setBusyVisit] = useState<ScopedVisit | null>(null);
  useLayoutEffect(
    () => () => {
      const operation = operationRef.current;
      operationRef.current = null;
      operation?.cancellation.abort();
    },
    [visit]
  );
  const [scopedState, setScopedState] = useState<ScopedAttendanceState | null>(null);
  const scopedStateRef = useRef<ScopedAttendanceState | null>(null);
  const commit = useCallback(
    (ticket: WritableSessionTicket, state: NodeSeekCheckInState, serverDayId: number | null) => {
      const previous = scopedStateRef.current;
      if (
        previous &&
        sameTicket(previous.ticket, ticket) &&
        previous.serverDayId === serverDayId &&
        sameAttendanceState(previous.state, state)
      )
        return;
      const next = { ticket, state, serverDayId };
      scopedStateRef.current = next;
      setScopedState(next);
    },
    []
  );
  const assertCurrent = useCallback(
    (ticket: WritableSessionTicket, signal: AbortSignal, serverConfirmed = false) => {
      if (signal.aborted || !isWritableSessionTicketCurrent(ticket)) {
        throw new AttendanceError('登录状态已变化，请重试', 'stale', serverConfirmed);
      }
    },
    [isWritableSessionTicketCurrent]
  );
  const readBoard = useCallback(
    async (ticket: WritableSessionTicket, signal: AbortSignal) => {
      assertCurrent(ticket, signal);
      const board = await readAttendance(ticket, signal);
      assertCurrent(ticket, signal);
      if (`nodeseek:${board.userId}` !== ticket.identityKey) {
        throw new AttendanceError('签到状态与当前账号不一致', 'stale');
      }
      return board;
    },
    [assertCurrent, readAttendance]
  );
  const expireIfUnauthorized = useCallback(
    (error: unknown, ticket: WritableSessionTicket, signal: AbortSignal) => {
      if (!signal.aborted && isRecord(error) && error.reason === 'http-401' && isWritableSessionTicketCurrent(ticket)) {
        onSessionExpired('nodeseek', ticket.sessionEpoch);
      }
    },
    [isWritableSessionTicketCurrent, onSessionExpired]
  );
  const reconcile = async (
    ticket: WritableSessionTicket,
    serverConfirmed: boolean,
    serverDayId: number | null,
    signal: AbortSignal,
    reason: DiagnosticReason = 'unconfirmed'
  ): Promise<AttendanceResult> => {
    for (let attempt = 0; attempt < 3; attempt++) {
      assertCurrent(ticket, signal, serverConfirmed);
      if (attempt > 0) {
        await waitForAttendanceRead(signal, attempt * 200);
        assertCurrent(ticket, signal, serverConfirmed);
      }
      try {
        const board = await readBoard(ticket, signal);
        const today = attendanceDay(board);
        if (board.record) return { state: signedState(board), serverConfirmed, serverDayId: today };
        if (serverDayId !== null && today !== null && serverDayId !== today) {
          return { state: IDLE, serverConfirmed, serverDayId: today };
        }
        serverDayId ??= today;
      } catch (error) {
        expireIfUnauthorized(error, ticket, signal);
        assertCurrent(ticket, signal, serverConfirmed);
        reason = normalizeDiagnosticReason(error);
        if (!canRetryAttendanceRead(error)) break;
      }
    }
    return {
      state: { kind: serverConfirmed ? 'confirmed-pending' : 'result-unknown' },
      serverConfirmed,
      serverDayId,
      reason
    };
  };
  const authenticatedFetcher = rejectUnauthorizedResponse('nodeseek', fetcher);
  const mutation = useMutation<AttendanceResult, unknown, AttendanceVariables>({
    mutationKey: forumMutationKeys.topic('nodeseek', 'global'),
    mutationFn: async ({ random, ticket, trace, signal }) => {
      const board = await readBoard(ticket, signal);
      const serverDayId = attendanceDay(board);
      if (board.record) return { state: signedState(board), serverConfirmed: false, serverDayId };
      markDiagnosticStage(trace, 'credential', {
        source: 'nodeseek',
        state: 'ready',
        hasCredential: true,
        credentialSource: 'managed-cookie-jar'
      });
      const dispatchState: RequestDispatchState = { mayHaveSent: false };
      let result: unknown;
      try {
        result = await submitNodeSeekAttendance({
          fetcher: withRequestBeforeSend(
            withDiagnosticFetcher(trace, authenticatedFetcher),
            () => assertCurrent(ticket, signal),
            dispatchState
          ),
          random,
          signal,
          userAgent: getNodeSeekUserAgent()
        });
      } catch (error) {
        expireIfUnauthorized(error, ticket, signal);
        assertCurrent(ticket, signal);
        if (!dispatchState.mayHaveSent || (isRecord(error) && error.reason === 'http-401')) {
          throw new AttendanceError(errorMessage(error), normalizeDiagnosticReason(error));
        }
        if (isRecord(error) && error.serverRejected === true) {
          try {
            const latestBoard = await readBoard(ticket, signal);
            if (latestBoard.record) {
              return {
                state: signedState(latestBoard),
                serverConfirmed: false,
                serverDayId: attendanceDay(latestBoard)
              };
            }
          } catch (readError) {
            expireIfUnauthorized(readError, ticket, signal);
            assertCurrent(ticket, signal);
          }
          throw new AttendanceError(errorMessage(error), normalizeDiagnosticReason(error));
        }
        return reconcile(ticket, false, serverDayId, signal, normalizeDiagnosticReason(error));
      }
      if (!isRecord(result) || result.success !== true) return reconcile(ticket, false, serverDayId, signal);
      markDiagnosticStage(trace, 'transport', { source: 'nodeseek', state: 'confirmed', serverConfirmed: true });
      assertCurrent(ticket, signal, true);
      const current =
        typeof result.current === 'number' && Number.isFinite(result.current) ? result.current : undefined;
      onConfirmed?.(ticket, current);
      return reconcile(ticket, true, serverDayId, signal);
    },
    onSuccess: ({ state, serverConfirmed, serverDayId, reason }, { ticket, trace, signal }) => {
      if (signal.aborted || !isWritableSessionTicketCurrent(ticket)) {
        finishDiagnosticTrace(trace, 'stale', { source: 'nodeseek', reason: 'stale', serverConfirmed });
        return;
      }
      commit(ticket, state, serverDayId);
      if (state.kind === 'signed') notify(`今日已签到，获得 ${state.record.gain} 鸡腿`);
      else if (state.kind === 'confirmed-pending') notify('签到成功，收益暂时无法读取');
      else if (state.kind === 'result-unknown') notify('签到结果暂未确认，请稍后查看，勿重复提交');
      else notify('已进入新签到日，请重新选择签到方式');
      finishDiagnosticTrace(trace, state.kind === 'signed' ? 'success' : 'partial', {
        source: 'nodeseek',
        ...(serverConfirmed ? { serverConfirmed: true } : {}),
        ...(state.kind !== 'signed' ? { reason: reason ?? 'unconfirmed' } : {})
      });
    },
    onError: (error, { ticket, trace, signal }) => {
      expireIfUnauthorized(error, ticket, signal);
      const current = !signal.aborted && isWritableSessionTicketCurrent(ticket);
      const failure =
        error instanceof AttendanceError
          ? error
          : new AttendanceError(errorMessage(error), normalizeDiagnosticReason(error));
      if (current && failure.reason !== 'stale') notify(failure.message);
      finishDiagnosticTrace(trace, current ? (failure.reason === 'stale' ? 'stale' : 'failure') : 'stale', {
        source: 'nodeseek',
        reason: current ? failure.reason : 'stale',
        ...(failure.serverConfirmed ? { serverConfirmed: true } : {})
      });
    }
  });

  const checkIn = useCallback(
    async (random = false) => {
      const requested = sessionTicketRef.current;
      if (!visit.isCurrent() || !requested || operationRef.current) return;
      const previous = scopedStateRef.current;
      if (previous && previous.state.kind !== 'idle' && sameTicket(previous.ticket, requested)) return;
      const operation: AttendanceOperation = { phase: 'authorizing', cancellation: new AbortController() };
      operationRef.current = operation;
      setBusyVisit(visit);
      const trace = beginDiagnosticTrace('session', 'attendance', { source: 'nodeseek' });
      try {
        const ticket = await ensureWritableSession('nodeseek');
        if (
          operationRef.current !== operation ||
          !sameTicket(requested, ticket) ||
          !isWritableSessionTicketCurrent(ticket)
        ) {
          finishDiagnosticTrace(trace, 'stale', { source: 'nodeseek', reason: 'stale' });
          return;
        }
        operation.phase = 'mutating';
        await mutation.mutateAsync({ random, ticket, trace, signal: operation.cancellation.signal });
      } catch (error) {
        if (operation.phase !== 'authorizing') return;
        if (operationRef.current !== operation || !isWritableSessionTicketCurrent(requested)) {
          finishDiagnosticTrace(trace, 'stale', { source: 'nodeseek', reason: 'stale' });
          return;
        }
        notify(errorMessage(error));
        finishDiagnosticTrace(trace, error instanceof WritableSessionBlockedError ? 'blocked' : 'failure', {
          source: 'nodeseek',
          reason: normalizeDiagnosticReason(error)
        });
      } finally {
        if (operationRef.current === operation) {
          operationRef.current = null;
          setBusyVisit(null);
        }
      }
    },
    [ensureWritableSession, isWritableSessionTicketCurrent, mutation.mutateAsync, notify, sessionTicketRef, visit]
  );

  const observeBoard = useCallback(
    (board: NodeSeekAttendanceBoard, ticket: WritableSessionTicket) => {
      if (!isWritableSessionTicketCurrent(ticket) || `nodeseek:${board.userId}` !== ticket.identityKey) return;
      const previous = scopedStateRef.current;
      const previousScope = previous && sameTicket(previous.ticket, ticket) ? previous : null;
      const previousState = previousScope?.state ?? IDLE;
      const today = attendanceDay(board);
      const changedDay = previousScope?.serverDayId != null && today !== null && previousScope.serverDayId !== today;
      if (board.record) commit(ticket, signedState(board), today);
      else if (previousState.kind === 'idle' || previousState.kind === 'signed' || changedDay) {
        commit(ticket, IDLE, today);
      } else if (previousScope?.serverDayId == null && today !== null) {
        commit(ticket, previousState, today);
      }
    },
    [commit, isWritableSessionTicketCurrent]
  );
  const state =
    scopedState &&
    currentSessionTicket &&
    sameTicket(scopedState.ticket, currentSessionTicket) &&
    isWritableSessionTicketCurrent(scopedState.ticket)
      ? scopedState.state
      : IDLE;
  const busy = busyVisit === visit && !!currentSessionTicket && isWritableSessionTicketCurrent(currentSessionTicket);
  return { busy, checkIn, state, observeBoard };
}
