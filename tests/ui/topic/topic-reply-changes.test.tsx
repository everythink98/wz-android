import './topicPollJournalFixture';
import { linuxDoUploadRuleResponse } from '../../helpers/linuxDoComposerResponses';
import {
  mockGetDocument,
  mockUploadNodeSeekReplyImage,
  mockCurrentNodeImageGeneration,
  pickedFileResult,
  mockNextPngPick
} from './topicUploadFixture';
import { queryPlan } from '../../helpers/readPlans';
import { acceptSubmission } from './replySnapshot';
import { renderTopicController, waitForReplies, type TestGetReplies } from './topicReadFixture';
import {
  mockRunNodeSeekAction,
  runNodeSeekActionActual,
  mockRunYaohuoAction,
  runYaohuoActionActual,
  mockRunLinuxDoAction,
  editableReply,
  loggedInStates,
  snapshotWithNodeSeekPoll,
  mockAlertPress,
  mockAlertCancel,
  captureAlert,
  epochsWith,
  preparedFetcher,
  linuxDoCsrfFetcher,
  cachedTopic,
  cachedReplyItems,
  cachedFirstReply,
  fetchPathnames,
  detailFor,
  renderActions,
  type ActionsHook,
  seedAndRenderReply,
  seedAndRender,
  rerenderActive,
  changeReplyDraft,
  editReplyDraft,
  submitReplyDraft,
  seedTopicCache,
  observeWriteCaches,
  setupTopicActions
} from './topicActionsFixture';
import { jsonResponse, jsonTextResponse } from '../../helpers/jsonResponse';
import { yaohuoDeletePage } from '../../helpers/yaohuoReplyDelete';
import { captureDiagnosticEvents } from '../../helpers/diagnosticEvents';
import { projectTestAccountSessions } from '../../helpers/accountSessions';
import { describe, expect, it, jest } from '@jest/globals';
import { focusManager } from '@tanstack/react-query';
import { AppDialog, attachDialogHost, type DialogRequest } from '@/ui/controls/appDialog';
import { act, waitFor } from '@testing-library/react-native';
import { waitForState, actStart, actAndWait, actResolveAndWait } from '../../helpers/actAndWait';
import * as DocumentPicker from 'expo-document-picker';
import type { ReadGateway } from '@/sources/readGateway';
import { useTopicActionsController } from '@/features/topic/actions/useTopicActionsController';
import { appQueryClient, forumQueryKeys } from '@/platform/query/serverState';
import { forumWrites } from '../../../src/forum/forumWrites';
import { initialForumSessionEpochs } from '@/platform/query/sessionEpochs';
import type { RepliesResponse, Reply } from '@/domain/forum/models';
import type { ComposerSnapshot } from '@/domain/forum/structuredComposer';
import { createReplyListProjector } from '@/features/topic/model/replyListModel';
import { linuxDoEditedReplyFromAction } from '@/sources/replyContent';
import { prepareReplyContent, requirePreparedForumContent } from '@/domain/forum/topicContentSplit';
import { type WritableSessionTicket } from '@/domain/session/writableSessionGate';
import { readNodeSeekPollJournalEntry } from '@/platform/persistence/nodeSeekPollJournal';
import { prepareRequestToSend, RequestTimeoutError } from '@/platform/network/request';
import { readManagedCookieHeader } from '@/platform/network/managedCookies';
import { expectNoCalls } from '../checks';

const ownYaohuoReply = {
  ...editableReply,
  commentId: 9,
  authorId: '123',
  canDelete: true,
  yaohuoDeleteQuote: { userId: '123', money: 60, experience: 20, currency: '妖晶', attachments: 0 }
};

function editedDiscoursePost(reply: Reply, raw: string, cooked: string, topicId: string | number = 42) {
  return { post: { id: reply.commentId, topic_id: Number(topicId), post_number: reply.floor, cooked, raw } };
}

describe('topic reply changes', () => {
  setupTopicActions('nodeseek', 'yaohuo', 'linuxdo');

  async function expectDetachedEditBlocked(
    hook: ActionsHook,
    staleActions: ReturnType<typeof useTopicActionsController>,
    snapshot: ComposerSnapshot,
    ensureNodeImageApiKey: jest.Mock,
    ensureWritableSession: jest.Mock
  ) {
    expect(hook.result.current.topicSession.state.replyComposerIntent.kind).toBe('closed');
    expect(hook.result.current.topicSession.state.replyContent).toBe('');
    expect(hook.result.current.topicSession.state.replyEditRecovery).toBeNull();
    await act(async () => {
      await staleActions.submitReply(snapshot, acceptSubmission);
      await staleActions.uploadReplyImageMarkup();
      await hook.result.current.actions.submitReply(snapshot, acceptSubmission);
      await hook.result.current.actions.uploadReplyImageMarkup();
    });
    expectNoCalls({
      ensureNodeImageApiKey,
      mockCurrentNodeImageGeneration,
      mockGetDocument,
      mockUploadNodeSeekReplyImage,
      mockRunNodeSeekAction
    });
    expect(ensureWritableSession).toHaveBeenCalledTimes(1);
  }

  it.each([
    {
      caseLabel: 'the account identity and epoch change',
      draft: '保留给新账号的草稿',
      nextIdentityKey: 'nodeseek:account-b'
    },
    {
      caseLabel: 'only the session epoch changes',
      draft: 'epoch 变化后保留的草稿',
      nextIdentityKey: 'nodeseek:account-a'
    }
  ])(
    'detaches an edit after $caseLabel and keeps its text out of every write path',
    async ({ draft, nextIdentityKey }) => {
      const nodeSeekDetail = detailFor('nodeseek', { canCreatePost: true, polls: [], replies: [editableReply] });
      const ensureNodeImageApiKey = jest.fn(async () => 'must-not-be-read');
      let identityKey = 'nodeseek:account-a';
      let sessionEpoch = 0;
      const ensureWritableSession = jest.fn(async () => ({
        source: 'nodeseek' as const,
        identityKey,
        sessionEpoch
      }));
      const isWritableSessionTicketCurrent = jest.fn(
        (ticket: WritableSessionTicket) => ticket.identityKey === identityKey && ticket.sessionEpoch === sessionEpoch
      );
      const { hook } = await seedAndRender({
        ensureNodeImageApiKey,
        ensureWritableSession,
        isWritableSessionTicketCurrent,
        topicDetail: nodeSeekDetail,
        topicReplies: [editableReply]
      });

      const snapshot = await editReplyDraft(hook, editableReply, draft);
      expect(hook.result.current.topicSession.state.replyComposerIntent).toMatchObject({
        kind: 'edit',
        target: { ticket: { identityKey } }
      });
      const staleActions = hook.result.current.actions;

      identityKey = nextIdentityKey;
      sessionEpoch = 1;
      await hook.rerender({ sessionEpochs: epochsWith({ nodeseek: 1 }) });

      await expectDetachedEditBlocked(hook, staleActions, snapshot, ensureNodeImageApiKey, ensureWritableSession);
    }
  );

  it('closes an inactive edit draft when its account epoch changes', async () => {
    const nodeSeekDetail = detailFor('nodeseek', { canCreatePost: true, polls: [], replies: [editableReply] });
    const ensureNodeImageApiKey = jest.fn(async () => 'must-not-be-read');
    const ensureWritableSession = jest.fn(async () => ({
      source: 'nodeseek' as const,
      identityKey: 'nodeseek:account-a',
      sessionEpoch: 0
    }));
    const { hook } = await seedAndRender({
      ensureNodeImageApiKey,
      ensureWritableSession,
      active: true,
      topicDetail: nodeSeekDetail,
      topicReplies: [editableReply]
    });

    const snapshot = await editReplyDraft(hook, editableReply, '同账号返回后保留的草稿');
    const staleActions = hook.result.current.actions;

    await hook.rerender({
      active: false,
      sessionEpochs: epochsWith({ nodeseek: 1 }),
      topicReplies: [editableReply]
    });
    expect(hook.result.current.topicSession.state.selectedTopic?.id).toBe(nodeSeekDetail.id);
    await expectDetachedEditBlocked(hook, staleActions, snapshot, ensureNodeImageApiKey, ensureWritableSession);
  });

  it.each([
    { matchTopic: true, hidden: true },
    { matchTopic: false, hidden: true },
    { matchTopic: true, hidden: false },
    { matchTopic: false, hidden: false }
  ])(
    'applies only the matching reply confirmation (match $matchTopic, hidden $hidden)',
    async ({ matchTopic, hidden }) => {
      const original = { ...editableReply, likeCount: 7 };
      const topic = detailFor('linuxdo', { polls: [], replies: [original] });
      const patch = Promise.withResolvers<Record<string, unknown>>();
      mockRunLinuxDoAction.mockReturnValueOnce(patch.promise);
      const refreshTopicReplies = jest.fn(async () => 'completed' as const);
      const { hook, repliesKey, detailKey } = await seedAndRender({
        topicDetail: topic,
        topicReplies: [original],
        refreshTopicReplies
      });
      const otherScope = forumQueryKeys.replies(detailKey, 'oldest', 'public:omit', 'public-route');
      const initial = appQueryClient.getQueryData(repliesKey);
      appQueryClient.setQueryData(otherScope, initial);
      const quote = {
        source: 'linuxdo' as const,
        topicId: topic.id,
        postNumber: original.floor!
      };
      const quoteKey = forumQueryKeys.reply(queryPlan(quote.source, 'reply'), quote.topicId, quote.postNumber);
      const publicQuoteKey = forumQueryKeys.reply(
        queryPlan(quote.source, 'reply', 'public:omit'),
        quote.topicId,
        quote.postNumber
      );
      const quoteReadAt = 234_567;
      appQueryClient.setQueryData(quoteKey, { ...original, likeCount: 9 }, { updatedAt: quoteReadAt });
      appQueryClient.setQueryData(publicQuoteKey, original);
      const snapshot = await editReplyDraft(hook, original, 'new edited reply');
      const { pending: sending } = await actStart(() =>
        hook.result.current.actions.submitReply(snapshot, acceptSubmission)
      );
      await waitFor(() => expect(mockRunLinuxDoAction).toHaveBeenCalledTimes(1));
      if (hidden) {
        await act(async () => rerenderActive(hook, false));
      } else {
        await act(() => hook.result.current.topicSession.commands.composer.toggle(true));
        await changeReplyDraft(hook, 'new reply started during save');
      }

      const parent = forumQueryKeys.replies(detailKey, 'oldest', '', 'parent-route');
      const readAt = 123_456;
      appQueryClient.setQueryData(parent, initial, { updatedAt: readAt });
      await appQueryClient.invalidateQueries({ queryKey: parent, exact: true, refetchType: 'none' });
      await act(async () => {
        patch.resolve(
          editedDiscoursePost(
            original,
            'new **edited** reply',
            '<p>new <strong>edited</strong> reply</p>',
            matchTopic ? topic.id : 1234
          )
        );
        await sending;
      });

      expect(refreshTopicReplies).not.toHaveBeenCalled();
      expect(mockRunLinuxDoAction).toHaveBeenCalledTimes(1);
      if (!hidden) expect(hook.result.current.topicSession.state.replyContent).toBe('new reply started during save');
      const expected = matchTopic
        ? {
            ...original,
            contentHtml: '<p>new <strong>edited</strong> reply</p>',
            contentMarkdown: 'new **edited** reply'
          }
        : original;
      expect(appQueryClient.getQueryData(parent)).toMatchObject({ pages: [{ items: [expected] }] });
      if (matchTopic) {
        expect(appQueryClient.getQueryState(parent)).toMatchObject({ dataUpdatedAt: readAt, isInvalidated: true });
        expect(cachedTopic(detailKey)).toMatchObject({ replies: [expected] });
      }
      expect(appQueryClient.getQueryData(otherScope)).toEqual(initial);
      expect(appQueryClient.getQueryState(quoteKey)).toMatchObject({
        data: { ...expected, likeCount: 9 },
        dataUpdatedAt: quoteReadAt
      });
      expect(appQueryClient.getQueryData(publicQuoteKey)).toEqual(original);
    }
  );
  it.each([
    { before: null, after: null },
    { before: 2, after: 2 },
    { before: 2, after: 3 },
    { before: null, after: 2 },
    { before: 2, after: null }
  ])(
    'renders one edited linux.do body in every scoped view ($before → $after votes, TOPIC-01, WRITE-01/03)',
    async ({ before, after }) => {
      const receipt = (count: number | null, raw: string) => {
        const marker = count === null ? '' : '<div class="poll" data-poll-name="reply-poll"><p>原始回复选项</p></div>';
        const { post } = editedDiscoursePost(editableReply, raw, `<p>${raw}</p>${marker}`);
        const poll = {
          id: 89,
          name: 'reply-poll',
          type: 'number',
          status: 'open',
          options: [
            { id: '1', html: '1 分', votes: count },
            { id: '2', html: '2 分', votes: 3 }
          ]
        };
        return { post: count === null ? post : { ...post, polls: [poll] } };
      };
      const initial = linuxDoEditedReplyFromAction(receipt(before, 'old'), '42', editableReply.commentId!)!;
      const original = { ...initial, ...editableReply, contentHtml: initial.contentHtml, likeCount: 7 };
      const topic = detailFor('linuxdo', { replies: [original] });
      const { hook, detailKey, repliesKey } = await seedAndRender({ topicDetail: topic, topicReplies: [original] });
      const quote = forumQueryKeys.reply(queryPlan('linuxdo', 'reply'), topic.id, original.floor!);
      appQueryClient.setQueryData(quote, { ...original, likeCount: 9 });
      const other = forumQueryKeys.replies(detailKey, 'newest', 'public:omit');
      const previous = appQueryClient.getQueryData(repliesKey);
      appQueryClient.setQueryData(other, previous);
      mockRunLinuxDoAction.mockResolvedValueOnce(receipt(after, 'edited reply text'));

      const snapshot = await editReplyDraft(hook, original, 'edited reply text');
      await submitReplyDraft(hook, snapshot);
      expect(mockRunLinuxDoAction).toHaveBeenCalledTimes(1);
      expect(appQueryClient.getQueryData(other)).toBe(previous);
      const project = createReplyListProjector();
      const views = [
        cachedTopic(detailKey)!.replies[0],
        cachedFirstReply(repliesKey)!,
        appQueryClient.getQueryData<Reply>(quote)!
      ];
      expect(views.map((view) => view.likeCount)).toEqual([7, 7, 9]);
      for (const reply of views) {
        expect(reply.contentHtml).toContain('edited reply text');
        const rows = project({
          source: 'linuxdo',
          topicId: topic.id,
          replies: [reply],
          expandedQuotes: {},
          loadedQuotedReplies: {},
          loadingQuotedFloors: {},
          repliesByFloor: new Map()
        });
        const votes = rows.flatMap((row) =>
          row.type === 'replyContent' && row.content.type === 'poll' ? [row.content.poll.options[0].count] : []
        );
        expect(votes).toEqual(after === null ? [] : [after]);
      }
    }
  );

  it('does not open a cached reply editor after a background round trip during authorization (WRITE-01)', async () => {
    const ticket = Promise.withResolvers<WritableSessionTicket>();
    const current: WritableSessionTicket = { source: 'linuxdo', identityKey: 'linuxdo:123', sessionEpoch: 0 };
    const ensureWritableSession = jest.fn(async () => current).mockImplementationOnce(() => ticket.promise);
    const { hook } = await seedAndRender({
      topicDetail: detailFor('linuxdo', { replies: [editableReply] }),
      topicReplies: [editableReply],
      ensureWritableSession
    });
    const { pending } = await actStart(() => hook.result.current.actions.editReply(editableReply));
    await act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
      focusManager.setFocused(undefined);
    });
    expect(hook.result.current.topicSession.state.replyComposerIntent.kind).toBe('closed');
    await actAndWait(() => hook.result.current.actions.editReply(editableReply));
    expect(hook.result.current.topicSession.state.replyComposerIntent.kind).toBe('edit');
    await changeReplyDraft(hook, 'current draft');
    await actResolveAndWait(ticket, () => pending, current);
    expect(hook.result.current.topicSession.state.replyContent).toBe('current draft');
  });

  it.each(['ready', 'changed account', 'changed reply', 'revoked permission', 'verification'] as const)(
    'reads only the selected linux.do reply before opening its editor: %s',
    async (outcome) => {
      const opening = Promise.withResolvers<Response>();
      const reply = { ...editableReply, contentMarkdown: undefined };
      const topic = detailFor('linuxdo', { polls: [], replies: [reply] });
      const fetcher = jest.fn<typeof fetch>(() => opening.promise);
      const showLinuxDoVerification = jest.fn();
      const { hook } = await seedAndRender({
        topicDetail: topic,
        topicReplies: [reply],
        fetcher,
        showLinuxDoVerification
      });
      expect(fetcher).not.toHaveBeenCalled();
      await act(async () => hook.result.current.topicSession.commands.composer.toggle(false));
      const { pending: editing } = await actStart(() => hook.result.current.actions.editReply(reply));
      await waitForState(() => expect(fetcher).toHaveBeenCalledTimes(1));
      expect(fetcher.mock.calls[0]?.[0]).toBe(`https://linux.do/posts/${reply.commentId}.json`);
      expect(fetcher.mock.calls[0]?.[1]?.method).toBe('GET');
      await act(async () => hook.result.current.actions.editReply(reply));
      if (outcome === 'changed account') {
        await hook.rerender({ sessionEpochs: epochsWith({ linuxdo: 1 }) });
      } else if (outcome === 'changed reply') {
        seedTopicCache(topic, [{ ...reply, contentHtml: '<p>Changed while loading</p>' }]);
      } else if (outcome === 'revoked permission') {
        seedTopicCache(topic, [{ ...reply, canEdit: false }]);
      }
      await actResolveAndWait(
        opening,
        () => editing,
        outcome === 'verification'
          ? new Response('<html>verification</html>', { status: 403, headers: { 'cf-mitigated': 'challenge' } })
          : jsonTextResponse({
              id: reply.commentId,
              topic_id: Number(topic.id),
              post_number: reply.floor,
              can_edit: true,
              raw: 'selected raw reply'
            })
      );
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(showLinuxDoVerification).toHaveBeenCalledTimes(outcome === 'verification' ? 1 : 0);
      expect(hook.result.current.topicSession.state.replyContent).toBe(outcome === 'ready' ? 'selected raw reply' : '');
      expect(hook.result.current.topicSession.state.replyComposerIntent.kind).toBe(
        outcome === 'ready' ? 'edit' : 'closed'
      );
    }
  );

  it('uploads and submits once after loading the selected reply original on demand', async () => {
    const reply = { ...editableReply, contentMarkdown: undefined };
    const opening = detailFor('linuxdo', { polls: [], replies: [reply] });
    const post = {
      id: reply.commentId,
      topic_id: Number(opening.id),
      post_number: reply.floor,
      username: reply.author,
      created_at: reply.createdAt,
      can_edit: true,
      raw: 'old'
    };
    const fetcher = linuxDoCsrfFetcher(
      (input, init) => {
        const rules = linuxDoUploadRuleResponse(input, '123');
        if (rules) return rules;
        const path = new URL(String(input)).pathname;
        if (path === '/uploads.json') return Response.json({ short_url: 'upload://edit.png' });
        if (init?.method === 'PUT') return Response.json({ post: { ...post, raw: 'edited', cooked: '<p>edited</p>' } });
        return Response.json(post);
      },
      { prepare: false }
    );
    mockNextPngPick({ uri: 'file:///image.png', name: 'image.png' });
    const { hook } = await seedAndRender({ topicDetail: opening, topicReplies: [reply], fetcher });
    expect(fetcher).not.toHaveBeenCalled();
    await act(async () => hook.result.current.actions.editReply(reply));
    expect(hook.result.current.topicSession.state.replyContent).toBe('old');
    const markup = await act(async () => hook.result.current.actions.uploadReplyImageMarkup());
    expect(markup).toContain('upload://edit.png');
    const snapshot = await changeReplyDraft(hook, 'edited reply ' + markup);
    await submitReplyDraft(hook, snapshot);
    const requests = fetcher.mock.calls
      .map(([input, init]) => [init?.method, new URL(String(input)).pathname])
      .filter(
        ([, path]) => !['/session/csrf', '/site.json', '/session/current.json', '/latest'].includes(String(path))
      );
    expect(requests).toEqual([
      ['GET', '/posts/101.json'],
      ['POST', '/uploads.json'],
      ['PUT', '/posts/101.json']
    ]);
  });

  it.each([
    'valid',
    'public',
    'revoked',
    'revoked after upload',
    'route changed during upload',
    'route changed during save',
    'other post',
    'other topic',
    'other session'
  ] as const)('preflights the actual private-message reply before uploading or saving: %s', async (outcome) => {
    const scope = { identityKey: 'linuxdo:123', sessionEpoch: 0 };
    const opening = detailFor('linuxdo', {
      canCreatePost: false,
      isPrivateMessage: true,
      privateMessageScope: scope,
      polls: [],
      replies: [editableReply]
    });
    let sessionCurrent = true;
    let canEdit = outcome !== 'revoked';
    const route = new AbortController();
    let saving = false;
    const post = { id: editableReply.commentId, topic_id: 42, post_number: editableReply.floor, can_edit: true };
    const fetcher = linuxDoCsrfFetcher((url, init) => {
      const rules = linuxDoUploadRuleResponse(url, '123');
      if (rules && outcome === 'route changed during upload') route.abort();
      if (rules) return rules;
      const path = new URL(String(url)).pathname;
      if (path === '/t/42/2.json') {
        if (outcome === 'other session') sessionCurrent = false;
        if (saving && outcome === 'route changed during save') route.abort();
        return Response.json({
          id: outcome === 'other topic' ? 43 : 42,
          archetype: outcome === 'public' ? 'regular' : 'private_message',
          details: {},
          post_stream: {
            posts: [{ ...post, id: outcome === 'other post' ? 102 : post.id, can_edit: canEdit }]
          }
        });
      }
      if (path === '/uploads.json') return Response.json({ short_url: 'upload://edit.png' });
      if (path === '/posts/101.json' && init?.method === 'PUT')
        return Response.json({ post: { ...post, raw: 'edited', cooked: '<p>edited</p>' } });
      throw new Error(`Unexpected ${path}`);
    });
    mockNextPngPick({ uri: 'file:///image.png', name: 'image.png' });
    const { hook } = await seedAndRender({
      topicDetail: opening,
      topicReplies: [editableReply],
      fetcher,
      getReadRouteSignal: async () => (route.signal.aborted ? new AbortController() : route).signal,
      isWritableSessionTicketCurrent: () => sessionCurrent
    });
    await actAndWait(() => hook.result.current.actions.editReply(editableReply));
    expect(hook.result.current.topicSession.state.replyComposerIntent.kind).toBe('edit');
    let snapshot = await changeReplyDraft(hook, 'private edit draft');
    expect(hook.result.current.topicSession.state.replyContent).toBe('private edit draft');
    const markup = await act(async () => hook.result.current.actions.uploadReplyImageMarkup());
    const uploaded =
      outcome === 'valid' || outcome === 'revoked after upload' || outcome === 'route changed during save';
    if (uploaded) {
      expect(markup).toContain('upload://edit.png');
      snapshot = await changeReplyDraft(hook, 'private edit draft ' + markup);
    }
    if (outcome === 'revoked after upload') canEdit = false;
    if (outcome === 'other session') {
      const sessions = projectTestAccountSessions(loggedInStates('linuxdo'));
      await hook.rerender({
        sessionEpochs: initialForumSessionEpochs,
        siteSessionViewModels: { ...sessions, linuxdo: { ...sessions.linuxdo, hasConfirmedAccount: false } }
      });
      await waitForState(() =>
        expect(hook.result.current.topicSession.state.replyEditRecovery).toBe('private edit draft')
      );
    }
    if (outcome !== 'route changed during upload') {
      saving = true;
      await submitReplyDraft(hook, snapshot);
    }
    if (uploaded) {
      const requests = fetcher.mock.calls
        .map(([url, init]) => [init?.method ?? 'GET', new URL(String(url)).pathname])
        .filter(
          ([, path]) => !['/session/csrf', '/site.json', '/session/current.json', '/latest'].includes(String(path))
        );
      expect(requests).toEqual([
        ['GET', '/t/42/2.json'],
        ['POST', '/uploads.json'],
        ['GET', '/t/42/2.json'],
        ...(outcome === 'valid' ? [['PUT', '/posts/101.json']] : [])
      ]);
      const upload = fetcher.mock.calls.find(([, init]) => init?.method === 'POST')?.[1]?.body;
      expect(upload instanceof FormData && upload.get('for_private_message')).toBe('true');
      if (outcome !== 'valid')
        expect(hook.result.current.topicSession.state.replyContent).toBe('private edit draft ' + markup);
      return;
    }
    if (outcome === 'route changed during upload') expect(route.signal.aborted).toBe(true);
    else expect(fetchPathnames(fetcher)).toContain('/t/42/2.json');
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'POST' || init?.method === 'PUT')).toHaveLength(0);
    if (outcome === 'other session') {
      expect(hook.result.current.topicSession.state.replyEditRecovery).toBe('private edit draft');
    } else {
      expect(hook.result.current.topicSession.state.replyContent).toBe('private edit draft');
    }
  });

  it.each(['stable', 'changed', 'reading body'])(
    'keeps private editor requests on the original route (%s)',
    async (change) => {
      const reply = { ...editableReply, contentMarkdown: undefined };
      const opening = detailFor('linuxdo', {
        isPrivateMessage: true,
        privateMessageScope: { identityKey: 'linuxdo:123', sessionEpoch: 0 },
        replies: [reply]
      });
      let route = new AbortController();
      const sent = jest.fn();
      const fetcher = jest.fn<typeof fetch>(async (input, init) => {
        const path = new URL(String(input)).pathname;
        if (change === 'changed') route.abort();
        if (path === '/session/csrf') return Response.json({ csrf: 'fixture' });
        if (path === '/posts/101.json') {
          const response = Response.json({
            id: reply.commentId,
            topic_id: 42,
            post_number: reply.floor,
            can_edit: true,
            raw: 'edit source'
          });
          if (change === 'reading body') {
            const read = response.text.bind(response);
            response.text = async () => {
              const body = await read();
              route.abort();
              return body;
            };
          }
          return response;
        }
        prepareRequestToSend(init);
        sent(path);
        return Response.json({});
      });
      const { hook } = await seedAndRender({
        topicDetail: opening,
        topicReplies: [reply],
        fetcher,
        getReadRouteSignal: async () => route.signal
      });
      await actAndWait(() => hook.result.current.actions.editReply(reply));
      expect(fetchPathnames(fetcher)).toContain('/posts/101.json');
      const content = hook.result.current.topicSession.state.replyContent;
      route = new AbortController();
      await actAndWait(() =>
        hook.result.current.actions.linuxDoEditor.onUseLinuxDoTemplate('7').catch(() => undefined)
      );
      expect(fetchPathnames(fetcher)).toContain('/session/csrf');
      expect({ sent: sent.mock.calls, content }).toEqual({
        sent: change === 'changed' ? [] : [['/discourse_templates/7/use']],
        content: change === 'stable' ? 'edit source' : ''
      });
    }
  );

  it.each(['revoked permission', 'newer raw'] as const)(
    'blocks an upload for a lazily loaded edit when the picker outlives %s',
    async (change) => {
      const reply = { ...editableReply, contentMarkdown: undefined };
      const opening = detailFor('linuxdo', { polls: [], replies: [reply] });
      const fetcher = jest.fn<typeof fetch>(async () =>
        Response.json({
          id: reply.commentId,
          topic_id: Number(opening.id),
          post_number: reply.floor,
          can_edit: true,
          raw: 'old'
        })
      );
      const picker = Promise.withResolvers<DocumentPicker.DocumentPickerResult>();
      mockGetDocument.mockReturnValueOnce(picker.promise);
      const { hook } = await seedAndRender({ topicDetail: opening, topicReplies: [reply], fetcher });
      await act(async () => hook.result.current.actions.editReply(reply));
      const { pending: upload } = await actStart(() => hook.result.current.actions.uploadReplyImageMarkup());
      await waitFor(() => expect(mockGetDocument).toHaveBeenCalledTimes(1));
      seedTopicCache(opening, [
        change === 'newer raw' ? { ...reply, contentMarkdown: 'newer raw' } : { ...reply, canEdit: false }
      ]);
      await actResolveAndWait(picker, () => upload, pickedFileResult({ uri: 'file:///image.png', name: 'image.png' }));
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(mockRunLinuxDoAction).not.toHaveBeenCalled();
      expect(hook.result.current.topicSession.state.replyEditRecovery).toBeNull();
    }
  );

  it.each(['new draft', 'closed sheet', 'focus round trip', 'account change'] as const)(
    'ignores delayed editor authorization after a %s',
    async (change) => {
      const reply = { ...editableReply, authorId: 'alice-id' };
      const answer = Promise.withResolvers<WritableSessionTicket>();
      const ensureWritableSession = jest.fn(() => answer.promise);
      const { hook } = await seedAndRender({
        topicDetail: detailFor('linuxdo', { polls: [], replies: [reply] }),
        topicReplies: [reply],
        ensureWritableSession
      });
      let opening: Promise<unknown> | undefined;
      await act(async () => {
        hook.result.current.topicSession.commands.composer.toggle(false);
        opening = hook.result.current.actions.editReply(reply);
      });
      await waitFor(() => expect(ensureWritableSession).toHaveBeenCalledTimes(1));
      if (change === 'focus round trip') {
        await act(async () => rerenderActive(hook, false));
        await act(async () => rerenderActive(hook, true));
      } else if (change === 'account change') {
        await act(async () => hook.rerender({ sessionEpochs: epochsWith({ linuxdo: 1 }) }));
      } else {
        await act(() => hook.result.current.topicSession.commands.composer.toggle(true));
        await changeReplyDraft(hook, 'my newer unsaved reply');
        if (change === 'closed sheet')
          await act(() => hook.result.current.topicSession.commands.composer.toggle(false));
      }
      await actResolveAndWait(answer, () => opening, {
        source: 'linuxdo',
        identityKey: 'linuxdo:alice-id',
        sessionEpoch: 0
      });
      expect(hook.result.current.topicSession.state.replyComposerIntent.kind).toBe(
        change === 'new draft' ? 'new' : 'closed'
      );
      expect(hook.result.current.topicSession.state.replyContent).toBe(
        change === 'new draft' || change === 'closed sheet' ? 'my newer unsaved reply' : ''
      );
    }
  );

  it('opens the last requested reply editor even when the older request resolves first', async () => {
    const other = { ...editableReply, commentId: 102, floor: 3, contentMarkdown: 'different original' };
    const replies = [editableReply, other];
    const older = Promise.withResolvers<WritableSessionTicket>();
    const newer = Promise.withResolvers<WritableSessionTicket>();
    const ensureWritableSession = jest
      .fn<() => Promise<WritableSessionTicket>>()
      .mockReturnValueOnce(older.promise)
      .mockReturnValueOnce(newer.promise);
    const { hook } = await seedAndRender({
      topicDetail: detailFor('linuxdo', { polls: [], replies }),
      topicReplies: replies,
      ensureWritableSession
    });
    let first: Promise<unknown> | undefined;
    let last: Promise<unknown> | undefined;
    await act(async () => {
      hook.result.current.topicSession.commands.composer.toggle(false);
      first = hook.result.current.actions.editReply(editableReply);
      last = hook.result.current.actions.editReply(other);
    });
    const ticket = { source: 'linuxdo' as const, identityKey: 'linuxdo:alice-id', sessionEpoch: 0 };
    await actResolveAndWait(older, () => first, ticket);
    expect(hook.result.current.topicSession.state.replyComposerIntent.kind).toBe('closed');
    await actResolveAndWait(newer, () => last, ticket);
    expect(hook.result.current.topicSession.state.replyComposerIntent).toMatchObject({
      kind: 'edit',
      target: { commentId: other.commentId }
    });
    expect(hook.result.current.topicSession.state.replyContent).toBe(other.contentMarkdown);
  });

  it('admits one write for the same reply and drops its confirmation after an account change', async () => {
    const reply = { ...editableReply, likeCount: 7 };
    const topic = detailFor('linuxdo', { polls: [], replies: [reply] });
    const { repliesKey } = seedTopicCache(topic, [reply]);
    const response = Promise.withResolvers<Record<string, unknown>>();
    mockRunLinuxDoAction.mockReturnValueOnce(response.promise);
    const first = await renderActions({ topicDetail: topic, topicReplies: [reply] });
    const second = await renderActions({ topicDetail: topic, topicReplies: [reply] });
    const firstDraft = await editReplyDraft(first, reply, 'first edit');
    const secondDraft = await editReplyDraft(second, reply, 'second edit');
    const { pending: firstSave } = await actStart(() =>
      first.result.current.actions.submitReply(firstDraft, acceptSubmission)
    );
    await waitFor(() => expect(mockRunLinuxDoAction).toHaveBeenCalledTimes(1));
    await act(async () => {
      await rerenderActive(first, false);
      await second.result.current.actions.submitReply(secondDraft, acceptSubmission);
    });
    expect(mockRunLinuxDoAction).toHaveBeenCalledTimes(1);
    const sessionEpochs = epochsWith({ linuxdo: 1 });
    const current = { ...reply, contentHtml: '<p>new account read</p>', contentMarkdown: 'new account read' };
    const { repliesKey: currentKey } = seedTopicCache(topic, [current], sessionEpochs);
    await act(async () => first.rerender({ active: false, sessionEpochs }));
    await actResolveAndWait(
      response,
      () => firstSave,
      editedDiscoursePost(reply, 'first edit', '<p>first edit</p>', topic.id)
    );
    expect(cachedReplyItems(repliesKey)).toEqual([reply]);
    expect(cachedReplyItems(currentKey)).toEqual([current]);
    expect(second.result.current.topicSession.state.replyContent).toBe('second edit');
  });

  it('preserves the second editor draft when its original reply has changed', async () => {
    const reply = { ...editableReply, likeCount: 7 };
    const topic = detailFor('linuxdo', { polls: [], replies: [reply] });
    const { repliesKey } = seedTopicCache(topic, [reply]);
    const first = await renderActions({ topicDetail: topic, topicReplies: [reply] });
    const notify = jest.fn();
    const second = await renderActions({ topicDetail: topic, topicReplies: [reply], notify });
    const firstDraft = await editReplyDraft(first, reply, 'first newer version');
    const secondDraft = await editReplyDraft(second, reply, 'draft from the older version');
    mockRunLinuxDoAction.mockResolvedValueOnce(
      editedDiscoursePost(reply, 'first newer version', '<p>first newer version</p>', topic.id)
    );
    await submitReplyDraft(first, firstDraft);
    expect(cachedReplyItems(repliesKey)).toEqual([
      expect.objectContaining({
        ...reply,
        contentHtml: '<p>first newer version</p>',
        contentMarkdown: 'first newer version'
      })
    ]);
    await submitReplyDraft(second, secondDraft);
    expect(mockRunLinuxDoAction).toHaveBeenCalledTimes(1);
    expect(second.result.current.topicSession.state.replyEditRecovery).toBe('draft from the older version');
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('编辑权限已变化'));
  });

  function replyEditFixture() {
    const reply = { ...editableReply };
    const linuxDoDetail = detailFor('linuxdo', { canCreatePost: false, polls: [], replies: [reply] });
    return { reply, linuxDoDetail };
  }
  function expectBlockedEdit(hook: ActionsHook, content: string) {
    expect(mockRunLinuxDoAction).not.toHaveBeenCalled();
    expect(hook.result.current.topicSession.state.replyComposerIntent.kind).toBe('closed');
    expect(hook.result.current.topicSession.state.replyEditRecovery).toBe(content);
  }
  it('rechecks the exact cached reply permission before editing', async () => {
    const { reply, linuxDoDetail } = replyEditFixture();
    const { hook } = await seedAndRender({ topicDetail: linuxDoDetail, topicReplies: [reply] });

    const revoked = await editReplyDraft(hook, reply, '不能以旧权限提交的正文');
    seedTopicCache(linuxDoDetail, [{ ...reply, canEdit: false }]);
    await submitReplyDraft(hook, revoked);

    expectBlockedEdit(hook, '不能以旧权限提交的正文');

    seedTopicCache(linuxDoDetail, [reply]);
    const removed = await editReplyDraft(hook, reply, '缓存已不存在的正文');
    seedTopicCache(linuxDoDetail, []);
    await submitReplyDraft(hook, removed);

    expectBlockedEdit(hook, '缓存已不存在的正文');
  });

  it('fails closed on conflicting duplicate edit permissions across cached pages', async () => {
    const { reply, linuxDoDetail } = replyEditFixture();
    const { hook, repliesKey } = await seedAndRender({ topicDetail: linuxDoDetail, topicReplies: [reply] });
    const snapshot = await editReplyDraft(hook, reply, '跨页权限冲突时保留的正文');
    appQueryClient.setQueryData(repliesKey, { pages: [{ items: [reply] }, { items: [{ ...reply, canEdit: false }] }] });

    await submitReplyDraft(hook, snapshot);

    expectBlockedEdit(hook, '跨页权限冲突时保留的正文');
  });

  it.each([
    { name: 'identical observations', patch: {}, allowed: true },
    { name: 'unknown permission', patch: { canEdit: undefined }, allowed: false },
    { name: 'conflicting content', patch: { contentMarkdown: 'changed' }, allowed: false },
    { name: 'conflicting author', patch: { authorId: 'another-author' }, allowed: false },
    { name: 'ambiguous identity', patch: { replyLocationConflict: 'identity' as const }, allowed: false }
  ])('checks overlapping edit observations with $name', async ({ patch, allowed }) => {
    const reply: Reply = { ...editableReply, authorId: 'alice-id' };
    const { hook, repliesKey } = await seedAndRender({
      topicDetail: detailFor('linuxdo', { polls: [], replies: [reply] }),
      topicReplies: [reply]
    });
    const snapshot = await editReplyDraft(hook, reply, 'updated draft');
    appQueryClient.setQueryData(repliesKey, {
      pages: [{ items: [reply] }, { items: [{ ...reply, ...patch }] }]
    });
    mockGetDocument.mockResolvedValueOnce({ canceled: true, assets: null });
    await actAndWait(() => hook.result.current.actions.uploadReplyImageMarkup());
    expect(mockGetDocument).toHaveBeenCalledTimes(allowed ? 1 : 0);
    await submitReplyDraft(hook, snapshot);
    expect(mockRunLinuxDoAction).toHaveBeenCalledTimes(allowed ? 1 : 0);
  });

  it('immediately detaches an edit when refreshed replies revoke or remove it', async () => {
    const reply = { ...editableReply };
    const { hook } = await seedAndRender({
      topicDetail: detailFor('linuxdo', { canCreatePost: true, polls: [], replies: [reply] }),
      topicReplies: [reply]
    });

    await editReplyDraft(hook, reply, '权限撤回后保留的草稿');
    await hook.rerender({
      sessionEpochs: initialForumSessionEpochs,
      topicReplies: [{ ...reply, canEdit: false }]
    });

    expect(hook.result.current.topicSession.state.replyComposerIntent.kind).toBe('closed');
    expect(hook.result.current.topicSession.state.replyEditRecovery).toBe('权限撤回后保留的草稿');

    await hook.rerender({ sessionEpochs: initialForumSessionEpochs, topicReplies: [reply] });
    await editReplyDraft(hook, reply, '回复消失后保留的草稿');
    await hook.rerender({ sessionEpochs: initialForumSessionEpochs, topicReplies: [] });

    expect(hook.result.current.topicSession.state.replyComposerIntent.kind).toBe('closed');
    expect(hook.result.current.topicSession.state.replyEditRecovery).toBe('回复消失后保留的草稿');
    expectNoCalls({ mockRunLinuxDoAction, mockGetDocument });
  });

  it('rechecks edit permission changed by another window while awaiting write access', async () => {
    const { reply, linuxDoDetail } = replyEditFixture();
    const access = Promise.withResolvers<WritableSessionTicket>();
    const ticket: WritableSessionTicket = { source: 'linuxdo', identityKey: 'linuxdo:alice-id', sessionEpoch: 0 };
    const ensureWritableSession = jest
      .fn<() => Promise<WritableSessionTicket>>()
      .mockResolvedValueOnce(ticket)
      .mockReturnValue(access.promise);
    const { hook, repliesKey } = await seedAndRender({
      topicDetail: linuxDoDetail,
      topicReplies: [reply],
      ensureWritableSession
    });
    const content = '核验期间失效的正文';
    const snapshot = await editReplyDraft(hook, reply, content);
    const { pending } = await actStart(() => hook.result.current.actions.submitReply(snapshot, acceptSubmission));
    await waitFor(() => expect(ensureWritableSession).toHaveBeenCalledTimes(2));
    appQueryClient.setQueryData(repliesKey, {
      pages: [{ items: [{ ...reply, canEdit: false }], hasMore: false, nextPage: null, position: { kind: 'start' } }]
    });
    await actResolveAndWait(access, () => pending, ticket);

    expectBlockedEdit(hook, content);
  });

  it.each([
    { caseLabel: 'permission revoked', invalidation: 'revoked' as const },
    { caseLabel: 'reply missing', invalidation: 'missing' as const }
  ])('rejects a stale edit before NodeImage credentials and file selection ($caseLabel)', async ({ invalidation }) => {
    const reply = { ...editableReply };
    const nodeSeekDetail = detailFor('nodeseek', { canCreatePost: true, polls: [], replies: [reply] });
    const ensureNodeImageApiKey = jest.fn(async () => 'must-not-be-read');
    const { hook } = await seedAndRender({
      ensureNodeImageApiKey,
      topicDetail: nodeSeekDetail,
      topicReplies: [reply]
    });

    await actAndWait(() => hook.result.current.actions.editReply(reply));
    seedTopicCache(nodeSeekDetail, invalidation === 'missing' ? [] : [{ ...reply, canEdit: false }]);
    await actAndWait(() => hook.result.current.actions.uploadReplyImageMarkup());

    expectNoCalls({
      ensureNodeImageApiKey,
      mockCurrentNodeImageGeneration,
      mockGetDocument,
      mockUploadNodeSeekReplyImage,
      mockRunNodeSeekAction
    });
    expect(hook.result.current.topicSession.state.replyComposerIntent.kind).toBe('closed');
    expect(hook.result.current.topicSession.state.replyEditRecovery).toBeNull();
  });

  it('rechecks edit permission after NodeImage credentials and before file selection', async () => {
    const reply = { ...editableReply };
    const nodeSeekDetail = detailFor('nodeseek', { canCreatePost: true, polls: [], replies: [reply] });
    const apiKey = Promise.withResolvers<string | null>();
    const ensureNodeImageApiKey = jest.fn(() => apiKey.promise);
    const { hook } = await seedAndRender({
      ensureNodeImageApiKey,
      topicDetail: nodeSeekDetail,
      topicReplies: [reply]
    });

    await actAndWait(() => hook.result.current.actions.editReply(reply));
    const { pending: upload } = await actStart(() => hook.result.current.actions.uploadReplyImageMarkup());
    await waitFor(() => expect(ensureNodeImageApiKey).toHaveBeenCalledTimes(1));
    seedTopicCache(nodeSeekDetail, [{ ...reply, canEdit: false }]);
    await actResolveAndWait(apiKey, () => upload, 'must-not-authorize-picker');

    expectNoCalls({ mockGetDocument, mockUploadNodeSeekReplyImage, mockRunNodeSeekAction });
    expect(hook.result.current.topicSession.state.replyComposerIntent.kind).toBe('closed');
    expect(hook.result.current.topicSession.state.replyEditRecovery).toBeNull();
  });

  it('rejects a ticket from a different read epoch without starting an edit', async () => {
    const topic = detailFor('linuxdo', { polls: [], replies: [editableReply] });
    const { hook } = await seedAndRenderReply({
      topicDetail: topic,
      topicReplies: [editableReply],
      ensureWritableSession: async () => ({ source: 'linuxdo', identityKey: 'linuxdo:alice-id', sessionEpoch: 7 }),
      isWritableSessionTicketCurrent: () => true
    });
    await changeReplyDraft(hook, '未发出的新回复');
    await actAndWait(() => hook.result.current.actions.editReply(editableReply));
    expect(hook.result.current.topicSession.state.replyComposerIntent.kind).toBe('new');
    expect(hook.result.current.topicSession.state.replyContent).toBe('未发出的新回复');
    expect(mockRunLinuxDoAction).not.toHaveBeenCalled();
  });

  it('derives edit cache keys without a competing refetch', async () => {
    const { reply, linuxDoDetail } = replyEditFixture();
    const { repliesKey } = seedTopicCache(linuxDoDetail, [reply], epochsWith({ linuxdo: 7 }));
    const expectStaleOnly = observeWriteCaches(repliesKey);
    const hook = await renderActions({
      sessionEpochs: epochsWith({ linuxdo: 7 }),
      ensureWritableSession: async () => ({
        source: 'linuxdo',
        identityKey: 'linuxdo:account-a',
        sessionEpoch: 7
      }),
      isWritableSessionTicketCurrent: () => true,
      topicDetail: linuxDoDetail,
      topicReplies: [reply]
    });

    const snapshot = await editReplyDraft(hook, reply, 'ticket epoch body');
    await submitReplyDraft(hook, snapshot);

    expect(mockRunLinuxDoAction).toHaveBeenCalledWith(
      expect.objectContaining({ request: expect.objectContaining({ path: '/posts/101.json', method: 'PUT' }) })
    );
    expectStaleOnly();
  });

  it.each(['newer body', 'identity conflict'] as const)(
    'keeps an edit draft when a poll finishes after a %s',
    async (change) => {
      mockRunNodeSeekAction.mockImplementation(runNodeSeekActionActual);
      const snapshot = snapshotWithNodeSeekPoll('poll_pending_edit');
      const topic = detailFor('nodeseek', { canCreatePost: true, polls: [], replies: [editableReply] });
      const vote = Promise.withResolvers<Response>();
      const fetcher = preparedFetcher((input) =>
        String(input).endsWith('/api/vote/info') ? vote.promise : Response.json({ success: true })
      );
      const { hook } = await seedAndRender({ fetcher, topicDetail: topic, topicReplies: [editableReply] });
      await act(() => hook.result.current.actions.editReply(editableReply));
      await act(() => hook.result.current.topicSession.commands.composer.changeSnapshot(snapshot));
      const { pending } = await actStart(() => hook.result.current.actions.submitReply(snapshot, acceptSubmission));
      await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
      const updated: Reply[] =
        change === 'newer body'
          ? [{ ...editableReply, contentMarkdown: 'newer server text', contentHtml: '<p>newer server text</p>' }]
          : [{ ...editableReply, replyLocationConflict: 'identity' }];
      seedTopicCache({ ...topic, replies: updated }, updated);
      await hook.rerender({
        sessionEpochs: initialForumSessionEpochs,
        topicDetail: { ...topic, replies: updated },
        topicReplies: updated
      });
      await actResolveAndWait(vote, () => pending, Response.json({ id: 701 }));
      expect(fetchPathnames(fetcher)).toEqual(['/api/vote/info']);
      const poll = snapshot.pendingNodeSeekPolls[0]!;
      expect(hook.result.current.topicSession.state.replyEditRecovery).toBe(
        `${snapshot.markdown}\n\n${poll.title}（单选，公开投票人）\n${poll.options.join('\n')}`
      );
      expect(await readNodeSeekPollJournalEntry('nodeseek:123', poll.localId, poll.fingerprint)).toMatchObject({
        remoteId: '701'
      });
    }
  );

  it.each([true, false])(
    'submits a locked NodeSeek edit only while the original reply still permits it (canEdit=%s)',
    async (canEdit) => {
      const topic = detailFor('nodeseek', { closed: true, replies: [editableReply] });
      const { hook, repliesKey } = await seedAndRender({ topicDetail: topic, topicReplies: [editableReply] });
      const snapshot = await editReplyDraft(hook, editableReply, '锁帖编辑');
      expect(hook.result.current.topicSession.state.replyComposerIntent.kind).toBe('edit');
      if (!canEdit) seedTopicCache(topic, [{ ...editableReply, canEdit }]);

      await submitReplyDraft(hook, snapshot);

      expect(mockRunNodeSeekAction).toHaveBeenCalledTimes(canEdit ? 1 : 0);
      expect(hook.result.current.topicSession.state.replyComposerIntent.kind).toBe('closed');
      if (canEdit) expect(cachedFirstReply(repliesKey)?.contentMarkdown).toBe('锁帖编辑');
      else expect(hook.result.current.topicSession.state.replyEditRecovery).toBe('锁帖编辑');
    }
  );

  it('removes deleted NodeSeek polls from both cached reply orders immediately after a confirmed edit', async () => {
    const reply: Reply = {
      ...editableReply,
      contentMarkdown: '旧正文\n\nnsapp://vote?id=3199\n\nnsapp://vote?id=3200',
      polls: ['3199', '3200'].map((id) => ({ id, options: [{ id: '1', label: 'A' }] }))
    };
    mockRunNodeSeekAction.mockImplementation(runNodeSeekActionActual);
    const fetcher = jest.fn(async () => new Response('{"success":true}'));
    const { hook, detailKey, repliesKey } = await seedAndRender({ fetcher, topicReplies: [reply] });
    const newestKey = forumQueryKeys.replies(detailKey, 'newest', '');
    appQueryClient.setQueryData(newestKey, appQueryClient.getQueryData(repliesKey));
    const snapshot = await editReplyDraft(hook, reply, '编辑后纯文本');
    await submitReplyDraft(hook, snapshot);

    expect(fetcher).toHaveBeenCalledTimes(1);
    for (const key of [repliesKey, newestKey]) {
      const updated = cachedFirstReply(key);
      expect(updated?.contentMarkdown).toBe('编辑后纯文本');
      expect(updated?.polls || []).toEqual([]);
      const plan = requirePreparedForumContent(updated?.preparedContent, updated?.contentHtml, {
        polls: updated?.polls,
        role: 'reply',
        source: 'nodeseek'
      });
      expect(plan.rows.some((row) => row.type === 'poll')).toBe(false);
    }
  });

  it('closes an edit composer, keeps unconfirmed content out of cache, and refreshes only replies', async () => {
    const reply = { ...editableReply };
    const { hook, detailKey, repliesKey } = await seedAndRender({
      topicDetail: detailFor('linuxdo', { canCreatePost: false, polls: [], replies: [reply] }),
      topicReplies: [reply]
    });
    const snapshot = await editReplyDraft(hook, reply, 'server must confirm this body');

    await submitReplyDraft(hook, snapshot);

    expect(mockRunLinuxDoAction).toHaveBeenCalledWith(
      expect.objectContaining({ request: expect.objectContaining({ path: '/posts/101.json', method: 'PUT' }) })
    );
    expect(hook.result.current.topicSession.state.replyComposerIntent.kind).toBe('closed');
    expect(hook.result.current.topicSession.state.replyContent).toBe('');
    expect(cachedTopic(detailKey)?.replies[0]?.contentHtml).toBe('<p>old</p>');
    expect(appQueryClient.getQueryState(repliesKey)?.isInvalidated).toBe(true);
    expect(appQueryClient.getQueryState(detailKey)?.isInvalidated).toBe(false);
  });

  const edited = editedDiscoursePost(editableReply, '保留这份编辑草稿', '<p>保留这份编辑草稿</p>');
  it.each([
    ['linuxdo', '{"success":false,"errors":["编辑被拒绝"]}', 2],
    ['linuxdo', JSON.stringify({ ...edited, success: true, errors: ['upstream timeout'] }), 1],
    ['linuxdo', JSON.stringify({ ...edited, success: false }), 1],
    ['linuxdo', JSON.stringify({ ...edited, success: 'not_ok' }), 1],
    ['linuxdo', JSON.stringify({ ...edited, errors: [{}] }), 1],
    ['linuxdo', JSON.stringify({ post: { ...edited.post, topic_id: 43 }, success: true }), 1],
    ['linuxdo', '{}', 1],
    ['nodeseek', '{}', 1]
  ] as const)('keeps the %s reply edit draft after %s', async (source, body, attempts) => {
    mockRunNodeSeekAction.mockImplementation(runNodeSeekActionActual);
    const topic = detailFor(source, { replies: [editableReply], replyCount: 1 });
    const writes = jest.fn(() => new Response(body));
    const fetcher = linuxDoCsrfFetcher(() => writes());
    const confirmedRetry = mockAlertCancel();
    const refreshTopicReplies = jest.fn(async () => 'completed' as const);
    const { hook, detailKey } = await seedAndRender({
      fetcher,
      refreshTopicReplies,
      topicDetail: topic,
      topicReplies: [editableReply]
    });
    const snapshot = await editReplyDraft(hook, editableReply, '保留这份编辑草稿');
    await submitReplyDraft(hook, snapshot);
    expect(hook.result.current.topicSession.state.replyComposerIntent.kind).toBe('edit');
    expect(hook.result.current.topicSession.state.replyContent).toBe('保留这份编辑草稿');
    await submitReplyDraft(hook, snapshot);

    expect(writes).toHaveBeenCalledTimes(attempts);
    expect(confirmedRetry).toHaveBeenCalledTimes(attempts === 1 ? 1 : 0);
    expect(refreshTopicReplies).not.toHaveBeenCalled();
    expect(cachedTopic(detailKey)).toMatchObject({ replyCount: 1, replies: [editableReply] });
  });

  it.each([
    ['{"success":false}', 2, false],
    ['{"success":"OK","errors":["upstream timeout"]}', 1, false],
    ['{"success":true,"failed":"FAILED"}', 1, false],
    ['{}', 1, false],
    ['', 1, true]
  ] as const)('settles LinuxDo reply deletion from its HTTP receipt %j', async (body, attempts, confirmed) => {
    const reply: Reply = { ...editableReply, canDelete: true };
    const topic = detailFor('linuxdo', { replies: [reply], replyCount: 1 });
    const writes = jest.fn(() => new Response(body));
    const fetcher = linuxDoCsrfFetcher(() => writes());
    const refreshTopicReplies = jest.fn(async () => 'failed' as const);
    jest.spyOn(AppDialog, 'show').mockImplementation((_title, _message, buttons) => {
      const confirm = buttons?.find((button) => button.text === '删除');
      (confirm ?? buttons?.find((button) => button.style === 'cancel'))?.onPress?.();
    });
    const { hook, detailKey, repliesKey } = await seedAndRender({
      fetcher,
      refreshTopicReplies,
      topicDetail: topic,
      topicReplies: [reply]
    });
    await act(async () => hook.result.current.actions.deleteReply(reply));
    if (!confirmed) await act(async () => hook.result.current.actions.deleteReply(reply));

    expect(writes).toHaveBeenCalledTimes(attempts);
    const expected = confirmed ? [] : [reply];
    expect(cachedTopic(detailKey)).toMatchObject({ replyCount: expected.length, replies: expected });
    expect(cachedReplyItems(repliesKey)).toEqual(expected);
    expect(refreshTopicReplies).toHaveBeenCalledTimes(confirmed ? 1 : 0);
  });

  it.each([
    ['matching reply', {}],
    ['different reply', { commentId: 10 }],
    ['different floor', { floor: 3 }],
    ['inconsistent reply author', { authorId: '456' }],
    ['inconsistent quote owner', { yaohuoDeleteQuote: { ...ownYaohuoReply.yaohuoDeleteQuote, userId: '456' } }]
  ] as const)(
    'loads a missing Yaohuo delete price only for the original reply and account (%s)',
    async (scenario, change) => {
      const topic = detailFor('yaohuo');
      const reply = { ...ownYaohuoReply, yaohuoDeleteQuote: undefined };
      const fresh = {
        ...ownYaohuoReply,
        ...change,
        deletePath: '/bbs/book_re_del.aspx?action=go&classid=177&reid=9&id=' + topic.id
      };
      const getReplies = jest.fn<ReadGateway['getReplies']>(async () => ({
        items: [prepareReplyContent(fresh, 'yaohuo')],
        hasMore: false,
        nextPage: null
      }));
      const { hook } = await seedAndRender({
        topicDetail: { ...topic, replies: [reply], replyCount: 1 },
        topicReplies: [reply],
        interactionReads: { getReplies }
      });
      const alert = captureAlert();
      await act(async () => {
        await hook.result.current.actions.deleteReply(reply);
      });
      expect(getReplies).toHaveBeenCalledTimes(1);
      expect(getReplies.mock.calls[0]![0]).toMatchObject({
        source: 'yaohuo',
        id: topic.id,
        position: { kind: 'target', target: { floor: reply.floor, commentId: reply.commentId } }
      });
      if (scenario === 'matching reply') {
        expect(alert.spy.mock.lastCall?.[1]).toContain('60 妖晶');
        const cancel = alert.button({ text: '取消' });
        if (!cancel) throw new Error('Missing delete cancellation');
        await act(() => cancel());
      } else expect(alert.spy).not.toHaveBeenCalled();
      expect(mockRunYaohuoAction).not.toHaveBeenCalled();
    }
  );

  it('shows the own reply fee and attachments and makes no request when deletion is canceled', async () => {
    const topic = detailFor('yaohuo');
    const reply = {
      ...ownYaohuoReply,
      yaohuoDeleteQuote: { ...ownYaohuoReply.yaohuoDeleteQuote, attachments: 2 },
      deletePath: `/bbs/book_re_del.aspx?action=go&classid=177&reid=9&id=${topic.id}`
    };
    const fetcher = jest.fn<typeof fetch>();
    const { hook, repliesKey } = await seedAndRender({
      fetcher,
      topicDetail: { ...topic, replies: [reply], replyCount: 1 },
      topicReplies: [reply]
    });
    const alert = captureAlert();
    await act(() => hook.result.current.actions.deleteReply(reply));
    expect(alert.spy.mock.lastCall?.[1]).toBe('删除此回复将扣除 60 妖晶 和 20 经验。同时删除 2 个附件。');
    const cancel = alert.button({ text: '取消' });
    expect(cancel).toBeDefined();
    await act(() => cancel?.());
    expect(mockRunYaohuoAction).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
    expect(cachedReplyItems(repliesKey)).toEqual([reply]);
  });

  it.each([
    'preflight timeout',
    'preflight HTTP 503',
    'missing confirmation',
    'canceled after preflight',
    'commit disconnect',
    'direct commit disconnect',
    'invalid receipt',
    'redirect to legacy deletion',
    'server rejection',
    'cost changed',
    'commit confirmed'
  ] as const)('tracks delivery only for the Yaohuo delete commit on %s', async (scenario) => {
    mockRunYaohuoAction.mockImplementation(runYaohuoActionActual);
    const direct = scenario === 'direct commit disconnect';
    const confirmed = scenario === 'commit confirmed';
    const unconfirmed =
      direct ||
      scenario === 'commit disconnect' ||
      scenario === 'invalid receipt' ||
      scenario === 'redirect to legacy deletion';
    let focused = true;
    const topic = detailFor('yaohuo');
    const target = `siteid=1000&classid=177&reid=9&id=${topic.id}`;
    const commitPath = `/bbs/book_re_del.aspx?action=godel&${target}`;
    const reply: Reply = {
      ...ownYaohuoReply,
      deletePath: direct ? commitPath : `/bbs/book_re_del.aspx?action=go&${target}`
    };
    const topicDetail = { ...topic, replies: [reply], replyCount: 1 };
    const requests: string[] = [];
    const fetcher = preparedFetcher((input, init) => {
      const url = new URL(String(input));
      requests.push(init?.method + ' ' + url.pathname + url.search);
      if (init?.method === 'GET') {
        if (scenario === 'preflight timeout') throw new RequestTimeoutError();
        if (scenario === 'preflight HTTP 503') return new Response('', { status: 503 });
        if (scenario === 'missing confirmation') return new Response('<p>删除操作</p>');
        if (scenario === 'canceled after preflight') focused = false;
        const page = yaohuoDeletePage({ topicId: topic.id });
        return new Response(scenario === 'cost changed' ? page.replace('unitMoney: 30', 'unitMoney: 45') : page);
      }
      if (scenario === 'invalid receipt') return new Response('<div class="tip">删除成功</div>');
      if (scenario === 'redirect to legacy deletion')
        return new Response(null, { status: 307, headers: { location: commitPath } });
      if (scenario === 'server rejection') return jsonResponse({ ok: false, message: '权限不足' });
      if (!confirmed) throw new Error('Transport disconnected');
      return jsonResponse({ ok: true });
    });
    const refreshTopicReplies = jest.fn(async () => 'completed' as const);
    const notify = jest.fn();
    mockAlertPress('删除');
    const { hook, repliesKey } = await seedAndRender({
      fetcher,
      refreshTopicReplies,
      isRouteFocused: () => focused,
      notify,
      topicDetail,
      topicReplies: [reply]
    });
    await act(async () => hook.result.current.actions.deleteReply(reply));

    expect(requests).toEqual([
      `GET /bbs/book_re.aspx?id=${topic.id}&classid=177&tofloor=2`,
      ...(unconfirmed || confirmed || scenario === 'server rejection' ? ['POST /bbs/book_re_del.aspx?format=json'] : [])
    ]);
    if (scenario === 'server rejection') expect(notify).toHaveBeenCalledWith('权限不足');
    if (scenario === 'cost changed') expect(notify).toHaveBeenCalledWith(expect.stringContaining('费用'));
    const writes = forumWrites(appQueryClient, { source: 'yaohuo', identityKey: 'yaohuo:123', sessionEpoch: 0 });
    expect([...writes.replyChanges.values()].map((attempt) => attempt.phase)).toEqual(unconfirmed ? ['uncertain'] : []);
    expect(refreshTopicReplies).toHaveBeenCalledTimes(confirmed ? 1 : 0);
    expect(cachedReplyItems(repliesKey)).toEqual(confirmed ? [] : [reply]);
  });

  it.each(['pagination', 'query order', 'confirmation link'] as const)(
    'shares the uncertain Yaohuo delete receipt across refreshed %s for the same reply',
    async (change) => {
      mockRunYaohuoAction.mockImplementation(runYaohuoActionActual);
      const topic = detailFor('yaohuo');
      const endpoint = '/bbs/book_re_del.aspx';
      const common = `classid=177&id=${topic.id}&siteid=1000`;
      const original: Reply = {
        ...ownYaohuoReply,
        deletePath: `${endpoint}?action=godel&reid=9&page=1&lpage=2&${common}`
      };
      const refreshed: Reply = {
        ...original,
        deletePath:
          change === 'query order'
            ? `${endpoint}?${common}&lpage=2&page=1&reid=9&action=godel`
            : `${endpoint}?action=${change === 'confirmation link' ? 'go' : 'godel'}&reid=9&page=6&lpage=5&${common}`
      };
      const other = { ...original, commentId: 10, floor: 10, deletePath: `${endpoint}?action=godel&reid=10&${common}` };
      const requests: { action: string | null; reid: string | null; page: string | null; lpage: string | null }[] = [];
      const fetcher = preparedFetcher((input, init) => {
        const url = new URL(String(input));
        if (init?.method === 'GET') {
          const floor = Number(url.searchParams.get('tofloor'));
          return new Response(
            yaohuoDeletePage({ topicId: topic.id, replyId: floor === 10 ? '10' : '9', floor, page: '3', lpage: '' })
          );
        }
        expect(url.pathname + url.search).toBe(endpoint + '?format=json');
        const params = new URLSearchParams(String(init?.body));
        requests.push({
          action: params.get('action'),
          reid: params.get('reid'),
          page: params.get('page'),
          lpage: params.get('lpage')
        });
        if (requests.length === 1) throw new Error('Transport disconnected after delete dispatch');
        return jsonResponse({ ok: true });
      });
      const topicDetail = { ...topic, replies: [original, other], replyCount: 2 };
      const refreshTopicReplies = jest.fn(async () => 'completed' as const);
      const { hook } = await seedAndRender({
        fetcher,
        refreshTopicReplies,
        topicDetail,
        topicReplies: topicDetail.replies
      });
      const alert = captureAlert();
      const press = async (label: string) => {
        const onPress = alert.button({ text: label });
        if (!onPress) throw new Error(`Missing alert action ${label}`);
        await act(() => onPress());
      };
      const deleteReply = async (reply: Reply) => {
        await act(() => hook.result.current.actions.deleteReply(reply));
        await press('删除');
      };
      const writes = forumWrites(appQueryClient, { source: 'yaohuo', identityKey: 'yaohuo:123', sessionEpoch: 0 });
      const receipts = () => [...writes.replyChanges.values()].map((attempt) => attempt.phase);

      await deleteReply(original);
      await waitFor(() => expect(receipts()).toEqual(['uncertain']));
      expect(requests).toHaveLength(1);

      const refreshedDetail = { ...topicDetail, replies: [refreshed, other] };
      const { detailKey } = seedTopicCache(refreshedDetail, refreshedDetail.replies);
      await hook.rerender({
        sessionEpochs: initialForumSessionEpochs,
        topicDetail: refreshedDetail,
        topicReplies: refreshedDetail.replies
      });
      await deleteReply(other);
      await waitFor(() => expect(refreshTopicReplies).toHaveBeenCalledTimes(1));
      expect(requests[1]).toMatchObject({ action: 'godel', reid: '10' });
      expect(receipts()).toEqual(['uncertain']);
      expect(cachedTopic(detailKey)?.replies).toEqual([refreshed]);

      await deleteReply(refreshed);
      expect(alert.spy.mock.lastCall?.[0]).toBe('上次回复操作结果未知');
      expect(requests).toHaveLength(2);
      await press('核对后重试');
      await waitFor(() => expect(refreshTopicReplies).toHaveBeenCalledTimes(2));
      expect(requests.slice(2)).toEqual([{ action: 'godel', reid: '9', page: '3', lpage: '' }]);
      expect(receipts()).toEqual([]);
      expect(cachedTopic(detailKey)?.replies).toEqual([]);
    }
  );

  it.each(['reply', 'delete'] as const)(
    'blocks a Yaohuo %s when managed cookies identify conflicting accounts',
    async (action) => {
      const topic = detailFor('yaohuo', { categoryId: '177' });
      const reply = {
        ...ownYaohuoReply,
        deletePath: '/bbs/book_re_del.aspx?action=godel&siteid=1000&classid=177&reid=9&id=' + topic.id
      };
      const fetcher = jest.fn<typeof fetch>();
      const notify = jest.fn();
      jest.mocked(readManagedCookieHeader).mockResolvedValueOnce({
        status: 'ok',
        header: 'sidyaohuo=first-session; SIDYAOHUO=second-session'
      });
      mockAlertPress('删除');
      const { hook } = await seedAndRenderReply({
        fetcher,
        notify,
        topicDetail: { ...topic, replies: [reply], replyCount: 1 },
        topicReplies: [reply]
      });
      const snapshot = await changeReplyDraft(hook, '受保护的回复草稿');
      await act(async () => {
        if (action === 'reply') await hook.result.current.actions.submitReply(snapshot, acceptSubmission);
        else await hook.result.current.actions.deleteReply(reply);
      });
      expect(readManagedCookieHeader).toHaveBeenCalledTimes(1);
      expectNoCalls({ mockRunYaohuoAction, fetcher });
      expect(notify).toHaveBeenCalledWith('妖火登录状态存在冲突，请重新检测登录状态');
      expect(hook.result.current.topicSession.state.replyContent).toBe('受保护的回复草稿');
    }
  );

  it('reports a malformed Yaohuo delete link through the write diagnostic path without sending it', async () => {
    const events = captureDiagnosticEvents();
    const topic = detailFor('yaohuo');
    const reply = {
      ...ownYaohuoReply,
      deletePath: `/bbs/book_re_del.aspx?action=godel&id=${topic.id}&reid=x&classid=177`
    };
    const notify = jest.fn();
    const fetcher = jest.fn<typeof fetch>();
    const ensureWritableSession = jest.fn(async () => ({
      source: 'yaohuo' as const,
      identityKey: 'yaohuo:7',
      sessionEpoch: 0
    }));
    mockAlertPress('删除');
    const hook = await renderActions({
      fetcher,
      ensureWritableSession,
      notify,
      topicDetail: topic,
      topicReplies: [reply]
    });

    await act(() => hook.result.current.actions.deleteReply(reply));
    await waitFor(() =>
      expect(events).toContainEqual(
        expect.objectContaining({ operation: 'delete', phase: 'finish', outcome: 'failure' })
      )
    );
    expect(ensureWritableSession).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('回复 id 不正确'));
    expect(fetcher).not.toHaveBeenCalled();
    const writes = forumWrites(appQueryClient, { source: 'yaohuo', identityKey: 'yaohuo:7', sessionEpoch: 0 });
    expect(writes.replyChanges.size).toBe(0);
  });

  it('settles a confirmed LinuxDo edit even if the reply refresh fails', async () => {
    const fetcher = linuxDoCsrfFetcher(() => Response.json({ success: 'OK' }));
    const refreshTopicReplies = jest.fn(async () => 'failed' as const);
    const { hook } = await seedAndRender({
      fetcher,
      refreshTopicReplies,
      topicDetail: detailFor('linuxdo', { replies: [editableReply], replyCount: 1 }),
      topicReplies: [editableReply]
    });
    const snapshot = await editReplyDraft(hook, editableReply, '已成功修改的回复');
    await submitReplyDraft(hook, snapshot);
    expect(hook.result.current.topicSession.state.replyComposerIntent.kind).toBe('closed');
    expect(hook.result.current.topicSession.state.replyContent).toBe('');
    expect(fetcher.mock.calls.map(([, init]) => init?.method ?? 'GET')).toEqual(['GET', 'PUT']);
    expect(refreshTopicReplies).toHaveBeenCalledTimes(1);
  });

  async function startDeletion(windowOnly = false) {
    const reply = { ...editableReply, canDelete: true };
    const survivor = { ...editableReply, commentId: 102, floor: 3 };
    const replies = [reply, survivor];
    const topicDetail = detailFor('linuxdo', { replies: windowOnly ? [] : replies, replyCount: 2 });
    const notify = jest.fn();
    const refreshTopicReplies = jest.fn(async () => 'failed' as const);
    const receipt = Promise.withResolvers<Record<string, unknown>>();
    mockRunLinuxDoAction.mockImplementationOnce(async () => receipt.promise);
    const view = await seedAndRender({ topicDetail, topicReplies: replies, notify, refreshTopicReplies });
    const alert = mockAlertPress('删除');
    try {
      await act(() => view.hook.result.current.actions.deleteReply(reply));
      await waitFor(() => expect(mockRunLinuxDoAction).toHaveBeenCalledTimes(1));
    } finally {
      alert.mockRestore();
    }
    async function confirm() {
      await act(async () => receipt.resolve({ success: true }));
      await waitFor(() => expect(appQueryClient.isMutating()).toBe(0));
    }
    return { ...view, confirm, notify, refreshTopicReplies, topicDetail, reply, survivor };
  }

  it.each(['blurred', 'returned', 'new session'] as const)(
    'reconciles a confirmed deletion only for its original session after %s (WRITE-02)',
    async (visit) => {
      const { hook, confirm, notify, refreshTopicReplies, detailKey, repliesKey, topicDetail, survivor } =
        await startDeletion();
      await rerenderActive(hook, false);
      if (visit === 'returned') await rerenderActive(hook, true);
      if (visit === 'new session') await hook.rerender({ active: true, sessionEpochs: epochsWith({ linuxdo: 1 }) });
      await confirm();
      const expected = visit === 'new session' ? topicDetail.replies : [survivor];
      expect(cachedReplyItems(repliesKey)).toEqual(expected);
      expect(cachedTopic(detailKey)).toMatchObject({ replies: expected, replyCount: expected.length });
      expect(refreshTopicReplies).not.toHaveBeenCalled();
      expect(notify).not.toHaveBeenCalled();
    }
  );

  it.each(['publish', 'leave'])(
    'keeps a deletion confirmed during a sibling window refresh (%s, WRITE-02, TOPIC-01)',
    async (outcome) => {
      const { confirm, topicDetail, survivor, reply, repliesKey, detailKey } = await startDeletion();
      const page = Promise.withResolvers<RepliesResponse>();
      const getReplies = jest.fn<TestGetReplies>(() => page.promise);
      const sibling = await renderTopicController({
        topic: topicDetail,
        isSoleTopicRoute: () => false,
        readGateway: { getReadPlan: queryPlan, getTopic: async () => topicDetail, getReplies }
      });
      await waitForReplies(sibling, [reply, survivor]);
      const { pending } = await actStart(() => sibling.result.current.controller.refreshTopicReplies());
      await waitFor(() => expect(getReplies).toHaveBeenCalledTimes(1));
      await confirm();
      await waitForReplies(sibling, [survivor]);
      if (outcome === 'leave') await sibling.unmount();
      // A third reply arrived during the write. Decrementing twice would incorrectly report one.
      await actResolveAndWait(page, () => pending, {
        items: [reply, survivor],
        currentPage: 1,
        currentOffset: 0,
        totalCount: 3,
        hasMore: true,
        nextPage: 2,
        nextOffset: 2
      });
      expect(cachedReplyItems(repliesKey)).toEqual([survivor]);
      expect(cachedTopic(detailKey)?.replyCount).toBe(outcome === 'leave' ? 1 : 2);
      expect(getReplies).toHaveBeenCalledTimes(1);
      if (outcome === 'publish') {
        await waitFor(() => expect(sibling.result.current.controller.replyNextCursor).toBeDefined());
        expect(sibling.result.current.controller.topicReplies).toEqual([survivor]);
      }
    }
  );

  it('keeps an updated count when an overlapping partial opening omits both the deletion and arrival', async () => {
    const { detailKey, repliesKey, topicDetail, survivor, confirm } = await startDeletion(true);
    const added = { ...survivor, commentId: 103, floor: 4 };
    const partial = { ...topicDetail, replies: [survivor], replyHasMore: true, replyCompleteness: 'partial' as const };
    appQueryClient.setQueryData(detailKey, partial);
    await appQueryClient.invalidateQueries({ queryKey: detailKey, exact: true, refetchType: 'none' });
    appQueryClient.setQueryData(repliesKey, {
      pages: [
        {
          items: [survivor, added],
          totalCount: 2,
          hasMore: false,
          completeness: 'complete',
          position: { kind: 'start' }
        }
      ]
    });
    const gate = Promise.withResolvers<typeof partial>();
    const pending = appQueryClient.fetchQuery({ queryKey: detailKey, queryFn: () => gate.promise, staleTime: 0 });
    await confirm();
    expect(cachedTopic(detailKey)?.replyCount).toBe(2);
    gate.resolve(partial);
    await pending;
    expect(cachedTopic(detailKey)?.replyCount).toBe(2);
  });

  it.each(['before', 'after'] as const)(
    'keeps a concurrent reply when a full read finishes %s the delete receipt',
    async (order) => {
      const { detailKey, topicDetail, reply, survivor, confirm } = await startDeletion();
      const added = { ...survivor, commentId: 103, floor: 4 };
      const rows = order === 'before' ? [survivor, added] : [reply, survivor, added];
      const gate = Promise.withResolvers<typeof topicDetail>();
      const pending = appQueryClient.fetchQuery({ queryKey: detailKey, staleTime: 0, queryFn: () => gate.promise });
      async function receive() {
        gate.resolve({
          ...topicDetail,
          replies: rows,
          replyCompleteness: 'complete',
          replyHasMore: false,
          replyCount: rows.length
        });
        await pending;
      }
      if (order === 'before') await receive();
      await confirm();
      if (order === 'after') await receive();
      expect(cachedTopic(detailKey)).toMatchObject({ replies: [survivor, added], replyCount: 2 });
      expect(mockRunLinuxDoAction).toHaveBeenCalledTimes(1);
    }
  );

  it.each(['window only', 'new page total'] as const)(
    'counts a confirmed deletion once after %s (WRITE-02)',
    async (read) => {
      const { detailKey, repliesKey, topicDetail, survivor, confirm } = await startDeletion(read === 'window only');
      if (read === 'new page total') {
        appQueryClient.setQueryData(detailKey, { ...topicDetail, replyCount: 1 });
      }
      await confirm();
      expect(cachedReplyItems(repliesKey)).toEqual([survivor]);
      expect(cachedTopic(detailKey)).toMatchObject({
        replies: read === 'window only' ? [] : [survivor],
        replyCount: 1
      });
    }
  );

  it('drops only the deleted quote, including a late read for the same floor (WRITE-02, TOPIC-01)', async () => {
    const { confirm, topicDetail, reply, survivor } = await startDeletion();
    const plan = queryPlan('linuxdo', 'reply');
    const key = forumQueryKeys.reply(plan, topicDetail.id, reply.floor!);
    const other = forumQueryKeys.reply(plan, topicDetail.id, survivor.floor);
    const guest = forumQueryKeys.reply(queryPlan('linuxdo', 'reply', 'public:omit'), topicDetail.id, reply.floor!);
    appQueryClient.setQueryData(key, reply);
    appQueryClient.setQueryData(other, survivor);
    appQueryClient.setQueryData(guest, reply);
    const result = Promise.withResolvers<Reply>();
    const read = appQueryClient
      .fetchQuery({ queryKey: key, queryFn: () => result.promise, staleTime: 0 })
      .catch(() => null);
    await confirm();
    result.resolve(reply);
    await read;
    expect(appQueryClient.getQueryData(key)).toBeUndefined();
    expect(appQueryClient.getQueryData(other)).toEqual(survivor);
    expect(appQueryClient.getQueryData(guest)).toEqual(reply);
  });

  it('removes a reply without a competing refetch', async () => {
    const reply: Reply = { ...editableReply, canEdit: undefined, canDelete: true, contentHtml: '<p>reply</p>' };
    const refreshTopicReplies = jest.fn<Parameters<typeof useTopicActionsController>[0]['refreshTopicReplies']>(
      async () => 'completed'
    );
    const alert = mockAlertPress('删除');
    const { hook, detailKey, repliesKey } = await seedAndRender({
      refreshTopicReplies,
      topicDetail: detailFor('linuxdo', { polls: [], replies: [reply], replyCount: 1 }),
      topicReplies: [reply]
    });
    appQueryClient.setQueryData(repliesKey, {
      pages: [
        {
          items: [reply],
          currentPage: 2,
          currentOffset: 30,
          hasMore: false,
          nextPage: null,
          position: { kind: 'cursor', page: 2, offset: 30, endOffset: 42 }
        }
      ]
    });
    const expectStaleOnly = observeWriteCaches(repliesKey);

    await act(async () => {
      hook.result.current.actions.deleteReply(reply);
    });
    await waitFor(() => expect(mockRunLinuxDoAction).toHaveBeenCalledTimes(1));

    expect(cachedReplyItems(repliesKey)).toEqual([]);
    expect(cachedTopic(detailKey)).toMatchObject({ replyCount: 0, replies: [] });
    expectStaleOnly();
    expect(appQueryClient.getQueryState(detailKey)?.isInvalidated).toBe(false);
    expect(refreshTopicReplies).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'deleted',
        countAtSend: 1,
        target: { kind: 'comment-id', commentId: 101 },
        position: { kind: 'cursor', page: 2, offset: 30, endOffset: 42 }
      }),
      expect.any(Object)
    );
    alert.mockRestore();
  });

  it.each(['revoked', 'granted', 'outside the window'] as const)(
    'checks a reply deletion against the refreshed window (%s)',
    async (permission) => {
      const reply: Reply = { ...editableReply, canDelete: true };
      const alert = captureAlert();
      const hook = await renderActions({
        topicDetail: detailFor('linuxdo', { replies: [reply] }),
        topicReplies: [reply]
      });
      await act(() => hook.result.current.actions.deleteReply(reply));
      const confirm = alert.button({ text: '删除' });
      expect(confirm).toBeDefined();
      expect(mockRunLinuxDoAction).not.toHaveBeenCalled();

      const refreshedReplies =
        permission === 'outside the window' ? [] : [{ ...reply, canDelete: permission === 'granted' }];
      await hook.rerender({ sessionEpochs: initialForumSessionEpochs, topicReplies: refreshedReplies });
      await act(async () => confirm?.());

      expect(mockRunLinuxDoAction).toHaveBeenCalledTimes(permission === 'revoked' ? 0 : 1);
    }
  );

  it('does not let a queued delete open a new confirmation after returning to the topic', async () => {
    const reply = { ...editableReply, canDelete: true };
    const alert = captureAlert();
    const { hook } = await seedAndRender({
      topicDetail: detailFor('linuxdo', { replies: [reply] }),
      topicReplies: [reply]
    });
    const queued = hook.result.current.actions.deleteReply;
    await rerenderActive(hook, false);
    await rerenderActive(hook, true);
    await act(() => queued(reply));
    expect(alert.spy).not.toHaveBeenCalled();
    await act(() => hook.result.current.actions.deleteReply(reply));
    expect(alert.spy).toHaveBeenCalledTimes(1);
    await act(() => alert.dismiss(0)?.());
    expect(mockRunLinuxDoAction).not.toHaveBeenCalled();
  });

  it('settles each delete dialog once and reserves the pending delete across distinct dialogs', async () => {
    const reply = { ...editableReply, canDelete: true };
    const events = captureDiagnosticEvents();
    const outcomes = () =>
      events
        .filter((event) => event.area === 'reply' && event.operation === 'delete' && event.phase === 'finish')
        .map((event) => event.outcome);
    const show = jest.fn<(dialog: DialogRequest | null) => void>();
    const receipt = Promise.withResolvers<Record<string, unknown>>();
    mockRunLinuxDoAction.mockImplementationOnce(async () => receipt.promise);
    const { hook } = await seedAndRender({
      topicDetail: detailFor('linuxdo', { replies: [reply] }),
      topicReplies: [reply]
    });
    const detach = attachDialogHost(show);
    const open = () => {
      hook.result.current.actions.deleteReply(reply);
      const dialog = show.mock.lastCall![0]!;
      const button = dialog.buttons.find((candidate) => candidate.text === '删除')!;
      return { confirm: () => dialog.press(button), dismiss: dialog.dismiss };
    };
    try {
      await act(async () => {
        const canceled = open();
        canceled.dismiss();
        canceled.confirm();
        const first = open();
        first.confirm();
        const second = open();
        first.dismiss();
        first.confirm();
        second.confirm();
      });
      expect(outcomes()).toEqual(['canceled', 'blocked']);
      expect(mockRunLinuxDoAction).toHaveBeenCalledTimes(1);
    } finally {
      detach();
      await act(async () => receipt.resolve({ success: true }));
    }
    expect(outcomes()).toEqual(['canceled', 'blocked', 'success']);
    expect(mockRunLinuxDoAction).toHaveBeenCalledTimes(1);
  });
});
