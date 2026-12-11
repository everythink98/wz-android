import { captureDiagnosticEvents } from '../../helpers/diagnosticEvents';
import { composerHostMessages, postedMessages } from '../composerHostMessages';
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { createRef, useState } from 'react';
import { createEmptyReaderData } from '@/domain/reader/readerData';
import { StructuredReplyComposer, type StructuredReplyComposerHandle } from '@/ui/composer/StructuredReplyComposer';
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

function message(type: string, payload: unknown) {
  return { nativeEvent: { data: JSON.stringify({ type, payload }) } };
}

afterEach(() => setDiagnosticWriter(null));

describe('StructuredReplyComposer', () => {
  it('settles a template read with a bridge-valid error matching the original request', async () => {
    const failure = '读'.repeat(301);
    const view = await render(
      <StructuredReplyComposer
        actionBusy={false}
        content=""
        initialMode="rich"
        intent={{ kind: 'reply', site: 'linuxdo', topicId: '42' }}
        pendingNodeSeekPolls={[]}
        presentation="sheet"
        visible
        onLoadLinuxDoTemplates={async () => {
          throw new Error(failure);
        }}
        onSnapshot={jest.fn()}
      />
    );
    const web = view.getByTestId('structured-composer-webview');
    await fireEvent(web, 'message', message('READY', { documentEpoch: 0, revision: 0 }));
    await fireEvent(
      web,
      'message',
      message('REQUEST_HOST_ACTION', {
        action: 'load-linuxdo-templates',
        requestId: 'long-error',
        documentEpoch: 0
      })
    );
    await waitFor(() =>
      expect(composerHostMessages(view)).toContainEqual({
        type: 'COMMAND',
        payload: { name: 'host-action-result', requestId: 'long-error', error: failure.slice(0, 300) }
      })
    );
  });
  it('updates the Yaohuo classic face without replacing the editor or the draft', async () => {
    const tree = (face: string) => (
      <StructuredReplyComposer
        actionBusy={false}
        content="保留的正文"
        initialMode="rich"
        intent={{ kind: 'reply', site: 'yaohuo', topicId: '42' }}
        pendingNodeSeekPolls={[]}
        presentation="sheet"
        visible
        yaohuoFace={face}
        onSnapshot={jest.fn()}
      />
    );
    const view = await render(tree(''));
    const web = view.getByTestId('structured-composer-webview');
    expect(web.props.source.html.includes('<div id="root" data-site="yaohuo">')).toBe(true);
    await fireEvent(web, 'message', message('READY', { documentEpoch: 0, revision: 0 }));
    await view.rerender(tree('淡定.gif'));
    await view.rerender(tree(''));
    expect(view.getByTestId('structured-composer-webview')).toBe(web);
    expect(composerHostMessages(view).filter((entry) => entry.type === 'SET_YAOHUO_FACE')).toEqual([
      { type: 'SET_YAOHUO_FACE', payload: { documentEpoch: 0, face: '淡定.gif' } },
      { type: 'SET_YAOHUO_FACE', payload: { documentEpoch: 0, face: '' } }
    ]);
    expect(postedMessages(web)).not.toContainEqual(expect.objectContaining({ type: 'INIT' }));
  });

  it('syncs a Yaohuo classic face change made during a retained replacement INIT-to-READY window', async () => {
    const firstReplacement = { onReady: jest.fn() };
    const secondReplacement = { onReady: jest.fn() };
    const tree = (face: string, replacementDocument: { onReady(): void }) => (
      <StructuredReplyComposer
        actionBusy={false}
        content="保留的正文"
        initialMode="rich"
        intent={{ kind: 'reply', site: 'yaohuo', topicId: '42' }}
        pendingNodeSeekPolls={[]}
        presentation="sheet"
        replacementDocument={replacementDocument}
        visible
        yaohuoFace={face}
        onSnapshot={jest.fn()}
      />
    );
    const view = await render(tree('', firstReplacement));
    const web = view.getByTestId('structured-composer-webview');
    await fireEvent(web, 'message', message('READY', { documentEpoch: 0, revision: 0 }));
    expect(composerHostMessages(view).filter((entry) => entry.type === 'SET_YAOHUO_FACE')).toEqual([]);

    await view.rerender(tree('', secondReplacement));
    const init = composerHostMessages(view).findLast((entry) => entry.type === 'INIT')!;
    expect(init.payload.documentEpoch).toBe(1);

    await view.rerender(tree('淡定.gif', secondReplacement));
    expect(composerHostMessages(view).filter((entry) => entry.type === 'SET_YAOHUO_FACE')).toEqual([]);

    await fireEvent(web, 'message', message('READY', { documentEpoch: 1, revision: 0 }));
    await fireEvent(web, 'message', message('READY', { documentEpoch: 1, revision: 0 }));
    expect(firstReplacement.onReady).toHaveBeenCalledTimes(1);
    expect(secondReplacement.onReady).toHaveBeenCalledTimes(1);
    expect(composerHostMessages(view).filter((entry) => entry.type === 'SET_YAOHUO_FACE')).toEqual([
      { type: 'SET_YAOHUO_FACE', payload: { documentEpoch: 1, face: '淡定.gif' } }
    ]);
  });

  it('gives native upload feedback vertical padding when cancellation is unavailable', async () => {
    const view = await render(
      <StructuredReplyComposer
        actionBusy={false}
        content="正文"
        initialMode="rich"
        intent={{ kind: 'create-topic', site: 'yaohuo', draftId: 'draft' }}
        pendingNodeSeekPolls={[]}
        presentation="sheet"
        visible
        uploadProgress={{ phase: 'waiting-response', indeterminate: true }}
        onSnapshot={jest.fn()}
      />
    );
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
    const view = await render(
      <StructuredReplyComposer
        actionBusy={false}
        content="正文"
        initialMode="rich"
        intent={intent}
        pendingNodeSeekPolls={[]}
        presentation="sheet"
        visible
        status={UNKNOWN_UPLOAD_MESSAGE}
        onSnapshot={jest.fn()}
        awaitKeyboardSettled={async () => {}}
        onUploadImage={() => upload.promise}
        uploadProgress={{ phase: 'uploading', fraction: 0.5, indeterminate: false }}
        onCancelUpload={cancel}
      />
    );
    const web = view.getByTestId('structured-composer-webview');
    try {
      expect(view.getByText(UNKNOWN_UPLOAD_MESSAGE).props.numberOfLines).toBeUndefined();
      await fireEvent(web, 'message', message('READY', { documentEpoch: 0, revision: 0 }));
      await fireEvent(
        web,
        'message',
        message('REQUEST_HOST_ACTION', {
          requestId: 'progress',
          action: 'upload-image',
          data: { uploadId: 'anchor', documentEpoch: 0 }
        })
      );
      await fireEvent(
        web,
        'message',
        message('UPLOAD_COMMAND_RESULT', {
          command: 'begin-image-upload',
          documentEpoch: 0,
          uploadId: 'anchor',
          accepted: true
        })
      );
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
    const tree = (readOnly = false) => (
      <StructuredReplyComposer
        actionBusy={false}
        readOnly={readOnly}
        content="正文"
        initialMode="rich"
        intent={{ kind: 'reply', site: 'yaohuo', topicId: '42' }}
        pendingNodeSeekPolls={[]}
        presentation="sheet"
        visible
        onLoadYaohuoEmoji={load}
        onLoadYaohuoMentions={load}
        onSnapshot={jest.fn()}
      />
    );
    const view = await render(tree());
    const web = view.getByTestId('structured-composer-webview');
    try {
      await fireEvent(web, 'message', message('READY', { documentEpoch: 0, revision: 0 }));
      for (const [action, data] of [
        ['load-yaohuo-emoji', 'cute'],
        ['load-yaohuo-mentions', 'alice']
      ]) {
        await fireEvent(
          web,
          'message',
          message('REQUEST_HOST_ACTION', { requestId: action, documentEpoch: 0, action, data })
        );
      }
      expect(load.mock.calls[0]?.[1]?.aborted).toBe(true);
      expect(load.mock.calls[1]?.[1]?.aborted).toBe(false);
      await fireEvent(web, 'message', message('PANEL_CHANGED', { documentEpoch: 0, open: false }));
      expect(load.mock.calls[1]?.[1]?.aborted).toBe(true);
      await act(() => pending.resolve([]));
      const replies = composerHostMessages(view).flatMap((message) =>
        message.type === 'COMMAND' && message.payload.name === 'host-action-result' ? [message.payload] : []
      );
      expect(replies.map(({ error }) => error)).toEqual(['面板已关闭', '面板已关闭']);
      await view.rerender(tree(true));
      await fireEvent(
        web,
        'message',
        message('REQUEST_HOST_ACTION', {
          requestId: 'recent',
          documentEpoch: 0,
          action: 'load-yaohuo-emoji',
          data: 'recent'
        })
      );
      await waitFor(() =>
        expect(composerHostMessages(view)).toContainEqual({
          type: 'COMMAND',
          payload: { name: 'host-action-result', requestId: 'recent', result: expect.any(Array) }
        })
      );
      expect(load).toHaveBeenCalledTimes(2);
    } finally {
      await view.unmount();
    }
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
      let resolvePreference!: (value: string | null) => void;
      let rejectPreference!: (reason: Error) => void;
      const preference = new Promise<string | null>((resolve, reject) => {
        resolvePreference = resolve;
        rejectPreference = reject;
      });
      const read = jest
        .spyOn(AsyncStorage, 'getItem')
        .mockResolvedValueOnce('source')
        .mockImplementationOnce(() => preference);
      const used = jest.fn(async (_id: string) => undefined);
      const tree = (site: 'nodeseek' | 'linuxdo') => (
        <StructuredReplyComposer
          actionBusy={false}
          content=""
          intent={{ kind: 'reply', site, topicId: 'mode' }}
          pendingNodeSeekPolls={[]}
          presentation="sheet"
          visible
          onSnapshot={jest.fn()}
          onUseLinuxDoTemplate={used}
        />
      );
      try {
        const view = await render(tree('nodeseek'));
        const webView = view.getByTestId('structured-composer-webview');
        await fireEvent(webView, 'loadEnd');
        const init = () => composerHostMessages(view).filter((entry) => entry.type === 'INIT');
        const first = init().at(-1)!;
        expect(first.payload.mode).toBe('source');
        await fireEvent(
          webView,
          'message',
          message('READY', { documentEpoch: first.payload.documentEpoch, revision: 0 })
        );
        await view.rerender(tree('linuxdo'));
        expect(init().filter((entry) => entry.payload.site === 'linuxdo')).toHaveLength(0);
        await fireEvent(
          webView,
          'message',
          message('REQUEST_HOST_ACTION', {
            documentEpoch: first.payload.documentEpoch,
            action: 'use-linuxdo-template',
            requestId: 'waiting',
            data: { id: 'old' }
          })
        );
        expect(used).not.toHaveBeenCalled();
        await act(() => {
          if (outcome === 'loaded') resolvePreference('rich');
          else rejectPreference(new Error('preference read unavailable'));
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
      const view = await render(
        <StructuredReplyComposer
          actionBusy={false}
          content=""
          initialMode="rich"
          intent={{ kind: 'reply', site: 'linuxdo', topicId: 'mode' }}
          pendingNodeSeekPolls={[]}
          presentation="sheet"
          visible
          onSnapshot={jest.fn()}
        />
      );
      const webView = view.getByTestId('structured-composer-webview');
      await fireEvent(webView, 'loadEnd');
      await fireEvent(webView, 'message', message('READY', { documentEpoch: 0, revision: 0 }));
      await fireEvent(
        webView,
        'message',
        message('STATE_CHANGED', {
          documentEpoch: 0,
          revision: 1,
          mode: 'source',
          isEmpty: false,
          canUndo: true,
          canRedo: false
        })
      );
      expect(write).toHaveBeenCalledWith('wz:composer:mode:linuxdo', 'source');
      expect(view.getByRole('tab', { name: '源码', selected: true })).toBeTruthy();
    } finally {
      write.mockRestore();
    }
  });

  it('settles both concurrent snapshot requests with their own responses even when the clock and entropy repeat', async () => {
    const ref = createRef<StructuredReplyComposerHandle>();
    const view = await render(
      <StructuredReplyComposer
        actionBusy={false}
        content=""
        initialMode="rich"
        intent={{ kind: 'reply', site: 'linuxdo', topicId: 'snapshots' }}
        pendingNodeSeekPolls={[]}
        presentation="sheet"
        visible
        ref={ref}
        onSnapshot={jest.fn()}
      />
    );
    const webView = view.getByTestId('structured-composer-webview');
    await fireEvent(webView, 'loadEnd');
    await fireEvent(webView, 'message', message('READY', { documentEpoch: 0, revision: 0 }));
    jest.useFakeTimers();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(1000);
    const random = jest.spyOn(Math, 'random').mockReturnValue(0.5);
    try {
      const results = Promise.allSettled([ref.current!.requestSnapshot(), ref.current!.requestSnapshot()]);
      const ids = composerHostMessages(view)
        .filter((entry) => entry.type === 'REQUEST_SNAPSHOT')
        .map((entry) => entry.payload.requestId);
      expect(ids).toHaveLength(2);
      for (const index of [1, 0]) {
        await fireEvent(
          webView,
          'message',
          message('SNAPSHOT', {
            documentEpoch: 0,
            requestId: ids[index],
            snapshot: {
              revision: 1,
              markdown: '快照',
              mode: 'rich',
              isEmpty: false,
              validationIssues: [],
              pendingNodeSeekPolls: []
            }
          })
        );
      }
      await act(() => jest.advanceTimersByTime(2000));
      expect((await results).map((result) => result.status)).toEqual(['fulfilled', 'fulfilled']);
      expect(new Set(ids).size).toBe(2);
    } finally {
      clock.mockRestore();
      random.mockRestore();
      jest.useRealTimers();
    }
  });

  it('runs a queued template action and displays an editor error only in their originating document', async () => {
    const used = jest.fn(async (_id: string) => undefined);
    const tree = (topicId: string) => (
      <StructuredReplyComposer
        actionBusy={false}
        content="正文"
        initialMode="rich"
        intent={{ kind: 'reply', site: 'linuxdo', topicId }}
        pendingNodeSeekPolls={[]}
        presentation="sheet"
        visible
        onSnapshot={jest.fn()}
        onUseLinuxDoTemplate={used}
      />
    );
    const view = await render(tree('1'));
    const webView = view.getByTestId('structured-composer-webview');
    await fireEvent(webView, 'loadEnd');
    await fireEvent(webView, 'message', message('READY', { documentEpoch: 0, revision: 0 }));
    await view.rerender(tree('2'));
    const epoch = composerHostMessages(view).findLast((entry) => entry.type === 'INIT')!.payload.documentEpoch;
    expect(epoch).toBeGreaterThan(0);
    await fireEvent(webView, 'message', message('READY', { documentEpoch: epoch, revision: 0 }));
    const action = { action: 'use-linuxdo-template', data: { id: 'template' }, requestId: 'from-first' };
    const error = { code: 'template-usage-failed', message: '旧文档模板失败', revision: 0 };
    // The first document also accepts the original wire format with no explicit epoch.
    await fireEvent(webView, 'message', message('REQUEST_HOST_ACTION', action));
    await fireEvent(webView, 'message', message('ERROR', error));
    await fireEvent(webView, 'message', message('REQUEST_HOST_ACTION', { ...action, documentEpoch: 0 }));
    await fireEvent(webView, 'message', message('ERROR', { ...error, documentEpoch: 0 }));
    expect(used).not.toHaveBeenCalled();
    expect(view.queryByText(error.message)).toBeNull();
    await fireEvent(
      webView,
      'message',
      message('REQUEST_HOST_ACTION', { ...action, requestId: 'current', documentEpoch: epoch })
    );
    await fireEvent(webView, 'message', message('ERROR', { ...error, documentEpoch: epoch }));
    expect(used).toHaveBeenCalledTimes(1);
    expect(used).toHaveBeenCalledWith('template');
    expect(view.getByText(error.message)).toBeTruthy();
  });

  it('exports only ordered chunks from the active edit without treating recovery text as a draft snapshot', async () => {
    const editRecoveryRef = createRef<() => Promise<string>>();
    const onSnapshot = jest.fn();
    const view = await render(
      <StructuredReplyComposer
        editRecoveryRef={editRecoveryRef}
        actionBusy={false}
        content="原正文"
        initialMode="source"
        intent={{ kind: 'edit-reply', site: 'nodeseek', topicId: '4', commentId: '2', sourceMarkdown: '原正文' }}
        pendingNodeSeekPolls={[]}
        presentation="sheet"
        visible
        onSnapshot={onSnapshot}
      />
    );
    const web = view.getByTestId('structured-composer-webview');
    expect(editRecoveryRef.current).toBeNull();
    await fireEvent(web, 'loadEnd');
    await fireEvent(web, 'message', message('READY', { documentEpoch: 0, revision: 0 }));
    const pending = editRecoveryRef.current!();
    const { requestId, documentEpoch } = composerHostMessages(view).findLast(
      (entry) => entry.type === 'REQUEST_EDIT_RECOVERY'
    )!.payload;
    const reply = (id: string, epoch: number, index: number, last: boolean, text: string) =>
      fireEvent(web, 'message', message('EDIT_RECOVERY', { requestId: id, documentEpoch: epoch, index, last, text }));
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
    const view = await render(
      <StructuredReplyComposer
        actionBusy={false}
        content={markdown}
        initialMode="source"
        intent={{ kind: 'reply', site: 'linuxdo', topicId: 'initial-dollars' }}
        pendingNodeSeekPolls={[]}
        presentation="sheet"
        visible
        onSnapshot={jest.fn()}
      />
    );
    const html: string = view.getByTestId('structured-composer-webview').props.source.html;
    const data = html.match(/id="composer-initial-document">([\s\S]*?)<\/script>/)?.[1];
    expect(JSON.parse(data ?? '')).toMatchObject({ payload: { markdown } });
  });

  it('updates and clears the NodeSeek member in the same ready editor document', async () => {
    const tree = (member?: string) => (
      <StructuredReplyComposer
        actionBusy={false}
        content="正文不变"
        initialMode="source"
        intent={{ kind: 'reply', site: 'nodeseek', topicId: 'member-switch' }}
        nodeSeekMemberId={member}
        pendingNodeSeekPolls={[]}
        presentation="sheet"
        visible
        onSnapshot={jest.fn()}
      />
    );
    const view = await render(tree('42'));
    const webView = view.getByTestId('structured-composer-webview');
    await fireEvent(webView, 'loadEnd');
    await fireEvent(webView, 'message', message('READY', { documentEpoch: 0, revision: 0 }));
    await view.rerender(tree('84'));
    await view.rerender(tree());

    expect(view.getByTestId('structured-composer-webview')).toBe(webView);
    expect(postedMessages(webView)).not.toContainEqual(expect.objectContaining({ type: 'INIT' }));
    expect(postedMessages(webView)).toEqual(
      expect.arrayContaining([
        { type: 'SET_NODESEEK_MEMBER', payload: { documentEpoch: 0, memberId: '84' } },
        { type: 'SET_NODESEEK_MEMBER', payload: { documentEpoch: 0, memberId: null } }
      ])
    );
  });

  it('keeps ready feedback while a replacement document waits for its own READY', async () => {
    jest.useFakeTimers();
    const ref = createRef<StructuredReplyComposerHandle>();
    const props = {
      actionBusy: false,
      content: '原正文',
      initialMode: 'rich' as const,
      intent: { kind: 'reply' as const, site: 'nodeseek' as const, topicId: 'retained-old' },
      pendingNodeSeekPolls: [],
      presentation: 'sheet' as const,
      visible: true,
      onSnapshot: jest.fn()
    };
    try {
      const view = await render(<StructuredReplyComposer {...props} ref={ref} />);
      const webView = view.getByTestId('structured-composer-webview');
      await fireEvent(webView, 'loadEnd');
      await fireEvent(webView, 'message', message('READY', { documentEpoch: 0, revision: 0 }));
      await view.rerender(
        <StructuredReplyComposer
          {...props}
          ref={ref}
          content="新正文"
          intent={{ ...props.intent, topicId: 'retained-new' }}
        />
      );
      const epoch = composerHostMessages(view).findLast((entry) => entry.type === 'INIT')!.payload.documentEpoch;
      expect(epoch).toBeGreaterThan(0);
      expect(view.queryByText('编辑器初始化中')).toBeNull();
      await expect(ref.current!.requestSnapshot()).rejects.toThrow('尚未就绪');
      await fireEvent(webView, 'message', message('READY', { documentEpoch: 0, revision: 0 }));
      await expect(ref.current!.requestSnapshot()).rejects.toThrow('尚未就绪');
      await act(() => jest.advanceTimersByTime(1501));
      expect(view.getByText('编辑器启动超时，可重载后继续')).toBeTruthy();
      expect(view.queryByText('编辑器初始化中')).toBeNull();
      await fireEvent(webView, 'message', message('READY', { documentEpoch: epoch, revision: 0 }));
      expect(view.queryByText('编辑器启动超时，可重载后继续')).toBeNull();
      const snapshot = ref.current!.requestSnapshot();
      const request = composerHostMessages(view).findLast((entry) => entry.type === 'REQUEST_SNAPSHOT')!;
      await fireEvent(
        webView,
        'message',
        message('SNAPSHOT', {
          documentEpoch: epoch,
          requestId: request.payload.requestId,
          snapshot: {
            revision: 0,
            markdown: '新正文',
            mode: 'rich',
            isEmpty: false,
            validationIssues: [],
            pendingNodeSeekPolls: []
          }
        })
      );
      await expect(snapshot).resolves.toMatchObject({ markdown: '新正文' });
    } finally {
      jest.useRealTimers();
    }
  });

  it.each(['background', 'inactive', 'hidden'] as const)(
    'preserves pending initialization through %s and keeps a foreground timeout',
    async (interruption) => {
      jest.useFakeTimers();
      const recordedEvents = captureDiagnosticEvents();
      const previous = jest.mocked(AppState.addEventListener).mock.calls.length;
      const tree = (visible: boolean) => (
        <StructuredReplyComposer
          actionBusy={false}
          content="保留本机草稿"
          initialMode="rich"
          intent={{ kind: 'reply', site: 'linuxdo', topicId: 'pending-init' }}
          pendingNodeSeekPolls={[]}
          presentation="sheet"
          visible={visible}
          onSnapshot={jest.fn()}
        />
      );
      try {
        const view = await render(tree(true));
        const webView = view.getByTestId('structured-composer-webview');
        await fireEvent(webView, 'loadEnd');
        await act(() => jest.advanceTimersByTime(800));
        const onAppState = jest
          .mocked(AppState.addEventListener)
          .mock.calls.slice(previous)
          .find(([event]) => event === 'change')?.[1];
        if (interruption === 'hidden') await view.rerender(tree(false));
        else await act(() => onAppState?.(interruption));
        await act(() => jest.advanceTimersByTime(5000));
        expect(view.queryByText('编辑器启动超时，可重载后继续')).toBeNull();
        expect(recordedEvents).not.toContainEqual(
          expect.objectContaining({ operation: 'composer-init', outcome: 'failure' })
        );
        if (interruption === 'hidden') await view.rerender(tree(true));
        else await act(() => onAppState?.('active'));
        await act(() => jest.advanceTimersByTime(1000));
        expect(view.queryByText('编辑器启动超时，可重载后继续')).toBeNull();
        expect(view.getByTestId('structured-composer-webview')).toBe(webView);
        await act(() => jest.advanceTimersByTime(501));
        expect(view.getByText('编辑器启动超时，可重载后继续')).toBeTruthy();
        await fireEvent(webView, 'message', message('READY', { documentEpoch: 0, revision: 0 }));
        expect(view.queryByText('编辑器启动超时，可重载后继续')).toBeNull();
        expect(webView.props.source.html).toContain('保留本机草稿');
        await view.unmount();
      } finally {
        jest.useRealTimers();
      }
    }
  );

  it('rejects a snapshot request immediately when the editor reports an oversized draft', async () => {
    const ref = createRef<StructuredReplyComposerHandle>();
    const view = await render(
      <StructuredReplyComposer
        ref={ref}
        actionBusy={false}
        content="保留正文"
        initialMode="source"
        intent={{ kind: 'reply', site: 'linuxdo', topicId: 'snapshot-error' }}
        pendingNodeSeekPolls={[]}
        presentation="sheet"
        visible
        onSnapshot={jest.fn()}
      />
    );
    const webView = view.getByTestId('structured-composer-webview');
    await fireEvent(webView, 'message', message('READY', { documentEpoch: 0, revision: 0 }));
    let settled = false;
    const requested = ref.current!.requestSnapshot().catch((error: Error) => {
      settled = true;
      return error.message;
    });
    const sent = webView.props.postMessageMock.mock.calls
      .map(([raw]: [string]) => JSON.parse(raw))
      .findLast((event: { type: string }) => event.type === 'REQUEST_SNAPSHOT');
    await fireEvent(
      webView,
      'message',
      message('ERROR', {
        documentEpoch: 0,
        requestId: 'expired-request',
        revision: 9,
        code: 'too-long',
        message: '迟到错误'
      })
    );
    expect(settled).toBe(false);
    expect(view.queryByText('迟到错误')).toBeNull();
    await fireEvent(
      webView,
      'message',
      message('ERROR', {
        documentEpoch: 0,
        requestId: sent.payload.requestId,
        revision: 1,
        code: 'too-long',
        message: '正文超过允许长度'
      })
    );
    expect(settled).toBe(true);
    expect(await requested).toBe('正文超过允许长度');
  });

  it.each(['success', 'reject', 'close-reopen', 'read-only-resume', 'missing-handoff'] as const)(
    'completes prepare-panel only after its current keyboard handoff: %s',
    async (outcome) => {
      const hidden = Promise.withResolvers<void>();
      const awaitKeyboardSettled = jest.fn(() => hidden.promise);
      const props = {
        actionBusy: false,
        content: '保留正文',
        initialMode: 'rich' as const,
        intent: { kind: 'reply' as const, site: 'linuxdo' as const, topicId: 'panel-handoff' },
        pendingNodeSeekPolls: [],
        presentation: 'sheet' as const,
        visible: true,
        onSnapshot: jest.fn(),
        awaitKeyboardSettled: outcome === 'missing-handoff' ? undefined : awaitKeyboardSettled
      };
      const view = await render(<StructuredReplyComposer {...props} />);
      const webView = view.getByTestId('structured-composer-webview');
      await fireEvent(webView, 'message', message('READY', { documentEpoch: 0, revision: 0 }));
      const results = () =>
        webView.props.postMessageMock.mock.calls
          .map(([raw]: [string]) => JSON.parse(raw))
          .filter(
            (event: { payload?: { name?: string; requestId?: string } }) =>
              event.payload?.name === 'host-action-result' && event.payload.requestId === 'panel-1'
          );
      await fireEvent(
        webView,
        'message',
        message('REQUEST_HOST_ACTION', { requestId: 'panel-1', action: 'prepare-panel', data: { documentEpoch: 0 } })
      );
      if (outcome !== 'missing-handoff') {
        expect(awaitKeyboardSettled).toHaveBeenCalledTimes(1);
        expect(results()).toHaveLength(0);
        if (outcome === 'close-reopen') {
          await view.rerender(<StructuredReplyComposer {...props} visible={false} />);
          await view.rerender(<StructuredReplyComposer {...props} />);
        } else if (outcome === 'read-only-resume') {
          await view.rerender(<StructuredReplyComposer {...props} readOnly />);
          await view.rerender(<StructuredReplyComposer {...props} />);
        }
        await act(async () => {
          if (outcome === 'reject') hidden.reject(new Error('keyboard unavailable'));
          else hidden.resolve();
        });
      }
      await waitFor(() => expect(results()).toHaveLength(1));
      if (outcome === 'success') expect(results()[0].payload.error).toBeUndefined();
      else expect(results()[0].payload.error).toEqual(expect.any(String));
      await view.unmount();
    }
  );

  it('discards a submission snapshot when the reply target changes on the same topic', async () => {
    const oldSubmit = jest.fn();
    const newSubmit = jest.fn();
    const props = {
      actionBusy: false,
      content: '待发送正文',
      initialMode: 'rich' as const,
      intent: { kind: 'reply' as const, site: 'yaohuo' as const, topicId: 'same-topic' },
      pendingNodeSeekPolls: [],
      presentation: 'sheet' as const,
      visible: true,
      onSnapshot: jest.fn()
    };
    const view = await render(<StructuredReplyComposer {...props} onSubmit={oldSubmit} />);
    const webView = view.getByTestId('structured-composer-webview');
    await fireEvent(webView, 'message', message('READY', { documentEpoch: 0, revision: 0 }));
    await fireEvent.press(view.getByLabelText('发送回复'));
    const request = composerHostMessages(view).findLast((entry) => entry.type === 'REQUEST_SNAPSHOT');
    if (!request) throw new Error('Expected a submission snapshot request');
    await view.rerender(
      <StructuredReplyComposer {...props} intent={{ ...props.intent, replyTo: { floor: 2 } }} onSubmit={newSubmit} />
    );
    await fireEvent(
      webView,
      'message',
      message('SNAPSHOT', {
        requestId: request.payload.requestId,
        documentEpoch: 0,
        snapshot: {
          revision: 1,
          markdown: '待发送正文',
          mode: 'rich',
          isEmpty: false,
          validationIssues: [],
          pendingNodeSeekPolls: []
        }
      })
    );
    expect(oldSubmit).not.toHaveBeenCalled();
    expect(newSubmit).not.toHaveBeenCalled();
    await view.unmount();
  });

  describe('Yaohuo reply attachment opening', () => {
    const props = {
      actionBusy: false,
      content: '待发送正文',
      initialMode: 'rich' as const,
      intent: { kind: 'reply' as const, site: 'yaohuo' as const, topicId: 'attachment-topic' },
      pendingNodeSeekPolls: [],
      presentation: 'sheet' as const,
      visible: true
    };

    async function enableToolbar(view: Awaited<ReturnType<typeof render>>) {
      const webView = view.getByTestId('structured-composer-webview');
      await fireEvent(webView, 'message', message('READY', { documentEpoch: 0, revision: 0 }));
      await fireEvent(
        webView,
        'message',
        message('TOOLBAR_STATE', {
          documentEpoch: 0,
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
        })
      );
      return webView;
    }

    it.each([true, false])(
      'opens the picker after the keyboard settles only while the editor owns it (%s)',
      async (visible) => {
        const hidden = Promise.withResolvers<void>();
        const onPickAttachment = jest.fn();
        const extra = { onPickAttachment, onSnapshot: jest.fn(), awaitKeyboardSettled: () => hidden.promise };
        const view = await render(<StructuredReplyComposer {...props} {...extra} />);
        const webView = await enableToolbar(view);
        try {
          await fireEvent.press(view.getByLabelText('添加附件'));
          expect(postedMessages(webView)).toContainEqual({ type: 'COMMAND', payload: { name: 'blur' } });
          expect(onPickAttachment).not.toHaveBeenCalled();
          expect(view.getByLabelText('发送回复')).toBeDisabled();
          if (!visible) await view.rerender(<StructuredReplyComposer {...props} {...extra} visible={false} />);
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
        const view = await render(
          <StructuredReplyComposer
            {...props}
            onSnapshot={jest.fn()}
            onSubmit={onSubmit}
            onPickAttachment={onPickAttachment}
            onUploadImage={async () => undefined}
            onUploadVideo={async () => undefined}
            awaitKeyboardSettled={async () => undefined}
          />
        );
        try {
          const webView = await enableToolbar(view);
          const submit = view.getByLabelText('发送回复').props.onClick;
          const attachment = view.getByLabelText('添加附件').props.onClick;
          const image = view.getByLabelText('图片').props.onClick;
          await act(() => {
            const press = { target: 1, currentTarget: 1, nativeEvent: {} };
            submit(press);
            attachment(press);
            image(press);
          });
          await fireEvent(
            webView,
            'message',
            message('REQUEST_HOST_ACTION', {
              requestId: 'queued-media',
              action,
              data: { documentEpoch: 0, uploadId: 'queued-upload' }
            })
          );
          expect(onPickAttachment).not.toHaveBeenCalled();
          const posted = postedMessages(webView);
          expect(posted).not.toContainEqual({
            type: 'COMMAND',
            payload: { name: 'toolbar-action', documentEpoch: 0, action: 'upload-image' }
          });
          expect(posted).not.toContainEqual({
            type: 'COMMAND',
            payload: { name: 'begin-image-upload', documentEpoch: 0, uploadId: 'queued-upload' }
          });
          expect(posted).toContainEqual({
            type: 'COMMAND',
            payload: { name: 'host-action-result', requestId: 'queued-media', error: '正在准备选择，请稍候' }
          });
          const request = composerHostMessages(view).findLast((entry) => entry.type === 'REQUEST_SNAPSHOT')!;
          const snapshot = {
            revision: 1,
            markdown: props.content,
            mode: props.initialMode,
            isEmpty: false,
            validationIssues: [],
            pendingNodeSeekPolls: []
          };
          await fireEvent(
            webView,
            'message',
            message('SNAPSHOT', { documentEpoch: 0, requestId: request.payload.requestId, snapshot })
          );
          expect(onSubmit).toHaveBeenCalledTimes(1);
          expect(onSubmit).toHaveBeenCalledWith(snapshot, expect.any(Function));
        } finally {
          await view.unmount();
        }
      }
    );
  });

  it('keeps editing tools beside the native footer and sends actions without moving editor focus', async () => {
    const props = {
      actionBusy: false,
      content: '保留正文和选区',
      initialMode: 'rich' as const,
      intent: { kind: 'reply' as const, site: 'nodeseek' as const, topicId: 'native-tools' },
      pendingNodeSeekPolls: [],
      presentation: 'fullscreen' as const,
      visible: true,
      onSnapshot: jest.fn()
    };
    const view = await render(<StructuredReplyComposer {...props} />);
    const webView = view.getByTestId('structured-composer-webview');
    const source = webView.props.source;
    const state = {
      blockquote: false,
      bold: true,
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
    };
    await fireEvent(webView, 'message', message('READY', { documentEpoch: 0, revision: 0 }));
    await fireEvent(webView, 'message', message('TOOLBAR_STATE', { documentEpoch: 0, state }));
    expect(view.getByTestId('composer-toolbar')).toBeOnTheScreen();
    const focusCalls = webView.props.requestFocusMock.mock.calls.length;
    await fireEvent.press(view.getByLabelText('粗体'));
    expect(webView.props.postMessageMock).toHaveBeenCalledWith(
      JSON.stringify({
        type: 'COMMAND',
        payload: { name: 'toolbar-action', documentEpoch: 0, action: 'bold' }
      })
    );
    expect(webView.props.requestFocusMock).toHaveBeenCalledTimes(focusCalls);
    expect(view.getByTestId('structured-composer-webview').props.source).toBe(source);
    await fireEvent(
      webView,
      'message',
      message('TOOLBAR_STATE', { documentEpoch: 99, state: { ...state, imageBusy: true } })
    );
    expect(view.getByLabelText('图片')).not.toBeDisabled();
    await view.rerender(<StructuredReplyComposer {...props} actionBusy />);
    expect(view.getByLabelText('粗体')).toBeDisabled();
    await view.rerender(<StructuredReplyComposer {...props} readOnly />);
    expect(view.queryByTestId('composer-toolbar')).toBeNull();
    await view.unmount();
  });

  it('blocks Send while an image is handing off its keyboard', async () => {
    const hidden = Promise.withResolvers<void>();
    const onSubmit = jest.fn();
    const view = await render(
      <StructuredReplyComposer
        actionBusy={false}
        content="待发送正文"
        initialMode="rich"
        intent={{ kind: 'reply', site: 'linuxdo', topicId: 'handoff' }}
        pendingNodeSeekPolls={[]}
        presentation="sheet"
        visible
        submitLabel="发送回复"
        onSnapshot={jest.fn()}
        onSubmit={onSubmit}
        onUploadImage={async () => undefined}
        awaitKeyboardSettled={() => hidden.promise}
      />
    );
    try {
      const webView = view.getByTestId('structured-composer-webview');
      await fireEvent(webView, 'loadEnd');
      await fireEvent(webView, 'message', message('READY', { documentEpoch: 0, revision: 0 }));
      const request = message('REQUEST_HOST_ACTION', {
        requestId: 'upload-1',
        action: 'upload-image',
        data: { uploadId: 'upload-anchor', documentEpoch: 0 }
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
    const props = {
      actionBusy: false,
      content: '保留正文',
      initialMode: 'rich' as const,
      intent: { kind: 'create-topic' as const, site: 'linuxdo' as const, draftId: 'return-draft' },
      pendingNodeSeekPolls: [],
      presentation: 'embedded' as const,
      visible: true,
      onReturnToEditor,
      onSnapshot: jest.fn()
    };
    const view = await render(<StructuredReplyComposer {...props} />);
    const webView = view.getByTestId('structured-composer-webview');
    const returnToBody = async (documentEpoch = 0) =>
      fireEvent(webView, 'message', message('RETURN_TO_EDITOR', { documentEpoch }));
    await returnToBody();
    await fireEvent(webView, 'message', message('READY', { documentEpoch: 0, revision: 0 }));
    await returnToBody(99);
    await view.rerender(<StructuredReplyComposer {...props} visible={false} />);
    await returnToBody();
    await view.rerender(<StructuredReplyComposer {...props} readOnly />);
    await returnToBody();
    await view.rerender(<StructuredReplyComposer {...props} dismissPanels />);
    await returnToBody();
    expect(onReturnToEditor).not.toHaveBeenCalled();
    expect(webView.props.requestFocusMock).not.toHaveBeenCalled();
    await view.rerender(<StructuredReplyComposer {...props} />);
    await returnToBody();
    expect(onReturnToEditor).toHaveBeenCalledTimes(1);
    expect(webView.props.requestFocusMock).toHaveBeenCalledTimes(1);
  });

  it('consumes each focus request once and waits for a writable editor for a new request', async () => {
    const props = {
      actionBusy: false,
      content: '保留正文和光标',
      initialMode: 'rich' as const,
      intent: { kind: 'create-topic' as const, site: 'linuxdo' as const, draftId: 'focus-draft' },
      pendingNodeSeekPolls: [],
      presentation: 'embedded' as const,
      visible: true,
      onSnapshot: jest.fn()
    };
    const view = await render(<StructuredReplyComposer {...props} focusSignal={1} />);
    const webView = view.getByTestId('structured-composer-webview');
    const source = webView.props.source;
    const postMessage = webView.props.postMessageMock;
    const requestFocus = webView.props.requestFocusMock;
    expect(requestFocus).not.toHaveBeenCalled();
    await fireEvent(webView, 'message', message('READY', { documentEpoch: 0, revision: 0 }));
    expect(requestFocus).toHaveBeenCalledTimes(1);

    // Preview and submitting change readOnly without requesting focus again.
    await view.rerender(<StructuredReplyComposer {...props} focusSignal={1} readOnly />);
    await view.rerender(<StructuredReplyComposer {...props} focusSignal={1} />);
    expect(requestFocus).toHaveBeenCalledTimes(1);

    await view.rerender(<StructuredReplyComposer {...props} focusSignal={2} readOnly />);
    expect(requestFocus).toHaveBeenCalledTimes(1);
    await view.rerender(<StructuredReplyComposer {...props} focusSignal={2} />);
    expect(requestFocus).toHaveBeenCalledTimes(2);
    expect(view.getByTestId('structured-composer-webview').props.postMessageMock).toBe(postMessage);
    expect(view.getByTestId('structured-composer-webview').props.source).toBe(source);
    const messages = postMessage.mock.calls.map(([raw]: [string]) => JSON.parse(raw));
    expect(messages.filter((entry: { type: string }) => entry.type === 'INIT')).toHaveLength(0);
    expect(
      messages.filter((entry: { type: string; payload: { name?: string } }) => entry.payload.name === 'focus')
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
    const view = await render(
      <StructuredReplyComposer
        actionBusy={false}
        content="正文"
        initialMode="rich"
        intent={{ kind: 'reply', site: 'nodeseek', topicId: 'same-epoch' }}
        pendingNodeSeekPolls={[]}
        presentation="sheet"
        visible
        onSnapshot={jest.fn()}
        onSubmit={onSubmit}
      />
    );
    const webView = view.getByTestId('structured-composer-webview');
    const requests = () =>
      postedMessages(webView).filter((entry: { type: string }) => entry.type === 'REQUEST_SNAPSHOT');
    const answer = async () => {
      const request = requests().at(-1);
      if (!request || request.type !== 'REQUEST_SNAPSHOT') throw new Error('No current snapshot request');
      await fireEvent(
        webView,
        'message',
        message('SNAPSHOT', {
          documentEpoch: 0,
          requestId: request.payload.requestId,
          snapshot: {
            revision: 1,
            markdown: '正文',
            mode: 'rich',
            isEmpty: false,
            validationIssues: [],
            pendingNodeSeekPolls: []
          }
        })
      );
    };
    let retained: Promise<boolean> | undefined;
    try {
      await fireEvent(webView, 'loadEnd');
      await fireEvent(webView, 'message', message('READY', { documentEpoch: 0, revision: 0 }));
      await fireEvent.press(view.getByLabelText('发送回复'));
      await answer();
      await waitFor(() => expect(view.getByLabelText('发送回复').props.accessibilityState.disabled).toBe(false));
      await fireEvent.press(view.getByLabelText('发送回复'));
      await answer();
      expect(onSubmit).toHaveBeenCalledTimes(2);
      const settlePrevious = previousSettlement;
      if (!settlePrevious) throw new Error('Submission did not expose its settlement capability');
      const complete = jest.fn(() => true);
      const before = requests().length;
      await act(() => {
        retained = settlePrevious(complete);
      });
      // Drain the old implementation's unexpected protocol request too, so RED cannot leave a timer behind.
      if (requests().length > before) await answer();
      expect(await retained).toBe(false);
      expect(complete).not.toHaveBeenCalled();
      expect(requests()).toHaveLength(before);
      expect(view.getByLabelText('发送回复').props.accessibilityState.disabled).toBe(true);
    } finally {
      await act(async () => {
        current.resolve();
        await retained;
      });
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
    const props = {
      actionBusy: false,
      content: '原正文',
      initialMode: 'rich' as const,
      intent: { kind: 'reply' as const, site: 'nodeseek' as const, topicId: 'old' },
      pendingNodeSeekPolls: [],
      presentation: 'sheet' as const,
      visible: true,
      onSnapshot: jest.fn(),
      onSubmit
    };
    const view = await render(<StructuredReplyComposer {...props} />);
    const webView = view.getByTestId('structured-composer-webview');
    const messages = () => postedMessages(webView);
    const answer = async (documentEpoch: number, markdown: string) => {
      const request = messages().findLast((entry: { type: string }) => entry.type === 'REQUEST_SNAPSHOT');
      await fireEvent(
        webView,
        'message',
        message('SNAPSHOT', {
          documentEpoch,
          requestId: request.payload.requestId,
          snapshot: {
            revision: 1,
            markdown,
            mode: 'rich',
            isEmpty: false,
            validationIssues: [],
            pendingNodeSeekPolls: []
          }
        })
      );
    };
    try {
      await fireEvent(webView, 'loadEnd');
      await fireEvent(webView, 'message', message('READY', { documentEpoch: 0, revision: 0 }));
      await fireEvent.press(view.getByLabelText('发送回复'));
      await answer(0, '原正文');
      expect(onSubmit).toHaveBeenCalledTimes(1);

      await view.rerender(
        <StructuredReplyComposer {...props} content="新正文" intent={{ ...props.intent, topicId: 'new' }} />
      );
      const documentEpoch = messages().findLast((entry: { type: string }) => entry.type === 'INIT').payload
        .documentEpoch;
      await fireEvent(webView, 'message', message('READY', { documentEpoch, revision: 0 }));
      await fireEvent.press(view.getByLabelText('发送回复'));
      await act(async () => previous.reject(new Error('旧提交失败')));
      expect(view.queryByText('旧提交失败')).toBeNull();
      expect(view.getByLabelText('发送回复').props.accessibilityState.disabled).toBe(true);
      await fireEvent.press(view.getByLabelText('发送回复'));
      expect(messages().filter((entry: { type: string }) => entry.type === 'REQUEST_SNAPSHOT')).toHaveLength(2);
      await answer(documentEpoch, '新正文');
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
      const props = {
        actionBusy: false,
        content: '保留正文',
        initialMode: 'rich' as const,
        intent: { kind: 'reply' as const, site: 'nodeseek' as const, topicId: '123' },
        pendingNodeSeekPolls: [],
        visible: true,
        onPresentationChange,
        onSnapshot: jest.fn()
      };
      const view = await render(<StructuredReplyComposer {...props} presentation={initialPresentation} />);
      const webView = view.getByTestId('structured-composer-webview');
      const source = webView.props.source;
      const postMessage = webView.props.postMessageMock;
      await fireEvent(webView, 'message', message('PANEL_CHANGED', { documentEpoch: 0, open: true, layout: 'form' }));
      expect(onPresentationChange).toHaveBeenLastCalledWith('fullscreen');
      expect(view.queryByTestId('structured-composer-header')).toBeNull();
      expect(view.queryByTestId('structured-composer-footer')).toBeNull();
      await view.rerender(<StructuredReplyComposer {...props} presentation="fullscreen" />);
      await fireEvent(webView, 'message', message('PANEL_CHANGED', { documentEpoch: 0, open: false }));
      expect(onPresentationChange).toHaveBeenLastCalledWith(initialPresentation);
      await view.rerender(<StructuredReplyComposer {...props} presentation={initialPresentation} />);
      await fireEvent(webView, 'message', message('PANEL_CHANGED', { documentEpoch: 0, open: true, layout: 'form' }));
      await view.rerender(<StructuredReplyComposer {...props} presentation="fullscreen" />);
      // The native sheet handles Android Back by leaving fullscreen first.
      await view.rerender(<StructuredReplyComposer {...props} presentation="sheet" />);
      expect(webView.props.postMessageMock).toHaveBeenLastCalledWith(
        JSON.stringify({ type: 'COMMAND', payload: { name: 'blur' } })
      );
      await fireEvent(webView, 'message', message('PANEL_CHANGED', { documentEpoch: 0, open: false }));
      expect(onPresentationChange).toHaveBeenLastCalledWith('sheet');
      expect(view.getByTestId('structured-composer-header')).toBeTruthy();
      expect(view.getByTestId('structured-composer-footer')).toBeTruthy();
      expect(view.getByTestId('structured-composer-webview').props.postMessageMock).toBe(postMessage);
      expect(view.getByTestId('structured-composer-webview').props.source).toBe(source);
      expect(postMessage.mock.calls.map(([raw]: [string]) => JSON.parse(raw).type)).not.toContain('INIT');
    }
  );
  it.each(['sheet', 'fullscreen'] as const)(
    'gives expressions the %s composer space and restores controls without reloading the draft',
    async (presentation) => {
      const onPresentationChange = jest.fn();
      const view = await render(
        <StructuredReplyComposer
          actionBusy={false}
          content="保留正文"
          initialMode="rich"
          intent={{ kind: 'reply', site: 'nodeseek', topicId: 'expressions' }}
          pendingNodeSeekPolls={[]}
          presentation={presentation}
          visible
          onPresentationChange={onPresentationChange}
          onSnapshot={jest.fn()}
        />
      );
      const webView = view.getByTestId('structured-composer-webview');
      const source = webView.props.source;
      await fireEvent(
        webView,
        'message',
        message('PANEL_CHANGED', { documentEpoch: 0, open: true, layout: 'expression' })
      );
      expect(view.getByTestId('structured-composer-header')).toBeTruthy();
      expect(view.queryByTestId('structured-composer-footer')).toBeNull();
      expect(view.queryByLabelText('表情')).toBeNull();
      expect(onPresentationChange).not.toHaveBeenCalled();
      await fireEvent(webView, 'message', message('PANEL_CHANGED', { documentEpoch: 0, open: false }));
      expect(view.getByTestId('structured-composer-footer')).toBeTruthy();
      expect(view.getByLabelText('表情')).toBeTruthy();
      expect(webView.props.source).toBe(source);
      expect(onPresentationChange).not.toHaveBeenCalled();
    }
  );
  it('restores the initial draft before loadEnd and keeps the HTML stable while editing', async () => {
    const content = '已恢复的草稿 </script><script>window.unexpected=true</script>';
    const props = {
      actionBusy: false,
      content,
      initialMode: 'rich' as const,
      intent: { kind: 'create-topic' as const, site: 'linuxdo' as const, draftId: 'entry-draft' },
      pendingNodeSeekPolls: [],
      presentation: 'embedded' as const,
      visible: true,
      onSnapshot: jest.fn()
    };
    const view = await render(<StructuredReplyComposer {...props} />);
    const webView = view.getByTestId('structured-composer-webview');
    const inits = () =>
      webView.props.postMessageMock.mock.calls
        .map(([raw]: [string]) => JSON.parse(raw))
        .filter((entry: { type: string }) => entry.type === 'INIT');
    const source = webView.props.source;
    const serialized = source.html.match(/id="composer-initial-document">(.*?)<\/script>/s)?.[1];
    expect(JSON.parse(serialized)).toEqual(
      expect.objectContaining({ payload: expect.objectContaining({ documentEpoch: 0, markdown: content }) })
    );
    expect(serialized).not.toContain('<');
    await fireEvent(webView, 'message', message('READY', { documentEpoch: 0, revision: 0 }));
    await fireEvent(webView, 'loadEnd');
    expect(inits()).toHaveLength(0);
    await view.rerender(<StructuredReplyComposer {...props} content="后续修改" />);
    expect(webView.props.source).toBe(source);
    expect(inits()).toEqual([
      expect.objectContaining({ payload: expect.objectContaining({ documentEpoch: 1, markdown: '后续修改' }) })
    ]);
  });

  it('reloads the current draft without replaying the document captured when the page opened', async () => {
    const ref = createRef<StructuredReplyComposerHandle>();
    const props = {
      actionBusy: false,
      initialMode: 'rich' as const,
      intent: { kind: 'create-topic' as const, site: 'linuxdo' as const, draftId: 'reload-draft' },
      pendingNodeSeekPolls: [],
      presentation: 'embedded' as const,
      visible: true,
      onSnapshot: jest.fn()
    };
    const view = await render(<StructuredReplyComposer {...props} ref={ref} content="打开时的正文" />);
    const first = view.getByTestId('structured-composer-webview');
    await fireEvent(first, 'message', message('READY', { documentEpoch: 0, revision: 0 }));
    await view.rerender(<StructuredReplyComposer {...props} ref={ref} content="最新的正文" />);
    await fireEvent(first, 'message', message('READY', { documentEpoch: 1, revision: 0 }));
    await fireEvent(first, 'renderProcessGone');
    await fireEvent.press(view.getByText('重载编辑器'));
    const reloaded = view.getByTestId('structured-composer-webview');
    expect(reloaded.props.source.html).not.toContain('id="composer-initial-document"');
    await fireEvent(reloaded, 'message', message('READY', { documentEpoch: 0, revision: 0 }));
    await expect(ref.current!.requestSnapshot()).rejects.toThrow('尚未就绪');
    await fireEvent(reloaded, 'loadEnd');
    const init = reloaded.props.postMessageMock.mock.calls
      .map(([raw]: [string]) => JSON.parse(raw))
      .find((event: { type: string }) => event.type === 'INIT');
    expect(init.payload.markdown).toBe('最新的正文');
    expect(init.payload.documentEpoch).toBeGreaterThan(1);
  });

  it('acknowledges native upload placeholders without focusing and rejects a replaced document', async () => {
    const ref = createRef<StructuredReplyComposerHandle>();
    const props = {
      actionBusy: false,
      content: 'IME末字',
      initialMode: 'rich' as const,
      intent: { kind: 'create-topic' as const, site: 'linuxdo' as const, draftId: 'upload-draft' },
      pendingNodeSeekPolls: [],
      presentation: 'embedded' as const,
      visible: true,
      onSnapshot: jest.fn()
    };
    const view = await render(<StructuredReplyComposer ref={ref} {...props} />);
    const webView = view.getByTestId('structured-composer-webview');
    await fireEvent(webView, 'loadEnd');
    await fireEvent(webView, 'message', message('READY', { documentEpoch: 0, revision: 0 }));
    const messages = () => postedMessages(webView);
    const acknowledge = async (markdown = props.content) => {
      const command = messages().at(-1).payload;
      await fireEvent(
        webView,
        'message',
        message('UPLOAD_COMMAND_RESULT', {
          uploadId: command.uploadId,
          documentEpoch: command.documentEpoch,
          command: command.name,
          accepted: true
        })
      );
      const request = messages().findLast((entry: { type: string }) => entry.type === 'REQUEST_SNAPSHOT');
      await fireEvent(
        webView,
        'message',
        message('SNAPSHOT', {
          documentEpoch: 0,
          requestId: request.payload.requestId,
          snapshot: {
            revision: 1,
            markdown,
            mode: 'rich',
            isEmpty: false,
            validationIssues: [],
            pendingNodeSeekPolls: []
          }
        })
      );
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
    let finish!: Promise<void>;
    await act(() => {
      finish = ref.current!.finishImageUpload(id, '![图片](https://example.com/a.png)');
    });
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
    await fireEvent(
      webView,
      'message',
      message('UPLOAD_COMMAND_RESULT', {
        uploadId: refusedCommand.uploadId,
        documentEpoch: 0,
        command: 'begin-image-upload',
        accepted: false
      })
    );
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
    await view.rerender(<StructuredReplyComposer ref={ref} {...props} content="另一个草稿" />);
    await expect(ref.current!.finishImageUpload(stale, '不能插入')).rejects.toThrow('编辑文档已变化');
  });

  it.each(['yaohuo', 'nodeseek', 'linuxdo'] as const)(
    'routes %s progress and cancellation only through the reply upload anchor',
    async (site) => {
      const upload = Promise.withResolvers<undefined>();
      const onUploadImage = jest.fn(() => upload.promise);
      const onCancelUpload = jest.fn();
      const progress = { phase: 'uploading' as const, fraction: 0.25, indeterminate: false };
      const tree = (showProgress: boolean) => (
        <StructuredReplyComposer
          actionBusy={showProgress}
          content="保留正文"
          initialMode="rich"
          intent={{ kind: 'reply', site, topicId: 'upload-progress' }}
          pendingNodeSeekPolls={[]}
          presentation="sheet"
          visible
          uploadProgress={showProgress ? progress : undefined}
          onUploadImage={onUploadImage}
          onCancelUpload={onCancelUpload}
          onSnapshot={() => {}}
          awaitKeyboardSettled={async () => {}}
        />
      );
      const view = await render(tree(false));
      const webView = view.getByTestId('structured-composer-webview');
      await fireEvent(webView, 'loadEnd');
      await fireEvent(webView, 'message', message('READY', { documentEpoch: 0, revision: 0 }));
      await fireEvent(
        webView,
        'message',
        message('REQUEST_HOST_ACTION', {
          requestId: 'file-chooser',
          action: 'upload-image',
          data: { uploadId: 'live-anchor', documentEpoch: 0 }
        })
      );
      await fireEvent(
        webView,
        'message',
        message('UPLOAD_COMMAND_RESULT', {
          command: 'begin-image-upload',
          uploadId: 'live-anchor',
          documentEpoch: 0,
          accepted: true
        })
      );
      await waitFor(() => expect(onUploadImage).toHaveBeenCalledTimes(1));
      await view.rerender(tree(true));
      const feedback = postedMessages(webView).findLast(
        (entry: { payload?: { name?: string } }) => entry.payload?.name === 'upload-feedback'
      );
      expect(feedback?.payload).toMatchObject({ fraction: 0.25, uploadId: 'live-anchor' });
      expect(view.queryByLabelText('上传进度')).toBeNull();
      expect(view.queryByLabelText('取消上传')).toBeNull();
      expect(view.getByLabelText('发送回复').props.accessibilityState.busy).toBe(false);
      await fireEvent(
        webView,
        'message',
        message('REQUEST_HOST_ACTION', {
          requestId: 'stale-cancel',
          action: 'cancel-upload',
          data: { uploadId: 'old-anchor' }
        })
      );
      expect(onCancelUpload).not.toHaveBeenCalled();
      await fireEvent(
        webView,
        'message',
        message('REQUEST_HOST_ACTION', {
          requestId: 'cancel',
          action: 'cancel-upload',
          data: { uploadId: 'live-anchor' }
        })
      );
      expect(onCancelUpload).toHaveBeenCalledTimes(1);
      await view.rerender(tree(false));
      await act(() => upload.resolve(undefined));
    }
  );
  it.each(['timeout', 'rejected'] as const)(
    'releases an upload after its finish acknowledgement is %s',
    async (failure) => {
      const ref = createRef<StructuredReplyComposerHandle>();
      const view = await render(
        <StructuredReplyComposer
          ref={ref}
          actionBusy={false}
          content="正文"
          initialMode="rich"
          intent={{ kind: 'create-topic', site: 'linuxdo', draftId: 'upload-recovery' }}
          pendingNodeSeekPolls={[]}
          presentation="embedded"
          visible
          onSnapshot={jest.fn()}
        />
      );
      const webView = view.getByTestId('structured-composer-webview');
      await fireEvent(webView, 'message', message('READY', { documentEpoch: 0, revision: 0 }));
      const messages = () => postedMessages(webView);
      const acknowledge = (command: { uploadId: string; name: string }, accepted = true) =>
        fireEvent(
          webView,
          'message',
          message('UPLOAD_COMMAND_RESULT', {
            uploadId: command.uploadId,
            documentEpoch: 0,
            command: command.name,
            accepted
          })
        );
      const begin = async (beforeAcknowledge?: () => Promise<void>) => {
        let pending!: Promise<string>;
        await act(() => {
          pending = ref.current!.beginImageUpload();
        });
        await beforeAcknowledge?.();
        await acknowledge(messages().at(-1).payload);
        const request = messages().findLast((entry: { type: string }) => entry.type === 'REQUEST_SNAPSHOT');
        await fireEvent(
          webView,
          'message',
          message('SNAPSHOT', {
            documentEpoch: 0,
            requestId: request.payload.requestId,
            snapshot: {
              revision: 1,
              markdown: '正文',
              mode: 'rich',
              isEmpty: false,
              validationIssues: [],
              pendingNodeSeekPolls: []
            }
          })
        );
        return pending;
      };
      const id = await begin();
      let finishing!: Promise<void>;
      await act(() => {
        finishing = ref.current!.finishImageUpload(id, '![图片](https://example.com/a.png)');
      });
      const command = messages().at(-1).payload;
      const failed = expect(finishing).rejects.toThrow(failure === 'timeout' ? '未确认' : '未接受');
      if (failure === 'rejected') await acknowledge(command, false);
      await act(async () => {
        await failed;
      });
      // The first finish may already have inserted the image; cleanup must never resend the markup.
      await act(async () => {
        await ref.current!.finishImageUpload(id).catch(() => undefined);
      });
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

  it.each(['create-topic', 'reply'] as const)(
    'keeps %s snapshot ownership explicit across native picker backgrounding',
    async (kind) => {
      const previousSubscriptions = jest.mocked(AppState.addEventListener).mock.calls.length;
      const ref = createRef<StructuredReplyComposerHandle>();
      const view = await render(
        <StructuredReplyComposer
          ref={ref}
          actionBusy={false}
          content="正文"
          intent={
            kind === 'create-topic'
              ? { kind, site: 'nodeseek', draftId: 'picker-draft' }
              : { kind, site: 'nodeseek', topicId: '42' }
          }
          pendingNodeSeekPolls={[]}
          presentation="embedded"
          visible
          onSnapshot={jest.fn()}
        />
      );
      const webView = view.getByTestId('structured-composer-webview');
      await fireEvent(webView, 'loadEnd');
      await fireEvent(webView, 'message', message('READY', { documentEpoch: 0, revision: 0 }));
      const onAppState = jest
        .mocked(AppState.addEventListener)
        .mock.calls.slice(previousSubscriptions)
        .findLast(([event]) => event === 'change')?.[1];
      expect(onAppState).toBeDefined();
      const requests = () =>
        webView.props.postMessageMock.mock.calls
          .map(([raw]: [string]) => JSON.parse(raw))
          .filter((event: { type: string }) => event.type === 'REQUEST_SNAPSHOT');
      await act(() => onAppState?.('background'));
      expect(requests()).toHaveLength(kind === 'create-topic' ? 0 : 1);
      await act(() => onAppState?.('active'));
      let pending!: ReturnType<StructuredReplyComposerHandle['requestSnapshot']>;
      await act(() => {
        pending = ref.current!.requestSnapshot();
      });
      const snapshot = {
        revision: 1,
        markdown: '最新正文',
        mode: 'rich',
        isEmpty: false,
        validationIssues: [],
        pendingNodeSeekPolls: []
      };
      for (const request of requests()) {
        await fireEvent(
          webView,
          'message',
          message('SNAPSHOT', { documentEpoch: 0, requestId: request.payload.requestId, snapshot })
        );
      }
      await expect(pending).resolves.toEqual(snapshot);
    }
  );

  it('replaces consecutive category templates in a topic draft without appending either template', async () => {
    const props = {
      actionBusy: false,
      initialMode: 'source' as const,
      intent: { kind: 'create-topic' as const, site: 'linuxdo' as const, draftId: 'draft-templates' },
      pendingNodeSeekPolls: [],
      presentation: 'embedded' as const,
      visible: true,
      onSnapshot: jest.fn()
    };
    const view = await render(<StructuredReplyComposer {...props} content="模板甲" />);
    const webView = view.getByTestId('structured-composer-webview');
    await fireEvent(webView, 'loadEnd');
    await fireEvent(webView, 'message', message('READY', { documentEpoch: 0, revision: 0 }));
    await view.rerender(<StructuredReplyComposer {...props} content="模板乙" />);
    await fireEvent(webView, 'message', message('READY', { documentEpoch: 1, revision: 0 }));
    await view.rerender(<StructuredReplyComposer {...props} content="模板乙新增要求" />);
    const messages = postedMessages(webView);
    expect(
      messages
        .filter((event: { type: string }) => event.type === 'INIT')
        .map((event: { payload: { markdown: string } }) => event.payload.markdown)
    ).toEqual(['模板乙', '模板乙新增要求']);
    expect(
      messages.some(
        (event: { type: string; payload: { name?: string } }) =>
          event.type === 'COMMAND' && event.payload.name === 'insert-markdown'
      )
    ).toBe(false);
  });
  it('restores an embedded topic draft and inserts attachments through the current selection', async () => {
    const ref = createRef<StructuredReplyComposerHandle>();
    const props = {
      actionBusy: false,
      content: '正文',
      initialMode: 'source' as const,
      intent: { kind: 'create-topic' as const, site: 'linuxdo' as const, draftId: 'draft-1' },
      pendingNodeSeekPolls: [],
      presentation: 'embedded' as const,
      footerActions: <Text>页面媒体操作</Text>,
      visible: true,
      onTogglePreview: jest.fn(),
      onPanelChange: jest.fn(),
      onSnapshot: jest.fn()
    };
    const view = await render(<StructuredReplyComposer ref={ref} {...props} />);
    expect(view.queryByLabelText('发送回复')).toBeNull();
    expect(view.queryByLabelText('收起回复')).toBeNull();
    expect(view.queryByLabelText('全屏')).toBeNull();
    expect(view.queryByTestId('structured-composer-header')).toBeNull();
    expect(view.queryByTestId('structured-composer-footer')).toBeNull();
    expect(view.queryByLabelText('源码')).toBeNull();
    const webView = view.getByTestId('structured-composer-webview');
    const messages = () => postedMessages(webView);
    await fireEvent(webView, 'loadEnd');
    expect(JSON.parse(webView.props.source.html.match(/id="composer-initial-document">(.*?)<\/script>/s)?.[1])).toEqual(
      expect.objectContaining({
        type: 'INIT',
        payload: expect.objectContaining({ intentKind: 'create-topic', mode: 'source' })
      })
    );
    await fireEvent(webView, 'message', message('READY', { documentEpoch: 0, revision: 0 }));
    await fireEvent(webView, 'message', message('PANEL_CHANGED', { documentEpoch: 0, open: true }));
    expect(props.onPanelChange).toHaveBeenLastCalledWith(true);
    await fireEvent(webView, 'message', message('PANEL_CHANGED', { documentEpoch: 99, open: false }));
    expect(props.onPanelChange).toHaveBeenCalledTimes(1);
    await fireEvent(
      webView,
      'message',
      message('REQUEST_HOST_ACTION', { requestId: 'preview', action: 'preview-topic' })
    );
    expect(props.onTogglePreview).toHaveBeenCalledTimes(1);
    let inserted: Promise<void>;
    await act(() => {
      inserted = ref.current!.insertMarkup('[附件](https://example.com/a.pdf)');
    });
    const request = messages().findLast((entry: { type: string }) => entry.type === 'REQUEST_SNAPSHOT');
    expect(messages()).toContainEqual({
      type: 'COMMAND',
      payload: { name: 'insert-markdown', markdown: '[附件](https://example.com/a.pdf)' }
    });
    await fireEvent(
      webView,
      'message',
      message('SNAPSHOT', {
        documentEpoch: 0,
        requestId: request.payload.requestId,
        snapshot: {
          revision: 1,
          markdown: '正文[附件](https://example.com/a.pdf)',
          mode: 'source',
          isEmpty: false,
          validationIssues: [],
          pendingNodeSeekPolls: []
        }
      })
    );
    await inserted!;
    expect(messages().filter((entry: { type: string }) => entry.type === 'INIT')).toHaveLength(0);
    await view.rerender(<StructuredReplyComposer ref={ref} {...props} readOnly />);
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
      const view = await render(
        <StructuredReplyComposer
          actionBusy={false}
          closeLabel="收起回复"
          discourseEmojiUrls={{}}
          focusSignal={0}
          intent={{ site: 'linuxdo', kind: 'reply', topicId: '12' }}
          content=""
          pendingNodeSeekPolls={[]}
          presentation="sheet"
          submitLabel="发送回复"
          title="回复"
          visible
          onOpenChange={jest.fn()}
          onPresentationChange={jest.fn()}
          onSnapshot={jest.fn()}
          onSubmit={jest.fn()}
        />
      );
      const webView = view.getByTestId('structured-composer-webview');
      now += 60_000;
      await fireEvent(webView, 'message', message('READY', { revision: 0 }));
      await fireEvent(
        webView,
        'message',
        message('STATE_CHANGED', { revision: 1, mode: 'rich', isEmpty: false, canUndo: true, canRedo: false })
      );
      expect(userPresent()).toBe(false);
      await fireEvent(webView, 'message', message('USER_INTERACTION', {}));
      expect(userPresent()).toBe(true);
      now += 60_000;
      await fireEvent(webView, 'message', message('USER_INTERACTION', { text: 'must-not-cross' }));
      expect(userPresent()).toBe(false);
    } finally {
      clock.mockRestore();
      AppState.currentState = previous;
    }
  });
  it('records snapshot timeouts even when the closing caller handles the rejection', async () => {
    const recordedEvents = captureDiagnosticEvents();
    const ref = createRef<StructuredReplyComposerHandle>();
    const view = await render(
      <StructuredReplyComposer
        ref={ref}
        actionBusy={false}
        closeLabel="收起回复"
        content="private draft"
        discourseEmojiUrls={{}}
        focusSignal={0}
        intent={{ kind: 'reply', site: 'linuxdo', topicId: '42' }}
        pendingNodeSeekPolls={[]}
        presentation="sheet"
        submitLabel="发送回复"
        title="回复"
        visible
        onOpenChange={jest.fn()}
        onPresentationChange={jest.fn()}
        onSnapshot={jest.fn()}
        onSubmit={jest.fn()}
      />
    );
    const webView = view.getByTestId('structured-composer-webview');
    await fireEvent(webView, 'loadEnd');
    await fireEvent(webView, 'message', message('READY', { revision: 0 }));
    await act(async () => {
      await ref.current!.requestSnapshot().catch(() => undefined);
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
    jest.useFakeTimers();
    try {
      const ref = createRef<StructuredReplyComposerHandle>();
      const view = await render(
        <StructuredReplyComposer
          ref={ref}
          actionBusy={false}
          content="重开仍保留的草稿"
          initialMode="source"
          intent={{ kind: 'reply', site: 'linuxdo', topicId: 'reload-timeout' }}
          pendingNodeSeekPolls={[]}
          presentation="sheet"
          visible
          onSnapshot={jest.fn()}
        />
      );
      const first = view.getByTestId('structured-composer-webview');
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
    } finally {
      jest.useRealTimers();
    }
  });

  it('settles pending snapshots and restores the header when the renderer exits in a tool panel', async () => {
    const ref = createRef<StructuredReplyComposerHandle>();
    const view = await render(
      <StructuredReplyComposer
        ref={ref}
        actionBusy={false}
        content="最后确认稿"
        initialMode="rich"
        intent={{ kind: 'reply', site: 'linuxdo', topicId: 'renderer-exit' }}
        pendingNodeSeekPolls={[]}
        presentation="sheet"
        visible
        onSnapshot={jest.fn()}
      />
    );
    const webView = view.getByTestId('structured-composer-webview');
    await fireEvent(webView, 'loadEnd');
    await fireEvent(webView, 'message', message('READY', { documentEpoch: 0, revision: 0 }));
    await fireEvent(webView, 'message', message('PANEL_CHANGED', { documentEpoch: 0, open: true, layout: 'form' }));
    expect(view.queryByTestId('structured-composer-header')).toBeNull();

    const pending = ref.current!.requestSnapshot().catch((error: Error) => error.message);
    await fireEvent(webView, 'renderProcessGone', { nativeEvent: { didCrash: true } });
    expect(view.getByTestId('structured-composer-header')).toBeTruthy();
    expect(view.getByRole('button', { name: '重载编辑器' })).toBeTruthy();
    await expect(pending).resolves.toContain('进程已退出');
  });

  it('never restores confirmed Markdown from a different topic after renderer loss', async () => {
    const tree = (topicId: string) => (
      <StructuredReplyComposer
        actionBusy={false}
        content="相同初始正文"
        initialMode="source"
        intent={{ kind: 'reply', site: 'linuxdo', topicId }}
        pendingNodeSeekPolls={[]}
        presentation="sheet"
        visible
        onSnapshot={jest.fn()}
      />
    );
    const view = await render(tree('old-topic'));
    const first = view.getByTestId('structured-composer-webview');
    await fireEvent(first, 'loadEnd');
    await fireEvent(first, 'message', message('READY', { documentEpoch: 0, revision: 0 }));
    await fireEvent(
      first,
      'message',
      message('SNAPSHOT', {
        documentEpoch: 0,
        snapshot: {
          revision: 1,
          markdown: '只属于旧帖的编辑内容',
          mode: 'source',
          isEmpty: false,
          validationIssues: [],
          pendingNodeSeekPolls: []
        }
      })
    );
    await fireEvent(first, 'renderProcessGone', { nativeEvent: { didCrash: true } });
    await view.rerender(tree('new-topic'));
    await fireEvent.press(view.getByRole('button', { name: '重载编辑器' }));
    const next = view.getByTestId('structured-composer-webview');
    await fireEvent(next, 'loadEnd');
    const init = postedMessages(next).findLast((entry: { type: string }) => entry.type === 'INIT');
    expect(init.payload.markdown).toBe('相同初始正文');
  });

  it('restores a just-confirmed NodeSeek poll with its Markdown after renderer loss', async () => {
    const view = await render(
      <StructuredReplyComposer
        actionBusy={false}
        content=""
        initialMode="source"
        intent={{ kind: 'reply', site: 'nodeseek', topicId: 'reload-poll' }}
        pendingNodeSeekPolls={[]}
        presentation="sheet"
        visible
        onSnapshot={jest.fn()}
      />
    );
    const first = view.getByTestId('structured-composer-webview');
    await fireEvent(first, 'loadEnd');
    await fireEvent(first, 'message', message('READY', { documentEpoch: 0, revision: 0 }));
    const poll = {
      localId: 'polltest01',
      fingerprint: 'ab0123456789cdef',
      title: '投票标题',
      options: ['选项甲', '选项乙'],
      multiple: false,
      isPublic: true
    };
    const markdown = '<!-- wz:nodeseek-poll:polltest01 -->';
    await fireEvent(
      first,
      'message',
      message('SNAPSHOT', {
        documentEpoch: 0,
        snapshot: {
          markdown,
          revision: 1,
          mode: 'source',
          isEmpty: false,
          validationIssues: [],
          pendingNodeSeekPolls: [poll]
        }
      })
    );
    await fireEvent(first, 'renderProcessGone', { nativeEvent: { didCrash: true } });
    await fireEvent.press(view.getByRole('button', { name: '重载编辑器' }));
    const next = view.getByTestId('structured-composer-webview');
    await fireEvent(next, 'loadEnd');
    const init = postedMessages(next).findLast((entry: { type: string }) => entry.type === 'INIT');
    expect(init.payload).toMatchObject({ markdown, pendingNodeSeekPolls: [poll] });
  });

  it('records renderer loss and runtime parse failures without the draft', async () => {
    const recordedEvents = captureDiagnosticEvents();
    const view = await render(
      <StructuredReplyComposer
        actionBusy={false}
        closeLabel="收起回复"
        content="private draft"
        discourseEmojiUrls={{}}
        focusSignal={0}
        intent={{ kind: 'reply', site: 'linuxdo', topicId: '42' }}
        pendingNodeSeekPolls={[]}
        presentation="sheet"
        submitLabel="发送回复"
        title="回复"
        visible
        onOpenChange={jest.fn()}
        onPresentationChange={jest.fn()}
        onSnapshot={jest.fn()}
        onSubmit={jest.fn()}
      />
    );
    const webView = view.getByTestId('structured-composer-webview');
    await fireEvent(webView, 'loadEnd');
    const { documentEpoch } = composerHostMessages(view).findLast((entry) => entry.type === 'INIT')!.payload;
    await fireEvent(
      webView,
      'message',
      message('ERROR', { documentEpoch, code: 'markdown-parse-failed', message: 'private draft', revision: 0 })
    );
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
      const editor = createRef<StructuredReplyComposerHandle>();
      try {
        const view = await render(
          <StructuredReplyComposer
            ref={editor}
            actionBusy={false}
            content=""
            initialMode="rich"
            intent={
              kind === 'reply'
                ? { kind, site: 'nodeseek', topicId: '42' }
                : { kind, site: 'nodeseek', draftId: 'draft-42' }
            }
            pendingNodeSeekPolls={[]}
            presentation="sheet"
            visible
            onSnapshot={jest.fn()}
            onUploadImage={onUploadImage}
            awaitKeyboardSettled={awaitKeyboardSettled}
          />
        );
        const webView = view.getByTestId('structured-composer-webview');
        const sent = () => postedMessages(webView);
        await fireEvent(webView, 'loadEnd');
        await fireEvent(webView, 'message', message('READY', { documentEpoch: 0, revision: 0 }));
        webView.props.postMessageMock.mockClear();
        await fireEvent(
          webView,
          'message',
          message('REQUEST_HOST_ACTION', {
            requestId: 'image',
            action: 'upload-image',
            data: { uploadId: 'image-anchor', documentEpoch: 0 }
          })
        );
        expect(onUploadImage).not.toHaveBeenCalled();
        expect(sent()).not.toContainEqual({ type: 'COMMAND', payload: { name: 'blur' } });
        await act(() => DeviceEventEmitter.emit('keyboardDidHide', {}));
        expect(onUploadImage).not.toHaveBeenCalled();
        expect(awaitKeyboardSettled).toHaveBeenCalledTimes(1);
        await act(() => settled.resolve());
        expect(onUploadImage).not.toHaveBeenCalled();
        expect(sent()).toContainEqual({
          type: 'COMMAND',
          payload: { name: 'begin-image-upload', uploadId: 'image-anchor', documentEpoch: 0 }
        });
        const ack = (uploadId: string, documentEpoch: number) =>
          fireEvent(
            webView,
            'message',
            message('UPLOAD_COMMAND_RESULT', {
              command: 'begin-image-upload',
              uploadId,
              documentEpoch,
              accepted: true
            })
          );
        await ack('other-upload', 0);
        await ack('image-anchor', 99);
        expect(onUploadImage).not.toHaveBeenCalled();
        await ack('image-anchor', 0);
        await waitFor(() => expect(onUploadImage).toHaveBeenCalledTimes(1));
        if (kind === 'create-topic') {
          expect(editor.current?.hasPendingImageInsert?.()).toBe(true);
          expect(sent()).toContainEqual({
            type: 'COMMAND',
            payload: {
              name: 'finish-image-upload',
              uploadId: 'image-anchor',
              documentEpoch: 0,
              markdown: '![图片](https://example.com/a.png)'
            }
          });
          await fireEvent(
            webView,
            'message',
            message('UPLOAD_COMMAND_RESULT', {
              command: 'finish-image-upload',
              uploadId: 'image-anchor',
              documentEpoch: 0,
              accepted: true
            })
          );
          expect(editor.current?.hasPendingImageInsert?.()).toBe(false);
        }
        expect(sent()).not.toContainEqual({ type: 'COMMAND', payload: { name: 'blur' } });
      } finally {
        keyboardVisible.mockRestore();
      }
    }
  );

  it.each(['rejected', 'timeout'] as const)(
    'clears a toolbar upload after its activation ACK is %s and permits a fresh request',
    async (failure) => {
      const onUploadImage = jest.fn(async () => undefined);
      const view = await render(
        <StructuredReplyComposer
          actionBusy={false}
          content="保留正文"
          initialMode="rich"
          intent={{ kind: 'reply', site: 'linuxdo', topicId: 'activation-recovery' }}
          pendingNodeSeekPolls={[]}
          presentation="sheet"
          visible
          submitLabel="发送回复"
          onSnapshot={jest.fn()}
          onSubmit={jest.fn()}
          onUploadImage={onUploadImage}
          awaitKeyboardSettled={async () => undefined}
        />
      );
      const webView = view.getByTestId('structured-composer-webview');
      await fireEvent(webView, 'message', message('READY', { documentEpoch: 0, revision: 0 }));
      const sent = () => postedMessages(webView);
      const request = (id: string) =>
        fireEvent(
          webView,
          'message',
          message('REQUEST_HOST_ACTION', {
            requestId: id,
            action: 'upload-image',
            data: { uploadId: `${id}-anchor`, documentEpoch: 0 }
          })
        );
      const ack = (id: string, accepted = true) =>
        fireEvent(
          webView,
          'message',
          message('UPLOAD_COMMAND_RESULT', {
            command: 'begin-image-upload',
            uploadId: `${id}-anchor`,
            documentEpoch: 0,
            accepted
          })
        );
      jest.useFakeTimers();
      try {
        await request('failed');
        expect(view.getByLabelText('发送回复')).toBeDisabled();
        if (failure === 'rejected') await ack('failed', false);
        else await act(() => jest.advanceTimersByTime(1500));
        expect(onUploadImage).not.toHaveBeenCalled();
        expect(view.getByLabelText('发送回复')).not.toBeDisabled();
        expect(sent()).toContainEqual({
          type: 'COMMAND',
          payload: {
            name: 'finish-image-upload',
            uploadId: 'failed-anchor',
            documentEpoch: 0
          }
        });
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
      const view = await render(
        <StructuredReplyComposer
          actionBusy={false}
          content=""
          initialMode="rich"
          intent={{ kind: 'reply', site: 'nodeseek', topicId: '42' }}
          pendingNodeSeekPolls={[]}
          presentation="sheet"
          visible
          onSnapshot={jest.fn()}
          onUploadImage={onUploadImage}
          awaitKeyboardSettled={
            kind === 'missing'
              ? undefined
              : async () => {
                  throw new Error('键盘尚未收起');
                }
          }
        />
      );
      const webView = view.getByTestId('structured-composer-webview');
      await fireEvent(
        webView,
        'message',
        message('REQUEST_HOST_ACTION', {
          requestId: 'image',
          action: 'upload-image',
          data: { uploadId: 'image-anchor', documentEpoch: 0 }
        })
      );
      expect(onUploadImage).not.toHaveBeenCalled();
      expect(postedMessages(webView)).toContainEqual({
        type: 'COMMAND',
        payload: {
          name: 'host-action-result',
          requestId: 'image',
          error: kind === 'missing' ? '当前入口尚未准备好选择文件' : '键盘尚未收起'
        }
      });
    }
  );

  it.each(
    (['close', 'replace', 'unmount', 'read-only', 'busy', 'background'] as const).flatMap((change) =>
      (['viewport', 'activation'] as const).map((phase) => ({ change, phase }))
    )
  )('does not open a stale picker after $change while its $phase settles', async ({ change, phase }) => {
    const settled = Promise.withResolvers<void>();
    const onUploadImage = jest.fn();
    const props = {
      actionBusy: false,
      content: '',
      initialMode: 'rich' as const,
      intent: { kind: 'reply' as const, site: 'nodeseek' as const, topicId: '42' },
      pendingNodeSeekPolls: [],
      presentation: 'sheet' as const,
      visible: true,
      onSnapshot: jest.fn(),
      onUploadImage,
      awaitKeyboardSettled: () => settled.promise
    };
    const view = await render(<StructuredReplyComposer {...props} />);
    const webView = view.getByTestId('structured-composer-webview');
    await fireEvent(webView, 'loadEnd');
    await fireEvent(webView, 'message', message('READY', { documentEpoch: 0, revision: 0 }));
    await fireEvent(
      webView,
      'message',
      message('REQUEST_HOST_ACTION', {
        requestId: 'image',
        action: 'upload-image',
        data: { uploadId: 'image-anchor', documentEpoch: 0 }
      })
    );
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
        await view.rerender(
          <StructuredReplyComposer
            {...props}
            visible={change !== 'close'}
            readOnly={change === 'read-only'}
            actionBusy={change === 'busy'}
            intent={change === 'replace' ? { ...props.intent, topicId: 'new' } : props.intent}
          />
        );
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
    const props = {
      actionBusy: false,
      content: '保留正文',
      initialMode: 'rich' as const,
      intent:
        change === 'topic-background'
          ? { kind: 'create-topic' as const, site: 'nodeseek' as const, draftId: 'same-draft' }
          : { kind: 'reply' as const, site: 'nodeseek' as const, topicId: 'same-topic' },
      pendingNodeSeekPolls: [],
      presentation: 'sheet' as const,
      visible: true,
      onSnapshot: jest.fn(),
      onUploadImage,
      awaitKeyboardSettled: () => settled.promise
    };
    const view = await render(<StructuredReplyComposer {...props} />);
    const webView = view.getByTestId('structured-composer-webview');
    await fireEvent(webView, 'message', message('READY', { documentEpoch: 0, revision: 0 }));
    const sent = () => postedMessages(webView);
    const request = (id: string) =>
      fireEvent(
        webView,
        'message',
        message('REQUEST_HOST_ACTION', {
          requestId: id,
          action: 'upload-image',
          data: { uploadId: `${id}-anchor`, documentEpoch: 0 }
        })
      );
    const ack = (id: string) =>
      fireEvent(
        webView,
        'message',
        message('UPLOAD_COMMAND_RESULT', {
          command: 'begin-image-upload',
          uploadId: `${id}-anchor`,
          documentEpoch: 0,
          accepted: true
        })
      );
    const state = AppState.currentState;
    try {
      await request('old');
      if (phase === 'activation') await act(() => settled.resolve());
      if (change.endsWith('background')) {
        const onAppState = jest
          .mocked(AppState.addEventListener)
          .mock.calls.slice(previousSubscriptions)
          .findLast(([event]) => event === 'change')?.[1];
        await act(() => {
          AppState.currentState = 'background';
          onAppState?.('background');
        });
        await act(() => {
          AppState.currentState = 'active';
          onAppState?.('active');
        });
      } else {
        await view.rerender(
          <StructuredReplyComposer
            {...props}
            visible={change !== 'close'}
            readOnly={change === 'read-only'}
            actionBusy={change === 'busy'}
          />
        );
        await view.rerender(<StructuredReplyComposer {...props} />);
      }
      if (phase === 'viewport') await act(() => settled.resolve());
      await ack('old');
      expect(onUploadImage).not.toHaveBeenCalled();
      expect(sent()).toContainEqual({
        type: 'COMMAND',
        payload: { name: 'finish-image-upload', uploadId: 'old-anchor', documentEpoch: 0 }
      });
      expect(sent()).toContainEqual({
        type: 'COMMAND',
        payload: { name: 'host-action-result', requestId: 'old', error: expect.any(String) }
      });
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
    let blur: (() => void) | undefined;
    const onUploadImage = jest.fn((onPickerOpening?: () => void) => {
      openPicker = onPickerOpening;
      if (transition !== 'before-picker') openPicker?.();
      return upload.promise;
    });
    const props = {
      actionBusy: false,
      content: '保留正文',
      initialMode: 'rich' as const,
      intent: { kind, site: 'nodeseek' as const, topicId: 'picker-background', draftId: 'same-draft' },
      pickerRoute: {
        isFocused: () => true,
        addListener: (_event: 'blur', handler: () => void) => {
          blur = handler;
          return () => {
            blur = undefined;
          };
        }
      },
      pendingNodeSeekPolls: [],
      presentation: 'sheet' as const,
      visible: true,
      onSnapshot: jest.fn(),
      onUploadImage,
      awaitKeyboardSettled: async () => undefined
    };
    const view = await render(<StructuredReplyComposer {...props} />);
    const webView = view.getByTestId('structured-composer-webview');
    await fireEvent(webView, 'message', message('READY', { documentEpoch: 0, revision: 0 }));
    const sent = () => postedMessages(webView);
    const state = AppState.currentState;
    try {
      await fireEvent(
        webView,
        'message',
        message('REQUEST_HOST_ACTION', {
          requestId: 'opened',
          action: 'upload-image',
          data: { uploadId: 'opened-anchor', documentEpoch: 0 }
        })
      );
      await fireEvent(
        webView,
        'message',
        message('UPLOAD_COMMAND_RESULT', {
          command: 'begin-image-upload',
          uploadId: 'opened-anchor',
          documentEpoch: 0,
          accepted: true
        })
      );
      expect(onUploadImage).toHaveBeenCalledTimes(1);
      const onAppState = jest
        .mocked(AppState.addEventListener)
        .mock.calls.slice(previousSubscriptions)
        .findLast(([event]) => event === 'change')?.[1];
      await act(() => {
        AppState.currentState = 'background';
        onAppState?.('background');
        focusManager.setFocused(false);
      });
      await view.rerender(
        <StructuredReplyComposer {...props} visible={transition !== 'sheet-close'} actionBusy={kind === 'reply'} />
      );
      await act(() => {
        AppState.currentState = 'active';
        onAppState?.('active');
        focusManager.setFocused(true);
      });
      await view.rerender(<StructuredReplyComposer {...props} actionBusy={kind === 'reply'} />);
      if (transition === 'route-blur') await act(() => blur?.());
      if (transition === 'before-picker') expect(() => openPicker!()).toThrow('编辑文档已变化');
      await act(() => upload.resolve('![图片](https://example.com/picked.png)'));
      if (transition !== 'picker') {
        expect(sent()).toContainEqual({
          type: 'COMMAND',
          payload: { name: 'host-action-result', requestId: 'opened', error: '编辑文档已变化，请重新选择' }
        });
        expect(sent()).not.toContainEqual({
          type: 'COMMAND',
          payload: expect.objectContaining({ name: 'finish-image-upload', markdown: expect.any(String) })
        });
        return;
      }
      if (kind !== 'reply') {
        expect(sent()).toContainEqual({
          type: 'COMMAND',
          payload: {
            name: 'finish-image-upload',
            uploadId: 'opened-anchor',
            documentEpoch: 0,
            markdown: '![图片](https://example.com/picked.png)'
          }
        });
        await fireEvent(
          webView,
          'message',
          message('UPLOAD_COMMAND_RESULT', {
            command: 'finish-image-upload',
            uploadId: 'opened-anchor',
            documentEpoch: 0,
            accepted: true
          })
        );
      }
      expect(sent()).toContainEqual({
        type: 'COMMAND',
        payload: {
          name: 'host-action-result',
          requestId: 'opened',
          ...(kind === 'reply' ? { result: { markdown: '![图片](https://example.com/picked.png)' } } : {})
        }
      });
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
    const props = {
      actionBusy: false,
      content: '保留正文',
      initialMode: 'source' as const,
      intent: { kind: 'create-topic' as const, site, draftId: 'same-draft' },
      pendingNodeSeekPolls: [],
      presentation: 'embedded' as const,
      visible: true,
      onSnapshot: jest.fn(),
      onUploadImage: onUpload,
      onUploadVideo: onUpload,
      awaitKeyboardSettled: async () => undefined
    };
    const view = await render(<StructuredReplyComposer {...props} />);
    try {
      const webView = view.getByTestId('structured-composer-webview');
      const uploadId = 'covered-editor';
      await fireEvent(webView, 'message', message('READY', { documentEpoch: 0, revision: 0 }));
      await fireEvent(
        webView,
        'message',
        message('REQUEST_HOST_ACTION', {
          requestId: uploadId,
          action,
          data: { uploadId, documentEpoch: 0 }
        })
      );
      await fireEvent(
        webView,
        'message',
        message('UPLOAD_COMMAND_RESULT', {
          command: 'begin-image-upload',
          uploadId,
          documentEpoch: 0,
          accepted: true
        })
      );
      expect(onUpload).toHaveBeenCalledTimes(1);
      await view.rerender(
        <StructuredReplyComposer {...props} visible={visible} dismissPanels keepImageUploadWhileObscured />
      );
      const markup =
        action === 'upload-image'
          ? '![](https://example.invalid/image.png)'
          : '[movie]https://example.invalid/video.mp4[/movie]';
      await act(() => uploaded.resolve(markup));
      expect(postedMessages(webView)).toContainEqual({
        type: 'COMMAND',
        payload: { name: 'finish-image-upload', uploadId, documentEpoch: 0, markdown: markup }
      });
      await fireEvent(
        webView,
        'message',
        message('UPLOAD_COMMAND_RESULT', {
          command: 'finish-image-upload',
          uploadId,
          documentEpoch: 0,
          accepted: true
        })
      );
      expect(postedMessages(webView)).toContainEqual({
        type: 'COMMAND',
        payload: { name: 'host-action-result', requestId: uploadId }
      });
    } finally {
      await view.unmount();
    }
  });

  it.each(['picker-resume', 'sheet-close', 'route-blur', 'still-background'] as const)(
    'settles a Yaohuo topic upload-video handoff according to foreground and ownership: %s',
    async (outcome) => {
      const upload = Promise.withResolvers<string>();
      const previousSubscriptions = jest.mocked(AppState.addEventListener).mock.calls.length;
      let blur: (() => void) | undefined;
      let focused = true;
      const onUploadVideo = jest.fn((onPickerOpening?: () => void) => {
        onPickerOpening?.();
        return upload.promise;
      });
      const markup = '[movie]https://example.com/clip.mp4[/movie]';
      const props = {
        actionBusy: false,
        content: '保留正文',
        initialMode: 'rich' as const,
        intent: { kind: 'create-topic' as const, site: 'yaohuo' as const, draftId: 'video-draft' },
        pickerRoute: {
          isFocused: () => focused,
          addListener: (_event: 'blur', handler: () => void) => {
            blur = handler;
            return () => {
              blur = undefined;
            };
          }
        },
        pendingNodeSeekPolls: [],
        presentation: 'embedded' as const,
        visible: true,
        onSnapshot: jest.fn(),
        onUploadVideo,
        awaitKeyboardSettled: async () => undefined
      };
      const view = await render(<StructuredReplyComposer {...props} />);
      const webView = view.getByTestId('structured-composer-webview');
      await fireEvent(webView, 'message', message('READY', { documentEpoch: 0, revision: 0 }));
      const sent = () => postedMessages(webView);
      const state = AppState.currentState;
      try {
        await fireEvent(
          webView,
          'message',
          message('REQUEST_HOST_ACTION', {
            requestId: 'video-1',
            action: 'upload-video',
            data: { uploadId: 'video-anchor', documentEpoch: 0 }
          })
        );
        await fireEvent(
          webView,
          'message',
          message('UPLOAD_COMMAND_RESULT', {
            command: 'begin-image-upload',
            uploadId: 'video-anchor',
            documentEpoch: 0,
            accepted: true
          })
        );
        expect(onUploadVideo).toHaveBeenCalledTimes(1);
        const onAppState = jest
          .mocked(AppState.addEventListener)
          .mock.calls.slice(previousSubscriptions)
          .findLast(([event]) => event === 'change')?.[1];
        await act(() => {
          AppState.currentState = 'background';
          onAppState?.('background');
          focusManager.setFocused(false);
        });
        if (outcome === 'sheet-close') {
          await view.rerender(<StructuredReplyComposer {...props} visible={false} />);
          await view.rerender(<StructuredReplyComposer {...props} visible />);
        }
        if (outcome !== 'still-background') {
          await act(() => {
            AppState.currentState = 'active';
            onAppState?.('active');
            focusManager.setFocused(true);
          });
        }
        if (outcome === 'route-blur') {
          focused = false;
          await act(() => blur?.());
        }
        await act(() => upload.resolve(markup));

        const finishWithMarkup = sent().filter(
          (event: { type?: string; payload?: { name?: string; markdown?: string } }) =>
            event.type === 'COMMAND' &&
            event.payload?.name === 'finish-image-upload' &&
            typeof event.payload.markdown === 'string'
        );
        if (outcome !== 'picker-resume') {
          expect(finishWithMarkup).toEqual([]);
          expect(sent()).toContainEqual({
            type: 'COMMAND',
            payload: { name: 'host-action-result', requestId: 'video-1', error: '编辑文档已变化，请重新选择' }
          });
          return;
        }
        expect(finishWithMarkup).toEqual([
          {
            type: 'COMMAND',
            payload: { name: 'finish-image-upload', uploadId: 'video-anchor', documentEpoch: 0, markdown: markup }
          }
        ]);
        await fireEvent(
          webView,
          'message',
          message('UPLOAD_COMMAND_RESULT', {
            command: 'finish-image-upload',
            uploadId: 'video-anchor',
            documentEpoch: 0,
            accepted: true
          })
        );
        expect(sent()).toContainEqual({
          type: 'COMMAND',
          payload: { name: 'host-action-result', requestId: 'video-1' }
        });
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
    const view = await render(
      <StructuredReplyComposer
        actionBusy={false}
        closeLabel="收起回复"
        content=""
        discourseEmojiUrls={{}}
        focusSignal={0}
        intent={{ kind: 'reply', site: 'linuxdo', topicId: '42' }}
        pendingNodeSeekPolls={[]}
        presentation="sheet"
        submitLabel="发送回复"
        title="回复"
        visible
        onLoadLinuxDoPollCapabilities={onLoadLinuxDoPollCapabilities}
        onResolveLinuxDoUpload={onResolveLinuxDoUpload}
        onOpenChange={jest.fn()}
        onPresentationChange={jest.fn()}
        onSnapshot={jest.fn()}
        onSubmit={jest.fn()}
      />
    );

    const webView = view.getByTestId('structured-composer-webview');
    await fireEvent(webView, 'loadEnd');
    const { documentEpoch } = composerHostMessages(view).findLast((entry) => entry.type === 'INIT')!.payload;
    await fireEvent(
      webView,
      'message',
      message('REQUEST_HOST_ACTION', {
        documentEpoch,
        requestId: 'poll-capabilities',
        action: 'load-linuxdo-poll-capabilities'
      })
    );

    await waitFor(() => expect(onLoadLinuxDoPollCapabilities).toHaveBeenCalledTimes(1));
    await fireEvent(
      webView,
      'message',
      message('REQUEST_HOST_ACTION', {
        documentEpoch,
        requestId: 'image-url',
        action: 'resolve-linuxdo-upload',
        data: { shortUrl: 'upload://abc.png' }
      })
    );
    await waitFor(() => expect(onResolveLinuxDoUpload).toHaveBeenCalledWith('upload://abc.png'));
    await waitFor(() =>
      expect(postedMessages(webView)).toContainEqual({
        type: 'COMMAND',
        payload: {
          name: 'host-action-result',
          requestId: 'image-url',
          result: { url: 'https://cdn.example.com/photo.png' }
        }
      })
    );
    await waitFor(() =>
      expect(postedMessages(webView)).toContainEqual({
        type: 'COMMAND',
        payload: {
          name: 'host-action-result',
          requestId: 'poll-capabilities',
          result: {
            groups: [{ id: 10, name: 'trust_level_1', displayName: '信任级别 1' }],
            canUseStaffResults: false
          }
        }
      })
    );
  });

  it('keeps a large LinuxDo emoji catalog inside the editor Bridge contract', async () => {
    const discourseEmojiUrls = Object.fromEntries(
      Array.from({ length: 2001 }, (_, index) => [`emoji_${index}`, `https://linux.do/emoji/${index}.png`])
    );
    const view = await render(
      <StructuredReplyComposer
        actionBusy={false}
        closeLabel="收起回复"
        content=""
        discourseEmojiUrls={discourseEmojiUrls}
        focusSignal={0}
        intent={{ kind: 'reply', site: 'linuxdo', topicId: '42' }}
        pendingNodeSeekPolls={[]}
        presentation="sheet"
        submitLabel="发送回复"
        title="回复"
        visible
        onOpenChange={jest.fn()}
        onPresentationChange={jest.fn()}
        onSnapshot={jest.fn()}
        onSubmit={jest.fn()}
      />
    );

    const webView = view.getByTestId('structured-composer-webview');
    await fireEvent(webView, 'loadEnd');
    const init = webView.props.postMessageMock.mock.calls
      .map(([raw]: [string]) => JSON.parse(raw))
      .findLast((entry: { type: string }) => entry.type === 'INIT');

    expect(composerHostMessageSchema.safeParse(init).success).toBe(true);
    expect(init.payload.discourseEmoji).toHaveLength(2000);
  });

  it('syncs a late LinuxDo emoji catalog without reinitializing the editor', async () => {
    const props = {
      actionBusy: false,
      closeLabel: '收起回复',
      content: 'draft',
      focusSignal: 0,
      intent: { kind: 'reply' as const, site: 'linuxdo' as const, topicId: '42' },
      pendingNodeSeekPolls: [],
      presentation: 'sheet' as const,
      submitLabel: '发送回复',
      title: '回复',
      visible: true,
      onOpenChange: jest.fn(),
      onPresentationChange: jest.fn(),
      onSnapshot: jest.fn(),
      onSubmit: jest.fn()
    };
    const view = await render(<StructuredReplyComposer {...props} discourseEmojiUrls={{}} />);
    const webView = view.getByTestId('structured-composer-webview');
    expect(webView.props.automaticallyAdjustContentInsets).toBe(false);
    const postMessage = webView.props.postMessageMock;
    await fireEvent(webView, 'loadEnd');
    await fireEvent(webView, 'message', message('READY', { revision: 0 }));
    postMessage.mockClear();

    await view.rerender(
      <StructuredReplyComposer
        {...props}
        discourseEmojiUrls={{ grinning_face: 'https://linux.do/images/emoji/grinning-face.png' }}
      />
    );

    await waitFor(() =>
      expect(postMessage.mock.calls.map(([raw]: [string]) => JSON.parse(raw))).toContainEqual({
        type: 'COMMAND',
        payload: {
          name: 'set-discourse-emoji',
          discourseEmoji: [{ name: 'grinning_face', url: 'https://linux.do/images/emoji/grinning-face.png' }]
        }
      })
    );
    expect(postMessage.mock.calls.map(([raw]: [string]) => JSON.parse(raw).type)).not.toContain('INIT');
  });

  it('updates theme in the same WebView without reinitializing or resetting draft revision', async () => {
    const intent = { kind: 'reply' as const, site: 'nodeseek' as const, topicId: '42' };
    const pendingNodeSeekPolls: PendingNodeSeekPoll[] = [];
    const onSubmit = jest.fn();
    const onOpenChange = jest.fn();
    const onPresentationChange = jest.fn();
    const onSnapshot = jest.fn();
    function Host({ appearance }: { appearance: 'dark' | 'light' }) {
      const settings = { ...createEmptyReaderData().settings, theme: appearance };
      const theme = createTheme(settings);
      return (
        <ReaderStyleProvider value={{ settings: resolveReaderStyleSettings(settings), theme }}>
          <StructuredReplyComposer
            actionBusy={false}
            closeLabel="收起回复"
            content="draft"
            focusSignal={0}
            intent={intent}
            pendingNodeSeekPolls={pendingNodeSeekPolls}
            presentation="sheet"
            submitLabel="发送回复"
            title="回复"
            visible
            onOpenChange={onOpenChange}
            onPresentationChange={onPresentationChange}
            onSnapshot={onSnapshot}
            onSubmit={onSubmit}
          />
        </ReaderStyleProvider>
      );
    }
    const view = await render(<Host appearance="light" />);
    const webView = view.getByTestId('structured-composer-webview');
    const postMessage = webView.props.postMessageMock;
    const messages = () => postMessage.mock.calls.map(([raw]: [string]) => JSON.parse(raw));

    await fireEvent(webView, 'loadEnd');
    await waitFor(() => expect(messages().filter((entry: { type: string }) => entry.type === 'INIT')).toHaveLength(1));

    await view.rerender(<Host appearance="dark" />);
    expect(view.getByTestId('structured-composer-webview')).toBe(webView);
    expect(view.getByTestId('structured-composer-webview').props.postMessageMock).toBe(postMessage);
    expect(messages().filter((entry: { type: string }) => entry.type === 'INIT')).toHaveLength(1);

    await fireEvent(webView, 'message', message('READY', { revision: 0 }));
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

    await fireEvent(
      webView,
      'message',
      message('STATE_CHANGED', { revision: 7, mode: 'rich', isEmpty: false, canUndo: true, canRedo: false })
    );
    await view.rerender(<Host appearance="light" />);
    await waitFor(() =>
      expect(messages().filter((entry: { type: string }) => entry.type === 'SET_THEME')).toHaveLength(2)
    );
    expect(messages().filter((entry: { type: string }) => entry.type === 'INIT')).toHaveLength(1);
    expect(view.getByTestId('structured-composer-webview')).toBe(webView);

    await fireEvent.press(view.getByLabelText('发送回复'));
    const request = messages().findLast((entry: { type: string }) => entry.type === 'REQUEST_SNAPSHOT');
    await fireEvent(
      webView,
      'message',
      message('SNAPSHOT', {
        requestId: request.payload.requestId,
        snapshot: {
          revision: 6,
          markdown: 'stale draft',
          mode: 'rich',
          isEmpty: false,
          validationIssues: [],
          pendingNodeSeekPolls: []
        }
      })
    );

    await waitFor(() => expect(view.getByText('编辑器返回了过期正文，请重试')).toBeTruthy());
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('uses the resource cache without clearing shared login state', async () => {
    const view = await render(
      <StructuredReplyComposer
        actionBusy={false}
        closeLabel="收起回复"
        content="draft"
        focusSignal={0}
        intent={{ kind: 'reply', site: 'nodeseek', topicId: '42' }}
        pendingNodeSeekPolls={[]}
        presentation="sheet"
        submitLabel="发送回复"
        title="回复"
        visible={false}
        onOpenChange={jest.fn()}
        onPresentationChange={jest.fn()}
        onSnapshot={jest.fn()}
        onSubmit={jest.fn()}
      />
    );

    const webView = view.getByTestId('structured-composer-webview');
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
    const props = {
      actionBusy: false,
      closeLabel: '关闭编辑',
      focusSignal: 0,
      pendingNodeSeekPolls: [],
      presentation: 'sheet' as const,
      submitLabel: '保存编辑',
      visible: true,
      onOpenChange: jest.fn(),
      onPresentationChange: jest.fn(),
      onSnapshot: jest.fn(),
      onSubmit: jest.fn()
    };
    const editor = (commentId: string, content: string) => (
      <StructuredReplyComposer
        {...props}
        content={content}
        intent={{
          kind: 'edit-reply',
          site: 'nodeseek',
          topicId: '42',
          commentId,
          sourceMarkdown: content
        }}
        title={`编辑 #${commentId}`}
      />
    );
    const view = await render(editor('9', '简单文本'));
    const webView = view.getByTestId('structured-composer-webview');

    await fireEvent(webView, 'loadEnd');
    await fireEvent(webView, 'message', message('READY', { revision: 0 }));
    await fireEvent(webView, 'message', { nativeEvent: { data: 'not-json' } });
    expect(view.queryByText('编辑器返回了无效消息')).toBeNull();

    await fireEvent(webView, 'message', message('UNKNOWN', {}));
    expect(view.queryByText('编辑器返回了无效消息')).toBeNull();

    await fireEvent(
      webView,
      'message',
      message('ERROR', { code: 'bridge-invalid', message: '编辑器收到无效消息', revision: 0 })
    );
    await fireEvent(
      webView,
      'message',
      message('STATE_CHANGED', { revision: 1, mode: 'rich', isEmpty: false, canUndo: false, canRedo: false })
    );
    expect(view.queryByText('编辑器收到无效消息')).toBeNull();
    expect(view.getByLabelText('保存编辑').props.accessibilityState.disabled).toBe(false);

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
    ).toEqual([
      {
        area: 'webview',
        operation: 'webview-transport',
        site: 'nodeseek',
        channel: 'native',
        isReady: true,
        isVisible: true
      },
      {
        area: 'webview',
        operation: 'webview-transport',
        site: 'nodeseek',
        channel: 'native',
        isReady: true,
        isVisible: true
      },
      {
        area: 'webview',
        operation: 'webview-transport',
        site: 'nodeseek',
        channel: 'webview',
        isReady: true,
        isVisible: true
      }
    ]);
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

    await fireEvent(
      webView,
      'message',
      message('ERROR', { code: 'markdown-parse-failed', message: 'Markdown 解析失败', revision: 1 })
    );
    expect(view.getByText('Markdown 解析失败')).toBeTruthy();

    webView.props.postMessageMock.mockClear();
    await view.rerender(editor('10', '另一段文本'));
    await waitFor(() => expect(view.queryByText('Markdown 解析失败')).toBeNull());
    expect(postedMessages(webView)).toContainEqual({
      type: 'INIT',
      payload: expect.objectContaining({ markdown: '另一段文本' })
    });
  });

  it.each<ComposerIntent>([
    { kind: 'private-message', site: 'nodeseek', conversationId: 'kongb' },
    { kind: 'reply', site: 'nodeseek', topicId: '42', replyTo: { floor: 2, author: '楼友' } },
    { kind: 'reply', site: 'linuxdo', topicId: '42', replyTo: { floor: 2, author: '楼友' } }
  ])('clears submitted content before reopening $site $kind and preserves unsent drafts', async (intent) => {
    const props = {
      actionBusy: false,
      closeLabel: '关闭私信',
      focusSignal: 0,
      intent,
      pendingNodeSeekPolls: [],
      presentation: 'sheet' as const,
      submitLabel: '发送私信',
      title: '回复私信',
      visible: true,
      onOpenChange: jest.fn(),
      onPresentationChange: jest.fn(),
      onSnapshot: jest.fn(),
      onSubmit: jest.fn()
    };
    const view = await render(<StructuredReplyComposer {...props} content="已发送正文" />);
    const webView = view.getByTestId('structured-composer-webview');
    const postMessage = webView.props.postMessageMock;
    const messages = () => postMessage.mock.calls.map(([raw]: [string]) => JSON.parse(raw));

    await fireEvent(webView, 'loadEnd');
    await waitFor(() => expect(messages().some((entry: { type: string }) => entry.type === 'INIT')).toBe(true));
    await fireEvent(webView, 'message', message('READY', { revision: 0 }));
    postMessage.mockClear();

    await view.rerender(<StructuredReplyComposer {...props} content="已发送正文" visible={false} />);
    await view.rerender(<StructuredReplyComposer {...props} content="已发送正文" />);
    expect(messages().map((entry: { type: string }) => entry.type)).not.toContain('INIT');
    postMessage.mockClear();

    await view.rerender(<StructuredReplyComposer {...props} content="" visible={false} />);

    await waitFor(() =>
      expect(messages()).toContainEqual({
        type: 'INIT',
        payload: expect.objectContaining({ markdown: '' })
      })
    );
    expect(messages()).not.toContainEqual({
      type: 'COMMAND',
      payload: { name: 'insert-markdown', markdown: '' }
    });

    const documentEpoch = messages().findLast((entry: { type: string }) => entry.type === 'INIT').payload.documentEpoch;
    await fireEvent(webView, 'message', message('READY', { documentEpoch, revision: 0 }));
    postMessage.mockClear();
    await view.rerender(<StructuredReplyComposer {...props} content="" />);
    expect(view.getByTestId('structured-composer-webview').props.postMessageMock).toBe(postMessage);
    expect(messages().map((entry: { type: string }) => entry.type)).not.toContain('INIT');
    await view.rerender(<StructuredReplyComposer {...props} content="外部追加" />);
    await waitFor(() =>
      expect(messages()).toContainEqual({
        type: 'COMMAND',
        payload: { name: 'insert-markdown', markdown: '外部追加' }
      })
    );
    expect(messages().map((entry: { type: string }) => entry.type)).not.toContain('INIT');
    await view.rerender(<StructuredReplyComposer {...props} content="外部追加" actionBusy />);
    // The previous confirmed prop can arrive again before the insertion's snapshot.
    await view.rerender(<StructuredReplyComposer {...props} content="" actionBusy />);
    await view.rerender(<StructuredReplyComposer {...props} content="外部追加" actionBusy />);
    expect(
      messages().filter((entry: { payload?: { name?: string } }) => entry.payload?.name === 'insert-markdown')
    ).toHaveLength(1);
  });

  it('refreshes the confirmed character count when a snapshot arrives', async () => {
    const view = await render(
      <StructuredReplyComposer
        actionBusy={false}
        closeLabel="收起回复"
        content=""
        focusSignal={0}
        intent={{ kind: 'edit-reply', site: 'nodeseek', topicId: '42', commentId: '9', sourceMarkdown: '' }}
        pendingNodeSeekPolls={[]}
        presentation="sheet"
        submitLabel="保存编辑"
        title="编辑 #9"
        visible
        onOpenChange={jest.fn()}
        onPresentationChange={jest.fn()}
        onSnapshot={jest.fn()}
        onSubmit={jest.fn()}
      />
    );

    const webView = view.getByTestId('structured-composer-webview');
    await fireEvent(webView, 'message', message('READY', { revision: 0 }));
    await fireEvent(webView, 'loadEnd');
    await waitFor(() =>
      expect(webView.props.postMessageMock.mock.calls.some(([raw]: [string]) => JSON.parse(raw).type === 'INIT')).toBe(
        true
      )
    );
    await fireEvent(webView, 'message', message('READY', { revision: 0 }));
    await waitFor(() => expect(view.getByText('0 字符')).toBeTruthy());
    await view.rerender(
      <StructuredReplyComposer
        actionBusy={false}
        closeLabel="收起回复"
        content="table markdown"
        focusSignal={0}
        intent={{
          kind: 'edit-reply',
          site: 'nodeseek',
          topicId: '42',
          commentId: '9',
          sourceMarkdown: 'table markdown'
        }}
        pendingNodeSeekPolls={[]}
        presentation="sheet"
        submitLabel="保存编辑"
        title="编辑 #9"
        visible
        onOpenChange={jest.fn()}
        onPresentationChange={jest.fn()}
        onSnapshot={jest.fn()}
        onSubmit={jest.fn()}
      />
    );
    await waitFor(() => expect(view.getByText('14 字符')).toBeTruthy());
    await fireEvent(
      webView,
      'message',
      message('STATE_CHANGED', { revision: 1, mode: 'rich', isEmpty: false, canUndo: false, canRedo: false })
    );
    await fireEvent(
      webView,
      'message',
      message('SNAPSHOT', {
        snapshot: {
          revision: 1,
          markdown: 'table markdown',
          mode: 'rich',
          isEmpty: false,
          validationIssues: [],
          pendingNodeSeekPolls: []
        }
      })
    );

    await waitFor(() => expect(view.getByText('14 字符')).toBeTruthy());
  });

  it('keeps one nested-scroll WebView across fullscreen and rejects a stale submit snapshot', async () => {
    const onSnapshot = jest.fn();
    const onSubmit = jest.fn();
    function Host({ visible = true }: { visible?: boolean }) {
      const [presentation, setPresentation] = useState<ComposerPresentation>('sheet');
      return (
        <StructuredReplyComposer
          actionBusy={false}
          closeLabel="收起回复"
          content="draft"
          focusSignal={1}
          intent={{ kind: 'reply', site: 'nodeseek', topicId: '42' }}
          pendingNodeSeekPolls={[]}
          presentation={presentation}
          submitLabel="发送回复"
          title="回复"
          visible={visible}
          onOpenChange={jest.fn()}
          onPresentationChange={setPresentation}
          onSnapshot={onSnapshot}
          onSubmit={onSubmit}
        />
      );
    }
    const view = await render(<Host />);
    const webView = view.getByTestId('structured-composer-webview');
    const postMessage = webView.props.postMessageMock;
    const requestFocus = webView.props.requestFocusMock;
    expect(webView.props.nestedScrollEnabled).toBe(true);
    expect(webView.props.androidPrewarmOnWindowVisible).toBe(true);
    expect(StyleSheet.flatten(view.getByTestId('structured-composer-editor-frame').props.style)).toEqual(
      expect.objectContaining({ flex: 1, minHeight: 0 })
    );
    await fireEvent(webView, 'loadEnd');
    await waitFor(() =>
      expect(postMessage.mock.calls.map(([raw]: [string]) => JSON.parse(raw).type)).toContain('INIT')
    );
    await fireEvent(webView, 'message', message('READY', { revision: 0 }));
    await waitFor(() => expect(requestFocus).toHaveBeenCalledTimes(1));
    expect(postMessage.mock.calls.map(([raw]: [string]) => JSON.parse(raw))).toContainEqual({
      type: 'COMMAND',
      payload: { name: 'focus' }
    });
    await fireEvent(
      webView,
      'message',
      message('STATE_CHANGED', { revision: 2, mode: 'rich', isEmpty: false, canUndo: true, canRedo: false })
    );
    const setItemSpy = jest.spyOn(AsyncStorage, 'setItem');
    await fireEvent(
      webView,
      'message',
      message('STATE_CHANGED', { revision: 2, mode: 'source', isEmpty: false, canUndo: true, canRedo: false })
    );
    await fireEvent.press(view.getByLabelText('源码'));
    expect(requestFocus).toHaveBeenCalledTimes(2);
    await fireEvent(
      webView,
      'message',
      message('STATE_CHANGED', { revision: 2, mode: 'source', isEmpty: false, canUndo: true, canRedo: false })
    );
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

    await fireEvent.press(view.getByLabelText('发送回复'));
    const staleRequest = postMessage.mock.calls
      .map(([raw]: [string]) => JSON.parse(raw))
      .findLast((entry: { type: string }) => entry.type === 'REQUEST_SNAPSHOT');
    await fireEvent(
      webView,
      'message',
      message('SNAPSHOT', {
        requestId: staleRequest.payload.requestId,
        snapshot: {
          revision: 1,
          markdown: 'stale',
          mode: 'rich',
          isEmpty: false,
          validationIssues: [],
          pendingNodeSeekPolls: []
        }
      })
    );
    await waitFor(() => expect(view.getByText('编辑器返回了过期正文，请重试')).toBeTruthy());
    expect(onSubmit).not.toHaveBeenCalled();

    await fireEvent.press(view.getByLabelText('发送回复'));
    const currentRequest = postMessage.mock.calls
      .map(([raw]: [string]) => JSON.parse(raw))
      .findLast((entry: { type: string }) => entry.type === 'REQUEST_SNAPSHOT');
    await fireEvent(
      webView,
      'message',
      message('SNAPSHOT', {
        requestId: currentRequest.payload.requestId,
        snapshot: {
          revision: 2,
          markdown: 'current',
          mode: 'rich',
          isEmpty: false,
          validationIssues: [],
          pendingNodeSeekPolls: []
        }
      })
    );
    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ markdown: 'current' }), expect.any(Function))
    );
    expect(onSnapshot).toHaveBeenCalledWith(expect.objectContaining({ revision: 2 }));

    postMessage.mockClear();
    await view.rerender(<Host visible={false} />);
    // A native options panel can disable interaction while this editor remains visible behind it.
    expect(view.getByTestId('structured-composer-webview').props.androidPrewarmOnWindowVisible).toBe(true);
    await waitFor(() =>
      expect(postMessage.mock.calls.map(([raw]: [string]) => JSON.parse(raw))).toContainEqual({
        type: 'COMMAND',
        payload: { name: 'blur' }
      })
    );
    expect(
      postMessage.mock.calls
        .map(([raw]: [string]) => JSON.parse(raw))
        .filter((entry: { type: string }) => entry.type === 'REQUEST_SNAPSHOT')
    ).toHaveLength(0);
  });
});
