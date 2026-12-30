import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { act, fireEvent, render, renderHook, waitFor } from '@testing-library/react-native';
import { actStart, actAndWait, actResolveAndWait } from '../../helpers/actAndWait';
import { QueryClientProvider, onlineManager } from '@tanstack/react-query';
import { Profiler, startTransition, Suspense, useLayoutEffect, useState } from 'react';
import { Button, Text } from 'react-native';

jest.mock('@/sources/nodeseek/actionClient', () => ({
  runNodeSeekAction: jest.fn()
}));

import { runNodeSeekAction } from '@/sources/nodeseek/actionClient';
import { useNodeSeekCheckInController } from '@/features/account/useNodeSeekCheckInController';
import { appQueryClient } from '@/platform/query/serverState';
import { setDiagnosticWriter } from '@/platform/diagnostics/diagnostics';
import {
  type WritableSessionTicket,
  validateWritableSessionTicket,
  type WritableSessionSnapshot
} from '@/domain/session/writableSessionGate';
import { useNetworkProxyRuntime } from '@/platform/network/useNetworkProxyRuntime';
import type { NetworkProxyState } from '@/platform/network/networkProxy';
import type { NodeSeekAttendanceBoard } from '@/domain/forum/accountData';
import { RequestCanceledError, prepareRequestToSend } from '@/platform/network/request';
import { expectCalledOnce, expectNoCalls } from '../checks';

const mockLoadProxy = jest.fn<() => Promise<NetworkProxyState>>();
jest.mock('@/platform/network/networkProxy', () => ({
  ...jest.requireActual<typeof import('@/platform/network/networkProxy')>('@/platform/network/networkProxy'),
  loadNetworkProxyState: () => mockLoadProxy(),
  applyNetworkProxy: async () => ({ ok: true })
}));

const mockRunNodeSeekAction = jest.mocked(runNodeSeekAction);
const ticket: WritableSessionTicket = {
  source: 'nodeseek',
  identityKey: 'nodeseek:7',
  sessionEpoch: 3
};

function attendanceBoard(signed = false, dayId = 120): NodeSeekAttendanceBoard {
  return {
    source: 'nodeseek',
    userId: '7',
    list: [{ id: '101', memberId: '8', dayId, gain: 3, createdAt: '2026-10-01T12:00:00.000Z', memberName: 'Bob' }],
    record: signed ? { id: '100', memberId: '7', dayId, gain: 7, createdAt: '2026-10-01T12:00:00.000Z' } : null,
    order: signed ? 8 : null,
    total: signed ? 8 : 0
  };
}

function attendanceBoardForUser(userId: string, signed = false): NodeSeekAttendanceBoard {
  const board = attendanceBoard(signed);
  return { ...board, userId, record: board.record ? { ...board.record, memberId: userId } : null };
}

function attendanceReads(...boards: NodeSeekAttendanceBoard[]) {
  const read = jest.fn<() => Promise<NodeSeekAttendanceBoard>>();
  for (const board of boards) read.mockResolvedValueOnce(board);
  return read;
}

function mockActualAttendanceTransport() {
  mockRunNodeSeekAction.mockImplementation(
    jest.requireActual<typeof import('@/sources/nodeseek/actionClient')>('@/sources/nodeseek/actionClient')
      .runNodeSeekAction
  );
}

async function renderController(
  options: {
    current?: (candidate: WritableSessionTicket) => boolean;
    fetcher?: typeof fetch;
    notify?: (message: string) => void;
    onSessionExpired?: (source: 'nodeseek', requestSessionEpoch: number) => void;
    ensureWritableSession?: (source: 'nodeseek') => Promise<WritableSessionTicket>;
    readAttendance?: (ticket: WritableSessionTicket) => Promise<NodeSeekAttendanceBoard>;
    currentSessionTicket?: WritableSessionTicket | null;
    onConfirmed?: (ticket: WritableSessionTicket, current?: number) => void;
  } = {}
) {
  const notify = options.notify || jest.fn();
  const onSessionExpired = options.onSessionExpired || jest.fn();
  const ensureWritableSession = options.ensureWritableSession || jest.fn(async () => ticket);
  const readAttendance =
    options.readAttendance || attendanceReads(attendanceBoard()).mockResolvedValue(attendanceBoard(true));
  const onConfirmed = options.onConfirmed || jest.fn();
  const onCommit = jest.fn();
  const hook = await renderHook(
    () =>
      useNodeSeekCheckInController({
        currentSessionTicket: options.currentSessionTicket === undefined ? ticket : options.currentSessionTicket,
        ensureWritableSession,
        fetcher: options.fetcher || fetch,
        isWritableSessionTicketCurrent: options.current || (() => true),
        getNodeSeekUserAgent: () => 'WZ Test',
        notify,
        onSessionExpired,
        onConfirmed,
        readAttendance
      }),
    {
      wrapper: ({ children }) => (
        <QueryClientProvider client={appQueryClient}>
          <Profiler id="check-in-controller" onRender={onCommit}>
            {children}
          </Profiler>
        </QueryClientProvider>
      )
    }
  );
  return { hook, notify, onSessionExpired, ensureWritableSession, readAttendance, onConfirmed, onCommit };
}

type AttendanceHook = Awaited<ReturnType<typeof renderController>>['hook'];

function observeBoard(hook: AttendanceHook, board: NodeSeekAttendanceBoard) {
  return act(async () => {
    hook.result.current.observeBoard(board);
  });
}

function checkIn(hook: AttendanceHook) {
  return actAndWait(() => hook.result.current.checkIn());
}

describe('NodeSeek account check-in controller', () => {
  it('keeps the committed check-in preflight single-flight while another account render is discarded', async () => {
    const response = Promise.withResolvers<NodeSeekAttendanceBoard>();
    const readAttendance = jest.fn(async () => response.promise);
    const ensureWritableSession = jest.fn(async () => ticket);
    const onConfirmed = jest.fn();
    const notify = jest.fn();
    const discarded = { ...ticket, identityKey: 'nodeseek:discarded', sessionEpoch: ticket.sessionEpoch + 1 };
    const attempted = jest.fn();
    const never = new Promise<void>(() => undefined);
    let committed: ReturnType<typeof useNodeSeekCheckInController> | undefined;
    function Probe({ current, suspend }: { current: WritableSessionTicket; suspend: boolean }) {
      const controller = useNodeSeekCheckInController({
        currentSessionTicket: current,
        ensureWritableSession,
        fetcher: fetch,
        isWritableSessionTicketCurrent: (candidate) => candidate === ticket,
        getNodeSeekUserAgent: () => 'WZ Test',
        notify,
        onConfirmed,
        onSessionExpired: jest.fn(),
        readAttendance
      });
      useLayoutEffect(() => {
        committed = controller;
      });
      if (suspend) {
        attempted(current.identityKey);
        throw never;
      }
      return <Text>{current.identityKey}</Text>;
    }
    function Harness() {
      const [suspend, setSuspend] = useState(false);
      return (
        <QueryClientProvider client={appQueryClient}>
          <Button
            accessibilityLabel="Render another account"
            title="Render another account"
            onPress={() => startTransition(() => setSuspend(true))}
          />
          <Button title="Discard account render" onPress={() => setSuspend(false)} />
          <Suspense fallback={<Text>Uncommitted account</Text>}>
            <Probe current={suspend ? discarded : ticket} suspend={suspend} />
          </Suspense>
        </QueryClientProvider>
      );
    }
    const view = await render(<Harness />);
    let first: Promise<void> | undefined;
    let repeated: Promise<void> | undefined;
    try {
      await act(async () => {
        first = committed!.checkIn();
      });
      expect(readAttendance).toHaveBeenCalledTimes(1);
      await fireEvent.press(view.getByRole('button', { name: 'Render another account' }));
      expect(attempted).toHaveBeenCalledWith(discarded.identityKey);
      expect(view.getByText(ticket.identityKey)).toBeTruthy();
      expect(view.queryByText('Uncommitted account')).toBeNull();
      await act(async () => {
        repeated = committed!.checkIn(true);
      });
      expect(readAttendance).toHaveBeenCalledTimes(1);
      await fireEvent.press(view.getByRole('button', { name: /discard account render/i }));
      await actResolveAndWait(response, () => Promise.all([first, repeated]), attendanceBoard(true));
      expect(committed?.state).toMatchObject({ kind: 'signed', record: { memberId: '7' } });
      await act(async () => committed!.checkIn(true));
      expectCalledOnce({ readAttendance, ensureWritableSession });
      expect(onConfirmed).not.toHaveBeenCalled();
    } finally {
      await actResolveAndWait(response, () => Promise.all([first, repeated]), attendanceBoard(true));
      await view.unmount();
    }
    expect(mockRunNodeSeekAction).not.toHaveBeenCalled();
  });

  it.each(['identity', 'epoch', 'source-disabled', 'auth-surface', 'unchanged'])(
    'rechecks attendance after proxy preparation (%s)',
    async (change) => {
      mockActualAttendanceTransport();
      const loaded = Promise.withResolvers<NetworkProxyState>();
      mockLoadProxy.mockReturnValue(loaded.promise);
      const snapshot: WritableSessionSnapshot = {
        ...ticket,
        authenticated: true,
        sessionTransitionPending: false,
        identityTrust: 'confirmed',
        sourceEnabled: true
      };
      const baseFetcher = jest.fn(async () => new Response('{"success":true}'));
      const proxy = await renderHook(() => useNetworkProxyRuntime({ notify: jest.fn(), baseFetcher }));
      const { hook, notify } = await renderController({
        fetcher: (input, init) => proxy.result.current.networkProxyFetcher(String(input), init),
        current: () => validateWritableSessionTicket(ticket, snapshot)
      });
      const { pending } = await actStart(() => hook.result.current.checkIn());
      await waitFor(() => expect(mockRunNodeSeekAction).toHaveBeenCalledTimes(1));
      if (change === 'identity') snapshot.identityKey = 'nodeseek:bob';
      if (change === 'epoch') snapshot.sessionEpoch++;
      if (change === 'source-disabled') snapshot.sourceEnabled = false;
      if (change === 'auth-surface') snapshot.sessionTransitionPending = true;
      await actResolveAndWait(loaded, () => pending, { enabled: false, activeId: null, profiles: [] });
      expect(baseFetcher).toHaveBeenCalledTimes(change === 'unchanged' ? 1 : 0);
      if (change !== 'unchanged') expect(notify).not.toHaveBeenCalled();
    }
  );

  beforeEach(() => {
    appQueryClient.clear();
    mockRunNodeSeekAction.mockReset();
  });

  afterEach(() => {
    jest.useRealTimers();
    setDiagnosticWriter(null);
  });

  it('submits one NodeSeek attendance request for synchronous repeated taps', async () => {
    const session = Promise.withResolvers<WritableSessionTicket>();
    const ensureWritableSession = jest.fn(async () => session.promise);
    const firstTransport = Promise.withResolvers<unknown>();
    mockRunNodeSeekAction.mockImplementationOnce(async () => firstTransport.promise);
    const { hook, readAttendance } = await renderController({ ensureWritableSession });
    let first!: Promise<void>;
    let second!: Promise<void>;

    await act(async () => {
      first = hook.result.current.checkIn();
      second = hook.result.current.checkIn(true);
      await Promise.resolve();
    });
    expect(ensureWritableSession).toHaveBeenCalledTimes(1);
    expectNoCalls({ readAttendance, mockRunNodeSeekAction });
    expect(hook.result.current.busy).toBe(true);
    await act(async () => session.resolve(ticket));
    await waitFor(() => expect(mockRunNodeSeekAction).toHaveBeenCalledTimes(1));
    expect(hook.result.current.busy).toBe(true);
    await act(async () => {
      firstTransport.resolve({ success: true });
      await first;
      await second;
    });

    expect(mockRunNodeSeekAction).toHaveBeenCalledTimes(1);
    expect(mockRunNodeSeekAction).toHaveBeenCalledWith(
      expect.objectContaining({ request: expect.objectContaining({ path: '/api/attendance?random=false' }) })
    );
    expect(hook.result.current.busy).toBe(false);
  });

  it.each([false, true])(
    'submits the selected random mode (%s) and reads the reward from the board',
    async (random) => {
      mockRunNodeSeekAction.mockResolvedValueOnce({ success: true, current: 50, message: '签到成功' });
      const { hook, readAttendance, notify, onConfirmed } = await renderController();

      await actAndWait(() => hook.result.current.checkIn(random));

      expect(mockRunNodeSeekAction).toHaveBeenCalledWith(
        expect.objectContaining({ request: expect.objectContaining({ path: `/api/attendance?random=${random}` }) })
      );
      expect(readAttendance).toHaveBeenCalledTimes(2);
      expect(onConfirmed).toHaveBeenCalledWith(ticket, 50);
      expect(hook.result.current.state).toEqual({
        kind: 'signed',
        record: attendanceBoard(true).record,
        order: 8
      });
      expect(notify).toHaveBeenCalledWith('今日已签到，获得 7 鸡腿');
    }
  );

  it('does not submit on reconnect after an offline preflight fails', async () => {
    const readAttendance = jest
      .fn<() => Promise<NodeSeekAttendanceBoard>>()
      .mockRejectedValue(new Error('签到状态读取失败'));
    const { hook, notify, onSessionExpired } = await renderController({ readAttendance });

    const previous = onlineManager.isOnline();
    try {
      onlineManager.setOnline(false);
      await checkIn(hook);
      await act(async () => onlineManager.setOnline(true));
    } finally {
      onlineManager.setOnline(previous);
    }
    expect(readAttendance).toHaveBeenCalledTimes(1);
    expect(mockRunNodeSeekAction).not.toHaveBeenCalled();
    expect(hook.result.current.state).toEqual({ kind: 'idle' });
    expect(notify).toHaveBeenCalledWith('签到状态读取失败');
    expect(onSessionExpired).not.toHaveBeenCalled();
  });

  it.each([true, false])('checks a record first visible after 500 ms using GET only (success=%s)', async (success) => {
    jest.useFakeTimers();
    mockRunNodeSeekAction.mockResolvedValueOnce({ success: success || undefined });
    const started = Date.now();
    const reads: number[] = [];
    const readAttendance = jest.fn(async () => {
      reads.push(Date.now() - started);
      return attendanceBoard(Date.now() - started >= 500);
    });
    const { hook, notify } = await renderController({ readAttendance });
    const { pending } = await actStart(() => hook.result.current.checkIn());
    await act(async () => {
      await jest.advanceTimersByTimeAsync(600);
      await pending;
    });

    expect(hook.result.current.state.kind).toBe('signed');
    expect(reads).toEqual([0, 0, 200, 600]);
    expect(notify).toHaveBeenCalledWith('今日已签到，获得 7 鸡腿');
    expect(mockRunNodeSeekAction).toHaveBeenCalledTimes(1);
  });

  it.each([
    { label: '401', error: Object.assign(new Error('登录状态已失效'), { reason: 'http-401', status: 401 }) },
    { label: '403', error: Object.assign(new Error('无权限'), { status: 403 }) },
    { label: '429', error: Object.assign(new Error('请求过多'), { status: 429 }) },
    {
      label: 'verification',
      error: Object.assign(new Error('需要验证'), { verificationRequired: true, reason: 'cloudflare' })
    },
    {
      label: 'invalid-protocol',
      error: Object.assign(new Error('签到数据格式不正确'), { reason: 'invalid_response' })
    },
    { label: 'stale', error: Object.assign(new Error('旧请求'), { reason: 'stale' }) },
    { label: 'canceled', error: Object.assign(new RequestCanceledError(), { reason: 'canceled' }) }
  ])('does not retry a blocked reward read ($label)', async ({ error }) => {
    mockRunNodeSeekAction.mockResolvedValueOnce({ success: true });
    const readAttendance = attendanceReads(attendanceBoard()).mockRejectedValue(error);
    const { hook } = await renderController({ readAttendance });
    await checkIn(hook);

    expect(readAttendance).toHaveBeenCalledTimes(2);
    expect(mockRunNodeSeekAction).toHaveBeenCalledTimes(1);
    expect(hook.result.current.state).toEqual({ kind: 'confirmed-pending' });
  });

  it.each(['owner-change', 'unmount'])('stops retrying a reward read during backoff after %s', async (change) => {
    jest.useFakeTimers();
    mockRunNodeSeekAction.mockResolvedValueOnce({ success: true });
    let current = true;
    const readAttendance = attendanceReads(attendanceBoard()).mockRejectedValue(new Error('Network request failed'));
    const options = {
      current: () => current,
      currentSessionTicket: ticket as WritableSessionTicket | null,
      readAttendance
    };
    const { hook, notify } = await renderController(options);
    const { pending } = await actStart(() => hook.result.current.checkIn());
    expect(readAttendance).toHaveBeenCalledTimes(2);
    expect(hook.result.current.busy).toBe(true);
    await act(async () => {
      await hook.result.current.checkIn(true);
      if (change === 'unmount') await hook.unmount();
      else {
        current = false;
        options.currentSessionTicket = null;
        await hook.rerender(undefined);
      }
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(1000);
      await pending;
    });

    expect(readAttendance).toHaveBeenCalledTimes(2);
    expect(mockRunNodeSeekAction).toHaveBeenCalledTimes(1);
    expect(notify).not.toHaveBeenCalled();
  });

  it('blocks both modes after three failed reward reads without submitting again', async () => {
    mockRunNodeSeekAction.mockResolvedValueOnce({ success: true, current: 50 });
    const readAttendance = attendanceReads(attendanceBoard()).mockRejectedValue(new Error('Network request failed'));
    const { hook, ensureWritableSession, notify } = await renderController({ readAttendance });

    await checkIn(hook);
    expect(hook.result.current.state).toEqual({ kind: 'confirmed-pending' });
    expect(notify).toHaveBeenCalledWith('签到成功，收益暂时无法读取');
    await act(async () => {
      await hook.result.current.checkIn(true);
      await hook.result.current.checkIn(false);
    });
    expect(hook.result.current.state).toEqual({ kind: 'confirmed-pending' });
    expectCalledOnce({ mockRunNodeSeekAction, ensureWritableSession });
    expect(readAttendance).toHaveBeenCalledTimes(4);
  });

  it.each([false, true])('reconciles a possibly sent network failure by reading only (signed=%s)', async (signed) => {
    mockActualAttendanceTransport();
    const fetcher = jest.fn<typeof fetch>(async (_input, init) => {
      prepareRequestToSend(init);
      throw new Error('响应丢失');
    });
    const readAttendance = attendanceReads(attendanceBoard()).mockResolvedValue(attendanceBoard(signed));
    const { hook, ensureWritableSession, onConfirmed, onSessionExpired } = await renderController({
      fetcher,
      readAttendance
    });

    await actAndWait(() => hook.result.current.checkIn(true));
    expect(hook.result.current.state.kind).toBe(signed ? 'signed' : 'result-unknown');
    await act(async () => {
      await hook.result.current.checkIn(false);
      hook.result.current.observeBoard(attendanceBoard(signed));
      await hook.result.current.checkIn(true);
    });

    expect(hook.result.current.state.kind).toBe(signed ? 'signed' : 'result-unknown');
    expectCalledOnce({ fetcher, mockRunNodeSeekAction });
    expect(readAttendance).toHaveBeenCalledTimes(signed ? 2 : 4);
    expect(ensureWritableSession).toHaveBeenCalledTimes(1);
    expect(onConfirmed).toHaveBeenCalledTimes(signed ? 1 : 0);
    if (signed) expect(onConfirmed).toHaveBeenCalledWith(ticket);
    expect(onSessionExpired).not.toHaveBeenCalled();
  });

  it.each(['identity', 'epoch'] as const)('commits attendance again for a changed owner (%s)', async (change) => {
    let currentTicket = ticket;
    const options = {
      currentSessionTicket: ticket,
      current: (candidate: WritableSessionTicket) =>
        candidate.identityKey === currentTicket.identityKey && candidate.sessionEpoch === currentTicket.sessionEpoch
    };
    const { hook, onCommit } = await renderController(options);
    await act(async () => hook.result.current.observeBoard(attendanceBoard(true)));
    currentTicket = {
      ...ticket,
      identityKey: change === 'identity' ? 'nodeseek:8' : ticket.identityKey,
      sessionEpoch: change === 'epoch' ? ticket.sessionEpoch + 1 : ticket.sessionEpoch
    };
    options.currentSessionTicket = currentTicket;
    await act(async () => hook.rerender(undefined));
    expect(hook.result.current.state).toEqual({ kind: 'idle' });
    onCommit.mockClear();
    const board = attendanceBoardForUser(change === 'identity' ? '8' : '7', true);

    await act(async () => hook.result.current.observeBoard(board));

    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(hook.result.current.state).toEqual({ kind: 'signed', record: board.record, order: board.order });
  });

  it.each(['preflight', 'observation'])(
    'dates a prior check-in by the member record on a mixed board (%s)',
    async (stage) => {
      const board = attendanceBoard(true);
      const mixed = { ...board, list: [...attendanceBoard(false, 119).list, ...board.list] };
      const { hook, onConfirmed } = await renderController({ readAttendance: attendanceReads(mixed) });
      if (stage === 'preflight') await checkIn(hook);
      else await observeBoard(hook, mixed);
      expect(hook.result.current.state.kind).toBe('signed');
      await observeBoard(hook, attendanceBoard(false, 121));
      expect(hook.result.current.state.kind).toBe('idle');
      expectNoCalls({ mockRunNodeSeekAction, onConfirmed });
    }
  );

  it('keeps a signed day through stale or ambiguous reads and unlocks on a later unsigned day', async () => {
    const { hook, ensureWritableSession, readAttendance } = await renderController();

    await observeBoard(hook, attendanceBoard(true));
    expect(hook.result.current.state.kind).toBe('signed');
    for (const board of [attendanceBoard(), attendanceBoard(false, 119), { ...attendanceBoard(), list: [] }]) {
      await observeBoard(hook, board);
      expect(hook.result.current.state.kind).toBe('signed');
    }
    await observeBoard(hook, attendanceBoard(false, 121));

    expect(hook.result.current.state).toEqual({ kind: 'idle' });
    expectNoCalls({ mockRunNodeSeekAction, ensureWritableSession, readAttendance });
  });

  it.each(['before-receipt', 'after-receipt'] as const)(
    'retains a dispatched check-in when the login barrier wins before the next render (%s)',
    async (stage) => {
      mockActualAttendanceTransport();
      const post = Promise.withResolvers<Response>();
      const reward = Promise.withResolvers<NodeSeekAttendanceBoard>();
      let active = true;
      const fetcher = jest.fn<typeof fetch>(async (_url, init) => {
        prepareRequestToSend(init);
        return post.promise;
      });
      const readAttendance = attendanceReads(attendanceBoard()).mockReturnValue(reward.promise);
      const options = {
        fetcher,
        readAttendance,
        currentSessionTicket: ticket as WritableSessionTicket | null,
        current: () => active
      };
      const { hook, onConfirmed } = await renderController(options);
      const oldObserver = hook.result.current.observeBoard;
      const { pending } = await actStart(() => hook.result.current.checkIn());
      await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
      const confirmed = stage === 'after-receipt';
      if (confirmed) {
        post.resolve(Response.json({ success: true, current: 21 }));
        await waitFor(() => expect(readAttendance).toHaveBeenCalledTimes(2));
      }
      active = false;
      if (confirmed) await actResolveAndWait(reward, () => pending, attendanceBoard(true));
      else await actResolveAndWait(post, () => pending, Response.json({ success: true }));
      options.currentSessionTicket = null;
      await hook.rerender(undefined);
      active = true;
      options.currentSessionTicket = ticket;
      await hook.rerender(undefined);
      await act(async () => oldObserver(attendanceBoard(true)));
      await observeBoard(hook, attendanceBoard());
      expect(hook.result.current.state.kind).toBe(confirmed ? 'confirmed-pending' : 'result-unknown');
      await checkIn(hook);
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(onConfirmed).toHaveBeenCalledTimes(confirmed ? 1 : 0);
      await observeBoard(hook, attendanceBoard(true));
      await observeBoard(hook, attendanceBoard(true));
      expect(hook.result.current.state.kind).toBe('signed');
      expect(onConfirmed).toHaveBeenCalledTimes(1);
      if (!confirmed) expect(onConfirmed).toHaveBeenCalledWith(ticket);
    }
  );

  it('keeps the first reliable day through interrupted reconciliation without dating an undated dispatch', async () => {
    jest.useFakeTimers();
    mockActualAttendanceTransport();
    const fetcher = jest.fn<typeof fetch>(async (_url, init) => {
      prepareRequestToSend(init);
      throw new Error('响应丢失');
    });
    const readAttendance = attendanceReads({ ...attendanceBoard(), list: [] }, attendanceBoard());
    const options = { fetcher, readAttendance, currentSessionTicket: ticket as WritableSessionTicket | null };
    const { hook, onConfirmed } = await renderController(options);
    const { pending } = await actStart(() => hook.result.current.checkIn());
    expect(readAttendance).toHaveBeenCalledTimes(2);
    options.currentSessionTicket = null;
    await hook.rerender(undefined);
    await pending;
    options.currentSessionTicket = ticket;
    await hook.rerender(undefined);
    expect(hook.result.current.state.kind).toBe('result-unknown');
    await observeBoard(hook, attendanceBoard(false, 121));
    expect(hook.result.current.state.kind).toBe('idle');
    expect(onConfirmed).not.toHaveBeenCalled();
  });

  it.each(['same', 'next', 'undated'] as const)(
    'only confirms a lost response from the original day on a fresh observation (%s)',
    async (day) => {
      mockActualAttendanceTransport();
      const fetcher = jest.fn<typeof fetch>(async (_url, init) => {
        prepareRequestToSend(init);
        throw new Error('响应丢失');
      });
      const initial = day === 'undated' ? { ...attendanceBoard(), list: [] } : attendanceBoard();
      const readAttendance = attendanceReads(initial).mockRejectedValue(new Error('无法读取'));
      const { hook, onConfirmed } = await renderController({ fetcher, readAttendance });
      const oldObserver = hook.result.current.observeBoard;
      await checkIn(hook);
      await act(async () => oldObserver(attendanceBoard(true)));
      await observeBoard(hook, attendanceBoardForUser('8', true));
      await observeBoard(hook, { ...attendanceBoard(true), list: attendanceBoard(false, 119).list });
      expect(hook.result.current.state.kind).toBe('result-unknown');
      expect(onConfirmed).not.toHaveBeenCalled();
      const fresh = attendanceBoard(true, day === 'next' ? 121 : 120);
      await observeBoard(hook, fresh);
      await observeBoard(hook, fresh);
      expect(hook.result.current.state.kind).toBe('signed');
      expect(onConfirmed).toHaveBeenCalledTimes(day === 'same' ? 1 : 0);
    }
  );

  it('keeps an unknown result locked on an observed unsigned board and unlocks only for a signed record', async () => {
    mockRunNodeSeekAction.mockResolvedValueOnce({ message: '结果未知' });
    const readAttendance = jest.fn(async () => attendanceBoard());
    const { hook } = await renderController({ readAttendance });

    await act(async () => {
      await hook.result.current.checkIn();
      hook.result.current.observeBoard(attendanceBoard());
      await hook.result.current.checkIn(true);
    });
    expect(hook.result.current.state).toEqual({ kind: 'result-unknown' });
    await observeBoard(hook, attendanceBoard(true));

    expect(hook.result.current.state.kind).toBe('signed');
    expect(mockRunNodeSeekAction).toHaveBeenCalledTimes(1);
  });

  it('hides an old owner reward after the session epoch changes and ignores a mismatched board', async () => {
    let epoch = ticket.sessionEpoch;
    const options = {
      current: () => epoch === ticket.sessionEpoch,
      currentSessionTicket: ticket
    };
    const { hook } = await renderController(options);
    await observeBoard(hook, { ...attendanceBoard(true), userId: '8' });
    expect(hook.result.current.state).toEqual({ kind: 'idle' });
    await observeBoard(hook, attendanceBoard(true));
    expect(hook.result.current.state.kind).toBe('signed');
    epoch++;
    options.currentSessionTicket = { ...ticket, sessionEpoch: epoch };
    await actAndWait(() => hook.rerender(undefined));

    expect(hook.result.current.state).toEqual({ kind: 'idle' });
  });

  it.each(['reconciliation', 'observation'] as const)(
    'retains the first known day from %s after an undated attendance receipt',
    async (stage) => {
      const empty = { ...attendanceBoard(), list: [] };
      const readAttendance = attendanceReads(empty).mockResolvedValue(
        stage === 'reconciliation' ? attendanceBoard(false, 120) : empty
      );
      mockRunNodeSeekAction.mockResolvedValue({ message: '结果未确认' });
      const { hook } = await renderController({ readAttendance });
      await checkIn(hook);
      await act(async () => {
        if (stage === 'observation') hook.result.current.observeBoard(attendanceBoard(false, 120));
        await hook.result.current.checkIn();
      });
      expect(hook.result.current.state.kind).toBe('result-unknown');
      expect(mockRunNodeSeekAction).toHaveBeenCalledTimes(1);
      await act(async () => hook.result.current.observeBoard(attendanceBoard(false, 121)));
      expect(hook.result.current.state.kind).toBe('idle');
    }
  );

  it.each([false, true])(
    'unlocks a pending result only after a proven new server day (confirmed=%s)',
    async (confirmed) => {
      mockRunNodeSeekAction.mockResolvedValue({ success: confirmed || undefined });
      const readAttendance = attendanceReads(
        attendanceBoard(),
        attendanceBoard(),
        attendanceBoard(),
        attendanceBoard(),
        attendanceBoard(false, 121),
        attendanceBoard(true, 121)
      );
      const { hook } = await renderController({ readAttendance });
      await act(async () => {
        await hook.result.current.checkIn();
        hook.result.current.observeBoard({ ...attendanceBoard(false, 121), list: [] });
        hook.result.current.observeBoard({
          ...attendanceBoard(false, 121),
          list: [...attendanceBoard(false, 121).list, ...attendanceBoard(false, 120).list]
        });
        hook.result.current.observeBoard(attendanceBoard(false, 120));
      });
      expect(hook.result.current.state.kind).toBe(confirmed ? 'confirmed-pending' : 'result-unknown');
      await observeBoard(hook, attendanceBoard(false, 121));
      expect(hook.result.current.state).toEqual({ kind: 'idle' });
      expect(mockRunNodeSeekAction).toHaveBeenCalledTimes(1);
      await actAndWait(() => hook.result.current.checkIn(true));
      expect(hook.result.current.state.kind).toBe('signed');
      expect(mockRunNodeSeekAction).toHaveBeenCalledTimes(2);
      expect(readAttendance).toHaveBeenCalledTimes(6);
    }
  );

  it.each([
    { signed: false, status: 200 },
    { signed: true, status: 200 },
    { signed: false, status: 503 }
  ])(
    'reads back an explicit server refusal before a safe manual retry (HTTP $status, signed=$signed)',
    async ({ signed, status }) => {
      mockActualAttendanceTransport();
      const fetcher = jest
        .fn<typeof fetch>()
        .mockImplementationOnce(async (_input, init) => {
          prepareRequestToSend(init);
          return new Response('{"success":false,"message":"签到被拒绝"}', { status });
        })
        .mockImplementationOnce(async (_input, init) => {
          prepareRequestToSend(init);
          return new Response('{"success":true}');
        });
      const readAttendance = attendanceReads(
        attendanceBoard(),
        attendanceBoard(signed),
        attendanceBoard(),
        attendanceBoard(true)
      );
      const { hook } = await renderController({ fetcher, readAttendance });
      await checkIn(hook);
      expect(hook.result.current.state.kind).toBe(signed ? 'signed' : 'idle');
      await actAndWait(() => hook.result.current.checkIn(true));
      expect(hook.result.current.state.kind).toBe('signed');
      expect(fetcher).toHaveBeenCalledTimes(signed ? 1 : 2);
      expect(readAttendance).toHaveBeenCalledTimes(signed ? 2 : 4);
    }
  );

  it.each([true, false])(
    'checks the board before a manual retry when a refusal read failed (signed=%s)',
    async (signed) => {
      mockActualAttendanceTransport();
      const fetcher = jest
        .fn<typeof fetch>(async (_input, init) => {
          prepareRequestToSend(init);
          return Response.json({ success: true });
        })
        .mockImplementationOnce(async (_input, init) => {
          prepareRequestToSend(init);
          return Response.json({ success: false, message: '签到被拒绝' });
        });
      const readAttendance = attendanceReads(attendanceBoard())
        .mockRejectedValueOnce(new Error('回读失败'))
        .mockResolvedValueOnce(attendanceBoard(signed))
        .mockResolvedValueOnce(attendanceBoard(true));
      const { hook, onConfirmed } = await renderController({ fetcher, readAttendance });
      await checkIn(hook);
      expect(hook.result.current.state.kind).toBe('idle');
      expect(readAttendance).toHaveBeenCalledTimes(2);
      expect(onConfirmed).not.toHaveBeenCalled();
      expect(fetcher).toHaveBeenCalledTimes(1);
      await checkIn(hook);
      expect(hook.result.current.state.kind).toBe('signed');
      expect(readAttendance).toHaveBeenCalledTimes(signed ? 3 : 4);
      expect(fetcher).toHaveBeenCalledTimes(signed ? 1 : 2);
      expect(onConfirmed).toHaveBeenCalledTimes(signed ? 0 : 1);
    }
  );

  it.each([408, 409])('keeps an ambiguous HTTP %s attendance result locked after dispatch', async (status) => {
    mockActualAttendanceTransport();
    const fetcher = jest.fn<typeof fetch>(async (_input, init) => {
      prepareRequestToSend(init);
      return new Response('{}', { status });
    });
    const readAttendance = jest.fn(async () => attendanceBoard());
    const { hook } = await renderController({ fetcher, readAttendance });
    await act(async () => {
      await hook.result.current.checkIn();
      await hook.result.current.checkIn(true);
    });
    expect(hook.result.current.state).toEqual({ kind: 'result-unknown' });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(readAttendance).toHaveBeenCalledTimes(4);
  });

  it.each(['epoch', 'identity', 'unmount'] as const)(
    'ignores a queued check-in before looking up the new account after %s',
    async (change) => {
      const next = {
        ...ticket,
        identityKey: change === 'identity' ? 'nodeseek:8' : ticket.identityKey,
        sessionEpoch: change === 'epoch' ? ticket.sessionEpoch + 1 : ticket.sessionEpoch
      };
      const options = {
        currentSessionTicket: ticket,
        ensureWritableSession: jest.fn(async () => next),
        readAttendance: jest.fn(async () => attendanceBoardForUser(change === 'identity' ? '8' : '7', true))
      };
      const { hook } = await renderController(options);
      const queued = hook.result.current.checkIn;
      if (change === 'unmount') await hook.unmount();
      else {
        options.currentSessionTicket = next;
        await hook.rerender(undefined);
      }
      await act(async () => queued());
      expect(options.ensureWritableSession).not.toHaveBeenCalled();
      expect(options.readAttendance).not.toHaveBeenCalled();
      if (change !== 'unmount') {
        await act(async () => hook.result.current.checkIn(true));
        expect(options.readAttendance).toHaveBeenCalledTimes(1);
        expect(hook.result.current.state.kind).toBe('signed');
      }
    }
  );

  it('allows a new owner to submit while the old owner transport remains pending', async () => {
    const nextTicket = { ...ticket, identityKey: 'nodeseek:8', sessionEpoch: 4 };
    let activeTicket = ticket;
    const firstTransport = Promise.withResolvers<unknown>();
    mockRunNodeSeekAction
      .mockImplementationOnce(async () => firstTransport.promise)
      .mockResolvedValueOnce({ success: true });
    const options = {
      currentSessionTicket: ticket,
      current: (candidate: WritableSessionTicket) =>
        candidate.identityKey === activeTicket.identityKey && candidate.sessionEpoch === activeTicket.sessionEpoch,
      ensureWritableSession: jest.fn(async () => activeTicket),
      readAttendance: attendanceReads(attendanceBoard(), attendanceBoardForUser('8'), attendanceBoardForUser('8', true))
    };
    const { hook, notify } = await renderController(options);
    const { pending: first } = await actStart(() => hook.result.current.checkIn());
    await waitFor(() => expect(mockRunNodeSeekAction).toHaveBeenCalledTimes(1));
    activeTicket = nextTicket;
    options.currentSessionTicket = nextTicket;
    await actAndWait(() => hook.rerender(undefined));
    expect(hook.result.current.busy).toBe(false);
    await actAndWait(() => hook.result.current.checkIn(true));
    expect(mockRunNodeSeekAction).toHaveBeenCalledTimes(2);
    expect(hook.result.current.state.kind).toBe('signed');
    await actResolveAndWait(firstTransport, () => first, { success: true });
    expect(hook.result.current.state.kind).toBe('signed');
    expect(hook.result.current.busy).toBe(false);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('does not let a stale session preparation release the new owner lock', async () => {
    const nextTicket = { ...ticket, identityKey: 'nodeseek:8', sessionEpoch: 4 };
    let activeTicket = ticket;
    const firstSession = Promise.withResolvers<WritableSessionTicket>();
    const transport = Promise.withResolvers<unknown>();
    mockRunNodeSeekAction.mockImplementationOnce(async () => transport.promise);
    const options = {
      currentSessionTicket: ticket,
      current: (candidate: WritableSessionTicket) =>
        candidate.identityKey === activeTicket.identityKey && candidate.sessionEpoch === activeTicket.sessionEpoch,
      ensureWritableSession: jest
        .fn<() => Promise<WritableSessionTicket>>()
        .mockReturnValueOnce(firstSession.promise)
        .mockResolvedValue(nextTicket),
      readAttendance: attendanceReads(attendanceBoardForUser('8'), attendanceBoardForUser('8', true))
    };
    const { hook } = await renderController(options);
    const { pending: first } = await actStart(() => hook.result.current.checkIn());
    activeTicket = nextTicket;
    options.currentSessionTicket = nextTicket;
    await hook.rerender(undefined);
    expect(hook.result.current.busy).toBe(false);
    const { pending: second } = await actStart(() => hook.result.current.checkIn(true));
    await waitFor(() => expect(mockRunNodeSeekAction).toHaveBeenCalledTimes(1));
    await actResolveAndWait(firstSession, () => first, ticket);
    expect(hook.result.current.busy).toBe(true);
    await act(async () => {
      await hook.result.current.checkIn(false);
      transport.resolve({ success: true });
      await second;
    });
    expect(mockRunNodeSeekAction).toHaveBeenCalledTimes(1);
    expect(options.ensureWritableSession).toHaveBeenCalledTimes(2);
    expect(hook.result.current.busy).toBe(false);
  });

  it('expires attendance once on raw HTTP 401 without replaying it', async () => {
    const fetcher = jest.fn(async () => new Response('<html>login</html>', { status: 401 }));
    mockRunNodeSeekAction.mockImplementationOnce(async ({ fetcher: request }) => {
      await request!('https://www.nodeseek.com/api/attendance');
      return { success: true };
    });
    const onSessionExpired = jest.fn();
    const { hook } = await renderController({ fetcher, onSessionExpired });

    await checkIn(hook);

    expectCalledOnce({ fetcher, mockRunNodeSeekAction, onSessionExpired });
    expect(onSessionExpired).toHaveBeenCalledWith('nodeseek', ticket.sessionEpoch);
  });

  it('expires only the preflight owner on raw HTTP 401 without submitting attendance', async () => {
    const unauthorized = Object.assign(new Error('登录状态已失效'), { status: 401, reason: 'http-401' });
    const readAttendance = jest.fn<() => Promise<NodeSeekAttendanceBoard>>().mockRejectedValue(unauthorized);
    const { hook, onSessionExpired } = await renderController({ readAttendance });

    await actAndWait(() => hook.result.current.checkIn(true));

    expect(mockRunNodeSeekAction).not.toHaveBeenCalled();
    expect(onSessionExpired).toHaveBeenCalledTimes(1);
    expect(onSessionExpired).toHaveBeenCalledWith('nodeseek', ticket.sessionEpoch);
  });

  it.each([
    ['ordinary', new Error('签到网络失败')],
    ['permission-denied', Object.assign(new Error('当前账号不能签到'), { status: 403 })],
    ['session-preparation', new Error('登录准备失败')]
  ])('leaves identity unchanged for %s attendance failure', async (_kind, error) => {
    mockRunNodeSeekAction.mockRejectedValueOnce(error);
    const notify = jest.fn();
    const { hook, onSessionExpired } = await renderController({
      notify,
      ensureWritableSession: async () => {
        if (_kind === 'session-preparation') throw error;
        return ticket;
      }
    });

    await checkIn(hook);

    expect(onSessionExpired).not.toHaveBeenCalled();
    expect(mockRunNodeSeekAction).toHaveBeenCalledTimes(_kind === 'session-preparation' ? 0 : 1);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(error.message);
  });
});
