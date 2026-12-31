import { useCallback, useLayoutEffect, useState, useSyncExternalStore } from 'react';
import { useMutation } from '@tanstack/react-query';
import type { NodeSeekAttendanceBoard as Board, NodeSeekCheckInState as Status } from '@/domain/forum/accountData';
import { isSameSessionScope, type WritableSessionTicket as Ticket } from '@/domain/session/writableSessionGate';
import { isRecord } from '@/domain/shared/record';
import { beginDiagnosticTrace, finishDiagnosticTrace, withDiagnosticFetcher } from '@/platform/diagnostics/diagnostics';
import { normalizeDiagnosticReason } from '@/platform/diagnostics/diagnosticPolicy';
import { errorMessage } from '@/platform/network/errors';
import { waitForNextRequest, withRequestBeforeSend, type Fetcher } from '@/platform/network/request';
import { rejectUnauthorizedResponse } from '@/sources/forumAuthorization';
import { isRawUnauthorized, writeFailureOutcome } from '@/platform/network/writeOutcome';
import { submitNodeSeekAttendance } from '@/sources/accountAttendance';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { useScopedVisit } from '@/ui/hooks/useScopedVisit';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';

type Inputs = {
  currentSessionTicket: Ticket | null;
  ensureWritableSession: (source: 'nodeseek') => Promise<Ticket>;
  fetcher: Fetcher;
  isWritableSessionTicketCurrent: (ticket: Ticket) => boolean;
  getNodeSeekUserAgent: () => string;
  notify: (message: string) => void;
  onConfirmed?: (ticket: Ticket, current?: number) => void;
  onSessionExpired: (source: 'nodeseek', epoch: number) => void;
  readAttendance: (ticket: Ticket, signal: AbortSignal) => Promise<Board>;
};

const idle = { kind: 'idle' } as const;
type RecordOfDay = { state: Status; day?: number; dispatchedDay?: number };
const unobserved: RecordOfDay = { state: idle };
type Request = { controller: AbortController; dispatchState: { mayHaveSent: boolean }; day?: number };

function dayOn(board: Board) {
  const days = new Set(board.list.map((item) => item.dayId));
  if (board.record) {
    if (days.size === 1 && !days.has(board.record.dayId)) return;
    return board.record.dayId;
  }
  if (days.size === 1) return board.list[0].dayId;
}

function boardMatches(board: Board, ticket: Ticket) {
  return ticket.identityKey === 'nodeseek:' + board.userId && (!board.record || board.record.memberId === board.userId);
}

function outcome(board: Board, previous: RecordOfDay, day = dayOn(board)): RecordOfDay {
  if (day === undefined || day < (previous.day ?? 0)) return previous;
  if (board.record) return { day, state: { kind: 'signed', record: board.record, order: board.order } };
  if (previous.day === undefined) return { ...previous, day };
  return previous.day === day ? previous : { day, state: idle };
}

function createAttendance(initial: string | null) {
  const listeners = new Set<() => void>();
  let revision = 0;
  let owner = initial;
  let record = unobserved;
  let active: Request | undefined;
  function changed() {
    revision++;
    listeners.forEach((listener) => listener());
  }
  function commit(next: RecordOfDay) {
    if (next === record || JSON.stringify(next) === JSON.stringify(record)) return;
    record = next;
    changed();
  }
  return {
    revision: () => revision,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    commit,
    get active() {
      return active;
    },
    get record() {
      return record;
    },
    get owner() {
      return owner;
    },
    enter(key: string | null) {
      if (key && key !== owner) {
        owner = key;
        record = unobserved;
        changed();
      }
    },
    begin() {
      active = { controller: new AbortController(), dispatchState: { mayHaveSent: false } };
      changed();
      return active;
    },
    stop(request = active) {
      if (!request || request !== active) return;
      active = undefined;
      if (request.dispatchState.mayHaveSent && record.state.kind === 'idle')
        commit({ day: request.day, dispatchedDay: request.day, state: { kind: 'result-unknown' } });
      request.controller.abort();
      changed();
    }
  };
}

export function useNodeSeekCheckInController(options: Inputs) {
  const { currentSessionTicket: ticket } = options;
  const key = ticket ? JSON.stringify([ticket.identityKey, ticket.sessionEpoch]) : null;
  const visit = useScopedVisit(key);
  const latest = useCommittedRef(options);
  const [attendance] = useState(() => createAttendance(key));
  useLayoutEffect(() => {
    attendance.enter(key);
    return () => attendance.stop();
  }, [attendance, key]);
  useSyncExternalStore(attendance.subscribe, attendance.revision);
  const { mutateAsync: send } = useMutation({
    mutationFn: submitNodeSeekAttendance,
    retry: false
  });

  // The panel can start its first board read in the render that changes the owner, before enter runs.
  const record = key === attendance.owner ? attendance.record : unobserved;
  const observeBoard = useCallback(
    (board: Board) => {
      const ticket = latest.current.currentSessionTicket;
      if (
        !ticket ||
        !visit.isCurrent() ||
        attendance.active ||
        attendance.record !== record ||
        !boardMatches(board, ticket) ||
        !latest.current.isWritableSessionTicketCurrent(ticket)
      )
        return;
      const next = outcome(board, record);
      attendance.commit(next);
      if (record.state.kind === 'result-unknown' && next.state.kind === 'signed' && next.day === record.dispatchedDay)
        latest.current.onConfirmed?.(ticket);
    },
    [attendance, latest, record, visit]
  );

  const run = useLatestCallback(async (requested: Ticket, random: boolean) => {
    if (attendance.active || attendance.record.state.kind !== 'idle') return;
    const trace = beginDiagnosticTrace('session', 'attendance', { source: 'nodeseek' });
    const request: Request = attendance.begin();
    const { signal } = request.controller;
    const current = () => !signal.aborted && latest.current.isWritableSessionTicketCurrent(requested);
    const assertCurrent = () => {
      if (!current()) throw new Error('登录状态已变化，请重试');
    };
    const read = async () => {
      const board = await latest.current.readAttendance(requested, signal);
      assertCurrent();
      if (!boardMatches(board, requested)) throw new Error('签到状态与当前账号不一致');
      return board;
    };
    let confirmed = false;
    let failure: unknown;
    try {
      const writable = await latest.current.ensureWritableSession('nodeseek');
      if (!current() || !isSameSessionScope(writable, requested)) return;
      const board = await read();
      request.day = dayOn(board);
      const accepted = outcome(board, attendance.record, request.day);
      if (request.day !== undefined && accepted.day !== request.day) throw new Error('签到日期已过期，请刷新后重试');
      attendance.commit(accepted);
      if (board.record) return;
      let response: unknown;
      let refused = false;
      try {
        const transport = rejectUnauthorizedResponse('nodeseek', withDiagnosticFetcher(trace, latest.current.fetcher));
        response = await send({
          random,
          signal,
          userAgent: latest.current.getNodeSeekUserAgent(),
          fetcher: withRequestBeforeSend(transport, assertCurrent, request.dispatchState)
        });
        confirmed = isRecord(response) && response.success === true;
        refused = isRecord(response) && response.success === false;
      } catch (error) {
        if (isRawUnauthorized(error)) throw error;
        const status = writeFailureOutcome(request, error);
        if (status === 'not-sent' || !request.dispatchState.mayHaveSent) throw error;
        refused = status === 'rejected';
        failure = error;
      }
      if (!current()) return;
      if (refused) request.dispatchState.mayHaveSent = false;
      else {
        attendance.commit({
          day: request.day,
          dispatchedDay: request.day,
          state: { kind: confirmed ? 'confirmed-pending' : 'result-unknown' }
        });
        if (confirmed)
          latest.current.onConfirmed?.(
            requested,
            isRecord(response) && typeof response.current === 'number' ? response.current : undefined
          );
      }

      // Once the write has left the client, only a fresh board can resolve missing evidence.
      for (let attempt = 0; attempt < (refused ? 1 : 3); attempt++) {
        if (attempt) await waitForNextRequest(attempt * 200, signal);
        if (!current()) return;
        try {
          const observed = await read();
          const next = outcome(observed, attendance.record);
          attendance.commit(next);
          if (next.state.kind === 'signed') {
            if (!confirmed && !refused && request.day === next.day) latest.current.onConfirmed?.(requested);
            confirmed = true;
            latest.current.notify('今日已签到，获得 ' + next.state.record.gain + ' 鸡腿');
            return;
          }
          if (next.state.kind === 'idle' && !refused) {
            request.dispatchState.mayHaveSent = false;
            latest.current.notify('已进入新签到日，请重新选择签到方式');
            return;
          }
        } catch (error) {
          if (!current()) return;
          failure = error;
          if (isRawUnauthorized(error)) throw error;
          const status = isRecord(error) ? error.status : undefined;
          const retryable =
            typeof status === 'number'
              ? status === 408 || status >= 500
              : ['network_error', 'timeout'].includes(normalizeDiagnosticReason(error));
          if (!retryable) break;
        }
      }
      if (current())
        latest.current.notify(
          refused
            ? errorMessage(failure ?? response)
            : confirmed
              ? '签到成功，收益暂时无法读取'
              : '签到结果暂未确认，请稍后查看，勿重复提交'
        );
    } catch (error) {
      failure = error;
      if (current()) {
        if (isRawUnauthorized(error)) latest.current.onSessionExpired('nodeseek', requested.sessionEpoch);
        latest.current.notify(errorMessage(error));
      }
    } finally {
      const stale = !current();
      finishDiagnosticTrace(trace, stale ? 'stale' : confirmed || !failure ? 'success' : 'failure', {
        serverConfirmed: confirmed,
        reason: stale ? 'stale' : failure ? normalizeDiagnosticReason(failure) : undefined
      });
      attendance.stop(request);
    }
  });
  const checkIn = useCallback(
    (random = false) => {
      const ticket = latest.current.currentSessionTicket;
      return ticket && visit.isCurrent() ? run(ticket, random) : Promise.resolve();
    },
    [latest, visit, run]
  );
  return {
    checkIn,
    observeBoard,
    busy: !!ticket && key === attendance.owner && !!attendance.active,
    state: ticket && key === attendance.owner ? record.state : idle
  };
}
