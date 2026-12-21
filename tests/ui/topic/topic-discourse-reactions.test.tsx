import { queryPlan } from '../../helpers/readPlans';
import {
  mockRunLinuxDoAction,
  runLinuxDoActionActual,
  detail,
  editableReply,
  mockAlertPress,
  captureAlert,
  epochsWith,
  preparedFetcher,
  linuxDoCsrfFetcher,
  cachedTopic,
  cachedFirstReply,
  fetchCallsByMethod,
  detailFor,
  renderActions,
  type ActionsHook,
  seedAndRender,
  rerenderActive,
  seedTopicCache,
  setupTopicActions
} from './topicActionsFixture';
import { jsonTextResponse } from '../../helpers/jsonResponse';
import { captureDiagnosticEvents } from '../../helpers/diagnosticEvents';
import { testPostInteractionReads } from '../topicInteractionFixture';
import { describe, expect, it, jest } from '@jest/globals';
import { act, waitFor } from '@testing-library/react-native';
import { waitForState, actStart, actAndWait, actResolveAndWait } from '../../helpers/actAndWait';
import { appQueryClient, forumQueryKeys } from '@/platform/query/serverState';
import { initialForumSessionEpochs } from '@/platform/query/sessionEpochs';
import type { Reply } from '@/domain/forum/models';
import { prepareReplyContent, type PreparedReply } from '@/domain/forum/topicContentSplit';
import { LinuxDoCloudflareError } from '@/platform/network/cloudflareChallenge';
import { expectNoCalls } from '../checks';
import * as postActions from '@/features/topic/actions/useDiscoursePostActions';
import type { TopicMutationResult } from '@/features/topic/actions/topicActionRuntime';

function observePostReceipts() {
  const receipts: TopicMutationResult[] = [];
  const useActions = postActions.useDiscoursePostActions;
  jest.spyOn(postActions, 'useDiscoursePostActions').mockImplementation((inputs) =>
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

describe('topic discourse reactions', () => {
  setupTopicActions('linuxdo');

  it('reports a failed reaction configuration read as not sent', async () => {
    const receipts = observePostReceipts();
    const opening = detailFor('linuxdo', {
      canLike: true,
      liked: false,
      currentUserReaction: null,
      reactionSummary: []
    });
    const fetcher = jest.fn<typeof fetch>();
    const getLinuxDoInteractionConfig = jest.fn(async () => {
      throw new Error('offline');
    });
    const { hook } = await seedAndRender({
      topicDetail: opening,
      fetcher,
      interactionReads: { getLinuxDoInteractionConfig }
    });
    await act(async () => {
      await hook.result.current.actions.reactToPost(opening.commentId!);
    });
    expect(getLinuxDoInteractionConfig).toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
    expect(receipts).toEqual([{ receipt: 'not-sent', page: 'current' }]);
  });

  it.each([true, false])('keeps an incomplete boost receipt uncertain with current session %s', async (same) => {
    const receipts = observePostReceipts();
    const opening = detailFor('linuxdo', { siteExtension: { boosts: [], canBoost: true } });
    let current = true;
    const fetcher = linuxDoCsrfFetcher(() => {
      current = same;
      return jsonTextResponse({});
    });
    const { hook } = await seedAndRender({
      topicDetail: opening,
      fetcher,
      isWritableSessionTicketCurrent: () => current
    });
    await act(async () => hook.result.current.actions.openBoostComposer(opening.commentId!));
    await act(async () => hook.result.current.actions.changeBoostContent('合影'));
    await act(async () =>
      expect(await hook.result.current.actions.submitBoost()).toMatchObject({ receipt: 'uncertain' })
    );
    expect(fetchCallsByMethod(fetcher, 'POST')).toHaveLength(1);
    expect(receipts).toEqual([{ receipt: 'uncertain', page: same ? 'current' : 'stale' }]);
  });

  it('retains confirmed boost delivery when the account changes before the response returns', async () => {
    const receipts = observePostReceipts();
    const opening = detailFor('linuxdo', { siteExtension: { boosts: [], canBoost: true } });
    let current = true;
    const fetcher = linuxDoCsrfFetcher(() => {
      current = false;
      return jsonTextResponse({ id: 99, cooked: '<p>合影</p>', user: { id: 7, username: 'alice' }, can_delete: true });
    });
    const { hook } = await seedAndRender({
      topicDetail: opening,
      fetcher,
      isWritableSessionTicketCurrent: () => current
    });
    await act(async () => hook.result.current.actions.openBoostComposer(opening.commentId!));
    await act(async () => hook.result.current.actions.changeBoostContent('合影'));
    await act(async () =>
      expect(await hook.result.current.actions.submitBoost()).toMatchObject({
        receipt: 'confirmed',
        page: 'stale',
        sync: 'skipped'
      })
    );
    expect(fetchCallsByMethod(fetcher, 'POST')).toHaveLength(1);
    expect(receipts).toEqual([{ receipt: 'confirmed', sync: 'skipped', page: 'stale' }]);
  });

  function reactionPost(postId: number, id: string | null, count: number) {
    return {
      id: postId,
      post_number: 2,
      username: 'alice',
      cooked: '<p>body</p>',
      created_at: '2026-07-20T00:00:00.000Z',
      actions_summary: [{ id: 2, count, can_act: true, acted: id === 'heart' }],
      like_count: count,
      reactions: id ? [{ id, type: 'emoji', count }] : [],
      current_user_reaction: id ? { id, can_undo: true } : null
    };
  }

  it.each(
    [false, true].flatMap((reactionsEnabled) => [
      ...[200, 401, 403, 404, 422].map((status) => ({ reactionsEnabled, status, receipt: 'conflict' })),
      { reactionsEnabled, status: 200, receipt: 'error' },
      { reactionsEnabled, status: 200, receipt: 'errors' }
    ])
  )(
    'rechecks an uncertain post interaction ($receipt) without toggling again ($status, reactions $reactionsEnabled)',
    async ({ reactionsEnabled, status, receipt }) => {
      const opening = detailFor('linuxdo', {
        canLike: true,
        liked: false,
        currentUserReaction: null,
        reactionSummary: []
      });
      const id = opening.commentId!;
      const config = await testPostInteractionReads().getLinuxDoInteractionConfig();
      const onSessionExpired = jest.fn();
      const fetcher = linuxDoCsrfFetcher(() =>
        Response.json(
          receipt === 'conflict'
            ? { ...reactionPost(id, 'heart', 2), errors: ['failed'] }
            : receipt === 'error'
              ? { error: 'upstream timeout' }
              : { errors: ['upstream timeout'] },
          { status }
        )
      );
      const { hook } = await seedAndRender({
        topicDetail: opening,
        fetcher,
        onSessionExpired,
        interactionReads: { getLinuxDoInteractionConfig: async () => ({ ...config, reactionsEnabled }) }
      });
      await actAndWait(() =>
        expect(hook.result.current.actions.reactToPost(id)).resolves.toMatchObject({ receipt: 'uncertain' })
      );
      expect(onSessionExpired).toHaveBeenCalledTimes(status === 401 ? 1 : 0);
      expect(hook.result.current.actions.decisionFor({ action: 'like', target: opening }).reason === 'verify').toBe(
        true
      );
      await actAndWait(() => hook.result.current.actions.reactToPost(id));
      expect(fetchCallsByMethod(fetcher, reactionsEnabled ? 'PUT' : 'POST')).toHaveLength(1);
    }
  );

  it.each([false, true].flatMap((reactionsEnabled) => [403, 422, 429].map((status) => ({ reactionsEnabled, status }))))(
    'rolls back and reports an explicit post rejection once ($status, reactions $reactionsEnabled)',
    async ({ reactionsEnabled, status }) => {
      const opening = detailFor('linuxdo', {
        canLike: true,
        liked: false,
        currentUserReaction: null,
        reactionSummary: []
      });
      const config = await testPostInteractionReads().getLinuxDoInteractionConfig();
      const notify = jest.fn();
      const fetcher = linuxDoCsrfFetcher(() => Response.json({ errors: ['permission denied'] }, { status }));
      const { hook, detailKey } = await seedAndRender({
        topicDetail: opening,
        fetcher,
        notify,
        interactionReads: { getLinuxDoInteractionConfig: async () => ({ ...config, reactionsEnabled }) }
      });
      await actAndWait(() =>
        expect(hook.result.current.actions.reactToPost(opening.commentId!)).resolves.toMatchObject({
          receipt: 'rejected'
        })
      );
      expect(fetchCallsByMethod(fetcher, reactionsEnabled ? 'PUT' : 'POST')).toHaveLength(1);
      expect(cachedTopic(detailKey)?.liked).toBe(false);
      expect(hook.result.current.actions.decisionFor({ action: 'like', target: opening }).reason === 'verify').not.toBe(
        true
      );
      expect(notify).toHaveBeenCalledTimes(1);
      expect(notify).toHaveBeenCalledWith('permission denied');
    }
  );

  it.each([false, true])(
    'reconciles the confirmed reaction when the route resumes before its receipt: %s',
    async (resume) => {
      const opening = detailFor('linuxdo', { canLike: true, currentUserReaction: null, reactionSummary: [] });
      const receipt = Promise.withResolvers<ReturnType<typeof reactionPost>>();
      mockRunLinuxDoAction.mockImplementationOnce(async (...args) => {
        const input = args[0] as Parameters<typeof runLinuxDoActionActual>[0];
        await input.fetcher!('https://fixture.invalid/reaction', { method: 'PUT' });
        return receipt.promise;
      });
      const fetcher = preparedFetcher(() => new Response('{}'));
      const { hook, detailKey } = await seedAndRender({ topicDetail: opening, fetcher });
      const { pending: writing } = await actStart(() =>
        hook.result.current.actions.reactToPost(opening.commentId!, 'laughing')
      );
      await waitForState(() => expect(fetcher).toHaveBeenCalledTimes(1));
      await rerenderActive(hook, false);
      if (resume) await rerenderActive(hook, true);
      await actResolveAndWait(receipt, () => writing, reactionPost(opening.commentId!, 'laughing', 7));
      expect(cachedTopic(detailKey)?.reactionSummary).toEqual([{ id: 'laughing', count: 7 }]);
      expect(hook.result.current.actions.decisionFor({ action: 'like', target: opening }).reason === 'verify').not.toBe(
        true
      );
    }
  );

  it('switches and cancels custom reactions on a comment using one request and the returned counts', async () => {
    const events = captureDiagnosticEvents();
    const reply: Reply = {
      ...editableReply,
      canLike: true,
      currentUserReaction: { id: 'heart', canUndo: true },
      reactionSummary: [{ id: 'heart', count: 3 }]
    };
    const opening = detailFor('linuxdo', { replies: [reply] });
    let selected: string | null = 'bili_057';
    const fetcher = linuxDoCsrfFetcher(() => jsonTextResponse(reactionPost(101, selected, 7)), { csrf: 'token' });
    const { hook, detailKey, repliesKey } = await seedAndRender({
      topicDetail: opening,
      topicReplies: [reply],
      fetcher
    });
    const sameAccountWindows = [
      forumQueryKeys.replies(detailKey, 'oldest', '', 'parent'),
      forumQueryKeys.replies(detailKey, 'newest', '', 'child')
    ];
    const differentEpoch = forumQueryKeys.topic(
      queryPlan('linuxdo', 'topic', '', epochsWith({ linuxdo: initialForumSessionEpochs.linuxdo + 1 }).linuxdo),
      opening.id
    );
    const differentReadPlan = forumQueryKeys.topic(queryPlan('linuxdo', 'topic', 'public-only'), opening.id);
    const unrelatedWindows = [
      forumQueryKeys.replies(differentEpoch, 'oldest', '', 'old-account'),
      forumQueryKeys.replies(differentReadPlan, 'oldest', '', 'other-topic-plan'),
      forumQueryKeys.replies(detailKey, 'oldest', 'public-only', 'other-reply-plan')
    ];
    for (const key of [...sameAccountWindows, ...unrelatedWindows]) {
      appQueryClient.setQueryData(key, appQueryClient.getQueryData(repliesKey));
    }
    await act(async () =>
      expect(await hook.result.current.actions.reactToPost(101, 'bili_057')).toMatchObject({
        receipt: 'confirmed',
        page: 'current'
      })
    );
    expect(cachedFirstReply(repliesKey)).toMatchObject({
      currentUserReaction: { id: 'bili_057', canUndo: true },
      reactionSummary: [{ id: 'bili_057', count: 7 }]
    });
    for (const key of sameAccountWindows) expect(cachedFirstReply(key)).toEqual(cachedFirstReply(repliesKey));
    for (const key of unrelatedWindows) expect(cachedFirstReply(key)).toEqual(reply);
    expect(cachedTopic(detailKey)?.replies[0].currentUserReaction?.id).toBe('bili_057');
    selected = null;
    await actAndWait(() => hook.result.current.actions.reactToPost(101));
    expect(cachedFirstReply(repliesKey)?.currentUserReaction).toBeNull();
    for (const key of sameAccountWindows) expect(cachedFirstReply(key)).toEqual(cachedFirstReply(repliesKey));
    for (const key of unrelatedWindows) expect(cachedFirstReply(key)).toEqual(reply);
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ phase: 'apply', requestType: 'toggle-reaction', mode: 'add', localApplied: true }),
        expect.objectContaining({ phase: 'apply', requestType: 'toggle-reaction', mode: 'remove', localApplied: true }),
        expect.objectContaining({ phase: 'parse', requestType: 'toggle-reaction', state: 'confirmed' })
      ])
    );
    expect(JSON.stringify(events)).not.toMatch(/bili_057|token|alice/);
    expect(fetchCallsByMethod(fetcher, 'PUT').map(([url]) => String(url))).toEqual([
      'https://linux.do/discourse-reactions/posts/101/custom-reactions/bili_057/toggle.json',
      'https://linux.do/discourse-reactions/posts/101/custom-reactions/bili_057/toggle.json'
    ]);
  });

  it('blocks concurrent reactions and boosts on one post and rolls back an explicit rejection', async () => {
    const events = captureDiagnosticEvents();
    const opening = detailFor('linuxdo', {
      canLike: true,
      currentUserReaction: null,
      reactionSummary: [],
      siteExtension: { boosts: [], canBoost: true }
    });
    const pendingResponse = Promise.withResolvers<Response>();
    const fetcher = linuxDoCsrfFetcher(() => pendingResponse.promise, { csrf: 'token' });
    const { hook, detailKey } = await seedAndRender({ topicDetail: opening, fetcher });
    const { pending: first } = await actStart(() =>
      hook.result.current.actions.reactToPost(opening.commentId!, 'laughing')
    );
    await waitForState(() => expect(fetcher).toHaveBeenCalledTimes(2));
    expect(cachedTopic(detailKey)?.currentUserReaction?.id).toBe('laughing');
    try {
      await act(async () => {
        expect(await hook.result.current.actions.reactToPost(opening.commentId!, 'heart')).toMatchObject({
          receipt: 'not-sent'
        });
        hook.result.current.actions.openBoostComposer(opening.commentId!);
      });
      await act(async () => hook.result.current.actions.changeBoostContent('合影'));
      expect(hook.result.current.actions.decisionFor({ action: 'boost', target: opening }).reason).toBe('pending');
      await act(async () =>
        expect(await hook.result.current.actions.submitBoost()).toMatchObject({ receipt: 'not-sent' })
      );
    } finally {
      await actResolveAndWait(pendingResponse, () => first, new Response('{"errors":["too many"]}', { status: 429 }));
    }
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(cachedTopic(detailKey)?.currentUserReaction).toBeNull();
    expect(hook.result.current.actions.decisionFor({ action: 'like', target: opening }).reason === 'verify').not.toBe(
      true
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        phase: 'rollback',
        state: 'local',
        requestType: 'toggle-reaction',
        isServerRejected: true
      })
    );
  });

  it.each([
    { stage: 'token', challenge: true, writes: 0 },
    { stage: 'reaction', challenge: true, writes: 1 },
    { stage: 'reaction', challenge: false, writes: 1 }
  ])(
    'routes a $stage rejection to website verification only for CF ($challenge)',
    async ({ stage, challenge, writes }) => {
      mockRunLinuxDoAction.mockImplementation(runLinuxDoActionActual);
      const opening = detailFor('linuxdo', { canLike: true, currentUserReaction: null });
      const showLinuxDoVerification = jest.fn();
      const fetcher = preparedFetcher((input) => {
        if (String(input).endsWith('/session/csrf') && stage !== 'token') return Response.json({ csrf: 'fixture' });
        return challenge
          ? new Response('<title>Just a moment...</title>', {
              status: 403,
              headers: { 'cf-mitigated': 'challenge', 'content-type': 'text/html' }
            })
          : Response.json({ errors: ['permission denied'] }, { status: 403 });
      });
      const { hook } = await seedAndRender({ topicDetail: opening, showLinuxDoVerification, fetcher });
      await actAndWait(() =>
        expect(hook.result.current.actions.reactToPost(opening.commentId!)).resolves.toMatchObject({
          receipt: stage === 'token' ? 'not-sent' : challenge ? 'uncertain' : 'rejected'
        })
      );
      expect(showLinuxDoVerification).toHaveBeenCalledTimes(Number(challenge));
      expect(fetchCallsByMethod(fetcher, 'PUT')).toHaveLength(writes);
      expect(hook.result.current.actions.decisionFor({ action: 'like', target: opening }).reason === 'verify').toBe(
        stage === 'reaction' && challenge
      );
      if (challenge) {
        expect(showLinuxDoVerification).toHaveBeenCalledWith(
          'linux.do 需要完成 Cloudflare 验证',
          expect.objectContaining({ kind: 'website', isCurrent: expect.any(Function) })
        );
      }
    }
  );

  const boostReply: Reply = { ...editableReply, siteExtension: { boosts: [], canBoost: true } };
  const boostTopic = detailFor('linuxdo', {
    replies: [boostReply],
    replyCount: 1,
    siteExtension: { boosts: [], canBoost: true }
  });
  const boostReceipt = { id: 99, cooked: '<p>合影</p>', can_delete: true, user: { id: 7, username: 'alice' } };
  async function startBoost(fetcher = linuxDoCsrfFetcher(() => jsonTextResponse(boostReceipt))) {
    const { hook, repliesKey } = await seedAndRender({ topicDetail: boostTopic, topicReplies: [boostReply], fetcher });
    const actions = () => hook.result.current.actions;
    await act(() => actions().openBoostComposer(boostReply.commentId!));
    const type = actions().changeBoostContent;
    await act(() => type('合'));
    await act(() => type('合影'));
    expect(actions().boostComposer?.content).toBe('合影');
    return { hook, actions, fetcher, repliesKey };
  }

  it.each(['switch post', 'close', 'reopen', 'edit', 'restore text', 'switch session'] as const)(
    'rejects queued boost events after %s (WRITE-03)',
    async (change) => {
      const { hook, actions, fetcher } = await startBoost();
      const old = actions();
      if (change === 'switch session') await hook.rerender({ active: true, sessionEpochs: epochsWith({ linuxdo: 1 }) });
      if (change === 'switch post') await act(() => actions().openBoostComposer(boostTopic.commentId!));
      if (change === 'close' || change === 'reopen') await act(() => actions().closeBoostComposer());
      if (change === 'reopen' || change === 'switch session')
        await act(() => actions().openBoostComposer(boostReply.commentId!));
      if (change === 'edit' || change === 'restore text') await act(() => actions().changeBoostContent('新草稿'));
      if (change === 'restore text') await act(() => actions().changeBoostContent('合影'));
      const current = actions().boostComposer;
      await actAndWait(() => old.submitBoost());
      expect(fetchCallsByMethod(fetcher, 'POST')).toHaveLength(0);
      if (change !== 'edit' && change !== 'restore text') {
        await act(() => old.changeBoostContent('延迟输入'));
        expect(actions().boostComposer).toEqual(current);
        await act(() => old.closeBoostComposer());
      }
      expect(actions().boostComposer).toEqual(current);
    }
  );

  it('checks the boost draft again after asynchronous preparation (WRITE-03)', async () => {
    const emojis = Promise.withResolvers<Record<string, string>>();
    const getEmojiUrls = jest.fn(() => emojis.promise);
    const fetcher = linuxDoCsrfFetcher(() => jsonTextResponse(boostReceipt));
    const { hook } = await seedAndRender({
      topicDetail: boostTopic,
      topicReplies: [boostReply],
      fetcher,
      interactionReads: { getEmojiUrls }
    });
    const actions = () => hook.result.current.actions;
    await act(() => actions().openBoostComposer(boostReply.commentId!));
    await act(() => actions().changeBoostContent('合影'));
    const { pending } = await actStart(() => actions().submitBoost());
    await waitForState(() => expect(getEmojiUrls).toHaveBeenCalled());
    await act(() => actions().changeBoostContent('新草稿'));
    await actResolveAndWait(emojis, () => pending, {});
    expect(fetchCallsByMethod(fetcher, 'POST')).toHaveLength(0);
    expect(actions().boostComposer?.content).toBe('新草稿');
  });

  it.each(['close', 'reopen', 'switch'] as const)(
    'clears only the submitted boost draft after %s (WRITE-03)',
    async (change) => {
      const receipt = Promise.withResolvers<Response>();
      const { actions, fetcher, repliesKey } = await startBoost(linuxDoCsrfFetcher(() => receipt.promise));
      const { pending } = await actStart(() => actions().submitBoost());
      await waitForState(() => expect(fetchCallsByMethod(fetcher, 'POST')).toHaveLength(1));
      await act(() => actions().closeBoostComposer());
      if (change === 'reopen') await act(() => actions().openBoostComposer(boostReply.commentId!));
      if (change === 'switch') {
        await act(() => actions().openBoostComposer(boostTopic.commentId!));
        await act(() => actions().changeBoostContent('主楼草稿'));
      }
      await actResolveAndWait(receipt, () => pending, jsonTextResponse(boostReceipt));
      expect(cachedFirstReply(repliesKey)?.siteExtension?.boostCount).toBe(1);
      if (change === 'reopen') {
        expect(actions().boostComposer?.content).toBe('合影');
      } else {
        if (change === 'switch') expect(actions().boostComposer?.content).toBe('主楼草稿');
        await act(() => actions().openBoostComposer(boostReply.commentId!));
        expect(actions().boostComposer?.content).toBe('');
      }
    }
  );

  it('adds short text and custom emoji to the target comment without creating a floor', async () => {
    const events = captureDiagnosticEvents();
    const reply: Reply = { ...editableReply, siteExtension: { boosts: [], canBoost: true } };
    const opening = detailFor('linuxdo', { replies: [reply], replyCount: 1 });
    const { detailKey, repliesKey } = seedTopicCache(opening, [reply]);
    const created = {
      id: 99,
      cooked: '<p>合影 <img class="emoji" alt=":bili_057:" src="/bili.png"></p>',
      can_delete: true,
      user: { id: 7, username: 'alice' }
    };
    const fetcher = linuxDoCsrfFetcher(
      (_input, init) => {
        if (init?.method === 'POST') {
          appQueryClient.setQueryData<{ pages: { items: Reply[] }[] }>(
            repliesKey,
            (current) =>
              current && {
                ...current,
                pages: current.pages.map((page) => ({
                  ...page,
                  items: page.items.map((item) => ({
                    ...item,
                    siteExtension: { ...item.siteExtension, boostCount: 4 }
                  }))
                }))
              }
          );
        }
        return jsonTextResponse(created);
      },
      { csrf: 'token' }
    );
    const hook = await renderActions({ topicDetail: opening, topicReplies: [reply], fetcher });
    await act(async () => hook.result.current.actions.openBoostComposer(opening.commentId!));
    await act(async () => hook.result.current.actions.changeBoostContent('主楼草稿'));
    await act(async () => hook.result.current.actions.openBoostComposer(101));
    await act(async () => hook.result.current.actions.changeBoostContent('合影 :bili_057:'));
    await act(async () =>
      expect(await hook.result.current.actions.submitBoost()).toMatchObject({ receipt: 'confirmed', page: 'current' })
    );
    expect(cachedFirstReply(repliesKey)?.siteExtension).toMatchObject({
      boostCount: 5,
      boosts: [
        { id: 99, content: [{ text: '合影 ' }, { emoji: ':bili_057:', imageUrl: 'https://linux.do/bili.png' }] }
      ],
      canBoost: false
    });
    expect(cachedTopic(detailKey)?.replyCount).toBe(1);
    expect(hook.result.current.actions.boostComposer).toBeNull();
    await act(async () => hook.result.current.actions.openBoostComposer(opening.commentId!));
    expect(hook.result.current.actions.boostComposer?.content).toBe('主楼草稿');
    const writes = fetchCallsByMethod(fetcher, 'POST');
    expect(writes).toHaveLength(1);
    expect(String(writes[0][0])).toBe('https://linux.do/discourse-boosts/posts/101/boosts.json');
    expect(new URLSearchParams(String(writes[0][1]?.body)).get('raw')).toBe('合影 :bili_057:');
    const intent = events.find((event) => event.phase === 'intent' && event.requestType === 'create-boost');
    expect(intent).toMatchObject({ topicRef: expect.stringMatching(/^topic-\d+$/), floor: 2 });
    const reconciliation = events.find(
      (event) => event.operation === 'interaction-reconcile' && event.phase === 'intent'
    );
    expect(reconciliation).toMatchObject({ parentTraceId: intent?.traceId });
    expect(events).toContainEqual(
      expect.objectContaining({
        operation: 'interaction-reconcile',
        phase: 'finish',
        traceId: reconciliation?.traceId,
        outcome: 'failure'
      })
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        traceId: intent?.traceId,
        phase: 'finish',
        outcome: 'partial',
        reason: 'refresh_failed'
      })
    );
    expect(JSON.stringify(events)).not.toMatch(/合影|bili_057|alice|token/);
  });

  it.each(['lost response', 'HTTP 503'])(
    'preserves a boost draft after %s and only reads on retry',
    async (failure) => {
      const events = captureDiagnosticEvents();
      const opening = detailFor('linuxdo', { siteExtension: { boosts: [], canBoost: true } });
      const fetcher = linuxDoCsrfFetcher(
        () => {
          if (failure === 'HTTP 503') return new Response('{"errors":["结果未能返回"]}', { status: 503 });
          throw new Error('response lost');
        },
        { csrf: 'token' }
      );
      const { hook } = await seedAndRender({ topicDetail: opening, fetcher });
      const composeAndSubmit = async (target: ActionsHook) => {
        await act(async () => target.result.current.actions.openBoostComposer(opening.commentId!));
        await act(async () => target.result.current.actions.changeBoostContent('合影'));
        const ok = await act(async () => await target.result.current.actions.submitBoost());
        return ok;
      };
      expect(await composeAndSubmit(hook)).toMatchObject({ receipt: 'uncertain' });
      expect(hook.result.current.actions.boostComposer?.content).toBe('合影');
      expect(hook.result.current.actions.decisionFor({ action: 'like', target: opening }).reason === 'verify').toBe(
        true
      );
      await actAndWait(() => hook.result.current.actions.submitBoost());
      await hook.unmount();
      const reopened = await renderActions({ topicDetail: opening, fetcher });
      await composeAndSubmit(reopened);
      expect(fetchCallsByMethod(fetcher, 'POST')).toHaveLength(1);
      expect(events).toContainEqual(
        expect.objectContaining({
          phase: 'apply',
          state: 'unconfirmed',
          didDispatch: true,
          serverConfirmed: false,
          requestType: 'create-boost',
          reason: 'unconfirmed'
        })
      );
      expect(events).toContainEqual(
        expect.objectContaining({ operation: 'interaction-reconcile', phase: 'finish', outcome: 'failure' })
      );
    }
  );

  it('rechecks the specific boost from a delayed delete confirmation and rejects counts alone', async () => {
    const dialog = captureAlert();
    const receipts = observePostReceipts();
    const boost = {
      id: 91827,
      user: { source: 'linuxdo' as const, username: 'sample', url: 'https://linux.do/u/sample' },
      content: [{ text: 'content' }],
      canDelete: true
    };
    const reply: Reply = { ...editableReply, siteExtension: { boosts: [boost], boostCount: 1 } };
    const getReply = jest
      .fn<ReturnType<typeof testPostInteractionReads>['getReply']>()
      .mockResolvedValueOnce(prepareReplyContent({ ...reply, siteExtension: { boostCount: 1 } }, 'linuxdo'))
      .mockResolvedValueOnce(
        prepareReplyContent({ ...reply, siteExtension: { boosts: [], boostCount: 0, canBoost: true } }, 'linuxdo')
      );
    const response = Promise.withResolvers<Response>();
    const fetcher = linuxDoCsrfFetcher(() => response.promise);
    const { hook, repliesKey } = await seedAndRender({
      topicDetail: detailFor('linuxdo', { replies: [reply] }),
      topicReplies: [reply],
      fetcher,
      interactionReads: { getReply }
    });
    const decide = () => hook.result.current.actions.decisionFor({ action: 'boost', target: reply }).reason;
    const ask = async () => {
      await act(async () => hook.result.current.actions.deleteBoost(101, boost.id));
      return dialog.button({ style: 'destructive' })!;
    };
    const confirm = await ask();
    await act(async () => {
      confirm();
    });
    await waitFor(() => expect(fetchCallsByMethod(fetcher, 'DELETE')).toHaveLength(1));
    const delayed = await ask();
    await act(async () => {
      response.resolve(new Response('{}'));
    });
    await waitFor(() => expect(receipts[0]?.receipt).toBe('uncertain'));
    await waitFor(() => expect(decide()).toBe('verify'));
    await act(async () => {
      delayed();
    });
    await waitFor(() => expect(getReply.mock.calls.length + fetchCallsByMethod(fetcher, 'DELETE').length).toBe(2));
    expect(fetchCallsByMethod(fetcher, 'DELETE')).toHaveLength(1);
    expect(getReply).toHaveBeenCalledTimes(1);
    expect(decide()).toBe('verify');
    expect(cachedFirstReply(repliesKey)?.siteExtension?.boosts).toEqual([boost]);
    await actAndWait(() => hook.result.current.actions.recheckLinuxDoPost(101));
    expect(decide()).not.toBe('verify');
    expect(cachedFirstReply(repliesKey)?.siteExtension?.boosts).toEqual([]);
  });

  it.each([204, 200])(
    'checks HTTP %i before applying a boost deletion and keeps private fields out of diagnostics',
    async (status) => {
      const receipts = observePostReceipts();
      const events = captureDiagnosticEvents();
      const boost = {
        id: 91827,
        user: { source: 'linuxdo' as const, username: 'PRIVATE_USER', url: 'https://linux.do/u/private' },
        content: [{ text: 'PRIVATE_BOOST' }],
        canDelete: true
      };
      const reply: Reply = { ...editableReply, siteExtension: { boosts: [boost], boostCount: 1 } };
      const opening = detailFor('linuxdo', { replies: [reply] });
      const getReply = jest.fn<ReturnType<typeof testPostInteractionReads>['getReply']>(async () =>
        prepareReplyContent({ ...reply, siteExtension: { boosts: [], boostCount: 0, canBoost: true } }, 'linuxdo')
      );
      const fetcher = linuxDoCsrfFetcher(() => new Response(status === 204 ? null : '{}', { status }), {
        csrf: 'PRIVATE_CSRF'
      });
      mockAlertPress('删除');
      const { hook, repliesKey } = await seedAndRender({
        topicDetail: opening,
        topicReplies: [reply],
        fetcher,
        interactionReads: { getReply }
      });
      await act(async () => hook.result.current.actions.deleteBoost(101, boost.id));
      await waitFor(() => expect(receipts).toHaveLength(1));
      if (status === 200) {
        expect(receipts[0]).toMatchObject({ receipt: 'uncertain' });
        expect(cachedFirstReply(repliesKey)?.siteExtension).toMatchObject({
          boosts: [boost]
        });
        expect(hook.result.current.actions.decisionFor({ action: 'boost', target: reply }).reason).toBe('verify');
        expect(getReply).not.toHaveBeenCalled();
        expect(JSON.stringify(events)).not.toMatch(/PRIVATE_|91827/);
        return;
      }
      await waitFor(() => expect(getReply).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(hook.result.current.actions.actionBusy).toBe(false));
      expect(fetchCallsByMethod(fetcher, 'DELETE')).toHaveLength(1);
      expect(cachedFirstReply(repliesKey)?.siteExtension).toMatchObject({ boosts: [], boostCount: 0, canBoost: true });
      const intent = events.find((event) => event.phase === 'intent' && event.requestType === 'delete-boost');
      expect(intent).toBeDefined();
      const reconciliation = events.find(
        (event) => event.phase === 'intent' && event.operation === 'interaction-reconcile'
      );
      expect(reconciliation).toMatchObject({ parentTraceId: intent?.traceId });
      expect(events).toContainEqual(
        expect.objectContaining({
          traceId: reconciliation?.traceId,
          phase: 'finish',
          outcome: 'success',
          state: 'confirmed'
        })
      );
      expect(events).toContainEqual(
        expect.objectContaining({ traceId: intent?.traceId, phase: 'finish', outcome: 'success' })
      );
      expect(JSON.stringify(events)).not.toMatch(/PRIVATE_|91827/);
    }
  );

  it.each(['empty', 'missing id', 'blank id'])(
    'keeps an incomplete reaction response unconfirmed (%s)',
    async (kind) => {
      const events = captureDiagnosticEvents();
      const opening = detailFor('linuxdo', { canLike: true, currentUserReaction: null });
      const body =
        kind === 'empty'
          ? {}
          : {
              ...reactionPost(opening.commentId!, null, 0),
              current_user_reaction: kind === 'blank id' ? { id: ' ', can_undo: true } : { can_undo: true }
            };
      const fetcher = linuxDoCsrfFetcher(() => Response.json(body), { csrf: 'PRIVATE_CSRF' });
      const { hook } = await seedAndRender({ topicDetail: opening, fetcher });
      await act(async () =>
        expect(await hook.result.current.actions.reactToPost(opening.commentId!, 'heart')).toMatchObject({
          receipt: 'uncertain'
        })
      );
      expect(hook.result.current.actions.decisionFor({ action: 'like', target: opening }).reason === 'verify').toBe(
        true
      );
      expect(events).toContainEqual(
        expect.objectContaining({ phase: 'finish', outcome: 'failure', reason: 'invalid_response' })
      );
      expect(events.some((event) => event.serverConfirmed === true)).toBe(false);
      expect(fetchCallsByMethod(fetcher, 'PUT')).toHaveLength(1);
      expect(JSON.stringify(events)).not.toContain('PRIVATE_CSRF');
    }
  );

  it('records a stale post reconciliation without reading through a changed identity', async () => {
    const events = captureDiagnosticEvents();
    const getReply = jest.fn<ReturnType<typeof testPostInteractionReads>['getReply']>();
    const { hook } = await seedAndRender({
      topicDetail: detailFor('linuxdo'),
      isWritableSessionTicketCurrent: () => false,
      interactionReads: { getReply }
    });
    await act(async () =>
      expect(await hook.result.current.actions.recheckLinuxDoPost(detail.commentId!)).toBe('stale')
    );
    expect(getReply).not.toHaveBeenCalled();
    expect(events).toContainEqual(
      expect.objectContaining({
        operation: 'interaction-reconcile',
        phase: 'finish',
        outcome: 'stale',
        reason: 'stale'
      })
    );
  });

  it.each(['config loaded', 'verification required'])(
    'stops a reaction after leaving the route while settings are loading (%s)',
    async (result) => {
      const opening = detailFor('linuxdo', { canLike: true, currentUserReaction: null });
      const showLinuxDoVerification = jest.fn();
      const loading =
        Promise.withResolvers<
          Awaited<ReturnType<ReturnType<typeof testPostInteractionReads>['getLinuxDoInteractionConfig']>>
        >();
      const { hook } = await seedAndRender({
        showLinuxDoVerification,
        topicDetail: opening,
        interactionReads: { getLinuxDoInteractionConfig: () => loading.promise }
      });
      const { pending } = await actStart(() => hook.result.current.actions.reactToPost(opening.commentId!, 'heart'));
      await rerenderActive(hook, false);
      await act(async () => {
        if (result === 'config loaded') loading.resolve(await testPostInteractionReads().getLinuxDoInteractionConfig());
        else loading.reject(new LinuxDoCloudflareError());
        await expect(pending).resolves.toMatchObject({ receipt: 'not-sent' });
      });
      expectNoCalls({ mockRunLinuxDoAction, showLinuxDoVerification });
    }
  );

  it.each(['opening', 'reply'] as const)(
    'shares an in-flight %s interaction recheck and permits a later read',
    async (target) => {
      const reply: Reply = { ...editableReply, canLike: true, currentUserReaction: null };
      const opening = detailFor('linuxdo', { canLike: true, currentUserReaction: null, replies: [reply] });
      const postId = target === 'opening' ? opening.commentId! : reply.commentId!;
      const result = prepareReplyContent(
        { ...reply, commentId: postId, floor: target === 'opening' ? 1 : 2 },
        'linuxdo'
      );
      const response = Promise.withResolvers<PreparedReply>();
      const getReply = jest.fn<ReturnType<typeof testPostInteractionReads>['getReply']>(() => response.promise);
      const { hook } = await seedAndRender({
        topicDetail: opening,
        topicReplies: [reply],
        interactionReads: { getReply }
      });
      const { first, second } = await act(async () => ({
        first: hook.result.current.actions.recheckLinuxDoPost(postId),
        second: hook.result.current.actions.recheckLinuxDoPost(postId)
      }));
      const concurrentRequests = getReply.mock.calls.length;
      await act(async () => {
        response.resolve(result);
        expect(await first).toBe('completed');
        expect(await second).toBe('completed');
      });
      await act(async () => expect(await hook.result.current.actions.recheckLinuxDoPost(postId)).toBe('completed'));
      await hook.unmount();
      expect(concurrentRequests).toBe(1);
      expect(getReply).toHaveBeenCalledTimes(2);
    }
  );

  function delayedReactionRead() {
    const opening = detailFor('linuxdo', { canLike: true, currentUserReaction: null, reactionSummary: [] });
    const response = Promise.withResolvers<PreparedReply>();
    const getReply = jest.fn<ReturnType<typeof testPostInteractionReads>['getReply']>(() => response.promise);
    function finishRead<T>(pending: Promise<T>) {
      return act(async () => {
        response.resolve(
          prepareReplyContent(
            {
              ...editableReply,
              commentId: opening.commentId!,
              floor: 1,
              canLike: true,
              currentUserReaction: null,
              reactionSummary: []
            },
            'linuxdo'
          )
        );
        return pending;
      });
    }
    return { opening, getReply, finishRead };
  }

  it('keeps a confirmed reaction when an earlier interaction recheck ignores cancellation', async () => {
    const { opening, getReply, finishRead } = delayedReactionRead();
    const fetcher = linuxDoCsrfFetcher(() => jsonTextResponse(reactionPost(opening.commentId!, 'laughing', 1)), {
      csrf: 'token'
    });
    const { hook, detailKey } = await seedAndRender({ topicDetail: opening, fetcher, interactionReads: { getReply } });
    const { pending } = await actStart(() => hook.result.current.actions.recheckLinuxDoPost(opening.commentId!));
    await act(async () =>
      expect(await hook.result.current.actions.reactToPost(opening.commentId!, 'laughing')).toMatchObject({
        receipt: 'confirmed',
        page: 'current'
      })
    );
    expect(cachedTopic(detailKey)?.currentUserReaction?.id).toBe('laughing');
    const aborted = getReply.mock.calls[0][0].signal?.aborted;
    const reconciled = await finishRead(pending);
    const current = cachedTopic(detailKey)?.currentUserReaction;
    await hook.unmount();
    expect(current?.id).toBe('laughing');
    expect(aborted).toBe(true);
    expect(reconciled).toBe('stale');
    expect(fetchCallsByMethod(fetcher, 'PUT')).toHaveLength(1);
  });

  it('keeps the confirmed reaction in a reply window and topic refreshed during the write (WRITE-03)', async () => {
    const reply = { ...editableReply, canLike: true, currentUserReaction: null };
    const opening = detailFor('linuxdo', { replies: [reply] });
    const write = Promise.withResolvers<Response>();
    const fetcher = linuxDoCsrfFetcher(() => write.promise, { csrf: 'token' });
    const { hook, detailKey, repliesKey } = await seedAndRender({
      topicDetail: opening,
      topicReplies: [reply],
      fetcher
    });
    const original = appQueryClient.getQueryData(repliesKey)!;
    const { pending } = await actStart(() => hook.result.current.actions.reactToPost(101, 'laughing'));
    await waitFor(() => expect(fetchCallsByMethod(fetcher, 'PUT')).toHaveLength(1));
    const read = Promise.withResolvers<void>();
    const refresh = Promise.all([
      appQueryClient.fetchQuery({ queryKey: detailKey, staleTime: 0, queryFn: () => read.promise.then(() => opening) }),
      appQueryClient.fetchQuery({
        queryKey: repliesKey,
        staleTime: 0,
        queryFn: () => read.promise.then(() => original)
      })
    ]);
    await actResolveAndWait(write, () => pending, jsonTextResponse(reactionPost(101, 'laughing', 1)));
    await actResolveAndWait(read, () => refresh);
    expect(cachedTopic(detailKey)?.replies[0].currentUserReaction?.id).toBe('laughing');
    expect(cachedFirstReply(repliesKey)?.currentUserReaction?.id).toBe('laughing');
  });

  it('blocks manual interaction reads while a post mutation is pending', async () => {
    const { opening, getReply, finishRead } = delayedReactionRead();
    const writeResponse = Promise.withResolvers<Response>();
    const fetcher = linuxDoCsrfFetcher(() => writeResponse.promise, { csrf: 'token' });
    const { hook, detailKey } = await seedAndRender({ topicDetail: opening, fetcher, interactionReads: { getReply } });
    const { pending: mutation } = await actStart(() =>
      hook.result.current.actions.reactToPost(opening.commentId!, 'laughing')
    );
    await waitFor(() => expect(fetchCallsByMethod(fetcher, 'PUT')).toHaveLength(1));
    const { pending: recheck } = await actStart(() =>
      hook.result.current.actions.recheckLinuxDoPost(opening.commentId!)
    );
    const readsDuringWrite = getReply.mock.calls.length;
    await act(async () => {
      writeResponse.resolve(jsonTextResponse(reactionPost(opening.commentId!, 'laughing', 1)));
      expect(await mutation).toMatchObject({ receipt: 'confirmed', page: 'current' });
    });
    const reconciled = await finishRead(recheck);
    const current = cachedTopic(detailKey)?.currentUserReaction;
    await hook.unmount();
    expect(current?.id).toBe('laughing');
    expect(readsDuringWrite).toBe(0);
    expect(reconciled).toBe('failed');
  });

  it('keeps a replacement recheck reserved after a canceled route read finishes late', async () => {
    const opening = detailFor('linuxdo', { canLike: true });
    const obsolete = Promise.withResolvers<PreparedReply>();
    const replacement = Promise.withResolvers<PreparedReply>();
    const getReply = jest
      .fn<ReturnType<typeof testPostInteractionReads>['getReply']>()
      .mockImplementationOnce(() => obsolete.promise)
      .mockImplementation(() => replacement.promise);
    const result = prepareReplyContent({ ...editableReply, commentId: opening.commentId!, floor: 1 }, 'linuxdo');
    const { hook } = await seedAndRender({ topicDetail: opening, interactionReads: { getReply } });
    const recheck = () => hook.result.current.actions.recheckLinuxDoPost(opening.commentId!);
    const { pending: first } = await actStart(recheck);
    await rerenderActive(hook, false);
    await rerenderActive(hook, true);
    const { pending: second } = await actStart(recheck);
    await act(async () => {
      obsolete.resolve(result);
      expect(await first).toBe('stale');
    });
    const { pending: shared } = await actStart(recheck);
    await act(async () => {
      replacement.resolve(result);
      expect(await second).toBe('completed');
      expect(await shared).toBe('completed');
    });
    await hook.unmount();
    expect(getReply).toHaveBeenCalledTimes(2);
  });
});
