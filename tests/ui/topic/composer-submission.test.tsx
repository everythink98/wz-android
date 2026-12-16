import '../nativeHostMocks';
import { composerHostMessages } from '../composerHostMessages';
import { AppDialog } from '@/ui/controls/appDialog';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { beforeEach, afterEach, describe, expect, it, jest } from '@jest/globals';
import * as DocumentPicker from 'expo-document-picker';
import { cleanup, within } from '@testing-library/react-native';
import { actAndWait } from '../../helpers/actAndWait';
import { pressLabels, pressTexts, act, fireEvent, render, waitFor } from '../render';
import { QueryTestWrapper } from '../QueryTestWrapper';
import { appQueryClient } from '@/platform/query/serverState';
import { prepareRequestToSend } from '@/platform/network/request';
import { focusManager } from '@tanstack/react-query';
import {
  COMPOSER_DRAFT,
  composerProofState,
  createComposerTransport,
  TopicSubmissionFixture,
  type ComposerTransport
} from '../composerSubmissionFixture';
import type { SessionSite } from '@/domain/session/siteSessionState';
import { MessageSubmissionFixture } from '../composerMessageFixture';
import { uploadYaohuoReplyImage } from '@/sources/yaohuo/imageUpload';
import { replyImageMarkupForSource } from '@/sources/imageUpload';
import { MAX_COMPOSER_MARKDOWN_LENGTH, type ComposerSnapshot } from '@/domain/forum/structuredComposer';
import { nonEmptyRichSnapshot } from './replySnapshot';

jest.mock('react-native-reanimated', () => {
  const actual = jest.requireActual<typeof import('react-native-reanimated')>('react-native-reanimated');
  return {
    ...actual,
    __esModule: true,
    useAnimatedReaction: () => {},
    // Shorten the 220ms sheet transition while keeping real Reanimated animation/cancellation semantics and close-window headroom under parallel load.
    withTiming: (toValue: number, config?: Record<string, unknown>, callback?: (finished?: boolean) => void) =>
      actual.withTiming(toValue, { ...config, duration: 24 }, callback)
  };
});
// This owner tests the production submission wiring, not native sheet geometry.
jest.mock('@/ui/hooks/useKeyboardHandoff', () => {
  const settled = async () => undefined;
  return { useKeyboardHandoff: () => settled };
});
jest.mock('@/platform/network/managedCookies', () => ({
  readManagedCookieHeader: async () => ({ status: 'ok', header: 'sidyaohuo=synthetic' })
}));
jest.mock('expo-document-picker', () => ({ getDocumentAsync: jest.fn() }));
jest.mock('@/features/topic/replyAttachmentFiles', () => ({
  stageReplyAttachmentFile: async (asset: { uri: string; name: string; mimeType: string; size: number }) => asset,
  assertReplyAttachmentFiles: () => {},
  reclaimOrphanedReplyFiles: () => {},
  removeReplyAttachmentFiles: () => {}
}));
jest.mock('react-native-safe-area-context', () => ({
  ...jest.requireActual<typeof import('react-native-safe-area-context')>('react-native-safe-area-context'),
  useSafeAreaInsets: () => ({ top: 24, bottom: 16, left: 0, right: 0 }),
  useSafeAreaFrame: () => ({ x: 0, y: 0, width: 360, height: 800 })
}));

type Rendered = Awaited<ReturnType<typeof render>>;
const editorDocuments = new WeakMap<Rendered, { documentEpoch: number | undefined; snapshot: ComposerSnapshot }>();
const heldSettlements = new WeakSet<Rendered>();
const acknowledgedFocus = new WeakMap<ReturnType<Rendered['getByTestId']>, number>();
async function waitForEditorFocus(view: Rendered) {
  const webView = view.getByTestId('structured-composer-webview', { includeHiddenElements: true });
  const previous = acknowledgedFocus.get(webView) ?? 0;
  const count = await waitFor(() => {
    const commands = composerHostMessages(view).filter(
      (message) => message.type === 'COMMAND' && message.payload.name === 'focus'
    );
    expect(commands.length).toBeGreaterThan(previous);
    return commands.length;
  });
  acknowledgedFocus.set(webView, count);
}
async function bridge(view: Rendered, type: string, payload: unknown, updateDocument = true) {
  const documentEpoch = composerHostMessages(view).findLast((message) => message.type === 'INIT')?.payload
    .documentEpoch;
  if (type === 'SNAPSHOT' && updateDocument) {
    const snapshot = (payload as { snapshot: ComposerSnapshot }).snapshot;
    const previous = editorDocuments.get(view);
    if (!previous || previous.documentEpoch !== documentEpoch || snapshot.revision >= previous.snapshot.revision)
      editorDocuments.set(view, { documentEpoch, snapshot });
  }
  await fireEvent(view.getByTestId('structured-composer-webview', { includeHiddenElements: true }), 'message', {
    nativeEvent: { data: JSON.stringify({ type, payload: { documentEpoch, ...(payload as object) } }) }
  });
}
async function ready(view: Rendered) {
  await fireEvent(view.getByTestId('structured-composer-webview', { includeHiddenElements: true }), 'loadEnd');
  await waitFor(() => expect(composerHostMessages(view).some((message) => message.type === 'INIT')).toBe(true));
  const initial = composerHostMessages(view).findLast((message) => message.type === 'INIT')!.payload;
  const initialize = (payload: typeof initial) => {
    editorDocuments.set(view, {
      documentEpoch: payload.documentEpoch,
      snapshot: {
        revision: 0,
        markdown: payload.markdown,
        mode: payload.mode,
        isEmpty: !payload.markdown.trim(),
        validationIssues: [],
        pendingNodeSeekPolls: payload.pendingNodeSeekPolls || []
      }
    });
  };
  initialize(initial);
  view
    .getByTestId('structured-composer-webview', { includeHiddenElements: true })
    .props.postMessageMock.mockImplementation((raw: string) => {
      const message = JSON.parse(raw);
      if (message.type === 'INIT') initialize(message.payload);
      if (message.type === 'REQUEST_SNAPSHOT' && message.payload.submission) {
        if (heldSettlements.has(view)) return;
        const document = editorDocuments.get(view)!;
        void Promise.resolve().then(() =>
          bridge(view, 'SNAPSHOT', { requestId: message.payload.requestId, snapshot: document.snapshot })
        );
      }
    });
  await bridge(view, 'READY', { revision: 0 });
  await waitForEditorFocus(view);
}
async function submit(
  view: Rendered,
  markdown = COMPOSER_DRAFT,
  label = '发送回复',
  revision = 1,
  validationIssues: { code: string; message: string }[] = []
) {
  await fireEvent.press(view.getByLabelText(label));
  await answerSubmissionSnapshot(view, markdown, revision, validationIssues);
}
async function answerSubmissionSnapshot(
  view: Rendered,
  markdown = COMPOSER_DRAFT,
  revision = 1,
  validationIssues: { code: string; message: string }[] = []
) {
  const request = composerHostMessages(view).findLast((message) => message.type === 'REQUEST_SNAPSHOT');
  expect(request).toBeDefined();
  await bridge(view, 'SNAPSHOT', {
    requestId: request!.payload.requestId,
    snapshot: {
      revision,
      markdown,
      mode: 'rich',
      isEmpty: !markdown.trim(),
      validationIssues,
      pendingNodeSeekPolls: []
    }
  });
}
function editWithoutSnapshot(view: Rendered, markdown: string) {
  const document = editorDocuments.get(view)!;
  editorDocuments.set(view, {
    ...document,
    snapshot: { ...document.snapshot, revision: document.snapshot.revision + 1, markdown, isEmpty: !markdown.trim() }
  });
}
async function showYaohuoReplyToolbar(view: Rendered) {
  await bridge(view, 'TOOLBAR_STATE', {
    state: {
      mode: 'rich',
      builder: null,
      heading: 0,
      bold: false,
      italic: false,
      underline: false,
      strike: false,
      code: false,
      codeBlock: false,
      blockquote: false,
      bulletList: false,
      orderedList: false,
      taskList: false,
      table: false,
      link: false,
      imageBusy: false
    }
  });
}
function sheetOpen(view: Rendered) {
  return view.getByTestId('composer-bottom-sheet', { includeHiddenElements: true }).props.pointerEvents === 'auto';
}

function waitForSheetUnmount(view: Rendered) {
  return waitFor(() => {
    // Formatting the mounted editor on a failed poll can block the close animation for the entire timeout.
    const count = view.queryAllByTestId('composer-bottom-sheet', { includeHiddenElements: true }).length;
    expect(count).toBe(0);
  });
}

describe('composer submission through the production controller and sheet', () => {
  const transports: ComposerTransport[] = [];
  beforeEach(async () => {
    jest.clearAllMocks();
    await AsyncStorage.clear();
  });
  afterEach(async () => {
    await cleanup();
    await act(async () => transports.splice(0).forEach((transport) => transport.dispose()));
    jest.restoreAllMocks();
  });
  it('provides the real Yaohuo upload response through the isolated composer fixture', async () => {
    const transport = createComposerTransport('success', false, 0, true);
    transports.push(transport);
    const realNetwork = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected real network'));
    try {
      const imageUrl = await uploadYaohuoReplyImage({
        file: { uri: 'file:///cache/composer-proof.png', name: 'composer-proof.png', mimeType: 'image/png', size: 128 },
        fetcher: transport.fetcher
      });
      const markup = replyImageMarkupForSource('yaohuo', imageUrl, 'composer-proof.png');
      expect(markup).toBe('[img]https://example.invalid/composer-proof.png[/img]');
      expect(transport.uploads).toBe(1);
      expect(transport.requests).toHaveLength(0);
      expect(transport.confirmations).toBe(0);
      expect(realNetwork).not.toHaveBeenCalled();
    } finally {
      realNetwork.mockRestore();
    }
  });
  it('keeps uploads opt-in and rejects requests outside the exact Yaohuo mock endpoint', async () => {
    const disabled = createComposerTransport();
    const enabled = createComposerTransport('success', false, 0, true);
    transports.push(disabled, enabled);
    await expect(disabled.fetcher('https://aapi.helioho.st/upload.php', { method: 'POST' })).rejects.toThrow(
      'Unmatched mock request'
    );
    for (const [url, method] of [
      ['https://aapi.helioho.st/upload.php', 'GET'],
      ['https://aapi.helioho.st/upload.php/other', 'POST'],
      ['https://aapi.helioho.st/upload.php?other=1', 'POST'],
      ['https://unknown.invalid/api/upload', 'POST']
    ] as const) {
      await expect(enabled.fetcher(url, { method })).rejects.toThrow('Unmatched mock request');
    }
    expect(disabled.uploads + enabled.uploads).toBe(0);
  });
  async function open(
    source: SessionSite = 'nodeseek',
    outcome: Parameters<typeof createComposerTransport>[0] = 'success',
    hold = false,
    entry: 'reply' | 'floor' | 'edit' = 'reply'
  ) {
    const transport = createComposerTransport(outcome, hold);
    transports.push(transport);
    const view = await render(<TopicSubmissionFixture source={source} entry={entry} transport={transport} />, {
      wrapper: QueryTestWrapper
    });
    await pressTexts(view, '填入测试草稿', '打开测试回复');
    await ready(view);
    return { view, transport };
  }
  async function openMessage(
    source: SessionSite = 'nodeseek',
    outcome: Parameters<typeof createComposerTransport>[0] = 'success',
    hold = false
  ) {
    const transport = createComposerTransport(outcome, hold);
    transports.push(transport);
    const view = await render(<MessageSubmissionFixture source={source} transport={transport} />, {
      wrapper: QueryTestWrapper
    });
    const launcher = source === 'nodeseek' ? '发私信' : '回复私信';
    await waitFor(() => expect(view.getByLabelText(launcher)).toBeTruthy());
    await fireEvent.press(view.getByLabelText(launcher));
    if (source === 'yaohuo') await fireEvent.changeText(view.getByLabelText('私信回复内容'), COMPOSER_DRAFT);
    else {
      await ready(view);
      await bridge(view, 'SNAPSHOT', {
        snapshot: nonEmptyRichSnapshot(1, COMPOSER_DRAFT)
      });
    }
    return { view, transport, launcher };
  }
  it.each(['nodeseek', 'linuxdo'] as const)(
    '%s confirms through HTTP, clears the document and reopens empty',
    async (source) => {
      const { view, transport } = await open(source);
      await submit(view);
      await waitFor(() => expect(composerProofState(view)).toEqual({ visible: false, content: '', busy: false }));
      expect(transport.requests).toHaveLength(1);
      expect(transport.confirmations).toBe(1);
      await waitFor(() =>
        expect(composerHostMessages(view).findLast((message) => message.type === 'INIT')!.payload.markdown).toBe('')
      );
      await fireEvent.press(view.getByText('打开测试回复'));
      await ready(view);
      expect(composerProofState(view).content).toBe('');
      expect(composerProofState(view).visible).toBe(true);
    }
  );
  it.each(['nodeseek', 'linuxdo'] as const)(
    '%s keeps a pending submission busy and sends only once on repeated presses',
    async (source) => {
      const { view, transport } = await open(source, 'success', true);
      await submit(view);
      await waitFor(() => expect(composerProofState(view).busy).toBe(true));
      await fireEvent.press(view.getByLabelText('发送回复'));
      expect(transport.requests).toHaveLength(1);
      expect(composerProofState(view).content).toBe(COMPOSER_DRAFT);
      await act(async () => transport.release());
      await waitFor(() => expect(composerProofState(view)).toEqual({ visible: false, content: '', busy: false }));
    }
  );
  const justTyped = COMPOSER_DRAFT + ' 最新输入';
  async function submitAcrossAutosave(
    source: SessionSite,
    entry: 'reply' | 'floor' | 'edit',
    autosave: ComposerSnapshot
  ) {
    const { view, transport } = await open(source, 'success', false, entry);
    const fetcher = transport.fetcher;
    const resume = Promise.withResolvers<void>();
    // Pause the topic/form check, or the final dispatch for sites that write directly.
    const firstRequest = jest.spyOn(transport, 'fetcher').mockImplementationOnce(async (url, init) => {
      await resume.promise;
      return fetcher(url, prepareRequestToSend(init));
    });
    await view.rerender(<TopicSubmissionFixture source={source} entry={entry} transport={transport} />);
    try {
      await submit(view, justTyped, entry === 'edit' ? '保存编辑' : '发送回复');
      await waitFor(() => expect(firstRequest).toHaveBeenCalled());
      expect(transport.requests).toHaveLength(0);
      await bridge(view, 'SNAPSHOT', { snapshot: autosave });
    } finally {
      await act(async () => resume.resolve());
    }
    await waitFor(() => expect(composerProofState(view).busy).toBe(false));
    return { view, transport };
  }
  it.each(
    (['linuxdo', 'nodeseek', 'yaohuo'] as const).flatMap((source) =>
      (['reply', 'floor', 'edit'] as const)
        .filter((entry) => source !== 'yaohuo' || entry !== 'edit')
        .map((entry) => ({ source, entry }))
    )
  )('sends a $source $entry once when the same draft autosaves during preparation', async ({ source, entry }) => {
    const { view, transport } = await submitAcrossAutosave(source, entry, nonEmptyRichSnapshot(1, justTyped));
    expect(transport.requests).toHaveLength(1);
    expect(transport.confirmations).toBe(1);
    expect(composerProofState(view).visible).toBe(false);
    if (source === 'linuxdo' && entry === 'floor') {
      const body = new URLSearchParams(transport.requests[0]!.body);
      expect(body.get('reply_to_post_number')).toBe('2');
      expect(body.get('raw')).toBe(justTyped);
    }
  });
  it.each(['linuxdo', 'nodeseek', 'yaohuo'] as const)(
    'cancels a %s floor reply if the autosave contains new text before dispatch',
    async (source) => {
      const draft = nonEmptyRichSnapshot(2, justTyped + ' 继续输入');
      const { view, transport } = await submitAcrossAutosave(source, 'floor', draft);
      expect(transport.requests).toHaveLength(0);
      expect(composerProofState(view)).toEqual({ visible: true, content: draft.markdown, busy: false });
    }
  );
  it('blocks dispatch if a later autosave reports a validation issue for the same text', async () => {
    const { view, transport } = await submitAcrossAutosave('nodeseek', 'floor', {
      ...nonEmptyRichSnapshot(2, justTyped),
      validationIssues: [{ code: 'markdown-invalid', message: 'Mock invalid document' }]
    });
    expect(transport.requests).toHaveLength(0);
    expect(view.getByText('Mock invalid document')).toBeTruthy();
    expect(composerProofState(view).content).toBe(justTyped);
  });
  it.each(['linuxdo', 'nodeseek'] as const)(
    'closes a confirmed %s floor reply when the editor revision advanced without changing the draft',
    async (source) => {
      const { view, transport } = await open(source, 'success', true, 'floor');
      const refresh = jest.spyOn(transport, 'refresh');
      await submit(view, COMPOSER_DRAFT, '发送回复', 76);
      await waitFor(() => expect(transport.requests).toHaveLength(1));
      editWithoutSnapshot(view, COMPOSER_DRAFT);
      await bridge(view, 'STATE_CHANGED', {
        revision: 77,
        mode: 'rich',
        isEmpty: false,
        canUndo: true,
        canRedo: false
      });
      await act(async () => transport.release());
      await waitFor(() => expect(view.getByTestId('composer-proof-notice').props.children).toBe('回复已提交'));
      expect(composerProofState(view)).toEqual({ visible: false, content: '', busy: false });
      expect(transport.requests).toHaveLength(1);
      expect(transport.confirmations).toBe(1);
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(refresh).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'created',
          ...(source === 'linuxdo' ? { createdTarget: { commentId: 101, floor: 2 } } : {})
        }),
        expect.any(Object)
      );
    }
  );
  it.each(['refresh', 'draft'] as const)(
    'refreshes a confirmed linux.do floor reply while checking the draft and stays busy when %s finishes first',
    async (first) => {
      const { view, transport } = await open('linuxdo', 'success', true, 'floor');
      const windowRead = Promise.withResolvers<boolean>();
      const refresh = jest.spyOn(transport, 'refresh').mockReturnValue(windowRead.promise);
      await view.rerender(<TopicSubmissionFixture source="linuxdo" entry="floor" transport={transport} />);
      heldSettlements.add(view);
      await submit(view);
      await waitFor(() => expect(transport.requests).toHaveLength(1));
      expect(new URLSearchParams(transport.requests[0]!.body).get('reply_to_post_number')).toBe('2');
      expect(refresh).not.toHaveBeenCalled();
      const newerDraft = COMPOSER_DRAFT + '\n继续写的内容';
      editWithoutSnapshot(view, newerDraft);
      await act(async () => transport.release());
      const requestId = await waitFor(() => {
        const request = composerHostMessages(view).findLast((message) => message.type === 'REQUEST_SNAPSHOT');
        expect(request?.payload.submission).toBeDefined();
        return request!.payload.requestId;
      });
      expect(refresh).toHaveBeenCalledTimes(1);

      const finishDraft = () => bridge(view, 'SNAPSHOT', { requestId, snapshot: editorDocuments.get(view)!.snapshot });
      const finishRefresh = () =>
        act(async () => {
          if (first === 'refresh') windowRead.reject(new Error('Window read failed'));
          else windowRead.resolve(true);
        });
      await (first === 'refresh' ? finishRefresh() : finishDraft());
      expect(view.getByLabelText('发送回复').props.accessibilityState).toMatchObject({ busy: true, disabled: true });
      expect(view.getByTestId('composer-proof-notice').props.children).toBe('');
      await fireEvent.press(view.getByLabelText('发送回复'));
      await (first === 'refresh' ? finishDraft() : finishRefresh());
      await waitFor(() =>
        expect(composerProofState(view)).toEqual({ visible: true, content: newerDraft, busy: false })
      );
      expect(view.getByTestId('composer-proof-notice').props.children).toBe(
        first === 'refresh' ? '回复已提交，但暂未能显示；请手动刷新，勿重复发送' : '回复已提交'
      );
      expect(transport.requests).toHaveLength(1);
      expect(refresh).toHaveBeenCalledTimes(1);
    }
  );
  it.each(
    (['nodeseek', 'linuxdo'] as const).flatMap((source) =>
      (['reply', 'floor', 'edit'] as const).map((entry) => ({ source, entry }))
    )
  )(
    'preserves text entered before autosnapshot after a confirmed $source $entry submission',
    async ({ source, entry }) => {
      const { view, transport } = await open(source, 'success', true, entry);
      await submit(view, COMPOSER_DRAFT, entry === 'edit' ? '保存编辑' : '发送回复');
      await waitFor(() => expect(transport.requests).toHaveLength(1));
      const newerDraft = `${COMPOSER_DRAFT}\nNewer text entered while sending.`;
      editWithoutSnapshot(view, newerDraft);
      expect(composerProofState(view).content).toBe(COMPOSER_DRAFT);
      await act(async () => transport.release());
      await waitFor(() => expect(composerProofState(view).busy).toBe(false));
      expect(composerProofState(view)).toEqual({ visible: true, content: newerDraft, busy: false });
      expect(transport.requests).toHaveLength(1);
      expect(transport.confirmations).toBe(1);
    }
  );
  it.each(
    (['nodeseek', 'linuxdo', 'yaohuo'] as const).flatMap((source) =>
      (['network-error', 'rejected', 'unconfirmed'] as const).map((outcome) => ({ source, outcome }))
    )
  )('$source retains the draft after $outcome and permits an explicit retry', async ({ source, outcome }) => {
    const { view, transport } = await open(source, outcome);
    await submit(view);
    await waitFor(() => expect(view.getByTestId('composer-proof-notice').props.children).not.toBe(''));
    expect(composerProofState(view)).toEqual({ visible: true, content: COMPOSER_DRAFT, busy: false });
    expect(transport.requests).toHaveLength(1);
    transport.outcome = 'success';
    await submit(view);
    await waitFor(() => expect(composerProofState(view).visible).toBe(false));
    if (source === 'yaohuo') await waitForSheetUnmount(view);
    expect(transport.requests).toHaveLength(2);
  });
  it('settles a confirmed reply even if the subsequent refresh fails', async () => {
    const { view, transport } = await open('nodeseek', 'refresh-error');
    await submit(view);
    await waitFor(() => expect(composerProofState(view)).toEqual({ visible: false, content: '', busy: false }));
    expect(view.getByTestId('composer-proof-notice').props.children).toContain('勿重复发送');
    expect(transport.requests).toHaveLength(1);
  });
  it.each(
    (['nodeseek', 'linuxdo'] as const).flatMap((source) =>
      (['floor', 'edit'] as const).map((entry) => ({ source, entry }))
    )
  )('settles the $source $entry entry through its real controller', async ({ source, entry }) => {
    const { view, transport } = await open(source, 'success', false, entry);
    await submit(view, COMPOSER_DRAFT, entry === 'edit' ? '保存编辑' : '发送回复');
    await waitFor(() =>
      expect(composerProofState(view)).toEqual({
        visible: false,
        content: entry === 'edit' ? COMPOSER_DRAFT : '',
        busy: false
      })
    );
    expect(transport.requests).toHaveLength(1);
  });
  it('settles the Yaohuo UBB editor after the real HTML parser confirms the response', async () => {
    const { view, transport } = await open('yaohuo');
    expect(view.getByRole('checkbox', { name: '是否通知楼主' }).props.accessibilityState.checked).toBe(false);
    await submit(view);
    await waitFor(() => expect(composerProofState(view)).toEqual({ visible: false, content: '', busy: false }));
    await waitForSheetUnmount(view);
    expect(transport.requests).toHaveLength(1);
  });

  it('shows the selected classic face in the Yaohuo toolbar and submits it separately from the body', async () => {
    const { view, transport } = await open('yaohuo');
    await bridge(view, 'REQUEST_HOST_ACTION', {
      requestId: 'select-classic-face',
      action: 'select-yaohuo-face',
      data: '淡定.gif'
    });
    expect(view.getByRole('button', { name: '经典表情，已选淡定' })).toBeTruthy();
    expect(composerProofState(view).content).toBe(COMPOSER_DRAFT);
    await submit(view);
    await waitFor(() => expect(transport.requests).toHaveLength(1));
    const body = new URLSearchParams(transport.requests[0].body);
    expect(body.get('face')).toBe('淡定.gif');
    expect(body.get('content')).toBe(COMPOSER_DRAFT);
  });

  it('does not show sending while the Yaohuo attachment picker is open', async () => {
    const { view } = await open('yaohuo');
    await showYaohuoReplyToolbar(view);
    const picker = Promise.withResolvers<DocumentPicker.DocumentPickerResult>();
    jest.mocked(DocumentPicker.getDocumentAsync).mockReturnValueOnce(picker.promise);
    try {
      await fireEvent.press(view.getByLabelText('添加附件'));
      await waitFor(() => expect(DocumentPicker.getDocumentAsync).toHaveBeenCalledTimes(1));
      const send = view.getByLabelText('发送回复');
      expect(send).toBeDisabled();
      expect(send.props.accessibilityState.busy).toBe(false);
      expect(view.getByText('发送回复')).toBeTruthy();
    } finally {
      await act(() => picker.resolve({ canceled: true, assets: null }));
    }
  });

  it.each(['snapshot', 'rapid removal', 'remove then submit'] as const)(
    'stages an attachment locally and uses the file reply route only when the user sends (%s)',
    async (scenario) => {
      const { view, transport } = await open('yaohuo');
      const options = () => within(view.getByTestId('structured-composer-reply-options'));
      const checkbox = () => options().getByRole('checkbox', { name: '是否通知楼主' });
      expect(
        within(view.getByTestId('structured-composer-header')).getByRole('header', { name: '回复主题' })
      ).toBeTruthy();
      expect(options().queryByRole('button', { name: '添加附件' })).toBeNull();
      await showYaohuoReplyToolbar(view);
      await fireEvent.press(checkbox());
      jest.mocked(DocumentPicker.getDocumentAsync).mockResolvedValueOnce({
        canceled: false,
        assets: (scenario === 'rapid removal' ? ['本地附件', '附件一', '附件二'] : ['本地附件']).map((name, index) => ({
          uri: `file:///local-draft-${index}.txt`,
          name: name + '.txt',
          size: 12,
          lastModified: 1,
          mimeType: 'text/plain'
        }))
      });
      await fireEvent.press(within(view.getByTestId('composer-toolbar')).getByRole('button', { name: '添加附件' }));
      await waitFor(() => expect(view.getByText('本地附件.txt')).toBeTruthy());
      if (scenario === 'rapid removal') {
        const removeFirst = view.getByLabelText('移除附件 附件一.txt').props.onClick;
        const removeSecond = view.getByLabelText('移除附件 附件二.txt').props.onClick;
        await act(() => {
          const press = { target: 1, currentTarget: 1, nativeEvent: {} };
          removeFirst(press);
          removeSecond(press);
        });
        expect(view.queryByText('附件一.txt')).toBeNull();
        expect(view.queryByText('附件二.txt')).toBeNull();
      }
      expect(checkbox().props.accessibilityState).toMatchObject({ checked: false, disabled: true });
      expect(composerProofState(view).content).toBe(COMPOSER_DRAFT);
      expect(transport.requests).toHaveLength(0);
      if (scenario === 'remove then submit') {
        const remove = view.getByLabelText('移除附件 本地附件.txt').props.onClick;
        const send = view.getByLabelText('发送回复').props.onClick;
        await act(() => {
          const press = { target: 1, currentTarget: 1, nativeEvent: {} };
          remove(press);
          send(press);
        });
        expect(view.queryByText('本地附件.txt')).toBeNull();
      } else await fireEvent.press(view.getByLabelText('发送回复'));
      if (scenario === 'snapshot') {
        expect(view.getByLabelText('移除附件 本地附件.txt').props.accessibilityState.disabled).toBe(true);
      }
      await answerSubmissionSnapshot(view);
      await waitFor(() => expect(composerProofState(view).visible).toBe(false));
      expect(transport.requests).toHaveLength(1);
      expect(transport.requests[0]).toMatchObject({
        path: scenario === 'remove then submit' ? '/bbs/book_re.aspx' : '/bbs/book_re_addfile.aspx',
        method: 'POST'
      });
      if (scenario === 'remove then submit')
        expect(new URLSearchParams(transport.requests[0].body).get('sendmsg')).toBe('1');
    }
  );

  it.each([
    { entry: 'new', checked: true },
    { entry: 'new', checked: false },
    { entry: 'floor', checked: true },
    { entry: 'floor', checked: false }
  ] as const)(
    'sends the Yaohuo topic notification only when selected in a $entry reply ($checked)',
    async ({ entry, checked }) => {
      const floor = entry === 'floor';
      const { view, transport } = await open('yaohuo', 'success', false, floor ? 'floor' : undefined);
      const checkbox = () => view.getByRole('checkbox', { name: '是否通知楼主' });
      expect(checkbox().props.accessibilityState.checked).toBe(false);
      if (checked) await fireEvent.press(checkbox());
      expect(checkbox().props.accessibilityState.checked).toBe(checked);
      expect(composerProofState(view).content).toBe(COMPOSER_DRAFT);
      await fireEvent.press(view.getByLabelText('发送回复'));
      expect(checkbox().props.accessibilityState.disabled).toBe(true);
      await answerSubmissionSnapshot(view);
      await waitFor(() => expect(composerProofState(view).visible).toBe(false));
      expect(transport.requests).toHaveLength(1);
      const body = new URLSearchParams(transport.requests[0].body);
      expect(body.get('sendmsg')).toBe(checked ? '1' : null);
      expect(body.get('sendmsg2')).toBe(floor ? '1' : null);
      expect(body.get('reply')).toBe(floor ? '2' : null);
      expect(body.get('touserid')).toBe(floor ? '123' : null);
    }
  );
  it('submits the notification option toggled in the same frame as Send', async () => {
    const { view, transport } = await open('yaohuo');
    const toggle = view.getByRole('checkbox', { name: '是否通知楼主' }).props.onClick;
    const send = view.getByLabelText('发送回复').props.onClick;
    await act(() => {
      const press = { target: 1, currentTarget: 1, nativeEvent: {} };
      toggle(press);
      send(press);
    });
    expect(view.getByRole('checkbox', { name: '是否通知楼主' }).props.accessibilityState.checked).toBe(true);
    await answerSubmissionSnapshot(view);
    await waitFor(() => expect(transport.requests).toHaveLength(1));
    expect(new URLSearchParams(transport.requests[0].body).get('sendmsg')).toBe('1');
  });

  it('does not restore a submitted draft from a late bridge snapshot', async () => {
    const { view, transport } = await open();
    const documentEpoch = composerHostMessages(view).findLast((message) => message.type === 'INIT')!.payload
      .documentEpoch;
    // Deliver both late snapshots to the same WebView before the closing animation can unmount it.
    jest.useFakeTimers();
    try {
      await submit(view);
      await waitFor(() => expect(composerProofState(view).visible).toBe(false));
      await bridge(view, 'SNAPSHOT', {
        documentEpoch,
        snapshot: nonEmptyRichSnapshot(2, COMPOSER_DRAFT)
      });
      expect(composerProofState(view).content).toBe('');
      await bridge(view, 'READY', { revision: 0 });
      await fireEvent.press(view.getByText('打开测试回复'));
      await bridge(view, 'SNAPSHOT', {
        documentEpoch,
        snapshot: nonEmptyRichSnapshot(3, COMPOSER_DRAFT)
      });
      expect(composerProofState(view).content).toBe('');
      expect(transport.requests).toHaveLength(1);
      await waitForEditorFocus(view);
    } finally {
      jest.useRealTimers();
    }
  });
  it('rejects an expired snapshot without sending and accepts a fresh retry', async () => {
    const { view, transport } = await open();
    await bridge(view, 'STATE_CHANGED', { revision: 2, mode: 'rich', isEmpty: false, canUndo: true, canRedo: false });
    await submit(view);
    expect(view.getByText('编辑器返回了过期正文，请重试')).toBeTruthy();
    expect(transport.requests).toHaveLength(0);
    expect(composerProofState(view).content).toBe(COMPOSER_DRAFT);
    await submit(view, COMPOSER_DRAFT, '发送回复', 3);
    await waitFor(() => expect(composerProofState(view).visible).toBe(false));
    expect(transport.requests).toHaveLength(1);
  });
  it('preserves an unsent document across closing, reopening, presentation and mode changes', async () => {
    const { view, transport } = await open();
    await submit(view, COMPOSER_DRAFT, '收起回复');
    await waitFor(() => expect(composerProofState(view).visible).toBe(false));
    expect(composerProofState(view).content).toBe(COMPOSER_DRAFT);
    await waitForSheetUnmount(view);
    await fireEvent.press(view.getByText('打开测试回复'));
    await ready(view);
    expect(composerProofState(view).content).toBe(COMPOSER_DRAFT);
    expect(transport.requests).toHaveLength(0);
    const postMessage = view.getByTestId('structured-composer-webview', { includeHiddenElements: true }).props
      .postMessageMock;
    await pressLabels(view, '全屏', '源码');
    await bridge(view, 'STATE_CHANGED', { revision: 1, mode: 'source', isEmpty: false, canUndo: true, canRedo: false });
    await fireEvent.press(view.getByLabelText('退出全屏'));
    expect(view.getByTestId('structured-composer-webview', { includeHiddenElements: true }).props.postMessageMock).toBe(
      postMessage
    );
    expect(composerProofState(view).content).toBe(COMPOSER_DRAFT);
  });
  it('hides the root-portal composer while its route is inactive and restores the same draft on return', async () => {
    const { view, transport } = await open();
    const webView = view.getByTestId('structured-composer-webview', { includeHiddenElements: true });
    await view.rerender(<TopicSubmissionFixture transport={transport} active={false} />);
    expect(sheetOpen(view)).toBe(false);
    expect(composerProofState(view)).toMatchObject({ visible: true, content: COMPOSER_DRAFT });
    const request = composerHostMessages(view).findLast((message) => message.type === 'REQUEST_SNAPSHOT');
    await bridge(view, 'SNAPSHOT', {
      requestId: request!.payload.requestId,
      snapshot: nonEmptyRichSnapshot(2, 'draft before navigation')
    });
    await view.rerender(<TopicSubmissionFixture transport={transport} />);
    expect(sheetOpen(view)).toBe(true);
    expect(view.getByTestId('structured-composer-webview', { includeHiddenElements: true })).toBe(webView);
    expect(composerProofState(view).content).toBe('draft before navigation');
    expect(transport.requests).toHaveLength(0);
  });
  it('does not send empty or invalid snapshots', async () => {
    const { view, transport } = await open();
    await submit(view, '');
    expect(transport.requests).toHaveLength(0);
    expect(composerProofState(view).visible).toBe(true);
    await bridge(view, 'READY', { revision: 0 });
    await bridge(view, 'SNAPSHOT', {
      snapshot: nonEmptyRichSnapshot(1, COMPOSER_DRAFT)
    });
    await submit(view, COMPOSER_DRAFT, '发送回复', 2, [{ code: 'markdown-invalid', message: 'Mock invalid document' }]);
    expect(view.getByText('Mock invalid document')).toBeTruthy();
    expect(transport.requests).toHaveLength(0);
  });
  it('ignores a confirmation after the account epoch changes', async () => {
    const { view, transport } = await open('nodeseek', 'success', true);
    await submit(view);
    await waitFor(() => expect(transport.requests).toHaveLength(1));
    await view.rerender(<TopicSubmissionFixture transport={transport} epoch={1} />);
    await act(async () => transport.release());
    await waitFor(() => expect(composerProofState(view).busy).toBe(false));
    expect(composerProofState(view)).toEqual({ visible: true, content: COMPOSER_DRAFT, busy: false });
  });
  it.each(['reply', 'edit'] as const)('does not settle a newer session after an old %s confirmation', async (entry) => {
    const { view, transport } = await open('nodeseek', 'success', true, entry);
    await submit(view, COMPOSER_DRAFT, entry === 'edit' ? '保存编辑' : '发送回复');
    await waitFor(() => expect(transport.requests).toHaveLength(1));
    await submit(view, COMPOSER_DRAFT, entry === 'edit' ? '取消编辑' : '收起回复', 2);
    await waitFor(() => expect(composerProofState(view).visible).toBe(false));
    await fireEvent.press(view.getByText('打开空白回复'));
    await ready(view);
    await bridge(view, 'SNAPSHOT', {
      snapshot: nonEmptyRichSnapshot(3, 'new draft')
    });
    await act(async () => transport.release());
    await waitFor(() => expect(composerProofState(view).busy).toBe(false));
    expect(composerProofState(view)).toEqual({ visible: true, content: 'new draft', busy: false });
    expect(transport.requests).toHaveLength(1);
  });
  it('settles the original draft after leaving its route without reopening the composer', async () => {
    const { view, transport } = await open('nodeseek', 'success', true);
    await submit(view);
    await waitFor(() => expect(transport.requests).toHaveLength(1));
    await view.rerender(<TopicSubmissionFixture transport={transport} active={false} />);
    await act(async () => transport.release());
    await waitFor(() => expect(composerProofState(view).busy).toBe(false));
    expect(composerProofState(view).content).toBe('');
    expect(composerProofState(view).visible).toBe(false);
  });
  it.each(
    (['nodeseek', 'linuxdo', 'yaohuo'] as const).flatMap((source) =>
      (['success', 'refresh-error'] as const).map((outcome) => ({ source, outcome }))
    )
  )('$source private message settles once after confirmation with $outcome', async ({ source, outcome }) => {
    const { view, transport, launcher } = await openMessage(source, outcome, true);
    if (source === 'yaohuo') {
      await fireEvent.press(view.getByLabelText('发送回复'));
    } else {
      const count = () => composerHostMessages(view).filter((message) => message.type === 'REQUEST_SNAPSHOT').length;
      const before = count();
      await fireEvent.press(view.getByLabelText('发送回复'));
      expect(view.getByLabelText('发送回复').props.accessibilityState.disabled).toBe(true);
      await submit(view);
      expect(count()).toBe(before + 1);
    }
    await waitFor(() => expect(transport.requests).toHaveLength(1));
    if (source !== 'yaohuo') expect(view.getByLabelText('发送回复').props.accessibilityState.disabled).toBe(true);
    await fireEvent.press(view.getByLabelText(source === 'yaohuo' ? '发送中' : '发送回复'));
    expect(transport.requests).toHaveLength(1);
    await act(async () => transport.release());
    await waitFor(() => expect(sheetOpen(view)).toBe(false));
    if (outcome === 'refresh-error')
      await waitFor(() =>
        expect(
          appQueryClient
            .getQueryCache()
            .getAll()
            .some((query) => query.state.error?.message === 'Mock refresh offline')
        ).toBe(true)
      );
    await fireEvent.press(view.getByLabelText(launcher));
    if (source === 'yaohuo') expect(view.getByLabelText('私信回复内容').props.value).toBe('');
    else {
      await ready(view);
      expect(composerHostMessages(view).findLast((message) => message.type === 'INIT')!.payload.markdown).toBe('');
    }
  });
  it.each(['nodeseek', 'linuxdo'] as const)(
    'preserves private-message text entered before autosnapshot after a confirmed %s submission',
    async (source) => {
      const { view, transport } = await openMessage(source, 'success', true);
      await submit(view);
      await waitFor(() => expect(transport.requests).toHaveLength(1));
      const newerDraft = `${COMPOSER_DRAFT}\nNewer private message entered while sending.`;
      editWithoutSnapshot(view, newerDraft);
      await act(async () => transport.release());
      await waitFor(() => expect(transport.confirmations).toBe(1));
      expect(sheetOpen(view)).toBe(true);
      await waitFor(() => expect(view.getByLabelText('发送回复').props.accessibilityState.disabled).toBe(false));
      expect(composerHostMessages(view).filter((message) => message.type === 'INIT')).toHaveLength(1);
      expect(transport.requests).toHaveLength(1);
    }
  );
  it('retains the draft on snapshot timeout and ignores the late timed-out response', async () => {
    const { view, transport } = await open();
    jest.useFakeTimers();
    let request: ReturnType<typeof composerHostMessages>[number] | undefined;
    try {
      await fireEvent.press(view.getByLabelText('发送回复'));
      request = composerHostMessages(view).findLast((message) => message.type === 'REQUEST_SNAPSHOT');
      await actAndWait(() => jest.advanceTimersByTimeAsync(1500));
    } finally {
      jest.useRealTimers();
    }
    expect(view.getByText('无法取得最新正文，草稿已保留')).toBeTruthy();
    await bridge(
      view,
      'SNAPSHOT',
      {
        requestId: request!.payload.requestId,
        snapshot: nonEmptyRichSnapshot(9, 'expired body')
      },
      false
    );
    expect(transport.requests).toHaveLength(0);
    expect(composerProofState(view).content).toBe(COMPOSER_DRAFT);
    await submit(view);
    await waitFor(() => expect(composerProofState(view).visible).toBe(false));
  });
  it.each(
    (['nodeseek', 'linuxdo', 'yaohuo'] as const).flatMap((source) =>
      (['network-error', 'rejected', 'unconfirmed'] as const).map((outcome) => ({ source, outcome }))
    )
  )('$source private message preserves the draft after $outcome until explicit retry', async ({ source, outcome }) => {
    const alert = jest.spyOn(AppDialog, 'show').mockImplementation(() => undefined);
    const { view, transport } = await openMessage(source, outcome);
    if (source === 'yaohuo') {
      await fireEvent.press(view.getByLabelText('发送回复'));
    } else await submit(view);
    const error =
      outcome === 'network-error'
        ? 'Mock network offline'
        : outcome === 'rejected'
          ? 'Mock rejected'
          : 'Mock unconfirmed';
    await waitFor(() => expect(view.getByText(error)).toBeTruthy());
    expect(sheetOpen(view)).toBe(true);
    expect(transport.requests).toHaveLength(1);
    transport.outcome = 'success';
    if (source === 'yaohuo') {
      expect(view.getByLabelText('私信回复内容').props.value).toBe(COMPOSER_DRAFT);
      await fireEvent.press(view.getByLabelText('发送回复'));
    } else await submit(view);
    if (outcome === 'unconfirmed') {
      expect(sheetOpen(view)).toBe(true);
      expect(transport.requests.map((request) => request.body)).toEqual([COMPOSER_DRAFT]);
      expect(transport.confirmations).toBe(0);
      expect(alert).toHaveBeenCalledWith(
        '私信可能已发送',
        expect.any(String),
        expect.any(Array),
        expect.objectContaining({ onDismiss: expect.any(Function) })
      );
      const confirm = alert.mock.calls.at(-1)?.[2]?.find((button) => button.text === '仍要重发');
      expect(confirm).toBeDefined();
      await act(async () => confirm?.onPress?.());
    } else {
      // This fixture's network failure happens before transport dispatch; real dispatched failures have a Route owner.
      expect(alert).not.toHaveBeenCalled();
    }
    await waitFor(() => expect(sheetOpen(view)).toBe(false));
    expect(transport.requests.map((request) => request.body)).toEqual([COMPOSER_DRAFT, COMPOSER_DRAFT]);
    expect(transport.confirmations).toBe(1);
  });
  it.each(['cancel', 'review', 'dismiss', 'focus', 'scope'] as const)(
    'settles a private-message resend confirmation after %s without dispatching stale actions',
    async (exit) => {
      const alert = jest.spyOn(AppDialog, 'show').mockImplementation(() => undefined);
      const wasFocused = focusManager.isFocused();
      const { view, transport } = await openMessage('nodeseek', 'unconfirmed');
      try {
        await submit(view);
        await waitFor(() => expect(view.getByText('Mock unconfirmed')).toBeTruthy());
        await waitFor(() => expect(view.getByLabelText('发送回复').props.accessibilityState.disabled).toBe(false));
        transport.outcome = 'success';
        await submit(view);
        await waitFor(() => expect(alert).toHaveBeenCalledTimes(1));
        expect(view.getByLabelText('发送回复').props.accessibilityState.disabled).toBe(true);
        expect(transport.requests).toHaveLength(1);
        const buttons = alert.mock.calls[0]?.[2];
        const staleResend = buttons?.find((button) => button.text === '仍要重发')?.onPress;
        expect(staleResend).toBeDefined();
        if (exit === 'scope') {
          await view.rerender(<MessageSubmissionFixture transport={transport} conversationId="10" />);
          await waitFor(() => expect(view.getByLabelText('发私信')).toBeTruthy());
          await fireEvent.press(view.getByLabelText('发私信'));
          await ready(view);
          await bridge(view, 'SNAPSHOT', {
            snapshot: nonEmptyRichSnapshot(1, 'new conversation')
          });
        } else {
          await act(async () => {
            if (exit === 'focus') focusManager.setFocused(false);
            else if (exit === 'dismiss') alert.mock.calls[0]?.[3]?.onDismiss?.();
            else buttons?.find((button) => button.text === (exit === 'cancel' ? '取消' : '核对会话'))?.onPress?.();
          });
          if (exit === 'review') {
            await waitFor(() => expect(sheetOpen(view)).toBe(false));
            await fireEvent.press(view.getByLabelText('继续编辑私信草稿'));
          }
        }
        await waitFor(() => expect(view.getByLabelText('发送回复').props.accessibilityState.disabled).toBe(false));
        await act(async () => {
          if (exit === 'focus') focusManager.setFocused(true);
          staleResend?.();
        });
        expect(transport.requests).toHaveLength(1);
        expect(transport.confirmations).toBe(0);
        expect(sheetOpen(view)).toBe(true);
        if (exit !== 'scope') expect(view.getByText(`${COMPOSER_DRAFT.length} 字符`)).toBeTruthy();
      } finally {
        await act(async () => focusManager.setFocused(wasFocused));
        await view.unmount();
      }
    }
  );
  it('isolates a pending private message when its conversation changes', async () => {
    const { view, transport } = await openMessage('nodeseek', 'success', true);
    await submit(view);
    await waitFor(() => expect(transport.requests).toHaveLength(1));
    await view.rerender(<MessageSubmissionFixture transport={transport} conversationId="10" />);
    await waitFor(() => expect(view.getByLabelText('发私信')).toBeTruthy());
    await fireEvent.press(view.getByLabelText('发私信'));
    await ready(view);
    await bridge(view, 'SNAPSHOT', {
      snapshot: nonEmptyRichSnapshot(1, 'new conversation')
    });
    await act(async () => transport.release());
    expect(sheetOpen(view)).toBe(true);
    expect(transport.confirmations).toBe(0);
    expect(view.getByText('16 字符')).toBeTruthy();
  });
  it('blocks reopening a private-message editor while its original submission is pending', async () => {
    const { view, transport } = await openMessage('nodeseek', 'success', true);
    await submit(view);
    await waitFor(() => expect(transport.requests).toHaveLength(1));
    await submit(view, COMPOSER_DRAFT, '取消', 1);
    await waitFor(() => expect(sheetOpen(view)).toBe(false));
    expect(view.getByLabelText('继续编辑私信草稿').props.accessibilityState.disabled).toBe(true);
    await fireEvent.press(view.getByLabelText('继续编辑私信草稿'));
    expect(sheetOpen(view)).toBe(false);
    await act(async () => transport.release());
    await waitFor(() => expect(transport.confirmations).toBe(1));
    await waitFor(() => expect(view.getByLabelText('发私信').props.accessibilityState.disabled).toBe(false));
    await fireEvent.press(view.getByLabelText('发私信'));
    await ready(view);
    expect(sheetOpen(view)).toBe(true);
    expect(composerHostMessages(view).findLast((message) => message.type === 'INIT')!.payload.markdown).toBe('');
  });
  it('does not close or clear a different topic after an old confirmation', async () => {
    const { view, transport } = await open('nodeseek', 'success', true);
    await submit(view);
    await waitFor(() => expect(transport.requests).toHaveLength(1));
    await view.rerender(<TopicSubmissionFixture transport={transport} topicId="43" />);
    await pressTexts(view, '填入测试草稿', '打开测试回复');
    await act(async () => transport.release());
    await waitFor(() => expect(composerProofState(view).busy).toBe(false));
    expect(composerProofState(view).visible).toBe(true);
    expect(composerProofState(view).content).toBe(COMPOSER_DRAFT);
    await ready(view);
  });
  it.each(['nodeseek', 'linuxdo'] as const)('rechecks %s identity before clearing the draft', async (source) => {
    const { view, transport } = await open(source, 'success', true);
    await submit(view);
    heldSettlements.add(view);
    await act(async () => transport.release());
    await waitFor(() =>
      expect(
        composerHostMessages(view).some((message) => message.type === 'REQUEST_SNAPSHOT' && message.payload?.submission)
      ).toBe(true)
    );
    const request = composerHostMessages(view).findLast((message) => message.type === 'REQUEST_SNAPSHOT');
    await view.rerender(<TopicSubmissionFixture source={source} transport={transport} epoch={1} />);
    await bridge(view, 'SNAPSHOT', {
      requestId: request!.payload.requestId,
      snapshot: editorDocuments.get(view)!.snapshot
    });
    await waitFor(() => expect(composerProofState(view).busy).toBe(false));
    expect(composerProofState(view)).toEqual({ visible: true, content: COMPOSER_DRAFT, busy: false });
    expect(view.getByTestId('composer-proof-notice').props.children).toBe('');
    expect(transport.requests).toHaveLength(1);
  });
  it.each(
    (['reply', 'private-message'] as const).flatMap((entry) =>
      (['timeout', 'error'] as const).map((failure) => ({ entry, failure }))
    )
  )('keeps a confirmed $entry successful when document settlement ends with $failure', async ({ entry, failure }) => {
    let view: Rendered;
    let transport: ComposerTransport;
    if (entry === 'reply') {
      ({ view, transport } = await open('nodeseek', 'success', true));
    } else {
      ({ view, transport } = await openMessage('nodeseek', 'success', true));
    }
    await submit(view);
    heldSettlements.add(view);
    if (failure === 'error') {
      editWithoutSnapshot(view, 'a'.repeat(MAX_COMPOSER_MARKDOWN_LENGTH + 1));
    }
    if (failure === 'timeout') jest.useFakeTimers();
    try {
      await act(async () => transport.release());
      if (failure === 'timeout') {
        expect(
          composerHostMessages(view).some(
            (message) => message.type === 'REQUEST_SNAPSHOT' && message.payload?.submission
          )
        ).toBe(true);
        await actAndWait(() => jest.advanceTimersByTimeAsync(1500));
      } else {
        await waitFor(() =>
          expect(
            composerHostMessages(view).some(
              (message) => message.type === 'REQUEST_SNAPSHOT' && message.payload?.submission
            )
          ).toBe(true)
        );
        const request = composerHostMessages(view).findLast((message) => message.type === 'REQUEST_SNAPSHOT');
        await bridge(view, 'ERROR', {
          requestId: request!.payload.requestId,
          revision: 2,
          code: 'too-long',
          message: '正文超过允许长度'
        });
      }
    } finally {
      if (failure === 'timeout') jest.useRealTimers();
    }
    await waitFor(() =>
      expect(view.getByTestId('composer-proof-notice').props.children).toBe(
        entry === 'reply' ? '回复已提交' : '回复已发送'
      )
    );
    expect(sheetOpen(view)).toBe(true);
    if (entry === 'reply')
      expect(composerProofState(view)).toEqual({ visible: true, content: COMPOSER_DRAFT, busy: false });
    await waitFor(() => expect(view.getByLabelText('发送回复').props.accessibilityState.disabled).toBe(false));
    const sent = composerHostMessages(view);
    const settlementRequest = sent.findLastIndex(
      (message) => message.type === 'REQUEST_SNAPSHOT' && message.payload?.submission
    );
    expect(sent.slice(settlementRequest + 1)).toContainEqual({ type: 'SET_READ_ONLY', payload: { readOnly: false } });
    expect(composerHostMessages(view).filter((message) => message.type === 'INIT')).toHaveLength(1);
    expect(editorDocuments.get(view)!.snapshot.markdown).toBe(
      failure === 'error' ? 'a'.repeat(MAX_COMPOSER_MARKDOWN_LENGTH + 1) : COMPOSER_DRAFT
    );
    expect(transport.requests).toHaveLength(1);
    expect(transport.confirmations).toBe(1);
  });
});
