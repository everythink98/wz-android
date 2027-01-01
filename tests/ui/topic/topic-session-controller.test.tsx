import { inactiveReadingDependencies } from '../../helpers/reading';
import { sourceValues } from '@/domain/forum/sourceCatalog';
import {
  firstTopic,
  firstReply,
  firstDetail,
  siteTopic,
  replyAt,
  lastReplyPage,
  tenReplyPage,
  type TestGetTopic,
  type TestGetReplies,
  type ReplyRequest,
  renderTopicController,
  waitForReplies,
  waitForTopicDetail,
  setupTopicReads
} from './topicReadFixture';
import { captureDiagnosticEvents } from '../../helpers/diagnosticEvents';
import { describe, expect, it, jest } from '@jest/globals';
import { act, renderHook as renderNativeHook, waitFor } from '@testing-library/react-native';
import { waitForState, actResolveAndWait, actAndWait, actStart } from '../../helpers/actAndWait';
import { appQueryClient, forumQueryKeys } from '@/platform/query/serverState';
import { reconcileNodeSeekPoll, removeDeletedYaohuoTopic } from '../../../src/forum/topicViews';
import { defaultScheduler } from '@tanstack/react-query';
import type { ReplyWindow } from '@/features/topic/model/replyPagination';
import { commitReplyDeletion } from '@/features/topic/model/topicReplyViews';
import { initialForumSessionEpochs } from '@/platform/query/sessionEpochs';
import { useTopicController } from '@/features/topic/useTopicController';
import { createTopicEntryPrefetch } from '@/features/topic/model/topicEntryQuery';
import { useTopicSessionController } from '@/features/topic/useTopicSessionController';
import type { RequestReadVerification } from '@/forum/readRecovery';
import { LinuxDoCloudflareError } from '@/platform/network/cloudflareChallenge';
import { beginDiagnosticTrace } from '@/platform/diagnostics/diagnostics';
import { createEmptyReaderData } from '@/domain/reader/readerData';
import { createReadGateway, type ReadGateway } from '@/sources/readGateway';
import {
  nodeSeekPendingPollToken,
  normalizePendingNodeSeekPoll,
  type ComposerSnapshot
} from '@/domain/forum/structuredComposer';
import { nonEmptyRichSnapshot } from './replySnapshot';
import { resolveForumReadPlan } from '@/domain/forum/readPlan';
import { parseForumTopicLink } from '@/domain/forum/links';
import type { RepliesResponse, Reply, TopicLocationTarget, Source, Topic, TopicDetail } from '@/domain/forum/models';
import { createSessionReadPlan } from '../sessionReadPlan';
import type { SessionSource } from '@/domain/forum/sourceCatalog';
import type { SessionRuntimeSnapshot } from '@/domain/session/writableSessionGate';
import {
  prepareReplyContent,
  prepareTopicContent,
  requirePreparedForumContent
} from '@/domain/forum/topicContentSplit';
import { getLinuxDoTopic } from '@/sources/linuxdo/topic';
import { readHistoryReplyBaseline } from '@/platform/storage/readerDataStore';
import { TopicContentList } from '@/features/topic/components/TopicContentList';
import { useHtmlRenderingController } from '@/features/topic/rendering/useHtmlRenderingController';
import { createStardustPayments } from '@/features/topic/actions/stardustPayments';
import type { TopicActionDecisionFor } from '@/features/topic/actions/topicActionDecision';
import { createTheme } from '@/ui/theme/tokens';
import { inactiveTopicActions } from '../topicInteractionFixture';
import { QueryTestWrapper } from '../QueryTestWrapper';
import { render } from '../render';
import { expectCalledOnce } from '../checks';
import {
  confirmedSessionSnapshot,
  yaohuoIdentityError,
  yaohuoIdentityUnavailable
} from '../../helpers/accountSessions';

let mockListLoaded: () => void;
jest.mock('@shopify/flash-list', () =>
  require('../flashListMock').createFlashListMock({
    renderTarget: 'Cell',
    onRender: ({ onLoad }: { onLoad: () => void }) => {
      mockListLoaded = onLoad;
    }
  })
);

type NodeSeekHandoff = 'closed' | 'open' | 'resuming';

type GatewayInput = Parameters<typeof createReadGateway>[0];

function pollGateway(
  fetcher: GatewayInput['fetcher'],
  readSessionRuntimeSnapshot: GatewayInput['readSessionRuntimeSnapshot'] = (source) =>
    confirmedSessionSnapshot(source, 'alice', 0)
) {
  return createReadGateway({
    ...inactiveReadingDependencies(),
    getVisibleContentSources: () => sourceValues,
    beforeRequest: async () => undefined,
    fetcher,
    anonymousFetcher: fetcher,
    nodeSeekUserAgent: () => 'Fixture',
    readSessionRuntimeSnapshot
  });
}

function completeTopic(source: Source) {
  const topic = { ...firstTopic, source };
  const detail: TopicDetail = { ...firstDetail, ...topic, replyCompleteness: 'complete', replyHasMore: false };
  return { topic, detail };
}

function completeReplies(items: RepliesResponse['items']): RepliesResponse {
  return { ...lastReplyPage(items, 1), completeness: 'complete', totalCount: items.length };
}

function renderAccountSession(notify?: (message: string) => void) {
  return renderNativeHook(
    ({ accountScope }: { accountScope: string }) =>
      useTopicSessionController({ accountScope, notify: notify ?? jest.fn(), topic: firstTopic }),
    { initialProps: { accountScope: 'alice:1' } }
  );
}

function nodeSeekHandoffPlan(handoff: () => NodeSeekHandoff): ReadGateway['getReadPlan'] {
  return (source, operation) =>
    resolveForumReadPlan(source, operation, true, {
      source: 'nodeseek',
      authenticated: true,
      sessionTransitionPending: handoff() !== 'closed',
      identityKey: 'nodeseek:fixture',
      identityTrust: 'confirmed',
      sessionEpoch: 0,
      sourceEnabled: true,
      ...(handoff() === 'resuming' ? { foregroundReadDuringHandoff: true } : {})
    });
}

function openingFixture(
  source: 'nodeseek' | 'yaohuo',
  waitForExtra: () => Promise<void>,
  opening = 'Opening nsapp://vote?id=100'
) {
  const topic = source === 'yaohuo' ? siteTopic('yaohuo') : firstTopic;
  const fetcher = jest.fn(async (url: string) => {
    const path = new URL(url).pathname;
    if (path === '/api/vote/info/100') {
      await waitForExtra();
      return Response.json({ id: '100', items: [{ id: 'a', text: 'Option' }] });
    }
    if (path === '/bbs/favlist.aspx') {
      await waitForExtra();
      return new Response(
        '<div class="modern-list-item"><a href="/bbs-1.html" class="modern-list-item-title">妖火帖子</a>' +
          '<button data-fav-id="987" title="删除收藏"></button></div>'
      );
    }
    if (path === '/bbs/book_re.aspx')
      return new Response(
        '<input name="page" value="1"><div class="list-reply line1" id="floor-1" data-floor="1">' +
          '<span class="retext">Reply</span><span class="renick"><a href="/bbs/userinfo.aspx?touserid=39170">bob</a></span></div>'
      );
    return new Response(
      source === 'yaohuo'
        ? '<div class="content">[标题] 妖火帖子 (阅1) [时间] 2026-05-20 10:00</div>' +
            '<div class="bbscontent"><!--listS--><p>Opening</p><!--listE--></div><a href="/bbs/book_re.aspx?classid=177&amp;id=1">查看回复</a>'
        : '<a class="post-title" href="/post-1-1">First</a>' +
            '<div class="content-item" data-comment-id="1"><a href="/space/1">alice</a>' +
            '<article class="post-content">' +
            opening +
            '</article></div>' +
            '<li id="1" class="content-item" data-comment-id="2"><a class="floor-link">#1</a><a href="/space/2">bob</a>' +
            '<article class="post-content">Reply nsapp://vote?id=100</article></li>',
      { headers: { 'content-type': 'text/html' } }
    );
  });
  const readGateway = pollGateway(fetcher, (site) => confirmedSessionSnapshot(site, `${site}:alice`, 0));
  return { topic, readGateway, fetcher };
}

describe('topic route sessions', () => {
  it('keeps route-local draft and filter state across rerenders', async () => {
    const hook = await renderNativeHook(
      ({ topic }: { topic: Topic }) => useTopicSessionController({ notify: jest.fn(), topic }),
      { initialProps: { topic: firstTopic } }
    );
    await act(async () => {
      hook.result.current.commands.composer.changeSnapshot(nonEmptyRichSnapshot(1, 'current draft'));
      hook.result.current.commands.view.changeReplyFilter('author');
      hook.result.current.commands.view.changeReplyOrder('newest');
    });
    const refreshedTopic = { ...firstTopic, title: 'Refreshed title' };
    await hook.rerender({ topic: refreshedTopic });
    expect(hook.result.current.state.replyContent).toBe('current draft');
    expect(hook.result.current.state.filters.replyFilter).toBe('author');
    expect(hook.result.current.state.replyOrder).toBe('newest');
    expect(hook.result.current.state.selectedTopic).toEqual(refreshedTopic);
  });

  it('hands off the final reply before opening a different edit document', async () => {
    const hook = await renderNativeHook(() => useTopicSessionController({ notify: jest.fn(), topic: firstTopic }));
    const composer = hook.result.current.commands.composer;
    await act(() => composer.toggle(true));
    const latest = Promise.withResolvers<ComposerSnapshot>();
    const target = {
      commentId: 10,
      contentMarkdown: 'published reply',
      topicId: firstTopic.id,
      ticket: { source: 'nodeseek' as const, identityKey: 'nodeseek:alice', sessionEpoch: 0 }
    };
    await act(() => {
      composer.dismissal.close(
        () => latest.promise.then(composer.changeSnapshot),
        () => composer.toggle(false)
      );
      composer.editReply(target);
    });
    expect(hook.result.current.state.replyComposerIntent.kind).toBe('new');
    expect(hook.result.current.state.replyComposerClosing).toBe(true);
    await act(async () => latest.resolve(nonEmptyRichSnapshot(1, 'latest unsent reply')));
    expect(hook.result.current.state.replyComposerIntent.kind).toBe('closed');
    expect(hook.result.current.state.replyContent).toBe('latest unsent reply');
    await act(() => composer.dismissal.committedClosed());
    expect(hook.result.current.state.replyComposerIntent).toEqual({ kind: 'edit', target });
    expect(hook.result.current.state.replyContent).toBe('published reply');
    await act(() => composer.toggle(false));
    expect(hook.result.current.state.replyContent).toBe('latest unsent reply');
  });

  it.each(['close', 'stale', 'save'] as const)(
    'keeps a new reply draft separate when an edit ends by %s',
    async (end) => {
      const hook = await renderNativeHook(() => useTopicSessionController({ notify: jest.fn(), topic: firstTopic }));
      await act(() =>
        hook.result.current.commands.composer.changeSnapshot(nonEmptyRichSnapshot(1, 'unfinished new reply'))
      );
      await act(() =>
        hook.result.current.commands.composer.editReply({
          commentId: 10,
          contentMarkdown: 'published reply',
          topicId: firstTopic.id,
          ticket: { source: 'nodeseek', identityKey: 'nodeseek:alice', sessionEpoch: 0 }
        })
      );
      expect(hook.result.current.state.replyContent).toBe('published reply');
      await act(() => hook.result.current.commands.composer.changeSnapshot(nonEmptyRichSnapshot(1, 'edited text')));
      await act(() => {
        const composer = hook.result.current.commands.composer;
        if (end === 'close') composer.toggle(false);
        else if (end === 'stale') composer.detachEdit();
        else composer.completeSubmission(composer.getDraftRevision());
      });
      expect(hook.result.current.state.replyEditRecovery).toBe(end === 'stale' ? 'edited text' : null);
      await act(() => hook.result.current.commands.composer.toggle(true));
      expect(hook.result.current.state.replyContent).toBe('unfinished new reply');
    }
  );

  it.each(['same account', 'new account', 'new edit', 'timeout'] as const)(
    'keeps pending edit recovery with its original document (%s)',
    async (end) => {
      const notify = jest.fn();
      const hook = await renderAccountSession(notify);
      const target = {
        commentId: 10,
        contentMarkdown: 'published',
        topicId: firstTopic.id,
        ticket: { source: 'nodeseek' as const, identityKey: 'alice', sessionEpoch: 1 }
      };
      await act(() => hook.result.current.commands.composer.editReply(target));
      const composer = hook.result.current.commands.composer;
      const recovery = Promise.withResolvers<string>();
      composer.editRecoveryRef.current = () => recovery.promise;
      await act(() => composer.detachEdit(target));
      if (end === 'new account') await hook.rerender({ accountScope: 'bob:2' });
      if (end === 'new edit') await act(() => composer.editReply({ ...target, commentId: 11 }));
      await act(() =>
        end === 'timeout' ? recovery.reject(new Error('timeout')) : recovery.resolve('last keystrokes')
      );
      expect(hook.result.current.state.replyEditRecovery).toBe(end === 'same account' ? 'last keystrokes' : null);
      if (end === 'timeout') {
        expect(hook.result.current.state.replyComposerIntent).toEqual({ kind: 'edit', target });
        expect(notify).toHaveBeenCalledWith(expect.stringContaining('复制正文'));
      }
    }
  );

  it('drops the previous account draft and ignores its late editor updates on the same route', async () => {
    const notify = jest.fn();
    const hook = await renderAccountSession(notify);
    const oldEditor = hook.result.current.commands.composer;
    await act(() => oldEditor.changeSnapshot(nonEmptyRichSnapshot(1, 'first account draft')));
    expect(hook.result.current.state.replyContent).toBe('first account draft');
    await hook.rerender({ accountScope: 'bob:2' });
    expect(hook.result.current.state.replyContent).toBe('');
    await act(() => {
      hook.result.current.commands.composer.changeSnapshot(nonEmptyRichSnapshot(1, 'second account draft'));
      oldEditor.changeSnapshot(nonEmptyRichSnapshot(2, 'late snapshot'));
    });
    expect(hook.result.current.state.replyContent).toBe('second account draft');
  });

  it('accepts staged reply files only for the open Yaohuo reply that selected them', async () => {
    const topic = { ...firstTopic, source: 'yaohuo' as const };
    const hook = await renderNativeHook(() => useTopicSessionController({ notify: jest.fn(), topic }));
    const files = [{ uri: 'file:///reply.txt', name: 'reply.txt', size: 10, mimeType: 'text/plain' }];
    await act(() => hook.result.current.commands.composer.toggle(true));
    const opening = hook.result.current.commands.composer;
    await act(() => expect(opening.changeFiles(files)).toBe(true));
    await act(() => opening.toggle(false));
    await act(() => hook.result.current.commands.composer.toggle(true));
    await act(() => expect(opening.changeFiles([])).toBe(false));
    expect(hook.result.current.state.replyFiles).toEqual(files);
  });

  it.each(['floor', 'edit'] as const)(
    'ignores a late %s command from another account on the same topic',
    async (kind) => {
      const hook = await renderAccountSession();
      const original = hook.result.current.commands.composer;
      const open = () =>
        kind === 'floor'
          ? original.replyToFloor(firstReply)
          : original.editReply({
              commentId: 10,
              topicId: firstTopic.id,
              contentMarkdown: 'old account text',
              ticket: { source: 'nodeseek', identityKey: 'nodeseek:alice', sessionEpoch: 1 }
            });
      for (const accountScope of ['bob:2', 'alice:1']) {
        await hook.rerender({ accountScope });
        await act(() => hook.result.current.commands.composer.toggle(true));
        const current = hook.result.current.commands.composer;
        await act(() => current.changeSnapshot(nonEmptyRichSnapshot(1, 'new draft')));
        const revision = current.getDraftRevision();
        await act(open);
        expect(hook.result.current.state.replyComposerIntent.kind).toBe('new');
        expect(hook.result.current.state.replyContent).toBe('new draft');
        expect(current.getDraftRevision()).toBe(revision);
      }
    }
  );

  const privateEdit = {
    commentId: 10,
    topicId: firstTopic.id,
    contentMarkdown: 'published',
    ticket: { source: 'linuxdo' as const, identityKey: 'linuxdo:alice', sessionEpoch: 7 }
  };
  function renderPrivateTopicSession() {
    const topic: Topic = {
      ...firstTopic,
      source: 'linuxdo',
      isPrivateMessage: true,
      privateMessageScope: { identityKey: 'linuxdo:alice', sessionEpoch: 7 }
    };
    return renderNativeHook(
      ({ accountScope, ownerEpoch }: { accountScope: string; ownerEpoch: number }) =>
        useTopicSessionController({
          accountScope,
          notify: jest.fn(),
          topic: { ...topic, privateMessageScope: { identityKey: 'linuxdo:alice', sessionEpoch: ownerEpoch } }
        }),
      { initialProps: { accountScope: JSON.stringify(['alice', 7]), ownerEpoch: 7 } }
    );
  }

  it('returns a private-topic draft to its original account after session verification', async () => {
    const hook = await renderPrivateTopicSession();
    await act(() => hook.result.current.commands.composer.toggle(true));
    const oldEditor = hook.result.current.commands.composer;
    await act(() => oldEditor.changeSnapshot(nonEmptyRichSnapshot(1, 'private draft')));
    await hook.rerender({ accountScope: JSON.stringify(['bob', 8]), ownerEpoch: 7 });
    expect(hook.result.current.state.replyContent).toBe('');
    expect(hook.result.current.state.replyComposerIntent.kind).toBe('closed');
    await act(() => oldEditor.changeSnapshot(nonEmptyRichSnapshot(2, 'late update')));
    await hook.rerender({ accountScope: JSON.stringify(['alice', 9]), ownerEpoch: 9 });
    expect(hook.result.current.state.replyContent).toBe('private draft');
  });

  it.each([
    { ownerEpoch: 7, edited: true },
    { ownerEpoch: 9, edited: true },
    { ownerEpoch: 9, edited: false }
  ])(
    'releases private edits across verification (epoch $ownerEpoch, changed $edited)',
    async ({ ownerEpoch, edited }) => {
      const hook = await renderPrivateTopicSession();
      const original = hook.result.current.commands.composer;
      await act(() => original.changeSnapshot(nonEmptyRichSnapshot(1, 'separate reply draft')));
      await act(() => original.editReply(privateEdit));
      const editor = hook.result.current.commands.composer;
      if (edited) await act(() => editor.changeSnapshot(nonEmptyRichSnapshot(1, 'private edit')));
      const revision = editor.getDraftRevision();
      await hook.rerender({ accountScope: '', ownerEpoch: 7 });
      expect(hook.result.current.state.replyEditRecovery).toBeNull();
      expect(hook.result.current.state.replyContent).toBe('');
      expect(editor.getDraftRevision()).not.toBe(revision);
      await act(() => editor.changeSnapshot(nonEmptyRichSnapshot(2, 'late edit')));
      await hook.rerender({ accountScope: JSON.stringify(['alice', ownerEpoch]), ownerEpoch });
      expect(hook.result.current.state.replyEditRecovery).toBe(edited ? 'private edit' : null);
      expect(hook.result.current.state.replyComposerIntent.kind).toBe('closed');
      const restored = hook.result.current.commands.composer;
      await act(() => {
        restored.toggle(false);
        restored.toggle(true);
      });
      expect(hook.result.current.state.replyContent).toBe('separate reply draft');
      await act(() => restored.changeSnapshot(nonEmptyRichSnapshot(1, 'continued typing')));
      expect(hook.result.current.state.replyContent).toBe('continued typing');
    }
  );

  it('releases a pending private edit export on direct session renewal and ignores the late result', async () => {
    const hook = await renderPrivateTopicSession();
    await act(() => hook.result.current.commands.composer.editReply(privateEdit));
    const editor = hook.result.current.commands.composer;
    const pending = Promise.withResolvers<string>();
    editor.editRecoveryRef.current = () => pending.promise;
    await act(() => {
      editor.changeSnapshot(nonEmptyRichSnapshot(1, 'confirmed draft'));
      editor.detachEdit(privateEdit);
    });
    await hook.rerender({ accountScope: JSON.stringify(['alice', 9]), ownerEpoch: 9 });
    await act(() => hook.result.current.commands.composer.detachEdit(privateEdit));
    await act(async () => pending.resolve('late export'));
    expect(hook.result.current.state.replyComposerIntent.kind).toBe('closed');
    expect(hook.result.current.state.replyEditRecovery).toBe('confirmed draft');
  });

  it('retires ordinary reply callbacks on submission, including before the next render (WRITE-01)', async () => {
    const hook = await renderAccountSession();
    const editor = () => hook.result.current.commands.composer;
    await act(() => editor().toggle(true));
    const original = editor();
    await act(() => original.changeSnapshot(nonEmptyRichSnapshot(1, '第一条')));
    await act(() => {
      expect(original.completeSubmission(original.getDraftRevision())).toBe(true);
      original.changeSnapshot(nonEmptyRichSnapshot(2, '迟到的快照'));
    });
    expect(hook.result.current.state.replyContent).toBe('');
    await act(() => editor().toggle(true));
    const next = editor();
    await act(() => next.changeSnapshot(nonEmptyRichSnapshot(1, '第二条')));
    await act(() => next.changeSnapshot(nonEmptyRichSnapshot(2, '第二条续写')));
    await act(() => original.changeSnapshot(nonEmptyRichSnapshot(3, '上条回复')));
    expect(hook.result.current.state.replyContent).toBe('第二条续写');
  });

  it('distinguishes duplicate NodeSeek poll snapshots from edits even before the next render', async () => {
    const hook = await renderNativeHook(() => useTopicSessionController({ notify: jest.fn(), topic: firstTopic }));
    const editor = hook.result.current.commands.composer;
    const poll = normalizePendingNodeSeekPoll({
      localId: 'poll_draft_1',
      title: '选一个',
      multiple: false,
      isPublic: false,
      options: ['甲', '乙']
    });
    const snapshot = {
      ...nonEmptyRichSnapshot(1, nodeSeekPendingPollToken(poll.localId)),
      pendingNodeSeekPolls: [poll]
    };
    await act(() => {
      editor.changeSnapshot(snapshot);
      const submitted = editor.getDraftRevision();
      editor.changeSnapshot({ ...snapshot, revision: 2, mode: 'source', pendingNodeSeekPolls: [{ ...poll }] });
      expect(editor.getDraftRevision()).toBe(submitted);
      editor.changeSnapshot({
        ...snapshot,
        revision: 3,
        pendingNodeSeekPolls: [normalizePendingNodeSeekPoll({ ...poll, title: '新题目' })]
      });
      expect(editor.completeSubmission(submitted)).toBe(false);
    });
    expect(hook.result.current.state.replyPendingNodeSeekPolls[0]?.title).toBe('新题目');
  });

  it('keeps draft revision checks and uses the latest notification callback', async () => {
    const notify = jest.fn<(message: string) => void>();
    const nextNotify = jest.fn<(message: string) => void>();
    const hook = await renderNativeHook(
      ({ notify }: { notify: (message: string) => void }) => useTopicSessionController({ notify, topic: firstTopic }),
      { initialProps: { notify } }
    );
    const commands = hook.result.current.commands.composer;
    await act(() => commands.changeSnapshot(nonEmptyRichSnapshot(1, 'first draft')));
    const submittedRevision = commands.getDraftRevision();
    await act(() => commands.changeSnapshot(nonEmptyRichSnapshot(2, 'newer draft')));
    await act(async () => expect(commands.completeSubmission(submittedRevision)).toBe(false));
    expect(hook.result.current.state.replyContent).toBe('newer draft');
    const currentRevision = commands.getDraftRevision();

    await hook.rerender({ notify: nextNotify });
    await act(async () => hook.result.current.commands.composer.replyToFloor({ ...firstReply, floor: undefined }));
    expect(nextNotify).toHaveBeenCalledWith('当前楼层信息不完整，刷新主题后再试。');
    expect(notify).not.toHaveBeenCalled();
    await act(async () => expect(commands.completeSubmission(currentRevision)).toBe(true));
    expect(hook.result.current.state.replyContent).toBe('');
    expect(commands.getDraftRevision()).not.toBe(currentRevision);
  });

  it('isolates state between native Topic route instances', async () => {
    const secondTopic: Topic = {
      ...firstTopic,
      id: '2',
      title: 'Still loading',
      url: 'https://www.nodeseek.com/post-2-1'
    };
    const first = await renderNativeHook(() => useTopicSessionController({ notify: jest.fn(), topic: firstTopic }));
    const second = await renderNativeHook(() => useTopicSessionController({ notify: jest.fn(), topic: secondTopic }));
    await act(async () => {
      first.result.current.commands.composer.changeSnapshot(nonEmptyRichSnapshot(1, 'first draft'));
      first.result.current.commands.view.changeReplyOrder('newest');
      second.result.current.commands.composer.changeSnapshot(nonEmptyRichSnapshot(1, 'second draft'));
    });
    expect(first.result.current.state.replyContent).toBe('first draft');
    expect(second.result.current.state.replyContent).toBe('second draft');
    expect(first.result.current.state.replyOrder).toBe('newest');
    expect(second.result.current.state.replyOrder).toBe('oldest');
    expect(first.result.current.state.selectedTopic).toEqual(firstTopic);
    expect(second.result.current.state.selectedTopic).toEqual(secondTopic);
  });
});
describe('topic query controller', () => {
  setupTopicReads();

  function confirmLock(pollId: string) {
    const owner = { source: 'nodeseek', identityKey: 'nodeseek:alice', sessionEpoch: 0 } as const;
    reconcileNodeSeekPoll(appQueryClient, owner, { kind: 'lock', pollId });
  }

  it('does not show the old opening or replies when a deleted Yaohuo topic returns 404 (WRITE-07, TOPIC-01)', async () => {
    const input = openingFixture('yaohuo', async () => undefined);
    const entryPrefetch = createTopicEntryPrefetch(appQueryClient);
    const open = (routeKey: string) => {
      entryPrefetch.start({ ...input, routeKey });
      return renderTopicController({ ...input, entryPrefetch, routeKey });
    };
    const first = await open('before-delete');
    await waitForState(() => {
      expect(first.result.current.controller.topicDetail?.contentHtml).toContain('Opening');
      expect(first.result.current.controller.topicReplies[0]?.contentHtml).toContain('Reply');
    });
    removeDeletedYaohuoTopic(appQueryClient, {
      sessionEpoch: initialForumSessionEpochs.yaohuo,
      topicId: input.topic.id,
      authorId: '42'
    });
    await first.unmount();
    entryPrefetch.discardRemoved(() => false);
    input.fetcher.mockImplementation(async () => new Response('Deleted', { status: 404 }));
    const next = await open('after-delete');
    await waitForState(() => expect(next.result.current.controller.topicError).toBeTruthy());
    expect(next.result.current.controller.topicDetail).toBeNull();
    expect(next.result.current.controller.topicReplies).toEqual([]);
  });

  it.each(['nodeseek', 'yaohuo'] as const)(
    'shows the %s opening before its extra request and preserves concurrent changes',
    async (source) => {
      const pending = Promise.withResolvers<void>();
      const extra = jest.fn(() => pending.promise);
      const input = openingFixture(source, extra);
      const entryPrefetch = createTopicEntryPrefetch(appQueryClient);
      const routeKey = 'opening';
      entryPrefetch.start({ ...input, routeKey });
      const hook = await renderTopicController({ ...input, entryPrefetch, routeKey });
      try {
        await waitForState(() => expect(extra).toHaveBeenCalledTimes(1));
        await waitForState(() => expect(hook.result.current.controller.topicDetail?.contentHtml).toContain('Opening'));
        const { topicDetail, topicBusy, topicQueryKey, topicReplies } = hook.result.current.controller;
        expect(topicBusy).toBe(false);
        if (source === 'yaohuo') {
          expect(topicDetail?.bookmarked).toBeUndefined();
          await waitForState(() =>
            expect(hook.result.current.controller.topicReplies[0]?.contentHtml).toContain('Reply')
          );
        } else {
          expect(topicDetail?.polls?.length ?? 0).toBe(0);
          expect(topicReplies[0]?.contentHtml).toContain('Reply');
        }
        const before = appQueryClient.getQueryState(topicQueryKey);
        await act(() => {
          if (source === 'nodeseek')
            appQueryClient.setQueryData<TopicDetail>(
              topicQueryKey,
              (current) => current && { ...current, liked: true }
            );
          pending.resolve();
        });
        await waitForState(() => {
          const { topicDetail, topicReplies } = hook.result.current.controller;
          if (source === 'yaohuo') {
            expect(topicDetail).toMatchObject({ bookmarked: true, bookmarkId: 987 });
            expect(appQueryClient.getQueryState(topicQueryKey)).toMatchObject({
              isInvalidated: true,
              dataUpdatedAt: before?.dataUpdatedAt
            });
          } else {
            expect(topicDetail?.liked).toBe(true);
            expect(topicDetail?.polls?.[0].id).toBe('100');
            expect(topicReplies[0]?.polls?.[0].id).toBe('100');
            expect(topicDetail?.preparedContent?.contentPlan.rows.some((row) => row.type === 'poll')).toBe(true);
          }
        });
        expect(extra).toHaveBeenCalledTimes(1);
      } finally {
        pending.resolve();
        await hook.unmount();
        entryPrefetch.discardRemoved(() => false);
      }
    }
  );
  it.each(['nodeseek', 'yaohuo'] as const)(
    'keeps %s readable without inventing a result when the optional request fails',
    async (source) => {
      const extra = jest.fn(async () => {
        throw new Error('unavailable');
      });
      const hook = await renderTopicController(openingFixture(source, extra));
      try {
        await waitForState(() => {
          expect(extra).toHaveBeenCalledTimes(1);
          const { topicDetail, topicBusy } = hook.result.current.controller;
          expect(topicBusy).toBe(false);
          expect(topicDetail?.contentHtml).toContain('Opening');
          expect(topicDetail?.pendingOpening).toBeUndefined();
          if (source === 'yaohuo') expect(topicDetail?.bookmarked).toBeUndefined();
          else {
            expect(topicDetail?.contentHtml).toContain('nsapp://vote?id=100');
            expect(topicDetail?.polls).toBeUndefined();
          }
        });
      } finally {
        await hook.unmount();
      }
    }
  );

  it('retains the new opening polls when an earlier lookup fails during prefetch (WRITE-03)', async () => {
    const opening = (id: string) =>
      openingFixture('nodeseek', async () => undefined, 'Opening nsapp://vote?id=100<br>nsapp://vote?id=' + id);
    const first = opening('200');
    const late = Promise.withResolvers<Awaited<ReturnType<ReadGateway['getTopicExtras']>>>();
    const getTopicExtras = jest
      .fn<ReadGateway['getTopicExtras']>()
      .mockImplementationOnce(() => late.promise)
      .mockResolvedValue({
        source: 'nodeseek',
        polls: ['100', '300'].map((id) => ({ id, options: [{ id: '1', label: 'Option' }] }))
      });
    const hook = await renderTopicController({ ...first, readGateway: { ...first.readGateway, getTopicExtras } });
    await waitForState(() => expect(getTopicExtras).toHaveBeenCalledTimes(1));
    const queryKey = hook.result.current.controller.topicQueryKey;
    const next = createTopicEntryPrefetch(appQueryClient);
    await act(async () => {
      await appQueryClient.invalidateQueries({ queryKey, exact: true, refetchType: 'none' });
      next.start({ ...opening('300'), routeKey: 'second' });
      await appQueryClient.getQueryCache().find({ queryKey })?.promise;
      late.reject(new Error('old lookup failed'));
    });
    await waitForState(() =>
      expect(hook.result.current.controller.topicDetail?.polls?.map((poll) => poll.id)).toEqual(['100', '300'])
    );
  });

  it('rechecks only the locked poll and accepts its sibling from the earlier read (WRITE-03)', async () => {
    const input = openingFixture(
      'nodeseek',
      async () => undefined,
      'Opening nsapp://vote?id=100<br>nsapp://vote?id=200'
    );
    const late = Promise.withResolvers<Awaited<ReturnType<ReadGateway['getTopicExtras']>>>();
    const poll = { id: '100', closed: false, options: [{ id: '1', label: 'Option' }] };
    const other = { ...poll, id: '200' };
    const getTopicExtras = jest
      .fn<ReadGateway['getTopicExtras']>()
      .mockImplementationOnce(() => late.promise)
      .mockResolvedValue({ source: 'nodeseek', polls: [{ ...poll, closed: true }] });
    const hook = await renderTopicController({ ...input, readGateway: { ...input.readGateway, getTopicExtras } });
    await waitForState(() => expect(getTopicExtras).toHaveBeenCalledTimes(1));
    await act(() => confirmLock('999'));
    await act(() => confirmLock('100'));
    await actResolveAndWait(late, () => late.promise, { source: 'nodeseek', polls: [poll, other] });
    await waitForState(() => {
      const { topicDetail, topicReplies } = hook.result.current.controller;
      expect(topicDetail?.pendingOpening).toBeUndefined();
      expect(topicDetail?.polls).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: '100', closed: true }),
          expect.objectContaining({ id: '200', closed: false })
        ])
      );
      expect(topicReplies[0]?.polls?.[0]?.closed).toBe(true);
    });
    expect(getTopicExtras.mock.calls.map(([request]) => request)).toEqual([
      { source: 'nodeseek', pollIds: ['100', '200'] },
      { source: 'nodeseek', pollIds: ['100'] }
    ]);
    expect(input.fetcher).toHaveBeenCalledTimes(1);
  });

  it('keeps a lock confirmed while a whole topic refresh retires the old reply window (WRITE-03)', async () => {
    const reply = { ...firstReply, polls: [{ id: '100', closed: false, options: [{ id: '1', label: 'One' }] }] };
    const detail = { ...firstDetail, replies: [reply] };
    const getTopic = jest
      .fn<TestGetTopic>()
      .mockResolvedValueOnce(detail)
      .mockResolvedValue({ ...detail, title: 'updated' });
    const hook = await renderTopicController({ readGateway: { getTopic } });
    await waitForReplies(hook, [reply]);
    const { topicQueryKey } = hook.result.current.controller;
    let locked = false;
    const unsubscribe = appQueryClient.getQueryCache().subscribe(() => {
      if (locked || appQueryClient.getQueryData<TopicDetail>(topicQueryKey)?.title !== 'updated') return;
      locked = true;
      confirmLock('100');
    });
    try {
      await actAndWait(() => expect(hook.result.current.controller.refreshWholeTopic()).resolves.toBe('completed'));
      expect(locked).toBe(true);
      await waitForState(() =>
        expect(hook.result.current.controller.topicDetail?.replies[0].polls?.[0].closed).toBe(true)
      );
      expect(hook.result.current.controller.topicReplies[0].polls?.[0].closed).toBe(true);
    } finally {
      unsubscribe();
    }
  });

  it('cancels an old favorite lookup and rejects a late result after the topic is reopened', async () => {
    const input = openingFixture('yaohuo', async () => undefined);
    const late = Promise.withResolvers<{ source: 'yaohuo'; favorite: { bookmarked: true; bookmarkId: number } }>();
    const getTopicExtras = jest
      .fn<ReadGateway['getTopicExtras']>()
      .mockImplementationOnce(() => late.promise)
      .mockResolvedValue({ source: 'yaohuo', favorite: { bookmarked: false } });
    const readGateway = { ...input.readGateway, getTopicExtras };
    const first = await renderTopicController({ ...input, readGateway });
    await waitForState(() => expect(getTopicExtras).toHaveBeenCalledTimes(1));
    const signal = getTopicExtras.mock.calls[0][1];
    await first.unmount();
    expect(signal.aborted).toBe(true);
    const second = await renderTopicController({ ...input, readGateway });
    try {
      await waitForState(() => expect(second.result.current.controller.topicDetail?.bookmarked).toBe(false));
      await actResolveAndWait(late, () => late.promise, {
        source: 'yaohuo',
        favorite: { bookmarked: true, bookmarkId: 987 }
      });
      const key = second.result.current.controller.topicQueryKey;
      expect(appQueryClient.getQueryData<TopicDetail>(key)?.bookmarked).toBe(false);
      expect(input.fetcher.mock.calls.filter(([url]) => url.endsWith('/bbs-1.html'))).toHaveLength(1);
    } finally {
      await second.unmount();
    }
  });

  it.each(['polls', 'comments'] as const)(
    'refreshes NodeSeek %s independently when a reply poll is unresolved',
    async (intent) => {
      let recovered = false;
      const read = jest.fn(async (url: string) => {
        const id = url.match(/\/info\/(\d+)$/)?.[1];
        if (id === '8' && !recovered) return new Response('busy', { status: 503 });
        if (id) return Response.json({ id, items: [{ id: 'a', text: 'Option' }] });
        return new Response(
          '<a class="post-title" href="/post-1-1">First</a>' +
            '<div class="content-item" data-comment-id="1"><a href="/space/1">alice</a><article class="post-content">Opening</article></div>' +
            ['7', '8']
              .map(
                (vote, i) =>
                  `<li id="${i + 1}" class="content-item" data-comment-id="${i + 2}"><a class="floor-link">#${i + 1}</a><a href="/space/2">bob</a><article class="post-content">nsapp://vote?id=${vote}</article></li>`
              )
              .join('') +
            (recovered
              ? '<li id="3" class="content-item" data-comment-id="4"><a class="floor-link">#3</a><a href="/space/2">bob</a><article class="post-content">New reply</article></li>'
              : '')
        );
      });
      const gateway = pollGateway(read);
      const hook = await renderTopicController({ readGateway: gateway });
      try {
        await waitForState(() => expect(hook.result.current.controller.topicReplies[0]?.polls?.[0]?.id).toBe('7'));
        expect(hook.result.current.controller.topicDetail?.nodeSeekReplyPollIds).toEqual(['8']);
        expect(hook.result.current.controller.topicReplies[1].polls).toBeUndefined();
        await waitFor(() =>
          expect(hook.result.current.controller.repliesError).toMatchObject({
            message: expect.stringContaining('投票'),
            retryable: true
          })
        );
        recovered = true;
        await act(async () => {
          const controller = hook.result.current.controller;
          await expect(intent === 'polls' ? controller.retryReplies() : controller.refreshTopicReplies()).resolves.toBe(
            'completed'
          );
        });
        if (intent === 'comments') {
          expect(hook.result.current.controller.topicReplies.map((reply) => reply.commentId)).toEqual([2, 3, 4]);
          expect(read.mock.calls.filter(([url]) => new URL(url).pathname === '/post-1-1')).toHaveLength(2);
          return;
        }
        await waitForState(() =>
          expect(hook.result.current.controller.topicReplies.map((r) => r.polls?.[0]?.id)).toEqual(['7', '8'])
        );
        expect(hook.result.current.controller.topicDetail?.nodeSeekReplyPollIds).toBeUndefined();
        expect(hook.result.current.controller.repliesError).toBeNull();
        expect(read.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
          '/post-1-1',
          '/api/vote/info/7',
          '/api/vote/info/8',
          '/api/vote/info/8'
        ]);
      } finally {
        await hook.unmount();
      }
    }
  );

  it.each(['direct', 'newest', 'invalidated opening'] as const)(
    'keeps an already hydrated later NodeSeek reply window fresh despite unresolved opening polls on %s entry',
    async (entry) => {
      let focused = false;
      const order = entry === 'newest' ? 'newest' : 'oldest';
      const getReadPlan = nodeSeekHandoffPlan(() => 'closed');
      const topicKey = forumQueryKeys.topic(getReadPlan('nodeseek', 'topic'), '1');
      const replyKey = forumQueryKeys.replies(topicKey, order, getReadPlan('nodeseek', 'replies').cacheScope);
      const tail = replyAt(11);
      const detail = {
        ...firstDetail,
        replyCount: 12,
        replyHasMore: true,
        replyNextPage: 2,
        nodeSeekReplyPollIds: ['7']
      };
      const page = {
        items: [tail],
        currentPage: 2,
        currentOffset: 10,
        previousPage: 1,
        previousOffset: 0,
        hasMore: false,
        nextPage: null
      };
      appQueryClient.setQueryData(topicKey, detail);
      appQueryClient.setQueryData(replyKey, {
        pages: [{ ...page, position: order === 'newest' ? { kind: 'start' } : { kind: 'cursor', page: 2, offset: 10 } }]
      });
      if (entry === 'invalidated opening')
        await appQueryClient.invalidateQueries({ queryKey: topicKey, exact: true, refetchType: 'none' });
      const getReplies = jest.fn<TestGetReplies>(async () => page);
      const hook = await renderTopicController({
        getActive: () => focused,
        readGateway: { getReadPlan, getTopic: async () => detail, getReplies }
      });
      try {
        if (order === 'newest') await act(() => hook.result.current.session.commands.view.changeReplyOrder(order));
        focused = true;
        await hook.rerender(undefined);
        await waitForState(() => expect(hook.result.current.controller.topicReplies[0].floor).toBe(11));
        await act(async () => {});
        expect(getReplies).not.toHaveBeenCalled();
      } finally {
        await hook.unmount();
      }
    }
  );

  it('hydrates a pending poll in a cached NodeSeek cursor window without changing the opening or reading either page again', async () => {
    const read = jest.fn(async (url: string) => {
      if (!url.endsWith('/info/8')) throw new Error('Unexpected page read');
      return Response.json({ id: '8', items: [{ id: 'a', text: 'Option' }] });
    });
    const gateway = pollGateway(read);
    const topicKey = forumQueryKeys.topic(gateway.getReadPlan('nodeseek', 'topic'), '1');
    const replyKey = forumQueryKeys.replies(topicKey, 'oldest', gateway.getReadPlan('nodeseek', 'replies').cacheScope);
    const detail = { ...firstDetail, nodeSeekReplyPollIds: ['7'] };
    const tail = { ...firstReply, floor: 11, commentId: 111, contentHtml: 'Later nsapp://vote?id=8' };
    appQueryClient.setQueryData(topicKey, detail);
    appQueryClient.setQueryData(replyKey, {
      pages: [
        {
          items: [tail],
          position: { kind: 'cursor', page: 2, offset: 10 },
          currentPage: 2,
          currentOffset: 10,
          hasMore: false,
          nextPage: null,
          nodeSeekPendingPollIds: ['8']
        }
      ]
    });
    const hook = await renderTopicController({ readGateway: gateway });
    try {
      await waitForState(() => expect(hook.result.current.controller.topicReplies[0].polls?.[0]?.id).toBe('8'));
      expect(hook.result.current.controller.topicDetail?.nodeSeekReplyPollIds).toEqual(['7']);
      expect(hook.result.current.controller.topicDetail?.replies).toEqual(detail.replies);
      expect(read.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(['/api/vote/info/8']);
    } finally {
      await hook.unmount();
    }
  });

  it.each(['direct', 'prefetched'] as const)(
    'publishes the %s NodeSeek opening while reply polls are pending and fills the original floors with one page read',
    async (entry) => {
      const pending = Promise.withResolvers<void>();
      const poll = (id: string) => Response.json({ id, items: [{ id: 'a', text: `Option ${id}` }] });
      let generation = 0;
      const fetcher = jest.fn(async (url: string) => {
        const id = url.match(/\/api\/vote\/info\/(\d+)$/)?.[1];
        if (id) {
          if (id === '200') await pending.promise;
          return poll(id);
        }
        const shared = entry === 'prefetched' && generation === 0 ? ' nsapp://vote?id=100' : '';
        const replies = Array.from({ length: 20 }, (_, i) => {
          const floor = i + 1;
          const marker = floor >= 19 ? ` nsapp://vote?id=${200 + generation}` : '';
          return `<li id="${floor}" class="content-item" data-comment-id="${300 + floor}">
          <a href="/space/2">bob</a><a class="floor-link">#${floor}</a>
          <article class="post-content">Floor ${floor}${floor === 20 ? shared : ''}${marker}</article></li>`;
        }).join('');
        const payload = Buffer.from(
          JSON.stringify({ postData: { postId: 1, title: 'First', replyCount: 20 } })
        ).toString('base64');
        const response = new Response(
          `<script>window.payload="${payload}"</script><a class="post-title" href="/post-1-1">First</a>
        <div class="content-item" data-comment-id="1"><a href="/space/1">alice</a>
        <article class="post-content">Opening ${generation}${shared}</article></div>${replies}`,
          {
            headers: { 'content-type': 'text/html' }
          }
        );
        Object.defineProperty(response, 'url', { value: url });
        return response;
      });
      const gateway = pollGateway(fetcher, (source) => confirmedSessionSnapshot(source, 'nodeseek:alice', 0));
      const routeKey = 'node-poll';
      const entryPrefetch = createTopicEntryPrefetch(appQueryClient);
      if (entry === 'prefetched')
        entryPrefetch.start({
          routeKey,
          topic: firstTopic,
          readGateway: gateway
        });
      const hook = await renderTopicController({ readGateway: gateway, entryPrefetch, routeKey });
      try {
        await waitFor(() => expect(fetcher.mock.calls.some(([url]) => url.endsWith('/info/200'))).toBe(true));
        await waitForState(() =>
          expect(hook.result.current.controller.topicDetail?.contentHtml).toContain('Opening 0')
        );
        expect(hook.result.current.controller.topicBusy).toBe(false);
        expect(hook.result.current.controller.readingEntry.canShowTopic).toBe(true);
        expect(hook.result.current.controller.topicReplies[0]?.contentHtml).toContain('Floor 1');
        const opening = hook.result.current.controller.topicDetail;
        const replyKey = forumQueryKeys.replies(
          hook.result.current.controller.topicQueryKey,
          'oldest',
          gateway.getReadPlan('nodeseek', 'replies').cacheScope
        );
        // Confirm interactions with an already visible floor while another poll is still loading.
        await act(() => {
          if (entry === 'prefetched')
            reconcileNodeSeekPoll(
              appQueryClient,
              { source: 'nodeseek', identityKey: 'nodeseek:alice', sessionEpoch: 0 },
              { kind: 'vote', pollId: '100', optionIds: ['a'] }
            );
          appQueryClient.setQueryData<ReplyWindow>(
            replyKey,
            (cached) =>
              cached && {
                ...cached,
                pages: cached.pages.map((page) => ({
                  ...page,
                  items: page.items.map((reply) => (reply.floor === 20 ? { ...reply, liked: true } : reply))
                }))
              }
          );
        });
        await waitForState(() => expect(hook.result.current.controller.topicReplies[19]?.liked).toBe(true));
        await act(() => confirmLock('200'));
        await act(async () => pending.resolve());
        await waitForState(() =>
          expect(hook.result.current.controller.topicReplies[19]?.polls?.some((poll) => poll.id === '200')).toBe(true)
        );
        expect(hook.result.current.controller.topicReplies[18]).toMatchObject({ floor: 19, polls: [{ id: '200' }] });
        expect(hook.result.current.controller.topicReplies[17].polls).toBeUndefined();
        expect(hook.result.current.controller.topicReplies[19].liked).toBe(true);
        const hydrated = hook.result.current.controller.topicReplies[19];
        const pollRows = requirePreparedForumContent(hydrated.preparedContent, hydrated.contentHtml, {
          polls: hydrated.polls,
          role: 'reply',
          source: 'nodeseek'
        }).rows.filter((row) => row.type === 'poll');
        expect(pollRows.map((row) => row.poll.id)).toEqual(entry === 'prefetched' ? ['100', '200'] : ['200']);
        expect(opening?.replies[19].polls?.some((poll) => poll.id === '200')).toBeFalsy();
        expect(hydrated.polls?.find((poll) => poll.id === '200')?.closed).toBe(true);
        const embedded = hook.result.current.controller.topicDetail?.replies[19];
        expect(embedded?.polls?.find((poll) => poll.id === '200')?.closed).toBe(true);
        if (entry === 'prefetched') {
          expect(hook.result.current.controller.topicDetail?.polls?.[0].voted).toBe(true);
          expect(hook.result.current.controller.topicReplies[19].polls?.find((poll) => poll.id === '100')?.voted).toBe(
            true
          );
        }
        await act(() => hook.result.current.session.commands.view.changeReplyOrder('newest'));
        await waitForState(() =>
          expect(hook.result.current.controller.topicReplies[0]).toMatchObject({
            floor: 20,
            polls: expect.arrayContaining([expect.objectContaining({ id: '200' })])
          })
        );
        await act(() => hook.result.current.session.commands.view.changeReplyOrder('oldest'));
        const firstRequests = [
          '/post-1-1',
          ...(entry === 'prefetched' ? ['/api/vote/info/100'] : []),
          '/api/vote/info/200'
        ];
        expect(fetcher.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(firstRequests);
        generation++;
        await actAndWait(() => expect(hook.result.current.controller.refreshWholeTopic()).resolves.toBe('completed'));
        await waitForState(() => expect(hook.result.current.controller.topicReplies[19].polls?.[0]?.id).toBe('201'));
        expect(fetcher.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
          ...firstRequests,
          '/post-1-1',
          '/api/vote/info/201'
        ]);
      } finally {
        pending.resolve();
        await hook.unmount();
        entryPrefetch.discardRemoved(() => false);
      }
    }
  );

  it('cancels the old NodeSeek reply poll and keeps the next identity’s page when the late response arrives', async () => {
    let epoch = 0;
    let pollSignal: AbortSignal | null | undefined;
    const slowPoll = Promise.withResolvers<Response>();
    const read = jest.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/info/99')) {
        pollSignal = init?.signal;
        return slowPoll.promise;
      }
      const opening = epoch === 0 ? 'Alice opening' : 'Bob opening';
      const reply = epoch === 0 ? 'Alice nsapp://vote?id=99' : 'Bob reply';
      return new Response(`<a class="post-title" href="/post-1-1">First</a>
        <div class="content-item" data-comment-id="1"><a href="/space/1">alice</a><article class="post-content">${opening}</article></div>
        <li id="1" class="content-item" data-comment-id="2"><a class="floor-link">#1</a><a href="/space/2">bob</a>
        <article class="post-content">${reply}</article></li>`);
    });
    const gateway = pollGateway(read, (source) =>
      confirmedSessionSnapshot(source, epoch === 0 ? 'alice' : 'bob', epoch)
    );
    const hook = await renderTopicController({
      readGateway: gateway,
      getSessionEpochs: () => ({ ...initialForumSessionEpochs, nodeseek: epoch })
    });
    try {
      await waitFor(() => expect(pollSignal?.aborted).toBe(false));
      expect(hook.result.current.controller.topicDetail?.contentHtml).toContain('Alice opening');
      const oldDetail = hook.result.current.controller.topicDetail;
      epoch = 1;
      await hook.rerender(undefined);
      await waitForState(() =>
        expect(hook.result.current.controller.topicReplies[0]?.contentHtml).toContain('Bob reply')
      );
      expect(pollSignal?.aborted).toBe(true);
      await act(async () => slowPoll.resolve(Response.json({ id: '99', items: [{ id: 'a', text: 'Only Alice' }] })));
      expect(hook.result.current.controller.topicDetail?.contentHtml).toContain('Bob opening');
      expect(hook.result.current.controller.topicReplies[0].polls).toBeUndefined();
      expect(oldDetail?.replies[0].polls).toBeUndefined();
      expect(read.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
        '/post-1-1',
        '/api/vote/info/99',
        '/post-1-1'
      ]);
    } finally {
      slowPoll.resolve(new Response(''));
      await hook.unmount();
    }
  });

  it.each(['opening', 'whole-refresh', 'comments-refresh', 'next-page', 'previous-page', 'floor'] as const)(
    'restores the exact NodeSeek %s read after same-account verification',
    async (entry) => {
      let handoff: NodeSeekHandoff = 'closed';
      let challenged = entry === 'opening';
      const challenge = Object.assign(new Error('NodeSeek 需要完成 Cloudflare 验证'), {
        source: 'nodeseek',
        reason: 'cloudflare',
        verificationRequired: true
      });
      const detail: TopicDetail = { ...firstDetail, replyCount: 50, replyHasMore: true, replyNextPage: 2 };
      const exactReply = replyAt(25);
      const anchorReply = replyAt(35);
      const laterReply = replyAt(45);
      const requests: [scope: string | undefined, resource: 'topic' | ReplyRequest['position']][] = [];
      const getTopic = jest.fn<TestGetTopic>(async (_request, options) => {
        requests.push([options?.plan?.cacheScope, 'topic']);
        if (challenged && handoff === 'closed') throw challenge;
        return detail;
      });
      const getReplies = jest.fn<TestGetReplies>(async (request, options) => {
        requests.push([options?.plan?.cacheScope, request.position]);
        if (challenged && handoff === 'closed') throw challenge;
        if (entry === 'previous-page' && request.position.kind === 'target') {
          return {
            items: [anchorReply],
            currentPage: 3,
            previousPage: 2,
            completeness: 'complete',
            hasMore: true,
            nextPage: 4
          };
        }
        if (request.position.kind === 'cursor' && request.position.page === 4) {
          return { items: [laterReply], currentPage: 4, completeness: 'complete', hasMore: false, nextPage: null };
        }
        return {
          items: request.position.kind === 'start' ? [firstReply] : [exactReply],
          currentPage: request.position.kind === 'start' ? 1 : 2,
          completeness: 'complete',
          hasMore: false,
          nextPage: null
        };
      });
      const verify = jest.fn<RequestReadVerification>().mockResolvedValue(true);
      const hook = await renderTopicController({
        requestReadVerification: verify,
        readGateway: { getTopic, getReplies, getReadPlan: nodeSeekHandoffPlan(() => handoff) }
      });
      if (entry !== 'opening') {
        await waitForReplies(hook, [firstReply]);
        if (entry === 'previous-page') {
          await actAndWait(() =>
            expect(
              hook.result.current.controller.requestLocation({ kind: 'reply', target: { commentId: 135, floor: 35 } })
            ).resolves.toBe('window-ready')
          );
          await waitForReplies(hook, [anchorReply]);
          await actAndWait(() =>
            expect(hook.result.current.controller.loadMoreReplies({ silent: true })).resolves.toBe('completed')
          );
          await waitForReplies(hook, [anchorReply, laterReply]);
        }
        challenged = true;
        const controller = hook.result.current.controller;
        await act(async () => {
          const outcome =
            entry === 'whole-refresh'
              ? controller.refreshWholeTopic()
              : entry === 'comments-refresh'
                ? controller.refreshTopicReplies()
                : entry === 'next-page'
                  ? controller.loadMoreReplies()
                  : entry === 'previous-page'
                    ? controller.loadPreviousReplies()
                    : controller.requestLocation({ kind: 'reply', target: { floor: 25, commentId: 125 } });
          await expect(outcome).resolves.toBe('verification-required');
        });
      }
      await waitFor(() => expect(verify).toHaveBeenCalledTimes(1));
      const [site, , ticket] = verify.mock.calls[0];
      expect(site).toBe('nodeseek');
      expect(ticket.isCurrent?.()).toBe(true);
      handoff = 'open';
      await act(() => hook.rerender(undefined));
      expect(hook.result.current.controller.topicQueryKey).toContainEqual(
        expect.objectContaining({ readPlanScope: 'public:omit' })
      );
      expect(ticket.isCurrent?.()).toBe(true);

      const beforeResume = requests.length;
      handoff = 'resuming';
      const expectedResource =
        entry === 'next-page' || entry === 'previous-page'
          ? { kind: 'cursor', page: 2, offset: null }
          : entry === 'floor'
            ? { kind: 'target', target: { commentId: 125, floor: 25 } }
            : entry === 'comments-refresh'
              ? { kind: 'start' }
              : 'topic';
      await act(async () => {
        await expect(ticket.resume(new AbortController().signal)).resolves.toBe('completed');
        expect(requests.slice(beforeResume)).toEqual([['authenticated:0', expectedResource]]);
      });

      handoff = 'closed';
      challenged = false;
      await act(() => hook.rerender(undefined));
      await waitForTopicDetail(hook, detail);
      const replies =
        entry === 'next-page'
          ? [firstReply, exactReply]
          : entry === 'previous-page'
            ? [exactReply, anchorReply, laterReply]
            : entry === 'floor'
              ? [exactReply]
              : [firstReply];
      await waitForReplies(hook, replies);
    }
  );

  it('keeps the original window when a resumed NodeSeek floor read is canceled before the server response', async () => {
    let handoff: NodeSeekHandoff = 'closed';
    const reply = replyAt(25);
    const latePage = Promise.withResolvers<RepliesResponse>();
    const started = Promise.withResolvers<AbortSignal | undefined>();
    const verify = jest.fn<RequestReadVerification>().mockResolvedValue(true);
    const getReplies = jest.fn<TestGetReplies>(async ({ position, signal }) => {
      if (position.kind !== 'target') throw new Error('Unexpected read');
      if (handoff === 'closed')
        throw Object.assign(new Error('NodeSeek 需要完成 Cloudflare 验证'), { verificationRequired: true });
      started.resolve(signal);
      return latePage.promise;
    });
    const hook = await renderTopicController({
      requestReadVerification: verify,
      readGateway: { getTopic: async () => firstDetail, getReplies, getReadPlan: nodeSeekHandoffPlan(() => handoff) }
    });
    await waitForReplies(hook, [firstReply]);
    await actAndWait(() =>
      expect(
        hook.result.current.controller.requestLocation({ kind: 'reply', target: { commentId: 125, floor: 25 } })
      ).resolves.toBe('verification-required')
    );
    const [site, , ticket] = verify.mock.calls[0];
    expect(site).toBe('nodeseek');
    handoff = 'open';
    await act(() => hook.rerender(undefined));
    const cancellation = new AbortController();
    handoff = 'resuming';
    await act(async () => {
      const recovery = ticket.resume(cancellation.signal);
      const requestSignal = await started.promise;
      cancellation.abort();
      await expect(recovery).resolves.toBe('stale');
      expect(requestSignal?.aborted).toBe(true);
      latePage.resolve({ items: [reply], completeness: 'complete', currentPage: 2, hasMore: false, nextPage: null });
      await latePage.promise;
    });
    handoff = 'closed';
    await act(() => hook.rerender(undefined));
    expect(hook.result.current.controller.topicReplies).toEqual([firstReply]);
    expect(verify).toHaveBeenCalledTimes(1);
  });

  it('reloads an evicted detail when returning to the retained topic without registering the visit twice', async () => {
    let focused = true;
    let appActive = true;
    const topic = siteTopic('linuxdo');
    const detail = { ...firstDetail, ...topic };
    const getTopic = jest.fn<TestGetTopic>().mockResolvedValue(detail);
    const hook = await renderTopicController({
      topic,
      getActive: () => focused,
      getAppActive: () => appActive,
      readGateway: { getTopic }
    });
    await waitForTopicDetail(hook, detail);
    const topicQueryKey = hook.result.current.controller.topicQueryKey;

    focused = false;
    appActive = false;
    await hook.rerender(undefined);
    expect(appQueryClient.getQueryCache().find({ queryKey: topicQueryKey })?.getObserversCount()).toBe(0);
    appQueryClient.removeQueries({ queryKey: topicQueryKey, exact: true });
    expect(appQueryClient.getQueryState(topicQueryKey)).toBeUndefined();

    appActive = true;
    await hook.rerender(undefined);
    expect(getTopic).toHaveBeenCalledTimes(1);
    focused = true;
    await hook.rerender(undefined);
    await waitForTopicDetail(hook, detail);
    expect(getTopic.mock.calls.map(([request]) => request.trackVisit)).toEqual([true, false]);
  });

  it.each(['newest', 'target', 'focused-target'] as const)(
    'reloads an evicted %s LinuxDo reply window on a retained topic',
    async (entry) => {
      let focused = true;
      const topic = { ...firstTopic, source: 'linuxdo' as const, replyCount: 99 };
      const target = { floor: 80 };
      const reply = { ...firstReply, ...target, commentId: 80 };
      const getTopic = jest.fn<TestGetTopic>(async () => ({ ...firstDetail, ...topic, replyHasMore: true }));
      const getReplies = jest.fn<TestGetReplies>(async () => lastReplyPage([reply], 3));
      const hook = await renderTopicController({
        getActive: () => focused,
        location: entry !== 'newest' ? { kind: 'reply', target } : undefined,
        topic,
        readGateway: { getTopic, getReplies }
      });
      if (entry === 'newest') {
        await waitForReplies(hook, [firstReply]);
        await act(async () => hook.result.current.session.commands.view.changeReplyOrder('newest'));
      }
      await waitForReplies(hook, [reply]);
      const { repliesKey } = hook.result.current.controller.replyView;
      expect(appQueryClient.getQueryData(repliesKey)).toBeDefined();
      if (entry !== 'focused-target') {
        focused = false;
        await hook.rerender(undefined);
        expect(appQueryClient.getQueryCache().find({ queryKey: repliesKey })?.getObserversCount()).toBe(0);
      }
      appQueryClient.removeQueries({ queryKey: repliesKey, exact: true });
      expect(appQueryClient.getQueryState(repliesKey)).toBeUndefined();
      focused = true;
      await hook.rerender(undefined);
      await waitForReplies(hook, [reply]);
      const expected = {
        order: entry === 'newest' ? 'newest' : 'oldest',
        position: entry === 'newest' ? { kind: 'start' } : { kind: 'target', target },
        scope: 'authenticated:0'
      };
      expect(
        getReplies.mock.calls.map(([{ order, position }, opts]) => ({ order, position, scope: opts?.plan?.cacheScope }))
      ).toEqual([expected, expected]);
      expect(getTopic).toHaveBeenCalledTimes(1);
    }
  );

  it('keeps the visible reply row stable through draft changes and renders a refreshed body', async () => {
    const detail = prepareTopicContent({
      ...firstDetail,
      replies: [{ ...firstReply, contentHtml: '<pre><code>original reply</code></pre>' }]
    });
    const changed = prepareReplyContent(
      { ...firstReply, contentHtml: '<pre><code>changed reply</code></pre>' },
      'nodeseek',
      'reply',
      firstTopic.id
    );
    const getTopic = jest.fn<TestGetTopic>(async () => detail);
    const hook = await renderTopicController({
      readGateway: { getTopic, getReplies: async () => completeReplies([changed]) }
    });
    await waitForReplies(hook, detail.replies);
    const { commands } = hook.result.current.session;
    const { requestLocation, toggleReplyQuote } = hook.result.current.controller;
    const settings = createEmptyReaderData().settings;
    const theme = createTheme(settings);
    const mediaSessionIdentity = 'nodeseek:0';
    const noop = () => undefined;
    const html = await renderNativeHook(() =>
      useHtmlRenderingController({
        mediaSessionIdentity,
        onOpenExternalUrl: noop,
        onOpenImagePreview: noop,
        onOpenTopic: noop,
        onOpenUser: noop,
        selectedTopic: firstTopic,
        settings,
        theme,
        topicDetail: detail,
        webViewBlockMessage: ''
      })
    );
    const decisionFor = jest.fn<TopicActionDecisionFor>(() => ({ allowed: false, reason: 'login-required' }));
    const list = {
      actions: inactiveTopicActions(createStardustPayments(), decisionFor),
      article: { busy: false, error: null, topic: detail },
      commentSearchFocused: false,
      discourseEmojiUrls: {},
      headerError: null,
      html: { ...html.result.current, contentWidth: 360, mediaSessionIdentity },
      nodeSeekUserId: null,
      onCommentSearchFocusChange: noop,
      onImagePreviewDescriptors: noop,
      onOpenTopic: noop,
      onOpenUser: noop,
      topicScrollRef: { current: null }
    };
    const tree = () => (
      <TopicContentList {...list} read={hook.result.current.controller} session={hook.result.current.session} />
    );
    const view = await render(tree(), { wrapper: QueryTestWrapper });
    await act(() => mockListLoaded());
    expect(view.getByText('original reply')).toBeTruthy();
    expect(decisionFor).toHaveBeenCalledWith({ action: 'edit-reply', reply: detail.replies[0] });
    decisionFor.mockClear();
    for (const [index, draft] of ['first draft', 'second draft', 'third draft'].entries()) {
      await act(() =>
        hook.result.current.session.commands.composer.changeSnapshot(nonEmptyRichSnapshot(index + 1, draft))
      );
      const { controller, session } = hook.result.current;
      expect(controller.requestLocation).toBe(requestLocation);
      expect(controller.toggleReplyQuote).toBe(toggleReplyQuote);
      expect(session.commands.composer.replyToFloor).toBe(commands.composer.replyToFloor);
      expect(session.state.replyContent).toBe(draft);
      await view.rerender(tree());
      expect(decisionFor).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'edit-reply' }));
    }
    expect(view.getByText('original reply')).toBeTruthy();
    for (const group of ['view', 'composer'] as const)
      expect(hook.result.current.session.commands[group]).toBe(commands[group]);
    expect(getTopic).toHaveBeenCalledTimes(1);

    await actAndWait(() => expect(hook.result.current.controller.refreshTopicReplies()).resolves.toBe('completed'));
    await waitForReplies(hook, [changed]);
    await view.rerender(tree());
    expect(view.getByText('changed reply')).toBeTruthy();
    expect(decisionFor).toHaveBeenCalledWith({ action: 'edit-reply', reply: changed });

    const quote = {
      replyKey: 'reply:1',
      reference: { source: 'nodeseek', topicId: '1', postNumber: 2 },
      quotedReply: firstReply
    } satisfies Parameters<ReturnType<typeof useTopicController>['toggleReplyQuote']>[0];
    await act(async () => hook.result.current.controller.toggleReplyQuote(quote));
    expect(Object.values(hook.result.current.controller.expandedQuotes)).toEqual([true]);
    await act(async () => hook.result.current.controller.toggleReplyQuote(quote));
    expect(Object.values(hook.result.current.controller.expandedQuotes)).toEqual([false]);
  });

  it.each([
    { baseline: { replyCount: 0, replyWatermark: 0 }, count: 100, floor: 1 },
    { baseline: { replyCount: 95, replyWatermark: 98 }, count: 5, floor: 99 },
    { baseline: { replyCount: 95 }, count: 5, floor: undefined },
    { baseline: undefined, count: 0, floor: undefined }
  ])(
    'freezes the entry baseline $baseline independently from the visible window',
    async ({ baseline, count, floor }) => {
      const baselineRead = Promise.withResolvers<Awaited<ReturnType<typeof readHistoryReplyBaseline>>>();
      jest.mocked(readHistoryReplyBaseline).mockReturnValueOnce(baselineRead.promise);
      const detail = { ...firstDetail, replyCount: 100, replies: [firstReply] };
      const getTopic = jest.fn<TestGetTopic>(async () => detail);
      const commitReaderData = jest.fn();
      const hook = await renderTopicController({ commitReaderData, readGateway: { getTopic } });
      await waitFor(() => expect(readHistoryReplyBaseline).toHaveBeenCalledTimes(1));
      await act(async () => baselineRead.resolve(baseline));
      await waitFor(() => expect(commitReaderData).toHaveBeenCalled());
      expect(hook.result.current.controller.unreadReplyCount).toBe(count);
      expect(hook.result.current.controller.newReplyFloorStart).toBe(floor);
      await act(async () => {
        appQueryClient.setQueryData(hook.result.current.controller.topicQueryKey, {
          ...detail,
          replies: [{ ...firstReply, floor: 99 }]
        });
        await new Promise<void>((resolve) => defaultScheduler(resolve));
      });
      expect(hook.result.current.controller.topicDetail?.replies?.[0]?.floor).toBe(99);
      expect(hook.result.current.controller.newReplyFloorStart).toBe(floor);
      expect(jest.mocked(readHistoryReplyBaseline)).toHaveBeenCalledTimes(1);
    }
  );
  it.each(['linuxdo', 'yaohuo'] as const)(
    'keeps a late %s verification prompt off screen while the app is backgrounded',
    async (source) => {
      let appActive = true;
      const request = Promise.withResolvers<TopicDetail>();
      const getTopic = jest.fn<TestGetTopic>(() => request.promise);
      const showVerification = jest.fn<RequestReadVerification>().mockResolvedValue(true);
      const hook = await renderTopicController({
        topic: { ...firstTopic, source },
        getAppActive: () => appActive,
        readGateway: { getTopic },
        requestReadVerification: showVerification,
        showYaohuoLogin: jest.fn()
      });
      await waitForState(() => expect(getTopic).toHaveBeenCalledTimes(1));
      appActive = false;
      await hook.rerender(undefined);
      await act(async () =>
        request.reject(
          source === 'linuxdo'
            ? new LinuxDoCloudflareError()
            : Object.assign(new Error('验证'), { reason: 'cloudflare' })
        )
      );
      await waitFor(() => expect(hook.result.current.controller.topicError?.kind).toBe('verification-required'));
      expect(showVerification).not.toHaveBeenCalled();
      expect(getTopic).toHaveBeenCalledTimes(1);
    }
  );

  it.each(
    (['linuxdo', 'yaohuo'] as const).flatMap((source) =>
      (['oldest', 'newest'] as const).map((order) => ({ source, order }))
    )
  )('locates the confirmed $source reply with one $order window read', async ({ source, order }) => {
    const topic = { ...firstTopic, source };
    const detail = { ...firstDetail, ...topic, replyCompleteness: 'complete' as const };
    const submitted = replyAt(21);
    const concurrent = replyAt(22);
    const items = order === 'oldest' ? [submitted, concurrent] : [concurrent, submitted];
    const getTopic = jest.fn<TestGetTopic>(async () => detail);
    const getReplies = jest.fn<TestGetReplies>(async () => ({
      items,
      currentPage: 1,
      currentOffset: 19,
      previousPage: order === 'oldest' ? 1 : null,
      previousOffset: order === 'oldest' ? 0 : null,
      hasMore: order === 'newest',
      nextPage: order === 'newest' ? 1 : null,
      nextOffset: order === 'newest' ? 0 : null,
      totalCount: 21
    }));
    const hook = await renderTopicController({
      topic,
      readGateway: { getTopic, getReplies }
    });
    await waitForTopicDetail(hook, detail);
    await act(async () => hook.result.current.session.commands.view.changeReplyOrder(order));
    const otherKey = forumQueryKeys.replies(
      hook.result.current.controller.topicQueryKey,
      order === 'oldest' ? 'newest' : 'oldest',
      'authenticated:0'
    );
    appQueryClient.setQueryData(otherKey, { pages: [] });
    getTopic.mockClear();
    getReplies.mockClear();
    await actAndWait(() =>
      expect(
        hook.result.current.controller.refreshTopicReplies({
          kind: 'created',
          createdTarget: { commentId: 121, floor: 21 },
          silent: true
        })
      ).resolves.toBe('completed')
    );
    await hook.rerender(undefined);
    expect(getTopic).not.toHaveBeenCalled();
    expect(getReplies).toHaveBeenCalledTimes(1);
    expect(getReplies).toHaveBeenCalledWith(
      expect.objectContaining({
        order,
        position: { kind: 'target', target: { floor: 21 } }
      }),
      expect.objectContaining({ plan: expect.objectContaining({ cacheScope: 'authenticated:0' }) })
    );
    expect(hook.result.current.controller.topicReplies).toEqual(items);
    expect(hook.result.current.controller.topicDetail?.replyCount).toBe(21);
    expect(appQueryClient.getQueryState(otherKey)?.isInvalidated).toBe(true);
    expect(hook.result.current.controller.readingEntry.location).toEqual({
      kind: 'reply',
      target: expect.objectContaining({ commentId: 121, floor: 21 })
    });
    const { repliesKey } = hook.result.current.controller.replyView;
    expect(appQueryClient.getQueryData(repliesKey)).toBeDefined();
    await hook.unmount();
    if (order === 'oldest') await waitFor(() => expect(appQueryClient.getQueryData(repliesKey)).toBeUndefined());
    else expect(appQueryClient.getQueryData(repliesKey)).toBeDefined();
  });
  it.each(
    (['linuxdo', 'nodeseek'] as const).flatMap((source) =>
      (['missing', 'unmatched', 'offline'] as const).map((failure) => ({ source, failure }))
    )
  )('preserves the $source window after a $failure created-reply result', async ({ source, failure }) => {
    const events = captureDiagnosticEvents();
    const trace = beginDiagnosticTrace('reply', 'submit');
    const topic = { ...firstTopic, source };
    const detail = { ...firstDetail, ...topic, replyCompleteness: 'complete' as const };
    const getTopic = jest.fn<TestGetTopic>(async () => detail);
    const getReplies = jest.fn<TestGetReplies>(async () => {
      if (failure === 'offline') throw new Error('offline');
      return {
        items: [{ ...firstReply, floor: source === 'nodeseek' ? 19 : 21, commentId: 999 }],
        currentPage: 1,
        currentOffset: 0,
        hasMore: false,
        nextPage: null
      };
    });
    const hook = await renderTopicController({
      topic,
      readGateway: { getTopic, getReplies }
    });
    await waitForReplies(hook, detail.replies);
    getTopic.mockClear();
    getReplies.mockClear();
    await actAndWait(() =>
      expect(
        hook.result.current.controller.refreshTopicReplies(
          {
            kind: 'created',
            createdTarget:
              failure === 'missing'
                ? undefined
                : source === 'nodeseek'
                  ? { floor: 21, pageHint: 3 }
                  : { commentId: 121, floor: 21 },
            silent: true
          },
          trace
        )
      ).resolves.toBe('failed')
    );
    expect(getTopic).not.toHaveBeenCalled();
    expect(getReplies).toHaveBeenCalledTimes(failure === 'missing' ? 0 : 1);
    expect(hook.result.current.controller.topicReplies).toEqual(detail.replies);
    expect(hook.result.current.controller.readingEntry.location).toBeUndefined();
    expect(events).toContainEqual(
      expect.objectContaining({
        traceId: trace.traceId,
        phase: 'apply',
        state: 'refresh-unconfirmed',
        hasTarget: failure !== 'missing'
      })
    );
    if (failure === 'unmatched')
      expect(events).toContainEqual(
        expect.objectContaining({
          traceId: trace.traceId,
          isTargetMatched: false,
          itemCount: 1
        })
      );
    expect(events).toContainEqual(
      expect.objectContaining({
        traceId: trace.traceId,
        phase: 'apply',
        state: 'refresh-unconfirmed',
        reason: expect.any(String)
      })
    );
  });

  it.each<TopicLocationTarget>([{ kind: 'opening' }, { kind: 'reply', target: { commentId: 100 } }])(
    'opens a quoted Discourse opening post without looking for it in replies and still loads comments: %j',
    async (location) => {
      const topic = siteTopic('linuxdo');
      const detail = { ...firstDetail, ...topic, commentId: 100, replies: [] };
      const reply = { ...firstReply, floor: 2 };
      const notify = jest.fn();
      const getReplies = jest.fn<TestGetReplies>(async (request) => {
        if (request.position.kind === 'target') throw new Error('linux.do 目标楼层未找到');
        return { items: [reply], currentPage: 1, hasMore: false, nextPage: null, completeness: 'complete' };
      });
      const hook = await renderTopicController({
        topic,
        location,
        notify,
        readGateway: { getTopic: async () => detail, getReplies }
      });
      await waitForReplies(hook, [reply]);
      expect(getReplies.mock.calls.map(([request]) => request.position)).toEqual([{ kind: 'start' }]);
      expect(notify).not.toHaveBeenCalled();
    }
  );

  it('reads a public LinuxDo Topic while account identity remains pending', async () => {
    const topic = siteTopic('linuxdo');
    const detail = { ...firstDetail, ...topic };
    const getTopic = jest.fn<TestGetTopic>(async () => detail);
    const hook = await renderTopicController({
      getIdentityBarriers: () => ['linuxdo'],
      readGateway: { getTopic },
      topic
    });

    await waitForState(() => expect(getTopic).toHaveBeenCalledTimes(1));
    await waitForTopicDetail(hook, detail);
    expect(getTopic).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'linuxdo' }),
      expect.objectContaining({ plan: expect.objectContaining({ cacheScope: 'public:omit' }) })
    );
  });

  it('reuses the current Topic from the process RAM cache on re-entry', async () => {
    const getTopic = jest.fn<TestGetTopic>(async () => firstDetail);
    const first = await renderTopicController({ readGateway: { getTopic } });
    await waitFor(() => expect(first.result.current.controller.topicDetail).toEqual(firstDetail));
    await act(async () => first.unmount());

    const second = await renderTopicController({ readGateway: { getTopic } });
    await waitFor(() => expect(second.result.current.controller.topicDetail).toEqual(firstDetail));

    expect(getTopic).toHaveBeenCalledTimes(1);
    await act(async () => second.unmount());
  });

  it.each<Source>(['linuxdo', 'nodeseek', 'v2ex', 'yaohuo'])(
    'does not restore older replies when reopening %s after refreshing the other order',
    async (source) => {
      const { topic, detail } = completeTopic(source);
      const updatedReply = { ...firstReply, contentHtml: '<p>updated reply</p>' };
      const getTopic = jest.fn<TestGetTopic>(async () => detail);
      const getReplies = jest.fn<TestGetReplies>(async () => ({
        ...completeReplies([updatedReply]),
        currentOffset: 0
      }));
      const readGateway = { getTopic, getReplies };
      const first = await renderTopicController({ topic, readGateway });
      await waitForReplies(first, [firstReply]);
      await act(async () => first.result.current.session.commands.view.changeReplyOrder('newest'));
      await actAndWait(() => expect(first.result.current.controller.refreshTopicReplies()).resolves.toBe('completed'));
      await waitForReplies(first, [updatedReply]);
      await act(async () => first.unmount());

      const second = await renderTopicController({ topic, readGateway });
      await waitForReplies(second, [updatedReply]);
      expect(getTopic).toHaveBeenCalledTimes(1);
      await act(async () => second.unmount());
    }
  );

  it.each([
    { focusOrder: 'before', parentFloor: 20 },
    { focusOrder: 'after', parentFloor: 20 },
    { focusOrder: 'before', parentFloor: 1 },
    { focusOrder: 'after', parentFloor: 1 }
  ])(
    'preserves the parent reply window at floor $parentFloor when focus returns $focusOrder a same-topic child unmounts',
    async ({ focusOrder, parentFloor }) => {
      let focused = true;
      const parentReply =
        parentFloor === 1 ? firstReply : { ...firstReply, floor: parentFloor, commentId: parentFloor };
      const childReply = replyAt(80, 80);
      const getTopic = jest.fn<TestGetTopic>(async () => ({
        ...firstDetail,
        replyCount: 100,
        replyHasMore: false,
        replyCompleteness: 'complete'
      }));
      const getReplies = jest.fn<TestGetReplies>(async ({ position }) => {
        const floor = position.kind === 'target' ? position.target.floor : undefined;
        return {
          items: [floor === 20 ? parentReply : floor === 80 ? childReply : firstReply],
          completeness: 'complete',
          currentPage: floor === 20 ? 2 : floor === 80 ? 8 : 1,
          currentOffset: null,
          hasMore: false,
          nextPage: null,
          totalCount: 100
        };
      });
      const readGateway = { getTopic, getReplies };
      const parent = await renderTopicController({
        getActive: () => focused,
        location:
          parentFloor === 1 ? undefined : { kind: 'reply', target: { floor: parentFloor, commentId: parentFloor } },
        readGateway
      });
      let child: Awaited<ReturnType<typeof renderTopicController>> | undefined;
      try {
        await waitForReplies(parent, [parentReply]);
        focused = false;
        await parent.rerender(undefined);
        child = await renderTopicController({
          location: { kind: 'reply', target: { floor: 80, commentId: 80 } },
          readGateway
        });
        await waitForReplies(child, [childReply]);
        expect(child.result.current.controller.topicQueryKey).toEqual(parent.result.current.controller.topicQueryKey);
        const returnFocus = async () => {
          focused = true;
          await parent.rerender(undefined);
        };
        if (focusOrder === 'before') {
          await returnFocus();
          expect(parent.result.current.controller.topicReplies).toEqual([parentReply]);
        }
        await child.unmount();
        child = undefined;
        if (focusOrder === 'after') await returnFocus();
        expect(parent.result.current.controller.topicReplies).toEqual([parentReply]);
        expect(getReplies.mock.calls.map(([request]) => request.position.kind)).toEqual(
          parentFloor === 1 ? ['target'] : ['target', 'target']
        );
      } finally {
        await child?.unmount();
        await parent.unmount();
      }
    }
  );

  it.each([
    { timing: 'before the child closes', childReadIsLate: false },
    { timing: 'after a newer edit in the parent', childReadIsLate: true }
  ])('keeps same-topic windows current when an edit is read back $timing', async ({ childReadIsLate }) => {
    const topic = { ...firstTopic, source: 'linuxdo' as const, url: 'https://linux.do/t/topic/1' };
    const parentReply = replyAt(20, 20);
    const childReply = replyAt(22, 22);
    const sharedReply = { ...firstReply, floor: 21, commentId: 21, contentHtml: '<p>old body</p>' };
    const editedReply = {
      ...sharedReply,
      contentHtml: '<p>server edited <strong>body</strong></p>',
      contentMarkdown: 'server edited **body**'
    };
    const newerReply = { ...sharedReply, contentHtml: '<p>latest body</p>', contentMarkdown: 'latest body' };
    const releaseChildRead = Promise.withResolvers<void>();
    const getTopic = jest.fn<TestGetTopic>(async () => ({
      ...firstDetail,
      ...topic,
      replyCount: 100,
      replies: [{ ...sharedReply, likeCount: 2 }]
    }));
    const getReplies = jest.fn<TestGetReplies>(async ({ position }) => {
      const openingWindow =
        position.kind === 'target' ? position.target.floor === 20 : position.kind === 'cursor' && position.page === 2;
      const currentPage = openingWindow ? 2 : 3;
      if (childReadIsLate && position.kind === 'cursor' && !openingWindow) await releaseChildRead.promise;
      return {
        items: openingWindow
          ? [parentReply, position.kind === 'cursor' ? newerReply : { ...sharedReply, liked: true, likeCount: 7 }]
          : [position.kind === 'cursor' ? editedReply : { ...sharedReply, likeCount: 3 }, childReply],
        completeness: 'complete',
        currentPage,
        currentOffset: (currentPage - 1) * 10,
        previousPage: currentPage - 1,
        previousOffset: (currentPage - 2) * 10,
        hasMore: true,
        nextPage: currentPage + 1,
        nextOffset: currentPage * 10,
        totalCount: 100
      };
    });
    const readGateway = { getTopic, getReplies };
    let parentFocused = true;
    const parent = await renderTopicController({
      topic,
      readGateway,
      getActive: () => parentFocused,
      location: { kind: 'reply', target: { floor: 20 } }
    });
    let child: Awaited<ReturnType<typeof renderTopicController>> | undefined;
    try {
      await waitFor(() =>
        expect(parent.result.current.controller.topicReplies.map(({ floor }) => floor)).toEqual([20, 21])
      );
      const before = parent.result.current.controller.replyPreviousCursor;
      expect(before).toEqual({ kind: 'cursor', page: 1, offset: 0 });
      parentFocused = false;
      await parent.rerender(undefined);
      child = await renderTopicController({ topic, readGateway, location: { kind: 'reply', target: { floor: 22 } } });
      await waitFor(() =>
        expect(child?.result.current.controller.topicReplies.map(({ floor }) => floor)).toEqual([21, 22])
      );
      const detailKey = child.result.current.controller.topicQueryKey;
      const previousDetailReadAt = 123_456;
      const quotePlan = createSessionReadPlan({
        getIdentityBarriers: () => [],
        getSessionEpochs: () => initialForumSessionEpochs,
        getSourceEnabled: () => true
      })('linuxdo', 'reply');
      const quoteKey = forumQueryKeys.reply(quotePlan, topic.id, 21);
      await act(async () => {
        appQueryClient.setQueryData(detailKey, appQueryClient.getQueryData(detailKey), {
          updatedAt: previousDetailReadAt
        });
        appQueryClient.setQueryData(quoteKey, { ...sharedReply, likeCount: 5 }, { updatedAt: previousDetailReadAt });
        await appQueryClient.invalidateQueries({ queryKey: detailKey, exact: true, refetchType: 'none' });
      });
      const refreshEdit = (controller: ReturnType<typeof useTopicController>, contentMarkdown: string) =>
        controller.refreshTopicReplies({
          kind: 'edited',
          silent: true,
          target: { kind: 'comment-id', commentId: 21 },
          contentMarkdown
        });
      let pendingChildRefresh: ReturnType<typeof refreshEdit> | undefined;
      if (childReadIsLate) {
        await act(async () => {
          pendingChildRefresh = refreshEdit(child!.result.current.controller, 'server edited __body__');
        });
        await waitForState(() =>
          expect(getReplies).toHaveBeenCalledWith(
            expect.objectContaining({ position: { kind: 'cursor', page: 3, offset: 20 } }),
            expect.anything()
          )
        );
      } else {
        await actAndWait(() =>
          expect(refreshEdit(child!.result.current.controller, 'server edited __body__')).resolves.toBe('completed')
        );
        expect(child.result.current.controller.topicReplies[0]).toMatchObject({ ...editedReply, likeCount: 3 });
      }
      await child.unmount();
      child = undefined;
      parentFocused = true;
      await parent.rerender(undefined);
      if (childReadIsLate) {
        await act(async () => {
          await expect(refreshEdit(parent.result.current.controller, 'latest body')).resolves.toBe('completed');
          releaseChildRead.resolve();
          await expect(pendingChildRefresh).resolves.toBe('stale');
        });
      }
      await waitFor(() =>
        expect(parent.result.current.controller.topicReplies).toEqual([
          parentReply,
          { ...(childReadIsLate ? newerReply : editedReply), liked: true, likeCount: 7 }
        ])
      );
      expect(parent.result.current.controller.replyPreviousCursor).toEqual(before);
      expect(appQueryClient.getQueryState<TopicDetail>(detailKey)).toMatchObject({
        data: { replies: [{ ...(childReadIsLate ? newerReply : editedReply), likeCount: 2 }] },
        dataUpdatedAt: previousDetailReadAt,
        isInvalidated: true
      });
      expect(appQueryClient.getQueryState(quoteKey)).toMatchObject({
        data: { ...(childReadIsLate ? newerReply : editedReply), likeCount: 5 },
        dataUpdatedAt: previousDetailReadAt
      });
      expect(getReplies.mock.calls.map(([request]) => request.position.kind)).toEqual(
        childReadIsLate ? ['target', 'target', 'cursor', 'cursor'] : ['target', 'target', 'cursor']
      );
    } finally {
      releaseChildRead.resolve();
      await child?.unmount();
      await parent.unmount();
    }
  });

  it('does not reseed old embedded replies after closing a located reply window', async () => {
    const updatedReply = { ...firstReply, contentHtml: '<p>updated first reply</p>' };
    const latestReply = { ...firstReply, floor: 2, commentId: 11, contentHtml: '<p>latest reply</p>' };
    const getTopic = jest.fn<TestGetTopic>(async () => firstDetail);
    const getReplies = jest.fn<TestGetReplies>(async () => ({
      ...completeReplies([updatedReply, latestReply]),
      currentOffset: 0
    }));
    const readGateway = { getTopic, getReplies };
    const first = await renderTopicController({
      location: { kind: 'reply', target: { commentId: 11 } },
      readGateway
    });
    await waitForReplies(first, [updatedReply, latestReply]);
    expect(first.result.current.controller.topicDetail?.replyCount).toBe(2);
    await act(async () => first.unmount());

    const second = await renderTopicController({ readGateway });
    await waitForReplies(second, [updatedReply, latestReply]);
    expect(getTopic).toHaveBeenCalledTimes(1);
    expect(getReplies.mock.calls.map(([request]) => request.position.kind)).toEqual(['target', 'start']);
    await act(async () => second.unmount());
  });

  it('preserves both cached orders when a reply refresh fails', async () => {
    const detail: TopicDetail = { ...firstDetail, replyCompleteness: 'complete', replyHasMore: false };
    const getTopic = jest.fn<TestGetTopic>(async () => detail);
    const getReplies = jest.fn<TestGetReplies>(async () => {
      throw new Error('offline');
    });
    const readGateway = { getTopic, getReplies };
    const first = await renderTopicController({ readGateway });
    await waitForReplies(first, [firstReply]);
    await act(async () => first.result.current.session.commands.view.changeReplyOrder('newest'));
    const expectBothOrdersCached = () => {
      for (const order of ['oldest', 'newest'] as const) {
        const key = forumQueryKeys.replies(first.result.current.controller.topicQueryKey, order, 'authenticated:0');
        expect(appQueryClient.getQueryData(key)).toMatchObject({ pages: [{ items: [firstReply] }] });
      }
    };
    expectBothOrdersCached();
    await actAndWait(() => expect(first.result.current.controller.refreshTopicReplies()).resolves.toBe('failed'));
    expectBothOrdersCached();
    expect(first.result.current.controller.topicReplies).toEqual([firstReply]);
    await act(async () => first.unmount());

    const second = await renderTopicController({ readGateway });
    await waitForReplies(second, [firstReply]);
    expectCalledOnce({ getTopic, getReplies });
    await act(async () => second.unmount());
  });

  it('updates the displayed and history totals after a confirmed reply-only refresh', async () => {
    const commitReaderData = jest.fn<Parameters<typeof useTopicController>[0]['commitReaderData']>();
    const topic = siteTopic('linuxdo');
    const first = { ...firstReply, floor: 2 };
    const latest = replyAt(3, 11);
    const hook = await renderTopicController({
      commitReaderData,
      topic,
      readGateway: {
        getTopic: async () => ({ ...firstDetail, ...topic, replies: [first] }),
        getReplies: async () => completeReplies([first, latest])
      }
    });
    await waitForReplies(hook, [first]);
    await actAndWait(() => expect(hook.result.current.controller.refreshTopicReplies()).resolves.toBe('completed'));
    await waitForReplies(hook, [first, latest]);
    expect(hook.result.current.controller.topicDetail?.replyCount).toBe(2);
    await waitFor(() =>
      expect(commitReaderData).toHaveBeenLastCalledWith(
        expect.objectContaining({ type: 'topic-summary', topic: expect.objectContaining({ replyCount: 2 }) })
      )
    );
  });

  it.each([0, 2, undefined, -1, NaN])(
    'uses only a confirmed total %s from an adjacent reply window',
    async (totalCount) => {
      const detail = { ...firstDetail, replyCount: 5, replyHasMore: true, replyNextPage: 2 };
      const hook = await renderTopicController({
        readGateway: {
          getTopic: async () => detail,
          getReplies: async () => ({
            items: totalCount === 0 ? [] : [{ ...firstReply, floor: 50 }],
            completeness: 'partial',
            currentPage: 2,
            hasMore: false,
            nextPage: null,
            totalCount
          })
        }
      });
      await waitForState(() => expect(hook.result.current.controller.replyNextCursor).toBeDefined());
      await act(async () => hook.result.current.controller.loadMoreReplies({ silent: true }));
      expect(hook.result.current.controller.topicDetail?.replyCount).toBe(
        totalCount === 0 || totalCount === 2 ? totalCount : 5
      );
    }
  );

  const removed = replyAt(2, 101);
  const survivor = { ...replyAt(3, 102), likeCount: 7 };
  const third = replyAt(4, 103);
  const arrival = replyAt(5, 104);
  const deletedTarget = { kind: 'comment-id' as const, commentId: removed.commentId };
  function deletionKeys(detailKey: readonly unknown[]) {
    const repliesReadPlanScope = 'authenticated:0';
    return {
      detailKey,
      repliesReadPlanScope,
      repliesKey: forumQueryKeys.replies(detailKey, 'oldest', repliesReadPlanScope)
    };
  }

  async function renderDeletion(replies: Reply[], getReplies: TestGetReplies) {
    const topic = siteTopic('linuxdo');
    const detail = {
      ...firstDetail,
      ...topic,
      replies,
      replyCount: replies.length,
      replyHasMore: false,
      replyCompleteness: 'complete' as const
    };
    const hook = await renderTopicController({ topic, readGateway: { getTopic: async () => detail, getReplies } });
    await waitForReplies(hook, replies);
    const detailKey = hook.result.current.controller.topicQueryKey;
    const confirm = () =>
      actAndWait(() =>
        commitReplyDeletion(appQueryClient, deletionKeys(detailKey), {
          target: deletedTarget,
          countAtSend: detail.replyCount
        })
      );
    return { hook, detailKey, confirm };
  }

  const pagedTopic = siteTopic('linuxdo');
  const allRows = Array.from({ length: 32 }, (_, i) => replyAt(i + 2, 101 + i));
  const firstPage = allRows.slice(0, 30);
  const pagedOpening = {
    ...firstDetail,
    ...pagedTopic,
    replies: firstPage,
    replyCount: allRows.length,
    replyHasMore: true,
    replyNextPage: 2,
    replyNextOffset: 30,
    replyCompleteness: 'complete' as const
  };

  it.each([31, 33])(
    'counts a deletion after the topic refresh still shows the target among %i replies (WRITE-02, TOPIC-01)',
    async (replyCount) => {
      const getTopic = jest
        .fn<TestGetTopic>()
        .mockResolvedValueOnce(pagedOpening)
        .mockResolvedValue({ ...pagedOpening, replyCount });
      const hook = await renderTopicController({ topic: pagedTopic, readGateway: { getTopic } });
      await waitForReplies(hook, firstPage);
      const { topicQueryKey } = hook.result.current.controller;
      await actAndWait(() => expect(hook.result.current.controller.refreshWholeTopic()).resolves.toBe('completed'));
      expect(hook.result.current.controller.topicDetail?.replyCount).toBe(replyCount);
      await actAndWait(() =>
        commitReplyDeletion(appQueryClient, deletionKeys(topicQueryKey), {
          target: deletedTarget,
          countAtSend: pagedOpening.replyCount
        })
      );
      await waitForReplies(hook, firstPage.slice(1));
      expect(hook.result.current.controller.topicDetail?.replyCount).toBe(replyCount - 1);
    }
  );

  it('keeps a newer page total when only the stale opening still contains the deleted row (WRITE-02, TOPIC-01)', async () => {
    const tail = allRows.slice(31);
    const getReplies = jest.fn<TestGetReplies>().mockResolvedValue({
      ...lastReplyPage(tail, 2),
      currentOffset: 30,
      previousPage: 1,
      previousOffset: 0,
      totalCount: 31,
      completeness: 'complete'
    });
    const hook = await renderTopicController({
      topic: pagedTopic,
      readGateway: { getTopic: async () => pagedOpening, getReplies }
    });
    await waitForReplies(hook, firstPage);
    await actAndWait(() => hook.result.current.controller.loadMoreReplies({ silent: true }));
    const { topicQueryKey } = hook.result.current.controller;
    await waitForReplies(hook, [...firstPage, ...tail]);
    expect(hook.result.current.controller.topicDetail?.replyCount).toBe(31);
    await actAndWait(() =>
      commitReplyDeletion(appQueryClient, deletionKeys(topicQueryKey), {
        target: deletedTarget,
        countAtSend: pagedOpening.replyCount
      })
    );
    await waitForReplies(hook, [...firstPage.slice(1), ...tail]);
    expect(hook.result.current.controller.topicDetail?.replyCount).toBe(31);
  });

  it.each(['failed', 'omitted', 'echoed', 'old rows', 'fresh'] as const)(
    'keeps the confirmed second-page deletion across a stale opening and %s page total (WRITE-02, TOPIC-01)',
    async (mode) => {
      const tail = allRows.slice(30);
      const target = { kind: 'comment-id' as const, commentId: tail[0].commentId };
      const page = {
        ...lastReplyPage(tail, 2),
        currentOffset: 30,
        previousPage: 1,
        previousOffset: 0,
        totalCount: pagedOpening.replyCount,
        completeness: 'complete' as const
      };
      const getReplies = jest
        .fn<TestGetReplies>()
        .mockResolvedValueOnce(page)
        .mockImplementation(async () => {
          if (mode === 'failed') throw new Error('offline');
          return {
            ...page,
            items: mode === 'old rows' ? tail : tail.slice(1),
            totalCount: mode === 'omitted' ? undefined : mode === 'fresh' ? 31 : 32
          };
        });
      const hook = await renderTopicController({
        topic: pagedTopic,
        readGateway: { getTopic: async () => pagedOpening, getReplies }
      });
      await waitForReplies(hook, firstPage);
      await actAndWait(() => hook.result.current.controller.loadMoreReplies({ silent: true }));
      await waitForReplies(hook, allRows);
      const { topicQueryKey } = hook.result.current.controller;
      await actAndWait(() =>
        commitReplyDeletion(appQueryClient, deletionKeys(topicQueryKey), {
          target,
          countAtSend: pagedOpening.replyCount
        })
      );
      const remaining = [...firstPage, tail[1]];
      await waitForReplies(hook, remaining);
      expect(hook.result.current.controller.topicDetail?.replyCount).toBe(31);
      const outcome = await act(async () =>
        hook.result.current.controller.refreshTopicReplies({
          kind: 'deleted',
          target,
          countAtSend: pagedOpening.replyCount,
          silent: true,
          position: { kind: 'cursor', page: 2, offset: 30 }
        })
      );
      expect(outcome).toBe(mode === 'failed' ? 'failed' : 'completed');
      await waitForReplies(hook, remaining);
      expect(appQueryClient.getQueryData<TopicDetail>(topicQueryKey)?.replyCount).toBe(31);
    }
  );

  const deletionReads = [
    {
      name: 'same count, different replies',
      page: completeReplies([{ ...survivor, likeCount: 10 }, third, arrival]),
      count: 3
    },
    { name: 'concurrent arrival', page: completeReplies([removed, survivor, third, arrival]), count: 3 },
    { name: 'another deletion', page: completeReplies([removed, survivor]), count: 1 },
    { name: 'already removed', page: completeReplies([survivor, third]), count: 2 },
    {
      name: 'paged arrival',
      page: { ...completeReplies([removed, survivor]), hasMore: true, nextPage: 2, totalCount: 4 },
      count: 3
    }
  ];
  it.each(deletionReads.flatMap((read) => [true, false].map((receiptFirst) => ({ ...read, receiptFirst }))))(
    'reconciles $name with receipt first $receiptFirst (WRITE-02, TOPIC-01)',
    async ({ page, count, receiptFirst }) => {
      const pending = Promise.withResolvers<RepliesResponse>();
      const getReplies = jest.fn<TestGetReplies>(() => pending.promise);
      const { hook, confirm } = await renderDeletion([removed, survivor, third], getReplies);
      const { pending: refresh } = await actStart(() => hook.result.current.controller.refreshTopicReplies());
      await waitForState(() => expect(getReplies).toHaveBeenCalledTimes(1));
      if (receiptFirst) await confirm();
      await actResolveAndWait(pending, () => refresh, page);
      if (!receiptFirst) await confirm();
      const expected = page.items.filter((row) => row.commentId !== removed.commentId);
      await waitForReplies(hook, expected);
      expect(hook.result.current.controller.topicDetail?.replyCount).toBe(count);
      expect(hook.result.current.controller.topicDetail?.replies).toContainEqual(
        expect.objectContaining({ commentId: survivor.commentId, likeCount: 7 })
      );
    }
  );

  it('uses the projected count when the first page overlaps a deletion (WRITE-02, TOPIC-01)', async () => {
    const topic = siteTopic('linuxdo');
    const detail = { ...firstDetail, ...topic, replies: [], replyCount: 2, replyHasMore: true };
    const pending = Promise.withResolvers<RepliesResponse>();
    const getReplies = jest.fn<TestGetReplies>(() => pending.promise);
    const hook = await renderTopicController({ topic, readGateway: { getTopic: async () => detail, getReplies } });
    await waitForState(() => expect(getReplies).toHaveBeenCalledTimes(1));
    const detailKey = hook.result.current.controller.topicQueryKey;
    await actAndWait(() =>
      commitReplyDeletion(appQueryClient, deletionKeys(detailKey), {
        target: deletedTarget,
        countAtSend: detail.replyCount
      })
    );
    await act(() => pending.resolve(completeReplies([removed, survivor, arrival])));
    await waitForReplies(hook, [survivor, arrival]);
    expect(hook.result.current.controller.topicDetail?.replyCount).toBe(2);
  });

  it.each(['old opening', 'both old', 'no cursor'] as const)(
    'keeps a confirmed deletion through readback with %s (WRITE-02, TOPIC-01)',
    async (mode) => {
      const replies = [removed, survivor];
      const getReplies = jest.fn<TestGetReplies>(async () => {
        return completeReplies(mode === 'old opening' ? [survivor] : replies);
      });
      const { hook, detailKey, confirm } = await renderDeletion(replies, getReplies);
      await confirm();
      await waitForReplies(hook, [survivor]);
      const outcome = await act(async () =>
        hook.result.current.controller.refreshTopicReplies({
          kind: 'deleted',
          target: deletedTarget,
          countAtSend: replies.length,
          silent: true,
          position: mode === 'no cursor' ? undefined : { kind: 'cursor', page: 1, offset: 0 }
        })
      );
      expect(getReplies).toHaveBeenCalled();
      expect(outcome).toBe('completed');
      expect(appQueryClient.getQueryData<TopicDetail>(detailKey)).toMatchObject({ replies: [survivor], replyCount: 1 });
      await waitForReplies(hook, [survivor]);
    }
  );

  it.each(['refresh', 'next page'] as const)(
    'keeps the confirmed deletion and total when an older %s publishes (WRITE-02, TOPIC-01)',
    async (read) => {
      const topic = siteTopic('linuxdo');
      const removed = replyAt(2, 101);
      const remaining = replyAt(3, 102);
      const replies = [removed, remaining];
      const extra = replyAt(4, 103);
      const paging = read === 'next page';
      const detail = {
        ...firstDetail,
        ...topic,
        replies,
        replyCount: paging ? 3 : 2,
        replyHasMore: paging,
        replyNextOffset: paging ? 2 : null
      };
      const pending = Promise.withResolvers<RepliesResponse>();
      const getReplies = jest.fn<TestGetReplies>(() => pending.promise);
      const hook = await renderTopicController({ topic, readGateway: { getTopic: async () => detail, getReplies } });
      await waitForReplies(hook, replies);
      const { pending: refresh } = await actStart(() =>
        paging
          ? hook.result.current.controller.loadMoreReplies({ silent: true })
          : hook.result.current.controller.refreshTopicReplies()
      );
      await waitForState(() => expect(getReplies).toHaveBeenCalledTimes(1));
      const detailKey = hook.result.current.controller.topicQueryKey;
      await actAndWait(() =>
        commitReplyDeletion(appQueryClient, deletionKeys(detailKey), {
          target: { kind: 'comment-id', commentId: removed.commentId },
          countAtSend: detail.replyCount
        })
      );
      await waitForReplies(hook, [remaining]);
      expect(hook.result.current.controller.topicDetail?.replyCount).toBe(detail.replyCount - 1);
      await actResolveAndWait(
        pending,
        () => refresh,
        paging ? { ...lastReplyPage([extra], 2), totalCount: 3 } : completeReplies(replies)
      );
      await waitForReplies(hook, paging ? [remaining, extra] : [remaining]);
      expect(hook.result.current.controller.topicDetail?.replyCount).toBe(detail.replyCount - 1);
    }
  );

  it('does not publish the total from a canceled reply read', async () => {
    const pending = Promise.withResolvers<RepliesResponse>();
    const getReplies = jest.fn<TestGetReplies>(() => pending.promise);
    const hook = await renderTopicController({ readGateway: { getTopic: async () => firstDetail, getReplies } });
    await waitForTopicDetail(hook, firstDetail);
    await act(async () => hook.result.current.session.commands.view.changeReplyOrder('newest'));
    await waitForState(() => expect(getReplies).toHaveBeenCalledTimes(1));
    const key = hook.result.current.controller.topicQueryKey;
    await act(async () => appQueryClient.cancelQueries({ queryKey: key }));
    await act(async () =>
      pending.resolve({ items: [], currentPage: 1, hasMore: false, nextPage: null, totalCount: 99 })
    );
    expect(appQueryClient.getQueryData<TopicDetail>(key)?.replyCount).toBe(1);
  });

  it('shows a pending Yaohuo identity in place without issuing a blocked Topic read', async () => {
    const topic = siteTopic('yaohuo');
    const getTopic = jest.fn<TestGetTopic>();
    const hook = await renderTopicController({
      getIdentityBarriers: () => ['yaohuo'],
      readGateway: { getTopic },
      topic
    });

    expect(hook.result.current.controller.topicError?.message).toBe('正在确认妖火登录状态');
    expect(hook.result.current.controller.topicBusy).toBe(false);
    expect(getTopic).not.toHaveBeenCalled();
  });

  it('retries an unknown strict Topic by reconciling identity without replaying transport', async () => {
    const topic = siteTopic('yaohuo');
    const onRetryIdentityStatus = jest.fn(async (_source: Source) => undefined);
    const getTopic = jest.fn<TestGetTopic>(async () => {
      throw yaohuoIdentityUnavailable();
    });
    const hook = await renderTopicController({
      getIdentityTrust: () => 'unknown',
      onRetryIdentityStatus,
      readGateway: { getTopic },
      topic
    });
    await waitFor(() =>
      expect(hook.result.current.controller.topicError).toMatchObject({
        reason: 'identity-unavailable',
        retryable: true
      })
    );
    expect(hook.result.current.controller.topicBusy).toBe(false);

    await actAndWait(() => expect(hook.result.current.controller.refreshWholeTopic()).resolves.toBe('stale'));

    expect(onRetryIdentityStatus).toHaveBeenCalledTimes(1);
    expect(onRetryIdentityStatus).toHaveBeenCalledWith('yaohuo');
    expect(getTopic).not.toHaveBeenCalled();
  });

  it('recovers the original Yaohuo Topic query after verification', async () => {
    const topic = siteTopic('yaohuo');
    const recovered = { ...firstDetail, ...topic, contentHtml: '<p>验证恢复后的正文</p>' };
    const requestReadVerification = jest.fn<RequestReadVerification>().mockResolvedValue(true);
    const getTopic = jest
      .fn<TestGetTopic>()
      .mockRejectedValueOnce(Object.assign(new Error('验证'), { reason: 'cloudflare' }))
      .mockResolvedValue(recovered);
    const hook = await renderTopicController({ topic, requestReadVerification, readGateway: { getTopic } });
    await waitFor(() => expect(requestReadVerification).toHaveBeenCalledTimes(1));
    const [site, , recovery] = requestReadVerification.mock.calls[0];
    expect(site).toBe('yaohuo');
    expect(hook.result.current.controller.verifyOpening).toBeUndefined();
    await act(async () => expect(await recovery.resume()).toBe('completed'));
    await waitForTopicDetail(hook, recovered);
    const original = { source: topic.source, id: topic.id, scope: 'authenticated:0' };
    expect(
      getTopic.mock.calls.map(([{ source, id }, options]) => ({ source, id, scope: options?.plan?.cacheScope }))
    ).toEqual([original, original]);
    expect(requestReadVerification).toHaveBeenCalledTimes(1);
  });

  it('offers Yaohuo login in place and reads only the currently open Topic once on confirmation', async () => {
    let topic = siteTopic('yaohuo');
    let identityBarriers: SessionSource[] = [];
    let identityTrust: SessionRuntimeSnapshot['identityTrust'] = 'none';
    let active = true;
    let sessionEpochs = initialForumSessionEpochs;
    const showYaohuoLogin = jest.fn<(message?: string) => void>();
    const getTopic = jest.fn<TestGetTopic>(async ({ source, id }) => {
      if (identityTrust !== 'confirmed') throw yaohuoIdentityError(identityBarriers.length > 0, identityTrust);
      return { ...firstDetail, source, id };
    });
    const hook = await renderTopicController({
      getActive: () => active,
      getTopicInput: () => topic,
      getIdentityBarriers: () => identityBarriers,
      getIdentityTrust: () => identityTrust,
      getSessionEpochs: () => sessionEpochs,
      readGateway: { getTopic },
      showYaohuoLogin
    });
    const read = () => hook.result.current.controller;
    await waitFor(() => expect(read().topicError?.kind).toBe('login-required'));
    expect(showYaohuoLogin).not.toHaveBeenCalled();
    expect(read().topicError?.message).toBe('登录妖火后查看');
    expect(getTopic).not.toHaveBeenCalled();
    await actAndWait(() => expect(read().refreshWholeTopic()).resolves.toBe('stale'));
    expect(showYaohuoLogin).not.toHaveBeenCalled();
    const login = read().loginYaohuo!;
    await act(async () => login());
    expect(showYaohuoLogin).toHaveBeenCalledTimes(1);

    for (const phase of ['open', 'unknown', 'anonymous', 'open', 'anonymous'] as const) {
      identityBarriers = phase === 'open' ? ['yaohuo'] : [];
      identityTrust = phase === 'unknown' ? 'unknown' : 'none';
      if (phase === 'anonymous') sessionEpochs = { ...sessionEpochs, yaohuo: sessionEpochs.yaohuo + 1 };
      await act(async () => hook.rerender(undefined));
      expect(read().topicError?.message).toBe(
        phase === 'open' ? '正在确认妖火登录状态' : phase === 'unknown' ? '暂时无法确认妖火登录状态' : '登录妖火后查看'
      );
      expect(read().topicDetail).toBeNull();
      expect(read().loginYaohuo !== undefined).toBe(phase === 'anonymous');
      expect(showYaohuoLogin).toHaveBeenCalledTimes(1);
      expect(getTopic).not.toHaveBeenCalled();
    }

    await act(async () => read().loginYaohuo!());
    identityTrust = 'confirmed';
    sessionEpochs = { ...sessionEpochs, yaohuo: sessionEpochs.yaohuo + 1 };
    await act(async () => hook.rerender(undefined));
    await waitFor(() => expect(read().topicDetail?.id).toBe(topic.id));
    expect(getTopic.mock.calls.map(([request]) => request.id)).toEqual([topic.id]);
    expect(read().loginYaohuo).toBeUndefined();
    identityTrust = 'none';
    sessionEpochs = { ...sessionEpochs, yaohuo: sessionEpochs.yaohuo + 1 };
    await act(async () => hook.rerender(undefined));
    expect(read().topicDetail).toBeNull();
    expect(read().topicReplies).toEqual([]);
    expect(read().topicError?.message).toBe('登录妖火后查看');

    active = false;
    await act(async () => hook.rerender(undefined));
    await act(async () => login());
    expect(showYaohuoLogin).toHaveBeenCalledTimes(2);
    topic = { ...topic, id: '2', url: 'https://www.yaohuo.me/bbs-2.html' };
    identityTrust = 'confirmed';
    sessionEpochs = { ...sessionEpochs, yaohuo: sessionEpochs.yaohuo + 1 };
    await act(async () => hook.rerender(undefined));
    expect(getTopic).toHaveBeenCalledTimes(1);
    active = true;
    await act(async () => hook.rerender(undefined));
    await waitFor(() => expect(read().topicDetail?.id).toBe('2'));
    expect(getTopic.mock.calls.map(([request]) => request.id)).toEqual(['1', '2']);
    expect(showYaohuoLogin).toHaveBeenCalledTimes(2);
  });

  it('[TOPIC-03] recovers the requested order if a cancelled jump interrupted the first descending page', async () => {
    const first = Promise.withResolvers<void>();
    const jump = Promise.withResolvers<void>();
    const last = { ...firstReply, floor: 32, commentId: 320 };
    let starts = 0;
    const getReplies = jest.fn<TestGetReplies>(async ({ position }) => {
      if (position.kind === 'target') {
        await jump.promise;
        return lastReplyPage([{ ...firstReply, floor: 11 }], 3);
      }
      if (++starts === 1) await first.promise;
      return tenReplyPage([last], { current: 1, next: 2, totalCount: 32 });
    });
    const hook = await renderTopicController({
      readGateway: { getTopic: async () => ({ ...firstDetail, replyCount: 32, replyHasMore: true }), getReplies }
    });
    await waitForReplies(hook, [firstReply]);
    await act(() => hook.result.current.session.commands.view.changeReplyOrder('newest'));
    await waitFor(() => expect(starts).toBe(1));
    await act(() => {
      void hook.result.current.controller.requestLocation({ kind: 'reply', target: { floor: 11 } });
    });
    await waitFor(() => expect(getReplies).toHaveBeenCalledTimes(2));
    await act(() => hook.result.current.session.commands.view.clearReplyFilters());
    await act(() => {
      first.resolve();
      jump.resolve();
    });
    await waitForReplies(hook, [last]);
    expect(getReplies.mock.calls.every(([request]) => request.order === 'newest')).toBe(true);
  });

  it.each(['drag', 'filter'])(
    '[TOPIC-03] restores the first reply window after cancelling a jump by %s',
    async (reason) => {
      const topic = siteTopic('yaohuo');
      const loading = Promise.withResolvers<void>();
      const getReplies = jest.fn<TestGetReplies>(async ({ position }) => {
        if (position.kind === 'target') {
          await loading.promise;
          return lastReplyPage([{ ...firstReply, floor: 41 }], 5);
        }
        return tenReplyPage([firstReply], { current: 1, next: 2, totalCount: 42 });
      });
      const hook = await renderTopicController({
        topic,
        location: { kind: 'reply', target: { floor: 41 } },
        readGateway: {
          getTopic: async () => ({ ...firstDetail, ...topic, replies: [], replyCount: 42, replyHasMore: true }),
          getReplies
        }
      });
      await waitFor(() => expect(getReplies).toHaveBeenCalledTimes(1));
      await act(() => {
        const { controller, session } = hook.result.current;
        if (reason === 'drag') controller.cancelReplyLocation();
        else {
          session.commands.view.changeReplyFilter('author');
          session.commands.view.clearReplyFilters();
        }
      });
      await act(() => loading.resolve());
      await waitFor(() =>
        expect(getReplies.mock.calls.map(([{ position }]) => position.kind)).toEqual(['target', 'start'])
      );
      await waitFor(() => expect(hook.result.current.controller.repliesLoading).toBe(false));
      expect(hook.result.current.controller.repliesError).toBeNull();
      await waitForReplies(hook, [firstReply]);
    }
  );

  it('hides cached Yaohuo replies and the opening immediately when a reply read confirms login expired', async () => {
    const topic = siteTopic('yaohuo');
    const showYaohuoLogin = jest.fn();
    const getReplies = jest.fn<TestGetReplies>(async () => {
      throw Object.assign(new Error('妖火登录已失效'), { kind: 'login-expired', source: 'yaohuo' });
    });
    const hook = await renderTopicController({
      topic,
      readGateway: { getTopic: async () => ({ ...firstDetail, ...topic }), getReplies },
      showYaohuoLogin
    });
    await waitForReplies(hook, [firstReply]);
    await actAndWait(() => hook.result.current.controller.refreshTopicReplies());
    await waitFor(() => expect(hook.result.current.controller.topicError?.kind).toBe('login-expired'));
    expect(hook.result.current.controller.topicDetail).toBeNull();
    expect(hook.result.current.controller.topicReplies).toEqual([]);
    expect(showYaohuoLogin).not.toHaveBeenCalled();
    await act(async () => hook.result.current.controller.loginYaohuo!());
    expect(showYaohuoLogin).toHaveBeenCalledTimes(1);
    expect(getReplies).toHaveBeenCalledTimes(1);
  });

  it('does not let an inactive Yaohuo Topic error reopen login over the current source', async () => {
    let active = true;
    let fail = false;
    const topic = siteTopic('yaohuo');
    const detail = { ...firstDetail, ...topic };
    const showYaohuoLogin = jest.fn<(message?: string) => void>();
    const getTopic = jest.fn<TestGetTopic>(async () => {
      if (fail) throw Object.assign(new Error('妖火登录已失效'), { kind: 'login-expired', source: 'yaohuo' });
      return detail;
    });
    const previous = await renderTopicController({
      getActive: () => active,
      readGateway: { getTopic },
      showYaohuoLogin,
      topic
    });
    await waitFor(() => expect(previous.result.current.controller.topicDetail).toEqual(detail));
    active = false;
    await act(async () => previous.rerender(undefined));
    const current = await renderTopicController({ readGateway: { getTopic: async () => firstDetail } });
    await waitFor(() => expect(current.result.current.controller.topicDetail).toEqual(firstDetail));
    fail = true;
    await actAndWait(() =>
      appQueryClient
        .fetchQuery({
          queryKey: previous.result.current.controller.topicQueryKey,
          queryFn: ({ signal }) => getTopic({ source: topic.source, id: topic.id, topic, signal }),
          staleTime: 0
        })
        .catch(() => undefined)
    );
    expect(appQueryClient.getQueryState(previous.result.current.controller.topicQueryKey)?.error).toEqual(
      expect.objectContaining({ kind: 'login-expired' })
    );
    expect(getTopic).toHaveBeenCalledTimes(2);
    await act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)));
    expect(current.result.current.controller.topicDetail?.source).toBe('nodeseek');
    expect(showYaohuoLogin).not.toHaveBeenCalled();
  });

  it('never reconciles identity for a disabled Topic', async () => {
    const topic = siteTopic('yaohuo');
    const onRetryIdentityStatus = jest.fn(async (_source: Source) => undefined);
    const getTopic = jest.fn<TestGetTopic>(async () => {
      throw Object.assign(new Error('内容源已停用'), { reason: 'source-disabled' });
    });
    const hook = await renderTopicController({
      getIdentityTrust: () => 'unknown',
      getSourceEnabled: () => false,
      onRetryIdentityStatus,
      readGateway: { getTopic },
      topic
    });
    await waitFor(() => expect(hook.result.current.controller.topicError).toMatchObject({ reason: 'source-disabled' }));
    expect(hook.result.current.controller.topicBusy).toBe(false);

    await actAndWait(() => expect(hook.result.current.controller.refreshWholeTopic()).resolves.toBe('stale'));

    expect(onRetryIdentityStatus).not.toHaveBeenCalled();
    expect(getTopic).toHaveBeenCalledTimes(1);
  });

  it.each(['v2ex', 'nodeseek', 'yaohuo'] as const)(
    'counts one local visit per %s entry while updating the history summary on refresh',
    async (source) => {
      const { topic, detail } = completeTopic(source);
      const latest = replyAt(2, 11);
      const commitReaderData = jest.fn<Parameters<typeof useTopicController>[0]['commitReaderData']>();
      const getTopic = jest.fn<TestGetTopic>(async () => detail);
      const getReplies = jest.fn<TestGetReplies>(async () => completeReplies([firstReply, latest]));
      const options = { readGateway: { getTopic, getReplies }, topic, commitReaderData };
      const recordedCommands = () => commitReaderData.mock.calls.map(([command]) => command);
      const hook = await renderTopicController(options);
      await waitFor(() => expect(recordedCommands().map(({ type }) => type)).toEqual(['visit']));
      await actAndWait(() => expect(hook.result.current.controller.refreshTopicReplies()).resolves.toBe('completed'));
      await waitForReplies(hook, [firstReply, latest]);
      expect(getTopic).toHaveBeenCalledTimes(1);
      expect(recordedCommands().map(({ type }) => type)).toEqual(['visit', 'topic-summary']);
      expect(recordedCommands()[1]).toMatchObject({ type: 'topic-summary', topic: { replyCount: 2 } });

      getTopic.mockResolvedValue({ ...detail, title: 'Updated title', replyCount: 2, replies: [firstReply, latest] });
      await actAndWait(() => expect(hook.result.current.controller.refreshWholeTopic()).resolves.toBe('completed'));
      await waitForState(() => expect(hook.result.current.controller.topicDetail?.title).toBe('Updated title'));
      expect(recordedCommands().map(({ type }) => type)).toEqual(['visit', 'topic-summary', 'topic-summary']);
      await hook.unmount();

      const reentered = await renderTopicController(options);
      await waitFor(() => expect(recordedCommands().filter(({ type }) => type === 'visit')).toHaveLength(2));
      await reentered.unmount();
    }
  );

  it('keeps the previous saved summary when a linux.do link returns only an access notice', async () => {
    const topic = parseForumTopicLink('https://linux.do/t/8123')!;
    const commitReaderData = jest.fn<Parameters<typeof useTopicController>[0]['commitReaderData']>();
    const getTopic = jest.fn<TestGetTopic>(() =>
      getLinuxDoTopic(topic.id, {
        fetcher: async () =>
          new Response(JSON.stringify({ errors: ['没有权限'] }), {
            status: 403,
            headers: { 'content-type': 'application/json' }
          })
      })
    );
    const hook = await renderTopicController({ topic, commitReaderData, readGateway: { getTopic } });
    await waitForState(() =>
      expect(hook.result.current.controller.topicDetail?.accessRequirement?.type).toBe('permission')
    );
    expect(commitReaderData).not.toHaveBeenCalled();
    await hook.unmount();
  });

  it('records a link-only linux.do visit once after the detail confirms an ordinary topic', async () => {
    const topic = parseForumTopicLink('https://linux.do/t/8123')!;
    const loaded = {
      ...firstDetail,
      source: topic.source,
      id: topic.id,
      title: 'Loaded title',
      isPrivateMessage: false
    };
    const response = Promise.withResolvers<TopicDetail>();
    const commitReaderData = jest.fn<Parameters<typeof useTopicController>[0]['commitReaderData']>();
    const hook = await renderTopicController({
      topic,
      commitReaderData,
      readGateway: { getTopic: jest.fn<TestGetTopic>(() => response.promise) }
    });
    expect(commitReaderData).not.toHaveBeenCalled();
    await act(async () => response.resolve(loaded));
    await waitFor(() =>
      expect(commitReaderData).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'visit',
          topic: expect.objectContaining({ title: loaded.title })
        })
      )
    );
    expect(commitReaderData.mock.calls.filter(([c]) => c.type === 'visit')).toHaveLength(1);
    await hook.unmount();
  });

  it('does not register a linux.do summary if its loaded detail omits the archetype', async () => {
    const topic = parseForumTopicLink('https://linux.do/t/8123')!;
    const loaded: TopicDetail = { ...firstDetail, source: topic.source, id: topic.id, title: 'Unclassified detail' };
    const commitReaderData = jest.fn<Parameters<typeof useTopicController>[0]['commitReaderData']>();
    const hook = await renderTopicController({
      topic,
      commitReaderData,
      readGateway: { getTopic: jest.fn<TestGetTopic>().mockResolvedValue(loaded) }
    });
    await waitForState(() => expect(hook.result.current.controller.topicDetail?.title).toBe(loaded.title));
    expect(commitReaderData).not.toHaveBeenCalled();
  });

  it('isolates cached detail when the credential scope changes', async () => {
    let scope = initialForumSessionEpochs;
    const replacement = Promise.withResolvers<TopicDetail>();
    const getTopic = jest
      .fn<TestGetTopic>()
      .mockResolvedValueOnce(firstDetail)
      .mockImplementationOnce(async () => replacement.promise);
    const hook = await renderTopicController({
      getSessionEpochs: () => scope,
      getAccountScope: () => JSON.stringify(['alice', scope.nodeseek]),
      readGateway: { getTopic }
    });

    await waitForTopicDetail(hook, firstDetail);
    await act(async () => {
      hook.result.current.session.commands.composer.changeSnapshot(nonEmptyRichSnapshot(1, '旧会话草稿'));
      hook.result.current.session.commands.view.changeReplyFilter('author');
    });
    expect(hook.result.current.session.state.replyContent).toBe('旧会话草稿');
    scope = { ...scope, nodeseek: 1 };
    await hook.rerender(undefined);

    await waitForState(() => expect(getTopic).toHaveBeenCalledTimes(2));
    expect(hook.result.current.controller.topicDetail).toBeNull();
    expect(hook.result.current.session.state).toMatchObject({
      selectedTopic: firstTopic,
      replyContent: '',
      filters: { replyFilter: 'author' }
    });
    await actResolveAndWait(replacement, () => replacement.promise, { ...firstDetail, title: 'New account' });
    await waitForState(() => expect(hook.result.current.controller.topicDetail?.title).toBe('New account'));
  });

  it('offers an exact Linux recovery and refetches only that detail query', async () => {
    const linuxTopic = siteTopic('linuxdo');
    const linuxDetail = { ...firstDetail, ...linuxTopic };
    let attempts = 0;
    const getTopic = jest.fn<TestGetTopic>(async () => {
      attempts += 1;
      if (attempts === 1) throw new LinuxDoCloudflareError();
      return linuxDetail;
    });
    const requestReadVerification = jest.fn<RequestReadVerification>().mockResolvedValue(true);
    const hook = await renderTopicController({ readGateway: { getTopic }, requestReadVerification, topic: linuxTopic });

    await waitFor(() => expect(requestReadVerification).toHaveBeenCalledTimes(1));
    const [site, , recovery] = requestReadVerification.mock.calls[0];
    expect(site).toBe('linuxdo');
    expect(recovery?.isCurrent?.()).toBe(true);
    expect(recovery?.queryKey).toEqual([
      'forum',
      'linuxdo',
      'topic',
      { readPlanScope: 'authenticated:0', sessionEpoch: 0, topicId: '1' }
    ]);
    await actAndWait(() => recovery?.resume());
    await waitForTopicDetail(hook, linuxDetail);
    expect(getTopic).toHaveBeenCalledTimes(2);
  });

  it.each(['leave', 'epoch', 'disabled'])('rejects a captured detail recovery after %s', async (change) => {
    const linuxTopic = siteTopic('linuxdo');
    let active = true;
    let enabled = true;
    let epochs = initialForumSessionEpochs;
    const getTopic = jest.fn<TestGetTopic>(async () => {
      throw new LinuxDoCloudflareError();
    });
    const requestReadVerification = jest.fn<RequestReadVerification>().mockResolvedValue(true);
    const hook = await renderTopicController({
      topic: linuxTopic,
      readGateway: { getTopic },
      requestReadVerification,
      getActive: () => active,
      getSourceEnabled: () => enabled,
      getSessionEpochs: () => epochs
    });
    await waitFor(() => expect(requestReadVerification).toHaveBeenCalled());
    const [site, , recovery] = requestReadVerification.mock.calls[0];
    expect(site).toBe('linuxdo');
    if (change === 'leave') active = false;
    if (change === 'disabled') enabled = false;
    if (change === 'epoch') epochs = { ...epochs, linuxdo: epochs.linuxdo + 1 };
    await act(async () => hook.rerender(undefined));
    const attempts = getTopic.mock.calls.length;
    await actAndWait(() => expect(recovery?.resume()).resolves.toBe('stale'));
    expect(getTopic).toHaveBeenCalledTimes(attempts);
  });
});
