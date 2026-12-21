import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { focusManager } from '@tanstack/react-query';
import { useLayoutEffect, useState } from 'react';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { mockDatabases } from './composerSqlite';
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

jest.mock('expo-sqlite', () =>
  require('./composerSqlite').composerSqlite({
    beforeStatement: async (sql: string, operation: string) => {
      if (operation === 'run' && /INSERT INTO topic_drafts|UPDATE topic_drafts/i.test(sql)) {
        mockDraftWriteCount += 1;
        if (mockDraftWriteGate) await mockDraftWriteGate;
      }
      if (operation === 'get' && mockSqlReadFailure && sql.includes(mockSqlReadFailure)) {
        mockSqlReadFailure = '';
        throw new Error('storage read unavailable');
      }
    }
  })
);

let sequence = 0;
const nextAccountId = (base = 70000) => String(base + ++sequence);

type Controller = ReturnType<typeof useTopicComposerController>;

function ComposerTestHost({
  runtime,
  intent,
  active = true,
  onPosted = jest.fn(),
  closeEditor = jest.fn(),
  onController
}: {
  runtime: TopicComposerRouteRuntimeValue;
  intent: TopicComposerIntent;
  active?: boolean;
  onPosted?: () => void;
  closeEditor?: () => void;
  onController: (controller: Controller) => void;
}) {
  const controller = useTopicComposerController({
    runtime,
    intent,
    active,
    isRouteFocused: () => active,
    onPosted,
    refreshSavedTopic: jest.fn(),
    closeEditor
  });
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

function mountEdit(
  runtime: TopicComposerRouteRuntimeValue,
  source: TopicCreationSource = 'nodeseek',
  closeEditor?: Parameters<typeof mountPage>[2]
) {
  return mountPage({ kind: 'edit', source, topicId: '123' }, runtime, closeEditor);
}

async function mountPage(
  intent: TopicComposerIntent,
  runtime: TopicComposerRouteRuntimeValue,
  closeEditor?: () => void
) {
  let controller!: Controller;
  const renderElement = (nextRuntime: TopicComposerRouteRuntimeValue, active = true) => (
    <ComposerTestHost
      runtime={nextRuntime}
      intent={{ ...intent }}
      active={active}
      closeEditor={closeEditor}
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
    retryRules: () => fireEvent.press(view.getByRole('button', { name: '重试加载规则' })),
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

function readEditContext(source: TopicCreationSource, identityKey: string, fetcher: Fetcher) {
  return loadTopicEditContextForSource({ source, identityKey, topicId: '123', userAgent: 'fixture', fetcher });
}

async function seedOlderUntouchedEditDraft(
  accountId: string,
  {
    source = 'nodeseek',
    title = '旧标题',
    body = '旧草稿正文'
  }: { source?: TopicCreationSource; title?: string; body?: string } = {}
) {
  const transport = createTopicEditTransport(source, accountId);
  transport.state.title = title;
  transport.state.body = body;
  const identity = `${source}:${accountId}`;
  const editContext = await readEditContext(source, identity, transport.fetcher);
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
  const ctx = await readEditContext(source, identity, transport.fetcher);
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
  const page = await mountEdit(runtime, source);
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
  pauseRetry,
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
  pauseRetry?: () => Promise<TopicEditContext | void>;
  waitForError?: boolean;
} = {}) {
  const accountId = nextAccountId();
  const seeded = await seedOlderUntouchedEditDraft(accountId, { source, title, body });
  if (beforeMount) await beforeMount(seeded);
  if (remoteTitle !== undefined) seeded.transport.state.title = remoteTitle;
  seeded.transport.state.body = remoteBody;
  let offline = true;
  const baseFetcher: Fetcher = async (url, init) => {
    if (offline) throw new Error(offlineError);
    return seeded.transport.fetcher(url, init);
  };
  const fetcher = wrapFetcher ? wrapFetcher(baseFetcher, () => offline) : baseFetcher;
  const runtime = createComposerRuntime({ accountId, fetcher });
  if (pauseRetry) {
    const read = runtime.getTopicEditContext;
    const online = jest.fn(read).mockImplementationOnce(async (options) => (await pauseRetry()) ?? read(options));
    runtime.getTopicEditContext = async (options) => {
      if (offline) throw new Error(offlineError);
      return online(options);
    };
  }
  const page = await mountEdit(runtime, source);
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

async function renderPendingEditRetry(options: Parameters<typeof openOfflineEdit>[0]) {
  const retryStarted = Promise.withResolvers<void>();
  const releaseRetry = Promise.withResolvers<TopicEditContext | void>();
  const session = await openOfflineEdit({
    ...options,
    pauseRetry: () => {
      retryStarted.resolve();
      return releaseRetry.promise;
    }
  });
  const { page } = session;
  const dispose = async () => {
    releaseRetry.resolve();
    await page.unmount();
  };
  try {
    const bridge = await page.attachBridge();
    bridge.clearMessages();
    session.setOffline(false);
    await act(() => {
      page.controller.reloadContext();
    });
    await retryStarted.promise;
    async function expectConflict(body: string, message = '原站内容已更新') {
      await act(async () => releaseRetry.resolve());
      await waitFor(() => expect(page.controller.editContext?.original.body).toBe('原站更新后的正文'));
      expect(page.controller.draft?.body).toBe(body);
      expect(page.controller.saveStatus).not.toBe('已载入原站最新内容');
      expect(page.controller.error).toContain(message);
      expect(bridge.state.markdown).toBe(body);
      expect(hasInitMarkdown(bridge, '原站更新后的正文')).toBe(false);
    }
    return { ...session, bridge, releaseRetry, expectConflict, dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}

async function withPendingEditRetry(
  run: (retry: Awaited<ReturnType<typeof renderPendingEditRetry>>) => Promise<void>,
  updatedTitle?: string
) {
  const retry = await renderPendingEditRetry({ title: '旧草稿标题', remoteTitle: updatedTitle });
  try {
    await run(retry);
  } finally {
    await retry.dispose();
  }
}
const timeoutReceipts = [
  { status: 200, receipt: { error: 'upstream timeout' } },
  { status: 200, receipt: { errors: ['upstream timeout'] } },
  { status: 499, receipt: { error: 'upstream timeout' } }
];

async function openLinuxDoEdit() {
  const { transport, identity, runtime } = createEditSession('linuxdo');
  const closeEditor = jest.fn();
  const page = await mountEdit(runtime, 'linuxdo', closeEditor);
  await waitFor(() => expect(page.controller.editContext).not.toBeNull());
  const bridge = await page.attachBridge();
  const submit = () => actAndWait(() => page.controller.submit());
  async function checkResubmission(expectedDraft: object, paths: string[], status: 'unknown' | 'rejected' = 'unknown') {
    const draftId = page.controller.draft!.id;
    await submit();
    expect(await readTopicSubmissionAttempt('linuxdo', identity, 'edit:123')).toMatchObject({ draftId, status });
    expect(await loadTopicDraft('linuxdo', identity, 'edit:123')).toMatchObject({ id: draftId, ...expectedDraft });
    expect(closeEditor).not.toHaveBeenCalled();
    if (status === 'unknown') expect(page.view.getByRole('button', { name: '保存修改' })).toBeDisabled();
    await submit();
    expect(closeEditor).not.toHaveBeenCalled();
    expect(transport.writes().map(({ path }) => path)).toEqual(paths);
  }
  return { transport, identity, runtime, closeEditor, page, bridge, submit, checkResubmission };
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

describe('H12 offline untouched edit recovery & refocus receipt settlement', () => {
  it.each(['switch', 'discard', 'account'] as const)(
    'keeps a queued title edit out of the replacement draft after %s (WRITE-07)',
    async (action) => {
      const fetcher = createTopicProofTransport('success').fetcher;
      const runtime = createComposerRuntime({ accountId: nextAccountId(), fetcher });
      const page = await mountPage({ kind: 'create', initialSource: 'nodeseek' }, runtime);
      try {
        await page.attachBridge();
        const original = page.controller.draft!;
        const title = () => page.view.getByLabelText('帖子标题');
        const previousInput = title().props.onChangeText;
        if (action === 'switch') await actAndWait(() => page.controller.switchSource('linuxdo'));
        if (action === 'discard') {
          mockAlertPress((buttons) => buttons.at(-1));
          await actAndWait(() => page.controller.discard());
        }
        if (action === 'account') {
          await page.rerender(
            createComposerRuntime({
              accountId: nextAccountId(),
              fetcher,
              sessionEpochs: { ...runtime.sessionEpochs, nodeseek: runtime.sessionEpochs.nodeseek + 1 }
            })
          );
        }
        await waitFor(() => expect(page.controller.loading).toBe(false));
        const next = page.controller.draft!;
        expect(next.id).not.toBe(original.id);
        if (action === 'account') expect(next.identityKey).not.toBe(original.identityKey);
        await page.attachBridge();
        await fireEvent.changeText(title(), '新草稿标题');
        await act(() => previousInput('旧草稿的末次输入'));
        await actAndWait(() => page.controller.flush());
        expect((await loadTopicDraft(next.source, next.identityKey))?.title).toBe('新草稿标题');
      } finally {
        await page.unmount();
      }
    }
  );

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
      if (action === 'discard') {
        await actAndWait(() => page.controller.discard());
        expect(page.controller.draft?.id).not.toBe(original);
        return;
      }

      jest.useFakeTimers();
      try {
        const result = await act(async () => {
          const { leave, switchSource, retryDraft } = page.controller;
          const pending = { leave, switch: () => switchSource('linuxdo'), retry: retryDraft }[action]();
          await jest.advanceTimersByTimeAsync(1500);
          return pending;
        });
        if (action === 'leave') expect(result).toBe(true);
        if (action === 'switch') expect(page.controller.source).toBe('linuxdo');
        if (action === 'retry') await actAndWait(() => jest.advanceTimersByTimeAsync(2000));
      } finally {
        jest.useRealTimers();
      }
      if (action === 'retry') {
        await waitFor(() => expect(page.controller.saveStatus).toBe('已恢复本机草稿'));
      }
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
    const page = await mountEdit(runtime, 'yaohuo');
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
    const page = await mountEdit(runtime, 'yaohuo');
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
    const page = await mountEdit(runtime, 'yaohuo');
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
    await page.retryRules();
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

  it.each([
    {
      title: '旧草稿标题',
      body: '旧草稿正文',
      remoteTitle: '原站更新标题',
      remoteBody: '原站更新后的正文',
      source: 'nodeseek',
      description:
        'loads remote body and new document epoch into the mounted WebView editor before lifting readOnly, with 0 extra SQLite writes'
    },
    {
      source: 'yaohuo',
      title: '妖火旧标题',
      body: '妖火旧草稿正文',
      remoteTitle: '妖火原站新标题',
      remoteBody: '妖火原站新正文',
      description: 'loads remote body into the Yaohuo UBB editor after offline retry with 0 extra SQLite writes'
    }
  ] as const)('$description', async (scenario) => {
    const { source, title, body, remoteTitle, remoteBody } = scenario;
    const { page, transport, identity, olderDraft, setOffline } = await openOfflineEdit(scenario);
    const original = { title: remoteTitle, body: remoteBody };
    const local = { id: olderDraft.id, revision: 0, title, body };
    expect(page.controller.draft).toMatchObject(local);
    expect(page.controller.saveStatus).toBe('已恢复本机草稿');
    expect(page.view.getByLabelText('帖子标题').props.editable).toBe(false);
    expect(page.view.getByRole('button', { name: '保存修改' })).toBeDisabled();

    const webView = page.view.getByTestId('structured-composer-webview');
    expect(initialDocumentFromWebView(webView)).toMatchObject({
      type: 'INIT',
      payload: expect.objectContaining({
        documentEpoch: 0,
        markdown: body,
        readOnly: true
      })
    });
    const bridge = await attachWebViewBridge(webView);
    expect(bridge.state).toMatchObject({ markdown: body, readOnly: true });
    bridge.clearMessages();
    mockDraftWriteCount = 0;

    setOffline(false);
    await page.retryRules();

    await waitFor(() => expect(page.controller.editContext?.original.body).toBe(remoteBody));
    await waitFor(() => expect(page.controller.saveStatus).toBe('已载入原站最新内容'));

    // Mounted WebView instance is reused (no remount) and receives INIT with new remote body & incremented documentEpoch BEFORE readOnly lifts.
    expect(page.view.getByTestId('structured-composer-webview')).toBe(webView);
    const initIndex = bridge.state.messages.findIndex(
      (message) =>
        message.type === 'INIT' && message.payload?.documentEpoch === 1 && message.payload?.markdown === remoteBody
    );
    const unlockIndex = bridge.state.messages.findIndex(
      (message) => message.type === 'SET_READ_ONLY' && message.payload?.readOnly === false
    );
    expect(initIndex).toBeGreaterThanOrEqual(0);
    expect(unlockIndex).toBeGreaterThan(initIndex);
    expect(bridge.state).toMatchObject({
      documentEpoch: 1,
      markdown: remoteBody,
      readOnly: false
    });

    expect(page.controller.draft).toMatchObject({
      id: olderDraft.id,
      revision: 0,
      ...original,
      attachments: [],
      edit: { original }
    });
    expect(page.view.getByLabelText('帖子标题').props.value).toBe(remoteTitle);
    expect(page.view.getByLabelText('帖子标题').props.editable).toBe(true);

    // Remote-initialized content must NOT trigger any SQLite write through autosave or flush.
    await flushAfterAutosave(page.controller);
    expect(mockDraftWriteCount).toBe(0);
    expect(page.controller.saveStatus).toBe('已载入原站最新内容');
    expect(await loadTopicDraft(source, identity, 'edit:123')).toMatchObject(local);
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
    const { transport, identity, olderDraft } = await seedOlderUntouchedEditDraft(accountId);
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
    const page = await mountEdit(runtime);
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
    withPendingEditRetry(async ({ page, transport, identity, olderDraft, expectConflict }) => {
      const input = { title: '重试期间输入的标题', body: '重试期间输入的正文' };
      await act(() => {
        page.controller.change((draft) => ({ ...draft, ...input }));
      });
      await expectConflict(input.body);
      expect(page.controller.draft).toMatchObject({ id: olderDraft.id, ...input });
      expect(page.view.getByRole('button', { name: '核对原站最新内容' })).toBeTruthy();
      await actAndWait(() => page.controller.submit());
      expect(page.controller.attempt?.status).toBe('conflict');
      expect(transport.writes()).toHaveLength(0);
      expect(await loadTopicDraft('nodeseek', identity, 'edit:123')).toMatchObject(input);
    }, '原站更新标题'));

  it('retains WebView editor snapshot input delivered while offline retry is in flight', async () =>
    withPendingEditRetry(async ({ page, transport, identity, olderDraft, bridge, expectConflict }) => {
      const body = 'WebView 重试期间输入的正文';
      await bridge.emitUserEdit(body);
      await expectConflict(body);
      expect(page.controller.draft).toMatchObject({ id: olderDraft.id, body });
      await actAndWait(() => page.controller.flush());
      expect(await loadTopicDraft('nodeseek', identity, 'edit:123')).toMatchObject({ body });
      expect(transport.writes()).toHaveLength(0);
    }));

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
    withPendingEditRetry(async ({ page, transport, identity, olderDraft, expectConflict }) => {
      const added = draftAttachment(olderDraft, 'mid-retry-img');
      await act(() => {
        page.controller.change((draft) => ({ ...draft, attachments: [added] }));
      });
      await expectConflict('旧草稿正文');
      expect(page.controller.draft?.attachments).toEqual([added]);
      await actAndWait(() => page.controller.flush());
      expect(await loadTopicDraft('nodeseek', identity, 'edit:123')).toMatchObject({
        body: '旧草稿正文',
        attachments: [added]
      });
      expect(transport.writes()).toHaveLength(0);
    }));

  it('preserves local content and routes through SQLite conflict flow when another page saves to SQLite during retry', async () =>
    withPendingEditRetry(async ({ page, transport, identity, olderDraft, expectConflict }) => {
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

      await expectConflict('旧草稿正文', '其他页面更新');
      expect(page.controller.saveStatus).toContain('其他页面更新');
      expect(mockDraftWriteCount).toBe(0);

      // Existing conflict flow on leave protects the peer SQLite row.
      await act(() => {
        page.controller.change((draft) => ({ ...draft, title: '本页后续编辑标题' }));
      });
      const confirmExit = mockAlertPress({ style: 'cancel' });
      await act(async () => expect(await page.controller.leave()).toBe(false));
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
    const seededB = await seedOlderUntouchedEditDraft(accountB, {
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

    const seededA = await renderPendingEditRetry({
      title: '账号A旧标题',
      body: '账号A旧草稿正文',
      remoteBody: '账号A原站新正文'
    });
    const runtimeB = createComposerRuntime({ accountId: accountB, fetcher: seededB.transport.fetcher });
    try {
      await seededA.page.rerender(runtimeB);
      await waitFor(() => expect(seededA.page.controller.draft?.identityKey).toBe(`nodeseek:${accountB}`));
      await waitFor(() => expect(seededA.page.controller.editContext?.identityKey).toBe(`nodeseek:${accountB}`));
      const bridgeB = await seededA.page.attachBridge();
      bridgeB.clearMessages();
      mockDraftWriteCount = 0;

      const staleRemoteA = await readEditContext('nodeseek', seededA.identity, seededA.transport.fetcher);
      await actResolveAndWait(seededA.releaseRetry, () => Promise.resolve(), staleRemoteA);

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
      seededA.releaseRetry.resolve(seededA.editContext);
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
    await page.retryRules();
    await waitFor(() => expect(page.controller.contextError).toContain('storage read unavailable'));
    expect(page.controller.editContext).toBeNull();
    expect(page.controller.draft?.body).toBe('旧草稿正文');
    expect(page.controller.saveStatus).toBe('已恢复本机草稿');
    expect(page.view.getByLabelText('帖子标题').props.editable).toBe(false);
    expect(page.view.getByRole('button', { name: '保存修改' })).toBeDisabled();
    expect(bridge.state.markdown).toBe('旧草稿正文');
    expect(bridge.state.messages.some((message) => message.type === 'INIT')).toBe(false);

    // READY presents the candidate, but a failed final SQLite read still leaves the local draft intact.
    await page.retryRules();
    await waitFor(() => expect(bridge.state.markdown).toBe('原站更新后的正文'));
    mockSqlReadFailure = 'SELECT payload FROM topic_drafts';
    await bridge.emitReady();
    await waitFor(() => expect(page.controller.contextError).toContain('storage read unavailable'));
    await waitFor(() => expect(bridge.state.markdown).toBe('旧草稿正文'));
    expect(page.controller.draft?.body).toBe('旧草稿正文');
    expect(bridge.state.readOnly).toBe(true);
    expect(page.view.getByRole('button', { name: '保存修改' })).toBeDisabled();
    await bridge.emitReady();

    await page.retryRules();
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
      const { transport, identity, runtime } = createEditSession();

      // Keep the lost response in the journal after discarding its draft.
      const firstPage = await mountEdit(runtime);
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

      const fields = { title: '本页保留的标题', body: '本页保留的正文内容' };
      const { draft, file } = await seedEditedLocalDraft('nodeseek', transport, identity, fields, 'keep-on-refocus');
      const expected = { id: draft.id, ...fields, attachments: [file] };

      const closeEditor = jest.fn();
      const page = await mountEdit(runtime, 'nodeseek', closeEditor);
      await waitFor(() => expect(page.controller.editContext).not.toBeNull());
      const bridge = await page.attachBridge();
      expect(page.controller.attempt).toMatchObject({
        id: pendingAttempt.id,
        draftId: discardedDraftId,
        status: 'unknown'
      });
      expect(page.view.getByText('上次保存结果尚未确认，请先到原站核对。')).toBeTruthy();
      expect(page.view.getByRole('button', { name: '保存修改' })).toBeDisabled();

      await actAndWait(() => page.controller.submit());
      expect(transport.writes()).toHaveLength(1);
      bridge.clearMessages();

      // A second page settles the old draft while this editor is blurred.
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

      await page.rerender();

      await waitFor(() => expect(page.controller.attempt).toBeNull());
      expect(page.view.queryByText('上次保存结果尚未确认，请先到原站核对。')).toBeNull();
      expect(page.view.getByRole('button', { name: '保存修改' })).not.toBeDisabled();
      expect(page.controller.draft).toMatchObject({ ...expected, revision: 1 });
      expect(bridge.state.markdown).toBe(fields.body);
      expect(closeEditor).not.toHaveBeenCalled();
      expect(mockDraftWriteCount).toBe(0);
      expect(await loadTopicDraft('nodeseek', identity, 'edit:123')).toMatchObject(expected);
      expect(transport.writes()).toHaveLength(1);
    }
  );

  it('also lifts a stale other-draft wait lock when the app returns to foreground (appActive false -> true) with 0 resends', async () => {
    const { transport, identity, runtime } = createEditSession();
    const fields = { title: '切后台前保留的标题', body: '切后台前保留的正文' };
    const { draft: localDraft } = await seedEditedLocalDraft('nodeseek', transport, identity, fields);
    const otherAttempt = unknownEditAttempt('att-foreground-other', identity, 'other-bg-draft');
    writeAttemptRow(otherAttempt);

    const page = await mountEdit(runtime);
    await waitFor(() => expect(page.controller.editContext).not.toBeNull());
    expect(page.controller.attempt).toMatchObject({ id: 'att-foreground-other', status: 'unknown' });

    await setAppFocused(false);
    await page.rerender({ ...runtime, appActive: false });
    writeAttemptRow({ ...otherAttempt, status: 'saved', result: { status: 'saved', message: '已保存' } });
    await setAppFocused(true);
    await page.rerender({ ...runtime, appActive: true });

    await waitFor(() => expect(page.controller.attempt).toBeNull());
    expect(page.controller.draft).toMatchObject({ id: localDraft.id, ...fields });
    expect(transport.writes()).toHaveLength(0);
  });

  it.each<{ status: number; receipt: object; echo?: boolean; rejected?: boolean }>([
    ...timeoutReceipts,
    { status: 401, receipt: { errors: ['写入失败'] }, echo: true },
    { status: 422, receipt: { errors: ['写入失败'] }, echo: true },
    { status: 200, receipt: { errors: ['写入失败'] }, echo: true },
    { status: 200, receipt: { success: true, failed: true }, echo: true },
    { status: 422, receipt: { errors: ['正文未通过校验'] }, rejected: true }
  ])(
    'retains the linux.do edit and checks resubmission for %j (WRITE-07)',
    async ({ status, receipt, echo, rejected }) => {
      const { transport, runtime, bridge, checkResubmission } = await openLinuxDoEdit();
      const body = '待核对保存结果的完整新正文';
      await bridge.emitUserEdit(body);
      transport.respond(() =>
        Response.json(
          { ...receipt, ...(echo && { post: { id: 789, topic_id: 123, post_number: 1, raw: body } }) },
          { status }
        )
      );
      await checkResubmission(
        { body, edit: { original: { body: transport.state.body } } },
        rejected ? ['/posts/789.json', '/posts/789.json'] : ['/posts/789.json'],
        rejected ? 'rejected' : 'unknown'
      );
      if (status === 401) expect(runtime.onSessionExpired).toHaveBeenCalledWith('linuxdo', 0);
    }
  );

  it.each([4, 5])(
    'holds an HTTP 422 edit with the new title and returned category %i in SQLite (WRITE-07)',
    async (category) => {
      const { transport, page, checkResubmission } = await openLinuxDoEdit();
      const title = '需要核对的新版标题';
      await fireEvent.changeText(page.view.getByLabelText('帖子标题'), title);
      await actAndWait(() => page.controller.changeCategory('5'));
      transport.respond(() =>
        Response.json({ basic_topic: { id: 123, title, category_id: category }, errors: ['保存失败'] }, { status: 422 })
      );
      await checkResubmission(
        { title, categoryId: '5', edit: { original: { title: transport.state.title, categoryId: '4' } } },
        ['/t/-/123.json']
      );
    }
  );

  it.each(['title', 'body', 'both', 'body-after-title'] as const)(
    'retains a linux.do edit in SQLite when the site echoes the previous %s (WRITE-07)',
    async (field) => {
      const { transport, page, bridge, checkResubmission } = await openLinuxDoEdit();
      const original = { title: transport.state.title, body: transport.state.body };
      const title = field === 'body' ? original.title : '待核对的新标题';
      const body = field === 'title' ? original.body : '应完整保留到本机数据库的新正文';
      if (title !== original.title) await fireEvent.changeText(page.view.getByLabelText('帖子标题'), title);
      if (body !== original.body) await bridge.emitUserEdit(body);
      transport.respond((path) => {
        if (path === '/t/-/123.json')
          return field === 'body-after-title'
            ? undefined
            : Response.json({ basic_topic: { id: 123, title: original.title } });
        return Response.json({ post: { id: 789, topic_id: 123, post_number: 1, raw: original.body } });
      });
      await checkResubmission(
        { title, body, edit: { original: { ...original, ...(field === 'body-after-title' && { title }) } } },
        [
          ...(field === 'body' ? [] : ['/t/-/123.json']),
          ...(field === 'body' || field === 'body-after-title' ? ['/posts/789.json'] : [])
        ]
      );
    }
  );

  it('retains a linux.do category move when the topic still belongs to the previous category (WRITE-07)', async () => {
    const { transport, page, checkResubmission } = await openLinuxDoEdit();
    await actAndWait(() => page.controller.changeCategory('5'));
    transport.respond(() => Response.json({ basic_topic: { id: 123, title: transport.state.title } }));
    await checkResubmission({ categoryId: '5', edit: { original: { categoryId: '4' } } }, ['/t/-/123.json']);
  });

  it.each([...timeoutReceipts, { status: 499, receipt: { success: true, errors: ['upstream timeout'] } }])(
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
      const { transport, identity, closeEditor, page, submit } = await openLinuxDoEdit();
      await act(() => {
        page.controller.change((draft) => ({ ...draft, title: '本稿新标题', body: '本稿新正文内容' }));
      });
      // First request fails after dispatch -> 1 remote write and durable unknown receipt for THIS draft.
      transport.respond(() => {
        throw new Error('connection lost');
      });
      await submit();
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
        expect(closeEditor).toHaveBeenCalledTimes(1);
        expect(page.controller.error).toBe('');
      } else {
        expect(closeEditor).not.toHaveBeenCalled();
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
      const { transport, identity, runtime } = createEditSession();
      const fields = { title: '受保护的本页标题', body: '受保护的本页正文' };
      const { draft: localDraft, file } = await seedEditedLocalDraft(
        'nodeseek',
        transport,
        identity,
        fields,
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
        const otherPage = await mountEdit(runtime);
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

      const page = await mountEdit(runtime);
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
          ...fields,
          attachments: [file]
        });
      } finally {
        releaseOtherSending.resolve();
        if (otherSubmitting) await act(async () => otherSubmitting);
      }
    }
  );
});
