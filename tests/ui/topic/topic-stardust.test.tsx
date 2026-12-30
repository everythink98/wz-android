import {
  mockRunNodeSeekAction,
  runNodeSeekActionActual,
  nodeSeekLoggedInViewModels,
  changeReplyDraft,
  submitReplyDraft,
  mockAlertPress,
  mockAlertCancel,
  epochsWith,
  preparedFetcher,
  fetchPathnames,
  detailFor,
  renderReplyActions,
  renderActions,
  type RenderActionsOptions,
  type ActionsHook,
  rerenderActive,
  setupTopicActions
} from './topicActionsFixture';
import { jsonTextResponse } from '../../helpers/jsonResponse';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { AppDialog } from '@/ui/controls/appDialog';
import { AppDialogHost } from '@/ui/controls/AppDialogHost';
import { NodeSeekStardustCard } from '@/features/topic/components/NodeSeekStardustCard';
import { fireEvent, render } from '../render';
import { act, waitFor } from '@testing-library/react-native';
import { waitForState, actResolveAndWait } from '../../helpers/actAndWait';
import { initialForumSessionEpochs } from '@/platform/query/sessionEpochs';
import { type NodeSeekStardustReceive } from '@/domain/forum/structuredComposer';
import { prepareRequestToSend, RequestCanceledError } from '@/platform/network/request';
import { checkedSiteSession, createAccountSessionViewModel } from '@/domain/session/siteSessionState';

function stardustReceive(refId: number, description: string): NodeSeekStardustReceive {
  return { receiverMemberId: '42', amount: 3, refId, description, oneTime: false };
}

function stardustStatusResponse(records: Record<string, unknown>[] = []) {
  return jsonTextResponse({ success: true, records, exist_more: false });
}

function stardustPrepareOk(receiverName = '真实收款人') {
  return { success: true, allowedOrigin: true, receiver_name: receiverName };
}

function stardustTransport(
  list: (params: URLSearchParams) => Response | Promise<Response>,
  respond: () => Response | Promise<Response> = () => Response.json({ success: true })
) {
  const send = jest.fn(respond);
  const fetcher = preparedFetcher((input) => {
    const url = new URL(String(input));
    if (url.pathname === '/api/stardust/payment-prepare') return Response.json(stardustPrepareOk());
    if (url.pathname === '/api/stardust/send') return send();
    if (url.pathname === '/api/stardust/list') return list(url.searchParams);
    throw new Error(`Unexpected path ${url.pathname}`);
  });
  return { fetcher, send };
}

function offlineStardustList(): never {
  throw new Error('status offline');
}

function lostStardustReceipt(): never {
  throw new Error('response lost');
}

function renderStardustActions(fetcher: typeof fetch, options: RenderActionsOptions = {}) {
  return renderActions({ fetcher, siteSessionViewModels: nodeSeekLoggedInViewModels(), ...options });
}

function oneTimeCard(hook: ActionsHook, refId: number) {
  return (
    <NodeSeekStardustCard
      actions={hook.result.current.actions}
      receive={{ ...stardustReceive(refId, ''), oneTime: true }}
    />
  );
}

async function runPayStardust(hook: ActionsHook, receive: NodeSeekStardustReceive) {
  const result = await act(async () => await hook.result.current.actions.payNodeSeekStardust(receive));
  return result;
}

describe('topic stardust', () => {
  setupTopicActions('nodeseek');
  beforeEach(() => {
    mockRunNodeSeekAction.mockImplementation(runNodeSeekActionActual);
  });

  it('shows only public Stardust records while the previous NodeSeek profile awaits handoff', async () => {
    const sessions = nodeSeekLoggedInViewModels();
    const session = checkedSiteSession('nodeseek', {
      currentUser: sessions.nodeseek.currentUser!,
      hasVerification: true,
      cookieSummary: []
    });
    const nodeseek = createAccountSessionViewModel({ ...session, identityTrust: 'confirmed', handoffPending: true });
    const fetcher = preparedFetcher(() => stardustStatusResponse());
    const hook = await renderStardustActions(fetcher, { siteSessionViewModels: { ...sessions, nodeseek } });
    await act(async () => {
      await hook.result.current.actions.loadNodeSeekStardustStatus(stardustReceive(9221, ''));
    });
    expect(fetcher.mock.calls.map(([url]) => new URL(String(url)).searchParams.has('peer_id'))).toEqual([false]);
    expect(hook.result.current.actions.stardustPayer).toBeUndefined();
    expect(hook.result.current.actions.decisionFor({ action: 'pay' }).allowed).toBe(false);
  });

  it('does not let an old status command resume on a return to the same topic and payer', async () => {
    const fetcher = jest.fn(async () => stardustStatusResponse());
    const hook = await renderStardustActions(fetcher);
    const previousRead = hook.result.current.actions.loadNodeSeekStardustStatus;
    const receive = stardustReceive(9220, '');
    await rerenderActive(hook, false);
    await rerenderActive(hook, true);
    await expect(previousRead(receive)).rejects.toBeInstanceOf(RequestCanceledError);
    expect(fetcher).not.toHaveBeenCalled();
    await expect(hook.result.current.actions.loadNodeSeekStardustStatus(receive)).resolves.toMatchObject({
      paymentCount: 0
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('prepares Stardust but sends nothing when the confirmation is canceled', async () => {
    const { fetcher } = stardustTransport(offlineStardustList);
    const alert = mockAlertCancel();
    const hook = await renderStardustActions(fetcher);
    const result = await runPayStardust(hook, stardustReceive(100, 'test'));

    expect(result).toBe('canceled');
    expect(fetchPathnames(fetcher)).toEqual(['/api/stardust/payment-prepare']);
    expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body))).toEqual({
      receiver_id: 42,
      origin: 'https://www.nodeseek.com'
    });
    expect(alert.mock.calls[0]?.[1]).toContain('真实收款人');
  });

  it('allows another preparation after the receiver lookup loses its response (WRITE-06)', async () => {
    const { fetcher, send } = stardustTransport(offlineStardustList);
    fetcher.mockImplementationOnce(async (_input, init) => {
      prepareRequestToSend(init);
      throw new Error('receiver lookup interrupted');
    });
    const confirm = mockAlertPress('确认付款');
    const hook = await renderStardustActions(fetcher);
    const receive = stardustReceive(9251, 'test');
    expect(await runPayStardust(hook, receive)).toBe('failed');
    expect(confirm).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(await runPayStardust(hook, receive)).toBe('submitted');
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(fetchPathnames(fetcher)).toEqual([
      '/api/stardust/payment-prepare',
      '/api/stardust/payment-prepare',
      '/api/stardust/send'
    ]);
  });

  it.each([
    [
      'unauthorized origin',
      { success: true, allowedOrigin: false, receiver_name: '真实收款人' },
      '调用支付的网站未被授权'
    ],
    ['missing receiver', { success: true, allowedOrigin: true, receiver_name: '' }, '获取支付基础信息失败'],
    ['malformed receiver', { success: true, allowedOrigin: true, receiver_name: 42 }, '获取支付基础信息失败']
  ])('rejects %s before Stardust confirmation or send', async (_case, prepareResult, message) => {
    const fetcher = preparedFetcher(() => Response.json(prepareResult));
    const notify = jest.fn();
    const alert = mockAlertCancel();
    const hook = await renderStardustActions(fetcher, { notify });
    const result = await runPayStardust(hook, stardustReceive(100, 'test'));

    expect(result).toBe('failed');
    expect(fetchPathnames(fetcher)).toEqual(['/api/stardust/payment-prepare']);
    expect(alert).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(message);
  });

  it.each(['active', 'code', 'own'] as const)('checks a Stardust card in a submitted %s reply', async (kind) => {
    const member = kind === 'own' ? '7' : '42';
    const card = `nsapp://stardust-receive?member_id=${member}&ref_id=123&description=example&diff=1&onetime=false`;
    const notify = jest.fn();
    const fetcher = preparedFetcher(() => Response.json({ success: true }));
    const hook = await renderReplyActions({
      topicDetail: detailFor('nodeseek'),
      fetcher,
      siteSessionViewModels: nodeSeekLoggedInViewModels(),
      notify
    });
    const snapshot = await changeReplyDraft(hook, kind === 'code' ? ['```text', card, '```'].join('\n') : card);
    await submitReplyDraft(hook, snapshot);
    expect(fetchPathnames(fetcher)).toEqual(kind === 'active' ? [] : ['/api/content/new-comment']);
    if (kind === 'active') expect(notify).toHaveBeenCalledWith(expect.stringContaining('其他账号'));
  });

  it.each([
    { ref: 9210, failure: 'HTTP 408', respond: () => new Response('', { status: 408 }) },
    { ref: 9211, failure: 'HTTP 409', respond: () => new Response('', { status: 409 }) },
    { ref: 9212, failure: 'HTTP 503', respond: () => new Response('', { status: 503 }) },
    {
      ref: 9213,
      failure: 'a lost response',
      respond: () => {
        throw new Error('response lost');
      }
    },
    { ref: 9214, failure: 'a success status without a receipt', respond: () => Response.json({}) }
  ])('never sends Stardust twice after $failure', async ({ ref, respond }) => {
    const send = jest.fn();
    const fetcher = jest.fn<typeof fetch>(async (input, init) => {
      expect(prepareRequestToSend(init)?.method).toBe('POST');
      if (String(input).endsWith('/api/stardust/payment-prepare'))
        return Response.json(stardustPrepareOk('测试收款人'));
      expect(String(input)).toMatch(/\/api\/stardust\/send$/);
      send();
      return respond();
    });
    mockAlertPress('确认付款');
    const notify = jest.fn();
    const hook = await renderStardustActions(fetcher, { notify });
    const pay = () => hook.result.current.actions.payNodeSeekStardust(stardustReceive(ref, ''));
    await act(async () => expect(await pay()).toBe('unknown'));
    await act(async () => expect(await pay()).toBe('canceled'));
    expect(send).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('付款结果未知'));
  });

  it.each([
    { ref: 821, status: 200, receipt: { success: true }, label: '已关闭' },
    { ref: 830, status: 200, receipt: { success: true, errors: ['operation failed'] }, label: '结果待确认' },
    { ref: 9111, status: 401, receipt: { success: true, errors: ['operation failed'] }, label: '结果待确认' },
    { ref: 9112, status: 403, receipt: { success: true, errors: ['operation failed'] }, label: '结果待确认' },
    { ref: 9113, status: 422, receipt: { success: true, errors: ['operation failed'] }, label: '结果待确认' },
    { ref: 9114, status: 401, receipt: { success: true }, label: '结果待确认' },
    { ref: 9115, status: 401, receipt: { success: false, message: '请先登录' }, label: '支付 3 Stardust' },
    { ref: 831, status: 503, receipt: { error: 'upstream timeout' }, label: '结果待确认' },
    { ref: 832, status: 499, receipt: { error: 'upstream timeout' }, label: '结果待确认' },
    { ref: 833, status: 200, receipt: { success: false, message: '付款被拒绝' }, label: '支付 3 Stardust' }
  ])(
    'keeps the one-time payment outcome after offline recycling and remount ($status, $ref)',
    async ({ ref, status, receipt, label }) => {
      const onSessionExpired = jest.fn();
      const { fetcher, send } = stardustTransport(offlineStardustList, () => Response.json(receipt, { status }));
      mockAlertPress('确认付款');
      const hook = await renderStardustActions(fetcher, { onSessionExpired });
      const card = (refId: number) => oneTimeCard(hook, refId);
      const view = await render(card(ref));
      await fireEvent.press(view.getByLabelText('支付 3 Stardust'));
      await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(view.queryByLabelText('确认中')).toBeNull());
      expect(onSessionExpired).toHaveBeenCalledTimes(status === 401 ? 1 : 0);
      if (status === 401) expect(onSessionExpired).toHaveBeenCalledWith('nodeseek', initialForumSessionEpochs.nodeseek);
      await view.rerender(card(822));
      expect(view.getByLabelText('支付 3 Stardust')).toBeEnabled();
      await view.rerender(card(ref));
      await view.unmount();
      const reopened = await render(card(ref));
      const pay = reopened.queryByLabelText('支付 3 Stardust');
      if (pay) await fireEvent.press(pay);
      if (label === '支付 3 Stardust') {
        expect(send).toHaveBeenCalledTimes(2);
        expect(reopened.getByLabelText(label)).toBeEnabled();
      } else {
        expect(send).toHaveBeenCalledTimes(1);
        expect(reopened.getByLabelText(label)).toBeDisabled();
      }
    }
  );

  it.each([
    { ref: 823, mixed: false, wrongPayer: true },
    { ref: 9101, mixed: false, wrongPayer: false },
    { ref: 9102, mixed: true, wrongPayer: true },
    { ref: 9103, mixed: true, wrongPayer: false }
  ])(
    'keeps a one-time payment closed on valid overall records (mixed=$mixed, wrong payer=$wrongPayer)',
    async ({ ref, mixed, wrongPayer }) => {
      let offline = false;
      const { fetcher, send } = stardustTransport((params) => {
        if (offline) offlineStardustList();
        const valid = { id: 37, member_id: 42, ref_id: ref, peer_id: 8, diff: 3 };
        if (params.has('peer_id')) return stardustStatusResponse(wrongPayer ? [valid] : []);
        return stardustStatusResponse(mixed ? [valid, {}] : [valid]);
      });
      mockAlertPress('确认付款');
      const hook = await renderStardustActions(fetcher);
      const card = (refId: number) => oneTimeCard(hook, refId);
      const view = await render(card(ref));
      await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
      const pay = view.queryByLabelText('支付 3 Stardust');
      if (pay) await fireEvent.press(pay);
      expect(send).not.toHaveBeenCalled();
      expect(view.getByLabelText('已关闭')).toBeDisabled();
      expect(
        view.getByText(
          mixed ? '部分记录 · 1 人已付 · 1 笔付款 · 合计 3 Stardust' : '1 人已付 · 1 笔付款 · 累计 3 Stardust'
        )
      ).toBeTruthy();
      expect(view.queryByText('当前账号已付款')).toBeNull();
      offline = true;
      await view.rerender(card(825));
      expect(view.getByLabelText('支付 3 Stardust')).toBeEnabled();
      await view.rerender(card(ref));
      expect(view.getByLabelText('已关闭')).toBeDisabled();
      await view.unmount();
      const reopened = await render(card(ref));
      const retry = reopened.queryByLabelText('支付 3 Stardust');
      if (retry) await fireEvent.press(retry);
      expect(send).not.toHaveBeenCalled();
      expect(reopened.getByLabelText('已关闭')).toBeDisabled();
    }
  );

  it.each([
    { ref: 9131, marks: [false, true] },
    { ref: 9132, marks: [true, false] },
    { ref: 9133, marks: [false, false] },
    { ref: 9134, marks: [false] }
  ])('combines one-time markers with verified records in either mount order ($ref)', async ({ ref, marks }) => {
    const fetcher = preparedFetcher((input) =>
      stardustStatusResponse(
        new URL(String(input)).searchParams.has('peer_id') ? [] : [{ id: 42, peer_id: 8, diff: 3 }]
      )
    );
    const hook = await renderStardustActions(fetcher);
    const cards = (flags: boolean[]) => (
      <>
        {flags.map((oneTime, index) => (
          <NodeSeekStardustCard
            key={index}
            actions={hook.result.current.actions}
            receive={{ ...stardustReceive(ref, ''), oneTime }}
          />
        ))}
      </>
    );
    const view = await render(cards(marks));
    expect(view.getAllByText('1 人已付 · 1 笔付款 · 累计 3 Stardust')).toHaveLength(marks.length);
    if (!marks.includes(true)) {
      expect(view.getAllByLabelText('支付 3 Stardust')).toHaveLength(marks.length);
      if (marks.length > 1) return;
      await view.rerender(cards([true]));
    }
    expect(view.queryAllByLabelText('已关闭')).toHaveLength(marks.length);
    expect(view.queryByLabelText('支付 3 Stardust')).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each([
    { ref: 826, first: 'overall', mixed: false },
    { ref: 834, first: 'peer', mixed: false },
    { ref: 9104, first: 'overall', mixed: true },
    { ref: 9105, first: 'peer', mixed: true },
    { ref: 9135, first: 'overall', mixed: true, repeatableFirst: true },
    { ref: 9136, first: 'peer', mixed: false, repeatableFirst: true }
  ])(
    'blocks confirmation as soon as the $first record arrives while the other query is pending ($ref, mixed=$mixed)',
    async ({ ref, first, mixed, repeatableFirst }) => {
      const early = Promise.withResolvers<Response>();
      const late = Promise.withResolvers<Response>();
      const { fetcher, send } = stardustTransport((params) => {
        return params.has('peer_id') === (first === 'peer') ? early.promise : late.promise;
      });
      const hook = await renderStardustActions(fetcher);
      const view = await render(
        <>
          {repeatableFirst ? (
            <NodeSeekStardustCard actions={hook.result.current.actions} receive={stardustReceive(ref, '')} />
          ) : null}
          {oneTimeCard(hook, ref)}
          <AppDialogHost />
        </>
      );
      await fireEvent.press(view.getAllByLabelText('支付 3 Stardust')[0]!);
      const confirm = await view.findByText('确认付款');
      try {
        const valid = { id: 52, peer_id: first === 'peer' ? 7 : 8, diff: 3 };
        await actResolveAndWait(early, () => early.promise, stardustStatusResponse(mixed ? [{}, valid] : [valid]));
        await fireEvent.press(confirm);
        expect(send).not.toHaveBeenCalled();
        await waitFor(() => expect(view.queryAllByLabelText('已关闭')).toHaveLength(repeatableFirst ? 2 : 1));
      } finally {
        await actResolveAndWait(late, () => late.promise, stardustStatusResponse());
      }
    }
  );

  it.each([
    { ref: 9106, list: 'peer', conflict: { member_id: 99 } },
    { ref: 9107, list: 'peer', conflict: { ref_id: 999 } },
    { ref: 9108, list: 'overall', conflict: { member_id: 99 } },
    { ref: 9109, list: 'overall', conflict: { ref_id: 999 } }
  ])('ignores another transfer in the $list response even after remount ($ref)', async ({ ref, list, conflict }) => {
    let fresh = false;
    const fetcher = preparedFetcher((input) => {
      const peer = new URL(String(input)).searchParams.has('peer_id');
      if (fresh || peer !== (list === 'peer')) return stardustStatusResponse();
      return stardustStatusResponse([{ id: 52, member_id: 42, ref_id: ref, peer_id: 7, diff: 3, ...conflict }]);
    });
    const hook = await renderStardustActions(fetcher);
    const card = oneTimeCard(hook, ref);
    const view = await render(card);
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    expect(view.queryByLabelText('已关闭')).toBeNull();
    expect(view.queryByText('当前账号已付款')).toBeNull();
    expect(view.getByLabelText('支付 3 Stardust')).toBeEnabled();
    await view.unmount();
    fresh = true;
    const reopened = await render(card);
    expect(await reopened.findByText('0 人已付 · 0 笔付款 · 累计 0 Stardust')).toBeTruthy();
    expect(reopened.getByLabelText('支付 3 Stardust')).toBeEnabled();
  });

  it.each(['stale visit', 'mismatched payer'] as const)(
    'discards closure evidence from a %s before updating the transfer',
    async (reason) => {
      let focused = true;
      const peer = Promise.withResolvers<Response>();
      const fetcher = preparedFetcher((input) =>
        new URL(String(input)).searchParams.has('peer_id') ? peer.promise : stardustStatusResponse()
      );
      const hook = await renderStardustActions(fetcher, { isRouteFocused: () => focused });
      const card = oneTimeCard(hook, reason === 'stale visit' ? 835 : 836);
      const view = await render(card);
      await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
      focused = reason !== 'stale visit';
      await actResolveAndWait(
        peer,
        () => peer.promise,
        stardustStatusResponse([{ id: 52, peer_id: reason === 'stale visit' ? 7 : 8, diff: 3 }])
      );
      focused = true;
      expect(view.getByLabelText('支付 3 Stardust')).toBeEnabled();
    }
  );

  it('keeps another card’s closure evidence through an in-flight lost payment and an empty manual review', async () => {
    const sent = Promise.withResolvers<Response>();
    let records: 'offline' | 'closed' | 'empty' = 'offline';
    const { fetcher, send } = stardustTransport(
      () => {
        if (records === 'offline') offlineStardustList();
        return stardustStatusResponse(records === 'closed' ? [{ id: 53, peer_id: 8, diff: 3 }] : []);
      },
      () => sent.promise
    );
    mockAlertPress('确认付款');
    const hook = await renderStardustActions(fetcher);
    const card = oneTimeCard(hook, 827);
    const cards = (second: boolean) => (
      <>
        {card}
        {second ? card : null}
      </>
    );
    const first = await render(cards(false));
    await fireEvent.press(first.getByLabelText('支付 3 Stardust'));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    records = 'closed';
    await first.rerender(cards(true));
    expect(await first.findAllByText('1 人已付 · 1 笔付款 · 累计 3 Stardust')).toHaveLength(2);
    await first.rerender(cards(false));
    records = 'offline';
    await act(async () => sent.reject(new Error('response lost')));
    await waitFor(() => expect(first.getByLabelText('结果待确认')).toBeDisabled());
    records = 'empty';
    await fireEvent.press(first.getByLabelText('付款记录'));
    await fireEvent.press(await first.findByLabelText('已核对付款记录'));
    expect(first.getByLabelText('已关闭')).toBeDisabled();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each([
    { ref: 829, unknown: false, mixed: false },
    { ref: 828, unknown: true, mixed: false },
    { ref: 9110, unknown: true, mixed: true }
  ])(
    'retains closure first seen in the records sheet without skipping a pending review (unknown=$unknown, mixed=$mixed)',
    async ({ ref, unknown, mixed }) => {
      let online = false;
      let incomplete = mixed;
      const { fetcher, send } = stardustTransport(() => {
        if (!online) offlineStardustList();
        const valid = { id: 54, peer_id: 8, diff: 3 };
        return stardustStatusResponse(incomplete ? [valid, {}] : [valid]);
      }, lostStardustReceipt);
      mockAlertPress('确认付款');
      const hook = await renderStardustActions(fetcher);
      const card = oneTimeCard(hook, ref);
      const view = await render(card);
      if (unknown) {
        await fireEvent.press(view.getByLabelText('支付 3 Stardust'));
        await waitFor(() => expect(view.getByLabelText('结果待确认')).toBeDisabled());
      }
      online = true;
      await fireEvent.press(view.getByLabelText('付款记录'));
      expect(await view.findByText('付款人 #8')).toBeTruthy();
      if (unknown) {
        expect(view.getByLabelText('结果待确认')).toBeDisabled();
        if (mixed) {
          expect(view.queryByLabelText('已核对付款记录')).toBeNull();
          expect(view.getByText('该收款已关闭')).toBeTruthy();
          incomplete = false;
          await fireEvent(view.getByTestId('stardust-payment-records'), 'refresh');
        }
        await fireEvent.press(view.getByLabelText('已核对付款记录'));
      } else {
        expect(view.queryByLabelText('已核对付款记录')).toBeNull();
        await fireEvent.press(view.getByLabelText('关闭付款记录'));
      }
      expect(view.getByLabelText('已关闭')).toBeDisabled();
      await view.unmount();
      online = false;
      const reopened = await render(card);
      expect(reopened.getByLabelText('已关闭')).toBeDisabled();
      expect(send).toHaveBeenCalledTimes(unknown ? 1 : 0);
    }
  );

  it.each([
    { ref: 9116, card: 1, first: 'next page' },
    { ref: 9117, card: 1, first: 'new status' },
    { ref: 9118, card: 0, first: 'next page' },
    { ref: 9119, card: 0, first: 'new status' },
    { ref: 9124, card: 1, first: 'next page before failure' }
  ])(
    'keeps the post-payment first page when card $card paginates and $first arrives first',
    async ({ ref, card, first }) => {
      const pending = jest.fn();
      const overall = Promise.withResolvers<Response>();
      const personal = Promise.withResolvers<Response>();
      const tail = Promise.withResolvers<Response>();
      const old = Array.from({ length: 10 }, (_, index) => ({ id: 111 - index, peer_id: 8, diff: 3 }));
      const mine = { id: 112, peer_id: 7, diff: 3 };
      const { fetcher, send } = stardustTransport((params) => {
        if (params.has('before_id')) return tail.promise;
        const peer = params.has('peer_id');
        if (!send.mock.calls.length)
          return peer
            ? stardustStatusResponse()
            : Response.json({ success: true, records: old, exist_more: true, cursor: 102 });
        pending();
        return peer ? personal.promise : overall.promise;
      });
      mockAlertPress('确认付款');
      const hook = await renderStardustActions(fetcher);
      const receive = stardustReceive(ref, '');
      const payment = <NodeSeekStardustCard actions={hook.result.current.actions} receive={receive} />;
      const view = await render(
        <>
          {payment}
          {payment}
        </>
      );
      expect(view.getAllByText('部分记录 · 1 人已付 · 10 笔付款 · 合计 30 Stardust')).toHaveLength(2);
      await fireEvent.press(view.getAllByLabelText('支付 3 Stardust')[0]!);
      await waitFor(() => expect(pending).toHaveBeenCalledTimes(2));
      await fireEvent.press(view.getAllByLabelText('付款记录')[card]!);
      await fireEvent.press(view.getByLabelText('加载更多'));
      const finishPage = () =>
        actResolveAndWait(tail, () => tail.promise, stardustStatusResponse([{ id: 101, peer_id: 9, diff: 3 }]));
      if (first === 'next page before failure') {
        await finishPage();
        await actResolveAndWait(overall, () => overall.promise, new Response('', { status: 503 }));
        await actResolveAndWait(personal, () => personal.promise, new Response('', { status: 503 }));
        await fireEvent.press(view.getByLabelText('关闭付款记录'));
        await fireEvent.press(view.getAllByLabelText('付款记录')[0]!);
        expect(view.getAllByText('2 人已付 · 11 笔付款 · 累计 33 Stardust')).toHaveLength(3);
        expect(view.queryByLabelText('加载更多')).toBeNull();
        expect(send).toHaveBeenCalledTimes(1);
        return;
      }
      if (first === 'next page') await finishPage();
      await actResolveAndWait(
        overall,
        () => overall.promise,
        Response.json({
          success: true,
          records: [mine, ...old.slice(0, 9)],
          exist_more: true,
          cursor: 103
        })
      );
      await actResolveAndWait(personal, () => personal.promise, stardustStatusResponse([mine]));
      if (first === 'new status') await finishPage();
      expect(view.getAllByText('当前账号已付款')).toHaveLength(2);
      expect(view.getByText('付款人 #7')).toBeTruthy();
      expect(view.queryByText('付款人 #9')).toBeNull();
      await fireEvent.press(view.getByLabelText('关闭付款记录'));
      await fireEvent.press(view.getAllByLabelText('付款记录')[1 - card]!);
      expect(view.getByText('付款人 #7')).toBeTruthy();
      expect(send).toHaveBeenCalledTimes(1);
    }
  );

  it.each(['recycled', 'removed'])('keeps reading for the other card after the sending card is %s', async (change) => {
    const afterPayment = jest.fn();
    const overall = Promise.withResolvers<Response>();
    const personal = Promise.withResolvers<Response>();
    const receive = stardustReceive(change === 'recycled' ? 9121 : 9122, '');
    const { fetcher, send } = stardustTransport((params) => {
      if (!send.mock.calls.length || params.get('ref_id') !== String(receive.refId)) return stardustStatusResponse();
      afterPayment();
      return params.has('peer_id') ? personal.promise : overall.promise;
    });
    mockAlertPress('确认付款');
    const hook = await renderStardustActions(fetcher);
    const cards = (sent: boolean) => (
      <>
        {sent && change === 'removed' ? null : (
          <NodeSeekStardustCard
            key="sender"
            actions={hook.result.current.actions}
            receive={sent ? stardustReceive(9123, '') : receive}
          />
        )}
        <NodeSeekStardustCard key="observer" actions={hook.result.current.actions} receive={receive} />
      </>
    );
    const view = await render(cards(false));
    expect(view.getAllByText('0 人已付 · 0 笔付款 · 累计 0 Stardust')).toHaveLength(2);
    await fireEvent.press(view.getAllByLabelText('支付 3 Stardust')[0]!);
    await waitFor(() => expect(afterPayment).toHaveBeenCalledTimes(2));
    await view.rerender(cards(true));
    const mine = { id: 112, peer_id: 7, diff: 3 };
    await actResolveAndWait(overall, () => overall.promise, stardustStatusResponse([mine]));
    await actResolveAndWait(personal, () => personal.promise, stardustStatusResponse([mine]));
    expect(view.getByText('当前账号已付款')).toBeTruthy();
    expect(view.queryAllByText('0 人已付 · 0 笔付款 · 累计 0 Stardust')).toHaveLength(change === 'removed' ? 0 : 1);
    await fireEvent.press(view.getAllByLabelText('付款记录').at(-1)!);
    expect(view.getByText('付款人 #7')).toBeTruthy();
    expect(afterPayment).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each(['pending', 'pending empty', 'empty', 'pending old', 'old', 'pending offline', 'different session'])(
    'uses the active topic for payment records after the sending topic leaves (%s)',
    async (visit) => {
      const sent = Promise.withResolvers<Response>();
      const ready = Promise.withResolvers<void>();
      let focused = true;
      const previous = visit === 'pending old' || visit === 'old' ? [{ id: 99, peer_id: 7, diff: 3 }] : [];
      const latest = [{ id: 115, peer_id: 7, diff: 3 }, ...previous];
      const { fetcher: firstFetcher, send } = stardustTransport(
        () => stardustStatusResponse(previous),
        () => sent.promise
      );
      let settled = false;
      const nextFetcher = preparedFetcher(async () => {
        const startedAfterPayment = settled;
        if (visit.startsWith('pending')) await ready.promise;
        if (visit === 'pending offline' && startedAfterPayment) throw new Error('offline');
        const fresh = startedAfterPayment || visit === 'pending' || visit === 'pending offline';
        return stardustStatusResponse(fresh ? latest : previous);
      });
      mockAlertPress('确认付款');
      const first = await renderStardustActions(firstFetcher, { isRouteFocused: () => focused });
      const receive = stardustReceive(9137, '');
      const view = await render(<NodeSeekStardustCard actions={first.result.current.actions} receive={receive} />);
      await fireEvent.press(view.getByLabelText('支付 3 Stardust'));
      await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
      focused = false;
      await view.unmount();
      const next = await renderStardustActions(nextFetcher, {
        topicDetail: detailFor('nodeseek', { id: '43' }),
        sessionEpochs:
          visit === 'different session'
            ? epochsWith({ nodeseek: initialForumSessionEpochs.nodeseek + 1 })
            : initialForumSessionEpochs
      });
      const observer = await render(<NodeSeekStardustCard actions={next.result.current.actions} receive={receive} />);
      await waitFor(() => expect(nextFetcher).toHaveBeenCalledTimes(2));
      settled = true;
      await actResolveAndWait(sent, () => sent.promise, Response.json({ success: true }));
      await act(async () => ready.resolve());
      if (visit === 'different session') {
        expect(nextFetcher).toHaveBeenCalledTimes(2);
        expect(observer.queryByText('当前账号已付款')).toBeNull();
      } else {
        expect(observer.getByText('当前账号已付款')).toBeTruthy();
        expect(
          observer.getByText(`1 人已付 · ${latest.length} 笔付款 · 累计 ${latest.length * 3} Stardust`)
        ).toBeTruthy();
        await fireEvent.press(observer.getByLabelText('付款记录'));
        expect(observer.getAllByText('付款人 #7')).toHaveLength(latest.length);
        expect(nextFetcher).toHaveBeenCalledTimes(4);
      }
      expect(send).toHaveBeenCalledTimes(1);
    }
  );

  it.each(['same topic', 'another topic', 'new login'])(
    'shares the payment with a newly mounted card only in the same session: %s',
    async (visit) => {
      let empty = true;
      const { fetcher, send } = stardustTransport(
        () => {
          return stardustStatusResponse(empty ? [] : [{ id: 115, peer_id: 7, diff: 3 }]);
        },
        () => {
          empty = false;
          return Response.json({ success: true });
        }
      );
      mockAlertPress('确认付款');
      const hook = await renderStardustActions(fetcher);
      const other =
        visit === 'same topic'
          ? hook
          : await renderStardustActions(fetcher, {
              topicDetail: detailFor('nodeseek', { id: '43' }),
              sessionEpochs:
                visit === 'new login'
                  ? epochsWith({ nodeseek: initialForumSessionEpochs.nodeseek + 1 })
                  : initialForumSessionEpochs
            });
      const receive = stardustReceive(9120, '');
      const card = <NodeSeekStardustCard actions={hook.result.current.actions} receive={receive} />;
      const cards = (second: boolean) => (
        <>
          {card}
          {second ? <NodeSeekStardustCard actions={other.result.current.actions} receive={receive} /> : null}
        </>
      );
      const view = await render(cards(false));
      await fireEvent.press(view.getByLabelText('支付 3 Stardust'));
      expect(await view.findByText('当前账号已付款')).toBeTruthy();
      empty = true;
      await view.rerender(cards(true));
      const shared = visit !== 'new login';
      expect(view.getAllByText('1 人已付 · 1 笔付款 · 累计 3 Stardust')).toHaveLength(shared ? 2 : 1);
      expect(view.getAllByText('当前账号已付款')).toHaveLength(shared ? 2 : 1);
      expect(fetchPathnames(fetcher).filter((path) => path === '/api/stardust/list')).toHaveLength(shared ? 4 : 6);
      await fireEvent.press(view.getAllByLabelText('付款记录')[1]!);
      expect(view.getByText(shared ? '付款人 #7' : '暂无付款记录')).toBeTruthy();
      await view.unmount();
      const reopened = await render(card);
      expect(await reopened.findByText('0 人已付 · 0 笔付款 · 累计 0 Stardust')).toBeTruthy();
      expect(reopened.queryByText('当前账号已付款')).toBeNull();
      expect(send).toHaveBeenCalledTimes(1);
    }
  );

  it('reopens the reviewed records after an unknown repeatable payment and a failed status refresh without resending', async () => {
    const reads = jest.fn();
    const { fetcher, send } = stardustTransport(() => {
      reads();
      if (reads.mock.calls.length <= 2) return stardustStatusResponse();
      if (reads.mock.calls.length <= 4) offlineStardustList();
      return stardustStatusResponse([{ id: 38, peer_id: 7, diff: 3 }]);
    }, lostStardustReceipt);
    mockAlertPress('确认付款');
    const hook = await renderStardustActions(fetcher);
    const view = await render(
      <NodeSeekStardustCard actions={hook.result.current.actions} receive={stardustReceive(824, '')} />
    );
    expect(await view.findByText('0 人已付 · 0 笔付款 · 累计 0 Stardust')).toBeTruthy();
    await fireEvent.press(view.getByLabelText('支付 3 Stardust'));
    await waitFor(() => expect(reads).toHaveBeenCalledTimes(4));
    expect(view.getByLabelText('结果待确认')).toBeDisabled();
    await fireEvent.press(view.getByLabelText('付款记录'));
    expect(await view.findByText('付款人 #7')).toBeTruthy();
    await fireEvent.press(view.getByLabelText('已核对付款记录'));
    expect(view.getByLabelText('支付 3 Stardust')).toBeEnabled();
    expect(reads).toHaveBeenCalledTimes(5);
    await fireEvent.press(view.getByLabelText('付款记录'));
    expect(view.queryByText('暂无付款记录')).toBeNull();
    expect(await view.findByText('付款人 #7')).toBeTruthy();
    expect(view.getAllByText('1 人已付 · 1 笔付款 · 累计 3 Stardust')).toHaveLength(2);
    expect(view.getByText('当前账号已付款')).toBeTruthy();
    expect(reads).toHaveBeenCalledTimes(5);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('shares public and personal reads until the last Stardust card leaves (WRITE-06)', async () => {
    const response = Promise.withResolvers<Response>();
    const { fetcher } = stardustTransport(() => response.promise);
    const hook = await renderStardustActions(fetcher);
    const first = await render(oneTimeCard(hook, 9216));
    const second = await render(oneTimeCard(hook, 9216));
    try {
      await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
      await first.unmount();
      expect(fetcher.mock.calls.map(([url]) => new URL(String(url)).searchParams.get('peer_id'))).toEqual(
        expect.arrayContaining([null, '7'])
      );
      const aborted = () => fetcher.mock.calls.map(([, init]) => init?.signal?.aborted);
      expect(aborted()).toEqual([false, false]);
      await second.unmount();
      expect(aborted()).toEqual([true, true]);
    } finally {
      response.resolve(stardustStatusResponse());
    }
  });

  it('blocks the same Stardust transfer across concurrent topics and a later visit after a lost receipt', async () => {
    const sent = Promise.withResolvers<Response>();
    const { fetcher, send } = stardustTransport(offlineStardustList, () => sent.promise);
    mockAlertPress('确认付款');
    const openCard = async (id: string) => {
      const hook = await renderStardustActions(fetcher, { topicDetail: detailFor('nodeseek', { id }) });
      const view = await render(
        <NodeSeekStardustCard actions={hook.result.current.actions} receive={stardustReceive(9215, '')} />
      );
      return {
        view,
        pay: () => runPayStardust(hook, stardustReceive(9215, '')),
        close: async () => {
          await view.unmount();
          await hook.unmount();
        }
      };
    };
    const first = await openCard('42');
    await fireEvent.press(first.view.getByLabelText('支付 3 Stardust'));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    const second = await openCard('43');
    expect(second.view.getByLabelText('确认中')).toBeDisabled();
    await act(async () => sent.reject(new Error('response lost')));
    await waitFor(() => expect(second.view.getByLabelText('结果待确认')).toBeDisabled());
    await first.close();
    await second.close();
    const reopened = await openCard('42');
    const blocked = reopened.view.getByLabelText('结果待确认');
    expect(blocked).toBeDisabled();
    await fireEvent.press(blocked);
    expect(await reopened.pay()).toBe('canceled');
    expect(send).toHaveBeenCalledTimes(1);
    await reopened.close();
  });

  it('sends once without status preflight and trusts an explicit success', async () => {
    const { fetcher, send } = stardustTransport(() => {
      throw new Error('每天最多进行500次星辰记录查询');
    });
    mockAlertPress('确认付款');
    const hook = await renderStardustActions(fetcher);
    const result = await runPayStardust(hook, stardustReceive(100, 'test'));

    expect(result).toBe('submitted');
    expect(fetchPathnames(fetcher)).toEqual(['/api/stardust/payment-prepare', '/api/stardust/send']);
    expect(send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetcher.mock.calls[1][1]?.body))).toEqual({
      member_id: 42,
      diff: 3,
      ref_id: 100,
      onetime: false
    });
  });

  it.each(['left', 'left and returned', 'awaiting dispatch', 'already sent'] as const)(
    'retires the payment confirmation without discarding an authorized response when %s',
    async (change) => {
      const release = Promise.withResolvers<void>();
      const sent = Promise.withResolvers<Response>();
      const { fetcher: dispatch, send } = stardustTransport(offlineStardustList, () => sent.promise);
      const fetcher = jest.fn<typeof fetch>(async (input, init) => {
        if (change === 'awaiting dispatch' && String(input).endsWith('/stardust/send')) await release.promise;
        return dispatch(input, init);
      });
      let focused = true;
      const hook = await renderStardustActions(fetcher, { isRouteFocused: () => focused });
      const dialogs = await render(<AppDialogHost />);
      const alert = jest.spyOn(AppDialog, 'show');
      const { pending } = await act(() => ({
        pending: hook.result.current.actions.payNodeSeekStardust(stardustReceive(100, 'fixture'))
      }));
      expect(await dialogs.findByText('确认付款')).toBeTruthy();
      const confirm = alert.mock.calls[0]?.[2]?.find((button) => button.text === '确认付款')?.onPress;
      expect(confirm).toBeDefined();
      const confirmed = change === 'already sent' || change === 'awaiting dispatch';
      if (confirmed) {
        await fireEvent.press(dialogs.getByText('确认付款'));
        await waitForState(() => expect(fetcher).toHaveBeenCalledTimes(2));
        expect(send).toHaveBeenCalledTimes(change === 'already sent' ? 1 : 0);
      }
      focused = false;
      await rerenderActive(hook, false);
      expect(dialogs.queryByTestId('app-dialog')).toBeNull();
      if (change === 'left and returned') {
        focused = true;
        await rerenderActive(hook, true);
      }
      await act(async () => {
        if (!confirmed) confirm?.();
        release.resolve();
        sent.resolve(Response.json({ success: true }));
        expect(await pending).toBe(change === 'already sent' ? 'submitted' : 'canceled');
      });
      expect(send).toHaveBeenCalledTimes(change === 'already sent' ? 1 : 0);
      expect(fetchPathnames(fetcher)).toEqual(
        confirmed ? ['/api/stardust/payment-prepare', '/api/stardust/send'] : ['/api/stardust/payment-prepare']
      );
    }
  );

  it('rejects a legacy Stardust Ref before every remote request', async () => {
    const fetcher = jest.fn(async () => stardustStatusResponse());
    const notify = jest.fn();
    const hook = await renderStardustActions(fetcher, { notify });
    const result = await runPayStardust(hook, stardustReceive(1, 'legacy'));

    expect(result).toBe('failed');
    expect(fetcher).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith('Ref ID 必须为大于等于 100 的安全整数');
  });
});
