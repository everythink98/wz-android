import type { RequestAccountRecheck } from '@/domain/session/sessionContracts';
import { mockGetDocument, mockUploadNodeSeekReplyImage, pickedFileResult, mockNextPngPick } from './topicUploadFixture';
import { mockLoadProxy } from './topicProxyFixture';
import { queryPlan } from '../../helpers/readPlans';
import {
  mockRunNodeSeekAction,
  runNodeSeekActionActual,
  mockRunYaohuoAction,
  mockRunLinuxDoAction,
  runLinuxDoActionActual,
  poll,
  ownedNodeSeekPoll,
  detail,
  editableReply,
  discourseReplyPost,
  type ActionSource,
  loggedInStates,
  nodeSeekLoggedInViewModels,
  plainSnapshot,
  mockAlertPress,
  mockAlertCancel,
  epochsWith,
  preparedFetcher,
  linuxDoCsrfFetcher,
  cachedTopic,
  cachedReplyItems,
  cachedFirstReply,
  fetchCallsByMethod,
  fetchPathnames,
  detailFor,
  renderReplyActions,
  renderActions,
  type ActionsHook,
  seedAndRenderReply,
  seedAndRender,
  rerenderActive,
  changeReplyDraft,
  editReplyDraft,
  submitReplyDraft,
  expectLikeVerification,
  seedTopicCache,
  observeWriteCaches,
  expectConfirmedStaleWrite,
  setupTopicActions
} from './topicActionsFixture';
import { casePairs } from '../../helpers/casePairs';
import { jsonTextResponse } from '../../helpers/jsonResponse';
import { captureDiagnosticEvents } from '../../helpers/diagnosticEvents';
import {
  confirmedSessionSnapshot,
  projectTestAccountSessions,
  createSiteSessionStates
} from '../../helpers/accountSessions';
import { describe, expect, it, jest } from '@jest/globals';
import { AppDialog } from '@/ui/controls/appDialog';
import { AppDialogHost } from '@/ui/controls/AppDialogHost';
import { render } from '../render';
import { act, renderHook as renderNativeHook, waitFor } from '@testing-library/react-native';
import { waitForState, actRejectAndWait, actStart, actAndWait, actResolveAndWait } from '../../helpers/actAndWait';
import { type YaohuoActionResult } from '@/sources/yaohuo/actionClient';
import type { ReadGateway } from '@/sources/readGateway';
import { getLinuxDoCategories } from '@/sources/linuxdo/reader';
import { useTopicActionsController } from '@/features/topic/actions/useTopicActionsController';
import * as topicMutations from '@/features/topic/actions/useTopicActionMutations';
import type { TopicMutationResult } from '@/features/topic/actions/topicActionRuntime';
import { beginDiagnosticTrace } from '@/platform/diagnostics/diagnostics';
import { QueryTestWrapper } from '../QueryTestWrapper';
import { cleanupContentSourceQueries } from '@/app/useContentSourceQueryCleanup';
import { removeUnconfirmedForumSourceQueries, resetForumSourceQueries } from '@/features/account/sessionQueryOwnership';
import { appQueryClient, forumQueryKeys } from '@/platform/query/serverState';
import { initialForumSessionEpochs } from '@/platform/query/sessionEpochs';
import type { Reply, TopicDetail, TopicPoll } from '@/domain/forum/models';
import { prepareReplyContent, prepareTopicContent } from '@/domain/forum/topicContentSplit';
import {
  WritableSessionBlockedError,
  validateWritableSessionTicket,
  type WritableSessionSnapshot,
  type WritableSessionTicket
} from '@/domain/session/writableSessionGate';
import { prepareRequestToSend } from '@/platform/network/request';
import { readManagedCookieHeader } from '@/platform/network/managedCookies';
import { useNetworkProxyRuntime } from '@/platform/network/useNetworkProxyRuntime';
import type { NetworkProxyState } from '@/platform/network/networkProxy';
import { expectCalledOnce, expectNoCalls } from '../checks';
import { testLinuxDoInteractionConfig } from '../topicInteractionFixture';

function observeReceipts() {
  const run = topicMutations.useTopicActionMutations;
  const receipts: TopicMutationResult[] = [];
  jest.spyOn(topicMutations, 'useTopicActionMutations').mockImplementation((input) => {
    const actions = run(input);
    return {
      ...actions,
      executeMutation: async (...args) => {
        const result = await actions.executeMutation(...args);
        receipts.push(result);
        return result;
      }
    };
  });
  return receipts;
}

const pollGroup = { id: 81, name: 'fixture_group' };

function restrictedPollFixture(postId: string, groups?: (typeof pollGroup)[]) {
  const restricted: TopicPoll = { ...poll, name: 'poll', postId, restrictedGroups: [pollGroup.name] };
  const fetcher = jest.fn<typeof fetch>(async (input, init) => {
    prepareRequestToSend(init);
    const url = String(input);
    const pathname = new URL(url).pathname;
    const withUrl = (response: Response) => {
      Object.defineProperty(response, 'url', { value: url, configurable: true });
      return response;
    };
    if (pathname === '/session/current.json')
      return withUrl(Response.json({ current_user: { username: '123', groups } }));
    if (pathname === '/site.json') return withUrl(Response.json({ groups: [pollGroup] }));
    if (pathname === '/latest') return withUrl(new Response('<html></html>'));
    if (pathname === '/session/csrf') return Response.json({ csrf: 'fixture' });
    if (pathname === '/polls/vote') return Response.json({ poll: restricted, vote: ['1'] });
    throw new Error(`Unexpected ${pathname}`);
  });
  mockRunLinuxDoAction.mockImplementation(runLinuxDoActionActual);
  return { restricted, fetcher };
}

function writableTicketFixture(source: ActionSource) {
  const snapshot: WritableSessionSnapshot = confirmedSessionSnapshot(source, `${source}:123`, 0);
  const ticket: WritableSessionTicket = { source, identityKey: snapshot.identityKey, sessionEpoch: 0 };
  return { snapshot, ticket };
}

function unbookmarkedYaohuoTopic() {
  return detailFor('yaohuo', { bookmarked: false, categoryId: '177', polls: [] });
}

function holdNodeSeekAction<T = unknown>() {
  const transport = Promise.withResolvers<T>();
  mockRunNodeSeekAction.mockImplementationOnce(async () => transport.promise);
  return transport;
}
describe('topic action query mutations', () => {
  setupTopicActions('nodeseek', 'yaohuo', 'linuxdo');

  it.each([
    { phase: 'session', evidence: { reason: 'http-401' }, receipt: 'not-sent' },
    { phase: 'write', evidence: { reason: 'http-401' }, receipt: 'rejected' },
    { phase: 'write', evidence: { reason: 'http-401', serverRejected: false }, receipt: 'uncertain' },
    { phase: 'write', evidence: { serverRejected: true }, receipt: 'rejected' },
    { phase: 'write', evidence: {}, receipt: 'uncertain' }
  ])('reports $receipt for $phase with $evidence without retrying', async ({ phase, evidence, receipt }) => {
    const { ticket } = writableTicketFixture('nodeseek');
    const topic = detailFor('nodeseek');
    const failure = Object.assign(new Error('write receipt'), evidence);
    const reportAccountError = jest.fn();
    const task = jest.fn(
      async (_ticket: WritableSessionTicket, { dispatchState }: { dispatchState: { mayHaveSent: boolean } }) => {
        dispatchState.mayHaveSent = true;
        throw failure;
      }
    );
    const hook = await renderNativeHook(
      () =>
        topicMutations.useTopicActionMutations({
          actionTopic: topic,
          currentViewRef: { current: { topicDetail: topic, topicReplies: [] } },
          assertWritableTicket: jest.fn(),
          baseDecisionFor: () => ({ allowed: true, reason: 'allowed' }),
          needsActionCheck: () => false,
          ownsActionVisit: () => true,
          cacheKeys: () => ({ detailKey: ['detail'], repliesKey: ['replies'], repliesReadPlanScope: 'scope' }),
          detachReplyEdit: jest.fn(),
          currentWritableTicket: () => true,
          ensureWritableSession: async () => {
            if (phase === 'session') throw failure;
            return ticket;
          },
          reportAccountError,
          showLinuxDoVerification: jest.fn(),
          notify: jest.fn()
        }),
      { wrapper: QueryTestWrapper }
    );
    await actAndWait(async () => {
      const result = await hook.result.current.executeMutation(topic, {
        intent: 'write',
        actionKey: 'like',
        busy: true,
        decision: { action: 'like' },
        task,
        trace: beginDiagnosticTrace('topic', 'interaction', { source: 'nodeseek' })
      });
      expect(result).toEqual({ receipt, page: 'current' });
    });
    expect(task).toHaveBeenCalledTimes(phase === 'write' ? 1 : 0);
    expect(reportAccountError).toHaveBeenCalledTimes(phase === 'write' && 'reason' in evidence ? 1 : 0);
  });

  it('opens and submits a verified NodeSeek author reply when cached ownership is implicit', async () => {
    const reply: Reply = { ...editableReply, authorId: '123', canEdit: undefined };
    const topic = detailFor('nodeseek', { replies: [reply] });
    const { hook } = await seedAndRender({ topicDetail: topic, topicReplies: [reply] });
    await act(async () => hook.result.current.actions.editReply({ ...reply, canEdit: true }));
    expect(hook.result.current.topicSession.state.replyComposerIntent.kind).toBe('edit');
    await changeReplyDraft(hook, '修改后的本人回复');
    await submitReplyDraft(hook);
    expect(mockRunNodeSeekAction).toHaveBeenCalledTimes(1);
  });

  it('reuses the reply window while typing and checks new replies for restricted polls', async () => {
    const reads = { polls: 0, policies: 0 };
    const replies = Array.from({ length: 1000 }, (_, index): Reply => ({
      author: 'reader',
      contentHtml: '<p>body</p>',
      createdAt: '',
      commentId: index + 1,
      get polls() {
        reads.polls++;
        return undefined;
      },
      get policy() {
        reads.policies++;
        return undefined;
      }
    }));
    const topic = detailFor('linuxdo', { polls: [] });
    const { restricted, fetcher } = restrictedPollFixture('1001', [pollGroup]);
    const hook = await renderReplyActions({ topicDetail: topic, topicReplies: replies, fetcher });
    expect(reads).toEqual({ polls: replies.length, policies: 0 });
    for (const draft of ['one', 'two', 'three']) await changeReplyDraft(hook, draft);
    expect(hook.result.current.topicSession.state.replyContent).toBe('three');
    expect(reads).toEqual({ polls: replies.length, policies: 0 });
    expect(fetcher).not.toHaveBeenCalled();

    await hook.rerender({
      sessionEpochs: initialForumSessionEpochs,
      topicReplies: [...replies, { ...editableReply, commentId: 1001, polls: [restricted] }]
    });
    await waitForState(() =>
      expect(hook.result.current.actions.decisionFor({ action: 'vote', poll: restricted }).allowed).toBe(true)
    );
    expect(reads).toEqual({ polls: replies.length * 2, policies: 0 });
  });

  it.each(['yaohuo', 'linuxdo'] as const)(
    'updates reply permission in the same render that receives a closed %s topic',
    async (source) => {
      const opening = detailFor(source, { closed: false, polls: [] });
      const hook = await renderActions({ topicDetail: opening });
      expect(hook.result.current.canReplyAtRender).toBe(true);
      await act(async () =>
        hook.rerender({
          sessionEpochs: initialForumSessionEpochs,
          topicDetail: { ...opening, closed: true, canCreatePost: false }
        })
      );
      expect(hook.result.current.canReplyAtRender).toBe(false);
    }
  );
  it.each(['cookie', 'picker'] as const)(
    'blocks Yaohuo transport when the topic ends during %s preparation',
    async (stage) => {
      const gate = Promise.withResolvers<void>();
      const entered = jest.fn();
      if (stage === 'cookie') {
        jest.mocked(readManagedCookieHeader).mockImplementationOnce(async () => {
          entered();
          await gate.promise;
          return { status: 'ok', header: 'sidyaohuo=test' };
        });
      } else {
        mockGetDocument.mockImplementationOnce(async () => {
          entered();
          await gate.promise;
          return pickedFileResult({ uri: 'file:///image.png', name: 'image.png' });
        });
      }
      const opening = detailFor('yaohuo', { closed: false, polls: [], categoryId: '177' });
      const fetcher = jest.fn(async () => new Response(''));
      const hook = await renderReplyActions({ topicDetail: opening, fetcher });
      await changeReplyDraft(hook, '仍在等待的草稿');
      const { pending } = await actStart(() =>
        stage === 'cookie'
          ? hook.result.current.actions.submitReply()
          : hook.result.current.actions.uploadReplyImageMarkup()
      );
      await waitFor(() => expect(entered).toHaveBeenCalled());
      await act(async () =>
        hook.rerender({
          sessionEpochs: initialForumSessionEpochs,
          topicDetail: { ...opening, closed: true, canCreatePost: false }
        })
      );
      await actResolveAndWait(gate, () => pending);
      expectNoCalls({ mockRunYaohuoAction, fetcher });
      expect(hook.result.current.topicSession.state.replyContent).toBe('仍在等待的草稿');
    }
  );
  it.each([
    ['yaohuo', '本帖已结束，无法回复'],
    ['linuxdo', '本帖已关闭，无法回复']
  ] satisfies [ActionSource, string][])(
    'closes a closed %s composer without losing its draft and blocks stale submission and upload',
    async (source, message) => {
      const opening = detailFor(source, { closed: false, polls: [] });
      const notify = jest.fn();
      const fetcher = jest.fn(async () => new Response(''));
      const hook = await renderReplyActions({ topicDetail: opening, notify, fetcher });
      await changeReplyDraft(hook, '结束后保留的草稿');
      const staleSubmit = hook.result.current.actions.submitReply;
      const staleUpload = hook.result.current.actions.uploadReplyImageMarkup;
      await act(async () =>
        hook.rerender({
          sessionEpochs: initialForumSessionEpochs,
          topicDetail: { ...opening, closed: true, canCreatePost: false }
        })
      );
      expect(hook.result.current.topicSession.state.replyComposerIntent.kind).toBe('closed');
      expect(hook.result.current.topicSession.state.replyContent).toBe('结束后保留的草稿');
      expect(notify).toHaveBeenCalledWith(message);
      await act(async () => {
        await staleSubmit();
        await staleUpload();
        hook.result.current.topicSession.commands.composer.toggle(true);
      });
      expect(hook.result.current.topicSession.state.replyComposerIntent.kind).toBe('closed');
      expectNoCalls({ mockRunYaohuoAction, mockRunLinuxDoAction, mockGetDocument, fetcher });
    }
  );
  it.each([
    ['picker', 'upload', true],
    ['picker', 'upload', false],
    ['csrf', 'reply', true],
    ['csrf', 'reply', false],
    ['proxy', 'reply', true],
    ['proxy', 'reply', false],
    ['csrf', 'upload', true],
    ['csrf', 'upload', false],
    ['proxy', 'upload', true],
    ['proxy', 'upload', false]
  ] satisfies ['picker' | 'csrf' | 'proxy', 'reply' | 'upload', boolean][])(
    'rechecks LinuxDo transport after %s preparation (%s, closed: %s)',
    async (stage, action, closed) => {
      const gate = Promise.withResolvers<void>();
      const entered = jest.fn();
      mockRunLinuxDoAction.mockImplementation(runLinuxDoActionActual);
      mockLoadProxy.mockImplementation(async () => {
        if (stage === 'proxy') {
          entered();
          await gate.promise;
        }
        return { enabled: false, activeId: null, profiles: [] };
      });
      const baseFetcher = jest.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
        const csrf = String(input).endsWith('/session/csrf');
        if (csrf && stage === 'csrf') {
          entered();
          await gate.promise;
        }
        return jsonTextResponse(csrf ? { csrf: 'fixture' } : { id: 421, url: '/image.png' });
      });
      const proxy = await renderNativeHook(() => useNetworkProxyRuntime({ notify: jest.fn(), baseFetcher }));
      mockGetDocument.mockImplementationOnce(async () => {
        if (stage === 'picker') {
          entered();
          await gate.promise;
        }
        return pickedFileResult({ uri: 'file:///image.png', name: 'image.png' });
      });
      const opening = detailFor('linuxdo', { closed: false, polls: [] });
      const hook = await renderReplyActions({
        topicDetail: opening,
        fetcher: (input, init) => proxy.result.current.networkProxyFetcher(String(input), init)
      });
      await changeReplyDraft(hook, 'preserved draft');
      const { pending } = await actStart(() =>
        action === 'upload'
          ? hook.result.current.actions.uploadReplyImageMarkup()
          : hook.result.current.actions.submitReply()
      );
      await waitFor(() => expect(entered).toHaveBeenCalled());
      await act(async () =>
        hook.rerender({
          sessionEpochs: initialForumSessionEpochs,
          topicDetail: { ...opening, closed, canCreatePost: !closed }
        })
      );
      await actResolveAndWait(gate, () => pending);
      expect(baseFetcher.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(closed ? 0 : 1);
      if (closed) expect(hook.result.current.topicSession.state.replyContent).toBe('preserved draft');
    }
  );
  it('keeps authorized LinuxDo edits and their uploads available when the topic closes', async () => {
    const opening = detailFor('linuxdo', { closed: false, polls: [], replies: [editableReply] });
    const fetcher = linuxDoCsrfFetcher(() => jsonTextResponse({ short_url: 'upload://edit.png' }), { prepare: false });
    mockNextPngPick({ uri: 'file:///image.png', name: 'image.png' });
    const { hook } = await seedAndRender({ topicDetail: opening, topicReplies: [editableReply], fetcher });
    await act(async () => hook.result.current.actions.editReply(editableReply));
    await act(async () =>
      hook.rerender({
        sessionEpochs: initialForumSessionEpochs,
        topicDetail: { ...opening, closed: true, canCreatePost: false }
      })
    );
    expect(hook.result.current.topicSession.state.replyComposerIntent.kind).toBe('edit');
    expect(hook.result.current.canReplyAtRender).toBe(false);
    await act(async () => {
      const markup = await hook.result.current.actions.uploadReplyImageMarkup();
      expect(markup).toContain('upload://edit.png');
      hook.result.current.topicSession.commands.composer.changeContent('edited reply ' + markup);
    });
    expect(mockGetDocument).toHaveBeenCalledTimes(1);

    expect(hook.result.current.topicSession.state.replyComposerIntent.kind).toBe('edit');
    await submitReplyDraft(hook);
    expect(mockRunLinuxDoAction).toHaveBeenCalledWith(
      expect.objectContaining({
        request: expect.objectContaining({ method: 'PUT', path: '/posts/101.json' })
      })
    );
  });

  it('uses refreshed account status for the current Topic action decision', async () => {
    const workflowStates = loggedInStates('linuxdo');
    const accountStates = createSiteSessionStates({
      linuxdo: { ...workflowStates.linuxdo, status: 'verifying', isVerifying: true }
    });
    const hook = await renderActions({
      siteSessionStates: workflowStates,
      siteSessionViewModels: projectTestAccountSessions(accountStates),
      topicDetail: detailFor('linuxdo')
    });

    expect(hook.result.current.actions.decisionFor({ action: 'reply' })).toEqual({
      allowed: false,
      reason: 'identity-unavailable'
    });
  });

  it.each(['topic', 'editor', 'both'] as const)(
    'opens one verification for a challenged poll lookup from %s',
    async (reader) => {
      const { restricted, fetcher } = restrictedPollFixture('420');
      const session = Promise.withResolvers<Response>();
      const verify = jest.fn();
      const hook = await renderActions({
        topicDetail: detailFor('linuxdo', { polls: reader === 'editor' ? [] : [restricted] }),
        showLinuxDoVerification: verify,
        fetcher: (input, init) =>
          String(input).endsWith('/session/current.json') ? session.promise : fetcher(input, init)
      });
      const editor =
        reader === 'topic' ? undefined : hook.result.current.actions.linuxDoEditor.onLoadLinuxDoPollCapabilities();
      await act(async () => {
        session.resolve(new Response('challenge', { status: 403, headers: { 'cf-mitigated': 'challenge' } }));
        if (editor) await expect(editor).rejects.toMatchObject({ reason: 'cloudflare' });
      });
      if (reader === 'both') await rerenderActive(hook, true);
      await waitFor(() => expect(verify).toHaveBeenCalledTimes(1));
      await hook.unmount();
    }
  );

  it('loads LinuxDo poll capabilities within the ticket and refreshes the composer after five minutes', async () => {
    let groupName = 'trust_level_1';
    const fetcher = jest.fn<typeof fetch>(async (input) => {
      const url = String(input);
      const response = jsonTextResponse(
        url.endsWith('/site.json')
          ? {
              groups: [
                { id: 10, name: groupName, display_name: '信任级别 1' },
                { id: 0, name: 'everyone' }
              ]
            }
          : { current_user: { staff: false, username: '123' } }
      );
      Object.defineProperty(response, 'url', { value: url, configurable: true });
      return response;
    });
    const ensureWritableSession = jest.fn(async () => ({
      source: 'linuxdo' as const,
      identityKey: 'linuxdo:123',
      sessionEpoch: 3
    }));
    const isWritableSessionTicketCurrent = jest.fn(() => true);
    const hook = await renderActions({
      ensureWritableSession,
      fetcher,
      isWritableSessionTicketCurrent,
      sessionEpochs: epochsWith({ linuxdo: 3 }),
      topicDetail: detailFor('linuxdo')
    });

    const capabilities = await act(
      async () => await hook.result.current.actions.linuxDoEditor.onLoadLinuxDoPollCapabilities()
    );

    expect(capabilities).toEqual({
      groups: [{ id: 10, name: 'trust_level_1', displayName: '信任级别 1' }],
      canUseStaffResults: false
    });
    expect(ensureWritableSession).toHaveBeenCalledTimes(1);
    expect(fetchPathnames(fetcher).sort()).toEqual(['/latest', '/session/current.json', '/site.json']);
    expect(isWritableSessionTicketCurrent).toHaveBeenCalled();
    const key = forumQueryKeys.linuxDoPollCapabilities('linuxdo:123', 3);
    groupName = 'trust_level_2';
    appQueryClient.setQueryData(key, capabilities, { updatedAt: Date.now() - 4 * 60_000 });
    await act(async () =>
      expect(await hook.result.current.actions.linuxDoEditor.onLoadLinuxDoPollCapabilities()).toEqual(capabilities)
    );
    expect(fetcher).toHaveBeenCalledTimes(3);
    appQueryClient.setQueryData(key, capabilities, { updatedAt: Date.now() - 6 * 60_000 });
    await act(async () =>
      expect(await hook.result.current.actions.linuxDoEditor.onLoadLinuxDoPollCapabilities()).toMatchObject({
        groups: [{ name: 'trust_level_2' }]
      })
    );
    expect(fetcher).toHaveBeenCalledTimes(6);
  });

  it.each([
    { membership: 'confirmed', groups: [pollGroup], voteAllowed: true },
    { membership: 'different', groups: [{ id: 82, name: 'another_group' }], voteAllowed: false },
    { membership: 'unknown', groups: undefined, voteAllowed: false }
  ])('only allows a restricted LinuxDo vote for the confirmed group ($membership)', async ({ groups, voteAllowed }) => {
    const { restricted, fetcher } = restrictedPollFixture('420', groups);
    const hook = await renderActions({ topicDetail: detailFor('linuxdo', { polls: [restricted] }), fetcher });
    await actAndWait(() => hook.result.current.actions.linuxDoEditor.onLoadLinuxDoPollCapabilities());
    await waitForState(() =>
      expect(hook.result.current.actions.decisionFor({ action: 'vote', poll: restricted }).allowed).toBe(voteAllowed)
    );
    await act(async () => hook.result.current.actions.votePoll(restricted, ['1']));
    expect(fetchCallsByMethod(fetcher, 'PUT')).toHaveLength(voteAllowed ? 1 : 0);
  });

  function runLinuxDoReadAction(hook: ActionsHook, operation: string) {
    const { actions } = hook.result.current;
    if (operation === 'templates') return actions.linuxDoEditor.onLoadLinuxDoTemplates();
    if (operation === 'poll-capabilities') return actions.linuxDoEditor.onLoadLinuxDoPollCapabilities();
    if (operation === 'template-use') return actions.linuxDoEditor.onUseLinuxDoTemplate('7');
    return actions.linuxDoEditor.onResolveLinuxDoUpload('upload://fixture.png');
  }

  it.each(casePairs(['templates', 'poll-capabilities', 'template-use', 'upload-url'], [401, 403, 404]))(
    'reports %s login HTTP %s failures to Account without replaying',
    async (operation, status) => {
      const onSessionExpired = jest.fn();
      const requestAccountRecheck = jest.fn<RequestAccountRecheck>();
      const fetcher = linuxDoCsrfFetcher(() => new Response('{"errors":["您需要登录才能执行此操作。"]}', { status }), {
        prepare: false
      });
      const hook = await renderActions({
        fetcher,
        onSessionExpired,
        requestAccountRecheck,
        topicDetail: detailFor('linuxdo')
      });
      let failure: unknown;
      await act(async () => {
        try {
          await runLinuxDoReadAction(hook, operation);
        } catch (error) {
          failure = error;
        }
      });
      expect(failure).toMatchObject(
        status === 401
          ? { reason: 'http-401', status }
          : { reason: 'account-recheck-required', kind: 'login-required', status }
      );
      if (status === 401) expect(onSessionExpired).toHaveBeenCalledWith('linuxdo', initialForumSessionEpochs.linuxdo);
      else
        expect(requestAccountRecheck).toHaveBeenCalledWith(
          'linuxdo',
          initialForumSessionEpochs.linuxdo,
          expect.any(String)
        );
      expect(fetcher).toHaveBeenCalledTimes(operation === 'poll-capabilities' ? 3 : operation === 'templates' ? 1 : 2);
      await hook.unmount();
    }
  );

  it.each(['templates', 'poll-capabilities', 'template-use', 'upload-url'] as const)(
    'ignores stale %s login responses without invalidating the replacement account',
    async (operation) => {
      let current = true;
      const onSessionExpired = jest.fn();
      const requestAccountRecheck = jest.fn<RequestAccountRecheck>();
      const fetcher = linuxDoCsrfFetcher(
        () => {
          current = false;
          return new Response('{"errors":["请先登录"]}', { status: 401 });
        },
        { prepare: false }
      );
      const hook = await renderActions({
        fetcher,
        onSessionExpired,
        requestAccountRecheck,
        isWritableSessionTicketCurrent: () => current,
        topicDetail: detailFor('linuxdo')
      });
      await actAndWait(() => expect(runLinuxDoReadAction(hook, operation)).rejects.toBeInstanceOf(Error));
      expectNoCalls({ onSessionExpired, requestAccountRecheck });
      await hook.unmount();
    }
  );

  it('stops LinuxDo template accounting when the writable ticket changes after CSRF', async () => {
    let ticketCurrent = true;
    const fetcher = jest.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith('/session/csrf')) ticketCurrent = false;
      return jsonTextResponse(url.endsWith('/session/csrf') ? { csrf: 'token' } : { usage_count: 1 });
    });
    const hook = await renderActions({
      ensureWritableSession: jest.fn(async () => ({
        source: 'linuxdo' as const,
        identityKey: 'linuxdo:account-a',
        sessionEpoch: 3
      })),
      fetcher,
      isWritableSessionTicketCurrent: jest.fn(() => ticketCurrent),
      sessionEpochs: epochsWith({ linuxdo: 3 }),
      topicDetail: detailFor('linuxdo')
    });
    let failure: unknown;

    await act(async () => {
      try {
        await hook.result.current.actions.linuxDoEditor.onUseLinuxDoTemplate('7');
      } catch (error) {
        failure = error;
      }
    });

    expect(failure).toBeInstanceOf(Error);
    expect(fetcher.mock.calls.map(([input]) => String(input))).toEqual(['https://linux.do/session/csrf']);
  });

  it.each(['identity', 'epoch', 'source-disabled', 'auth-surface', 'returned', 'unchanged'])(
    'rechecks NodeSeek replies after proxy preparation (%s)',
    async (change) => {
      mockRunNodeSeekAction.mockImplementation(runNodeSeekActionActual);
      const loaded = Promise.withResolvers<NetworkProxyState>();
      mockLoadProxy.mockReturnValue(loaded.promise);
      const { snapshot, ticket } = writableTicketFixture('nodeseek');
      const baseFetcher = jest.fn(async () => new Response('{"success":true}'));
      const proxy = await renderNativeHook(() => useNetworkProxyRuntime({ notify: jest.fn(), baseFetcher }));
      const hook = await renderReplyActions({
        fetcher: (input, init) => proxy.result.current.networkProxyFetcher(String(input), init),
        ensureWritableSession: async () => ticket,
        isWritableSessionTicketCurrent: (candidate) => validateWritableSessionTicket(candidate, snapshot)
      });
      await changeReplyDraft(hook, 'preserved draft');
      const { pending } = await actStart(() => hook.result.current.actions.submitReply());
      await waitFor(() => expect(mockRunNodeSeekAction).toHaveBeenCalledTimes(1));
      if (change === 'returned') {
        await rerenderActive(hook, false);
        await rerenderActive(hook, true);
      }
      if (change === 'identity') snapshot.identityKey = 'nodeseek:8';
      if (change === 'epoch') snapshot.sessionEpoch++;
      if (change === 'source-disabled') snapshot.sourceEnabled = false;
      if (change === 'auth-surface') snapshot.sessionTransitionPending = true;
      await actResolveAndWait(loaded, () => pending, { enabled: false, activeId: null, profiles: [] });
      expect(baseFetcher).toHaveBeenCalledTimes(change === 'unchanged' ? 1 : 0);
    }
  );

  it.each(['identity', 'epoch', 'source-disabled', 'auth-surface'])(
    'does not send an edit when the ticket becomes stale during CSRF (%s)',
    async (change) => {
      const { snapshot, ticket } = writableTicketFixture('linuxdo');
      mockRunLinuxDoAction.mockImplementation(runLinuxDoActionActual);
      const fetcher = jest.fn<typeof fetch>(async (input) => {
        const csrf = String(input).endsWith('/session/csrf');
        if (csrf) {
          if (change === 'identity') snapshot.identityKey = 'linuxdo:8';
          if (change === 'epoch') snapshot.sessionEpoch += 1;
          if (change === 'source-disabled') snapshot.sourceEnabled = false;
          if (change === 'auth-surface') snapshot.sessionTransitionPending = true;
        }
        return jsonTextResponse(csrf ? { csrf: 'fixture' } : {});
      });
      const topic = detailFor('linuxdo', { polls: [], replies: [editableReply] });
      const { hook } = await seedAndRender({
        topicDetail: topic,
        topicReplies: [editableReply],
        fetcher,
        ensureWritableSession: async () => ticket,
        isWritableSessionTicketCurrent: (candidate) => validateWritableSessionTicket(candidate, snapshot)
      });
      await editReplyDraft(hook, editableReply, 'preserved draft');
      await submitReplyDraft(hook);
      expect(fetchPathnames(fetcher)).toEqual(['/session/csrf']);
    }
  );

  it('checks an unconfirmed NodeSeek reaction by exact reply without dispatching a second write', async () => {
    mockRunNodeSeekAction.mockImplementationOnce(runNodeSeekActionActual);
    const reply = { ...editableReply, floor: 35, upvoted: false, upvoteCount: 2 };
    const readPlanScope = 'authenticated:0';
    const getReplies = jest.fn<ReadGateway['getReplies']>(async () => ({
      items: [prepareReplyContent({ ...reply, upvoted: true, upvoteCount: 37 }, 'nodeseek')],
      hasMore: false,
      nextPage: null
    }));
    const fetcher = preparedFetcher(() => Response.json({}));
    const { hook, repliesKey } = await seedAndRender({
      topicReplies: [reply],
      fetcher,
      readPlanScope,
      interactionReads: { getReplies }
    });
    await actAndWait(() => hook.result.current.actions.interactOnNodeSeek('upvote', reply.commentId));
    await expectLikeVerification(hook, reply, 'upvote');
    expect(cachedFirstReply(repliesKey)).toMatchObject({ upvoted: false, upvoteCount: 2 });
    expect(hook.result.current.actions.decisionFor({ action: 'like', interaction: 'like', target: reply }).reason).toBe(
      'allowed'
    );
    await hook.rerender({
      sessionEpochs: initialForumSessionEpochs,
      siteSessionViewModels: nodeSeekLoggedInViewModels()
    });
    expect(
      hook.result.current.actions.decisionFor({ action: 'like', interaction: 'upvote', target: reply }).reason
    ).toBe('allowed');
    await hook.rerender({ sessionEpochs: initialForumSessionEpochs, topicDetail: { ...detail, id: '43' } });
    expect(
      hook.result.current.actions.decisionFor({ action: 'like', interaction: 'upvote', target: reply }).reason
    ).toBe('allowed');
    await hook.unmount();
    const enabled = ['nodeseek'] as const;
    const disabled = [] as const;
    cleanupContentSourceQueries(appQueryClient, enabled, disabled);
    cleanupContentSourceQueries(appQueryClient, disabled, enabled);
    resetForumSourceQueries('nodeseek', appQueryClient);
    const nextEpochs = epochsWith({ nodeseek: initialForumSessionEpochs.nodeseek + 1 });
    const nextScope = `authenticated:${nextEpochs.nodeseek}`;
    const { hook: returned, repliesKey: nextRepliesKey } = await seedAndRender({
      topicReplies: [reply],
      fetcher,
      sessionEpochs: nextEpochs,
      readPlanScope: nextScope,
      interactionReads: { getReplies }
    });
    await actAndWait(() => returned.result.current.actions.interactOnNodeSeek('upvote', reply.commentId));
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(getReplies).toHaveBeenCalledWith({
      source: 'nodeseek',
      id: detail.id,
      order: 'oldest',
      nodeSeekVerification: {
        identityKey: 'nodeseek:123',
        sessionEpoch: nextEpochs.nodeseek,
        commentId: reply.commentId
      },
      position: { kind: 'target', target: { commentId: reply.commentId, floor: 35 } }
    });
    expect(cachedFirstReply(nextRepliesKey)).toMatchObject({ upvoted: true, upvoteCount: 37 });
  });

  it.each([
    { message: 'removed', count: 0, active: false },
    { message: 'added', count: undefined, active: true }
  ])(
    'settles NodeSeek collection from the receipt direction and count ($message)',
    async ({ message, count, active }) => {
      mockRunNodeSeekAction.mockResolvedValueOnce({ success: true, message, postCollectionCount: count });
      const { hook, detailKey } = await seedAndRender({
        topicDetail: detailFor('nodeseek', { collected: false, collectionCount: 8 })
      });
      await act(async () => hook.result.current.actions.collectOnNodeSeekSite());
      expect(cachedTopic(detailKey)).toMatchObject({ collected: active, collectionCount: count });
      expect(mockRunNodeSeekAction).toHaveBeenCalledTimes(1);
    }
  );

  it('keeps a confirmed collection through an overlapping refresh and accepts a later read (TOPIC-04)', async () => {
    const transport = holdNodeSeekAction();
    const topic = detailFor('nodeseek', { collected: false, collectionCount: 8 });
    const { hook, detailKey } = await seedAndRender({ topicDetail: topic });
    const { pending } = await actStart(() => hook.result.current.actions.collectOnNodeSeekSite());
    await waitFor(() => expect(mockRunNodeSeekAction).toHaveBeenCalledTimes(1));
    const read = Promise.withResolvers<TopicDetail>();
    const refresh = appQueryClient.fetchQuery({ queryKey: detailKey, staleTime: 0, queryFn: () => read.promise });
    await actResolveAndWait(transport, () => pending, { success: true, message: 'added', postCollectionCount: 9 });
    await actResolveAndWait(read, () => refresh, { ...topic, title: 'new title' });
    expect(cachedTopic(detailKey)).toMatchObject({ title: 'new title', collected: true, collectionCount: 9 });
    await act(async () => {
      await appQueryClient.fetchQuery({ queryKey: detailKey, staleTime: 0, queryFn: async () => topic });
    });
    expect(cachedTopic(detailKey)).toMatchObject({ collected: false, collectionCount: 8 });
  });

  it('treats a completed NodeSeek target as the same decision-chain outcome', async () => {
    const completed = { ...detail, upvoted: true };
    const hook = await renderActions({ topicDetail: completed });

    expect(
      hook.result.current.actions.decisionFor({ action: 'like', interaction: 'upvote', target: completed })
    ).toEqual({ allowed: false, reason: 'already-complete' });

    await actAndWait(() => hook.result.current.actions.interactOnNodeSeek('upvote', completed.commentId));
    expect(mockRunNodeSeekAction).not.toHaveBeenCalled();
  });

  it('blocks before optimistic state and transport when identity is unknown', async () => {
    const ensureWritableSession = jest.fn<Parameters<typeof useTopicActionsController>[0]['ensureWritableSession']>(
      async () => {
        throw new WritableSessionBlockedError('登录状态暂时无法确认，请重试', 'identity_pending');
      }
    );
    const { hook, detailKey } = await seedAndRender({ ensureWritableSession });

    await actAndWait(() => hook.result.current.actions.collectOnNodeSeekSite());

    expect(ensureWritableSession).toHaveBeenCalledWith('nodeseek');
    expect(cachedTopic(detailKey)?.collected).toBe(false);
    expect(mockRunNodeSeekAction).not.toHaveBeenCalled();
  });

  it('applies optimistic writes only to the current read-plan cache scope', async () => {
    const readPlanScope = 'authenticated:nodeseek:0';
    const legacyKey = forumQueryKeys.topic(queryPlan(detail.source, 'topic'), detail.id);
    appQueryClient.setQueryData(legacyKey, detail);
    const { hook, detailKey } = await seedAndRender({ readPlanScope });

    await actAndWait(() => hook.result.current.actions.collectOnNodeSeekSite());

    expect(cachedTopic(detailKey)?.collected).toBe(true);
    expect(cachedTopic(legacyKey)?.collected).toBe(false);
  });

  it('blocks before optimistic state when identity changes during query cancellation', async () => {
    let ticketCurrent = true;
    const cancellation = Promise.withResolvers<void>();
    const cancelQueries = jest
      .spyOn(appQueryClient, 'cancelQueries')
      .mockImplementation(async () => cancellation.promise);
    const { hook, detailKey } = await seedAndRender({ isWritableSessionTicketCurrent: () => ticketCurrent });

    const { pending: collection } = await actStart(() => hook.result.current.actions.collectOnNodeSeekSite());
    await waitFor(() => expect(cancelQueries).toHaveBeenCalledTimes(3));

    ticketCurrent = false;
    await actResolveAndWait(cancellation, () => collection);

    expect(cachedTopic(detailKey)?.collected).toBe(false);
    expect(mockRunNodeSeekAction).not.toHaveBeenCalled();
  });

  it.each(['yaohuo', 'nodeseek', 'linuxdo'] as const)(
    'rolls back a failed %s bookmark only in the initiating identity',
    async (source) => {
      const transport = Promise.withResolvers<never>();
      const mock = { yaohuo: mockRunYaohuoAction, nodeseek: mockRunNodeSeekAction, linuxdo: mockRunLinuxDoAction }[
        source
      ];
      mock.mockImplementationOnce(async () => transport.promise);
      const original = detailFor(source, { collected: false, bookmarked: false, categoryId: '177' });
      const key = source === 'nodeseek' ? 'collected' : 'bookmarked';
      const nextScope = epochsWith({ [source]: initialForumSessionEpochs[source] + 1 });
      const replacement = seedTopicCache({ ...original, [key]: true, bookmarkId: 902 }, [], nextScope).detailKey;
      const { hook, detailKey: previous } = await seedAndRender({ topicDetail: original });
      const action = {
        yaohuo: hook.result.current.actions.favoriteOnYaohuoSite,
        nodeseek: hook.result.current.actions.collectOnNodeSeekSite,
        linuxdo: hook.result.current.actions.bookmarkOnDiscourseSite
      }[source];
      const { pending } = await actStart(action);
      await waitFor(() => expect(cachedTopic(previous)?.[key]).toBe(true));
      await hook.rerender({ sessionEpochs: nextScope });
      await actRejectAndWait(transport, () => pending, new Error('offline'));
      expect(cachedTopic(previous)?.[key]).toBe(false);
      expect(cachedTopic(replacement)).toMatchObject({ [key]: true, bookmarkId: 902 });
    }
  );

  it('blocks before file selection and upload when identity is dirty', async () => {
    const ensureWritableSession = jest.fn(async () => {
      throw new WritableSessionBlockedError('登录状态暂时无法确认，请重试', 'identity_pending');
    });
    const hook = await renderReplyActions({ ensureWritableSession });

    await actAndWait(() => hook.result.current.actions.uploadReplyImageMarkup());

    expectNoCalls({ mockGetDocument, mockUploadNodeSeekReplyImage, mockRunNodeSeekAction });
  });

  it('rejects a duplicate reply submit before a second scoped transport is queued', async () => {
    const transport = holdNodeSeekAction();
    const { hook } = await seedAndRenderReply();

    await changeReplyDraft(hook, 'one reply');
    const {
      pending: [first, duplicate]
    } = await actStart(() => [hook.result.current.actions.submitReply(), hook.result.current.actions.submitReply()]);
    await waitFor(() => expect(mockRunNodeSeekAction).toHaveBeenCalledTimes(1));

    await actResolveAndWait(transport, () => Promise.all([first, duplicate]), { success: true });

    expect(mockRunNodeSeekAction).toHaveBeenCalledTimes(1);
  });

  it('preserves a native reply draft changed and restored while its request is pending', async () => {
    const transport = Promise.withResolvers<YaohuoActionResult>();
    mockRunYaohuoAction.mockImplementationOnce(async () => transport.promise);
    const { hook } = await seedAndRenderReply({ topicDetail: detailFor('yaohuo') });
    await changeReplyDraft(hook, 'original draft');
    const { pending } = await actStart(() => hook.result.current.actions.submitReply());
    await waitFor(() => expect(mockRunYaohuoAction).toHaveBeenCalledTimes(1));
    await act(async () => {
      hook.result.current.topicSession.commands.composer.changeContent('changed draft');
      hook.result.current.topicSession.commands.composer.changeContent('original draft');
      transport.resolve({ status: 'confirmed', message: '评论成功' });
      await pending;
    });
    expect(hook.result.current.topicSession.state.replyContent).toBe('original draft');
    expect(hook.result.current.topicSession.state.replyComposerIntent.kind).toBe('new');
    expect(mockRunYaohuoAction).toHaveBeenCalledTimes(1);
  });

  it('reports an unexpected credential preparation failure to the user', async () => {
    const notify = jest.fn();
    const { hook } = await seedAndRender({
      ensureWritableSession: jest.fn(async () => {
        throw new Error('身份复核失败');
      }),
      notify
    });

    await actAndWait(() => hook.result.current.actions.collectOnNodeSeekSite());

    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith('身份复核失败');
    expect(notify).not.toHaveBeenCalledWith('收藏已提交');
  });

  it('rejects a reply when the runtime already serves another account before the screen updates', async () => {
    const next = { source: 'nodeseek', identityKey: 'nodeseek:7', sessionEpoch: 0 } as const;
    const ensureWritableSession = jest.fn(async () => next);
    const { hook } = await seedAndRenderReply({
      ensureWritableSession,
      isWritableSessionTicketCurrent: (ticket) => ticket.identityKey === next.identityKey
    });
    await changeReplyDraft(hook, '原账号草稿');
    await submitReplyDraft(hook);
    expectNoCalls({ ensureWritableSession, mockRunNodeSeekAction });
    expect(hook.result.current.topicSession.state.replyContent).toBe('原账号草稿');
  });

  it.each(['queued', 'authorizing'] as const)(
    'discards a reply from an earlier visit to the same topic while %s',
    async (stage) => {
      const ticket = Promise.withResolvers<WritableSessionTicket>();
      const ensureWritableSession = jest.fn(() => ticket.promise);
      const { hook } = await seedAndRenderReply({ ensureWritableSession });
      await changeReplyDraft(hook, '保留这份草稿');
      const submit = hook.result.current.actions.submitReply;
      let result: Promise<void> | undefined;
      if (stage === 'authorizing') {
        await act(async () => {
          result = submit();
        });
        expect(ensureWritableSession).toHaveBeenCalledTimes(1);
      }
      await rerenderActive(hook, false);
      await rerenderActive(hook, true);
      await actResolveAndWait(ticket, () => result ?? submit(), {
        source: 'nodeseek',
        identityKey: 'nodeseek:123',
        sessionEpoch: 0
      });
      expect(mockRunNodeSeekAction).not.toHaveBeenCalled();
      expect(hook.result.current.topicSession.state.replyContent).toBe('保留这份草稿');
      await submitReplyDraft(hook);
      expect(mockRunNodeSeekAction).toHaveBeenCalledTimes(1);
    }
  );

  it('settles a confirmed reply without refreshing an inactive Topic route', async () => {
    const transport = holdNodeSeekAction();
    const refreshTopicReplies = jest.fn(async () => 'completed' as const);
    const { hook, detailKey, repliesKey } = await seedAndRenderReply({ active: true, refreshTopicReplies });
    const newestKey = forumQueryKeys.replies(detailKey, 'newest', '');
    appQueryClient.setQueryData(newestKey, {
      pages: [{ items: [], hasMore: false, nextPage: null }],
      pageParams: [{ kind: 'start' }]
    });

    await changeReplyDraft(hook, 'reply after navigation');
    const { pending: submission } = await actStart(() => hook.result.current.actions.submitReply());
    await waitFor(() => expect(mockRunNodeSeekAction).toHaveBeenCalledTimes(1));

    await rerenderActive(hook, false);
    await actResolveAndWait(transport, () => submission, { success: true });

    expect(refreshTopicReplies).not.toHaveBeenCalled();
    expect(appQueryClient.getQueryData(detailKey)).toBeDefined();
    expect(appQueryClient.getQueryData(repliesKey)).toBeDefined();
    expect(appQueryClient.getQueryData(newestKey)).toBeDefined();
    expect(appQueryClient.getQueryState(repliesKey)?.isInvalidated).toBe(true);
    expect(appQueryClient.getQueryState(newestKey)?.isInvalidated).toBe(true);
    expect(hook.result.current.topicSession.state.replyComposerIntent.kind).toBe('closed');
  });

  it('marks write caches stale without a competing refetch', async () => {
    mockRunLinuxDoAction.mockResolvedValueOnce(discourseReplyPost);
    const recordedEvents = captureDiagnosticEvents();
    const refreshTopicReplies = jest.fn<Parameters<typeof useTopicActionsController>[0]['refreshTopicReplies']>(
      async () => 'failed'
    );
    const notify = jest.fn();
    const { hook, detailKey, repliesKey } = await seedAndRenderReply({
      notify,
      refreshTopicReplies,
      topicDetail: detailFor('linuxdo', { canCreatePost: true, polls: [] })
    });
    const expectStaleOnly = observeWriteCaches(detailKey, repliesKey);
    await changeReplyDraft(hook, 'confirmed reply');

    await submitReplyDraft(hook);

    expect(mockRunLinuxDoAction).toHaveBeenCalledTimes(1);
    expect(refreshTopicReplies).toHaveBeenCalledWith(
      { kind: 'created', createdTarget: { commentId: 121, floor: 21 }, silent: true },
      expect.any(Object)
    );
    expectStaleOnly();
    expect(notify).toHaveBeenCalledWith('回复已提交，但暂未能显示；请手动刷新，勿重复发送');
    expect(recordedEvents).toContainEqual(
      expect.objectContaining({
        area: 'reply',
        operation: 'submit',
        phase: 'finish',
        outcome: 'partial',
        reason: 'refresh_failed'
      })
    );
  });

  it.each([true, false])('refreshes a confirmed NodeSeek reply without resending it (located: %s)', async (located) => {
    const refreshTopicReplies = jest.fn<Parameters<typeof useTopicActionsController>[0]['refreshTopicReplies']>(
      async () => (located ? 'completed' : 'failed')
    );
    const notify = jest.fn();
    mockRunNodeSeekAction.mockResolvedValueOnce(
      located ? { success: true, redirect: '/post-42-4', redirectHash: '#32' } : { success: true }
    );
    const { hook } = await seedAndRenderReply({
      notify,
      refreshTopicReplies,
      siteSessionViewModels: nodeSeekLoggedInViewModels()
    });
    await changeReplyDraft(hook, 'same reply');

    await submitReplyDraft(hook);

    expect(mockRunNodeSeekAction).toHaveBeenCalledTimes(1);
    expect(refreshTopicReplies).toHaveBeenCalledWith(
      {
        kind: 'created',
        silent: true,
        createdTarget: located ? { floor: 32, pageHint: 4 } : undefined
      },
      expect.any(Object)
    );
    expect(notify).toHaveBeenCalledWith(located ? '回复已提交' : '回复已提交，但暂未能显示；请手动刷新，勿重复发送');
  });

  it('settles a server-confirmed write as stale when its ticket changes during refresh', async () => {
    const recordedEvents = captureDiagnosticEvents();
    const refresh = Promise.withResolvers<'completed'>();
    const refreshTopicReplies = jest.fn(async () => refresh.promise);
    let ticketCurrent = true;
    const notify = jest.fn();
    const { hook } = await seedAndRenderReply({
      isWritableSessionTicketCurrent: () => ticketCurrent,
      notify,
      refreshTopicReplies,
      topicDetail: detailFor('linuxdo', { canCreatePost: true, polls: [] })
    });
    await changeReplyDraft(hook, 'confirmed reply');

    const { pending: submission } = await actStart(() => hook.result.current.actions.submitReply());
    await waitFor(() => expect(refreshTopicReplies).toHaveBeenCalledTimes(1));
    const nextScope = epochsWith({ linuxdo: 1 });
    const nextDetail = detailFor('linuxdo', { title: 'new epoch canary' });
    const { detailKey: nextDetailKey } = seedTopicCache(nextDetail, [], nextScope);
    await hook.rerender({ sessionEpochs: nextScope });
    ticketCurrent = false;
    await actResolveAndWait(refresh, () => submission, 'completed');

    expect(mockRunLinuxDoAction).toHaveBeenCalledTimes(1);
    expect(notify).not.toHaveBeenCalled();
    expect(cachedTopic(nextDetailKey)).toEqual(nextDetail);
    expectConfirmedStaleWrite(recordedEvents, 'reply', 'submit');
  });

  it.each(['confirmed', 'failed'])(
    'keeps the new session cache untouched after a stale %s collection',
    async (outcome) => {
      const recordedEvents = captureDiagnosticEvents();
      const transport = holdNodeSeekAction<{ success: true }>();
      let ticketCurrent = true;
      const notify = jest.fn();
      const { hook, detailKey } = await seedAndRender({ isWritableSessionTicketCurrent: () => ticketCurrent, notify });

      const { pending: collection } = await actStart(() => hook.result.current.actions.collectOnNodeSeekSite());
      await waitFor(() => expect(cachedTopic(detailKey)?.collected).toBe(true));

      const nextScope = epochsWith({ nodeseek: 1 });
      const nextDetail = detailFor('nodeseek', { collected: false, title: 'new epoch canary' });
      const { detailKey: nextDetailKey } = seedTopicCache(nextDetail, [], nextScope);
      await hook.rerender({ sessionEpochs: nextScope });
      ticketCurrent = false;
      if (outcome === 'confirmed') {
        await actResolveAndWait(transport, () => collection, { success: true });

        expect(notify).not.toHaveBeenCalledWith('收藏已提交');
        expectConfirmedStaleWrite(recordedEvents, 'topic', 'collection');
      } else {
        appQueryClient.removeQueries({ queryKey: detailKey, exact: true });
        await actRejectAndWait(transport, () => collection, new Error('old scope failed'));

        expect(cachedTopic(detailKey)).toBeUndefined();
        expect(notify).not.toHaveBeenCalled();
        const finishes = recordedEvents.filter(
          (event) => event.area === 'topic' && event.operation === 'collection' && event.phase === 'finish'
        );
        expect(finishes).toEqual([expect.objectContaining({ outcome: 'stale', reason: 'stale' })]);
        expect(finishes[0]).not.toHaveProperty('serverConfirmed');
      }
      expect(cachedTopic(nextDetailKey)).toEqual(nextDetail);
    }
  );

  it.each(['confirmed', 'unknown'] as const)(
    'applies a %s Yaohuo favorite result after ticket expiry without notifying',
    async (status) => {
      const recordedEvents = captureDiagnosticEvents();
      let ticketCurrent = true;
      mockRunYaohuoAction.mockImplementationOnce(async () => {
        ticketCurrent = false;
        return status === 'confirmed'
          ? { status, message: '收藏成功', favoriteId: 987 }
          : { status, message: '请刷新原帖确认最新状态' };
      });
      const notify = jest.fn();
      const { hook, detailKey } = await seedAndRender({
        isWritableSessionTicketCurrent: () => ticketCurrent,
        notify,
        topicDetail: unbookmarkedYaohuoTopic()
      });

      await actAndWait(() => hook.result.current.actions.favoriteOnYaohuoSite());

      expect(notify).not.toHaveBeenCalled();
      if (status === 'confirmed') {
        expect(cachedTopic(detailKey)).toMatchObject({ bookmarked: true, bookmarkId: undefined });
        expectConfirmedStaleWrite(recordedEvents, 'topic', 'favorite');
      } else expect(cachedTopic(detailKey)?.bookmarked).toBe(false);
    }
  );

  it('preserves a confirmed Discourse result when its ticket expires before apply', async () => {
    const recordedEvents = captureDiagnosticEvents();
    let ticketCurrent = true;
    const fetcher = linuxDoCsrfFetcher(
      () => {
        ticketCurrent = false;
        return Response.json(discourseReplyPost);
      },
      { prepare: false }
    );
    const notify = jest.fn();
    const { hook } = await seedAndRenderReply({
      isWritableSessionTicketCurrent: () => ticketCurrent,
      fetcher,
      notify,
      topicDetail: detailFor('linuxdo', { canCreatePost: true, polls: [] })
    });
    await changeReplyDraft(hook, 'confirmed reply');

    await submitReplyDraft(hook);

    expect(hook.result.current.topicSession.state.replyContent).toBe('confirmed reply');
    expect(notify).not.toHaveBeenCalled();
    expectConfirmedStaleWrite(recordedEvents, 'reply', 'submit');
  });

  it('rolls an optimistic interaction back when its transport fails', async () => {
    const transport = holdNodeSeekAction();
    const { hook, detailKey } = await seedAndRender();

    const { pending: interaction } = await actStart(() =>
      hook.result.current.actions.interactOnNodeSeek('upvote', detail.commentId)
    );
    await waitFor(() => expect(cachedTopic(detailKey)?.upvoted).toBe(true));
    await waitFor(() =>
      expect(
        hook.result.current.actions.decisionFor({
          action: 'like',
          interaction: 'upvote',
          target: cachedTopic(detailKey)
        })
      ).toEqual({ allowed: false, reason: 'pending' })
    );

    await actRejectAndWait(transport, () => interaction, new Error('network failed'));
    expect(cachedTopic(detailKey)?.upvoted).toBe(false);
  });

  it('does not roll an old reply snapshot over a newer target window', async () => {
    const transport = holdNodeSeekAction();
    const original = { ...editableReply, canLike: true, upvoted: false };
    const target = { ...editableReply, commentId: 150, floor: 50, author: 'target' };
    const { hook, repliesKey } = await seedAndRender({
      topicDetail: { ...detail, replyCount: 1 },
      topicReplies: [original]
    });

    const { pending: interaction } = await actStart(() =>
      hook.result.current.actions.interactOnNodeSeek('upvote', original.commentId)
    );
    await waitFor(() => expect(cachedFirstReply(repliesKey)?.upvoted).toBe(true));
    appQueryClient.setQueryData(repliesKey, {
      pages: [{ items: [target], currentPage: 5, currentOffset: 40, hasMore: false, nextPage: null }],
      pageParams: [{ kind: 'cursor', page: 5, offset: 40 }]
    });

    await actRejectAndWait(transport, () => interaction, new Error('network failed'));

    expect(cachedReplyItems(repliesKey)).toEqual([target]);
  });

  it('projects an interaction into both loaded reply orders', async () => {
    const transport = holdNodeSeekAction();
    const reply = { ...editableReply, canLike: true, upvoted: false };
    const { hook, detailKey, repliesKey } = await seedAndRender({
      topicDetail: { ...detail, replyCount: 1 },
      topicReplies: [reply]
    });
    const newestKey = forumQueryKeys.replies(detailKey, 'newest', '');
    const resetNewest = () =>
      appQueryClient.setQueryData(newestKey, {
        pages: [{ items: [reply], hasMore: false, nextPage: null }],
        pageParams: [{ kind: 'start' }]
      });
    resetNewest();
    const cancelQueries = jest.spyOn(appQueryClient, 'cancelQueries');

    const { pending: interaction } = await actStart(() =>
      hook.result.current.actions.interactOnNodeSeek('upvote', reply.commentId)
    );
    await waitFor(() => expect(cachedFirstReply(newestKey)).toMatchObject({ upvoted: true }));
    resetNewest();
    await actResolveAndWait(transport, () => interaction, { success: true, current: 37 });

    for (const key of [repliesKey, newestKey]) {
      expect(cachedFirstReply(key)).toMatchObject({ commentId: reply.commentId, upvoted: true, upvoteCount: 37 });
    }
    expect(cancelQueries).toHaveBeenCalledWith({ queryKey: newestKey, exact: true });
  });

  it('keeps the current order cache when a pending submit crosses an order change', async () => {
    const transport = holdNodeSeekAction();
    const refresh = Promise.withResolvers<'completed'>();
    const refreshTopicReplies = jest.fn(async () => refresh.promise);
    const { hook, detailKey, repliesKey } = await seedAndRenderReply({ refreshTopicReplies });
    const newestKey = forumQueryKeys.replies(detailKey, 'newest', '');
    appQueryClient.setQueryData(newestKey, {
      pages: [{ items: [{ ...editableReply, floor: 50 }], hasMore: false, nextPage: null }],
      pageParams: [{ kind: 'start' }]
    });
    await changeReplyDraft(hook, 'submitted after order change');
    const { pending: submission } = await actStart(() => hook.result.current.actions.submitReply());

    await actResolveAndWait(transport, () => Promise.resolve(), { success: true });
    await waitFor(() => expect(refreshTopicReplies).toHaveBeenCalledTimes(1));
    await act(async () => {
      hook.result.current.topicSession.commands.view.changeReplyOrder('newest');
      refresh.resolve('completed');
      await submission;
    });

    expect(refreshTopicReplies).toHaveBeenCalledTimes(1);
    expect(appQueryClient.getQueryData(newestKey)).toBeDefined();
    expect(appQueryClient.getQueryData(repliesKey)).toBeDefined();
    expect(appQueryClient.getQueryState(newestKey)?.isInvalidated).toBe(true);
    expect(appQueryClient.getQueryState(repliesKey)?.isInvalidated).toBe(true);
  });

  it('snapshots optimistic mutations only when their scoped transport starts', async () => {
    const firstTransport = Promise.withResolvers<unknown>();
    const secondTransport = Promise.withResolvers<unknown>();
    mockRunNodeSeekAction
      .mockImplementationOnce(async () => firstTransport.promise)
      .mockImplementationOnce(async () => secondTransport.promise);
    const { hook, detailKey } = await seedAndRender();
    const {
      pending: { interaction, collection }
    } = await actStart(() => ({
      interaction: hook.result.current.actions.interactOnNodeSeek('upvote', detail.commentId),
      collection: hook.result.current.actions.collectOnNodeSeekSite()
    }));

    await waitFor(() => expect(mockRunNodeSeekAction).toHaveBeenCalledTimes(1));
    expect(cachedTopic(detailKey)).toMatchObject({ upvoted: true, collected: false });

    await actRejectAndWait(firstTransport, () => interaction, new Error('first failed'));
    await waitFor(() => expect(mockRunNodeSeekAction).toHaveBeenCalledTimes(2));
    expect(cachedTopic(detailKey)).toMatchObject({ upvoted: false, collected: true });

    await actRejectAndWait(secondTransport, () => collection, new Error('second failed'));
    expect(cachedTopic(detailKey)).toMatchObject({ upvoted: false, collected: false });
  });

  const likeReads = {
    getLinuxDoInteractionConfig: async () => ({ ...testLinuxDoInteractionConfig, reactionsEnabled: false })
  };
  const readLike = () =>
    prepareReplyContent(
      { ...editableReply, floor: 1, commentId: 987654, liked: false, likeCount: 3, canLike: true },
      'linuxdo'
    );
  const linuxDoLikeTopic = (patch: Partial<TopicDetail> = {}) =>
    detailFor('linuxdo', { canLike: true, commentId: 987654, liked: true, likeCount: 4, polls: [], ...patch });

  it('cancels an existing like when canLike reflects can_undo=true and blocks when expired (P3-LD-1)', async () => {
    mockRunLinuxDoAction.mockResolvedValueOnce({ id: 987654, actions_summary: [{ id: 2, can_act: true }] });
    const notify = jest.fn();
    const { hook, detailKey } = await seedAndRender({
      notify,
      interactionReads: likeReads,
      topicDetail: linuxDoLikeTopic()
    });

    await actAndWait(() => hook.result.current.actions.reactToPost(987654));

    expect(mockRunLinuxDoAction).toHaveBeenCalledWith(
      expect.objectContaining({
        request: { path: '/post_actions/987654?post_action_type_id=2', method: 'DELETE', headers: {}, body: undefined }
      })
    );
    expect(cachedTopic(detailKey)).toMatchObject({ liked: false, likeCount: 3 });
    expect(hook.result.current.actions.actionBusy).toBe(false);
    expect(notify).not.toHaveBeenCalledWith('当前内容不允许此操作');

    mockRunLinuxDoAction.mockClear();
    const expiredNotify = jest.fn();
    const { hook: expiredHook } = await seedAndRender({
      notify: expiredNotify,
      interactionReads: likeReads,
      topicDetail: linuxDoLikeTopic({ canLike: false })
    });
    await actAndWait(() => expiredHook.result.current.actions.reactToPost(987654));
    expect(mockRunLinuxDoAction).not.toHaveBeenCalled();
    expect(expiredNotify).toHaveBeenCalledWith('当前内容不允许此操作');
  });

  it('restores an existing like when cancellation fails', async () => {
    mockRunLinuxDoAction.mockRejectedValueOnce(new Error('temporary failure'));
    const { hook, detailKey } = await seedAndRender({ interactionReads: likeReads, topicDetail: linuxDoLikeTopic() });

    await actAndWait(() => hook.result.current.actions.reactToPost(987654));

    expect(cachedTopic(detailKey)).toMatchObject({ liked: true, likeCount: 4 });
  });

  it.each([
    { status: 200, payload: { error: 'upstream timeout' } },
    { status: 200, payload: { errors: ['upstream timeout'] } },
    { status: 401, payload: { success: true } },
    { status: 401, payload: { success: true, errors: ['failed'] } },
    { status: 200, payload: { success: true, errors: ['failed'] } },
    { status: 401, payload: { id: 987654, actions_summary: [{ id: 2, acted: true }], errors: ['failed'] } },
    { status: 422, payload: { id: 987654, actions_summary: [{ id: 2, acted: true }], errors: ['failed'] } },
    { status: 200, payload: { id: 987654, actions_summary: [{ id: 2, acted: true }], errors: ['failed'] } }
  ])(
    'reconciles a conflicting linux.do like and reports expiry separately ($status, $payload)',
    async ({ status, payload }) => {
      const topic = linuxDoLikeTopic({ liked: false, likeCount: 3 });
      const onSessionExpired = jest.fn();
      const fetcher = linuxDoCsrfFetcher(() => Response.json(payload, { status }));
      const getReply = jest.fn<ReadGateway['getReply']>().mockResolvedValue(readLike());
      const { hook, detailKey } = await seedAndRender({
        topicDetail: topic,
        fetcher,
        onSessionExpired,
        interactionReads: { ...likeReads, getReply }
      });
      await actAndWait(() => hook.result.current.actions.reactToPost(987654));
      expect(onSessionExpired).toHaveBeenCalledTimes(status === 401 ? 1 : 0);
      expect(cachedTopic(detailKey)).toMatchObject({ liked: false, likeCount: 3 });
      await expectLikeVerification(hook, topic);
      await actAndWait(() => hook.result.current.actions.reactToPost(987654));
      expect(fetchPathnames(fetcher).filter((path) => path !== '/session/csrf')).toEqual(['/post_actions']);
      expect(getReply).toHaveBeenCalledTimes(1);
      expect(getReply).toHaveBeenCalledWith(
        expect.objectContaining({ source: 'linuxdo', id: '42', floor: 1 }),
        expect.anything()
      );
    }
  );

  it.each([200, 401, 403, 404, 422])(
    'requires confirmation before resending a linux.do reply with matching post and errors on HTTP %s',
    async (status) => {
      const onSessionExpired = jest.fn();
      const requestAccountRecheck = jest.fn<RequestAccountRecheck>();
      const recheck = status === 403 || status === 404;
      const fetcher = linuxDoCsrfFetcher(() =>
        Response.json(
          {
            post: { topic_id: 42, post_number: 2, id: 999 },
            errors: [recheck ? '您需要登录才能执行此操作。' : 'failed']
          },
          { status }
        )
      );
      const hook = await renderReplyActions({
        topicDetail: detailFor('linuxdo'),
        fetcher,
        onSessionExpired,
        requestAccountRecheck
      });
      const draft = plainSnapshot('待核对的回复');
      const alert = mockAlertCancel();
      await act(() => hook.result.current.topicSession.commands.composer.changeSnapshot(draft));
      await act(() => hook.result.current.actions.submitReply(draft));
      await act(() => hook.result.current.actions.submitReply(draft));
      expect(fetchPathnames(fetcher).filter((path) => path === '/posts.json')).toHaveLength(1);
      expect(onSessionExpired).toHaveBeenCalledTimes(status === 401 ? 1 : 0);
      expect(requestAccountRecheck).toHaveBeenCalledTimes(recheck ? 1 : 0);
      expect(alert).toHaveBeenCalledTimes(1);
      expect(hook.result.current.topicSession.state.replyContent).toBe(draft.markdown);
    }
  );

  it('applies a confirmed like only to the exact topic cache', async () => {
    mockRunLinuxDoAction.mockResolvedValueOnce({ id: 987654, actions_summary: [{ id: 2, acted: true }] });
    const { hook, detailKey } = await seedAndRender({
      interactionReads: likeReads,
      topicDetail: linuxDoLikeTopic({ liked: false, likeCount: 3 })
    });

    await actAndWait(() => hook.result.current.actions.reactToPost(987654));

    expect(mockRunLinuxDoAction).toHaveBeenCalledWith(
      expect.objectContaining({
        request: {
          path: '/post_actions',
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: 'id=987654&post_action_type_id=2'
        }
      })
    );
    expect(cachedTopic(detailKey)).toMatchObject({ liked: true, likeCount: 4 });
    expect(appQueryClient.getQueryState(detailKey)?.isInvalidated).toBe(false);
    expect(hook.result.current.actions.actionBusy).toBe(false);
  });

  it.each([
    ['ordinary', new Error('删除请求失败')],
    ['permission-denied', Object.assign(new Error('没有权限删除回复'), { status: 403 })]
  ])('leaves identity unchanged for %s linux.do delete failure', async (_kind, error) => {
    mockRunLinuxDoAction.mockRejectedValueOnce(error);
    const reply: Reply = { ...editableReply, canEdit: undefined, canDelete: true, contentHtml: '<p>reply</p>' };
    const onSessionExpired = jest.fn();
    const notify = jest.fn();
    mockAlertPress('删除');
    const { hook, detailKey } = await seedAndRender({
      notify,
      onSessionExpired,
      topicDetail: detailFor('linuxdo', { polls: [], replies: [reply], replyCount: 1 }),
      topicReplies: [reply]
    });

    await act(async () => {
      hook.result.current.actions.deleteReply(reply);
    });
    await waitFor(() => expect(notify).toHaveBeenCalledTimes(1));

    expect(mockRunLinuxDoAction).toHaveBeenCalledTimes(1);
    expect(onSessionExpired).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(error.message);
    expect(cachedTopic(detailKey)?.replies).toEqual([reply]);
  });

  it('applies a Yaohuo favorite without global busy state', async () => {
    const transport = Promise.withResolvers<YaohuoActionResult>();
    mockRunYaohuoAction.mockImplementationOnce(async () => transport.promise);
    const notify = jest.fn();
    const { hook, detailKey } = await seedAndRender({ notify, topicDetail: unbookmarkedYaohuoTopic() });

    const { pending: favorite } = await actStart(() => hook.result.current.actions.favoriteOnYaohuoSite());
    await waitFor(() => expect(mockRunYaohuoAction).toHaveBeenCalledTimes(1));
    expect(hook.result.current.actions.actionBusy).toBe(false);
    expect(cachedTopic(detailKey)?.bookmarked).toBe(true);

    await actResolveAndWait(transport, () => favorite, { status: 'confirmed', message: '收藏成功', favoriteId: 987 });
    expect(mockRunYaohuoAction).toHaveBeenCalledWith(
      expect.objectContaining({
        request: expect.objectContaining({
          method: 'POST',
          path: '/bbs/Share.aspx?format=json',
          body: 'action=fav&siteid=1000&classid=177&id=42'
        })
      })
    );
    expect(cachedTopic(detailKey)).toMatchObject({ bookmarked: true, bookmarkId: 987 });
    expect(notify).toHaveBeenCalledWith('收藏已提交');
    expect(readManagedCookieHeader).not.toHaveBeenCalled();
  });

  it('rechecks an unconfirmed Yaohuo favorite without sending another write', async () => {
    const receipt = Promise.withResolvers<YaohuoActionResult>();
    const fetcher = preparedFetcher(() => new Response('{}'));
    mockRunYaohuoAction.mockImplementationOnce(async ({ fetcher: actionFetcher }) => {
      await actionFetcher!('https://www.yaohuo.me/bbs/Share.aspx?format=json', {
        method: 'POST',
        body: 'action=fav&siteid=1000&classid=177&id=42'
      });
      return receipt.promise;
    });
    const yaohuoDetail = unbookmarkedYaohuoTopic();
    const notify = jest.fn();
    const getTopic = jest
      .fn<ReadGateway['getTopic']>()
      .mockResolvedValueOnce(
        prepareTopicContent({ ...yaohuoDetail, source: 'linuxdo', bookmarked: true, bookmarkId: 88 })
      )
      .mockResolvedValue(prepareTopicContent({ ...yaohuoDetail, bookmarked: true, bookmarkId: 987 }));
    const { hook, detailKey } = await seedAndRender({
      fetcher,
      notify,
      topicDetail: yaohuoDetail,
      interactionReads: { getTopic }
    });
    const { pending: first } = await actStart(() => hook.result.current.actions.favoriteOnYaohuoSite());
    await waitForState(() =>
      expect(hook.result.current.actions.decisionFor({ action: 'bookmark' }).reason).toBe('pending')
    );
    await act(async () => {
      receipt.resolve({ status: 'unknown', message: '操作结果无法确认，请刷新原帖核对' });
      await first;
      expect(notify).toHaveBeenCalledWith('收藏结果待核对。再次点击可读取原站状态。');
      expect(cachedTopic(detailKey)?.bookmarked).toBe(false);
      await hook.result.current.actions.favoriteOnYaohuoSite();
    });

    expectCalledOnce({ fetcher, getTopic });
    expect(getTopic).toHaveBeenCalledWith({ source: 'yaohuo', id: yaohuoDetail.id, topic: yaohuoDetail });
    expect(notify).toHaveBeenCalledWith('妖火仍未确认原站收藏状态');
    expect(cachedTopic(detailKey)?.bookmarked).toBe(false);
    await act(() => hook.result.current.actions.favoriteOnYaohuoSite());
    expect(getTopic).toHaveBeenCalledTimes(2);
    expectCalledOnce({ fetcher, mockRunYaohuoAction });
    expect(cachedTopic(detailKey)).toMatchObject({ bookmarked: true, bookmarkId: 987 });
    expect(notify).toHaveBeenCalledWith('已核对原站收藏状态');
  });

  it('cancels a Yaohuo favorite and clears the visible state', async () => {
    mockRunYaohuoAction.mockResolvedValueOnce({ status: 'confirmed', message: '已取消收藏' });
    const notify = jest.fn();
    const { hook, detailKey } = await seedAndRender({
      notify,
      topicDetail: detailFor('yaohuo', { bookmarked: true, bookmarkId: 987, categoryId: '177', polls: [] })
    });

    await actAndWait(() => hook.result.current.actions.favoriteOnYaohuoSite());

    expect(mockRunYaohuoAction).toHaveBeenCalledWith(
      expect.objectContaining({
        request: {
          method: 'POST',
          path: '/bbs/favlist.aspx',
          headers: { accept: '*/*', 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8' },
          body: 'action=delete&siteid=1000&favtypeid=0&id=987&ajax=1'
        }
      })
    );
    expect(cachedTopic(detailKey)).toMatchObject({ bookmarked: false });
    expect(cachedTopic(detailKey)?.bookmarkId).toBeUndefined();
    expect(notify).toHaveBeenCalledWith('已取消收藏');
    expect(readManagedCookieHeader).not.toHaveBeenCalled();
  });

  it('rechecks a parsed linux.do reply login failure once and preserves the failed draft', async () => {
    const fetcher = linuxDoCsrfFetcher(
      () => jsonTextResponse({ errors: ['您需要登录才能执行此操作。'] }, { status: 403 }),
      { prepare: false, csrf: 'token' }
    );
    const requestAccountRecheck = jest.fn<RequestAccountRecheck>();
    const onSessionExpired = jest.fn();
    const showLinuxDoVerification = jest.fn();
    const notify = jest.fn();
    const { hook } = await seedAndRenderReply({
      fetcher,
      requestAccountRecheck,
      onSessionExpired,
      showLinuxDoVerification,
      notify,
      topicDetail: detailFor('linuxdo', { polls: [] })
    });
    await changeReplyDraft(hook, 'reply draft');
    await submitReplyDraft(hook);
    expect(requestAccountRecheck).toHaveBeenCalledTimes(1);
    expect(requestAccountRecheck).toHaveBeenCalledWith(
      'linuxdo',
      initialForumSessionEpochs.linuxdo,
      expect.stringMatching(/^trace-/)
    );
    expect(fetcher).toHaveBeenCalledTimes(2);
    expectNoCalls({ onSessionExpired, showLinuxDoVerification });
    expect(notify).toHaveBeenCalledWith('您需要登录才能执行此操作。');
    expect(hook.result.current.canReplyAtRender).toBe(true);
    expect(hook.result.current.topicSession.state.replyContent).toBe('reply draft');
  });

  it.each(['same session', 'replacement session'])(
    'reports a late bookmark 401 after blur for the %s',
    async (mode) => {
      const onSessionExpired = jest.fn();
      const notify = jest.fn();
      const response = Promise.withResolvers<Response>();
      const fetcher = linuxDoCsrfFetcher(() => response.promise);
      const { hook } = await seedAndRender({
        topicDetail: detailFor('linuxdo', { bookmarked: false }),
        fetcher,
        notify,
        onSessionExpired
      });
      const { pending } = await actStart(() => hook.result.current.actions.bookmarkOnDiscourseSite());
      await waitFor(() => expect(fetcher.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(true));
      await hook.rerender({
        active: false,
        sessionEpochs:
          mode === 'same session'
            ? initialForumSessionEpochs
            : epochsWith({ linuxdo: initialForumSessionEpochs.linuxdo + 1 })
      });
      await actResolveAndWait(response, () => pending, new Response('{"errors":["请先登录"]}', { status: 401 }));
      if (mode === 'same session')
        expect(onSessionExpired).toHaveBeenCalledWith('linuxdo', initialForumSessionEpochs.linuxdo);
      else expect(onSessionExpired).not.toHaveBeenCalled();
      expect(notify).not.toHaveBeenCalled();
    }
  );

  it.each([401, 403])('only expires a write ticket on 401 and never replays HTTP %i', async (status) => {
    const fetcher = jest.fn(
      async () => new Response(status === 401 ? '<html>login</html>' : '<html>forbidden</html>', { status })
    );
    mockRunNodeSeekAction.mockImplementationOnce(async ({ fetcher: request }) => {
      const response = await request!('https://www.nodeseek.com/api/attendance');
      if (response.status === 403) throw Object.assign(new Error('没有权限执行该操作'), { status: response.status });
      return { success: true };
    });
    const onSessionExpired = jest.fn();
    const { hook } = await seedAndRenderReply({ fetcher, onSessionExpired });
    await changeReplyDraft(hook, 'reply body');
    await submitReplyDraft(hook);
    expectCalledOnce({ fetcher, mockRunNodeSeekAction });
    expect(onSessionExpired).toHaveBeenCalledTimes(status === 401 ? 1 : 0);
    if (status === 401) expect(onSessionExpired).toHaveBeenCalledWith('nodeseek', initialForumSessionEpochs.nodeseek);
  });

  it.each([
    ['ordinary', new Error('网络请求失败')],
    ['permission-denied', Object.assign(new Error('没有权限执行该操作'), { status: 403 })],
    ['login hint', Object.assign(new Error('NodeSeek 登录已失效'), { loginRequired: true, source: 'nodeseek' })]
  ])('leaves identity unchanged for %s NodeSeek failure', async (_kind, error) => {
    mockRunNodeSeekAction.mockRejectedValueOnce(error);
    const onSessionExpired = jest.fn();
    const notify = jest.fn();
    const { hook } = await seedAndRenderReply({ notify, onSessionExpired });
    await changeReplyDraft(hook, 'reply body');

    await actAndWait(() => expect(hook.result.current.actions.submitReply()).resolves.toBeUndefined());

    expect(mockRunNodeSeekAction).toHaveBeenCalledTimes(1);
    expect(onSessionExpired).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(error.message);
  });

  it.each([
    ['unknown result', { status: 'unknown', message: '请刷新原帖确认最新状态' } as const],
    ['ordinary', new Error('网络请求失败')],
    ['permission-denied', Object.assign(new Error('没有权限执行该操作'), { status: 403 })],
    [
      'expiry hint',
      Object.assign(new Error('妖火登录已失效'), { loginRequired: true, reason: 'expired', source: 'yaohuo' })
    ],
    [
      'verification hint',
      Object.assign(new Error('请回到妖火原站完成登录确认'), {
        loginRequired: true,
        reason: 'verification',
        source: 'yaohuo'
      })
    ]
  ])('leaves identity unchanged for %s Yaohuo failure', async (_kind, error) => {
    if (error instanceof Error) mockRunYaohuoAction.mockRejectedValueOnce(error);
    else mockRunYaohuoAction.mockResolvedValueOnce(error);
    const onSessionExpired = jest.fn();
    const notify = jest.fn();
    const { hook, detailKey } = await seedAndRender({
      notify,
      onSessionExpired,
      topicDetail: unbookmarkedYaohuoTopic()
    });

    await actAndWait(() => hook.result.current.actions.favoriteOnYaohuoSite());

    expect(mockRunYaohuoAction).toHaveBeenCalledTimes(1);
    expect(onSessionExpired).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(error.message);
    expect(cachedTopic(detailKey)?.bookmarked).toBe(false);
  });

  it.each([
    ['ordinary', new Error('网络请求失败')],
    ['permission-denied', Object.assign(new Error('没有权限执行该操作'), { status: 403 })]
  ])('leaves identity unchanged for %s linux.do failure', async (_kind, error) => {
    mockRunLinuxDoAction.mockRejectedValueOnce(error);
    const onSessionExpired = jest.fn();
    const notify = jest.fn();
    const { hook } = await seedAndRenderReply({
      notify,
      onSessionExpired,
      topicDetail: detailFor('linuxdo', { canCreatePost: true, polls: [] })
    });
    await changeReplyDraft(hook, 'reply body');
    await submitReplyDraft(hook);

    expect(mockRunLinuxDoAction).toHaveBeenCalledTimes(1);
    expect(onSessionExpired).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(error.message);
  });

  it('leaves identity unchanged for a typed linux.do login hint', async () => {
    mockRunLinuxDoAction.mockRejectedValueOnce(
      Object.assign(new Error('linux.do 登录已失效'), { loginRequired: true, source: 'linuxdo' })
    );
    const onSessionExpired = jest.fn();
    const showLinuxDoLogin = jest.fn();
    const verify = jest.fn();
    const { hook } = await seedAndRenderReply({
      openLogin: showLinuxDoLogin,
      showLinuxDoVerification: verify,
      onSessionExpired,
      topicDetail: detailFor('linuxdo', { canCreatePost: true, polls: [] })
    });
    await changeReplyDraft(hook, 'reply body');

    await actAndWait(() => expect(hook.result.current.actions.submitReply()).resolves.toBeUndefined());

    expect(onSessionExpired).not.toHaveBeenCalled();
    expect(showLinuxDoLogin).toHaveBeenCalledWith('linuxdo', 'linux.do 登录已失效');
    expect(verify).not.toHaveBeenCalled();
    expect(mockRunLinuxDoAction).toHaveBeenCalledTimes(1);
  });

  it('opens website verification for a blocked linux.do reply without expiring the identity', async () => {
    mockRunLinuxDoAction.mockRejectedValueOnce(
      Object.assign(new Error('linux.do 需要完成 Cloudflare 验证'), { reason: 'cloudflare', source: 'linuxdo' })
    );
    const onSessionExpired = jest.fn();
    const openLogin = jest.fn();
    const verify = jest.fn();
    const notify = jest.fn();
    const { hook } = await seedAndRenderReply({
      openLogin,
      showLinuxDoVerification: verify,
      notify,
      onSessionExpired,
      topicDetail: detailFor('linuxdo', { canCreatePost: true, polls: [] })
    });
    await changeReplyDraft(hook, 'reply body');
    await submitReplyDraft(hook);

    expect(mockRunLinuxDoAction).toHaveBeenCalledTimes(1);
    expectNoCalls({ onSessionExpired, openLogin });
    expect(verify).toHaveBeenCalledTimes(1);
    expect(verify).toHaveBeenCalledWith(
      'linux.do 需要完成 Cloudflare 验证',
      expect.objectContaining({ kind: 'website', isCurrent: expect.any(Function) })
    );
    expect(notify).not.toHaveBeenCalled();
  });

  describe.each(['nodeseek', 'yaohuo'] as const)('%s write failure ownership', (source) => {
    it.each([
      { stale: false, reason: 'http-401' },
      { stale: true, reason: 'http-401' },
      { stale: true, reason: 'expired' }
    ])('handles $reason with stale=$stale', async ({ stale, reason }) => {
      let ticketCurrent = true;
      const transport = Promise.withResolvers<never>();
      const run = source === 'nodeseek' ? mockRunNodeSeekAction : mockRunYaohuoAction;
      run.mockImplementationOnce(() => transport.promise);
      const onSessionExpired = jest.fn();
      const notify = jest.fn();
      const { hook, detailKey } = await seedAndRender({
        topicDetail: source === 'nodeseek' ? detail : unbookmarkedYaohuoTopic(),
        isWritableSessionTicketCurrent: () => ticketCurrent,
        onSessionExpired,
        notify
      });
      if (source === 'nodeseek') {
        await act(() => hook.result.current.topicSession.commands.composer.toggle(true));
        await changeReplyDraft(hook, 'reply body');
      }
      const { pending: action } = await actStart(() => {
        const { actions } = hook.result.current;
        return source === 'nodeseek' ? actions.submitReply() : actions.favoriteOnYaohuoSite();
      });
      await waitFor(() => expect(run).toHaveBeenCalledTimes(1));
      ticketCurrent = !stale;
      await actRejectAndWait(
        transport,
        () => action,
        Object.assign(new Error('登录已失效'), { loginRequired: true, source, reason })
      );
      if (stale) {
        expectNoCalls({ onSessionExpired, notify });
      } else {
        expect(onSessionExpired).toHaveBeenCalledTimes(1);
        expect(onSessionExpired).toHaveBeenCalledWith(source, initialForumSessionEpochs[source]);
        expect(notify).toHaveBeenCalledWith('登录已失效');
      }
      if (source === 'yaohuo') expect(cachedTopic(detailKey)?.bookmarked).toBe(false);
      else expect(hook.result.current.topicSession.state.replyContent).toBe('reply body');
    });
  });

  it.each([
    { action: 'vote', change: 'account' },
    { action: 'delete reply', change: 'account' },
    { action: 'delete boost', change: 'account' },
    { action: 'delete reply', change: 'stack has moved' },
    { action: 'lock', change: 'reauthenticated' },
    { action: 'vote', change: 'left and returned' },
    { action: 'vote', change: 'unmounted' },
    { action: 'delete reply', change: 'dismissed' },
    { action: 'vote', change: 'other source account' }
  ] as const)('revalidates the $action confirmation after $change', async ({ action, change }) => {
    const dialogs = await render(<AppDialogHost />);
    const alert = jest.spyOn(AppDialog, 'show');
    const source = action === 'vote' || action === 'lock' ? 'nodeseek' : 'linuxdo';
    const boostId = 44;
    const reply: Reply = {
      ...editableReply,
      canDelete: true,
      siteExtension: {
        boostCount: 1,
        boosts: [
          {
            id: boostId,
            user: { source: 'linuxdo', username: 'fixture', url: 'https://linux.do/u/fixture' },
            content: [{ text: 'fixture boost' }],
            canDelete: true
          }
        ]
      }
    };
    const topic = detailFor(source, {
      polls: action === 'vote' ? [poll] : action === 'lock' ? [ownedNodeSeekPoll] : [],
      replies: [reply]
    });
    const initialViews =
      action === 'lock' ? nodeSeekLoggedInViewModels() : projectTestAccountSessions(loggedInStates(source));
    let sessionEpochs = initialForumSessionEpochs;
    let identityKey = `${source}:${initialViews[source].currentUser!.id}`;
    let stackFocused = true;
    const ensureWritableSession = jest.fn(async (requested: ActionSource) => ({
      source: requested,
      identityKey,
      sessionEpoch: sessionEpochs[requested]
    }));
    const { hook } = await seedAndRender({
      ensureWritableSession,
      isRouteFocused: () => stackFocused,
      isWritableSessionTicketCurrent: (ticket) =>
        ticket.sessionEpoch === sessionEpochs[ticket.source] && ticket.identityKey === identityKey,
      topicDetail: topic,
      topicReplies: [reply],
      siteSessionViewModels: initialViews
    });
    let unmounted = false;
    try {
      await act(async () => {
        const actions = hook.result.current.actions;
        if (action === 'vote') await actions.votePoll(poll, ['1']);
        else if (action === 'lock') await actions.lockNodeSeekPoll(ownedNodeSeekPoll);
        else if (action === 'delete reply') actions.deleteReply(reply);
        else actions.deleteBoost(reply.commentId!, boostId);
      });
      const confirm = alert.mock.calls[0]?.[2]?.find((button) => button.style === 'destructive')?.onPress;
      expect(confirm).toBeDefined();
      expect(dialogs.getByTestId('app-dialog')).toBeTruthy();
      expect(ensureWritableSession).not.toHaveBeenCalled();

      if (change === 'unmounted') {
        await hook.unmount();
        unmounted = true;
      } else if (change === 'left and returned') {
        await rerenderActive(hook, false);
        await rerenderActive(hook, true);
      } else if (change === 'stack has moved') {
        stackFocused = false;
      } else if (change === 'dismissed') {
        await act(() => AppDialog.dismiss());
      } else {
        const changedSource = change === 'other source account' ? 'linuxdo' : source;
        sessionEpochs = { ...sessionEpochs, [changedSource]: 1 };
        const siteSessionViewModels =
          change === 'account'
            ? {
                ...initialViews,
                [source]: { ...initialViews[source], currentUser: { ...initialViews[source].currentUser!, id: '456' } }
              }
            : initialViews;
        if (change === 'account') identityKey = `${source}:456`;
        seedTopicCache(topic, [reply], sessionEpochs);
        await hook.rerender({ sessionEpochs, siteSessionViewModels, topicDetail: { ...topic } });
      }
      const allowed = change === 'other source account';
      if (allowed) expect(dialogs.getByTestId('app-dialog')).toBeTruthy();
      else if (change !== 'stack has moved') expect(dialogs.queryByTestId('app-dialog')).toBeNull();
      await act(async () => confirm?.());
      expect({
        ticketRequests: ensureWritableSession.mock.calls.length,
        nodeSeekWrites: mockRunNodeSeekAction.mock.calls.length,
        linuxDoWrites: mockRunLinuxDoAction.mock.calls.length
      }).toEqual({ ticketRequests: allowed ? 1 : 0, nodeSeekWrites: allowed ? 1 : 0, linuxDoWrites: 0 });
    } finally {
      if (!unmounted) await hook.unmount();
      alert.mockRestore();
    }
  });

  it.each(['bookmark', 'vote'] as const)(
    'distinguishes a failed prerequisite from a dispatched linux.do %s',
    async (action) => {
      const receipts = observeReceipts();
      const target = { ...poll, postId: '987654', name: 'choice' };
      const topic = detailFor('linuxdo', { commentId: 987654, bookmarked: false, polls: [target] });
      const getTopic = jest.fn<ReadGateway['getTopic']>().mockResolvedValue(prepareTopicContent(topic));
      let prepareFailed = false;
      let writes = 0;
      let reads = 0;
      mockRunLinuxDoAction.mockImplementation(runLinuxDoActionActual);
      const fetcher = jest.fn<typeof fetch>(async (input, init) => {
        const path = new URL(String(input)).pathname;
        if (path === '/session/csrf') {
          if (prepareFailed) return Response.json({ csrf: 'fixture' });
          prepareFailed = true;
          throw new Error('offline');
        }
        if (init?.method === 'GET') {
          reads++;
          return Response.json({
            id: 987654,
            topic_id: 42,
            polls: [
              {
                id: 81,
                name: 'choice',
                options: [
                  { id: '1', html: 'A' },
                  { id: '2', html: 'B' }
                ]
              }
            ]
          });
        }
        prepareRequestToSend(init);
        writes++;
        throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      });
      const { hook } = await seedAndRender({ topicDetail: topic, fetcher, interactionReads: { getTopic } });
      const submit = () =>
        actAndWait(() =>
          action === 'bookmark'
            ? hook.result.current.actions.bookmarkOnDiscourseSite()
            : hook.result.current.actions.votePoll(target, ['1'])
        );
      await submit();
      expect(writes).toBe(0);
      expect(receipts[0]?.receipt).toBe('not-sent');
      await submit();
      expect(receipts[1]?.receipt).toBe('uncertain');
      expect(hook.result.current.actions.decisionFor({ action, poll: target }).reason).toBe('verify');
      await submit();
      expect(writes).toBe(1);
      expect(reads + getTopic.mock.calls.length).toBe(1);
      expect(receipts[2]?.receipt).toBe('checked');
    }
  );

  it('reports a failed file selection as not sent without leaving an upload warning', async () => {
    const receipts = observeReceipts();
    mockGetDocument.mockRejectedValueOnce(new Error('picker failed'));
    const fetcher = jest.fn<typeof fetch>();
    const hook = await renderReplyActions({ topicDetail: detailFor('linuxdo'), fetcher });
    await actAndWait(() => hook.result.current.actions.uploadReplyImageMarkup());
    expect(fetcher).not.toHaveBeenCalled();
    expect(receipts[0]?.receipt).toBe('not-sent');
    expect(hook.result.current.actions.replyUploadUncertain).toBe(false);
  });

  it.each(
    (['bookmark', 'like', 'vote'] as const).flatMap((action) => [200, 422].map((status) => ({ action, status })))
  )(
    'requires a matching linux.do $action receipt after a $status rejection and reconciles an empty response without another write',
    async ({ action, status }) => {
      mockRunLinuxDoAction.mockImplementation(runLinuxDoActionActual);
      const targetPoll = { ...poll, name: 'choice', postId: '987654', voted: false };
      const topic = detailFor('linuxdo', {
        commentId: 987654,
        canLike: true,
        liked: false,
        likeCount: 3,
        bookmarked: false,
        polls: [targetPoll]
      });
      const notify = jest.fn();
      const getTopic = jest.fn<ReadGateway['getTopic']>().mockResolvedValue(prepareTopicContent(topic));
      let writes = 0;
      let reads = 0;
      const fetcher = jest.fn<typeof fetch>(async (input, init) => {
        const path = new URL(String(input)).pathname;
        if (path === '/session/csrf') return Response.json({ csrf: 'local-test' });
        if (path === '/posts/987654.json' && init?.method === 'GET') {
          reads++;
          return Response.json({
            id: 987654,
            topic_id: 42,
            like_count: 3,
            actions_summary: [{ id: 2, can_act: true }],
            polls: [
              {
                id: 81,
                name: 'choice',
                options: [
                  { id: '1', html: 'One' },
                  { id: '2', html: 'Two' }
                ]
              }
            ]
          });
        }
        if (init?.method === 'POST' || init?.method === 'PUT') {
          prepareRequestToSend(init);
          writes++;
          return writes === 1
            ? Response.json({ success: false, errors: ['原站已拒绝'] }, { status })
            : new Response('');
        }
        throw new Error('unexpected request');
      });
      const getReply = jest.fn<ReadGateway['getReply']>().mockResolvedValue(readLike());
      const options = { topicDetail: topic, notify, fetcher, interactionReads: { ...likeReads, getTopic, getReply } };
      let { hook, detailKey } = await seedAndRender(options);
      const submit = (choices = ['1']) => {
        const actions = hook.result.current.actions;
        if (action === 'like') return actions.reactToPost(987654);
        if (action === 'bookmark') return actions.bookmarkOnDiscourseSite();
        return actions.votePoll(targetPoll, choices);
      };
      const expectUnchanged = () =>
        expect(cachedTopic(detailKey)).toMatchObject({
          bookmarked: false,
          liked: false,
          likeCount: 3,
          polls: [{ voted: false }]
        });
      await actAndWait(() => submit());
      expect(writes).toBe(1);
      expectUnchanged();
      expect(notify).toHaveBeenCalledTimes(1);
      expect(notify).toHaveBeenCalledWith('原站已拒绝');
      await actAndWait(() => submit());
      expect(writes).toBe(2);
      expectUnchanged();
      expect(notify).toHaveBeenCalledWith(expect.stringContaining(action === 'like' ? '请先核对' : '待核对'));
      const decision = () =>
        hook.result.current.actions.decisionFor({
          action,
          ...(action === 'vote' ? { poll: targetPoll } : action === 'like' ? { target: topic } : {})
        }).reason;
      await waitFor(() => expect(decision()).toBe('verify'));
      await hook.unmount();
      await act(async () => {
        removeUnconfirmedForumSourceQueries('linuxdo', appQueryClient);
        seedTopicCache(topic);
      });
      const views = projectTestAccountSessions(loggedInStates('linuxdo'));
      for (const scope of [
        { topicDetail: { ...topic, id: '43' } },
        { sessionEpochs: epochsWith({ linuxdo: initialForumSessionEpochs.linuxdo + 1 }) },
        {
          siteSessionViewModels: {
            ...views,
            linuxdo: { ...views.linuxdo, currentUser: { ...views.linuxdo.currentUser!, id: 'other' } }
          }
        }
      ]) {
        hook = await renderActions({ ...options, ...scope });
        expect(decision()).not.toBe('verify');
        await hook.unmount();
      }
      hook = await renderActions(options);
      expect(decision()).toBe('verify');
      await actAndWait(() => submit([]));
      expect(writes).toBe(2);
      expect(
        action === 'bookmark' ? getTopic.mock.calls.length : action === 'like' ? getReply.mock.calls.length : reads
      ).toBe(1);
      expectUnchanged();
      await waitFor(() => expect(decision()).not.toBe('verify'));
    }
  );

  it('does not publish a late bookmark check failure on the next route', async () => {
    const notify = jest.fn();
    let focused = true;
    const getTopic = jest.fn<ReadGateway['getTopic']>().mockImplementationOnce(async () => {
      focused = false;
      throw new Error('未能核对收藏');
    });
    const { hook } = await seedAndRender({
      topicDetail: detailFor('linuxdo', { bookmarked: undefined }),
      isRouteFocused: () => focused,
      notify,
      interactionReads: { getTopic }
    });
    await actAndWait(() => hook.result.current.actions.bookmarkOnDiscourseSite());
    expect(getTopic).toHaveBeenCalledTimes(1);
    expect(notify).not.toHaveBeenCalled();
  });

  it('handles linux.do Post-only, valid Topic, and incomplete Topic bookmarks without unsafe writes (#5)', async () => {
    // 1) Post-only bookmark -> Topic is unbookmarked, allows POST /bookmarks.json
    mockRunLinuxDoAction.mockResolvedValueOnce({ id: 777 });
    const { hook: hookAdd, detailKey: unbookmarkedKey } = await seedAndRender({
      topicDetail: detailFor('linuxdo', { bookmarked: false, bookmarkId: undefined })
    });
    expect(hookAdd.result.current.actions.decisionFor({ action: 'bookmark' })).toEqual({
      allowed: true,
      reason: 'allowed'
    });
    await actAndWait(() => hookAdd.result.current.actions.bookmarkOnDiscourseSite());
    expect(mockRunLinuxDoAction).toHaveBeenCalledWith(
      expect.objectContaining({ request: expect.objectContaining({ path: '/bookmarks.json', method: 'POST' }) })
    );
    expect(cachedTopic(unbookmarkedKey)).toMatchObject({ bookmarked: true, bookmarkId: 777 });

    // 2) Valid Topic bookmark -> allows DELETE /bookmarks/:id.json
    mockRunLinuxDoAction.mockClear();
    mockRunLinuxDoAction.mockResolvedValueOnce({ success: 'OK' });
    const { hook: hookWithId, detailKey: withIdKey } = await seedAndRender({
      topicDetail: detailFor('linuxdo', { bookmarked: true, bookmarkId: 777 })
    });
    expect(hookWithId.result.current.actions.decisionFor({ action: 'bookmark' })).toEqual({
      allowed: true,
      reason: 'allowed'
    });
    await actAndWait(() => hookWithId.result.current.actions.bookmarkOnDiscourseSite());
    expect(mockRunLinuxDoAction).toHaveBeenCalledWith(
      expect.objectContaining({ request: expect.objectContaining({ path: '/bookmarks/777.json', method: 'DELETE' }) })
    );
    expect(cachedTopic(withIdKey)).toMatchObject({ bookmarked: false, bookmarkId: undefined });

    const checks = captureDiagnosticEvents();
    // 3) Incomplete Topic bookmark (bookmarked=true without bookmarkId) -> verify state, 0 writes, read-only reconcile
    mockRunLinuxDoAction.mockClear();
    const notify = jest.fn();
    const getTopic = jest
      .fn<ReadGateway['getTopic']>()
      .mockResolvedValueOnce(prepareTopicContent(detailFor('linuxdo', { bookmarked: true, bookmarkId: undefined })))
      .mockResolvedValueOnce(prepareTopicContent(detailFor('linuxdo', { bookmarked: true, bookmarkId: 777 })));
    const { hook: hookMissingId, detailKey: missingIdKey } = await seedAndRender({
      topicDetail: detailFor('linuxdo', { bookmarked: true, bookmarkId: undefined }),
      notify,
      interactionReads: { getTopic }
    });
    expect(hookMissingId.result.current.actions.decisionFor({ action: 'bookmark' })).toEqual({
      allowed: true,
      reason: 'verify'
    });

    await actAndWait(() => hookMissingId.result.current.actions.bookmarkOnDiscourseSite());
    expect(mockRunLinuxDoAction).not.toHaveBeenCalled();
    expect(getTopic).toHaveBeenCalledTimes(1);
    expect(cachedTopic(missingIdKey)).toMatchObject({ bookmarked: true, bookmarkId: undefined });

    await actAndWait(() => hookMissingId.result.current.actions.bookmarkOnDiscourseSite());
    expect(mockRunLinuxDoAction).not.toHaveBeenCalled();
    expect(getTopic).toHaveBeenCalledTimes(2);
    expect(cachedTopic(missingIdKey)).toMatchObject({ bookmarked: true, bookmarkId: 777 });
    expect(checks).toContainEqual(expect.objectContaining({ phase: 'finish', outcome: 'success' }));
    expect(checks.some((event) => event.serverConfirmed)).toBe(false);
    expect(notify).toHaveBeenCalledWith('已核对原站收藏状态');
  });

  it('enforces cached category warden_min_post_length before dispatching a linux.do reply (P3-LD-2)', async () => {
    await getLinuxDoCategories({
      linuxDoAccess: { categoryCacheScope: `authenticated:${initialForumSessionEpochs.linuxdo}` },
      fetcher: async () =>
        Response.json({
          categories: [{ id: 4, name: '技术', custom_fields: { warden_min_post_length: '12' } }]
        })
    });
    const notify = jest.fn();
    mockRunLinuxDoAction.mockClear();
    const { hook } = await seedAndRenderReply({
      topicDetail: detailFor('linuxdo', { categoryId: '4', canCreatePost: true, isPrivateMessage: false }),
      notify
    });
    await changeReplyDraft(hook, '太短了');
    await submitReplyDraft(hook);
    expect(notify).toHaveBeenCalledWith('此版块回复至少需要 12 个字符');
    expect(mockRunLinuxDoAction).not.toHaveBeenCalled();
    expect(hook.result.current.topicSession.state.replyContent).toBe('太短了');
  });

  it('reports Yaohuo session expiration on HTTP 401 in searchReplyMentions without expiring on login HTML or stale tickets', async () => {
    const onSessionExpired = jest.fn();
    const deferred = Promise.withResolvers<Response>();
    const fetcher = jest
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ success: false, error: '请先登录' }, { status: 401 }))
      .mockResolvedValueOnce(
        new Response('<title>访问验证</title>', { status: 200, headers: { 'content-type': 'text/html' } })
      )
      .mockImplementationOnce(async () => deferred.promise);
    const hook = await renderActions({
      fetcher,
      onSessionExpired,
      sessionEpochs: epochsWith({ yaohuo: 3 }),
      topicDetail: detailFor('yaohuo', { categoryId: '177', polls: [] })
    });

    await actAndWait(() =>
      expect(hook.result.current.actions.yaohuoEditor.onLoadYaohuoMentions('alice')).rejects.toMatchObject({
        status: 401,
        reason: 'http-401'
      })
    );
    expect(onSessionExpired).toHaveBeenCalledTimes(1);
    expect(onSessionExpired).toHaveBeenCalledWith('yaohuo', 3);

    await actAndWait(() =>
      expect(hook.result.current.actions.yaohuoEditor.onLoadYaohuoMentions('alice')).rejects.toMatchObject({
        source: 'yaohuo',
        loginRequired: true
      })
    );
    expect(onSessionExpired).toHaveBeenCalledTimes(1);

    const { pending: stalePending } = await actStart(() =>
      hook.result.current.actions.yaohuoEditor.onLoadYaohuoMentions('alice')
    );
    await hook.rerender({ sessionEpochs: epochsWith({ yaohuo: 4 }) });
    await actResolveAndWait(
      deferred,
      () => expect(stalePending).rejects.toMatchObject({ status: 401, reason: 'http-401' }),
      Response.json({ success: false, error: '请先登录' }, { status: 401 })
    );
    expect(onSessionExpired).toHaveBeenCalledTimes(1);
  });
});
