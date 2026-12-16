import { captureDiagnosticEvents } from '../../helpers/diagnosticEvents';
import { composerHostMessages, postedMessages } from '../composerHostMessages';
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { createRef, useState, type ComponentProps } from 'react';
import { createEmptyReaderData } from '@/domain/reader/readerData';
import { StructuredReplyComposer, type StructuredReplyComposerHandle } from '@/ui/composer/StructuredReplyComposer';
import { AppDialogHost } from '@/ui/controls/AppDialogHost';
import type {
  ComposerIntent,
  ComposerPresentation,
  ComposerSnapshot,
  ComposerSubmissionSettlement,
  PendingNodeSeekPoll
} from '@/domain/forum/structuredComposer';
import { composerHostMessageSchema } from '@/ui/composer/structuredComposerBridge';
import { AppState, DeviceEventEmitter, Keyboard, StyleSheet, Text } from 'react-native';
import { focusManager } from '@tanstack/react-query';
import { recordUserInteraction, userPresent } from '@/platform/network/userPresence';
import { UNKNOWN_UPLOAD_MESSAGE } from '@/platform/network/uploadOutcome';
import { ReaderStyleProvider } from '@/ui/theme/ReaderStyleProvider';
import { resolveReaderStyleSettings, createTheme } from '@/ui/theme/tokens';
import { setDiagnosticWriter } from '@/platform/diagnostics/diagnostics';
import { act, fireEvent, render, waitFor } from '../render';
import { actAndWait, actResolveAndWait } from '../../helpers/actAndWait';
import { nonEmptyRichSnapshot } from './replySnapshot';
import { expectCalledOnce, expectNoCalls, expectNoLabels } from '../checks';

type ComposerProps = ComponentProps<typeof StructuredReplyComposer>;
type EditorWebView = Parameters<typeof fireEvent>[0];

function composerProps(overrides: Partial<ComposerProps> = {}): ComposerProps {
  return {
    actionBusy: false,
    content: '',
    intent: { kind: 'reply', site: 'linuxdo', topicId: '42' },
    pendingNodeSeekPolls: [],
    presentation: 'sheet',
    visible: true,
    onSnapshot: jest.fn(),
    ...overrides
  };
}

function sheetReplyProps(overrides: Partial<ComposerProps> = {}): ComposerProps {
  return composerProps({
    closeLabel: '收起回复',
    discourseEmojiUrls: {},
    focusSignal: 0,
    submitLabel: '发送回复',
    title: '回复',
    onOpenChange: jest.fn(),
    onPresentationChange: jest.fn(),
    onSubmit: jest.fn(),
    ...overrides
  });
}

function message(type: string, payload: unknown) {
  return { nativeEvent: { data: JSON.stringify({ type, payload }) } };
}

function sendEditorMessage(webView: EditorWebView, type: string, payload: unknown) {
  return fireEvent(webView, 'message', message(type, payload));
}

function sendReady(webView: EditorWebView, documentEpoch?: number, revision = 0) {
  return sendEditorMessage(webView, 'READY', documentEpoch === undefined ? { revision } : { documentEpoch, revision });
}

function sendHostAction(
  webView: EditorWebView,
  action: string,
  requestId: string,
  extra: Record<string, unknown> = {}
) {
  return sendEditorMessage(webView, 'REQUEST_HOST_ACTION', { requestId, action, ...extra });
}

function sendUploadRequest(
  webView: EditorWebView,
  requestId: string,
  action: 'upload-image' | 'upload-video',
  uploadId: string
) {
  return sendHostAction(webView, action, requestId, { data: { uploadId, documentEpoch: 0 } });
}

function sendUploadResult(
  webView: EditorWebView,
  command: 'begin-image-upload' | 'finish-image-upload',
  uploadId: string,
  documentEpoch = 0,
  accepted = true
) {
  return sendEditorMessage(webView, 'UPLOAD_COMMAND_RESULT', { command, uploadId, documentEpoch, accepted });
}

function sendNonEmptyState(
  webView: EditorWebView,
  { revision, mode, canUndo }: { revision: number; mode: 'rich' | 'source'; canUndo: boolean }
) {
  return sendEditorMessage(webView, 'STATE_CHANGED', { revision, mode, isEmpty: false, canUndo, canRedo: false });
}

function sendToolbarState(webView: EditorWebView, state: Record<string, unknown> = {}, documentEpoch = 0) {
  return sendEditorMessage(webView, 'TOOLBAR_STATE', {
    documentEpoch,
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
      imageBusy: false,
      ...state
    }
  });
}

function editorSnapshot(markdown: string, overrides: Partial<ComposerSnapshot> = {}): ComposerSnapshot {
  return { ...nonEmptyRichSnapshot(1, markdown), ...overrides };
}

function initialDocumentJson(webView: EditorWebView) {
  const serialized = String(webView.props.source?.html ?? '').match(
    /id="composer-initial-document">([\s\S]*?)<\/script>/
  )?.[1];
  return { serialized, parsed: serialized ? JSON.parse(serialized) : null };
}

function hostCommand(name: string, payload: Record<string, unknown> = {}) {
  return { type: 'COMMAND', payload: { name, ...payload } };
}

function latestAppStateChange(previousSubscriptions: number) {
  return jest
    .mocked(AppState.addEventListener)
    .mock.calls.slice(previousSubscriptions)
    .findLast(([event]) => event === 'change')?.[1];
}

function createPickerRoute() {
  let blur: (() => void) | undefined;
  let focused = true;
  return {
    route: {
      isFocused: () => focused,
      addListener: (_event: 'blur', handler: () => void) => {
        blur = handler;
        return () => {
          blur = undefined;
        };
      }
    },
    triggerBlur: (markUnfocused = false) => {
      if (markUnfocused) focused = false;
      return act(() => blur?.());
    }
  };
}

async function mountComposer(
  overrides: Partial<ComposerProps> = {},
  {
    loadEnd = false,
    ready = false,
    readyEpoch = 0,
    withRef = false
  }: { loadEnd?: boolean; ready?: boolean; readyEpoch?: number | undefined; withRef?: boolean } = {}
) {
  const ref = withRef ? createRef<StructuredReplyComposerHandle>() : undefined;
  const props = composerProps(overrides);
  const renderElement = (patch: Partial<ComposerProps> = {}) => (
    <StructuredReplyComposer {...props} {...patch} {...(ref ? { ref } : {})} />
  );
  const view = await render(renderElement());
  const webView = view.getByTestId('structured-composer-webview');
  if (loadEnd) await fireEvent(webView, 'loadEnd');
  if (ready) await sendReady(webView, readyEpoch);
  const messages = () => postedMessages(webView);
  const latestOf = (type: string) => messages().findLast((entry: { type: string }) => entry.type === type);
  const answerLatestSnapshot = async (snapshot: ComposerSnapshot, documentEpoch?: number) => {
    const request = latestOf('REQUEST_SNAPSHOT');
    if (!request) throw new Error('Expected a REQUEST_SNAPSHOT message');
    await sendEditorMessage(webView, 'SNAPSHOT', {
      ...(documentEpoch === undefined ? {} : { documentEpoch }),
      requestId: request.payload.requestId,
      snapshot
    });
  };
  return {
    view,
    webView,
    ref: ref!,
    props,
    rerender: (patch: Partial<ComposerProps> = {}) => view.rerender(renderElement(patch)),
    messages,
    latestOf,
    answerLatestSnapshot
  };
}

async function withFakeTimers(run: () => Promise<void>) {
  jest.useFakeTimers();
  try {
    await run();
  } finally {
    jest.useRealTimers();
  }
}

afterEach(() => setDiagnosticWriter(null));

describe('StructuredReplyComposer', () => {
  it('only shows a merged table warning for the current, writable editor', async () => {
    const picker = createPickerRoute();
    const tree = (state: Partial<ComposerProps> = {}) => (
      <>
        <StructuredReplyComposer {...composerProps({ initialMode: 'rich', pickerRoute: picker.route, ...state })} />
        <AppDialogHost />
      </>
    );
    const dialogs = await render(tree());
    const webView = dialogs.getByTestId('structured-composer-webview');
    await sendReady(webView, 0);
    const warn = (documentEpoch = 0, revision = 1) =>
      sendEditorMessage(webView, 'ERROR', {
        code: 'merged-table-paste',
        message: '请先拆分合并的单元格',
        documentEpoch,
        revision
      });
    await sendNonEmptyState(webView, { revision: 1, mode: 'rich', canUndo: true });
    await warn(1);
    await warn(0, 0);
    expect(dialogs.queryByTestId('app-dialog')).toBeNull();
    await warn();
    expect(dialogs.getByText('无法粘贴表格')).toBeTruthy();
    await fireEvent.press(dialogs.getByText('知道了'));
    for (const state of [{ readOnly: true }, { dismissPanels: true }, { visible: false }]) {
      await dialogs.rerender(tree());
      await warn();
      expect(dialogs.getByText('无法粘贴表格')).toBeTruthy();
      await dialogs.rerender(tree(state));
      expect(dialogs.queryByTestId('app-dialog')).toBeNull();
      await warn();
      expect(dialogs.queryByTestId('app-dialog')).toBeNull();
    }
    await dialogs.rerender(tree());
    await picker.triggerBlur(true);
    await warn();
    expect(dialogs.queryByTestId('app-dialog')).toBeNull();
  });

  it('settles a template read with a bridge-valid error matching the original request', async () => {
    const failure = '读'.repeat(301);
    const { view, webView } = await mountComposer(
      {
        initialMode: 'rich',
        onLoadLinuxDoTemplates: async () => {
          throw new Error(failure);
        }
      },
      { ready: true }
    );
    await sendHostAction(webView, 'load-linuxdo-templates', 'long-error', { documentEpoch: 0 });
    await waitFor(() =>
      expect(composerHostMessages(view)).toContainEqual(
        hostCommand('host-action-result', { requestId: 'long-error', error: failure.slice(0, 300) })
      )
    );
  });
  it('updates the Yaohuo classic face without replacing the editor or the draft', async () => {
    const { view, webView, rerender } = await mountComposer({
      content: '保留的正文',
      initialMode: 'rich',
      intent: { kind: 'reply', site: 'yaohuo', topicId: '42' },
      yaohuoFace: ''
    });
    expect(webView.props.source.html.includes('<div id="root" data-site="yaohuo">')).toBe(true);
    await sendReady(webView, 0);
    await rerender({ yaohuoFace: '淡定.gif' });
    await rerender({ yaohuoFace: '' });
    expect(view.getByTestId('structured-composer-webview')).toBe(webView);
    expect(composerHostMessages(view).filter((entry) => entry.type === 'SET_YAOHUO_FACE')).toEqual([
      { type: 'SET_YAOHUO_FACE', payload: { documentEpoch: 0, face: '淡定.gif' } },
      { type: 'SET_YAOHUO_FACE', payload: { documentEpoch: 0, face: '' } }
    ]);
    expect(postedMessages(webView)).not.toContainEqual(expect.objectContaining({ type: 'INIT' }));
  });

  it('syncs a Yaohuo classic face change made during a retained replacement INIT-to-READY window', async () => {
    const firstReplacement = { onReady: jest.fn() };
    const secondReplacement = { onReady: jest.fn() };
    const { view, webView, rerender } = await mountComposer(
      {
        content: '保留的正文',
        initialMode: 'rich',
        intent: { kind: 'reply', site: 'yaohuo', topicId: '42' },
        replacementDocument: firstReplacement,
        yaohuoFace: ''
      },
      { ready: true }
    );
    expect(composerHostMessages(view).filter((entry) => entry.type === 'SET_YAOHUO_FACE')).toEqual([]);

    await rerender({ replacementDocument: secondReplacement, yaohuoFace: '' });
    const init = composerHostMessages(view).findLast((entry) => entry.type === 'INIT')!;
    expect(init.payload.documentEpoch).toBe(1);

    await rerender({ replacementDocument: secondReplacement, yaohuoFace: '淡定.gif' });
    expect(composerHostMessages(view).filter((entry) => entry.type === 'SET_YAOHUO_FACE')).toEqual([]);

    await sendReady(webView, 1);
    await sendReady(webView, 1);
    expect(firstReplacement.onReady).toHaveBeenCalledTimes(1);
    expect(secondReplacement.onReady).toHaveBeenCalledTimes(1);
    expect(composerHostMessages(view).filter((entry) => entry.type === 'SET_YAOHUO_FACE')).toEqual([
      { type: 'SET_YAOHUO_FACE', payload: { documentEpoch: 1, face: '淡定.gif' } }
    ]);
  });

  it('gives native upload feedback vertical padding when cancellation is unavailable', async () => {
    const { view } = await mountComposer({
      content: '正文',
      initialMode: 'rich',
      intent: { kind: 'create-topic', site: 'yaohuo', draftId: 'draft' },
      uploadProgress: { phase: 'waiting-response', indeterminate: true }
    });
    const label = view.getByText('等待服务器响应…');
    const rowStyle = StyleSheet.flatten(label.parent?.parent?.props.style);
    expect(rowStyle.paddingHorizontal).toBe(12);
    expect(rowStyle.paddingVertical).toBeGreaterThan(0);
  });

  it.each<ComposerIntent>([
    { kind: 'reply', site: 'yaohuo', topicId: '42' },
    { kind: 'create-topic', site: 'yaohuo', draftId: 'draft' },
    { kind: 'edit-topic', site: 'yaohuo', draftId: 'draft', topicId: '42' },
    { kind: 'private-message', site: 'linuxdo', conversationId: '42' }
  ])('uses one cancelable progress control for $kind uploads', async (intent) => {
    const cancel = jest.fn();
    const upload = Promise.withResolvers<void>();
    const { view, webView } = await mountComposer({
      content: '正文',
      initialMode: 'rich',
      intent,
      status: UNKNOWN_UPLOAD_MESSAGE,
      awaitKeyboardSettled: async () => {},
      onUploadImage: () => upload.promise,
      uploadProgress: { phase: 'uploading', fraction: 0.5, indeterminate: false },
      onCancelUpload: cancel
    });
    try {
      expect(view.getByText(UNKNOWN_UPLOAD_MESSAGE).props.numberOfLines).toBeUndefined();
      await sendReady(webView, 0);
      await sendUploadRequest(webView, 'progress', 'upload-image', 'anchor');
      await sendUploadResult(webView, 'begin-image-upload', 'anchor', 0);
      const inline = intent.kind === 'reply';
      expect(
        composerHostMessages(view).filter((m) => m.type === 'COMMAND' && m.payload.name === 'upload-feedback')
      ).toHaveLength(inline ? 1 : 0);
      if (inline) expect(view.queryByRole('button', { name: '取消上传' })).toBeNull();
      else {
        await fireEvent.press(view.getByRole('button', { name: '取消上传' }));
        expect(cancel).toHaveBeenCalledTimes(1);
      }
    } finally {
      await act(() => upload.resolve());
      await view.unmount();
    }
  });

  it('aborts superseded Yaohuo panel reads and cancels the last read when the panel closes', async () => {
    const pending = Promise.withResolvers<[]>();
    const load = jest.fn((_query: string, _signal?: AbortSignal) => pending.promise);
    const { view, webView, rerender } = await mountComposer({
      readOnly: false,
      content: '正文',
      initialMode: 'rich',
      intent: { kind: 'reply', site: 'yaohuo', topicId: '42' },
      onLoadYaohuoEmoji: load,
      onLoadYaohuoMentions: load
    });
    await sendReady(webView, 0);
    for (const [action, data] of [
      ['load-yaohuo-emoji', 'cute'],
      ['load-yaohuo-mentions', 'alice']
    ]) {
      await sendHostAction(webView, action, action, { documentEpoch: 0, data });
    }
    expect(load.mock.calls[0]?.[1]?.aborted).toBe(true);
    expect(load.mock.calls[1]?.[1]?.aborted).toBe(false);
    await sendEditorMessage(webView, 'PANEL_CHANGED', { documentEpoch: 0, open: false });
    expect(load.mock.calls[1]?.[1]?.aborted).toBe(true);
    await act(() => pending.resolve([]));
    const replies = composerHostMessages(view).flatMap((entry) =>
      entry.type === 'COMMAND' && entry.payload.name === 'host-action-result' ? [entry.payload] : []
    );
    expect(replies.map(({ error }) => error)).toEqual(['面板已关闭', '面板已关闭']);
    await rerender({ readOnly: true });
    await sendHostAction(webView, 'load-yaohuo-emoji', 'recent', { documentEpoch: 0, data: 'recent' });
    await waitFor(() =>
      expect(composerHostMessages(view)).toContainEqual(
        hostCommand('host-action-result', { requestId: 'recent', result: expect.any(Array) })
      )
    );
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('exposes the editor prewarm prop in the published WebView native component', () => {
    const component = jest.requireActual<{ __INTERNAL_VIEW_CONFIG: { validAttributes: Record<string, unknown> } }>(
      'react-native-webview/lib/RNCWebViewNativeComponent'
    );
    expect(component.__INTERNAL_VIEW_CONFIG.validAttributes.androidPrewarmOnWindowVisible).toBe(true);
  });

  it.each(['loaded', 'unavailable'] as const)(
    'initializes a replacement site with its own %s mode preference',
    async (outcome) => {
      const preference = Promise.withResolvers<string | null>();
      const read = jest
        .spyOn(AsyncStorage, 'getItem')
        .mockResolvedValueOnce('source')
        .mockImplementationOnce(() => preference.promise);
      const used = jest.fn(async (_id: string) => undefined);
      try {
        const { view, webView, rerender } = await mountComposer(
          { intent: { kind: 'reply', site: 'nodeseek', topicId: 'mode' }, onUseLinuxDoTemplate: used },
          { loadEnd: true }
        );
        const init = () => composerHostMessages(view).filter((entry) => entry.type === 'INIT');
        const first = init().at(-1)!;
        expect(first.payload.mode).toBe('source');
        await sendReady(webView, first.payload.documentEpoch);
        await rerender({ intent: { kind: 'reply', site: 'linuxdo', topicId: 'mode' } });
        expect(init().filter((entry) => entry.payload.site === 'linuxdo')).toHaveLength(0);
        await sendHostAction(webView, 'use-linuxdo-template', 'waiting', {
          documentEpoch: first.payload.documentEpoch,
          data: { id: 'old' }
        });
        expect(used).not.toHaveBeenCalled();
        await act(() => {
          if (outcome === 'loaded') preference.resolve('rich');
          else preference.reject(new Error('preference read unavailable'));
        });
        expect(
          init()
            .filter((entry) => entry.payload.site === 'linuxdo')
            .map((entry) => entry.payload.mode)
        ).toEqual(['rich']);
      } finally {
        read.mockRestore();
      }
    }
  );

  it('keeps the selected mode for this editor session when writing the preference fails', async () => {
    const write = jest.spyOn(AsyncStorage, 'setItem').mockRejectedValueOnce(new Error('preference write unavailable'));
    try {
      const { view, webView } = await mountComposer(
        { initialMode: 'rich', intent: { kind: 'reply', site: 'linuxdo', topicId: 'mode' } },
        { loadEnd: true, ready: true }
      );
      await sendEditorMessage(webView, 'STATE_CHANGED', {
        documentEpoch: 0,
        revision: 1,
        mode: 'source',
        isEmpty: false,
        canUndo: true,
        canRedo: false
      });
      expect(write).toHaveBeenCalledWith('wz:composer:mode:linuxdo', 'source');
      expect(view.getByRole('tab', { name: '源码', selected: true })).toBeTruthy();
    } finally {
      write.mockRestore();
    }
  });

  it('settles both concurrent snapshot requests with their own responses even when the clock and entropy repeat', async () => {
    const { view, webView, ref } = await mountComposer(
      { initialMode: 'rich', intent: { kind: 'reply', site: 'linuxdo', topicId: 'snapshots' } },
      { loadEnd: true, ready: true, withRef: true }
    );
    await withFakeTimers(async () => {
      const clock = jest.spyOn(Date, 'now').mockReturnValue(1000);
      const random = jest.spyOn(Math, 'random').mockReturnValue(0.5);
      try {
        const results = Promise.allSettled([ref.current!.requestSnapshot(), ref.current!.requestSnapshot()]);
        const ids = composerHostMessages(view)
          .filter((entry) => entry.type === 'REQUEST_SNAPSHOT')
          .map((entry) => entry.payload.requestId);
        expect(ids).toHaveLength(2);
        for (const index of [1, 0]) {
          await sendEditorMessage(webView, 'SNAPSHOT', {
            documentEpoch: 0,
            requestId: ids[index],
            snapshot: nonEmptyRichSnapshot(1, '快照')
          });
        }
        await act(() => jest.advanceTimersByTime(2000));
        expect((await results).map((result) => result.status)).toEqual(['fulfilled', 'fulfilled']);
        expect(new Set(ids).size).toBe(2);
      } finally {
        clock.mockRestore();
        random.mockRestore();
      }
    });
  });

  it('runs a queued template action and displays an editor error only in their originating document', async () => {
    const used = jest.fn(async (_id: string) => undefined);
    const { view, webView, rerender } = await mountComposer(
      {
        content: '正文',
        initialMode: 'rich',
        intent: { kind: 'reply', site: 'linuxdo', topicId: '1' },
        onUseLinuxDoTemplate: used
      },
      { loadEnd: true, ready: true }
    );
    await rerender({ intent: { kind: 'reply', site: 'linuxdo', topicId: '2' } });
    const epoch = composerHostMessages(view).findLast((entry) => entry.type === 'INIT')!.payload.documentEpoch;
    expect(epoch).toBeGreaterThan(0);
    await sendReady(webView, epoch);
    const action = { action: 'use-linuxdo-template', data: { id: 'template' }, requestId: 'from-first' };
    const error = { code: 'template-usage-failed', message: '旧文档模板失败', revision: 0 };
    // The first document also accepts the original wire format with no explicit epoch.
    await sendEditorMessage(webView, 'REQUEST_HOST_ACTION', action);
    await sendEditorMessage(webView, 'ERROR', error);
    await sendEditorMessage(webView, 'REQUEST_HOST_ACTION', { ...action, documentEpoch: 0 });
    await sendEditorMessage(webView, 'ERROR', { ...error, documentEpoch: 0 });
    expect(used).not.toHaveBeenCalled();
    expect(view.queryByText(error.message)).toBeNull();
    await sendEditorMessage(webView, 'REQUEST_HOST_ACTION', { ...action, requestId: 'current', documentEpoch: epoch });
    await sendEditorMessage(webView, 'ERROR', { ...error, documentEpoch: epoch });
    expect(used).toHaveBeenCalledTimes(1);
    expect(used).toHaveBeenCalledWith('template');
    expect(view.getByText(error.message)).toBeTruthy();
  });

  it('exports only ordered chunks from the active edit without treating recovery text as a draft snapshot', async () => {
    const editRecoveryRef = createRef<() => Promise<string>>();
    const onSnapshot = jest.fn();
    const { view, webView } = await mountComposer({
      editRecoveryRef,
      content: '原正文',
      initialMode: 'source',
      intent: { kind: 'edit-reply', site: 'nodeseek', topicId: '4', commentId: '2' },
      onSnapshot
    });
    expect(editRecoveryRef.current).toBeNull();
    await fireEvent(webView, 'loadEnd');
    await sendReady(webView, 0);
    const pending = editRecoveryRef.current!();
    const { requestId, documentEpoch } = composerHostMessages(view).findLast(
      (entry) => entry.type === 'REQUEST_EDIT_RECOVERY'
    )!.payload;
    const reply = (id: string, epoch: number, index: number, last: boolean, text: string) =>
      sendEditorMessage(webView, 'EDIT_RECOVERY', { requestId: id, documentEpoch: epoch, index, last, text });
    await reply(requestId, documentEpoch + 1, 0, true, '其他文档');
    await reply('different', documentEpoch, 0, true, '其他请求');
    await reply(requestId, documentEpoch, 0, false, '最新');
    await reply(requestId, documentEpoch, 1, true, '末字');
    await expect(pending).resolves.toBe('最新末字');
    const gap = expect(editRecoveryRef.current!()).rejects.toThrow('未取得最新编辑内容');
    const next = composerHostMessages(view).findLast((entry) => entry.type === 'REQUEST_EDIT_RECOVERY')!.payload;
    await reply(next.requestId, next.documentEpoch, 1, true, '丢失分块');
    await gap;
    expect(onSnapshot).not.toHaveBeenCalled();
  });

  it('passes initial Markdown with literal dollar signs through the document JSON', async () => {
    const markdown = "$$\nE = mc^2\n$$\n$& $' $` <text>";
    const { webView } = await mountComposer({
      content: markdown,
      initialMode: 'source',
      intent: { kind: 'reply', site: 'linuxdo', topicId: 'initial-dollars' }
    });
    expect(initialDocumentJson(webView).parsed).toMatchObject({ payload: { markdown } });
  });

  it('updates and clears the NodeSeek member in the same ready editor document', async () => {
    const { view, webView, rerender, messages } = await mountComposer(
      {
        content: '正文不变',
        initialMode: 'source',
        intent: { kind: 'reply', site: 'nodeseek', topicId: 'member-switch' },
        nodeSeekMemberId: '42'
      },
      { loadEnd: true, ready: true }
    );
    await rerender({ nodeSeekMemberId: '84' });
    await rerender({ nodeSeekMemberId: undefined });

    expect(view.getByTestId('structured-composer-webview')).toBe(webView);
    expect(messages()).not.toContainEqual(expect.objectContaining({ type: 'INIT' }));
    expect(messages()).toEqual(
      expect.arrayContaining([
        { type: 'SET_NODESEEK_MEMBER', payload: { documentEpoch: 0, memberId: '84' } },
        { type: 'SET_NODESEEK_MEMBER', payload: { documentEpoch: 0, memberId: null } }
      ])
    );
  });

  it('keeps ready feedback while a replacement document waits for its own READY', async () => {
    await withFakeTimers(async () => {
      const { view, webView, ref, rerender, answerLatestSnapshot } = await mountComposer(
        {
          content: '原正文',
          initialMode: 'rich',
          intent: { kind: 'reply', site: 'nodeseek', topicId: 'retained-old' }
        },
        { loadEnd: true, ready: true, withRef: true }
      );
      await rerender({ content: '新正文', intent: { kind: 'reply', site: 'nodeseek', topicId: 'retained-new' } });
      const epoch = composerHostMessages(view).findLast((entry) => entry.type === 'INIT')!.payload.documentEpoch;
      expect(epoch).toBeGreaterThan(0);
      expect(view.queryByText('编辑器初始化中')).toBeNull();
      await expect(ref.current!.requestSnapshot()).rejects.toThrow('尚未就绪');
      await sendReady(webView, 0);
      await expect(ref.current!.requestSnapshot()).rejects.toThrow('尚未就绪');
      await act(() => jest.advanceTimersByTime(1501));
      expect(view.getByText('编辑器启动超时，可重载后继续')).toBeTruthy();
      expect(view.queryByText('编辑器初始化中')).toBeNull();
      await sendReady(webView, epoch);
      expect(view.queryByText('编辑器启动超时，可重载后继续')).toBeNull();
      const snapshot = ref.current!.requestSnapshot();
      await answerLatestSnapshot(nonEmptyRichSnapshot(0, '新正文'), epoch);
      await expect(snapshot).resolves.toMatchObject({ markdown: '新正文' });
    });
  });

  it.each(['background', 'inactive', 'hidden'] as const)(
    'preserves pending initialization through %s and keeps a foreground timeout',
    async (interruption) => {
      await withFakeTimers(async () => {
        const recordedEvents = captureDiagnosticEvents();
        const previous = jest.mocked(AppState.addEventListener).mock.calls.length;
        const { view, webView, rerender } = await mountComposer(
          {
            content: '保留本机草稿',
            initialMode: 'rich',
            intent: { kind: 'reply', site: 'linuxdo', topicId: 'pending-init' }
          },
          { loadEnd: true }
        );
        await act(() => jest.advanceTimersByTime(800));
        const onAppState = jest
          .mocked(AppState.addEventListener)
          .mock.calls.slice(previous)
          .find(([event]) => event === 'change')?.[1];
        if (interruption === 'hidden') await rerender({ visible: false });
        else await act(() => onAppState?.(interruption));
        await act(() => jest.advanceTimersByTime(5000));
        expect(view.queryByText('编辑器启动超时，可重载后继续')).toBeNull();
        expect(recordedEvents).not.toContainEqual(
          expect.objectContaining({ operation: 'composer-init', outcome: 'failure' })
        );
        if (interruption === 'hidden') await rerender({ visible: true });
        else await act(() => onAppState?.('active'));
        await act(() => jest.advanceTimersByTime(1000));
        expect(view.queryByText('编辑器启动超时，可重载后继续')).toBeNull();
        expect(view.getByTestId('structured-composer-webview')).toBe(webView);
        await act(() => jest.advanceTimersByTime(501));
        expect(view.getByText('编辑器启动超时，可重载后继续')).toBeTruthy();
        await sendReady(webView, 0);
        expect(view.queryByText('编辑器启动超时，可重载后继续')).toBeNull();
        expect(webView.props.source.html).toContain('保留本机草稿');
        await view.unmount();
      });
    }
  );

  it('rejects a snapshot request immediately when the editor reports an oversized draft', async () => {
    const { view, webView, ref, latestOf } = await mountComposer(
      {
        content: '保留正文',
        initialMode: 'source',
        intent: { kind: 'reply', site: 'linuxdo', topicId: 'snapshot-error' }
      },
      { ready: true, withRef: true }
    );
    let settled = false;
    const requested = ref.current!.requestSnapshot().catch((error: Error) => {
      settled = true;
      return error.message;
    });
    const sent = latestOf('REQUEST_SNAPSHOT');
    await sendEditorMessage(webView, 'ERROR', {
      documentEpoch: 0,
      requestId: 'expired-request',
      revision: 9,
      code: 'too-long',
      message: '迟到错误'
    });
    expect(settled).toBe(false);
    expect(view.queryByText('迟到错误')).toBeNull();
    await sendEditorMessage(webView, 'ERROR', {
      documentEpoch: 0,
      requestId: sent.payload.requestId,
      revision: 1,
      code: 'too-long',
      message: '正文超过允许长度'
    });
    expect(settled).toBe(true);
    expect(await requested).toBe('正文超过允许长度');
  });

  it.each(['success', 'reject', 'close-reopen', 'read-only-resume', 'missing-handoff'] as const)(
    'completes prepare-panel only after its current keyboard handoff: %s',
    async (outcome) => {
      const hidden = Promise.withResolvers<void>();
      const awaitKeyboardSettled = jest.fn(() => hidden.promise);
      const { webView, rerender, messages } = await mountComposer(
        {
          content: '保留正文',
          initialMode: 'rich',
          intent: { kind: 'reply', site: 'linuxdo', topicId: 'panel-handoff' },
          awaitKeyboardSettled: outcome === 'missing-handoff' ? undefined : awaitKeyboardSettled
        },
        { ready: true }
      );
      const results = () =>
        messages().filter(
          (event: { payload?: { name?: string; requestId?: string } }) =>
            event.payload?.name === 'host-action-result' && event.payload.requestId === 'panel-1'
        );
      await sendHostAction(webView, 'prepare-panel', 'panel-1', { documentEpoch: 0 });
      if (outcome !== 'missing-handoff') {
        expect(awaitKeyboardSettled).toHaveBeenCalledTimes(1);
        expect(results()).toHaveLength(0);
        if (outcome === 'close-reopen') {
          await rerender({ visible: false });
          await rerender();
        } else if (outcome === 'read-only-resume') {
          await rerender({ readOnly: true });
          await rerender();
        }
        await act(async () => {
          if (outcome === 'reject') hidden.reject(new Error('keyboard unavailable'));
          else hidden.resolve();
        });
      }
      await waitFor(() => expect(results()).toHaveLength(1));
      if (outcome === 'success') expect(results()[0].payload.error).toBeUndefined();
      else expect(results()[0].payload.error).toEqual(expect.any(String));
    }
  );

  it('rejects missing or conflicting panel versions and accepts a legacy version for the current document', async () => {
    const awaitKeyboardSettled = jest.fn(async () => undefined);
    const { view, webView } = await mountComposer(
      {
        initialMode: 'rich',
        intent: { kind: 'reply', site: 'linuxdo', topicId: 'panel-handoff' },
        awaitKeyboardSettled
      },
      { ready: true }
    );
    const request = async (requestId: string, fields: object) => {
      await sendHostAction(webView, 'prepare-panel', requestId, fields as Record<string, unknown>);
      for (const event of composerHostMessages(view)) {
        if (
          event.type === 'COMMAND' &&
          event.payload.name === 'host-action-result' &&
          event.payload.requestId === requestId
        )
          return event.payload;
      }
    };
    expect((await request('missing', {}))?.error).toEqual(expect.any(String));
    expect((await request('conflict', { documentEpoch: 0, data: { documentEpoch: 1 } }))?.error).toEqual(
      expect.any(String)
    );
    expect(await request('stale', { documentEpoch: 1 })).toBeUndefined();
    expect(awaitKeyboardSettled).not.toHaveBeenCalled();
    expect(await request('legacy', { data: { documentEpoch: 0 } })).toEqual({
      name: 'host-action-result',
      requestId: 'legacy'
    });
    expect(awaitKeyboardSettled).toHaveBeenCalledTimes(1);
  });

  it('discards a submission snapshot when the reply target changes on the same topic', async () => {
    const oldSubmit = jest.fn();
    const newSubmit = jest.fn();
    const { view, rerender, answerLatestSnapshot } = await mountComposer(
      {
        content: '待发送正文',
        initialMode: 'rich',
        intent: { kind: 'reply', site: 'yaohuo', topicId: 'same-topic' },
        onSubmit: oldSubmit
      },
      { ready: true }
    );
    await fireEvent.press(view.getByLabelText('发送回复'));
    await rerender({
      intent: { kind: 'reply', site: 'yaohuo', topicId: 'same-topic', replyTo: { floor: 2 } },
      onSubmit: newSubmit
    });
    await answerLatestSnapshot(nonEmptyRichSnapshot(1, '待发送正文'), 0);
    expectNoCalls({ oldSubmit, newSubmit });
  });

  describe('Yaohuo reply attachment opening', () => {
    const yaohuoAttachmentProps: Partial<ComposerProps> = {
      content: '待发送正文',
      initialMode: 'rich',
      intent: { kind: 'reply', site: 'yaohuo', topicId: 'attachment-topic' }
    };

    async function mountWithToolbar(overrides: Partial<ComposerProps> = {}) {
      const mounted = await mountComposer({ ...yaohuoAttachmentProps, ...overrides }, { ready: true });
      await sendToolbarState(mounted.webView);
      return mounted;
    }

    it.each([true, false])(
      'opens the picker after the keyboard settles only while the editor owns it (%s)',
      async (visible) => {
        const hidden = Promise.withResolvers<void>();
        const onPickAttachment = jest.fn();
        const { view, rerender, messages } = await mountWithToolbar({
          onPickAttachment,
          awaitKeyboardSettled: () => hidden.promise
        });
        try {
          await fireEvent.press(view.getByLabelText('添加附件'));
          expect(messages()).toContainEqual(hostCommand('blur'));
          expect(onPickAttachment).not.toHaveBeenCalled();
          expect(view.getByLabelText('发送回复')).toBeDisabled();
          if (!visible) await rerender({ visible: false });
          await act(() => hidden.resolve());
          expect(onPickAttachment).toHaveBeenCalledTimes(visible ? 1 : 0);
        } finally {
          await act(() => hidden.resolve());
          await view.unmount();
        }
      }
    );

    it.each(['upload-image', 'upload-video'] as const)(
      'completes Send despite queued native toolbar presses and a WebView %s request',
      async (action) => {
        const onPickAttachment = jest.fn();
        const onSubmit = jest.fn();
        const { view, webView, messages, answerLatestSnapshot } = await mountWithToolbar({
          onSubmit,
          onPickAttachment,
          onUploadImage: async () => undefined,
          onUploadVideo: async () => undefined,
          awaitKeyboardSettled: async () => undefined
        });
        const submit = view.getByLabelText('发送回复').props.onClick;
        const attachment = view.getByLabelText('添加附件').props.onClick;
        const image = view.getByLabelText('图片').props.onClick;
        await act(() => {
          const press = { target: 1, currentTarget: 1, nativeEvent: {} };
          submit(press);
          attachment(press);
          image(press);
        });
        await sendUploadRequest(webView, 'queued-media', action, 'queued-upload');
        expect(onPickAttachment).not.toHaveBeenCalled();
        const posted = messages();
        expect(posted).not.toContainEqual(hostCommand('toolbar-action', { documentEpoch: 0, action: 'upload-image' }));
        expect(posted).not.toContainEqual(
          hostCommand('begin-image-upload', { documentEpoch: 0, uploadId: 'queued-upload' })
        );
        expect(posted).toContainEqual(
          hostCommand('host-action-result', { requestId: 'queued-media', error: '正在准备选择，请稍候' })
        );
        const snapshot = editorSnapshot(yaohuoAttachmentProps.content!);
        await answerLatestSnapshot(snapshot, 0);
        expect(onSubmit).toHaveBeenCalledTimes(1);
        expect(onSubmit).toHaveBeenCalledWith(snapshot, expect.any(Function));
      }
    );
  });

  it('keeps editing tools beside the native footer and sends actions without moving editor focus', async () => {
    const { view, webView, rerender } = await mountComposer(
      {
        presentation: 'fullscreen',
        content: '保留正文和选区',
        initialMode: 'rich',
        intent: { kind: 'reply', site: 'nodeseek', topicId: 'native-tools' }
      },
      { ready: true }
    );
    const source = webView.props.source;
    await sendToolbarState(webView, { bold: true });
    expect(view.getByTestId('composer-toolbar')).toBeOnTheScreen();
    const focusCalls = webView.props.requestFocusMock.mock.calls.length;
    await fireEvent.press(view.getByLabelText('粗体'));
    expect(webView.props.postMessageMock).toHaveBeenCalledWith(
      JSON.stringify(hostCommand('toolbar-action', { documentEpoch: 0, action: 'bold' }))
    );
    expect(webView.props.requestFocusMock).toHaveBeenCalledTimes(focusCalls);
    expect(view.getByTestId('structured-composer-webview').props.source).toBe(source);
    await sendToolbarState(webView, { bold: true, imageBusy: true }, 99);
    expect(view.getByLabelText('图片')).not.toBeDisabled();
    await rerender({ actionBusy: true });
    expect(view.getByLabelText('粗体')).toBeDisabled();
    await rerender({ readOnly: true });
    expect(view.queryByTestId('composer-toolbar')).toBeNull();
  });

  it('blocks Send while an image is handing off its keyboard', async () => {
    const hidden = Promise.withResolvers<void>();
    const onSubmit = jest.fn();
    const { view, webView } = await mountComposer({
      content: '待发送正文',
      initialMode: 'rich',
      intent: { kind: 'reply', site: 'linuxdo', topicId: 'handoff' },
      submitLabel: '发送回复',
      onSubmit,
      onUploadImage: async () => undefined,
      awaitKeyboardSettled: () => hidden.promise
    });
    try {
      await fireEvent(webView, 'loadEnd');
      await sendReady(webView, 0);
      const request = message('REQUEST_HOST_ACTION', {
        requestId: 'upload-1',
        action: 'upload-image',
        documentEpoch: 0,
        data: { uploadId: 'upload-anchor' }
      });
      await fireEvent(webView, 'message', request);
      expect(view.getByLabelText('发送回复')).toBeDisabled();
      await fireEvent.press(view.getByLabelText('发送回复'));
      expect(onSubmit).not.toHaveBeenCalled();
      expect(composerHostMessages(view).some((entry) => entry.type === 'REQUEST_SNAPSHOT')).toBe(false);
      await fireEvent(webView, 'message', request);
      expect(view.getByLabelText('发送回复')).toBeDisabled();
    } finally {
      await act(() => hidden.resolve());
      await view.unmount();
    }
  });
  it('accepts a body return only from the current ready, visible and writable editor', async () => {
    const onReturnToEditor = jest.fn();
    const { webView, rerender } = await mountComposer({
      presentation: 'embedded',
      content: '保留正文',
      initialMode: 'rich',
      intent: { kind: 'create-topic', site: 'linuxdo', draftId: 'return-draft' },
      onReturnToEditor
    });
    const returnToBody = async (documentEpoch = 0) => sendEditorMessage(webView, 'RETURN_TO_EDITOR', { documentEpoch });
    await returnToBody();
    await sendReady(webView, 0);
    await returnToBody(99);
    await rerender({ visible: false });
    await returnToBody();
    await rerender({ readOnly: true });
    await returnToBody();
    await rerender({ dismissPanels: true });
    await returnToBody();
    expectNoCalls({ onReturnToEditor, requestFocusMock: webView.props.requestFocusMock });
    await rerender();
    await returnToBody();
    expectCalledOnce({ onReturnToEditor, requestFocusMock: webView.props.requestFocusMock });
  });

  it('consumes each focus request once and waits for a writable editor for a new request', async () => {
    const { view, webView, rerender, messages } = await mountComposer({
      presentation: 'embedded',
      content: '保留正文和光标',
      initialMode: 'rich',
      intent: { kind: 'create-topic', site: 'linuxdo', draftId: 'focus-draft' },
      focusSignal: 1
    });
    const source = webView.props.source;
    const postMessage = webView.props.postMessageMock;
    const requestFocus = webView.props.requestFocusMock;
    expect(requestFocus).not.toHaveBeenCalled();
    await sendReady(webView, 0);
    expect(requestFocus).toHaveBeenCalledTimes(1);

    // Preview and submitting change readOnly without requesting focus again.
    await rerender({ focusSignal: 1, readOnly: true });
    await rerender({ focusSignal: 1 });
    expect(requestFocus).toHaveBeenCalledTimes(1);

    await rerender({ focusSignal: 2, readOnly: true });
    expect(requestFocus).toHaveBeenCalledTimes(1);
    await rerender({ focusSignal: 2 });
    expect(requestFocus).toHaveBeenCalledTimes(2);
    expect(view.getByTestId('structured-composer-webview').props.postMessageMock).toBe(postMessage);
    expect(view.getByTestId('structured-composer-webview').props.source).toBe(source);
    expect(messages().filter((entry: { type: string }) => entry.type === 'INIT')).toHaveLength(0);
    expect(
      messages().filter((entry: { type: string; payload: { name?: string } }) => entry.payload.name === 'focus')
    ).toHaveLength(2);
  });

  it('rejects a retained settlement after a newer submission claims the same document epoch and revision', async () => {
    const current = Promise.withResolvers<void>();
    let previousSettlement: ComposerSubmissionSettlement | undefined;
    const onSubmit = jest
      .fn<(_snapshot: ComposerSnapshot, settle: ComposerSubmissionSettlement) => Promise<void>>()
      .mockImplementation((_snapshot, settle) => {
        if (!previousSettlement) {
          previousSettlement = settle;
          return Promise.resolve();
        }
        return current.promise;
      });
    const { view, webView, messages, answerLatestSnapshot } = await mountComposer({
      content: '正文',
      initialMode: 'rich',
      intent: { kind: 'reply', site: 'nodeseek', topicId: 'same-epoch' },
      onSubmit
    });
    const requests = () => messages().filter((entry: { type: string }) => entry.type === 'REQUEST_SNAPSHOT');
    let retained: Promise<boolean> | undefined;
    try {
      await fireEvent(webView, 'loadEnd');
      await sendReady(webView, 0);
      await fireEvent.press(view.getByLabelText('发送回复'));
      await answerLatestSnapshot(nonEmptyRichSnapshot(1, '正文'), 0);
      await waitFor(() => expect(view.getByLabelText('发送回复').props.accessibilityState.disabled).toBe(false));
      await fireEvent.press(view.getByLabelText('发送回复'));
      await answerLatestSnapshot(nonEmptyRichSnapshot(1, '正文'), 0);
      expect(onSubmit).toHaveBeenCalledTimes(2);
      const settlePrevious = previousSettlement;
      if (!settlePrevious) throw new Error('Submission did not expose its settlement capability');
      const complete = jest.fn(() => true);
      const before = requests().length;
      await act(() => {
        retained = settlePrevious(complete);
      });
      // Drain the old implementation's unexpected protocol request too, so RED cannot leave a timer behind.
      if (requests().length > before) await answerLatestSnapshot(nonEmptyRichSnapshot(1, '正文'), 0);
      expect(await retained).toBe(false);
      expect(complete).not.toHaveBeenCalled();
      expect(requests()).toHaveLength(before);
      expect(view.getByLabelText('发送回复').props.accessibilityState.disabled).toBe(true);
    } finally {
      await actResolveAndWait(current, () => retained);
      await view.unmount();
    }
  });

  it('keeps a replacement document reserved when an older submission rejects', async () => {
    const previous = Promise.withResolvers<void>();
    const current = Promise.withResolvers<void>();
    const onSubmit = jest
      .fn<() => Promise<void>>()
      .mockReturnValueOnce(previous.promise)
      .mockReturnValueOnce(current.promise);
    const { view, webView, rerender, messages, latestOf, answerLatestSnapshot } = await mountComposer({
      content: '原正文',
      initialMode: 'rich',
      intent: { kind: 'reply', site: 'nodeseek', topicId: 'old' },
      onSubmit
    });
    try {
      await fireEvent(webView, 'loadEnd');
      await sendReady(webView, 0);
      await fireEvent.press(view.getByLabelText('发送回复'));
      await answerLatestSnapshot(nonEmptyRichSnapshot(1, '原正文'), 0);
      expect(onSubmit).toHaveBeenCalledTimes(1);

      await rerender({ content: '新正文', intent: { kind: 'reply', site: 'nodeseek', topicId: 'new' } });
      const documentEpoch = latestOf('INIT').payload.documentEpoch;
      await sendReady(webView, documentEpoch);
      await fireEvent.press(view.getByLabelText('发送回复'));
      await act(async () => previous.reject(new Error('旧提交失败')));
      expect(view.queryByText('旧提交失败')).toBeNull();
      expect(view.getByLabelText('发送回复').props.accessibilityState.disabled).toBe(true);
      await fireEvent.press(view.getByLabelText('发送回复'));
      expect(messages().filter((entry: { type: string }) => entry.type === 'REQUEST_SNAPSHOT')).toHaveLength(2);
      await answerLatestSnapshot(nonEmptyRichSnapshot(1, '新正文'), documentEpoch);
      expect(onSubmit).toHaveBeenCalledTimes(2);
      await act(async () => current.resolve());
      expect(view.getByLabelText('发送回复').props.accessibilityState.disabled).toBe(false);
    } finally {
      await act(async () => {
        previous.resolve();
        current.resolve();
      });
    }
  });

  it.each(['sheet', 'fullscreen'] as const)(
    'restores a %s form on close but keeps a native Back collapse after its delayed close message',
    async (initialPresentation) => {
      const onPresentationChange = jest.fn();
      const { view, webView, rerender, messages } = await mountComposer({
        content: '保留正文',
        initialMode: 'rich',
        intent: { kind: 'reply', site: 'nodeseek', topicId: '123' },
        presentation: initialPresentation,
        onPresentationChange
      });
      const source = webView.props.source;
      const postMessage = webView.props.postMessageMock;
      await sendEditorMessage(webView, 'PANEL_CHANGED', { documentEpoch: 0, open: true, layout: 'form' });
      expect(onPresentationChange).toHaveBeenLastCalledWith('fullscreen');
      expect(view.queryByTestId('structured-composer-header')).toBeNull();
      expect(view.queryByTestId('structured-composer-footer')).toBeNull();
      await rerender({ presentation: 'fullscreen' });
      await sendEditorMessage(webView, 'PANEL_CHANGED', { documentEpoch: 0, open: false });
      expect(onPresentationChange).toHaveBeenLastCalledWith(initialPresentation);
      await rerender({ presentation: initialPresentation });
      await sendEditorMessage(webView, 'PANEL_CHANGED', { documentEpoch: 0, open: true, layout: 'form' });
      await rerender({ presentation: 'fullscreen' });
      // The native sheet handles Android Back by leaving fullscreen first.
      await rerender({ presentation: 'sheet' });
      expect(webView.props.postMessageMock).toHaveBeenLastCalledWith(JSON.stringify(hostCommand('blur')));
      await sendEditorMessage(webView, 'PANEL_CHANGED', { documentEpoch: 0, open: false });
      expect(onPresentationChange).toHaveBeenLastCalledWith('sheet');
      expect(view.getByTestId('structured-composer-header')).toBeTruthy();
      expect(view.getByTestId('structured-composer-footer')).toBeTruthy();
      expect(view.getByTestId('structured-composer-webview').props.postMessageMock).toBe(postMessage);
      expect(view.getByTestId('structured-composer-webview').props.source).toBe(source);
      expect(messages().map((entry: { type: string }) => entry.type)).not.toContain('INIT');
    }
  );
  it.each(['sheet', 'fullscreen'] as const)(
    'gives expressions the %s composer space and restores controls without reloading the draft',
    async (presentation) => {
      const onPresentationChange = jest.fn();
      const { view, webView } = await mountComposer({
        content: '保留正文',
        initialMode: 'rich',
        intent: { kind: 'reply', site: 'nodeseek', topicId: 'expressions' },
        presentation,
        onPresentationChange
      });
      const source = webView.props.source;
      await sendEditorMessage(webView, 'PANEL_CHANGED', { documentEpoch: 0, open: true, layout: 'expression' });
      expect(view.getByTestId('structured-composer-header')).toBeTruthy();
      expect(view.queryByTestId('structured-composer-footer')).toBeNull();
      expect(view.queryByLabelText('表情')).toBeNull();
      expect(onPresentationChange).not.toHaveBeenCalled();
      await sendEditorMessage(webView, 'PANEL_CHANGED', { documentEpoch: 0, open: false });
      expect(view.getByTestId('structured-composer-footer')).toBeTruthy();
      expect(view.getByLabelText('表情')).toBeTruthy();
      expect(webView.props.source).toBe(source);
      expect(onPresentationChange).not.toHaveBeenCalled();
    }
  );
  it('restores the initial draft before loadEnd and keeps the HTML stable while editing', async () => {
    const content = '已恢复的草稿 </script><script>window.unexpected=true</script>';
    const { webView, rerender, messages } = await mountComposer({
      presentation: 'embedded',
      content,
      initialMode: 'rich',
      intent: { kind: 'create-topic', site: 'linuxdo', draftId: 'entry-draft' }
    });
    const inits = () => messages().filter((entry: { type: string }) => entry.type === 'INIT');
    const source = webView.props.source;
    const { serialized, parsed } = initialDocumentJson(webView);
    expect(parsed).toEqual(
      expect.objectContaining({ payload: expect.objectContaining({ documentEpoch: 0, markdown: content }) })
    );
    expect(serialized).not.toContain('<');
    await sendReady(webView, 0);
    await fireEvent(webView, 'loadEnd');
    expect(inits()).toHaveLength(0);
    await rerender({ content: '后续修改' });
    expect(webView.props.source).toBe(source);
    expect(inits()).toEqual([
      expect.objectContaining({ payload: expect.objectContaining({ documentEpoch: 1, markdown: '后续修改' }) })
    ]);
  });

  it('reloads the current draft without replaying the document captured when the page opened', async () => {
    const {
      view,
      webView: first,
      ref,
      rerender
    } = await mountComposer(
      {
        presentation: 'embedded',
        content: '打开时的正文',
        initialMode: 'rich',
        intent: { kind: 'create-topic', site: 'linuxdo', draftId: 'reload-draft' }
      },
      { ready: true, withRef: true }
    );
    await rerender({ content: '最新的正文' });
    await sendReady(first, 1);
    await fireEvent(first, 'renderProcessGone');
    await fireEvent.press(view.getByText('重载编辑器'));
    const reloaded = view.getByTestId('structured-composer-webview');
    expect(reloaded.props.source.html).not.toContain('id="composer-initial-document"');
    await sendReady(reloaded, 0);
    await expect(ref.current!.requestSnapshot()).rejects.toThrow('尚未就绪');
    await fireEvent(reloaded, 'loadEnd');
    const init = postedMessages(reloaded).find((event: { type: string }) => event.type === 'INIT');
    expect(init.payload.markdown).toBe('最新的正文');
    expect(init.payload.documentEpoch).toBeGreaterThan(1);
  });

  it('acknowledges native upload placeholders without focusing and rejects a replaced document', async () => {
    const { webView, ref, props, rerender, messages, answerLatestSnapshot } = await mountComposer(
      {
        presentation: 'embedded',
        content: 'IME末字',
        initialMode: 'rich',
        intent: { kind: 'create-topic', site: 'linuxdo', draftId: 'upload-draft' }
      },
      { loadEnd: true, ready: true, withRef: true }
    );
    const acknowledge = async (markdown = props.content) => {
      const command = messages().at(-1).payload;
      await sendUploadResult(webView, command.name, command.uploadId, command.documentEpoch);
      await answerLatestSnapshot(nonEmptyRichSnapshot(1, markdown), 0);
    };
    let pending!: Promise<string>;
    let settled = false;
    await act(() => {
      pending = ref.current!.beginImageUpload().then((id) => {
        settled = true;
        return id;
      });
    });
    expect(settled).toBe(false);
    expect(messages().at(-1).payload).toEqual(
      expect.objectContaining({ name: 'begin-image-upload', documentEpoch: 0 })
    );
    await acknowledge();
    const id = await pending;
    expect(props.onSnapshot).toHaveBeenLastCalledWith(expect.objectContaining({ markdown: 'IME末字' }));
    const { finish } = await act(() => ({
      finish: ref.current!.finishImageUpload(id, '![图片](https://example.com/a.png)')
    }));
    expect(messages().at(-1).payload).toEqual({
      name: 'finish-image-upload',
      documentEpoch: 0,
      uploadId: id,
      markdown: '![图片](https://example.com/a.png)'
    });
    await acknowledge('IME末字\n![图片](https://example.com/a.png)');
    await finish;
    expect(messages().some((entry: { payload: { name?: string } }) => entry.payload?.name === 'focus')).toBe(false);
    await act(() => {
      pending = ref.current!.beginImageUpload();
    });
    const rejected = expect(pending).rejects.toThrow('编辑器未接受上传位置');
    const refusedCommand = messages().at(-1).payload;
    await sendUploadResult(webView, 'begin-image-upload', refusedCommand.uploadId, 0, false);
    await rejected;
    expect(messages().at(-1).payload).toEqual({
      name: 'finish-image-upload',
      uploadId: refusedCommand.uploadId,
      documentEpoch: 0
    });
    await act(() => {
      pending = ref.current!.beginImageUpload();
    });
    await acknowledge();
    const stale = await pending;
    await rerender({ content: '另一个草稿' });
    await expect(ref.current!.finishImageUpload(stale, '不能插入')).rejects.toThrow('编辑文档已变化');
  });

  it.each(['yaohuo', 'nodeseek', 'linuxdo'] as const)(
    'routes %s progress and cancellation only through the reply upload anchor',
    async (site) => {
      const upload = Promise.withResolvers<undefined>();
      const onUploadImage = jest.fn(() => upload.promise);
      const onCancelUpload = jest.fn();
      const progress = { phase: 'uploading' as const, fraction: 0.25, indeterminate: false };
      const { view, webView, rerender, messages } = await mountComposer(
        {
          content: '保留正文',
          initialMode: 'rich',
          intent: { kind: 'reply', site, topicId: 'upload-progress' },
          onUploadImage,
          onCancelUpload,
          awaitKeyboardSettled: async () => {}
        },
        { loadEnd: true, ready: true }
      );
      await sendUploadRequest(webView, 'file-chooser', 'upload-image', 'live-anchor');
      await sendUploadResult(webView, 'begin-image-upload', 'live-anchor', 0);
      await waitFor(() => expect(onUploadImage).toHaveBeenCalledTimes(1));
      await rerender({ actionBusy: true, uploadProgress: progress });
      const feedback = messages().findLast(
        (entry: { payload?: { name?: string } }) => entry.payload?.name === 'upload-feedback'
      );
      expect(feedback?.payload).toMatchObject({ fraction: 0.25, uploadId: 'live-anchor' });
      expectNoLabels(view, '上传进度', '取消上传');
      expect(view.getByLabelText('发送回复').props.accessibilityState.busy).toBe(false);
      await sendHostAction(webView, 'cancel-upload', 'stale-cancel', { data: { uploadId: 'old-anchor' } });
      expect(onCancelUpload).not.toHaveBeenCalled();
      await sendHostAction(webView, 'cancel-upload', 'cancel', { data: { uploadId: 'live-anchor' } });
      expect(onCancelUpload).toHaveBeenCalledTimes(1);
      await rerender({ actionBusy: false, uploadProgress: undefined });
      await act(() => upload.resolve(undefined));
    }
  );
  it.each(['timeout', 'rejected'] as const)(
    'releases an upload after its finish acknowledgement is %s',
    async (failure) => {
      const { view, webView, ref, messages, answerLatestSnapshot } = await mountComposer(
        {
          presentation: 'embedded',
          content: '正文',
          initialMode: 'rich',
          intent: { kind: 'create-topic', site: 'linuxdo', draftId: 'upload-recovery' }
        },
        { ready: true, withRef: true }
      );
      const acknowledge = (
        command: { uploadId: string; name: 'begin-image-upload' | 'finish-image-upload' },
        ok = true
      ) => sendUploadResult(webView, command.name, command.uploadId, 0, ok);
      const begin = async (beforeAcknowledge?: () => Promise<void>) => {
        const { pending } = await act(() => ({ pending: ref.current!.beginImageUpload() }));
        await beforeAcknowledge?.();
        await acknowledge(messages().at(-1).payload);
        await answerLatestSnapshot(nonEmptyRichSnapshot(1, '正文'), 0);
        return pending;
      };
      const id = await begin();
      if (failure === 'timeout') jest.useFakeTimers();
      let command!: { uploadId: string; name: 'begin-image-upload' | 'finish-image-upload' };
      try {
        const { finishing } = await act(() => ({
          finishing: ref.current!.finishImageUpload(id, '![图片](https://example.com/a.png)')
        }));
        command = messages().at(-1).payload;
        const failed = expect(finishing).rejects.toThrow(failure === 'timeout' ? '未确认' : '未接受');
        if (failure === 'rejected') await acknowledge(command, false);
        else {
          await actAndWait(() => jest.advanceTimersByTimeAsync(1500));
        }
        await actAndWait(() => failed);
      } finally {
        if (failure === 'timeout') jest.useRealTimers();
      }
      // The first finish may already have inserted the image; cleanup must never resend the markup.
      await actAndWait(() => ref.current!.finishImageUpload(id).catch(() => undefined));
      const next = await begin(async () => {
        const before = messages().filter((entry: { type: string }) => entry.type === 'REQUEST_SNAPSHOT').length;
        await acknowledge(command);
        expect(messages().filter((entry: { type: string }) => entry.type === 'REQUEST_SNAPSHOT')).toHaveLength(before);
      });
      expect(next).not.toBe(id);
      await expect(ref.current!.beginImageUpload()).rejects.toThrow('请等待当前上传完成');
      expect(
        messages().filter(
          (entry: { payload?: { markdown?: string } }) =>
            entry.payload?.markdown === '![图片](https://example.com/a.png)'
        )
      ).toHaveLength(1);
      await view.unmount();
    }
  );

  it('restores only the acknowledged Markdown while taking fresh snapshot metadata', async () => {
    const { webView, ref, messages } = await mountComposer(
      { content: '原文' },
      { loadEnd: true, ready: true, withRef: true }
    );
    const last = () =>
      messages()
        .filter((event: { type: string }) => event.type === 'REQUEST_SNAPSHOT')
        .at(-1)!.payload;
    const first = ref.current!.requestSnapshot();
    const original = nonEmptyRichSnapshot(1, '新正文');
    const base = last().requestId;
    await sendEditorMessage(webView, 'SNAPSHOT', { documentEpoch: 0, requestId: base, snapshot: original });
    await expect(first).resolves.toEqual(original);
    const second = ref.current!.requestSnapshot();
    expect(last().markdownFrom).toBe(base);
    const { markdown, ...metadata } = original;
    await sendEditorMessage(webView, 'SNAPSHOT_METADATA', {
      documentEpoch: 0,
      requestId: last().requestId,
      markdownFrom: 'unrelated-request',
      snapshot: { ...metadata, revision: 3 }
    });
    await sendEditorMessage(webView, 'SNAPSHOT_METADATA', {
      documentEpoch: 0,
      requestId: last().requestId,
      markdownFrom: base,
      snapshot: { ...metadata, revision: 2, mode: 'source' }
    });
    await expect(second).resolves.toEqual({ ...original, markdown, revision: 2, mode: 'source' });
  });

  it.each(['create-topic', 'reply'] as const)(
    'keeps %s snapshot ownership explicit across native picker backgrounding',
    async (kind) => {
      const previousSubscriptions = jest.mocked(AppState.addEventListener).mock.calls.length;
      const { webView, ref, messages } = await mountComposer(
        {
          presentation: 'embedded',
          content: '正文',
          intent:
            kind === 'create-topic'
              ? { kind, site: 'nodeseek', draftId: 'picker-draft' }
              : { kind, site: 'nodeseek', topicId: '42' }
        },
        { loadEnd: true, ready: true, withRef: true }
      );
      const onAppState = latestAppStateChange(previousSubscriptions);
      expect(onAppState).toBeDefined();
      const requests = () => messages().filter((event: { type: string }) => event.type === 'REQUEST_SNAPSHOT');
      await act(() => onAppState?.('background'));
      expect(requests()).toHaveLength(kind === 'create-topic' ? 0 : 1);
      await act(() => onAppState?.('active'));
      const { pending } = await act(() => ({ pending: ref.current!.requestSnapshot() }));
      const snapshot = nonEmptyRichSnapshot(1, '最新正文');
      for (const request of requests()) {
        await sendEditorMessage(webView, 'SNAPSHOT', {
          documentEpoch: 0,
          requestId: request.payload.requestId,
          snapshot
        });
      }
      await expect(pending).resolves.toEqual(snapshot);
    }
  );

  it('replaces consecutive category templates in a topic draft without appending either template', async () => {
    const { webView, rerender, messages } = await mountComposer(
      {
        presentation: 'embedded',
        content: '模板甲',
        initialMode: 'source',
        intent: { kind: 'create-topic', site: 'linuxdo', draftId: 'draft-templates' }
      },
      { loadEnd: true, ready: true }
    );
    await rerender({ content: '模板乙' });
    await sendReady(webView, 1);
    await rerender({ content: '模板乙新增要求' });
    expect(
      messages()
        .filter((event: { type: string }) => event.type === 'INIT')
        .map((event: { payload: { markdown: string } }) => event.payload.markdown)
    ).toEqual(['模板乙', '模板乙新增要求']);
    expect(
      messages().some(
        (event: { type: string; payload: { name?: string } }) =>
          event.type === 'COMMAND' && event.payload.name === 'insert-markdown'
      )
    ).toBe(false);
  });
  it('restores an embedded topic draft and inserts attachments through the current selection', async () => {
    const onTogglePreview = jest.fn();
    const onPanelChange = jest.fn();
    const { view, webView, ref, rerender, messages, answerLatestSnapshot } = await mountComposer(
      {
        presentation: 'embedded',
        content: '正文',
        initialMode: 'source',
        intent: { kind: 'create-topic', site: 'linuxdo', draftId: 'draft-1' },
        footerActions: <Text>页面媒体操作</Text>,
        onTogglePreview,
        onPanelChange
      },
      { withRef: true }
    );
    expectNoLabels(view, '发送回复', '收起回复', '全屏');
    expect(view.queryByTestId('structured-composer-header')).toBeNull();
    expect(view.queryByTestId('structured-composer-footer')).toBeNull();
    expect(view.queryByLabelText('源码')).toBeNull();
    await fireEvent(webView, 'loadEnd');
    expect(initialDocumentJson(webView).parsed).toEqual(
      expect.objectContaining({
        type: 'INIT',
        payload: expect.objectContaining({ intentKind: 'create-topic', mode: 'source' })
      })
    );
    await sendReady(webView, 0);
    await sendEditorMessage(webView, 'PANEL_CHANGED', { documentEpoch: 0, open: true });
    expect(onPanelChange).toHaveBeenLastCalledWith(true);
    await sendEditorMessage(webView, 'PANEL_CHANGED', { documentEpoch: 99, open: false });
    expect(onPanelChange).toHaveBeenCalledTimes(1);
    await sendHostAction(webView, 'preview-topic', 'preview');
    expect(onTogglePreview).toHaveBeenCalledTimes(1);
    const { inserted } = await act(() => ({
      inserted: ref.current!.insertMarkup('[附件](https://example.com/a.pdf)')
    }));
    expect(messages()).toContainEqual(
      hostCommand('insert-markdown', { markdown: '[附件](https://example.com/a.pdf)' })
    );
    await answerLatestSnapshot(editorSnapshot('正文[附件](https://example.com/a.pdf)', { mode: 'source' }), 0);
    await inserted!;
    expect(messages().filter((entry: { type: string }) => entry.type === 'INIT')).toHaveLength(0);
    await rerender({ readOnly: true });
    expect(messages()).toContainEqual({ type: 'SET_READ_ONLY', payload: { readOnly: true } });
    await expect(ref.current!.insertMarkup('不能编辑')).rejects.toThrow('退出预览');
  });
  it('renews activity only for an explicit input message from a visible composer', async () => {
    const previous = AppState.currentState;
    AppState.currentState = 'active';
    let now = 100_000;
    const clock = jest.spyOn(performance, 'now').mockImplementation(() => now);
    recordUserInteraction();
    try {
      const { webView } = await mountComposer(
        sheetReplyProps({ intent: { site: 'linuxdo', kind: 'reply', topicId: '12' } })
      );
      now += 60_000;
      await sendReady(webView);
      await sendNonEmptyState(webView, { revision: 1, mode: 'rich', canUndo: true });
      expect(userPresent()).toBe(false);
      await sendEditorMessage(webView, 'USER_INTERACTION', {});
      expect(userPresent()).toBe(true);
      now += 60_000;
      await sendEditorMessage(webView, 'USER_INTERACTION', { text: 'must-not-cross' });
      expect(userPresent()).toBe(false);
    } finally {
      clock.mockRestore();
      AppState.currentState = previous;
    }
  });
  it('records snapshot timeouts even when the closing caller handles the rejection', async () => {
    const recordedEvents = captureDiagnosticEvents();
    const { ref } = await mountComposer(sheetReplyProps({ content: 'private draft' }), {
      loadEnd: true,
      ready: true,
      readyEpoch: undefined,
      withRef: true
    });
    await withFakeTimers(async () => {
      await act(async () => {
        const pending = ref.current!.requestSnapshot().catch(() => undefined);
        await jest.advanceTimersByTimeAsync(1500);
        await pending;
      });
    });
    expect(recordedEvents).toContainEqual(
      expect.objectContaining({
        operation: 'composer-snapshot',
        phase: 'finish',
        outcome: 'failure',
        reason: 'timeout'
      })
    );
    expect(JSON.stringify(recordedEvents)).not.toContain('private draft');
  });
  it('can explicitly restart an editor after its foreground startup timeout', async () => {
    await withFakeTimers(async () => {
      const {
        view,
        webView: first,
        ref
      } = await mountComposer(
        {
          content: '重开仍保留的草稿',
          initialMode: 'source',
          intent: { kind: 'reply', site: 'linuxdo', topicId: 'reload-timeout' }
        },
        { withRef: true }
      );
      const lateLoad = first.props.onLoadEnd;
      await fireEvent(first, 'loadEnd');
      await act(() => jest.advanceTimersByTime(1501));
      await fireEvent.press(view.getByRole('button', { name: '重载编辑器' }));
      const next = view.getByTestId('structured-composer-webview');
      expect(next).not.toBe(first);
      await act(() => lateLoad({ nativeEvent: {} }));
      expect(postedMessages(next)).not.toContainEqual(expect.objectContaining({ type: 'INIT' }));
      const closing = new AbortController();
      const earlyClose = ref.current!.requestCloseSnapshot(closing.signal).catch(() => undefined);
      try {
        expect(postedMessages(next)).not.toContainEqual(expect.objectContaining({ type: 'REQUEST_SNAPSHOT' }));
      } finally {
        closing.abort();
        await earlyClose;
      }
      await fireEvent(next, 'loadEnd');
      const init = postedMessages(next).findLast((entry: { type: string }) => entry.type === 'INIT');
      expect(init.payload).toMatchObject({ markdown: '重开仍保留的草稿', mode: 'source' });
      expect(init.payload.documentEpoch).toBeGreaterThan(0);
    });
  });

  it('settles pending snapshots and restores the header when the renderer exits in a tool panel', async () => {
    const { view, webView, ref } = await mountComposer(
      {
        content: '最后确认稿',
        initialMode: 'rich',
        intent: { kind: 'reply', site: 'linuxdo', topicId: 'renderer-exit' }
      },
      { loadEnd: true, ready: true, withRef: true }
    );
    await sendEditorMessage(webView, 'PANEL_CHANGED', { documentEpoch: 0, open: true, layout: 'form' });
    expect(view.queryByTestId('structured-composer-header')).toBeNull();

    const pending = ref.current!.requestSnapshot().catch((error: Error) => error.message);
    await fireEvent(webView, 'renderProcessGone', { nativeEvent: { didCrash: true } });
    expect(view.getByTestId('structured-composer-header')).toBeTruthy();
    expect(view.getByRole('button', { name: '重载编辑器' })).toBeTruthy();
    await expect(pending).resolves.toContain('进程已退出');
  });

  it('never restores confirmed Markdown from a different topic after renderer loss', async () => {
    const {
      view,
      webView: first,
      rerender
    } = await mountComposer(
      {
        content: '相同初始正文',
        initialMode: 'source',
        intent: { kind: 'reply', site: 'linuxdo', topicId: 'old-topic' }
      },
      { loadEnd: true, ready: true }
    );
    await sendEditorMessage(first, 'SNAPSHOT', {
      documentEpoch: 0,
      snapshot: editorSnapshot('只属于旧帖的编辑内容', { mode: 'source' })
    });
    await fireEvent(first, 'renderProcessGone', { nativeEvent: { didCrash: true } });
    await rerender({ intent: { kind: 'reply', site: 'linuxdo', topicId: 'new-topic' } });
    await fireEvent.press(view.getByRole('button', { name: '重载编辑器' }));
    const next = view.getByTestId('structured-composer-webview');
    await fireEvent(next, 'loadEnd');
    const init = postedMessages(next).findLast((entry: { type: string }) => entry.type === 'INIT');
    expect(init.payload.markdown).toBe('相同初始正文');
  });

  it('restores a just-confirmed NodeSeek poll with its Markdown after renderer loss', async () => {
    const { view, webView: first } = await mountComposer(
      {
        initialMode: 'source',
        intent: { kind: 'reply', site: 'nodeseek', topicId: 'reload-poll' }
      },
      { loadEnd: true, ready: true }
    );
    const poll = {
      localId: 'polltest01',
      fingerprint: 'ab0123456789cdef',
      title: '投票标题',
      options: ['选项甲', '选项乙'],
      multiple: false,
      isPublic: true
    };
    const markdown = '<!-- wz:nodeseek-poll:polltest01 -->';
    await sendEditorMessage(first, 'SNAPSHOT', {
      documentEpoch: 0,
      snapshot: editorSnapshot(markdown, { mode: 'source', pendingNodeSeekPolls: [poll] })
    });
    await fireEvent(first, 'renderProcessGone', { nativeEvent: { didCrash: true } });
    await fireEvent.press(view.getByRole('button', { name: '重载编辑器' }));
    const next = view.getByTestId('structured-composer-webview');
    await fireEvent(next, 'loadEnd');
    const init = postedMessages(next).findLast((entry: { type: string }) => entry.type === 'INIT');
    expect(init.payload).toMatchObject({ markdown, pendingNodeSeekPolls: [poll] });
  });

  it('records renderer loss and runtime parse failures without the draft', async () => {
    const recordedEvents = captureDiagnosticEvents();
    const { view, webView } = await mountComposer(sheetReplyProps({ content: 'private draft' }), { loadEnd: true });
    const { documentEpoch } = composerHostMessages(view).findLast((entry) => entry.type === 'INIT')!.payload;
    await sendEditorMessage(webView, 'ERROR', {
      documentEpoch,
      code: 'markdown-parse-failed',
      message: 'private draft',
      revision: 0
    });
    await fireEvent(webView, 'renderProcessGone', { nativeEvent: { didCrash: true } });
    expect(recordedEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ operation: 'composer-error', phase: 'finish', editorError: 'markdown-parse-failed' }),
        expect.objectContaining({ operation: 'composer-error', phase: 'finish', reason: 'renderer_gone' })
      ])
    );
    expect(JSON.stringify(recordedEvents)).not.toContain('private draft');
  });
  it.each(['reply', 'create-topic'] as const)(
    'waits for the viewport and editor activation ACK before opening a %s image picker',
    async (kind) => {
      const keyboardVisible = jest.spyOn(Keyboard, 'isVisible').mockReturnValue(true);
      const settled = Promise.withResolvers<void>();
      const awaitKeyboardSettled = jest.fn(() => settled.promise);
      const onUploadImage = jest.fn(async () => '![图片](https://example.com/a.png)');
      try {
        const {
          webView,
          ref: editor,
          messages: sent
        } = await mountComposer(
          {
            initialMode: 'rich',
            intent:
              kind === 'reply'
                ? { kind, site: 'nodeseek', topicId: '42' }
                : { kind, site: 'nodeseek', draftId: 'draft-42' },
            onUploadImage,
            awaitKeyboardSettled
          },
          { loadEnd: true, ready: true, withRef: true }
        );
        webView.props.postMessageMock.mockClear();
        await sendUploadRequest(webView, 'image', 'upload-image', 'image-anchor');
        expect(onUploadImage).not.toHaveBeenCalled();
        expect(sent()).not.toContainEqual(hostCommand('blur'));
        await act(() => DeviceEventEmitter.emit('keyboardDidHide', {}));
        expect(onUploadImage).not.toHaveBeenCalled();
        expect(awaitKeyboardSettled).toHaveBeenCalledTimes(1);
        await act(() => settled.resolve());
        expect(onUploadImage).not.toHaveBeenCalled();
        expect(sent()).toContainEqual(
          hostCommand('begin-image-upload', { uploadId: 'image-anchor', documentEpoch: 0 })
        );
        const ack = (uploadId: string, documentEpoch: number) =>
          sendUploadResult(webView, 'begin-image-upload', uploadId, documentEpoch);
        await ack('other-upload', 0);
        await ack('image-anchor', 99);
        expect(onUploadImage).not.toHaveBeenCalled();
        await ack('image-anchor', 0);
        await waitFor(() => expect(onUploadImage).toHaveBeenCalledTimes(1));
        if (kind === 'create-topic') {
          expect(editor.current?.hasPendingImageInsert?.()).toBe(true);
          expect(sent()).toContainEqual(
            hostCommand('finish-image-upload', {
              uploadId: 'image-anchor',
              documentEpoch: 0,
              markdown: '![图片](https://example.com/a.png)'
            })
          );
          await sendUploadResult(webView, 'finish-image-upload', 'image-anchor', 0);
          expect(editor.current?.hasPendingImageInsert?.()).toBe(false);
        }
        expect(sent()).not.toContainEqual(hostCommand('blur'));
      } finally {
        keyboardVisible.mockRestore();
      }
    }
  );

  it.each(['rejected', 'timeout'] as const)(
    'clears a toolbar upload after its activation ACK is %s and permits a fresh request',
    async (failure) => {
      const onUploadImage = jest.fn(async () => undefined);
      const {
        view,
        webView,
        messages: sent
      } = await mountComposer(
        {
          content: '保留正文',
          initialMode: 'rich',
          intent: { kind: 'reply', site: 'linuxdo', topicId: 'activation-recovery' },
          submitLabel: '发送回复',
          onSubmit: jest.fn(),
          onUploadImage,
          awaitKeyboardSettled: async () => undefined
        },
        { ready: true }
      );
      const request = (id: string) => sendUploadRequest(webView, id, 'upload-image', `${id}-anchor`);
      const ack = (id: string, accepted = true) =>
        sendUploadResult(webView, 'begin-image-upload', `${id}-anchor`, 0, accepted);
      jest.useFakeTimers();
      try {
        await request('failed');
        expect(view.getByLabelText('发送回复')).toBeDisabled();
        if (failure === 'rejected') await ack('failed', false);
        else await act(() => jest.advanceTimersByTime(1500));
        expect(onUploadImage).not.toHaveBeenCalled();
        expect(view.getByLabelText('发送回复')).not.toBeDisabled();
        expect(sent()).toContainEqual(
          hostCommand('finish-image-upload', { uploadId: 'failed-anchor', documentEpoch: 0 })
        );
        await request('fresh');
        await ack('failed');
        expect(onUploadImage).not.toHaveBeenCalled();
        await ack('fresh');
        expect(onUploadImage).toHaveBeenCalledTimes(1);
      } finally {
        await view.unmount();
        jest.useRealTimers();
      }
    }
  );

  it.each(['missing', 'rejected'] as const)(
    'rejects a %s viewport handoff without opening the picker',
    async (kind) => {
      const onUploadImage = jest.fn();
      const { webView, messages } = await mountComposer({
        initialMode: 'rich',
        intent: { kind: 'reply', site: 'nodeseek', topicId: '42' },
        onUploadImage,
        awaitKeyboardSettled:
          kind === 'missing'
            ? undefined
            : async () => {
                throw new Error('键盘尚未收起');
              }
      });
      await sendUploadRequest(webView, 'image', 'upload-image', 'image-anchor');
      expect(onUploadImage).not.toHaveBeenCalled();
      expect(messages()).toContainEqual(
        hostCommand('host-action-result', {
          requestId: 'image',
          error: kind === 'missing' ? '当前入口尚未准备好选择文件' : '键盘尚未收起'
        })
      );
    }
  );

  it.each(
    (['close', 'replace', 'unmount', 'read-only', 'busy', 'background'] as const).flatMap((change) =>
      (['viewport', 'activation'] as const).map((phase) => ({ change, phase }))
    )
  )('does not open a stale picker after $change while its $phase settles', async ({ change, phase }) => {
    const settled = Promise.withResolvers<void>();
    const onUploadImage = jest.fn();
    const { view, webView, props, rerender } = await mountComposer(
      {
        initialMode: 'rich',
        intent: { kind: 'reply', site: 'nodeseek', topicId: '42' },
        onUploadImage,
        awaitKeyboardSettled: () => settled.promise
      },
      { loadEnd: true, ready: true }
    );
    await sendUploadRequest(webView, 'image', 'upload-image', 'image-anchor');
    if (phase === 'activation') {
      await act(() => settled.resolve());
      expect(onUploadImage).not.toHaveBeenCalled();
    }
    const state = AppState.currentState;
    const receive = webView.props.onMessage;
    if (change === 'background') AppState.currentState = 'background';
    try {
      if (change === 'unmount') await view.unmount();
      else
        await rerender({
          visible: change !== 'close',
          readOnly: change === 'read-only',
          actionBusy: change === 'busy',
          intent: change === 'replace' ? { kind: 'reply', site: 'nodeseek', topicId: 'new' } : props.intent
        });
      if (phase === 'viewport') await act(() => settled.resolve());
      else
        await act(() =>
          receive(
            message('UPLOAD_COMMAND_RESULT', {
              command: 'begin-image-upload',
              uploadId: 'image-anchor',
              documentEpoch: 0,
              accepted: true
            })
          )
        );
      expect(onUploadImage).not.toHaveBeenCalled();
    } finally {
      AppState.currentState = state;
      if (change !== 'unmount') await view.unmount();
    }
  });

  it.each(
    (['close', 'read-only', 'busy', 'reply-background', 'topic-background'] as const).flatMap((change) =>
      (['viewport', 'activation'] as const).map((phase) => ({ change, phase }))
    )
  )('keeps a $phase upload invalid after a temporary $change is restored', async ({ change, phase }) => {
    const settled = Promise.withResolvers<void>();
    const onUploadImage = jest.fn(async () => undefined);
    const previousSubscriptions = jest.mocked(AppState.addEventListener).mock.calls.length;
    const {
      view,
      webView,
      rerender,
      messages: sent
    } = await mountComposer(
      {
        content: '保留正文',
        initialMode: 'rich',
        intent:
          change === 'topic-background'
            ? { kind: 'create-topic', site: 'nodeseek', draftId: 'same-draft' }
            : { kind: 'reply', site: 'nodeseek', topicId: 'same-topic' },
        onUploadImage,
        awaitKeyboardSettled: () => settled.promise
      },
      { ready: true }
    );
    const request = (id: string) => sendUploadRequest(webView, id, 'upload-image', `${id}-anchor`);
    const ack = (id: string) => sendUploadResult(webView, 'begin-image-upload', `${id}-anchor`, 0);
    const state = AppState.currentState;
    try {
      await request('old');
      if (phase === 'activation') await act(() => settled.resolve());
      if (change.endsWith('background')) {
        const onAppState = latestAppStateChange(previousSubscriptions);
        await act(() => {
          AppState.currentState = 'background';
          onAppState?.('background');
        });
        await act(() => {
          AppState.currentState = 'active';
          onAppState?.('active');
        });
      } else {
        await rerender({
          visible: change !== 'close',
          readOnly: change === 'read-only',
          actionBusy: change === 'busy'
        });
        await rerender();
      }
      if (phase === 'viewport') await act(() => settled.resolve());
      await ack('old');
      expect(onUploadImage).not.toHaveBeenCalled();
      expect(sent()).toContainEqual(hostCommand('finish-image-upload', { uploadId: 'old-anchor', documentEpoch: 0 }));
      expect(sent()).toContainEqual(hostCommand('host-action-result', { requestId: 'old', error: expect.any(String) }));
      await request('fresh');
      await ack('old');
      expect(onUploadImage).not.toHaveBeenCalled();
      await ack('fresh');
      expect(onUploadImage).toHaveBeenCalledTimes(1);
    } finally {
      AppState.currentState = state;
      await view.unmount();
    }
  });

  it.each([
    { kind: 'reply', transition: 'picker' },
    { kind: 'create-topic', transition: 'picker' },
    { kind: 'edit-topic', transition: 'picker' },
    { kind: 'create-topic', transition: 'sheet-close' },
    { kind: 'create-topic', transition: 'route-blur' },
    { kind: 'edit-topic', transition: 'before-picker' }
  ] as const)('settles the $kind image after a $transition transition', async ({ kind, transition }) => {
    const upload = Promise.withResolvers<string>();
    const previousSubscriptions = jest.mocked(AppState.addEventListener).mock.calls.length;
    let openPicker: (() => void) | undefined;
    const pickerRoute = createPickerRoute();
    const onUploadImage = jest.fn((onPickerOpening?: () => void) => {
      openPicker = onPickerOpening;
      if (transition !== 'before-picker') openPicker?.();
      return upload.promise;
    });
    const {
      view,
      webView,
      rerender,
      messages: sent
    } = await mountComposer(
      {
        content: '保留正文',
        initialMode: 'rich',
        intent: { kind, site: 'nodeseek', topicId: 'picker-background', draftId: 'same-draft' } as ComposerIntent,
        pickerRoute: pickerRoute.route,
        onUploadImage,
        awaitKeyboardSettled: async () => undefined
      },
      { ready: true }
    );
    const state = AppState.currentState;
    try {
      await sendUploadRequest(webView, 'opened', 'upload-image', 'opened-anchor');
      await sendUploadResult(webView, 'begin-image-upload', 'opened-anchor', 0);
      expect(onUploadImage).toHaveBeenCalledTimes(1);
      const onAppState = latestAppStateChange(previousSubscriptions);
      await act(() => {
        AppState.currentState = 'background';
        onAppState?.('background');
        focusManager.setFocused(false);
      });
      await rerender({ visible: transition !== 'sheet-close', actionBusy: kind === 'reply' });
      await act(() => {
        AppState.currentState = 'active';
        onAppState?.('active');
        focusManager.setFocused(true);
      });
      await rerender({ actionBusy: kind === 'reply' });
      if (transition === 'route-blur') await pickerRoute.triggerBlur();
      if (transition === 'before-picker') expect(() => openPicker!()).toThrow('编辑文档已变化');
      await act(() => upload.resolve('![图片](https://example.com/picked.png)'));
      if (transition !== 'picker') {
        expect(sent()).toContainEqual(
          hostCommand('host-action-result', { requestId: 'opened', error: '编辑文档已变化，请重新选择' })
        );
        expect(sent()).not.toContainEqual(hostCommand('finish-image-upload', { markdown: expect.any(String) }));
        return;
      }
      if (kind !== 'reply') {
        expect(sent()).toContainEqual(
          hostCommand('finish-image-upload', {
            uploadId: 'opened-anchor',
            documentEpoch: 0,
            markdown: '![图片](https://example.com/picked.png)'
          })
        );
        await sendUploadResult(webView, 'finish-image-upload', 'opened-anchor', 0);
      }
      expect(sent()).toContainEqual(
        hostCommand('host-action-result', {
          requestId: 'opened',
          ...(kind === 'reply' ? { result: { markdown: '![图片](https://example.com/picked.png)' } } : {})
        })
      );
      expect(
        sent().some((event: { payload?: { name?: string } }) => event.payload?.name === 'finish-image-upload')
      ).toBe(kind !== 'reply');
    } finally {
      AppState.currentState = state;
      focusManager.setFocused(undefined);
      await view.unmount();
    }
  });

  it.each([
    { cover: 'title', action: 'upload-image', site: 'nodeseek', visible: true },
    { cover: 'panel', action: 'upload-video', site: 'yaohuo', visible: false }
  ] as const)('inserts selected media while the $cover covers the topic editor', async ({ action, site, visible }) => {
    const uploaded = Promise.withResolvers<string>();
    const onUpload = jest.fn((onPickerOpening?: () => void) => {
      onPickerOpening?.();
      return uploaded.promise;
    });
    const { webView, rerender, messages } = await mountComposer(
      {
        presentation: 'embedded',
        content: '保留正文',
        initialMode: 'source',
        intent: { kind: 'create-topic', site, draftId: 'same-draft' },
        onUploadImage: onUpload,
        onUploadVideo: onUpload,
        awaitKeyboardSettled: async () => undefined
      },
      { ready: true }
    );
    const uploadId = 'covered-editor';
    await sendUploadRequest(webView, uploadId, action, uploadId);
    await sendUploadResult(webView, 'begin-image-upload', uploadId, 0);
    expect(onUpload).toHaveBeenCalledTimes(1);
    await rerender({ visible, dismissPanels: true, keepImageUploadWhileObscured: true });
    const markup =
      action === 'upload-image'
        ? '![](https://example.invalid/image.png)'
        : '[movie]https://example.invalid/video.mp4[/movie]';
    await act(() => uploaded.resolve(markup));
    expect(messages()).toContainEqual(
      hostCommand('finish-image-upload', { uploadId, documentEpoch: 0, markdown: markup })
    );
    await sendUploadResult(webView, 'finish-image-upload', uploadId, 0);
    expect(messages()).toContainEqual(hostCommand('host-action-result', { requestId: uploadId }));
  });

  it.each(['picker-resume', 'sheet-close', 'route-blur', 'still-background'] as const)(
    'settles a Yaohuo topic upload-video handoff according to foreground and ownership: %s',
    async (outcome) => {
      const upload = Promise.withResolvers<string>();
      const previousSubscriptions = jest.mocked(AppState.addEventListener).mock.calls.length;
      const pickerRoute = createPickerRoute();
      const onUploadVideo = jest.fn((onPickerOpening?: () => void) => {
        onPickerOpening?.();
        return upload.promise;
      });
      const markup = '[movie]https://example.com/clip.mp4[/movie]';
      const {
        view,
        webView,
        rerender,
        messages: sent
      } = await mountComposer(
        {
          presentation: 'embedded',
          content: '保留正文',
          initialMode: 'rich',
          intent: { kind: 'create-topic', site: 'yaohuo', draftId: 'video-draft' },
          pickerRoute: pickerRoute.route,
          onUploadVideo,
          awaitKeyboardSettled: async () => undefined
        },
        { ready: true }
      );
      const state = AppState.currentState;
      try {
        await sendUploadRequest(webView, 'video-1', 'upload-video', 'video-anchor');
        await sendUploadResult(webView, 'begin-image-upload', 'video-anchor', 0);
        expect(onUploadVideo).toHaveBeenCalledTimes(1);
        const onAppState = latestAppStateChange(previousSubscriptions);
        await act(() => {
          AppState.currentState = 'background';
          onAppState?.('background');
          focusManager.setFocused(false);
        });
        if (outcome === 'sheet-close') {
          await rerender({ visible: false });
          await rerender({ visible: true });
        }
        if (outcome !== 'still-background') {
          await act(() => {
            AppState.currentState = 'active';
            onAppState?.('active');
            focusManager.setFocused(true);
          });
        }
        if (outcome === 'route-blur') await pickerRoute.triggerBlur(true);
        await act(() => upload.resolve(markup));

        const finishWithMarkup = sent().filter(
          (event: { type?: string; payload?: { name?: string; markdown?: string } }) =>
            event.type === 'COMMAND' &&
            event.payload?.name === 'finish-image-upload' &&
            typeof event.payload.markdown === 'string'
        );
        if (outcome !== 'picker-resume') {
          expect(finishWithMarkup).toEqual([]);
          expect(sent()).toContainEqual(
            hostCommand('host-action-result', { requestId: 'video-1', error: '编辑文档已变化，请重新选择' })
          );
          return;
        }
        expect(finishWithMarkup).toEqual([
          hostCommand('finish-image-upload', { uploadId: 'video-anchor', documentEpoch: 0, markdown: markup })
        ]);
        await sendUploadResult(webView, 'finish-image-upload', 'video-anchor', 0);
        expect(sent()).toContainEqual(hostCommand('host-action-result', { requestId: 'video-1' }));
      } finally {
        AppState.currentState = state;
        focusManager.setFocused(undefined);
        await view.unmount();
      }
    }
  );

  it('forwards LinuxDo poll capabilities and image lookup through the existing host-action seam', async () => {
    const onResolveLinuxDoUpload = jest.fn(async (_shortUrl: string) => 'https://cdn.example.com/photo.png');
    const onLoadLinuxDoPollCapabilities = jest.fn(async () => ({
      groups: [{ id: 10, name: 'trust_level_1', displayName: '信任级别 1' }],
      canUseStaffResults: false
    }));
    const { view, webView, messages } = await mountComposer(
      sheetReplyProps({ onLoadLinuxDoPollCapabilities, onResolveLinuxDoUpload }),
      { loadEnd: true }
    );
    const { documentEpoch } = composerHostMessages(view).findLast((entry) => entry.type === 'INIT')!.payload;
    await sendHostAction(webView, 'load-linuxdo-poll-capabilities', 'poll-capabilities', { documentEpoch });
    await waitFor(() => expect(onLoadLinuxDoPollCapabilities).toHaveBeenCalledTimes(1));
    await sendHostAction(webView, 'resolve-linuxdo-upload', 'image-url', {
      documentEpoch,
      data: { shortUrl: 'upload://abc.png' }
    });
    await waitFor(() => expect(onResolveLinuxDoUpload).toHaveBeenCalledWith('upload://abc.png'));
    await waitFor(() =>
      expect(messages()).toContainEqual(
        hostCommand('host-action-result', {
          requestId: 'image-url',
          result: { url: 'https://cdn.example.com/photo.png' }
        })
      )
    );
    await waitFor(() =>
      expect(messages()).toContainEqual(
        hostCommand('host-action-result', {
          requestId: 'poll-capabilities',
          result: {
            groups: [{ id: 10, name: 'trust_level_1', displayName: '信任级别 1' }],
            canUseStaffResults: false
          }
        })
      )
    );
  });

  it('keeps a large LinuxDo emoji catalog inside the editor Bridge contract', async () => {
    const discourseEmojiUrls = Object.fromEntries(
      Array.from({ length: 2001 }, (_, index) => [`emoji_${index}`, `https://linux.do/emoji/${index}.png`])
    );
    const { latestOf } = await mountComposer(sheetReplyProps({ discourseEmojiUrls }), { loadEnd: true });
    const init = latestOf('INIT');
    expect(composerHostMessageSchema.safeParse(init).success).toBe(true);
    expect(init.payload.discourseEmoji).toHaveLength(2000);
  });

  it('syncs a late LinuxDo emoji catalog without reinitializing the editor', async () => {
    const { webView, rerender, messages } = await mountComposer(sheetReplyProps({ content: 'draft' }));
    expect(webView.props.automaticallyAdjustContentInsets).toBe(false);
    await fireEvent(webView, 'loadEnd');
    await sendReady(webView);
    webView.props.postMessageMock.mockClear();

    await rerender({ discourseEmojiUrls: { grinning_face: 'https://linux.do/images/emoji/grinning-face.png' } });

    await waitFor(() =>
      expect(messages()).toContainEqual(
        hostCommand('set-discourse-emoji', {
          discourseEmoji: [{ name: 'grinning_face', url: 'https://linux.do/images/emoji/grinning-face.png' }]
        })
      )
    );
    expect(messages().map((entry: { type: string }) => entry.type)).not.toContain('INIT');
  });

  it('updates theme in the same WebView without reinitializing or resetting draft revision', async () => {
    const onSubmit = jest.fn();
    const sharedProps = sheetReplyProps({
      content: 'draft',
      intent: { kind: 'reply', site: 'nodeseek', topicId: '42' },
      pendingNodeSeekPolls: [] as PendingNodeSeekPoll[],
      onSubmit
    });
    function Host({ appearance }: { appearance: 'dark' | 'light' }) {
      const settings = { ...createEmptyReaderData().settings, theme: appearance };
      const theme = createTheme(settings);
      return (
        <ReaderStyleProvider value={{ settings: resolveReaderStyleSettings(settings), theme }}>
          <StructuredReplyComposer {...sharedProps} />
        </ReaderStyleProvider>
      );
    }
    const view = await render(<Host appearance="light" />);
    const webView = view.getByTestId('structured-composer-webview');
    const postMessage = webView.props.postMessageMock;
    const messages = () => postedMessages(webView);

    await fireEvent(webView, 'loadEnd');
    await waitFor(() => expect(messages().filter((entry: { type: string }) => entry.type === 'INIT')).toHaveLength(1));

    await view.rerender(<Host appearance="dark" />);
    expect(view.getByTestId('structured-composer-webview')).toBe(webView);
    expect(view.getByTestId('structured-composer-webview').props.postMessageMock).toBe(postMessage);
    expect(messages().filter((entry: { type: string }) => entry.type === 'INIT')).toHaveLength(1);

    await sendReady(webView);
    await waitFor(() =>
      expect(messages().filter((entry: { type: string }) => entry.type === 'SET_THEME')).toHaveLength(1)
    );
    const darkThemeMessage = messages().findLast((entry: { type: string }) => entry.type === 'SET_THEME');
    expect(composerHostMessageSchema.safeParse(darkThemeMessage).success).toBe(true);
    expect(darkThemeMessage).toEqual(
      expect.objectContaining({
        type: 'SET_THEME',
        payload: expect.objectContaining({ dark: true, fontScale: 1 })
      })
    );

    await sendNonEmptyState(webView, { revision: 7, mode: 'rich', canUndo: true });
    await view.rerender(<Host appearance="light" />);
    await waitFor(() =>
      expect(messages().filter((entry: { type: string }) => entry.type === 'SET_THEME')).toHaveLength(2)
    );
    expect(messages().filter((entry: { type: string }) => entry.type === 'INIT')).toHaveLength(1);
    expect(view.getByTestId('structured-composer-webview')).toBe(webView);

    await fireEvent.press(view.getByLabelText('发送回复'));
    const request = messages().findLast((entry: { type: string }) => entry.type === 'REQUEST_SNAPSHOT');
    await sendEditorMessage(webView, 'SNAPSHOT', {
      requestId: request.payload.requestId,
      snapshot: nonEmptyRichSnapshot(6, 'stale draft')
    });

    await waitFor(() => expect(view.getByText('编辑器返回了过期正文，请重试')).toBeTruthy());
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('uses the resource cache without clearing shared login state', async () => {
    const { view, webView } = await mountComposer(
      sheetReplyProps({
        content: 'draft',
        intent: { kind: 'reply', site: 'nodeseek', topicId: '42' },
        visible: false
      })
    );
    expect(webView.props.incognito).not.toBe(true);
    expect(webView.props.cacheEnabled).toBe(true);
    expect(webView.props.domStorageEnabled).toBe(false);
    expect(webView.props.saveFormDataDisabled).toBe(true);
    expect(StyleSheet.flatten(view.getByTestId('structured-composer-header').props.style)).toEqual(
      expect.objectContaining({ paddingHorizontal: 0 })
    );
    expect(StyleSheet.flatten(view.getByLabelText('富文本').props.style)).toEqual(
      expect.objectContaining({ minHeight: 48, minWidth: 48 })
    );
  });

  it('keeps recoverable Bridge protocol faults out of content feedback', async () => {
    const diagnosticEvents = captureDiagnosticEvents();
    const editIntent = (commentId: string): ComposerIntent => ({
      kind: 'edit-reply',
      site: 'nodeseek',
      topicId: '42',
      commentId
    });
    const { view, webView, rerender, messages } = await mountComposer(
      sheetReplyProps({
        closeLabel: '关闭编辑',
        content: '简单文本',
        intent: editIntent('9'),
        submitLabel: '保存编辑',
        title: '编辑 #9'
      }),
      { loadEnd: true, ready: true, readyEpoch: undefined }
    );
    await fireEvent(webView, 'message', { nativeEvent: { data: 'not-json' } });
    expect(view.queryByText('编辑器返回了无效消息')).toBeNull();

    await sendEditorMessage(webView, 'UNKNOWN', {});
    expect(view.queryByText('编辑器返回了无效消息')).toBeNull();

    await sendEditorMessage(webView, 'ERROR', { code: 'bridge-invalid', message: '编辑器收到无效消息', revision: 0 });
    await sendNonEmptyState(webView, { revision: 1, mode: 'rich', canUndo: false });
    expect(view.queryByText('编辑器收到无效消息')).toBeNull();
    expect(view.getByLabelText('保存编辑').props.accessibilityState.disabled).toBe(false);

    const transportEvent = (channel: string) => ({
      area: 'webview',
      operation: 'webview-transport',
      site: 'nodeseek',
      channel,
      isReady: true,
      isVisible: true
    });
    expect(
      diagnosticEvents
        .filter((event) => event.phase === 'intent' && event.operation === 'webview-transport')
        .map(({ area, operation, site, channel, isReady, isVisible }) => ({
          area,
          operation,
          site,
          channel,
          isReady,
          isVisible
        }))
    ).toEqual([transportEvent('native'), transportEvent('native'), transportEvent('webview')]);
    expect(
      diagnosticEvents
        .filter((event) => event.phase === 'finish' && event.operation === 'webview-transport')
        .map(({ outcome, reason }) => ({ outcome, reason }))
    ).toEqual([
      { outcome: 'failure', reason: 'invalid_response' },
      { outcome: 'failure', reason: 'invalid_response' },
      { outcome: 'failure', reason: 'invalid_response' }
    ]);
    expect(JSON.stringify(diagnosticEvents)).not.toContain('简单文本');
    expect(JSON.stringify(diagnosticEvents)).not.toContain('not-json');

    await sendEditorMessage(webView, 'ERROR', {
      code: 'markdown-parse-failed',
      message: 'Markdown 解析失败',
      revision: 1
    });
    expect(view.getByText('Markdown 解析失败')).toBeTruthy();

    webView.props.postMessageMock.mockClear();
    await rerender({ content: '另一段文本', intent: editIntent('10'), title: '编辑 #10' });
    await waitFor(() => expect(view.queryByText('Markdown 解析失败')).toBeNull());
    expect(messages()).toContainEqual({
      type: 'INIT',
      payload: expect.objectContaining({ markdown: '另一段文本' })
    });
  });

  it.each<ComposerIntent>([
    { kind: 'private-message', site: 'nodeseek', conversationId: 'kongb' },
    { kind: 'reply', site: 'nodeseek', topicId: '42', replyTo: { floor: 2, author: '楼友' } },
    { kind: 'reply', site: 'linuxdo', topicId: '42', replyTo: { floor: 2, author: '楼友' } }
  ])('clears submitted content before reopening $site $kind and preserves unsent drafts', async (intent) => {
    const { view, webView, rerender, messages, latestOf } = await mountComposer(
      sheetReplyProps({
        closeLabel: '关闭私信',
        content: '已发送正文',
        intent,
        submitLabel: '发送私信',
        title: '回复私信'
      })
    );
    const postMessage = webView.props.postMessageMock;

    await fireEvent(webView, 'loadEnd');
    await waitFor(() => expect(messages().some((entry: { type: string }) => entry.type === 'INIT')).toBe(true));
    await sendReady(webView);
    postMessage.mockClear();

    await rerender({ content: '已发送正文', visible: false });
    await rerender({ content: '已发送正文', visible: true });
    expect(messages().map((entry: { type: string }) => entry.type)).not.toContain('INIT');
    postMessage.mockClear();

    await rerender({ content: '', visible: false });

    await waitFor(() =>
      expect(messages()).toContainEqual({
        type: 'INIT',
        payload: expect.objectContaining({ markdown: '' })
      })
    );
    expect(messages()).not.toContainEqual(hostCommand('insert-markdown', { markdown: '' }));

    const documentEpoch = latestOf('INIT').payload.documentEpoch;
    await sendReady(webView, documentEpoch);
    postMessage.mockClear();
    await rerender({ content: '', visible: true });
    expect(view.getByTestId('structured-composer-webview').props.postMessageMock).toBe(postMessage);
    expect(messages().map((entry: { type: string }) => entry.type)).not.toContain('INIT');
    await rerender({ content: '外部追加', visible: true });
    await waitFor(() => expect(messages()).toContainEqual(hostCommand('insert-markdown', { markdown: '外部追加' })));
    expect(messages().map((entry: { type: string }) => entry.type)).not.toContain('INIT');
    await rerender({ content: '外部追加', actionBusy: true });
    // The previous confirmed prop can arrive again before the insertion's snapshot.
    await rerender({ content: '', actionBusy: true });
    await rerender({ content: '外部追加', actionBusy: true });
    expect(
      messages().filter((entry: { payload?: { name?: string } }) => entry.payload?.name === 'insert-markdown')
    ).toHaveLength(1);
  });

  it('refreshes the confirmed character count when a snapshot arrives', async () => {
    const { view, webView, rerender, messages } = await mountComposer(
      sheetReplyProps({
        intent: { kind: 'edit-reply', site: 'nodeseek', topicId: '42', commentId: '9' },
        submitLabel: '保存编辑',
        title: '编辑 #9'
      })
    );
    await sendReady(webView);
    await fireEvent(webView, 'loadEnd');
    await waitFor(() => expect(messages().some((entry: { type: string }) => entry.type === 'INIT')).toBe(true));
    await sendReady(webView);
    await waitFor(() => expect(view.getByText('0 字符')).toBeTruthy());
    await rerender({ content: 'table markdown' });
    await waitFor(() => expect(view.getByText('14 字符')).toBeTruthy());
    await sendNonEmptyState(webView, { revision: 1, mode: 'rich', canUndo: false });
    await sendEditorMessage(webView, 'SNAPSHOT', { snapshot: nonEmptyRichSnapshot(1, 'table markdown') });

    await waitFor(() => expect(view.getByText('14 字符')).toBeTruthy());
  });

  it('keeps one nested-scroll WebView across fullscreen and rejects a stale submit snapshot', async () => {
    const onSnapshot = jest.fn();
    const onSubmit = jest.fn();
    function Host({ visible = true }: { visible?: boolean }) {
      const [presentation, setPresentation] = useState<ComposerPresentation>('sheet');
      return (
        <StructuredReplyComposer
          {...sheetReplyProps({
            content: 'draft',
            focusSignal: 1,
            intent: { kind: 'reply', site: 'nodeseek', topicId: '42' },
            presentation,
            visible,
            onPresentationChange: setPresentation,
            onSnapshot,
            onSubmit
          })}
        />
      );
    }
    const view = await render(<Host />);
    const webView = view.getByTestId('structured-composer-webview');
    const postMessage = webView.props.postMessageMock;
    const requestFocus = webView.props.requestFocusMock;
    const messages = () => postedMessages(webView);
    expect(webView.props.nestedScrollEnabled).toBe(true);
    expect(webView.props.androidPrewarmOnWindowVisible).toBe(true);
    expect(StyleSheet.flatten(view.getByTestId('structured-composer-editor-frame').props.style)).toEqual(
      expect.objectContaining({ flex: 1, minHeight: 0 })
    );
    await fireEvent(webView, 'loadEnd');
    await waitFor(() => expect(messages().map((entry: { type: string }) => entry.type)).toContain('INIT'));
    await sendReady(webView);
    await waitFor(() => expect(requestFocus).toHaveBeenCalledTimes(1));
    expect(messages()).toContainEqual(hostCommand('focus'));
    await sendNonEmptyState(webView, { revision: 2, mode: 'rich', canUndo: true });
    const setItemSpy = jest.spyOn(AsyncStorage, 'setItem');
    await sendNonEmptyState(webView, { revision: 2, mode: 'source', canUndo: true });
    await fireEvent.press(view.getByLabelText('源码'));
    expect(requestFocus).toHaveBeenCalledTimes(2);
    await sendNonEmptyState(webView, { revision: 2, mode: 'source', canUndo: true });
    expect(setItemSpy).toHaveBeenCalledTimes(1);
    expect(setItemSpy).toHaveBeenCalledWith('wz:composer:mode:nodeseek', 'source');
    setItemSpy.mockRestore();

    await fireEvent.press(view.getByLabelText('全屏'));
    expect(view.getByLabelText('退出全屏')).toBeTruthy();
    const fullscreenWebView = view.getByTestId('structured-composer-webview');
    expect(fullscreenWebView.props.postMessageMock).toBe(postMessage);
    expect(fullscreenWebView.props.androidPrewarmOnWindowVisible).toBe(true);
    expect(StyleSheet.flatten(view.getByTestId('structured-composer-editor-frame').props.style)).toEqual(
      expect.objectContaining({ flex: 1, minHeight: 0 })
    );
    expect(StyleSheet.flatten(view.getByTestId('structured-composer-footer').props.style)).toEqual(
      expect.objectContaining({ flexShrink: 0, height: 60 })
    );

    const submitAndReply = async (revision: number, markdown: string) => {
      await fireEvent.press(view.getByLabelText('发送回复'));
      const request = messages().findLast((entry: { type: string }) => entry.type === 'REQUEST_SNAPSHOT');
      await sendEditorMessage(webView, 'SNAPSHOT', {
        requestId: request.payload.requestId,
        snapshot: nonEmptyRichSnapshot(revision, markdown)
      });
    };
    await submitAndReply(1, 'stale');
    await waitFor(() => expect(view.getByText('编辑器返回了过期正文，请重试')).toBeTruthy());
    expect(onSubmit).not.toHaveBeenCalled();

    await submitAndReply(2, 'current');
    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ markdown: 'current' }), expect.any(Function))
    );
    expect(onSnapshot).toHaveBeenCalledWith(expect.objectContaining({ revision: 2 }));

    postMessage.mockClear();
    await view.rerender(<Host visible={false} />);
    // A native options panel can disable interaction while this editor remains visible behind it.
    expect(view.getByTestId('structured-composer-webview').props.androidPrewarmOnWindowVisible).toBe(true);
    await waitFor(() => expect(messages()).toContainEqual(hostCommand('blur')));
    expect(messages().filter((entry: { type: string }) => entry.type === 'REQUEST_SNAPSHOT')).toHaveLength(0);
  });
});
