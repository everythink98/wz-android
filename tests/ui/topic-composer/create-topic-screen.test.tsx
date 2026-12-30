import * as topicDraftStore from '@/platform/persistence/topicDrafts';
import { createTestTopic } from '../../helpers/topicFixtures';
import { readyToolbar } from '../../helpers/composerToolbar';
import { createTestSiteSessionViewModel } from '../../helpers/accountSessions';
import { nativeHostMocks, presetNativeTag } from '../nativeHostMocks';
import { initialDocumentJson, postedMessages } from '../composerHostMessages';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { NavigationContainer, StackActions } from '@react-navigation/native';
import * as DocumentPicker from 'expo-document-picker';
import {
  TopicComposerRouteRuntimeProvider,
  type TopicComposerRouteRuntimeValue
} from '@/features/topic-composer/TopicComposerRouteRuntime';
import { createComposerRuntime, seedSettledSubmissionAttempt } from './composerTestHelpers';
import { clearTopicDraftTables } from './composerSqlite';
import { createTopicProofTransport } from '../../helpers/topicCreationTransport';
import { createTopicEditTransport } from '../../helpers/topicEditingTransport';
import { prepareRequestToSend } from '@/platform/network/request';
import { loadTopicDraft, saveTopicDraft } from '@/platform/persistence/topicDrafts';
import { mockUploadReceipt } from '../../helpers/uploadReceipt';
import { NotificationOpenGuardContext, notificationOpenAction } from '@/ui/navigation/appRouteActions';
import { UserRoute } from '@/features/user/UserRoute';
import { UserRouteRuntimeProvider } from '@/features/user/UserRouteRuntime';
import { userActivityFixture } from '../user/userActivityFixture';
import { createUserActivityResponse, laneFor } from '../../fixtures/userActivityEvidence';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { cleanup } from '@testing-library/react-native';
import { actStart, actAndWait } from '../../helpers/actAndWait';
import { createRef, useRef, useState, type ComponentProps, type Ref } from 'react';
import { Dimensions, StatusBar as NativeStatusBar, StyleSheet, Text } from 'react-native';
import * as ReactNative from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { KeyboardState } from 'react-native-keyboard-controller';
import { navigationRef } from '@/app/appNavigation';
import { useAppDeepLinkNavigation } from '@/app/useAppDeepLinkNavigation';
import { TopicComposerRoute } from '@/features/topic-composer/TopicComposerRoute';
import { TopicComposerScreen } from '@/features/topic-composer/TopicComposerScreen';
import {
  emptyTopicDraft,
  type TopicCreationContext,
  type TopicCreationSource,
  type TopicDraft,
  type TopicDraftAttachment,
  type TopicEditContext,
  type TopicTagSearchResult
} from '@/domain/forum/topicComposer';
import {
  createAccountSessionSnapshot,
  createAccountSessionViewModel,
  type SiteSessionViewModels
} from '@/domain/session/siteSessionState';
import type { StructuredReplyComposer, StructuredReplyComposerHandle } from '@/ui/composer/StructuredReplyComposer';

import type { ComposerHostMessage } from '@/ui/composer/structuredComposerBridge';
import { createEmptyReaderData } from '@/domain/reader/readerData';
import type { NotificationOpenGuard, RootStackParamList } from '@/ui/navigation/appRouteTypes';
import { ReaderStyleProvider } from '@/ui/theme/ReaderStyleProvider';
import { resolveReaderStyleSettings, createTheme } from '@/ui/theme/tokens';
import { focusManager } from '@tanstack/react-query';
import { act, fireEvent, render, waitFor, within } from '../render';
import { QueryTestWrapper } from '../QueryTestWrapper';
import { hostCommand, latestKeyboardHide, sendEditorMessage, snapshotRequest } from '../topic/composerEvents';
import { nonEmptyRichSnapshot } from '../topic/replySnapshot';
import { expectLabels, expectNoLabels, expectNoTexts, expectTexts } from '../checks';

type Controller = ComponentProps<typeof TopicComposerScreen>['controller'];
const ComposerStack = createNativeStackNavigator<RootStackParamList>();
jest.mock('expo-sqlite', () => require('./composerSqlite').composerSqlite());
jest.mock('expo-document-picker', () => ({ getDocumentAsync: jest.fn() }));
jest.mock('expo-file-system', () => {
  const files = new Set<string>();
  class Directory {
    uri: string;
    constructor(...parts: (string | { uri: string })[]) {
      this.uri = parts.map((part) => (typeof part === 'string' ? part : part.uri)).join('/');
    }
    create() {}
  }
  class File extends Directory {
    get exists() {
      return files.has(this.uri);
    }
    get size() {
      return 128;
    }
    open() {
      return { readBytesSync: () => new TextEncoder().encode('GIF89a'), close() {} };
    }
    copy(target: File) {
      files.add(target.uri);
    }
    delete() {
      files.delete(this.uri);
    }
  }
  return { Directory, File, Paths: { document: 'file:///private', cache: 'file:///cache' } };
});
const originalSetSelection = nativeHostMocks.textInput.setSelection;
beforeAll(() => {
  nativeHostMocks.textInput.setSelection = jest.fn();
});
afterAll(() => {
  nativeHostMocks.textInput.setSelection = originalSetSelection;
});
let mockStructuredProps: ComponentProps<typeof StructuredReplyComposer>;
let mockUseRealEditor = false;
const mockKeyboardStreams = new Set<{ height: { value: number }; state: { value: number } }>();
const mockKeyboardFrames = new Set<() => void>();

function captureAnimationFrames() {
  const frames: FrameRequestCallback[] = [];
  const frame = jest.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((callback) => frames.push(callback));
  const drawFrame = (timestamp = 0) => frames.splice(0).forEach((callback) => callback(timestamp));
  return { frame, drawFrame, frames };
}

function setKeyboardValues(height: number, state?: number) {
  mockKeyboardStreams.forEach((keyboard) => {
    keyboard.height.value = height;
    if (state !== undefined) keyboard.state.value = state;
  });
}

function keyboardFrame(
  height: number,
  state: number = height > 0 ? KeyboardState.OPEN : KeyboardState.CLOSED,
  drawFrame?: () => void
) {
  return applyInsets(height, state, drawFrame);
}
function applyInsets(height: number, state?: number, drawFrame?: () => void) {
  return act(() => {
    setKeyboardValues(height, state);
    mockKeyboardFrames.forEach((frame) => frame());
    drawFrame?.();
  });
}

const mockKeyboardStyles = new Map<object, () => { paddingBottom?: number; maxHeight?: number | string }>();
let mockQueuedJS: (() => void)[] | null = null;
type KeyboardHiddenAck = { nativeEvent: { requestId: number; success: boolean } };
const mockNativeKeyboardHosts = new Map<number, (event: KeyboardHiddenAck) => void>();
let restoreNativeKeyboardFixture = () => {};
jest.mock('@/ui/composer/StructuredReplyComposer', () => ({
  StructuredReplyComposer: require('react').forwardRef(
    (props: ComponentProps<typeof StructuredReplyComposer>, ref: Ref<StructuredReplyComposerHandle>) => {
      mockStructuredProps = props;
      if (mockUseRealEditor)
        return require('react').createElement(
          jest.requireActual<typeof import('@/ui/composer/StructuredReplyComposer')>(
            '@/ui/composer/StructuredReplyComposer'
          ).StructuredReplyComposer,
          { ...props, ref }
        );
      return require('react').createElement(
        require('react-native').View,
        { testID: 'topic-rich-editor', accessibilityLabel: '帖子正文' },
        props.footerActions
      );
    }
  )
}));
jest.mock('react-native-keyboard-controller', () => ({
  ...require('../keyboardControllerMock').default,
  useAnimatedKeyboard: () => {
    const ReactModule = require('react') as typeof import('react');
    const keyboard = ReactModule.useRef({ height: { value: 0 }, state: { value: 0 } }).current;
    ReactModule.useEffect(() => {
      mockKeyboardStreams.add(keyboard);
      return () => {
        mockKeyboardStreams.delete(keyboard);
      };
    }, [keyboard]);
    return keyboard;
  }
}));
jest.mock('react-native-reanimated', () =>
  require('../reanimatedMock').createReanimatedMock({
    directRunners: {
      runOnJS:
        <T extends unknown[]>(callback: (...args: T) => unknown) =>
        (...args: T) => {
          if (mockQueuedJS) mockQueuedJS.push(() => callback(...args));
          else callback(...args);
        }
    },
    overrides: {
      useAnimatedStyle: (factory: () => { paddingBottom?: number; maxHeight?: number | string }) => {
        const style = factory();
        mockKeyboardStyles.set(style, factory);
        return style;
      }
    },
    plainComponents: true,
    sharedValue: 'setter',
    trackAnimatedReactions: {
      register: (frame: () => void) => {
        mockKeyboardFrames.add(frame);
        return () => {
          mockKeyboardFrames.delete(frame);
        };
      }
    },
    useEvent: true
  })
);

function acknowledgeKeyboardHidesSince(firstCommand: number) {
  for (const [tag, command, args] of jest
    .mocked(ReactNative.UIManager.dispatchViewManagerCommand)
    .mock.calls.slice(firstCommand)) {
    if (command !== 'hideKeyboard') continue;
    if (typeof tag !== 'number' || !args || typeof args[0] !== 'number')
      throw new Error('Expected a native keyboard tag and request ID.');
    const acknowledge = mockNativeKeyboardHosts.get(tag);
    if (!acknowledge) throw new Error('Expected the current native keyboard host.');
    acknowledge({ nativeEvent: { requestId: args[0], success: true } });
  }
}

async function completeKeyboardAction(action: () => unknown) {
  const firstCommand = jest.mocked(ReactNative.UIManager.dispatchViewManagerCommand).mock.calls.length;
  await act(async () => {
    const pending = action();
    await new Promise<void>((resolve) => setImmediate(resolve));
    acknowledgeKeyboardHidesSince(firstCommand);
    // Native completion resumes the handoff before it queues its UI-frame check.
    await Promise.resolve();
    // Programmatic keyboard handoff settles on the following UI frame.
    const frame = new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    if ('clock' in globalThis.setTimeout) {
      await jest.advanceTimersByTimeAsync(16);
    }
    await frame;
    await pending;
  });
}

async function press(...args: Parameters<typeof fireEvent.press>) {
  await completeKeyboardAction(() => fireEvent.press(...args));
}

async function openTopicMore(view: Awaited<ReturnType<typeof render>>) {
  await press(view.getByLabelText('附件与草稿'));
  await waitFor(() => expect(view.getByLabelText('关闭发帖选项')).toBeTruthy());
}

function keyboardPaddingReader(view: Awaited<ReturnType<typeof render>>) {
  return () => {
    const styles = [view.getByTestId('create-topic-keyboard-viewport').props.style].flat(Infinity);
    const read = styles.map((style) => mockKeyboardStyles.get(style)).find(Boolean)!;
    return read().paddingBottom;
  };
}

function session(source: TopicCreationSource) {
  return createTestSiteSessionViewModel(source, {
    status: 'logged-in',
    currentUser: { source, id: '7', username: `${source}-writer`, url: `https://example.com/${source}` }
  });
}
const sessions: SiteSessionViewModels = {
  linuxdo: session('linuxdo'),
  nodeseek: session('nodeseek'),
  yaohuo: session('yaohuo')
};
const categories = [{ id: '1', name: '日常交流' }];
const linuxdoContext: TopicCreationContext = {
  source: 'linuxdo',
  categories,
  maxTags: 3,
  canCreateTag: true,
  postVotingEnabled: true,
  allowedExtensions: ['png', 'pdf'],
  maxImageBytes: 1000000,
  maxAttachmentBytes: 1000000,
  canUploadAttachments: true,
  pollCapabilities: { groups: [], canUseStaffResults: false }
};
function contextFor(source: TopicCreationSource): TopicCreationContext {
  if (source === 'linuxdo') return linuxdoContext;
  if (source === 'nodeseek') return { source, categories, ranks: [0, 1, 255], insideFee: 5 };
  return {
    source,
    categories,
    kinds: ['normal', 'gift', 'poll', 'files', 'resources'],
    allowedFileExtensions: ['txt', 'png']
  };
}
function draftFor(source: TopicCreationSource) {
  return { ...emptyTopicDraft(source, `${source}:7`), title: '草稿标题', body: '正文', categoryId: '1' };
}

function draftForEdit(source: TopicCreationSource, permissions: TopicEditContext['permissions']) {
  const draft = draftFor(source);
  draft.edit = { topicId: '123', original: { title: draft.title, body: draft.body, categoryId: draft.categoryId } };
  const editContext = {
    ...draft.edit,
    source: draft.source,
    identityKey: draft.identityKey,
    rules: contextFor(source),
    permissions
  };
  return { draft, editContext };
}

function photoAttachment(uri: string, status: 'uploaded' | 'failed'): TopicDraftAttachment {
  return {
    id: 'photo',
    uri,
    name: 'photo.png',
    size: 100,
    mimeType: 'image/png',
    kind: 'image',
    status,
    description: '',
    ...(status === 'uploaded' ? { markup: '![photo](upload://photo.png)' } : {})
  };
}
function controllerFor(draft: TopicDraft, overrides: Partial<Controller> = {}): Controller {
  return {
    editing: false,
    editContext: null,
    hasChanges: false,
    reviewLatest: async () => undefined,
    rebaseEdit: async () => false,
    source: draft.source,
    draft,
    context: contextFor(draft.source),
    loading: false,
    recoverInitialEditRead: undefined,
    contextLoading: false,
    busy: false,
    traveling: false,
    attachmentPhase: 'idle',
    attachmentProgress: null,
    isAttachmentUploadInProgress: () => false,
    cancelAttachmentUpload: () => undefined,
    error: '',
    contextError: '',
    contextAccountAction: undefined,
    errors: {},
    saveStatus: '已保存',
    canRetrySave: false,
    attempt: null,
    receiptRecovery: undefined,
    draftSites: {},
    emojiUrls: {},
    editorRef: { current: null },
    replacementDocument: undefined,
    enabled: true,
    session: sessions[draft.source],
    change: jest.fn<Controller['change']>(),
    acceptSnapshot: jest.fn(),
    onDocumentReady: jest.fn(),
    flush: async () => draft,
    switchSource: jest.fn(async () => undefined),
    leave: async () => true,
    submit: jest.fn(async () => undefined),
    discard: jest.fn(async () => undefined),
    acknowledgeUnknown: jest.fn(async () => undefined),
    editPasswordPage: undefined,
    searchTags: jest.fn(async () => ({ tags: [] })),
    pickAttachments: jest.fn(async () => undefined),
    uploadFiles: jest.fn(async () => undefined),
    removeAttachment: jest.fn(async () => undefined),
    insertMarkup: jest.fn(async () => undefined),
    editorServices: {
      onLoadYaohuoEmoji: async () => [],
      onLoadLinuxDoPollCapabilities: async () => ({ groups: [], canUseStaffResults: false }),
      onLoadLinuxDoTemplates: async () => [],
      onResolveLinuxDoUpload: async () => '',
      onUseLinuxDoTemplate: async () => undefined
    },
    reloadContext: jest.fn(),
    retryDraft: jest.fn(),
    dismissEditPassword: undefined,
    resumeEditRead: jest.fn(),
    changeCategory: jest.fn(async () => undefined),
    ...overrides
  };
}
function Harness({
  active = true,
  editorEnabled = true,
  initialDraft = draftFor('yaohuo'),
  overrides = {},
  sessionModels = sessions,
  topInset = 24,
  onOpenAccount = jest.fn<ComponentProps<typeof TopicComposerScreen>['onOpenAccount']>(),
  onCheckAccount = jest.fn(),
  onOpenMyTopics = jest.fn(),
  onOpenOriginal = jest.fn()
}: {
  active?: boolean;
  editorEnabled?: boolean;
  initialDraft?: TopicDraft;
  overrides?: Partial<Controller>;
  sessionModels?: SiteSessionViewModels;
  topInset?: number;
  onOpenAccount?: ComponentProps<typeof TopicComposerScreen>['onOpenAccount'];
  onCheckAccount?: (source: TopicCreationSource) => void;
  onOpenOriginal?: (url: string) => void;
  onOpenMyTopics?: (identityKey: string) => void;
}) {
  const [draft, setDraft] = useState(initialDraft);
  const stable = useRef(controllerFor(initialDraft));
  return (
    <SafeAreaProvider
      initialMetrics={{
        frame: { x: 0, y: 0, width: 400, height: 800 },
        insets: { top: topInset, left: 0, right: 0, bottom: 24 }
      }}
    >
      <Text testID="draft-state">{JSON.stringify(draft)}</Text>
      <TopicComposerScreen
        active={active}
        editorEnabled={editorEnabled}
        controller={{ ...stable.current, draft, change: setDraft, ...overrides }}
        sessions={sessionModels}
        enabledSources={['linuxdo', 'nodeseek', 'yaohuo']}
        onBack={jest.fn()}
        onOpenAccount={onOpenAccount}
        onCheckAccount={onCheckAccount}
        onOpenOriginal={onOpenOriginal}
        onOpenMyTopics={onOpenMyTopics}
        onManageSources={jest.fn()}
      />
    </SafeAreaProvider>
  );
}

function draftScreen(initialDraft: TopicDraft, overrides?: Partial<Controller>) {
  return <Harness initialDraft={initialDraft} overrides={overrides} />;
}

function renderDraft(initialDraft: TopicDraft, overrides?: Partial<Controller>) {
  return render(draftScreen(initialDraft, overrides));
}

function editorBridge(view: Awaited<ReturnType<typeof render>>) {
  const webView = view.getByTestId('structured-composer-webview', { includeHiddenElements: true });
  const emit = (type: string, payload: object) => sendEditorMessage(webView, type, payload);
  const ready = () => emit('READY', { documentEpoch: 0, revision: 0 });
  const load = async () => {
    await fireEvent(webView, 'loadEnd');
    await ready();
  };
  const request = (requestId: string, action: string, data: object) =>
    emit('REQUEST_HOST_ACTION', { requestId, action, documentEpoch: 0, data });
  return { webView, emit, load, ready, request };
}

async function renderKeyboardEditor(source: TopicCreationSource) {
  mockUseRealEditor = true;
  const draft = draftFor(source);
  const view = await renderDraft(draft);
  const { webView, emit: send, ready } = editorBridge(view);
  const initialSource = webView.props.source;
  await ready();
  const expectExpanded = () => {
    expect(view.getByLabelText('帖子标题').props.value).toBe('草稿标题');
    expect(view.queryByLabelText('查看标题与标签')).toBeNull();
  };
  const returnFromPanel = async () => {
    await send('RETURN_TO_EDITOR', { documentEpoch: 0 });
    await send('PANEL_CHANGED', { documentEpoch: 0, open: false });
  };
  return { view, draft, webView, initialSource, send, expectExpanded, returnFromPanel };
}

function draftAttempt(draft: TopicDraft, id: string) {
  const { source, identityKey, revision } = draft;
  return { source, identityKey, draftId: draft.id, revision, id, startedAt: 1 };
}

function uploadedFile(id: string, uri: string, markup: string, size = 100): TopicDraftAttachment {
  const name = uri.split('/').at(-1)!;
  const mimeType = name.endsWith('.pdf') ? 'application/pdf' : 'text/plain';
  return { id, uri, name, size, mimeType, kind: 'attachment', status: 'uploaded', description: '', markup };
}
describe('Create topic screen', () => {
  afterEach(async () => {
    jest.useRealTimers();
    try {
      await cleanup();
    } finally {
      restoreNativeKeyboardFixture();
    }
  });

  function draftWithTag(id: number, name: string) {
    const draft = draftFor('linuxdo');
    if (draft.source !== 'linuxdo') throw new Error('Unexpected fixture');
    draft.tags = [{ id, name }];
    return draft;
  }
  function availableTags() {
    return {
      tags: [
        { id: 1, name: '技术' },
        { id: 2, name: '交流' }
      ]
    };
  }

  async function withTagSearchFakeTimers<T>(run: () => Promise<T>) {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'requestAnimationFrame', 'cancelAnimationFrame'] });
    try {
      return await run();
    } finally {
      jest.useRealTimers();
    }
  }
  it('locks the site and respects independent title, body and tag permissions while editing', async () => {
    const draft = draftFor('linuxdo');
    draft.edit = {
      topicId: '123',
      postId: 789,
      original: { title: draft.title, body: draft.body, categoryId: draft.categoryId, tags: [] }
    };
    const editContext = {
      ...draft.edit,
      source: draft.source,
      identityKey: draft.identityKey,
      rules: contextFor('linuxdo'),
      permissions: { title: false, body: false, categoryId: false, tags: true, rank: false, additionalReward: false }
    };
    const view = await renderDraft(draft, { editing: true, editContext, hasChanges: false });
    expect(view.queryByLabelText('切换发帖网站')).toBeNull();
    expect(view.getByLabelText('帖子标题').props.editable).toBe(false);
    expect(mockStructuredProps.readOnly).toBe(true);
    expect(mockStructuredProps.intent).toMatchObject({ kind: 'edit-topic', topicId: '123' });
    expect(view.getByRole('button', { name: '保存修改' })).toBeDisabled();
    expect(view.getByRole('button', { name: '选择标签' })).not.toBeDisabled();
    await openTopicMore(view);
    expect(view.queryByLabelText('帖子设置')).toBeNull();
  });

  it('locks structured body input and tools while leaving and restores them when staying', async () => {
    const draft = draftFor('linuxdo');
    const view = await renderDraft(draft, { traveling: true });
    expect(view.getByLabelText('帖子标题').props.editable).toBe(false);
    expect(view.getByRole('button', { name: '发布' })).toBeDisabled();
    expect(mockStructuredProps.readOnly).toBe(true);
    expect(mockStructuredProps.actionBusy).toBe(true);
    await view.rerender(draftScreen(draft, { traveling: false }));
    expect(view.getByRole('button', { name: '发布' })).toBeEnabled();
    expect(mockStructuredProps.readOnly).toBe(false);
    expect(mockStructuredProps.actionBusy).toBe(false);
  });

  it('shows read-only title metadata without locking the body tools', async () => {
    const rights = { title: false, body: true, categoryId: true, tags: true, rank: false, additionalReward: false };
    const { draft, editContext } = draftForEdit('linuxdo', rights);
    const view = await renderDraft(draft, { editing: true, editContext });
    await act(() => mockStructuredProps.onPanelChange?.(true));
    await fireEvent.press(view.getByLabelText('查看标题与标签'));
    expect(view.getByLabelText('帖子标题').props.editable).toBe(false);
    expect(mockStructuredProps.dismissPanels).toBe(false);
  });

  it('enables saving a permitted body change before the autosave snapshot arrives', async () => {
    mockUseRealEditor = true;
    const rights = { title: false, body: true, categoryId: false, tags: false, rank: false, additionalReward: false };
    const { draft, editContext } = draftForEdit('linuxdo', rights);
    const submit = jest.fn<Controller['submit']>();
    const view = await renderDraft(draft, { editing: true, editContext, hasChanges: false, submit });
    const { emit, load } = editorBridge(view);
    await load();
    expect(view.getByRole('button', { name: '保存修改' })).toBeDisabled();
    await emit('STATE_CHANGED', {
      documentEpoch: 0,
      revision: 1,
      mode: 'rich',
      isEmpty: false,
      canUndo: true,
      canRedo: false
    });
    expect(view.getByRole('button', { name: '保存修改' })).toBeEnabled();
    await press(view.getByRole('button', { name: '保存修改' }));
    expect(submit).toHaveBeenCalledTimes(1);
    await emit('SNAPSHOT', { documentEpoch: 0, snapshot: nonEmptyRichSnapshot(2, draft.body) });
    expect(view.getByRole('button', { name: '保存修改' })).toBeDisabled();
  });

  it('leaves the remote conflict panel open when the rebase is not saved', async () => {
    const rights = { title: true, body: true, categoryId: true, tags: true, rank: false, additionalReward: false };
    const { draft, editContext } = draftForEdit('linuxdo', rights);
    const attempt = {
      ...draftAttempt(draft, 'conflict'),
      status: 'conflict',
      result: { status: 'conflict', message: '原站内容已变化' }
    } as const;
    const rebaseEdit = jest.fn<Controller['rebaseEdit']>(async () => false);
    const view = await renderDraft(draft, {
      editing: true,
      editContext,
      attempt,
      error: attempt.result.message,
      rebaseEdit,
      reviewLatest: async () => editContext.original
    });
    await press(view.getByLabelText('核对原站最新内容'));
    await waitFor(() => expect(view.getByLabelText('保留本机修改继续')).toBeTruthy());
    await fireEvent.press(view.getByLabelText('保留本机修改继续'));
    expect(rebaseEdit).toHaveBeenCalledTimes(1);
    expect(view.queryByLabelText('保留本机修改继续')).toBeTruthy();
  });

  it('shows the original unconfirmed reward without offering to clear it from text alone', async () => {
    const rights = { title: true, body: true, categoryId: false, tags: false, rank: false, additionalReward: true };
    const { draft, editContext } = draftForEdit('yaohuo', rights);
    const view = await renderDraft(draft, {
      editing: true,
      editContext,
      reviewLatest: async () => editContext.original,
      attempt: {
        ...draftAttempt(draft, 'pending-reward'),
        target: 'edit:123',
        additionalReward: '1000',
        status: 'unknown',
        result: { status: 'unknown', message: '结果待核对' }
      }
    });
    expectNoTexts(view, '原站已保存', '已核对，未保存');
    await press(view.getByLabelText('核对最新内容'));
    await view.findByText(/上次申请追加 1000 妖晶/);
    expect(view.getByLabelText('保留本机修改继续')).toBeDisabled();
  });

  it('offers only additional reward for Yaohuo edits and no new post type controls', async () => {
    const rights = { title: true, body: true, categoryId: false, tags: false, rank: false, additionalReward: true };
    const { draft, editContext } = draftForEdit('yaohuo', rights);
    const view = await renderDraft(draft, { editing: true, editContext, hasChanges: true });
    await press(view.getByLabelText('帖子设置'));
    expect(view.getByLabelText('追加悬赏妖晶（选填）')).toBeTruthy();
    expect(view.queryByRole('radio', { name: '派币' })).toBeNull();
    expect(view.queryByLabelText('悬赏妖晶（选填，至少 1000）')).toBeNull();
    await press(view.getByLabelText('关闭发帖选项'));
    await view.rerender(
      draftScreen(draft, {
        editing: true,
        editContext,
        hasChanges: true,
        errors: { additionalReward: '追加悬赏金额无效' }
      })
    );
    expect(view.getByText('追加悬赏金额无效')).toBeTruthy();
    expect(view.getByLabelText('追加悬赏妖晶（选填）')).toBeTruthy();
  });
  it('offers a local save only when the site has already confirmed publication', async () => {
    const draft = draftFor('nodeseek');
    const message = '发帖成功。本机记录保存失败。';
    const retry = jest.fn(async () => undefined);
    const view = await renderDraft(draft, {
      attempt: { ...draftAttempt(draft, 'local'), status: 'posted', result: { status: 'posted', message: '发帖成功' } },
      receiptRecovery: { message, retry }
    });
    expect(view.getAllByText(message)).toHaveLength(1);
    expectNoTexts(view, '上次发布结果尚未确认，请先到原站核对。', '已核对，未发布', '到原站核对');
    expect(view.getByRole('button', { name: '发布' })).toBeDisabled();
    await press(view.getByRole('button', { name: '重试保存本机记录' }));
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('shows an in-flight publication as progress and offers reconciliation only after the request ends', async () => {
    const draft = draftFor('linuxdo');
    const attempt = {
      ...draftAttempt(draft, 'sending'),
      status: 'sending' as const
    };
    const view = await renderDraft(draft, { busy: true, attempt });
    expect(view.getByRole('button', { name: '发布' })).toBeDisabled();
    expectNoTexts(view, '上次发布结果尚未确认，请先到原站核对。', '已核对，未发布');
    const onOpenOriginal = jest.fn();
    const onOpenAccount = jest.fn<ComponentProps<typeof TopicComposerScreen>['onOpenAccount']>();
    await view.rerender(
      <Harness
        initialDraft={draft}
        overrides={{
          busy: false,
          attempt: { ...attempt, status: 'unknown', result: { status: 'unknown', message: '需要核对' } }
        }}
        onOpenOriginal={onOpenOriginal}
        onOpenAccount={onOpenAccount}
      />
    );
    expect(view.getByText('已核对，未发布')).toBeTruthy();
    expect(view.getByLabelText('已发布')).toBeEnabled();
    await press(view.getByRole('button', { name: '到原站核对' }));
    expect(onOpenOriginal).toHaveBeenCalledWith('https://linux.do');
    expect(onOpenAccount).not.toHaveBeenCalled();
  });

  it('opens the exact original post for review while editing offline', async () => {
    const { draft } = draftForEdit('nodeseek', {
      title: true,
      body: true,
      categoryId: false,
      tags: false,
      rank: true,
      additionalReward: false
    });
    const attempt = {
      ...draftAttempt(draft, 'unknown-edit'),
      target: 'edit:123',
      draftId: 'discarded-edit',
      status: 'unknown' as const,
      result: { status: 'unknown' as const, message: '提交结果未知，请先到原站核对，勿重复提交' }
    };
    const onOpenOriginal = jest.fn();
    const view = await render(
      <Harness
        initialDraft={draft}
        onOpenOriginal={onOpenOriginal}
        overrides={{
          editing: true,
          context: null,
          editContext: null,
          contextError: '网络连接失败',
          attempt
        }}
      />
    );
    await press(view.getByRole('button', { name: '到原站核对' }));
    expect(onOpenOriginal).toHaveBeenCalledWith('https://www.nodeseek.com/post-123-1');
    expect(view.getByRole('button', { name: '保存修改' })).toBeDisabled();
  });

  it('shows attachment operation errors inside the open panel', async () => {
    const draft = draftFor('linuxdo');
    const view = await renderDraft(draft);
    await openTopicMore(view);
    await press(view.getByLabelText('附件'));
    await view.rerender(draftScreen(draft, { error: '文件不可读取，请重新选择' }));
    let panel = view.getByLabelText('关闭发帖选项').parent;
    while (panel && panel.type !== 'Modal') panel = panel.parent;
    expect(panel).not.toBeNull();
    expect(within(panel!).getByText('文件不可读取，请重新选择')).toBeTruthy();
  });

  it('shows the topic fields before mounting the editor and preserves early title input', async () => {
    const draft = draftFor('linuxdo');
    const view = await render(<Harness initialDraft={draft} editorEnabled={false} />);
    expectLabels(view, '切换发帖网站', '帖子标题');
    expect(view.queryByTestId('topic-rich-editor')).toBeNull();
    expect(view.getByRole('status', { name: '准备正文中', busy: true })).toBeTruthy();
    await fireEvent.changeText(view.getByLabelText('帖子标题'), '页面进入后立即输入');
    await view.rerender(<Harness initialDraft={draft} editorEnabled />);
    expect(view.getByTestId('topic-rich-editor')).toBeTruthy();
    expect(view.getByLabelText('帖子标题').props.value).toBe('页面进入后立即输入');
  });

  beforeEach(() => {
    mockNativeKeyboardHosts.clear();
    const native = require('react-native') as typeof ReactNative;
    const actualFindNodeHandle = native.findNodeHandle;
    const handle = jest.spyOn(native, 'findNodeHandle').mockImplementation((component) => {
      const tag = presetNativeTag(component);
      if (tag !== undefined && component && typeof component === 'object' && 'props' in component) {
        const props = component.props as { onKeyboardHidden?: (event: KeyboardHiddenAck) => void };
        if (props.onKeyboardHidden) {
          mockNativeKeyboardHosts.set(tag, props.onKeyboardHidden);
          return tag;
        }
      }
      return actualFindNodeHandle(component);
    });
    const dispatch = jest
      .spyOn(ReactNative.UIManager, 'dispatchViewManagerCommand')
      .mockImplementation(() => undefined)
      .mockClear();
    restoreNativeKeyboardFixture = () => {
      dispatch.mockRestore();
      handle.mockRestore();
      mockNativeKeyboardHosts.clear();
    };
    mockUseRealEditor = false;
    mockKeyboardStyles.clear();
    mockQueuedJS = null;
  });
  function composerNavigationHarness({
    runtime,
    initialSource = 'linuxdo',
    notificationOpen = null,
    profile
  }: {
    runtime: TopicComposerRouteRuntimeValue;
    initialSource?: TopicCreationSource;
    notificationOpen?: NotificationOpenGuard | null;
    profile?: ReturnType<typeof userActivityFixture>;
  }) {
    mockUseRealEditor = true;
    const subscription = ReactNative.Linking.addEventListener('url', () => {});
    const addEventListener = jest.fn<typeof ReactNative.Linking.addEventListener>(() => subscription);
    const linking = { addEventListener, getInitialURL: async () => null };
    function NativeStackHarness({
      appActive = true,
      owner = runtime
    }: {
      appActive?: boolean;
      owner?: TopicComposerRouteRuntimeValue;
    }) {
      const ready = useAppDeepLinkNavigation(linking, undefined, {
        onDiscourseAuthRedirect: () => undefined,
        onInitialUrlRead: () => undefined
      });
      return (
        <SafeAreaProvider
          initialMetrics={{
            frame: { x: 0, y: 0, width: 400, height: 800 },
            insets: { top: 24, left: 0, right: 0, bottom: 24 }
          }}
        >
          <NotificationOpenGuardContext.Provider value={notificationOpen}>
            <TopicComposerRouteRuntimeProvider value={{ ...owner, appActive }}>
              <NavigationContainer ref={navigationRef} onReady={ready}>
                <ComposerStack.Navigator screenOptions={{ headerShown: false, animation: 'none' }}>
                  <ComposerStack.Screen name="MainTabs">
                    {({ navigation }) => (
                      <ReactNative.Button
                        title="从首页发布"
                        onPress={() => navigation.push('TopicComposer', { kind: 'create', initialSource })}
                      />
                    )}
                  </ComposerStack.Screen>
                  <ComposerStack.Screen name="TopicComposer" component={TopicComposerRoute} />
                  <ComposerStack.Screen name="Topic">
                    {({ route }) => <Text>深链主题 {route.params.topic.id}</Text>}
                  </ComposerStack.Screen>
                  <ComposerStack.Screen name="User">
                    {(props) =>
                      profile ? (
                        <UserRouteRuntimeProvider value={profile.runtime}>
                          <UserRoute {...props} />
                        </UserRouteRuntimeProvider>
                      ) : null
                    }
                  </ComposerStack.Screen>
                </ComposerStack.Navigator>
              </NavigationContainer>
            </TopicComposerRouteRuntimeProvider>
          </NotificationOpenGuardContext.Provider>
        </SafeAreaProvider>
      );
    }
    return { NativeStackHarness, addEventListener };
  }

  async function openComposer(view: Awaited<ReturnType<typeof render>>, edit?: TopicCreationSource) {
    if (edit) await act(() => navigationRef.navigate('TopicComposer', { kind: 'edit', source: edit, topicId: '123' }));
    else await fireEvent.press(view.getByText('从首页发布'));
    await fireEvent(await view.findByLabelText('帖子标题'), 'appear');
    await view.findByTestId('structured-composer-webview');
    await editorBridge(view).load();
  }

  async function answerSnapshot(
    view: Awaited<ReturnType<typeof render>>,
    markdown: string,
    { payload } = snapshotRequest(view)
  ) {
    await editorBridge(view).emit('SNAPSHOT', {
      requestId: payload.requestId,
      snapshot: nonEmptyRichSnapshot(1, markdown)
    });
  }

  it.each([
    { lane: 'topics', success: true },
    { lane: 'topics', success: false },
    { lane: 'details', success: true },
    { lane: 'details', success: false }
  ] as const)(
    'reads a fresh $lane page when verifying a Yaohuo post, read succeeds=$success (WRITE-07)',
    async ({ lane, success }) => {
      let published = false;
      const updated = createUserActivityResponse('yaohuo', false);
      const profile = userActivityFixture('yaohuo', true, (url) => {
        if (lane === 'details' && laneFor(url) === 'details') {
          if (published && !success) return new Response('unavailable', { status: 503 });
          return new Response(
            '<div class="content">昵称:alice<br/>发帖:' +
              (published ? '1' : '0') +
              '<br/><a href="/bbs/book_re_my.aspx?action=class&siteid=1000&classid=0&touserid=7">回复(1)</a></div>' +
              (published
                ? '<div class="uinfo-topics"><div class="listdata"><a href="/bbs-101.html?classid=177">主题样本</a>/alice/阅1/2026-05-20 10:30</div></div>'
                : '')
          );
        }
        return published ? updated(url, success ? undefined : 'topics') : undefined;
      });
      clearTopicDraftTables();
      const draft = { ...draftFor('yaohuo'), categoryId: '177' };
      await saveTopicDraft(draft);
      await seedSettledSubmissionAttempt(
        { ...draftAttempt(draft, 'review'), target: 'create' },
        { status: 'unknown', message: '投稿未确认' }
      );
      const transport = createTopicProofTransport('success', false, '7');
      const runtime = createComposerRuntime({ accountId: '7', fetcher: transport.fetcher });
      const user = {
        source: 'yaohuo' as const,
        id: '7',
        username: 'alice',
        url: 'https://www.yaohuo.me/bbs/userinfo.aspx?touserid=7'
      };
      runtime.sessions.yaohuo.currentUser = user;
      const { NativeStackHarness } = composerNavigationHarness({ runtime, initialSource: 'yaohuo', profile });
      const view = await render(<NativeStackHarness />, { wrapper: QueryTestWrapper });
      await fireEvent.press(view.getByText('从首页发布'));
      const queued = (await view.findByLabelText('我的帖子')).props.onClick;
      await view.rerender(
        <NativeStackHarness owner={createComposerRuntime({ accountId: '8', fetcher: transport.fetcher })} />
      );
      await act(() => queued({ target: 1, currentTarget: 1, nativeEvent: {} }));
      expect(navigationRef.getCurrentRoute()?.name).toBe('TopicComposer');
      await view.rerender(<NativeStackHarness />);
      await fireEvent.press(await view.findByLabelText('我的帖子'));
      expect(navigationRef.getCurrentRoute()).toMatchObject({ name: 'User', params: { user, initialTab: 'topics' } });
      await view.findByText('暂无主题');
      await act(() => navigationRef.goBack());
      published = true;
      const firstVisit = profile.urls.length;
      await fireEvent.press(view.getByLabelText('我的帖子'));
      if (success) await view.findByText('主题样本');
      else await view.findByLabelText(lane === 'topics' ? '重试主题' : '重试资料');
      expect(view.queryByText('暂无主题')).toBeNull();
      expect(profile.urls.slice(firstVisit).map(laneFor)).toEqual([lane]);
    }
  );

  const coverComposer = () =>
    act(() => navigationRef.dispatch(StackActions.push('Topic', { topic: createTestTopic('linuxdo', '456', {}) })));
  async function startDraftRoute(notificationOpen?: NotificationOpenGuard, disabled = false) {
    clearTopicDraftTables();
    const runtime = createComposerRuntime({
      accountId: '7',
      fetcher: createTopicProofTransport('success', false, '7').fetcher
    });
    if (disabled) runtime.enabledSources = [];
    const { NativeStackHarness } = composerNavigationHarness({ runtime, notificationOpen });
    const view = await render(<NativeStackHarness />, { wrapper: QueryTestWrapper });
    if (disabled) await fireEvent.press(view.getByText('从首页发布'));
    else await openComposer(view);
    return view;
  }

  it.each(['返回', '管理内容来源'])('ignores a queued %s while covered and honors it on return', async (label) => {
    const disabled = label === '管理内容来源';
    const view = await startDraftRoute(undefined, disabled);
    const queued = (await view.findByLabelText(label)).props.onClick;
    await coverComposer();
    await act(() => queued({ target: 1, currentTarget: 1, nativeEvent: {} }));
    expect(navigationRef.getCurrentRoute()?.name).toBe('Topic');
    await act(() => navigationRef.goBack());
    await fireEvent.press(view.getByLabelText(label));
    if (!disabled) {
      expect(navigationRef.getCurrentRoute()?.name).toBe('TopicComposer');
      await answerSnapshot(view, '返回前输入的正文');
      expect((await loadTopicDraft('linuxdo', 'linuxdo:7'))?.body).toBe('返回前输入的正文');
    }
    expect(navigationRef.getCurrentRoute()?.name).toBe('MainTabs');
    if (disabled)
      expect(navigationRef.getCurrentRoute()?.params).toEqual({
        screen: 'more',
        params: { intent: 'manage-content-sources' }
      });
  });

  it.each([false, true])('keeps a warm topic link after a stale draft save (returned=%s)', async (returned) => {
    const view = await startDraftRoute();
    await fireEvent.press(view.getByLabelText('返回'));
    const request = snapshotRequest(view);
    await coverComposer();
    if (returned) await act(() => navigationRef.goBack());
    const stack = () => navigationRef.getRootState()?.routes.map((route) => route.key);
    const before = stack();
    await answerSnapshot(view, '离开中的最后修改', request);
    expect(stack()).toEqual(before);
    if (!returned) await act(() => navigationRef.goBack());
    await fireEvent.press(view.getByLabelText('返回'));
    await answerSnapshot(view, '离开中的最后修改');
    expect(navigationRef.getCurrentRoute()?.name).toBe('MainTabs');
  });

  it.each(['superseded', 'denied', 'origin changed', 'allowed', 'already covered'])(
    'continues a notification only for its own approved composer departure (%s)',
    async (result) => {
      let current = 'first';
      const blocked = jest.fn();
      const view = await startDraftRoute({ isCurrent: (receipt) => receipt === current, blocked });
      if (result === 'already covered') await coverComposer();
      const params = { source: 'linuxdo' as const, openReceiptId: current };
      const before = navigationRef.getCurrentRoute()?.key;
      await act(() => navigationRef.dispatch(notificationOpenAction(params)));
      expect(navigationRef.getCurrentRoute()?.key).toBe(before);
      const request = snapshotRequest(view);
      if (result === 'superseded') current = 'second';
      if (result === 'origin changed') await coverComposer();
      const fail =
        result === 'denied'
          ? jest.spyOn(topicDraftStore, 'saveTopicDraft').mockRejectedValueOnce(new Error('disk full'))
          : undefined;
      try {
        await answerSnapshot(view, '离开发帖时保留正文', request);
      } finally {
        fail?.mockRestore();
      }
      if (result === 'allowed' || result === 'already covered') {
        expect(navigationRef.getCurrentRoute()).toMatchObject({
          name: 'MainTabs',
          params: { screen: 'notifications', params }
        });
        expect((await loadTopicDraft('linuxdo', 'linuxdo:7'))?.body).toBe('离开发帖时保留正文');
      } else
        expect(navigationRef.getCurrentRoute()?.name).toBe(result === 'origin changed' ? 'Topic' : 'TopicComposer');
      if (result === 'denied' || result === 'origin changed') expect(blocked).toHaveBeenCalledWith('first');
      else expect(blocked).not.toHaveBeenCalled();
    }
  );

  it('returns to the same topic route after saving the latest title from the editor (WRITE-02)', async () => {
    clearTopicDraftTables();
    const transport = createTopicEditTransport('linuxdo', '7');
    const runtime = createComposerRuntime({ accountId: '7', fetcher: transport.fetcher });
    const { NativeStackHarness } = composerNavigationHarness({ runtime });
    const view = await render(<NativeStackHarness />, { wrapper: QueryTestWrapper });
    await act(() =>
      navigationRef.dispatch(StackActions.push('Topic', { topic: createTestTopic('linuxdo', '123', {}) }))
    );
    const previous = navigationRef.getCurrentRoute()?.key;
    await openComposer(view, 'linuxdo');
    await fireEvent.changeText(view.getByLabelText('帖子标题'), '实际修改后的标题');
    await fireEvent.press(view.getByLabelText('保存修改'));
    await answerSnapshot(view, transport.state.body);
    await waitFor(() => expect(navigationRef.getCurrentRoute()?.key).toBe(previous));
    expect(transport.writes()).toHaveLength(1);
    expect(transport.state.title).toBe('实际修改后的标题');
    expect(await loadTopicDraft('linuxdo', 'linuxdo:7', 'edit:123')).toBeNull();
  });

  it.each(
    (['posted', 'accepted'] as const).flatMap((status) => [false, true].map((deepLink) => ({ status, deepLink })))
  )('navigates from a $status receipt with a concurrent deep link: $deepLink', async ({ status, deepLink }) => {
    clearTopicDraftTables();
    const transport = createTopicProofTransport(status === 'posted' ? 'success' : 'enqueued', false, '7');
    const draft = {
      ...draftFor('linuxdo'),
      categoryId: '4',
      title: '已填写的主题标题',
      body: '本机已填写的主题内容，等待发布和真实页面处理远端的回执。'
    };
    await saveTopicDraft(draft);
    const runtime = createComposerRuntime({ accountId: '7', fetcher: transport.fetcher });
    const { NativeStackHarness, addEventListener } = composerNavigationHarness({ runtime });
    const view = await render(<NativeStackHarness />, { wrapper: QueryTestWrapper });
    await openComposer(view);
    const [[, onUrl]] = addEventListener.mock.calls;
    if (deepLink)
      jest.mocked(runtime.notify).mockImplementationOnce(() => {
        onUrl({ url: 'https://linux.do/t/176543' });
      });
    await fireEvent.press(view.getByLabelText('发布'));
    await answerSnapshot(view, draft.body);
    await waitFor(() => expect(transport.writes).toHaveLength(1));
    if (!deepLink) {
      expect(navigationRef.getCurrentRoute()?.name).toBe(status === 'posted' ? 'Topic' : 'MainTabs');
      expect(navigationRef.getRootState()?.routes.some((route) => route.name === 'TopicComposer')).toBe(false);
      return;
    }
    expect(view.getByText('深链主题 176543')).toBeTruthy();
    await act(() => navigationRef.goBack());
    expect(navigationRef.getCurrentRoute()?.name).toBe('TopicComposer');
    await act(() => navigationRef.goBack());
    expect(navigationRef.getCurrentRoute()?.name).toBe('TopicComposer');
  });

  it('keeps an in-progress file picker on the same route and retires the attachment panel on a warm topic link', async () => {
    const draft = draftFor('linuxdo');
    const attachment = uploadedFile('proof', 'file:///draft/proof.pdf', '[proof](https://example.test/proof.pdf)', 82);
    draft.attachments = [attachment];
    clearTopicDraftTables();
    const picker = Promise.withResolvers<DocumentPicker.DocumentPickerResult>();
    const pick = jest.mocked(DocumentPicker.getDocumentAsync).mockClear().mockReturnValueOnce(picker.promise);
    const runtime = createComposerRuntime({
      accountId: '7',
      fetcher: createTopicProofTransport('success', false, '7').fetcher
    });
    await saveTopicDraft({ ...draft, categoryId: '4' });
    const { NativeStackHarness, addEventListener } = composerNavigationHarness({ runtime });
    const view = await render(<NativeStackHarness />, { wrapper: QueryTestWrapper });
    await openComposer(view);
    await openTopicMore(view);
    await press(view.getByLabelText('附件 1'));
    await press(view.getByLabelText('选择附件'));
    await answerSnapshot(view, draft.body);
    expect(pick).toHaveBeenCalledTimes(1);
    await view.rerender(<NativeStackHarness appActive={false} />);
    expect(navigationRef.getCurrentRoute()?.name).toBe('TopicComposer');
    expect(view.getByLabelText('移出草稿 proof.pdf')).toBeTruthy();
    await view.rerender(<NativeStackHarness appActive />);
    await act(() => picker.resolve({ canceled: true, assets: null }));

    const oldRemoveButton = view.getByLabelText('移出草稿 proof.pdf');
    const [[, onUrl]] = addEventListener.mock.calls;
    await act(async () => {
      onUrl({ url: 'https://linux.do/t/176543' });
      await fireEvent.press(oldRemoveButton);
    });
    expect(navigationRef.getCurrentRoute()?.name).toBe('Topic');
    expect((await loadTopicDraft('linuxdo', draft.identityKey))?.attachments).toContainEqual(attachment);
    expect(view.queryByLabelText('移出草稿 proof.pdf', { includeHiddenElements: true })).toBeNull();

    await act(() => navigationRef.goBack());
    expect(navigationRef.getCurrentRoute()?.name).toBe('TopicComposer');
    expect(view.queryByLabelText('关闭发帖选项')).toBeNull();
    await openTopicMore(view);
    await press(view.getByLabelText('附件 1'));
    expect(view.getByLabelText('移出草稿 proof.pdf')).toBeTruthy();
  });

  async function beginToolbarUpload(view: Awaited<ReturnType<typeof render>>, kind: 'image' | 'video', body: string) {
    const { webView, emit, request } = editorBridge(view);
    const anchor = { uploadId: `${kind}-anchor`, documentEpoch: 0 };
    await completeKeyboardAction(() => request(`${kind}-upload-1`, `upload-${kind}`, { uploadId: anchor.uploadId }));
    expect(postedMessages(webView)).toContainEqual(hostCommand('begin-image-upload', anchor));
    await emit('UPLOAD_COMMAND_RESULT', { command: 'begin-image-upload', ...anchor, accepted: true });
    expect(DocumentPicker.getDocumentAsync).not.toHaveBeenCalled();
    await answerSnapshot(view, body);
    await waitFor(() => expect(DocumentPicker.getDocumentAsync).toHaveBeenCalledTimes(1));
    return { webView, emit, anchor };
  }

  it.each(
    (['linuxdo', 'nodeseek', 'yaohuo'] as const).flatMap((source) => [false, true].map((edit) => ({ source, edit })))
  )(
    'saves the latest body before the toolbar image picker and handles cancellation for $source edit=$edit',
    async ({ source, edit }) => {
      clearTopicDraftTables();
      const transport = edit ? createTopicEditTransport(source, '7') : createTopicProofTransport('success', false, '7');
      const runtime = createComposerRuntime({ accountId: '7', fetcher: transport.fetcher });
      jest.mocked(DocumentPicker.getDocumentAsync).mockClear().mockResolvedValueOnce({ canceled: true, assets: null });
      const { NativeStackHarness } = composerNavigationHarness({ runtime, initialSource: source });
      const view = await render(<NativeStackHarness />, { wrapper: QueryTestWrapper });
      await openComposer(view, edit ? source : undefined);
      const body = '选择图片前最后输入的正文';
      const { webView } = await beginToolbarUpload(view, 'image', body);
      expect(postedMessages(webView)).toContainEqual(
        hostCommand('host-action-result', { requestId: 'image-upload-1' })
      );
      expect(await loadTopicDraft(source, `${source}:7`, edit ? 'edit:123' : 'create')).toMatchObject({
        body,
        attachments: []
      });
      expect(view.queryByText('图片正在插入，请稍候')).toBeNull();
    }
  );

  it('persists the uploaded image before insertion and keeps the page open until the editor confirms the result', async () => {
    clearTopicDraftTables();
    const transport = createTopicProofTransport('success', false, '7');
    const url = 'https://img.invalid/photo.gif';
    const upload = jest.fn(async (input: string) => mockUploadReceipt(Response.json({ url }), input));
    const runtime = createComposerRuntime({
      accountId: '7',
      ensureNodeImageApiKey: async () => 'fixture-key',
      fetcher: async (input, init) => {
        if (input !== 'https://api.nodeimage.com/api/upload') return transport.fetcher(input, init);
        prepareRequestToSend(init);
        return upload(input);
      }
    });
    jest
      .mocked(DocumentPicker.getDocumentAsync)
      .mockClear()
      .mockResolvedValueOnce({
        canceled: false,
        assets: [
          {
            uri: 'file:///photo.gif',
            name: 'photo.gif',
            mimeType: 'image/gif',
            size: 128,
            lastModified: 0
          }
        ]
      });
    const { NativeStackHarness } = composerNavigationHarness({ runtime, initialSource: 'nodeseek' });
    const view = await render(<NativeStackHarness />, { wrapper: QueryTestWrapper });
    await openComposer(view);
    const body = '上传前的正文';
    const { webView, anchor, emit } = await beginToolbarUpload(view, 'image', body);
    const saved = () => loadTopicDraft('nodeseek', 'nodeseek:7');
    const markup = (await saved())?.attachments[0]?.markup;
    expect(markup).toContain(url);
    expect(postedMessages(webView)).toContainEqual(hostCommand('finish-image-upload', { ...anchor, markdown: markup }));
    await fireEvent.press(view.getByLabelText('返回'));
    expect(navigationRef.getCurrentRoute()?.name).toBe('TopicComposer');
    expect((await saved())?.body).toBe(body);
    expect(view.getByText('图片正在插入，请稍候')).toBeTruthy();
    await emit('UPLOAD_COMMAND_RESULT', { ...anchor, command: 'finish-image-upload', accepted: true });
    await fireEvent.press(view.getByLabelText('返回'));
    await emit('SNAPSHOT', {
      requestId: snapshotRequest(view).payload.requestId,
      snapshot: nonEmptyRichSnapshot(2, body + markup)
    });
    expect(navigationRef.getCurrentRoute()?.name).toBe('MainTabs');
    expect((await saved())?.body).toBe(body + markup);
    expect(upload).toHaveBeenCalledTimes(1);
  });

  it.each(['upload-before-visible-true', 'stale-visible-false-after-resume', 'route-blur', 'owner-obscured'] as const)(
    'handles Yaohuo WebView upload-video foreground/visibility timing cleanly: %s',
    async (scenario) => {
      mockUseRealEditor = true;
      const draft = draftFor('yaohuo');
      const markup = '[movie]https://proof.invalid/clip.mp4[/movie]';
      clearTopicDraftTables();
      const edit = scenario === 'stale-visible-false-after-resume';
      if (!edit) await saveTopicDraft({ ...draft, categoryId: '177' });
      const transport = edit ? createTopicEditTransport('yaohuo', '7') : createTopicProofTransport('success');
      const picker = Promise.withResolvers<DocumentPicker.DocumentPickerResult>();
      const pick = jest.mocked(DocumentPicker.getDocumentAsync).mockClear().mockReturnValueOnce(picker.promise);
      const upload = jest.fn(async (url: string) =>
        mockUploadReceipt(Response.json({ data: 'https://proof.invalid/clip.mp4' }), url)
      );
      const runtime = createComposerRuntime({
        accountId: '7',
        fetcher: async (url, init) => {
          if (init?.method === 'POST' && url === 'https://tc.qdqqd.com/uploadmt') {
            prepareRequestToSend(init);
            return upload(url);
          }
          return transport.fetcher(url, init);
        }
      });
      const previousAppStateCalls = jest.mocked(ReactNative.AppState.addEventListener).mock.calls.length;
      const initialAppState = ReactNative.AppState.currentState;
      const { NativeStackHarness, addEventListener } = composerNavigationHarness({
        runtime,
        initialSource: 'yaohuo'
      });
      const view = await render(<NativeStackHarness />, { wrapper: QueryTestWrapper });
      try {
        await openComposer(view, edit ? 'yaohuo' : undefined);
        const { webView, emit, anchor } = await beginToolbarUpload(view, 'video', draft.body);
        const sent = () => postedMessages(webView);
        const setAppForeground = async (active: boolean) => {
          const next = active ? 'active' : 'background';
          const listeners = jest
            .mocked(ReactNative.AppState.addEventListener)
            .mock.calls.slice(previousAppStateCalls)
            .filter(([event]) => event === 'change')
            .map(([, callback]) => callback);
          await act(() => {
            ReactNative.AppState.currentState = next;
            listeners.forEach((callback) => callback(next));
            focusManager.setFocused(active);
          });
        };

        if (scenario === 'upload-before-visible-true') {
          await setAppForeground(false);
          await view.rerender(<NativeStackHarness appActive={false} />);
          await setAppForeground(true);
          // Upload resolves right after AppState/focusManager resume, BEFORE React commits appActive=true.
        } else if (scenario === 'stale-visible-false-after-resume') {
          await setAppForeground(false);
          await setAppForeground(true);
          // Stale queued appActive=false commits AFTER AppState/focusManager already resumed.
          await view.rerender(<NativeStackHarness appActive={false} />);
          await view.rerender(<NativeStackHarness appActive />);
        } else if (scenario === 'owner-obscured') {
          await view.rerender(
            <NativeStackHarness owner={createComposerRuntime({ accountId: '8', fetcher: transport.fetcher })} />
          );
        } else {
          const [[, onUrl]] = addEventListener.mock.calls;
          await act(() => onUrl({ url: 'https://linux.do/t/176543' }));
          expect(navigationRef.getCurrentRoute()?.name).toBe('Topic');
          await act(() => navigationRef.goBack());
          expect(navigationRef.getCurrentRoute()?.name).toBe('TopicComposer');
        }

        await act(() =>
          picker.resolve({
            canceled: false,
            assets: [{ uri: 'file:///clip.mp4', name: 'clip.mp4', mimeType: 'video/mp4', size: 128, lastModified: 0 }]
          })
        );
        const completions = () =>
          sent().filter(
            (entry: ComposerHostMessage) =>
              entry.type === 'COMMAND' && entry.payload.name === 'finish-image-upload' && entry.payload.markdown
          );
        if (scenario === 'route-blur' || scenario === 'owner-obscured') {
          expect(completions()).toHaveLength(0);
          expect(sent()).toContainEqual(hostCommand('host-action-result', { requestId: 'video-upload-1' }));
          expect(upload).not.toHaveBeenCalled();
          expect((await loadTopicDraft('yaohuo', draft.identityKey))?.body).toBe(draft.body);
          return;
        }
        expect(completions()).toEqual([hostCommand('finish-image-upload', { ...anchor, markdown: markup })]);
        const editorBody = draft.body + '\n' + markup;
        await emit('UPLOAD_COMMAND_RESULT', { command: 'finish-image-upload', ...anchor, accepted: true });
        await emit('SNAPSHOT', { documentEpoch: 0, snapshot: nonEmptyRichSnapshot(2, editorBody) });
        expect(sent()).toContainEqual(hostCommand('host-action-result', { requestId: 'video-upload-1' }));
        expect(upload).toHaveBeenCalledTimes(1);
        expect(
          (await loadTopicDraft('yaohuo', draft.identityKey, edit ? 'edit:123' : 'create'))?.attachments
        ).toMatchObject([{ status: 'uploaded', markup }]);

        if (scenario === 'upload-before-visible-true') await view.rerender(<NativeStackHarness appActive />);
        expect(pick).toHaveBeenCalledTimes(1);
        expect(completions()).toHaveLength(1);
      } finally {
        ReactNative.AppState.currentState = initialAppState;
        focusManager.setFocused(undefined);
        await view.unmount();
      }
    }
  );

  it('blocks queued toolbar actions throughout a request started from the attachment panel', async () => {
    mockUseRealEditor = true;
    const draft = draftFor('nodeseek');
    let inProgress = false;
    const overrides: Partial<Controller> = {
      isAttachmentUploadInProgress: () => inProgress
    };
    const view = await renderDraft(draft, overrides);
    const { webView, emit, load, request } = editorBridge(view);
    await load();
    await emit('TOOLBAR_STATE', { documentEpoch: 0, state: readyToolbar });
    const imageButton = view.getByLabelText('图片');
    expect(imageButton).toBeEnabled();
    webView.props.postMessageMock.mockClear();

    // The upload reservation is already owned even before React renders attachmentPhase.
    inProgress = true;
    await fireEvent.press(imageButton);
    await completeKeyboardAction(() => request('queued-toolbar-upload', 'upload-image', { uploadId: 'other-image' }));
    const commands = postedMessages(webView);
    expect(commands).toContainEqual(
      hostCommand('host-action-result', { requestId: 'queued-toolbar-upload', error: '请等待当前上传完成' })
    );
    expect(commands).not.toContainEqual(hostCommand('toolbar-action', { documentEpoch: 0, action: 'upload-image' }));
    expect(commands).not.toContainEqual(
      hostCommand('begin-image-upload', { documentEpoch: 0, uploadId: 'other-image' })
    );

    await view.rerender(draftScreen(draft, { ...overrides, attachmentPhase: 'uploading' }));
    expect(view.getByLabelText('图片')).toBeDisabled();
    expect(mockStructuredProps.readOnly).toBe(false);
    inProgress = false;
    await view.rerender(draftScreen(draft, overrides));
    expect(view.getByLabelText('图片')).toBeEnabled();

    await openTopicMore(view);
    inProgress = true;
    await view.rerender(draftScreen(draft, { ...overrides, attachmentPhase: 'picking' }));
    await press(view.getByLabelText('关闭发帖选项'));
    expect(view.getByLabelText('图片')).toBeDisabled();
    expect(mockStructuredProps.readOnly).toBe(false);

    inProgress = false;
    await view.rerender(draftScreen(draft, overrides));
    expect(view.getByLabelText('图片')).toBeEnabled();
    await view.unmount();
  });

  it('resolves an inserted LinuxDo image URL while its attachment panel upload is still in progress', async () => {
    mockUseRealEditor = true;
    const draft = draftFor('linuxdo');
    const url = 'https://cdn.example.invalid/image.png';
    const shortUrl = 'upload://panel-photo.png';
    const resolveUpload = jest.fn<Controller['editorServices']['onResolveLinuxDoUpload']>(async () => url);
    const overrides: Partial<Controller> = {
      attachmentPhase: 'uploading',
      isAttachmentUploadInProgress: () => true,
      editorServices: { ...controllerFor(draft).editorServices, onResolveLinuxDoUpload: resolveUpload }
    };
    const view = await renderDraft(draft, overrides);
    const { webView, load, request } = editorBridge(view);
    await load();
    await request('panel-image-url', 'resolve-linuxdo-upload', { shortUrl });
    expect(postedMessages(webView)).toContainEqual(
      hostCommand('host-action-result', { requestId: 'panel-image-url', result: { url } })
    );
    expect(resolveUpload).toHaveBeenCalledWith(shortUrl);
  });

  it('reports unavailable posting rules before opening the keyboard handoff or media placeholder', async () => {
    mockUseRealEditor = true;
    const draft = draftFor('yaohuo');
    const pickAttachments = jest.fn<Controller['pickAttachments']>();
    const view = await renderDraft(draft, { context: null, pickAttachments });
    const { webView, load, request } = editorBridge(view);
    await load();
    webView.props.postMessageMock.mockClear();
    jest.mocked(ReactNative.UIManager.dispatchViewManagerCommand).mockClear();

    await request('video-without-rules', 'upload-video', { uploadId: 'without-rules' });
    expect(postedMessages(webView)).toContainEqual(
      hostCommand('host-action-result', { requestId: 'video-without-rules', error: '请先加载当前站点的发帖设置' })
    );
    expect(jest.mocked(ReactNative.UIManager.dispatchViewManagerCommand)).not.toHaveBeenCalled();
    expect(postedMessages(webView)).not.toContainEqual(
      hostCommand('begin-image-upload', { documentEpoch: 0, uploadId: 'without-rules' })
    );
    expect(pickAttachments).not.toHaveBeenCalled();
    await view.unmount();
  });

  it.each([
    ['nodeseek', '公开', '阅读权限'],
    ['linuxdo', '普通主题', '问答／帖子投票主题'],
    ['yaohuo', '普通帖', '悬赏妖晶（选填，至少 1000）']
  ] satisfies [TopicCreationSource, string, string][])(
    'opens %s settings directly from the page with the current value visible',
    async (source, value, field) => {
      const view = await renderDraft(draftFor(source));
      const settings = view.getByRole('button', { name: '帖子设置' });
      expect(within(settings).getByText(value)).toBeTruthy();
      await press(settings);
      expect(source === 'nodeseek' ? view.getByText(field) : view.getByLabelText(field)).toBeTruthy();
      await press(view.getByLabelText('关闭发帖选项'));
      expect(view.getByLabelText('帖子标题').props.value).toBe('草稿标题');
    }
  );
  it('positions the page viewport from the current IME frame before reactions run', async () => {
    const view = await renderDraft(draftFor('linuxdo'));
    const padding = keyboardPaddingReader(view);
    expect(mockKeyboardStreams.size).toBe(1);
    expect(padding()).toBe(0);
    // Native animation values can change before the reaction mappers run.
    for (const [height, state, expectedPadding] of [
      [336, KeyboardState.OPENING, 312],
      [120, KeyboardState.CLOSING, 96],
      [0, KeyboardState.CLOSED, 0]
    ] as const) {
      setKeyboardValues(height, state);
      expect(padding()).toBe(expectedPadding);
    }
  });
  it('applies keyboard closing frames without waiting for a React render', async () => {
    const view = await renderDraft(draftFor('nodeseek'));
    await keyboardFrame(336);
    const [keyboard] = mockKeyboardStreams;
    const styles = [view.getByTestId('create-topic-keyboard-viewport').props.style].flat(Infinity);
    const update = styles.map((style) => mockKeyboardStyles.get(style)).find(Boolean)! as (() => {
      paddingBottom?: number;
    }) & { __closure?: Record<string, unknown> };
    // The native mapper follows shared values inside plain objects, but never enters another worklet's closure.
    const subscribesToHeight = (input: unknown): boolean =>
      input === keyboard.height ||
      (typeof input === 'object' &&
        input !== null &&
        (Array.isArray(input) || Object.getPrototypeOf(input) === Object.prototype) &&
        Object.values(input).some(subscribesToHeight));
    const updatesWithKeyboard = subscribesToHeight(update.__closure);
    let padding = update().paddingBottom;
    expect(padding).toBe(312);
    const closingFrames = [
      [140, KeyboardState.CLOSING],
      [0, KeyboardState.CLOSED]
    ].map(([height, state]) => {
      keyboard.height.value = height;
      keyboard.state.value = state;
      if (updatesWithKeyboard) padding = update().paddingBottom;
      return padding;
    });
    expect(closingFrames).toEqual([116, 0]);
  });
  it('follows a fresh keyboard cycle after window focus returns even if its window inset events lag', async () => {
    const view = await renderDraft(draftFor('nodeseek'));
    const padding = keyboardPaddingReader(view);
    const windowInsets = (focusEpoch: number, focused: boolean, keyboardBottom: number) =>
      fireEvent(view.getByTestId('topic-keyboard-host'), 'imeInsets', {
        nativeEvent: { bottom: keyboardBottom, keyboardBottom, focusEpoch, focused }
      });
    await windowInsets(1, false, 0);
    await windowInsets(2, true, 0);

    const frames: (number | undefined)[] = [];
    await keyboardFrame(180, KeyboardState.OPENING);
    frames.push(padding());
    await keyboardFrame(336, KeyboardState.OPEN);
    frames.push(padding());
    await windowInsets(2, true, 336);
    frames.push(padding());
    await keyboardFrame(140, KeyboardState.CLOSING);
    frames.push(padding());
    await keyboardFrame(0, KeyboardState.CLOSED);
    frames.push(padding());
    expect(frames).toEqual([156, 312, 312, 116, 0]);

    await windowInsets(2, true, 336);
    expect(padding()).toBe(0);
    await windowInsets(3, false, 0);
    await keyboardFrame(320, KeyboardState.CLOSING);
    await windowInsets(4, true, 290);
    await keyboardFrame(320, KeyboardState.OPEN);
    expect(padding()).toBe(266);
    await keyboardFrame(100, KeyboardState.CLOSING);
    expect(padding()).toBe(76);
    await keyboardFrame(0, KeyboardState.CLOSED);
    await windowInsets(3, true, 336);
    expect(padding()).toBe(0);
  });

  it('releases the page keyboard viewport while a modal or another activity owns input', async () => {
    mockUseRealEditor = true;
    const view = await renderDraft(draftFor('nodeseek'));
    const { webView, load } = editorBridge(view);
    await load();
    const messages = () => postedMessages(webView);
    const padding = keyboardPaddingReader(view);
    expect(mockKeyboardStreams.size).toBe(1);
    await keyboardFrame(336);
    expect(padding()).toBeGreaterThan(300);
    // Keep this window and its observer until the native hide has completed.
    const firstCommand = jest.mocked(ReactNative.UIManager.dispatchViewManagerCommand).mock.calls.length;
    const pendingPresses: Promise<void>[] = [];
    await act(() => {
      pendingPresses.push(fireEvent.press(view.getByLabelText('附件与草稿')));
    });
    expect(mockKeyboardStreams.size).toBe(1);
    expect(view.queryByLabelText('关闭发帖选项')).toBeNull();
    await act(() => {
      pendingPresses.push(fireEvent.press(view.getByLabelText('切换发帖网站')));
    });
    expect(view.queryByText('正在准备选择，请稍候')).toBeNull();
    expect(
      jest
        .mocked(ReactNative.UIManager.dispatchViewManagerCommand)
        .mock.calls.slice(firstCommand)
        .filter(([, command]) => command === 'hideKeyboard')
    ).toHaveLength(1);
    expect(messages()).not.toContainEqual({ type: 'COMMAND', payload: { name: 'blur' } });
    await keyboardFrame(0);
    await act(async () => {
      acknowledgeKeyboardHidesSince(firstCommand);
      await Promise.all(pendingPresses);
    });
    await waitFor(() => expect(view.getByLabelText('关闭发帖选项')).toBeTruthy());
    expect(messages()).toContainEqual({ type: 'COMMAND', payload: { name: 'blur' } });
    expect(mockKeyboardStreams.size).toBe(0);
    expect(padding()).toBe(0);
    webView.props.postMessageMock.mockClear();
    await press(view.getByLabelText('关闭发帖选项'));
    expect(view.getByTestId('structured-composer-webview')).toBe(webView);
    expect(messages()).not.toContainEqual({ type: 'COMMAND', payload: { name: 'focus' } });
    expect(mockKeyboardStreams.size).toBe(1);
    expect(padding()).toBe(0);
    await keyboardFrame(336);
    await view.rerender(<Harness active={false} initialDraft={draftFor('nodeseek')} />);
    expect(mockKeyboardStreams.size).toBe(0);
    expect(padding()).toBe(0);
    await view.rerender(draftScreen(draftFor('nodeseek')));
    expect(mockKeyboardStreams.size).toBe(1);
    expect(padding()).toBe(0);
  });
  it('closes the Yaohuo UBB panel when opening settings and retains the body on return', async () => {
    const view = await renderDraft(draftFor('yaohuo'));
    expect(mockStructuredProps.intent.site).toBe('yaohuo');
    await act(() => mockStructuredProps.onPanelChange?.(true));
    expect(view.getByLabelText('查看标题与标签')).toBeTruthy();
    await press(view.getByRole('button', { name: '帖子设置' }));
    expect(mockStructuredProps.dismissPanels).toBe(true);
    expect(view.getByLabelText('悬赏妖晶（选填，至少 1000）')).toBeTruthy();
    await press(view.getByLabelText('关闭发帖选项'));
    await act(() => mockStructuredProps.onPanelChange?.(false));
    expect(mockStructuredProps.content).toBe('正文');
    expect(view.getByLabelText('帖子标题').props.value).toBe('草稿标题');
  });

  it('lets title editing take focus from the Yaohuo UBB panel', async () => {
    const view = await renderDraft(draftFor('yaohuo'));
    await act(() => mockStructuredProps.onPanelChange?.(true));
    expect(view.queryByLabelText('帖子标题')).toBeNull();
    const focus = jest.spyOn(nativeHostMocks.textInput, 'focus');
    try {
      await press(view.getByRole('button', { name: '查看标题与标签' }));
      await waitFor(() => expect(mockStructuredProps.dismissPanels).toBe(true));
      await waitFor(() => expect(focus).toHaveBeenCalled());
    } finally {
      focus.mockRestore();
    }
    expect(view.getByLabelText('帖子标题').props.value).toBe('草稿标题');
    expect(mockStructuredProps.content).toBe('正文');
  });

  it('waits for the embedded viewport native hide completion before dispatching an image picker', async () => {
    const { frame, drawFrame } = captureAnimationFrames();
    try {
      const view = await renderDraft(draftFor('nodeseek'));
      const advance = (height: number, state: number) => keyboardFrame(height, state, drawFrame);
      await advance(336, KeyboardState.CLOSING);
      const opened = jest.fn();
      const firstCommand = jest.mocked(ReactNative.UIManager.dispatchViewManagerCommand).mock.calls.length;
      const waiting = mockStructuredProps.awaitKeyboardSettled!().then(opened);
      await advance(0, KeyboardState.CLOSING);
      expect(opened).not.toHaveBeenCalled();
      await act(() => acknowledgeKeyboardHidesSince(firstCommand));
      await advance(0, KeyboardState.CLOSED);
      expect(opened).not.toHaveBeenCalled();
      await advance(0, KeyboardState.CLOSED);
      await waiting;
      expect(opened).toHaveBeenCalledTimes(1);
      expect(mockKeyboardStreams.size).toBe(1);
      await view.unmount();
    } finally {
      frame.mockRestore();
    }
  });
  it('keeps title metadata and its summary exclusive across keyboard frames and title editing', async () => {
    const original = Dimensions.get('window');
    Dimensions.set({ window: { width: 343, height: 609, scale: 2.625, fontScale: 1.4 } });
    try {
      const view = await renderDraft(draftFor('linuxdo'));
      const expectMetadata = (collapsed: boolean) => {
        expect(Boolean(view.queryByLabelText('帖子标题'))).toBe(!collapsed);
        expect(Boolean(view.queryByLabelText('查看标题与标签'))).toBe(collapsed);
        expect(view.getByRole('button', { name: '帖子设置' })).toBeVisible();
        expect(view.getByRole('button', { name: '附件与草稿' })).toBeVisible();
      };
      await applyInsets(283);
      expectMetadata(true);
      const title = view.getByLabelText('帖子标题', { includeHiddenElements: true });
      await fireEvent(title, 'focus');
      expectMetadata(false);
      await fireEvent.changeText(title, '仍然可以修改的标题');
      expect(title.props.value).toBe('仍然可以修改的标题');
      await fireEvent(title, 'blur');
      expectMetadata(true);
      // Native insets reach zero before the queued React keyboard update commits.
      mockQueuedJS = [];
      await applyInsets(0);
      expectMetadata(true);
      await act(() => {
        const queued = mockQueuedJS!;
        mockQueuedJS = null;
        queued.forEach((callback) => callback());
      });
      expectMetadata(false);
    } finally {
      await act(() => Dimensions.set({ window: original }));
    }
  });
  it('keeps metadata compact while a tools-to-body return waits for its first native keyboard frame', async () => {
    const { view, webView, send, initialSource, expectExpanded, returnFromPanel } =
      await renderKeyboardEditor('linuxdo');
    await send('PANEL_CHANGED', { documentEpoch: 0, open: true });
    expect(view.getByLabelText('查看标题与标签')).toBeTruthy();
    await returnFromPanel();
    expect(view.queryByLabelText('帖子标题')).toBeNull();
    expect(view.getByLabelText('查看标题与标签')).toBeTruthy();
    expect(webView.props.requestFocusMock).toHaveBeenCalledTimes(1);
    await keyboardFrame(283);
    expect(view.getByLabelText('查看标题与标签')).toBeTruthy();
    await keyboardFrame(0);
    expectExpanded();
    await send('PANEL_CHANGED', { documentEpoch: 0, open: true });
    await send('PANEL_CHANGED', { documentEpoch: 0, open: false });
    expect(view.getByLabelText('帖子标题')).toBeTruthy();
    expect(view.getByTestId('structured-composer-webview')).toBe(webView);
    expect(webView.props.source).toBe(initialSource);
    expect(JSON.parse(view.getByTestId('draft-state').props.children).body).toBe('正文');
  });
  it('does not retain a handoff when the body already owns an open keyboard without a tools panel', async () => {
    const { view, webView: editor, send, expectExpanded } = await renderKeyboardEditor('linuxdo');
    await keyboardFrame(283, KeyboardState.OPEN);
    await send('RETURN_TO_EDITOR', { documentEpoch: 0 });
    await keyboardFrame(120, KeyboardState.CLOSING);
    await keyboardFrame(0, KeyboardState.CLOSED);
    expectExpanded();
    expect(view.getByTestId('structured-composer-webview')).toBe(editor);
  });
  it.each([
    { source: 'linuxdo', finishesHide: true },
    { source: 'yaohuo', finishesHide: false }
  ] as const)(
    'keeps the $source return pending through an older keyboard hide (finishesHide=$finishesHide)',
    async ({ source, finishesHide }) => {
      const { view, webView: editor, send, expectExpanded, returnFromPanel } = await renderKeyboardEditor(source);
      await keyboardFrame(283, KeyboardState.OPEN);
      await send('PANEL_CHANGED', { documentEpoch: 0, open: true });
      // A return intent can reach JS before the old hide has reached zero.
      await keyboardFrame(240, KeyboardState.CLOSING);
      await returnFromPanel();
      await send('RETURN_TO_EDITOR', { documentEpoch: 0 });
      expect(view.getByLabelText('查看标题与标签')).toBeTruthy();
      if (finishesHide) {
        await keyboardFrame(0, KeyboardState.CLOSED);
        expect(view.queryByLabelText('帖子标题')).toBeNull();
        expect(view.getByLabelText('查看标题与标签')).toBeTruthy();
      }
      // Both a completed hide and a reversal at nonzero height are valid inputs.
      await keyboardFrame(120, KeyboardState.OPENING);
      await keyboardFrame(283, KeyboardState.OPEN);
      expect(view.getByLabelText('查看标题与标签')).toBeTruthy();
      // Once the new keyboard owns focus, a later ordinary hide must expand metadata.
      await keyboardFrame(120, KeyboardState.CLOSING);
      await keyboardFrame(0, KeyboardState.CLOSED);
      expectExpanded();
      expect(view.getByTestId('structured-composer-webview')).toBe(editor);
      expect(JSON.parse(view.getByTestId('draft-state').props.children).body).toBe('正文');
    }
  );
  it.each(['title', 'inactive', 'read-only', 'new-draft', 'panel', 'preview'] as const)(
    'cancels an unstarted body keyboard handoff when the %s takes ownership',
    async (owner) => {
      const { view, draft, send, expectExpanded, returnFromPanel } = await renderKeyboardEditor('linuxdo');
      await send('PANEL_CHANGED', { documentEpoch: 0, open: true });
      await returnFromPanel();
      expect(view.getByLabelText('查看标题与标签')).toBeTruthy();
      if (owner === 'title') {
        const title = view.getByLabelText('帖子标题', { includeHiddenElements: true });
        await fireEvent(title, 'focus');
        await fireEvent(title, 'blur');
      } else if (owner === 'inactive') {
        await view.rerender(<Harness initialDraft={draft} active={false} />);
        await view.rerender(draftScreen(draft));
      } else if (owner === 'read-only') {
        await view.rerender(draftScreen(draft, { busy: true }));
        await view.rerender(draftScreen(draft));
      } else if (owner === 'new-draft') {
        const replacement = { ...draft, id: 'replacement', body: '替换草稿的正文' };
        await view.rerender(draftScreen(draft, { draft: replacement }));
        expect(initialDocumentJson(view.getByTestId('structured-composer-webview')).parsed).toMatchObject({
          type: 'INIT',
          payload: { markdown: replacement.body }
        });
      } else if (owner === 'panel') {
        await send('PANEL_CHANGED', { documentEpoch: 0, open: true });
        await send('PANEL_CHANGED', { documentEpoch: 0, open: false });
      } else {
        await send('REQUEST_HOST_ACTION', { requestId: 'preview', action: 'preview-topic' });
        await send('REQUEST_HOST_ACTION', { requestId: 'edit', action: 'preview-topic' });
      }
      expectExpanded();
      if (owner !== 'new-draft') expect(JSON.parse(view.getByTestId('draft-state').props.children).body).toBe('正文');
    }
  );
  it.each([
    { nativeBarHeight: 52, topInset: 24, expectedTop: 52 },
    { nativeBarHeight: 24, topInset: 60, expectedTop: 60 }
  ])(
    'keeps the header below the larger top obstruction without double padding ($expectedTop dp)',
    async ({ nativeBarHeight, topInset, expectedTop }) => {
      const nativeBar = jest.replaceProperty(NativeStatusBar, 'currentHeight', nativeBarHeight);
      try {
        const view = await render(<Harness topInset={topInset} />);
        const safeArea = view.getByTestId('create-topic-safe-area');
        expect(StyleSheet.flatten(safeArea.props.style).paddingTop).toBe(expectedTop);
        expect(safeArea.props.edges).toMatchObject({ top: 'off', bottom: 'additive' });
      } finally {
        nativeBar.restore();
      }
    }
  );
  it('keeps the account and one editor action bar visible while moving draft deletion into more', async () => {
    mockUseRealEditor = true;
    const discard = jest.fn<Controller['discard']>(async () => undefined);
    const view = await renderDraft(draftFor('nodeseek'), { discard });
    expect(view.getByLabelText('切换发帖网站').props.accessibilityHint).toContain('nodeseek-writer');
    expect(view.queryByTestId('structured-composer-footer')).toBeNull();
    expectNoLabels(view, '附件', '丢弃草稿');
    await openTopicMore(view);
    expect(view.getAllByRole('button', { name: '帖子设置' })).toHaveLength(1);
    await press(view.getByLabelText('丢弃草稿'));
    expect(discard).toHaveBeenCalledTimes(1);
  });

  it.each(['nodeseek', 'linuxdo', 'yaohuo'] as const)(
    'starts %s image insertion from the editor and keeps recovery records separate from files',
    async (source) => {
      const pickAttachments = jest.fn<Controller['pickAttachments']>(async () => undefined);
      const context = source === 'linuxdo' ? { ...linuxdoContext, canUploadAttachments: false } : contextFor(source);
      const view = await renderDraft(draftFor(source), { context, pickAttachments });
      if (source === 'linuxdo') {
        await openTopicMore(view);
        await press(view.getByLabelText('附件'));
        expect(view.queryByLabelText('选择附件')).toBeNull();
        expect(view.getByText('当前账号和站点规则不支持普通附件。')).toBeTruthy();
        await press(view.getByLabelText('关闭发帖选项'));
      }
      const onPickerOpening = jest.fn();
      await completeKeyboardAction(() => mockStructuredProps.onUploadImage?.(onPickerOpening));
      expect(pickAttachments).toHaveBeenCalledWith('image', 'editor', onPickerOpening);
      await openTopicMore(view);
      const label = source === 'yaohuo' ? '图片与视频上传记录' : '图片上传记录';
      await press(view.getByLabelText(label));
      expect(view.getByText('还没有' + label)).toBeTruthy();
      expectNoLabels(view, '选择附件', '选择本地文件', '选择图片');
    }
  );

  it('keeps uploaded images out of the LinuxDo file panel while retaining both records', async () => {
    const draft = draftFor('linuxdo');
    draft.attachments = [
      photoAttachment('file:///draft/photo.png', 'uploaded'),
      uploadedFile('file', 'file:///draft/a.txt', '[a.txt|attachment](upload://a.txt)')
    ];
    const view = await renderDraft(draft);
    await openTopicMore(view);
    await press(view.getByLabelText('附件 1'));
    expect(view.getByText('a.txt')).toBeTruthy();
    expect(view.queryByText('photo.png')).toBeNull();
    expect(view.queryByLabelText('选择图片')).toBeNull();
    await press(view.getByLabelText('关闭发帖选项'));
    await openTopicMore(view);
    await press(view.getByLabelText('图片上传记录'));
    expect(view.getByText('photo.png')).toBeTruthy();
    expect(view.queryByText('a.txt')).toBeNull();
    expect(view.getByLabelText('插入正文 photo.png')).toBeTruthy();
  });

  it.each(['image-only', 'image-mixed', 'file-mixed', 'unknown-file'] as const)(
    'locates %s rule failures in the affected media panel',
    async (kind) => {
      const draft = draftFor('linuxdo');
      draft.attachments = [
        photoAttachment('file:///photo.png', 'uploaded'),
        ...(kind === 'image-only'
          ? []
          : [uploadedFile('document', 'file:///a.pdf', '[a.pdf|attachment](upload://a.pdf)')])
      ];
      const context = { ...linuxdoContext, allowedExtensions: kind === 'file-mixed' ? ['png'] : ['pdf'] };
      if (kind === 'unknown-file') {
        draft.attachments[0]!.status = 'queued';
        draft.attachments[1]!.status = 'unknown';
        const view = await renderDraft(draft);
        await press(view.getByRole('button', { name: '上传结果待核对，查看记录' }));
        expect(view.getByText('a.pdf')).toBeTruthy();
        return;
      }
      const errors = { attachments: '附件格式或大小不符合当前站点限制' };
      const view = await renderDraft(draft, { context, errors });
      expect(view.getByText(kind === 'file-mixed' ? 'a.pdf' : 'photo.png')).toBeTruthy();
      expect(view.queryByText(kind === 'file-mixed' ? 'photo.png' : 'a.pdf')).toBeNull();
      if (kind !== 'image-only') {
        await press(view.getByLabelText(kind === 'file-mixed' ? '查看图片上传记录' : '查看附件'));
        expect(view.getByText(kind === 'file-mixed' ? 'photo.png' : 'a.pdf')).toBeTruthy();
      }
    }
  );

  it('reveals the editor when an upload starts and lets the user reopen its progress panel', async () => {
    const draft = draftFor('linuxdo');
    const view = await renderDraft(draft);
    await openTopicMore(view);
    await press(view.getByLabelText('图片上传记录'));
    expect(view.getByText('还没有图片上传记录')).toBeTruthy();
    await view.rerender(draftScreen(draft, { attachmentPhase: 'uploading' }));
    expect(view.queryByText('还没有图片上传记录')).toBeNull();
    await openTopicMore(view);
    await press(view.getByLabelText('图片上传记录'));
    expect(view.getByText('还没有图片上传记录')).toBeTruthy();
  });

  it('does not reopen a media panel when a retry settles under an existing validation error', async () => {
    const draft = draftFor('linuxdo');
    draft.attachments = [photoAttachment('file:///photo.png', 'failed')];
    const errors = { attachments: '请先完成附件上传，或移除未完成的附件' };
    const view = await renderDraft(draft, { errors });
    expect(view.getByText('图片上传记录')).toBeTruthy();
    await view.rerender(draftScreen(draft, { errors, attachmentPhase: 'uploading' }));
    expect(view.queryByLabelText('关闭发帖选项')).toBeNull();
    await view.rerender(
      draftScreen(draft, {
        errors,
        attachmentPhase: 'idle',
        draft: {
          ...draft,
          attachments: draft.attachments.map((file) => ({
            ...file,
            status: 'uploaded',
            markup: '![photo](upload://photo.png)'
          }))
        }
      })
    );
    expect(view.queryByLabelText('关闭发帖选项')).toBeNull();
  });

  it('shows local thumbnails and precise actions for queued, uploaded, failed and uncertain attachments', async () => {
    const draft = draftFor('linuxdo');
    draft.attachments = (['queued', 'uploaded', 'failed', 'unknown', 'uploading'] as const).map((status, index) => ({
      id: status,
      uri: `file:///draft/${status}.png`,
      name: `${status}.png`,
      size: 1200 + index,
      mimeType: 'image/png',
      kind: 'image',
      status,
      description: '',
      ...(status === 'uploaded' ? { markup: '![image](https://example.com/image.png)' } : {})
    }));
    const uploadFiles = jest.fn<Controller['uploadFiles']>(async () => undefined);
    const view = await renderDraft(draft, { uploadFiles });
    await openTopicMore(view);
    await press(view.getByLabelText('图片上传记录'));
    expect(view.getByLabelText('queued.png 缩略图').props.source).toEqual({ uri: 'file:///draft/queued.png' });
    expect(view.getByLabelText('插入正文 uploaded.png')).toBeTruthy();
    expectNoLabels(view, '上传并插入 uploaded.png', '上传并插入 uploading.png');
    expect(view.getByLabelText('重试上传 failed.png')).toBeTruthy();
    expect(view.getAllByText(/上传结果待核对/)).toHaveLength(2);
    await press(view.getByLabelText('核对后重传 unknown.png'));
    expect(uploadFiles).toHaveBeenCalledWith([draft.attachments[3]], 'panel');
    await press(view.getByLabelText('上传并插入 queued.png'));
    expect(uploadFiles).toHaveBeenCalledWith([draft.attachments[0]], 'panel');
    expect(view.getByText('移出草稿不会删除已插入的正文链接，也不会删除网站上的文件。')).toBeTruthy();
    await fireEvent(view.getByLabelText('queued.png 缩略图'), 'error');
    expect(view.queryByLabelText('queued.png 缩略图')).toBeNull();
  });

  it.each([
    ['linuxdo', 'failed', '核对账号'],
    ['yaohuo', 'unconfirmed', '核对账号'],
    ['nodeseek', 'checking', '核对中'],
    ['yaohuo', 'anonymous', '登录当前网站'],
    ['linuxdo', 'initial', '登录当前网站']
  ] as const)('routes a draftless %s composer with %s identity to %s', async (source, state, label) => {
    const onCheckAccount = jest.fn();
    const onOpenAccount = jest.fn<ComponentProps<typeof TopicComposerScreen>['onOpenAccount']>();
    const session = createAccountSessionViewModel({
      ...createAccountSessionSnapshot(source),
      ...(state === 'unconfirmed' ? { currentUser: sessions[source].currentUser, status: 'logged-in' as const } : {}),
      identityTrust: state === 'anonymous' ? 'none' : 'unknown',
      isVerifying: state === 'checking',
      lastError: state === 'initial' || state === 'checking' ? undefined : '核对请求失败'
    });
    const view = await render(
      <Harness
        initialDraft={draftFor(source)}
        overrides={{ draft: null, session }}
        sessionModels={{ ...sessions, [source]: session }}
        onOpenAccount={onOpenAccount}
        onCheckAccount={onCheckAccount}
      />
    );
    await fireEvent.press(view.getByRole('button', { name: label }));
    if (state === 'failed' || state === 'unconfirmed') expect(onCheckAccount).toHaveBeenCalledWith(source);
    else expect(onCheckAccount).not.toHaveBeenCalled();
    if (state === 'initial' || state === 'anonymous') expect(onOpenAccount).toHaveBeenCalledWith(source);
    else expect(onOpenAccount).not.toHaveBeenCalled();
  });

  it.each(['unknown', 'restore', 'checking', 'logout'] as const)(
    'checks only the draft account for an unwritable %s session',
    async (state) => {
      const onOpenAccount = jest.fn<ComponentProps<typeof TopicComposerScreen>['onOpenAccount']>();
      const onCheckAccount = jest.fn();
      const session = {
        ...sessions.yaohuo,
        hasConfirmedAccount: false,
        identityTrust: 'unknown' as const,
        isVerifying: state === 'checking',
        ...(state === 'restore' ? { restoreFailed: true as const } : {}),
        ...(state === 'logout' ? { loggingOut: true as const } : {})
      };
      const view = await render(
        <Harness
          initialDraft={draftFor('yaohuo')}
          overrides={{ session }}
          onOpenAccount={onOpenAccount}
          onCheckAccount={onCheckAccount}
        />
      );
      await fireEvent.press(view.getByText('检测登录'));
      expect(onOpenAccount).not.toHaveBeenCalled();
      if (state === 'checking' || state === 'logout') expect(onCheckAccount).not.toHaveBeenCalled();
      else expect(onCheckAccount).toHaveBeenCalledWith('yaohuo');
    }
  );

  it.each(['login', 'verification'] as const)(
    'offers %s after a rules failure while preserving the editable draft',
    async (action) => {
      const onOpenAccount = jest.fn<ComponentProps<typeof TopicComposerScreen>['onOpenAccount']>();
      const reloadContext = jest.fn();
      const view = await render(
        <Harness
          initialDraft={draftFor('linuxdo')}
          onOpenAccount={onOpenAccount}
          overrides={{
            context: null,
            contextError: action === 'login' ? '登录已过期' : '请完成原站验证后重试',
            contextAccountAction: action,
            reloadContext
          }}
        />
      );
      expect(onOpenAccount).not.toHaveBeenCalled();
      expect(view.getByLabelText('帖子标题').props.value).toBe('草稿标题');
      await press(view.getByText(action === 'login' ? '去登录' : '去验证'));
      if (action === 'login') expect(onOpenAccount).toHaveBeenCalledWith('linuxdo');
      else
        expect(onOpenAccount).toHaveBeenCalledWith(
          'linuxdo',
          '请完成原站验证后重试',
          expect.objectContaining({ kind: 'website', isCurrent: expect.any(Function) })
        );
      await press(view.getByText('重试加载规则'));
      expect(reloadContext).toHaveBeenCalledTimes(1);
      expect(mockStructuredProps.readOnly).toBe(false);
    }
  );

  it.each(['linuxdo', 'nodeseek'] as const)(
    'keeps a pending %s WebView snapshot alive while concealing the old account draft during recovery',
    async (source) => {
      mockUseRealEditor = true;
      const draft = draftFor(source);
      const editorRef = createRef<StructuredReplyComposerHandle>();
      const view = await renderDraft(draft, { editorRef });
      const { webView, load, emit } = editorBridge(view);
      const postMessage = webView.props.postMessageMock;
      await load();
      const { pending } = await act(() => ({ pending: editorRef.current!.requestSnapshot() }));
      const request = postedMessages(webView).findLast((event: { type: string }) => event.type === 'REQUEST_SNAPSHOT');
      const nextSessions = {
        ...sessions,
        [source]: {
          ...sessions[source],
          currentUser: { ...sessions[source].currentUser!, id: '8', username: 'next-account' }
        }
      };
      await view.rerender(
        <Harness initialDraft={draft} sessionModels={nextSessions} overrides={{ loading: true, editorRef }} />
      );
      expect(view.queryByLabelText('帖子标题')).toBeNull();
      expect(view.getByTestId('draft-owner-overlay')).toBeTruthy();
      expect(view.getByRole('status', { name: '恢复草稿中', busy: true })).toBeTruthy();
      expect(
        view.getByTestId('structured-composer-webview', { includeHiddenElements: true }).props.postMessageMock
      ).toBe(postMessage);
      const latest = nonEmptyRichSnapshot(1, '尚未自动保存的输入');
      await emit('SNAPSHOT', { requestId: request.payload.requestId, documentEpoch: 0, snapshot: latest });
      await expect(pending!).resolves.toEqual(latest);
      expect(postedMessages(webView).filter((event: { type: string }) => event.type === 'INIT')).toHaveLength(0);
    }
  );
  it.each(['account', 'source'] as const)(
    'offers recovery after a failed %s switch while keeping the old draft hidden',
    async (kind) => {
      const draft = draftFor('nodeseek');
      const retryDraft = jest.fn();
      const changedSessions = {
        ...sessions,
        nodeseek: { ...sessions.nodeseek, currentUser: { ...sessions.nodeseek.currentUser!, id: '8' } }
      };
      const view = await render(
        <Harness
          initialDraft={draft}
          sessionModels={kind === 'account' ? changedSessions : sessions}
          overrides={{
            source: kind === 'source' ? 'linuxdo' : 'nodeseek',
            loading: false,
            error: '草稿保存失败',
            retryDraft
          }}
        />
      );
      expect(view.getByTestId('draft-owner-overlay')).toBeTruthy();
      expect(view.queryByLabelText('帖子标题')).toBeNull();
      await press(view.getByLabelText('重试保存并恢复'));
      expect(retryDraft).toHaveBeenCalledTimes(1);
    }
  );
  it('shows revoked category and reading permissions before publication without changing the draft', async () => {
    const draft = draftFor('nodeseek');
    if (draft.source !== 'nodeseek') throw new Error('Unexpected fixture');
    draft.rank = 5;
    const view = await renderDraft(draft, {
      context: {
        source: 'nodeseek',
        categories: [{ id: '1', name: '日常交流', canCreate: false }],
        ranks: [0, 1],
        insideFee: 5
      }
    });
    expectTexts(view, '请选择可发帖的版块', '当前账号不能使用这个阅读权限');
    expect(within(view.getByRole('button', { name: '帖子设置' })).getByText('Lv5')).toBeTruthy();
    await press(view.getByLabelText('日常交流'));
    expect(view.getByLabelText('选择版块 日常交流')).toBeDisabled();
    expect(JSON.parse(view.getByTestId('draft-state', { includeHiddenElements: true }).props.children).rank).toBe(5);
  });

  it('shows the current required tag group before publication', async () =>
    withTagSearchFakeTimers(async () => {
      const context: TopicCreationContext = {
        ...linuxdoContext,
        categories: [
          { id: '1', name: '日常交流', requiredTagGroups: [{ name: '领域', minCount: 1, tagNames: ['技术'] }] }
        ]
      };
      const view = await renderDraft(draftFor('linuxdo'), {
        context,
        searchTags: async () => ({ tags: [{ id: 1, name: '技术' }], requiredGroup: { name: '领域', minCount: 1 } })
      });
      expect(view.getByLabelText('选择标签').props.accessibilityHint).toBe('请从领域选择至少 1 个标签');
      expect(view.queryByText('请从领域选择至少 1 个标签')).toBeNull();
      await press(view.getByLabelText('选择标签'));
      await waitFor(() => expect(view.getByRole('checkbox', { name: '标签 技术' })).toBeTruthy());
      expect(view.getAllByText(/请从\s*领域\s*选择至少 1 个标签/)).toHaveLength(1);
      await press(view.getByRole('checkbox', { name: '标签 技术' }));
      await actAndWait(() => jest.advanceTimersByTimeAsync(350));
      expect(view.queryByText(/请从\s*领域\s*选择至少 1 个标签/)).toBeNull();
    }));

  it('requires a category before searching tags and resumes after category selection', async () =>
    withTagSearchFakeTimers(async () => {
      const draft = { ...draftFor('linuxdo'), categoryId: '' };
      const searchTags = jest.fn(async () => ({ tags: [{ id: 1, name: '技术' }] }));
      const changeCategory = jest.fn(async (_categoryId: string) => undefined);
      const view = await renderDraft(draft, { searchTags, changeCategory });

      await press(view.getByLabelText('选择标签'));
      expect(view.getByText('请先选择版块，再选择标签')).toBeTruthy();
      expect(view.queryByLabelText('搜索标签')).toBeNull();
      expect(view.queryByText('正在读取可用标签…')).toBeNull();
      await actAndWait(() => jest.advanceTimersByTimeAsync(350));
      expect(searchTags).not.toHaveBeenCalled();
      expect(view.queryByText('标签读取失败，请重试')).toBeNull();

      await press(view.getByRole('button', { name: '先选择版块' }));
      await press(view.getByLabelText('选择版块 日常交流'));
      expect(changeCategory).toHaveBeenCalledWith('1');
      await view.rerender(draftScreen(draft, { draft: { ...draft, categoryId: '1' }, searchTags }));
      await press(view.getByLabelText('选择标签'));
      await waitFor(() => expect(view.getByRole('checkbox', { name: '标签 技术' })).toBeTruthy());
      expect(searchTags).toHaveBeenCalledTimes(1);
    }));

  it('searches categories by name or parent and clears the search without changing the draft', async () => {
    const changeCategory = jest.fn<Controller['changeCategory']>(async () => undefined);
    const view = await renderDraft(draftFor('linuxdo'), {
      changeCategory,
      context: {
        ...linuxdoContext,
        categories: [
          ...categories,
          { id: '2', name: '技术' },
          { id: '3', name: 'Dev', parentId: '2' },
          { id: '4', name: '受限', canCreate: false }
        ]
      }
    });
    await press(view.getByLabelText('日常交流'));
    expect(view.getByRole('radio', { name: '选择版块 日常交流' })).toBeChecked();
    await fireEvent.changeText(view.getByLabelText('搜索版块'), '技术');
    expect(view.getByLabelText('选择版块 Dev')).toBeTruthy();
    expect(view.queryByLabelText('选择版块 日常交流')).toBeNull();
    await fireEvent.changeText(view.getByLabelText('搜索版块'), '不存在');
    expect(view.getByText('没有匹配的版块')).toBeTruthy();
    await press(view.getByLabelText('清空搜索'));
    expect(view.getByLabelText('搜索版块').props.value).toBe('');
    expect(view.getByLabelText('选择版块 受限')).toBeDisabled();
    await fireEvent.changeText(view.getByLabelText('搜索版块'), 'dev');
    await press(view.getByLabelText('选择版块 Dev'));
    expect(changeCategory).toHaveBeenCalledWith('3');
    expect(view.queryByLabelText('搜索版块')).toBeNull();
    expect(view.getByLabelText('帖子标题').props.value).toBe('草稿标题');
  });

  it('keeps selected tags removable at the limit and retains them when finishing the panel', async () =>
    withTagSearchFakeTimers(async () => {
      const draft = draftWithTag(1, '技术');
      const searchTags = jest.fn<Controller['searchTags']>(async () => availableTags());
      const view = await renderDraft(draft, { searchTags, context: { ...linuxdoContext, maxTags: 1 } });
      await press(view.getByLabelText('标签 1'));
      await waitFor(() => expect(view.getByRole('checkbox', { name: '标签 技术' })).toBeChecked());
      expect(view.getByRole('checkbox', { name: '标签 交流' })).toBeDisabled();
      await press(view.getByLabelText('移除标签 技术'));
      await waitFor(() => expect(view.getByRole('checkbox', { name: '标签 交流' })).toBeEnabled());
      await press(view.getByRole('checkbox', { name: '标签 交流' }));
      expect(view.getByLabelText('移除标签 交流')).toBeTruthy();
      await press(view.getByRole('button', { name: '完成' }));
      expect(view.queryByLabelText('搜索标签')).toBeNull();
      expect(JSON.parse(view.getByTestId('draft-state', { includeHiddenElements: true }).props.children).tags).toEqual([
        { id: 2, name: '交流' }
      ]);
    }));

  it.each([
    { selected: false, serverTags: [{ id: 10, name: 'Infra', disabled: true, disabledReason: '此版块不可用' }] },
    { selected: true, serverTags: [] }
  ])(
    'does not create infra when a result or the selection already contains Infra (selected $selected)',
    async ({ selected, serverTags }) =>
      withTagSearchFakeTimers(async () => {
        const draft = selected ? draftWithTag(10, 'Infra') : draftFor('linuxdo');
        const searchTags = jest.fn<Controller['searchTags']>(async () => ({ tags: serverTags }));
        const view = await renderDraft(draft, { searchTags });
        await press(view.getByLabelText(selected ? '标签 1' : '选择标签'));
        await fireEvent.changeText(view.getByLabelText('搜索标签'), 'infra');
        await waitFor(() => expect(searchTags.mock.calls.some(([query]) => query === 'infra')).toBe(true));
        if (!selected) expect(await view.findByRole('checkbox', { name: '标签 Infra' })).toBeDisabled();
        expect(view.queryByLabelText('创建标签“infra”')).toBeNull();
      })
  );

  it('treats two result IDs with the same tag name as one selection', async () =>
    withTagSearchFakeTimers(async () => {
      const draft = draftWithTag(10, 'Infra');
      const searchTags = jest.fn<Controller['searchTags']>(async () => ({ tags: [{ id: 20, name: 'infra' }] }));
      const view = await renderDraft(draft, { searchTags });
      await press(view.getByLabelText('标签 1'));
      expect(await view.findByRole('checkbox', { name: '标签 infra' })).toBeChecked();
      await press(view.getByRole('checkbox', { name: '标签 infra' }));
      expectNoLabels(view, '移除标签 infra', '移除标签 Infra');
    }));

  it('selects tags locally and refreshes stale rules once when reopening', async () =>
    withTagSearchFakeTimers(async () => {
      const searchTags = jest.fn<Controller['searchTags']>().mockResolvedValue(availableTags());
      const view = await renderDraft(draftFor('linuxdo'), { searchTags });
      await press(view.getByLabelText('选择标签'));
      expect(view.getByText('正在读取可用标签…')).toBeTruthy();
      await waitFor(() => expect(view.getByRole('checkbox', { name: '标签 技术' })).toBeTruthy());
      await press(view.getByRole('checkbox', { name: '标签 技术' }));
      expect(view.getByRole('checkbox', { name: '标签 技术' })).toBeChecked();
      expect(view.getByRole('checkbox', { name: '标签 交流' })).toBeEnabled();
      await press(view.getByRole('checkbox', { name: '标签 交流' }));
      expect(view.getByRole('checkbox', { name: '标签 交流' })).toBeChecked();
      await actAndWait(() => jest.advanceTimersByTimeAsync(350));
      expect(searchTags).toHaveBeenCalledTimes(1);
      expect(view.getByRole('checkbox', { name: '标签 技术' })).toBeChecked();
      await press(view.getByLabelText('移除标签 技术'));
      expect(view.getByRole('checkbox', { name: '标签 技术' })).not.toBeChecked();
      await press(view.getByRole('button', { name: '完成' }));
      await press(view.getByLabelText('标签 1'));
      expect(view.getByRole('checkbox', { name: '标签 交流' })).toBeChecked();
      await waitFor(() => expect(searchTags).toHaveBeenCalledTimes(2));
      await press(view.getByRole('button', { name: '完成' }));
      await press(view.getByLabelText('标签 1'));
      await actAndWait(() => jest.advanceTimersByTimeAsync(350));
      expect(searchTags).toHaveBeenCalledTimes(2);
    }));

  it('shows loading at disabled category and tag controls, then enables them before optional emoji loading finishes', async () => {
    const draft = draftFor('linuxdo');
    const view = await renderDraft(draft, { context: null, contextLoading: true });
    expect(view.getByRole('button', { name: '正在加载版块' })).toBeDisabled();
    expect(view.getByRole('button', { name: '正在加载标签规则' })).toBeDisabled();
    expectTexts(view, '加载版块…', '加载标签…');
    expect(view.getByLabelText('帖子标题')).toBeEnabled();
    await view.rerender(draftScreen(draft, { context: linuxdoContext, contextLoading: true }));
    expect(view.getByLabelText('日常交流')).toBeEnabled();
    expect(view.getByLabelText('选择标签')).toBeEnabled();
    expect(view.queryByText('正在读取原站发帖规则…')).toBeNull();
  });

  it('does not cancel or repeat an in-flight search when removing a selected tag', async () =>
    withTagSearchFakeTimers(async () => {
      const pending = Promise.withResolvers<TopicTagSearchResult>();
      const draft = draftWithTag(1, '技术');
      const searchTags = jest
        .fn<Controller['searchTags']>()
        .mockResolvedValueOnce({ tags: [{ id: 2, name: '交流' }] })
        .mockImplementationOnce(() => pending.promise);
      const view = await renderDraft(draft, { searchTags });
      await press(view.getByLabelText('标签 1'));
      await waitFor(() => expect(view.getByRole('checkbox', { name: '标签 交流' })).toBeTruthy());
      await fireEvent.changeText(view.getByLabelText('搜索标签'), '新标签');
      await waitFor(() => expect(searchTags).toHaveBeenCalledTimes(2));
      const signal = searchTags.mock.calls[1][1];
      await press(view.getByLabelText('移除标签 技术'));
      expect(signal?.aborted).toBe(false);
      await act(async () =>
        pending.resolve({ tags: [{ id: 3, name: '新候选' }], requiredGroup: { name: '旧规则', minCount: 1 } })
      );
      expect(view.getByRole('checkbox', { name: '标签 新候选' })).toBeTruthy();
      expect(view.queryByText(/旧规则/)).toBeNull();
      expect(view.queryByLabelText('创建标签“新标签”')).toBeNull();
      await actAndWait(() => jest.advanceTimersByTimeAsync(350));
      expect(searchTags).toHaveBeenCalledTimes(2);
    }));

  it.each(['closed', 'inactive'] as const)(
    'cancels a %s tag panel search and never reuses candidates across categories',
    async (hidden) =>
      withTagSearchFakeTimers(async () => {
        const cancelled = Promise.withResolvers<TopicTagSearchResult>();
        const searchTags = jest
          .fn<Controller['searchTags']>()
          .mockResolvedValueOnce({ tags: [{ name: '原版块候选' }] })
          .mockImplementationOnce(() => cancelled.promise)
          .mockResolvedValue({ tags: [{ name: '新版块候选' }] });
        const initialDraft = draftFor('linuxdo');
        const view = await renderDraft(initialDraft, { searchTags });
        await press(view.getByLabelText('选择标签'));
        await waitFor(() => expect(view.getByLabelText('标签 原版块候选')).toBeTruthy());
        const next = { searchTags, draft: { ...initialDraft, categoryId: '2' } };
        await view.rerender(draftScreen(initialDraft, next));
        expect(view.queryByLabelText('标签 原版块候选')).toBeNull();
        await waitFor(() => expect(searchTags).toHaveBeenCalledTimes(2));
        const signal = searchTags.mock.calls[1][1];
        if (hidden === 'closed') await press(view.getByRole('button', { name: '完成' }));
        else await view.rerender(<Harness active={false} initialDraft={initialDraft} overrides={next} />);
        expect(signal?.aborted).toBe(true);
        await act(async () => cancelled.resolve({ tags: [{ name: '取消的候选' }] }));
        if (hidden === 'closed') await press(view.getByLabelText('选择标签'));
        else await view.rerender(draftScreen(initialDraft, next));
        expect(view.queryByLabelText('标签 取消的候选')).toBeNull();
        await waitFor(() => expect(view.getByLabelText('标签 新版块候选')).toBeTruthy());
      })
  );

  it('ignores late tag results after query changes and retries a failed search', async () =>
    withTagSearchFakeTimers(async () => {
      const old = Promise.withResolvers<TopicTagSearchResult>();
      const searchTags = jest.fn<Controller['searchTags']>(async (query) => {
        if (query === 'old') return old.promise;
        throw new Error('标签连接暂时不可用');
      });
      const view = await renderDraft(draftFor('linuxdo'), { searchTags });
      await press(view.getByLabelText('选择标签'));
      await fireEvent.changeText(view.getByLabelText('搜索标签'), 'old');
      await waitFor(() => expect(searchTags).toHaveBeenCalledWith('old', expect.any(AbortSignal)));
      await fireEvent.changeText(view.getByLabelText('搜索标签'), 'new');
      await waitFor(() => expect(view.getByRole('button', { name: '重试读取标签' })).toBeTruthy());
      expect(view.getByText('标签连接暂时不可用')).toBeTruthy();
      await act(async () => old.resolve({ tags: [{ name: '旧结果' }] }));
      expect(view.queryByLabelText('标签 旧结果')).toBeNull();
      searchTags.mockResolvedValue({ tags: [{ name: '新结果' }] });
      await press(view.getByRole('button', { name: '重试读取标签' }));
      await waitFor(() => expect(view.getByRole('checkbox', { name: '标签 新结果' })).toBeTruthy());
      expect(view.getByLabelText('搜索标签').props.value).toBe('new');
    }));

  it('reserves missing-category errors for submission but reports revoked selections immediately', async () => {
    const draft = { ...draftFor('linuxdo'), categoryId: '' };
    const view = await renderDraft(draft);
    expect(view.getByLabelText('选择版块')).toBeTruthy();
    expect(view.queryByText('请选择可发帖的版块')).toBeNull();
    await view.rerender(draftScreen(draft, { errors: { categoryId: '请选择可发帖的版块' } }));
    expect(view.getAllByText('请选择可发帖的版块').length).toBeGreaterThan(0);
    const selected = draftFor('linuxdo');
    await view.unmount();
    const revoked = await renderDraft(selected, { context: { ...linuxdoContext, categories: [] } });
    expect(revoked.getByText('请选择可发帖的版块')).toBeTruthy();
  });

  it('keeps local file descriptions editable and routes file selection to the original posting type', async () => {
    const draft = draftFor('yaohuo');
    if (draft.source !== 'yaohuo') throw new Error('Unexpected fixture');
    draft.kind = 'files';
    draft.attachments = [
      {
        id: 'local-file',
        uri: 'file:///draft/a.txt',
        name: 'a.txt',
        size: 90,
        mimeType: 'text/plain',
        kind: 'yaohuo-file',
        status: 'queued',
        description: ''
      }
    ];
    draft.attachments.push({
      ...draft.attachments[0],
      uri: 'file:///draft/a.pdf',
      name: 'a.pdf',
      mimeType: 'application/pdf'
    });
    const pickAttachments = jest.fn<Controller['pickAttachments']>(async () => undefined);
    const view = await renderDraft(draft, { pickAttachments });
    await openTopicMore(view);
    await press(view.getByLabelText('文件 2'));
    expect(view.getAllByText(/^随帖文件 · .* · 发布时上传$/)).toHaveLength(2);
    expect(view.queryByLabelText('a.txt 文件说明')).toBeNull();
    await press(view.getByLabelText('添加说明 a.txt'));
    expect(view.queryByLabelText('a.pdf 文件说明')).toBeNull();
    await fireEvent.changeText(view.getByLabelText('a.txt 文件说明'), '本地文件介绍');
    await press(view.getByLabelText('收起说明 a.txt'));
    expect(view.queryByLabelText('a.txt 文件说明')).toBeNull();
    expect(view.getByText('本地文件介绍')).toBeTruthy();
    await press(view.getByLabelText('编辑说明 a.txt'));
    expect(view.getByLabelText('a.txt 文件说明').props.value).toBe('本地文件介绍');
    await press(view.getByLabelText('选择本地文件'));
    expect(pickAttachments).toHaveBeenCalledWith('yaohuo-file', 'panel');
    const state = JSON.parse(
      view.getByTestId('draft-state', { includeHiddenElements: true }).props.children
    ) as TopicDraft;
    expect(state.attachments.map((file) => file.description)).toEqual(['本地文件介绍', '']);
  });

  it('keeps routine saving feedback in the header and exposes save failures with retry', async () => {
    const draft = draftFor('nodeseek');
    const flush = jest.fn<Controller['flush']>(async () => draft);
    const view = await renderDraft(draft, { flush });
    expect(view.getByText(/已保存/)).toBeTruthy();
    expect(view.queryByText('已保存')).toBeNull();
    await view.rerender(draftScreen(draft, { flush, saveStatus: '磁盘不可写', canRetrySave: true }));
    await act(() => mockStructuredProps.onPanelChange?.(true));
    expect(view.queryByLabelText('帖子标题')).toBeNull();
    expect(view.getByLabelText('查看标题与标签')).toBeTruthy();
    expect(view.getByText('磁盘不可写')).toBeTruthy();
    await press(view.getByLabelText('重试保存草稿'));
    expect(flush).toHaveBeenCalledTimes(1);
    expect(view.getByLabelText('帖子标题', { includeHiddenElements: true }).props.value).toBe('草稿标题');
  });
  it('edits each Yaohuo special type without losing the other type fields', async () => {
    const view = await render(<Harness />);
    await press(view.getByLabelText('帖子设置'));
    await fireEvent.changeText(view.getByLabelText('悬赏妖晶（选填，至少 1000）'), '1200');
    await press(view.getByRole('radio', { name: '派币' }));
    await fireEvent.changeText(view.getByLabelText('派币总额（至少 2000）'), '4000');
    await fireEvent.changeText(view.getByLabelText('每人妖晶（200–10000）'), '200');
    await press(view.getByRole('radio', { name: '投票' }));
    await fireEvent.changeText(view.getByLabelText('投票选项 1（最多 15 字）'), '选项甲');
    await fireEvent(view.getByLabelText('投票派币'), 'valueChange', true);
    await fireEvent.changeText(view.getByLabelText('投票派币总额（至少 2000）'), '6000');
    await fireEvent.changeText(view.getByLabelText('投票每人妖晶（200–10000）'), '300');
    await press(view.getByRole('radio', { name: '外站资源' }));
    for (const [label, value] of [
      ['名称', '资源一'],
      ['链接', 'https://example.com/a'],
      ['大小（选填）', '2MB'],
      ['后缀（选填）', 'zip'],
      ['说明（选填）', '说明']
    ]) {
      await fireEvent.changeText(view.getByLabelText(`资源 1 ${label}`), value);
    }
    const state = JSON.parse(view.getByTestId('draft-state', { includeHiddenElements: true }).props.children);
    expect(state).toMatchObject({
      reward: '1200',
      gift: { total: '4000', perPerson: '200' },
      poll: { options: ['选项甲', '', ''], giftEnabled: true, total: '6000', perPerson: '300' },
      resources: [{ title: '资源一', url: 'https://example.com/a', size: '2MB', extension: 'zip', description: '说明' }]
    });
    await press(view.getByLabelText('关闭发帖选项'));
    expect(within(view.getByRole('button', { name: '帖子设置' })).getByText('外站资源')).toBeTruthy();
  });

  it('shows the saved Yaohuo receipt once when returning to an unresolved publication', async () => {
    const draft = draftFor('yaohuo');
    const message = '妖火提示「请核实内容后再操作」，请先到原站核对发布结果';
    const onOpenMyTopics = jest.fn();
    const onOpenOriginal = jest.fn();
    const acknowledgeUnknown = jest.fn<Controller['acknowledgeUnknown']>(async () => undefined);
    const view = await render(
      <Harness
        initialDraft={draft}
        onOpenMyTopics={onOpenMyTopics}
        onOpenOriginal={onOpenOriginal}
        overrides={{
          acknowledgeUnknown,
          attempt: {
            ...draftAttempt(draft, 'unknown-post'),
            status: 'unknown',
            result: { status: 'unknown', message }
          }
        }}
      />
    );
    expect(view.getAllByText('妖火提示「请核实内容后再操作」，请在「我的帖子」中核对。')).toHaveLength(1);
    expect(view.queryByText('上次发布结果尚未确认，请先到原站核对。')).toBeNull();
    expect(view.getByLabelText('发布')).toBeDisabled();
    await press(view.getByLabelText('我的帖子'));
    expect(onOpenMyTopics).toHaveBeenCalledWith(draft.identityKey);
    expect(onOpenOriginal).not.toHaveBeenCalled();
    expect(acknowledgeUnknown).not.toHaveBeenCalled();
    await press(view.getByLabelText('已发布'));
    expect(acknowledgeUnknown).toHaveBeenCalledWith('posted');
    expect(view.getByLabelText('未发布')).toBeEnabled();
  });

  it('opens the Yaohuo preview from the page and returns to the same editor with the same draft', async () => {
    const draft = draftFor('yaohuo');
    draft.body = '[b]原文[/b]';
    const view = await renderDraft(draft);
    const editor = view.getByTestId('topic-rich-editor');
    await press(view.getByLabelText('预览'));
    expect(mockStructuredProps).toMatchObject({ readOnly: true, preview: true, content: draft.body });
    expect(view.getByLabelText('帖子标题').props.editable).toBe(false);
    expect(view.getByLabelText('发布')).toBeEnabled();
    await press(view.getByLabelText('继续编辑'));
    expect(view.getByTestId('topic-rich-editor')).toBe(editor);
    expect(mockStructuredProps).toMatchObject({ readOnly: false, content: draft.body });
    expect(view.getByLabelText('帖子标题').props.editable).toBe(true);
  });

  it('allows editing during uploads and locks draft fields during publication', async () => {
    const initialDraft = draftFor('yaohuo');
    const view = await renderDraft(initialDraft, { attachmentPhase: 'uploading' });
    expect(view.getByLabelText('预览')).toBeDisabled();
    expect(mockStructuredProps.readOnly).toBe(false);
    await view.rerender(draftScreen(initialDraft));
    expect(view.getByLabelText('预览')).toBeEnabled();
    await press(view.getByLabelText('帖子设置'));
    await view.rerender(draftScreen(initialDraft, { busy: true }));
    expect(view.getByLabelText('悬赏妖晶（选填，至少 1000）').props.editable).toBe(false);
    expect(view.getByRole('radio', { name: '派币' })).toBeDisabled();
    expect(view.getByLabelText('帖子标题', { includeHiddenElements: true }).props.editable).toBe(false);
    expect(mockStructuredProps.readOnly).toBe(true);
    expect(view.getByLabelText('发布', { includeHiddenElements: true })).toBeDisabled();
  });

  it.each(['picking', 'reviewing'] as const)(
    'blocks publication and discard during attachment %s',
    async (attachmentPhase) => {
      const view = await renderDraft(draftFor('linuxdo'), { attachmentPhase });
      expect(view.getByRole('button', { name: '发布' })).toBeDisabled();
      await openTopicMore(view);
      expect(view.getByLabelText('丢弃草稿')).toBeDisabled();
    }
  );

  it('returns from preview to editing before the file picker can start', async () => {
    let readOnlyAtPick: boolean | undefined;
    const pickAttachments = jest.fn<Controller['pickAttachments']>(async () => {
      readOnlyAtPick = mockStructuredProps.readOnly;
    });
    const view = await renderDraft(draftFor('linuxdo'), { pickAttachments });
    await press(view.getByLabelText('预览'));
    expect(mockStructuredProps.readOnly).toBe(true);
    await openTopicMore(view);
    await press(view.getByLabelText('附件'));
    expect(mockStructuredProps.readOnly).toBe(false);
    expect(view.getByLabelText('选择附件')).toBeEnabled();
    await press(view.getByLabelText('选择附件'));
    expect(pickAttachments).toHaveBeenCalledWith('attachment', 'panel');
    expect(readOnlyAtPick).toBe(false);
    expect(view.queryByRole('alert')).toBeNull();
  });

  it('waits for the attachment window native completion despite an earlier keyboardDidHide event', async () => {
    const platform = jest.replaceProperty(ReactNative.Platform, 'OS', 'android');
    const native = require('react-native') as typeof import('react-native');
    const handle = jest.spyOn(native, 'findNodeHandle').mockReturnValue(73);
    const command = jest
      .spyOn(ReactNative.UIManager, 'dispatchViewManagerCommand')
      .mockImplementation(() => undefined)
      .mockClear();
    const { frame: requestFrame, drawFrame } = captureAnimationFrames();
    const pickAttachments = jest.fn<Controller['pickAttachments']>(async () => undefined);
    try {
      const view = await renderDraft(draftFor('linuxdo'), { pickAttachments });
      const begin = async (label: string) => {
        command.mockClear();
        const { pending: done } = await actStart(() => fireEvent.press(view.getByLabelText(label)));
        const { tag, requestId } = latestKeyboardHide();
        expect(tag).toBe(73);
        return { done, requestId };
      };
      const complete = async (testID: string, { requestId, done }: Awaited<ReturnType<typeof begin>>) => {
        await fireEvent(view.getByTestId(testID), 'keyboardHidden', { nativeEvent: { requestId, success: true } });
        await act(async () => {
          drawFrame(performance.now());
          await done;
        });
      };
      await complete('topic-keyboard-host', await begin('附件与草稿'));
      const attachments = await begin('附件');
      await complete('composer-modal-keyboard-host', attachments);
      const selection = await begin('选择附件');
      expect(selection.requestId).not.toBe(attachments.requestId);
      expect(pickAttachments).not.toHaveBeenCalled();
      const modalHost = view.getByTestId('composer-modal-keyboard-host');
      await act(() => ReactNative.DeviceEventEmitter.emit('keyboardDidHide', {}));
      await act(() => drawFrame(performance.now()));
      expect(view.getByTestId('composer-modal-keyboard-host')).toBe(modalHost);
      expect(pickAttachments).not.toHaveBeenCalled();
      expect(command).not.toHaveBeenCalledWith(73, 'cancelHide', [selection.requestId]);
      await complete('composer-modal-keyboard-host', selection);
      expect(pickAttachments).toHaveBeenCalledTimes(1);
      expect(pickAttachments).toHaveBeenCalledWith('attachment', 'panel');
      await view.unmount();
    } finally {
      requestFrame.mockRestore();
      platform.restore();
      handle.mockRestore();
      command.mockRestore();
    }
  });

  it('does not open an old draft panel after its keyboard handoff completes', async () => {
    const original = draftFor('linuxdo');
    const replacement = { ...original, id: `${original.id}-replacement` };
    const view = await renderDraft(original);
    const { frame, drawFrame, frames } = captureAnimationFrames();
    try {
      let opening!: Promise<void>;
      const firstCommand = jest.mocked(ReactNative.UIManager.dispatchViewManagerCommand).mock.calls.length;
      await act(async () => {
        opening = fireEvent.press(view.getByLabelText('附件与草稿'));
      });
      await act(() => acknowledgeKeyboardHidesSince(firstCommand));
      expect(frames.length).toBeGreaterThan(0);
      await view.rerender(draftScreen(original, { draft: replacement }));
      await act(async () => {
        drawFrame();
        await opening;
      });
      expect(view.queryByLabelText('关闭发帖选项')).toBeNull();
      expect(view.queryByRole('alert')).toBeNull();
    } finally {
      frame.mockRestore();
      await view.unmount();
    }
  });

  it.each([
    { result: { forbidden: 'blocked' }, message: '此标签不可创建：blocked' },
    { result: { forbiddenMessage: '原站禁止创建此标签' }, message: '原站禁止创建此标签' },
    { result: { forbidden: 'blocked', forbiddenMessage: '原站禁止创建此标签' }, message: '原站禁止创建此标签' }
  ])('waits for the current tag search and blocks creation for $result', async ({ result, message }) =>
    withTagSearchFakeTimers(async () => {
      const blocked = Promise.withResolvers<TopicTagSearchResult>();
      const allowed = Promise.withResolvers<TopicTagSearchResult>();
      const searchTags = jest.fn<Controller['searchTags']>((query) =>
        query === 'blocked' ? blocked.promise : allowed.promise
      );
      const view = await renderDraft(draftFor('linuxdo'), { searchTags });
      await press(view.getByLabelText('选择标签'));
      await fireEvent.changeText(view.getByLabelText('搜索标签'), 'blocked');
      expect(view.queryByLabelText('创建标签“blocked”')).toBeNull();
      await waitFor(() => expect(searchTags).toHaveBeenCalledWith('blocked', expect.any(AbortSignal)));
      await act(async () => blocked.resolve({ tags: [], ...result }));
      expect(view.getByText(message)).toBeTruthy();
      expect(view.queryByLabelText('创建标签“blocked”')).toBeNull();
      await fireEvent.changeText(view.getByLabelText('搜索标签'), 'allowed');
      await waitFor(() => expect(searchTags).toHaveBeenCalledWith('allowed', expect.any(AbortSignal)));
      await act(async () => allowed.resolve({ tags: [] }));
      expect(view.queryByText(message)).toBeNull();
      await press(view.getByLabelText('创建标签“allowed”'));
      expect(view.getByLabelText('移除标签 allowed')).toBeTruthy();
    })
  );

  it('opens the failing field panel and retains its file on insertion failure', async () => {
    const initialDraft = draftFor('linuxdo');
    initialDraft.attachments = [uploadedFile('a', 'file:///draft/a.pdf', '[a](https://example.com/a)')];
    const removeAttachment = jest.fn<Controller['removeAttachment']>(async () => undefined);
    const insertMarkup = jest.fn<Controller['insertMarkup']>(async () => {
      throw new Error('编辑器尚未就绪');
    });
    const view = await renderDraft(initialDraft, {
      errors: { attachments: '请核对附件' },
      insertMarkup,
      removeAttachment
    });
    expectTexts(view, '附件', '请核对附件');
    await press(view.getByLabelText('插入正文 a.pdf'));
    await waitFor(() => expect(view.getByText('编辑器尚未就绪')).toBeTruthy());
    expect(view.getByText('a.pdf')).toBeTruthy();
    await press(view.getByLabelText('移出草稿 a.pdf'));
    expect(removeAttachment).toHaveBeenCalledWith(initialDraft.attachments[0]);
  });

  it('shows source, account and draft state and leaves unavailable publishing disabled', async () => {
    const switchSource = jest.fn<Controller['switchSource']>(async () => undefined);
    const view = await renderDraft(draftFor('nodeseek'), { context: null, draftSites: { yaohuo: true }, switchSource });
    expect(view.getByText(/nodeseek-writer/)).toBeTruthy();
    expect(view.getByLabelText('发布')).toBeDisabled();
    await press(view.getByLabelText('切换发帖网站'));
    expect(view.getByText('妖火 · 有草稿')).toBeTruthy();
    await press(view.getByLabelText('选择 妖火'));
    expect(switchSource).toHaveBeenCalledWith('yaohuo');
  });

  it('allows switching away from a disabled source while its retained draft remains hidden', async () => {
    const switchSource = jest.fn<Controller['switchSource']>(async () => undefined);
    const view = await renderDraft(draftFor('nodeseek'), { enabled: false, switchSource });
    expect(view.queryByLabelText('帖子标题')).toBeNull();
    await press(view.getByLabelText('切换发帖网站'));
    await press(view.getByLabelText('选择 妖火'));
    expect(switchSource).toHaveBeenCalledWith('yaohuo');
  });

  it('scales the title and reward inputs with reader settings', async () => {
    const sizes = async (scale: number) => {
      const settings = { ...createEmptyReaderData().settings, fontScale: scale, uiFontScale: scale };
      const view = await render(
        <ReaderStyleProvider value={{ settings: resolveReaderStyleSettings(settings), theme: createTheme(settings) }}>
          <Harness />
        </ReaderStyleProvider>
      );
      const size = (label: string) => StyleSheet.flatten(view.getByLabelText(label).props.style).fontSize;
      const title = size('帖子标题');
      await press(view.getByLabelText('帖子设置'));
      const reward = size('悬赏妖晶（选填，至少 1000）');
      await view.unmount();
      return { title, reward };
    };
    const normal = await sizes(1);
    const large = await sizes(1.4);
    expect(large.title).toBeGreaterThan(normal.title);
    expect(large.reward).toBeGreaterThan(normal.reward);
  });
});
