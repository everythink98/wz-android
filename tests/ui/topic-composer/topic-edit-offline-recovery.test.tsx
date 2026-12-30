import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { focusManager } from '@tanstack/react-query';
import { useLayoutEffect, useState } from 'react';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { clearTopicDraftTables } from './composerSqlite';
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
import { AppDialogHost } from '@/ui/controls/AppDialogHost';
import { act, fireEvent, render as renderWithStyle, waitFor } from '../render';
import { actStart, actAndWait, actResolveAndWait } from '../../helpers/actAndWait';
import { QueryTestWrapper } from '../QueryTestWrapper';
import { composerHostMessages, initialDocumentJson } from '../composerHostMessages';
import {
  challengeResponse,
  createComposerRuntime,
  createTestAttachment,
  expectReadRecovery,
  loadTopicEditContextForSource,
  mockAlertPress,
  setAppFocused
} from './composerTestHelpers';
import { webViewMessage } from '../../helpers/nativeEvents';

function render(element: Parameters<typeof renderWithStyle>[0]) {
  return renderWithStyle(element, { wrapper: QueryTestWrapper });
}

jest.mock('react-native-reanimated', () =>
  require('../reanimatedMock').createReanimatedMock({
    plainComponents: true,
    sharedValue: 'setter',
    directRunners: true,
    noopReaction: true,
    overrides: { useAnimatedStyle: (factory: () => unknown) => factory() }
  })
);

const mockExistingFiles = new Set<string>();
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

jest.mock('expo-sqlite', () => require('./composerSqlite').composerSqlite());

let sequence = 0;
const nextAccountId = (base = 70000) => String(base + ++sequence);

type Controller = ReturnType<typeof useTopicComposerController>;

function ComposerTestHost({
  runtime,
  intent,
  active = true,
  closeEditor = jest.fn(),
  onController
}: {
  runtime: TopicComposerRouteRuntimeValue;
  intent: TopicComposerIntent;
  active?: boolean;
  closeEditor?: () => void;
  onController: (controller: Controller) => void;
}) {
  const controller = useTopicComposerController({
    runtime,
    intent,
    active,
    isRouteFocused: () => active,
    onPosted: jest.fn(),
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
  const initial = initialDocumentJson(webView).parsed as BridgeMessage | null;
  const state = {
    documentEpoch: initial?.payload?.documentEpoch ?? 0,
    markdown: initial?.payload?.markdown ?? '',
    mode: (initial?.payload?.mode ?? 'source') as 'rich' | 'source',
    readOnly: Boolean(initial?.payload?.readOnly),
    revision: 0,
    snapshotReady: Promise.resolve(),
    messages: [] as BridgeMessage[]
  };
  const snapshot = () => ({
    revision: state.revision,
    markdown: state.markdown,
    mode: state.mode,
    isEmpty: !state.markdown.trim(),
    validationIssues: [],
    pendingNodeSeekPolls: []
  });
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
      const { documentEpoch } = state;
      const { requestId } = parsed.payload;
      void state.snapshotReady.then(() => reply('SNAPSHOT', { documentEpoch, requestId, snapshot: snapshot() }));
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
    emitUserEdit(markdown: string, pending = false) {
      state.markdown = markdown;
      state.revision += 1;
      if (pending) {
        const { documentEpoch, revision, mode } = state;
        return fireEvent(
          webView,
          'message',
          webViewMessage({
            type: 'STATE_CHANGED',
            payload: { documentEpoch, revision, mode, isEmpty: !markdown, canUndo: true, canRedo: false }
          })
        );
      }
      return fireEvent(
        webView,
        'message',
        webViewMessage({
          type: 'SNAPSHOT',
          payload: {
            documentEpoch: state.documentEpoch,
            snapshot: snapshot()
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

async function beginSave(draft: TopicDraft) {
  const attempt = {
    id: 'save-' + draft.id,
    source: draft.source,
    identityKey: draft.identityKey,
    target: 'edit:123',
    draftId: draft.id,
    revision: draft.revision,
    startedAt: Date.now(),
    status: 'sending'
  } as const;
  await topicDraftStore.beginTopicSubmissionAttempt(attempt);
  return attempt;
}

async function leaveUnconfirmed(draft: TopicDraft) {
  const attempt = await beginSave(draft);
  expect(
    await topicDraftStore.settleTopicSubmissionAttempt(attempt, { status: 'unknown', message: '等待原站确认' })
  ).toMatchObject({ status: 'unknown' });
  return attempt;
}

function createEditSession(source: TopicCreationSource = 'nodeseek') {
  const accountId = nextAccountId();
  const transport = createTopicEditTransport(source, accountId);
  const identity = `${source}:${accountId}`;
  const runtime = createComposerRuntime({ accountId, fetcher: transport.fetcher });
  return { accountId, transport, identity, runtime };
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
  return { transport, runtime, page, bridge, checkResubmission };
}

beforeEach(async () => {
  await AsyncStorage.clear();
  mockExistingFiles.clear();
  clearTopicDraftTables();
});

afterEach(() => {
  focusManager.setFocused(undefined);
  jest.restoreAllMocks();
});

describe('Offline drafts and publication receipts', () => {
  it.each(['nodeseek', 'linuxdo', 'yaohuo'] as const)(
    'loads %s edit rules once on entry and refreshes them on request or session change (WRITE-07)',
    async (source) => {
      const { accountId, runtime, transport } = createEditSession(source);
      const read = jest.spyOn(runtime, 'getTopicEditContext');
      const page = await mountEdit(runtime, source);
      await waitFor(() => expect(page.controller.context?.source).toBe(source));
      const initial = page.controller.editContext;
      expect(initial?.original.body).toBe(transport.state.body);
      expect(read).toHaveBeenCalledTimes(1);

      transport.state.body = '更新后的正文';
      await act(() => page.controller.reloadContext());
      await waitFor(() => expect(page.controller.context?.source).toBe(source));
      expect(page.controller.editContext?.original.body).toBe(transport.state.body);
      expect(read).toHaveBeenCalledTimes(2);

      const next = createComposerRuntime({
        accountId,
        fetcher: transport.fetcher,
        sessionEpochs: { ...runtime.sessionEpochs, [source]: runtime.sessionEpochs[source] + 1 }
      });
      const bridge = await page.attachBridge();
      jest.spyOn(next, 'getTopicEditContext').mockRejectedValueOnce(new Error('网络连接失败'));
      await page.rerender(next);
      await waitFor(() => expect(page.controller.contextError).toContain('网络连接失败'));
      expect(bridge.state.readOnly).toBe(true);
      expect(page.view.getByLabelText('帖子标题')).toBeDisabled();
      await page.retryRules();
      await waitFor(() => expect(page.controller.context?.source).toBe(source));
      expect(bridge.state.readOnly).toBe(false);
      expect(transport.writes()).toHaveLength(0);
    }
  );

  it('retries a rejected local draft write from the screen and removes the retry action after success', async () => {
    const accountId = nextAccountId();
    const runtime = createComposerRuntime({ accountId, fetcher: createTopicProofTransport('success').fetcher });
    const page = await mountPage({ kind: 'create', initialSource: 'nodeseek' }, runtime);
    try {
      const bridge = await page.attachBridge();
      jest.spyOn(topicDraftStore, 'saveTopicDraft').mockRejectedValueOnce(new Error('磁盘不可写'));
      await bridge.emitUserEdit('尚未保存的内容');
      await waitFor(() => expect(page.controller.saveStatus).toContain('磁盘不可写'));
      expect(await loadTopicDraft('nodeseek', 'nodeseek:' + accountId)).toBeNull();
      await fireEvent.press(page.view.getByLabelText('重试保存草稿'));
      await waitFor(() => expect(page.controller.saveStatus).toBe('已保存到本机'));
      expect(page.view.queryByLabelText('重试保存草稿')).toBeNull();
      expect((await loadTopicDraft('nodeseek', 'nodeseek:' + accountId))?.body).toBe('尚未保存的内容');
    } finally {
      await page.unmount();
    }
  });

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

  it.each(['leave', 'stay', 'switch', 'discard', 'retry', 'reloading'] as const)(
    'checks consent for %s before the topic WebView becomes ready',
    async (action) => {
      const accountId = nextAccountId();
      const transport = createTopicProofTransport('success');
      const runtime = createComposerRuntime({ accountId, fetcher: transport.fetcher });
      const page = await mountPage({ kind: 'create', initialSource: 'nodeseek' }, runtime);
      const webView = await page.view.findByTestId('structured-composer-webview');
      expect(initialDocumentJson(webView).parsed?.type).toBe('INIT');
      const original = page.controller.draft!.id;
      await act(() => page.controller.change((draft) => ({ ...draft, title: '已经确认的标题' })));
      if (action === 'reloading') {
        await fireEvent(webView, 'renderProcessGone', { nativeEvent: { didCrash: true } });
        await fireEvent.press(page.view.getByRole('button', { name: '重载编辑器' }));
        expect(initialDocumentJson(page.view.getByTestId('structured-composer-webview')).parsed).toBeNull();
      }
      const dialogs = await render(<AppDialogHost />);
      if (action === 'discard') {
        const { pending } = await actStart(() => page.controller.discard());
        expect(dialogs.getByText('丢弃当前草稿')).toBeTruthy();
        expect(dialogs.getByRole('button', { name: '取消' })).toBeEnabled();
        await fireEvent.press(dialogs.getByRole('button', { name: '丢弃' }));
        await actAndWait(() => pending);
        expect(page.controller.draft?.id).not.toBe(original);
        return;
      }

      jest.useFakeTimers();
      try {
        const { leave, switchSource, retryDraft } = page.controller;
        const { pending } = await actStart(() =>
          ({ leave, stay: leave, reloading: leave, switch: () => switchSource('linuxdo'), retry: retryDraft })[action]()
        );
        expect(dialogs.queryByTestId('app-dialog')).toBeNull();
        const requests = composerHostMessages(page.view).filter((message) => message.type === 'REQUEST_SNAPSHOT');
        expect(requests).toHaveLength(action === 'reloading' ? 0 : 1);
        await actAndWait(() => jest.advanceTimersByTimeAsync(1500));
        if (action === 'reloading') {
          expect(dialogs.queryByTestId('app-dialog')).toBeNull();
        } else {
          expect(dialogs.getByText('无法确认最新正文')).toBeTruthy();
          expect(dialogs.getByText(/继续将使用已确认的本机草稿/)).toBeTruthy();
          const name = action === 'stay' ? '留在编辑器' : '使用已确认草稿继续';
          await fireEvent.press(dialogs.getByRole('button', { name }));
        }
        const result = await act(async () => pending);
        if (action === 'leave' || action === 'reloading') expect(result).toBe(true);
        if (action === 'stay') {
          expect(result).toBe(false);
          expect(page.controller.draft).toMatchObject({ id: original, title: '已经确认的标题' });
          return;
        }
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
      const save = topicDraftStore.saveTopicDraft;
      jest.spyOn(topicDraftStore, 'saveTopicDraft').mockImplementationOnce(async (...args) => {
        await storage.promise;
        return save(...args);
      });
      await act(() => {
        pending = action === 'leave' ? page.controller.leave() : page.controller.switchSource('nodeseek');
      });
      await waitFor(() => expect(bridge.state.readOnly).toBe(true));
      expect(page.controller.draft?.body).toBe('保留这段');
    } finally {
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
    await leaveUnconfirmed(draft);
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
    const localSave = jest.spyOn(topicDraftStore, 'saveTopicDraft').mockClear();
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
    expect(localSave).not.toHaveBeenCalled();
    expect(transport.writes()).toHaveLength(0);
  });

  it('restores the current Yaohuo UBB after an offline start without overwriting the saved draft', async () => {
    const source = 'yaohuo';
    const body = '妖火旧草稿正文';
    const remoteBody = '原站[b]新正文[/b]';
    const { page, transport, identity, olderDraft, setOffline } = await openOfflineEdit({
      source,
      body,
      remoteBody,
      remoteTitle: '原站更新标题'
    });
    const local = { id: olderDraft.id, revision: 0, body };
    expect(page.view.getByRole('button', { name: '保存修改' })).toBeDisabled();
    const bridge = await page.attachBridge();
    expect(bridge.state).toMatchObject({ markdown: body, readOnly: true });
    setOffline(false);
    await page.retryRules();
    await waitFor(() => expect(page.controller.editContext?.original.body).toBe(remoteBody));
    await waitFor(() => expect(page.controller.saveStatus).toBe('已载入原站最新内容'));
    expect(bridge.state).toMatchObject({ markdown: remoteBody, readOnly: false });
    expect(page.controller.draft).toMatchObject({
      id: olderDraft.id,
      revision: 0,
      body: remoteBody,
      edit: { original: { body: remoteBody } }
    });
    expect(page.view.getByLabelText('帖子标题').props.value).toBe('原站更新标题');
    expect(page.view.getByLabelText('帖子标题').props.editable).toBe(true);
    await actAndWait(() => page.controller.flush());
    expect(await loadTopicDraft(source, identity, 'edit:123')).toMatchObject(local);
    expect(transport.writes()).toHaveLength(0);
  });

  it('recovers an untouched offline draft after a different draft no longer has an unresolved receipt', async () => {
    let pending!: TopicSubmissionAttempt;
    let stored!: TopicDraft;
    const { page, transport, identity, setOffline } = await openOfflineEdit({
      remoteBody: '另一页回执结束后的原站正文',
      beforeMount: async ({ identity: id, olderDraft, editContext }) => {
        pending = await leaveUnconfirmed(olderDraft);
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
    expect(
      await topicDraftStore.settleTopicSubmissionAttempt(pending, { status: 'saved', message: '已确认' })
    ).toMatchObject({ status: 'saved' });
    const localSave = jest.spyOn(topicDraftStore, 'saveTopicDraft').mockClear();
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
    expect(localSave).not.toHaveBeenCalled();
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
      const localSave = jest.spyOn(topicDraftStore, 'saveTopicDraft').mockClear();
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
      expect(localSave).not.toHaveBeenCalled();
      expect(transport.writes()).toHaveLength(0);
    } finally {
      releaseReader.resolve();
    }
  });

  it('keeps title and WebView input made during offline recovery and blocks the conflicting save', async () =>
    withPendingEditRetry(async ({ page, transport, identity, olderDraft, bridge, expectConflict }) => {
      const input = { title: '重试期间输入的标题', body: '重试期间输入的正文' };
      await act(() => page.controller.change((draft) => ({ ...draft, title: input.title })));
      await bridge.emitUserEdit(input.body);
      await expectConflict(input.body);
      expect(page.controller.draft).toMatchObject({ id: olderDraft.id, ...input });
      expect(page.view.getByRole('button', { name: '核对原站最新内容' })).toBeTruthy();
      await actAndWait(() => page.controller.submit());
      expect(page.controller.attempt?.status).toBe('conflict');
      expect(transport.writes()).toHaveLength(0);
      expect(await loadTopicDraft('nodeseek', identity, 'edit:123')).toMatchObject(input);
    }, '原站更新标题'));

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
      const localSave = jest.spyOn(topicDraftStore, 'saveTopicDraft').mockClear();

      await expectConflict('旧草稿正文', '其他页面更新');
      expect(page.controller.saveStatus).toContain('其他页面更新');
      expect(localSave).not.toHaveBeenCalled();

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
      const localSave = jest.spyOn(topicDraftStore, 'saveTopicDraft').mockClear();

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
      expect(localSave).not.toHaveBeenCalled();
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
    jest
      .spyOn(topicDraftStore, 'readTopicDraftAndAttempt')
      .mockRejectedValueOnce(new Error('storage read unavailable'));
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
    jest
      .spyOn(topicDraftStore, 'readTopicDraftAndAttempt')
      .mockRejectedValueOnce(new Error('storage read unavailable'));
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

  it.each(['acknowledged', 'saved'] as const)(
    'retires another draft’s %s receipt without losing local changes',
    async (settlement) => {
      const { transport, identity, runtime } = createEditSession();
      const { draft: previous } = await seedEditedLocalDraft('nodeseek', transport, identity, {
        title: '已丢弃的旧稿'
      });
      const pendingAttempt = await leaveUnconfirmed(previous);
      expect(
        await topicDraftStore.discardTopicDraft('nodeseek', identity, previous.id, previous.revision, 'edit:123')
      ).toBe(true);
      const fields = { title: '本页保留的标题', body: '本页保留的正文内容' };
      const { draft, file } = await seedEditedLocalDraft('nodeseek', transport, identity, fields, 'keep-on-refocus');
      const expected = { id: draft.id, ...fields, attachments: [file] };

      const closeEditor = jest.fn();
      const page = await mountEdit(runtime, 'nodeseek', closeEditor);
      await waitFor(() => expect(page.controller.editContext).not.toBeNull());
      const bridge = await page.attachBridge();
      expect(page.controller.attempt).toMatchObject({
        id: pendingAttempt.id,
        draftId: previous.id,
        status: 'unknown'
      });
      expect(page.view.getByText('上次保存结果尚未确认，请先到原站核对。')).toBeTruthy();
      expect(page.view.getByRole('button', { name: '保存修改' })).toBeDisabled();

      await actAndWait(() => page.controller.submit());
      expect(transport.writes()).toHaveLength(0);
      if (settlement === 'acknowledged') await page.rerender(undefined, false);
      else {
        await setAppFocused(false);
        await page.rerender({ ...runtime, appActive: false });
      }

      if (settlement === 'acknowledged') {
        expect(
          await topicDraftStore.acknowledgeTopicSubmissionAttempt('nodeseek', identity, pendingAttempt.id, 'edit:123')
        ).toBe(true);
      } else {
        expect(
          await topicDraftStore.settleTopicSubmissionAttempt(pendingAttempt, { status: 'saved', message: '已保存' })
        ).toMatchObject({ status: 'saved' });
        await setAppFocused(true);
      }
      await page.rerender();

      await waitFor(() => expect(page.controller.attempt).toBeNull());
      expect(page.view.queryByText('上次保存结果尚未确认，请先到原站核对。')).toBeNull();
      expect(page.view.getByRole('button', { name: '保存修改' })).not.toBeDisabled();
      expect(page.controller.draft).toMatchObject({ ...expected, revision: 1 });
      expect(bridge.state.markdown).toBe(fields.body);
      expect(closeEditor).not.toHaveBeenCalled();
      expect(await loadTopicDraft('nodeseek', identity, 'edit:123')).toMatchObject(expected);
      expect(transport.writes()).toHaveLength(0);
    }
  );

  it.each<{ status: number; receipt: object; echo?: boolean; rejected?: boolean }>([
    { status: 200, receipt: { errors: ['upstream timeout'] } },
    { status: 499, receipt: { error: 'upstream timeout' } },
    { status: 401, receipt: { errors: ['写入失败'] }, echo: true },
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

  it('prevents a duplicate title change when the second write echoes the old body', async () => {
    const { transport, page, bridge, checkResubmission } = await openLinuxDoEdit();
    const title = '待核对的新标题';
    const body = '应完整保留到本机数据库的新正文';
    const previous = transport.state.body;
    await fireEvent.changeText(page.view.getByLabelText('帖子标题'), title);
    await bridge.emitUserEdit(body);
    transport.respond((path) =>
      path === '/posts/789.json'
        ? Response.json({ post: { id: 789, topic_id: 123, post_number: 1, raw: previous } })
        : undefined
    );
    await checkResubmission({ title, body, edit: { original: { title, body: previous } } }, [
      '/t/-/123.json',
      '/posts/789.json'
    ]);
  });

  it('retains a linux.do category move when the topic still belongs to the previous category (WRITE-07)', async () => {
    const { transport, page, checkResubmission } = await openLinuxDoEdit();
    await actAndWait(() => page.controller.changeCategory('5'));
    transport.respond(() => Response.json({ basic_topic: { id: 123, title: transport.state.title } }));
    await checkResubmission({ categoryId: '5', edit: { original: { categoryId: '4' } } }, ['/t/-/123.json']);
  });

  const typed = '用户正在输入的正文';
  it('waits for the document before applying an early default category', async () => {
    const runtime = createComposerRuntime({
      accountId: nextAccountId(),
      fetcher: createTopicProofTransport('success').fetcher
    });
    const read = runtime.getLinuxDoTopicCreationContext;
    runtime.getLinuxDoTopicCreationContext = async (options) => ({
      ...(await read(options)),
      defaultCategoryId: '5',
      categories: [{ id: '5', name: '反馈', template: '反馈模板' }]
    });
    const page = await mountPage({ kind: 'create', initialSource: 'linuxdo' }, runtime);
    await waitFor(() => expect(page.controller.context?.source).toBe('linuxdo'));
    const bridge = await page.attachBridge();
    await waitFor(() => expect(page.controller.draft?.categoryId).toBe('5'));
    expect(bridge.state.markdown).toBe('反馈模板');
  });

  it.each([true, false])('reconciles a different submission from another editor (local input=%s)', async (dirty) => {
    const { transport, identity, runtime } = createEditSession('linuxdo');
    const { draft } = await seedEditedLocalDraft('linuxdo', transport, identity, { body: '第一份正文内容' });
    const prior = await leaveUnconfirmed(draft);
    const page = await mountEdit(runtime, 'linuxdo');
    await waitFor(() => expect(page.controller.attempt?.status).toBe('unknown'));
    const bridge = await page.attachBridge();
    await page.rerender(undefined, false);
    await topicDraftStore.acknowledgeTopicSubmissionAttempt('linuxdo', identity, prior.id, 'edit:123');
    const title = '另一页已保存的标题';
    const updated = { ...draft, revision: 2, title };
    expect(await saveTopicDraft(updated, 1)).toBe(true);
    const second = { ...prior, id: 'other-save', revision: 2 };
    await topicDraftStore.beginTopicSubmissionAttempt(second);
    await topicDraftStore.settleTopicSubmissionAttempt(second, {
      status: 'saved',
      message: '已保存',
      confirmed: { title, body: draft.body }
    });
    const pause = Promise.withResolvers<void>();
    const read = topicDraftStore.readTopicSubmissionAttempt;
    jest.spyOn(topicDraftStore, 'readTopicSubmissionAttempt').mockImplementationOnce(async (...args) => {
      await pause.promise;
      return read(...args);
    });
    await page.rerender();
    if (dirty) await bridge.emitUserEdit(typed, true);
    await act(() => pause.resolve());
    await waitFor(() => expect(page.controller.draft?.title).toBe(title));
    expect(page.controller.attempt?.status).not.toBe('unknown');
    expect(page.controller.draft?.body).toBe(dirty ? typed : draft.body);
    if (dirty) {
      await waitFor(() => expect(page.controller.saveStatus).toBe('已保存到本机'));
      expect(await loadTopicDraft('linuxdo', identity, 'edit:123')).toMatchObject({ title, body: typed });
    }
    expect(transport.writes()).toHaveLength(0);
  });
  it.each([
    { scenario: 'pending input', body: typed, categoryId: '5' },
    { scenario: 'synced input', body: typed, categoryId: '5' },
    { scenario: 'empty body', body: '反馈模板', categoryId: '5' },
    { scenario: 'forbidden category', body: '', categoryId: '' }
  ])(
    'saves the visible document before leaving a covered page when rules arrive late with $scenario',
    async ({ scenario, body, categoryId }) => {
      const canCreate = scenario !== 'forbidden category';
      const transport = createTopicProofTransport('success');
      const accountId = nextAccountId();
      const runtime = createComposerRuntime({ accountId, fetcher: transport.fetcher });
      const read = runtime.getLinuxDoTopicCreationContext;
      const pause = Promise.withResolvers<void>();
      runtime.getLinuxDoTopicCreationContext = async (options) => {
        await pause.promise;
        return {
          ...(await read(options)),
          defaultCategoryId: '5',
          categories: [{ id: '5', name: '反馈', template: '反馈模板', canCreate }]
        };
      };
      const page = await mountPage({ kind: 'create', initialSource: 'linuxdo' }, runtime);
      const bridge = await page.attachBridge();
      const title = '正在编辑的标题';
      await fireEvent.changeText(page.view.getByLabelText('帖子标题'), title);
      await actAndWait(() => page.controller.flush());
      if (body === typed) await bridge.emitUserEdit(typed, scenario === 'pending input');
      await actResolveAndWait(pause, () => pause.promise);
      await waitFor(() => expect(page.controller.context?.source).toBe('linuxdo'));
      await waitFor(() => expect(page.controller.draft?.categoryId).toBe(categoryId));
      expect(bridge.state.markdown).toBe(body);
      await page.rerender(undefined, false);
      expect(await act(async () => await page.controller.leave())).toBe(true);
      expect(await loadTopicDraft('linuxdo', 'linuxdo:' + accountId)).toMatchObject({ title, body, categoryId });
    }
  );

  it.each([true, false])(
    'merges a saved revision without losing later input on return (pending=%s)',
    async (pending) => {
      const { transport, identity, runtime } = createEditSession('linuxdo');
      const { draft } = await seedEditedLocalDraft('linuxdo', transport, identity, {
        title: '本稿新标题',
        body: '本稿新正文内容'
      });
      const attempt = await beginSave(draft);
      const closeEditor = jest.fn();
      const page = await mountEdit(runtime, 'linuxdo', closeEditor);
      await waitFor(() => expect(page.controller.attempt?.status).toBe('sending'));
      const bridge = await page.attachBridge();
      expect(bridge.state.readOnly).toBe(false);
      const body = '保留还没来得及同步的最新输入';
      await bridge.emitUserEdit(body, pending);
      if (!pending) await actAndWait(() => page.controller.flush());
      await page.rerender(undefined, false);
      await topicDraftStore.settleTopicSubmissionAttempt(attempt, {
        status: 'saved',
        message: '保存成功',
        confirmed: { title: draft.title, body: draft.body }
      });
      await page.rerender();
      await waitFor(() => expect(page.controller.attempt?.status).toBe('saved'));
      expect(closeEditor).not.toHaveBeenCalled();
      expect(page.controller.draft?.body).toBe(body);
      expect(page.controller.draft?.edit?.original.title).toBe(draft.title);
      expect((await loadTopicDraft('linuxdo', identity, 'edit:123'))?.body).toBe(body);
    }
  );

  it.each(['saved', 'rejected', 'conflict', 'partial', 'unknown'] as const)(
    'reconciles the current edit on refocus after another page reports %s',
    async (status) => {
      const { transport, identity, runtime } = createEditSession('linuxdo');
      const { draft } = await seedEditedLocalDraft('linuxdo', transport, identity, {
        title: '本稿新标题',
        body: '本稿新正文内容'
      });
      let attempt = await beginSave(draft);
      const closeEditor = jest.fn();
      const page = await mountEdit(runtime, 'linuxdo', closeEditor);
      await waitFor(() => expect(page.controller.attempt?.status).toBe('sending'));
      await page.attachBridge();
      expect(page.view.getByRole('button', { name: '保存修改' })).toBeDisabled();
      await page.rerender(undefined, false);
      if (status === 'unknown') {
        await topicDraftStore.settleTopicSubmissionAttempt(attempt, { status: 'rejected', message: '已拒绝' });
        attempt = { ...attempt, id: 'replacement' };
        await topicDraftStore.beginTopicSubmissionAttempt(attempt);
      }
      const receipt = await topicDraftStore.settleTopicSubmissionAttempt(attempt, {
        status,
        message: '本稿结算:' + status,
        ...(status === 'partial' ? { confirmed: { title: draft.title } } : {})
      });
      expect(receipt?.status).toBe(status);
      await page.rerender();

      await waitFor(() => expect(page.controller.attempt?.status).toBe(status));
      expect(page.controller.attempt?.id).toBe(attempt.id);
      if (status === 'saved') {
        expect(closeEditor).toHaveBeenCalledTimes(1);
        expect(page.controller.error).toBe('');
      } else {
        expect(closeEditor).not.toHaveBeenCalled();
        expect(page.controller.error).toContain(`本稿结算:${status}`);
        if (status === 'unknown') {
          expect(page.view.getByRole('button', { name: '原站已保存' })).toBeEnabled();
          expect(page.view.getByRole('button', { name: '保存修改' })).toBeDisabled();
        }
        if (status === 'partial') {
          expect(page.controller.draft?.edit?.original.title).toBe('本稿新标题');
          expect(page.controller.draft?.body).toBe('本稿新正文内容');
        }
      }
      expect(transport.writes()).toHaveLength(0);
    }
  );

  it('locks the submitted document in flight and reconciles a lost receipt on refocus without resending', async () => {
    const accountId = nextAccountId();
    const transport = createTopicProofTransport('success');
    const posts: string[] = [];
    const response = Promise.withResolvers<Response>();
    const fetcher: Fetcher = async (url, init) => {
      if (init?.method === 'POST' && !url.endsWith('/session/csrf')) {
        prepareRequestToSend(init);
        posts.push(JSON.parse(String(init.body)).content);
        return response.promise;
      }
      return transport.fetcher(url, init);
    };
    const runtime = createComposerRuntime({ accountId, fetcher });
    const identity = `nodeseek:${accountId}`;
    const page = await mountPage({ kind: 'create', initialSource: 'nodeseek' }, runtime);
    await waitFor(() => expect(page.controller.context?.source).toBe('nodeseek'));
    const bridge = await page.attachBridge();
    await act(() => {
      page.controller.change((draft) => ({
        ...draft,
        title: '新主题标题测试',
        categoryId: 'tech'
      }));
    });
    await bridge.emitUserEdit('原有正文，长度足够通过校验。');
    const body = '点击发布前刚输入的最新正文，长度足够通过校验。';
    await bridge.emitUserEdit('正在输入，还没收到自动保存', true);
    const delivery = Promise.withResolvers<void>();
    bridge.state.snapshotReady = delivery.promise;
    await fireEvent.press(page.view.getByRole('button', { name: '发布' }));
    try {
      // An autosave can arrive while the WebView waits for the IME to finish composing.
      await bridge.emitUserEdit('正在输入，自动保存的中间版本');
      await bridge.emitUserEdit(body, true);
      await act(() => delivery.resolve());
      await waitFor(() => expect(posts).toEqual([body]));
      expect(bridge.state.readOnly).toBe(true);
      expect(page.view.getByRole('button', { name: '发布' })).toBeDisabled();
    } finally {
      await act(() => response.reject(new Error('connection lost')));
    }
    await waitFor(() => expect(page.controller.attempt?.status).toBe('unknown'));
    expect(bridge.state.readOnly).toBe(false);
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
    ).toMatchObject({ status: 'posted', result: { topic: { id: '999' } } });

    await page.rerender();

    await waitFor(() => expect(page.controller.attempt?.status).toBe('posted'));
    expect(page.controller.draft?.id).not.toBe(originalDraftId);
    expect(page.controller.draft?.body).toBe('');
    expect(page.controller.error).toBe('');
    expect(posts).toEqual([body]);
  });

  it.each(['sending', 'unknown', 'read-failure'] as const)(
    'keeps the edit protected after refocusing with %s',
    async (outcome) => {
      const { transport, identity, runtime } = createEditSession();
      const { draft } = await seedEditedLocalDraft(
        'nodeseek',
        transport,
        identity,
        { title: '受保护的本页标题', body: '受保护的本页正文' },
        'protected-file'
      );
      const attempt = outcome === 'sending' ? await beginSave(draft) : await leaveUnconfirmed(draft);
      const status = outcome === 'sending' ? 'sending' : 'unknown';
      const page = await mountEdit(runtime);
      try {
        await waitFor(() => expect(page.controller.attempt?.status).toBe(status));
        await page.attachBridge();
        await page.rerender(undefined, false);
        if (outcome === 'read-failure')
          jest
            .spyOn(topicDraftStore, 'readTopicSubmissionAttempt')
            .mockRejectedValueOnce(new Error('storage read unavailable'));
        await page.rerender();
        await actAndWait(() => page.controller.submit());
        expect(transport.writes()).toHaveLength(0);
        expect(page.controller.attempt?.status).toBe(status);
        expect(page.controller.draft).toMatchObject({
          id: draft.id,
          title: draft.title,
          body: draft.body,
          attachments: draft.attachments
        });
        expect(page.view.getByRole('button', { name: '保存修改' })).toBeDisabled();
      } finally {
        if (outcome === 'sending')
          await topicDraftStore.settleTopicSubmissionAttempt(attempt, { status: 'unknown', message: '等待核对' });
      }
    }
  );
});
