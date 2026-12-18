import { afterAll, afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { focusManager } from '@tanstack/react-query';
import { useLayoutEffect, useState } from 'react';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import type { DatabaseSync } from 'node:sqlite';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { createTopicEditTransport } from '../../helpers/topicEditingTransport';
import { YaohuoEditPasswordRequired } from '@/domain/forum/yaohuoTopicManagement';
import { createTopicProofTransport } from '../../helpers/topicCreationTransport';
import {
  draftFromTopicEdit,
  type TopicComposerIntent,
  type TopicCreationSource,
  type TopicDraft,
  type TopicEditContext,
  type TopicSubmissionAttempt
} from '@/domain/forum/topicComposer';
import { prepareRequestToSend, type Fetcher } from '@/platform/network/request';
import * as topicDraftStore from '@/platform/persistence/topicDrafts';
import { loadTopicDraft, readTopicSubmissionAttempt, saveTopicDraft } from '@/platform/persistence/topicDrafts';
import { useTopicComposerController } from '@/features/topic-composer/useTopicComposerController';
import type { TopicComposerRouteRuntimeValue } from '@/features/topic-composer/TopicComposerRouteRuntime';
import { TopicComposerScreen } from '@/features/topic-composer/TopicComposerScreen';
import { act, fireEvent, render as renderWithStyle, waitFor } from '../render';
import { actStart, actAndWait, actResolveAndWait } from '../../helpers/actAndWait';
import { QueryTestWrapper } from '../QueryTestWrapper';
import {
  challengeResponse,
  clearTopicDraftTables,
  createComposerRuntime,
  createTestAttachment,
  expectReadRecovery,
  loadTopicEditContextForSource,
  mockAlertPress,
  seedSettledSubmissionAttempt,
  setAppFocused
} from './composerTestHelpers';
import { webViewMessage } from '../../helpers/nativeEvents';

function render(element: Parameters<typeof renderWithStyle>[0]) {
  return renderWithStyle(element, { wrapper: QueryTestWrapper });
}

jest.mock('react-native-reanimated', () => {
  const actual = jest.requireActual<typeof import('react-native-reanimated')>('react-native-reanimated');
  return {
    __esModule: true,
    ...actual,
    default: {
      ...actual.default,
      View: require('react-native').View,
      createAnimatedComponent: (component: unknown) => component
    },
    useSharedValue: (value: unknown) =>
      (require('react') as typeof import('react')).useRef({
        value,
        set(next: unknown) {
          this.value = next;
        }
      }).current,
    useAnimatedStyle: (factory: () => unknown) => factory(),
    runOnUI: (callback: (...args: unknown[]) => unknown) => callback,
    runOnJS:
      <T extends unknown[]>(callback: (...args: T) => unknown) =>
      (...args: T) =>
        callback(...args),
    useAnimatedReaction: () => {}
  };
});

const mockDatabases = new Map<string, DatabaseSync>();
const mockExistingFiles = new Set<string>();
let mockDraftWriteCount = 0;
let mockDraftWriteGate: Promise<void> | undefined;
let mockSqlReadFailure = '';

jest.mock('expo-file-system', () => {
  class Directory {
    uri: string;
    constructor(...parts: (string | { uri: string })[]) {
      this.uri = parts.map((part) => (typeof part === 'string' ? part : part.uri)).join('/');
    }
    create() {}
  }
  class File extends Directory {
    get exists() {
      return !this.uri.includes('/topic-draft-attachments/') || mockExistingFiles.has(this.uri);
    }
    delete() {}
  }
  return { Directory, File, Paths: { document: 'file:///private', cache: 'file:///cache' } };
});

jest.mock('expo-sqlite', () => ({
  openDatabaseAsync: (name: string) =>
    require('../../helpers/fileBackedSqlite')
      .createMemorySqliteMock({
        sharedByName: mockDatabases,
        getHooks: () => ({
          beforeStatement: async (sql: string, operation: string) => {
            if (operation === 'run' && /INSERT INTO topic_drafts|UPDATE topic_drafts/i.test(sql)) {
              mockDraftWriteCount += 1;
              if (mockDraftWriteGate) await mockDraftWriteGate;
            }
            if (operation === 'get' && mockSqlReadFailure && sql.includes(mockSqlReadFailure)) {
              mockSqlReadFailure = '';
              throw new Error('storage read unavailable');
            }
          },
          onClose: () => undefined
        })
      })
      .openDatabaseAsync(name)
}));

let sequence = 0;
const nextAccountId = (base = 70000) => String(base + ++sequence);

type Controller = ReturnType<typeof useTopicComposerController>;

function ComposerTestHost({
  runtime,
  intent,
  active = true,
  onPosted = jest.fn(),
  onAccepted = jest.fn(),
  onEdited = jest.fn(),
  onController
}: {
  runtime: TopicComposerRouteRuntimeValue;
  intent: TopicComposerIntent;
  active?: boolean;
  onPosted?: () => void;
  onAccepted?: () => void;
  onEdited?: (source: TopicCreationSource, topicId: string) => void;
  onController: (controller: Controller) => void;
}) {
  const controller = useTopicComposerController({ runtime, intent, active, onPosted, onAccepted, onEdited });
  useLayoutEffect(() => {
    onController(controller);
  });
  const [onBack] = useState(() => jest.fn());
  const [onManageSources] = useState(() => jest.fn());
  return (
    <SafeAreaProvider
      initialMetrics={{
        frame: { x: 0, y: 0, width: 400, height: 800 },
        insets: { top: 24, left: 0, right: 0, bottom: 24 }
      }}
    >
      <TopicComposerScreen
        active={active && runtime.appActive}
        editorEnabled
        controller={controller}
        sessions={runtime.sessions}
        enabledSources={runtime.enabledSources}
        onBack={onBack}
        onOpenAccount={runtime.openAccount}
        onCheckAccount={runtime.checkAccount}
        onOpenOriginal={jest.fn()}
        onOpenMyTopics={jest.fn()}
        onManageSources={onManageSources}
      />
    </SafeAreaProvider>
  );
}

async function mountPage(
  intent: TopicComposerIntent,
  runtime: TopicComposerRouteRuntimeValue,
  onEdited?: (source: TopicCreationSource, topicId: string) => void
) {
  let controller!: Controller;
  const renderElement = (nextRuntime: TopicComposerRouteRuntimeValue, active = true) => (
    <ComposerTestHost
      runtime={nextRuntime}
      intent={{ ...intent }}
      active={active}
      onEdited={onEdited}
      onController={(value) => {
        controller = value;
      }}
    />
  );
  const view = await render(renderElement(runtime));
  return {
    view,
    get controller() {
      return controller;
    },
    rerender: (nextRuntime = runtime, active = true) => view.rerender(renderElement(nextRuntime, active)),
    attachBridge: async (options?: { deferReady?: boolean }) =>
      attachWebViewBridge(await view.findByTestId('structured-composer-webview'), options),
    unmount: () => view.unmount()
  };
}

function initialDocumentFromWebView(webView: ReturnType<Awaited<ReturnType<typeof render>>['getByTestId']>) {
  const html = String(webView.props.source?.html || '');
  const raw = html.match(/id="composer-initial-document">([\s\S]*?)<\/script>/)?.[1];
  return raw ? JSON.parse(raw) : null;
}

type BridgeMessage = {
  type: string;
  payload?: {
    documentEpoch?: number;
    markdown?: string;
    mode?: 'rich' | 'source';
    readOnly?: boolean;
    requestId?: string;
  };
};

async function attachWebViewBridge(
  webView: ReturnType<Awaited<ReturnType<typeof render>>['getByTestId']>,
  { deferReady = false } = {}
) {
  const initial = initialDocumentFromWebView(webView) as BridgeMessage | null;
  const state = {
    documentEpoch: initial?.payload?.documentEpoch ?? 0,
    markdown: initial?.payload?.markdown ?? '',
    mode: (initial?.payload?.mode ?? 'source') as 'rich' | 'source',
    readOnly: Boolean(initial?.payload?.readOnly),
    revision: 0,
    messages: [] as BridgeMessage[]
  };
  const reply = (type: string, payload: unknown) => {
    void Promise.resolve().then(() => {
      webView.props.onMessage?.(webViewMessage({ type, payload }));
    });
  };
  const emitReady = (documentEpoch = state.documentEpoch) =>
    fireEvent(webView, 'message', webViewMessage({ type: 'READY', payload: { documentEpoch, revision: 0 } }));
  webView.props.postMessageMock.mockImplementation((raw: string) => {
    const parsed = JSON.parse(raw) as BridgeMessage;
    state.messages.push(parsed);
    if (parsed.type === 'INIT') {
      state.documentEpoch = parsed.payload?.documentEpoch ?? state.documentEpoch;
      state.markdown = parsed.payload?.markdown ?? '';
      state.mode = parsed.payload?.mode ?? state.mode;
      state.readOnly = Boolean(parsed.payload?.readOnly);
      state.revision = 0;
      if (!deferReady) reply('READY', { documentEpoch: state.documentEpoch, revision: 0 });
    } else if (parsed.type === 'SET_READ_ONLY') {
      state.readOnly = Boolean(parsed.payload?.readOnly);
    } else if (parsed.type === 'REQUEST_SNAPSHOT' && parsed.payload?.requestId) {
      reply('SNAPSHOT', {
        documentEpoch: state.documentEpoch,
        requestId: parsed.payload.requestId,
        snapshot: {
          revision: state.revision,
          markdown: state.markdown,
          mode: state.mode,
          isEmpty: !state.markdown.trim(),
          validationIssues: [],
          pendingNodeSeekPolls: []
        }
      });
    }
  });
  await fireEvent(webView, 'loadEnd');
  if (!deferReady) await emitReady();
  return {
    get state() {
      return state;
    },
    clearMessages() {
      state.messages.length = 0;
    },
    emitReady,
    emitUserEdit(markdown: string) {
      state.markdown = markdown;
      state.revision += 1;
      return fireEvent(
        webView,
        'message',
        webViewMessage({
          type: 'SNAPSHOT',
          payload: {
            documentEpoch: state.documentEpoch,
            snapshot: {
              revision: state.revision,
              markdown,
              mode: state.mode,
              isEmpty: !markdown.trim(),
              validationIssues: [],
              pendingNodeSeekPolls: []
            }
          }
        })
      );
    }
  };
}

const hasInitMarkdown = (bridge: Awaited<ReturnType<typeof attachWebViewBridge>>, markdown: string) =>
  bridge.state.messages.some((message) => message.type === 'INIT' && message.payload?.markdown === markdown);

function draftAttachment(draft: TopicDraft, id = 'att-file-1') {
  const file = createTestAttachment(draft, id, {
    ext: 'png',
    size: 512,
    status: 'uploaded',
    markup: `![${id}](https://img.invalid/${id}.png)`
  });
  mockExistingFiles.add(file.uri);
  return file;
}

function writeAttemptRow(attempt: TopicSubmissionAttempt) {
  mockDatabases
    .get('topic-drafts.db')!
    .prepare(
      'INSERT INTO topic_submission_attempts VALUES (?, ?, ?, ?) ON CONFLICT(source, identity_key, target) DO UPDATE SET payload=excluded.payload'
    )
    .run(attempt.source, attempt.identityKey, attempt.target ?? 'create', JSON.stringify(attempt));
}

function unknownEditAttempt(id: string, identityKey: string, draftId: string): TopicSubmissionAttempt {
  return {
    id,
    source: 'nodeseek',
    identityKey,
    target: 'edit:123',
    draftId,
    revision: 1,
    startedAt: Date.now(),
    status: 'unknown',
    result: { status: 'unknown', message: '提交结果未知，请先到原站核对，勿重复提交' }
  };
}

function createEditSession(source: TopicCreationSource = 'nodeseek') {
  const accountId = nextAccountId();
  const transport = createTopicEditTransport(source, accountId);
  const identity = `${source}:${accountId}`;
  const runtime = createComposerRuntime({ accountId, fetcher: transport.fetcher });
  return { accountId, transport, identity, runtime };
}

function flushAfterAutosave(controller: Controller) {
  return act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 450));
    await controller.flush();
  });
}

async function seedOlderUntouchedEditDraft({
  source = 'nodeseek',
  accountId,
  topicId = '123',
  title = '旧标题',
  body = '旧草稿正文'
}: {
  source?: TopicCreationSource;
  accountId: string;
  topicId?: string;
  title?: string;
  body?: string;
}) {
  const transport = createTopicEditTransport(source, accountId);
  transport.state.title = title;
  transport.state.body = body;
  const identity = `${source}:${accountId}`;
  const editContext = await loadTopicEditContextForSource({
    source,
    identityKey: identity,
    topicId,
    userAgent: 'fixture',
    fetcher: transport.fetcher
  });
  const olderDraft = draftFromTopicEdit(editContext);
  expect(olderDraft.revision).toBe(0);
  expect(await saveTopicDraft(olderDraft)).toBe(true);
  return { transport, identity, olderDraft, editContext };
}

async function seedEditedLocalDraft(
  source: TopicCreationSource,
  transport: ReturnType<typeof createTopicEditTransport>,
  identity: string,
  overrides: { title?: string; body?: string },
  attachmentId?: string
) {
  const ctx = await loadTopicEditContextForSource({
    source,
    identityKey: identity,
    topicId: '123',
    userAgent: 'fixture',
    fetcher: transport.fetcher
  });
  const base = draftFromTopicEdit(ctx);
  const file = attachmentId ? draftAttachment(base, attachmentId) : undefined;
  const draft: TopicDraft = {
    ...base,
    revision: 1,
    ...(file ? { attachments: [file] } : {}),
    ...overrides,
    updatedAt: Date.now()
  };
  expect(await saveTopicDraft(draft)).toBe(true);
  return { draft, file };
}

async function openChallengedEditPage(source: TopicCreationSource, accountId = nextAccountId(60000)) {
  const transport = createTopicEditTransport(source, accountId);
  const fetcher = jest.fn<Fetcher>(transport.fetcher).mockResolvedValueOnce(challengeResponse());
  const runtime = createComposerRuntime({ accountId, fetcher });
  const page = await mountPage({ kind: 'edit', source, topicId: '123' }, runtime);
  return { accountId, transport, fetcher, runtime, page };
}

async function openOfflineEdit({
  source = 'nodeseek',
  title = '旧标题',
  body = '旧草稿正文',
  remoteTitle,
  remoteBody = '原站更新后的正文',
  offlineError = '网络连接失败',
  beforeMount,
  fetcher: wrapFetcher,
  getTopicEditContext,
  waitForError = true
}: {
  source?: TopicCreationSource;
  title?: string;
  body?: string;
  remoteTitle?: string;
  remoteBody?: string;
  offlineError?: string;
  beforeMount?: (seeded: Awaited<ReturnType<typeof seedOlderUntouchedEditDraft>>) => Promise<void> | void;
  fetcher?: (base: Fetcher, isOffline: () => boolean) => Fetcher;
  getTopicEditContext?: (
    options: Parameters<TopicComposerRouteRuntimeValue['getTopicEditContext']>[0],
    fetcher: Fetcher,
    isOffline: () => boolean
  ) => ReturnType<TopicComposerRouteRuntimeValue['getTopicEditContext']>;
  waitForError?: boolean;
} = {}) {
  const accountId = nextAccountId();
  const seeded = await seedOlderUntouchedEditDraft({ source, accountId, title, body });
  if (beforeMount) await beforeMount(seeded);
  if (remoteTitle !== undefined) seeded.transport.state.title = remoteTitle;
  seeded.transport.state.body = remoteBody;
  let offline = true;
  const baseFetcher: Fetcher = async (url, init) => {
    if (offline) throw new Error(offlineError);
    return seeded.transport.fetcher(url, init);
  };
  const fetcher = wrapFetcher ? wrapFetcher(baseFetcher, () => offline) : baseFetcher;
  const runtime = createComposerRuntime({
    accountId,
    fetcher,
    ...(getTopicEditContext
      ? { getTopicEditContext: (options) => getTopicEditContext(options, fetcher, () => offline) }
      : {})
  });
  const page = await mountPage({ kind: 'edit', source, topicId: '123' }, runtime);
  if (waitForError) {
    await waitFor(() => expect(page.controller.loading).toBe(false));
    await waitFor(() => expect(page.controller.contextError).toContain(offlineError));
  }
  return {
    ...seeded,
    accountId,
    runtime,
    page,
    setOffline: (value: boolean) => {
      offline = value;
    }
  };
}

async function renderPendingEditRetry(updatedTitle?: string) {
  const retryStarted = Promise.withResolvers<void>();
  const releaseRetry = Promise.withResolvers<void>();
  let holdRetry = false;
  const { page, transport, identity, olderDraft, setOffline } = await openOfflineEdit({
    title: '旧草稿标题',
    remoteTitle: updatedTitle,
    getTopicEditContext: async (options, fetcher, isOffline) => {
      if (isOffline()) throw new Error('网络连接失败');
      if (holdRetry) {
        holdRetry = false;
        retryStarted.resolve();
        await releaseRetry.promise;
      }
      return loadTopicEditContextForSource({ ...options, fetcher });
    }
  });
  const dispose = async () => {
    releaseRetry.resolve();
    await page.unmount();
  };
  try {
    const bridge = await page.attachBridge();
    bridge.clearMessages();
    setOffline(false);
    holdRetry = true;
    await act(() => {
      page.controller.reloadContext();
    });
    await retryStarted.promise;
    return {
      view: page.view,
      transport,
      identity,
      olderDraft,
      bridge,
      releaseRetry,
      dispose,
      get controller() {
        return page.controller;
      }
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}

async function withPendingEditRetry(
  run: (retry: Awaited<ReturnType<typeof renderPendingEditRetry>>) => Promise<void>,
  updatedTitle?: string
) {
  const retry = await renderPendingEditRetry(updatedTitle);
  try {
    await run(retry);
  } finally {
    await retry.dispose();
  }
}

beforeEach(async () => {
  await AsyncStorage.clear();
  mockDraftWriteCount = 0;
  mockSqlReadFailure = '';
  mockExistingFiles.clear();
  mockDatabases.forEach((db) => clearTopicDraftTables(db));
});

afterEach(() => {
  mockDraftWriteGate = undefined;
  focusManager.setFocused(undefined);
  jest.restoreAllMocks();
});

afterAll(() => {
  mockDatabases.forEach((db) => db.close());
});

describe('H12 offline untouched edit recovery & refocus receipt settlement', () => {
  it.each(['leave', 'switch', 'discard', 'retry'] as const)(
    'offers confirmed draft recovery for %s when the topic WebView never becomes ready',
    async (action) => {
      const accountId = nextAccountId();
      const transport = createTopicProofTransport('success');
      const runtime = createComposerRuntime({ accountId, fetcher: transport.fetcher });
      const page = await mountPage({ kind: 'create', initialSource: 'nodeseek' }, runtime);
      mockAlertPress((buttons) => buttons.at(-1));
      await page.view.findByTestId('structured-composer-webview');
      const original = page.controller.draft!.id;
      await act(() => page.controller.change((draft) => ({ ...draft, title: '已经确认的标题' })));
      if (action !== 'discard') jest.useFakeTimers();
      try {
        if (action === 'leave') {
          let left = false;
          await act(async () => {
            const leaving = page.controller.leave();
            await jest.advanceTimersByTimeAsync(1500);
            left = await leaving;
          });
          expect(left).toBe(true);
        } else if (action === 'switch') {
          await act(async () => {
            const switching = page.controller.switchSource('linuxdo');
            await jest.advanceTimersByTimeAsync(1500);
            await switching;
          });
          expect(page.controller.source).toBe('linuxdo');
        } else if (action === 'discard') {
          await actAndWait(() => page.controller.discard());
          expect(page.controller.draft?.id).not.toBe(original);
        } else {
          await act(async () => {
            const retrying = page.controller.retryDraft();
            await jest.advanceTimersByTimeAsync(1500);
            await retrying;
          });
          await actAndWait(() => jest.advanceTimersByTimeAsync(2000));
        }
      } finally {
        if (action !== 'discard') jest.useRealTimers();
      }
      if (action === 'retry') {
        await waitFor(() => expect(page.controller.saveStatus).toBe('已恢复本机草稿'));
      }
      if (action !== 'discard')
        expect((await loadTopicDraft('nodeseek', `nodeseek:${accountId}`))?.title).toBe('已经确认的标题');
    }
  );

  it.each(['leave', 'switch'] as const)('locks the Yaohuo UBB draft while %s waits for storage', async (action) => {
    const accountId = nextAccountId();
    const transport = createTopicEditTransport('yaohuo', accountId);
    const runtime = createComposerRuntime({ accountId, fetcher: transport.fetcher });
    const page = await mountPage({ kind: 'create', initialSource: 'yaohuo' }, runtime);
    const storage = Promise.withResolvers<void>();
    let pending: Promise<unknown> | undefined;
    try {
      const bridge = await page.attachBridge();
      await bridge.emitUserEdit('保留这段');
      mockDraftWriteGate = storage.promise;
      await act(() => {
        pending = action === 'leave' ? page.controller.leave() : page.controller.switchSource('nodeseek');
      });
      await waitFor(() => expect(bridge.state.readOnly).toBe(true));
      expect(page.controller.draft?.body).toBe('保留这段');
    } finally {
      mockDraftWriteGate = undefined;
      await actResolveAndWait(storage, () => pending);
      await page.unmount();
    }
    expect((await loadTopicDraft('yaohuo', `yaohuo:${accountId}`))?.body).toBe('保留这段');
  });

  it('uses only the authorized foreground read to recover NodeSeek editing while verification is still open', async () => {
    const { transport, fetcher, runtime, page } = await openChallengedEditPage('nodeseek', '42');
    await fireEvent.press(await page.view.findByRole('button', { name: '完成验证后继续' }));
    expect(jest.mocked(runtime.openAccount).mock.calls[0]![0]).toBe('nodeseek');
    const recovery = expectReadRecovery(runtime.openAccount);
    // The NodeSeek verification document stays mounted until the foreground read finishes.
    const write = jest
      .fn<TopicComposerRouteRuntimeValue['ensureWritableSession']>()
      .mockRejectedValue(new Error('登录页面尚未完成，请关闭后重试'));
    runtime.ensureWritableSession = write;
    await act(async () => expect(await recovery.resume()).toBe('completed'));
    await waitFor(() => expect(page.controller.editContext?.source).toBe('nodeseek'));
    expect(page.controller.draft?.body).toBe(transport.state.body);
    expect(write).not.toHaveBeenCalled();
    expect(fetcher.mock.calls.every(([, init]) => !init?.method || init.method === 'GET')).toBe(true);
  });

  it('keeps a modified Yaohuo draft while requesting a fresh native password check (WRITE-07)', async () => {
    const { runtime, transport, identity } = createEditSession('yaohuo');
    const { draft } = await seedEditedLocalDraft('yaohuo', transport, identity, { body: '在手机上保留这个修改' });
    const read = runtime.getTopicEditContext;
    runtime.getTopicEditContext = jest
      .fn<typeof read>()
      .mockRejectedValueOnce(
        new YaohuoEditPasswordRequired({ mode: 'edit', categoryId: '213', topicId: '123', page: '1' })
      )
      .mockImplementation(read);
    const page = await mountPage({ kind: 'edit', source: 'yaohuo', topicId: '123' }, runtime);
    await waitFor(() => expect(page.controller.editPasswordPage?.topicId).toBe('123'));
    expect(page.controller.draft?.body).toBe(draft.body);
    await act(() => page.controller.dismissEditPassword?.());
    expect(page.controller.editPasswordPage).toBeUndefined();
    expect(page.controller.draft?.body).toBe(draft.body);
    await act(() => page.controller.reloadContext());
    await waitFor(() => expect(page.controller.editContext).not.toBeNull());
    expect(page.controller.draft?.body).toBe(draft.body);
    expect(transport.writes()).toHaveLength(0);
  });

  it('checks an uncertain Yaohuo edit inside the current editor without another save (WRITE-07)', async () => {
    const { runtime, transport, identity } = createEditSession('yaohuo');
    const { draft } = await seedEditedLocalDraft('yaohuo', transport, identity, { body: '保留我的编辑内容' });
    writeAttemptRow({ ...unknownEditAttempt('yh-unknown-edit', identity, draft.id), source: 'yaohuo' });
    const page = await mountPage({ kind: 'edit', source: 'yaohuo', topicId: '123' }, runtime);
    await waitFor(() => expect(page.controller.editContext).not.toBeNull());
    await page.attachBridge();
    expect(page.view.queryByRole('button', { name: '到原站核对' })).toBeNull();
    const read = jest.spyOn(runtime, 'getTopicEditContext');
    await fireEvent.press(page.view.getByRole('button', { name: '核对最新内容' }));
    await waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    expect(page.controller.draft?.body).toBe(draft.body);
    expect(transport.writes()).toHaveLength(0);
  });

  it('returns to the native Yaohuo editor using the verified form without another access request (WRITE-07)', async () => {
    const accountId = nextAccountId(60000);
    const transport = createTopicEditTransport('yaohuo', accountId);
    const fetcher = jest.fn<Fetcher>(async (url, init) => {
      if (url.endsWith('/bbs-123.html'))
        return new Response(`<div class="subtitle"><a href="/bbs/userinfo.aspx?touserid=${accountId}">本人</a></div>
          <a href="/bbs/Book_View_admin.aspx?siteid=1000&classid=213&id=123&lpage=1">管理</a>`);
      if (url.includes('/bbs/book_view_mod.aspx'))
        return new Response(
          '<title>请输入密码</title><form method="post" action="/bbs/book_view_mod.aspx?action=go&id=123&siteid=1000&classid=213&lpage=1"><input name="needpassword" type="password"><button type="submit">确认</button></form>'
        );
      return transport.fetcher(url, init);
    });
    const runtime = createComposerRuntime({ accountId, fetcher });
    const page = await mountPage({ kind: 'edit', source: 'yaohuo', topicId: '123' }, runtime);
    await waitFor(() =>
      expect(page.controller.editPasswordPage).toMatchObject({ mode: 'edit', topicId: '123', categoryId: '213' })
    );
    expect(page.controller.draft).toBeNull();
    const verified = await loadTopicEditContextForSource({
      source: 'yaohuo',
      identityKey: 'yaohuo:' + accountId,
      topicId: '123',
      fetcher: transport.fetcher,
      userAgent: 'test'
    });
    const requests = fetcher.mock.calls.length;
    await act(async () => page.controller.resumeEditRead(verified));
    await waitFor(() => expect(page.controller.editContext?.source).toBe('yaohuo'));
    expect(page.controller.editPasswordPage).toBeUndefined();
    expect(page.controller.draft?.body).toBe(transport.state.body);
    expect(fetcher.mock.calls.length).toBe(requests);
    expect(fetcher.mock.calls.every(([, init]) => (init?.method || 'GET') === 'GET')).toBe(true);
  });

  it.each(['nodeseek', 'linuxdo', 'yaohuo'] as const)(
    'retries an interrupted %s edit verification before the canceled read settles',
    async (source) => {
      const { transport, runtime, page } = await openChallengedEditPage(source);
      const stalled = Promise.withResolvers<void>();
      const checking = new AbortController();
      try {
        await fireEvent.press(await page.view.findByRole('button', { name: '完成验证后继续' }));
        const recovery = expectReadRecovery(runtime.openAccount);
        const read = jest.spyOn(runtime, 'getTopicEditContext').mockImplementationOnce(async () => {
          await stalled.promise;
          throw new Error('late network error');
        });
        const { pending: interrupted } = await actStart(() => recovery.resume(checking.signal));
        expect(read).toHaveBeenCalledTimes(1);
        const firstSignal = read.mock.calls[0]![0].signal;
        await act(async () => {
          checking.abort();
          expect(firstSignal?.aborted).toBe(true);
          expect(recovery.isCurrent?.()).toBe(true);
          const retry = recovery.resume(new AbortController().signal);
          stalled.resolve();
          expect(await interrupted).toBe('stale');
          expect(await recovery.resume()).toBe('stale');
          expect(await retry).toBe('completed');
        });
        await waitFor(() => expect(page.controller.editContext?.source).toBe(source));
        expect(page.controller.draft?.body).toBe(transport.state.body);
        expect(read).toHaveBeenCalledTimes(2);
        expect(runtime.openAccount).toHaveBeenCalledTimes(1);
        expect(transport.writes()).toHaveLength(0);
      } finally {
        stalled.resolve();
      }
    }
  );

  it('recovers the first Yaohuo edit read after verification without submitting or changing accounts', async () => {
    const { transport, fetcher, runtime, page } = await openChallengedEditPage('yaohuo', '42');
    await waitFor(() => expect(page.controller.loading).toBe(false));
    expect(page.controller.recoverInitialEditRead).toBeDefined();
    await fireEvent.press(page.view.getByRole('button', { name: '完成验证后继续' }));
    expect(jest.mocked(runtime.openAccount).mock.calls[0]![0]).toBe('yaohuo');
    const recovery = expectReadRecovery(runtime.openAccount);
    await act(async () => expect(await recovery.resume()).toBe('completed'));
    await waitFor(() => expect(page.controller.editContext?.source).toBe('yaohuo'));
    expect(page.controller.draft?.body).toBe(transport.state.body);
    expect(fetcher.mock.calls.every(([, init]) => !init?.method || init.method === 'GET')).toBe(true);
  });

  it('offers verification for the new editor account while preserving the previous account draft', async () => {
    const originalId = nextAccountId(60000);
    const nextId = nextAccountId(60000);
    const original = createTopicEditTransport('linuxdo', originalId);
    const next = createTopicEditTransport('linuxdo', nextId);
    let switched = false;
    let challenged = true;
    const editReadOwners: string[] = [];
    const fetcher = jest.fn<Fetcher>(async (input, init) => {
      if (String(input).endsWith('/t/123.json')) {
        editReadOwners.push(switched ? nextId : originalId);
        if (switched && challenged) return challengeResponse();
      }
      return (switched ? next : original).fetcher(input, init);
    });
    const firstRuntime = createComposerRuntime({ accountId: originalId, fetcher });
    const nextRuntime = createComposerRuntime({
      accountId: nextId,
      fetcher,
      sessionEpochs: { ...firstRuntime.sessionEpochs, linuxdo: firstRuntime.sessionEpochs.linuxdo + 1 }
    });
    const page = await mountPage({ kind: 'edit', source: 'linuxdo', topicId: '123' }, firstRuntime);
    await waitFor(() => expect(page.controller.editContext?.source).toBe('linuxdo'));
    await page.attachBridge();
    const keptTitle = '保存上一个账号修改过的标题';
    await act(() => page.controller.change((draft) => ({ ...draft, title: keptTitle })));
    switched = true;
    await page.rerender(nextRuntime);
    await waitFor(() => expect(page.controller.loading).toBe(false));
    expect(await loadTopicDraft('linuxdo', 'linuxdo:' + originalId, 'edit:123')).toMatchObject({ title: keptTitle });
    expect(editReadOwners.filter((owner) => owner === nextId)).toHaveLength(1);
    await fireEvent.press(await page.view.findByRole('button', { name: '完成验证后继续' }));
    expect(nextRuntime.openAccount).toHaveBeenCalledTimes(1);
    const recovery = expectReadRecovery(nextRuntime.openAccount);
    challenged = false;
    await act(async () => {
      const resumed = recovery.resume();
      expect(await recovery.resume()).toBe('stale');
      expect(await resumed).toBe('completed');
    });
    await waitFor(() => expect(page.controller.draft?.identityKey).toBe('linuxdo:' + nextId));
    expect(page.view.queryByTestId('draft-owner-overlay')).toBeNull();
    expect(editReadOwners.filter((owner) => owner === nextId)).toHaveLength(2);
    expect(original.writes()).toHaveLength(0);
    expect(next.writes()).toHaveLength(0);
  });

  it('unlocks only after the replacement WebView document is ready even if the old document starts late', async () => {
    const { page, transport, identity, olderDraft, setOffline } = await openOfflineEdit({
      remoteTitle: '原站更新标题'
    });
    const bridge = await page.attachBridge({ deferReady: true });
    const oldEpoch = bridge.state.documentEpoch;
    mockDraftWriteCount = 0;
    setOffline(false);
    await fireEvent.press(page.view.getByRole('button', { name: '重试加载规则' }));
    await waitFor(() => expect(page.controller.replacementDocument?.draft.body).toBe('原站更新后的正文'));

    await bridge.emitReady(oldEpoch);
    await waitFor(() => expect(bridge.state.markdown).toBe('原站更新后的正文'));
    await bridge.emitReady(oldEpoch);
    expect(bridge.state.documentEpoch).toBeGreaterThan(oldEpoch);
    expect(bridge.state.messages).not.toContainEqual({ type: 'SET_READ_ONLY', payload: { readOnly: false } });
    expect(bridge.state.readOnly).toBe(true);
    expect(page.view.getByLabelText('帖子标题').props.editable).toBe(false);
    expect(page.controller.draft?.body).toBe('旧草稿正文');
    expect(page.controller.saveStatus).toBe('已恢复本机草稿');

    await bridge.emitReady();
    await waitFor(() => expect(page.controller.saveStatus).toBe('已载入原站最新内容'));
    expect(bridge.state.readOnly).toBe(false);
    expect(page.view.getByLabelText('帖子标题').props.editable).toBe(true);
    expect(await loadTopicDraft('nodeseek', identity, 'edit:123')).toMatchObject({ id: olderDraft.id, revision: 0 });
    expect(mockDraftWriteCount).toBe(0);
    expect(transport.writes()).toHaveLength(0);
  });

  it('loads remote body and new document epoch into the mounted WebView editor before lifting readOnly, with 0 extra SQLite writes', async () => {
    const { page, transport, identity, olderDraft, setOffline } = await openOfflineEdit({
      title: '旧草稿标题',
      remoteTitle: '原站更新标题'
    });

    expect(page.controller.draft).toMatchObject({
      id: olderDraft.id,
      revision: 0,
      title: '旧草稿标题',
      body: '旧草稿正文'
    });
    expect(page.controller.saveStatus).toBe('已恢复本机草稿');
    expect(page.view.getByLabelText('帖子标题').props.editable).toBe(false);
    expect(page.view.getByRole('button', { name: '保存修改' })).toBeDisabled();

    const webView = page.view.getByTestId('structured-composer-webview');
    expect(initialDocumentFromWebView(webView)).toMatchObject({
      type: 'INIT',
      payload: expect.objectContaining({
        documentEpoch: 0,
        markdown: '旧草稿正文',
        readOnly: true
      })
    });
    const bridge = await attachWebViewBridge(webView);
    bridge.clearMessages();
    mockDraftWriteCount = 0;

    setOffline(false);
    await fireEvent.press(page.view.getByRole('button', { name: '重试加载规则' }));

    await waitFor(() => expect(page.controller.editContext?.original.body).toBe('原站更新后的正文'));
    await waitFor(() => expect(page.controller.saveStatus).toBe('已载入原站最新内容'));

    // Mounted WebView instance is reused (no remount) and receives INIT with new remote body & incremented documentEpoch BEFORE readOnly lifts.
    expect(page.view.getByTestId('structured-composer-webview')).toBe(webView);
    const initIndex = bridge.state.messages.findIndex(
      (message) =>
        message.type === 'INIT' &&
        message.payload?.documentEpoch === 1 &&
        message.payload?.markdown === '原站更新后的正文'
    );
    const unlockIndex = bridge.state.messages.findIndex(
      (message) => message.type === 'SET_READ_ONLY' && message.payload?.readOnly === false
    );
    expect(initIndex).toBeGreaterThanOrEqual(0);
    expect(unlockIndex).toBeGreaterThan(initIndex);
    expect(bridge.state).toMatchObject({
      documentEpoch: 1,
      markdown: '原站更新后的正文',
      readOnly: false
    });

    expect(page.controller.draft).toMatchObject({
      id: olderDraft.id,
      revision: 0,
      title: '原站更新标题',
      body: '原站更新后的正文',
      attachments: [],
      edit: { original: { title: '原站更新标题', body: '原站更新后的正文' } }
    });
    expect(page.view.getByLabelText('帖子标题').props.value).toBe('原站更新标题');
    expect(page.view.getByLabelText('帖子标题').props.editable).toBe(true);

    // Remote-initialized content must NOT trigger any SQLite write through autosave or flush.
    await flushAfterAutosave(page.controller);
    expect(mockDraftWriteCount).toBe(0);
    expect(page.controller.saveStatus).toBe('已载入原站最新内容');
    expect(await loadTopicDraft('nodeseek', identity, 'edit:123')).toMatchObject({
      id: olderDraft.id,
      revision: 0,
      body: '旧草稿正文'
    });
    expect(transport.writes()).toHaveLength(0);
  });

  it('recovers an untouched offline draft after a different draft no longer has an unresolved receipt', async () => {
    let pending!: TopicSubmissionAttempt;
    let stored!: TopicDraft;
    const { page, transport, identity, setOffline } = await openOfflineEdit({
      remoteBody: '另一页回执结束后的原站正文',
      beforeMount: async ({ identity: id, olderDraft, editContext }) => {
        pending = await seedSettledSubmissionAttempt(
          {
            id: 'other-offline-edit',
            source: 'nodeseek',
            identityKey: id,
            target: 'edit:123',
            draftId: olderDraft.id,
            revision: olderDraft.revision
          },
          { status: 'unknown', message: '等待原站确认' }
        );
        expect(await topicDraftStore.discardTopicDraft('nodeseek', id, olderDraft.id, 0, 'edit:123')).toBe(true);
        stored = draftFromTopicEdit(editContext);
        expect(await saveTopicDraft(stored)).toBe(true);
      }
    });
    expect(page.controller.draft).toMatchObject({ id: stored.id, revision: 0, body: '旧草稿正文' });
    expect(page.controller.attempt).toMatchObject({ id: pending.id, status: 'unknown' });
    expect(page.view.getByRole('button', { name: '保存修改' })).toBeDisabled();
    const bridge = await page.attachBridge();
    await page.rerender(undefined, false);
    expect(await topicDraftStore.settleTopicSubmissionAttempt(pending, { status: 'saved', message: '已确认' })).toBe(
      true
    );
    mockDraftWriteCount = 0;
    setOffline(false);
    await page.rerender();

    await waitFor(() => expect(page.controller.editContext?.original.body).toBe('另一页回执结束后的原站正文'));
    expect(page.controller.attempt).toBeNull();
    expect(bridge.state.markdown).toBe('另一页回执结束后的原站正文');
    expect(page.controller.draft).toMatchObject({ id: stored.id, revision: 0, body: '另一页回执结束后的原站正文' });
    expect(page.controller.saveStatus).toBe('已载入原站最新内容');
    expect(await loadTopicDraft('nodeseek', identity, 'edit:123')).toMatchObject({
      id: stored.id,
      revision: 0,
      body: '旧草稿正文'
    });
    expect(mockDraftWriteCount).toBe(0);
    expect(transport.writes()).toHaveLength(0);
  });

  it('restores the newer SQLite draft when another page saves during the initial online read', async () => {
    const accountId = nextAccountId();
    const { transport, identity, olderDraft } = await seedOlderUntouchedEditDraft({ accountId });
    transport.state.body = '原站的新正文';
    const readerStarted = Promise.withResolvers<void>();
    const releaseReader = Promise.withResolvers<void>();
    const runtime = createComposerRuntime({
      accountId,
      fetcher: transport.fetcher,
      getTopicEditContext: async (options) => {
        const editing = await loadTopicEditContextForSource({ ...options, fetcher: transport.fetcher });
        readerStarted.resolve();
        await releaseReader.promise;
        return editing;
      }
    });
    const page = await mountPage({ kind: 'edit', source: 'nodeseek', topicId: '123' }, runtime);
    try {
      await readerStarted.promise;
      const newerDraft: TopicDraft = {
        ...olderDraft,
        revision: 1,
        body: '另一页先保存的正文',
        updatedAt: Date.now()
      };
      expect(await saveTopicDraft(newerDraft, olderDraft.revision)).toBe(true);
      mockDraftWriteCount = 0;
      await act(() => releaseReader.resolve());

      await waitFor(() => expect(page.controller.loading).toBe(false));
      expect(page.controller.draft).toMatchObject({ id: newerDraft.id, revision: 1, body: '另一页先保存的正文' });
      const bridge = await page.attachBridge();
      expect(bridge.state.markdown).toBe('另一页先保存的正文');
      expect(page.controller.saveStatus).toBe('已恢复本机草稿');
      expect(await loadTopicDraft('nodeseek', identity, 'edit:123')).toMatchObject({
        revision: 1,
        body: '另一页先保存的正文'
      });
      expect(mockDraftWriteCount).toBe(0);
      expect(transport.writes()).toHaveLength(0);
    } finally {
      releaseReader.resolve();
    }
  });

  it('retains user input and routes through conflict flow when user edits while offline retry is in flight', async () =>
    withPendingEditRetry(async (retry) => {
      const { transport, identity, olderDraft, bridge, releaseRetry, view } = retry;
      await act(() => {
        retry.controller.change((draft) => ({ ...draft, title: '重试期间输入的标题', body: '重试期间输入的正文' }));
      });
      await act(async () => releaseRetry.resolve());

      await waitFor(() => expect(retry.controller.editContext?.original.body).toBe('原站更新后的正文'));
      expect(retry.controller.draft).toMatchObject({
        id: olderDraft.id,
        title: '重试期间输入的标题',
        body: '重试期间输入的正文'
      });
      expect(retry.controller.saveStatus).not.toBe('已载入原站最新内容');
      expect(retry.controller.error).toContain('原站内容已更新');
      expect(view.getByRole('button', { name: '核对原站最新内容' })).toBeTruthy();
      expect(bridge.state.markdown).toBe('重试期间输入的正文');
      expect(hasInitMarkdown(bridge, '原站更新后的正文')).toBe(false);

      await actAndWait(() => retry.controller.submit());
      expect(retry.controller.attempt?.status).toBe('conflict');
      expect(transport.writes()).toHaveLength(0);
      expect(await loadTopicDraft('nodeseek', identity, 'edit:123')).toMatchObject({
        title: '重试期间输入的标题',
        body: '重试期间输入的正文'
      });
    }, '原站更新标题'));

  it('retains WebView editor snapshot input delivered while offline retry is in flight', async () =>
    withPendingEditRetry(async (retry) => {
      const { transport, identity, olderDraft, bridge, releaseRetry } = retry;
      await bridge.emitUserEdit('WebView 重试期间输入的正文');
      await act(async () => releaseRetry.resolve());

      await waitFor(() => expect(retry.controller.editContext?.original.body).toBe('原站更新后的正文'));
      expect(retry.controller.draft).toMatchObject({ id: olderDraft.id, body: 'WebView 重试期间输入的正文' });
      expect(bridge.state.markdown).toBe('WebView 重试期间输入的正文');
      expect(retry.controller.saveStatus).not.toBe('已载入原站最新内容');
      expect(retry.controller.error).toContain('原站内容已更新');
      expect(hasInitMarkdown(bridge, '原站更新后的正文')).toBe(false);
      await actAndWait(() => retry.controller.flush());
      expect(await loadTopicDraft('nodeseek', identity, 'edit:123')).toMatchObject({
        body: 'WebView 重试期间输入的正文'
      });
      expect(transport.writes()).toHaveLength(0);
    }));

  it('loads remote body into the Yaohuo UBB editor after offline retry with 0 extra SQLite writes', async () => {
    const { page, transport, identity, olderDraft, setOffline } = await openOfflineEdit({
      source: 'yaohuo',
      title: '妖火旧标题',
      body: '妖火旧草稿正文',
      remoteTitle: '妖火原站新标题',
      remoteBody: '妖火原站新正文'
    });
    const bridge = await page.attachBridge();
    expect(bridge.state.markdown).toBe('妖火旧草稿正文');
    expect(bridge.state.readOnly).toBe(true);
    expect(page.controller.saveStatus).toBe('已恢复本机草稿');

    mockDraftWriteCount = 0;
    setOffline(false);
    await fireEvent.press(page.view.getByRole('button', { name: '重试加载规则' }));

    await waitFor(() => expect(page.controller.saveStatus).toBe('已载入原站最新内容'));
    expect(page.controller.draft).toMatchObject({
      id: olderDraft.id,
      revision: 0,
      title: '妖火原站新标题',
      body: '妖火原站新正文'
    });
    expect(bridge.state.markdown).toBe('妖火原站新正文');
    expect(bridge.state.readOnly).toBe(false);
    await flushAfterAutosave(page.controller);
    expect(mockDraftWriteCount).toBe(0);
    expect(await loadTopicDraft('yaohuo', identity, 'edit:123')).toMatchObject({
      id: olderDraft.id,
      revision: 0,
      body: '妖火旧草稿正文'
    });
    expect(transport.writes()).toHaveLength(0);
  });

  it.each(['blur', 'local input'] as const)('cancels a hydrated replacement on %s before READY', async (change) => {
    const { page, transport, olderDraft, setOffline } = await openOfflineEdit({
      source: 'yaohuo',
      offlineError: '离线'
    });
    const bridge = await page.attachBridge({ deferReady: true });
    await bridge.emitReady();
    setOffline(false);
    await act(() => page.controller.retryDraft());
    await waitFor(() => expect(page.controller.replacementDocument?.draft.body).toBe('原站更新后的正文'));

    if (change === 'blur') {
      setOffline(true);
      await page.rerender(undefined, false);
      await page.rerender();
      expect(page.controller.draft?.body).toBe(olderDraft.body);
    } else {
      await bridge.emitUserEdit('本机刚编辑的正文');
      expect(page.controller.draft?.body).toBe('本机刚编辑的正文');
    }
    expect(page.controller.replacementDocument).toBeUndefined();
    expect(transport.writes()).toHaveLength(0);
  });

  it('retries an untouched original when a hydration read finishes while its edit screen is blurred', async () => {
    let waitOnRead = true;
    const reading = Promise.withResolvers<void>();
    const resumeRead = Promise.withResolvers<void>();
    const { page, transport, olderDraft, setOffline } = await openOfflineEdit({
      source: 'yaohuo',
      body: '本机未改的原文',
      remoteBody: '已更新的原文',
      offlineError: 'offline',
      waitForError: false,
      fetcher: (base, isOffline) => async (url, init) => {
        if (!isOffline() && waitOnRead) {
          waitOnRead = false;
          reading.resolve();
          await resumeRead.promise;
        }
        return base(url, init);
      }
    });
    try {
      await waitFor(() => expect(page.controller.draft?.id).toBe(olderDraft.id));
      await page.attachBridge();
      setOffline(false);
      await act(() => void page.controller.retryDraft());
      await reading.promise;
      await page.rerender(undefined, false);
      await act(async () => resumeRead.resolve());
      await waitFor(() => expect(page.controller.loading).toBe(false));
      await page.rerender();
      await waitFor(() => expect(page.controller.draft?.body).toBe('已更新的原文'));
      expect(transport.writes()).toHaveLength(0);
    } finally {
      resumeRead.resolve();
    }
  });

  it('retains attachment changes and routes through conflict flow when attachments change during offline retry', async () =>
    withPendingEditRetry(async (retry) => {
      const { transport, identity, olderDraft, bridge, releaseRetry } = retry;
      const added = draftAttachment(olderDraft, 'mid-retry-img');
      await act(() => {
        retry.controller.change((draft) => ({ ...draft, attachments: [added] }));
      });
      await act(async () => releaseRetry.resolve());

      await waitFor(() => expect(retry.controller.editContext?.original.body).toBe('原站更新后的正文'));
      expect(retry.controller.draft?.body).toBe('旧草稿正文');
      expect(retry.controller.draft?.attachments).toEqual([added]);
      expect(retry.controller.saveStatus).not.toBe('已载入原站最新内容');
      expect(retry.controller.error).toContain('原站内容已更新');
      expect(bridge.state.markdown).toBe('旧草稿正文');
      expect(hasInitMarkdown(bridge, '原站更新后的正文')).toBe(false);
      await actAndWait(() => retry.controller.flush());
      expect(await loadTopicDraft('nodeseek', identity, 'edit:123')).toMatchObject({
        body: '旧草稿正文',
        attachments: [added]
      });
      expect(transport.writes()).toHaveLength(0);
    }));

  it('preserves local content and routes through SQLite conflict flow when another page saves to SQLite during retry', async () =>
    withPendingEditRetry(async (retry) => {
      const { transport, identity, olderDraft, bridge, releaseRetry } = retry;
      // Another page saves revision 1 to SQLite while retry is in flight.
      const peerDraft: TopicDraft = {
        ...olderDraft,
        revision: 1,
        title: '另一页更新的标题',
        body: '另一页更新的正文',
        updatedAt: Date.now()
      };
      expect(await saveTopicDraft(peerDraft, 0)).toBe(true);
      mockDraftWriteCount = 0;

      await act(async () => releaseRetry.resolve());

      await waitFor(() => expect(retry.controller.editContext?.original.body).toBe('原站更新后的正文'));
      expect(retry.controller.draft?.body).toBe('旧草稿正文');
      expect(bridge.state.markdown).toBe('旧草稿正文');
      expect(retry.controller.saveStatus).toContain('其他页面更新');
      expect(retry.controller.saveStatus).not.toBe('已载入原站最新内容');
      expect(retry.controller.error).toContain('其他页面更新');
      expect(mockDraftWriteCount).toBe(0);
      expect(hasInitMarkdown(bridge, '原站更新后的正文')).toBe(false);

      // Existing conflict flow on leave protects the peer SQLite row.
      await act(() => {
        retry.controller.change((draft) => ({ ...draft, title: '本页后续编辑标题' }));
      });
      const confirmExit = mockAlertPress({ style: 'cancel' });
      await act(async () => expect(await retry.controller.leave()).toBe(false));
      expect(confirmExit).toHaveBeenCalledTimes(1);
      expect(await loadTopicDraft('nodeseek', identity, 'edit:123')).toMatchObject({
        id: olderDraft.id,
        revision: 1,
        title: '另一页更新的标题',
        body: '另一页更新的正文'
      });
      expect(transport.writes()).toHaveLength(0);
    }));

  it('discards a stale remote retry result cleanly when the account switches while retry is in flight', async () => {
    const accountB = nextAccountId();
    const seededB = await seedOlderUntouchedEditDraft({
      accountId: accountB,
      title: '账号B标题',
      body: '账号B独立草稿正文'
    });
    const modifiedB: TopicDraft = {
      ...seededB.olderDraft,
      revision: 1,
      title: '账号B已修改标题',
      body: '账号B已修改正文',
      updatedAt: Date.now()
    };
    expect(await saveTopicDraft(modifiedB, 0)).toBe(true);

    const retryStarted = Promise.withResolvers<void>();
    const releaseRetryA = Promise.withResolvers<TopicEditContext>();
    let holdRetryA = false;
    const seededA = await openOfflineEdit({
      title: '账号A旧标题',
      body: '账号A旧草稿正文',
      remoteBody: '账号A原站新正文',
      getTopicEditContext: async (options, fetcher, isOffline) => {
        if (isOffline()) throw new Error('网络连接失败');
        if (holdRetryA) {
          holdRetryA = false;
          retryStarted.resolve();
          return releaseRetryA.promise;
        }
        return loadTopicEditContextForSource({ ...options, fetcher });
      }
    });
    const runtimeB = createComposerRuntime({ accountId: accountB, fetcher: seededB.transport.fetcher });
    try {
      await seededA.page.attachBridge();

      seededA.setOffline(false);
      holdRetryA = true;
      await act(() => {
        seededA.page.controller.reloadContext();
      });
      await retryStarted.promise;

      await seededA.page.rerender(runtimeB);
      await waitFor(() => expect(seededA.page.controller.draft?.identityKey).toBe(`nodeseek:${accountB}`));
      await waitFor(() => expect(seededA.page.controller.editContext?.identityKey).toBe(`nodeseek:${accountB}`));
      const bridgeB = await seededA.page.attachBridge();
      bridgeB.clearMessages();
      mockDraftWriteCount = 0;

      const staleRemoteA = await loadTopicEditContextForSource({
        source: 'nodeseek',
        identityKey: seededA.identity,
        topicId: '123',
        userAgent: 'fixture',
        fetcher: seededA.transport.fetcher
      });
      await actResolveAndWait(releaseRetryA, () => Promise.resolve(), staleRemoteA);

      expect(seededA.page.controller.draft).toMatchObject({
        id: modifiedB.id,
        identityKey: `nodeseek:${accountB}`,
        title: '账号B已修改标题',
        body: '账号B已修改正文'
      });
      expect(bridgeB.state.markdown).toBe('账号B已修改正文');
      expect(seededA.page.controller.saveStatus).not.toBe('已载入原站最新内容');
      expect(mockDraftWriteCount).toBe(0);
      expect(hasInitMarkdown(bridgeB, '账号A原站新正文')).toBe(false);
      expect(await loadTopicDraft('nodeseek', seededA.identity, 'edit:123')).toMatchObject({
        id: seededA.olderDraft.id,
        body: '账号A旧草稿正文'
      });
      expect(await loadTopicDraft('nodeseek', seededB.identity, 'edit:123')).toMatchObject({
        id: modifiedB.id,
        body: '账号B已修改正文'
      });
      expect(seededA.transport.writes()).toHaveLength(0);
      expect(seededB.transport.writes()).toHaveLength(0);
    } finally {
      releaseRetryA.resolve(seededA.editContext);
    }
  });

  it('keeps read-only protection when offline retry fails or SQLite verification read fails, then succeeds on a clean retry', async () => {
    const { page, transport, olderDraft, setOffline } = await openOfflineEdit({ title: '旧草稿标题' });
    const bridge = await page.attachBridge({ deferReady: true });
    await bridge.emitReady();
    bridge.clearMessages();

    // Retry while online but SQLite read fails during verification -> must keep read-only protection and NOT apply remote body.
    setOffline(false);
    mockSqlReadFailure = 'SELECT payload FROM topic_drafts';
    await fireEvent.press(page.view.getByRole('button', { name: '重试加载规则' }));
    await waitFor(() => expect(page.controller.contextError).toContain('storage read unavailable'));
    expect(page.controller.editContext).toBeNull();
    expect(page.controller.draft?.body).toBe('旧草稿正文');
    expect(page.controller.saveStatus).toBe('已恢复本机草稿');
    expect(page.view.getByLabelText('帖子标题').props.editable).toBe(false);
    expect(page.view.getByRole('button', { name: '保存修改' })).toBeDisabled();
    expect(bridge.state.markdown).toBe('旧草稿正文');
    expect(bridge.state.messages.some((message) => message.type === 'INIT')).toBe(false);

    // READY presents the candidate, but a failed final SQLite read still leaves the local draft intact.
    await fireEvent.press(page.view.getByRole('button', { name: '重试加载规则' }));
    await waitFor(() => expect(bridge.state.markdown).toBe('原站更新后的正文'));
    mockSqlReadFailure = 'SELECT payload FROM topic_drafts';
    await bridge.emitReady();
    await waitFor(() => expect(page.controller.contextError).toContain('storage read unavailable'));
    await waitFor(() => expect(bridge.state.markdown).toBe('旧草稿正文'));
    expect(page.controller.draft?.body).toBe('旧草稿正文');
    expect(bridge.state.readOnly).toBe(true);
    expect(page.view.getByRole('button', { name: '保存修改' })).toBeDisabled();
    await bridge.emitReady();

    await fireEvent.press(page.view.getByRole('button', { name: '重试加载规则' }));
    await waitFor(() => expect(bridge.state.markdown).toBe('原站更新后的正文'));
    await bridge.emitReady();
    await waitFor(() => expect(page.controller.saveStatus).toBe('已载入原站最新内容'));
    expect(page.controller.draft).toMatchObject({ id: olderDraft.id, revision: 0, body: '原站更新后的正文' });
    expect(page.view.getByLabelText('帖子标题').props.editable).toBe(true);
    expect(bridge.state).toMatchObject({ markdown: '原站更新后的正文', readOnly: false });
    expect(transport.writes()).toHaveLength(0);
  });

  it.each(['saved', 'rejected', 'conflict', 'partial', 'acknowledged'] as const)(
    'lifts only the stale wait lock on refocus when another edit page settles another draft receipt (%s) without corrupting this draft or resending',
    async (settlement) => {
      const { transport, identity, runtime } = createEditSession('nodeseek');

      // Step 1: First edit page sends 1 request whose response is lost -> durable unknown receipt.
      const firstPage = await mountPage({ kind: 'edit', source: 'nodeseek', topicId: '123' }, runtime);
      let discardedDraftId!: string;
      let pendingAttempt!: TopicSubmissionAttempt;
      try {
        await waitFor(() => expect(firstPage.controller.editContext).not.toBeNull());
        await firstPage.attachBridge();
        discardedDraftId = firstPage.controller.draft!.id;
        await act(() => {
          firstPage.controller.change((draft) => ({ ...draft, title: '旧草稿待确认标题' }));
        });
        transport.respond(() => {
          throw new Error('connection lost');
        });
        await actAndWait(() => firstPage.controller.submit());
        expect(transport.writes()).toHaveLength(1);
        const recorded = await readTopicSubmissionAttempt('nodeseek', identity, 'edit:123');
        expect(recorded).toMatchObject({ draftId: discardedDraftId, status: 'unknown' });
        pendingAttempt = recorded!;
        expect(
          await topicDraftStore.discardTopicDraft(
            'nodeseek',
            identity,
            discardedDraftId,
            firstPage.controller.draft!.revision,
            'edit:123'
          )
        ).toBe(true);
      } finally {
        await firstPage.unmount();
      }
      transport.respond(undefined);

      // Step 2: Save a different local edit draft with local body & attachment.
      const { draft: localDraft, file } = await seedEditedLocalDraft(
        'nodeseek',
        transport,
        identity,
        { title: '本页保留的标题', body: '本页保留的正文内容' },
        'keep-on-refocus'
      );

      // Step 3: Open Page A -> sees localDraft + stale unknown lock from discardedDraftId.
      const onEdited = jest.fn();
      const page = await mountPage({ kind: 'edit', source: 'nodeseek', topicId: '123' }, runtime, onEdited);
      await waitFor(() => expect(page.controller.editContext).not.toBeNull());
      const bridge = await page.attachBridge();
      expect(page.controller.attempt).toMatchObject({
        id: pendingAttempt.id,
        draftId: discardedDraftId,
        status: 'unknown'
      });
      expect(page.view.getByText('上次保存结果尚未确认，请先到原站核对。')).toBeTruthy();
      expect(page.view.getByRole('button', { name: '保存修改' })).toBeDisabled();

      // Attempting to submit while locked sends 0 additional remote writes.
      await actAndWait(() => page.controller.submit());
      expect(transport.writes()).toHaveLength(1);
      bridge.clearMessages();

      // Step 4: Page A loses focus while another page settles the other draft's pending receipt.
      await page.rerender(undefined, false);

      if (settlement === 'acknowledged') {
        expect(
          await topicDraftStore.acknowledgeTopicSubmissionAttempt('nodeseek', identity, pendingAttempt.id, 'edit:123')
        ).toBe(true);
      } else {
        writeAttemptRow({
          ...pendingAttempt,
          status: settlement,
          result: { status: settlement, message: `另一页已结算:${settlement}` }
        } as TopicSubmissionAttempt);
      }

      mockDraftWriteCount = 0;

      // Step 5: Refocus Page A -> lifts stale wait lock cleanly, preserves draft & attachments, 0 automatic resends!
      await page.rerender();

      await waitFor(() => expect(page.controller.attempt).toBeNull());
      expect(page.view.queryByText('上次保存结果尚未确认，请先到原站核对。')).toBeNull();
      expect(page.view.getByRole('button', { name: '保存修改' })).not.toBeDisabled();
      expect(page.controller.draft).toMatchObject({
        id: localDraft.id,
        revision: 1,
        title: '本页保留的标题',
        body: '本页保留的正文内容',
        attachments: [file]
      });
      expect(bridge.state.markdown).toBe('本页保留的正文内容');
      expect(onEdited).not.toHaveBeenCalled();
      expect(mockDraftWriteCount).toBe(0);
      expect(await loadTopicDraft('nodeseek', identity, 'edit:123')).toMatchObject({
        id: localDraft.id,
        title: '本页保留的标题',
        body: '本页保留的正文内容',
        attachments: [file]
      });
      // Old attempt sent 1 time, automatic resend on page restore/refocus = 0!
      expect(transport.writes()).toHaveLength(1);
    }
  );

  it('also lifts a stale other-draft wait lock when the app returns to foreground (appActive false -> true) with 0 resends', async () => {
    const { transport, identity, runtime } = createEditSession('nodeseek');
    const { draft: localDraft } = await seedEditedLocalDraft('nodeseek', transport, identity, {
      title: '切后台前保留的标题',
      body: '切后台前保留的正文'
    });
    const otherAttempt = unknownEditAttempt('att-foreground-other', identity, 'other-bg-draft');
    writeAttemptRow(otherAttempt);

    const page = await mountPage({ kind: 'edit', source: 'nodeseek', topicId: '123' }, runtime);
    await waitFor(() => expect(page.controller.editContext).not.toBeNull());
    expect(page.controller.attempt).toMatchObject({ id: 'att-foreground-other', status: 'unknown' });

    await setAppFocused(false);
    await page.rerender({ ...runtime, appActive: false });
    writeAttemptRow({ ...otherAttempt, status: 'saved', result: { status: 'saved', message: '已保存' } });
    await setAppFocused(true);
    await page.rerender({ ...runtime, appActive: true });

    await waitFor(() => expect(page.controller.attempt).toBeNull());
    expect(page.controller.draft).toMatchObject({
      id: localDraft.id,
      title: '切后台前保留的标题',
      body: '切后台前保留的正文'
    });
    expect(transport.writes()).toHaveLength(0);
  });

  it.each([
    { status: 200, receipt: { error: 'upstream timeout' } },
    { status: 200, receipt: { errors: ['upstream timeout'] } },
    { status: 499, receipt: { error: 'upstream timeout' } },
    { status: 401, receipt: { errors: ['写入失败'] }, echo: true },
    { status: 422, receipt: { errors: ['写入失败'] }, echo: true },
    { status: 200, receipt: { errors: ['写入失败'] }, echo: true },
    { status: 200, receipt: { success: true, failed: true }, echo: true },
    { status: 422, receipt: { errors: ['正文未通过校验'] }, rejected: true }
  ])(
    'retains the linux.do edit and checks resubmission for %j (WRITE-07)',
    async ({ status, receipt, echo, rejected }) => {
      const { transport, identity, runtime } = createEditSession('linuxdo');
      const onEdited = jest.fn();
      const page = await mountPage({ kind: 'edit', source: 'linuxdo', topicId: '123' }, runtime, onEdited);
      await waitFor(() => expect(page.controller.editContext).not.toBeNull());
      const bridge = await page.attachBridge();
      const body = '待核对保存结果的完整新正文';
      await bridge.emitUserEdit(body);
      const draftId = page.controller.draft!.id;
      transport.respond(() =>
        Response.json(
          { ...receipt, ...(echo && { post: { id: 789, topic_id: 123, post_number: 1, raw: body } }) },
          { status }
        )
      );
      await actAndWait(() => page.controller.submit());
      const attempt = await readTopicSubmissionAttempt('linuxdo', identity, 'edit:123');
      if (status === 401) expect(runtime.onSessionExpired).toHaveBeenCalledWith('linuxdo', 0);
      expect(await loadTopicDraft('linuxdo', identity, 'edit:123')).toMatchObject({
        id: draftId,
        body,
        edit: { original: { body: transport.state.body } }
      });
      await actAndWait(() => page.controller.submit());
      expect(onEdited).not.toHaveBeenCalled();
      expect({ status: attempt?.status, writes: transport.writes().map(({ path }) => path) }).toEqual({
        status: rejected ? 'rejected' : 'unknown',
        writes: rejected ? ['/posts/789.json', '/posts/789.json'] : ['/posts/789.json']
      });
    }
  );

  it.each([4, 5])(
    'holds an HTTP 422 edit with the new title and returned category %i in SQLite (WRITE-07)',
    async (category) => {
      const { transport, identity, runtime } = createEditSession('linuxdo');
      const onEdited = jest.fn();
      const page = await mountPage({ kind: 'edit', source: 'linuxdo', topicId: '123' }, runtime, onEdited);
      await waitFor(() => expect(page.controller.editContext).not.toBeNull());
      await page.attachBridge();
      const title = '需要核对的新版标题';
      await fireEvent.changeText(page.view.getByLabelText('帖子标题'), title);
      await actAndWait(() => page.controller.changeCategory('5'));
      transport.respond(() =>
        Response.json({ basic_topic: { id: 123, title, category_id: category }, errors: ['保存失败'] }, { status: 422 })
      );
      await actAndWait(() => page.controller.submit());
      const attempt = await readTopicSubmissionAttempt('linuxdo', identity, 'edit:123');
      expect(await loadTopicDraft('linuxdo', identity, 'edit:123')).toMatchObject({
        title,
        categoryId: '5',
        edit: { original: { title: transport.state.title, categoryId: '4' } }
      });
      await actAndWait(() => page.controller.submit());
      expect(onEdited).not.toHaveBeenCalled();
      expect({ status: attempt?.status, writes: transport.writes().map(({ path }) => path) }).toEqual({
        status: 'unknown',
        writes: ['/t/-/123.json']
      });
    }
  );

  it.each(['title', 'body', 'both', 'body-after-title'] as const)(
    'retains a linux.do edit in SQLite when the site echoes the previous %s (WRITE-07)',
    async (field) => {
      const { transport, identity, runtime } = createEditSession('linuxdo');
      const onEdited = jest.fn();
      const page = await mountPage({ kind: 'edit', source: 'linuxdo', topicId: '123' }, runtime, onEdited);
      await waitFor(() => expect(page.controller.editContext).not.toBeNull());
      const bridge = await page.attachBridge();
      const original = { title: transport.state.title, body: transport.state.body };
      const title = field === 'body' ? original.title : '待核对的新标题';
      const body = field === 'title' ? original.body : '应完整保留到本机数据库的新正文';
      if (title !== original.title) await fireEvent.changeText(page.view.getByLabelText('帖子标题'), title);
      if (body !== original.body) await bridge.emitUserEdit(body);
      const draftId = page.controller.draft!.id;
      transport.respond((path) => {
        if (path === '/t/-/123.json')
          return field === 'body-after-title'
            ? undefined
            : Response.json({ basic_topic: { id: 123, title: original.title } });
        return Response.json({ post: { id: 789, topic_id: 123, post_number: 1, raw: original.body } });
      });
      await actAndWait(() => page.controller.submit());
      expect(await readTopicSubmissionAttempt('linuxdo', identity, 'edit:123')).toMatchObject({
        draftId,
        status: 'unknown'
      });
      expect(await loadTopicDraft('linuxdo', identity, 'edit:123')).toMatchObject({
        id: draftId,
        title,
        body,
        edit: { original: { ...original, ...(field === 'body-after-title' && { title }) } }
      });
      expect(onEdited).not.toHaveBeenCalled();
      expect(page.view.getByRole('button', { name: '保存修改' })).toBeDisabled();
      await actAndWait(() => page.controller.submit());
      expect(transport.writes().map(({ path }) => path)).toEqual([
        ...(field === 'body' ? [] : ['/t/-/123.json']),
        ...(field === 'body' || field === 'body-after-title' ? ['/posts/789.json'] : [])
      ]);
    }
  );

  it('retains a linux.do category move when the topic still belongs to the previous category (WRITE-07)', async () => {
    const { transport, identity, runtime } = createEditSession('linuxdo');
    const onEdited = jest.fn();
    const page = await mountPage({ kind: 'edit', source: 'linuxdo', topicId: '123' }, runtime, onEdited);
    await waitFor(() => expect(page.controller.editContext).not.toBeNull());
    await page.attachBridge();
    await actAndWait(() => page.controller.changeCategory('5'));
    transport.respond(() => Response.json({ basic_topic: { id: 123, title: transport.state.title } }));
    await actAndWait(() => page.controller.submit());
    expect(await readTopicSubmissionAttempt('linuxdo', identity, 'edit:123')).toMatchObject({ status: 'unknown' });
    expect(await loadTopicDraft('linuxdo', identity, 'edit:123')).toMatchObject({
      categoryId: '5',
      edit: { original: { categoryId: '4' } }
    });
    expect(onEdited).not.toHaveBeenCalled();
    expect(page.view.getByRole('button', { name: '保存修改' })).toBeDisabled();
    await actAndWait(() => page.controller.submit());
    expect(transport.writes().map(({ path }) => path)).toEqual(['/t/-/123.json']);
  });

  it.each([
    { status: 200, receipt: { error: 'upstream timeout' } },
    { status: 200, receipt: { errors: ['upstream timeout'] } },
    { status: 499, receipt: { error: 'upstream timeout' } },
    { status: 499, receipt: { success: true, errors: ['upstream timeout'] } }
  ])(
    'holds a linux.do create draft for reconciliation after HTTP $status with $receipt (WRITE-07)',
    async ({ status, receipt }) => {
      const accountId = nextAccountId();
      const transport = createTopicProofTransport('success', false, accountId);
      let posts = 0;
      const fetcher: Fetcher = async (url, init) => {
        if (init?.method === 'POST' && url.endsWith('/posts')) {
          prepareRequestToSend(init);
          posts++;
          return Response.json(receipt, { status });
        }
        return transport.fetcher(url, init);
      };
      const page = await mountPage(
        { kind: 'create', initialSource: 'linuxdo' },
        createComposerRuntime({ accountId, fetcher })
      );
      await waitFor(() => expect(page.controller.context?.source).toBe('linuxdo'));
      const bridge = await page.attachBridge();
      const title = '发帖超时后仍需核对';
      const body = '确认提交后的正文仍然完整保留在本机，直到读者核对结果。';
      await actAndWait(() => page.controller.changeCategory('4'));
      await fireEvent.changeText(page.view.getByLabelText('帖子标题'), title);
      await bridge.emitUserEdit(body);
      await actAndWait(() => page.controller.submit());
      const identity = `linuxdo:${accountId}`;
      expect(await readTopicSubmissionAttempt('linuxdo', identity)).toMatchObject({ status: 'unknown' });
      expect(await loadTopicDraft('linuxdo', identity)).toMatchObject({ title, body });
      await actAndWait(() => page.controller.submit());
      expect(posts).toBe(1);
    }
  );

  it.each(['saved', 'rejected', 'conflict', 'partial'] as const)(
    'settles a terminal %s receipt for THIS draft on page refocus via existing settlement without resending',
    async (status) => {
      const { transport, identity, runtime } = createEditSession('linuxdo');
      const onEdited = jest.fn();
      const page = await mountPage({ kind: 'edit', source: 'linuxdo', topicId: '123' }, runtime, onEdited);
      await waitFor(() => expect(page.controller.editContext).not.toBeNull());
      await page.attachBridge();
      await act(() => {
        page.controller.change((draft) => ({ ...draft, title: '本稿新标题', body: '本稿新正文内容' }));
      });
      // First request fails after dispatch -> 1 remote write and durable unknown receipt for THIS draft.
      transport.respond(() => {
        throw new Error('connection lost');
      });
      await actAndWait(() => page.controller.submit());
      const sentWrites = transport.writes().length;
      expect(sentWrites).toBe(1);
      const currentAttempt = await readTopicSubmissionAttempt('linuxdo', identity, 'edit:123');
      expect(currentAttempt).toMatchObject({ draftId: page.controller.draft!.id, status: 'unknown' });

      await page.rerender(undefined, false);
      writeAttemptRow({
        ...currentAttempt!,
        ...(status === 'partial' ? { confirmed: { title: '本稿新标题' } } : {}),
        status,
        result: {
          status,
          ...(status === 'partial' ? { confirmed: { title: '本稿新标题' } } : {}),
          message: `本稿结算:${status}`
        }
      } as TopicSubmissionAttempt);
      await page.rerender();

      await waitFor(() => expect(page.controller.attempt?.status).toBe(status));
      expect(page.controller.attempt?.id).toBe(currentAttempt!.id);
      if (status === 'saved') {
        expect(onEdited).toHaveBeenCalledWith('linuxdo', '123');
        expect(page.controller.error).toBe('');
      } else {
        expect(onEdited).not.toHaveBeenCalled();
        expect(page.controller.error).toContain(`本稿结算:${status}`);
        if (status === 'partial') {
          expect(page.controller.draft?.edit?.original.title).toBe('本稿新标题');
          expect(page.controller.draft?.body).toBe('本稿新正文内容');
        }
      }
      // Old attempt sent 1 time; automatic resend on refocus = 0!
      expect(transport.writes()).toHaveLength(sentWrites);
    }
  );

  it('settles a terminal posted receipt for THIS create draft on refocus without resending', async () => {
    const accountId = nextAccountId();
    const transport = createTopicProofTransport('success');
    let posts = 0;
    let failPost = true;
    const fetcher: Fetcher = async (url, init) => {
      if (init?.method === 'POST' && !url.endsWith('/session/csrf')) {
        prepareRequestToSend(init);
        posts += 1;
        if (failPost) throw new Error('connection lost');
      }
      return transport.fetcher(url, init);
    };
    const runtime = createComposerRuntime({ accountId, fetcher });
    const identity = `nodeseek:${accountId}`;
    const page = await mountPage({ kind: 'create', initialSource: 'nodeseek' }, runtime);
    await waitFor(() => expect(page.controller.context?.source).toBe('nodeseek'));
    await page.attachBridge();
    await act(() => {
      page.controller.change((draft) => ({
        ...draft,
        title: '新主题标题测试',
        body: '新主题正文测试内容，长度足够通过校验。',
        categoryId: 'tech'
      }));
    });
    await actAndWait(() => page.controller.submit());
    expect(posts).toBe(1);
    const originalDraftId = page.controller.draft!.id;
    const recorded = await readTopicSubmissionAttempt('nodeseek', identity, 'create');
    expect(recorded).toMatchObject({ draftId: originalDraftId, status: 'unknown' });

    await page.rerender(undefined, false);
    expect(
      await topicDraftStore.settleTopicSubmissionAttempt(recorded!, {
        status: 'posted',
        message: '主题已发布',
        topic: {
          id: '999',
          source: 'nodeseek',
          title: '新主题标题测试',
          author: 'tester',
          url: 'https://www.nodeseek.com/post-999-1',
          createdAt: '2026-01-01'
        }
      })
    ).toBe(true);

    failPost = false;
    await page.rerender();

    await waitFor(() => expect(page.controller.attempt?.status).toBe('posted'));
    expect(page.controller.draft?.id).not.toBe(originalDraftId);
    expect(page.controller.draft?.body).toBe('');
    expect(page.controller.error).toBe('');
    expect(posts).toBe(1);
  });

  it.each(['sending', 'unknown', 'read-failure'] as const)(
    'keeps submit protection active on refocus when persisted receipt check encounters %s',
    async (outcome) => {
      const { transport, identity, runtime } = createEditSession('nodeseek');
      const { draft: localDraft, file } = await seedEditedLocalDraft(
        'nodeseek',
        transport,
        identity,
        { title: '受保护的本页标题', body: '受保护的本页正文' },
        'protected-file'
      );

      let otherDraft: TopicDraft | undefined;
      const otherSendingStarted = Promise.withResolvers<void>();
      const releaseOtherSending = Promise.withResolvers<void>();
      let otherSubmitting: Promise<void> | undefined;

      if (outcome === 'sending') {
        transport.respond(async () => {
          otherSendingStarted.resolve();
          await releaseOtherSending.promise;
          return undefined;
        });
        const otherPage = await mountPage({ kind: 'edit', source: 'nodeseek', topicId: '123' }, runtime);
        await waitFor(() => expect(otherPage.controller.editContext).not.toBeNull());
        await otherPage.attachBridge();
        otherDraft = otherPage.controller.draft!;
        await act(() => {
          otherSubmitting = otherPage.controller.submit();
        });
        await otherSendingStarted.promise;
        expect(transport.writes()).toHaveLength(1);
      } else {
        writeAttemptRow(unknownEditAttempt(`att-${outcome}`, identity, 'other-edit-draft'));
      }

      const page = await mountPage({ kind: 'edit', source: 'nodeseek', topicId: '123' }, runtime);
      try {
        await waitFor(() => expect(page.controller.editContext).not.toBeNull());
        await page.attachBridge();
        expect(page.controller.attempt?.status).toBe(outcome === 'sending' ? 'sending' : 'unknown');
        expect(page.view.getByRole('button', { name: '保存修改' })).toBeDisabled();

        await page.rerender(undefined, false);
        if (outcome === 'read-failure') mockSqlReadFailure = 'SELECT payload FROM topic_submission_attempts';
        await page.rerender();
        await actAndWait(() => new Promise((resolve) => setTimeout(resolve, 20)));

        expect(page.controller.attempt?.status).toBe(outcome === 'sending' ? 'sending' : 'unknown');
        expect(page.view.getByText('上次保存结果尚未确认，请先到原站核对。')).toBeTruthy();
        expect(page.view.getByRole('button', { name: '保存修改' })).toBeDisabled();

        const writesBefore = transport.writes().length;
        await actAndWait(() => page.controller.submit());
        expect(transport.writes()).toHaveLength(writesBefore);
        expect(page.controller.draft).toMatchObject({
          id: otherDraft ? otherDraft.id : localDraft.id,
          title: '受保护的本页标题',
          body: '受保护的本页正文',
          attachments: [file]
        });
      } finally {
        releaseOtherSending.resolve();
        if (otherSubmitting) await act(async () => otherSubmitting);
      }
    }
  );
});
