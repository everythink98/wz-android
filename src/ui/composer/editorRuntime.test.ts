// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { Editor } from '@tiptap/core';
import { GapCursor } from '@tiptap/pm/gapcursor';
import { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { Plugin } from '@tiptap/pm/state';
import { markdown as markdownLanguage } from '@codemirror/lang-markdown';
import { EditorView } from '@codemirror/view';
import { act, createElement, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { NODESEEK_STICKER_CATEGORIES } from '@/domain/forum/nodeSeekStickers';
import { ComposerEditorRuntime } from './editorRuntime';
import { composerEditorExtensions, sanitizePastedHtml, setGfmColumnAlignment } from './markdownComposerEditors';
import { createEditorRuntimeDocument, editorRuntimeDocumentSite } from './editorRuntimeDocument';
import { composerEditorMessageSchema, type ComposerToolbarAction } from './structuredComposerBridge';
import {
  MAX_COMPOSER_MARKDOWN_LENGTH,
  nodeSeekPendingPollToken,
  normalizePendingNodeSeekPoll,
  type PendingNodeSeekPoll
} from '@/domain/forum/structuredComposer';

const TEST_THEME = {
  dark: false,
  ink: '#111111',
  muted: '#666666',
  surface: '#ffffff',
  surface2: '#f5f5f5',
  line: '#dddddd',
  primary: '#1267d6',
  primarySoft: '#e8f2ff',
  danger: '#b3261e',
  fontScale: 1,
  uiFontScale: 1
};

const mountedRuntimes: { host: HTMLDivElement; root: ReturnType<typeof createRoot> }[] = [];

async function mountRuntime({
  discourseEmoji = [],
  documentEpoch,
  initialize = true,
  initialDocument = false,
  intentKind = 'reply',
  markdown = '',
  mode = 'rich',
  nodeSeekMemberId,
  onReady,
  pendingNodeSeekPolls = [],
  readOnly,
  rootSite = false,
  runtimeStyle = false,
  site = 'linuxdo',
  strict = false,
  theme = TEST_THEME,
  waitForFrame = true
}: {
  discourseEmoji?: { name: string; url: string }[];
  documentEpoch?: number;
  initialize?: boolean;
  initialDocument?: boolean;
  intentKind?: 'reply' | 'edit-reply' | 'create-topic' | 'edit-topic' | 'private-message';
  markdown?: string;
  mode?: 'rich' | 'source';
  nodeSeekMemberId?: string | null;
  onReady?: (host: HTMLDivElement) => void;
  pendingNodeSeekPolls?: PendingNodeSeekPoll[];
  readOnly?: boolean;
  rootSite?: boolean;
  runtimeStyle?: boolean;
  site?: 'linuxdo' | 'nodeseek' | 'yaohuo';
  strict?: boolean;
  theme?: typeof TEST_THEME;
  waitForFrame?: boolean;
} = {}) {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value: () => [] });
  Object.defineProperty(Range.prototype, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({ bottom: 0, height: 0, left: 0, right: 0, top: 0, width: 0, x: 0, y: 0, toJSON: () => ({}) })
  });
  Object.defineProperty(Text.prototype, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({ bottom: 0, height: 0, left: 0, right: 0, top: 0, width: 0, x: 0, y: 0, toJSON: () => ({}) })
  });
  const postMessage = vi.fn((raw: string) => {
    if (JSON.parse(raw).type === 'READY') onReady?.(host);
  });
  window.ReactNativeWebView = { postMessage };
  if (runtimeStyle) {
    const style = document.createElement('style');
    style.dataset.editorRuntimeTestStyle = '';
    style.textContent = readFileSync('src/ui/composer/editorRuntime.css', 'utf8');
    document.head.append(style);
  }
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  mountedRuntimes.push({ host, root });
  let currentEpoch = documentEpoch ?? 0;
  const send = async (message: unknown) => {
    const incoming = message as { type: string; payload?: { documentEpoch?: number } };
    if (incoming.type === 'INIT') currentEpoch = incoming.payload?.documentEpoch ?? 0;
    await act(async () => {
      window.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) }));
      if (waitForFrame) await new Promise(requestAnimationFrame);
    });
  };
  const initialMessage = {
    type: 'INIT',
    payload: {
      site,
      intentKind,
      markdown,
      pendingNodeSeekPolls,
      mode,
      ...(documentEpoch === undefined ? {} : { documentEpoch }),
      ...(readOnly === undefined ? {} : { readOnly }),
      ...(site === 'nodeseek' && nodeSeekMemberId !== null ? { nodeSeekMemberId: nodeSeekMemberId || '54874' } : {}),
      discourseEmoji,
      theme
    }
  };
  if ((initialDocument || rootSite) && site === 'yaohuo') {
    host.id = 'root';
    host.dataset.site = 'yaohuo';
  }
  if (initialDocument) {
    const data = document.createElement('script');
    data.id = 'composer-initial-document';
    data.type = 'application/json';
    data.textContent = JSON.stringify(initialMessage);
    document.head.append(data);
  }
  await act(async () =>
    root.render(
      strict
        ? createElement(StrictMode, null, createElement(ComposerEditorRuntime))
        : createElement(ComposerEditorRuntime)
    )
  );
  if (initialize && !initialDocument) await send(initialMessage);
  const finishPanelHandoff = async (since: number) => {
    const request = postMessage.mock.calls
      .slice(since)
      .map(([raw]) => JSON.parse(String(raw)))
      .findLast((message) => message.type === 'REQUEST_HOST_ACTION' && message.payload.action === 'prepare-panel');
    if (request)
      await send({ type: 'COMMAND', payload: { name: 'host-action-result', requestId: request.payload.requestId } });
  };
  const toolbarAction = async (action: ComposerToolbarAction) => {
    const since = postMessage.mock.calls.length;
    await send({ type: 'COMMAND', payload: { name: 'toolbar-action', documentEpoch: currentEpoch, action } });
    await finishPanelHandoff(since);
  };
  const toolbarState = () =>
    postMessage.mock.calls
      .map(([raw]) => JSON.parse(String(raw)))
      .findLast((message) => message.type === 'TOOLBAR_STATE')?.payload.state;
  return { host, postMessage, root, send, toolbarAction, toolbarState, finishPanelHandoff };
}

function activateToolbarUpload(
  send: (message: unknown) => Promise<void>,
  request: { payload: { data: { uploadId: string; documentEpoch: number } } }
) {
  return send({ type: 'COMMAND', payload: { name: 'begin-image-upload', ...request.payload.data } });
}

describe('Composer editor runtime codec', () => {
  it('inserts the calendar date in the time zone written to the Discourse markup', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-10T17:15:00Z'));
      const { host, send, postMessage, toolbarAction } = await mountRuntime({ site: 'linuxdo', mode: 'source' });
      await toolbarAction('private');
      const button = [...host.querySelectorAll('button')].find((item) => item.textContent === '日期/时间');
      expect(button).toBeDefined();
      await act(async () => button!.click());
      await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'shanghai-date' } });
      const reply = postMessage.mock.calls
        .map(([raw]) => JSON.parse(String(raw)))
        .findLast((message) => message.payload?.requestId === 'shanghai-date');
      expect(reply.payload.snapshot.markdown).toContain('[date=2026-12-11 time=12:00:00 timezone="Asia/Shanghai"]');
    } finally {
      vi.useRealTimers();
    }
  });

  it('boots a local Yaohuo draft with one editor instance', async () => {
    const mount = vi.spyOn(Editor.prototype, 'mount');
    try {
      const { host } = await mountRuntime({ site: 'yaohuo', initialDocument: true, markdown: '冷启动草稿' });
      expect(host.querySelector('.yaohuo-ubb')?.textContent).toBe('冷启动草稿');
      expect(new Set(mount.mock.contexts).size).toBe(1);
    } finally {
      mount.mockRestore();
    }
  });

  it.each(['destroy', 'replace'] as const)(
    'isolates a second editor when an owner retires through %s',
    async (transition) => {
      const config = {
        site: 'nodeseek' as const,
        intentKind: 'reply' as const,
        markdown: '',
        mode: 'source' as const,
        pendingNodeSeekPolls: [],
        discourseEmoji: [],
        theme: TEST_THEME,
        documentEpoch: 1
      };
      const open = () => {
        const requests: string[] = [];
        const owner = createEditorRuntimeDocument('nodeseek', (request) => requests.push(request.requestId));
        owner.installing(config);
        owner.installed();
        const pending = owner.requestHostAction(config, 'prepare-panel');
        return { owner, pending, requestId: requests[0]! };
      };
      const first = open();
      const second = open();
      if (transition === 'destroy') first.owner.destroyed();
      else first.owner.queue({ ...config, documentEpoch: 2 });
      first.owner.settleHostAction(first.requestId, 'retired');
      second.owner.settleHostAction(second.requestId, 'active');
      await expect(first.pending).rejects.toThrow('编辑文档已关闭');
      await expect(second.pending).resolves.toBe('active');
    }
  );

  it('retires the old document immediately on a schema switch and honors a following destroy', async () => {
    const mount = vi.spyOn(Editor.prototype, 'mount');
    try {
      const { host, postMessage } = await mountRuntime({ site: 'linuxdo', documentEpoch: 1 });
      const initialEditor = host.querySelector<HTMLElement & { editor: Editor }>('.composer-document')!.editor;
      expect(new Set(mount.mock.contexts).size).toBe(1);
      const before = postMessage.mock.calls.length;
      await act(async () => {
        for (const message of [
          {
            type: 'INIT',
            payload: {
              site: 'yaohuo',
              intentKind: 'reply',
              markdown: '新草稿',
              mode: 'rich',
              pendingNodeSeekPolls: [],
              theme: TEST_THEME,
              documentEpoch: 2
            }
          },
          { type: 'REQUEST_SNAPSHOT', payload: { requestId: 'replaced' } },
          { type: 'DESTROY' }
        ])
          window.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) }));
        await new Promise(requestAnimationFrame);
      });
      const events = postMessage.mock.calls.slice(before).map(([raw]) => JSON.parse(raw));
      expect(events.filter(({ type }) => type === 'READY' || type === 'SNAPSHOT')).toEqual([]);
      expect(initialEditor.isDestroyed).toBe(true);
      expect(new Set(mount.mock.contexts).size).toBe(1);
    } finally {
      mount.mockRestore();
    }
  });

  it('does not create a throwaway Markdown editor when DESTROY arrives during a cold Yaohuo boot', async () => {
    const mount = vi.spyOn(Editor.prototype, 'mount');
    try {
      const { host, send } = await mountRuntime({ site: 'yaohuo', initialize: false, rootSite: true });
      const editor = host.querySelector<HTMLElement & { editor: Editor }>('.yaohuo-ubb')!.editor;
      expect(new Set(mount.mock.contexts).size).toBe(1);
      await send({ type: 'DESTROY' });
      expect(editor.isDestroyed).toBe(true);
      expect(new Set(mount.mock.contexts).size).toBe(1);
      expect(host.querySelector('.ProseMirror')).toBeNull();
    } finally {
      mount.mockRestore();
    }
  });

  it('retains the active Yaohuo site when editorRuntimeDocument transitions from empty or queued to destroyed', () => {
    const coldYaohuo = createEditorRuntimeDocument('yaohuo');
    expect(editorRuntimeDocumentSite(coldYaohuo.state)).toBe('yaohuo');
    coldYaohuo.destroyed();
    expect(coldYaohuo.state.kind).toBe('destroyed');
    expect(editorRuntimeDocumentSite(coldYaohuo.state)).toBe('yaohuo');

    const queuedYaohuo = createEditorRuntimeDocument('linuxdo');
    expect(
      queuedYaohuo.queue({
        site: 'yaohuo',
        intentKind: 'reply',
        markdown: '新草稿',
        mode: 'rich',
        pendingNodeSeekPolls: [],
        discourseEmoji: [],
        theme: TEST_THEME,
        documentEpoch: 2
      })
    ).toBe(true);
    expect(editorRuntimeDocumentSite(queuedYaohuo.state)).toBe('yaohuo');
    queuedYaohuo.destroyed();
    expect(queuedYaohuo.state.kind).toBe('destroyed');
    expect(editorRuntimeDocumentSite(queuedYaohuo.state)).toBe('yaohuo');
  });

  it.each(
    (['rich', 'source'] as const).flatMap((mode) => [
      { mode, label: '粗体', prefix: '[b]', value: '[b][/b]', richPos: 4 },
      { mode, label: '代码', prefix: '[code]\n', value: '[code]\n\n[/code]', richPos: 9 }
    ])
  )(
    'places the empty Yaohuo $label cursor inside its tags in $mode mode',
    async ({ mode, label, prefix, value, richPos }) => {
      const { host, toolbarAction } = await mountRuntime({ site: 'yaohuo', intentKind: 'create-topic', mode });
      await toolbarAction('format');
      const tool = [...host.querySelectorAll<HTMLButtonElement>('button')].find(
        (button) => button.textContent === label
      )!;
      await act(async () => tool.click());
      const input = host.querySelector<HTMLElement & { editor: Editor }>('.yaohuo-ubb')!;
      if (mode === 'rich') {
        expect(input.editor.state.selection.from).toBe(richPos);
      } else {
        const view = EditorView.findFromDOM(host.querySelector('.cm-editor')!)!;
        expect(view.state.doc.toString()).toBe(value);
        expect(view.state.selection.main.from).toBe(prefix.length);
      }
    }
  );

  it('keeps a selected UBB atom when inserting a face and completing an upload beside it', async () => {
    const { host, send, toolbarAction } = await mountRuntime({
      site: 'yaohuo',
      intentKind: 'create-topic',
      markdown: '[movie]https://example.com/test.mp4[/movie]'
    });
    const editor = host.querySelector<HTMLElement & { editor: Editor }>('.yaohuo-ubb')!.editor;
    await act(async () => editor.commands.setNodeSelection(1));
    await toolbarAction('yaohuo-face');
    expect(host.querySelector('[data-expression="true"]')).toBeTruthy();
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="淡定"]')!.click());
    expect(editor.state.doc.firstChild?.content.content.map((node) => node.type.name)).toEqual([
      'yaohuoVideo',
      'yaohuoImage'
    ]);
    await act(async () => editor.commands.setNodeSelection(1));
    await send({
      type: 'COMMAND',
      payload: { name: 'begin-image-upload', uploadId: 'beside-video', documentEpoch: 0 }
    });
    await send({
      type: 'COMMAND',
      payload: {
        name: 'finish-image-upload',
        uploadId: 'beside-video',
        documentEpoch: 0,
        markdown: '[img]https://example.com/new.jpg[/img]'
      }
    });
    expect(editor.state.doc.firstChild?.content.content.map((node) => node.type.name)).toEqual([
      'yaohuoVideo',
      'yaohuoImage',
      'yaohuoImage'
    ]);
  });

  it('sets a classic reply face separately from inserting a body expression', async () => {
    const { host, send, postMessage, toolbarAction, toolbarState } = await mountRuntime({
      site: 'yaohuo',
      markdown: '回复'
    });
    const message = (kind: string, name: string) =>
      postMessage.mock.calls
        .map(([raw]) => JSON.parse(String(raw)))
        .findLast(
          (entry) => entry.type === kind && (entry.payload.action === name || entry.payload.requestId === name)
        );
    await toolbarAction('yaohuo-face');
    const face = host.querySelector<HTMLButtonElement>('button[aria-label="淡定"]')!;
    await act(async () => face.click());
    const faceRequest = message('REQUEST_HOST_ACTION', 'select-yaohuo-face');
    expect(faceRequest.payload.data).toBe('淡定.gif');
    await send({
      type: 'COMMAND',
      payload: { name: 'host-action-result', requestId: faceRequest.payload.requestId }
    });
    expect(host.querySelector('button[aria-label="淡定"]')).toBeNull();
    expect(toolbarState()?.builder).toBeNull();
    await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'classic-face' } });
    expect(message('SNAPSHOT', 'classic-face')?.payload.snapshot.markdown).toBe('回复');

    await toolbarAction('yaohuo-face');
    expect(host.querySelector('button[aria-label="淡定"]')?.getAttribute('aria-pressed')).toBe('true');
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="无表情"]')!.click());
    const clearFaceRequest = message('REQUEST_HOST_ACTION', 'select-yaohuo-face');
    await toolbarAction('emoji');
    await send({
      type: 'COMMAND',
      payload: { name: 'host-action-result', requestId: clearFaceRequest.payload.requestId }
    });
    expect(toolbarState()?.builder).toBe('yaohuo-emoji');
    expect(host.querySelector('button[aria-label="淡定"]')).toBeNull();
    const packRequest = message('REQUEST_HOST_ACTION', 'load-yaohuo-emoji');
    const url = 'https://www.yaohuo.me/NetCSS/Emoji/example.gif';
    const fallback = 'https://cdn.example.com/working.gif';
    await send({
      type: 'COMMAND',
      payload: {
        name: 'host-action-result',
        requestId: packRequest.payload.requestId,
        result: [{ label: '测试表情', urls: [url, fallback] }]
      }
    });
    const packButton = host.querySelector<HTMLButtonElement>('button[aria-label="测试表情"]')!;
    await act(async () => packButton.querySelector('img')!.dispatchEvent(new Event('error')));
    await act(async () => packButton.click());
    expect(host.querySelector('.yaohuo-inline-expression img')?.getAttribute('src')).toBe(fallback);
    expect(host.querySelector('.builder-panel')).toBeNull();
    await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'body-emoji' } });
    expect(message('SNAPSHOT', 'body-emoji')?.payload.snapshot.markdown).toContain('[img]' + fallback + '[/img]');
    await toolbarAction('emoji');
    expect(host.querySelector('button[aria-label="测试表情"]')).not.toBeNull();
    expect(message('REQUEST_HOST_ACTION', 'load-yaohuo-emoji')?.payload.requestId).toBe(packRequest.payload.requestId);
  });

  it('shows uploaded photos without a badge and preserves inline UBB expressions', async () => {
    const photo = '[img]https://cdn.example.com/photo.png[/img]';
    const emoji = '[img]https://www.yaohuo.me/NetCSS/Emoji/example.gif[/img]';
    const { host, send, postMessage } = await mountRuntime({
      site: 'yaohuo',
      mode: 'rich',
      markdown: photo + '\n喜爱' + emoji
    });
    const photoView = host.querySelector<HTMLElement>('.yaohuo-image-card')!;
    const inlineEmoji = host.querySelector<HTMLImageElement>('.yaohuo-inline-expression img')!;
    const image = photoView.querySelector<HTMLImageElement>('img')!;
    expect(inlineEmoji.getAttribute('src')).toContain('/NetCSS/Emoji/');
    expect(inlineEmoji.parentElement?.textContent).toBe('');
    await act(async () => inlineEmoji.dispatchEvent(new Event('error')));
    expect(host.querySelector('.yaohuo-inline-expression')?.textContent).toBe('表情');
    await act(async () => image.dispatchEvent(new Event('load')));
    expect(photoView.querySelector<HTMLElement>('[role="status"]')?.hidden).toBe(true);
    await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'yaohuo-media-preview' } });
    const snapshot = postMessage.mock.calls
      .map(([raw]) => JSON.parse(String(raw)))
      .findLast((message) => message.payload?.requestId === 'yaohuo-media-preview')?.payload.snapshot;
    expect(snapshot.markdown).toBe(photo + '\n喜爱' + emoji);
  });

  it('recognizes a restored CDN emoji by exact recent URL and preserves a photo from the same host', async () => {
    const fallback = 'https://cdn.example.com/working.gif';
    const photo = 'https://cdn.example.com/photo.gif';
    const { host, send, postMessage } = await mountRuntime({
      site: 'yaohuo',
      markdown: '[img]' + fallback + '[/img][img]' + photo + '[/img]'
    });
    const reads = postMessage.mock.calls
      .map(([raw]) => JSON.parse(raw))
      .filter((entry) => entry.payload?.data === 'recent');
    expect(reads).toHaveLength(1);
    await send({
      type: 'COMMAND',
      payload: {
        name: 'host-action-result',
        requestId: reads[0].payload.requestId,
        result: [{ label: '已选表情', urls: [fallback] }]
      }
    });
    expect(host.querySelector('.yaohuo-inline-expression img')?.getAttribute('src')).toBe(fallback);
    expect(host.querySelector('.yaohuo-image-card img')?.getAttribute('src')).toBe(photo);
  });

  it.each([
    ['emoji', 'load-yaohuo-emoji'],
    ['mention', 'load-yaohuo-mentions']
  ] as const)('shows the original %s loading error and retries the current query', async (tool, action) => {
    const { host, send, toolbarAction, postMessage } = await mountRuntime({ site: 'yaohuo' });
    await toolbarAction(tool);
    const requests = () =>
      postMessage.mock.calls.map(([raw]) => JSON.parse(raw)).filter((entry) => entry.payload?.action === action);
    await send({
      type: 'COMMAND',
      payload: {
        name: 'host-action-result',
        requestId: requests()[0].payload.requestId,
        error: '妖火登录已失效，请重新登录'
      }
    });
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('妖火登录已失效，请重新登录');
    await act(async () => host.querySelector<HTMLButtonElement>('[role="alert"] button')!.click());
    expect(requests().map(({ payload }) => payload.data)).toEqual([
      requests()[0].payload.data,
      requests()[0].payload.data
    ]);
  });

  it('applies external classic-face changes only to their active Yaohuo document', async () => {
    const { host, send, toolbarAction } = await mountRuntime({ site: 'yaohuo', documentEpoch: 7 });
    await toolbarAction('yaohuo-face');
    const face = host.querySelector<HTMLButtonElement>('button[aria-label="淡定"]')!;
    await send({ type: 'SET_YAOHUO_FACE', payload: { documentEpoch: 6, face: '淡定.gif' } });
    expect(face.getAttribute('aria-pressed')).toBe('false');
    await send({ type: 'SET_YAOHUO_FACE', payload: { documentEpoch: 7, face: '淡定.gif' } });
    expect(face.getAttribute('aria-pressed')).toBe('true');
  });

  it.each([false, true])(
    'preserves a one-character UBB source edit through both editors (initial HTML: %s)',
    async (initialDocument) => {
      const movie = '[movie]https://example.invalid/a.mp4|https://example.invalid/a.png[/movie]';
      const original = 'A \t\r\nB\rC\ninline ' + movie + ' end\r\n' + movie + '\n[code]\r' + movie + '\r[/code]\r\n\n';
      const { host, send, postMessage, toolbarAction } = await mountRuntime({
        site: 'yaohuo',
        mode: 'source',
        markdown: original,
        initialDocument
      });
      const snapshot = async (id: string) => {
        await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: id } });
        return postMessage.mock.calls.map(([raw]) => JSON.parse(raw)).findLast((msg) => msg.payload?.requestId === id)
          ?.payload.snapshot.markdown;
      };
      expect(await snapshot('initial-ubb')).toBe(original);
      const source = EditorView.findFromDOM(host)!;
      await act(async () => source.dispatch({ changes: { from: 0, to: 1, insert: 'Z' }, selection: { anchor: 1 } }));
      const expected = 'Z' + original.slice(1);
      for (const mode of ['rich', 'source', 'rich']) {
        await toolbarAction('toggle-mode');
        expect(await snapshot('ubb-as-' + mode)).toBe(expected);
      }
      expect(host.querySelectorAll('[data-composer-node="yaohuo-video"]')).toHaveLength(2);
      expect(host.querySelector('video')).toBeNull();
      expect(host.querySelector('.yaohuo-video-card img')?.getAttribute('referrerpolicy')).toBe('no-referrer');
      const editor = host.querySelector<HTMLElement & { editor: Editor }>('.composer-document')!.editor;
      expect(editor.extensionManager.extensions.some((extension) => extension.name === 'markdown')).toBe(false);
      await act(async () => editor.view.dispatch(editor.state.tr.insertText('Y', 1, 2)));
      expect(await snapshot('rich-edited-ubb')).toBe('Y' + original.slice(1));
    }
  );

  it.each(['rich', 'source'] as const)(
    'retains end-of-line ownership through %s line deletion, undo and redo',
    async (mode) => {
      const raw = 'A\r\nB\rC\nD';
      const { host, send, postMessage } = await mountRuntime({ site: 'yaohuo', mode, markdown: raw });
      if (mode === 'source') {
        const source = EditorView.findFromDOM(host)!;
        await act(async () => source.dispatch({ changes: { from: 1, to: 2 } }));
      } else {
        const editor = host.querySelector<HTMLElement & { editor: Editor }>('.composer-document')!.editor;
        await act(async () => editor.view.dispatch(editor.state.tr.delete(2, 4)));
      }
      const state = async () => {
        await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'ubb-history' } });
        return postMessage.mock.calls
          .map(([json]) => JSON.parse(json))
          .findLast((msg) => msg.payload?.requestId === 'ubb-history')?.payload.snapshot.markdown;
      };
      expect(await state()).toBe('AB\rC\nD');
      await send({ type: 'COMMAND', payload: { name: 'undo' } });
      expect(await state()).toBe(raw);
      await send({ type: 'COMMAND', payload: { name: 'redo' } });
      expect(await state()).toBe('AB\rC\nD');
    }
  );

  it.each(['rich', 'source'] as const)('round-trips mixed UBB through the %s clipboard', async (mode) => {
    const movie = '[movie]https://example.invalid/a.mp4[/movie]';
    const text = 'A\r\n\r' + movie + ' \t\rB\n';
    const { host, send, postMessage } = await mountRuntime({ site: 'yaohuo', mode, markdown: '' });
    const input = host.querySelector<HTMLElement>(mode === 'rich' ? '.composer-document' : '.cm-content')!;
    const sendClipboard = async (
      type: 'copy' | 'paste',
      getData: () => string,
      setData: (type: string, text: string) => void
    ) => {
      await act(async () => {
        const event = new Event(type, { bubbles: true, cancelable: true });
        Object.defineProperty(event, 'clipboardData', { value: { getData, setData, clearData: () => undefined } });
        input.dispatchEvent(event);
      });
    };
    const noWrite = () => undefined;
    await sendClipboard('paste', () => text, noWrite);
    await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'ubb-paste' } });
    expect(
      postMessage.mock.calls.map(([json]) => JSON.parse(json)).findLast((msg) => msg.payload?.requestId === 'ubb-paste')
        ?.payload.snapshot.markdown
    ).toBe(text);
    if (mode === 'source') {
      const source = EditorView.findFromDOM(host)!;
      await act(async () => {
        source.focus();
        source.dispatch({ selection: { anchor: 0, head: source.state.doc.length } });
      });
    } else {
      const editor = (input as HTMLElement & { editor: Editor }).editor;
      await act(async () => editor.commands.setTextSelection({ from: 1, to: editor.state.doc.content.size - 1 }));
    }
    const copied = vi.fn();
    await sendClipboard('copy', () => '', copied);
    expect(copied).toHaveBeenCalledWith('text/plain', text);
    await act(async () => {
      const paste = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(paste, 'clipboardData', { value: { types: ['image/png'], getData: () => '' } });
      input.dispatchEvent(paste);
    });
    await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'image-only-paste' } });
    expect(
      postMessage.mock.calls
        .map(([json]) => JSON.parse(json))
        .findLast((msg) => msg.payload?.requestId === 'image-only-paste')?.payload.snapshot.markdown
    ).toBe(text);
  });

  it('copies a selected video atom as raw UBB and wraps a partial text selection', async () => {
    const movie = '[movie]https://example.invalid/a.mp4[/movie]';
    const { host, send, postMessage, toolbarAction } = await mountRuntime({
      site: 'yaohuo',
      markdown: 'AB' + movie + 'C'
    });
    const input = host.querySelector<HTMLElement & { editor: Editor }>('.yaohuo-ubb')!;
    const { editor } = input;
    await act(async () => editor.commands.setNodeSelection(3));
    const copy = vi.fn();
    const event = new Event('copy', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', { value: { clearData: () => undefined, setData: copy } });
    await act(async () => input.dispatchEvent(event));
    expect(copy).toHaveBeenCalledWith('text/plain', movie);
    await act(async () => editor.commands.setTextSelection({ from: 1, to: 3 }));
    await toolbarAction('format');
    const bold = [...host.querySelectorAll<HTMLButtonElement>('button')].find(
      (button) => button.textContent === '粗体'
    );
    expect(bold).toBeDefined();
    await act(async () => bold!.click());
    await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'ubb-format' } });
    expect(
      postMessage.mock.calls
        .map(([json]) => JSON.parse(json))
        .findLast((msg) => msg.payload?.requestId === 'ubb-format')?.payload.snapshot.markdown
    ).toBe('[b]AB[/b]' + movie + 'C');
  });

  it.each(['rich', 'source'] as const)('inserts a confirmed video at the %s reply cursor', async (mode) => {
    const movie = '[movie]https://example.invalid/a.mp4[/movie]';
    const { host, send, postMessage, toolbarAction } = await mountRuntime({ site: 'yaohuo', mode, markdown: 'AB' });
    if (mode === 'rich') {
      const editor = host.querySelector<HTMLElement & { editor: Editor }>('.yaohuo-ubb')!.editor;
      await act(async () => editor.commands.setTextSelection(2));
    } else {
      const view = EditorView.findFromDOM(host.querySelector('.cm-editor')!)!;
      await act(async () => view.dispatch({ selection: { anchor: 1 } }));
    }
    await toolbarAction('upload-video');
    const upload = [...host.querySelectorAll<HTMLButtonElement>('button')].find((button) =>
      button.textContent?.startsWith('上传视频')
    );
    expect(upload).toBeDefined();
    await act(async () => upload!.click());
    const request = postMessage.mock.calls
      .map(([raw]) => JSON.parse(raw))
      .findLast((msg) => msg.payload?.action === 'upload-video');
    expect(request).toBeDefined();
    await activateToolbarUpload(send, request);
    const uploadId = request.payload.data.uploadId;
    await send({
      type: 'COMMAND',
      payload: {
        name: 'upload-feedback',
        documentEpoch: 0,
        uploadId,
        label: '已发送 20%',
        fraction: 0.2,
        cancelable: true
      }
    });
    expect(host.querySelector('progress')?.value).toBe(0.2);
    expect(host.querySelector('.composer-image-upload button')?.textContent).toBe('取消上传');
    const cancel = host.querySelector('.composer-image-upload button');
    await send({
      type: 'COMMAND',
      payload: {
        name: 'upload-feedback',
        documentEpoch: 0,
        uploadId,
        label: '等待服务器响应…',
        fraction: 1,
        cancelable: true
      }
    });
    expect(host.querySelector('.composer-image-upload button')).toBe(cancel);
    expect(host.querySelector('.composer-image-upload [role="status"]')?.textContent).toBe('等待服务器响应…');
    await send({
      type: 'COMMAND',
      payload: {
        name: 'upload-feedback',
        documentEpoch: 0,
        uploadId: 'previous',
        label: '已发送 10%',
        fraction: 0.1,
        cancelable: true
      }
    });
    expect(host.querySelector('progress')?.value).toBe(1);
    await send({
      type: 'COMMAND',
      payload: { name: 'host-action-result', requestId: request.payload.requestId, result: { markdown: movie } }
    });
    await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'ubb-upload' } });
    expect(
      postMessage.mock.calls
        .map(([json]) => JSON.parse(json))
        .findLast((msg) => msg.payload?.requestId === 'ubb-upload')?.payload.snapshot.markdown
    ).toBe('A' + movie + 'B');
    expect(host.querySelector('.composer-image-upload')).toBeNull();
  });

  it.each(['rich', 'source'] as const)('keeps %s reply text visible while the Yaohuo tools are open', async (mode) => {
    const { host, toolbarAction, postMessage } = await mountRuntime({ site: 'yaohuo', mode, markdown: '保留正文' });
    const editor = host.querySelector(mode === 'rich' ? '.editor-pane' : '.source-pane')!;
    for (const action of ['yaohuo-face', 'emoji', 'upload-image', 'upload-video', 'mention', 'format'] as const) {
      await toolbarAction(action);
      expect(editor.classList.contains('active')).toBe(true);
      expect(editor.getAttribute('aria-hidden')).not.toBe('true');
      const panel = host.querySelector<HTMLElement>('.builder-panel')!;
      expect(panel).toBeTruthy();
      expect(panel.hasAttribute('aria-modal')).toBe(false);
      expect(panel.parentElement?.hasAttribute('data-expanded')).toBe(false);
      const expressions = action === 'yaohuo-face' || action === 'emoji';
      expect(panel.parentElement?.hasAttribute('data-floating-expressions')).toBe(expressions);
      const notification = postMessage.mock.calls
        .map(([raw]) => JSON.parse(raw))
        .findLast((entry) => entry.type === 'PANEL_CHANGED');
      expect(notification?.payload).toEqual({
        documentEpoch: 0,
        open: true,
        ...(expressions ? { layout: 'expression' } : {})
      });
      await act(async () => editor.querySelector<HTMLElement>('.ProseMirror, .cm-content')!.focus());
      expect(host.querySelector('.builder-panel')).toBeNull();
    }
  });

  it('lets Yaohuo reply photos use their full height while retaining the separate video cover layout', async () => {
    const { host } = await mountRuntime({
      site: 'yaohuo',
      runtimeStyle: true,
      markdown:
        '[img]https://example.invalid/tall.png[/img]\n[movie]https://example.invalid/a.mp4|https://example.invalid/cover.png[/movie]'
    });
    const photo = host.querySelector<HTMLImageElement>('.yaohuo-image-card img')!;
    const cover = host.querySelector<HTMLImageElement>('.yaohuo-video-card img')!;
    expect(getComputedStyle(photo).maxHeight).toBe('none');
    expect(getComputedStyle(cover).maxHeight).toContain('280px');
  });

  it.each([
    {
      tool: '链接',
      address: 'https://example.invalid/page',
      markup: '[url=https://example.invalid/page]https://example.invalid/page[/url]'
    },
    { tool: '音频', address: 'https://example.invalid/a.mp3', markup: '[audio]https://example.invalid/a.mp3[/audio]' }
  ])('inserts the Yaohuo $tool from the floating reply form', async ({ tool, address, markup }) => {
    const { host, send, postMessage, toolbarAction } = await mountRuntime({ site: 'yaohuo', markdown: 'AB' });
    const editor = host.querySelector<HTMLElement & { editor: Editor }>('.yaohuo-ubb')!.editor;
    await act(async () => editor.commands.setTextSelection(2));
    await toolbarAction('format');
    const panel = host.querySelector('.builder-panel')!;
    const button = [...panel.querySelectorAll<HTMLButtonElement>('button')].find((item) => item.textContent === tool)!;
    await act(async () => button.click());
    const form = panel.querySelector<HTMLFormElement>('form.yaohuo-link-fields')!;
    expect(form).toBeTruthy();
    expect(host.querySelector('.editor-pane.active')?.getAttribute('aria-hidden')).not.toBe('true');
    const input = form.querySelector<HTMLInputElement>('input')!;
    await act(async () => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    expect(form.querySelector('[role="alert"]')?.textContent).toBe(
      tool === '链接' ? '请输入有效的链接地址' : '请输入有效的音频地址'
    );
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, address);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(form.querySelector('[role="alert"]')).toBeNull();
    await act(async () => button.click());
    expect(input.value).toBe(address);
    await act(async () => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'yaohuo-floating-link' } });
    expect(host.querySelector('.builder-panel')).toBeNull();
    expect(
      postMessage.mock.calls
        .map(([raw]) => JSON.parse(raw))
        .findLast((entry) => entry.payload?.requestId === 'yaohuo-floating-link')?.payload.snapshot.markdown
    ).toBe('A' + markup + 'B');
  });

  it('starts another Yaohuo link tool without the previous address or error', async () => {
    const { host, toolbarAction } = await mountRuntime({ site: 'yaohuo' });
    await toolbarAction('format');
    const buttons = [...host.querySelectorAll<HTMLButtonElement>('.yaohuo-panel-actions button')];
    await act(async () => buttons.find((item) => item.textContent === '链接')!.click());
    const previous = host.querySelector<HTMLInputElement>('[aria-label="链接地址"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(previous, '旧地址');
      previous.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => previous.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    await act(async () => buttons.find((item) => item.textContent === '音频')!.click());
    expect(host.querySelector<HTMLInputElement>('[aria-label="音频地址"]')!.value).toBe('');
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it.each([
    {
      tool: '音频',
      value: 'https://example.invalid/song.mp3',
      markup: '[audio]https://example.invalid/song.mp3[/audio]',
      error: '请输入有效的音频地址'
    },
    {
      tool: '网易云音乐',
      value: '123456',
      markup: '[wymusic]123456[/wymusic]',
      error: '请输入有效的歌曲 ID 或链接'
    }
  ])(
    'keeps a selected UBB atom when inserting Yaohuo $tool and shows a field-specific error',
    async ({ tool, value, markup, error }) => {
      const movie = '[movie]https://example.invalid/a.mp4[/movie]';
      const { host, send, postMessage, toolbarAction } = await mountRuntime({
        site: 'yaohuo',
        intentKind: 'create-topic',
        markdown: movie
      });
      const editor = host.querySelector<HTMLElement & { editor: Editor }>('.yaohuo-ubb')!.editor;
      await act(async () => editor.commands.setNodeSelection(1));
      await toolbarAction('format');
      const panel = host.querySelector('.builder-panel')!;
      const button = [...panel.querySelectorAll<HTMLButtonElement>('button')].find(
        (item) => item.textContent === tool
      )!;
      await act(async () => button.click());
      const form = panel.querySelector<HTMLFormElement>('form.yaohuo-link-fields')!;
      const input = form.querySelector<HTMLInputElement>('input')!;
      await act(async () => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
      expect(form.querySelector('[role="alert"]')?.textContent).toBe(error);
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
      await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'yaohuo-tool-beside-atom' } });
      expect(
        postMessage.mock.calls
          .map(([raw]) => JSON.parse(raw))
          .findLast((entry) => entry.payload?.requestId === 'yaohuo-tool-beside-atom')?.payload.snapshot.markdown
      ).toBe(movie + markup);
    }
  );

  it.each(
    (['yaohuo', 'nodeseek', 'linuxdo'] as const).flatMap((site) =>
      (['rich', 'source'] as const).map((mode) => ({ site, mode }))
    )
  )('cancels a $site $mode reply upload once without adding upload feedback to the draft', async ({ site, mode }) => {
    const { host, send, postMessage } = await mountRuntime({ site, mode, markdown: '原草稿' });
    const uploadId = 'cancel-local-upload';
    await send({ type: 'COMMAND', payload: { name: 'begin-image-upload', documentEpoch: 0, uploadId } });
    await send({
      type: 'COMMAND',
      payload: { name: 'upload-feedback', label: '正在上传…', documentEpoch: 0, uploadId, cancelable: true }
    });
    const button = host.querySelector<HTMLButtonElement>('.composer-inline-upload button:not([hidden])')!;
    await act(async () => {
      button.click();
      button.click();
    });
    const cancels = postMessage.mock.calls
      .map(([raw]) => JSON.parse(raw))
      .filter((entry) => entry.payload?.action === 'cancel-upload');
    expect(cancels).toHaveLength(1);
    expect(cancels[0].payload.data).toEqual({ uploadId });
    expect(button.disabled).toBe(true);
    await send({ type: 'COMMAND', payload: { name: 'host-action-result', requestId: cancels[0].payload.requestId } });
    await send({ type: 'COMMAND', payload: { name: 'finish-image-upload', documentEpoch: 0, uploadId } });
    await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'cancel-upload-snapshot' } });
    expect(host.querySelector('.composer-image-upload')).toBeNull();
    expect(
      postMessage.mock.calls
        .map(([raw]) => JSON.parse(raw))
        .findLast((entry) => entry.payload?.requestId === 'cancel-upload-snapshot')?.payload.snapshot.markdown
    ).toBe('原草稿');
  });

  it('updates the complete rich link around a caret', async () => {
    const { host, toolbarAction } = await mountRuntime({ markdown: '[abcdef](https://old.example/)' });
    const editor = host.querySelector<HTMLElement & { editor: Editor }>('.composer-document')!.editor;
    await act(async () => editor.commands.setTextSelection(4));
    await toolbarAction('link');
    const panel = host.querySelector<HTMLElement>('[aria-label="链接设置"]')!;
    const input = panel.querySelector<HTMLInputElement>('input[type="url"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'https://new.example/');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => panel.querySelector<HTMLButtonElement>('[aria-label="应用链接"]')!.click());
    expect(editor.getMarkdown()).toBe('[abcdef](https://new.example/)');
  });
  it('announces the first edit before scheduling an edit-topic autosave', async () => {
    const { host, postMessage } = await mountRuntime({ intentKind: 'edit-topic', mode: 'source', markdown: '原文' });
    const source = EditorView.findFromDOM(host.querySelector('.cm-editor')!)!;
    postMessage.mockClear();
    await act(async () => source.dispatch({ changes: { from: 2, insert: '修改' } }));
    const messages = postMessage.mock.calls.map(([raw]) => JSON.parse(String(raw)));
    expect(messages).toContainEqual(
      expect.objectContaining({ type: 'STATE_CHANGED', payload: expect.objectContaining({ revision: 1 }) })
    );
    expect(messages.some((message) => message.type === 'SNAPSHOT')).toBe(false);
  });

  it('keeps a single GFM header when inserting a row before it', async () => {
    const { host } = await mountRuntime({ markdown: '| 姓名 |\n| --- |\n| 小明 |' });
    const editor = host.querySelector<HTMLElement & { editor: Editor }>('.composer-document')!.editor;
    await act(async () => {
      editor.commands.setTextSelection(4);
      editor.commands.addRowBefore();
    });
    const rows = [...host.querySelectorAll('.ProseMirror table tr')];
    expect(rows.map((row) => row.firstElementChild?.tagName)).toEqual(['TH', 'TD', 'TD']);
    expect(rows.map((row) => row.textContent)).toEqual(['', '姓名', '小明']);
  });

  it('uses the active theme surface for attachment chips', async () => {
    const css = readFileSync('src/ui/composer/editorRuntime.css', 'utf8');
    const variable = css.match(/a\.composer-attachment\s*\{[^}]*background:\s*var\((--[\w-]+)\)/)![1]!;
    for (const color of ['#eeeeee', '#222222']) {
      await mountRuntime({ theme: { ...TEST_THEME, surface2: color } });
      expect(document.documentElement.style.getPropertyValue(variable)).toBe(color);
    }
  });

  it.each(['details', 'poll'] as const)('inserts a source %s block between independent paragraphs', async (kind) => {
    const { host, toolbarAction, postMessage, send } = await mountRuntime({ mode: 'source', markdown: '前后' });
    const view = EditorView.findFromDOM(host.querySelector('.cm-editor')!)!;
    await act(async () => view.dispatch({ selection: { anchor: 1 } }));
    await toolbarAction(kind === 'details' ? 'private' : 'poll');
    if (kind === 'poll') {
      const request = postMessage.mock.calls
        .map(([raw]) => JSON.parse(String(raw)))
        .findLast((event) => event.payload?.action === 'load-linuxdo-poll-capabilities');
      await send({
        type: 'COMMAND',
        payload: {
          name: 'host-action-result',
          requestId: request.payload.requestId,
          result: { groups: [], canUseStaffResults: false, canCreate: true, defaultPublic: false }
        }
      });
    }
    const panel = host.querySelector<HTMLElement>('[role="dialog"]')!;
    const button =
      kind === 'details'
        ? [...panel.querySelectorAll('button')].find((button) => button.textContent === 'Details')
        : panel.querySelector<HTMLButtonElement>('.primary');
    await act(async () => button!.click());
    const markdown = view.state.doc.toString();
    expect(markdown).toMatch(/^前\n\n\[(?:details|poll)/);
    expect(markdown).toMatch(/\[\/(?:details|poll)\]\n\n后$/);
  });

  it('reports a toolbar upload bridge failure while snapshots keep working', async () => {
    const { postMessage, send, toolbarAction } = await mountRuntime({ markdown: '保留草稿' });
    const alert = vi.spyOn(window, 'alert').mockImplementation(() => undefined);
    await toolbarAction('upload-image');
    const messages = () => postMessage.mock.calls.map(([raw]) => JSON.parse(String(raw)));
    const request = messages().findLast((event) => event.payload?.action === 'upload-image');
    await send({
      type: 'COMMAND',
      payload: { name: 'host-action-result', requestId: request.payload.requestId, error: '无法选择图片' }
    });
    await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'after-upload' } });
    expect(alert).not.toHaveBeenCalled();
    expect(messages()).toContainEqual(
      expect.objectContaining({ type: 'ERROR', payload: expect.objectContaining({ message: '无法选择图片' }) })
    );
    expect(messages().findLast((event) => event.payload?.requestId === 'after-upload').payload.snapshot.markdown).toBe(
      '保留草稿'
    );
  });

  it('preserves an explicit public poll setting when capabilities arrive', async () => {
    const { host, postMessage, send, toolbarAction } = await mountRuntime();
    await toolbarAction('poll');
    const panel = host.querySelector<HTMLElement>('[aria-label="LinuxDo 投票"]')!;
    await act(async () => panel.querySelector<HTMLButtonElement>('[aria-label="展开高级设置"]')!.click());
    const visibility = [...panel.querySelectorAll('label')]
      .find((label) => label.textContent?.includes('投票公开性'))!
      .querySelector('select')!;
    expect(visibility.value).toBe('');
    await act(async () => {
      visibility.value = 'true';
      visibility.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(visibility.value).toBe('true');
    const request = postMessage.mock.calls
      .map(([raw]) => JSON.parse(String(raw)))
      .findLast((event) => event.payload?.action === 'load-linuxdo-poll-capabilities');
    await send({
      type: 'COMMAND',
      payload: {
        name: 'host-action-result',
        requestId: request.payload.requestId,
        result: { groups: [], canUseStaffResults: false, canCreate: true, defaultPublic: false }
      }
    });
    expect(visibility.value).toBe('true');
  });

  it.each(['source', 'rich'] as const)('keeps a pending poll alone empty in %s status and snapshots', async (mode) => {
    const poll = normalizePendingNodeSeekPoll({
      localId: 'poll_12345',
      title: '选择',
      options: ['A', 'B'],
      multiple: false,
      isPublic: true
    });
    const { postMessage, send } = await mountRuntime({
      site: 'nodeseek',
      mode,
      markdown: nodeSeekPendingPollToken(poll.localId),
      pendingNodeSeekPolls: [poll]
    });
    const messages = () => postMessage.mock.calls.map(([raw]) => JSON.parse(String(raw)));
    await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'poll-only' } });
    expect(messages().findLast((e) => e.type === 'SNAPSHOT').payload.snapshot.isEmpty).toBe(true);
    expect(messages().findLast((e) => e.type === 'STATE_CHANGED').payload.isEmpty).toBe(true);
  });

  it('rejects an image insertion inside a protected source poll and accepts one at its boundary', async () => {
    const poll = normalizePendingNodeSeekPoll({
      localId: 'poll_12345',
      title: '选择',
      options: ['A', 'B'],
      multiple: false,
      isPublic: true
    });
    const token = nodeSeekPendingPollToken(poll.localId);
    const { host, send, postMessage } = await mountRuntime({
      site: 'nodeseek',
      mode: 'source',
      markdown: token,
      pendingNodeSeekPolls: [poll]
    });
    const view = EditorView.findFromDOM(host.querySelector('.cm-editor')!)!;
    const image = '![图片](https://example.test/a.png)';
    for (const [pos, accepted] of [
      [4, false],
      [token.length, true]
    ] as const) {
      await act(async () => view.dispatch({ selection: { anchor: pos } }));
      const upload = { uploadId: 'pick-' + pos, documentEpoch: 0 };
      await send({ type: 'COMMAND', payload: { name: 'begin-image-upload', ...upload } });
      await send({ type: 'COMMAND', payload: { name: 'finish-image-upload', ...upload, markdown: image } });
      const result = postMessage.mock.calls
        .map(([raw]) => JSON.parse(String(raw)))
        .findLast((e) => e.type === 'UPLOAD_COMMAND_RESULT');
      expect(result.payload.accepted).toBe(accepted);
      expect(view.state.doc.toString()).toBe(accepted ? token + image : token);
    }
  });

  it.each(['rich', 'source'] as const)(
    'hands the last queued DOM edit to a closing %s draft before its observer callback',
    async (mode) => {
      const { host, postMessage } = await mountRuntime({ mode, markdown: '草稿', documentEpoch: 7 });
      const text = host.querySelector(mode === 'rich' ? '.composer-document p' : '.cm-line')!.firstChild as Text;
      const request = { type: 'REQUEST_SNAPSHOT', payload: { requestId: 'closing-edit', closeDocumentEpoch: 7 } };
      await act(async () => {
        text.appendData('，新输入𠮷');
        window.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(request) }));
        const reply = postMessage.mock.calls
          .map(([raw]) => JSON.parse(raw))
          .findLast((message) => message.payload?.requestId === 'closing-edit');
        expect(reply).toMatchObject({
          type: 'SNAPSHOT',
          payload: { documentEpoch: 7, snapshot: { markdown: '草稿，新输入𠮷', revision: 1, mode } }
        });
      });
    }
  );

  it.each(['rich', 'source'] as const)(
    'hands off a closing %s snapshot when composition commits in its own epoch',
    async (mode) => {
      const { host, postMessage, send } = await mountRuntime({ mode, markdown: '草稿', documentEpoch: 7 });
      const input = host.querySelector<HTMLElement>(mode === 'rich' ? '.composer-document' : '.cm-content')!;
      const reply = (id: string) =>
        postMessage.mock.calls.map(([raw]) => JSON.parse(raw)).findLast((message) => message.payload?.requestId === id);
      const close = (requestId: string, closeDocumentEpoch: number) =>
        send({ type: 'REQUEST_SNAPSHOT', payload: { requestId, closeDocumentEpoch } });
      await act(async () => {
        input.focus();
        input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '拼' }));
      });
      await close('in-composition', 7);
      expect(reply('in-composition')).toBeUndefined();
      await act(async () => {
        const text = input.querySelector(mode === 'rich' ? 'p' : '.cm-line')!.firstChild as Text;
        text.appendData('拼');
        input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '拼' }));
        await new Promise(requestAnimationFrame);
      });
      await vi.waitFor(() =>
        expect(reply('in-composition')).toMatchObject({
          type: 'SNAPSHOT',
          payload: { documentEpoch: 7, snapshot: { markdown: '草稿拼', mode } }
        })
      );
      await close('old-document', 6);
      expect(reply('old-document')).toMatchObject({
        type: 'ERROR',
        payload: { documentEpoch: 6, code: 'close-snapshot-unavailable' }
      });
      await close('committed', 7);
      expect(reply('committed')).toMatchObject({
        type: 'SNAPSHOT',
        payload: { documentEpoch: 7, snapshot: { markdown: '草稿拼', revision: 1, mode } }
      });
    }
  );
  it('answers a close request before the first INIT', async () => {
    const { send, postMessage } = await mountRuntime({ initialize: false });
    await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'early-close', closeDocumentEpoch: 1 } });
    expect(postMessage.mock.calls.map(([raw]) => JSON.parse(raw))).toContainEqual({
      type: 'ERROR',
      payload: expect.objectContaining({
        requestId: 'early-close',
        documentEpoch: 1,
        code: 'close-snapshot-unavailable'
      })
    });
  });
  it.each([
    ['create-topic', 'OLD', 0, 'NEW'],
    ['private-message', 'SEND-OLD', 4, '']
  ] as const)(
    'starts a new source undo history for replacement %s content',
    async (intentKind, original, from, replacement) => {
      const { host, send } = await mountRuntime({ documentEpoch: 1, intentKind, mode: 'source', markdown: original });
      const view = EditorView.findFromDOM(host)!;
      view.dispatch({ changes: { from, to: original.length } });
      await send({
        type: 'INIT',
        payload: {
          documentEpoch: 2,
          site: 'linuxdo',
          intentKind,
          mode: 'source',
          markdown: replacement,
          pendingNodeSeekPolls: [],
          theme: TEST_THEME
        }
      });
      await send({ type: 'COMMAND', payload: { name: 'undo' } });
      expect(EditorView.findFromDOM(host)?.state.doc.toString()).toBe(replacement);
      const next = EditorView.findFromDOM(host)!;
      next.dispatch({ changes: { from: next.state.doc.length, insert: '新增' } });
      await send({ type: 'COMMAND', payload: { name: 'undo' } });
      expect(next.state.doc.toString()).toBe(replacement);
    }
  );

  it('hands off the first and last rich-text character while its placeholder follows the document', async () => {
    const { host, postMessage } = await mountRuntime({ markdown: '', documentEpoch: 7 });
    const input = host.querySelector<HTMLElement>('.composer-document')!;
    expect(input.dataset.empty).toBe('true');
    for (const [revision, markdown] of [
      [1, '首字𠮷'],
      [2, '']
    ] as const) {
      await act(async () => {
        const paragraph = input.querySelector('p')!;
        if (markdown) paragraph.prepend(document.createTextNode(markdown));
        else paragraph.firstChild!.remove();
        const requestId = 'placeholder-' + revision;
        const request = { type: 'REQUEST_SNAPSHOT', payload: { requestId, closeDocumentEpoch: 7 } };
        window.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(request) }));
        const reply = postMessage.mock.calls
          .map(([raw]) => JSON.parse(raw))
          .findLast((message) => message.payload?.requestId === requestId);
        expect(reply).toMatchObject({
          type: 'SNAPSHOT',
          payload: { snapshot: { markdown, revision, isEmpty: !markdown } }
        });
        expect(input.dataset.empty).toBe(String(!markdown));
      });
    }
  });

  it('creates the source editor on its first switch and preserves it on later switches', async () => {
    const { host, send } = await mountRuntime({ mode: 'rich', markdown: '保留初始正文' });
    expect(host.querySelector('.cm-editor')).toBeNull();
    await send({ type: 'SET_MODE', payload: { mode: 'source' } });
    const source = host.querySelector('.cm-editor');
    expect(source?.textContent).toContain('保留初始正文');
    await send({ type: 'SET_MODE', payload: { mode: 'rich' } });
    await send({ type: 'SET_MODE', payload: { mode: 'source' } });
    expect(host.querySelector('.cm-editor')).toBe(source);
  });

  it('hydrates rich images only when entering rich mode from an initial source draft', async () => {
    const url = 'https://example.com/image.png';
    const { host, send } = await mountRuntime({ mode: 'source', markdown: '![正文图片](' + url + ')' });
    expect(host.querySelector('.editor-pane img')).toBeNull();
    await send({ type: 'SET_MODE', payload: { mode: 'rich' } });
    expect(host.querySelector('.editor-pane img')?.getAttribute('src')).toBe(url);
  });

  it('mounts the local gesture fixture through the same Markdown command as the device runner', async () => {
    const { host, send } = await mountRuntime({ mode: 'rich', markdown: '正文' });
    const image =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/RTc9bQAAAABJRU5ErkJggg==';
    await send({ type: 'COMMAND', payload: { name: 'insert-markdown', markdown: `![wz-proof-image](${image})` } });
    expect(host.querySelector('.ProseMirror .composer-image img[alt="wz-proof-image"]')?.getAttribute('src')).toBe(
      image
    );
  });

  it('updates the receive tool for the current member and ignores a stale document message', async () => {
    const { host, postMessage, send, toolbarAction } = await mountRuntime({
      site: 'nodeseek',
      mode: 'source',
      documentEpoch: 7,
      markdown: '账号切换时保留',
      nodeSeekMemberId: '42'
    });
    await toolbarAction('stardust');
    const members = () =>
      [...host.querySelectorAll<HTMLInputElement>('[aria-label="Stardust 收款卡片"] input')].map(
        (input) => input.value
      );
    expect(members()).toContain('42');
    await send({ type: 'SET_NODESEEK_MEMBER', payload: { documentEpoch: 6, memberId: '999' } });
    expect(members()).toContain('42');
    await send({ type: 'SET_NODESEEK_MEMBER', payload: { documentEpoch: 7, memberId: '84' } });
    expect(members()).toContain('84');
    await send({ type: 'SET_NODESEEK_MEMBER', payload: { documentEpoch: 7, memberId: null } });
    expect(members()).toContain('账号待确认');
    await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'member-change' } });
    expect(
      postMessage.mock.calls.map(([raw]) => JSON.parse(raw)).findLast((entry) => entry.type === 'SNAPSHOT')?.payload
        .snapshot.markdown
    ).toBe('账号切换时保留');
  });

  it('preserves nested task items and checked states in editable Markdown', async () => {
    const { host } = await mountRuntime({ site: 'nodeseek', markdown: '- [ ] parent\n  - [x] child' });
    const editor = host.querySelector<HTMLElement & { editor: Editor }>('.composer-document')!.editor;
    const list = editor.state.doc.firstChild!;
    const parent = list.firstChild!;
    const child = parent.lastChild!.firstChild!;

    expect(list.type.name).toBe('taskList');
    expect(parent.type.name).toBe('taskItem');
    expect(parent.attrs.checked).toBe(false);
    expect(child.type.name).toBe('taskItem');
    expect(child.attrs.checked).toBe(true);
    expect(editor.getMarkdown()).toMatch(/- \[ \] parent\n\s+- \[x\] child/);
  });

  it('preserves Roman and nested lettered lists around a GFM table when leaving source mode', async () => {
    const markdown = [
      'iv) 外层',
      '    a) 内层',
      'v) 下一项',
      '',
      '左 | 右',
      '--- | ---',
      '1 | 2',
      '',
      'AA. 首项',
      'AB. 次项'
    ].join('\n');
    const { host, send } = await mountRuntime({ mode: 'source', markdown });
    await send({ type: 'SET_MODE', payload: { mode: 'rich' } });
    const editor = host.querySelector<HTMLElement & { editor: Editor }>('.composer-document')!.editor;
    const doc = editor.state.doc;
    expect(doc.child(0).type.name).toBe('orderedList');
    expect(doc.child(0).attrs).toMatchObject({ type: 'i', start: 4 });
    expect(doc.child(0).firstChild!.lastChild!.attrs).toMatchObject({ type: 'a', start: 1 });
    expect(doc.child(1).type.name).toBe('table');
    expect(doc.child(1).lastChild!.textContent).toBe('12');
    expect(doc.child(2).attrs).toMatchObject({ type: 'A', start: 27 });
  });

  it('switches an edited long source draft without splitting every remaining paragraph into lines', async () => {
    const paragraphs = Array.from({ length: 128 }, (_, n) =>
      `段落 ${n} ${'普通正文 Mixed İ 😀 '.repeat(18)}`.trimEnd()
    );
    const markdown = paragraphs.join('\n\n');
    const lastParagraph = paragraphs[paragraphs.length - 1];
    const { host, send } = await mountRuntime({ site: 'nodeseek', mode: 'source', markdown, waitForFrame: false });
    const source = EditorView.findFromDOM(host.querySelector('.cm-editor')!)!;
    await act(async () => source.dispatch({ changes: { from: 0, insert: '新增' } }));
    const split = vi.spyOn(String.prototype, 'split');
    let splitCharacters = 0;
    try {
      await send({ type: 'SET_MODE', payload: { mode: 'rich' } });
      for (const [i, args] of split.mock.calls.entries()) {
        const separator: unknown = args[0];
        const text = String(split.mock.contexts[i]);
        if (separator === '\n' && args[1] === undefined && text.includes(lastParagraph)) splitCharacters += text.length;
      }
    } finally {
      split.mockRestore();
    }
    const editor = host.querySelector<HTMLElement & { editor: Editor }>('.composer-document')!.editor;
    expect(editor.getMarkdown()).toBe(`新增${markdown}`);
    expect(splitCharacters).toBeLessThan(markdown.length * 12);
  });

  it.each(['linuxdo', 'nodeseek'] as const)(
    'serializes each unchanged %s rich document once while keeping snapshots current',
    async (site) => {
      const { host, send, postMessage } = await mountRuntime({
        site,
        markdown: '**保留正文**\n\n![图](https://example.com/image.png)',
        documentEpoch: 7,
        waitForFrame: false
      });
      const editor = host.querySelector<HTMLElement & { editor: Editor }>('.composer-document')!.editor;
      const serialize = vi.spyOn(editor, 'getMarkdown');
      const counts: number[] = [];
      const snapshot = async (requestId: string, documentEpoch = 7) => {
        await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId } });
        const message = postMessage.mock.calls
          .map(([raw]) => JSON.parse(String(raw)))
          .findLast((entry) => entry.payload?.requestId === requestId);
        expect(message).toMatchObject({ type: 'SNAPSHOT', payload: { requestId, documentEpoch } });
        return message.payload.snapshot;
      };
      const initial = await snapshot('initial');
      expect(initial).toMatchObject({ revision: 0, mode: 'rich', validationIssues: [] });
      expect(await snapshot('repeated')).toEqual(initial);
      const document = editor.state.doc;
      await act(async () => editor.commands.setTextSelection({ from: 1, to: 3 }));
      await send({ type: 'COMMAND', payload: { name: 'begin-image-upload', documentEpoch: 7, uploadId: 'cached' } });
      expect(await snapshot('upload-anchor')).toEqual(initial);
      await send({ type: 'COMMAND', payload: { name: 'finish-image-upload', documentEpoch: 7, uploadId: 'cached' } });
      expect(await snapshot('upload-canceled')).toEqual(initial);
      expect(editor.state.doc).toBe(document);
      counts.push(serialize.mock.calls.length);

      await act(async () => editor.view.dispatch(editor.state.tr.insertText('新增', 1)));
      const edited = await snapshot('edited');
      expect(edited).toMatchObject({ revision: 1, markdown: expect.stringContaining('新增') });
      expect(await snapshot('edited-repeated')).toEqual(edited);
      counts.push(serialize.mock.calls.length);
      await send({ type: 'COMMAND', payload: { name: 'undo' } });
      expect((await snapshot('undo')).markdown).toBe(initial.markdown);
      counts.push(serialize.mock.calls.length);
      await send({ type: 'COMMAND', payload: { name: 'redo' } });
      expect((await snapshot('redo')).markdown).toBe(edited.markdown);
      counts.push(serialize.mock.calls.length);

      await send({
        type: 'INIT',
        payload: {
          documentEpoch: 8,
          site,
          intentKind: 'reply',
          markdown: '替换文档',
          pendingNodeSeekPolls: [],
          mode: 'rich',
          theme: TEST_THEME
        }
      });
      expect(await snapshot('initialized', 8)).toMatchObject({ revision: 0, markdown: '替换文档' });
      counts.push(serialize.mock.calls.length);
      await act(async () => editor.commands.setContent('同修订替换', { contentType: 'markdown', emitUpdate: false }));
      expect(await snapshot('programmatic', 8)).toMatchObject({ revision: 0, markdown: '同修订替换' });
      counts.push(serialize.mock.calls.length);
      await send({ type: 'SET_MODE', payload: { mode: 'source' } });
      const source = EditorView.findFromDOM(host.querySelector('.cm-editor')!)!;
      await act(async () => source.dispatch({ changes: { from: source.state.doc.length, insert: '源码新增' } }));
      expect(await snapshot('source', 8)).toMatchObject({ revision: 1, markdown: '同修订替换源码新增' });
      await send({ type: 'SET_MODE', payload: { mode: 'rich' } });
      expect(await snapshot('rich', 8)).toMatchObject({ revision: 1, markdown: '同修订替换源码新增' });
      counts.push(serialize.mock.calls.length);
      await send({ type: 'DESTROY' });
      expect(editor.isDestroyed).toBe(true);
      console.info(JSON.stringify({ benchmark: 'rich-document-serializations', site, counts }));
      expect(counts).toEqual([1, 2, 3, 4, 5, 6, 7]);
    }
  );

  it('edits a rich paragraph without scanning the whole document for unchanged table headers and keeps undo intact', async () => {
    const headerExtension = composerEditorExtensions().find((extension) => extension.name === 'strictGfmTableHeaders');
    if (!headerExtension?.config.addProseMirrorPlugins)
      throw new Error('The production table header extension is missing');
    const pluginFactory = vi.spyOn(headerExtension.config, 'addProseMirrorPlugins');
    const markdown = [
      '开头正文',
      ...Array.from({ length: 128 }, (_, index) => `普通段落 ${index}`),
      '# 标题',
      '| 名称 | 数量 |\n| --- | --- |\n| 原文 | 2 |'
    ].join('\n\n');
    const { host, send } = await mountRuntime({ markdown });
    const editor = (host.querySelector('.composer-document') as HTMLElement & { editor: Editor }).editor;
    const plugins = pluginFactory.mock.results
      .flatMap((result) => (result.type === 'return' ? result.value : []))
      .filter((plugin) => editor.state.plugins.includes(plugin) && plugin.spec.appendTransaction);
    pluginFactory.mockRestore();
    expect(plugins).toHaveLength(1);
    const plugin = plugins[0]!;
    const append = plugin.spec.appendTransaction;
    if (!append) throw new Error('The installed table header transaction hook is missing');
    const before = editor.getJSON();
    const beforeMarkdown = editor.getMarkdown();
    let checkingHeaders = false;
    let wholeDocumentPasses = 0;
    let visitedNodes = 0;
    const descendants = ProseMirrorNode.prototype.descendants;
    const scan = vi.spyOn(ProseMirrorNode.prototype, 'descendants').mockImplementation(function (
      this: ProseMirrorNode,
      visit
    ) {
      if (!checkingHeaders || this.type.name !== 'doc') return descendants.call(this, visit);
      wholeDocumentPasses += 1;
      return descendants.call(this, (node, position, parent, index) => {
        visitedNodes += 1;
        return visit(node, position, parent, index);
      });
    });
    const headerAppend = vi.spyOn(plugin.spec, 'appendTransaction').mockImplementation(function (
      this: typeof plugin,
      ...args
    ) {
      checkingHeaders = true;
      try {
        return append.apply(this, args);
      } finally {
        checkingHeaders = false;
      }
    });
    try {
      await act(async () => editor.view.dispatch(editor.state.tr.insertText('新增', 2)));
      expect(headerAppend).toHaveBeenCalled();
    } finally {
      headerAppend.mockRestore();
      scan.mockRestore();
    }
    expect(editor.getMarkdown()).toBe(beforeMarkdown.replace('开头正文', '开新增头正文'));
    await send({ type: 'COMMAND', payload: { name: 'undo' } });
    expect(editor.getJSON()).toEqual(before);
    expect(editor.getMarkdown()).toBe(beforeMarkdown);
    expect({ wholeDocumentPasses, visitedNodes }).toEqual({ wholeDocumentPasses: 0, visitedNodes: 0 });
  });

  it('blocks rich text mutations during settlement and unlocks on a replacement document', async () => {
    const { host, send, postMessage } = await mountRuntime({ markdown: '已发送', documentEpoch: 3 });
    await send({
      type: 'REQUEST_SNAPSHOT',
      payload: { requestId: 'settle', submission: { documentEpoch: 3 } }
    });
    expect(host.querySelector('.ProseMirror')?.getAttribute('contenteditable')).toBe('false');
    await send({ type: 'COMMAND', payload: { name: 'insert-markdown', markdown: '迟到写入' } });
    await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'locked' } });
    const reply = postMessage.mock.calls
      .map(([raw]) => JSON.parse(String(raw)))
      .findLast((reply) => reply.payload.requestId === 'locked');
    expect(reply.payload.snapshot).toMatchObject({ revision: 0, markdown: '已发送' });
    await send({
      type: 'INIT',
      payload: {
        documentEpoch: 4,
        site: 'linuxdo',
        intentKind: 'reply',
        markdown: '',
        pendingNodeSeekPolls: [],
        mode: 'rich',
        theme: TEST_THEME
      }
    });
    expect(host.querySelector('.ProseMirror')?.getAttribute('contenteditable')).toBe('true');
    await send({ type: 'COMMAND', payload: { name: 'insert-markdown', markdown: '新文档' } });
    await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'replacement' } });
    const replacement = postMessage.mock.calls
      .map(([raw]) => JSON.parse(String(raw)))
      .findLast((reply) => reply.payload.requestId === 'replacement');
    expect(replacement.payload.snapshot.markdown).toBe('新文档');
  });

  it.each(['linuxdo', 'nodeseek'] as const)(
    'edits ordinary %s source text without materializing the unchanged document',
    async (site) => {
      let markdown = `## 标题\n\n${'普通正文，保留 Markdown 格式。\n'.repeat(128)}`;
      if (site === 'nodeseek') markdown += `\n${nodeSeekPendingPollToken('source_guard')}`;
      const { host, send, postMessage } = await mountRuntime({ site, mode: 'source', markdown });
      const source = EditorView.findFromDOM(host.querySelector('.cm-editor')!)!;
      let wholeDocumentReads = 0;
      for (const inserted of ['甲', '乙', '丙']) {
        const from = Math.floor(markdown.length / 2);
        const materialize = vi.spyOn(source.state.doc, 'toString');
        try {
          await act(async () => source.dispatch({ changes: { from, insert: inserted } }));
          wholeDocumentReads += materialize.mock.calls.length;
        } finally {
          materialize.mockRestore();
        }
        markdown = markdown.slice(0, from) + inserted + markdown.slice(from);
      }
      await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'ordinary-source-edits' } });
      const reply = postMessage.mock.calls
        .map(([raw]) => JSON.parse(String(raw)))
        .findLast((message) => message.payload?.requestId === 'ordinary-source-edits');
      expect(reply.payload.snapshot).toMatchObject({ markdown, mode: 'source', revision: 3 });
      expect(wholeDocumentReads).toBe(0);
    }
  );

  it.each([nodeSeekPendingPollToken('source_guard'), 'nsapp://vote?id=12345'])(
    'keeps source poll protection correct after edits, insertion and removal for %s',
    async (token) => {
      const prefix = '## 标题\n\n开头\n\n';
      let markdown = `${prefix}${token}\n\n结尾`;
      const { host, send, postMessage } = await mountRuntime({ site: 'nodeseek', mode: 'source', markdown });
      const source = EditorView.findFromDOM(host.querySelector('.cm-editor')!)!;
      const dispatch = async (from: number, to: number, insert = '') => {
        await act(async () => source.dispatch({ changes: { from, to, insert } }));
      };
      await dispatch(prefix.length + 2, prefix.length + 3);
      expect(source.state.doc.toString()).toBe(markdown);

      await dispatch(0, 2, '###');
      markdown = `###${markdown.slice(2)}`;
      const firstToken = markdown.indexOf(token);
      await dispatch(firstToken + 2, firstToken + 2, '破坏');
      expect(source.state.doc.toString()).toBe(markdown);

      await dispatch(markdown.length, markdown.length, `\n\n${token}`);
      markdown += `\n\n${token}`;
      const addedToken = markdown.lastIndexOf(token);
      await dispatch(addedToken + 2, addedToken + 3);
      expect(source.state.doc.toString()).toBe(markdown);

      await dispatch(firstToken, firstToken + token.length);
      markdown = markdown.slice(0, firstToken) + markdown.slice(firstToken + token.length);
      await dispatch(markdown.indexOf(token), markdown.indexOf(token) + token.length, '普通替换正文');
      markdown = markdown.replace(token, '普通替换正文');
      await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'protected-source-edits' } });
      const reply = postMessage.mock.calls
        .map(([raw]) => JSON.parse(String(raw)))
        .findLast((message) => message.payload?.requestId === 'protected-source-edits');
      expect(reply.payload.snapshot.markdown).toBe(markdown);
    }
  );

  it.each([
    ['a trimmed poll ID across lines', '<!-- wz:nodeseek-poll: \nsource_guard\n -->', true],
    [
      'an unfinished prefix before another poll',
      `<!-- wz:nodeseek-poll:unfinished\n\n${nodeSeekPendingPollToken('source_guard')}`,
      true
    ]
  ] as const)('preserves source protection for %s', async (_label, initial, protectedToken) => {
    let markdown = `## 标题\n\n${initial}`;
    const { host, send, postMessage } = await mountRuntime({ site: 'nodeseek', mode: 'source', markdown });
    const source = EditorView.findFromDOM(host.querySelector('.cm-editor')!)!;
    await act(async () => source.dispatch({ changes: { from: 0, insert: '前缀\n' } }));
    markdown = `前缀\n${markdown}`;
    const inside = markdown.lastIndexOf('source_guard');
    await act(async () => source.dispatch({ changes: { from: inside, to: inside + 1 } }));
    if (!protectedToken) markdown = markdown.slice(0, inside) + markdown.slice(inside + 1);
    expect(source.state.doc.toString()).toBe(markdown);
    await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'unusual-source-poll' } });
    const reply = postMessage.mock.calls
      .map(([raw]) => JSON.parse(String(raw)))
      .findLast((message) => message.payload?.requestId === 'unusual-source-poll');
    expect(reply.payload.snapshot.markdown).toBe(markdown);
  });

  it('protects a poll formed by disjoint source changes and releases two removed poll ranges', async () => {
    const local = nodeSeekPendingPollToken('source_guard');
    let markdown = `nsapp://vote?\nid=12345\n\n普通正文\n\n${local}`;
    const { host, send, postMessage } = await mountRuntime({ site: 'nodeseek', mode: 'source', markdown });
    const source = EditorView.findFromDOM(host.querySelector('.cm-editor')!)!;
    const newline = markdown.indexOf('\n');
    const ordinary = markdown.indexOf('普通正文');
    await act(async () =>
      source.dispatch({
        changes: [
          { from: newline, to: newline + 1 },
          { from: ordinary, to: ordinary, insert: '新前缀' }
        ]
      })
    );
    markdown = markdown.replace('vote?\nid=', 'vote?id=').replace('普通正文', '新前缀普通正文');
    const digit = markdown.indexOf('12345');
    const localStart = markdown.indexOf(local);
    await act(async () => source.dispatch({ changes: { from: digit, to: digit + 1 } }));
    expect(source.state.doc.toString()).toBe(markdown);
    await act(async () => source.dispatch({ changes: { from: localStart + 2, to: localStart + 3 } }));
    expect(source.state.doc.toString()).toBe(markdown);

    const remote = 'nsapp://vote?id=12345';
    await act(async () =>
      source.dispatch({
        changes: [
          { from: 0, to: remote.length, insert: '前文' },
          { from: localStart, to: localStart + local.length, insert: '后文' }
        ]
      })
    );
    markdown = markdown.replace(remote, '前文').replace(local, '后文');
    await act(async () => source.dispatch({ changes: { from: 1, to: 2, insert: '言' } }));
    markdown = `前言${markdown.slice(2)}`;
    await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'disjoint-source-edits' } });
    const reply = postMessage.mock.calls
      .map(([raw]) => JSON.parse(String(raw)))
      .findLast((message) => message.payload?.requestId === 'disjoint-source-edits');
    expect(reply.payload.snapshot.markdown).toBe(markdown);
  });

  it('returns a request error for oversized source text and recovers after editing', async () => {
    const { host, send, postMessage } = await mountRuntime({
      mode: 'source',
      intentKind: 'edit-reply',
      markdown: '正文',
      documentEpoch: 7
    });
    const source = EditorView.findFromDOM(host.querySelector('.cm-editor')!)!;
    await act(async () => {
      source.dispatch({
        changes: { from: 0, to: source.state.doc.length, insert: 'a'.repeat(MAX_COMPOSER_MARKDOWN_LENGTH + 1) }
      });
    });
    await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'oversized' } });
    const replies = () => postMessage.mock.calls.map(([raw]) => JSON.parse(String(raw)));
    const error = replies().findLast((reply) => reply.payload.requestId === 'oversized');
    expect(error.type).toBe('ERROR');
    expect(error).toEqual({
      type: 'ERROR',
      payload: { documentEpoch: 7, requestId: 'oversized', revision: 1, code: 'too-long', message: '正文超过允许长度' }
    });
    expect(composerEditorMessageSchema.safeParse(error).success).toBe(true);
    expect(source.state.doc.length).toBe(MAX_COMPOSER_MARKDOWN_LENGTH + 1);
    await send({ type: 'REQUEST_EDIT_RECOVERY', payload: { requestId: 'stale-edit', documentEpoch: 6 } });
    expect(replies().filter((reply) => reply.type === 'EDIT_RECOVERY')).toHaveLength(0);
    await send({ type: 'REQUEST_EDIT_RECOVERY', payload: { requestId: 'edit-copy', documentEpoch: 7 } });
    const parts = replies().filter(
      (reply) => reply.type === 'EDIT_RECOVERY' && reply.payload.requestId === 'edit-copy'
    );
    expect(parts.map((part) => part.payload.text).join('').length).toBe(MAX_COMPOSER_MARKDOWN_LENGTH + 1);
    expect(parts.map((part) => part.payload.text).join('') === source.state.doc.toString()).toBe(true);
    expect(parts.every((part) => composerEditorMessageSchema.safeParse(part).success)).toBe(true);
    await act(async () => {
      source.dispatch({ changes: { from: 0, to: source.state.doc.length, insert: '修正后的正文' } });
    });
    await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'recovered' } });
    const recovered = replies().findLast((reply) => reply.payload.requestId === 'recovered');
    expect(composerEditorMessageSchema.safeParse(recovered).success).toBe(true);
    expect(recovered.payload.snapshot.markdown).toBe('修正后的正文');
  });

  it('returns a request error when a new poll exceeds the sidecar limit', async () => {
    const pendingNodeSeekPolls = Array.from({ length: 20 }, (_, index) =>
      normalizePendingNodeSeekPoll({
        localId: `existing_${index}`,
        title: `投票 ${index}`,
        multiple: false,
        isPublic: false,
        options: ['A', 'B']
      })
    );
    const { host, send, postMessage, toolbarAction } = await mountRuntime({
      site: 'nodeseek',
      mode: 'source',
      markdown: pendingNodeSeekPolls.map((poll) => nodeSeekPendingPollToken(poll.localId)).join('\n\n'),
      intentKind: 'edit-reply',
      pendingNodeSeekPolls
    });
    await toolbarAction('poll');
    const title = host.querySelector<HTMLInputElement>('[aria-label="NodeSeek 投票"] input[aria-label="投票标题"]');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(title, '新增投票');
      title?.dispatchEvent(new Event('input', { bubbles: true }));
      host.querySelector<HTMLButtonElement>('[aria-label="NodeSeek 投票"] .primary')?.click();
    });
    await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'too-many-polls' } });
    const error = postMessage.mock.calls
      .map(([raw]) => JSON.parse(String(raw)))
      .findLast((reply) => reply.payload.requestId === 'too-many-polls');
    expect(error.type).toBe('ERROR');
    expect(error.payload).toMatchObject({ code: 'too-many-polls', message: '本地投票超过允许数量' });
    await send({ type: 'REQUEST_EDIT_RECOVERY', payload: { requestId: 'poll-copy', documentEpoch: 0 } });
    const recoveredPolls = postMessage.mock.calls
      .map(([raw]) => JSON.parse(String(raw)))
      .filter((reply) => reply.type === 'EDIT_RECOVERY' && reply.payload.requestId === 'poll-copy')
      .map((reply) => reply.payload.text)
      .join('');
    expect(recoveredPolls).toContain('新增投票');
    expect(recoveredPolls).toContain('投票 19');
    expect(composerEditorMessageSchema.safeParse(error).success).toBe(true);
    expect(
      EditorView.findFromDOM(host.querySelector('.cm-editor')!)!
        .state.doc.toString()
        .match(/wz:nodeseek-poll:/g)
    ).toHaveLength(21);
  });

  it('bounds missing poll diagnostics without rejecting or truncating the draft snapshot', async () => {
    const markdown = Array.from({ length: 101 }, (_, i) => nodeSeekPendingPollToken(`missing_${i}`)).join('\n');
    const { send, postMessage } = await mountRuntime({ site: 'nodeseek', mode: 'source', markdown });
    await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'many-errors' } });
    const reply = postMessage.mock.calls
      .map(([raw]) => JSON.parse(String(raw)))
      .findLast((reply) => reply.payload.requestId === 'many-errors');
    expect(composerEditorMessageSchema.safeParse(reply).success).toBe(true);
    expect(reply.payload.snapshot.markdown.trim()).toBe(markdown.trim());
    expect(reply.payload.snapshot.validationIssues).toHaveLength(100);
  });

  it.each(['rich', 'source'] as const)('sends each poll sidecar once for repeated %s poll tokens', async (mode) => {
    const poll = normalizePendingNodeSeekPoll({
      localId: 'repeated_poll',
      title: '投票',
      multiple: false,
      isPublic: false,
      options: ['A', 'B']
    });
    const markdown = Array.from({ length: 21 }, () => nodeSeekPendingPollToken(poll.localId)).join('\n\n');
    const { send, postMessage } = await mountRuntime({
      site: 'nodeseek',
      mode,
      markdown,
      pendingNodeSeekPolls: [poll]
    });
    await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'repeated-polls' } });
    const reply = postMessage.mock.calls
      .map(([raw]) => JSON.parse(String(raw)))
      .findLast((reply) => reply.payload.requestId === 'repeated-polls');
    expect(composerEditorMessageSchema.safeParse(reply).success).toBe(true);
    expect(reply.payload.snapshot.pendingNodeSeekPolls).toEqual([poll]);
    expect(reply.payload.snapshot.markdown.trim()).toBe(markdown.trim());
  });

  it('locks the captured revision of the matching document during submission settlement', async () => {
    const { host, send, postMessage } = await mountRuntime({
      mode: 'source',
      markdown: '已发送',
      documentEpoch: 7,
      waitForFrame: false
    });
    const source = EditorView.findFromDOM(host.querySelector('.cm-editor')!)!;
    await act(async () => source.dispatch({ changes: { from: source.state.doc.length, insert: '后续输入' } }));
    await send({
      type: 'REQUEST_SNAPSHOT',
      payload: { requestId: 'old', submission: { documentEpoch: 6 } }
    });
    const old = postMessage.mock.calls
      .map(([raw]) => JSON.parse(String(raw)))
      .findLast((reply) => reply.payload.requestId === 'old');
    expect(old.payload.snapshot).toMatchObject({ revision: 1, markdown: '已发送后续输入' });
    await act(async () => source.dispatch({ changes: { from: source.state.doc.length, insert: '仍可输入' } }));
    expect(source.state.doc.toString()).toBe('已发送后续输入仍可输入');
    await send({
      type: 'REQUEST_SNAPSHOT',
      payload: { requestId: 'current', submission: { documentEpoch: 7 } }
    });
    const current = postMessage.mock.calls
      .map(([raw]) => JSON.parse(String(raw)))
      .findLast((reply) => reply.payload.requestId === 'current');
    expect(current.payload.snapshot.revision).toBe(2);
    await act(async () => source.dispatch({ changes: { from: source.state.doc.length, insert: '结算期间' } }));
    expect(source.state.doc.toString()).toBe('已发送后续输入仍可输入');
    expect(host.querySelector('.source-pane')?.classList.contains('active')).toBe(true);
    await send({ type: 'SET_READ_ONLY', payload: { readOnly: false } });
    await act(async () => source.dispatch({ changes: { from: source.state.doc.length, insert: '恢复输入' } }));
    expect(source.state.doc.toString()).toBe('已发送后续输入仍可输入恢复输入');
  });

  it.each(
    (['rich', 'source'] as const).flatMap((mode) =>
      (['close', 'read-only'] as const).map((reason) => ({ mode, reason }))
    )
  )('keeps the new $mode focus when $reason and reopening occur before the next frame', async ({ mode, reason }) => {
    const { host, send } = await mountRuntime({ mode, markdown: '保留正文', waitForFrame: false });
    const input = host.querySelector<HTMLElement>(mode === 'rich' ? '.ProseMirror' : '.cm-content')!;
    await act(async () => input.focus());
    expect(document.activeElement).toBe(input);
    const frames: FrameRequestCallback[] = [];
    const requestFrame = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      frames.push(callback);
      return frames.length;
    });
    try {
      if (reason === 'close') await send({ type: 'COMMAND', payload: { name: 'blur' } });
      else {
        await send({ type: 'SET_READ_ONLY', payload: { readOnly: true } });
        await send({ type: 'SET_READ_ONLY', payload: { readOnly: false } });
      }
      await send({ type: 'COMMAND', payload: { name: 'focus' } });
      await act(async () => frames.splice(0).forEach((callback) => callback(performance.now())));
    } finally {
      requestFrame.mockRestore();
    }
    expect(document.activeElement).toBe(input);
    expect(input.textContent).toBe('保留正文');
  });

  it.each(
    (['linuxdo', 'nodeseek'] as const).flatMap((site) =>
      (
        [
          { intentKind: 'create-topic', label: '主题正文', nextIntentKind: 'reply', nextLabel: '回复正文' },
          { intentKind: 'edit-topic', label: '主题正文', nextIntentKind: 'private-message', nextLabel: '回复正文' },
          { intentKind: 'reply', label: '回复正文', nextIntentKind: 'edit-topic', nextLabel: '主题正文' },
          { intentKind: 'private-message', label: '回复正文', nextIntentKind: 'create-topic', nextLabel: '主题正文' }
        ] as const
      ).map((intent) => ({ site, ...intent }))
    )
  )(
    'names the $site $intentKind source input through mode switches and a new empty document',
    async ({ site, intentKind, label, nextIntentKind, nextLabel }) => {
      const { host, send, toolbarAction } = await mountRuntime({ site, intentKind });
      const richInput = host.querySelector<HTMLElement>('.ProseMirror')!;
      expect(richInput.getAttribute('aria-label')).toBe(`${label}富文本编辑器`);
      const switchMode = async (mode: 'rich' | 'source') => {
        if (intentKind === 'create-topic' || intentKind === 'edit-topic') {
          await toolbarAction('more');
          await act(async () => {
            host
              .querySelector<HTMLButtonElement>(`button[aria-label="切换到${mode === 'source' ? '源码' : '富文本'}"]`)!
              .click();
            await new Promise(requestAnimationFrame);
          });
        } else {
          // Reply and message mode controls live in the native composer header.
          await send({ type: 'SET_MODE', payload: { mode } });
        }
      };

      await switchMode('source');
      const source = EditorView.findFromDOM(host.querySelector('.cm-editor')!)!;
      const input = source.contentDOM;
      expect(input.getAttribute('aria-label')).toBe(`${label}源码编辑器`);
      expect(input.getAttribute('role')).toBe('textbox');
      expect(input.getAttribute('aria-multiline')).toBe('true');
      expect(input.getAttribute('contenteditable')).toBe('true');
      expect(input.closest('.source-pane')?.getAttribute('aria-hidden')).not.toBe('true');
      expect(richInput.closest('.editor-pane')?.getAttribute('aria-hidden')).toBe('true');

      await switchMode('rich');
      expect(richInput.getAttribute('aria-label')).toBe(`${label}富文本编辑器`);
      expect(richInput.closest('.editor-pane')?.getAttribute('aria-hidden')).not.toBe('true');
      expect(input.closest('.source-pane')?.getAttribute('aria-hidden')).toBe('true');

      await send({
        type: 'INIT',
        payload: {
          documentEpoch: 1,
          site,
          intentKind: nextIntentKind,
          markdown: '',
          pendingNodeSeekPolls: [],
          mode: 'source',
          theme: TEST_THEME
        }
      });
      expect(EditorView.findFromDOM(host.querySelector('.cm-editor')!)).toBe(source);
      expect(source.contentDOM).toBe(input);
      expect(input.getAttribute('aria-label')).toBe(`${nextLabel}源码编辑器`);
      expect(input.getAttribute('role')).toBe('textbox');
      expect(input.getAttribute('aria-multiline')).toBe('true');
      expect(input.getAttribute('contenteditable')).toBe('true');
      expect(input.closest('.source-pane')?.getAttribute('aria-hidden')).not.toBe('true');
      expect(richInput.closest('.editor-pane')?.getAttribute('aria-hidden')).toBe('true');
      expect(source.state.doc.toString()).toBe('');
    }
  );

  it.each(['rich', 'source'] as const)(
    'awaits prepare-panel before blurring or opening the %s link form',
    async (mode) => {
      const { host, send, postMessage } = await mountRuntime({
        documentEpoch: 7,
        mode,
        markdown: '保留选区'
      });
      const input = host.querySelector<HTMLElement>(mode === 'rich' ? '.ProseMirror' : '.cm-content')!;
      await act(async () => input.focus());
      const blur = vi.spyOn(input, 'blur');
      postMessage.mockClear();
      await send({ type: 'COMMAND', payload: { name: 'toolbar-action', documentEpoch: 7, action: 'link' } });
      expect(blur).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(input);
      expect(host.querySelector('[aria-label="链接设置"]')).toBeNull();
      const request = postMessage.mock.calls
        .map(([raw]) => JSON.parse(String(raw)))
        .findLast((event) => event.payload?.action === 'prepare-panel');
      expect(request?.payload.data).toEqual({ documentEpoch: 7 });
      const events = () => postMessage.mock.calls.map(([raw]) => JSON.parse(String(raw)));
      const ownership = events().findIndex((event) => event.type === 'PANEL_CHANGED' && event.payload.open);
      expect(ownership).toBeGreaterThanOrEqual(0);
      expect(ownership).toBeLessThan(events().findIndex((event) => event.payload?.action === 'prepare-panel'));
      expect(events()[ownership].payload).toEqual({ documentEpoch: 7, open: true });
      await send({ type: 'COMMAND', payload: { name: 'host-action-result', requestId: request.payload.requestId } });
      await act(async () => {
        await new Promise(requestAnimationFrame);
      });
      expect(blur).toHaveBeenCalled();
      expect(host.querySelector('[aria-label="链接设置"]')).not.toBeNull();
      expect(input.textContent).toBe('保留选区');
      expect(
        events()
          .filter((event) => event.type === 'PANEL_CHANGED')
          .every((event) => event.payload.open)
      ).toBe(true);
      await send({ type: 'COMMAND', payload: { name: 'blur' } });
      expect(events().findLast((event) => event.type === 'PANEL_CHANGED').payload.open).toBe(false);
    }
  );

  it('opens the link form when the host acknowledges a panel request during dispatch', async () => {
    const { host, send, postMessage } = await mountRuntime({ documentEpoch: 7, markdown: '保留选区' });
    postMessage.mockImplementation((raw) => {
      const message = composerEditorMessageSchema.parse(JSON.parse(raw));
      if (message.type !== 'REQUEST_HOST_ACTION' || message.payload.action !== 'prepare-panel') return;
      window.dispatchEvent(
        new MessageEvent('message', {
          data: JSON.stringify({
            type: 'COMMAND',
            payload: { name: 'host-action-result', requestId: message.payload.requestId }
          })
        })
      );
    });
    await send({ type: 'COMMAND', payload: { name: 'toolbar-action', documentEpoch: 7, action: 'link' } });
    expect(host.querySelector('[aria-label="链接设置"]')).not.toBeNull();
  });

  it.each(['blur', 'read-only', 'mode', 'init', 'destroy', 'reject'] as const)(
    'discards prepare-panel acknowledgement after %s invalidates its owner',
    async (reason) => {
      const { host, send, postMessage } = await mountRuntime({
        documentEpoch: 7,
        markdown: '原草稿'
      });
      await send({ type: 'COMMAND', payload: { name: 'toolbar-action', documentEpoch: 7, action: 'link' } });
      const request = postMessage.mock.calls
        .map(([raw]) => JSON.parse(String(raw)))
        .findLast((event) => event.payload?.action === 'prepare-panel');
      expect(request).toBeDefined();
      const panelOpen = () =>
        postMessage.mock.calls
          .map(([raw]) => JSON.parse(String(raw)))
          .findLast((event) => event.type === 'PANEL_CHANGED').payload.open;
      expect(panelOpen()).toBe(true);
      if (reason === 'blur') await send({ type: 'COMMAND', payload: { name: 'blur' } });
      else if (reason === 'read-only') {
        await send({ type: 'SET_READ_ONLY', payload: { readOnly: true } });
        await send({ type: 'SET_READ_ONLY', payload: { readOnly: false } });
      } else if (reason === 'mode') await send({ type: 'SET_MODE', payload: { mode: 'source' } });
      else if (reason === 'destroy') await send({ type: 'DESTROY' });
      else if (reason === 'reject')
        await send({
          type: 'COMMAND',
          payload: { name: 'host-action-result', requestId: request.payload.requestId, error: 'keyboard unavailable' }
        });
      else
        await send({
          type: 'INIT',
          payload: {
            site: 'linuxdo',
            intentKind: 'reply',
            documentEpoch: 8,
            markdown: '新草稿',
            mode: 'rich',
            pendingNodeSeekPolls: [],
            theme: TEST_THEME
          }
        });
      expect(panelOpen()).toBe(false);
      await send({ type: 'COMMAND', payload: { name: 'host-action-result', requestId: request.payload.requestId } });
      expect(host.querySelector('[aria-label="链接设置"]')).toBeNull();
      expect(panelOpen()).toBe(false);
    }
  );

  it('keeps prepare-panel shared by the native toolbar and the HTML format builder', async () => {
    const { host, send, postMessage } = await mountRuntime({
      documentEpoch: 7,
      intentKind: 'create-topic'
    });
    const requests = () =>
      postMessage.mock.calls
        .map(([raw]) => JSON.parse(String(raw)))
        .filter((event) => event.payload?.action === 'prepare-panel');
    await send({ type: 'COMMAND', payload: { name: 'toolbar-action', documentEpoch: 7, action: 'format' } });
    expect(requests()).toHaveLength(1);
    await send({
      type: 'COMMAND',
      payload: { name: 'host-action-result', requestId: requests()[0].payload.requestId }
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[aria-label="文字格式"] button[aria-label="链接"]')!.click();
    });
    expect(requests()).toHaveLength(2);
    expect(host.querySelector('[aria-label="链接设置"]')).toBeNull();
    expect(host.querySelector('[aria-label="文字格式"]')).not.toBeNull();
    await send({
      type: 'COMMAND',
      payload: { name: 'host-action-result', requestId: requests()[1].payload.requestId }
    });
    expect(host.querySelector('[aria-label="链接设置"]')).not.toBeNull();
  });

  it('does not reopen a link after its HTML builder is closed during prepare-panel', async () => {
    const { host, send, postMessage } = await mountRuntime({
      documentEpoch: 7,
      intentKind: 'create-topic'
    });
    const requests = () =>
      postMessage.mock.calls
        .map(([raw]) => JSON.parse(String(raw)))
        .filter((event) => event.payload?.action === 'prepare-panel');
    await send({ type: 'COMMAND', payload: { name: 'toolbar-action', documentEpoch: 7, action: 'format' } });
    await send({
      type: 'COMMAND',
      payload: { name: 'host-action-result', requestId: requests()[0].payload.requestId }
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[aria-label="文字格式"] button[aria-label="链接"]')!.click();
    });
    expect(requests()).toHaveLength(2);
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[aria-label="文字格式"] button[aria-label="关闭"]')!.click();
    });
    await send({
      type: 'COMMAND',
      payload: { name: 'host-action-result', requestId: requests()[1].payload.requestId }
    });
    expect(host.querySelector('[role="dialog"]')).toBeNull();
  });

  it('does not reopen a tool after opening preview during prepare-panel', async () => {
    const { host, send, postMessage } = await mountRuntime({
      documentEpoch: 7,
      intentKind: 'create-topic'
    });
    const requests = () =>
      postMessage.mock.calls
        .map(([raw]) => JSON.parse(String(raw)))
        .filter((event) => event.payload?.action === 'prepare-panel');
    await send({ type: 'COMMAND', payload: { name: 'toolbar-action', documentEpoch: 7, action: 'more' } });
    await send({
      type: 'COMMAND',
      payload: { name: 'host-action-result', requestId: requests()[0].payload.requestId }
    });
    await send({ type: 'COMMAND', payload: { name: 'toolbar-action', documentEpoch: 7, action: 'format' } });
    expect(requests()).toHaveLength(2);
    await act(async () => {
      [...host.querySelectorAll<HTMLButtonElement>('[aria-label="更多编辑工具"] button')]
        .find((button) => button.textContent === '预览')!
        .click();
    });
    await send({
      type: 'COMMAND',
      payload: { name: 'host-action-result', requestId: requests()[1].payload.requestId }
    });
    expect(host.querySelector('[role="dialog"]')).toBeNull();
  });

  it('updates undo and redo while the topic tools stay open', async () => {
    const { host, toolbarAction } = await mountRuntime({ intentKind: 'create-topic', markdown: 'draft' });
    const editor = host.querySelector<HTMLElement & { editor: Editor }>('.composer-document')!.editor;
    await act(async () => editor.commands.insertContent('added'));
    const edited = editor.getMarkdown();
    expect(edited).not.toBe('draft');

    await toolbarAction('more');
    const buttons = [...host.querySelectorAll<HTMLButtonElement>('[aria-label="更多编辑工具"] button')];
    const undo = buttons.find((button) => button.textContent === '撤销')!;
    const redo = buttons.find((button) => button.textContent === '重做')!;
    expect(undo.disabled).toBe(false);
    expect(redo.disabled).toBe(true);

    await act(async () => undo.click());
    expect(editor.getMarkdown()).toBe('draft');
    expect(redo.disabled).toBe(false);
    expect(undo.disabled).toBe(true);

    await act(async () => redo.click());
    expect(editor.getMarkdown()).toBe(edited);
    expect(redo.disabled).toBe(true);
    expect(undo.disabled).toBe(false);
  });

  it.each(
    (['nodeseek', 'linuxdo'] as const).flatMap((site) => (['rich', 'source'] as const).map((mode) => ({ site, mode })))
  )(
    'closes the $site expression panel when the $mode body receives focus and preserves its cache',
    async ({ site, mode }) => {
      for (const intentKind of ['reply', 'private-message'] as const) {
        const { host, toolbarAction, postMessage } = await mountRuntime({
          site,
          mode,
          intentKind,
          runtimeStyle: true,
          markdown: '保留正文',
          discourseEmoji: [{ name: 'smile', url: 'https://linux.do/smile.png' }]
        });
        await toolbarAction('emoji');
        const panel = host.querySelector<HTMLElement>('[data-expression-cache]')!;
        const body = panel.querySelector<HTMLElement>('.builder-body')!;
        const image = panel.querySelector<HTMLImageElement>('.expression-grid:not([hidden]) img')!;
        const navigation = panel.querySelector(site === 'nodeseek' ? '.category-rail' : '.expression-search')!;
        expect(body.contains(navigation)).toBe(false);
        expect(
          getComputedStyle(host.querySelector(mode === 'rich' ? '.editor-pane' : '.source-pane')!).visibility
        ).toBe('hidden');
        expect(
          postMessage.mock.calls
            .map(([raw]) => JSON.parse(String(raw)))
            .findLast((event) => event.type === 'PANEL_CHANGED').payload
        ).toMatchObject({ open: true, layout: 'expression' });
        body.scrollTop = 120;
        await act(async () => image.dispatchEvent(new Event('load')));
        const input = host.querySelector<HTMLElement>(mode === 'rich' ? '.ProseMirror' : '.cm-content')!;
        await act(async () => input.focus());
        expect(document.activeElement).toBe(input);
        expect(panel.hidden).toBe(true);
        expect(
          postMessage.mock.calls
            .map(([raw]) => JSON.parse(String(raw)))
            .findLast((event) => event.type === 'PANEL_CHANGED').payload.open
        ).toBe(false);
        await toolbarAction('emoji');
        expect(host.querySelector('[data-expression-cache]')).toBe(panel);
        expect(panel.querySelector('.expression-grid:not([hidden]) img')).toBe(image);
        expect(body.scrollTop).toBe(120);
      }
    }
  );

  it.each(['reply', 'create-topic', 'edit-topic'] as const)(
    'uses the native accessory without duplicating the %s bottom toolbar',
    async (intentKind) => {
      const { host, send, postMessage } = await mountRuntime({
        intentKind,
        documentEpoch: 7,
        markdown: '正文'
      });
      expect(host.querySelector('.runtime > .toolbar-stack, .runtime > .topic-toolbar')).toBeNull();
      expect(host.querySelector('.ProseMirror')?.textContent).toBe('正文');
      if (intentKind === 'reply') return;
      await send({ type: 'COMMAND', payload: { name: 'toolbar-action', documentEpoch: 7, action: 'format' } });
      const request = postMessage.mock.calls
        .map(([raw]) => JSON.parse(String(raw)))
        .findLast((event) => event.payload?.action === 'prepare-panel');
      await send({ type: 'COMMAND', payload: { name: 'host-action-result', requestId: request.payload.requestId } });
      expect(host.querySelector('[role="dialog"][aria-label="文字格式"] .toolbar-stack')).not.toBeNull();
    }
  );

  it('applies native formatting to the rich selection and only reports changed toolbar state', async () => {
    const { host, send, postMessage } = await mountRuntime({ documentEpoch: 7, markdown: '甲乙丙' });
    const editor = (host.querySelector('.composer-document') as HTMLElement & { editor: Editor }).editor;
    const action = (action: string) =>
      send({ type: 'COMMAND', payload: { name: 'toolbar-action', documentEpoch: 7, action } });
    const states = () =>
      postMessage.mock.calls.map(([raw]) => JSON.parse(String(raw))).filter((event) => event.type === 'TOOLBAR_STATE');
    await act(async () => editor.commands.setTextSelection({ from: 2, to: 3 }));
    await action('bold');
    expect(editor.getMarkdown()).toBe('甲**乙**丙');
    expect(states().at(-1)?.payload).toMatchObject({ documentEpoch: 7, state: { bold: true, mode: 'rich' } });
    await action('heading-2');
    expect(states().at(-1)?.payload.state.heading).toBe(2);
    await action('heading-3');
    expect(editor.getMarkdown().trim()).toBe('### 甲**乙**丙');
    expect(states().at(-1)?.payload.state.heading).toBe(3);
    await action('heading-0');
    await action('ordered-list');
    expect(editor.getMarkdown()).toMatch(/^1\. 甲\*\*乙\*\*丙/);
    expect(states().at(-1)?.payload.state.orderedList).toBe(true);
    postMessage.mockClear();
    await act(async () => editor.commands.insertContent('丁'));
    await new Promise(requestAnimationFrame);
    expect(states()).toHaveLength(0);
  });

  it('derives each toolbar state once and keeps both surfaces current for selection and stored marks', async () => {
    const { host, toolbarAction, toolbarState } = await mountRuntime({
      documentEpoch: 7,
      intentKind: 'create-topic',
      markdown: '**甲**乙\n\n后段',
      waitForFrame: false
    });
    const editor = host.querySelector<HTMLElement & { editor: Editor }>('.composer-document')!.editor;
    const document = editor.state.doc;
    const active = vi.spyOn(editor, 'isActive');
    const counts: Record<string, number>[] = [];
    const change = async (command: () => unknown, bold: boolean, panel: boolean) => {
      active.mockClear();
      await act(async () => {
        command();
      });
      const calls: Record<string, number> = {};
      for (const [name] of active.mock.calls) {
        const key = typeof name === 'string' ? name : 'attributes';
        calls[key] = (calls[key] || 0) + 1;
      }
      counts.push(calls);
      expect(editor.state.doc).toBe(document);
      expect(toolbarState()).toMatchObject({ bold, mode: 'rich' });
      if (panel)
        expect(
          host.querySelector('[aria-label="文字格式"] button[aria-label="粗体"]')?.getAttribute('aria-pressed')
        ).toBe(String(bold));
    };
    await change(() => editor.commands.setTextSelection({ from: 1, to: 2 }), true, false);
    await toolbarAction('format');
    await change(() => editor.commands.setTextSelection({ from: 2, to: 3 }), false, true);
    await change(() => editor.commands.setTextSelection(3), false, true);
    const selection = editor.state.selection;
    await change(() => editor.commands.toggleBold(), true, true);
    expect(editor.state.selection.eq(selection)).toBe(true);
    await change(() => editor.commands.toggleBold(), false, true);
    expect(editor.getMarkdown()).toBe('**甲**乙\n\n后段');
    console.info(JSON.stringify({ benchmark: 'toolbar-state-derivations', counts }));
    for (const calls of counts) {
      expect(calls.bold).toBe(1);
      for (const count of Object.values(calls)) expect(count).toBe(1);
    }
  });

  it('uses existing source format and form handlers for native toolbar commands', async () => {
    const { host, send, postMessage } = await mountRuntime({
      documentEpoch: 7,
      mode: 'source',
      markdown: '甲乙丙'
    });
    const source = EditorView.findFromDOM(host.querySelector('.cm-editor')!)!;
    const action = (action: string) =>
      send({ type: 'COMMAND', payload: { name: 'toolbar-action', documentEpoch: 7, action } });
    await act(async () => source.dispatch({ selection: { anchor: 1, head: 2 } }));
    await action('bold');
    expect(source.state.doc.toString()).toBe('甲**乙**丙');
    await act(async () => source.dispatch({ selection: { anchor: 0, head: source.state.doc.length } }));
    await action('heading-2');
    expect(source.state.doc.toString()).toBe('## 甲**乙**丙');
    await action('link');
    const request = postMessage.mock.calls
      .map(([raw]) => JSON.parse(String(raw)))
      .findLast((event) => event.payload?.action === 'prepare-panel');
    await send({ type: 'COMMAND', payload: { name: 'host-action-result', requestId: request.payload.requestId } });
    expect(host.querySelector('[role="dialog"][aria-label="链接设置"]')).not.toBeNull();
    const states = postMessage.mock.calls
      .map(([raw]) => JSON.parse(String(raw)))
      .filter((event) => event.type === 'TOOLBAR_STATE');
    expect(states.at(-1)?.payload.state).toMatchObject({ mode: 'source', bold: false, heading: 0, builder: 'link' });
  });

  it.each(['rich', 'source'] as const)(
    'keeps the %s native image action on the existing upload handoff',
    async (mode) => {
      const { host, send, postMessage } = await mountRuntime({
        documentEpoch: 7,
        mode,
        markdown: '保留正文'
      });
      const body = host.querySelector<HTMLElement>(mode === 'rich' ? '.ProseMirror' : '.cm-content')!;
      await act(async () => body.focus());
      const action = { type: 'COMMAND', payload: { name: 'toolbar-action', documentEpoch: 7, action: 'upload-image' } };
      // Android dispatches queued host messages in order. Do not yield between
      // pressing image and requesting the snapshot used by an immediate submit.
      await act(async () => {
        for (const message of [
          action,
          { type: 'REQUEST_SNAPSHOT', payload: { requestId: 'submit-after-image' } },
          action
        ])
          document.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) }));
        await new Promise(requestAnimationFrame);
      });
      const messages = () => postMessage.mock.calls.map(([raw]) => JSON.parse(String(raw)));
      const requests = messages().filter(
        (event) => event.type === 'REQUEST_HOST_ACTION' && event.payload.action === 'upload-image'
      );
      expect(requests).toHaveLength(1);
      const uploadIndex = messages().findIndex(
        (event) => event.type === 'REQUEST_HOST_ACTION' && event.payload.requestId === requests[0].payload.requestId
      );
      const snapshotIndex = messages().findIndex((event) => event.payload?.requestId === 'submit-after-image');
      expect(snapshotIndex).toBeGreaterThan(uploadIndex);
      expect(uploadIndex).toBeGreaterThanOrEqual(0);
      expect(messages()[snapshotIndex]).toMatchObject({
        type: 'SNAPSHOT',
        payload: { documentEpoch: 7, snapshot: { markdown: '保留正文', validationIssues: [] } }
      });
      expect(body).toBe(document.activeElement);
      expect(body.getAttribute('virtualkeyboardpolicy')).toBe('manual');
      expect(host.querySelector('.composer-image-upload, .source-image-upload')).toBeNull();
      expect(messages().findLast((event) => event.type === 'TOOLBAR_STATE')?.payload.state.imageBusy).toBe(true);
      await activateToolbarUpload(send, requests[0]);
      expect(document.activeElement).not.toBe(body);
      expect(messages().findLast((event) => event.type === 'UPLOAD_COMMAND_RESULT')?.payload.accepted).toBe(true);
      await send({
        type: 'COMMAND',
        payload: { name: 'host-action-result', requestId: requests[0].payload.requestId }
      });
      expect(messages().findLast((event) => event.type === 'TOOLBAR_STATE')?.payload.state.imageBusy).toBe(false);
      expect(body.textContent).toContain('保留正文');
    }
  );

  it('rejects stale, read-only and unsupported native toolbar actions', async () => {
    const { host, send, postMessage } = await mountRuntime({
      documentEpoch: 7,
      site: 'nodeseek',
      intentKind: 'private-message',
      markdown: '正文'
    });
    const editor = (host.querySelector('.composer-document') as HTMLElement & { editor: Editor }).editor;
    const action = (action: string, documentEpoch = 7) =>
      send({ type: 'COMMAND', payload: { name: 'toolbar-action', documentEpoch, action } });
    await act(async () => editor.commands.setTextSelection({ from: 1, to: 3 }));
    await action('bold', 6);
    for (const name of ['underline', 'poll', 'stardust', 'private', 'templates', 'format', 'more']) await action(name);
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(editor.getMarkdown()).toBe('正文');
    await send({ type: 'SET_READ_ONLY', payload: { readOnly: true } });
    for (const name of ['bold', 'emoji', 'upload-image', 'focus-editor']) await action(name);
    expect(editor.getMarkdown()).toBe('正文');
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(
      postMessage.mock.calls
        .map(([raw]) => JSON.parse(String(raw)))
        .filter((event) => event.type === 'REQUEST_HOST_ACTION')
    ).toHaveLength(0);
    await send({ type: 'DESTROY' });
    postMessage.mockClear();
    await action('upload-image');
    expect(postMessage).not.toHaveBeenCalled();
  });

  it.each(['rich', 'source'] as const)(
    'announces returning to the %s body before closing tools without changing the draft',
    async (mode) => {
      const { host, postMessage, send, toolbarAction, finishPanelHandoff } = await mountRuntime({
        intentKind: 'create-topic',
        mode,
        markdown: '保留正文'
      });
      const body = host.querySelector(mode === 'rich' ? '.ProseMirror' : '.cm-content')!;
      const click = async (label: string) => {
        if (label === '文字格式') return toolbarAction('format');
        if (label === '输入正文') return toolbarAction('focus-editor');
        const since = postMessage.mock.calls.length;
        await act(async () => {
          host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!.click();
          await new Promise(requestAnimationFrame);
        });
        await finishPanelHandoff(since);
      };
      await click('文字格式');
      postMessage.mockClear();
      await click('输入正文');
      const events = postMessage.mock.calls.map(([raw]) => JSON.parse(String(raw)));
      const focusIntent = events.findIndex((event) => event.type === 'RETURN_TO_EDITOR');
      const close = events.findIndex((event) => event.type === 'PANEL_CHANGED' && !event.payload.open);
      expect(focusIntent).toBeGreaterThanOrEqual(0);
      expect(events[focusIntent].payload).toEqual({ documentEpoch: 0 });
      expect(close).toBeGreaterThan(focusIntent);
      expect(document.activeElement).toBe(body);
      expect(host.querySelector(mode === 'rich' ? '.ProseMirror' : '.cm-content')).toBe(body);
      await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'body-return' } });
      expect(
        postMessage.mock.calls
          .map(([raw]) => JSON.parse(String(raw)))
          .findLast((event) => event.payload?.requestId === 'body-return')
          .payload.snapshot.markdown.trim()
      ).toBe('保留正文');

      await click('文字格式');
      postMessage.mockClear();
      await send({ type: 'COMMAND', payload: { name: 'blur' } });
      expect(postMessage.mock.calls.map(([raw]) => JSON.parse(String(raw)).type)).not.toContain('RETURN_TO_EDITOR');
      await click('文字格式');
      await click('链接');
      postMessage.mockClear();
      await act(async () =>
        host.querySelector<HTMLButtonElement>('[role="dialog"] button[aria-label="关闭"]')!.click()
      );
      expect(postMessage.mock.calls.map(([raw]) => JSON.parse(String(raw)).type)).not.toContain('RETURN_TO_EDITOR');
      await click('输入正文');
      expect(postMessage.mock.calls.map(([raw]) => JSON.parse(String(raw)).type)).toContain('RETURN_TO_EDITOR');
    }
  );

  it('shows the source editor before restoring focus from the link panel', async () => {
    const { host, toolbarAction } = await mountRuntime({
      intentKind: 'create-topic',
      mode: 'source',
      runtimeStyle: true
    });
    const body = host.querySelector<HTMLElement>('.cm-content')!;
    const pane = body.closest<HTMLElement>('.source-pane')!;
    await toolbarAction('link');
    expect(getComputedStyle(pane).visibility).toBe('hidden');

    const focusBody = body.focus.bind(body);
    const visibilityAtFocus: string[] = [];
    const focus = vi.spyOn(body, 'focus').mockImplementation((options) => {
      visibilityAtFocus.push(getComputedStyle(pane).visibility);
      focusBody(options);
    });
    try {
      await toolbarAction('focus-editor');
      expect(visibilityAtFocus).toContain('visible');
      expect(visibilityAtFocus).not.toContain('hidden');
      expect(document.activeElement).toBe(body);
    } finally {
      focus.mockRestore();
    }
  });

  describe.each(['source', 'rich'] as const)('%s expanded editor forms', (mode) => {
    it.each([
      { site: 'nodeseek', action: 'poll', title: 'NodeSeek 投票', marker: '<!-- wz:nodeseek-poll:' },
      { site: 'nodeseek', action: 'stardust', title: 'Stardust 收款卡片', marker: 'nsapp://stardust-receive?' },
      { site: 'linuxdo', action: 'poll', title: 'LinuxDo 投票', marker: '[poll' }
    ] as const)('focuses the visible body after saving $title', async ({ site, action, title, marker }) => {
      const { host, postMessage, send, toolbarAction } = await mountRuntime({
        site,
        mode,
        intentKind: 'create-topic',
        markdown: '保留正文',
        runtimeStyle: true
      });
      await toolbarAction(action);
      if (site === 'linuxdo') {
        const request = postMessage.mock.calls
          .map(([raw]) => composerEditorMessageSchema.parse(JSON.parse(String(raw))))
          .findLast(
            (entry) => entry.type === 'REQUEST_HOST_ACTION' && entry.payload.action === 'load-linuxdo-poll-capabilities'
          );
        if (!request || request.type !== 'REQUEST_HOST_ACTION') throw new Error('Missing poll capabilities request');
        await send({
          type: 'COMMAND',
          payload: {
            name: 'host-action-result',
            requestId: request.payload.requestId,
            result: {
              groups: [],
              canUseStaffResults: false,
              maxOptions: 10,
              defaultPublic: false,
              canCreate: true,
              minTrust: 1
            }
          }
        });
      }
      const panel = host.querySelector<HTMLElement>(`[role="dialog"][aria-label="${title}"]`)!;
      const pollTitle = panel.querySelector<HTMLInputElement>('input[aria-label="投票标题"]');
      if (pollTitle && site === 'nodeseek') {
        await act(async () => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(pollTitle, '验收投票');
          pollTitle.dispatchEvent(new Event('input', { bubbles: true }));
        });
      }

      const pane = host.querySelector<HTMLElement>(mode === 'rich' ? '.editor-pane' : '.source-pane')!;
      const body = pane.querySelector<HTMLElement>(mode === 'rich' ? '.ProseMirror' : '.cm-content')!;
      expect(getComputedStyle(pane).visibility).toBe('hidden');
      vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Android');
      const focusBody = body.focus.bind(body);
      const visibilityAtFocus: string[] = [];
      vi.spyOn(body, 'focus').mockImplementation((options) => {
        visibilityAtFocus.push(getComputedStyle(pane).visibility);
        focusBody(options);
      });
      postMessage.mockClear();
      await act(async () => {
        panel.querySelector<HTMLButtonElement>('button.primary')!.click();
        await new Promise(requestAnimationFrame);
      });

      expect(visibilityAtFocus).toContain('visible');
      expect(visibilityAtFocus).not.toContain('hidden');
      expect(document.activeElement).toBe(body);
      expect(panel.isConnected).toBe(false);
      await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'saved-form' } });
      const messages = postMessage.mock.calls.map(([raw]) =>
        composerEditorMessageSchema.parse(JSON.parse(String(raw)))
      );
      const focusIntent = messages.findIndex((entry) => entry.type === 'RETURN_TO_EDITOR');
      const closed = messages.findIndex((entry) => entry.type === 'PANEL_CHANGED' && !entry.payload.open);
      expect(focusIntent).toBeGreaterThanOrEqual(0);
      expect(closed).toBeGreaterThan(focusIntent);
      const snapshot = messages.findLast(
        (entry) => entry.type === 'SNAPSHOT' && entry.payload.requestId === 'saved-form'
      );
      expect(snapshot).toMatchObject({
        payload: { snapshot: { markdown: expect.stringContaining(marker) } }
      });
      expect(snapshot).toMatchObject({
        payload: { snapshot: { markdown: expect.stringContaining('保留正文') } }
      });
    });
  });

  it('shows the source editor before focusing a Markdown error from an open form', async () => {
    const markdown = '正文\n\n[poll';
    const { host, send, postMessage, toolbarAction } = await mountRuntime({
      mode: 'source',
      markdown,
      intentKind: 'create-topic',
      runtimeStyle: true
    });
    await toolbarAction('link');
    const pane = host.querySelector<HTMLElement>('.source-pane')!;
    const body = pane.querySelector<HTMLElement>('.cm-content')!;
    expect(getComputedStyle(pane).visibility).toBe('hidden');
    const focusBody = body.focus.bind(body);
    const visibilityAtFocus: string[] = [];
    vi.spyOn(body, 'focus').mockImplementation((options) => {
      visibilityAtFocus.push(getComputedStyle(pane).visibility);
      focusBody(options);
    });

    await send({ type: 'SET_MODE', payload: { mode: 'rich' } });
    expect(visibilityAtFocus).toContain('visible');
    expect(visibilityAtFocus).not.toContain('hidden');
    expect(document.activeElement).toBe(body);
    const source = EditorView.findFromDOM(pane.querySelector('.cm-editor')!)!;
    expect(source.state.selection.main.from).toBe(markdown.indexOf('[poll'));
    expect(source.state.doc.toString()).toBe(markdown);
    expect(
      postMessage.mock.calls.map(([raw]) => composerEditorMessageSchema.parse(JSON.parse(String(raw))))
    ).toContainEqual(
      expect.objectContaining({ type: 'ERROR', payload: expect.objectContaining({ code: 'markdown-invalid' }) })
    );
  });

  it.each(['reply', 'create-topic', 'edit-topic'] as const)(
    'defers expression panels and unused categories in %s',
    async (intentKind) => {
      for (const site of ['nodeseek', 'linuxdo'] as const) {
        const { host, root, toolbarAction } = await mountRuntime({
          intentKind,
          site,
          discourseEmoji: [{ name: 'smile', url: 'https://linux.do/smile.png' }]
        });
        expect(host.querySelector('[data-expression-cache]')).toBeNull();
        await toolbarAction('emoji');
        const panel = host.querySelector<HTMLElement>('[data-expression-cache]')!;
        expect(panel.hidden).toBe(false);
        const image = panel.querySelector<HTMLImageElement>('.expression-grid:not([hidden]) img')!;
        expect(image.getAttribute('src')).toBeTruthy();
        expect(image.getAttribute('loading')).toBe('lazy');
        expect(panel.querySelectorAll('.expression-grid[hidden] img[src]')).toHaveLength(0);
        await act(async () => panel.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')!.click());
        await toolbarAction('emoji');
        expect(panel.querySelector('.expression-grid:not([hidden]) img')).toBe(image);
        await act(async () => root.unmount());
        host.remove();
      }
    }
  );
  it.each(['rich', 'source'] as const)(
    'keeps the %s selection through the topic format panel and mode switch',
    async (mode) => {
      const { host, postMessage, send, toolbarAction, finishPanelHandoff } = await mountRuntime({
        intentKind: 'create-topic',
        mode,
        markdown: '甲乙丙'
      });
      const click = async (label: string) => {
        if (label === '文字格式') return toolbarAction('format');
        if (label === '更多编辑工具') return toolbarAction('more');
        const since = postMessage.mock.calls.length;
        const button = [...host.querySelectorAll<HTMLButtonElement>('button')].find(
          (item) => item.getAttribute('aria-label') === label || item.textContent === label
        );
        expect(button).toBeTruthy();
        await act(async () => {
          button!.click();
          await new Promise(requestAnimationFrame);
        });
        await finishPanelHandoff(since);
      };
      const editor = (host.querySelector('.composer-document') as HTMLElement & { editor: Editor }).editor;
      await act(async () => {
        if (mode === 'rich') editor.commands.setTextSelection({ from: 2, to: 3 });
        else EditorView.findFromDOM(host.querySelector('.cm-editor')!)!.dispatch({ selection: { anchor: 1, head: 2 } });
      });
      expect(host.querySelector('button[aria-label="粗体"]')).toBeNull();
      await click('文字格式');
      expect(host.querySelector('[role="dialog"][aria-label="文字格式"]')?.getAttribute('aria-modal')).toBeNull();
      expect(postMessage.mock.calls.map(([raw]) => JSON.parse(String(raw)))).toContainEqual({
        type: 'PANEL_CHANGED',
        payload: { documentEpoch: 0, open: true }
      });
      await click('粗体');
      await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'formatted-topic' } });
      const messages = () => postMessage.mock.calls.map(([raw]) => JSON.parse(String(raw)));
      expect(
        messages()
          .findLast((event) => event.payload?.requestId === 'formatted-topic')
          .payload.snapshot.markdown.trim()
      ).toBe('甲**乙**丙');
      expect(host.querySelector('[role="dialog"][aria-label="文字格式"]')).not.toBeNull();
      expect(document.activeElement?.closest('.ProseMirror, .cm-content')).toBeNull();
      await click('更多编辑工具');
      await click(mode === 'rich' ? '切换到源码' : '切换到富文本');
      await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'switched-topic' } });
      expect(
        messages().findLast((event) => event.payload?.requestId === 'switched-topic').payload.snapshot
      ).toMatchObject({
        mode: mode === 'rich' ? 'source' : 'rich',
        markdown: expect.stringContaining('甲**乙**丙')
      });
      await click('更多编辑工具');
      expect(host.textContent).not.toContain('帖子选项');
      expect(host.textContent).not.toContain('附件与草稿');
      await click('预览');
      const request = messages().findLast((event) => event.type === 'REQUEST_HOST_ACTION');
      expect(request.payload.action).toBe('preview-topic');
      await send({
        type: 'COMMAND',
        payload: { name: 'host-action-result', requestId: request.payload.requestId, result: {} }
      });
    }
  );
  it('opens a single expanded link form without an HTML reply toolbar', async () => {
    const { host, toolbarAction } = await mountRuntime({ runtimeStyle: true, site: 'nodeseek' });
    expect(host.querySelector('.runtime > .toolbar-stack')).toBeNull();
    await toolbarAction('link');
    const dialog = host.querySelector<HTMLElement>('[role="dialog"][aria-label="链接设置"]')!;
    expect(dialog).not.toBeNull();
    expect(dialog.closest('[data-expanded="true"]')).not.toBeNull();
    expect(getComputedStyle(host.querySelector('.editor-pane')!).visibility).toBe('hidden');
  });
  it('hides table actions while editing a poll and pins the form action outside its scroller', async () => {
    const { host, toolbarAction } = await mountRuntime({ site: 'nodeseek', runtimeStyle: true });
    await toolbarAction('table');
    expect(document.querySelector('[aria-label="表格操作"]')).not.toBeNull();
    await toolbarAction('poll');
    expect(document.querySelector('[aria-label="表格操作"]')).toBeNull();
    const dialog = host.querySelector<HTMLElement>('[role="dialog"][aria-label="NodeSeek 投票"]')!;
    expect(dialog.closest('[data-expanded="true"]')).not.toBeNull();
    expect(dialog.querySelector('.builder-body .primary')).toBeNull();
    expect(dialog.querySelector('.builder-actions .primary')?.textContent).toBe('插入投票');
  });
  it.each(['rich', 'source'] as const)(
    'restores the local initial document without waiting for a host message in %s mode',
    async (mode) => {
      const { host, postMessage, send, toolbarState } = await mountRuntime({
        initialDocument: true,
        markdown: '本机草稿末字',
        documentEpoch: 7,
        mode,
        onReady:
          mode === 'source'
            ? (host) => {
                const source = EditorView.findFromDOM(host.querySelector('.cm-editor')!)!;
                source.dispatch({
                  changes: { from: source.state.doc.length, insert: '新输入' },
                  selection: { anchor: 2 }
                });
                window.dispatchEvent(
                  new MessageEvent('message', {
                    data: JSON.stringify({
                      type: 'COMMAND',
                      payload: { name: 'toolbar-action', documentEpoch: 7, action: 'upload-image' }
                    })
                  })
                );
                expect(source.contentDOM.getAttribute('virtualkeyboardpolicy')).toBe('manual');
              }
            : undefined,
        strict: true
      });
      const markdown = mode === 'source' ? '本机草稿末字新输入' : '本机草稿末字';
      const types = () => postMessage.mock.calls.map(([raw]) => JSON.parse(raw).type);
      expect(types()).toContain('READY');
      expect(host.querySelector('.ProseMirror')?.textContent).toBe(mode === 'rich' ? '本机草稿末字' : '');
      expect(document.getElementById('composer-initial-document')).toBeNull();
      if (mode === 'source') {
        const source = EditorView.findFromDOM(host.querySelector('.cm-editor')!)!;
        expect(source.state.doc.toString()).toBe(markdown);
        expect(source.state.selection.main.anchor).toBe(2);
        expect(source.contentDOM.getAttribute('virtualkeyboardpolicy')).toBeNull();
        expect(toolbarState().imageBusy).toBe(false);
        const request = postMessage.mock.calls
          .map(([raw]) => JSON.parse(String(raw)))
          .findLast((message) => message.payload?.action === 'upload-image');
        await send({
          type: 'COMMAND',
          payload: {
            name: 'finish-image-upload',
            documentEpoch: 7,
            uploadId: request.payload.data.uploadId,
            markdown: '不应进入正文的旧上传'
          }
        });
        expect(
          postMessage.mock.calls
            .map(([raw]) => JSON.parse(String(raw)))
            .findLast((message) => message.type === 'UPLOAD_COMMAND_RESULT')?.payload.accepted
        ).toBe(false);
      }
      await send({ type: 'SET_MODE', payload: { mode: 'source' } });
      expect(host.querySelector('.source-pane')?.classList.contains('active')).toBe(true);
      expect(host.querySelector('.cm-content')?.textContent).toBe(markdown);
      await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'strict-initial-document' } });
      expect(
        postMessage.mock.calls
          .map(([raw]) => JSON.parse(String(raw)))
          .findLast((message) => message.payload?.requestId === 'strict-initial-document')
      ).toEqual({
        type: 'SNAPSHOT',
        payload: {
          documentEpoch: 7,
          requestId: 'strict-initial-document',
          snapshot: {
            revision: mode === 'source' ? 1 : 0,
            markdown,
            mode: 'source',
            isEmpty: false,
            validationIssues: [],
            pendingNodeSeekPolls: []
          }
        }
      });
      expect(types().filter((type: string) => type === 'READY')).toHaveLength(1);
      if (mode === 'source') {
        await send({ type: 'COMMAND', payload: { name: 'undo' } });
        expect(host.querySelector('.cm-content')?.textContent).toBe('本机草稿末字');
        await send({ type: 'COMMAND', payload: { name: 'redo' } });
        expect(host.querySelector('.cm-content')?.textContent).toBe(markdown);
      }
    }
  );

  it.each(
    (['linuxdo', 'nodeseek'] as const).flatMap((site) => (['rich', 'source'] as const).map((mode) => ({ site, mode })))
  )(
    'preserves $site attachment Markdown while presenting its $mode preview with site-specific labels',
    async ({ site, mode }) => {
      const markdown = [
        '[**报告**.txt|attachment](upload://abc123.txt "文件")',
        '[普通链接](https://example.com/readme)',
        '[不是|attachment标记](https://example.com/other)'
      ].join('\n\n');
      const { host, send, postMessage } = await mountRuntime({ site, mode, markdown });
      await send({ type: 'SET_READ_ONLY', payload: { readOnly: true } });
      const links = host.querySelectorAll('.composer-document a');
      expect(links[0]?.textContent).toBe(site === 'linuxdo' ? '报告.txt' : '报告.txt|attachment');
      expect(links[0]?.querySelector('strong')?.textContent).toBe('报告');
      expect(links[0]?.classList.contains('composer-attachment')).toBe(site === 'linuxdo');
      expect(links[1]?.textContent).toBe('普通链接');
      expect(links[2]?.textContent).toBe('不是|attachment标记');
      expect(links[1]?.classList.contains('composer-attachment')).toBe(false);
      expect(links[2]?.classList.contains('composer-attachment')).toBe(false);
      await send({ type: 'SET_READ_ONLY', payload: { readOnly: false } });
      await send({ type: 'SET_MODE', payload: { mode: 'rich' } });
      await send({ type: 'SET_MODE', payload: { mode: 'source' } });
      expect(host.querySelector('.cm-content')?.textContent).toContain('|attachment');
      await send({ type: 'SET_MODE', payload: { mode: 'rich' } });
      await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'attachment-roundtrip' } });
      const messages = postMessage.mock.calls.map(([raw]) => JSON.parse(String(raw)));
      expect(
        messages
          .findLast((event) => event.payload?.requestId === 'attachment-roundtrip')
          .payload.snapshot.markdown.trim()
      ).toBe(markdown);
      expect(messages.some((event) => event.type === 'REQUEST_HOST_ACTION')).toBe(false);
    }
  );

  it('clears attachment presentation when the same editor changes from linux.do to NodeSeek', async () => {
    const markdown = '[文件.txt|attachment](https://example.com/file.txt)';
    const { host, send } = await mountRuntime({ markdown });
    expect(host.querySelector('.composer-document a')?.textContent).toBe('文件.txt');
    await send({
      type: 'INIT',
      payload: {
        documentEpoch: 1,
        site: 'nodeseek',
        intentKind: 'create-topic',
        markdown,
        pendingNodeSeekPolls: [],
        mode: 'rich',
        theme: TEST_THEME
      }
    });
    expect(host.querySelector('.composer-document a')?.textContent).toBe('文件.txt|attachment');
    expect(host.querySelector('.composer-attachment')).toBeNull();
  });

  it.each(['rich', 'source'] as const)(
    'rejects a native upload while %s is read-only instead of acknowledging an absent placeholder',
    async (mode) => {
      const { host, send, postMessage } = await mountRuntime({ mode, markdown: '保留' });
      await send({ type: 'SET_READ_ONLY', payload: { readOnly: true } });
      await send({
        type: 'COMMAND',
        payload: { name: 'begin-image-upload', documentEpoch: 0, uploadId: 'preview-upload' }
      });
      expect(host.querySelector('.composer-image-upload')).toBeNull();
      expect(
        postMessage.mock.calls
          .map(([raw]) => JSON.parse(String(raw)))
          .findLast((event) => event.type === 'UPLOAD_COMMAND_RESULT').payload
      ).toEqual({ command: 'begin-image-upload', documentEpoch: 0, uploadId: 'preview-upload', accepted: false });
      await send({ type: 'SET_READ_ONLY', payload: { readOnly: false } });
      await send({
        type: 'COMMAND',
        payload: { name: 'begin-image-upload', documentEpoch: 0, uploadId: 'editing-upload' }
      });
      expect(host.querySelector('.composer-image-upload')).not.toBeNull();
      expect(
        postMessage.mock.calls
          .map(([raw]) => JSON.parse(String(raw)))
          .findLast((event) => event.type === 'UPLOAD_COMMAND_RESULT').payload.accepted
      ).toBe(true);
    }
  );
  it.each(['rich', 'source'] as const)(
    'settles native image uploads at the mapped %s selection without focusing',
    async (mode) => {
      const { host, send, postMessage } = await mountRuntime({ mode, markdown: '原文' });
      const input = host.querySelector<HTMLElement>(mode === 'rich' ? '.composer-document' : '.cm-content')!;
      await send({ type: 'COMMAND', payload: { name: 'begin-image-upload', uploadId: 'native-1', documentEpoch: 0 } });
      expect(host.querySelector('.composer-image-upload')).not.toBeNull();
      // Typing at an empty upload anchor must be retained, not swallowed by the late image.
      await send({ type: 'COMMAND', payload: { name: 'insert-markdown', markdown: '新增' } });
      await send({ type: 'COMMAND', payload: { name: 'blur' } });
      const editor = (host.querySelector('.composer-document') as HTMLElement & { editor: Editor }).editor;
      const transactions: boolean[] = [];
      const visibleImageFrames: boolean[] = [];
      editor.on('transaction', ({ transaction }) => {
        transactions.push(transaction.scrolledIntoView);
        if (mode === 'rich')
          visibleImageFrames.push(Boolean(host.querySelector('.composer-image-upload, .composer-image')));
      });
      await send({
        type: 'COMMAND',
        payload: {
          name: 'finish-image-upload',
          uploadId: 'native-1',
          documentEpoch: 0,
          markdown: '![图](https://example.com/a.png)'
        }
      });
      expect(host.querySelector('.composer-image-upload')).toBeNull();
      expect(document.activeElement).not.toBe(input);
      expect(transactions).not.toContain(true);
      if (mode === 'rich') {
        expect(visibleImageFrames.length).toBeGreaterThan(0);
        expect(visibleImageFrames).not.toContain(false);
      }
      await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'native-upload' } });
      const snapshot = postMessage.mock.calls
        .map(([raw]) => JSON.parse(String(raw)))
        .findLast((event) => event.payload?.requestId === 'native-upload').payload.snapshot;
      expect(snapshot.markdown).toContain('新增');
      expect(snapshot.markdown).toContain('原文');
      expect(snapshot.markdown).toContain('![图](https://example.com/a.png)');
      await send({ type: 'COMMAND', payload: { name: 'begin-image-upload', uploadId: 'stale', documentEpoch: 0 } });
      await send({
        type: 'INIT',
        payload: {
          documentEpoch: 1,
          site: 'linuxdo',
          intentKind: 'create-topic',
          markdown: '新草稿',
          mode,
          pendingNodeSeekPolls: [],
          theme: TEST_THEME
        }
      });
      await send({
        type: 'COMMAND',
        payload: { name: 'finish-image-upload', uploadId: 'stale', documentEpoch: 0, markdown: '错误图片' }
      });
      await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'new-draft' } });
      expect(
        postMessage.mock.calls
          .map(([raw]) => JSON.parse(String(raw)))
          .findLast((event) => event.payload?.requestId === 'new-draft')
          .payload.snapshot.markdown.trim()
      ).toBe('新草稿');
      expect(host.querySelector('.composer-image-upload')).toBeNull();
    }
  );
  it.each(['rich', 'source'] as const)(
    'holds the %s keyboard policy without changing content or selection before upload activation',
    async (mode) => {
      const { host, send, postMessage, toolbarAction } = await mountRuntime({ mode, markdown: '前文后文' });
      const input = host.querySelector<HTMLElement>(mode === 'rich' ? '.composer-document' : '.cm-content')!;
      const editor = (host.querySelector('.composer-document') as HTMLElement & { editor: Editor }).editor;
      const source = () => EditorView.findFromDOM(host.querySelector('.cm-editor')!)!;
      await send({ type: 'COMMAND', payload: { name: 'focus' } });
      await act(async () => {
        if (mode === 'rich') editor.commands.setTextSelection(3);
        else source().dispatch({ selection: { anchor: 2 } });
        await new Promise(requestAnimationFrame);
      });
      let policyAtRequest: string | null = null;
      let focusedAtRequest = false;
      postMessage.mockImplementation((raw) => {
        const message = JSON.parse(String(raw));
        if (message.type === 'REQUEST_HOST_ACTION' && message.payload.action === 'upload-image') {
          policyAtRequest = input.getAttribute('virtualkeyboardpolicy');
          focusedAtRequest = document.activeElement === input;
        }
      });
      const selection = window.getSelection()!;
      const selectionWrites = (['collapse', 'extend', 'removeAllRanges', 'addRange'] as const).map((method) =>
        vi.spyOn(selection, method)
      );
      const mutations: MutationRecord[] = [];
      const observer = new MutationObserver((records) => mutations.push(...records));
      observer.observe(input, { subtree: true, childList: true, characterData: true, attributes: true });
      const before = input.innerHTML;
      try {
        await toolbarAction('upload-image');
        expect(policyAtRequest).toBe('manual');
        expect(focusedAtRequest).toBe(true);
        expect(input.innerHTML).toBe(before);
        expect(
          [...mutations, ...observer.takeRecords()].map((record) => ({
            type: record.type,
            input: record.target === input,
            attribute: record.attributeName
          }))
        ).toEqual([{ type: 'attributes', input: true, attribute: 'virtualkeyboardpolicy' }]);
        selectionWrites.forEach((write) => expect(write).not.toHaveBeenCalled());
        expect(document.activeElement).toBe(input);
        expect(input.getAttribute('virtualkeyboardpolicy')).toBe('manual');
        expect(host.querySelector('.composer-image-upload')).toBeNull();
      } finally {
        observer.disconnect();
        selectionWrites.forEach((write) => write.mockRestore());
      }
      const request = postMessage.mock.calls
        .map(([raw]) => JSON.parse(String(raw)))
        .findLast((event) => event.payload?.action === 'upload-image');
      const uploadId = request.payload.data.uploadId;
      for (const candidate of [
        { uploadId: 'another-upload', documentEpoch: 0 },
        { uploadId, documentEpoch: 99 }
      ]) {
        await send({ type: 'COMMAND', payload: { name: 'begin-image-upload', ...candidate } });
        expect(postMessage.mock.calls.map(([raw]) => JSON.parse(String(raw))).at(-1).payload.accepted).toBe(false);
        expect(document.activeElement).toBe(input);
        expect(input.getAttribute('virtualkeyboardpolicy')).toBe('manual');
        expect(host.querySelector('.composer-image-upload')).toBeNull();
      }
      // Commit IME text at the saved caret, then move the live caret elsewhere.
      await act(async () => {
        if (mode === 'rich') {
          editor.view.dispatch(editor.state.tr.insertText('新增', 3));
          editor.commands.setTextSelection(1);
        } else {
          source().dispatch({ changes: { from: 2, insert: '新增' } });
          source().dispatch({ selection: { anchor: 0 } });
        }
      });
      let focusedAtAck = true;
      let policyAtAck: string | null = 'manual';
      let policyAtBlur: string | null = null;
      const blur = input.blur.bind(input);
      vi.spyOn(input, 'blur').mockImplementation(() => {
        policyAtBlur = input.getAttribute('virtualkeyboardpolicy');
        blur();
      });
      postMessage.mockImplementation((raw) => {
        if (JSON.parse(String(raw)).type === 'UPLOAD_COMMAND_RESULT') {
          focusedAtAck = document.activeElement === input;
          policyAtAck = input.getAttribute('virtualkeyboardpolicy');
        }
      });
      await send({ type: 'COMMAND', payload: { name: 'begin-image-upload', uploadId, documentEpoch: 0 } });
      expect(focusedAtAck).toBe(false);
      expect(policyAtBlur).toBe('manual');
      expect(policyAtAck).toBeNull();
      expect(host.querySelector('.composer-image-upload [role="status"]')?.textContent).toBe('准备上传…');
      await send({
        type: 'COMMAND',
        payload: {
          name: 'host-action-result',
          requestId: request.payload.requestId,
          result: { markdown: '![图](https://example.com/a.png)' }
        }
      });
      await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'mapped-handoff' } });
      const snapshot = postMessage.mock.calls
        .map(([raw]) => JSON.parse(String(raw)))
        .findLast((event) => event.payload?.requestId === 'mapped-handoff').payload.snapshot;
      expect(snapshot.markdown.replace(/\s/g, '')).toBe('前文新增![图](https://example.com/a.png)后文');
      expect(host.querySelector('.composer-image-upload')).toBeNull();
    }
  );
  it.each(['rich', 'source'] as const)(
    'cancels an unactivated %s upload without changing input and rejects its late activation',
    async (mode) => {
      vi.spyOn(window, 'alert').mockImplementation(() => undefined);
      const { host, postMessage, send, toolbarAction, toolbarState } = await mountRuntime({
        mode,
        markdown: '保留正文'
      });
      const input = host.querySelector<HTMLElement>(mode === 'rich' ? '.composer-document' : '.cm-content')!;
      await send({ type: 'COMMAND', payload: { name: 'focus' } });
      input.setAttribute('virtualkeyboardpolicy', 'auto');
      const before = input.innerHTML;
      const begin = async () => {
        await toolbarAction('upload-image');
        return postMessage.mock.calls
          .map(([raw]) => JSON.parse(String(raw)))
          .findLast((event) => event.payload?.action === 'upload-image');
      };
      const first = await begin();
      expect(input.getAttribute('virtualkeyboardpolicy')).toBe('manual');
      await send({
        type: 'COMMAND',
        payload: { name: 'host-action-result', requestId: first.payload.requestId, error: '键盘交接取消' }
      });
      expect(input.innerHTML).toBe(before);
      expect(document.activeElement).toBe(input);
      expect(input.getAttribute('virtualkeyboardpolicy')).toBe('auto');
      expect(host.querySelector('.composer-image-upload')).toBeNull();
      expect(toolbarState().imageBusy).toBe(false);
      const next = await begin();
      expect(input.getAttribute('virtualkeyboardpolicy')).toBe('manual');
      expect(next.payload.data.uploadId).not.toBe(first.payload.data.uploadId);
      await activateToolbarUpload(send, first);
      expect(
        postMessage.mock.calls
          .map(([raw]) => JSON.parse(String(raw)))
          .findLast((event) => event.type === 'UPLOAD_COMMAND_RESULT').payload.accepted
      ).toBe(false);
      expect(document.activeElement).toBe(input);
      expect(input.getAttribute('virtualkeyboardpolicy')).toBe('manual');
      expect(host.querySelector('.composer-image-upload')).toBeNull();
      await activateToolbarUpload(send, next);
      expect(input.getAttribute('virtualkeyboardpolicy')).toBe('auto');
      await send({ type: 'COMMAND', payload: { name: 'host-action-result', requestId: next.payload.requestId } });
      expect(host.querySelector('.composer-image-upload')).toBeNull();
      expect(toolbarState().imageBusy).toBe(false);
      await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'cancel-retry' } });
      expect(
        postMessage.mock.calls
          .map(([raw]) => JSON.parse(String(raw)))
          .findLast((event) => event.payload?.requestId === 'cancel-retry')
          .payload.snapshot.markdown.trim()
      ).toBe('保留正文');
    }
  );
  it.each(['linuxdo', 'nodeseek'] as const)(
    'inserts a new %s topic image between the chosen paragraphs',
    async (site) => {
      const markdown = '前文\n\n后文';
      const { host, send, postMessage, toolbarAction, toolbarState } = await mountRuntime({ site, markdown });
      expect(toolbarState().imageBusy).toBe(false);
      await send({
        type: 'INIT',
        payload: {
          site,
          intentKind: 'create-topic',
          markdown,
          pendingNodeSeekPolls: [],
          mode: 'rich',
          nodeSeekMemberId: '54874',
          theme: TEST_THEME
        }
      });
      expect(host.querySelector('.runtime > .toolbar-stack, .runtime > .topic-toolbar')).toBeNull();
      const dom = host.querySelector<HTMLElement>('.composer-document')!;
      const editor = (dom as HTMLElement & { editor: Editor }).editor;
      await act(async () => editor.commands.setTextSelection(3));
      await toolbarAction('upload-image');
      expect(host.querySelector('.composer-image-upload')).toBeNull();
      expect(editor.getMarkdown().trim()).toBe(markdown);
      const request = postMessage.mock.calls
        .map(([raw]) => JSON.parse(String(raw)))
        .findLast((event) => event.payload?.action === 'upload-image');
      expect(request).toBeDefined();
      await activateToolbarUpload(send, request);
      expect(host.querySelector('.composer-image-upload [role="status"]')?.textContent).toBe('上传中…');
      // Moving the cursor while the native picker is active must not move its insertion anchor.
      await act(async () => editor.commands.setTextSelection(editor.state.doc.content.size - 1));
      await send({
        type: 'COMMAND',
        payload: {
          name: 'host-action-result',
          requestId: request.payload.requestId,
          result: { markdown: '![图片](https://example.com/image.png)' }
        }
      });
      expect(host.querySelector('.composer-image-upload')).toBeNull();
      expect(document.activeElement).not.toBe(dom);
      await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'topic-image' } });
      const snapshot = postMessage.mock.calls
        .map(([raw]) => JSON.parse(raw))
        .findLast((event) => event.payload?.requestId === 'topic-image');
      expect(snapshot.payload.snapshot.markdown.replace(/\n{3,}/g, '\n\n').trim()).toBe(
        '前文\n\n![图片](https://example.com/image.png)\n\n后文'
      );
    }
  );

  it.each(['rich', 'source'] as const)(
    'previews %s without changing the draft mode or allowing edits',
    async (mode) => {
      const { host, postMessage, send } = await mountRuntime({ markdown: '**保留草稿**', mode });
      await send({ type: 'COMMAND', payload: { name: 'insert-markdown', markdown: '新增' } });
      await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'before-preview' } });
      const snapshot = (id: string) =>
        postMessage.mock.calls.map(([raw]) => JSON.parse(raw)).findLast((event) => event.payload?.requestId === id)
          .payload.snapshot;
      const before = snapshot('before-preview');
      await send({ type: 'SET_READ_ONLY', payload: { readOnly: true } });
      expect(host.querySelector('.editor-pane.active')).not.toBeNull();
      expect(host.querySelector('.tiptap')?.getAttribute('contenteditable')).toBe('false');
      expect(host.querySelector('button[aria-label="投票"]')).toBeNull();
      await send({ type: 'COMMAND', payload: { name: 'insert-markdown', markdown: '不应插入' } });
      await send({ type: 'COMMAND', payload: { name: 'undo' } });
      await send({ type: 'SET_MODE', payload: { mode: mode === 'rich' ? 'source' : 'rich' } });
      await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'preview' } });
      expect(snapshot('preview')).toEqual(before);
      await send({ type: 'SET_READ_ONLY', payload: { readOnly: false } });
      await send({ type: 'COMMAND', payload: { name: 'undo' } });
      await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'after-preview' } });
      expect(snapshot('after-preview').mode).toBe(mode);
      expect(snapshot('after-preview').markdown.trim()).toBe('**保留草稿**');
    }
  );
  it('keeps a selected image non-draggable when ProseMirror tries to enable dragging again', async () => {
    const { host } = await mountRuntime({ markdown: '![图片](https://example.com/image.png)', mode: 'rich' });
    const document = host.querySelector<HTMLElement>('.composer-document')!;
    const editor = (document as HTMLElement & { editor: Editor }).editor;
    await act(async () => editor.commands.setNodeSelection(0));
    const image = host.querySelector<HTMLElement>('.composer-image.ProseMirror-selectednode')!;

    expect(image.draggable).toBe(false);
    image.draggable = true;
    expect(image.draggable).toBe(false);
    const drag = new Event('dragstart', { bubbles: true, cancelable: true });
    image.dispatchEvent(drag);
    expect(drag.defaultPrevented).toBe(true);
    expect(editor.state.selection.from).toBe(0);
  });

  it.each(['rich', 'source'] as const)(
    'hides selected image outlines in %s previews and restores them when editing resumes',
    async (mode) => {
      const { host, send } = await mountRuntime({
        markdown: '![预览图片](https://example.com/image.png)',
        mode,
        runtimeStyle: true
      });
      if (mode === 'source') {
        await send({ type: 'SET_MODE', payload: { mode: 'rich' } });
        await send({ type: 'SET_MODE', payload: { mode: 'source' } });
      }
      const document = host.querySelector<HTMLElement>('.composer-document')!;
      const editor = (document as HTMLElement & { editor: Editor }).editor;
      await act(async () => editor.commands.setNodeSelection(0));
      const selectedImage = () => host.querySelector<HTMLElement>('.composer-image.ProseMirror-selectednode')!;
      expect(getComputedStyle(selectedImage()).outline).toContain('2px');

      await send({ type: 'SET_READ_ONLY', payload: { readOnly: true } });
      expect(document.getAttribute('contenteditable')).toBe('false');
      expect(getComputedStyle(selectedImage()).outline).toBe('none');

      await send({ type: 'SET_READ_ONLY', payload: { readOnly: false } });
      expect(document.getAttribute('contenteditable')).toBe('true');
      expect(getComputedStyle(selectedImage()).outline).toContain('2px');
    }
  );
  it.each([
    ['rich', true],
    ['source', true],
    ['rich', false],
    ['source', false]
  ] as const)(
    'keeps a replacement %s document unchanged when an old upload completes (activated: %s)',
    async (mode, activated) => {
      const alert = vi.spyOn(window, 'alert').mockImplementation(() => undefined);
      const { host, postMessage, send, toolbarAction, toolbarState } = await mountRuntime({ mode, markdown: '旧草稿' });
      const input = host.querySelector<HTMLElement>(mode === 'rich' ? '.composer-document' : '.cm-content')!;
      await send({ type: 'COMMAND', payload: { name: 'focus' } });
      await toolbarAction('upload-image');
      expect(input.getAttribute('virtualkeyboardpolicy')).toBe('manual');
      const request = postMessage.mock.calls
        .map(([raw]) => JSON.parse(String(raw)))
        .findLast((message) => message.payload?.action === 'upload-image');
      if (activated) await activateToolbarUpload(send, request);
      await send({
        type: 'INIT',
        payload: {
          documentEpoch: 1,
          site: 'linuxdo',
          intentKind: 'reply',
          markdown: '新文档必须完整保留',
          pendingNodeSeekPolls: [],
          mode,
          theme: TEST_THEME
        }
      });
      expect(input.getAttribute('virtualkeyboardpolicy')).toBeNull();
      expect(alert).not.toHaveBeenCalled();
      expect(toolbarState().imageBusy).toBe(false);
      await toolbarAction('upload-image');
      expect(input.getAttribute('virtualkeyboardpolicy')).toBe('manual');
      const currentRequest = postMessage.mock.calls
        .map(([raw]) => JSON.parse(String(raw)))
        .findLast((message) => message.payload?.action === 'upload-image');
      expect(currentRequest.payload.requestId).not.toBe(request.payload.requestId);
      await send({
        type: 'COMMAND',
        payload: {
          name: 'host-action-result',
          requestId: request.payload.requestId,
          result: { markdown: '![旧图片](https://example.com/old.png)' }
        }
      });
      expect(input.getAttribute('virtualkeyboardpolicy')).toBe('manual');
      await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'replacement-after-upload' } });
      const snapshot = postMessage.mock.calls
        .map(([raw]) => JSON.parse(String(raw)))
        .findLast((message) => message.payload?.requestId === 'replacement-after-upload').payload.snapshot;
      expect(snapshot.markdown.trim()).toBe('新文档必须完整保留');
      expect(toolbarState().imageBusy).toBe(true);
      await send({
        type: 'COMMAND',
        payload: { name: 'host-action-result', requestId: request.payload.requestId, error: '旧上传失败' }
      });
      expect(alert).not.toHaveBeenCalled();
      expect(input.getAttribute('virtualkeyboardpolicy')).toBe('manual');
      await activateToolbarUpload(send, currentRequest);
      expect(input.getAttribute('virtualkeyboardpolicy')).toBeNull();
      await send({
        type: 'COMMAND',
        payload: {
          name: 'host-action-result',
          requestId: currentRequest.payload.requestId,
          result: { markdown: '![新图片](https://example.com/new.png)' }
        }
      });
      await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'current-after-upload' } });
      const currentSnapshot = postMessage.mock.calls
        .map(([raw]) => JSON.parse(String(raw)))
        .findLast((message) => message.payload?.requestId === 'current-after-upload').payload.snapshot;
      expect(currentSnapshot.markdown).toContain('新文档必须完整保留');
      expect(currentSnapshot.markdown).toContain('![新图片](https://example.com/new.png)');
      expect(currentSnapshot.markdown).not.toContain('旧图片');
      expect(toolbarState().imageBusy).toBe(false);
    }
  );

  it.each([
    ['rich', 'destroy'],
    ['source', 'destroy'],
    ['rich', 'unmount'],
    ['source', 'unmount']
  ] as const)('restores the %s input policy when pending upload ends by %s', async (mode, cleanup) => {
    const { host, root, send, toolbarAction, postMessage } = await mountRuntime({ mode, markdown: '保留正文' });
    const input = host.querySelector<HTMLElement>(mode === 'rich' ? '.composer-document' : '.cm-content')!;
    input.setAttribute('virtualkeyboardpolicy', 'auto');
    await send({ type: 'COMMAND', payload: { name: 'focus' } });
    await toolbarAction('upload-image');
    expect(input.getAttribute('virtualkeyboardpolicy')).toBe('manual');
    if (cleanup === 'destroy') await send({ type: 'DESTROY' });
    else {
      const schedule = vi.spyOn(window, 'setTimeout');
      const clear = vi.spyOn(window, 'clearTimeout');
      await act(async () => {
        if (mode === 'rich') {
          const editor = host.querySelector<HTMLElement & { editor: Editor }>('.composer-document')!.editor;
          editor.view.dispatch(editor.state.tr.insertText('待保存输入', 1));
        } else {
          const view = EditorView.findFromDOM(host.querySelector('.cm-editor')!)!;
          view.dispatch({ changes: { from: view.state.doc.length, insert: '待保存输入' } });
        }
      });
      const pendingTimers = [100, 600].map((delay) => {
        const index = schedule.mock.calls.findLastIndex(([, milliseconds]) => milliseconds === delay);
        expect(index).toBeGreaterThanOrEqual(0);
        return schedule.mock.results[index]!.value;
      });
      await act(async () => root.unmount());
      pendingTimers.forEach((timer) => expect(clear).toHaveBeenCalledWith(timer));
      const since = postMessage.mock.calls.length;
      await act(async () => new Promise((resolve) => window.setTimeout(resolve, 650)));
      expect(
        postMessage.mock.calls
          .slice(since)
          .map(([raw]) => JSON.parse(String(raw)))
          .filter((event) => event.type === 'SNAPSHOT' || event.type === 'STATE_CHANGED')
      ).toEqual([]);
    }
    expect(input.getAttribute('virtualkeyboardpolicy')).toBe('auto');
  });

  it('keeps replacement template loading independent of cancelled document requests', async () => {
    const { host, postMessage, send, toolbarAction } = await mountRuntime();
    vi.spyOn(Date, 'now').mockReturnValue(1000);
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const openTemplates = async () => {
      await toolbarAction('templates');
      return postMessage.mock.calls
        .map(([raw]) => JSON.parse(String(raw)))
        .findLast((entry) => entry.payload?.action === 'load-linuxdo-templates').payload.requestId;
    };
    const oldRequest = await openTemplates();
    await send({
      type: 'INIT',
      payload: {
        documentEpoch: 1,
        site: 'linuxdo',
        intentKind: 'reply',
        markdown: '',
        pendingNodeSeekPolls: [],
        mode: 'rich',
        theme: TEST_THEME
      }
    });
    const currentRequest = await openTemplates();
    expect(currentRequest).not.toBe(oldRequest);
    const templateRequests = postMessage.mock.calls
      .map(([raw]) => JSON.parse(raw))
      .filter(({ payload }) => payload.action === 'load-linuxdo-templates');
    expect(templateRequests.map(({ payload }) => payload.documentEpoch)).toEqual([0, 1]);
    await send({
      type: 'COMMAND',
      payload: {
        name: 'host-action-result',
        requestId: oldRequest,
        result: { templates: [{ id: 'old', title: '旧模板', content: '旧正文' }] }
      }
    });
    expect(host.textContent).not.toContain('旧模板');
    expect(host.textContent).toContain('正在读取模板…');
    expect(host.querySelector('.error')).toBeNull();
    await send({
      type: 'COMMAND',
      payload: {
        name: 'host-action-result',
        requestId: currentRequest,
        result: { templates: [{ id: 'new', title: '新模板', content: '新正文' }] }
      }
    });
    expect(host.textContent).toContain('新模板');
    expect(host.textContent).not.toContain('正在读取模板…');
    expect(host.textContent).not.toContain('旧模板');
  });

  it.each(
    (['rich', 'source'] as const).flatMap((mode) =>
      (['success', 'cancel', 'failure', ...(mode === 'rich' ? (['insertion-failure'] as const) : [])] as const).map(
        (outcome) => ({ mode, outcome })
      )
    )
  )('keeps $mode focus until host handoff and input closed on $outcome', async ({ mode, outcome }) => {
    vi.spyOn(window, 'alert').mockImplementation(() => undefined);
    const { host, send, postMessage, toolbarAction, toolbarState } = await mountRuntime({ mode, markdown: '保留草稿' });
    const input = host.querySelector<HTMLElement>(mode === 'rich' ? '.composer-document' : '.cm-content')!;
    await send({ type: 'COMMAND', payload: { name: 'focus' } });
    expect(document.activeElement).toBe(input);
    const blur = vi.spyOn(input, 'blur');
    let focusedAtRequest = false;
    postMessage.mockImplementation((raw) => {
      const message = JSON.parse(String(raw));
      if (message.type === 'REQUEST_HOST_ACTION' && message.payload.action === 'upload-image') {
        focusedAtRequest = document.activeElement === input;
      }
    });
    await toolbarAction('upload-image');
    const request = postMessage.mock.calls
      .map(([raw]) => JSON.parse(String(raw)))
      .findLast((message) => message.payload?.action === 'upload-image');
    expect(focusedAtRequest).toBe(true);
    expect(document.activeElement).toBe(input);
    expect(blur).not.toHaveBeenCalled();
    expect(host.querySelector('.composer-image-upload')).toBeNull();
    await activateToolbarUpload(send, request);
    expect(host.querySelector('.composer-image-upload [role="status"]')?.textContent).toBe('准备上传…');
    expect(blur).toHaveBeenCalledTimes(1);
    expect(document.activeElement).not.toBe(input);
    await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'pending-image' } });
    expect(
      postMessage.mock.calls
        .map(([raw]) => JSON.parse(String(raw)))
        .findLast((message) => message.payload?.requestId === 'pending-image')
        .payload.snapshot.markdown.trim()
    ).toBe('保留草稿');
    if (outcome === 'insertion-failure') {
      const editor = (input as HTMLElement & { editor: Editor }).editor;
      vi.spyOn(editor, 'chain').mockImplementationOnce(() => {
        throw new Error('插入失败');
      });
    }
    await send({
      type: 'COMMAND',
      payload: {
        name: 'host-action-result',
        requestId: request.payload.requestId,
        ...(outcome === 'success' || outcome === 'insertion-failure'
          ? { result: { markdown: '![测试](https://example.com/image.png)' } }
          : outcome === 'failure'
            ? { error: '上传失败' }
            : {})
      }
    });
    expect(document.activeElement).not.toBe(input);
    expect(host.querySelector('.composer-image-upload')).toBeNull();
    expect(toolbarState().imageBusy).toBe(false);
    await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'after-picker' } });
    const snapshot = postMessage.mock.calls
      .map(([raw]) => JSON.parse(String(raw)))
      .findLast((message) => message.payload?.requestId === 'after-picker').payload.snapshot;
    expect(snapshot.markdown).toContain('保留草稿');
    expect(snapshot.markdown.includes('https://example.com/image.png')).toBe(outcome === 'success');
  });

  it('resolves newly inserted uploads but fails closed for malformed or foreign-site short URLs', async () => {
    const { host, send, postMessage } = await mountRuntime();
    await send({ type: 'COMMAND', payload: { name: 'insert-markdown', markdown: '![new](upload://aB12.webp)' } });
    const lookup = postMessage.mock.calls
      .map(([raw]) => JSON.parse(raw))
      .findLast((event) => event.payload?.action === 'resolve-linuxdo-upload');
    await send({
      type: 'COMMAND',
      payload: {
        name: 'host-action-result',
        requestId: lookup.payload.requestId,
        result: { url: 'https://cdn.example.com/aB12.webp' }
      }
    });
    expect(host.querySelector<HTMLImageElement>('.composer-image img')!.src).toBe('https://cdn.example.com/aB12.webp');
    for (const [site, markdown] of [
      ['linuxdo', '![bad](upload://../secret.png)'],
      ['nodeseek', '![foreign](upload://abc.png)']
    ] as const) {
      const mounted = await mountRuntime({ site, markdown });
      expect(mounted.host.querySelector<HTMLImageElement>('.composer-image img')!.hasAttribute('src')).toBe(false);
      expect(mounted.host.querySelector('.composer-image-feedback')!.textContent).toContain('图片加载失败');
    }
  });

  it('previews Discourse uploads over HTTPS without rewriting draft Markdown', async () => {
    const url = 'upload://abc123.png';
    const markdown = `![photo](${url})`;
    const { host, postMessage, send } = await mountRuntime({ markdown });
    const preview = () => host.querySelector<HTMLImageElement>('.composer-image img')!;
    const failedLookup = postMessage.mock.calls
      .map(([raw]) => JSON.parse(raw))
      .findLast((event) => event.payload?.action === 'resolve-linuxdo-upload');
    await send({
      type: 'COMMAND',
      payload: { name: 'host-action-result', requestId: failedLookup.payload.requestId, error: 'lookup unavailable' }
    });
    expect(host.querySelector('.composer-image-feedback')!.textContent).toContain('图片加载失败');
    await act(async () => host.querySelector<HTMLButtonElement>('.composer-image-feedback')!.click());
    const lookup = postMessage.mock.calls
      .map(([raw]) => JSON.parse(raw))
      .findLast((event) => event.payload?.action === 'resolve-linuxdo-upload');
    expect(lookup.payload.requestId).not.toBe(failedLookup.payload.requestId);
    await send({
      type: 'COMMAND',
      payload: {
        name: 'host-action-result',
        requestId: lookup.payload.requestId,
        result: { url: 'https://cdn.example.com/abc123.png' }
      }
    });
    expect(preview().src).toBe('https://cdn.example.com/abc123.png');
    await act(async () => preview().dispatchEvent(new Event('error')));
    await act(async () => host.querySelector<HTMLButtonElement>('.composer-image-feedback')!.click());
    expect(preview().src).toBe('https://cdn.example.com/abc123.png');
    const loadedPreview = preview();
    await send({ type: 'SET_MODE', payload: { mode: 'source' } });
    await send({ type: 'SET_MODE', payload: { mode: 'rich' } });
    expect(preview()).toBe(loadedPreview);
    expect(preview().src).toBe('https://cdn.example.com/abc123.png');
    await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'upload-preview' } });
    const snapshot = postMessage.mock.calls
      .map(([raw]) => JSON.parse(raw))
      .findLast((event) => event.payload?.requestId === 'upload-preview').payload.snapshot;
    expect(snapshot.markdown.trim()).toBe(markdown);
  });

  it('restarts identical upload previews for the replacement document', async () => {
    const markdown = '![photo](upload://abc123.png)';
    const { host, postMessage, send } = await mountRuntime({ markdown });
    const requests = () =>
      postMessage.mock.calls
        .map(([raw]) => JSON.parse(raw))
        .filter((event) => event.payload?.action === 'resolve-linuxdo-upload');
    const oldRequest = requests().at(-1);
    const initialMessageCount = postMessage.mock.calls.length;
    await send({
      type: 'INIT',
      payload: {
        documentEpoch: 1,
        site: 'linuxdo',
        intentKind: 'reply',
        markdown,
        pendingNodeSeekPolls: [],
        mode: 'rich',
        theme: TEST_THEME
      }
    });
    expect(requests()).toHaveLength(2);
    const replacementMessages = postMessage.mock.calls.slice(initialMessageCount).map(([raw]) => JSON.parse(raw));
    expect(replacementMessages.filter((message) => message.type === 'SNAPSHOT')).toEqual([]);
    expect(
      replacementMessages.filter((message) => message.type === 'STATE_CHANGED').map((message) => message.payload)
    ).toEqual([expect.objectContaining({ documentEpoch: 1, revision: 0, isEmpty: false })]);
    await send({
      type: 'COMMAND',
      payload: {
        name: 'host-action-result',
        requestId: oldRequest.payload.requestId,
        result: { url: 'https://cdn.example.com/old.png' }
      }
    });
    expect(host.querySelector<HTMLImageElement>('.composer-image img')!.hasAttribute('src')).toBe(false);
    await send({
      type: 'COMMAND',
      payload: {
        name: 'host-action-result',
        requestId: requests().at(-1).payload.requestId,
        result: { url: 'https://cdn.example.com/new.png' }
      }
    });
    expect(host.querySelector<HTMLImageElement>('.composer-image img')!.src).toBe('https://cdn.example.com/new.png');
    expect(host.querySelector('.composer-image-feedback')!.textContent).not.toContain('图片加载失败');
    await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'replacement-preview' } });
    const snapshot = postMessage.mock.calls
      .map(([raw]) => JSON.parse(raw))
      .findLast((message) => message.payload?.requestId === 'replacement-preview').payload.snapshot;
    expect(snapshot).toMatchObject({ revision: 0, isEmpty: false });
    expect(snapshot.markdown.trim()).toBe(markdown);
  });

  it.each([
    ['nodeseek', 'rich'],
    ['linuxdo', 'rich'],
    ['nodeseek', 'source'],
    ['linuxdo', 'source']
  ] as const)('clears the submitted %s %s document before the next reply', async (site, mode) => {
    const { host, postMessage, send } = await mountRuntime({ site, mode, markdown: '已发送正文' });
    await send({ type: 'COMMAND', payload: { name: 'insert-markdown', markdown: '补充内容' } });
    await send({
      type: 'INIT',
      payload: {
        documentEpoch: 7,
        site,
        intentKind: 'reply',
        markdown: '',
        pendingNodeSeekPolls: [],
        mode,
        discourseEmoji: [],
        theme: TEST_THEME
      }
    });
    expect(host.querySelector('.ProseMirror')?.textContent).toBe('');
    expect(host.querySelector('.cm-content')?.textContent || '').toBe('');
    expect(
      postMessage.mock.calls.map(([raw]) => JSON.parse(raw)).findLast((event) => event.type === 'READY').payload
        .documentEpoch
    ).toBe(7);
    await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'next-reply' } });
    const snapshot = postMessage.mock.calls
      .map(([raw]) => JSON.parse(raw))
      .findLast((event) => event.payload?.requestId === 'next-reply').payload.snapshot;
    expect(snapshot).toMatchObject({ markdown: '', isEmpty: true, pendingNodeSeekPolls: [] });
  });

  it('reports trusted input without treating programmatic editor updates as activity', async () => {
    const add = vi.spyOn(document, 'addEventListener');
    const remove = vi.spyOn(document, 'removeEventListener');
    const { postMessage, send, root } = await mountRuntime();
    try {
      const registered = add.mock.calls.find(
        ([event, , options]) =>
          event === 'input' && typeof options === 'object' && options.capture === true && options.passive === true
      );
      expect(registered).toBeDefined();
      const input = registered![1] as (event: Event) => void;
      await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'passive-read' } });
      input({ isTrusted: false } as Event);
      expect(postMessage.mock.calls.map(([raw]) => JSON.parse(raw).type)).not.toContain('USER_INTERACTION');
      input({ isTrusted: true } as Event);
      expect(
        postMessage.mock.calls.map(([raw]) => JSON.parse(raw)).filter((event) => event.type === 'USER_INTERACTION')
      ).toEqual([{ type: 'USER_INTERACTION', payload: {} }]);
      await act(async () => root.unmount());
      mountedRuntimes
        .splice(
          mountedRuntimes.findIndex((item) => item.root === root),
          1
        )[0]
        .host.remove();
      expect(remove).toHaveBeenCalledWith('input', input, true);
    } finally {
      add.mockRestore();
      remove.mockRestore();
    }
  });
  const resizeCallbacks = new Map<Element, () => void>();
  beforeEach(() => {
    resizeCallbacks.clear();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private callback: () => void) {}
        observe(target: Element) {
          resizeCallbacks.set(target, this.callback);
        }
        disconnect() {
          resizeCallbacks.forEach((callback, target) => {
            if (callback === this.callback) resizeCallbacks.delete(target);
          });
        }
      }
    );
  });
  it.each(['nodeseek', 'linuxdo'] as const)(
    'keeps pending and failed %s reply images visible and retries without changing the document',
    async (site) => {
      const markdown = '![长图](https://example.com/long.png "原图标题")';
      const { host, send } = await mountRuntime({ site, markdown, runtimeStyle: true });
      const dom = host.querySelector<HTMLElement>('.composer-document')!;
      const editor = (dom as HTMLElement & { editor: Editor }).editor;
      const original = editor.getMarkdown();
      const feedback = dom.querySelector<HTMLButtonElement>('.composer-image-feedback');
      const wrapper = dom.querySelector<HTMLElement>('.composer-image')!;
      expect(feedback?.textContent).toBe('图片加载中…');
      expect(feedback?.hidden).toBe(false);
      expect(getComputedStyle(wrapper).width).not.toBe('fit-content');
      expect(getComputedStyle(feedback!).width).toBe('100%');
      expect(Number.parseFloat(getComputedStyle(feedback!).minHeight)).toBeGreaterThanOrEqual(48);
      const first = dom.querySelector('img')!;
      await act(async () => first.dispatchEvent(new Event('error')));
      expect(feedback?.textContent).toBe('图片加载失败，点击重试');
      expect(feedback?.disabled).toBe(false);
      expect(getComputedStyle(wrapper).width).not.toBe('fit-content');
      await act(async () => feedback?.click());
      const retry = dom.querySelector('img')!;
      expect(retry).not.toBe(first);
      expect(retry.getAttribute('src')).toBe(first.getAttribute('src'));
      await act(async () => first.dispatchEvent(new Event('load')));
      expect(feedback?.hidden).toBe(false);
      await act(async () => retry.dispatchEvent(new Event('load')));
      expect(feedback?.hidden).toBe(true);
      expect(retry.hidden).toBe(false);
      await act(async () => editor.commands.setNodeSelection(0));
      expect(wrapper.classList.contains('ProseMirror-selectednode')).toBe(true);
      expect(getComputedStyle(wrapper).width).toBe('fit-content');
      expect(getComputedStyle(wrapper).maxWidth).toBe('100%');
      expect(getComputedStyle(wrapper).outline).toContain('2px');
      expect(editor.getMarkdown()).toBe(original);
      expect(editor.can().undo()).toBe(false);
      await send({ type: 'SET_MODE', payload: { mode: 'source' } });
      await send({ type: 'SET_MODE', payload: { mode: 'rich' } });
      expect(editor.getMarkdown()).toBe(original);
      expect(dom.querySelector('img')).toBe(retry);
    }
  );

  it.each(['load', 'error', 'pending'] as const)(
    'deletes a selected %s image with the IME before the browser resets its selection',
    async (status) => {
      const markdown = '![图片](https://example.com/image.png)\n\n保留文字';
      const { host } = await mountRuntime({ markdown });
      const dom = host.querySelector<HTMLElement>('.composer-document')!;
      const editor = (dom as HTMLElement & { editor: Editor }).editor;
      if (status !== 'pending') await act(async () => dom.querySelector('img')!.dispatchEvent(new Event(status)));
      for (const inputType of ['deleteContentBackward', 'deleteContentForward']) {
        await act(async () => editor.commands.setNodeSelection(0));
        // Gboard reports the image selection to ProseMirror, then moves its DOM caret to the next paragraph.
        window.getSelection()!.collapse(dom.querySelector('p'), 0);
        const event = new InputEvent('beforeinput', { inputType, bubbles: true, cancelable: true });
        await act(async () => {
          dom.dispatchEvent(event);
          expect(dom.querySelector('.composer-image')).not.toBeNull();
          await new Promise(requestAnimationFrame);
        });
        expect(event.defaultPrevented).toBe(true);
        expect(editor.getMarkdown()).toBe('保留文字');
        expect(dom.querySelector('.composer-image')).toBeNull();
        await act(async () => editor.commands.undo());
        expect(editor.getMarkdown()).toBe(markdown);
      }
    }
  );

  it.each(['deleteContentBackward', 'deleteContentForward'])(
    'deletes the adjacent image with %s while keeping the text caret and focus',
    async (inputType) => {
      const { host } = await mountRuntime({
        markdown: '![前图](https://example.com/one.png)\n\n文字\n\n![后图](https://example.com/two.png)'
      });
      const dom = host.querySelector<HTMLElement>('.composer-document')!;
      const editor = (dom as HTMLElement & { editor: Editor }).editor;
      await act(async () => editor.commands.setTextSelection(inputType === 'deleteContentBackward' ? 2 : 4));
      editor.view.focus();
      const blur = vi.spyOn(dom, 'blur');
      const event = new InputEvent('beforeinput', { inputType, bubbles: true, cancelable: true });
      await act(async () => {
        dom.dispatchEvent(event);
        expect(dom.querySelectorAll('.composer-image')).toHaveLength(2);
        await new Promise(requestAnimationFrame);
      });
      expect(event.defaultPrevented).toBe(true);
      expect(dom.querySelectorAll('.composer-image')).toHaveLength(1);
      expect(editor.state.selection.$from.parent.type.name).toBe('paragraph');
      expect(blur).not.toHaveBeenCalled();
      expect(editor.view.hasFocus()).toBe(true);
      await act(async () => editor.commands.insertContent('继续'));
      expect(editor.getText()).toContain(inputType === 'deleteContentBackward' ? '继续文字' : '文字继续');
    }
  );

  it.each(['replace', 'read-only'])('cancels queued image deletion when the document changes to %s', async (change) => {
    const markdown = '![图片](https://example.com/image.png)';
    const { host } = await mountRuntime({ markdown });
    const dom = host.querySelector<HTMLElement>('.composer-document')!;
    const editor = (dom as HTMLElement & { editor: Editor }).editor;
    await act(async () => {
      editor.commands.setNodeSelection(0);
      dom.dispatchEvent(
        new InputEvent('beforeinput', {
          inputType: 'deleteContentBackward',
          bubbles: true,
          cancelable: true
        })
      );
      if (change === 'replace') editor.commands.setContent('新草稿', { contentType: 'markdown' });
      else editor.setEditable(false);
      await new Promise(requestAnimationFrame);
    });
    expect(editor.getMarkdown().trim()).toBe(change === 'replace' ? '新草稿' : markdown);
  });

  it('keeps mixed text and consecutive images valid after source conversion and another upload', async () => {
    const markdown =
      '前文\n![第一张](https://example.com/one.png)\n后文\n\n![第二张](https://example.com/two.png)\n![第三张](https://example.com/three.png)';
    const { host, send, postMessage, toolbarAction, toolbarState } = await mountRuntime({ markdown, mode: 'source' });
    await send({ type: 'SET_MODE', payload: { mode: 'rich' } });
    const editor = (host.querySelector('.composer-document') as HTMLElement & { editor: Editor }).editor;
    expect(() => editor.state.doc.check()).not.toThrow();
    await act(async () => editor.commands.setTextSelection(editor.state.doc.content.size - 1));
    await toolbarAction('upload-image');
    const request = postMessage.mock.calls
      .map(([raw]) => JSON.parse(String(raw)))
      .findLast((event) => event.payload?.action === 'upload-image');
    await activateToolbarUpload(send, request);
    await send({
      type: 'COMMAND',
      payload: {
        name: 'host-action-result',
        requestId: request.payload.requestId,
        result: { markdown: '![第四张](https://example.com/four.png)' }
      }
    });
    expect(() => editor.state.doc.check()).not.toThrow();
    expect(host.querySelectorAll('.composer-image')).toHaveLength(4);
    expect(toolbarState().imageBusy).toBe(false);
    expect(editor.getText()).toContain('前文');
    expect(editor.getText()).toContain('后文');
  });

  it('turns an image gap into one text paragraph and preserves images through undo and mode switches', async () => {
    const markdown = '![第一张](https://example.com/one.png)\n\n![第二张](https://example.com/two.png)';
    const { host, send } = await mountRuntime({ markdown });
    const dom = host.querySelector<HTMLElement>('.composer-document')!;
    const editor = (dom as HTMLElement & { editor: Editor }).editor;
    await act(async () =>
      editor.view.dispatch(editor.state.tr.setSelection(new GapCursor(editor.state.doc.resolve(1))))
    );
    expect(editor.state.selection.$from.parent.type.name).toBe('paragraph');
    expect(editor.getJSON().content?.map((node) => node.type)).toEqual(['image', 'paragraph', 'image', 'paragraph']);
    const withTextGap = editor.getMarkdown();
    expect(withTextGap.replace(/\n{3,}/g, '\n\n').trim()).toBe(markdown);
    await send({ type: 'COMMAND', payload: { name: 'insert-markdown', markdown: '两图之间' } });
    expect(dom.children[1]?.textContent).toBe('两图之间');
    await send({ type: 'COMMAND', payload: { name: 'undo' } });
    expect(editor.getMarkdown()).toBe(withTextGap);
    expect(dom.querySelectorAll('img')).toHaveLength(2);
    await send({ type: 'SET_MODE', payload: { mode: 'source' } });
    await send({ type: 'SET_MODE', payload: { mode: 'rich' } });
    expect(editor.getMarkdown()).toBe(withTextGap);
    expect(editor.getJSON().content?.map((node) => node.type)).toEqual(['image', 'paragraph', 'image', 'paragraph']);
    expect(dom.querySelectorAll('img')).toHaveLength(2);
  });

  it.each(['nodeseek', 'linuxdo'] as const)('places typing after uploaded %s images', async (site) => {
    const { host, send, postMessage, toolbarAction } = await mountRuntime({ site });
    await toolbarAction('upload-image');
    const request = postMessage.mock.calls
      .map(([raw]) => JSON.parse(String(raw)))
      .findLast((entry: { type: string }) => entry.type === 'REQUEST_HOST_ACTION');
    await send({
      type: 'COMMAND',
      payload: {
        name: 'host-action-result',
        requestId: request.payload.requestId,
        result: { markdown: '![第一张](https://example.com/one.png)\n\n![第二张](https://example.com/two.png)' }
      }
    });
    const dom = host.querySelector<HTMLElement>('.composer-document')!;
    const editor = (dom as HTMLElement & { editor: Editor }).editor;
    expect(editor.state.selection.$from.parent.type.name).toBe('paragraph');
    expect(editor.state.selection.$from.nodeBefore).toBeNull();
    await send({ type: 'COMMAND', payload: { name: 'focus' } });
    const scrolls = vi.fn();
    editor.on('transaction', ({ transaction }) => {
      if (transaction.scrolledIntoView) scrolls();
    });
    await act(async () => resizeCallbacks.get(dom)?.());
    expect(scrolls).toHaveBeenCalledTimes(1);
    await act(async () => resizeCallbacks.get(document.documentElement)?.());
    expect(scrolls).toHaveBeenCalledTimes(2);
    dom.dispatchEvent(new Event('pointerdown'));
    await act(async () => resizeCallbacks.get(dom)?.());
    expect(scrolls).toHaveBeenCalledTimes(2);
    await send({ type: 'COMMAND', payload: { name: 'insert-markdown', markdown: '图片下方继续输入' } });
    expect(editor.getJSON().content?.map((node) => node.type)).toEqual(['image', 'image', 'paragraph']);
    expect(dom.lastElementChild?.textContent).toBe('图片下方继续输入');
  });

  it.each([false, true])(
    'keeps typing after an uploaded image before existing content (replace first: %s)',
    async (replaceFirst) => {
      const { host, send, postMessage, toolbarAction } = await mountRuntime({
        markdown: `${replaceFirst ? '![替换图片](https://example.com/replace.png)' : '前文'}\n\n![原有图片](https://example.com/old.png)`
      });
      const dom = host.querySelector<HTMLElement>('.composer-document')!;
      const editor = (dom as HTMLElement & { editor: Editor }).editor;
      await act(async () => (replaceFirst ? editor.commands.setNodeSelection(0) : editor.commands.setTextSelection(3)));
      await toolbarAction('upload-image');
      const request = postMessage.mock.calls
        .map(([raw]) => JSON.parse(String(raw)))
        .findLast((entry: { type: string }) => entry.type === 'REQUEST_HOST_ACTION');
      await send({
        type: 'COMMAND',
        payload: {
          name: 'host-action-result',
          requestId: request.payload.requestId,
          result: { markdown: '![上传图片](https://example.com/new.png)' }
        }
      });
      await send({ type: 'COMMAND', payload: { name: 'insert-markdown', markdown: '继续输入' } });
      const nodes = editor.getJSON().content!;
      const newImageIndex = nodes.findIndex((node) => node.attrs?.src === 'https://example.com/new.png');
      expect(editor.state.doc.child(newImageIndex + 1).textContent).toBe('继续输入');
      expect(nodes[newImageIndex + 2]?.attrs?.src).toBe('https://example.com/old.png');
    }
  );

  it('focuses the source input only after its pane is visible and preserves the document', async () => {
    const { host } = await mountRuntime({ markdown: '保留正文', runtimeStyle: true, waitForFrame: false });
    const richInput = host.querySelector<HTMLElement>('.ProseMirror')!;
    const pane = host.querySelector<HTMLElement>('.source-pane')!;
    await act(async () => richInput.focus());
    expect(document.activeElement).toBe(richInput);

    const frames: FrameRequestCallback[] = [];
    const observedFocus: { active: boolean; display: string }[] = [];
    const originalFocus = HTMLElement.prototype.focus;
    const requestFrame = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      frames.push(callback);
      return frames.length;
    });
    const focus = vi.spyOn(HTMLElement.prototype, 'focus').mockImplementation(function (this: HTMLElement, options) {
      if (this.classList.contains('cm-content') && pane.contains(this))
        observedFocus.push({ active: pane.classList.contains('active'), display: getComputedStyle(pane).display });
      originalFocus.call(this, options);
    });
    try {
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent('message', { data: JSON.stringify({ type: 'SET_MODE', payload: { mode: 'source' } }) })
        );
        // Exercise a frame before the external bridge update commits.
        frames.splice(0).forEach((callback) => callback(performance.now()));
      });
      const sourceInput = pane.querySelector<HTMLElement>('.cm-content')!;
      expect(pane.classList.contains('active')).toBe(true);
      expect(document.activeElement).toBe(sourceInput);
      expect(sourceInput.textContent).toBe('保留正文');
      expect(richInput.textContent).toBe('保留正文');
      expect(observedFocus.length).toBeGreaterThan(0);
      expect(observedFocus.filter(({ active, display }) => !active || display === 'none')).toEqual([]);
    } finally {
      focus.mockRestore();
      requestFrame.mockRestore();
    }
  });

  it.each(['rich', 'source'] as const)(
    'returns from expressions before focusing the next %s editing mode',
    async (mode) => {
      const { host, send, toolbarAction } = await mountRuntime({
        site: 'nodeseek',
        mode,
        waitForFrame: false,
        markdown: '保留正文'
      });
      await toolbarAction('emoji');
      await send({ type: 'SET_MODE', payload: { mode: mode === 'rich' ? 'source' : 'rich' } });
      expect(host.querySelector<HTMLElement>('[data-expression-cache]')?.hidden).toBe(true);
      expect(host.querySelector('.ProseMirror')?.textContent).toBe('保留正文');
    }
  );
  it.each(['reply', 'private-message', 'create-topic'] as const)(
    'starts each sticker category at the top with pinned tabs in %s',
    async (intentKind) => {
      const { host, toolbarAction } = await mountRuntime({ site: 'nodeseek', intentKind, runtimeStyle: true });
      await toolbarAction('emoji');
      const panel = host.querySelector<HTMLElement>('[data-expression-cache="stickers"]')!;
      const body = panel.querySelector<HTMLElement>('.builder-body')!;
      const rail = panel.querySelector<HTMLElement>('.category-rail')!;
      const categories = rail.querySelectorAll<HTMLButtonElement>('button');
      const firstImage = panel.querySelector<HTMLImageElement>('.expression-grid:not([hidden]) img')!;
      await act(async () => firstImage.dispatchEvent(new Event('load')));
      body.scrollTop = 180;
      await act(async () => categories[1]!.click());
      expect(body.scrollTop).toBe(0);
      body.scrollTop = 120;
      await act(async () => categories[0]!.click());
      expect(body.scrollTop).toBe(0);
      expect(panel.querySelector('.expression-grid:not([hidden]) img')).toBe(firstImage);
      body.scrollTop = 60;
      await act(async () => categories[0]!.click());
      expect(body.scrollTop).toBe(60);
      expect(body.contains(rail)).toBe(false);
      expect(rail.closest('.builder-header')).not.toBeNull();
      expect(getComputedStyle(panel.querySelector('.builder-backdrop')!).position).toBe('absolute');
      expect(getComputedStyle(panel.querySelector('.builder-backdrop')!).maxHeight).toBe('none');
    }
  );

  it.each(
    (['nodeseek', 'linuxdo'] as const).flatMap((site) => (['rich', 'source'] as const).map((mode) => ({ site, mode })))
  )(
    'keeps the $site $mode expression panel and focus for consecutive insertions until explicitly closed',
    async ({ site, mode }) => {
      for (const intentKind of ['reply', 'create-topic', 'private-message'] as const) {
        const { host, send, postMessage, toolbarAction } = await mountRuntime({
          site,
          mode,
          intentKind,
          discourseEmoji: [
            { name: 'smile', url: 'https://linux.do/smile.png' },
            { name: 'smirk', url: 'https://linux.do/smirk.png' }
          ]
        });
        await toolbarAction('emoji');
        const panel = host.querySelector<HTMLElement>('[data-expression-cache]')!;
        const body = panel.querySelector<HTMLElement>('.builder-body')!;
        const search = panel.querySelector<HTMLInputElement>('input[type="search"]');
        if (search) {
          await act(async () => {
            search.focus();
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(search, 'smi');
            search.dispatchEvent(new Event('input', { bubbles: true }));
          });
        }
        const focus = document.activeElement;
        body.scrollTop = 120;
        const buttons = [...panel.querySelectorAll<HTMLButtonElement>('.expression-grid:not([hidden]) button')].slice(
          0,
          2
        );
        const images = buttons.map((button) => button.querySelector('img')!);
        for (const image of images) await act(async () => image.dispatchEvent(new Event('load')));
        for (const button of buttons) {
          await act(async () => button.click());
          expect(panel.hidden).toBe(false);
          expect(document.activeElement).toBe(focus);
          expect(body.scrollTop).toBe(120);
          if (search) expect(search.value).toBe('smi');
          expect(
            postMessage.mock.calls
              .map(([raw]) => JSON.parse(String(raw)))
              .findLast((event) => event.type === 'PANEL_CHANGED').payload
          ).toMatchObject({ open: true, layout: 'expression' });
        }
        await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'consecutive-expressions' } });
        expect(
          postMessage.mock.calls
            .map(([raw]) => JSON.parse(String(raw)))
            .findLast((event) => event.payload?.requestId === 'consecutive-expressions').payload.snapshot.markdown
        ).toBe(
          site === 'linuxdo'
            ? ':smile::smirk:'
            : NODESEEK_STICKER_CATEGORIES[0]!.items
                .slice(0, 2)
                .map((item) => item.code)
                .join('')
        );
        await act(async () => panel.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')!.click());
        expect(panel.hidden).toBe(true);
        await toolbarAction('emoji');
        expect(buttons.map((button) => button.querySelector('img'))).toEqual(images);
        expect(body.scrollTop).toBe(120);
      }
    }
  );

  it.each(['nodeseek', 'linuxdo'] as const)(
    'recovers failed %s expressions without inserting or replacing successful images',
    async (site) => {
      const { host, send, postMessage, toolbarAction } = await mountRuntime({
        site,
        markdown: 'draft',
        discourseEmoji: [
          { name: 'first', url: 'https://linux.do/first.png' },
          { name: 'second', url: 'https://linux.do/second.png' }
        ]
      });
      const open = () => toolbarAction('emoji');
      await open();
      const panel = host.querySelector<HTMLElement>('[data-expression-cache]')!;
      const buttons = panel.querySelectorAll<HTMLButtonElement>('.expression-grid:not([hidden]) button');
      const failedButton = buttons[0]!;
      const successButton = buttons[1]!;
      const failed = failedButton.querySelector('img')!;
      const success = successButton.querySelector('img')!;
      expect(failedButton.getAttribute('aria-busy')).toBe('true');
      expect(successButton.getAttribute('aria-busy')).toBe('true');
      const label = failedButton.getAttribute('aria-label')!;
      const body = panel.querySelector<HTMLElement>('.builder-body')!;
      body.scrollTop = 180;
      await act(async () => {
        success.dispatchEvent(new Event('load'));
        failed.dispatchEvent(new Event('error'));
      });
      expect(successButton.getAttribute('aria-busy')).toBe('false');
      expect(failedButton.getAttribute('aria-busy')).toBe('false');
      expect(failedButton.getAttribute('aria-label')).toBe(`${label}，加载失败，点击重试`);
      await act(async () => failedButton.click());
      const retried = failedButton.querySelector('img')!;
      expect(retried).not.toBe(failed);
      expect(retried.getAttribute('src')).toBe(failed.getAttribute('src'));
      expect(panel.hidden).toBe(false);
      await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'retry-does-not-insert' } });
      expect(
        postMessage.mock.calls
          .map(([raw]) => JSON.parse(String(raw)))
          .findLast((event) => event.payload?.requestId === 'retry-does-not-insert').payload.snapshot.markdown
      ).toBe('draft');
      await act(async () => {
        failed.dispatchEvent(new Event('error'));
        retried.dispatchEvent(new Event('error'));
      });
      await act(async () => panel.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')!.click());
      await open();
      const reopened = failedButton.querySelector('img')!;
      expect(reopened).not.toBe(retried);
      expect(successButton.querySelector('img')).toBe(success);
      expect(body.scrollTop).toBe(180);
      await act(async () => reopened.dispatchEvent(new Event('error')));
      expect(failedButton.querySelector('img')).toBe(reopened);
      await act(async () => failedButton.click());
      await act(async () => failedButton.querySelector('img')!.dispatchEvent(new Event('load')));
      await act(async () => failedButton.click());
      expect(panel.hidden).toBe(false);
    }
  );
  it.each([
    ...NODESEEK_STICKER_CATEGORIES.map(({ label, items }) => ({
      site: 'nodeseek' as const,
      category: label,
      images: items.map((item) => item.imageUrl)
    })),
    { site: 'linuxdo' as const, category: '', images: ['https://linux.do/first.png', 'https://linux.do/second.png'] }
  ])(
    'automatically retries visible $site $category expression images with backoff until they load',
    async ({ site, category, images }) => {
      const { host, send, postMessage, toolbarAction } = await mountRuntime({
        site,
        markdown: 'draft',
        waitForFrame: false,
        discourseEmoji: [
          { name: 'first', url: 'https://linux.do/first.png' },
          { name: 'second', url: 'https://linux.do/second.png' }
        ]
      });
      await toolbarAction('emoji');
      const panel = host.querySelector<HTMLElement>('[data-expression-cache]')!;
      if (category) {
        const categoryButton = Array.from(panel.querySelectorAll<HTMLButtonElement>('.category-rail button')).find(
          (button) => button.textContent === category
        )!;
        await act(async () => categoryButton.click());
      }
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const buttons = panel.querySelectorAll<HTMLButtonElement>('.expression-grid:not([hidden]) button');
      expect(Array.from(buttons, (item) => item.querySelector('img')!.getAttribute('src'))).toEqual(images);
      const button = buttons[0]!;
      const failedButtons = Array.from(buttons).filter((_, index) => index !== 1);
      const success = buttons[1]!.querySelector('img')!;
      const body = panel.querySelector<HTMLElement>('.builder-body')!;
      body.scrollTop = 180;
      await act(async () => success.dispatchEvent(new Event('load')));

      for (const delay of [1000, 2000, 4000, 8000, 16000, 30000, 30000]) {
        const previous = failedButtons.map((item) => item.querySelector('img')!);
        await act(async () => previous.forEach((image) => image.dispatchEvent(new Event('error'))));
        await act(async () => vi.advanceTimersByTime(delay - 1));
        failedButtons.forEach((item, index) => expect(item.querySelector('img')).toBe(previous[index]));
        await act(async () => vi.advanceTimersByTime(1));
        const next = button.querySelector('img')!;
        failedButtons.forEach((item, index) => {
          const retried = item.querySelector('img')!;
          expect(retried).not.toBe(previous[index]);
          expect(retried.getAttribute('src')).toBe(previous[index]!.getAttribute('src'));
          expect(item.getAttribute('aria-busy')).toBe('true');
        });
        // A click during recovery must not insert an invisible expression.
        await act(async () => button.click());
        expect(panel.hidden).toBe(false);
        expect(button.querySelector('img')).toBe(next);
      }
      await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'automatic-retry-does-not-insert' } });
      expect(
        postMessage.mock.calls
          .map(([raw]) => JSON.parse(String(raw)))
          .findLast((event) => event.payload?.requestId === 'automatic-retry-does-not-insert').payload.snapshot.markdown
      ).toBe('draft');
      const loaded = button.querySelector('img')!;
      const recovered = failedButtons.map((item) => item.querySelector('img')!);
      await act(async () => recovered.forEach((image) => image.dispatchEvent(new Event('load'))));
      await act(async () => vi.advanceTimersByTime(60000));
      failedButtons.forEach((item, index) => {
        expect(item.querySelector('img')).toBe(recovered[index]);
        expect(item.getAttribute('aria-busy')).toBe('false');
      });
      expect(button.querySelector('img')).toBe(loaded);
      expect(buttons[1]!.querySelector('img')).toBe(success);
      expect(body.scrollTop).toBe(180);
      await act(async () => button.click());
      expect(panel.hidden).toBe(false);
    }
  );

  it.each(['nodeseek', 'linuxdo'] as const)(
    'cancels queued %s expression retries when the panel closes or the composer becomes inactive',
    async (site) => {
      const { host, send, toolbarAction, root } = await mountRuntime({
        site,
        waitForFrame: false,
        discourseEmoji: [{ name: 'first', url: 'https://linux.do/first.png' }]
      });
      await toolbarAction('emoji');
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const panel = host.querySelector<HTMLElement>('[data-expression-cache]')!;
      const button = panel.querySelector<HTMLButtonElement>('.expression-grid:not([hidden]) button')!;
      const image = () => button.querySelector('img')!;
      for (const close of [
        () => act(async () => panel.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')!.click()),
        () => send({ type: 'COMMAND', payload: { name: 'blur' } }),
        () => send({ type: 'SET_READ_ONLY', payload: { readOnly: true } })
      ]) {
        const pending = image();
        await act(async () => pending.dispatchEvent(new Event('error')));
        await close();
        await act(async () => vi.advanceTimersByTime(60000));
        expect(panel.hidden).toBe(true);
        expect(image()).toBe(pending);
        await send({ type: 'SET_READ_ONLY', payload: { readOnly: false } });
        await toolbarAction('emoji');
        const reopened = image();
        expect(reopened).not.toBe(pending);
        // Late callbacks and the old timer cannot reset the replacement attempt.
        await act(async () => pending.dispatchEvent(new Event('error')));
        await act(async () => vi.advanceTimersByTime(60000));
        expect(image()).toBe(reopened);
      }
      const pending = image();
      const schedule = vi.spyOn(window, 'setTimeout');
      const clear = vi.spyOn(window, 'clearTimeout');
      await act(async () => pending.dispatchEvent(new Event('error')));
      const retryTimerIndex = schedule.mock.calls.findLastIndex(([, delay]) => delay === 8000);
      expect(retryTimerIndex).toBeGreaterThanOrEqual(0);
      const retryTimer = schedule.mock.results[retryTimerIndex]!.value;
      await act(async () => root.unmount());
      expect(clear).toHaveBeenCalledWith(retryTimer);
      host.remove();
      await act(async () => vi.advanceTimersByTime(60000));
    }
  );

  it.each(['nodeseek', 'linuxdo'] as const)(
    'pauses failed %s expression retries while the WebView document is hidden',
    async (site) => {
      const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
      const { host, toolbarAction } = await mountRuntime({
        site,
        waitForFrame: false,
        discourseEmoji: [{ name: 'first', url: 'https://linux.do/first.png' }]
      });
      await toolbarAction('emoji');
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const panel = host.querySelector<HTMLElement>('[data-expression-cache]')!;
      const button = panel.querySelector<HTMLButtonElement>('.expression-grid:not([hidden]) button')!;
      const failed = button.querySelector('img')!;
      await act(async () => failed.dispatchEvent(new Event('error')));
      visibility.mockReturnValue('hidden');
      await act(async () => document.dispatchEvent(new Event('visibilitychange')));
      await act(async () => vi.advanceTimersByTime(60000));
      expect(button.querySelector('img')).toBe(failed);
      expect(panel.hidden).toBe(false);
      visibility.mockReturnValue('visible');
      await act(async () => document.dispatchEvent(new Event('visibilitychange')));
      const resumed = button.querySelector('img')!;
      expect(resumed).not.toBe(failed);
      await act(async () => resumed.dispatchEvent(new Event('load')));
      await act(async () => vi.advanceTimersByTime(60000));
      expect(button.querySelector('img')).toBe(resumed);
    }
  );

  it('pauses failed sticker retries while another category is selected', async () => {
    const { host, toolbarAction } = await mountRuntime({ site: 'nodeseek', waitForFrame: false });
    await toolbarAction('emoji');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const panel = host.querySelector<HTMLElement>('[data-expression-cache]')!;
    const categories = panel.querySelectorAll<HTMLButtonElement>('.category-rail button');
    const button = panel.querySelector<HTMLButtonElement>('.expression-grid:not([hidden]) button')!;
    const failed = button.querySelector('img')!;
    await act(async () => failed.dispatchEvent(new Event('error')));
    await act(async () => categories[1]!.click());
    await act(async () => vi.advanceTimersByTime(60000));
    expect(button.querySelector('img')).toBe(failed);
    await act(async () => categories[0]!.click());
    const retry = button.querySelector('img')!;
    expect(retry).not.toBe(failed);
    await act(async () => retry.dispatchEvent(new Event('error')));
    await act(async () => vi.advanceTimersByTime(2000));
    expect(button.querySelector('img')).not.toBe(retry);
  });

  const editors: Editor[] = [];
  afterEach(async () => {
    // Finish the previous interaction's queued frame while its editor is still mounted.
    await act(async () => new Promise(requestAnimationFrame));
    editors.splice(0).forEach((editor) => editor.destroy());
    for (const { host, root } of mountedRuntimes.splice(0)) {
      if (!host.isConnected) continue;
      await act(async () => root.unmount());
      host.remove();
    }
    delete window.ReactNativeWebView;
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    document.querySelectorAll('style[data-tiptap-style]').forEach((node) => node.remove());
    document.querySelectorAll('[data-editor-runtime-test-style]').forEach((node) => node.remove());
  });

  it.each(['rich', 'source'] as const)(
    'revalidates identical %s Markdown after account and pending-poll state changes',
    async (mode) => {
      const markdown =
        '`literal`\n\n<!-- wz:nodeseek-poll:local1234 -->\n\nnsapp://stardust-receive?member_id=123&ref_id=100&diff=5&description=test&onetime=true';
      const { send, postMessage } = await mountRuntime({
        markdown,
        mode,
        site: 'nodeseek',
        nodeSeekMemberId: '123'
      });
      const snapshot = async (requestId: string) => {
        await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId } });
        return postMessage.mock.calls
          .map(([raw]) => JSON.parse(String(raw)))
          .findLast((entry) => entry.payload?.requestId === requestId).payload.snapshot.validationIssues;
      };
      expect(await snapshot('missing-sidecar')).toEqual([expect.objectContaining({ code: 'missing-poll-sidecar' })]);
      await send({
        type: 'INIT',
        payload: {
          site: 'nodeseek',
          intentKind: 'reply',
          markdown,
          mode,
          theme: TEST_THEME,
          nodeSeekMemberId: '456',
          pendingNodeSeekPolls: [
            {
              localId: 'local1234',
              fingerprint: '0123456789abcdef',
              title: '投票',
              multiple: false,
              isPublic: false,
              options: ['A', 'B']
            }
          ]
        }
      });
      expect(await snapshot('changed-account')).toEqual([
        expect.objectContaining({ code: 'stardust-receiver-mismatch' })
      ]);
      expect(await snapshot('repeated-account')).toEqual([
        expect.objectContaining({ code: 'stardust-receiver-mismatch' })
      ]);
    }
  );

  it.each([
    ['[poll', 0, 'linuxdo-poll'],
    ['İ [DeTaIlS]broken', 2, 'linuxdo-details'],
    ['İİ [PoLl]broken', 3, 'linuxdo-poll']
  ])('keeps UTF-16 error positions in %s', async (markdown, from, code) => {
    const { send, postMessage } = await mountRuntime({ markdown: String(markdown), mode: 'source' });
    await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'unicode-offset' } });
    const snapshot = postMessage.mock.calls
      .map(([raw]) => JSON.parse(String(raw)))
      .findLast((entry) => entry.payload?.requestId === 'unicode-offset');
    expect(snapshot.payload.snapshot.validationIssues).toContainEqual(expect.objectContaining({ code, from }));
  });

  it.each(['[details]broken', '`[details]code`\n\n[details]broken'])(
    'reuses a complete code-range result for repeated snapshots of %s',
    async (markdown) => {
      const { send, postMessage } = await mountRuntime({ markdown, mode: 'source' });
      const parser = vi.spyOn(Object.getPrototypeOf(markdownLanguage().language.parser), 'parse');
      for (const requestId of ['first-check', 'second-check'])
        await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId } });
      const snapshots = postMessage.mock.calls
        .map(([raw]) => JSON.parse(String(raw)))
        .filter((entry) => /^(first|second)-check$/.test(entry.payload?.requestId || ''));
      expect(snapshots).toHaveLength(2);
      expect(snapshots[1].payload.snapshot.validationIssues).toEqual(snapshots[0].payload.snapshot.validationIssues);
      expect(parser.mock.calls.filter(([input]) => input === markdown)).toHaveLength(markdown.includes('`') ? 1 : 0);
    }
  );

  it.each([
    ['[spoiler]İİ[/spoiler]TAIL', '[spoiler]İİ[/spoiler]', 'TAIL'],
    ['[details]İ[/details]\nNEXT', '[details]İ[/details]', 'NEXT'],
    ['İ\n\n[details]x[/details]', '[details]x[/details]', 'İ']
  ])('keeps Unicode private blocks and adjacent editable text intact in %s', (markdown, raw, adjacent) => {
    const editor = new Editor({
      extensions: composerEditorExtensions(),
      content: markdown,
      contentType: 'markdown',
      injectCSS: false
    });
    editors.push(editor);
    const nodes = editor.getJSON().content || [];
    expect(nodes.find((node) => node.type === 'forumPrivateBlock')?.attrs?.raw.trimEnd()).toBe(raw);
    expect(
      nodes
        .filter((node) => node.type === 'paragraph')
        .flatMap((node) => node.content || [])
        .map((node) => ('text' in node ? node.text || '' : ''))
        .join('')
    ).toContain(adjacent);
    expect(editor.getMarkdown()).toContain(raw);
    if (raw === '[details]İ[/details]') {
      const html = document.createElement('div');
      html.innerHTML = editor.getHTML();
      expect(html.querySelector('.card-body')?.textContent).toBe('İ');
    }
  });

  it('preserves mixed-case private markers, their first closing tag and adjacent Markdown', () => {
    const blocks = [
      ['details', '[DeTaIlS=Info]İ A[/DETAILS]'],
      ['scrolling', '[WrAp=scroll]İ B[/wRaP]'],
      ['formula', '[MaTh]π[/MATH]'],
      ['formula', '$$x^2$$'],
      ['private-block', '::: warning\nbody\n:::'],
      ['toc', '[ToC]'],
      ['toc', '<!-- ToC -->'],
      ['graphviz', '```GrApHvIz\ngraph G {}\n```'],
      ['private-block', '[Future-Tag]\nkeep\n[/FUTURE-TAG]']
    ];
    const markdown = [
      'İ [link](https://example.com)',
      ...blocks.map(([, raw]) => raw),
      '[/details] remains ordinary text',
      '```js\nconst example = "[spoiler]code[/spoiler]";\n```'
    ].join('\n\n');
    const editor = new Editor({ extensions: composerEditorExtensions(), content: markdown, contentType: 'markdown' });
    editors.push(editor);

    const nodes = editor.getJSON().content || [];
    expect(
      nodes.filter((node) => node.type === 'forumPrivateBlock').map((node) => [node.attrs?.kind, node.attrs?.raw])
    ).toEqual(blocks);
    expect(nodes[0]?.content).toContainEqual(
      expect.objectContaining({ text: 'link', marks: [expect.objectContaining({ type: 'link' })] })
    );
    expect(nodes.at(-2)?.content).toEqual([{ type: 'text', text: '[/details] remains ordinary text' }]);
    expect(nodes.at(-1)?.type).toBe('codeBlock');
  });

  it('round-trips GFM tables and protected site nodes as Markdown', () => {
    const markdown = [
      '正文前',
      '',
      'Emoji :grinning_face:',
      '',
      '| 名称 | 数量 |',
      '| :--- | ---: |',
      '| A\\|B | 2 |',
      '',
      '[poll type=multiple results=on_close min=1 max=2 public=true chartType=pie future="keep me"]',
      '# 标题',
      '* A',
      '* B',
      '[/poll]',
      '',
      'nsapp://stardust-receive?unknown=keep&member_id=42&ref_id=7&description=Pay&diff=5&onetime=true',
      '',
      '```mermaid',
      'graph TD',
      '  A --> B',
      '```',
      '',
      '++下划线++',
      '',
      '时间：[date=2026-08-25 time=17:00 timezone="Asia/Shanghai"]',
      '',
      '脚注[^note]',
      '',
      '[^note]: 保留脚注内容',
      '',
      '[future-block mode="keep"]',
      '未知正文',
      '[/future-block]',
      '',
      '正文后'
    ].join('\n');
    const editor = new Editor({
      extensions: composerEditorExtensions(),
      content: markdown,
      contentType: 'markdown',
      injectCSS: false
    });
    editors.push(editor);

    const output = editor.getMarkdown();
    expect(output).toMatch(/\| 名称\s+\| 数量\s+\|/);
    expect(output).toContain('Emoji :grinning_face:');
    expect(output).not.toContain(':grinning\\_face:');
    expect(output).toContain('| A\\|B');
    expect(output).toContain('future="keep me"');
    expect(output).toContain(
      'nsapp://stardust-receive?unknown=keep&member_id=42&ref_id=7&description=Pay&diff=5&onetime=true'
    );
    expect(output).toContain('```mermaid\ngraph TD\n  A --> B\n```');
    expect(output).toContain('++下划线++');
    expect(output).toContain('[date=2026-08-25 time=17:00 timezone="Asia/Shanghai"]');
    expect(output).toContain('脚注[^note]');
    expect(output).toContain('[^note]: 保留脚注内容');
    expect(output).toContain('[future-block mode="keep"]\n未知正文\n[/future-block]');
    expect(output.indexOf('正文前')).toBeLessThan(output.indexOf('[poll'));
    expect(output.indexOf('[poll')).toBeLessThan(output.indexOf('正文后'));

    const reparsed = new Editor({
      extensions: composerEditorExtensions(),
      content: output,
      contentType: 'markdown',
      injectCSS: false
    });
    editors.push(reparsed);
    expect(reparsed.getJSON()).toEqual(editor.getJSON());
  });

  it.each([
    ['inline code', '`[poll`'],
    ['fenced code', '```text\n[poll\n```'],
    ['indented code', '    [poll'],
    ['ordinary links', '[details](https://example.test/) [poll results](#a) [spoiler-free](#b)'],
    ['unit spans', '<table><tr><td rowspan="1" colspan=\'1\'>A</td><th colspan=1>B</th></tr></table>']
  ])('keeps private syntax inert inside %s', async (_name, markdown) => {
    const { postMessage, send } = await mountRuntime({ markdown, mode: 'source' });

    await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'code-validation' } });
    const snapshot = postMessage.mock.calls
      .map(([raw]) => JSON.parse(String(raw)))
      .findLast(
        (entry: { type: string; payload?: { requestId?: string } }) =>
          entry.type === 'SNAPSHOT' && entry.payload?.requestId === 'code-validation'
      );

    expect(snapshot.payload.snapshot.validationIssues).toEqual([]);
  });

  it('preserves mixed-case validation offsets after repeated closed blocks', async () => {
    const prefix = '[DeTaIlS=x]body[/DETAILS]\n'.repeat(500) + '`[POLL`\n\n';
    const { postMessage, send } = await mountRuntime({ mode: 'source' });
    await send({ type: 'COMMAND', payload: { name: 'insert-markdown', markdown: prefix + '[SpOiLeR' } });
    await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'large-validation' } });
    const snapshot = postMessage.mock.calls
      .map(([raw]) => JSON.parse(String(raw)))
      .findLast((entry) => entry.type === 'SNAPSHOT');
    expect(snapshot.payload.snapshot.validationIssues).toEqual([
      { code: 'linuxdo-spoiler', message: '[spoiler 缺少 [/spoiler]', from: prefix.length, to: prefix.length + 8 }
    ]);
  });

  it.each(['colspan="2"', 'rowspan=3'])('reports a real merged cell in a source snapshot (%s)', async (attribute) => {
    const { postMessage, send } = await mountRuntime({
      markdown: `<table><tr><td ${attribute}>正文</td></tr></table>`,
      mode: 'source'
    });
    await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'merged-validation' } });
    const snapshot = postMessage.mock.calls
      .map(([raw]) => JSON.parse(String(raw)))
      .findLast((entry) => entry.type === 'SNAPSHOT' && entry.payload?.requestId === 'merged-validation');
    expect(snapshot.payload.snapshot.validationIssues).toContainEqual(
      expect.objectContaining({ code: 'merged-table' })
    );
  });

  it('keeps a legacy Stardust card readable but blocks publishing its invalid Ref', async () => {
    const markdown =
      'nsapp://stardust-receive?member_id=54874&ref_id=1&description=Pay+with+Stardust&diff=1&onetime=false';
    const { postMessage, send } = await mountRuntime({ markdown, mode: 'source', site: 'nodeseek' });

    await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'legacy-stardust-ref' } });
    const snapshot = postMessage.mock.calls
      .map(([raw]) => JSON.parse(String(raw)))
      .findLast(
        (entry: { type: string; payload?: { requestId?: string } }) =>
          entry.type === 'SNAPSHOT' && entry.payload?.requestId === 'legacy-stardust-ref'
      );

    expect(snapshot.payload.snapshot.markdown).toContain('ref_id=1');
    expect(snapshot.payload.snapshot.validationIssues).toContainEqual(
      expect.objectContaining({ code: 'stardust-ref-invalid' })
    );
  });

  it('maps a pending source upload and rejects a mode switch without losing edits', async () => {
    const { postMessage, send, toolbarAction } = await mountRuntime({ markdown: '保留正文', mode: 'source' });

    await toolbarAction('upload-image');
    const uploadRequest = postMessage.mock.calls
      .map(([raw]) => JSON.parse(String(raw)))
      .findLast(
        (entry: { type: string; payload?: { action?: string } }) =>
          entry.type === 'REQUEST_HOST_ACTION' && entry.payload?.action === 'upload-image'
      );
    await send({ type: 'COMMAND', payload: { name: 'insert-markdown', markdown: '用户输入' } });
    await send({ type: 'SET_MODE', payload: { mode: 'rich' } });
    await activateToolbarUpload(send, uploadRequest);
    await send({
      type: 'COMMAND',
      payload: {
        name: 'host-action-result',
        requestId: uploadRequest.payload.requestId,
        result: { markdown: '![上传图片](https://example.com/image.png)' }
      }
    });
    await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'source-upload' } });
    const snapshot = postMessage.mock.calls
      .map(([raw]) => JSON.parse(String(raw)))
      .findLast(
        (entry: { type: string; payload?: { requestId?: string } }) =>
          entry.type === 'SNAPSHOT' && entry.payload?.requestId === 'source-upload'
      );

    expect(snapshot.payload.snapshot).toMatchObject({ mode: 'source' });
    expect(snapshot.payload.snapshot.markdown).toContain('用户输入');
    expect(snapshot.payload.snapshot.markdown).toContain('![上传图片](https://example.com/image.png)');
    expect(
      postMessage.mock.calls
        .map(([raw]) => JSON.parse(String(raw)))
        .find(
          (entry: { type: string; payload?: { code?: string } }) =>
            entry.type === 'ERROR' && entry.payload?.code === 'image-upload-pending'
        )
    ).toBeDefined();
  });

  it('inserts a LinuxDo template before its usage counter settles', async () => {
    const { host, postMessage, send, toolbarAction } = await mountRuntime({ markdown: '已有正文' });

    await toolbarAction('templates');
    const loadRequest = postMessage.mock.calls
      .map(([raw]) => JSON.parse(String(raw)))
      .findLast(
        (entry: { type: string; payload?: { action?: string } }) =>
          entry.type === 'REQUEST_HOST_ACTION' && entry.payload?.action === 'load-linuxdo-templates'
      );
    await send({
      type: 'COMMAND',
      payload: {
        name: 'host-action-result',
        requestId: loadRequest.payload.requestId,
        result: { templates: [{ id: 'template-1', title: '测试模板', content: '模板正文' }] }
      }
    });
    await act(async () =>
      host.querySelector<HTMLButtonElement>('[aria-label="动态模板"] .template-list button')?.click()
    );
    const usageRequest = postMessage.mock.calls
      .map(([raw]) => JSON.parse(String(raw)))
      .findLast(
        (entry: { type: string; payload?: { action?: string } }) =>
          entry.type === 'REQUEST_HOST_ACTION' && entry.payload?.action === 'use-linuxdo-template'
      );
    await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'template-before-usage' } });
    const beforeUsage = postMessage.mock.calls
      .map(([raw]) => JSON.parse(String(raw)))
      .findLast(
        (entry: { type: string; payload?: { requestId?: string } }) =>
          entry.type === 'SNAPSHOT' && entry.payload?.requestId === 'template-before-usage'
      );

    expect(beforeUsage.payload.snapshot.markdown).toContain('模板正文');
    await send({
      type: 'COMMAND',
      payload: { name: 'host-action-result', requestId: usageRequest.payload.requestId, error: '计数失败' }
    });
    await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'template-after-failure' } });
    const afterFailure = postMessage.mock.calls
      .map(([raw]) => JSON.parse(String(raw)))
      .findLast(
        (entry: { type: string; payload?: { requestId?: string } }) =>
          entry.type === 'SNAPSHOT' && entry.payload?.requestId === 'template-after-failure'
      );
    expect(afterFailure.payload.snapshot.markdown).toContain('模板正文');
    expect(
      postMessage.mock.calls
        .map(([raw]) => JSON.parse(String(raw)))
        .find(
          (entry: { type: string; payload?: { code?: string } }) =>
            entry.type === 'ERROR' && entry.payload?.code === 'template-usage-failed'
        )
    ).toBeDefined();
  });

  it('keeps a line-leading LinuxDo date in its dedicated inline node', () => {
    const raw = '[date=2026-08-26 time=12:00:00 timezone="Asia/Shanghai"]';
    const editor = new Editor({
      extensions: composerEditorExtensions(),
      content: raw,
      contentType: 'markdown',
      injectCSS: false
    });
    editors.push(editor);

    expect(editor.getJSON().content?.[0]?.content?.[0]?.type).toBe('linuxdoDate');
    const rendered = document.createElement('div');
    rendered.innerHTML = editor.getHTML();
    expect(rendered.textContent).toBe('日期 · 2026-08-26 12:00:00');
    expect(editor.getMarkdown()).toBe(raw);
  });

  it('keeps expression previews out of the Markdown document', () => {
    const editor = new Editor({
      extensions: composerEditorExtensions(),
      content: ':wink:',
      contentType: 'markdown',
      injectCSS: false
    });
    editors.push(editor);

    expect(editor.getJSON().content?.[0]?.content?.[0]).toEqual({
      type: 'forumExpression',
      attrs: { raw: ':wink:' }
    });
    expect(editor.getMarkdown()).toBe(':wink:');
  });

  it('reparses adjacent NodeSeek poll and Stardust markers as rich atoms', () => {
    const editor = new Editor({
      extensions: composerEditorExtensions(),
      injectCSS: false,
      content: {
        type: 'doc',
        content: [
          {
            type: 'pendingNodeSeekPoll',
            attrs: {
              localId: 'poll_roundtrip',
              title: 'Y',
              multiple: false,
              isPublic: false,
              options: JSON.stringify(['选项一', '选项二']),
              fingerprint: 'test',
              remoteId: ''
            }
          },
          {
            type: 'nodeSeekStardust',
            attrs: {
              receiverMemberId: '54874',
              amount: 1,
              refId: 100,
              description: 'Pay with Stardust',
              oneTime: false,
              rawMarker: '',
              modified: true
            }
          }
        ]
      }
    });
    editors.push(editor);

    const markdown = editor.getMarkdown();
    expect(markdown).toContain(' -->\n\nnsapp://stardust-receive?');
    vi.stubGlobal(
      'URL',
      vi.fn(() => {
        throw new Error('custom schemes are not parseable in this WebView');
      })
    );
    editor.commands.setContent(markdown, { contentType: 'markdown', emitUpdate: false });
    expect(editor.getJSON().content?.map((node) => node.type)).toEqual([
      'pendingNodeSeekPoll',
      'nodeSeekStardust',
      'paragraph'
    ]);
  });

  it('keeps source-inserted NodeSeek atoms after a terminal table across mode changes', async () => {
    const { host, postMessage, send, toolbarAction } = await mountRuntime({ mode: 'source', site: 'nodeseek' });
    await send({
      type: 'COMMAND',
      payload: {
        name: 'insert-markdown',
        markdown: '| 验收项 | 结果 |\n| --- | --- |\n| 表格 | 通过 |'
      }
    });

    await toolbarAction('poll');
    const pollTitle = host.querySelector<HTMLInputElement>('[aria-label="NodeSeek 投票"] input[aria-label="投票标题"]');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(pollTitle, '设备验收投票');
      pollTitle?.dispatchEvent(new Event('input', { bubbles: true }));
      host.querySelector<HTMLButtonElement>('[aria-label="NodeSeek 投票"] .primary')?.click();
    });
    await toolbarAction('stardust');
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Stardust 收款卡片"] .primary')?.click());

    await send({ type: 'SET_MODE', payload: { mode: 'rich' } });
    expect(host.querySelector('[data-composer-node="pending-nodeseek-poll"]')).not.toBeNull();
    expect(host.querySelector('[data-composer-node="nodeseek-stardust"]')).not.toBeNull();
    await send({ type: 'SET_MODE', payload: { mode: 'source' } });
    await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'source-node-atoms' } });
    const snapshot = postMessage.mock.calls
      .map(([raw]) => JSON.parse(String(raw)))
      .findLast(
        (entry: { type: string; payload?: { requestId?: string } }) =>
          entry.type === 'SNAPSHOT' && entry.payload?.requestId === 'source-node-atoms'
      );
    expect(snapshot.payload.snapshot.markdown).toMatch(/\| 表格\s+\| 通过\s+\|\n{2,}<!-- wz:nodeseek-poll:/);
    expect(snapshot.payload.snapshot.markdown).toContain('\n\nnsapp://stardust-receive?');
  });

  it('keeps a writable paragraph after a terminal table across mode changes', async () => {
    const markdown = '| 表头 1 | 表头 2 |\n| --- | ---: |\n| 内容 1 | 内容 2 |';
    const { host, postMessage, send } = await mountRuntime({ markdown, site: 'nodeseek' });
    const editor = host.querySelector<HTMLElement>('.composer-document')!;

    expect(editor.lastElementChild?.tagName).toBe('P');

    await send({ type: 'SET_MODE', payload: { mode: 'source' } });
    await send({ type: 'SET_MODE', payload: { mode: 'rich' } });
    await act(async () => new Promise(requestAnimationFrame));
    expect(editor.lastElementChild?.tagName).toBe('P');

    await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'terminal-table' } });
    const snapshot = postMessage.mock.calls
      .map(([raw]) => JSON.parse(String(raw)))
      .findLast(
        (entry: { type: string; payload?: { requestId?: string } }) =>
          entry.type === 'SNAPSHOT' && entry.payload?.requestId === 'terminal-table'
      );
    expect(snapshot.payload.snapshot.markdown).toContain('| 表头 1 | 表头 2 |');
    expect(snapshot.payload.snapshot.markdown).toContain('| 内容 1 | 内容 2 |');
  });

  it('keeps rich document synchronization out of the user undo history', async () => {
    const markdown = '| 表头 |\n| --- |\n| 内容 |';
    const { postMessage, send } = await mountRuntime({ markdown, site: 'nodeseek' });
    const latestState = () =>
      postMessage.mock.calls
        .map(([raw]) => JSON.parse(String(raw)))
        .findLast((entry: { type: string }) => entry.type === 'STATE_CHANGED');
    const snapshot = (requestId: string) =>
      postMessage.mock.calls
        .map(([raw]) => JSON.parse(String(raw)))
        .findLast(
          (entry: { type: string; payload?: { requestId?: string } }) =>
            entry.type === 'SNAPSHOT' && entry.payload?.requestId === requestId
        ).payload.snapshot.markdown as string;

    expect(latestState().payload.canUndo).toBe(false);
    await send({ type: 'SET_MODE', payload: { mode: 'source' } });
    await send({ type: 'SET_MODE', payload: { mode: 'rich' } });
    await act(async () => new Promise(requestAnimationFrame));
    expect(latestState().payload.canUndo).toBe(false);

    await send({ type: 'COMMAND', payload: { name: 'undo' } });
    await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'rich-sync-undo' } });
    expect(snapshot('rich-sync-undo')).toMatch(/\|\s*内容\s*\|/);

    await send({ type: 'COMMAND', payload: { name: 'insert-markdown', markdown: '用户输入' } });
    await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'rich-user-input' } });
    expect(snapshot('rich-user-input')).toContain('用户输入');
    await send({ type: 'COMMAND', payload: { name: 'undo' } });
    await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'rich-user-undo' } });
    expect(snapshot('rich-user-undo')).not.toContain('用户输入');
    expect(snapshot('rich-user-undo')).toMatch(/\|\s*内容\s*\|/);
  });

  it('keeps the first remaining row as the mandatory GFM header', () => {
    const editor = new Editor({
      extensions: composerEditorExtensions(),
      content: '| Header A | Header B |\n| --- | --- |\n| Body A | Body B |',
      contentType: 'markdown',
      injectCSS: false
    });
    editors.push(editor);

    editor.commands.setTextSelection(3);
    editor.commands.deleteRow();

    expect(editor.getMarkdown().split('\n').find(Boolean)).toContain('Body A');
  });

  it('normalizes tables after multi-step changes and an appended prefix while preserving undo and redo', () => {
    const editor = new Editor({
      extensions: composerEditorExtensions(),
      content: '# 原标题\n\n原正文',
      contentType: 'markdown',
      injectCSS: false
    });
    editors.push(editor);
    const before = editor.getJSON();
    editor.registerPlugin(
      new Plugin({
        appendTransaction(transactions, _oldState, state) {
          if (!transactions.some((transaction) => transaction.getMeta('add-table-prefix'))) return null;
          return state.tr.insert(0, state.schema.nodes.paragraph.create(null, state.schema.text('追加事务前缀')));
        }
      }),
      (plugin, plugins) => [plugin, ...plugins]
    );
    const table = (label: string) =>
      editor.schema.nodeFromJSON({
        type: 'table',
        content: [
          {
            type: 'tableRow',
            content: [{ type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: label }] }] }]
          },
          {
            type: 'tableRow',
            content: [
              { type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: '数据' }] }] }
            ]
          }
        ]
      });
    const transaction = editor.state.tr.insert(0, table('表一'));
    transaction.insert(transaction.doc.content.size, table('表二'));
    transaction.insert(0, editor.schema.nodes.paragraph.create(null, editor.schema.text('同事务前缀')));
    editor.view.dispatch(transaction.setMeta('add-table-prefix', true));
    const after = editor.getJSON();
    const tables: ProseMirrorNode[] = [];
    editor.state.doc.forEach((node) => {
      if (node.type.name === 'table') tables.push(node);
    });
    expect(tables).toHaveLength(2);
    const cellTypes = (row: ProseMirrorNode) => {
      const types: string[] = [];
      row.forEach((cell) => types.push(cell.type.name));
      return types;
    };
    for (const node of tables) {
      expect(cellTypes(node.child(0))).toEqual(['tableHeader']);
      expect(cellTypes(node.child(1))).toEqual(['tableCell']);
    }
    expect(editor.getMarkdown()).toContain('# 原标题');
    expect(editor.getMarkdown()).toContain('表一');
    expect(editor.getMarkdown()).toContain('表二');
    expect(editor.commands.undo()).toBe(true);
    expect(editor.getJSON()).toEqual(before);
    expect(editor.commands.redo()).toBe(true);
    expect(editor.getJSON()).toEqual(after);
  });

  it('normalizes pasted and replacement HTML table headers without losing headings or body text', async () => {
    const { host } = await mountRuntime({ markdown: '# 原标题\n\n正文' });
    const editor = (host.querySelector('.composer-document') as HTMLElement & { editor: Editor }).editor;
    const table = '<table><tbody><tr><td>首行</td></tr><tr><td>次行</td></tr></tbody></table>';
    const tableHeaderTypes = () => {
      const types: string[] = [];
      editor.state.doc.forEach((node) => {
        if (node.type.name === 'table') node.child(0).forEach((cell) => types.push(cell.type.name));
      });
      return types;
    };
    await act(async () => {
      editor.commands.setTextSelection(editor.state.doc.content.size - 1);
      editor.view.pasteHTML(
        table,
        Object.assign(new Event('paste', { bubbles: true, cancelable: true }), { clipboardData: null })
      );
    });
    expect(tableHeaderTypes()).toEqual(['tableHeader']);
    expect(editor.getMarkdown()).toContain('# 原标题');
    expect(editor.getMarkdown()).toContain('正文');
    expect(editor.getMarkdown()).toMatch(/^\|[ \t]*首行[ \t]*\|$/m);
    await act(async () =>
      editor.commands.setContent(`<h2>替换标题</h2><p>替换正文</p>${table}`, { contentType: 'html' })
    );
    expect(tableHeaderTypes()).toEqual(['tableHeader']);
    expect(editor.getMarkdown()).toContain('## 替换标题');
    expect(editor.getMarkdown()).toContain('替换正文');
    expect(editor.getMarkdown()).toMatch(/^\|[ \t]*首行[ \t]*\|$/m);
  });

  it('applies alignment to the complete GFM column', () => {
    const editor = new Editor({
      extensions: composerEditorExtensions(),
      content: '| H1 | H2 | H3 |\n| --- | --- | --- |\n| A1 | A2 | A3 |\n| B1 | B2 | B3 |',
      contentType: 'markdown',
      injectCSS: false
    });
    editors.push(editor);
    let thirdColumnPosition = 0;
    editor.state.doc.descendants((node, position) => {
      if (node.isText && node.text === 'B3') thirdColumnPosition = position;
    });
    editor.commands.setTextSelection(thirdColumnPosition);

    setGfmColumnAlignment(editor, 'center');

    const alignments: unknown[] = [];
    editor.state.doc.firstChild?.forEach((row) => alignments.push(row.child(2).attrs.align));
    expect(alignments).toEqual(['center', 'center', 'center']);
    expect(editor.getMarkdown()).toContain('| --- | --- | :---: |');
  });

  it('rejects merged HTML tables before paste changes the document', () => {
    const alert = vi.spyOn(window, 'alert').mockImplementation(() => undefined);
    expect(sanitizePastedHtml('<table><tr><td colspan="2">x</td></tr></table>')).toBe('');
    expect(alert).toHaveBeenCalledTimes(1);
    expect(sanitizePastedHtml('<p onclick="evil()">safe<script>evil()</script></p>')).toBe('<p>safe</p>');
  });

  it('authorizes Tiptap styles and keeps the caret separator inline', async () => {
    const { host } = await mountRuntime({ runtimeStyle: true, site: 'nodeseek' });
    const separator = document.createElement('img');
    separator.className = 'ProseMirror-separator';
    host.querySelector('.composer-document')?.append(separator);

    expect(document.querySelector<HTMLStyleElement>('style[data-tiptap-style]')?.nonce).toBe('wz-composer-runtime');
    expect(getComputedStyle(separator).display).toBe('inline');
    expect(getComputedStyle(separator).marginTop).toBe('0px');
    expect(getComputedStyle(separator).marginBottom).toBe('0px');
  });

  it('runs NodeSeek business tools from native toolbar commands', async () => {
    const { host, postMessage, send, toolbarAction, toolbarState } = await mountRuntime({
      runtimeStyle: true,
      site: 'nodeseek',
      theme: { ...TEST_THEME, fontScale: 1.3 }
    });

    await toolbarAction('poll');
    const pollBuilder = host.querySelector<HTMLElement>('[role="dialog"][aria-label="NodeSeek 投票"]');
    expect(pollBuilder?.querySelectorAll('input[aria-label^="投票选项 "]')).toHaveLength(2);
    expect(pollBuilder?.querySelector<HTMLInputElement>('input[aria-label="投票选项 1"]')?.value).toBe('选项一');
    expect(pollBuilder?.querySelector<HTMLInputElement>('input[aria-label="投票选项 2"]')?.value).toBe('选项二');
    await act(async () => pollBuilder?.querySelector<HTMLButtonElement>('button[aria-label="添加投票选项"]')?.click());
    expect(pollBuilder?.querySelectorAll('input[aria-label^="投票选项 "]')).toHaveLength(3);
    await act(async () =>
      pollBuilder?.querySelector<HTMLButtonElement>('button[aria-label="删除投票选项 3"]')?.click()
    );
    expect(pollBuilder?.querySelectorAll('input[aria-label^="投票选项 "]')).toHaveLength(2);
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="NodeSeek 投票"] .primary')?.click());
    expect(host.querySelector('[aria-label="NodeSeek 投票"] .error')?.textContent).toBe('请输入投票标题');
    await act(async () => {
      host
        .querySelector<HTMLInputElement>('[aria-label="NodeSeek 投票"] input[aria-label="投票标题"]')
        ?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(host.querySelector('[aria-label="NodeSeek 投票"] .error')).toBeNull();
    await act(async () =>
      host.querySelector<HTMLButtonElement>('[aria-label="NodeSeek 投票"] button[aria-label="关闭"]')?.click()
    );

    const editable = host.querySelector<HTMLElement>('.ProseMirror')!;
    await toolbarAction('heading-2');
    expect(host.querySelector('h2')).not.toBeNull();
    expect(document.activeElement).toBe(editable);
    expect(toolbarState().heading).toBe(2);

    await toolbarAction('link');
    const linkPopover = document.querySelector<HTMLElement>('[aria-label="链接设置"]');
    expect(linkPopover).not.toBeNull();
    const linkInput = linkPopover?.querySelector<HTMLInputElement>('input[type="url"]');
    linkInput?.focus();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(linkInput, 'not-a-url');
      linkInput?.dispatchEvent(new Event('input', { bubbles: true }));
      linkPopover?.querySelector<HTMLButtonElement>('button[aria-label="应用链接"]')?.click();
    });
    expect(linkPopover?.querySelector('.error')?.textContent).toBe('请输入完整的 http/https 链接');
    expect(linkInput?.getAttribute('aria-invalid')).toBe('true');
    expect(linkPopover?.querySelector('[role="alert"]')?.id).toBe(linkInput?.getAttribute('aria-describedby'));
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(linkInput, 'https://example.com');
      linkInput?.dispatchEvent(new Event('input', { bubbles: true }));
      linkPopover?.querySelector<HTMLButtonElement>('button[aria-label="应用链接"]')?.click();
      await new Promise(requestAnimationFrame);
    });
    expect(host.querySelector('a[href="https://example.com"]')?.textContent).toBe('链接文字');
    expect(document.querySelector('[aria-label="链接设置"]')).toBeNull();
    expect(document.activeElement).toBe(editable);

    await toolbarAction('ordered-list');
    expect(host.querySelector('ol')).not.toBeNull();
    expect(document.activeElement).toBe(editable);
    await send({ type: 'COMMAND', payload: { name: 'undo' } });
    expect(host.querySelector('ol')).toBeNull();
    await send({ type: 'COMMAND', payload: { name: 'redo' } });
    expect(host.querySelector('ol')).not.toBeNull();
    expect(host.querySelector('a[href="https://example.com"]')).not.toBeNull();

    editable.focus();
    expect(document.activeElement).toBe(editable);
    await send({ type: 'COMMAND', payload: { name: 'blur' } });
    expect(document.activeElement).not.toBe(editable);

    await toolbarAction('emoji');
    const stickerPanel = host.querySelector<HTMLElement>('[role="dialog"][aria-label="NodeSeek 贴纸"]');
    const stickerImage = stickerPanel?.querySelector<HTMLImageElement>('button[aria-label="ac01"] img');
    const acGrid = stickerImage?.closest<HTMLElement>('.expression-grid');
    const onionGrid = stickerPanel
      ?.querySelector<HTMLButtonElement>('button[aria-label="yct001"]')
      ?.closest<HTMLElement>('.expression-grid');
    expect(stickerPanel).not.toBeNull();
    expect(getComputedStyle(acGrid!).display).toBe('grid');
    expect(getComputedStyle(onionGrid!).display).toBe('none');
    await act(async () =>
      [...(stickerPanel?.querySelectorAll<HTMLButtonElement>('.category-rail button') ?? [])]
        .find((button) => button.textContent === '洋葱头')
        ?.click()
    );
    expect(getComputedStyle(acGrid!).display).toBe('none');
    expect(getComputedStyle(onionGrid!).display).toBe('grid');
    await act(async () =>
      [...(stickerPanel?.querySelectorAll<HTMLButtonElement>('.category-rail button') ?? [])]
        .find((button) => button.textContent === 'AC娘')
        ?.click()
    );
    const expressionFocus = document.activeElement;
    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[aria-label="ac01"]')?.click();
      await new Promise(requestAnimationFrame);
    });
    const insertedSticker = host.querySelector<HTMLElement>('[data-composer-node="forum-expression"]');
    expect(insertedSticker?.querySelector('img')?.getAttribute('src')).toBe(
      'https://www.nodeseek.com/static/image/sticker/ac/01.png'
    );
    expect(document.activeElement).toBe(expressionFocus);
    expect(stickerPanel?.closest<HTMLElement>('[data-expression-cache]')?.hidden).toBe(false);
    const originalURL = URL;
    vi.stubGlobal(
      'URL',
      vi.fn(() => {
        throw new Error('custom schemes are not parseable in this WebView');
      })
    );
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5);
    await toolbarAction('stardust');
    random.mockRestore();
    const stardustBuilder = host.querySelector<HTMLElement>('[aria-label="Stardust 收款卡片"]');
    const refInput = [...(stardustBuilder?.querySelectorAll('label') ?? [])]
      .find((label) => label.textContent?.includes('Ref ID'))
      ?.querySelector<HTMLInputElement>('input');
    expect(refInput?.value).toBe('50000100');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(refInput, '123456');
      refInput?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Stardust 收款卡片"] .primary')?.click());
    vi.stubGlobal('URL', originalURL);
    const stardustCard = host.querySelector<HTMLElement>('[data-composer-node="nodeseek-stardust"]');
    expect(stardustCard?.textContent).toContain('1 Stardust 收款卡片');
    expect(stardustCard?.textContent).toContain('收款人 #54874 · Ref 123456');
    const elementFromPoint = document.elementFromPoint;
    Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => stardustCard });
    await act(async () => {
      stardustCard?.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: 1, clientY: 1 })
      );
      stardustCard?.dispatchEvent(
        new MouseEvent('mouseup', { bubbles: true, cancelable: true, clientX: 1, clientY: 1 })
      );
      await new Promise(requestAnimationFrame);
    });
    Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: elementFromPoint });
    const editRandom = vi.spyOn(Math, 'random').mockReturnValue(0.75);
    await toolbarAction('stardust');
    editRandom.mockRestore();
    const editedRefInput = [
      ...(host.querySelector('[aria-label="Stardust 收款卡片"]')?.querySelectorAll('label') ?? [])
    ]
      .find((label) => label.textContent?.includes('Ref ID'))
      ?.querySelector<HTMLInputElement>('input');
    expect(editedRefInput?.value).toBe('123456');
    await act(async () =>
      host.querySelector<HTMLButtonElement>('[aria-label="Stardust 收款卡片"] button[aria-label="关闭"]')?.click()
    );
    await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'node-capabilities' } });
    const snapshot = postMessage.mock.calls
      .map(([raw]) => JSON.parse(String(raw)))
      .findLast(
        (entry: { type: string; payload?: { requestId?: string } }) =>
          entry.type === 'SNAPSHOT' && entry.payload?.requestId === 'node-capabilities'
      );
    expect(snapshot.payload.snapshot.markdown).toContain(':ac01:');
    expect(snapshot.payload.snapshot.markdown).toContain(
      'nsapp://stardust-receive?member_id=54874&ref_id=123456&description=Pay+with+Stardust&diff=1&onetime=false'
    );

    await send({ type: 'SET_MODE', payload: { mode: 'source' } });
    const sourceEditor = host.querySelector<HTMLElement>('.source-pane .cm-editor')!;
    const sourceContent = sourceEditor.querySelector<HTMLElement>('.cm-content')!;
    expect(document.activeElement).toBe(sourceContent);
    const codeMirrorStyle = [...document.querySelectorAll<HTMLStyleElement>('style')].find((style) =>
      style.textContent.includes('.cm-content')
    );
    expect(codeMirrorStyle?.nonce).toBe('wz-composer-runtime');

    await toolbarAction('emoji');
    const sourceExpressionFocus = document.activeElement;
    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[aria-label="ac02"]')?.click();
      await new Promise(requestAnimationFrame);
    });
    expect(document.activeElement).toBe(sourceExpressionFocus);
    expect(sourceContent.textContent).toContain(':ac02:');

    await toolbarAction('ordered-list');
    await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'source-list' } });
    const sourceListSnapshot = postMessage.mock.calls
      .map(([raw]) => JSON.parse(String(raw)))
      .findLast(
        (entry: { type: string; payload?: { requestId?: string } }) =>
          entry.type === 'SNAPSHOT' && entry.payload?.requestId === 'source-list'
      );
    expect(sourceListSnapshot.payload.snapshot.markdown).toMatch(/:ac02:\n\n1\. 列表项\n\n/);
    expect(document.activeElement).toBe(sourceContent);

    await toolbarAction('table');
    await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'source-gfm-table' } });
    const sourceTableSnapshot = postMessage.mock.calls
      .map(([raw]) => JSON.parse(String(raw)))
      .findLast(
        (entry: { type: string; payload?: { requestId?: string } }) =>
          entry.type === 'SNAPSHOT' && entry.payload?.requestId === 'source-gfm-table'
      );
    expect(sourceTableSnapshot.payload.snapshot.markdown).toMatch(/\n\n\| 表头 1 \| 表头 2 \|/);
    await send({ type: 'SET_MODE', payload: { mode: 'rich' } });
    expect(host.querySelector('table')).not.toBeNull();

    await toolbarAction('emoji');
    expect(host.querySelector('[role="dialog"][aria-label="NodeSeek 贴纸"]')).toBe(stickerPanel);
    expect(stickerPanel?.querySelector<HTMLImageElement>('button[aria-label="ac01"] img')).toBe(stickerImage);
    await act(async () => stickerPanel?.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')?.click());
  });

  it('simulates table commands only for a selection inside a table', async () => {
    const originalCan = Editor.prototype.can;
    const simulateAddColumn = vi.fn();
    vi.spyOn(Editor.prototype, 'can').mockImplementation(function (this: Editor) {
      const commands = originalCan.call(this);
      return {
        ...commands,
        addColumnAfter: () => {
          simulateAddColumn();
          return commands.addColumnAfter();
        }
      };
    });
    const { host, toolbarAction } = await mountRuntime({ markdown: '普通段落' });
    await toolbarAction('bold');
    expect(simulateAddColumn).not.toHaveBeenCalled();

    await toolbarAction('table');
    expect(host.querySelector('table')).not.toBeNull();
    expect(simulateAddColumn).toHaveBeenCalled();
  });

  it('reuses the emoji lookup for rich previews and honors a new catalog', async () => {
    const first = { name: 'smile', url: 'https://linux.do/first.png' };
    const duplicate = { name: first.name, url: 'https://linux.do/second.png' };
    const { host, send } = await mountRuntime({ markdown: ':smile:', discourseEmoji: [first, duplicate] });
    const editor = host.querySelector<HTMLElement & { editor: Editor }>('.composer-document')!.editor;
    const storage: unknown = Reflect.get(editor.storage, 'forumExpression');
    if (!storage || typeof storage !== 'object' || !('config' in storage)) {
      throw new Error('Expected the mounted expression extension');
    }
    const { config } = storage;
    if (
      !config ||
      typeof config !== 'object' ||
      !('discourseEmoji' in config) ||
      !Array.isArray(config.discourseEmoji)
    ) {
      throw new Error('Expected a catalog on the mounted expression extension');
    }
    const scanCatalog = vi.spyOn(config.discourseEmoji, 'find');
    await act(async () => {
      editor.commands.insertContent({ type: 'forumExpression', attrs: { raw: ':smile:' } });
    });
    const currentImages = () => [...host.querySelectorAll<HTMLImageElement>('.expression-emoji img')];
    expect(currentImages().map((image) => image.src)).toEqual([first.url, first.url]);
    expect(scanCatalog).not.toHaveBeenCalled();

    await send({ type: 'COMMAND', payload: { name: 'set-discourse-emoji', discourseEmoji: [duplicate] } });
    expect(currentImages().map((image) => image.src)).toEqual([duplicate.url, duplicate.url]);
  });

  it('takes a linux.do snapshot without walking the document for NodeSeek polls', async () => {
    const markdown = '普通段落';
    const { host, postMessage, send } = await mountRuntime({ markdown });
    const editor = host.querySelector<HTMLElement & { editor: Editor }>('.composer-document')!.editor;
    const walkDocument = vi.spyOn(editor.state.doc, 'descendants');

    await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'linuxdo-no-poll-traversal' } });

    const message = postMessage.mock.calls
      .map(([raw]) => JSON.parse(String(raw)))
      .findLast((event) => event.type === 'SNAPSHOT' && event.payload.requestId === 'linuxdo-no-poll-traversal');
    expect(message?.payload.snapshot).toMatchObject({ markdown, pendingNodeSeekPolls: [] });
    expect(walkDocument).not.toHaveBeenCalled();
  });

  it('keeps table commands contextual and the document strict GFM', async () => {
    const { host, postMessage, send, toolbarAction, toolbarState } = await mountRuntime({
      nodeSeekMemberId: null,
      runtimeStyle: true,
      site: 'nodeseek'
    });

    await toolbarAction('table');
    expect(host.querySelector('button[aria-label="表头"]')).toBeNull();
    expect(toolbarState().table).toBe(true);
    const editable = host.querySelector<HTMLElement>('.ProseMirror')!;
    expect(document.activeElement).toBe(editable);
    const tableActions = document.querySelector('[role="toolbar"][aria-label="表格操作"]');
    expect(tableActions).not.toBeNull();
    expect(host.querySelector('[role="dialog"][aria-label="表格操作"]')).toBeNull();
    expect(tableActions?.querySelector('button[aria-label="行操作"]')).not.toBeNull();
    expect(tableActions?.querySelector('button[aria-label="列操作"]')).not.toBeNull();
    expect(tableActions?.querySelector('button[aria-label="列对齐"]')).not.toBeNull();
    expect(tableActions?.querySelector('button[aria-label="删除整个表格"]')).not.toBeNull();
    expect(document.querySelector('button[aria-label="合并单元格"]')).toBeNull();
    expect(document.querySelector('button[aria-label="拆分单元格"]')).toBeNull();
    const selectTableMenuItem = async (triggerLabel: string, itemLabel: string) => {
      await act(async () => {
        document
          .querySelector<HTMLButtonElement>(
            `[role="toolbar"][aria-label="表格操作"] button[aria-label="${triggerLabel}"]`
          )
          ?.click();
        await new Promise(requestAnimationFrame);
      });
      const item = document.querySelector<HTMLButtonElement>(
        `[role="menu"][aria-label="${triggerLabel}"] button[aria-label="${itemLabel}"]`
      );
      expect(item?.disabled).toBe(false);
      await act(async () => {
        item?.click();
        await new Promise(requestAnimationFrame);
      });
    };

    const tableCount = host.querySelectorAll('table').length;
    await toolbarAction('table');
    expect(host.querySelectorAll('table')).toHaveLength(tableCount);

    const rowCount = host.querySelectorAll('table tr').length;
    await selectTableMenuItem('行操作', '在下方插入');
    expect(host.querySelectorAll('table tr')).toHaveLength(rowCount + 1);
    expect(document.querySelector('[role="toolbar"][aria-label="表格操作"]')).toBe(tableActions);
    expect(document.activeElement).toBe(editable);
    await selectTableMenuItem('行操作', '删除当前行');
    expect(host.querySelectorAll('table tr')).toHaveLength(rowCount);
    await selectTableMenuItem('行操作', '在上方插入');
    expect(host.querySelectorAll('table tr')).toHaveLength(rowCount + 1);
    await selectTableMenuItem('行操作', '删除当前行');
    expect(host.querySelectorAll('table tr')).toHaveLength(rowCount);

    const columnCount = host.querySelectorAll('table tr:first-child > *').length;
    await selectTableMenuItem('列操作', '在右侧插入');
    expect(host.querySelectorAll('table tr:first-child > *')).toHaveLength(columnCount + 1);
    await selectTableMenuItem('列操作', '删除当前列');
    expect(host.querySelectorAll('table tr:first-child > *')).toHaveLength(columnCount);
    await selectTableMenuItem('列操作', '在左侧插入');
    expect(host.querySelectorAll('table tr:first-child > *')).toHaveLength(columnCount + 1);
    await selectTableMenuItem('列操作', '删除当前列');
    expect(host.querySelectorAll('table tr:first-child > *')).toHaveLength(columnCount);

    await act(async () => {
      document
        .querySelector<HTMLButtonElement>('[role="toolbar"][aria-label="表格操作"] button[aria-label="列对齐"]')
        ?.click();
      await new Promise(requestAnimationFrame);
    });
    const alignmentMenu = document.querySelector('[role="menu"][aria-label="列对齐"]');
    expect(alignmentMenu?.querySelector('button[aria-label="左对齐"]')?.getAttribute('aria-checked')).toBe('true');
    await act(async () => {
      alignmentMenu?.querySelector<HTMLButtonElement>('button[aria-label="居中"]')?.click();
      await new Promise(requestAnimationFrame);
      window.dispatchEvent(
        new MessageEvent('message', {
          data: JSON.stringify({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'gfm-table' } })
        })
      );
    });
    const snapshot = postMessage.mock.calls
      .map(([raw]) => JSON.parse(String(raw)))
      .findLast(
        (entry: { type: string; payload?: { requestId?: string } }) =>
          entry.type === 'SNAPSHOT' && entry.payload?.requestId === 'gfm-table'
      );
    expect(snapshot.payload.snapshot.markdown).toContain(':---:');

    await send({ type: 'SET_MODE', payload: { mode: 'source' } });
    expect(document.querySelector('[role="toolbar"][aria-label="表格操作"]')).toBeNull();
    await send({ type: 'SET_MODE', payload: { mode: 'rich' } });
    expect(document.querySelector('[role="toolbar"][aria-label="表格操作"]')).not.toBeNull();

    await send({
      type: 'INIT',
      payload: {
        site: 'nodeseek',
        intentKind: 'reply',
        markdown: '',
        pendingNodeSeekPolls: [],
        mode: 'rich',
        discourseEmoji: [],
        theme: {
          dark: false,
          ink: '#111111',
          muted: '#666666',
          surface: '#ffffff',
          surface2: '#f5f5f5',
          line: '#dddddd',
          primary: '#1267d6',
          primarySoft: '#e8f2ff',
          danger: '#b3261e',
          fontScale: 1,
          uiFontScale: 1
        }
      }
    });
    expect(document.querySelector('[role="toolbar"][aria-label="表格操作"]')).toBeNull();
    expect(toolbarState().table).toBe(false);
    expect(host.querySelector('table')).toBeNull();
  });

  it('runs LinuxDo business tools from native toolbar commands', async () => {
    const { host, postMessage, send, toolbarAction } = await mountRuntime({
      markdown: 'draft :grinning_face:',
      runtimeStyle: true,
      theme: { ...TEST_THEME, fontScale: 1.3 }
    });
    const existingExpression = host.querySelector<HTMLElement>('[data-composer-node="forum-expression"]');
    expect(existingExpression?.querySelector('img')).toBeNull();

    await send({
      type: 'COMMAND',
      payload: {
        name: 'set-discourse-emoji',
        discourseEmoji: [{ name: 'grinning_face', url: 'https://linux.do/images/emoji/grinning-face.png' }]
      }
    });
    expect(host.querySelector('[data-composer-node="forum-expression"]')).toBe(existingExpression);
    expect(existingExpression?.querySelector('img')?.getAttribute('src')).toBe(
      'https://linux.do/images/emoji/grinning-face.png'
    );

    await toolbarAction('emoji');
    const emojiPanel = host.querySelector<HTMLElement>('[role="dialog"][aria-label="LinuxDo Emoji"]');
    const emojiImage = emojiPanel?.querySelector<HTMLImageElement>('button[aria-label="grinning face"] img');
    expect(emojiPanel).not.toBeNull();
    expect(emojiPanel?.querySelector<HTMLInputElement>('input[aria-label="搜索 Emoji"]')?.placeholder).toBe('搜索表情');
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="grinning face"]')?.click());
    expect(host.querySelector<HTMLElement>('[data-composer-node="forum-expression"] img')?.getAttribute('src')).toBe(
      'https://linux.do/images/emoji/grinning-face.png'
    );
    expect(host.querySelector('.composer-document')?.textContent).toContain('draft');
    expect(emojiPanel?.closest<HTMLElement>('[data-expression-cache]')?.hidden).toBe(false);
    await toolbarAction('poll');
    const linuxPollBuilder = host.querySelector<HTMLElement>('[role="dialog"][aria-label="LinuxDo 投票"]');
    expect(linuxPollBuilder?.querySelectorAll('input[aria-label^="投票选项 "]')).toHaveLength(2);
    await act(async () =>
      linuxPollBuilder?.querySelector<HTMLButtonElement>('button[aria-label="添加投票选项"]')?.click()
    );
    expect(linuxPollBuilder?.querySelectorAll('input[aria-label^="投票选项 "]')).toHaveLength(3);
    await act(async () =>
      linuxPollBuilder?.querySelector<HTMLButtonElement>('button[aria-label="删除投票选项 3"]')?.click()
    );
    expect(linuxPollBuilder?.querySelectorAll('input[aria-label^="投票选项 "]')).toHaveLength(2);
    await act(async () => linuxPollBuilder?.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')?.click());

    await toolbarAction('table');
    expect(document.querySelector('[role="toolbar"][aria-label="表格操作"]')).not.toBeNull();
    await act(async () => {
      document
        .querySelector<HTMLButtonElement>('[role="toolbar"][aria-label="表格操作"] button[aria-label="删除整个表格"]')
        ?.click();
      await new Promise(requestAnimationFrame);
    });
    expect(host.querySelector('table')).toBeNull();

    await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'linuxdo-capabilities' } });
    const snapshot = postMessage.mock.calls
      .map(([raw]) => JSON.parse(String(raw)))
      .findLast(
        (entry: { type: string; payload?: { requestId?: string } }) =>
          entry.type === 'SNAPSHOT' && entry.payload?.requestId === 'linuxdo-capabilities'
      );
    expect(snapshot.payload.snapshot.markdown).toContain(':grinning_face:');

    await toolbarAction('private');
    await act(async () =>
      host.querySelector<HTMLButtonElement>('[aria-label="LinuxDo 正文工具"] button[aria-label="硬换行"]')?.click()
    );
    expect(host.querySelector('.ProseMirror br')).not.toBeNull();
    expect(host.querySelector('.ProseMirror')?.textContent).not.toContain('\\');

    await toolbarAction('emoji');
    expect(host.querySelector('[role="dialog"][aria-label="LinuxDo Emoji"]')).toBe(emojiPanel);
    expect(emojiPanel?.querySelector<HTMLImageElement>('button[aria-label="grinning face"] img')).toBe(emojiImage);
    await act(async () => emojiPanel?.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')?.click());
  });

  it('keeps adjacent private blocks and returns insertion to trailing text', async () => {
    const { host, postMessage, send, toolbarAction } = await mountRuntime();

    await toolbarAction('private');
    await act(async () =>
      [...host.querySelectorAll<HTMLButtonElement>('[aria-label="LinuxDo 正文工具"] button')]
        .find((button) => button.textContent === 'Details')
        ?.click()
    );
    await toolbarAction('private');
    await act(async () =>
      [...host.querySelectorAll<HTMLButtonElement>('[aria-label="LinuxDo 正文工具"] button')]
        .find((button) => button.textContent === 'Spoiler')
        ?.click()
    );
    await send({ type: 'COMMAND', payload: { name: 'insert-markdown', markdown: '尾部文字' } });
    await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'private-blocks' } });

    const snapshot = postMessage.mock.calls
      .map(([raw]) => JSON.parse(String(raw)))
      .findLast(
        (entry: { type: string; payload?: { requestId?: string } }) =>
          entry.type === 'SNAPSHOT' && entry.payload?.requestId === 'private-blocks'
      );
    expect(snapshot.payload.snapshot.markdown).toContain('[details="详情"]');
    expect(snapshot.payload.snapshot.markdown).toContain('[spoiler]');
    expect(snapshot.payload.snapshot.markdown).toContain('尾部文字');
    expect(host.querySelectorAll('[data-composer-node="forum-private-block"]')).toHaveLength(2);
  });

  it('excludes rich-to-source synchronization from CodeMirror undo', async () => {
    const { postMessage, send } = await mountRuntime({ markdown: '保留正文' });

    await send({ type: 'SET_MODE', payload: { mode: 'source' } });
    await send({ type: 'COMMAND', payload: { name: 'undo' } });
    await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'source-undo' } });
    const snapshot = postMessage.mock.calls
      .map(([raw]) => JSON.parse(String(raw)))
      .findLast(
        (entry: { type: string; payload?: { requestId?: string } }) =>
          entry.type === 'SNAPSHOT' && entry.payload?.requestId === 'source-undo'
      );
    expect(snapshot.payload.snapshot.markdown).toBe('保留正文');

    await send({ type: 'COMMAND', payload: { name: 'insert-markdown', markdown: '新增' } });
    await send({ type: 'COMMAND', payload: { name: 'undo' } });
    await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'source-user-undo' } });
    const userUndoSnapshot = postMessage.mock.calls
      .map(([raw]) => JSON.parse(String(raw)))
      .findLast(
        (entry: { type: string; payload?: { requestId?: string } }) =>
          entry.type === 'SNAPSHOT' && entry.payload?.requestId === 'source-user-undo'
      );
    expect(userUndoSnapshot.payload.snapshot.markdown).toBe('保留正文');
  });

  it('loads the searchable LinuxDo group chooser and derives a truthful poll card', async () => {
    const { host, postMessage, send, toolbarAction } = await mountRuntime();

    await toolbarAction('poll');
    const request = postMessage.mock.calls
      .map(([raw]) => JSON.parse(String(raw)))
      .findLast(
        (entry: { type: string; payload?: { action?: string } }) =>
          entry.type === 'REQUEST_HOST_ACTION' && entry.payload?.action === 'load-linuxdo-poll-capabilities'
      );
    expect(request).toBeDefined();
    await send({
      type: 'COMMAND',
      payload: {
        name: 'host-action-result',
        requestId: request.payload.requestId,
        result: {
          groups: [
            { id: 10, name: 'staff', displayName: '管理人员' },
            { id: 11, name: 'trust_level_1', displayName: '信任级别 1' },
            { id: 12, name: 'designers', displayName: '设计团队' }
          ],
          canUseStaffResults: false,
          maxOptions: 2,
          defaultPublic: true,
          canCreate: true,
          minTrust: 1
        }
      }
    });

    const builder = host.querySelector<HTMLElement>('[role="dialog"][aria-label="LinuxDo 投票"]')!;
    expect(builder.querySelector('select')).toBeNull();
    expect(builder.querySelector<HTMLButtonElement>('button[aria-label="添加投票选项"]')?.disabled).toBe(true);
    await act(async () => builder.querySelector<HTMLButtonElement>('button[aria-label="展开高级设置"]')?.click());
    const groupTrigger = builder.querySelector<HTMLButtonElement>('button[aria-label="允许用户组"]');
    expect(groupTrigger).not.toBeNull();
    await act(async () => groupTrigger?.click());
    const search = document.querySelector<HTMLInputElement>('input[aria-label="搜索允许用户组"]');
    expect(search).not.toBeNull();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(search, '信任');
      search?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const groupOption = document.querySelector<HTMLButtonElement>('button[aria-label="选择用户组 信任级别 1"]');
    expect(groupOption).not.toBeNull();
    expect(groupOption?.textContent).toContain('信任级别 1');
    await act(async () => groupOption?.click());
    const selectedGroup = builder.querySelector<HTMLButtonElement>('button[aria-label="移除用户组 信任级别 1"]');
    expect(selectedGroup).not.toBeNull();
    expect(groupTrigger?.textContent).toContain('信任级别 1');
    await act(async () => selectedGroup?.click());
    expect(builder.querySelector('button[aria-label="移除用户组 信任级别 1"]')).toBeNull();
    await act(async () => groupOption?.click());
    expect(document.querySelector('button[aria-label="仅 Staff"]')).toBeNull();

    const title = builder.querySelector<HTMLInputElement>('input[aria-label="投票标题"]');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(title, '真实标题');
      title?.dispatchEvent(new Event('input', { bubbles: true }));
      builder.querySelector<HTMLButtonElement>('.primary')?.click();
      await new Promise(requestAnimationFrame);
    });
    expect(host.querySelector('[data-composer-node="forum-private-block"]')?.textContent).toContain('真实标题');
    await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'linuxdo-poll' } });
    const snapshot = postMessage.mock.calls
      .map(([raw]) => JSON.parse(String(raw)))
      .findLast(
        (entry: { type: string; payload?: { requestId?: string } }) =>
          entry.type === 'SNAPSHOT' && entry.payload?.requestId === 'linuxdo-poll'
      );
    expect(snapshot.payload.snapshot.markdown).toContain('groups=trust_level_1');
    expect(snapshot.payload.snapshot.markdown).toContain('public=true');
    await send({ type: 'SET_MODE', payload: { mode: 'source' } });
    await send({ type: 'SET_MODE', payload: { mode: 'rich' } });
    expect(host.querySelector('[data-composer-node="forum-private-block"]')?.textContent).toContain('真实标题');
    await toolbarAction('poll');
    expect(
      postMessage.mock.calls
        .map(([raw]) => JSON.parse(String(raw)))
        .filter(
          (entry: { type: string; payload?: { action?: string } }) =>
            entry.type === 'REQUEST_HOST_ACTION' && entry.payload?.action === 'load-linuxdo-poll-capabilities'
        )
    ).toHaveLength(2);
  });

  it('retries a failed LinuxDo group load through the current host request', async () => {
    const { host, postMessage, send, toolbarAction } = await mountRuntime();
    const groupRequests = () =>
      postMessage.mock.calls
        .map(([raw]) => JSON.parse(String(raw)))
        .filter(
          (entry: { type: string; payload?: { action?: string } }) =>
            entry.type === 'REQUEST_HOST_ACTION' && entry.payload?.action === 'load-linuxdo-poll-capabilities'
        );
    await toolbarAction('poll');
    const [firstRequest] = groupRequests();
    await send({
      type: 'COMMAND',
      payload: { name: 'host-action-result', requestId: firstRequest.payload.requestId, error: '读取失败' }
    });
    await act(async () =>
      host.querySelector<HTMLButtonElement>('[aria-label="LinuxDo 投票"] .inline-retry button')?.click()
    );
    const requests = groupRequests();
    expect(requests).toHaveLength(2);
    expect(requests[1].payload.requestId).not.toBe(firstRequest.payload.requestId);
    await send({
      type: 'COMMAND',
      payload: {
        name: 'host-action-result',
        requestId: requests[1].payload.requestId,
        result: {
          groups: [{ id: 12, name: 'designers', displayName: '设计团队' }],
          canUseStaffResults: false,
          maxOptions: 2,
          defaultPublic: true,
          canCreate: true,
          minTrust: 1
        }
      }
    });
    const builder = host.querySelector<HTMLElement>('[role="dialog"][aria-label="LinuxDo 投票"]')!;
    await act(async () => builder.querySelector<HTMLButtonElement>('button[aria-label="展开高级设置"]')?.click());
    const groupTrigger = builder.querySelector<HTMLButtonElement>('button[aria-label="允许用户组"]')!;
    await act(async () => groupTrigger.click());
    const option = document.querySelector<HTMLButtonElement>('button[aria-label="选择用户组 设计团队"]');
    expect(option).not.toBeNull();
    await act(async () => option?.click());
    expect(groupTrigger.textContent).toContain('设计团队');
  });

  it('asks the host for current poll rules when reopening and permits editing an existing poll', async () => {
    const markdown = '[poll type=regular results=always public=true]\n# Existing\n* Alpha\n* Beta\n[/poll]';
    const { host, postMessage, send, toolbarAction } = await mountRuntime({ markdown });
    const groupRequests = () =>
      postMessage.mock.calls
        .map(([raw]) => JSON.parse(String(raw)))
        .filter(
          (entry) => entry.type === 'REQUEST_HOST_ACTION' && entry.payload?.action === 'load-linuxdo-poll-capabilities'
        );
    const answer = async (canCreate: boolean, defaultPublic: boolean) =>
      send({
        type: 'COMMAND',
        payload: {
          name: 'host-action-result',
          requestId: groupRequests().at(-1).payload.requestId,
          result: { groups: [], canUseStaffResults: false, canCreate, defaultPublic }
        }
      });
    await toolbarAction('poll');
    await answer(true, false);
    await send({ type: 'SET_MODE', payload: { mode: 'source' } });
    await send({ type: 'SET_MODE', payload: { mode: 'rich' } });
    const document = host.querySelector<HTMLElement>('.composer-document') as HTMLElement & { editor: Editor };
    await act(async () => document.editor.commands.setNodeSelection(0));
    await toolbarAction('poll');
    expect(groupRequests()).toHaveLength(2);
    await answer(false, false);
    const panel = host.querySelector<HTMLElement>('[role="dialog"][aria-label="LinuxDo 投票"]')!;
    expect(panel.querySelector<HTMLButtonElement>('.primary')?.disabled).toBe(false);
    expect(panel.querySelector<HTMLSelectElement>('select')?.value).toBe('true');
    await act(async () => {
      panel.querySelector<HTMLButtonElement>('.primary')?.click();
      await new Promise(requestAnimationFrame);
    });
    const blocks = host.querySelectorAll('[data-composer-node="forum-private-block"]');
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.textContent).toContain('Existing');
    expect(host.querySelector('[role="dialog"][aria-label="LinuxDo 投票"]')).toBeNull();
  });

  it('incrementally exposes the complete LinuxDo Emoji directory', async () => {
    const discourseEmoji = Array.from({ length: 250 }, (_, index) => ({
      name: `emoji_${String(index).padStart(3, '0')}`,
      url: `https://linux.do/images/emoji/${index}.png`
    }));
    const { host, toolbarAction } = await mountRuntime({ discourseEmoji });

    await toolbarAction('emoji');
    const panel = host.querySelector<HTMLElement>('[role="dialog"][aria-label="LinuxDo Emoji"]')!;
    const firstImage = panel.querySelector<HTMLImageElement>('button[aria-label="emoji 000"] img');
    expect(panel.querySelectorAll('.expression-grid .tiptap-button')).toHaveLength(120);
    await act(async () => {
      const scroller = panel.querySelector<HTMLElement>('.builder-body')!;
      Object.defineProperties(scroller, {
        clientHeight: { configurable: true, value: 400 },
        scrollHeight: { configurable: true, value: 800 },
        scrollTop: { configurable: true, value: 400 }
      });
      scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    expect(panel.querySelectorAll('.expression-grid .tiptap-button')).toHaveLength(240);
    await act(async () => panel.querySelector<HTMLButtonElement>('button[aria-label="加载更多 Emoji"]')?.click());
    expect(panel.querySelectorAll('.expression-grid .tiptap-button')).toHaveLength(250);
    await act(async () => panel.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')?.click());
    await toolbarAction('emoji');
    expect(panel.querySelector<HTMLImageElement>('button[aria-label="emoji 000"] img')).toBe(firstImage);

    const search = panel.querySelector<HTMLInputElement>('input[aria-label="搜索 Emoji"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(search, 'emoji_249');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(panel.querySelector('button[aria-label="emoji 249"]')).not.toBeNull();
  });

  it.each([
    { order: 'old-first', outcome: 'success' },
    { order: 'old-first', outcome: 'failure' },
    { order: 'new-first', outcome: 'success' }
  ] as const)('keeps the latest template request owned when $outcome settles $order', async ({ order, outcome }) => {
    const { host, postMessage, send, toolbarAction } = await mountRuntime();
    const requests = () =>
      postMessage.mock.calls
        .map(([raw]) => JSON.parse(String(raw)))
        .filter((event) => event.type === 'REQUEST_HOST_ACTION' && event.payload.action === 'load-linuxdo-templates');
    await toolbarAction('templates');
    await toolbarAction('templates');
    expect(requests()).toHaveLength(2);
    const respond = (index: number, old = false) =>
      send({
        type: 'COMMAND',
        payload: {
          name: 'host-action-result',
          requestId: requests()[index].payload.requestId,
          ...(old && outcome === 'failure'
            ? { error: '较早读取失败' }
            : {
                result: {
                  templates: [
                    old
                      ? { id: 'old', title: '早一轮模板', content: '旧正文' }
                      : { id: 'new', title: '最新模板', content: '新正文' }
                  ]
                }
              })
        }
      });
    if (order === 'new-first') {
      await respond(1);
      expect(host.textContent).toContain('最新模板');
      expect(host.textContent).not.toContain('正在读取模板…');
      await respond(0, true);
    } else {
      await respond(0, true);
      expect(host.textContent).toContain('正在读取模板…');
      expect(host.textContent).not.toContain('早一轮模板');
      expect(host.querySelector('.error')).toBeNull();
      await respond(1);
    }
    expect(host.textContent).toContain('最新模板');
    expect(host.textContent).not.toContain('正在读取模板…');
    expect(host.textContent).not.toContain('早一轮模板');
    expect(host.querySelector('.error')).toBeNull();
  });

  it.each(['source', 'rich'] as const)(
    'keeps a failed %s document out of new-epoch snapshots and recovers only after explicit INIT',
    async (mode) => {
      const { host, postMessage, send } = await mountRuntime({ mode, markdown: '原文档正文', documentEpoch: 1 });
      const source = mode === 'source' ? EditorView.findFromDOM(host.querySelector('.cm-editor')!)! : null;
      const editor = host.querySelector<HTMLElement & { editor: Editor }>('.composer-document')!.editor;
      if (source)
        await act(async () => source.dispatch({ changes: { from: source.state.doc.length, insert: '待保存编辑' } }));
      else await act(async () => editor.view.dispatch(editor.state.tr.insertText('待保存编辑', 2)));
      let failed = false;
      let restore: () => void;
      if (source) {
        const failure = vi.spyOn(source, 'setState').mockImplementationOnce(() => {
          failed = true;
          throw new Error('controlled view replacement failure');
        });
        restore = () => failure.mockRestore();
      } else {
        const failure = vi.spyOn(editor, 'chain').mockImplementationOnce(() => {
          failed = true;
          throw new Error('controlled editor replacement failure');
        });
        restore = () => failure.mockRestore();
      }
      try {
        await send({
          type: 'INIT',
          payload: {
            documentEpoch: 2,
            site: 'linuxdo',
            intentKind: 'reply',
            markdown: '新文档正文',
            pendingNodeSeekPolls: [],
            mode,
            theme: TEST_THEME
          }
        });
      } finally {
        restore();
      }
      expect(failed).toBe(true);
      const since = postMessage.mock.calls.length;
      const inactiveMarkdown = source ? source.state.doc.toString() : editor.getMarkdown();
      if (source)
        await act(async () =>
          source.dispatch({ changes: { from: source.state.doc.length, insert: '失效文档期间输入' } })
        );
      else await act(async () => editor.view.dispatch(editor.state.tr.insertText('失效文档期间输入', 2)));
      expect.soft(source ? source.state.doc.toString() : editor.getMarkdown()).toBe(inactiveMarkdown);
      await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'inactive-document' } });
      await act(async () => new Promise((resolve) => window.setTimeout(resolve, 650)));
      const afterFailure = postMessage.mock.calls.slice(since).map(([raw]) => JSON.parse(String(raw)));
      expect.soft(afterFailure.filter((event) => event.type === 'SNAPSHOT')).toEqual([]);
      expect.soft(afterFailure.filter((event) => event.type === 'READY')).toHaveLength(0);
      await send({
        type: 'INIT',
        payload: {
          documentEpoch: 3,
          site: 'linuxdo',
          intentKind: 'reply',
          markdown: '显式重试新正文',
          pendingNodeSeekPolls: [],
          mode,
          theme: TEST_THEME
        }
      });
      await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'recovered-document' } });
      const recovered = postMessage.mock.calls
        .map(([raw]) => JSON.parse(String(raw)))
        .findLast((event) => event.payload?.requestId === 'recovered-document');
      expect(recovered.payload.documentEpoch).toBe(3);
      expect(recovered.payload.snapshot).toMatchObject({ markdown: '显式重试新正文', revision: 0 });
      if (source)
        await act(async () => source.dispatch({ changes: { from: source.state.doc.length, insert: '后续输入' } }));
      else await act(async () => editor.view.dispatch(editor.state.tr.insertText('后续输入', 2)));
      await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'after-recovery-edit' } });
      const edited = postMessage.mock.calls
        .map(([raw]) => JSON.parse(String(raw)))
        .findLast((event) => event.payload?.requestId === 'after-recovery-edit');
      expect(edited.payload.snapshot.revision).toBe(1);
      expect(edited.payload.snapshot.markdown).toContain('后续输入');
    }
  );

  it('retires a pending old-document autosnapshot before a replacement becomes ready', async () => {
    const { host, send, postMessage } = await mountRuntime({ mode: 'source', markdown: '原正文', documentEpoch: 1 });
    const source = EditorView.findFromDOM(host.querySelector('.cm-editor')!)!;
    const schedule = vi.spyOn(window, 'setTimeout');
    const clear = vi.spyOn(window, 'clearTimeout');
    await act(async () => source.dispatch({ changes: { from: source.state.doc.length, insert: '旧输入' } }));
    const pendingTimers = [100, 600].map((delay) => {
      const index = schedule.mock.calls.findLastIndex(([, milliseconds]) => milliseconds === delay);
      expect(index).toBeGreaterThanOrEqual(0);
      return { handle: schedule.mock.results[index]!.value, callback: schedule.mock.calls[index]![0] };
    });
    await send({
      type: 'INIT',
      payload: {
        documentEpoch: 2,
        site: 'linuxdo',
        intentKind: 'reply',
        markdown: '替换正文',
        pendingNodeSeekPolls: [],
        mode: 'source',
        theme: TEST_THEME
      }
    });
    pendingTimers.forEach(({ handle }) => expect(clear).toHaveBeenCalledWith(handle));
    const since = postMessage.mock.calls.length;
    await act(async () => {
      // A callback already dequeued before retirement still belongs to the old observer generation.
      pendingTimers.forEach(({ callback }) => {
        expect(callback).toBeTypeOf('function');
        if (typeof callback === 'function') callback();
      });
    });
    await act(async () => new Promise((resolve) => window.setTimeout(resolve, 650)));
    const inherited = postMessage.mock.calls.slice(since).map(([raw]) => JSON.parse(String(raw)));
    expect(inherited.filter((event) => event.type === 'SNAPSHOT' || event.type === 'STATE_CHANGED')).toEqual([]);
    await act(async () => source.dispatch({ changes: { from: source.state.doc.length, insert: '新输入' } }));
    await act(async () => new Promise((resolve) => window.setTimeout(resolve, 650)));
    const current = postMessage.mock.calls
      .slice(since)
      .map(([raw]) => JSON.parse(String(raw)))
      .findLast((event) => event.type === 'SNAPSHOT');
    expect(current.payload).toMatchObject({ documentEpoch: 2, snapshot: { markdown: '替换正文新输入', revision: 1 } });
  });

  it('settles a template bridge dispatch failure through the existing request error path', async () => {
    const { host, postMessage, send, toolbarAction } = await mountRuntime();
    await toolbarAction('templates');
    const request = postMessage.mock.calls
      .map(([raw]) => JSON.parse(String(raw)))
      .findLast((event) => event.payload?.action === 'load-linuxdo-templates');
    await send({
      type: 'COMMAND',
      payload: { name: 'host-action-result', requestId: request.payload.requestId, result: { templates: [] } }
    });
    postMessage.mockImplementation((raw) => {
      const message = JSON.parse(String(raw));
      if (message.type === 'REQUEST_HOST_ACTION' && message.payload.action === 'load-linuxdo-templates')
        throw new Error('模板桥接不可用');
    });
    await send({ type: 'COMMAND', payload: { name: 'toolbar-action', documentEpoch: 0, action: 'templates' } });
    expect(host.querySelector('.error')?.textContent).toBe('模板桥接不可用');
    expect(host.textContent).not.toContain('正在读取模板…');
  });
});
