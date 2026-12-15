import type { render } from './render';
import { useEffect, useMemo, useRef, useState } from 'react';
import { testPostInteractionReads } from './topicInteractionFixture';
import { Button, Text, View } from 'react-native';
import { useQueryClient } from '@tanstack/react-query';
import type { Reply, TopicDetail } from '@/domain/forum/models';
import type { SessionSite } from '@/domain/session/siteSessionState';
import {
  ensureWritableSessionTicket,
  validateWritableSessionTicket,
  type WritableSessionSnapshot
} from '@/domain/session/writableSessionGate';
import { initialForumSessionEpochs } from '@/platform/query/sessionEpochs';
import { forumQueryKeys } from '@/platform/query/serverState';
import { prepareRequestToSend, type Fetcher } from '@/platform/network/request';
import { useTopicSessionController } from '@/features/topic/useTopicSessionController';
import { useTopicActionsController } from '@/features/topic/actions/useTopicActionsController';
import { ReplyComposerSheet } from '@/features/topic/components/ReplyComposerSheet';
import { createTopicStyles } from '@/features/topic/styles';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { projectTestAccountSessions, testAccountUser, createSiteSessionStates } from '../helpers/accountSessions';
import { jsonResponse } from '../helpers/jsonResponse';
import { mockUploadReceipt, mockYaohuoUploadCapability } from '../helpers/uploadReceipt';

export type ComposerOutcome = 'success' | 'network-error' | 'rejected' | 'unconfirmed' | 'refresh-error';
export type ComposerEntry = 'reply' | 'floor' | 'edit' | 'message';
export const COMPOSER_DRAFT = 'Local mock reply; never sent.';

// HTTP/adapter boundary only. The callers, mutation, parser and composer remain production code.
export function createComposerTransport(
  outcome: ComposerOutcome = 'success',
  hold = false,
  delayMs = 0,
  allowUploads = false
) {
  const requests: { path: string; method: string; body: string }[] = [];
  const waiters = new Set<() => void>();
  let stopped = false;
  const transport = {
    outcome,
    hold,
    requests,
    confirmations: 0,
    refreshes: 0,
    uploads: 0,
    delayMs,
    onChange: () => {},
    setObserver(observer: () => void) {
      transport.onChange = observer;
    },
    setOutcome(next: ComposerOutcome) {
      transport.outcome = next;
    },
    confirm() {
      transport.confirmations++;
      transport.onChange();
    },
    release() {
      transport.hold = false;
      waiters.forEach((release) => release());
      waiters.clear();
    },
    dispose() {
      stopped = true;
      transport.release();
    },
    async respond(signal?: AbortSignal | null) {
      if (transport.delayMs) await new Promise((resolve) => setTimeout(resolve, transport.delayMs));
      if (transport.hold) {
        await new Promise<void>((resolve) => {
          const release = () => {
            signal?.removeEventListener('abort', release);
            waiters.delete(release);
            resolve();
          };
          waiters.add(release);
          if (signal?.aborted) release();
          else signal?.addEventListener('abort', release, { once: true });
        });
      }
      if (stopped || signal?.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
      if (transport.outcome === 'network-error') throw new Error('Mock network offline');
    },
    async refresh(..._args: Parameters<Parameters<typeof useTopicActionsController>[0]['refreshTopicReplies']>) {
      transport.refreshes++;
      if (transport.outcome === 'refresh-error') return false;
      return true;
    },
    fetcher: (async (input, init) => {
      const url = new URL(input);
      const method = init?.method || 'GET';
      if (allowUploads && method === 'OPTIONS' && url.href === 'https://aapi.helioho.st/upload.php') {
        prepareRequestToSend(init);
        return mockYaohuoUploadCapability(url.href);
      }
      if (
        allowUploads &&
        method === 'POST' &&
        ((url.origin === 'https://api.nodeimage.com' && url.pathname === '/api/upload') ||
          (url.origin === 'https://linux.do' && url.pathname === '/uploads.json') ||
          url.href === 'https://aapi.helioho.st/upload.php')
      ) {
        prepareRequestToSend(init);
        await transport.respond(init?.signal);
        transport.uploads++;
        transport.onChange();
        return mockUploadReceipt(
          jsonResponse(
            url.href === 'https://aapi.helioho.st/upload.php'
              ? { code: 200, data: { url: 'https://example.invalid/composer-proof.png' } }
              : { url: 'https://example.invalid/composer-proof.png' }
          ),
          url.href
        );
      }
      if (url.origin === 'https://linux.do' && url.pathname === '/session/csrf' && method === 'GET')
        return new Response(JSON.stringify({ csrf: 'synthetic-csrf' }));
      if (url.origin === 'https://linux.do' && method === 'GET') {
        const topic = url.pathname.match(/^\/t\/(\d+)(?:\/(2))?\.json$/);
        if (topic) {
          prepareRequestToSend(init);
          const id = Number(topic[1]);
          return jsonResponse({
            id,
            archetype: 'regular',
            details: { can_create_post: true },
            ...(topic[2] && { post_stream: { posts: [{ id: 101, topic_id: id, post_number: 2, can_edit: true }] } })
          });
        }
      }
      if (url.origin === 'https://www.yaohuo.me' && url.pathname === '/bbs-42.html' && method === 'GET')
        return new Response(
          '<form action="/bbs/book_re.aspx" method="post"><input type="hidden" name="id" value="42"><input type="hidden" name="classid" value="177"><input type="hidden" name="__CSRFToken" value="synthetic-csrf"><label><input name="sendmsg" type="checkbox" value="1">通知楼主</label><textarea name="content"></textarea></form><a href="/bbs/book_re_addfile.aspx?action=class&amp;siteid=1000&amp;id=42">文件回复</a>'
        );
      if (url.origin === 'https://www.yaohuo.me' && url.pathname === '/bbs/book_re_addfile.aspx' && method === 'GET')
        return new Response(`
          <form id="uploadForm" method="post" action="/bbs/book_re_addfile.aspx" enctype="multipart/form-data">
            <input type="hidden" name="action" value="gomod">
            <input type="hidden" name="id" value="42">
            <input type="hidden" name="classid" value="177">
            <input type="hidden" name="siteid" value="1000">
            <input type="hidden" name="request_id" value="synthetic-request">
            <input type="hidden" name="__CSRFToken" value="synthetic-csrf">
            <input type="hidden" name="num" value="1">
            <textarea name="book_content" required></textarea>
            <input type="file" id="multiFileSelect" accept=".txt,.jpg" multiple>
          </form>
        `);
      if (url.origin === 'https://www.yaohuo.me' && url.pathname === '/bbs/book_re.aspx' && method === 'GET') {
        if (url.searchParams.get('tofloor') === '2')
          return new Response(
            '<a class="replyicon" href="/bbs/book_re.aspx?classid=177&amp;id=42&amp;reply=2&amp;touserid=123">回</a>'
          );
        if (url.searchParams.get('reply') === '2' && url.searchParams.get('touserid') === '123')
          return new Response(`
            <form action="/bbs/book_re.aspx" method="post">
              <input type="hidden" name="id" value="42">
              <input type="hidden" name="classid" value="177">
              <input type="hidden" name="reply" value="2">
              <input type="hidden" name="touserid" value="123">
              <input type="hidden" name="__CSRFToken" value="synthetic-csrf">
              <select name="sendmsg2"><option value="1" selected>通知对方</option><option value="0">不予通知</option></select>
              <label><input name="sendmsg" type="checkbox" value="1">通知楼主</label>
              <textarea name="content"></textarea>
            </form>
          `);
      }
      const allowed =
        (url.origin === 'https://www.nodeseek.com' &&
          ['/api/content/new-comment', '/api/content/edit-comment'].includes(url.pathname) &&
          method === 'POST') ||
        (url.origin === 'https://linux.do' &&
          ((url.pathname === '/posts.json' && method === 'POST') ||
            (url.pathname === '/posts/101.json' && method === 'PUT'))) ||
        (url.origin === 'https://www.yaohuo.me' &&
          ['/bbs/book_re.aspx', '/bbs/book_re_addfile.aspx'].includes(url.pathname) &&
          method === 'POST');
      if (!allowed) throw new Error(`Unmatched mock request: ${method} ${url.origin}${url.pathname}`);
      requests.push({ path: url.pathname, method, body: String(init?.body || '') });
      transport.onChange();
      await transport.respond(init?.signal);
      if (transport.outcome === 'rejected')
        return new Response(JSON.stringify({ success: false, errors: ['Mock rejected'], message: 'Mock rejected' }), {
          status: 403
        });
      if (transport.outcome === 'unconfirmed')
        return new Response(url.hostname.includes('yaohuo') ? '<div class="tip">正在处理</div>' : 'invalid response');
      transport.confirm();
      return new Response(
        url.hostname.includes('yaohuo')
          ? '<div class="tip">评论成功</div>'
          : JSON.stringify({ success: true, id: 101, topic_id: 42, post_number: 2 })
      );
    }) satisfies Fetcher
  };
  return transport;
}

export type ComposerTransport = ReturnType<typeof createComposerTransport>;
export type ComposerObservation = { visible: boolean; content: string; busy: boolean; intent: string; notice: string };

export function composerAccount(source: SessionSite, epoch = 0) {
  const user = testAccountUser(source);
  const states = createSiteSessionStates();
  states[source] = { ...states[source], status: 'logged-in', currentUser: user };
  const sessions = projectTestAccountSessions(states);
  const snapshot: WritableSessionSnapshot = {
    source,
    authenticated: true,
    authSurfaceOpen: false,
    identityKey: `${source}:${user.id}`,
    identityTrust: sessions[source].identityTrust,
    sessionEpoch: epoch,
    sourceEnabled: true
  };
  return { sessions, snapshot };
}

export function TopicSubmissionFixture({
  source = 'nodeseek',
  entry = 'reply',
  transport,
  observe,
  topicId = '42',
  epoch = 0,
  active = true,
  routeActive = active,
  reopenAfterSuccess = false,
  releaseOnEditedSnapshot = false
}: {
  source?: SessionSite;
  entry?: Exclude<ComposerEntry, 'message'>;
  transport: ComposerTransport;
  observe?: (state: ComposerObservation) => void;
  topicId?: string;
  epoch?: number;
  active?: boolean;
  routeActive?: boolean;
  reopenAfterSuccess?: boolean;
  releaseOnEditedSnapshot?: boolean;
}) {
  const { styles, theme } = useReaderThemeStyles(createTopicStyles);
  const queryClient = useQueryClient();
  const [notice, setNotice] = useState('');
  const [touches, setTouches] = useState(0);
  const account = useMemo(() => composerAccount(source, epoch), [source, epoch]);
  const sessionEpochs = useMemo(() => ({ ...initialForumSessionEpochs, [source]: epoch }), [source, epoch]);
  const topic = useMemo<TopicDetail>(
    () => ({
      source,
      id: topicId,
      title: 'Local composer proof',
      author: 'fixture',
      url: 'https://example.invalid/topic',
      createdAt: '2026-09-18T00:00:00Z',
      replyCount: 1,
      canCreatePost: true,
      categoryId: '177',
      contentHtml: '<p>Local topic</p>',
      replies: []
    }),
    [source, topicId]
  );
  const reply = useMemo<Reply>(
    () => ({
      author: 'fixture-user',
      authorId: '123',
      floor: 2,
      commentId: 101,
      canEdit: true,
      contentHtml: '<p>Original reply</p>',
      contentMarkdown: COMPOSER_DRAFT,
      createdAt: '2026-09-18T00:01:00Z'
    }),
    []
  );
  const topicSession = useTopicSessionController({ topic, notify: setNotice });
  const { state, commands } = topicSession;
  const actions = useTopicActionsController({
    active,
    sessionEpochs,
    linuxDoUserAgent: () => 'composer-proof',
    openLogin: (_site, message) => setNotice(message || ''),
    showLinuxDoVerification: (message) => setNotice(message || ''),
    ensureNodeImageApiKey: async () => 'synthetic-api-key',
    ensureWritableSession: () =>
      ensureWritableSessionTicket(
        () => account.snapshot,
        async () => ({ status: 'same' })
      ),
    isWritableSessionTicketCurrent: (ticket) => validateWritableSessionTicket(ticket, account.snapshot),
    fetcher: transport.fetcher,
    getNodeSeekUserAgent: () => 'composer-proof',
    notify: setNotice,
    onSessionExpired: () => {},
    requestAccountRecheck: () => {},
    readGateway: {
      ...testPostInteractionReads(),
      getReadPlan: (source, operation) => ({
        source,
        operation,
        state: 'ready',
        lane: 'authenticated',
        authenticated: true,
        transport: 'managed-session',
        cacheScope: 'composer-proof'
      })
    },
    refreshTopicReplies: transport.refresh,
    refreshWholeTopic: async () => {
      throw new Error('Unexpected policy refresh in composer fixture');
    },
    siteSessionViewModels: account.sessions,
    topicDetail: topic,
    topicReplies: [reply],
    topicSession
  });
  const visible = state.replyComposerIntent.kind !== 'closed';
  const reopened = useRef(false);
  useEffect(() => {
    if (reopenAfterSuccess && transport.confirmations === 1 && !visible && !reopened.current) {
      reopened.current = true;
      commands.composer.toggle(true);
    }
  }, [commands.composer, reopenAfterSuccess, transport, visible]);
  useEffect(() => {
    observe?.({
      visible,
      content: state.replyContent,
      busy: actions.actionBusy,
      intent: state.replyComposerIntent.kind,
      notice
    });
  }, [observe, visible, state.replyContent, state.replyComposerIntent.kind, actions.actionBusy, notice]);
  function open() {
    setNotice('');
    if (entry === 'edit') {
      const detailKey = forumQueryKeys.topic({
        source,
        topicId,
        scope: sessionEpochs,
        readPlanScope: 'composer-proof'
      });
      queryClient.setQueryData(forumQueryKeys.replies(detailKey, 'oldest', 'composer-proof'), {
        pages: [{ items: [reply], hasMore: false, nextPage: null }],
        pageParams: [null]
      });
      commands.composer.editReply({
        commentId: 101,
        floor: 2,
        contentMarkdown: COMPOSER_DRAFT,
        topicId,
        ticket: account.snapshot
      });
    } else if (entry === 'floor') commands.composer.replyToFloor(reply);
    else commands.composer.toggle(true);
  }
  return (
    <View style={{ flex: 1 }}>
      <View style={{ paddingTop: 70, paddingHorizontal: 12, gap: 8 }}>
        <Button title="打开测试回复" onPress={open} />
        <Button title="打开空白回复" onPress={() => commands.composer.toggle(true)} />
        <Button title="填入测试草稿" onPress={() => commands.composer.changeContent(COMPOSER_DRAFT)} />
        <Button title="底层按钮" onPress={() => setTouches((value) => value + 1)} />
        <Text testID="composer-proof-touch">{`touches=${touches}`}</Text>
        <Text testID="composer-proof-state">
          {JSON.stringify({ visible, content: state.replyContent, busy: actions.actionBusy })}
        </Text>
        <Text testID="composer-proof-notice">{notice}</Text>
      </View>
      <ReplyComposerSheet
        actionBusy={actions.actionBusy}
        mediaBusy={actions.replyFilePickerPending || actions.replyImageUploading}
        discourseEmojiUrls={{
          smile: 'https://linux.do/images/emoji/twitter/smile.png',
          heart: 'https://linux.do/images/emoji/twitter/heart.png'
        }}
        intent={state.replyComposerIntent}
        replyContent={state.replyContent}
        replyFace={state.replyFace}
        replyFiles={state.replyFiles}
        replyNotifyAuthor={state.replyNotifyAuthor}
        source={source}
        topicId={topicId}
        styles={styles}
        theme={theme}
        visible={visible}
        routeActive={routeActive}
        pendingNodeSeekPolls={state.replyPendingNodeSeekPolls}
        onReplyComposerOpenChange={commands.composer.toggle}
        onReplyContentChange={commands.composer.changeContent}
        onReplyFaceChange={commands.composer.changeFace}
        onRemoveReplyFile={commands.composer.removeFile}
        onPickReplyFiles={source === 'yaohuo' ? actions.pickReplyFiles : undefined}
        onReplyNotifyAuthorChange={commands.composer.changeNotifyAuthor}
        onReplySnapshot={(snapshot) => {
          commands.composer.changeSnapshot(snapshot);
          if (
            releaseOnEditedSnapshot &&
            transport.hold &&
            transport.requests.length === 1 &&
            snapshot.markdown !== (JSON.parse(transport.requests[0]!.body) as { content: string }).content
          )
            transport.release();
        }}
        onSubmitReply={actions.submitReply}
        onUploadReplyImage={actions.uploadReplyImageMarkup}
        onUploadReplyVideo={source === 'yaohuo' ? actions.uploadReplyVideoMarkup : undefined}
      />
    </View>
  );
}

export function composerProofState(view: Awaited<ReturnType<typeof render>>) {
  return JSON.parse(view.getByTestId('composer-proof-state').props.children);
}
