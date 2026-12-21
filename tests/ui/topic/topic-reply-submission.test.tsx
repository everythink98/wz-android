import {
  mockRunNodeSeekAction,
  runNodeSeekActionActual,
  mockFetchNodeSeekVoteInfo,
  mockRunYaohuoAction,
  runYaohuoActionActual,
  mockRunLinuxDoAction,
  runLinuxDoActionActual,
  poll,
  editableReply,
  discourseReplyPost,
  loggedInStates,
  nodeSeekLoggedInViewModels,
  plainSnapshot,
  mockAlertPress,
  mockAlertCancel,
  captureAlert,
  epochsWith,
  preparedFetcher,
  fetchCallsByMethod,
  detailFor,
  type ActionsHook,
  renderReplyActions,
  seedAndRenderReply,
  changeReplyDraft,
  submitReplyDraft,
  expectLikeVerification,
  setupTopicActions
} from './topicActionsFixture';
import { jsonTextResponse, withResponseUrl } from '../../helpers/jsonResponse';
import { captureDiagnosticEvents } from '../../helpers/diagnosticEvents';
import { projectTestAccountSessions } from '../../helpers/accountSessions';
import { describe, expect, it, jest } from '@jest/globals';
import { AppDialog } from '@/ui/controls/appDialog';
import { act } from '@testing-library/react-native';
import { actAndWait } from '../../helpers/actAndWait';
import { useTopicActionsController } from '@/features/topic/actions/useTopicActionsController';
import * as replyActions from '@/features/topic/actions/useTopicReplyActions';
import type { TopicMutationResult } from '@/features/topic/actions/topicActionRuntime';
import * as replyAttachmentFiles from '@/features/topic/replyAttachmentFiles';
import { appQueryClient } from '@/platform/query/serverState';
import { initialForumSessionEpochs } from '@/platform/query/sessionEpochs';
import { prepareRequestToSend, RequestCanceledError } from '@/platform/network/request';
import { expectCalledOnce } from '../checks';

const yaohuoTxtFile = { uri: 'file:///selected.txt', name: 'selected.txt', size: 4, mimeType: 'text/plain' };

// The editor command returns void. Observe real receipts where reply actions consume the executor.
function observeReplyReceipts() {
  const receipts: TopicMutationResult[] = [];
  const useActions = replyActions.useTopicReplyActions;
  jest.spyOn(replyActions, 'useTopicReplyActions').mockImplementation((inputs) =>
    useActions({
      ...inputs,
      executeMutation: async (...args) => {
        const result = await inputs.executeMutation(...args);
        receipts.push(result);
        return result;
      }
    })
  );
  return receipts;
}

function yaohuoReplyFormHtml(topicId: string, csrf = 'test-token') {
  return `<form action="/bbs/book_re.aspx" method="post"><input type="hidden" name="id" value="${topicId}"><input type="hidden" name="classid" value="177"><input type="hidden" name="__CSRFToken" value="${csrf}"><textarea name="content"></textarea></form>`;
}

function typeFileReply(hook: ActionsHook, body: string) {
  return act(() => {
    const editor = hook.result.current.topicSession.commands.composer;
    editor.changeContent(body);
    editor.changeFiles([yaohuoTxtFile]);
  });
}

async function expectUnknownReplyConfirmation(hook: ActionsHook, notify: jest.Mock) {
  expect(notify).toHaveBeenCalledWith(expect.stringContaining('草稿已保留'));
  const alert = mockAlertCancel();
  await submitReplyDraft(hook);
  expect(alert.mock.calls[0]?.[0]).toBe('上次回复可能已发送');
}
describe('topic reply submission', () => {
  setupTopicActions('nodeseek', 'yaohuo', 'linuxdo');

  it.each([
    'server rejection',
    'unclear expiry notice',
    'identity changes during form read',
    'original success response',
    'quick reply JSON',
    'confirmed reply with failed refresh',
    'queued reply',
    'contradictory reply status',
    'missing reply status',
    'expired reply token'
  ])('settles the Yaohuo reply draft and list for %s', async (scenario) => {
    const receipts = observeReplyReceipts();
    mockRunYaohuoAction.mockImplementationOnce(runYaohuoActionActual);
    let ticketCurrent = true;
    const topic = detailFor('yaohuo', { categoryId: '177', polls: [] });
    const refreshFailed = scenario === 'confirmed reply with failed refresh';
    const posted = scenario === 'quick reply JSON' || refreshFailed;
    const fetcher = preparedFetcher(async (_url, init) => {
      if (init?.method === 'GET') {
        if (scenario === 'identity changes during form read') ticketCurrent = false;
        return new Response(yaohuoReplyFormHtml(topic.id));
      }
      if (posted && new URL(String(_url)).searchParams.get('format') === 'json')
        return jsonTextResponse({
          ok: true,
          status: 'OK',
          message: '回复成功',
          displayMode: 'reply',
          reply: { id: 121, floor: 21, anchorId: 'floor-21', html: '<div>生日快乐</div>' }
        });
      if (scenario === 'queued reply') return jsonTextResponse({ ok: true, status: 'OK', displayMode: 'moderating' });
      if (scenario === 'contradictory reply status')
        return jsonTextResponse({ ok: true, status: 'CSRFERR', displayMode: 'reply' });
      if (scenario === 'missing reply status') return jsonTextResponse({ ok: true });
      if (scenario === 'expired reply token')
        return jsonTextResponse({ ok: false, status: 'CSRFERR', retryable: true, csrfToken: 'test-replacement' });
      if (scenario === 'server rejection') return new Response('<div class="tip">回复失败</div>');
      return new Response(
        `<div class="tip">${scenario === 'original success response' ? '回复成功！ 获得妖晶:30，获得经验:0 跳转中...返回' : '页面已过期，请刷新后重试'}</div>`
      );
    });
    const refreshTopicReplies = jest.fn<Parameters<typeof useTopicActionsController>[0]['refreshTopicReplies']>(
      async () => (refreshFailed ? 'failed' : 'completed')
    );
    const notify = jest.fn();
    const { hook, detailKey } = await seedAndRenderReply({
      topicDetail: topic,
      fetcher,
      refreshTopicReplies,
      notify,
      isWritableSessionTicketCurrent: () => ticketCurrent
    });
    await changeReplyDraft(hook, '生日快乐');
    await submitReplyDraft(hook);
    const [result] = receipts;
    if (scenario === 'identity changes during form read') {
      expect(result).toEqual({ receipt: 'not-sent', page: 'stale' });
    }
    expect(fetcher.mock.calls.map(([, init]) => init?.method)).toEqual(
      scenario === 'identity changes during form read' ? ['GET'] : ['GET', 'POST']
    );
    if (scenario === 'queued reply') {
      expect(result).toMatchObject({ receipt: 'enqueued', page: 'current' });
      expect(hook.result.current.topicSession.state.replyContent).toBe('');
      expect(refreshTopicReplies).not.toHaveBeenCalled();
      expect(notify).toHaveBeenCalledWith('回复已提交，正在等待审核');
      return;
    }
    if (scenario === 'original success response' || posted) {
      expect(result).toMatchObject({ receipt: 'confirmed', sync: refreshFailed ? 'refresh-failed' : 'applied' });
      expect(hook.result.current.topicSession.state.replyContent).toBe('');
      expect(hook.result.current.topicSession.state.replyComposerIntent.kind).toBe('closed');
      expect(refreshTopicReplies).toHaveBeenCalledTimes(1);
      if (posted)
        expect(refreshTopicReplies).toHaveBeenCalledWith(
          { kind: 'created', createdTarget: { commentId: 121, floor: 21 }, silent: true },
          expect.any(Object)
        );
      expect(notify).toHaveBeenCalledWith(
        refreshFailed ? '回复已提交，但暂未能显示；请手动刷新，勿重复发送' : '回复已提交'
      );
      return;
    }
    expect(hook.result.current.topicSession.state.replyContent).toBe('生日快乐');
    expect(hook.result.current.topicSession.state.replyComposerIntent.kind).not.toBe('closed');
    if (
      scenario === 'contradictory reply status' ||
      scenario === 'unclear expiry notice' ||
      scenario === 'missing reply status'
    ) {
      await expectUnknownReplyConfirmation(hook, notify);
      expect(fetchCallsByMethod(fetcher, 'POST')).toHaveLength(1);
    }
    expect(refreshTopicReplies).not.toHaveBeenCalled();
    expect(appQueryClient.getQueryState(detailKey)?.isInvalidated).toBe(false);
    if (scenario === 'server rejection') expect(notify).toHaveBeenCalledWith('回复失败');
    if (scenario === 'expired reply token') expect(notify).toHaveBeenCalledWith('页面已过期，请刷新后重试');
    expect(notify).not.toHaveBeenCalledWith('回复已提交');
  });

  it.each([
    { ok: false, status: 'CSRFERR', message: '页面已更新，请再次提交', retryable: true, csrfToken: 'test-replacement' },
    { ok: true, status: 'OK', displayMode: 'reply' }
  ])('keeps the Yaohuo draft on a 403 JSON reply with status $status (WRITE-01)', async (receipt) => {
    mockRunYaohuoAction.mockImplementation(runYaohuoActionActual);
    const topic = detailFor('yaohuo', { categoryId: '177', polls: [] });
    const fetcher = preparedFetcher((url, init) =>
      init?.method === 'GET'
        ? new Response(yaohuoReplyFormHtml(topic.id))
        : withResponseUrl(Response.json(receipt, { status: 403 }), String(url))
    );
    const notify = jest.fn();
    const refreshTopicReplies = jest.fn(async () => 'completed' as const);
    const { hook } = await seedAndRenderReply({ topicDetail: topic, fetcher, notify, refreshTopicReplies });
    await changeReplyDraft(hook, '吃');
    await submitReplyDraft(hook);
    expect(hook.result.current.topicSession.state.replyContent).toBe('吃');
    expect(hook.result.current.topicSession.state.replyComposerIntent.kind).toBe('new');
    expect(refreshTopicReplies).not.toHaveBeenCalled();
    if (receipt.ok) await expectUnknownReplyConfirmation(hook, notify);
    else expect(notify).toHaveBeenCalledWith(receipt.message);
    expect(fetcher.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'POST']);
  });

  it.each([
    { source: 'nodeseek', first: 'lost-response' },
    { source: 'linuxdo', first: 'lost-response' },
    { source: 'yaohuo', first: 'lost-response' },
    { source: 'linuxdo', first: 'gateway-failure' },
    { source: 'nodeseek', first: 'rejected' },
    { source: 'linuxdo', first: 'rejected' },
    { source: 'yaohuo', first: 'rejected' }
  ] as const)(
    'distinguishes an unconfirmed $source reply from a clear rejection ($first)',
    async ({ source, first }) => {
      const receipts = observeReplyReceipts();
      mockRunNodeSeekAction.mockImplementation(runNodeSeekActionActual);
      mockRunLinuxDoAction.mockImplementation(runLinuxDoActionActual);
      mockRunYaohuoAction.mockImplementation(runYaohuoActionActual);
      const messages: string[] = [];
      const postPath = { nodeseek: '/api/content/new-comment', linuxdo: '/posts.json', yaohuo: '/bbs/book_re.aspx' }[
        source
      ];
      const fetcher = preparedFetcher((input, init) => {
        const path = new URL(String(input)).pathname;
        if (path === '/session/csrf') return Response.json({ csrf: 'fixture-csrf' });
        if (path === '/bbs-42.html') return new Response(yaohuoReplyFormHtml('42', 'fixture-csrf'));
        expect(path).toBe(postPath);
        expect(init?.method).toBe('POST');
        messages.push(String(init?.body));
        if (messages.length === 1) {
          if (first === 'lost-response') throw new Error('response lost after send');
          if (first === 'gateway-failure') return Response.json({ errors: ['gateway unavailable'] }, { status: 503 });
          return Response.json({ success: false, errors: ['rate limited'] }, { status: 429 });
        }
        return source === 'yaohuo'
          ? new Response('评论成功')
          : Response.json(source === 'linuxdo' ? discourseReplyPost : { success: true });
      });
      const snapshot = plainSnapshot('保留的回复');
      const notify = jest.fn();
      const hook = await renderReplyActions({ topicDetail: detailFor(source), fetcher, notify });
      let allowResend = false;
      const alert = jest.spyOn(AppDialog, 'show').mockImplementation((_title, _message, buttons) => {
        buttons?.find((button) => button.text === (allowResend ? '仍要重发' : '取消'))?.onPress?.();
      });
      await act(() => hook.result.current.topicSession.commands.composer.changeSnapshot(snapshot));
      await act(() => hook.result.current.actions.submitReply(snapshot));
      expect(receipts).toEqual([{ receipt: first === 'rejected' ? 'rejected' : 'uncertain', page: 'current' }]);
      expect(hook.result.current.topicSession.state.replyContent).toBe(snapshot.markdown);
      const retry =
        first !== 'rejected' && source !== 'yaohuo'
          ? { ...snapshot, markdown: `    ${snapshot.markdown}  \n` }
          : snapshot;
      await act(() => hook.result.current.topicSession.commands.composer.changeSnapshot(retry));
      await act(() => hook.result.current.actions.submitReply(retry));
      if (first !== 'rejected') {
        expect(notify).toHaveBeenCalledWith(expect.stringContaining('回复可能已发送'));
        expect(messages).toHaveLength(1);
        expect(alert).toHaveBeenCalledTimes(1);
        expect(hook.result.current.topicSession.state.replyContent).toBe(retry.markdown);
        allowResend = true;
        await act(() => hook.result.current.actions.submitReply(retry));
        expect(alert).toHaveBeenCalledTimes(2);
      } else {
        expect(alert).not.toHaveBeenCalled();
      }
      expect(messages).toHaveLength(2);
      if (retry === snapshot) expect(messages[1]).toBe(messages[0]);
      else {
        const sent =
          source === 'nodeseek' ? JSON.parse(messages[1]!).content : new URLSearchParams(messages[1]).get('raw');
        expect(sent).toBe(retry.markdown);
      }
    }
  );

  it('requires confirmation when reopening a topic after losing a dispatched reply receipt', async () => {
    mockRunNodeSeekAction.mockImplementation(runNodeSeekActionActual);
    const fetcher = preparedFetcher(() => {
      throw new Error('response lost after dispatch');
    });
    const alert = mockAlertCancel();
    const snapshot = plainSnapshot('跨页面重复回复');
    const first = await renderReplyActions({ fetcher });
    await act(() => first.result.current.actions.submitReply(snapshot));
    await first.unmount();
    const reopened = await renderReplyActions({ fetcher });
    await act(() => reopened.result.current.actions.submitReply(snapshot));
    expectCalledOnce({ fetcher, alert });
  });

  it.each(['attachment', 'notify author'] as const)(
    'distinguishes a changed Yaohuo reply %s after a lost receipt',
    async (change) => {
      const fetcher = preparedFetcher(() => {
        throw new Error('response lost');
      });
      mockRunYaohuoAction
        .mockImplementationOnce(async ({ fetcher, request }) => {
          if (!fetcher) throw new Error('缺少写入请求的 fetcher');
          await fetcher('https://www.yaohuo.me' + request.path, { method: 'POST' });
          throw new Error('expected a lost response');
        })
        .mockResolvedValueOnce({ status: 'confirmed', message: '已回复' });
      const alert = mockAlertCancel();
      const hook = await renderReplyActions({ topicDetail: detailFor('yaohuo'), fetcher });
      await changeReplyDraft(hook, '相同正文');
      await act(() => hook.result.current.actions.submitReply());
      await act(() => {
        const editor = hook.result.current.topicSession.commands.composer;
        if (change === 'attachment') editor.changeFiles([yaohuoTxtFile]);
        else editor.changeNotifyAuthor(true);
      });
      await act(() => hook.result.current.actions.submitReply());
      expect(alert).not.toHaveBeenCalled();
      expect(mockRunYaohuoAction).toHaveBeenCalledTimes(2);
    }
  );

  it.each([false, true])('silently cancels a Yaohuo file reply and guards a dispatched retry (%s)', async (sent) => {
    const receipts = observeReplyReceipts();
    const events = captureDiagnosticEvents();
    const notify = jest.fn();
    jest.spyOn(replyAttachmentFiles, 'assertReplyAttachmentFiles').mockImplementation(() => {});
    mockRunYaohuoAction.mockImplementation(async ({ fetcher, request }) => {
      if (!fetcher) throw new Error('缺少写入请求的 fetcher');
      await fetcher('https://www.yaohuo.me' + request.path, { method: 'POST' });
      throw new Error('expected a canceled request');
    });
    const hook = await renderReplyActions({
      topicDetail: detailFor('yaohuo'),
      notify,
      fetcher: async (_url, init) => {
        if (sent) prepareRequestToSend(init);
        throw new RequestCanceledError();
      }
    });
    const alert = mockAlertCancel();
    await typeFileReply(hook, '带附件的回复');
    await act(() => hook.result.current.actions.submitReply());
    expect(receipts).toEqual([
      sent ? { receipt: 'uncertain', page: 'current' } : { receipt: 'not-sent', reason: 'canceled', page: 'current' }
    ]);
    expect(notify).not.toHaveBeenCalled();
    expect(events.filter((event) => event.phase === 'finish' && event.operation === 'submit')).toEqual([
      expect.objectContaining({ outcome: 'canceled' })
    ]);
    await act(() => hook.result.current.actions.submitReply());
    expect(alert).toHaveBeenCalledTimes(sent ? 1 : 0);
  });

  it.each(['reply target', 'account'] as const)(
    'does not carry an unconfirmed reply across a new %s',
    async (change) => {
      mockRunNodeSeekAction.mockImplementation(runNodeSeekActionActual);
      const fetcher = preparedFetcher(() => Response.json({ success: true }));
      fetcher.mockImplementationOnce(async (_url, init) => {
        prepareRequestToSend(init);
        throw new Error('response lost after send');
      });
      const hook = await renderReplyActions({ fetcher, siteSessionViewModels: nodeSeekLoggedInViewModels() });
      const alert = captureAlert();
      const snapshot = plainSnapshot('相同正文');
      await act(() => hook.result.current.actions.submitReply(snapshot));
      if (change === 'reply target') {
        await act(() =>
          hook.result.current.topicSession.commands.composer.replyToFloor({ ...editableReply, floor: 3 })
        );
      } else {
        await hook.rerender({
          sessionEpochs: epochsWith({ nodeseek: 1 }),
          siteSessionViewModels: projectTestAccountSessions(loggedInStates())
        });
      }
      await act(() => hook.result.current.actions.submitReply(snapshot));
      expect(alert.spy).not.toHaveBeenCalled();
      expect(fetcher).toHaveBeenCalledTimes(change === 'account' ? 1 : 2);
    }
  );

  it.each([
    { source: 'nodeseek', body: '{}', outcome: 'unconfirmed' },
    { source: 'linuxdo', body: '{}', outcome: 'unconfirmed' },
    { source: 'linuxdo', body: '{"success":true}', outcome: 'unconfirmed' },
    { source: 'linuxdo', body: '{"success":false,"errors":["回复被原站拒绝"]}', outcome: 'rejected' },
    { source: 'linuxdo', body: '{"action":"enqueued","success":true}', outcome: 'enqueued' }
  ] as const)('settles the $source reply draft as $outcome for body $body', async ({ source, body, outcome }) => {
    mockRunNodeSeekAction.mockImplementation(runNodeSeekActionActual);
    mockRunLinuxDoAction.mockImplementation(runLinuxDoActionActual);
    const post = jest.fn();
    const fetcher = jest.fn<typeof fetch>(async (input, init) => {
      if (String(input) === 'https://linux.do/session/csrf') return new Response('{"csrf":"fixture"}');
      expect(prepareRequestToSend(init)?.method).toBe('POST');
      post();
      return new Response(body);
    });
    const notify = jest.fn();
    const refreshTopicReplies = jest.fn(async () => 'completed' as const);
    const { hook } = await seedAndRenderReply({
      topicDetail: detailFor(source, { polls: [], canCreatePost: true }),
      fetcher,
      notify,
      refreshTopicReplies
    });
    await changeReplyDraft(hook, '待提交的回复');
    await act(async () => hook.result.current.actions.submitReply());

    expect(post).toHaveBeenCalledTimes(1);
    expect(refreshTopicReplies).not.toHaveBeenCalled();
    expect(hook.result.current.topicSession.state.replyContent).toBe(outcome === 'enqueued' ? '' : '待提交的回复');
    expect(hook.result.current.topicSession.state.replyComposerIntent.kind).toBe(
      outcome === 'enqueued' ? 'closed' : 'new'
    );
    expect(notify).toHaveBeenCalledWith(
      outcome === 'enqueued'
        ? '回复已提交，正在等待审核'
        : outcome === 'rejected'
          ? '回复被原站拒绝'
          : expect.stringContaining('回复可能已发送')
    );
  });

  it.each([
    { kind: 'reply', status: 401 },
    { kind: 'reply', status: 403 },
    { kind: 'reply', status: 422 },
    { kind: 'reaction', status: 401 },
    { kind: 'poll', status: 401 }
  ])('reports expiry and keeps a conflicting NodeSeek $status $kind for verification', async ({ kind, status }) => {
    mockRunNodeSeekAction.mockImplementation(runNodeSeekActionActual);
    const onSessionExpired = jest.fn();
    const fetcher = preparedFetcher(() => Response.json({ success: true, errors: ['operation failed'] }, { status }));
    const reply = { ...editableReply, commentId: 9116, upvoted: false, upvoteCount: 2 };
    const { hook } = await seedAndRenderReply({ fetcher, onSessionExpired, topicReplies: [reply] });
    const actions = hook.result.current.actions;
    if (kind === 'reply') {
      const alert = mockAlertCancel();
      const draft = plainSnapshot('未确认的回复');
      await act(() => actions.submitReply(draft));
      await act(() => hook.result.current.actions.submitReply(draft));
      expect(alert).toHaveBeenCalledTimes(1);
    } else if (kind === 'reaction') {
      await actAndWait(() => actions.interactOnNodeSeek('upvote', reply.commentId));
      await expectLikeVerification(hook, reply, 'upvote');
    } else {
      mockAlertPress('提交');
      await actAndWait(() => actions.votePoll(poll, ['1']));
      expect(mockFetchNodeSeekVoteInfo).not.toHaveBeenCalled();
      mockFetchNodeSeekVoteInfo.mockResolvedValueOnce({ ...poll, voted: true });
      await actAndWait(() => hook.result.current.actions.votePoll(poll, ['1']));
      expect(mockFetchNodeSeekVoteInfo).toHaveBeenCalledTimes(1);
    }
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(onSessionExpired).toHaveBeenCalledTimes(status === 401 ? 1 : 0);
    if (status === 401) expect(onSessionExpired).toHaveBeenCalledWith('nodeseek', initialForumSessionEpochs.nodeseek);
  });

  it.each([302, 503])(
    'keeps the Yaohuo reply draft and uncertain lock on a file reply HTTP %s login or challenge page',
    async (status) => {
      const notify = jest.fn();
      jest.spyOn(replyAttachmentFiles, 'assertReplyAttachmentFiles').mockImplementation(() => {});
      mockRunYaohuoAction.mockImplementation(runYaohuoActionActual);
      const htmlWithUrl = (body: string, url: string, status = 200, headers: Record<string, string> = {}) =>
        withResponseUrl(new Response(body, { status, headers: { 'content-type': 'text/html', ...headers } }), url);
      const fetcher = jest.fn<typeof fetch>(async (input, init) => {
        const url = String(input);
        if (init?.method === 'POST') {
          prepareRequestToSend(init);
          return status === 302
            ? htmlWithUrl('', url, 302, { location: '/waplogin.aspx?siteid=1000' })
            : htmlWithUrl('', url, status, { 'cf-mitigated': 'challenge' });
        }
        if (url.endsWith('/bbs-42.html')) {
          return htmlWithUrl(
            `<form action="/bbs/book_re.aspx" method="post">
            <input name="id" value="42" type="hidden" />
            <input name="classid" value="177" type="hidden" />
            <textarea name="content"></textarea>
          </form>
          <a href="/bbs/book_re_addfile.aspx?action=class&amp;siteid=1000&amp;id=42">文件回复</a>`,
            url
          );
        }
        return htmlWithUrl(
          `<form id="uploadForm" name="f" action="/bbs/book_re_addfile.aspx" method="post" enctype="multipart/form-data">
          <input type="hidden" name="action" value="gomod">
          <input type="hidden" name="classid" value="177">
          <input type="hidden" name="siteid" value="1000">
          <input type="hidden" name="lpage" value="1">
          <input type="hidden" name="id" value="42">
          <input type="hidden" name="request_id" value="fresh-request">
          <input type="hidden" name="__CSRFToken" value="fresh-file-token">
          <select name="face"><option value="">无表情</option></select>
          <textarea name="book_content" required></textarea>
          <input id="multiFileSelect" type="file" accept=".txt" multiple>
          <input type="hidden" name="num" value="1">
        </form>`,
          url
        );
      });
      const alert = mockAlertCancel();
      const hook = await renderReplyActions({
        fetcher,
        notify,
        topicDetail: detailFor('yaohuo', { categoryId: '177', polls: [] })
      });
      await typeFileReply(hook, '带附件回复内容');

      await act(() => hook.result.current.actions.submitReply());
      expect(notify).toHaveBeenCalledWith(expect.stringContaining('登录或访问验证页'));
      expect(notify).toHaveBeenCalledWith(expect.stringContaining('回复可能已发送'));
      expect(fetchCallsByMethod(fetcher, 'POST')).toHaveLength(1);

      await act(() => hook.result.current.actions.submitReply());
      expect(alert).toHaveBeenCalledTimes(1);
      expect(fetchCallsByMethod(fetcher, 'POST')).toHaveLength(1);
    }
  );
});
