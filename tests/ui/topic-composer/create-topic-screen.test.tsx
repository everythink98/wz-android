import { nativeHostMocks, presetNativeTag } from '../nativeHostMocks';
import { postedMessages } from '../composerHostMessages';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { NavigationContainer } from '@react-navigation/native';
import { parseForumTopicLink } from '@/domain/forum/links';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { cleanup } from '@testing-library/react-native';
import { createContext, createRef, useRef, useState, type ComponentProps, type Ref } from 'react';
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
  createSiteSessionViewModel,
  type SiteSessionViewModels
} from '@/domain/session/siteSessionState';
import type { StructuredReplyComposer, StructuredReplyComposerHandle } from '@/ui/composer/StructuredReplyComposer';
import type { ComposerSnapshot } from '@/domain/forum/structuredComposer';
import type { ComposerHostMessage } from '@/ui/composer/structuredComposerBridge';
import { createEmptyReaderData } from '@/domain/reader/readerData';
import type { RootStackParamList } from '@/ui/navigation/appRouteTypes';
import { ReaderStyleProvider } from '@/ui/theme/ReaderStyleProvider';
import { resolveReaderStyleSettings, createTheme } from '@/ui/theme/tokens';
import { focusManager } from '@tanstack/react-query';
import { act, fireEvent, render, waitFor, within } from '../render';
import { QueryTestWrapper } from '../QueryTestWrapper';

type Controller = ComponentProps<typeof TopicComposerScreen>['controller'];
const mockComposerAppActive = createContext(true);
let mockRouteController: Controller;
let mockRouteInput: Parameters<
  typeof import('@/features/topic-composer/useTopicComposerController').useTopicComposerController
>[0];
const mockRouteSessions = () => sessions;
const ComposerStack = createNativeStackNavigator<RootStackParamList>();
jest.mock('@/features/topic-composer/TopicComposerRouteRuntime', () => ({
  useTopicComposerRouteRuntime: () => ({
    enabledSources: ['linuxdo', 'nodeseek', 'yaohuo'],
    sessions: mockRouteSessions(),
    appActive: (require('react') as typeof import('react')).useContext(mockComposerAppActive),
    checkAccount: jest.fn(),
    openAccount: () => {}
  })
}));
jest.mock('@/features/topic-composer/useTopicComposerController', () => ({
  useTopicComposerController: (input: typeof mockRouteInput) => {
    mockRouteInput = input;
    return mockRouteController;
  }
}));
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

async function keyboardFrame(height: number, state = height > 0 ? KeyboardState.OPEN : KeyboardState.CLOSED) {
  return act(() => {
    mockKeyboardStreams.forEach((keyboard) => {
      keyboard.height.value = height;
      keyboard.state.value = state;
    });
    mockKeyboardFrames.forEach((frame) => frame());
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
jest.mock('react-native-reanimated', () => ({
  __esModule: true,
  ...jest.requireActual<typeof import('react-native-reanimated')>('react-native-reanimated'),
  default: {
    ...jest.requireActual<typeof import('react-native-reanimated')>('react-native-reanimated').default,
    View: require('react-native').View,
    createAnimatedComponent: (component: unknown) => component
  },

  useSharedValue: (value: number) =>
    (require('react') as typeof import('react')).useRef({
      value,
      set(next: number) {
        this.value = next;
      }
    }).current,
  useAnimatedStyle: (factory: () => { paddingBottom?: number; maxHeight?: number | string }) => {
    const style = factory();
    mockKeyboardStyles.set(style, factory);
    return style;
  },
  useEvent: (handler: (event: object) => void) => (event: { nativeEvent: object }) => handler(event.nativeEvent),
  runOnUI: (callback: (...args: unknown[]) => unknown) => callback,
  runOnJS:
    <T extends unknown[]>(callback: (...args: T) => unknown) =>
    (...args: T) => {
      if (mockQueuedJS) mockQueuedJS.push(() => callback(...args));
      else callback(...args);
    },
  useAnimatedReaction: <T,>(prepare: () => T, react: (value: T, previous: T | null) => void) => {
    const ReactModule = require('react') as typeof import('react');
    const previous = ReactModule.useRef<T | null>(null);
    ReactModule.useEffect(() => {
      const frame = () => {
        const value = prepare();
        react(value, previous.current);
        previous.current = value;
      };
      mockKeyboardFrames.add(frame);
      frame();
      return () => {
        mockKeyboardFrames.delete(frame);
      };
    }, [prepare, react]);
  }
}));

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
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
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
  return createSiteSessionViewModel({
    site: source,
    status: 'logged-in',
    cookieSummary: [],
    isVerifying: false,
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
    attempt: null,
    draftSites: {},
    emojiUrls: {},
    editorRef: { current: null },
    replacementDocument: undefined,
    enabled: true,
    session: sessions[draft.source],
    change: jest.fn<Controller['change']>(),
    acceptSnapshot: jest.fn(),
    flush: async () => draft,
    switchSource: jest.fn(async () => undefined),
    leave: async () => true,
    submit: jest.fn(async () => undefined),
    discard: jest.fn(async () => undefined),
    acknowledgeUnknown: jest.fn(async () => undefined),
    searchTags: jest.fn(async () => ({ tags: [] })),
    pickAttachments: jest.fn(async () => undefined),
    uploadFiles: jest.fn(async () => undefined),
    removeAttachment: jest.fn(async () => undefined),
    insertMarkup: jest.fn(async () => undefined),
    editorServices: {
      loadYaohuoEmoji: async () => [],
      loadPollCapabilities: async () => ({ groups: [], canUseStaffResults: false }),
      loadTemplates: async () => [],
      resolveUpload: async () => '',
      useTemplate: async () => undefined
    },
    reloadContext: jest.fn(),
    retryDraft: jest.fn(),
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
        onManageSources={jest.fn()}
      />
    </SafeAreaProvider>
  );
}

describe('Create topic screen', () => {
  afterEach(async () => {
    try {
      await cleanup();
    } finally {
      restoreNativeKeyboardFixture();
    }
  });
  it('leaves sheet header spacing to the frame instead of adding a second inset', async () => {
    const view = await render(<Harness initialDraft={draftFor('nodeseek')} />);
    await openTopicMore(view);
    let heading = view.getByLabelText('关闭发帖选项');
    while (!within(heading).queryByText('附件与草稿')) heading = heading.parent!;
    expect(StyleSheet.flatten(heading.props.style)?.marginBottom ?? 0).toBe(0);
  });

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
    const view = await render(
      <Harness initialDraft={draft} overrides={{ editing: true, editContext, hasChanges: false }} />
    );
    expect(view.queryByRole('button', { name: '切换发帖网站' })).toBeNull();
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
    const view = await render(<Harness initialDraft={draft} overrides={{ traveling: true }} />);
    expect(view.getByLabelText('帖子标题').props.editable).toBe(false);
    expect(mockStructuredProps.readOnly).toBe(true);
    expect(mockStructuredProps.actionBusy).toBe(true);
    await view.rerender(<Harness initialDraft={draft} overrides={{ traveling: false }} />);
    expect(mockStructuredProps.readOnly).toBe(false);
    expect(mockStructuredProps.actionBusy).toBe(false);
  });

  it('shows read-only title metadata without locking the body tools', async () => {
    const rights = { title: false, body: true, categoryId: true, tags: true, rank: false, additionalReward: false };
    const { draft, editContext } = draftForEdit('linuxdo', rights);
    const view = await render(<Harness initialDraft={draft} overrides={{ editing: true, editContext }} />);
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
    const view = await render(
      <Harness initialDraft={draft} overrides={{ editing: true, editContext, hasChanges: false, submit }} />
    );
    const web = view.getByTestId('structured-composer-webview');
    await fireEvent(web, 'loadEnd');
    const emit = (type: string, payload: object) =>
      fireEvent(web, 'message', {
        nativeEvent: { data: JSON.stringify({ type, payload: { documentEpoch: 0, ...payload } }) }
      });
    await emit('READY', { revision: 0 });
    expect(view.getByRole('button', { name: '保存修改' })).toBeDisabled();
    await emit('STATE_CHANGED', { revision: 1, mode: 'rich', isEmpty: false, canUndo: true, canRedo: false });
    expect(view.getByRole('button', { name: '保存修改' })).toBeEnabled();
    await press(view.getByRole('button', { name: '保存修改' }));
    expect(submit).toHaveBeenCalledTimes(1);
    await emit('SNAPSHOT', {
      snapshot: {
        revision: 2,
        mode: 'rich',
        isEmpty: false,
        markdown: draft.body,
        validationIssues: [],
        pendingNodeSeekPolls: []
      }
    });
    expect(view.getByRole('button', { name: '保存修改' })).toBeDisabled();
  });

  it('leaves the remote conflict panel open when the rebase is not saved', async () => {
    const rights = { title: true, body: true, categoryId: true, tags: true, rank: false, additionalReward: false };
    const { draft, editContext } = draftForEdit('linuxdo', rights);
    const attempt = {
      source: draft.source,
      identityKey: draft.identityKey,
      draftId: draft.id,
      revision: draft.revision,
      id: 'conflict',
      startedAt: 1,
      status: 'conflict',
      result: { status: 'conflict', message: '原站内容已变化' }
    } as const;
    const rebaseEdit = jest.fn<Controller['rebaseEdit']>(async () => false);
    const view = await render(
      <Harness
        initialDraft={draft}
        overrides={{
          editing: true,
          editContext,
          attempt,
          error: attempt.result.message,
          rebaseEdit,
          reviewLatest: async () => editContext.original
        }}
      />
    );
    await press(view.getByLabelText('核对原站最新内容'));
    await waitFor(() => expect(view.getByLabelText('保留本机修改继续')).toBeTruthy());
    await fireEvent.press(view.getByLabelText('保留本机修改继续'));
    expect(rebaseEdit).toHaveBeenCalledTimes(1);
    expect(view.queryByLabelText('保留本机修改继续')).toBeTruthy();
  });

  it('offers only additional reward for Yaohuo edits and no new post type controls', async () => {
    const rights = { title: true, body: true, categoryId: false, tags: false, rank: false, additionalReward: true };
    const { draft, editContext } = draftForEdit('yaohuo', rights);
    const view = await render(
      <Harness initialDraft={draft} overrides={{ editing: true, editContext, hasChanges: true }} />
    );
    await press(view.getByLabelText('帖子设置'));
    expect(view.getByLabelText('追加悬赏妖晶（选填）')).toBeTruthy();
    expect(view.queryByRole('radio', { name: '派币' })).toBeNull();
    expect(view.queryByLabelText('悬赏妖晶（选填，至少 1000）')).toBeNull();
    await press(view.getByLabelText('关闭发帖选项'));
    await view.rerender(
      <Harness
        initialDraft={draft}
        overrides={{
          editing: true,
          editContext,
          hasChanges: true,
          errors: { additionalReward: '追加悬赏金额无效' }
        }}
      />
    );
    expect(view.getByText('追加悬赏金额无效')).toBeTruthy();
    expect(view.getByLabelText('追加悬赏妖晶（选填）')).toBeTruthy();
  });
  it('shows an in-flight publication as progress and offers reconciliation only after the request ends', async () => {
    const draft = draftFor('linuxdo');
    const attempt = {
      id: 'sending',
      source: draft.source,
      identityKey: draft.identityKey,
      draftId: draft.id,
      revision: draft.revision,
      startedAt: 1,
      status: 'sending' as const
    };
    const view = await render(<Harness initialDraft={draft} overrides={{ busy: true, attempt }} />);
    expect(view.getByRole('button', { name: '发布' })).toBeDisabled();
    expect(view.queryByText('上次发布结果尚未确认，请先到原站核对。')).toBeNull();
    expect(view.queryByText('已核对，未发布')).toBeNull();
    const onOpenOriginal = jest.fn();
    const onOpenAccount = jest.fn<ComponentProps<typeof TopicComposerScreen>['onOpenAccount']>();
    await view.rerender(
      <Harness
        initialDraft={draft}
        overrides={{ busy: false, attempt }}
        onOpenOriginal={onOpenOriginal}
        onOpenAccount={onOpenAccount}
      />
    );
    expect(view.getByText('已核对，未发布')).toBeTruthy();
    await press(view.getByRole('button', { name: '到原站核对' }));
    expect(onOpenOriginal).toHaveBeenCalledWith('https://linux.do');
    expect(onOpenAccount).not.toHaveBeenCalled();
  });

  it('shows local draft body, local save status, pending save notice and disabled submit when editing offline with an unknown receipt', async () => {
    const draft: TopicDraft = {
      ...draftFor('nodeseek'),
      id: 'older-local-edit-draft',
      body: '本机保留的旧编辑正文',
      edit: {
        topicId: '123',
        original: { title: '草稿标题', body: '本机保留的旧编辑正文', categoryId: '1', rank: 0 }
      }
    };
    const attempt = {
      id: 'unknown-edit-attempt',
      source: draft.source,
      identityKey: draft.identityKey,
      target: 'edit:123',
      draftId: 'discarded-edit-draft',
      revision: 1,
      startedAt: 1,
      status: 'unknown' as const,
      result: { status: 'unknown' as const, message: '提交结果未知，请先到原站核对，勿重复提交' }
    };
    const onOpenOriginal = jest.fn();
    const onOpenAccount = jest.fn<ComponentProps<typeof TopicComposerScreen>['onOpenAccount']>();
    const view = await render(
      <Harness
        initialDraft={draft}
        onOpenAccount={onOpenAccount}
        onOpenOriginal={onOpenOriginal}
        overrides={{
          editing: true,
          context: null,
          editContext: null,
          contextError: '网络连接失败',
          saveStatus: '已恢复本机草稿',
          attempt
        }}
      />
    );
    expect(mockStructuredProps.content).toBe('本机保留的旧编辑正文');
    expect(view.getByText(/已恢复本机草稿/)).toBeTruthy();
    expect(view.queryByText(/已载入原站最新内容/)).toBeNull();
    expect(view.getByText('上次保存结果尚未确认，请先到原站核对。')).toBeTruthy();
    await press(view.getByRole('button', { name: '到原站核对' }));
    expect(onOpenOriginal).toHaveBeenCalledWith('https://www.nodeseek.com/post-123-1');
    expect(onOpenAccount).not.toHaveBeenCalled();
    expect(view.getByRole('button', { name: '已核对，未保存' })).toBeTruthy();
    expect(view.getByText('网络连接失败')).toBeTruthy();
    expect(view.getByRole('button', { name: '重试加载规则' })).toBeTruthy();
    expect(view.getByRole('button', { name: '保存修改' })).toBeDisabled();

    const editContext = {
      ...draft.edit!,
      source: draft.source,
      identityKey: draft.identityKey,
      rules: contextFor('nodeseek'),
      permissions: { title: true, body: true, categoryId: false, tags: false, rank: true, additionalReward: false }
    };
    await view.rerender(
      <Harness
        initialDraft={draft}
        overrides={{
          editing: true,
          context: contextFor('nodeseek'),
          editContext,
          hasChanges: true,
          saveStatus: '已保存到本机',
          attempt
        }}
      />
    );
    expect(view.getByText('上次保存结果尚未确认，请先到原站核对。')).toBeTruthy();
    expect(view.getByRole('button', { name: '保存修改' })).toBeDisabled();
  });

  it('shows attachment operation errors inside the open panel', async () => {
    const draft = draftFor('linuxdo');
    const view = await render(<Harness initialDraft={draft} />);
    await openTopicMore(view);
    await press(view.getByLabelText('附件'));
    await view.rerender(<Harness initialDraft={draft} overrides={{ error: '文件不可读取，请重新选择' }} />);
    let panel = view.getByLabelText('关闭发帖选项').parent;
    while (panel && panel.type !== 'Modal') panel = panel.parent;
    expect(panel).not.toBeNull();
    expect(within(panel!).getByText('文件不可读取，请重新选择')).toBeTruthy();
  });

  it('shows the topic fields before mounting the editor and preserves early title input', async () => {
    const draft = draftFor('linuxdo');
    const view = await render(<Harness initialDraft={draft} editorEnabled={false} />);
    expect(view.getByLabelText('切换发帖网站')).toBeTruthy();
    expect(view.getByLabelText('帖子标题')).toBeTruthy();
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
  function composerNavigationHarness(options?: {
    initialRouteName?: 'MainTabs' | 'TopicComposer';
    initialSource?: TopicCreationSource;
  }) {
    const initialRouteName = options?.initialRouteName ?? 'MainTabs';
    const initialSource = options?.initialSource ?? 'linuxdo';
    const subscription = ReactNative.Linking.addEventListener('url', () => {});
    const addEventListener = jest.fn<typeof ReactNative.Linking.addEventListener>(() => subscription);
    const linking = { addEventListener, getInitialURL: async () => null };
    function NativeStackHarness({ appActive }: { appActive: boolean }) {
      const ready = useAppDeepLinkNavigation(linking);
      return (
        <SafeAreaProvider
          initialMetrics={{
            frame: { x: 0, y: 0, width: 400, height: 800 },
            insets: { top: 24, left: 0, right: 0, bottom: 24 }
          }}
        >
          <mockComposerAppActive.Provider value={appActive}>
            <NavigationContainer ref={navigationRef} onReady={ready}>
              <ComposerStack.Navigator
                initialRouteName={initialRouteName}
                screenOptions={{ headerShown: false, animation: 'none' }}
              >
                <ComposerStack.Screen name="MainTabs">
                  {({ navigation }) => (
                    <ReactNative.Button
                      title="从首页发布"
                      onPress={() => navigation.push('TopicComposer', { kind: 'create', initialSource })}
                    />
                  )}
                </ComposerStack.Screen>
                <ComposerStack.Screen
                  name="TopicComposer"
                  component={TopicComposerRoute}
                  initialParams={{ kind: 'create', initialSource }}
                />
                <ComposerStack.Screen name="Topic">
                  {({ route }) => <Text>深链主题 {route.params.topic.id}</Text>}
                </ComposerStack.Screen>
              </ComposerStack.Navigator>
            </NavigationContainer>
          </mockComposerAppActive.Provider>
        </SafeAreaProvider>
      );
    }
    return { NativeStackHarness, addEventListener };
  }

  it.each(
    (['posted', 'accepted'] as const).flatMap((status) => [false, true].map((deepLink) => ({ status, deepLink })))
  )('navigates from a $status receipt with a concurrent deep link: $deepLink', async ({ status, deepLink }) => {
    const leave = jest.fn(async () => false);
    mockRouteController = controllerFor(draftFor('linuxdo'), { leave });
    const { NativeStackHarness, addEventListener } = composerNavigationHarness();
    const view = await render(<NativeStackHarness appActive />, { wrapper: QueryTestWrapper });
    await fireEvent.press(view.getByText('从首页发布'));
    const [[, onUrl]] = addEventListener.mock.calls;
    await act(async () => {
      if (status === 'posted')
        mockRouteInput.onPosted({ ...parseForumTopicLink('https://linux.do/t/194260')!, title: '已发布' });
      else mockRouteInput.onAccepted();
      if (deepLink) onUrl({ url: 'https://linux.do/t/176543' });
    });
    if (!deepLink) {
      expect(navigationRef.getCurrentRoute()?.name).toBe(status === 'posted' ? 'Topic' : 'MainTabs');
      expect(navigationRef.getRootState()?.routes.some((route) => route.name === 'TopicComposer')).toBe(false);
      return;
    }
    expect(view.getByText('深链主题 176543')).toBeTruthy();
    expect(navigationRef.getCurrentRoute()?.name).toBe('Topic');
    await act(() => navigationRef.goBack());
    expect(navigationRef.getCurrentRoute()?.name).toBe('TopicComposer');
    await act(() => navigationRef.goBack());
    expect(leave).toHaveBeenCalledTimes(1);
    expect(navigationRef.getCurrentRoute()?.name).toBe('TopicComposer');
  });

  it('keeps an in-progress file picker on the same route and retires the attachment panel on a warm topic link', async () => {
    const draft = draftFor('linuxdo');
    const attachment = {
      id: 'proof',
      uri: 'file:///draft/proof.pdf',
      name: 'proof.pdf',
      size: 82,
      mimeType: 'application/pdf',
      kind: 'attachment',
      status: 'uploaded',
      description: '',
      markup: '[proof](https://example.test/proof.pdf)'
    } as const;
    draft.attachments = [attachment];
    const picker = Promise.withResolvers<string | undefined>();
    const pickAttachments = jest.fn<Controller['pickAttachments']>(() => picker.promise);
    const removeAttachment = jest.fn<Controller['removeAttachment']>(async () => undefined);
    mockRouteController = controllerFor(draft, { pickAttachments, removeAttachment });
    const { NativeStackHarness, addEventListener } = composerNavigationHarness();
    const view = await render(<NativeStackHarness appActive />, { wrapper: QueryTestWrapper });
    await fireEvent.press(view.getByText('从首页发布'));
    await openTopicMore(view);
    await press(view.getByLabelText('附件 1'));
    await press(view.getByLabelText('选择附件'));
    expect(pickAttachments).toHaveBeenCalledWith('attachment');
    await view.rerender(<NativeStackHarness appActive={false} />);
    expect(navigationRef.getCurrentRoute()?.name).toBe('TopicComposer');
    expect(view.getByLabelText('移出草稿 proof.pdf')).toBeTruthy();
    await view.rerender(<NativeStackHarness appActive />);
    await act(() => picker.resolve(undefined));

    const oldRemoveButton = view.getByLabelText('移出草稿 proof.pdf');
    const [[, onUrl]] = addEventListener.mock.calls;
    await act(async () => {
      onUrl({ url: 'https://linux.do/t/176543' });
      await fireEvent.press(oldRemoveButton);
    });
    expect(navigationRef.getCurrentRoute()?.name).toBe('Topic');
    expect(removeAttachment).not.toHaveBeenCalled();
    expect(view.queryByLabelText('移出草稿 proof.pdf', { includeHiddenElements: true })).toBeNull();

    await act(() => navigationRef.goBack());
    expect(navigationRef.getCurrentRoute()?.name).toBe('TopicComposer');
    expect(view.queryByLabelText('关闭发帖选项')).toBeNull();
    await openTopicMore(view);
    await press(view.getByLabelText('附件 1'));
    expect(view.getByLabelText('移出草稿 proof.pdf')).toBeTruthy();
  });

  it.each(['upload-before-visible-true', 'stale-visible-false-after-resume', 'route-blur', 'owner-obscured'] as const)(
    'handles Yaohuo WebView upload-video foreground/visibility timing cleanly: %s',
    async (scenario) => {
      mockUseRealEditor = true;
      const draft = draftFor('yaohuo');
      const markup = '[movie]https://proof.invalid/clip.mp4[/movie]';
      const pendingUpload = Promise.withResolvers<string>();
      let uploads = 0;
      const acceptSnapshot = jest.fn<Controller['acceptSnapshot']>();
      const pickAttachments = jest.fn<Controller['pickAttachments']>(async (_kind, _hostInsert, onPickerOpening) => {
        onPickerOpening?.();
        uploads += 1;
        return await pendingUpload.promise;
      });
      mockRouteController = controllerFor(draft, { pickAttachments, acceptSnapshot });
      const previousAppStateCalls = jest.mocked(ReactNative.AppState.addEventListener).mock.calls.length;
      const initialAppState = ReactNative.AppState.currentState;
      const { NativeStackHarness, addEventListener } = composerNavigationHarness({
        initialRouteName: 'TopicComposer',
        initialSource: 'yaohuo'
      });
      let editorBody = draft.body;
      const view = await render(
        scenario === 'owner-obscured' ? (
          <Harness initialDraft={draft} overrides={{ pickAttachments, acceptSnapshot }} />
        ) : (
          <NativeStackHarness appActive />
        ),
        { wrapper: QueryTestWrapper }
      );
      try {
        const webView = view.getByTestId('structured-composer-webview');
        const emit = (type: string, payload: object) =>
          fireEvent(webView, 'message', { nativeEvent: { data: JSON.stringify({ type, payload }) } });
        const sent = (): ComposerHostMessage[] => postedMessages(webView);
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

        await fireEvent(webView, 'loadEnd');
        await emit('READY', { documentEpoch: 0, revision: 0 });
        webView.props.postMessageMock.mockClear();

        await completeKeyboardAction(() =>
          emit('REQUEST_HOST_ACTION', {
            requestId: 'video-upload-1',
            action: 'upload-video',
            data: { uploadId: 'video-anchor', documentEpoch: 0 }
          })
        );
        expect(sent()).toContainEqual({
          type: 'COMMAND',
          payload: { name: 'begin-image-upload', uploadId: 'video-anchor', documentEpoch: 0 }
        });
        await emit('UPLOAD_COMMAND_RESULT', {
          command: 'begin-image-upload',
          uploadId: 'video-anchor',
          documentEpoch: 0,
          accepted: true
        });
        await waitFor(() => expect(pickAttachments).toHaveBeenCalledWith('video', true, expect.any(Function)));
        expect(uploads).toBe(1);

        if (scenario === 'upload-before-visible-true') {
          await setAppForeground(false);
          await view.rerender(<NativeStackHarness appActive={false} />);
          await setAppForeground(true);
          // Upload resolves right after AppState/focusManager resume, BEFORE React commits appActive=true.
          await act(() => pendingUpload.resolve(markup));
        } else if (scenario === 'stale-visible-false-after-resume') {
          await setAppForeground(false);
          await setAppForeground(true);
          // Stale queued appActive=false commits AFTER AppState/focusManager already resumed.
          await view.rerender(<NativeStackHarness appActive={false} />);
          await view.rerender(<NativeStackHarness appActive />);
          await act(() => pendingUpload.resolve(markup));
        } else if (scenario === 'owner-obscured') {
          await view.rerender(
            <Harness
              initialDraft={draft}
              sessionModels={{
                ...sessions,
                yaohuo: {
                  ...sessions.yaohuo,
                  currentUser: { ...sessions.yaohuo.currentUser!, id: '8', username: 'next-account' }
                }
              }}
              overrides={{ pickAttachments, acceptSnapshot }}
            />
          );
          expect(view.getByTestId('draft-owner-overlay')).toBeTruthy();
          await act(() => pendingUpload.resolve(markup));
        } else {
          const [[, onUrl]] = addEventListener.mock.calls;
          await act(() => onUrl({ url: 'https://linux.do/t/176543' }));
          expect(navigationRef.getCurrentRoute()?.name).toBe('Topic');
          await act(() => navigationRef.goBack());
          expect(navigationRef.getCurrentRoute()?.name).toBe('TopicComposer');
          await act(() => pendingUpload.resolve(markup));
        }

        const finishWithMarkup = sent().filter(
          (entry) =>
            entry.type === 'COMMAND' &&
            entry.payload.name === 'finish-image-upload' &&
            typeof entry.payload.markdown === 'string' &&
            entry.payload.markdown.length > 0
        );
        const hostResults = sent().flatMap((entry) =>
          entry.type === 'COMMAND' &&
          entry.payload.name === 'host-action-result' &&
          entry.payload.requestId === 'video-upload-1'
            ? [{ type: entry.type, payload: entry.payload }]
            : []
        );

        if (scenario === 'route-blur' || scenario === 'owner-obscured') {
          expect(finishWithMarkup).toHaveLength(0);
          expect(hostResults).toContainEqual({
            type: 'COMMAND',
            payload: {
              name: 'host-action-result',
              requestId: 'video-upload-1',
              error: '编辑文档已变化，请重新选择'
            }
          });
          expect(editorBody).toBe(draft.body);
          expect(acceptSnapshot).not.toHaveBeenCalled();
          return;
        }

        expect(uploads).toBe(1);
        expect({
          finishWithMarkup,
          errors: hostResults.map((entry) => entry.payload.error).filter(Boolean)
        }).toEqual({
          finishWithMarkup: [
            {
              type: 'COMMAND',
              payload: {
                name: 'finish-image-upload',
                uploadId: 'video-anchor',
                documentEpoch: 0,
                markdown: markup
              }
            }
          ],
          errors: []
        });

        // Editor applies finish-image-upload, inserts video markup into the body, and emits ACK + snapshot.
        const insertedMarkup =
          finishWithMarkup[0]?.type === 'COMMAND' && finishWithMarkup[0].payload.name === 'finish-image-upload'
            ? finishWithMarkup[0].payload.markdown
            : undefined;
        editorBody = `${editorBody}\n${insertedMarkup ?? ''}`;
        await emit('UPLOAD_COMMAND_RESULT', {
          command: 'finish-image-upload',
          uploadId: 'video-anchor',
          documentEpoch: 0,
          accepted: true
        });
        await emit('SNAPSHOT', {
          documentEpoch: 0,
          snapshot: {
            revision: 1,
            markdown: editorBody,
            mode: 'rich',
            isEmpty: false,
            validationIssues: [],
            pendingNodeSeekPolls: []
          }
        });
        expect(sent()).toContainEqual({
          type: 'COMMAND',
          payload: { name: 'host-action-result', requestId: 'video-upload-1' }
        });
        expect(editorBody).toContain(markup);
        expect(acceptSnapshot).toHaveBeenCalledWith(expect.objectContaining({ markdown: editorBody }), draft.id);

        if (scenario === 'upload-before-visible-true') {
          await view.rerender(<NativeStackHarness appActive />);
          expect(uploads).toBe(1);
          expect(
            sent().filter(
              (entry) =>
                entry.type === 'COMMAND' &&
                entry.payload.name === 'finish-image-upload' &&
                typeof entry.payload.markdown === 'string' &&
                entry.payload.markdown.length > 0
            )
          ).toHaveLength(1);
        }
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
    const view = await render(<Harness initialDraft={draft} overrides={overrides} />);
    const webView = view.getByTestId('structured-composer-webview');
    const emit = (type: string, payload: object) =>
      fireEvent(webView, 'message', {
        nativeEvent: { data: JSON.stringify({ type, payload }) }
      });
    await fireEvent(webView, 'loadEnd');
    await emit('READY', { documentEpoch: 0, revision: 0 });
    await emit('TOOLBAR_STATE', {
      documentEpoch: 0,
      state: {
        blockquote: false,
        bold: false,
        bulletList: false,
        code: false,
        codeBlock: false,
        heading: 0,
        italic: false,
        orderedList: false,
        strike: false,
        table: false,
        taskList: false,
        underline: false,
        link: false,
        imageBusy: false,
        builder: null,
        mode: 'rich'
      }
    });
    const imageButton = view.getByLabelText('图片');
    expect(imageButton).toBeEnabled();
    webView.props.postMessageMock.mockClear();

    // The upload reservation is already owned even before React renders attachmentPhase.
    inProgress = true;
    await fireEvent.press(imageButton);
    await completeKeyboardAction(() =>
      emit('REQUEST_HOST_ACTION', {
        requestId: 'queued-toolbar-upload',
        action: 'upload-image',
        data: { documentEpoch: 0, uploadId: 'other-image' }
      })
    );
    const commands = postedMessages(webView);
    expect(commands).toContainEqual({
      type: 'COMMAND',
      payload: {
        name: 'host-action-result',
        requestId: 'queued-toolbar-upload',
        error: '请等待当前上传完成'
      }
    });
    expect(commands).not.toContainEqual({
      type: 'COMMAND',
      payload: {
        name: 'toolbar-action',
        documentEpoch: 0,
        action: 'upload-image'
      }
    });
    expect(commands).not.toContainEqual({
      type: 'COMMAND',
      payload: {
        name: 'begin-image-upload',
        documentEpoch: 0,
        uploadId: 'other-image'
      }
    });

    await view.rerender(<Harness initialDraft={draft} overrides={{ ...overrides, attachmentPhase: 'uploading' }} />);
    expect(view.getByLabelText('图片')).toBeDisabled();
    expect(mockStructuredProps.readOnly).toBe(false);
    inProgress = false;
    await view.rerender(<Harness initialDraft={draft} overrides={overrides} />);
    expect(view.getByLabelText('图片')).toBeEnabled();

    await openTopicMore(view);
    inProgress = true;
    await view.rerender(<Harness initialDraft={draft} overrides={{ ...overrides, attachmentPhase: 'picking' }} />);
    await press(view.getByLabelText('关闭发帖选项'));
    expect(view.getByLabelText('图片')).toBeDisabled();
    expect(mockStructuredProps.readOnly).toBe(false);

    inProgress = false;
    await view.rerender(<Harness initialDraft={draft} overrides={overrides} />);
    expect(view.getByLabelText('图片')).toBeEnabled();
    await view.unmount();
  });

  it('resolves an inserted LinuxDo image URL while its attachment panel upload is still in progress', async () => {
    mockUseRealEditor = true;
    const draft = draftFor('linuxdo');
    const url = 'https://cdn.example.invalid/image.png';
    const shortUrl = 'upload://panel-photo.png';
    const resolveUpload = jest.fn<Controller['editorServices']['resolveUpload']>(async () => url);
    const overrides: Partial<Controller> = {
      attachmentPhase: 'uploading',
      isAttachmentUploadInProgress: () => true,
      editorServices: { ...controllerFor(draft).editorServices, resolveUpload }
    };
    const view = await render(<Harness initialDraft={draft} overrides={overrides} />);
    const webView = view.getByTestId('structured-composer-webview');
    const emit = (type: string, payload: object) =>
      fireEvent(webView, 'message', { nativeEvent: { data: JSON.stringify({ type, payload }) } });
    await fireEvent(webView, 'loadEnd');
    await emit('READY', { documentEpoch: 0, revision: 0 });
    await emit('REQUEST_HOST_ACTION', {
      requestId: 'panel-image-url',
      action: 'resolve-linuxdo-upload',
      documentEpoch: 0,
      data: { shortUrl }
    });
    expect(postedMessages(webView)).toContainEqual({
      type: 'COMMAND',
      payload: { name: 'host-action-result', requestId: 'panel-image-url', result: { url } }
    });
    expect(resolveUpload).toHaveBeenCalledWith(shortUrl);
  });

  it('reports unavailable posting rules before opening the keyboard handoff or media placeholder', async () => {
    mockUseRealEditor = true;
    const draft = draftFor('yaohuo');
    const pickAttachments = jest.fn<Controller['pickAttachments']>();
    const view = await render(<Harness initialDraft={draft} overrides={{ context: null, pickAttachments }} />);
    const webView = view.getByTestId('structured-composer-webview');
    const emit = (type: string, payload: object) =>
      fireEvent(webView, 'message', {
        nativeEvent: { data: JSON.stringify({ type, payload }) }
      });
    await fireEvent(webView, 'loadEnd');
    await emit('READY', { documentEpoch: 0, revision: 0 });
    webView.props.postMessageMock.mockClear();
    jest.mocked(ReactNative.UIManager.dispatchViewManagerCommand).mockClear();

    await emit('REQUEST_HOST_ACTION', {
      requestId: 'video-without-rules',
      action: 'upload-video',
      data: { documentEpoch: 0, uploadId: 'without-rules' }
    });
    expect(postedMessages(webView)).toContainEqual({
      type: 'COMMAND',
      payload: {
        name: 'host-action-result',
        requestId: 'video-without-rules',
        error: '请先加载当前站点的发帖设置'
      }
    });
    expect(jest.mocked(ReactNative.UIManager.dispatchViewManagerCommand)).not.toHaveBeenCalled();
    expect(postedMessages(webView)).not.toContainEqual({
      type: 'COMMAND',
      payload: {
        name: 'begin-image-upload',
        documentEpoch: 0,
        uploadId: 'without-rules'
      }
    });
    expect(pickAttachments).not.toHaveBeenCalled();
    await view.unmount();
  });

  it('places posting options before the title and body', async () => {
    const view = await render(<Harness initialDraft={draftFor('yaohuo')} />);
    const fields = view.getAllByLabelText(/^(日常交流|帖子标题|帖子正文)$/);
    const labels = fields.map((node) => node.props.accessibilityLabel);
    expect(labels).toEqual(['日常交流', '帖子标题', '帖子正文']);
  });
  it.each([
    ['nodeseek', '公开', '阅读权限'],
    ['linuxdo', '普通主题', '问答／帖子投票主题'],
    ['yaohuo', '普通帖', '悬赏妖晶（选填，至少 1000）']
  ] satisfies [TopicCreationSource, string, string][])(
    'opens %s settings directly from the page with the current value visible',
    async (source, value, field) => {
      const view = await render(<Harness initialDraft={draftFor(source)} />);
      const settings = view.getByRole('button', { name: '帖子设置' });
      expect(within(settings).getByText(value)).toBeTruthy();
      await press(settings);
      expect(source === 'nodeseek' ? view.getByText(field) : view.getByLabelText(field)).toBeTruthy();
      await press(view.getByLabelText('关闭发帖选项'));
      expect(view.getByLabelText('帖子标题').props.value).toBe('草稿标题');
    }
  );
  it('positions the page viewport from the current IME frame before reactions run', async () => {
    const view = await render(<Harness initialDraft={draftFor('linuxdo')} />);
    const padding = keyboardPaddingReader(view);
    expect(mockKeyboardStreams.size).toBe(1);
    expect(padding()).toBe(0);
    // Native animation values can change before the reaction mappers run.
    for (const [height, state, expectedPadding] of [
      [336, KeyboardState.OPENING, 312],
      [120, KeyboardState.CLOSING, 96],
      [0, KeyboardState.CLOSED, 0]
    ] as const) {
      mockKeyboardStreams.forEach((keyboard) => {
        keyboard.height.value = height;
        keyboard.state.value = state;
      });
      expect(padding()).toBe(expectedPadding);
    }
  });
  it('applies keyboard closing frames without waiting for a React render', async () => {
    const view = await render(<Harness initialDraft={draftFor('nodeseek')} />);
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
    const view = await render(<Harness initialDraft={draftFor('nodeseek')} />);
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
    const view = await render(<Harness initialDraft={draftFor('nodeseek')} />);
    const webView = view.getByTestId('structured-composer-webview');
    await fireEvent(webView, 'loadEnd');
    await fireEvent(webView, 'message', {
      nativeEvent: { data: JSON.stringify({ type: 'READY', payload: { documentEpoch: 0, revision: 0 } }) }
    });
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
    await view.rerender(<Harness initialDraft={draftFor('nodeseek')} />);
    expect(mockKeyboardStreams.size).toBe(1);
    expect(padding()).toBe(0);
  });
  it('closes the Yaohuo UBB panel when opening settings and retains the body on return', async () => {
    const view = await render(<Harness initialDraft={draftFor('yaohuo')} />);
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
    const view = await render(<Harness initialDraft={draftFor('yaohuo')} />);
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
    const frames: FrameRequestCallback[] = [];
    const frame = jest.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((callback) => {
      frames.push(callback);
      return frames.length;
    });
    try {
      const view = await render(<Harness initialDraft={draftFor('nodeseek')} />);
      const keyboardFrame = async (height: number, state: number) =>
        act(() => {
          mockKeyboardStreams.forEach((keyboard) => {
            keyboard.height.value = height;
            keyboard.state.value = state;
          });
          mockKeyboardFrames.forEach((callback) => callback());
          frames.splice(0).forEach((callback) => callback(0));
        });
      await keyboardFrame(336, KeyboardState.CLOSING);
      const opened = jest.fn();
      const firstCommand = jest.mocked(ReactNative.UIManager.dispatchViewManagerCommand).mock.calls.length;
      const waiting = mockStructuredProps.awaitKeyboardSettled!().then(opened);
      await keyboardFrame(0, KeyboardState.CLOSING);
      expect(opened).not.toHaveBeenCalled();
      await act(() => acknowledgeKeyboardHidesSince(firstCommand));
      await keyboardFrame(0, KeyboardState.CLOSED);
      expect(opened).not.toHaveBeenCalled();
      await keyboardFrame(0, KeyboardState.CLOSED);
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
      const view = await render(<Harness initialDraft={draftFor('linuxdo')} />);
      const metadata = () => {
        let node = view.getByLabelText('帖子标题', { includeHiddenElements: true }).parent;
        while (node && node.props.accessibilityElementsHidden === undefined) node = node.parent;
        return node!;
      };
      const expectMetadata = (collapsed: boolean) => {
        const animatedHeight = [...mockKeyboardStyles.values()]
          .map((style) => style())
          .findLast((style) => 'maxHeight' in style)?.maxHeight;
        expect(animatedHeight ?? StyleSheet.flatten(metadata().props.style).maxHeight).toBe(collapsed ? 0 : '42%');
        expect(metadata().props.accessibilityElementsHidden).toBe(collapsed);
        expect(Boolean(view.queryByLabelText('查看标题与标签'))).toBe(collapsed);
        for (const name of ['帖子设置', '附件与草稿']) {
          const button = view.getByRole('button', { name });
          if (collapsed) expect(StyleSheet.flatten(button.props.style).flexShrink).toBe(1);
        }
      };
      await act(() => {
        mockKeyboardStreams.forEach((keyboard) => {
          keyboard.height.value = 283;
        });
        mockKeyboardFrames.forEach((frame) => frame());
      });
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
      await act(() => {
        mockKeyboardStreams.forEach((keyboard) => {
          keyboard.height.value = 0;
        });
        mockKeyboardFrames.forEach((frame) => frame());
      });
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
    mockUseRealEditor = true;
    const view = await render(<Harness initialDraft={draftFor('linuxdo')} />);
    const webView = view.getByTestId('structured-composer-webview');
    const source = webView.props.source;
    const send = async (type: string, payload: object) => {
      await fireEvent(webView, 'message', { nativeEvent: { data: JSON.stringify({ type, payload }) } });
    };
    await send('READY', { documentEpoch: 0, revision: 0 });
    await send('PANEL_CHANGED', { documentEpoch: 0, open: true });
    expect(view.getByLabelText('查看标题与标签')).toBeTruthy();
    await send('RETURN_TO_EDITOR', { documentEpoch: 0 });
    await send('PANEL_CHANGED', { documentEpoch: 0, open: false });
    expect(view.queryByLabelText('帖子标题')).toBeNull();
    expect(view.getByLabelText('查看标题与标签')).toBeTruthy();
    expect(webView.props.requestFocusMock).toHaveBeenCalledTimes(1);
    await keyboardFrame(283);
    expect(view.getByLabelText('查看标题与标签')).toBeTruthy();
    await keyboardFrame(0);
    expect(view.getByLabelText('帖子标题').props.value).toBe('草稿标题');
    expect(view.queryByLabelText('查看标题与标签')).toBeNull();
    await send('PANEL_CHANGED', { documentEpoch: 0, open: true });
    await send('PANEL_CHANGED', { documentEpoch: 0, open: false });
    expect(view.getByLabelText('帖子标题')).toBeTruthy();
    expect(view.getByTestId('structured-composer-webview')).toBe(webView);
    expect(webView.props.source).toBe(source);
    expect(JSON.parse(view.getByTestId('draft-state').props.children).body).toBe('正文');
  });
  it('does not retain a handoff when the body already owns an open keyboard without a tools panel', async () => {
    mockUseRealEditor = true;
    const view = await render(<Harness initialDraft={draftFor('linuxdo')} />);
    const editor = view.getByTestId('structured-composer-webview');
    const send = async (type: string, payload: object) => {
      await fireEvent(editor, 'message', { nativeEvent: { data: JSON.stringify({ type, payload }) } });
    };
    await send('READY', { documentEpoch: 0, revision: 0 });
    await keyboardFrame(283, KeyboardState.OPEN);
    await send('RETURN_TO_EDITOR', { documentEpoch: 0 });
    await keyboardFrame(120, KeyboardState.CLOSING);
    await keyboardFrame(0, KeyboardState.CLOSED);
    expect(view.getByLabelText('帖子标题').props.value).toBe('草稿标题');
    expect(view.queryByLabelText('查看标题与标签')).toBeNull();
    expect(view.getByTestId('structured-composer-webview')).toBe(editor);
  });
  it.each([
    { source: 'linuxdo', finishesHide: true },
    { source: 'linuxdo', finishesHide: false },
    { source: 'yaohuo', finishesHide: true },
    { source: 'yaohuo', finishesHide: false }
  ] as const)(
    'keeps the $source return pending through an older keyboard hide (finishesHide=$finishesHide)',
    async ({ source, finishesHide }) => {
      mockUseRealEditor = true;
      const view = await render(<Harness initialDraft={draftFor(source)} />);
      const editor = view.getByTestId('structured-composer-webview');
      const send = async (type: string, payload: object) => {
        await fireEvent(editor, 'message', { nativeEvent: { data: JSON.stringify({ type, payload }) } });
      };
      await send('READY', { documentEpoch: 0, revision: 0 });
      await keyboardFrame(283, KeyboardState.OPEN);
      await send('PANEL_CHANGED', { documentEpoch: 0, open: true });
      // A return intent can reach JS before the old hide has reached zero.
      await keyboardFrame(240, KeyboardState.CLOSING);
      await send('RETURN_TO_EDITOR', { documentEpoch: 0 });
      await send('PANEL_CHANGED', { documentEpoch: 0, open: false });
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
      expect(view.getByLabelText('帖子标题').props.value).toBe('草稿标题');
      expect(view.queryByLabelText('查看标题与标签')).toBeNull();
      expect(view.getByTestId('structured-composer-webview')).toBe(editor);
      expect(JSON.parse(view.getByTestId('draft-state').props.children).body).toBe('正文');
    }
  );
  it('keeps metadata compact when the UBB panel returns focus before the first keyboard frame', async () => {
    const view = await render(<Harness initialDraft={draftFor('yaohuo')} />);
    await act(() => mockStructuredProps.onPanelChange?.(true));
    expect(view.getByLabelText('查看标题与标签')).toBeTruthy();
    await act(() => {
      mockStructuredProps.onReturnToEditor?.();
      mockStructuredProps.onPanelChange?.(false);
    });
    expect(view.queryByLabelText('帖子标题')).toBeNull();
    await keyboardFrame(283, KeyboardState.OPEN);
    await keyboardFrame(0, KeyboardState.CLOSED);
    expect(view.getByLabelText('帖子标题').props.value).toBe('草稿标题');
    expect(mockStructuredProps.content).toBe('正文');
  });
  it.each(['title', 'inactive', 'read-only', 'new-draft', 'panel', 'preview'] as const)(
    'cancels an unstarted body keyboard handoff when the %s takes ownership',
    async (owner) => {
      mockUseRealEditor = true;
      const draft = draftFor('linuxdo');
      const view = await render(<Harness initialDraft={draft} />);
      const webView = view.getByTestId('structured-composer-webview');
      const send = async (type: string, payload: object) => {
        await fireEvent(webView, 'message', { nativeEvent: { data: JSON.stringify({ type, payload }) } });
      };
      await send('READY', { documentEpoch: 0, revision: 0 });
      await send('PANEL_CHANGED', { documentEpoch: 0, open: true });
      await send('RETURN_TO_EDITOR', { documentEpoch: 0 });
      await send('PANEL_CHANGED', { documentEpoch: 0, open: false });
      expect(view.getByLabelText('查看标题与标签')).toBeTruthy();
      if (owner === 'title') {
        const title = view.getByLabelText('帖子标题', { includeHiddenElements: true });
        await fireEvent(title, 'focus');
        await fireEvent(title, 'blur');
      } else if (owner === 'inactive') {
        await view.rerender(<Harness initialDraft={draft} active={false} />);
        await view.rerender(<Harness initialDraft={draft} />);
      } else if (owner === 'read-only') {
        await view.rerender(<Harness initialDraft={draft} overrides={{ busy: true }} />);
        await view.rerender(<Harness initialDraft={draft} />);
      } else if (owner === 'new-draft') {
        await view.rerender(<Harness initialDraft={draft} overrides={{ draft: { ...draft, id: 'replacement' } }} />);
      } else if (owner === 'panel') {
        await send('PANEL_CHANGED', { documentEpoch: 0, open: true });
        await send('PANEL_CHANGED', { documentEpoch: 0, open: false });
      } else {
        await send('REQUEST_HOST_ACTION', { requestId: 'preview', action: 'preview-topic' });
        await send('REQUEST_HOST_ACTION', { requestId: 'edit', action: 'preview-topic' });
      }
      expect(view.getByLabelText('帖子标题').props.value).toBe('草稿标题');
      expect(view.queryByLabelText('查看标题与标签')).toBeNull();
      expect(JSON.parse(view.getByTestId('draft-state').props.children).body).toBe('正文');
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
    const view = await render(<Harness initialDraft={draftFor('nodeseek')} overrides={{ discard }} />);
    expect(view.getByLabelText('切换发帖网站').props.accessibilityHint).toContain('nodeseek-writer');
    expect(view.queryByTestId('structured-composer-footer')).toBeNull();
    expect(view.queryByLabelText('附件')).toBeNull();
    expect(view.queryByLabelText('丢弃草稿')).toBeNull();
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
      const view = await render(<Harness initialDraft={draftFor(source)} overrides={{ context, pickAttachments }} />);
      if (source === 'linuxdo') {
        await openTopicMore(view);
        await press(view.getByLabelText('附件'));
        expect(view.queryByLabelText('选择附件')).toBeNull();
        expect(view.getByText('当前账号和站点规则不支持普通附件。')).toBeTruthy();
        await press(view.getByLabelText('关闭发帖选项'));
      }
      const onPickerOpening = jest.fn();
      await completeKeyboardAction(() => mockStructuredProps.onUploadImage?.(onPickerOpening));
      expect(pickAttachments).toHaveBeenCalledWith('image', true, onPickerOpening);
      await openTopicMore(view);
      const label = source === 'yaohuo' ? '图片与视频上传记录' : '图片上传记录';
      await press(view.getByLabelText(label));
      expect(view.getByText('还没有' + label)).toBeTruthy();
      expect(view.queryByLabelText('选择附件')).toBeNull();
      expect(view.queryByLabelText('选择本地文件')).toBeNull();
      expect(view.queryByLabelText('选择图片')).toBeNull();
    }
  );

  it('routes Yaohuo video selection and returns confirmed UBB to the shared editor', async () => {
    const draft = draftFor('yaohuo');
    const markup = '[movie]https://example.com/video.mp4[/movie]';
    const pickAttachments = jest.fn<Controller['pickAttachments']>(async () => markup);
    await render(<Harness initialDraft={draft} overrides={{ pickAttachments }} />);
    const onPickerOpening = jest.fn();
    expect(await mockStructuredProps.onUploadVideo?.(onPickerOpening)).toBe(markup);
    expect(pickAttachments).toHaveBeenCalledWith('video', true, onPickerOpening);
  });

  it('keeps uploaded images out of the LinuxDo file panel while retaining both records', async () => {
    const draft = draftFor('linuxdo');
    draft.attachments = [
      photoAttachment('file:///draft/photo.png', 'uploaded'),
      {
        id: 'file',
        uri: 'file:///draft/a.txt',
        name: 'a.txt',
        size: 100,
        mimeType: 'text/plain',
        kind: 'attachment',
        status: 'uploaded',
        description: '',
        markup: '[a.txt|attachment](upload://a.txt)'
      }
    ];
    const view = await render(<Harness initialDraft={draft} />);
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
          : [
              {
                id: 'document',
                uri: 'file:///a.pdf',
                name: 'a.pdf',
                size: 100,
                mimeType: 'application/pdf',
                kind: 'attachment' as const,
                status: 'uploaded' as const,
                description: '',
                markup: '[a.pdf|attachment](upload://a.pdf)'
              }
            ])
      ];
      const context = { ...linuxdoContext, allowedExtensions: kind === 'file-mixed' ? ['png'] : ['pdf'] };
      if (kind === 'unknown-file') {
        draft.attachments[0]!.status = 'queued';
        draft.attachments[1]!.status = 'unknown';
        const view = await render(<Harness initialDraft={draft} />);
        await press(view.getByRole('button', { name: '上传结果待核对，查看记录' }));
        expect(view.getByText('a.pdf')).toBeTruthy();
        return;
      }
      const errors = { attachments: '附件格式或大小不符合当前站点限制' };
      const view = await render(<Harness initialDraft={draft} overrides={{ context, errors }} />);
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
    const view = await render(<Harness initialDraft={draft} />);
    await openTopicMore(view);
    await press(view.getByLabelText('图片上传记录'));
    expect(view.getByText('还没有图片上传记录')).toBeTruthy();
    await view.rerender(<Harness initialDraft={draft} overrides={{ attachmentPhase: 'uploading' }} />);
    expect(view.queryByText('还没有图片上传记录')).toBeNull();
    await openTopicMore(view);
    await press(view.getByLabelText('图片上传记录'));
    expect(view.getByText('还没有图片上传记录')).toBeTruthy();
  });

  it('does not reopen a media panel when a retry settles under an existing validation error', async () => {
    const draft = draftFor('linuxdo');
    draft.attachments = [photoAttachment('file:///photo.png', 'failed')];
    const errors = { attachments: '请先完成附件上传，或移除未完成的附件' };
    const view = await render(<Harness initialDraft={draft} overrides={{ errors }} />);
    expect(view.getByText('图片上传记录')).toBeTruthy();
    await view.rerender(<Harness initialDraft={draft} overrides={{ errors, attachmentPhase: 'uploading' }} />);
    expect(view.queryByLabelText('关闭发帖选项')).toBeNull();
    await view.rerender(
      <Harness
        initialDraft={draft}
        overrides={{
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
        }}
      />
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
    const view = await render(<Harness initialDraft={draft} overrides={{ uploadFiles }} />);
    await openTopicMore(view);
    await press(view.getByLabelText('图片上传记录'));
    expect(view.getByLabelText('queued.png 缩略图').props.source).toEqual({ uri: 'file:///draft/queued.png' });
    expect(view.getByLabelText('插入正文 uploaded.png')).toBeTruthy();
    expect(view.queryByLabelText('上传并插入 uploaded.png')).toBeNull();
    expect(view.queryByLabelText('上传并插入 uploading.png')).toBeNull();
    expect(view.getByLabelText('重试上传 failed.png')).toBeTruthy();
    expect(view.getAllByText(/上传结果待核对/)).toHaveLength(2);
    await press(view.getByLabelText('核对后重传 unknown.png'));
    expect(uploadFiles).toHaveBeenCalledWith([draft.attachments[3]]);
    await press(view.getByLabelText('上传并插入 queued.png'));
    expect(uploadFiles).toHaveBeenCalledWith([draft.attachments[0]]);
    expect(view.getByText('移出草稿不会删除已插入的正文链接，也不会删除网站上的文件。')).toBeTruthy();
    await fireEvent(view.getByLabelText('queued.png 缩略图'), 'error');
    expect(view.queryByLabelText('queued.png 缩略图')).toBeNull();
  });

  it.each([
    ['linuxdo', 'failed', '核对账号'],
    ['nodeseek', 'checking', '核对中'],
    ['yaohuo', 'anonymous', '登录当前网站'],
    ['linuxdo', 'initial', '登录当前网站']
  ] as const)('routes a draftless %s composer with %s identity to %s', async (source, state, label) => {
    const onCheckAccount = jest.fn();
    const onOpenAccount = jest.fn<ComponentProps<typeof TopicComposerScreen>['onOpenAccount']>();
    const session = createAccountSessionViewModel({
      ...createAccountSessionSnapshot(source),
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
    if (state === 'failed') expect(onCheckAccount).toHaveBeenCalledWith(source);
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
        canWrite: false,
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
      const view = await render(<Harness initialDraft={draft} overrides={{ editorRef }} />);
      const webView = view.getByTestId('structured-composer-webview');
      const postMessage = webView.props.postMessageMock;
      await fireEvent(webView, 'loadEnd');
      await fireEvent(webView, 'message', {
        nativeEvent: { data: JSON.stringify({ type: 'READY', payload: { revision: 0, documentEpoch: 0 } }) }
      });
      let pending: Promise<ComposerSnapshot>;
      await act(() => {
        pending = editorRef.current!.requestSnapshot();
      });
      const request = postMessage.mock.calls
        .map(([raw]: [string]) => JSON.parse(raw))
        .findLast((event: { type: string }) => event.type === 'REQUEST_SNAPSHOT');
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
      const latest = {
        revision: 1,
        markdown: '尚未自动保存的输入',
        mode: 'rich',
        isEmpty: false,
        validationIssues: [],
        pendingNodeSeekPolls: []
      };
      await fireEvent(webView, 'message', {
        nativeEvent: {
          data: JSON.stringify({
            type: 'SNAPSHOT',
            payload: { requestId: request.payload.requestId, documentEpoch: 0, snapshot: latest }
          })
        }
      });
      await expect(pending!).resolves.toEqual(latest);
      expect(
        postMessage.mock.calls
          .map(([raw]: [string]) => JSON.parse(raw))
          .filter((event: { type: string }) => event.type === 'INIT')
      ).toHaveLength(0);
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
    const view = await render(
      <Harness
        initialDraft={draft}
        overrides={{
          context: {
            source: 'nodeseek',
            categories: [{ id: '1', name: '日常交流', canCreate: false }],
            ranks: [0, 1],
            insideFee: 5
          }
        }}
      />
    );
    expect(view.getByText('请选择可发帖的版块')).toBeTruthy();
    expect(view.getByText('当前账号不能使用这个阅读权限')).toBeTruthy();
    expect(within(view.getByRole('button', { name: '帖子设置' })).getByText('Lv5')).toBeTruthy();
    await press(view.getByLabelText('日常交流'));
    expect(view.getByLabelText('选择版块 日常交流')).toBeDisabled();
    expect(JSON.parse(view.getByTestId('draft-state', { includeHiddenElements: true }).props.children).rank).toBe(5);
  });

  it('shows the current required tag group before publication', async () => {
    const context: TopicCreationContext = {
      ...linuxdoContext,
      categories: [
        { id: '1', name: '日常交流', requiredTagGroups: [{ name: '领域', minCount: 1, tagNames: ['技术'] }] }
      ]
    };
    const view = await render(
      <Harness
        initialDraft={draftFor('linuxdo')}
        overrides={{
          context,
          searchTags: async () => ({ tags: [{ id: 1, name: '技术' }], requiredGroup: { name: '领域', minCount: 1 } })
        }}
      />
    );
    expect(view.getByLabelText('选择标签').props.accessibilityHint).toBe('请从领域选择至少 1 个标签');
    expect(view.queryByText('请从领域选择至少 1 个标签')).toBeNull();
    await press(view.getByLabelText('选择标签'));
    await waitFor(() => expect(view.getByRole('checkbox', { name: '标签 技术' })).toBeTruthy());
    expect(view.getAllByText(/请从\s*领域\s*选择至少 1 个标签/)).toHaveLength(1);
    expect(view.getByText('请从领域选择至少 1 个标签')).toBeTruthy();
    expect(StyleSheet.flatten(view.getByText('请从领域选择至少 1 个标签').props.style).color).not.toBe(
      createTheme(createEmptyReaderData().settings).danger
    );
    await press(view.getByRole('checkbox', { name: '标签 技术' }));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    expect(view.queryByText(/请从\s*领域\s*选择至少 1 个标签/)).toBeNull();
  });

  it('requires a category before searching tags and resumes after category selection', async () => {
    const draft = { ...draftFor('linuxdo'), categoryId: '' };
    const searchTags = jest.fn(async () => ({ tags: [{ id: 1, name: '技术' }] }));
    const changeCategory = jest.fn(async (_categoryId: string) => undefined);
    const view = await render(<Harness initialDraft={draft} overrides={{ searchTags, changeCategory }} />);

    await press(view.getByLabelText('选择标签'));
    expect(view.getByText('请先选择版块，再选择标签')).toBeTruthy();
    expect(view.queryByLabelText('搜索标签')).toBeNull();
    expect(view.queryByText('正在读取可用标签…')).toBeNull();
    await act(async () => new Promise((resolve) => setTimeout(resolve, 350)));
    expect(searchTags).not.toHaveBeenCalled();
    expect(view.queryByText('标签读取失败，请重试')).toBeNull();

    await press(view.getByRole('button', { name: '先选择版块' }));
    await press(view.getByLabelText('选择版块 日常交流'));
    expect(changeCategory).toHaveBeenCalledWith('1');
    await view.rerender(
      <Harness initialDraft={draft} overrides={{ draft: { ...draft, categoryId: '1' }, searchTags }} />
    );
    await press(view.getByLabelText('选择标签'));
    await waitFor(() => expect(view.getByRole('checkbox', { name: '标签 技术' })).toBeTruthy());
    expect(searchTags).toHaveBeenCalledTimes(1);
  });

  it('searches categories by name or parent and clears the search without changing the draft', async () => {
    const changeCategory = jest.fn<Controller['changeCategory']>(async () => undefined);
    const view = await render(
      <Harness
        initialDraft={draftFor('linuxdo')}
        overrides={{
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
        }}
      />
    );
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

  it('keeps selected tags removable at the limit and retains them when finishing the panel', async () => {
    const draft = draftFor('linuxdo');
    if (draft.source !== 'linuxdo') throw new Error('Unexpected fixture');
    draft.tags = [{ id: 1, name: '技术' }];
    const searchTags = jest.fn<Controller['searchTags']>(async () => ({
      tags: [
        { id: 1, name: '技术' },
        { id: 2, name: '交流' }
      ]
    }));
    const view = await render(
      <Harness initialDraft={draft} overrides={{ searchTags, context: { ...linuxdoContext, maxTags: 1 } }} />
    );
    await press(view.getByLabelText('标签 1'));
    await waitFor(() => expect(view.getByRole('checkbox', { name: '标签 技术' })).toBeChecked());
    const selectedTag = within(view.getByLabelText('移除标签 技术')).getByText('技术');
    expect(StyleSheet.flatten(selectedTag.props.style).marginRight).toBeGreaterThanOrEqual(48);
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
  });

  it.each([
    { selected: false, serverTags: [{ id: 10, name: 'Infra', disabled: true, disabledReason: '此版块不可用' }] },
    { selected: true, serverTags: [] }
  ])(
    'does not create infra when a result or the selection already contains Infra (selected $selected)',
    async ({ selected, serverTags }) => {
      const draft = draftFor('linuxdo');
      if (draft.source !== 'linuxdo') throw new Error('Unexpected fixture');
      if (selected) draft.tags = [{ id: 10, name: 'Infra' }];
      const searchTags = jest.fn<Controller['searchTags']>(async () => ({ tags: serverTags }));
      const view = await render(<Harness initialDraft={draft} overrides={{ searchTags }} />);
      await press(view.getByLabelText(selected ? '标签 1' : '选择标签'));
      await fireEvent.changeText(view.getByLabelText('搜索标签'), 'infra');
      await waitFor(() => expect(searchTags.mock.calls.some(([query]) => query === 'infra')).toBe(true));
      if (!selected) expect(await view.findByRole('checkbox', { name: '标签 Infra' })).toBeDisabled();
      expect(view.queryByLabelText('创建标签“infra”')).toBeNull();
    }
  );

  it('treats two result IDs with the same tag name as one selection', async () => {
    const draft = draftFor('linuxdo');
    if (draft.source !== 'linuxdo') throw new Error('Unexpected fixture');
    draft.tags = [{ id: 10, name: 'Infra' }];
    const searchTags = jest.fn<Controller['searchTags']>(async () => ({ tags: [{ id: 20, name: 'infra' }] }));
    const view = await render(<Harness initialDraft={draft} overrides={{ searchTags }} />);
    await press(view.getByLabelText('标签 1'));
    expect(await view.findByRole('checkbox', { name: '标签 infra' })).toBeChecked();
    await press(view.getByRole('checkbox', { name: '标签 infra' }));
    expect(view.queryByLabelText('移除标签 infra')).toBeNull();
    expect(view.queryByLabelText('移除标签 Infra')).toBeNull();
  });

  it('selects tags locally and refreshes stale rules once when reopening', async () => {
    const candidates = {
      tags: [
        { id: 1, name: '技术' },
        { id: 2, name: '交流' }
      ]
    };
    const searchTags = jest
      .fn<Controller['searchTags']>()
      .mockResolvedValueOnce(candidates)
      .mockResolvedValue(candidates);
    const view = await render(<Harness initialDraft={draftFor('linuxdo')} overrides={{ searchTags }} />);
    await press(view.getByLabelText('选择标签'));
    expect(view.getByText('正在读取可用标签…')).toBeTruthy();
    await waitFor(() => expect(view.getByRole('checkbox', { name: '标签 技术' })).toBeTruthy());
    await press(view.getByRole('checkbox', { name: '标签 技术' }));
    expect(view.getByRole('checkbox', { name: '标签 技术' })).toBeChecked();
    expect(view.getByRole('checkbox', { name: '标签 交流' })).toBeEnabled();
    await press(view.getByRole('checkbox', { name: '标签 交流' }));
    expect(view.getByRole('checkbox', { name: '标签 交流' })).toBeChecked();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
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
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    expect(searchTags).toHaveBeenCalledTimes(2);
  });

  it('shows loading at disabled category and tag controls, then enables them before optional emoji loading finishes', async () => {
    const draft = draftFor('linuxdo');
    const view = await render(<Harness initialDraft={draft} overrides={{ context: null, contextLoading: true }} />);
    expect(view.getByRole('button', { name: '正在加载版块' })).toBeDisabled();
    expect(view.getByRole('button', { name: '正在加载标签规则' })).toBeDisabled();
    expect(view.getByText('加载版块…')).toBeTruthy();
    expect(view.getByText('加载标签…')).toBeTruthy();
    expect(view.getByLabelText('帖子标题')).toBeEnabled();
    await view.rerender(<Harness initialDraft={draft} overrides={{ context: linuxdoContext, contextLoading: true }} />);
    expect(view.getByLabelText('日常交流')).toBeEnabled();
    expect(view.getByLabelText('选择标签')).toBeEnabled();
    expect(view.queryByText('正在读取原站发帖规则…')).toBeNull();
  });

  it('does not cancel or repeat an in-flight search when removing a selected tag', async () => {
    let resolveSearch!: (result: TopicTagSearchResult) => void;
    const draft = draftFor('linuxdo');
    if (draft.source !== 'linuxdo') throw new Error('Unexpected fixture');
    draft.tags = [{ id: 1, name: '技术' }];
    const searchTags = jest
      .fn<Controller['searchTags']>()
      .mockResolvedValueOnce({ tags: [{ id: 2, name: '交流' }] })
      .mockImplementationOnce(() => new Promise((resolve) => (resolveSearch = resolve)));
    const view = await render(<Harness initialDraft={draft} overrides={{ searchTags }} />);
    await press(view.getByLabelText('标签 1'));
    await waitFor(() => expect(view.getByRole('checkbox', { name: '标签 交流' })).toBeTruthy());
    await fireEvent.changeText(view.getByLabelText('搜索标签'), '新标签');
    await waitFor(() => expect(searchTags).toHaveBeenCalledTimes(2));
    const signal = searchTags.mock.calls[1][1];
    await press(view.getByLabelText('移除标签 技术'));
    expect(signal?.aborted).toBe(false);
    await act(async () =>
      resolveSearch({ tags: [{ id: 3, name: '新候选' }], requiredGroup: { name: '旧规则', minCount: 1 } })
    );
    expect(view.getByRole('checkbox', { name: '标签 新候选' })).toBeTruthy();
    expect(view.queryByText(/旧规则/)).toBeNull();
    expect(view.queryByLabelText('创建标签“新标签”')).toBeNull();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    expect(searchTags).toHaveBeenCalledTimes(2);
  });

  it.each(['closed', 'inactive'] as const)(
    'cancels a %s tag panel search and never reuses candidates across categories',
    async (hidden) => {
      let resolveOld!: (result: TopicTagSearchResult) => void;
      const searchTags = jest
        .fn<Controller['searchTags']>()
        .mockResolvedValueOnce({ tags: [{ name: '原版块候选' }] })
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveOld = resolve;
            })
        )
        .mockResolvedValue({ tags: [{ name: '新版块候选' }] });
      const initialDraft = draftFor('linuxdo');
      const view = await render(<Harness initialDraft={initialDraft} overrides={{ searchTags }} />);
      await press(view.getByLabelText('选择标签'));
      await waitFor(() => expect(view.getByLabelText('标签 原版块候选')).toBeTruthy());
      await view.rerender(
        <Harness initialDraft={initialDraft} overrides={{ searchTags, draft: { ...initialDraft, categoryId: '2' } }} />
      );
      expect(view.queryByLabelText('标签 原版块候选')).toBeNull();
      await waitFor(() => expect(searchTags).toHaveBeenCalledTimes(2));
      const signal = searchTags.mock.calls[1][1];
      if (hidden === 'closed') await press(view.getByRole('button', { name: '完成' }));
      else
        await view.rerender(
          <Harness
            active={false}
            initialDraft={initialDraft}
            overrides={{ searchTags, draft: { ...initialDraft, categoryId: '2' } }}
          />
        );
      expect(signal?.aborted).toBe(true);
      await act(async () => resolveOld({ tags: [{ name: '取消的候选' }] }));
      if (hidden === 'closed') await press(view.getByLabelText('选择标签'));
      else
        await view.rerender(
          <Harness
            initialDraft={initialDraft}
            overrides={{ searchTags, draft: { ...initialDraft, categoryId: '2' } }}
          />
        );
      expect(view.queryByLabelText('标签 取消的候选')).toBeNull();
      await waitFor(() => expect(view.getByLabelText('标签 新版块候选')).toBeTruthy());
    }
  );

  it('ignores late tag results after query changes and retries a failed search', async () => {
    let resolveOld: ((result: TopicTagSearchResult) => void) | undefined;
    const searchTags = jest.fn<Controller['searchTags']>(async (query) => {
      if (query === 'old')
        return new Promise((resolve) => {
          resolveOld = resolve;
        });
      throw new Error('标签连接暂时不可用');
    });
    const view = await render(<Harness initialDraft={draftFor('linuxdo')} overrides={{ searchTags }} />);
    await press(view.getByLabelText('选择标签'));
    await fireEvent.changeText(view.getByLabelText('搜索标签'), 'old');
    await waitFor(() => expect(resolveOld).toBeDefined());
    await fireEvent.changeText(view.getByLabelText('搜索标签'), 'new');
    await waitFor(() => expect(view.getByRole('button', { name: '重试读取标签' })).toBeTruthy());
    expect(view.getByText('标签连接暂时不可用')).toBeTruthy();
    await act(async () => resolveOld!({ tags: [{ name: '旧结果' }] }));
    expect(view.queryByLabelText('标签 旧结果')).toBeNull();
    searchTags.mockResolvedValue({ tags: [{ name: '新结果' }] });
    await press(view.getByRole('button', { name: '重试读取标签' }));
    await waitFor(() => expect(view.getByRole('checkbox', { name: '标签 新结果' })).toBeTruthy());
    expect(view.getByLabelText('搜索标签').props.value).toBe('new');
  });

  it('reserves missing-category errors for submission but reports revoked selections immediately', async () => {
    const draft = { ...draftFor('linuxdo'), categoryId: '' };
    const view = await render(<Harness initialDraft={draft} />);
    expect(view.getByLabelText('选择版块')).toBeTruthy();
    expect(view.queryByText('请选择可发帖的版块')).toBeNull();
    await view.rerender(<Harness initialDraft={draft} overrides={{ errors: { categoryId: '请选择可发帖的版块' } }} />);
    expect(view.getAllByText('请选择可发帖的版块').length).toBeGreaterThan(0);
    const selected = draftFor('linuxdo');
    await view.unmount();
    const revoked = await render(
      <Harness initialDraft={selected} overrides={{ context: { ...linuxdoContext, categories: [] } }} />
    );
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
    const view = await render(<Harness initialDraft={draft} overrides={{ pickAttachments }} />);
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
    expect(pickAttachments).toHaveBeenCalledWith('yaohuo-file');
    const state = JSON.parse(
      view.getByTestId('draft-state', { includeHiddenElements: true }).props.children
    ) as TopicDraft;
    expect(state.attachments.map((file) => file.description)).toEqual(['本地文件介绍', '']);
  });

  it('keeps routine saving feedback in the header and exposes save failures with retry', async () => {
    const draft = draftFor('nodeseek');
    const flush = jest.fn<Controller['flush']>(async () => draft);
    const view = await render(<Harness initialDraft={draft} overrides={{ flush }} />);
    expect(view.getByText(/已保存/)).toBeTruthy();
    expect(view.queryByText('已保存')).toBeNull();
    await view.rerender(<Harness initialDraft={draft} overrides={{ flush, saveStatus: '保存失败：磁盘不可写' }} />);
    await act(() => mockStructuredProps.onPanelChange?.(true));
    expect(view.queryByLabelText('帖子标题')).toBeNull();
    expect(view.getByLabelText('查看标题与标签')).toBeTruthy();
    expect(view.getByText('保存失败：磁盘不可写')).toBeTruthy();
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

  it('locks title, body and special settings during publication', async () => {
    const initialDraft = draftFor('yaohuo');
    const view = await render(<Harness initialDraft={initialDraft} />);
    await press(view.getByLabelText('帖子设置'));
    await view.rerender(<Harness initialDraft={initialDraft} overrides={{ busy: true }} />);
    expect(view.getByLabelText('悬赏妖晶（选填，至少 1000）').props.editable).toBe(false);
    expect(view.getByRole('radio', { name: '派币' })).toBeDisabled();
    expect(view.getByLabelText('帖子标题', { includeHiddenElements: true }).props.editable).toBe(false);
    expect(mockStructuredProps.readOnly).toBe(true);
    expect(view.getByLabelText('发布', { includeHiddenElements: true })).toBeDisabled();
  });

  it('keeps editing enabled during uploads, restores preview afterward and locks the editor during publication', async () => {
    const draft = draftFor('linuxdo');
    const view = await render(<Harness initialDraft={draft} overrides={{ attachmentPhase: 'uploading' }} />);
    expect(view.getByLabelText('预览')).toBeDisabled();
    await press(view.getByLabelText('预览'));
    expect(mockStructuredProps.readOnly).toBe(false);
    await view.rerender(<Harness initialDraft={draft} />);
    expect(view.getByLabelText('预览')).toBeEnabled();
    expect(mockStructuredProps.readOnly).toBe(false);
    await press(view.getByLabelText('预览'));
    expect(mockStructuredProps.readOnly).toBe(true);
    expect(mockStructuredProps.initialMode).toBe(draft.mode);
    await press(view.getByLabelText('继续编辑'));
    expect(mockStructuredProps.readOnly).toBe(false);
    await view.rerender(<Harness initialDraft={draft} overrides={{ busy: true }} />);
    expect(mockStructuredProps.readOnly).toBe(true);
    expect(view.getByLabelText('预览')).toBeDisabled();
  });

  it.each(['picking', 'reviewing'] as const)(
    'blocks publication and discard during attachment %s',
    async (attachmentPhase) => {
      const view = await render(<Harness initialDraft={draftFor('linuxdo')} overrides={{ attachmentPhase }} />);
      expect(view.getByRole('button', { name: '发布' })).toBeDisabled();
      await openTopicMore(view);
      expect(view.getByLabelText('丢弃草稿')).toBeDisabled();
    }
  );

  it('returns from preview to editing before the file picker can start', async () => {
    const pickAttachments = jest.fn<Controller['pickAttachments']>(async () => {
      expect(mockStructuredProps.readOnly).toBe(false);
    });
    const view = await render(<Harness initialDraft={draftFor('linuxdo')} overrides={{ pickAttachments }} />);
    await press(view.getByLabelText('预览'));
    expect(mockStructuredProps.readOnly).toBe(true);
    await openTopicMore(view);
    await press(view.getByLabelText('附件'));
    expect(mockStructuredProps.readOnly).toBe(false);
    expect(view.getByLabelText('选择附件')).toBeEnabled();
    await press(view.getByLabelText('选择附件'));
    expect(pickAttachments).toHaveBeenCalledWith('attachment');
  });

  it('waits for the attachment window native completion despite an earlier keyboardDidHide event', async () => {
    const platform = jest.replaceProperty(ReactNative.Platform, 'OS', 'android');
    const native = require('react-native') as typeof import('react-native');
    const handle = jest.spyOn(native, 'findNodeHandle').mockReturnValue(73);
    const command = jest
      .spyOn(ReactNative.UIManager, 'dispatchViewManagerCommand')
      .mockImplementation(() => undefined)
      .mockClear();
    const frames: FrameRequestCallback[] = [];
    const requestFrame = jest
      .spyOn(globalThis, 'requestAnimationFrame')
      .mockImplementation((callback) => frames.push(callback));
    const drawFrame = () => frames.splice(0).forEach((callback) => callback(performance.now()));
    const pickAttachments = jest.fn<Controller['pickAttachments']>(async () => undefined);
    try {
      const view = await render(<Harness initialDraft={draftFor('linuxdo')} overrides={{ pickAttachments }} />);
      const begin = async (label: string) => {
        let done!: Promise<void>;
        await act(async () => {
          done = fireEvent.press(view.getByLabelText(label));
        });
        return { done };
      };
      const more = await begin('附件与草稿');
      expect(command).toHaveBeenLastCalledWith(73, 'hideKeyboard', [1]);
      const complete = async (testID: string, requestId: number, pressDone: Promise<void>) => {
        await fireEvent(view.getByTestId(testID), 'keyboardHidden', { nativeEvent: { requestId, success: true } });
        await act(async () => {
          drawFrame();
          await pressDone;
        });
      };
      await complete('topic-keyboard-host', 1, more.done);
      const attachments = await begin('附件');
      expect(command).toHaveBeenLastCalledWith(73, 'hideKeyboard', [1]);
      await complete('composer-modal-keyboard-host', 1, attachments.done);
      const selection = await begin('选择附件');
      expect(command).toHaveBeenLastCalledWith(73, 'hideKeyboard', [2]);
      expect(pickAttachments).not.toHaveBeenCalled();
      const modalHost = view.getByTestId('composer-modal-keyboard-host');
      await act(() => ReactNative.DeviceEventEmitter.emit('keyboardDidHide', {}));
      await act(drawFrame);
      expect(view.getByTestId('composer-modal-keyboard-host')).toBe(modalHost);
      expect(pickAttachments).not.toHaveBeenCalled();
      expect(command).not.toHaveBeenCalledWith(73, 'cancelHide', [2]);
      await complete('composer-modal-keyboard-host', 2, selection.done);
      expect(pickAttachments).toHaveBeenCalledTimes(1);
      expect(pickAttachments).toHaveBeenCalledWith('attachment');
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
    const view = await render(<Harness initialDraft={original} />);
    const frames: FrameRequestCallback[] = [];
    const frame = jest.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((callback) => {
      frames.push(callback);
      return frames.length;
    });
    try {
      let opening!: Promise<void>;
      const firstCommand = jest.mocked(ReactNative.UIManager.dispatchViewManagerCommand).mock.calls.length;
      await act(async () => {
        opening = fireEvent.press(view.getByLabelText('附件与草稿'));
      });
      await act(() => acknowledgeKeyboardHidesSince(firstCommand));
      expect(frames.length).toBeGreaterThan(0);
      await view.rerender(<Harness initialDraft={original} overrides={{ draft: replacement }} />);
      await act(async () => {
        frames.splice(0).forEach((callback) => callback(0));
        await opening;
      });
      expect(view.queryByLabelText('关闭发帖选项')).toBeNull();
      expect(view.queryByRole('alert')).toBeNull();
    } finally {
      frame.mockRestore();
      await view.unmount();
    }
  });

  it('waits for the current tag search and respects both forbidden fields', async () => {
    let resolveSearch: ((result: TopicTagSearchResult) => void) | undefined;
    const searchTags = jest.fn<Controller['searchTags']>(
      () =>
        new Promise((resolve) => {
          resolveSearch = resolve;
        })
    );
    const view = await render(<Harness initialDraft={draftFor('linuxdo')} overrides={{ searchTags }} />);
    await press(view.getByLabelText('选择标签'));
    await fireEvent.changeText(view.getByLabelText('搜索标签'), 'blocked');
    expect(view.queryByLabelText('创建标签“blocked”')).toBeNull();
    await waitFor(() => expect(searchTags).toHaveBeenCalledWith('blocked', expect.any(AbortSignal)));
    await act(async () => resolveSearch!({ tags: [], forbidden: 'blocked', forbiddenMessage: '原站禁止创建此标签' }));
    expect(view.getByText('原站禁止创建此标签')).toBeTruthy();
    expect(view.queryByLabelText('创建标签“blocked”')).toBeNull();
    await fireEvent.changeText(view.getByLabelText('搜索标签'), 'allowed');
    await waitFor(() => expect(searchTags).toHaveBeenCalledWith('allowed', expect.any(AbortSignal)));
    await act(async () => resolveSearch!({ tags: [] }));
    await press(view.getByLabelText('创建标签“allowed”'));
    expect(view.getByLabelText('移除标签 allowed')).toBeTruthy();
  });

  it('opens the failing field panel and retains its file on insertion failure', async () => {
    const initialDraft = draftFor('linuxdo');
    initialDraft.attachments = [
      {
        id: 'a',
        uri: 'file:///draft/a.pdf',
        name: 'a.pdf',
        size: 100,
        mimeType: 'application/pdf',
        kind: 'attachment',
        status: 'uploaded',
        description: '',
        markup: '[a](https://example.com/a)'
      }
    ];
    const removeAttachment = jest.fn<Controller['removeAttachment']>(async () => undefined);
    const insertMarkup = jest.fn<Controller['insertMarkup']>(async () => {
      throw new Error('编辑器尚未就绪');
    });
    const view = await render(
      <Harness
        initialDraft={initialDraft}
        overrides={{ errors: { attachments: '请核对附件' }, insertMarkup, removeAttachment }}
      />
    );
    expect(view.getByText('附件')).toBeTruthy();
    expect(view.getByText('请核对附件')).toBeTruthy();
    await press(view.getByLabelText('插入正文 a.pdf'));
    await waitFor(() => expect(view.getByText('编辑器尚未就绪')).toBeTruthy());
    expect(view.getByText('a.pdf')).toBeTruthy();
    await press(view.getByLabelText('移出草稿 a.pdf'));
    expect(removeAttachment).toHaveBeenCalledWith(initialDraft.attachments[0]);
  });

  it('shows source, account and draft state and leaves unavailable publishing disabled', async () => {
    const switchSource = jest.fn<Controller['switchSource']>(async () => undefined);
    const view = await render(
      <Harness
        initialDraft={draftFor('nodeseek')}
        overrides={{ context: null, draftSites: { yaohuo: true }, switchSource }}
      />
    );
    expect(view.getByText(/nodeseek-writer/)).toBeTruthy();
    expect(view.getByLabelText('发布')).toBeDisabled();
    await press(view.getByLabelText('切换发帖网站'));
    expect(view.getByText('妖火 · 有草稿')).toBeTruthy();
    await press(view.getByLabelText('选择 妖火'));
    expect(switchSource).toHaveBeenCalledWith('yaohuo');
  });

  it('allows switching away from a disabled source while its retained draft remains hidden', async () => {
    const switchSource = jest.fn<Controller['switchSource']>(async () => undefined);
    const view = await render(
      <Harness initialDraft={draftFor('nodeseek')} overrides={{ enabled: false, switchSource }} />
    );
    expect(view.queryByLabelText('帖子标题')).toBeNull();
    await press(view.getByLabelText('切换发帖网站'));
    await press(view.getByLabelText('选择 妖火'));
    expect(switchSource).toHaveBeenCalledWith('yaohuo');
  });

  it('keeps the metadata scrollable and field text scalable at large font sizes', async () => {
    const settings = { ...createEmptyReaderData().settings, fontScale: 1.3, uiFontScale: 1.4 };
    const view = await render(
      <ReaderStyleProvider value={{ settings: resolveReaderStyleSettings(settings), theme: createTheme(settings) }}>
        <Harness />
      </ReaderStyleProvider>
    );
    expect(StyleSheet.flatten(view.getByLabelText('帖子标题').props.style).fontSize).toBe(26);
    expect(view.queryByLabelText('预览')).toBeNull();
    await press(view.getByLabelText('帖子设置'));
    expect(StyleSheet.flatten(view.getByLabelText('悬赏妖晶（选填，至少 1000）').props.style).fontSize).toBe(20);
  });
});
