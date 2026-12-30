import { jsonTextResponse } from '../../helpers/jsonResponse';
import { bridge, readyEditor } from '../topic/composerEvents';
import { nonEmptyRichSnapshot } from '../topic/replySnapshot';
import {
  renderWithQuery,
  runtimeNotificationGateway,
  mockHistoricalHtmlRender,
  mockDetailNavigationProps,
  type FocusTestStackParamList,
  linuxDoDetailTree,
  routeRuntime
} from './notificationRouteFixture';
import { describe, expect, it, jest } from '@jest/globals';
import { createNavigationContainerRef } from '@react-navigation/native';
import { focusManager } from '@tanstack/react-query';
import { initialForumSessionEpochs } from '@/platform/query/sessionEpochs';
import type { ForumNotification } from '@/domain/notifications/models';
import { type NotificationRouteRuntimeValue } from '@/features/notifications/NotificationRouteRuntime';
import { appQueryClient, forumQueryKeys } from '@/platform/query/serverState';
import { type Fetcher } from '@/platform/network/request';
import { notificationAdapters } from '@/sources/notificationAdapters';
import { act, fireEvent, waitFor } from '../render';
import { actAndWait } from '../../helpers/actAndWait';
import { privateConversationMessage } from '../../helpers/notificationFixtures';

describe('notification private history', () => {
  async function renderLinuxDoHistory() {
    appQueryClient.clear();
    let size = 65;
    let failRead = false;
    const missingIds = new Set<string>();
    const deletedIds = new Set<string>();
    let pendingRead: Promise<void> | undefined;
    let malformedCursor: 'repeat' | 'empty-advance' | undefined;
    let runtime: NotificationRouteRuntimeValue;
    const requests: { url: URL; method: string; signal?: AbortSignal | null }[] = [];
    const item: ForumNotification = privateConversationMessage('201', {
      source: 'linuxdo',
      id: 'pm:201',
      actor: { id: 'bob', name: 'Bob' },
      title: '长私信',
      unread: false
    });
    const fetcher: Fetcher = async (input, init) => {
      const url = new URL(input);
      requests.push({ url, method: init?.method || 'GET', signal: init?.signal });
      const pending = pendingRead;
      pendingRead = undefined;
      await pending;
      if (failRead) throw new Error('会话读取失败');
      const posts = Array.from({ length: size }, (_, index) => ({
        id: 1000 + index,
        post_number: index + 1,
        username: index % 2 ? 'alice' : 'bob',
        ...(deletedIds.has(String(1000 + index)) ? { deleted_at: '2026-10-02T00:00:00Z' } : {}),
        cooked: `<p>历史消息 ${index + 1}</p>`,
        created_at: new Date(Date.UTC(2026, 9, 1, 0, index)).toISOString()
      })).filter((post) => !missingIds.has(String(post.id)));
      if (url.pathname === '/t/201/posts.json') {
        const ids = url.searchParams.getAll('post_ids[]');
        return jsonTextResponse({ post_stream: { posts: posts.filter((post) => ids.includes(String(post.id))) } });
      }
      if (url.pathname !== '/t/201.json') throw new Error(`Unexpected history request ${url.pathname}`);
      return jsonTextResponse({
        id: 201,
        title: '长私信',
        slug: 'private-topic',
        archetype: 'private_message',
        details: { can_create_post: true },
        posts_count: size,
        created_at: '2026-10-01T00:00:00Z',
        post_stream: { stream: posts.map((post) => post.id), posts: posts.slice(0, 20) }
      });
    };
    const gateway = runtimeNotificationGateway('linuxdo', () => runtime, {
      adapters: {
        ...notificationAdapters,
        linuxdo: {
          ...notificationAdapters.linuxdo,
          loadEarlierMessages: async (notification, cursor, access) => {
            const page = await notificationAdapters.linuxdo.loadEarlierMessages(notification, cursor, access);
            return malformedCursor === 'repeat'
              ? { ...page, olderCursor: cursor }
              : malformedCursor === 'empty-advance'
                ? { ...page, messages: [] }
                : page;
          }
        }
      },
      readAccess: async () => ({ identityKey: 'linuxdo:7', userId: '7', username: 'alice', fetcher })
    });
    const readEarlier = gateway.loadEarlierMessages.bind(gateway);
    const loadEarlier = jest.spyOn(gateway, 'loadEarlierMessages');
    runtime = {
      ...routeRuntime(gateway),
      activeSources: ['linuxdo'],
      identityKeys: { linuxdo: 'linuxdo:7' },
      identitySignature: 'linuxdo:7'
    };
    const navigation = createNavigationContainerRef<FocusTestStackParamList>();
    const tree = () => linuxDoDetailTree(runtime, item, navigation);
    const view = await renderWithQuery(tree());
    await waitFor(() => expect(view.getByText('历史消息 65')).toBeTruthy());
    return {
      view,
      navigation,
      requests,
      loadEarlier,
      deferHistoryResponse() {
        const received = Promise.withResolvers<void>();
        const delivery = Promise.withResolvers<void>();
        loadEarlier.mockImplementationOnce(async (...args) => {
          try {
            return await readEarlier(...args);
          } finally {
            received.resolve();
            await delivery.promise;
          }
        });
        return { received: received.promise, release: delivery.resolve };
      },
      async refresh() {
        await actAndWait(() =>
          appQueryClient.refetchQueries({
            queryKey: forumQueryKeys.notificationDetail({
              source: 'linuxdo',
              identityKey: 'linuxdo:7',
              notificationId: item.id,
              sessionEpoch: 0
            }),
            exact: true
          })
        );
      },
      updateRuntime(changes: Partial<NotificationRouteRuntimeValue>) {
        runtime = { ...runtime, ...changes };
        return view.rerender(tree());
      },
      holdRead(value: Promise<void>) {
        pendingRead = value;
      },
      failRead(value: boolean) {
        failRead = value;
      },
      setSize(value: number) {
        size = value;
      },
      removeAnchor(value: string) {
        missingIds.add(value);
      },
      markDeleted(value: string) {
        deletedIds.add(value);
      },
      malformedCursor(value: typeof malformedCursor) {
        malformedCursor = value;
      }
    };
  }

  it('keeps loaded conversation HTML idle through separately committed draft edits', async () => {
    mockHistoricalHtmlRender.mockClear();
    const owner = await renderLinuxDoHistory();
    try {
      await fireEvent.press(owner.view.getByLabelText('加载更早消息'));
      await waitFor(() => expect(owner.view.getByText('历史消息 6')).toBeTruthy());
      await fireEvent.press(owner.view.getByLabelText('加载更早消息'));
      await waitFor(() => expect(owner.view.getByText('历史消息 1')).toBeTruthy());
      expect(new Set(mockHistoricalHtmlRender.mock.calls.map(([html]) => html)).size).toBe(65);
      await fireEvent.press(owner.view.getByLabelText('回复私信'));
      await readyEditor(owner.view);
      const requestCount = owner.requests.length;
      mockHistoricalHtmlRender.mockClear();

      for (let index = 1; index <= 3; index += 1) {
        await bridge(owner.view, 'SNAPSHOT', { snapshot: nonEmptyRichSnapshot(index, `本机草稿 ${index}`) });
      }

      expect(mockDetailNavigationProps.replyContent).toBe('本机草稿 3');
      expect(owner.requests).toHaveLength(requestCount);
      expect(owner.requests.every(({ method }) => method === 'GET')).toBe(true);
      expect(mockHistoricalHtmlRender).not.toHaveBeenCalled();

      owner.setSize(66);
      await owner.refresh();
      await waitFor(() => expect(owner.view.getByText('历史消息 66')).toBeTruthy());
      expect(mockHistoricalHtmlRender.mock.calls.some(([html]) => html.includes('历史消息 66'))).toBe(true);
      expect(mockDetailNavigationProps.replyContent).toBe('本机草稿 3');
      expect(owner.requests.every(({ method }) => method === 'GET')).toBe(true);
    } finally {
      await owner.view.unmount();
      appQueryClient.clear();
      mockHistoricalHtmlRender.mockClear();
    }
  });

  it('loads private history only on demand and retains its messages across latest-window refreshes', async () => {
    const owner = await renderLinuxDoHistory();
    expect(owner.requests).toHaveLength(2);
    expect(owner.view.queryByText('历史消息 6')).toBeNull();
    const read = Promise.withResolvers<void>();
    owner.holdRead(read.promise);
    await fireEvent.press(owner.view.getByLabelText('加载更早消息'));
    await fireEvent.press(owner.view.getByLabelText('加载更早消息'));
    await waitFor(() => expect(owner.loadEarlier).toHaveBeenCalledTimes(1));
    await act(async () => read.resolve());
    await waitFor(() => expect(owner.view.getByText('历史消息 6')).toBeTruthy());
    expect(owner.requests).toHaveLength(4);
    owner.failRead(true);
    await owner.refresh();
    expect(owner.view.getByText('历史消息 6')).toBeTruthy();
    owner.failRead(false);
    owner.setSize(67);
    await owner.refresh();
    expect(owner.view.getByText('历史消息 67')).toBeTruthy();
    expect(owner.view.getAllByText('历史消息 36')).toHaveLength(1);
    expect(owner.view.getByText('历史消息 6')).toBeTruthy();
    expect(owner.loadEarlier).toHaveBeenCalledTimes(1);
    await fireEvent.press(owner.view.getByLabelText('加载更早消息'));
    await waitFor(() => expect(owner.view.getByText('历史消息 1')).toBeTruthy());
    expect(owner.loadEarlier.mock.calls.map((call) => call[1])).toEqual(['1035', '1005']);
    expect(owner.view.getByText('已到最早消息')).toBeTruthy();
  });

  it('does not reuse a private-history cursor before the new messages commit', async () => {
    const owner = await renderLinuxDoHistory();
    const button = owner.view.getByLabelText('加载更早消息');
    await act(async () => {
      await fireEvent.press(button);
      await owner.loadEarlier.mock.results[0].value;
      await fireEvent.press(button);
    });
    expect(owner.loadEarlier.mock.calls.map((call) => call[1])).toEqual(['1035']);
    await waitFor(() => expect(owner.view.getByText('历史消息 6')).toBeTruthy());
    await fireEvent.press(owner.view.getByLabelText('加载更早消息'));
    await waitFor(() => expect(owner.view.getByText('历史消息 1')).toBeTruthy());
    expect(owner.loadEarlier.mock.calls.map((call) => call[1])).toEqual(['1035', '1005']);
  });

  it('retries a failed private-history cursor and can rebuild a deleted anchor without discarding readable messages on failure', async () => {
    const owner = await renderLinuxDoHistory();
    owner.failRead(true);
    await fireEvent.press(owner.view.getByLabelText('加载更早消息'));
    await waitFor(() => expect(owner.view.getByText(/更早消息读取失败/)).toBeTruthy());
    expect(owner.view.getByText('历史消息 65')).toBeTruthy();
    owner.failRead(false);
    owner.removeAnchor('1035');
    await fireEvent.press(owner.view.getByLabelText('加载更早消息'));
    await waitFor(() => expect(owner.loadEarlier).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(owner.view.getByLabelText('重新读取会话').props.accessibilityState.disabled).toBe(false)
    );
    expect(owner.loadEarlier.mock.calls.map((call) => call[1])).toEqual(['1035', '1035']);
    await fireEvent.press(owner.view.getByLabelText('重新读取会话'));
    await waitFor(() => expect(owner.view.getByText('历史消息 35')).toBeTruthy());
    await fireEvent.press(owner.view.getByLabelText('加载更早消息'));
    await waitFor(() => expect(owner.view.getByText('历史消息 5')).toBeTruthy());
    expect(owner.loadEarlier.mock.calls.at(-1)?.[1]).toBe('1034');
  });

  it('replaces the refreshed private-message tail while retaining earlier history and chronological order', async () => {
    const owner = await renderLinuxDoHistory();
    await fireEvent.press(owner.view.getByLabelText('加载更早消息'));
    await waitFor(() => expect(owner.view.getByText('历史消息 6')).toBeTruthy());
    owner.removeAnchor('1049');
    await owner.refresh();
    expect(owner.view.queryByText('历史消息 50')).toBeNull();
    expect(owner.view.getAllByText(/^历史消息 \d+$/).map((message) => message.props.children)).toEqual(
      Array.from({ length: 60 }, (_, index) => index + 6)
        .filter((number) => number !== 50)
        .map((number) => `历史消息 ${number}`)
    );
    await fireEvent.press(owner.view.getByLabelText('加载更早消息'));
    await waitFor(() => expect(owner.view.getByText('历史消息 1')).toBeTruthy());
    expect(owner.loadEarlier.mock.calls.at(-1)?.[1]).toBe('1005');
  });

  it.each([false, true])(
    'drops deleted posts at the same private window boundary (earlier page loaded: %s, NOTIFY-02)',
    async (earlier) => {
      const owner = await renderLinuxDoHistory();
      if (earlier) {
        await fireEvent.press(owner.view.getByLabelText('加载更早消息'));
        await owner.view.findByText('历史消息 6');
      }
      owner.markDeleted('1035');
      owner.markDeleted('1049');
      await owner.refresh();
      expect(owner.view.queryByText('历史消息 36')).toBeNull();
      expect(owner.view.queryByText('历史消息 50')).toBeNull();
      expect(owner.view.getAllByText(/^历史消息 \d+$/)).toHaveLength(earlier ? 58 : 28);
      owner.markDeleted('1036');
      await owner.refresh();
      expect(owner.view.queryByText('历史消息 37')).toBeNull();
      expect(owner.view.getByText('历史消息 38')).toBeTruthy();
      if (earlier) expect(owner.view.getByText('历史消息 35')).toBeTruthy();
      await fireEvent.press(owner.view.getByLabelText('加载更早消息'));
      await owner.view.findByText(earlier ? '历史消息 1' : '历史消息 6');
      expect(owner.loadEarlier.mock.calls.at(-1)?.[1]).toBe(earlier ? '1005' : '1035');
    }
  );

  it('drops a removed boundary when a new private post arrives in the same refresh (NOTIFY-02)', async () => {
    const owner = await renderLinuxDoHistory();
    owner.removeAnchor('1035');
    owner.setSize(66);
    await owner.refresh();
    await owner.view.findByText('历史消息 66');
    expect(owner.view.queryByText('历史消息 36')).toBeNull();
    await fireEvent.press(owner.view.getByLabelText('加载更早消息'));
    await owner.view.findByText('历史消息 6');
    expect(owner.view.getAllByText(/^历史消息 \d+$/).map((message) => message.props.children)).toEqual(
      Array.from({ length: 61 }, (_, index) => index + 6)
        .filter((number) => number !== 36)
        .map((number) => `历史消息 ${number}`)
    );
  });

  it('rebuilds an overlapping latest window when its new boundary cannot preserve the previous prefix safely', async () => {
    const owner = await renderLinuxDoHistory();
    owner.removeAnchor('1035');
    owner.removeAnchor('1049');
    owner.setSize(66);
    await owner.refresh();
    expect(owner.view.queryByText('历史消息 36')).toBeNull();
    expect(owner.view.queryByText('历史消息 50')).toBeNull();
    expect(owner.view.getAllByText(/^历史消息 \d+$/).map((message) => message.props.children)).toEqual(
      Array.from({ length: 32 }, (_, index) => index + 35)
        .filter((number) => number !== 36 && number !== 50)
        .map((number) => `历史消息 ${number}`)
    );
    expect(owner.view.getByText(/最新消息范围已变化/)).toBeTruthy();
    await fireEvent.press(owner.view.getByLabelText('加载更早消息'));
    await waitFor(() => expect(owner.view.getByText('历史消息 5')).toBeTruthy());
    expect(owner.loadEarlier.mock.calls.at(-1)?.[1]).toBe('1034');
  });

  it('restarts a disjoint private-message window so intervening messages remain reachable', async () => {
    const owner = await renderLinuxDoHistory();
    await fireEvent.press(owner.view.getByLabelText('加载更早消息'));
    await waitFor(() => expect(owner.view.getByText('历史消息 6')).toBeTruthy());
    owner.setSize(105);
    await owner.refresh();
    expect(owner.view.queryByText('历史消息 6')).toBeNull();
    expect(owner.view.getByText(/最新消息与已加载历史不连续/)).toBeTruthy();
    await fireEvent.press(owner.view.getByLabelText('加载更早消息'));
    await waitFor(() => expect(owner.view.getByText('历史消息 66')).toBeTruthy());
    expect(owner.loadEarlier.mock.calls.at(-1)?.[1]).toBe('1075');
  });

  it('discards an older response after a concurrent latest read rebuilds the conversation window', async () => {
    const owner = await renderLinuxDoHistory();
    const read = Promise.withResolvers<void>();
    const requestIndex = owner.requests.length;
    owner.holdRead(read.promise);
    await fireEvent.press(owner.view.getByLabelText('加载更早消息'));
    await waitFor(() => expect(owner.loadEarlier).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(owner.requests[requestIndex]?.signal).toBeDefined());
    const pending = owner.loadEarlier.mock.results[0].value;
    owner.setSize(105);
    await owner.refresh();
    expect(owner.loadEarlier.mock.calls[0][3]?.aborted).toBe(true);
    expect(owner.requests[requestIndex].signal?.aborted).toBe(true);
    await act(async () => {
      read.resolve();
      await expect(pending).rejects.toThrow(/取消|abort/i);
    });
    expect(owner.view.queryByText('历史消息 6')).toBeNull();
    expect(owner.view.getByText('历史消息 105')).toBeTruthy();
    await fireEvent.press(owner.view.getByLabelText('加载更早消息'));
    await waitFor(() => expect(owner.view.getByText('历史消息 66')).toBeTruthy());
    expect(owner.loadEarlier.mock.calls.at(-1)?.[1]).toBe('1075');
  });

  it.each(
    (['blur', 'background', 'account', 'epoch', 'access'] as const).flatMap((change) =>
      (['pending HTTP', 'completed HTTP'] as const).map((timing) => ({ change, timing }))
    )
  )(
    'cancels private-history reads on $change with $timing and keeps late results from releasing a replacement request',
    async ({ change, timing }) => {
      const owner = await renderLinuxDoHistory();
      await fireEvent.press(owner.view.getByLabelText('加载更早消息'));
      await waitFor(() => expect(owner.view.getByText('历史消息 6')).toBeTruthy());
      const transport = Promise.withResolvers<void>();
      const previous = owner.deferHistoryResponse();
      const requestIndex = owner.requests.length;
      if (timing === 'pending HTTP') owner.holdRead(transport.promise);
      const replacement = Promise.withResolvers<void>();
      try {
        await fireEvent.press(owner.view.getByLabelText('加载更早消息'));
        await waitFor(() => expect(owner.loadEarlier).toHaveBeenCalledTimes(2));
        await waitFor(() => expect(owner.requests[requestIndex]?.signal).toBeDefined());
        if (timing === 'completed HTTP') await previous.received;
        const pending = owner.loadEarlier.mock.results[1].value;
        const deliverPrevious = async () => {
          transport.resolve();
          previous.release();
          if (timing === 'pending HTTP') await expect(pending).rejects.toThrow(/取消|abort/i);
          else {
            await expect(pending).resolves.toMatchObject({
              messages: expect.arrayContaining([expect.objectContaining({ id: '1000' })])
            });
          }
        };
        if (change === 'blur') await act(async () => owner.navigation.navigate('Other'));
        if (change === 'background') await act(async () => focusManager.setFocused(false));
        if (change === 'account')
          await owner.updateRuntime({ identityKeys: { linuxdo: 'linuxdo:8' }, identitySignature: 'linuxdo:8' });
        if (change === 'epoch')
          await owner.updateRuntime({ sessionEpochs: { ...initialForumSessionEpochs, linuxdo: 1 } });
        if (change === 'access') await owner.updateRuntime({ activeSources: [] });
        expect(owner.loadEarlier.mock.calls[1][3]?.aborted).toBe(true);
        if (timing === 'pending HTTP') expect(owner.requests[requestIndex]?.signal?.aborted).toBe(true);
        if (change === 'blur' || change === 'access') owner.setSize(66);
        if (change === 'blur') await act(async () => owner.navigation.goBack());
        if (change === 'background') await act(async () => focusManager.setFocused(true));
        if (change === 'access') await owner.updateRuntime({ activeSources: ['linuxdo'] });
        expect(owner.view.queryByText('历史消息 1')).toBeNull();
        if (change === 'blur' || change === 'background' || change === 'access') {
          await waitFor(() => expect(owner.view.getByText('历史消息 6')).toBeTruthy());
          if (change === 'blur' || change === 'access') {
            await waitFor(() => expect(owner.view.getByText('历史消息 66')).toBeTruthy());
          }
          owner.holdRead(replacement.promise);
          await fireEvent.press(owner.view.getByLabelText('加载更早消息'));
          await waitFor(() => expect(owner.loadEarlier).toHaveBeenCalledTimes(3));
          await act(deliverPrevious);
          expect(owner.view.getByLabelText('加载更早消息')).toBeDisabled();
          expect(owner.loadEarlier.mock.calls[2][3]?.aborted).toBe(false);
          expect(owner.view.queryByText('历史消息 1')).toBeNull();
          await fireEvent.press(owner.view.getByLabelText('加载更早消息'));
          expect(owner.loadEarlier).toHaveBeenCalledTimes(3);
          await act(async () => replacement.resolve());
          await waitFor(() => expect(owner.view.getByText('历史消息 1')).toBeTruthy());
          expect(owner.loadEarlier.mock.calls.at(-1)?.[1]).toBe('1005');
        } else {
          await act(deliverPrevious);
          expect(owner.view.queryByText('历史消息 1')).toBeNull();
        }
      } finally {
        transport.resolve();
        previous.release();
        replacement.resolve();
        await owner.view.unmount();
        focusManager.setFocused(true);
      }
    }
  );

  it.each(['repeat', 'empty-advance'] as const)(
    'does not auto-fetch a private-history page with a %s cursor response',
    async (kind) => {
      const owner = await renderLinuxDoHistory();
      owner.malformedCursor(kind);
      await fireEvent.press(owner.view.getByLabelText('加载更早消息'));
      if (kind === 'repeat') {
        await waitFor(() => expect(owner.view.getByText(/历史游标重复/)).toBeTruthy());
        expect(owner.view.queryByLabelText('加载更早消息')).toBeNull();
      } else {
        await waitFor(() =>
          expect(owner.view.getByLabelText('加载更早消息').props.accessibilityState.disabled).toBe(false)
        );
        owner.malformedCursor(undefined);
        await fireEvent.press(owner.view.getByLabelText('加载更早消息'));
        await waitFor(() => expect(owner.view.getByText('历史消息 1')).toBeTruthy());
        expect(owner.loadEarlier.mock.calls.at(-1)?.[1]).toBe('1005');
      }
      expect(owner.loadEarlier).toHaveBeenCalledTimes(kind === 'repeat' ? 1 : 2);
    }
  );
});
