import { confirmedSessionSnapshot } from '../../helpers/accountSessions';
import { actStart } from '../../helpers/actAndWait';
import { resolveForumReadPlan } from '@/domain/forum/readPlan';
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { act, renderHook, waitFor } from '@testing-library/react-native';
import { createQueryTestWrapper } from '../QueryTestWrapper';
import { fireEvent, render } from '../render';
import { LinuxDoCreditScreen } from '@/features/more/LinuxDoCreditScreen';
import * as managedCookies from '@/platform/network/managedCookies';
import { createAppQueryClient, forumQueryKeys } from '@/platform/query/serverState';
import { LinuxDoCreditError, type LinuxDoCreditEntry } from '@/domain/forum/linuxDoCredit';
import { LinuxDoCloudflareError } from '@/platform/network/cloudflareChallenge';
import { useLinuxDoCredit, type LinuxDoCreditGateway } from '@/features/more/useLinuxDoCredit';

const clients: ReturnType<typeof createAppQueryClient>[] = [];
afterEach(() => {
  for (const client of clients.splice(0)) client.clear();
});
const account = { userId: '7', username: 'alice', availableBalance: '10.25', pendingBalance: '0.00' };
function entry(id: string): LinuxDoCreditEntry {
  return {
    id,
    title: `记录 ${id}`,
    amount: '1.25',
    direction: 'expense',
    status: 'success',
    type: 'payment',
    createdAt: '2026-10-22T08:00:00Z',
    counterparty: 'store',
    settlementPending: false
  };
}
async function setup(transactions = true, active = true) {
  const client = createAppQueryClient();
  clients.push(client);
  const getAccount = jest.fn<LinuxDoCreditGateway['getLinuxDoCreditAccount']>(async () => account);
  const connectSilently = jest.fn<() => void | Promise<void>>();
  const open = jest.fn<() => void>();
  const command = jest.fn<() => void>();
  const getTransactions = jest.fn<LinuxDoCreditGateway['getLinuxDoCreditTransactions']>(async ({ page }) => ({
    userId: '7',
    entries: [entry(String(page))],
    page,
    total: 2,
    nextPage: page === 1 ? 2 : null
  }));
  const hook = await renderHook(
    ({
      active,
      userId,
      sessionEpoch,
      connecting = false,
      details = transactions
    }: {
      active: boolean;
      userId: string;
      sessionEpoch: number;
      connecting?: boolean;
      details?: boolean;
    }) =>
      useLinuxDoCredit({
        active,
        plan: resolveForumReadPlan(
          'linuxdo',
          'account-data',
          true,
          confirmedSessionSnapshot('linuxdo', `linuxdo:${userId}`, sessionEpoch)
        ),
        gateway: {
          getLinuxDoCreditAccount: getAccount,
          getLinuxDoCreditTransactions: getTransactions
        },
        user: { id: userId, username: userId },
        transactions: details,
        center: { command, linuxDoCredit: { open, connectSilently, busy: connecting } }
      }),
    {
      initialProps: { active, userId: 'alice', sessionEpoch: 0 },
      wrapper: createQueryTestWrapper(client)
    }
  );
  return { ...hook, client, getAccount, getTransactions, connectSilently, open, command };
}

describe('LDC account and transaction ownership', () => {
  it('offers connection locally and resumes reads after the separate Credit session is established', async () => {
    const presence = jest
      .spyOn(managedCookies, 'readManagedCookieHeader')
      .mockResolvedValue({ status: 'ok', header: '' });
    try {
      const hook = await setup();
      await waitFor(() => expect(hook.result.current.error).toMatchObject({ kind: 'disconnected' }));
      expect(hook.getAccount).not.toHaveBeenCalled();
      expect(hook.getTransactions).not.toHaveBeenCalled();
      expect(hook.connectSilently).not.toHaveBeenCalled();
      presence.mockResolvedValue({ status: 'ok', header: 'linux_do_credit_session_id=fixture' });
      await act(async () => hook.result.current.refresh());
      await waitFor(() => expect(hook.result.current.account).toEqual(account));
    } finally {
      presence.mockRestore();
    }
  });

  it('loads only the balance in the profile and sends nothing while inactive', async () => {
    const hook = await setup(false, false);
    expect(hook.getAccount).not.toHaveBeenCalled();
    await hook.rerender({ active: true, userId: 'alice', sessionEpoch: 0 });
    await waitFor(() => expect(hook.result.current.account?.availableBalance).toBe('10.25'));
    expect(hook.getTransactions).not.toHaveBeenCalled();
  });

  it('paginates explicitly and refreshes from the first page without keeping an old tail', async () => {
    const hook = await setup();
    await waitFor(() => expect(hook.result.current.entries).toHaveLength(1));
    expect(hook.getTransactions).toHaveBeenCalledTimes(1);
    await act(async () => hook.result.current.loadMore());
    await waitFor(() => expect(hook.result.current.entries).toHaveLength(2));
    expect(hook.result.current.hasMore).toBe(false);
    await act(async () => hook.result.current.refresh());
    await waitFor(() => expect(hook.result.current.entries).toHaveLength(1));
    expect(hook.getTransactions.mock.calls.map(([request]) => request.page)).toEqual([1, 2, 1]);
  });

  async function loadBothPages() {
    const hook = await setup();
    await waitFor(() => expect(hook.result.current.entries).toHaveLength(1));
    await act(async () => hook.result.current.loadMore());
    await waitFor(() => expect(hook.result.current.entries).toHaveLength(2));
    return hook;
  }

  it('keeps all loaded ledger pages when refreshing the balance from the account overview', async () => {
    const hook = await loadBothPages();
    const owner = { active: true, userId: 'alice', sessionEpoch: 0 };
    await hook.rerender({ ...owner, details: false });
    await act(async () => hook.result.current.refresh());
    await hook.rerender({ ...owner, details: true });
    await waitFor(() => expect(hook.result.current.entries.map((item) => item.id)).toEqual(['1', '2']));
    expect(hook.getTransactions.mock.calls.map(([request]) => request.page)).toEqual([1, 2]);
  });

  it('keeps both pages if refreshing the ledger fails (ACCOUNT-04)', async () => {
    const hook = await loadBothPages();
    const offline = new Error('offline');
    hook.getTransactions.mockRejectedValueOnce(offline);
    await act(async () => hook.result.current.refresh());
    await waitFor(() => expect(hook.result.current.error).toBe(offline));
    expect(hook.result.current.entries.map((row) => row.id)).toEqual(['1', '2']);
    expect(hook.result.current.hasMore).toBe(false);
    expect(hook.getTransactions.mock.calls.map(([request]) => request.page)).toEqual([1, 2, 1]);
  });

  it('keeps both pages on balance failure and reads page one only once when the balance recovers (ACCOUNT-04)', async () => {
    const hook = await loadBothPages();
    const offline = new Error('余额读取失败');
    hook.getAccount.mockRejectedValueOnce(offline);
    await act(async () => hook.result.current.refresh());
    await waitFor(() => expect(hook.result.current.error).toBe(offline));
    expect(hook.result.current.entries.map((row) => row.id)).toEqual(['1', '2']);
    expect(hook.result.current.hasMore).toBe(false);
    expect(hook.getTransactions.mock.calls.map(([request]) => request.page)).toEqual([1, 2]);

    const failure = new Error('明细读取失败');
    hook.getAccount.mockResolvedValueOnce({ ...account, availableBalance: '22' });
    hook.getTransactions.mockRejectedValueOnce(failure);
    await act(async () => hook.result.current.refresh());
    await waitFor(() => expect(hook.result.current.account?.availableBalance).toBe('22'));
    await waitFor(() => expect(hook.result.current.busy).toBe(false));
    expect(hook.getTransactions.mock.calls.map(([request]) => request.page)).toEqual([1, 2, 1]);
    expect(hook.result.current.error).toBe(failure);
    expect(hook.result.current.entries.map((row) => row.id)).toEqual(['1', '2']);
  });

  it.each(['account', 'first page', 'next page'] as const)(
    'offers a working retry for the failed %s only (ACCOUNT-04)',
    async (step) => {
      const hook = await setup();
      await waitFor(() => expect(hook.result.current.entries).toHaveLength(1));
      const failure = new Error('读取失败');
      if (step === 'account') hook.getAccount.mockRejectedValueOnce(failure);
      else hook.getTransactions.mockRejectedValueOnce(failure);
      const next = step === 'next page';
      await act(async () => {
        if (next) hook.result.current.loadMore();
        else await hook.result.current.refresh();
      });
      await waitFor(() => expect(hook.result.current.error).toBe(failure));
      const credit = hook.result.current;
      const view = await render(
        <LinuxDoCreditScreen
          {...credit}
          onLoadMore={credit.loadMore}
          onRefresh={credit.refresh}
          onConnect={credit.connect}
        />
      );
      expect(view.queryByRole('button', { name: next ? '重试读取' : '重试加载更多' })).toBeNull();
      const previous = hook.getAccount.mock.calls.length;
      await fireEvent.press(view.getByRole('button', { name: next ? '重试加载更多' : '重试读取' }));
      await waitFor(() => expect(hook.result.current.error).toBeNull());
      expect(hook.getAccount.mock.calls).toHaveLength(previous + (next ? 0 : 1));
      expect(hook.getTransactions.mock.calls.map(([request]) => request.page)).toEqual(
        next ? [1, 2, 2] : step === 'account' ? [1, 1] : [1, 1, 1]
      );
    }
  );

  it.each(['identity-mismatch', 'authorization-required'] as const)(
    'keeps rejected LDC data hidden across failed retries after %s (ACCOUNT-04)',
    async (kind) => {
      const hook = await setup();
      await waitFor(() => expect(hook.result.current.loaded).toBe(true));
      hook.getTransactions.mockRejectedValueOnce(new LinuxDoCreditError(kind, '拒绝访问'));
      await act(async () => hook.result.current.loadMore());
      await waitFor(() => expect(hook.result.current.error).toMatchObject({ kind }));
      const hidden = () =>
        expect(hook.result.current).toMatchObject({ account: undefined, entries: [], loaded: false, hasMore: false });
      hidden();
      const pending = Promise.withResolvers<typeof account>();
      hook.getAccount.mockReturnValueOnce(pending.promise);
      const { pending: refresh } = await actStart(() => hook.result.current.refresh());
      await waitFor(() => expect(hook.result.current.busy).toBe(true));
      hidden();
      await act(async () => {
        pending.reject(new Error('账号读取失败'));
        await refresh;
      });
      await waitFor(() => expect(hook.result.current.busy).toBe(false));
      hidden();
      expect(hook.getTransactions).toHaveBeenCalledTimes(2);
      const renewed = { ...account, availableBalance: '20.00' };
      hook.getAccount.mockResolvedValue(renewed);
      const offline = new Error('明细读取失败');
      hook.getTransactions.mockRejectedValueOnce(offline);
      await act(async () => hook.result.current.refresh());
      await waitFor(() => expect(hook.result.current.error).toBe(offline));
      expect(hook.result.current.account).toEqual(renewed);
      expect(hook.result.current.entries).toEqual([]);
      await act(async () => hook.result.current.refresh());
      await waitFor(() => expect(hook.result.current.entries).toEqual([entry('1')]));
      expect(hook.result.current.account).toEqual(renewed);
      expect(hook.getTransactions.mock.calls.map(([request]) => request.page)).toEqual([1, 2, 1, 1]);
    }
  );

  it('retires an outstanding ledger page when an account read rejects its identity (ACCOUNT-04)', async () => {
    const hook = await setup();
    await waitFor(() => expect(hook.result.current.loaded).toBe(true));
    const late = Promise.withResolvers<Awaited<ReturnType<LinuxDoCreditGateway['getLinuxDoCreditTransactions']>>>();
    hook.getTransactions.mockReturnValueOnce(late.promise);
    await act(async () => hook.result.current.loadMore());
    await waitFor(() => expect(hook.getTransactions).toHaveBeenCalledTimes(2));
    const signal = hook.getTransactions.mock.calls[1][0].signal;
    const mismatch = new LinuxDoCreditError('identity-mismatch', '账号不一致');
    hook.getAccount.mockRejectedValueOnce(mismatch);
    await act(async () =>
      hook.client.invalidateQueries({ queryKey: forumQueryKeys.accountDataPrefix('linuxdo', 'ldc-account') })
    );
    await waitFor(() => expect(hook.result.current.error).toBe(mismatch));
    await act(async () => late.resolve({ userId: '7', entries: [entry('2')], page: 2, total: 2, nextPage: null }));
    expect(signal?.aborted).toBe(true);
    expect(
      hook.client
        .getQueriesData({ queryKey: forumQueryKeys.accountDataPrefix('linuxdo', 'ldc-transactions') })
        .map(([, data]) => data)
    ).toEqual([undefined]);
  });

  it('hides cached balance and records when a refresh discovers another Credit owner', async () => {
    const hook = await setup();
    await waitFor(() => expect(hook.result.current.loaded).toBe(true));
    hook.getAccount.mockRejectedValue(new LinuxDoCreditError('identity-mismatch', '账号不一致'));
    await act(async () => hook.result.current.refresh());
    await waitFor(() => expect(hook.result.current.account).toBeUndefined());
    expect(hook.result.current.entries).toEqual([]);
    expect(hook.result.current.hasMore).toBe(false);
    expect(hook.getTransactions).toHaveBeenCalledTimes(1);
    const offline = new Error('offline');
    hook.getAccount.mockRejectedValueOnce(offline);
    await act(async () => hook.result.current.refresh());
    await waitFor(() => expect(hook.result.current.error).toBe(offline));
    expect(hook.result.current.account).toBeUndefined();
    expect(hook.result.current.entries).toEqual([]);
  });

  it('ignores queued connection and ledger actions from the previous session of the same account', async () => {
    const hook = await setup();
    await waitFor(() => expect(hook.result.current.loaded).toBe(true));
    const stale = hook.result.current;
    await hook.rerender({ active: true, userId: 'alice', sessionEpoch: 1 });
    await waitFor(() => expect(hook.result.current.loaded).toBe(true));
    await act(async () => {
      stale.connect();
      stale.loadMore();
      await stale.refresh();
    });
    expect(hook.open).not.toHaveBeenCalled();
    expect(hook.command).not.toHaveBeenCalled();
    expect(hook.getAccount).toHaveBeenCalledTimes(2);
    expect(hook.getTransactions).toHaveBeenCalledTimes(2);
    await act(async () => hook.result.current.loadMore());
    await waitFor(() => expect(hook.result.current.entries).toHaveLength(2));
  });

  it('does not retain another forum account data across owner and epoch changes', async () => {
    const hook = await setup();
    await waitFor(() => expect(hook.result.current.loaded).toBe(true));
    hook.getAccount.mockImplementation(() => new Promise(() => undefined));
    await hook.rerender({ active: true, userId: 'bob', sessionEpoch: 1 });
    expect(hook.result.current.account).toBeUndefined();
    expect(hook.result.current.entries).toEqual([]);
    expect(hook.getTransactions).toHaveBeenCalledTimes(1);
  });

  it('aborts an in-flight read when leaving the owning screen', async () => {
    const hook = await setup(false, false);
    let signal: AbortSignal | undefined;
    hook.getAccount.mockImplementation((request) => {
      signal = request.signal;
      return new Promise(() => undefined);
    });
    await hook.rerender({ active: true, userId: 'alice', sessionEpoch: 0 });
    await waitFor(() => expect(signal).toBeDefined());
    await hook.rerender({ active: false, userId: 'alice', sessionEpoch: 0 });
    await waitFor(() => expect(signal?.aborted).toBe(true));
  });

  it('settles an unauthorized read before requesting silent connection and keeps that command outside query cancellation', async () => {
    const hook = await setup(false, false);
    const error = new LinuxDoCreditError('authorization-required', '请恢复 LDC 会话');
    hook.getAccount.mockRejectedValue(error);
    hook.connectSilently.mockImplementation(() => new Promise(() => undefined));
    await hook.rerender({ active: true, userId: 'alice', sessionEpoch: 0 });
    await waitFor(() => expect(hook.connectSilently).toHaveBeenCalledTimes(1));
    expect(hook.result.current.busy).toBe(false);
    expect(hook.result.current.error).toBe(error);
    expect(hook.getAccount).toHaveBeenCalledTimes(1);

    await hook.rerender({ active: false, userId: 'alice', sessionEpoch: 0, connecting: true });
    expect(hook.result.current.busy).toBe(true);
    expect(hook.result.current.error).toBeNull();
    expect(hook.connectSilently).toHaveBeenCalledTimes(1);
    await hook.rerender({ active: false, userId: 'alice', sessionEpoch: 0 });
    expect(hook.result.current.error).toBe(error);
    expect(hook.connectSilently).toHaveBeenCalledTimes(1);
  });

  it.each([
    new LinuxDoCreditError('verification-required', 'LDC 需要网页验证'),
    new LinuxDoCreditError('identity-mismatch', '账号不一致'),
    new LinuxDoCloudflareError(),
    new Error('网络连接失败')
  ])('leaves other failures for their explicit recovery action: %s', async (error) => {
    const hook = await setup(false, false);
    hook.getAccount.mockRejectedValue(error);
    await hook.rerender({ active: true, userId: 'alice', sessionEpoch: 0 });
    await waitFor(() => expect(hook.result.current.error).toBe(error));
    expect(hook.connectSilently).not.toHaveBeenCalled();
    await hook.rerender({ active: true, userId: 'alice', sessionEpoch: 0, connecting: true });
    expect(hook.result.current.error).toBe(error);
    expect(hook.connectSilently).not.toHaveBeenCalled();
  });
});
