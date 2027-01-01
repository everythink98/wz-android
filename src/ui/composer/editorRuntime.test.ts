// @vitest-environment jsdom
import { casePairs } from '../../../tests/helpers/casePairs';
import { nodeSeekMarkdownToHtml } from '../../sources/nodeseek/markdown';
import { TEST_THEME, stubEditorGeometry } from '../../../tests/helpers/editorRuntime';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import editorCss from './editorRuntime.less?inline';
import { Editor } from '@tiptap/core';
import { GapCursor } from '@tiptap/pm/gapcursor';
import { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { markdown as markdownLanguage } from '@codemirror/lang-markdown';
import { EditorView } from '@codemirror/view';
import type { ChangeSpec } from '@codemirror/state';
import { act, createElement, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { NODESEEK_STICKER_CATEGORIES } from '@/domain/forum/nodeSeekStickers';
import { ComposerEditorRuntime } from './editorRuntime';
import { analyzeMarkdown, composerEditorExtensions, sanitizePastedHtml } from './markdownComposerEditors';
import { createEditorRuntimeDocument } from './editorRuntimeDocument';
import {
  composerEditorMessageSchema,
  composerEmojiCatalog,
  type ComposerHostMessage,
  type ComposerHostActionRequest,
  type ComposerInitPayload,
  type ComposerToolbarAction
} from './structuredComposerBridge';
import {
  MAX_COMPOSER_MARKDOWN_LENGTH,
  nodeSeekPendingPollToken,
  normalizePendingNodeSeekPoll
} from '@/domain/forum/structuredComposer';
import { expectExcludes, expectIncludes } from '../../../tests/unit/checks';

const mountedRuntimes: { host: HTMLDivElement; root: ReturnType<typeof createRoot> }[] = [];

type EditorCommand = Extract<ComposerHostMessage, { type: 'COMMAND' }>['payload'];

function mountYaohuo(markdown: string, options: Omit<RuntimeOptions, 'site' | 'markdown'> = {}) {
  return mountRuntime({ site: 'yaohuo', markdown, ...options });
}

function mountSource(markdown: string, options: Omit<RuntimeOptions, 'mode' | 'markdown'> = {}) {
  return mountRuntime({ mode: 'source', markdown, ...options });
}

function templateResult(id: string, title: string, content: string) {
  return { result: { templates: [{ id, title, content }] } };
}

function defaultPollCapabilities() {
  return { groups: [], canUseStaffResults: false, canCreate: true, defaultPublic: false };
}

function publicNodeSeekPoll() {
  return normalizePendingNodeSeekPoll({
    localId: 'poll_12345',
    title: '选择',
    options: ['A', 'B'],
    multiple: false,
    isPublic: true
  });
}

function dispatchHostMessage(message: unknown) {
  window.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) }));
}

function modeMessage(mode: ComposerInitPayload['mode']): ComposerHostMessage {
  return { type: 'SET_MODE', payload: { mode } };
}

function readOnlyMessage(readOnly: boolean): ComposerHostMessage {
  return { type: 'SET_READ_ONLY', payload: { readOnly } };
}

function snapshotMessage(requestId: string): ComposerHostMessage {
  return { type: 'REQUEST_SNAPSHOT', payload: { requestId } };
}

function submissionMessage(requestId: string, documentEpoch = 7): ComposerHostMessage {
  return { type: 'REQUEST_SNAPSHOT', payload: { requestId, submission: { documentEpoch } } };
}

function isHostRequest(action: ComposerHostActionRequest['action']) {
  return (entry: { type: string; payload: { action?: string } }) =>
    entry.type === 'REQUEST_HOST_ACTION' && entry.payload.action === action;
}

function initialPayload(overrides: Partial<ComposerInitPayload>) {
  return {
    site: 'linuxdo',
    intentKind: 'reply',
    markdown: '',
    mode: 'rich',
    theme: TEST_THEME,
    pendingNodeSeekPolls: [],
    ...overrides
  } satisfies Partial<ComposerInitPayload>;
}

function initMessage(overrides: Partial<ComposerInitPayload>) {
  return {
    type: 'INIT',
    payload: initialPayload(overrides)
  };
}

type RuntimeOptions = Partial<Omit<ComposerInitPayload, 'nodeSeekMemberId'>> & {
  nodeSeekMemberId?: string | null;
  initialize?: boolean;
  initialDocument?: boolean;
  onReady?: (host: HTMLDivElement) => void;
  runtimeStyle?: boolean;
  strict?: boolean;
  waitForFrame?: boolean;
};

async function mountRuntime({
  initialize = true,
  initialDocument = false,
  nodeSeekMemberId,
  onReady,
  runtimeStyle = false,
  strict = false,
  waitForFrame = true,
  ...documentOptions
}: RuntimeOptions = {}) {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const postMessage = vi.fn((raw: string) => {
    if (JSON.parse(raw).type === 'READY') onReady?.(host);
  });
  window.ReactNativeWebView = { postMessage };
  const posted = (since = 0) => {
    const { calls } = postMessage.mock;
    return (since ? calls.slice(since) : calls).map(([raw]) => JSON.parse(raw));
  };
  const replyFor = (requestId: string, type?: 'SNAPSHOT', since = 0) =>
    posted(since).findLast((event) => event.payload?.requestId === requestId && (!type || event.type === type));
  if (runtimeStyle) {
    const style = document.createElement('style');
    style.dataset.editorRuntimeTestStyle = '';
    style.textContent = editorCss;
    document.head.append(style);
  }
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  mountedRuntimes.push({ host, root });
  let currentEpoch = documentOptions.documentEpoch ?? 0;
  const send = async (message: unknown) => {
    const incoming = message as { type: string; payload?: { documentEpoch?: number } };
    if (incoming.type === 'INIT') currentEpoch = incoming.payload?.documentEpoch ?? 0;
    await act(async () => {
      dispatchHostMessage(message);
      if (waitForFrame) await new Promise(requestAnimationFrame);
    });
  };
  const initialMessage = initMessage({
    discourseEmoji: [],
    ...documentOptions,
    ...(documentOptions.site === 'nodeseek' && nodeSeekMemberId !== null
      ? { nodeSeekMemberId: nodeSeekMemberId || '54874' }
      : {})
  });
  if (initialDocument && documentOptions.site === 'yaohuo') {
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
  const command = (payload: EditorCommand) => send({ type: 'COMMAND', payload });
  const uploadCommand = async (
    payload: Extract<EditorCommand, { name: 'begin-image-upload' | 'finish-image-upload' }>
  ) => {
    const since = postMessage.mock.calls.length;
    await command(payload);
    const results = posted(since).filter((event) => event.type === 'UPLOAD_COMMAND_RESULT');
    const { documentEpoch, uploadId, name } = payload;
    expect(results.map((result) => result.payload)).toEqual([
      { documentEpoch, uploadId, command: name, accepted: expect.any(Boolean) }
    ]);
    return results[0].payload.accepted as boolean;
  };
  const activateToolbarUpload = async (
    request: { payload: { documentEpoch: number; data: { uploadId: string } } },
    accepted = true
  ) => {
    const { documentEpoch, data } = request.payload;
    expect(await uploadCommand({ name: 'begin-image-upload', documentEpoch, uploadId: data.uploadId })).toBe(accepted);
  };
  const requestsFor = (action: ComposerHostActionRequest['action']) =>
    posted().filter((event) => event.payload?.action === action);
  const respondTo = async (
    request: { payload: { requestId: string; action?: string; documentEpoch?: number; data?: unknown } },
    outcome: { result?: unknown; error?: string } = {}
  ) => {
    const { requestId, action, documentEpoch, data } = request.payload;
    if (action === 'upload-image' || action === 'upload-video') {
      const markdown = (outcome.result as { markdown?: string } | undefined)?.markdown;
      const uploadId = (data as { uploadId?: string } | undefined)?.uploadId;
      if (markdown && uploadId && documentEpoch !== undefined) {
        const accepted = await uploadCommand({ name: 'finish-image-upload', documentEpoch, uploadId, markdown });
        outcome = accepted ? {} : { error: '插入失败' };
      }
    }
    await command({ name: 'host-action-result', requestId, ...outcome });
  };
  const requestSnapshot = async (requestId: string, type?: 'SNAPSHOT') => {
    const since = postMessage.mock.calls.length;
    await send(snapshotMessage(requestId));
    return replyFor(requestId, type, since);
  };
  const readDraft = async (requestId: string, type?: 'SNAPSHOT') => {
    const response = await requestSnapshot(requestId, type);
    expect(response?.type).toBe('SNAPSHOT');
    return response.payload.snapshot;
  };
  const finishPanelHandoff = async (since: number) => {
    const request = posted(since).findLast(isHostRequest('prepare-panel'));
    if (request) await respondTo(request);
  };
  const toolbarAction = async (action: ComposerToolbarAction) => {
    const since = postMessage.mock.calls.length;
    await command({ name: 'toolbar-action', documentEpoch: currentEpoch, action });
    await finishPanelHandoff(since);
  };
  const clickPanelButton = async (button: HTMLButtonElement) => {
    const since = postMessage.mock.calls.length;
    await clickAndWaitForFrame(button);
    await finishPanelHandoff(since);
  };
  const toolbarState = () => posted().findLast((message) => message.type === 'TOOLBAR_STATE')?.payload.state;
  return {
    host,
    root,
    postMessage,
    posted,
    replyFor,
    requestsFor,
    send,
    command,
    uploadCommand,
    activateToolbarUpload,
    respondTo,
    requestSnapshot,
    readDraft,
    toolbarAction,
    toolbarState,
    clickPanelButton
  };
}

type EditorMode = ComposerInitPayload['mode'];

function expectExpressionPanel(events: { type: string; payload: unknown }[]) {
  expect(events.findLast((event) => event.type === 'PANEL_CHANGED')?.payload).toMatchObject({
    open: true,
    layout: 'expression'
  });
}

function bodyInput(host: ParentNode, mode: EditorMode) {
  return host.querySelector<HTMLElement>(mode === 'rich' ? '.composer-document' : '.cm-content')!;
}

async function mountInput(mode: EditorMode, markdown: string) {
  const runtime = await mountRuntime({ mode, markdown });
  return { ...runtime, input: bodyInput(runtime.host, mode) };
}

function observeUploadRequest({ input, postMessage }: Awaited<ReturnType<typeof mountInput>>) {
  let observed: { policy: string | null; focused: boolean } | undefined;
  postMessage.mockImplementation((raw) => {
    const message = JSON.parse(raw);
    if (isHostRequest('upload-image')(message)) {
      observed = { policy: input.getAttribute('virtualkeyboardpolicy'), focused: document.activeElement === input };
    }
  });
  return () => observed;
}

function expectUploadPending(host: ParentNode, input: HTMLElement) {
  expect(document.activeElement).toBe(input);
  expect(input.getAttribute('virtualkeyboardpolicy')).toBe('manual');
  expect(host.querySelector('.composer-image-upload')).toBeNull();
}

function mountPoll(
  mode: EditorMode,
  poll: ReturnType<typeof publicNodeSeekPoll>,
  markdown = nodeSeekPendingPollToken(poll.localId)
) {
  return mountRuntime({ site: 'nodeseek', mode, markdown, pendingNodeSeekPolls: [poll] });
}

function emojiImages(...names: string[]) {
  return names.map((name) => ({ name, url: `https://linux.do/${name}.png` }));
}

function expressionUrls(host: ParentNode) {
  return [...host.querySelectorAll<HTMLImageElement>('[data-composer-node="forum-expression"] img')].map((image) =>
    image.getAttribute('src')
  );
}

async function openExpressions(options: RuntimeOptions, ...names: string[]) {
  const runtime = await mountRuntime(names.length ? { ...options, discourseEmoji: emojiImages(...names) } : options);
  const visiblePanel = () => runtime.host.querySelector<HTMLElement>('[data-expression-cache]:not([hidden])')!;
  const reopen = async () => {
    await runtime.toolbarAction('emoji');
    return visiblePanel();
  };
  const panel = await reopen();
  const body = panel.querySelector<HTMLElement>('.builder-body')!;
  const visibleButtons = () =>
    visiblePanel().querySelectorAll<HTMLButtonElement>('.expression-grid:not([hidden]) button');
  return { ...runtime, panel, body, reopen, visibleButtons };
}

async function mountRetryPanel(site: 'nodeseek' | 'linuxdo', ...names: string[]) {
  const runtime = await openExpressions({ site, waitForFrame: false }, ...names);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const button = runtime.panel.querySelector<HTMLButtonElement>('.expression-grid:not([hidden]) button')!;
  return { ...runtime, button };
}

function imageEvent(type: 'load' | 'error', ...images: HTMLImageElement[]) {
  return act(async () => images.forEach((image) => image.dispatchEvent(new Event(type))));
}

function advanceRetryTime(milliseconds: number) {
  return act(async () => vi.advanceTimersByTime(milliseconds));
}

function watchEditorTimers() {
  const schedule = vi.spyOn(window, 'setTimeout');
  const clear = vi.spyOn(window, 'clearTimeout');
  return () => {
    // Exclude immediate editor tasks and capture delayed work before teardown.
    const pending = schedule.mock.calls.flatMap(([callback, delay], i) =>
      delay ? [{ callback, handle: schedule.mock.results[i].value }] : []
    );
    expect(pending.length).toBeGreaterThan(0);
    return {
      callbacks: pending.map(({ callback }) => callback),
      expectCancelled: () => pending.forEach(({ handle }) => expect(clear).toHaveBeenCalledWith(handle))
    };
  };
}

function captureFrames() {
  const frames: FrameRequestCallback[] = [];
  const requestFrame = vi
    .spyOn(window, 'requestAnimationFrame')
    .mockImplementation((callback) => frames.push(callback));
  return {
    flush: () => frames.splice(0).forEach((callback) => callback(performance.now())),
    restore: () => requestFrame.mockRestore()
  };
}

function advanceEditorTime(milliseconds: number) {
  return act(async () => {
    await vi.advanceTimersByTimeAsync(milliseconds);
  });
}

function editorDocument(host: ParentNode, selector = '.composer-document') {
  return host.querySelector<HTMLElement & { editor: Editor }>(selector)!;
}

function changeSource(source: EditorView, changes: ChangeSpec) {
  return act(async () => source.dispatch({ changes }));
}

function sourceView(host: ParentNode) {
  return EditorView.findFromDOM(host.querySelector('.cm-editor')!)!;
}

function clickAndWaitForFrame(button: HTMLButtonElement) {
  return act(async () => {
    button.click();
    await new Promise(requestAnimationFrame);
  });
}

const tableToolbar = '[role="toolbar"][aria-label="表格操作"]';
function clickTableAction(label: string) {
  return clickAndWaitForFrame(
    document.querySelector<HTMLButtonElement>(`${tableToolbar} button[aria-label="${label}"]`)!
  );
}

function clickLinuxDoTool(host: ParentNode, label: string) {
  const choices = host.querySelectorAll<HTMLButtonElement>('[aria-label="LinuxDo 正文工具"] button');
  const button = [...choices].find((choice) => choice.textContent === label);
  if (!button) throw new Error(`Missing LinuxDo editor tool: ${label}`);
  return act(async () => button.click());
}

function clickButton(root: ParentNode, selector: string) {
  return act(async () => {
    const button = root.querySelector<HTMLButtonElement>(selector);
    if (!button) throw new Error(`Missing editor button: ${selector}`);
    button.click();
  });
}

async function startComposition(host: ParentNode, mode: ComposerInitPayload['mode']) {
  const input = bodyInput(host, mode);
  const event = (name: 'compositionstart' | 'compositionend') =>
    new CompositionEvent(name, { bubbles: true, data: '拼' });
  await act(async () => {
    input.focus();
    // Let CodeMirror's focus timer settle before composition starts under fast rAF.
    if (mode === 'source') await new Promise((resolve) => window.setTimeout(resolve, 20));
    input.dispatchEvent(event('compositionstart'));
  });
  const commit = () =>
    act(async () => {
      const text = input.querySelector(mode === 'rich' ? 'p' : '.cm-line')!.firstChild as Text;
      text.appendData('拼');
      input.dispatchEvent(event('compositionend'));
      await new Promise(requestAnimationFrame);
    });
  return { input, commit };
}

function dispatchClipboard(input: HTMLElement, type: 'paste' | 'copy', data: Partial<DataTransfer>) {
  return act(async () => {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', { value: data });
    input.dispatchEvent(event);
  });
}

function submitForm(form: HTMLFormElement) {
  return act(async () => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
}

function findDialog(host: ParentNode, label: string) {
  return host.querySelector<HTMLElement>(`[role="dialog"][aria-label="${label}"]`);
}

function buttonByLabel(root: ParentNode, label: string) {
  return root.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
}

function setInputValue(input: HTMLInputElement, value: string) {
  // Use the native setter so React observes the edit when the input event arrives.
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function submitNodeSeekPoll(host: ParentNode, title: string) {
  return act(async () => {
    const form = host.querySelector('[aria-label="NodeSeek 投票"]')!;
    setInputValue(form.querySelector<HTMLInputElement>('input[aria-label="投票标题"]')!, title);
    form.querySelector<HTMLButtonElement>('.primary')!.click();
  });
}

async function expectVisibleBodyFocus(body: HTMLElement, pane: HTMLElement, action: () => PromiseLike<unknown>) {
  const focusBody = body.focus.bind(body);
  const visibilityAtFocus: string[] = [];
  const focus = vi.spyOn(body, 'focus').mockImplementation((options) => {
    visibilityAtFocus.push(getComputedStyle(pane).visibility);
    focusBody(options);
  });
  try {
    await action();
    expect(visibilityAtFocus).toContain('visible');
    expect(visibilityAtFocus).not.toContain('hidden');
    expect(document.activeElement).toBe(body);
  } finally {
    focus.mockRestore();
  }
}

describe('Composer editor runtime codec', () => {
  const resizeCallbacks = new Map<Element, () => void>();
  let nextFrameId = 1;
  let scheduledFrameFlush: NodeJS.Immediate | null = null;
  const queuedFrames = new Map<number, FrameRequestCallback>();
  const clearQueuedFrames = () => {
    if (scheduledFrameFlush !== null) {
      clearImmediate(scheduledFrameFlush);
      scheduledFrameFlush = null;
    }
    queuedFrames.clear();
  };
  beforeEach(() => {
    stubEditorGeometry();
    resizeCallbacks.clear();
    clearQueuedFrames();
    window.getSelection()?.removeAllRanges();
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      const id = nextFrameId++;
      queuedFrames.set(id, callback);
      if (scheduledFrameFlush === null) {
        scheduledFrameFlush = setImmediate(() => {
          scheduledFrameFlush = null;
          const batch = [...queuedFrames.values()];
          queuedFrames.clear();
          const now = performance.now();
          for (const frame of batch) frame(now);
        });
      }
      return id;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      queuedFrames.delete(id);
      if (queuedFrames.size === 0 && scheduledFrameFlush !== null) {
        clearImmediate(scheduledFrameFlush);
        scheduledFrameFlush = null;
      }
    });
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
    clearQueuedFrames();
    window.getSelection()?.removeAllRanges();
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    document.querySelectorAll('style[data-tiptap-style]').forEach((node) => node.remove());
    document.querySelectorAll('[data-editor-runtime-test-style]').forEach((node) => node.remove());
  });

  function createMarkdownEditor(content: string) {
    const editor = new Editor({
      extensions: composerEditorExtensions(),
      content,
      contentType: 'markdown',
      injectCSS: false
    });
    editors.push(editor);
    return editor;
  }
  it.each([
    { paragraphs: [' \t', '\u00a0', ' '], expected: '' },
    { paragraphs: ['A', '', '', 'B'], expected: 'A\n\n\n\n&nbsp;\n\nB' },
    { paragraphs: ['', '甲 & <文>\n\\*😀', '', '[字]'], expected: '\n\n甲 &amp; &lt;文&gt;\n\\\\\\*😀\n\n\n\n\\[字\\]' }
  ])('preserves Markdown escaping and paragraph spacing for plain text %#', ({ paragraphs, expected }) => {
    const editor = createMarkdownEditor('');
    const content = paragraphs.map((text) => ({ type: 'paragraph', content: text ? [{ type: 'text', text }] : [] }));
    editor.commands.setContent({ type: 'doc', content });
    expect(editor.getMarkdown()).toBe(expected);
  });

  it.each([
    ['Details', '[details="详情"]'],
    ['Spoiler', '[spoiler]'],
    ['脚注', '正文[^1]'],
    ['公式', '$$\nE = mc^2'],
    ['ToC', '[toc]'],
    ['滚动内容', '[wrap=scroll]'],
    ['Mermaid', '```mermaid'],
    ['Build Chart', '```chart'],
    ['Graphviz', '```graphviz'],
    ['硬换行', '\\\n']
  ] as const)('inserts %s with its source Markdown boundaries', async (label, marker) => {
    const { host, toolbarAction } = await mountSource('前后');
    const source = sourceView(host);
    await act(async () => source.dispatch({ selection: { anchor: 1 } }));
    await toolbarAction('private');
    await clickLinuxDoTool(host, label);
    const markdown = source.state.doc.toString();
    if (label === '硬换行') expect(markdown).toBe('前' + marker + '后');
    else {
      expect(markdown.startsWith('前\n\n' + marker)).toBe(true);
      expect(markdown.endsWith('\n\n后')).toBe(true);
    }
  });

  it('inserts the calendar date in the time zone written to the Discourse markup', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-10T15:59:00Z'));
      const { host, readDraft, toolbarAction } = await mountSource('前文');
      await toolbarAction('private');
      vi.setSystemTime(new Date('2026-12-10T17:15:00Z'));
      await clickLinuxDoTool(host, '日期/时间');
      expect((await readDraft('shanghai-date')).markdown).toContain(
        '[date=2026-12-11 time=12:00:00 timezone="Asia/Shanghai"]'
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['rich', 'source'] as const)(
    'previews the latest Yaohuo %s draft without changing the submitted text, cursor or undo history',
    async (mode) => {
      const raw = '首行\r\n[b]粗[i]斜[/i][/b]\r[hr][url=https://example.com]站点[/url]\n[img]/face/汗.gif[/img]';
      const { host, send, command, readDraft } = await mountYaohuo(raw, { intentKind: 'create-topic', mode });
      const input = () =>
        mode === 'rich' ? editorDocument(host).editor.state.selection.from : sourceView(host).state.selection.main.from;
      await command({ name: 'insert-markdown', markdown: '[u]新[/u]' });
      const cursor = input();
      const before = await readDraft('before-preview');
      await send({ type: 'SET_READ_ONLY', payload: { readOnly: true, preview: true } });
      const preview = host.querySelector('[aria-label="帖子正文预览"]')!;
      expect(preview?.querySelector('u')?.textContent).toBe('新');
      expect(preview.textContent).toContain('首行\n粗斜\n站点');
      expect(preview.querySelector('strong em')?.textContent).toBe('斜');
      expect(preview.querySelector('hr')).toBeTruthy();
      expect(preview.querySelector('a')?.textContent).toBe('站点');
      expect(preview.querySelector('.yaohuo-inline-expression img')).toBeTruthy();
      expect(preview.querySelector('[href], [contenteditable=true]')).toBeNull();
      expect(await readDraft('in-preview')).toEqual(before);
      await send({ type: 'SET_READ_ONLY', payload: { readOnly: false } });
      expect(host.querySelector('[aria-label="帖子正文预览"]')).toBeNull();
      expect(input()).toBe(cursor);
      await command({ name: 'undo' });
      expect(await readDraft('after-preview')).toMatchObject({ mode, markdown: raw });
    }
  );

  it('keeps literal code and unsafe markup inert in a Yaohuo edit preview, distinct from a submission lock', async () => {
    const markdown =
      '[code]\n[b]<script>[/b][img]https://example.com/a[/img]\n[/code]\n[md]**粗体** <iframe>[/md]\n[img]javascript:alert(1)[/img]<img src=x onerror=alert(1)>[i]未闭合';
    const { host, send, readDraft } = await mountYaohuo(markdown, { intentKind: 'edit-topic', mode: 'source' });
    await send({ type: 'SET_READ_ONLY', payload: { readOnly: true } });
    expect(host.querySelector('[aria-label="帖子正文预览"]')).toBeNull();
    await send({ type: 'SET_READ_ONLY', payload: { readOnly: true, preview: true } });
    const preview = host.querySelector('[aria-label="帖子正文预览"]')!;
    expect(preview?.querySelector('pre code')?.textContent).toContain('[b]<script>[/b][img]');
    expect(preview.querySelector('strong')?.textContent).toBe('粗体');
    expect(preview.querySelector('script, iframe, img, [onerror]')).toBeNull();
    expect(preview.textContent).toContain('[i]未闭合');
    expect((await readDraft('preview-code')).markdown).toBe(markdown);
  });

  it.each(['destroy', 'replace'] as const)(
    'isolates a second editor when an owner retires through %s',
    async (transition) => {
      const config = { ...initialPayload({ site: 'nodeseek', mode: 'source' }), documentEpoch: 1, discourseEmoji: [] };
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
    const { host, postMessage, posted } = await mountRuntime({
      site: 'yaohuo',
      initialDocument: true,
      markdown: '冷启动草稿',
      documentEpoch: 1
    });
    const initialEditor = editorDocument(host, '.yaohuo-ubb').editor;
    expect(host.querySelector('.yaohuo-ubb')?.textContent).toBe('冷启动草稿');
    const before = postMessage.mock.calls.length;
    await act(async () => {
      dispatchHostMessage(initMessage({ site: 'linuxdo', markdown: '新草稿', documentEpoch: 2 }));
      dispatchHostMessage(snapshotMessage('replaced'));
      dispatchHostMessage({ type: 'DESTROY' });
      await new Promise(requestAnimationFrame);
    });
    const events = posted(before);
    expect(events.filter(({ type }) => type === 'READY' || type === 'SNAPSHOT')).toEqual([]);
    expect(initialEditor.isDestroyed).toBe(true);
    expect(host.querySelector('.ProseMirror')).toBeNull();
  });

  it.each(
    (['rich', 'source'] as const).flatMap((mode) => [
      { mode, label: '粗体', prefix: '[b]', value: '[b][/b]', richPos: 4 },
      { mode, label: '代码', prefix: '[code]\n', value: '[code]\n\n[/code]', richPos: 9 },
      { mode, label: 'Markdown', prefix: '[md]\n', value: '[md]\n\n[/md]', richPos: 7 },
      { mode, label: '居中', prefix: '[center]', value: '[center]', richPos: 9 }
    ])
  )(
    'places the empty Yaohuo $label cursor after its prefix in $mode mode',
    async ({ mode, label, prefix, value, richPos }) => {
      const { host, toolbarAction, readDraft } = await mountRuntime({
        site: 'yaohuo',
        intentKind: 'create-topic',
        mode
      });
      await toolbarAction('format');
      const tool = [...host.querySelectorAll<HTMLButtonElement>('button')].find(
        (button) => button.textContent === label
      )!;
      await act(async () => tool.click());
      const input = editorDocument(host, '.yaohuo-ubb');
      if (mode === 'rich') {
        expect(input.editor.state.selection.from).toBe(richPos);
        expect((await readDraft('empty-tool')).markdown).toBe(value);
      } else {
        const view = sourceView(host);
        expect(view.state.doc.toString()).toBe(value);
        expect(view.state.selection.main.from).toBe(prefix.length);
      }
    }
  );

  it('keeps a selected UBB atom when inserting a face and completing an upload beside it', async () => {
    const { host, command, toolbarAction } = await mountYaohuo('[movie]https://example.com/test.mp4[/movie]', {
      intentKind: 'create-topic'
    });
    const editor = editorDocument(host, '.yaohuo-ubb').editor;
    await act(async () => editor.commands.setNodeSelection(1));
    await toolbarAction('yaohuo-face');
    expect(host.querySelector('[data-expression="true"]')).toBeTruthy();
    await clickButton(host, '[aria-label="淡定"]');
    expect(editor.state.doc.firstChild?.content.content.map((node) => node.type.name)).toEqual([
      'yaohuoVideo',
      'yaohuoImage'
    ]);
    await act(async () => editor.commands.setNodeSelection(1));
    await command({ name: 'begin-image-upload', uploadId: 'beside-video', documentEpoch: 0 });
    await command({
      name: 'finish-image-upload',
      uploadId: 'beside-video',
      documentEpoch: 0,
      markdown: '[img]https://example.com/new.jpg[/img]'
    });
    expect(editor.state.doc.firstChild?.content.content.map((node) => node.type.name)).toEqual([
      'yaohuoVideo',
      'yaohuoImage',
      'yaohuoImage'
    ]);
  });

  it('sets a classic reply face separately from inserting a body expression', async () => {
    const { host, posted, send, respondTo, toolbarAction, toolbarState } = await mountYaohuo('回复');
    const message = (kind: string, name: string) =>
      posted().findLast(
        (entry) => entry.type === kind && (entry.payload.action === name || entry.payload.requestId === name)
      );
    await toolbarAction('yaohuo-face');
    const face = buttonByLabel(host, '淡定')!;
    await act(async () => face.click());
    const faceRequest = message('REQUEST_HOST_ACTION', 'select-yaohuo-face');
    expect(faceRequest.payload.data).toBe('淡定.gif');
    await respondTo(faceRequest);
    expect(buttonByLabel(host, '淡定')).toBeNull();
    expect(toolbarState()?.builder).toBeNull();
    await send(snapshotMessage('classic-face'));
    expect(message('SNAPSHOT', 'classic-face')?.payload.snapshot.markdown).toBe('回复');

    await toolbarAction('yaohuo-face');
    expect(buttonByLabel(host, '淡定')?.getAttribute('aria-pressed')).toBe('true');
    await clickButton(host, 'button[aria-label="无表情"]');
    const clearFaceRequest = message('REQUEST_HOST_ACTION', 'select-yaohuo-face');
    await toolbarAction('emoji');
    await respondTo(clearFaceRequest);
    expect(toolbarState()?.builder).toBe('yaohuo-emoji');
    expect(buttonByLabel(host, '淡定')).toBeNull();
    const packRequest = message('REQUEST_HOST_ACTION', 'load-yaohuo-emoji');
    const url = 'https://www.yaohuo.me/NetCSS/Emoji/example.gif';
    const fallback = 'https://cdn.example.com/working.gif';
    await respondTo(packRequest, { result: [{ label: '测试表情', urls: [url, fallback] }] });
    const packButton = buttonByLabel(host, '测试表情')!;
    await imageEvent('error', packButton.querySelector('img')!);
    await act(async () => packButton.click());
    expect(host.querySelector('.yaohuo-inline-expression img')?.getAttribute('src')).toBe(fallback);
    expect(host.querySelector('.builder-panel')).toBeNull();
    await send(snapshotMessage('body-emoji'));
    expect(message('SNAPSHOT', 'body-emoji')?.payload.snapshot.markdown).toContain('[img]' + fallback + '[/img]');
    await toolbarAction('emoji');
    expect(buttonByLabel(host, '测试表情')).not.toBeNull();
    expect(message('REQUEST_HOST_ACTION', 'load-yaohuo-emoji')?.payload.requestId).toBe(packRequest.payload.requestId);
  });

  it('shows uploaded photos without a badge and preserves inline UBB expressions', async () => {
    const photo = '[img]https://cdn.example.com/photo.png[/img]';
    const emoji = '[img]https://www.yaohuo.me/NetCSS/Emoji/example.gif[/img]';
    const { host, readDraft } = await mountYaohuo(photo + '\n喜爱' + emoji, { mode: 'rich' });
    const photoView = host.querySelector<HTMLElement>('.yaohuo-image-card')!;
    const inlineEmoji = host.querySelector<HTMLImageElement>('.yaohuo-inline-expression img')!;
    const image = photoView.querySelector<HTMLImageElement>('img')!;
    expect(inlineEmoji.getAttribute('src')).toContain('/NetCSS/Emoji/');
    expect(inlineEmoji.parentElement?.textContent).toBe('');
    await imageEvent('error', inlineEmoji);
    expect(host.querySelector('.yaohuo-inline-expression')?.textContent).toBe('表情');
    await imageEvent('load', image);
    expect(photoView.querySelector<HTMLElement>('[role="status"]')?.hidden).toBe(true);
    const snapshot = await readDraft('yaohuo-media-preview');
    expect(snapshot.markdown).toBe(photo + '\n喜爱' + emoji);
  });

  it('recognizes a restored CDN emoji by exact recent URL and preserves a photo from the same host', async () => {
    const fallback = 'https://cdn.example.com/working.gif';
    const photo = 'https://cdn.example.com/photo.gif';
    const { host, posted, respondTo } = await mountYaohuo('[img]' + fallback + '[/img][img]' + photo + '[/img]');
    const reads = posted().filter((entry) => entry.payload?.data === 'recent');
    expect(reads).toHaveLength(1);
    await respondTo(reads[0], { result: [{ label: '已选表情', urls: [fallback] }] });
    expect(host.querySelector('.yaohuo-inline-expression img')?.getAttribute('src')).toBe(fallback);
    expect(host.querySelector('.yaohuo-image-card img')?.getAttribute('src')).toBe(photo);
  });

  it.each([
    ['emoji', 'load-yaohuo-emoji', 'huaji'],
    ['mention', 'load-yaohuo-mentions', '']
  ] as const)('shows the original %s loading error and retries the current query', async (tool, action, query) => {
    const { host, requestsFor, respondTo, toolbarAction } = await mountRuntime({ site: 'yaohuo' });
    await toolbarAction(tool);
    const requests = () => requestsFor(action);
    await respondTo(requests()[0], { error: '妖火登录已失效，请重新登录' });
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('妖火登录已失效，请重新登录');
    await clickButton(host, '[role="alert"] button');
    expect(requests().map(({ payload }) => payload.data)).toEqual([query, query]);
  });

  it('applies external classic-face changes only to their active Yaohuo document', async () => {
    const { host, send, toolbarAction } = await mountRuntime({ site: 'yaohuo', documentEpoch: 7 });
    await toolbarAction('yaohuo-face');
    const face = buttonByLabel(host, '淡定')!;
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
      const { host, readDraft, toolbarAction } = await mountYaohuo(original, { mode: 'source', initialDocument });
      expect(await readDraft('initial-ubb')).toMatchObject({ mode: 'source', markdown: original });
      const source = EditorView.findFromDOM(host)!;
      await act(async () => source.dispatch({ changes: { from: 0, to: 1, insert: 'Z' }, selection: { anchor: 1 } }));
      const expected = 'Z' + original.slice(1);
      for (const [step, mode] of ['rich', 'source', 'rich'].entries()) {
        await toolbarAction('toggle-mode');
        expect(await readDraft(`ubb-${step}-${mode}`)).toMatchObject({ mode, markdown: expected });
      }
      expect(host.querySelectorAll('[data-composer-node="yaohuo-video"]')).toHaveLength(2);
      expect(host.querySelector('video')).toBeNull();
      expect(host.querySelector('.yaohuo-video-card img')?.getAttribute('referrerpolicy')).toBe('no-referrer');
      const editor = editorDocument(host).editor;
      await act(async () => editor.view.dispatch(editor.state.tr.insertText('Y', 1, 2)));
      expect(await readDraft('rich-edited-ubb')).toMatchObject({ mode: 'rich', markdown: 'Y' + original.slice(1) });
    }
  );

  it('edits a long UBB draft locally and rechecks the video when a code tag changes its meaning', async () => {
    const video = '[movie]https://example.invalid/a.mp4[/movie]';
    const text = '段落\r\n'.repeat(256) + video;
    const { host, readDraft } = await mountYaohuo(text);
    const editor = editorDocument(host, '.yaohuo-ubb').editor;
    expect(host.querySelector('.yaohuo-video-card')).toBeTruthy();
    const parse = vi.spyOn(await import('@/domain/forum/yaohuoUbbDocument'), 'yaohuoUbbAtoms');
    await act(async () => editor.view.dispatch(editor.state.tr.insertText('前言', 1)));
    const work = parse.mock.calls.reduce((total, [raw]) => total + raw.length, 0);
    parse.mockRestore();
    expect(work).toBeLessThan(text.length);

    await act(async () => editor.view.dispatch(editor.state.tr.insertText('[code]', 1)));
    expect(host.querySelector('.yaohuo-video-card')).toBeNull();
    expect((await readDraft('protected-video')).markdown).toBe('[code]前言' + text);
  });

  it('edits a single Yaohuo source line without looking up every other line ending', async () => {
    const raw = 'A\r\nB\rC\n'.repeat(512);
    const { host, readDraft } = await mountYaohuo(raw, { mode: 'source' });
    const source = EditorView.findFromDOM(host)!;
    const line = vi.spyOn(source.state.doc, 'line');
    try {
      await changeSource(source, { from: 2, to: 3, insert: '修改' });
      expect(line.mock.calls.length).toBeLessThan(512);
    } finally {
      line.mockRestore();
    }
    expect((await readDraft('one-line')).markdown).toBe(raw.replace('B', '修改'));
  });

  it.each([
    { mode: 'rich', operation: 'deletion', expected: 'AB\rC\nD' },
    { mode: 'rich', operation: 'replacement', expected: 'AX\nYB\rC\nD' },
    { mode: 'source', operation: 'deletion', expected: 'AB\rC\nD' },
    { mode: 'source', operation: 'replacement', expected: 'AX\nY\nZ\rC\nD' },
    { mode: 'source', operation: 'move', expected: 'AB\rC\n\nD' }
  ] as const)(
    'retains end-of-line ownership through $mode line $operation, undo and redo',
    async ({ mode, operation, expected }) => {
      const raw = 'A\r\nB\rC\nD';
      const { host, command, readDraft } = await mountYaohuo(raw, { mode });
      if (mode === 'source') {
        const source = EditorView.findFromDOM(host)!;
        const deletion = { from: 1, to: 2 };
        const changes = {
          deletion,
          move: [deletion, { from: 6, insert: '\n' }],
          replacement: [
            { ...deletion, insert: 'X\n' },
            { from: 2, to: 3, insert: 'Y\nZ' }
          ]
        };
        await act(async () => source.dispatch({ changes: changes[operation] }));
      } else {
        const editor = editorDocument(host).editor;
        if (operation === 'replacement') {
          await act(async () => editor.commands.setTextSelection({ from: 2, to: 4 }));
          await command({ name: 'insert-markdown', markdown: 'X\nY' });
          expect(editor.state.selection).toMatchObject({ from: 6, to: 6 });
        } else await act(async () => editor.view.dispatch(editor.state.tr.delete(2, 4)));
      }
      const state = async () => {
        return (await readDraft('ubb-history')).markdown;
      };
      expect(await state()).toBe(expected);
      await command({ name: 'undo' });
      expect(await state()).toBe(raw);
      await command({ name: 'redo' });
      expect(await state()).toBe(expected);
    }
  );

  it.each(['rich', 'source'] as const)('round-trips mixed UBB through the %s clipboard', async (mode) => {
    const movie = '[movie]https://example.invalid/a.mp4[/movie]';
    const text = 'A\r\n\r' + movie + ' \t\rB\n';
    const { host, readDraft } = await mountYaohuo('', { mode });
    const input = bodyInput(host, mode);
    await dispatchClipboard(input, 'paste', {
      getData: () => text,
      setData: () => undefined,
      clearData: () => undefined
    });
    expect((await readDraft('ubb-paste')).markdown).toBe(text);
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
    await dispatchClipboard(input, 'copy', { getData: () => '', setData: copied, clearData: () => undefined });
    expect(copied).toHaveBeenCalledWith('text/plain', text);
    await dispatchClipboard(input, 'paste', { types: ['image/png'], getData: () => '' });
    expect((await readDraft('image-only-paste')).markdown).toBe(text);
  });

  it('copies a selected video atom as raw UBB and wraps a partial text selection', async () => {
    const movie = '[movie]https://example.invalid/a.mp4[/movie]';
    const { host, readDraft, toolbarAction } = await mountYaohuo('AB' + movie + 'C');
    const input = editorDocument(host, '.yaohuo-ubb');
    const { editor } = input;
    await act(async () => editor.commands.setNodeSelection(3));
    const copy = vi.fn();
    await dispatchClipboard(input, 'copy', { clearData: () => undefined, setData: copy });
    expect(copy).toHaveBeenCalledWith('text/plain', movie);
    await act(async () => editor.commands.setTextSelection({ from: 1, to: 3 }));
    await toolbarAction('format');
    const bold = [...host.querySelectorAll<HTMLButtonElement>('button')].find(
      (button) => button.textContent === '粗体'
    );
    expect(bold).toBeDefined();
    await act(async () => bold!.click());
    expect((await readDraft('ubb-format')).markdown).toBe('[b]AB[/b]' + movie + 'C');
  });

  it.each(['rich', 'source'] as const)('inserts a confirmed video at the %s reply cursor', async (mode) => {
    const movie = '[movie]https://example.invalid/a.mp4[/movie]';
    const { host, requestsFor, activateToolbarUpload, command, respondTo, readDraft, toolbarAction } =
      await mountYaohuo('AB', { mode });
    if (mode === 'rich') {
      const editor = editorDocument(host, '.yaohuo-ubb').editor;
      await act(async () => editor.commands.setTextSelection(2));
    } else {
      const view = sourceView(host);
      await act(async () => view.dispatch({ selection: { anchor: 1 } }));
    }
    await toolbarAction('upload-video');
    const upload = [...host.querySelectorAll<HTMLButtonElement>('button')].find((button) =>
      button.textContent?.startsWith('上传视频')
    );
    expect(upload).toBeDefined();
    await act(async () => upload!.click());
    const request = requestsFor('upload-video').at(-1);
    expect(request).toBeDefined();
    expect(request.payload.data).toEqual({ uploadId: expect.any(String) });
    await activateToolbarUpload(request);
    const uploadId = request.payload.data.uploadId;
    const feedback = (uploadId: string, label: string, fraction: number) =>
      command({ name: 'upload-feedback', documentEpoch: 0, uploadId, label, fraction, cancelable: true });
    await feedback(uploadId, '已发送 20%', 0.2);
    expect(host.querySelector('progress')?.value).toBe(0.2);
    expect(host.querySelector('.composer-image-upload button')?.textContent).toBe('取消上传');
    const cancel = host.querySelector('.composer-image-upload button');
    await feedback(uploadId, '等待服务器响应…', 1);
    expect(host.querySelector('.composer-image-upload button')).toBe(cancel);
    expect(host.querySelector('.composer-image-upload [role="status"]')?.textContent).toBe('等待服务器响应…');
    await feedback('previous', '已发送 10%', 0.1);
    expect(host.querySelector('progress')?.value).toBe(1);
    await respondTo(request, { result: { markdown: movie } });
    expect((await readDraft('ubb-upload')).markdown).toBe('A' + movie + 'B');
    expect(host.querySelector('.composer-image-upload')).toBeNull();
  });

  it.each(['rich', 'source'] as const)('keeps %s reply text visible while the Yaohuo tools are open', async (mode) => {
    const { host, posted, toolbarAction } = await mountYaohuo('保留正文', { mode });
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
      const notification = posted().findLast((entry) => entry.type === 'PANEL_CHANGED');
      expect(notification?.payload).toEqual({
        documentEpoch: 0,
        open: true,
        ...(expressions ? { layout: 'expression' } : {})
      });
      await act(async () => editor.querySelector<HTMLElement>('.ProseMirror, .cm-content')!.focus());
      expect(host.querySelector('.builder-panel')).toBeNull();
    }
  });

  it.each([
    {
      tool: '链接',
      address: 'https://example.invalid/page',
      markup: '[url=https://example.invalid/page]https://example.invalid/page[/url]',
      error: '请输入有效的链接地址'
    },
    {
      tool: '音频',
      address: 'https://example.invalid/a.mp3',
      markup: '[audio]https://example.invalid/a.mp3[/audio]',
      error: '请输入有效的音频地址'
    }
  ])('inserts the Yaohuo $tool from the floating reply form', async ({ tool, address, markup, error }) => {
    const { host, readDraft, toolbarAction } = await mountYaohuo('AB', { runtimeStyle: true });
    const editor = editorDocument(host, '.yaohuo-ubb').editor;
    await act(async () => editor.commands.setTextSelection(2));
    await toolbarAction('format');
    const { form, enter } = await openYaohuoTool(host, tool);
    expect(host.querySelector('.editor-pane.active')?.getAttribute('aria-hidden')).not.toBe('true');
    await enter(address, error);
    await submitForm(form);
    expect(host.querySelector('.builder-panel')).toBeNull();
    expect((await readDraft('yaohuo-floating-link')).markdown).toBe('A' + markup + 'B');
  });

  async function openYaohuoTool(host: HTMLElement, tool: string) {
    const panel = host.querySelector('.builder-panel')!;
    const actions = panel.querySelector('.yaohuo-panel-actions')!;
    expect(getComputedStyle(actions).display).not.toBe('none');
    const button = [...actions.querySelectorAll<HTMLButtonElement>('button')].find(
      (item) => item.textContent === tool
    )!;
    await act(async () => button.click());
    const form = panel.querySelector<HTMLFormElement>('form.yaohuo-link-fields')!;
    expect(form).toBeTruthy();
    const input = form.querySelector<HTMLInputElement>('input')!;
    const enter = async (value: string, error: string) => {
      await submitForm(form);
      expect(form.querySelector('[role="alert"]')?.textContent).toBe(error);
      await act(async () => setInputValue(input, value));
      expect(form.querySelector('[role="alert"]')).toBeNull();
    };
    return { form, button, input, enter };
  }

  it.each(['reply', 'create-topic'] as const)(
    'starts another Yaohuo %s link tool without the previous address or error',
    async (intentKind) => {
      const { host, toolbarAction } = await mountYaohuo('', { intentKind, runtimeStyle: true });
      await toolbarAction('format');
      const { button, input, form } = await openYaohuoTool(host, '链接');
      await act(async () => setInputValue(input, '旧地址'));
      await submitForm(form);
      expect(form.querySelector('[role="alert"]')?.textContent).toBe('请输入有效的链接地址');
      if (intentKind === 'reply') {
        expect(getComputedStyle(button.parentElement!).display).toBe('none');
        await clickButton(host, '.builder-panel button[aria-label="关闭"]');
        expect(host.querySelector('.builder-panel')).toBeNull();
        await toolbarAction('format');
      } else {
        expect(getComputedStyle(button.parentElement!).display).not.toBe('none');
        await act(async () => button.click());
        expect(host.querySelector<HTMLInputElement>('[aria-label="链接地址"]')!.value).toBe('旧地址');
      }
      const audio = await openYaohuoTool(host, '音频');
      expect(audio.input.getAttribute('aria-label')).toBe('音频地址');
      expect(audio.input.value).toBe('');
      expect(host.querySelector('[role="alert"]')).toBeNull();
    }
  );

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
      const { host, readDraft, toolbarAction } = await mountYaohuo(movie, { intentKind: 'create-topic' });
      const editor = editorDocument(host, '.yaohuo-ubb').editor;
      await act(async () => editor.commands.setNodeSelection(1));
      await toolbarAction('format');
      const { form, enter } = await openYaohuoTool(host, tool);
      await enter(value, error);
      await submitForm(form);
      expect((await readDraft('yaohuo-tool-beside-atom')).markdown).toBe(movie + markup);
    }
  );

  it.each([
    ['yaohuo', 'rich'],
    ['nodeseek', 'source'],
    ['linuxdo', 'rich']
  ] as const)(
    "cancels a '%s' '%s' reply upload once without adding upload feedback to the draft",
    async (site, mode) => {
      const { host, replyFor, requestsFor, send, command, respondTo } = await mountRuntime({
        site,
        mode,
        markdown: '原草稿'
      });
      const uploadId = 'cancel-local-upload';
      await command({ name: 'begin-image-upload', documentEpoch: 0, uploadId });
      await command({ name: 'upload-feedback', label: '正在上传…', documentEpoch: 0, uploadId, cancelable: true });
      const button = host.querySelector<HTMLButtonElement>('.composer-inline-upload button:not([hidden])')!;
      await act(async () => {
        button.click();
        button.click();
      });
      const cancels = requestsFor('cancel-upload');
      expect(cancels).toHaveLength(1);
      expect(cancels[0].payload.data).toEqual({ uploadId });
      expect(button.disabled).toBe(true);
      await respondTo(cancels[0]);
      await command({ name: 'finish-image-upload', documentEpoch: 0, uploadId });
      await send(snapshotMessage('cancel-upload-snapshot'));
      expect(host.querySelector('.composer-image-upload')).toBeNull();
      expect(replyFor('cancel-upload-snapshot')?.payload.snapshot.markdown).toBe('原草稿');
    }
  );

  it('updates the complete rich link around a caret', async () => {
    const { host, toolbarAction } = await mountRuntime({ markdown: '[abcdef](https://old.example/)' });
    const editor = editorDocument(host).editor;
    await act(async () => editor.commands.setTextSelection(4));
    await toolbarAction('link');
    const panel = host.querySelector<HTMLElement>('[aria-label="链接设置"]')!;
    const input = panel.querySelector<HTMLInputElement>('input[type="url"]')!;
    await act(async () => setInputValue(input!, 'https://new.example/'));
    await clickButton(panel, '[aria-label="应用链接"]');
    expect(editor.getMarkdown()).toBe('[abcdef](https://new.example/)');
  });

  it.each(['source', 'rich'] as const)('keeps the complete URL inserted by the %s link form', async (mode) => {
    const href = 'https://example.org/article)2';
    const { host, toolbarAction, readDraft } = await mountRuntime({ mode });
    await toolbarAction('link');
    const panel = host.querySelector<HTMLElement>('[aria-label="链接设置"]')!;
    await act(async () => setInputValue(panel.querySelector<HTMLInputElement>('input[type="url"]')!, href));
    await clickButton(panel, '[aria-label="应用链接"]');
    const saved = createMarkdownEditor((await readDraft('linked')).markdown);
    expect(saved.view.dom.querySelector('a')?.getAttribute('href')).toBe(href);
  });

  it('announces the first edit before scheduling an edit-topic autosave', async () => {
    const { host, postMessage, posted } = await mountSource('原文', { intentKind: 'edit-topic' });
    const source = sourceView(host);
    postMessage.mockClear();
    await changeSource(source, { from: 2, insert: '修改' });
    const messages = posted();
    expect(messages).toContainEqual(
      expect.objectContaining({ type: 'STATE_CHANGED', payload: expect.objectContaining({ revision: 1 }) })
    );
    expect(messages.some((message) => message.type === 'SNAPSHOT')).toBe(false);
  });

  it('inserts a source poll between independent paragraphs', async () => {
    const { host, requestsFor, respondTo, toolbarAction } = await mountSource('前后');
    const view = sourceView(host);
    await act(async () => view.dispatch({ selection: { anchor: 1 } }));
    await toolbarAction('poll');
    await respondTo(requestsFor('load-linuxdo-poll-capabilities').at(-1), { result: defaultPollCapabilities() });
    await clickButton(host, '[role="dialog"] button.primary');
    expect(view.state.doc.toString()).toMatch(/^前\n\n\[poll [\s\S]*\[\/poll\]\n\n后$/);
  });

  it('allows a zero minimum for number polls only', async () => {
    const { host, toolbarAction, requestsFor, respondTo, readDraft } = await mountSource('');
    await toolbarAction('poll');
    await respondTo(requestsFor('load-linuxdo-poll-capabilities').at(-1), { result: defaultPollCapabilities() });
    const panel = findDialog(host, 'LinuxDo 投票')!;
    await clickButton(panel, '[aria-label="展开高级设置"]');
    await clickButton(panel, '[aria-label="多选"]');
    const minimum = panel.querySelector<HTMLInputElement>('input[type="number"]')!;
    await act(async () => setInputValue(minimum, '0'));
    expect(minimum.validity.rangeUnderflow).toBe(true);
    await clickButton(panel, 'button.primary');
    expect(panel.textContent).toContain('最小值不正确');
    await clickButton(panel, '[aria-label="数字"]');
    expect(minimum.validity.valid).toBe(true);
    await clickButton(panel, 'button.primary');
    expect((await readDraft('numeric')).markdown).toContain('min=0 max=2');
  });

  it('preserves an explicit public poll setting when capabilities arrive', async () => {
    const { host, requestsFor, respondTo, toolbarAction } = await mountRuntime();
    await toolbarAction('poll');
    const panel = host.querySelector<HTMLElement>('[aria-label="LinuxDo 投票"]')!;
    await clickButton(panel, '[aria-label="展开高级设置"]');
    const visibility = [...panel.querySelectorAll('label')]
      .find((label) => label.textContent?.includes('投票公开性'))!
      .querySelector('select')!;
    expect(visibility.value).toBe('');
    await act(async () => {
      visibility.value = 'true';
      visibility.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(visibility.value).toBe('true');
    const request = requestsFor('load-linuxdo-poll-capabilities').at(-1);
    await respondTo(request, { result: defaultPollCapabilities() });
    expect(visibility.value).toBe('true');
  });

  it.each([
    { site: 'nodeseek', markdown: '😊' },
    { site: 'linuxdo', markdown: '\n\n[文件.txt|attachment](upload://abc123.txt)' },
    { site: 'yaohuo', markdown: '\r\n[img]https://example.invalid/a.png[/img]' }
  ] as const)('reports $site rich draft content and history after undo and redo', async ({ site, markdown }) => {
    const { posted, command, readDraft } = await mountRuntime({ site, markdown: ' \t' });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const state = () => posted().findLast((event) => event.type === 'STATE_CHANGED')?.payload;
    const edited = { isEmpty: false, canUndo: true, canRedo: false };
    expect(state()).toMatchObject({ isEmpty: true, canUndo: false, canRedo: false });
    await command({ name: 'insert-markdown', markdown });
    await advanceEditorTime(150);
    expect(state()).toMatchObject(edited);
    await command({ name: 'undo' });
    await advanceEditorTime(150);
    expect(state()).toMatchObject({ isEmpty: true, canUndo: false, canRedo: true });
    await command({ name: 'redo' });
    await advanceEditorTime(150);
    expect(state()).toMatchObject(edited);
    expect((await readDraft('redone')).markdown).toContain(markdown);
  });

  it('treats a NodeSeek poll marker as non-empty literal text in Yaohuo source', async () => {
    const markdown = nodeSeekPendingPollToken('abcdefgh');
    const { posted, readDraft } = await mountYaohuo(markdown, { mode: 'source' });
    expect(posted().findLast((event) => event.type === 'STATE_CHANGED')?.payload.isEmpty).toBe(false);
    expect(await readDraft('literal')).toMatchObject({ isEmpty: false, markdown });
  });

  it.each(['source', 'rich'] as const)('keeps a pending poll alone empty in %s status and snapshots', async (mode) => {
    const poll = publicNodeSeekPoll();
    const { posted, send } = await mountPoll(mode, poll);

    await send(snapshotMessage('poll-only'));
    expect(posted().findLast((e) => e.type === 'SNAPSHOT').payload.snapshot.isEmpty).toBe(true);
    expect(posted().findLast((e) => e.type === 'STATE_CHANGED').payload.isEmpty).toBe(true);
  });

  it.each([
    ['poll', 'NodeSeek 投票'],
    ['stardust', 'Stardust 收款卡片']
  ] as const)('keeps the %s form when a protected poll blocks insertion', async (action, title) => {
    const poll = publicNodeSeekPoll();
    const token = nodeSeekPendingPollToken(poll.localId);
    const { host, toolbarAction, readDraft } = await mountPoll('source', poll);
    const source = sourceView(host);
    await act(async () => source.dispatch({ selection: { anchor: 4 } }));
    await toolbarAction(action);
    const form = findDialog(host, title)!;
    if (action === 'poll') {
      vi.spyOn(await import('@/domain/forum/structuredComposer'), 'generateNodeSeekPendingPollId').mockReturnValueOnce(
        'failed_poll'
      );
      await submitNodeSeekPoll(host, '保留输入');
    } else await clickButton(form, 'button.primary');
    expect(findDialog(host, title)).not.toBeNull();
    expect(form.querySelector('.error')?.textContent).toContain('投票');
    expect(await readDraft('blocked')).toMatchObject({ markdown: token, pendingNodeSeekPolls: [poll] });
    await act(async () =>
      source.dispatch({ selection: { anchor: token.length, head: action === 'poll' ? 0 : token.length } })
    );
    await clickButton(form, 'button.primary');
    expect(findDialog(host, title)).toBeNull();
    const saved = await readDraft('inserted');
    if (action === 'poll') {
      expect(saved.markdown).not.toContain(token);
      expect(saved.pendingNodeSeekPolls).toMatchObject([{ title: '保留输入' }]);
      await changeSource(source, {
        from: source.state.doc.length,
        insert: '\n\n' + nodeSeekPendingPollToken('failed_poll')
      });
      expect((await readDraft('no-orphan')).validationIssues).toEqual([
        expect.objectContaining({ code: 'missing-poll-sidecar' })
      ]);
    } else expect(saved.markdown).toContain(token + '\n\nnsapp://stardust-receive?');
  });

  it('rejects an image insertion inside a protected source poll and accepts one at its boundary', async () => {
    const poll = publicNodeSeekPoll();
    const token = nodeSeekPendingPollToken(poll.localId);
    const { host, uploadCommand } = await mountPoll('source', poll, token);
    const view = sourceView(host);
    const image = '![图片](https://example.test/a.png)';
    for (const [pos, accepted] of [
      [4, false],
      [token.length, true]
    ] as const) {
      await act(async () => view.dispatch({ selection: { anchor: pos } }));
      const upload = { uploadId: 'pick-' + pos, documentEpoch: 0 };
      expect(await uploadCommand({ name: 'begin-image-upload', ...upload })).toBe(true);
      expect(await uploadCommand({ name: 'finish-image-upload', ...upload, markdown: image })).toBe(accepted);
      expect(view.state.doc.toString()).toBe(accepted ? token + image : token);
    }
  });

  it.each(casePairs(['rich', 'source'], ['close', 'send', 'create-topic', 'edit-topic']))(
    "captures the last queued '%s' edit synchronously on '%s' (WRITE-01)",
    async (mode, action) => {
      const intentKind = action === 'close' || action === 'send' ? 'reply' : action;
      const { host, replyFor } = await mountRuntime({ mode, intentKind, markdown: '草稿', documentEpoch: 7 });
      const text = host.querySelector(mode === 'rich' ? '.composer-document p' : '.cm-line')!.firstChild as Text;
      const request =
        action === 'send'
          ? submissionMessage('last-edit')
          : action === 'close'
            ? { type: 'REQUEST_SNAPSHOT', payload: { requestId: 'last-edit', closeDocumentEpoch: 7 } }
            : snapshotMessage('last-edit');
      await act(async () => {
        text.appendData('，新输入𠮷');
        dispatchHostMessage(request);
        const reply = replyFor('last-edit');
        expect(reply).toMatchObject({
          type: 'SNAPSHOT',
          payload: { documentEpoch: 7, snapshot: { markdown: '草稿，新输入𠮷', revision: 1, mode } }
        });
      });
    }
  );

  it.each(['rich', 'source'] as const)(
    'waits for %s composition before locking the submitted text (WRITE-01)',
    async (mode) => {
      const { host, send, replyFor, command, readDraft } = await mountRuntime({
        mode,
        markdown: '草稿',
        documentEpoch: 7
      });
      const { input, commit } = await startComposition(host, mode);
      await send(submissionMessage('send'));
      expect(replyFor('send')).toBeUndefined();
      await commit();
      await vi.waitFor(() => expect(replyFor('send')?.payload.snapshot).toMatchObject({ markdown: '草稿拼', mode }));
      expect(input.getAttribute('contenteditable')).toBe('false');
      await command({ name: 'insert-markdown', markdown: '迟到' });
      expect((await readDraft('pending')).markdown).toBe('草稿拼');
      const release = (requestId: string) =>
        send({ type: 'RELEASE_SUBMISSION', payload: { requestId, documentEpoch: 7 } });
      await release('previous');
      expect(input.getAttribute('contenteditable')).toBe('false');
      await release('send');
      expect(input.getAttribute('contenteditable')).toBe('true');
      await command({ name: 'insert-markdown', markdown: '可继续' });
      expect((await readDraft('retry')).markdown).toContain('可继续');
    }
  );

  it.each(['timeout', 'cancel', 'replace'] as const)(
    'never submits or locks a late composition after %s (WRITE-01)',
    async (exit) => {
      const { host, send, replyFor, readDraft } = await mountRuntime({ markdown: '原稿', documentEpoch: 7 });
      const input = host.querySelector<HTMLElement>('.composer-document')!;
      await act(async () => {
        input.focus();
        input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '拼' }));
      });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
      await send(submissionMessage('pending'));
      if (exit === 'timeout') {
        await advanceEditorTime(599);
        expect(replyFor('pending')).toBeUndefined();
        await advanceEditorTime(1);
        expect(replyFor('pending')).toMatchObject({ type: 'ERROR', payload: { code: 'submit-snapshot-unavailable' } });
      }
      if (exit === 'replace') await send(initMessage({ documentEpoch: 8, markdown: '新草稿' }));
      else await send({ type: 'RELEASE_SUBMISSION', payload: { requestId: 'pending', documentEpoch: 7 } });
      await act(async () => {
        input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '拼' }));
        await vi.advanceTimersByTimeAsync(650);
      });
      expect(replyFor('pending', 'SNAPSHOT')).toBeUndefined();
      expect(input.getAttribute('contenteditable')).toBe('true');
      expect((await readDraft('after')).markdown).toBe(exit === 'replace' ? '新草稿' : '原稿');
    }
  );

  it.each(['rich', 'source'] as const)(
    'hands off a closing %s snapshot when composition commits in its own epoch',
    async (mode) => {
      const { host, replyFor, send } = await mountRuntime({ mode, markdown: '草稿', documentEpoch: 7 });
      const { commit } = await startComposition(host, mode);
      const close = (requestId: string, closeDocumentEpoch: number) =>
        send({ type: 'REQUEST_SNAPSHOT', payload: { requestId, closeDocumentEpoch } });
      await close('in-composition', 7);
      expect(replyFor('in-composition')).toBeUndefined();
      await commit();
      await vi.waitFor(() =>
        expect(replyFor('in-composition')).toMatchObject({
          type: 'SNAPSHOT',
          payload: { documentEpoch: 7, snapshot: { markdown: '草稿拼', mode } }
        })
      );
      await close('old-document', 6);
      expect(replyFor('old-document')).toMatchObject({
        type: 'ERROR',
        payload: { documentEpoch: 6, code: 'close-snapshot-unavailable' }
      });
      await close('committed', 7);
      expect(replyFor('committed')).toMatchObject({
        type: 'SNAPSHOT',
        payload: { documentEpoch: 7, snapshot: { markdown: '草稿拼', revision: 1, mode } }
      });
    }
  );
  it('answers a close request before the first INIT', async () => {
    const { posted, send } = await mountRuntime({ initialize: false });
    await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'early-close', closeDocumentEpoch: 1 } });
    expect(posted()).toContainEqual({
      type: 'ERROR',
      payload: expect.objectContaining({
        requestId: 'early-close',
        documentEpoch: 1,
        code: 'close-snapshot-unavailable'
      })
    });
  });
  it('hands off the first and last rich-text character while its placeholder follows the document', async () => {
    const { host, replyFor } = await mountRuntime({ markdown: '', documentEpoch: 7 });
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
        dispatchHostMessage(request);
        const reply = replyFor(requestId);
        expect(reply).toMatchObject({
          type: 'SNAPSHOT',
          payload: { snapshot: { markdown, revision, isEmpty: !markdown } }
        });
        expect(input.dataset.empty).toBe(String(!markdown));
      });
    }
  });

  it('hydrates rich images only when entering rich mode from an initial source draft', async () => {
    const url = 'https://example.com/image.png';
    const { host, send } = await mountSource('![正文图片](' + url + ')');
    expect(host.querySelector('.editor-pane img')).toBeNull();
    await send(modeMessage('rich'));
    expect(host.querySelector('.editor-pane img')?.getAttribute('src')).toBe(url);
  });

  it('captures the selected poll before the keyboard handoff and starts a fresh form on reactivation', async () => {
    const poll = publicNodeSeekPoll();
    const { host, command, respondTo, requestsFor, toolbarAction, readDraft } = await mountPoll(
      'rich',
      poll,
      nodeSeekPendingPollToken(poll.localId) + '\n\n正文'
    );
    const { editor } = editorDocument(host);
    await act(async () => editor.commands.setNodeSelection(0));
    await command({ name: 'toolbar-action', documentEpoch: 0, action: 'poll' });
    await act(async () => editor.commands.setTextSelection(editor.state.doc.content.size - 1));
    await respondTo(requestsFor('prepare-panel')[0]);
    const title = () => host.querySelector<HTMLInputElement>('input[aria-label="投票标题"]')!;
    expect(title().value).toBe(poll.title);
    await act(async () => setInputValue(title(), '暂未保存'));
    await toolbarAction('poll');
    expect(title().value).toBe('');
    expect((await readDraft('reactivated')).pendingNodeSeekPolls).toEqual([poll]);
  });

  it('updates the receive tool for the current member and ignores a stale document message', async () => {
    const { host, posted, send, toolbarAction, readDraft } = await mountSource('账号切换时保留', {
      site: 'nodeseek',
      documentEpoch: 7,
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
    await send(snapshotMessage('member-change'));
    expect(posted().findLast((entry) => entry.type === 'SNAPSHOT')?.payload.snapshot.markdown).toBe('账号切换时保留');
    const save = host.querySelector<HTMLButtonElement>('[aria-label="Stardust 收款卡片"] .primary')!;
    await act(async () => save.click());
    expect(host.textContent).toContain('当前 NodeSeek 账号尚未确认');
    await act(async () => {
      dispatchHostMessage({ type: 'SET_NODESEEK_MEMBER', payload: { documentEpoch: 7, memberId: '126' } });
      save.click();
    });
    expect((await readDraft('confirmed-member')).markdown).toContain('nsapp://stardust-receive?member_id=126&');
  });

  it('preserves nested task items and checked states in editable Markdown', async () => {
    const { host } = await mountRuntime({ site: 'nodeseek', markdown: '- [ ] parent\n  - [x] child' });
    const editor = editorDocument(host).editor;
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
    const { host, send } = await mountSource(markdown);
    await send(modeMessage('rich'));
    const editor = editorDocument(host).editor;
    const doc = editor.state.doc;
    expect(doc.child(0).type.name).toBe('orderedList');
    expect(doc.child(0).attrs).toMatchObject({ type: 'i', start: 4 });
    expect(doc.child(0).firstChild!.lastChild!.attrs).toMatchObject({ type: 'a', start: 1 });
    expect(doc.child(1).type.name).toBe('table');
    expect(doc.child(1).lastChild!.textContent).toBe('12');
    expect(doc.child(2).attrs).toMatchObject({ type: 'A', start: 27 });
  });

  it.each([
    ['1.', '   '],
    ['iv.', '    '],
    ['1. outer\n   a.', '      ']
  ])(
    '[WRITE-05] keeps a diagram and the next spoiler separate in an ordered list after editing and reopening (#%#)',
    async (marker, indent) => {
      const blocks = ['```mermaid', 'graph TD', '1. item', '  ```', '[spoiler]hidden[/spoiler]']
        .map((line) => indent + line)
        .join('\n');
      const markdown = ['intro', '', marker + ' first', indent + 'second', blocks, '', 'END'].join('\n');
      const options = { intentKind: 'create-topic', documentEpoch: 7 } as const;
      const { host, send, readDraft, replyFor } = await mountSource(markdown, options);
      await send(modeMessage('rich'));
      const doc = editorDocument(host);
      expect(doc.querySelector('li .private-mermaid')).not.toBeNull();
      expect(doc.querySelector('li .private-spoiler')).not.toBeNull();
      await send(modeMessage('source'));
      await changeSource(sourceView(host), { from: 0, insert: '新增' });
      await send(modeMessage('rich'));
      const draft = await readDraft('draft');
      await send(initMessage({ ...options, markdown: draft.markdown }));
      expect(doc.querySelector('li .private-mermaid')).not.toBeNull();
      expect(doc.querySelector('li .private-spoiler')).not.toBeNull();
      expect(doc.querySelector('li p br')?.parentElement?.textContent).toBe('firstsecond');
      expect(doc.textContent).not.toContain('hidden');
      await send(submissionMessage('submit'));
      const submitted = replyFor('submit', 'SNAPSHOT').payload.snapshot;
      expect(submitted.markdown).toContain('新增intro');
      expect(submitted.markdown).toContain(blocks);
      expect(submitted.markdown).toBe(draft.markdown);
    }
  );

  it.each(['1. text\n   ', '1. '])('[WRITE-05] keeps list markers inside fenced code after %j', async (start) => {
    const markdown = start + '```markdown\n   1. item\n   ```\n   [spoiler]hidden[/spoiler]';
    const { host, readDraft, send } = await mountSource(markdown);
    await send(modeMessage('rich'));
    const doc = editorDocument(host);
    expect(doc.querySelector('li pre code')?.textContent).toBe('1. item');
    expect(doc.querySelector('li .private-spoiler')).not.toBeNull();
    expect(doc.textContent).not.toContain('hidden');
    await send(initMessage({ markdown: (await readDraft('draft')).markdown }));
    expect(doc.querySelector('li pre code')?.textContent).toBe('1. item');
    expect(doc.querySelector('li .private-spoiler')).not.toBeNull();
  });

  it.each([
    '[spoiler][答案](https://example.org)[/spoiler]',
    '[details=展开][链接](https://example.org)[/details]',
    '[spoiler](答案)[/spoiler]'
  ])('preserves a paired block starting with a link or parentheses across mode switches: %s', async (markdown) => {
    const { send, readDraft } = await mountSource(markdown, { site: 'linuxdo' });
    await send(modeMessage('rich'));
    const rich = await readDraft('rich');
    expect(rich.markdown.trim()).toBe(markdown);
    expect(rich.validationIssues).toEqual([]);
    await send(modeMessage('source'));
    expect((await readDraft('back')).markdown.trim()).toBe(markdown);
  });

  it.each(['[答案](https://example.org)', '(答案)'])(
    'hides a spoiler starting with %s and preserves the rest of its line across mode switches (WRITE-05)',
    async (answer) => {
      const block = `[spoiler]${answer}[/spoiler]`;
      const markdown = block + ' 后文';
      const { host, send, readDraft } = await mountSource(markdown, { site: 'linuxdo' });
      await send(modeMessage('rich'));
      const editor = editorDocument(host).editor;
      expect(editor.view.dom.textContent).not.toContain('答案');
      expect(editor.view.dom.textContent).toContain('后文');
      expect(editor.state.doc.firstChild?.attrs).toMatchObject({ kind: 'spoiler', raw: block });
      expect((await readDraft('rich')).markdown).toBe(markdown);
      await act(async () =>
        editor.view.dispatch(editor.state.tr.insertText('续写', editor.state.doc.content.size - 1))
      );
      await send(modeMessage('source'));
      expect((await readDraft('back')).markdown).toBe(markdown + '续写');
    }
  );

  it('keeps a block that interrupts a paragraph intact across blank lines when leaving source mode', async () => {
    const details = '[details=标题]首段\n\n第二段[/details]';
    const { host, send } = await mountRuntime({
      mode: 'source',
      markdown: ['前一段', '第一行\n第二行' + details + '后文', '[^注]: 内容', '结尾'].join('\n\n')
    });
    await send(modeMessage('rich'));
    const editor = editorDocument(host).editor;
    const nodes = editor.getJSON().content!;
    expect(nodes.map((node) => node.type)).toEqual([
      'paragraph',
      'paragraph',
      'forumPrivateBlock',
      'paragraph',
      'linuxdoFootnoteDefinition',
      'paragraph'
    ]);
    expect(nodes[2]?.attrs?.raw).toBe(details);
    expect(nodes[3]?.content).toEqual([{ type: 'text', text: '后文' }]);
    expect(nodes[4]?.attrs?.label).toBe('注');
  });

  it('switches an edited long source draft without searching or splitting the entire tail per paragraph', async () => {
    const paragraphs = Array.from({ length: 128 }, (_, n) =>
      `段落 ${n} ${'普通正文 Mixed İ 😀 '.repeat(18)}`.trimEnd()
    );
    const markdown = paragraphs.join('\n\n');
    const lastParagraph = paragraphs[paragraphs.length - 1];
    const { host, send } = await mountSource(markdown, { site: 'nodeseek', waitForFrame: false });
    const source = sourceView(host);
    await changeSource(source, { from: 0, insert: '新增' });
    const split = vi.spyOn(String.prototype, 'split');
    const search = vi.spyOn(String.prototype, 'search');
    let splitCharacters = 0;
    let searchCharacters = 0;
    try {
      await send(modeMessage('rich'));
      for (const [i, args] of split.mock.calls.entries()) {
        const separator: unknown = args[0];
        const text = String(split.mock.contexts[i]);
        if (separator === '\n' && args[1] === undefined && text.includes(lastParagraph)) splitCharacters += text.length;
      }
      for (const input of search.mock.contexts) {
        const text = String(input);
        if (text.includes(lastParagraph)) searchCharacters += text.length;
      }
    } finally {
      search.mockRestore();
      split.mockRestore();
    }
    const editor = editorDocument(host).editor;
    expect(editor.getMarkdown()).toBe(`新增${markdown}`);
    expect(splitCharacters).toBeLessThan(markdown.length * 12);
    expect(searchCharacters).toBeLessThan(markdown.length * 12);
  });

  it('keeps late edits in an inactive pane out of the body and its revision (WRITE-01)', async () => {
    const { host, send, readDraft } = await mountRuntime({ site: 'nodeseek', markdown: '原文' });
    const rich = editorDocument(host).editor;
    await send(modeMessage('source'));
    const source = sourceView(host);
    await act(async () => {
      rich.commands.insertContent('迟到富文本');
      source.dispatch({ changes: { from: source.state.doc.length, insert: '续写' } });
    });
    const body = { markdown: '原文续写', revision: 1 };
    expect(await readDraft('source-edit')).toMatchObject({ ...body, mode: 'source' });
    await send(modeMessage('rich'));
    await changeSource(source, { from: 0, insert: '迟到源码' });
    expect(await readDraft('rich-edit')).toMatchObject({ ...body, mode: 'rich' });
    await send(modeMessage('source'));
    expect(await readDraft('round-trip')).toMatchObject({ ...body, mode: 'source' });
  });

  it('does not reserialize unchanged rich text for each snapshot or upload anchor', async () => {
    const { host, readDraft, command, send } = await mountRuntime({
      markdown: '**保留正文**\n\n![图](https://example.com/image.png)',
      documentEpoch: 7
    });
    const editor = editorDocument(host).editor;
    const serialize = vi.spyOn(editor, 'getMarkdown');
    const initial = await readDraft('initial');
    expect(initial).toMatchObject({ revision: 0, mode: 'rich', validationIssues: [] });
    expect(await readDraft('repeated')).toEqual(initial);
    await act(async () => editor.commands.setTextSelection({ from: 1, to: 3 }));
    await command({ name: 'begin-image-upload', documentEpoch: 7, uploadId: 'cached' });
    expect(await readDraft('upload-anchor')).toEqual(initial);
    await command({ name: 'finish-image-upload', documentEpoch: 7, uploadId: 'cached' });
    expect(await readDraft('upload-canceled')).toEqual(initial);
    expect(serialize.mock.calls.length).toBeLessThanOrEqual(1);
    serialize.mockClear();

    await act(async () => editor.view.dispatch(editor.state.tr.insertText('新增', 1)));
    const edited = await readDraft('edited');
    expect(edited).toMatchObject({ revision: 1, markdown: expect.stringContaining('新增') });
    expect(await readDraft('edited-repeated')).toEqual(edited);
    expect(serialize.mock.calls.length).toBeLessThanOrEqual(1);
    serialize.mockClear();
    await command({ name: 'undo' });
    expect((await readDraft('undo')).markdown).toBe(initial.markdown);

    await command({ name: 'redo' });
    expect((await readDraft('redo')).markdown).toBe(edited.markdown);
    await send(initMessage({ documentEpoch: 8, markdown: '替换文档' }));
    expect(await readDraft('initialized')).toMatchObject({ revision: 0, markdown: '替换文档' });
  });

  it('edits and undoes a paragraph without scanning all other paragraphs', async () => {
    const paragraphs = 128;
    const markdown = [
      '开头正文',
      ...Array.from({ length: paragraphs }, (_, index) => `普通段落 ${index}`),
      '# 标题',
      '| 名称 | 数量 |\n| --- | --- |\n| 原文 | 2 |'
    ].join('\n\n');
    const { host, command } = await mountRuntime({ markdown });
    const editor = editorDocument(host).editor;
    const beforeMarkdown = editor.getMarkdown();
    let visitedNodes = 0;
    const nodesBetween = ProseMirrorNode.prototype.nodesBetween;
    const scan = vi.spyOn(ProseMirrorNode.prototype, 'nodesBetween').mockImplementation(function (
      this: ProseMirrorNode,
      from,
      to,
      visit,
      start
    ) {
      if (this.type.name !== 'doc') return nodesBetween.call(this, from, to, visit, start);
      return nodesBetween.call(
        this,
        from,
        to,
        (node, position, parent, index) => {
          visitedNodes += 1;
          return visit(node, position, parent, index);
        },
        start
      );
    });
    try {
      await act(async () => editor.view.dispatch(editor.state.tr.insertText('新增', 2)));
    } finally {
      scan.mockRestore();
    }
    expect(editor.getMarkdown()).toBe(beforeMarkdown.replace('开头正文', '开新增头正文'));
    expect(visitedNodes).toBeLessThan(paragraphs);
    await command({ name: 'undo' });
    expect(editor.getMarkdown()).toBe(beforeMarkdown);
  });

  it('blocks rich text mutations during sending and unlocks on a replacement document', async () => {
    const { host, send, command, readDraft } = await mountRuntime({ markdown: '已发送', documentEpoch: 3 });
    await send(submissionMessage('settle', 3));
    expect(host.querySelector('.ProseMirror')?.getAttribute('contenteditable')).toBe('false');
    await command({ name: 'insert-markdown', markdown: '迟到写入' });
    const reply = await readDraft('locked');
    expect(reply).toMatchObject({ revision: 0, markdown: '已发送' });
    await send(initMessage({ documentEpoch: 4 }));
    expect(host.querySelector('.ProseMirror')?.getAttribute('contenteditable')).toBe('true');
    await command({ name: 'insert-markdown', markdown: '新文档' });
    const replacement = await readDraft('replacement');
    expect(replacement.markdown).toBe('新文档');
  });

  it.each(['linuxdo', 'nodeseek'] as const)(
    'edits ordinary %s source text without materializing the unchanged document',
    async (site) => {
      let markdown = `## 标题\n\n${'普通正文，保留 Markdown 格式。\n'.repeat(128)}`;
      if (site === 'nodeseek') markdown += `\n${nodeSeekPendingPollToken('source_guard')}`;
      const { host, readDraft } = await mountSource(markdown, { site });
      const source = sourceView(host);
      // CodeMirror also routes toString() through sliceString(0), including on transaction.newDoc.
      const prototype = Object.getPrototypeOf(source.state.doc) as typeof source.state.doc;
      const read = vi.spyOn(prototype, 'sliceString');
      try {
        for (const inserted of ['甲', '乙', '丙']) {
          const from = Math.floor(markdown.length / 2);
          const previous = source.state.doc;
          await changeSource(source, { from, insert: inserted });
          const current = source.state.doc;
          const wholeDocumentReads = read.mock.calls.filter(([start, end], index) => {
            const doc = read.mock.contexts[index];
            const length = doc === previous ? previous.length : doc === current ? current.length : undefined;
            return length !== undefined && start <= 0 && (end ?? length) >= length;
          });
          expect(wholeDocumentReads).toHaveLength(0);
          read.mockClear();
          markdown = markdown.slice(0, from) + inserted + markdown.slice(from);
        }
      } finally {
        read.mockRestore();
      }
      const reply = await readDraft('ordinary-source-edits');
      expect(reply).toMatchObject({ markdown, mode: 'source', revision: 3 });
    }
  );

  it.each([nodeSeekPendingPollToken('source_guard'), 'nsapp://vote?id=12345'])(
    'keeps source poll protection correct after edits, insertion and removal for %s',
    async (token) => {
      const prefix = '## 标题\n\n开头\n\n';
      let markdown = `${prefix}${token}\n\n结尾`;
      const { host, readDraft } = await mountSource(markdown, { site: 'nodeseek' });
      const source = sourceView(host);
      const dispatch = (from: number, to: number, insert = '') => changeSource(source, { from, to, insert });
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
      expect((await readDraft('protected-source-edits')).markdown).toBe(markdown);
    }
  );

  it.each([
    ['a trimmed poll ID across lines', '<!-- wz:nodeseek-poll: \nsource_guard\n -->'],
    [
      'an unfinished prefix before another poll',
      `<!-- wz:nodeseek-poll:unfinished\n\n${nodeSeekPendingPollToken('source_guard')}`
    ]
  ] as const)('preserves source protection for %s', async (_label, initial) => {
    let markdown = `## 标题\n\n${initial}`;
    const { host, readDraft } = await mountSource(markdown, { site: 'nodeseek' });
    const source = sourceView(host);
    await changeSource(source, { from: 0, insert: '前缀\n' });
    markdown = `前缀\n${markdown}`;
    const inside = markdown.lastIndexOf('source_guard');
    await changeSource(source, { from: inside, to: inside + 1 });
    expect(source.state.doc.toString()).toBe(markdown);
    expect((await readDraft('unusual-source-poll')).markdown).toBe(markdown);
  });

  it('protects a poll formed by disjoint source changes and releases two removed poll ranges', async () => {
    const local = nodeSeekPendingPollToken('source_guard');
    let markdown = `nsapp://vote?\nid=12345\n\n普通正文\n\n${local}`;
    const { host, readDraft } = await mountSource(markdown, { site: 'nodeseek' });
    const source = sourceView(host);
    const newline = markdown.indexOf('\n');
    const ordinary = markdown.indexOf('普通正文');
    await changeSource(source, [
      { from: newline, to: newline + 1 },
      { from: ordinary, to: ordinary, insert: '新前缀' }
    ]);
    markdown = markdown.replace('vote?\nid=', 'vote?id=').replace('普通正文', '新前缀普通正文');
    const digit = markdown.indexOf('12345');
    const localStart = markdown.indexOf(local);
    for (const from of [digit, localStart + 2]) {
      await changeSource(source, { from, to: from + 1 });
      expect(source.state.doc.toString()).toBe(markdown);
    }

    const remote = 'nsapp://vote?id=12345';
    await changeSource(source, [
      { from: 0, to: remote.length, insert: '前文' },
      { from: localStart, to: localStart + local.length, insert: '后文' }
    ]);
    markdown = markdown.replace(remote, '前文').replace(local, '后文');
    await changeSource(source, { from: 1, to: 2, insert: '言' });
    markdown = `前言${markdown.slice(2)}`;
    expect((await readDraft('disjoint-source-edits')).markdown).toBe(markdown);
  });

  it('returns a request error for oversized source text and recovers after editing', async () => {
    const { host, posted, send } = await mountSource('正文', { intentKind: 'edit-reply', documentEpoch: 7 });
    const source = sourceView(host);
    await changeSource(source, {
      from: 0,
      to: source.state.doc.length,
      insert: 'a'.repeat(MAX_COMPOSER_MARKDOWN_LENGTH + 1)
    });
    await send(snapshotMessage('oversized'));

    const error = posted().findLast((reply) => reply.payload.requestId === 'oversized');
    expect(error).toEqual({
      type: 'ERROR',
      payload: { documentEpoch: 7, requestId: 'oversized', revision: 1, code: 'too-long', message: '正文超过允许长度' }
    });
    expect(composerEditorMessageSchema.safeParse(error).success).toBe(true);
    expect(source.state.doc.length).toBe(MAX_COMPOSER_MARKDOWN_LENGTH + 1);
    await send({ type: 'REQUEST_EDIT_RECOVERY', payload: { requestId: 'stale-edit', documentEpoch: 6 } });
    expect(posted().filter((reply) => reply.type === 'EDIT_RECOVERY')).toHaveLength(0);
    await send({ type: 'REQUEST_EDIT_RECOVERY', payload: { requestId: 'edit-copy', documentEpoch: 7 } });
    const parts = posted().filter((reply) => reply.type === 'EDIT_RECOVERY' && reply.payload.requestId === 'edit-copy');
    expect(parts.map((part) => part.payload.text).join('').length).toBe(MAX_COMPOSER_MARKDOWN_LENGTH + 1);
    expect(parts.map((part) => part.payload.text).join('') === source.state.doc.toString()).toBe(true);
    expect(parts.every((part) => composerEditorMessageSchema.safeParse(part).success)).toBe(true);
    await changeSource(source, { from: 0, to: source.state.doc.length, insert: '修正后的正文' });
    await send(snapshotMessage('recovered'));
    const recovered = posted().findLast((reply) => reply.payload.requestId === 'recovered');
    expect(composerEditorMessageSchema.safeParse(recovered).success).toBe(true);
    expect(recovered.payload.snapshot.markdown).toBe('修正后的正文');
  });

  it('keeps the source draft readable while correcting oversized NodeSeek poll fields (WRITE-05)', async () => {
    const { host, requestSnapshot, toolbarAction } = await mountSource('保留正文', { site: 'nodeseek' });
    const title = '题'.repeat(500);
    const option = '选'.repeat(500);
    await toolbarAction('poll');
    const panel = findDialog(host, 'NodeSeek 投票')!;
    const firstOption = panel.querySelector<HTMLInputElement>('input[aria-label="投票选项 1"]')!;
    await submitNodeSeekPoll(host, title + '长');
    expect(panel.querySelector('.error')?.textContent).toContain('标题最多 500');
    await act(async () => setInputValue(firstOption, option + '长'));
    await submitNodeSeekPoll(host, title);
    expect(panel.querySelector('.error')?.textContent).toContain('选项最多 500');
    const original = await requestSnapshot('before-correction');
    expect(composerEditorMessageSchema.safeParse(original).success).toBe(true);
    expect(original.payload.snapshot).toMatchObject({ markdown: '保留正文', pendingNodeSeekPolls: [] });

    await act(async () => setInputValue(firstOption, option));
    await clickButton(panel, '.primary');
    const corrected = await requestSnapshot('after-correction');
    expect(composerEditorMessageSchema.safeParse(corrected).success).toBe(true);
    expect(corrected.payload.snapshot.markdown).toContain('保留正文');
    expect(corrected.payload.snapshot.pendingNodeSeekPolls).toMatchObject([{ title, options: [option, '选项二'] }]);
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
    const { host, posted, send, requestSnapshot, toolbarAction } = await mountSource(
      pendingNodeSeekPolls.map((poll) => nodeSeekPendingPollToken(poll.localId)).join('\n\n'),
      { site: 'nodeseek', intentKind: 'edit-reply', pendingNodeSeekPolls }
    );
    await toolbarAction('poll');
    await submitNodeSeekPoll(host, '新增投票');
    const error = await requestSnapshot('too-many-polls');
    expect(error.type).toBe('ERROR');
    expect(error.payload).toMatchObject({ code: 'too-many-polls', message: '本地投票超过允许数量' });
    await send({ type: 'REQUEST_EDIT_RECOVERY', payload: { requestId: 'poll-copy', documentEpoch: 0 } });
    const recoveredPolls = posted()
      .filter((reply) => reply.type === 'EDIT_RECOVERY' && reply.payload.requestId === 'poll-copy')
      .map((reply) => reply.payload.text)
      .join('');
    expectIncludes(recoveredPolls, '新增投票', '投票 19');
    expect(composerEditorMessageSchema.safeParse(error).success).toBe(true);
    expect(
      sourceView(host)
        .state.doc.toString()
        .match(/wz:nodeseek-poll:/g)
    ).toHaveLength(21);
  });

  it('bounds missing poll diagnostics without rejecting or truncating the draft snapshot', async () => {
    const markdown = Array.from({ length: 101 }, (_, i) => nodeSeekPendingPollToken(`missing_${i}`)).join('\n');
    const { requestSnapshot } = await mountSource(markdown, { site: 'nodeseek' });
    const reply = await requestSnapshot('many-errors');
    expect(composerEditorMessageSchema.safeParse(reply).success).toBe(true);
    expect(reply.payload.snapshot.markdown.trim()).toBe(markdown.trim());
    expect(reply.payload.snapshot.validationIssues).toHaveLength(100);
    expect(reply.payload.snapshot.validationIssues.at(-1)?.from).toBe(
      markdown.indexOf(nodeSeekPendingPollToken('missing_99'))
    );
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
    const { requestSnapshot } = await mountPoll(mode, poll, markdown);
    const reply = await requestSnapshot('repeated-polls');
    expect(composerEditorMessageSchema.safeParse(reply).success).toBe(true);
    expect(reply.payload.snapshot.pendingNodeSeekPolls).toEqual([poll]);
    expect(reply.payload.snapshot.markdown.trim()).toBe(markdown.trim());
  });

  it('locks only the current source document and requires the matching release', async () => {
    const { host, replyFor, send } = await mountSource('已发送', { documentEpoch: 7, waitForFrame: false });
    const source = sourceView(host);
    await changeSource(source, { from: source.state.doc.length, insert: '后续输入' });
    await send(submissionMessage('old', 6));
    const old = replyFor('old');
    expect(old).toMatchObject({ type: 'ERROR', payload: { documentEpoch: 6, code: 'submit-snapshot-unavailable' } });
    await changeSource(source, { from: source.state.doc.length, insert: '仍可输入' });
    expect(source.state.doc.toString()).toBe('已发送后续输入仍可输入');
    await send(submissionMessage('current', 7));
    const current = replyFor('current');
    expect(current.payload.snapshot.revision).toBe(2);
    await changeSource(source, { from: source.state.doc.length, insert: '结算期间' });
    expect(source.state.doc.toString()).toBe('已发送后续输入仍可输入');
    expect(host.querySelector('.source-pane')?.classList.contains('active')).toBe(true);
    await send(readOnlyMessage(false));
    expect(source.contentDOM.getAttribute('contenteditable')).toBe('false');
    await send({ type: 'RELEASE_SUBMISSION', payload: { requestId: 'current', documentEpoch: 7 } });
    await changeSource(source, { from: source.state.doc.length, insert: '恢复输入' });
    expect(source.state.doc.toString()).toBe('已发送后续输入仍可输入恢复输入');
  });

  it.each(casePairs(['rich', 'source'], ['close', 'read-only']))(
    "keeps the new '%s' focus when '%s' and reopening occur before the next frame",
    async (mode, reason) => {
      const { host, send, command } = await mountRuntime({ mode, markdown: '保留正文', waitForFrame: false });
      const input = host.querySelector<HTMLElement>(mode === 'rich' ? '.ProseMirror' : '.cm-content')!;
      await act(async () => input.focus());
      expect(document.activeElement).toBe(input);
      const frames = captureFrames();
      try {
        if (reason === 'close') await command({ name: 'blur' });
        else {
          await send(readOnlyMessage(true));
          await send(readOnlyMessage(false));
        }
        await command({ name: 'focus' });
        await act(async () => frames.flush());
      } finally {
        frames.restore();
      }
      expect(document.activeElement).toBe(input);
      expect(input.textContent).toBe('保留正文');
    }
  );

  it('labels only the active editor for the current topic or reply', async () => {
    const { host, send } = await mountRuntime({ intentKind: 'create-topic', markdown: '正文' });
    const rich = host.querySelector<HTMLElement>('.ProseMirror')!;
    expect(rich.getAttribute('aria-label')).toBe('主题正文富文本编辑器');
    await send(modeMessage('source'));
    const source = sourceView(host).contentDOM;
    expect(source.getAttribute('aria-label')).toBe('主题正文源码编辑器');
    expect(source.getAttribute('role')).toBe('textbox');
    expect(source.getAttribute('aria-multiline')).toBe('true');
    expect(rich.closest('[aria-hidden="true"]')).not.toBeNull();
    await send(initMessage({ documentEpoch: 1, intentKind: 'reply', mode: 'source' }));
    const next = sourceView(host);
    expect(next.contentDOM.getAttribute('aria-label')).toBe('回复正文源码编辑器');
    expect(next.contentDOM.closest('[aria-hidden="true"]')).toBeNull();
    expect(next.state.doc.toString()).toBe('');
  });

  it.each(['rich', 'source'] as const)(
    'awaits prepare-panel before blurring or opening the %s link form',
    async (mode) => {
      const { host, postMessage, posted, requestsFor, command, respondTo } = await mountRuntime({
        documentEpoch: 7,
        mode,
        markdown: '保留选区'
      });
      const input = host.querySelector<HTMLElement>(mode === 'rich' ? '.ProseMirror' : '.cm-content')!;
      await act(async () => input.focus());
      const blur = vi.spyOn(input, 'blur');
      postMessage.mockClear();
      await command({ name: 'toolbar-action', documentEpoch: 7, action: 'link' });
      expect(blur).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(input);
      expect(host.querySelector('[aria-label="链接设置"]')).toBeNull();
      const request = requestsFor('prepare-panel').at(-1);
      expect(request?.payload.documentEpoch).toBe(7);
      expect(request?.payload.data).toBeUndefined();

      const ownership = posted().findIndex((event) => event.type === 'PANEL_CHANGED' && event.payload.open);
      expect(ownership).toBeGreaterThanOrEqual(0);
      expect(ownership).toBeLessThan(posted().findIndex((event) => event.payload?.action === 'prepare-panel'));
      expect(posted()[ownership].payload).toEqual({ documentEpoch: 7, open: true });
      await respondTo(request);
      await act(async () => {
        await new Promise(requestAnimationFrame);
      });
      expect(blur).toHaveBeenCalled();
      expect(host.querySelector('[aria-label="链接设置"]')).not.toBeNull();
      expect(input.textContent).toBe('保留选区');
      expect(
        posted()
          .filter((event) => event.type === 'PANEL_CHANGED')
          .every((event) => event.payload.open)
      ).toBe(true);
      await command({ name: 'blur' });
      expect(posted().findLast((event) => event.type === 'PANEL_CHANGED').payload.open).toBe(false);
    }
  );

  it('opens the link form when the host acknowledges a panel request during dispatch', async () => {
    const { host, postMessage, command } = await mountRuntime({ documentEpoch: 7, markdown: '保留选区' });
    postMessage.mockImplementation((raw) => {
      const message = composerEditorMessageSchema.parse(JSON.parse(raw));
      if (message.type !== 'REQUEST_HOST_ACTION' || message.payload.action !== 'prepare-panel') return;
      dispatchHostMessage({
        type: 'COMMAND',
        payload: { name: 'host-action-result', requestId: message.payload.requestId }
      });
    });
    await command({ name: 'toolbar-action', documentEpoch: 7, action: 'link' });
    expect(host.querySelector('[aria-label="链接设置"]')).not.toBeNull();
  });

  it.each(['blur', 'read-only', 'mode', 'init', 'destroy', 'reject'] as const)(
    'discards prepare-panel acknowledgement after %s invalidates its owner',
    async (reason) => {
      const { host, posted, requestsFor, send, command, respondTo } = await mountRuntime({
        documentEpoch: 7,
        markdown: '原草稿'
      });
      await command({ name: 'toolbar-action', documentEpoch: 7, action: 'link' });
      const request = requestsFor('prepare-panel').at(-1);
      expect(request).toBeDefined();
      const panelOpen = () => posted().findLast((event) => event.type === 'PANEL_CHANGED').payload.open;
      expect(panelOpen()).toBe(true);
      if (reason === 'blur') await command({ name: 'blur' });
      else if (reason === 'read-only') {
        await send(readOnlyMessage(true));
        await send(readOnlyMessage(false));
      } else if (reason === 'mode') await send(modeMessage('source'));
      else if (reason === 'destroy') await send({ type: 'DESTROY' });
      else if (reason === 'reject') await respondTo(request, { error: 'keyboard unavailable' });
      else await send(initMessage({ documentEpoch: 8, markdown: '新草稿' }));
      expect(panelOpen()).toBe(false);
      await respondTo(request);
      expect(host.querySelector('[aria-label="链接设置"]')).toBeNull();
      expect(panelOpen()).toBe(false);
    }
  );

  it.each([
    ['keeps prepare-panel shared by the native toolbar and the HTML format builder', 'link'],
    ['does not reopen a link after its HTML builder is closed during prepare-panel', 'close'],
    ['does not reopen a tool after opening preview during prepare-panel', 'preview']
  ] as const)('%s', async (_scenario, transition) => {
    const { host, requestsFor, command, respondTo } = await mountRuntime({
      documentEpoch: 7,
      intentKind: 'create-topic'
    });
    const requests = () => requestsFor('prepare-panel');
    const preview = transition === 'preview';
    await command({ name: 'toolbar-action', documentEpoch: 7, action: preview ? 'more' : 'format' });
    expect(requests()).toHaveLength(1);
    await respondTo(requests()[0]);
    if (preview) await command({ name: 'toolbar-action', documentEpoch: 7, action: 'format' });
    else await clickButton(host, '[aria-label="文字格式"] button[aria-label="链接"]');
    expect(requests()).toHaveLength(2);
    if (preview) {
      const tools = host.querySelectorAll<HTMLButtonElement>('[aria-label="更多编辑工具"] button');
      await act(async () => [...tools].find((button) => button.textContent === '预览')!.click());
    } else if (transition === 'close') {
      await clickButton(host, '[aria-label="文字格式"] button[aria-label="关闭"]');
    } else {
      expect(host.querySelector('[aria-label="链接设置"]')).toBeNull();
      expect(host.querySelector('[aria-label="文字格式"]')).not.toBeNull();
    }
    await respondTo(requests()[1]);
    if (transition === 'link') expect(host.querySelector('[aria-label="链接设置"]')).not.toBeNull();
    else expect(host.querySelector('[role="dialog"]')).toBeNull();
  });

  it.each([
    ['linuxdo', 'rich'],
    ['yaohuo', 'source']
  ] as const)('keeps %s %s history controls in sync and resets them for a new draft', async (site, mode) => {
    const { host, toolbarAction, posted, send, command, readDraft } = await mountRuntime({
      site,
      mode,
      intentKind: 'create-topic',
      markdown: 'draft'
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const state = () => posted().findLast((event) => event.type === 'STATE_CHANGED')?.payload;
    const empty = { canUndo: false, canRedo: false };
    expect(state()).toMatchObject(empty);
    await command({ name: 'insert-markdown', markdown: 'added' });
    const markdown = async () => (await readDraft('history')).markdown;
    const edited = await markdown();
    expect(edited).not.toBe('draft');
    await toolbarAction('more');
    const buttons = [...host.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')];
    const undo = buttons.find((button) => button.textContent === '撤销')!;
    const redo = buttons.find((button) => button.textContent === '重做')!;
    const expectHistory = async (canUndo: boolean, canRedo: boolean) => {
      expect([undo.disabled, redo.disabled]).toEqual([!canUndo, !canRedo]);
      await advanceEditorTime(150);
      expect(state()).toMatchObject({ canUndo, canRedo });
    };
    await expectHistory(true, false);
    await act(async () => undo.click());
    expect(await markdown()).toBe('draft');
    await expectHistory(false, true);
    await act(async () => redo.click());
    expect(await markdown()).toBe(edited);
    await expectHistory(true, false);
    const next = initMessage({ site, mode, markdown: '新文档', documentEpoch: 1 });
    await send(next);
    expect(state()).toMatchObject({ ...empty, documentEpoch: 1 });
    await command({ name: 'undo' });
    expect(await markdown()).toBe('新文档');
  });

  it.each([
    ['nodeseek', 'rich', 'private-message'],
    ['linuxdo', 'source', 'reply']
  ] as const)(
    'closes the %s %s expression panel when the body regains focus in a %s',
    async (site, mode, intentKind) => {
      const { host, panel, posted } = await openExpressions({ site, mode, intentKind, runtimeStyle: true }, 'smile');
      expect(getComputedStyle(host.querySelector(mode === 'rich' ? '.editor-pane' : '.source-pane')!).visibility).toBe(
        'hidden'
      );
      expectExpressionPanel(posted());
      const input = host.querySelector<HTMLElement>(mode === 'rich' ? '.ProseMirror' : '.cm-content')!;
      await act(async () => input.focus());
      expect(document.activeElement).toBe(input);
      expect(panel.hidden).toBe(true);
      expect(posted().findLast((event) => event.type === 'PANEL_CHANGED').payload.open).toBe(false);
    }
  );

  it('applies native formatting to the rich selection and only reports changed toolbar state', async () => {
    const { host, postMessage, posted, command } = await mountRuntime({ documentEpoch: 7, markdown: '甲乙丙' });
    const editor = editorDocument(host).editor;
    const action = (action: ComposerToolbarAction) => command({ name: 'toolbar-action', documentEpoch: 7, action });
    const states = () => posted().filter((event) => event.type === 'TOOLBAR_STATE');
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

  it('reflects selection and stored marks in the toolbar and open formatting panel', async () => {
    const { host, toolbarAction, toolbarState } = await mountRuntime({
      documentEpoch: 7,
      intentKind: 'create-topic',
      markdown: '**甲**乙\n\n后段',
      waitForFrame: false
    });
    const editor = editorDocument(host).editor;
    const change = async (command: () => unknown, bold: boolean, panel: boolean) => {
      await act(async () => {
        command();
      });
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
  });

  it.each([
    { action: 'italic', before: '', after: '', inserted: '*甲😊\n乙*' },
    { action: 'quote', before: '', after: '\n', inserted: '\n\n> 甲😊\n> 乙\n' },
    { action: 'task-list', before: '', after: '', inserted: '\n\n- [ ] 甲😊\n- [ ] 乙\n\n' },
    { action: 'ordered-list', before: '\n', after: '\n\n', inserted: '\n1. 甲😊\n2. 乙' },
    { action: 'divider', before: '\n\n', after: '', inserted: '---\n\n' }
  ] as const)('formats $action without copying the surrounding draft', async ({ action, before, after, inserted }) => {
    const left = '前文'.repeat(1024) + before;
    const right = after + '后文'.repeat(1024);
    const selected = '甲😊\n乙';
    const markdown = left + selected + right;
    const { host, toolbarAction, command } = await mountSource(markdown);
    const source = sourceView(host);
    await act(async () => source.dispatch({ selection: { anchor: left.length, head: left.length + selected.length } }));
    const reads = vi.spyOn(source.state, 'sliceDoc');
    await toolbarAction(action);
    const units = reads.mock.results.reduce(
      (sum, result) => sum + (result.type === 'return' ? result.value.length : 0),
      0
    );
    expect(units).toBeLessThanOrEqual(selected.length + 4);
    expect(source.state.doc.toString()).toBe(left + inserted + right);
    expect(source.state.selection.main.empty).toBe(true);
    expect(source.state.selection.main.anchor).toBe(left.length + inserted.length);
    await command({ name: 'undo' });
    expect(source.state.doc.toString()).toBe(markdown);
  });

  it('uses existing source format and form handlers for native toolbar commands', async () => {
    const { host, posted, requestsFor, command, respondTo } = await mountSource('甲乙丙', { documentEpoch: 7 });
    const source = sourceView(host);
    const action = (action: ComposerToolbarAction) => command({ name: 'toolbar-action', documentEpoch: 7, action });
    await act(async () => source.dispatch({ selection: { anchor: 1, head: 2 } }));
    await action('bold');
    expect(source.state.doc.toString()).toBe('甲**乙**丙');
    await act(async () => source.dispatch({ selection: { anchor: 0, head: source.state.doc.length } }));
    await action('heading-2');
    expect(source.state.doc.toString()).toBe('## 甲**乙**丙');
    await action('link');
    const request = requestsFor('prepare-panel').at(-1);
    await respondTo(request);
    expect(findDialog(host, '链接设置')).not.toBeNull();
    const states = posted().filter((event) => event.type === 'TOOLBAR_STATE');
    expect(states.at(-1)?.payload.state).toMatchObject({ mode: 'source', bold: false, heading: 0, builder: 'link' });
  });

  it.each(['rich', 'source'] as const)(
    'keeps the %s native image action on the existing upload handoff',
    async (mode) => {
      const { host, posted, activateToolbarUpload, respondTo, toolbarState } = await mountRuntime({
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
        for (const message of [action, snapshotMessage('submit-after-image'), action])
          document.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) }));
        await new Promise(requestAnimationFrame);
      });

      const requests = posted().filter(isHostRequest('upload-image'));
      expect(requests).toHaveLength(1);
      const uploadIndex = posted().findIndex(
        (event) => event.type === 'REQUEST_HOST_ACTION' && event.payload.requestId === requests[0].payload.requestId
      );
      const snapshotIndex = posted().findIndex((event) => event.payload?.requestId === 'submit-after-image');
      expect(snapshotIndex).toBeGreaterThan(uploadIndex);
      expect(uploadIndex).toBeGreaterThanOrEqual(0);
      expect(posted()[snapshotIndex]).toMatchObject({
        type: 'SNAPSHOT',
        payload: { documentEpoch: 7, snapshot: { markdown: '保留正文', validationIssues: [] } }
      });
      expect(body).toBe(document.activeElement);
      expect(body.getAttribute('virtualkeyboardpolicy')).toBe('manual');
      expect(host.querySelector('.composer-image-upload, .source-image-upload')).toBeNull();
      expect(toolbarState().imageBusy).toBe(true);
      await activateToolbarUpload(requests[0]);
      expect(document.activeElement).not.toBe(body);
      await respondTo(requests[0]);
      expect(toolbarState().imageBusy).toBe(false);
      expect(body.textContent).toContain('保留正文');
    }
  );

  it('rejects stale, read-only and unsupported native toolbar actions', async () => {
    const { host, postMessage, posted, send, command } = await mountRuntime({
      documentEpoch: 7,
      site: 'nodeseek',
      intentKind: 'private-message',
      markdown: '正文'
    });
    const editor = editorDocument(host).editor;
    const action = (action: ComposerToolbarAction, documentEpoch = 7) =>
      command({ name: 'toolbar-action', documentEpoch, action });
    await act(async () => editor.commands.setTextSelection({ from: 1, to: 3 }));
    await action('bold', 6);
    for (const name of ['underline', 'poll', 'stardust', 'private', 'templates', 'format', 'more'] as const)
      await action(name);
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(editor.getMarkdown()).toBe('正文');
    await send(readOnlyMessage(true));
    for (const name of ['bold', 'emoji', 'upload-image', 'focus-editor'] as const) await action(name);
    expect(editor.getMarkdown()).toBe('正文');
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(posted().filter((event) => event.type === 'REQUEST_HOST_ACTION')).toHaveLength(0);
    await send({ type: 'DESTROY' });
    postMessage.mockClear();
    await action('upload-image');
    expect(postMessage).not.toHaveBeenCalled();
  });

  it.each(['rich', 'source'] as const)(
    'announces returning to the %s body before closing tools without changing the draft',
    async (mode) => {
      const { host, postMessage, posted, command, readDraft, toolbarAction, clickPanelButton } = await mountRuntime({
        intentKind: 'create-topic',
        mode,
        markdown: '保留正文'
      });
      const body = host.querySelector(mode === 'rich' ? '.ProseMirror' : '.cm-content')!;
      await toolbarAction('format');
      postMessage.mockClear();
      await toolbarAction('focus-editor');
      const events = posted();
      const focusIntent = events.findIndex((event) => event.type === 'RETURN_TO_EDITOR');
      const close = events.findIndex((event) => event.type === 'PANEL_CHANGED' && !event.payload.open);
      expect(focusIntent).toBeGreaterThanOrEqual(0);
      expect(events[focusIntent].payload).toEqual({ documentEpoch: 0 });
      expect(close).toBeGreaterThan(focusIntent);
      expect(document.activeElement).toBe(body);
      expect(host.querySelector(mode === 'rich' ? '.ProseMirror' : '.cm-content')).toBe(body);
      expect((await readDraft('body-return')).markdown.trim()).toBe('保留正文');

      await toolbarAction('format');
      postMessage.mockClear();
      await command({ name: 'blur' });
      expect(posted().map((message) => message.type)).not.toContain('RETURN_TO_EDITOR');
      await toolbarAction('format');
      await clickPanelButton(buttonByLabel(host, '链接')!);
      postMessage.mockClear();
      await clickButton(host, '[role="dialog"] button[aria-label="关闭"]');
      expect(posted().map((message) => message.type)).not.toContain('RETURN_TO_EDITOR');
      await toolbarAction('focus-editor');
      expect(posted().map((message) => message.type)).toContain('RETURN_TO_EDITOR');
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

    await expectVisibleBodyFocus(body, pane, () => toolbarAction('focus-editor'));
  });

  describe.each(['source', 'rich'] as const)('%s expanded editor forms', (mode) => {
    it.each([
      { site: 'nodeseek', action: 'poll', title: 'NodeSeek 投票', marker: '<!-- wz:nodeseek-poll:' },
      { site: 'nodeseek', action: 'stardust', title: 'Stardust 收款卡片', marker: 'nsapp://stardust-receive?' },
      { site: 'linuxdo', action: 'poll', title: 'LinuxDo 投票', marker: '[poll' }
    ] as const)('focuses the visible body after saving $title', async ({ site, action, title, marker }) => {
      const { host, postMessage, posted, send, respondTo, toolbarAction } = await mountRuntime({
        site,
        mode,
        intentKind: 'create-topic',
        markdown: '保留正文',
        runtimeStyle: true
      });
      await toolbarAction(action);
      if (site === 'linuxdo') {
        const request = posted()
          .map((message) => composerEditorMessageSchema.parse(message))
          .findLast(
            (entry) => entry.type === 'REQUEST_HOST_ACTION' && entry.payload.action === 'load-linuxdo-poll-capabilities'
          );
        if (!request || request.type !== 'REQUEST_HOST_ACTION') throw new Error('Missing poll capabilities request');
        await respondTo(request, { result: { ...defaultPollCapabilities(), maxOptions: 10, minTrust: 1 } });
      }
      const panel = findDialog(host, title)!;
      const pollTitle = panel.querySelector<HTMLInputElement>('input[aria-label="投票标题"]');
      if (pollTitle && site === 'nodeseek') {
        await act(async () => setInputValue(pollTitle, '验收投票'));
      }

      const pane = host.querySelector<HTMLElement>(mode === 'rich' ? '.editor-pane' : '.source-pane')!;
      const body = pane.querySelector<HTMLElement>(mode === 'rich' ? '.ProseMirror' : '.cm-content')!;
      expect(getComputedStyle(pane).visibility).toBe('hidden');
      vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Android');
      postMessage.mockClear();
      await expectVisibleBodyFocus(body, pane, () =>
        act(async () => {
          panel.querySelector<HTMLButtonElement>('button.primary')!.click();
          await new Promise(requestAnimationFrame);
        })
      );

      expect(panel.isConnected).toBe(false);
      await send(snapshotMessage('saved-form'));
      const messages = posted().map((message) => composerEditorMessageSchema.parse(message));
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
    const { host, posted, send, toolbarAction } = await mountSource(markdown, {
      intentKind: 'create-topic',
      runtimeStyle: true
    });
    await toolbarAction('link');
    const pane = host.querySelector<HTMLElement>('.source-pane')!;
    const body = pane.querySelector<HTMLElement>('.cm-content')!;
    expect(getComputedStyle(pane).visibility).toBe('hidden');
    await expectVisibleBodyFocus(body, pane, () => send(modeMessage('rich')));
    const source = sourceView(pane);
    expect(source.state.selection.main.from).toBe(markdown.indexOf('[poll'));
    expect(source.state.doc.toString()).toBe(markdown);
    expect(posted().map((message) => composerEditorMessageSchema.parse(message))).toContainEqual(
      expect.objectContaining({ type: 'ERROR', payload: expect.objectContaining({ code: 'markdown-invalid' }) })
    );
  });

  it.each(['nodeseek', 'linuxdo'] as const)('defers unused %s expression images', async (site) => {
    const { host, toolbarAction } = await mountRuntime({ site, discourseEmoji: emojiImages('smile') });
    expect(host.querySelector('[data-expression-cache] img[src]')).toBeNull();
    await toolbarAction('emoji');
    const panel = host.querySelector<HTMLElement>('[data-expression-cache]')!;
    expect(panel.hidden).toBe(false);
    const image = panel.querySelector<HTMLImageElement>('.expression-grid:not([hidden]) img')!;
    expect(image.getAttribute('src')).toBeTruthy();
    expect(image.getAttribute('loading')).toBe('lazy');
    expect(panel.querySelectorAll('.expression-grid[hidden] img[src]')).toHaveLength(0);
  });

  it.each(['rich', 'source'] as const)(
    'keeps the %s selection through the topic format panel and mode switch',
    async (mode) => {
      const { host, posted, readDraft, respondTo, toolbarAction, clickPanelButton } = await mountRuntime({
        intentKind: 'create-topic',
        mode,
        markdown: '甲乙丙'
      });
      const click = (label: string) => {
        const button = [...host.querySelectorAll<HTMLButtonElement>('button')].find(
          (item) => item.getAttribute('aria-label') === label || item.textContent === label
        );
        expect(button).toBeTruthy();
        return clickPanelButton(button!);
      };
      const editor = editorDocument(host).editor;
      await act(async () => {
        if (mode === 'rich') editor.commands.setTextSelection({ from: 2, to: 3 });
        else sourceView(host).dispatch({ selection: { anchor: 1, head: 2 } });
      });
      expect(buttonByLabel(host, '粗体')).toBeNull();
      await toolbarAction('format');
      expect(findDialog(host, '文字格式')?.getAttribute('aria-modal')).toBeNull();
      expect(posted()).toContainEqual({
        type: 'PANEL_CHANGED',
        payload: { documentEpoch: 0, open: true }
      });
      await click('粗体');
      expect((await readDraft('formatted-topic')).markdown.trim()).toBe('甲**乙**丙');
      expect(findDialog(host, '文字格式')).not.toBeNull();
      expect(document.activeElement?.closest('.ProseMirror, .cm-content')).toBeNull();
      await toolbarAction('more');
      await click(mode === 'rich' ? '切换到源码' : '切换到富文本');
      expect(await readDraft('switched-topic')).toMatchObject({
        mode: mode === 'rich' ? 'source' : 'rich',
        markdown: expect.stringContaining('甲**乙**丙')
      });
      await toolbarAction('more');
      expectExcludes(host.textContent, '帖子选项', '附件与草稿');
      await click('预览');
      const request = posted().findLast((event) => event.type === 'REQUEST_HOST_ACTION');
      expect(request.payload.action).toBe('preview-topic');
      await respondTo(request, { result: {} });
    }
  );
  it.each(['rich', 'source'] as const)(
    'restores the local initial document without waiting for a host message in %s mode',
    async (mode) => {
      const { host, posted, requestsFor, send, command, requestSnapshot, toolbarState } = await mountRuntime({
        initialDocument: true,
        markdown: '本机草稿末字',
        documentEpoch: 7,
        mode,
        onReady:
          mode === 'source'
            ? (host) => {
                const source = sourceView(host);
                source.dispatch({
                  changes: { from: source.state.doc.length, insert: '新输入' },
                  selection: { anchor: 2 }
                });
                dispatchHostMessage({
                  type: 'COMMAND',
                  payload: { name: 'toolbar-action', documentEpoch: 7, action: 'upload-image' }
                });
                expect(source.contentDOM.getAttribute('virtualkeyboardpolicy')).toBe('manual');
              }
            : undefined,
        strict: true
      });
      const markdown = mode === 'source' ? '本机草稿末字新输入' : '本机草稿末字';
      const types = () => posted().map((message) => message.type);
      expect(types()).toContain('READY');
      expect(host.querySelector('.ProseMirror')?.textContent).toBe(mode === 'rich' ? '本机草稿末字' : '');
      expect(document.getElementById('composer-initial-document')).toBeNull();
      if (mode === 'source') {
        const source = sourceView(host);
        expect(source.state.doc.toString()).toBe(markdown);
        expect(source.state.selection.main.anchor).toBe(2);
        expect(source.contentDOM.getAttribute('virtualkeyboardpolicy')).toBeNull();
        expect(toolbarState().imageBusy).toBe(false);
        const request = requestsFor('upload-image').at(-1);
        await command({
          name: 'finish-image-upload',
          documentEpoch: 7,
          uploadId: request.payload.data.uploadId,
          markdown: '不应进入正文的旧上传'
        });
        expect(posted().findLast((message) => message.type === 'UPLOAD_COMMAND_RESULT')?.payload.accepted).toBe(false);
      }
      await send(modeMessage('source'));
      expect(host.querySelector('.source-pane')?.classList.contains('active')).toBe(true);
      expect(host.querySelector('.cm-content')?.textContent).toBe(markdown);
      expect(await requestSnapshot('strict-initial-document')).toEqual({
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
        await command({ name: 'undo' });
        expect(host.querySelector('.cm-content')?.textContent).toBe('本机草稿末字');
        await command({ name: 'redo' });
        expect(host.querySelector('.cm-content')?.textContent).toBe(markdown);
      }
    }
  );

  it.each(casePairs(['linuxdo', 'nodeseek'], ['rich', 'source']))(
    "preserves '%s' attachment Markdown while presenting its '%s' preview with site-specific labels",
    async (site, mode) => {
      const markdown = [
        '[**报告**.txt|attachment](upload://abc123.txt "文件")',
        '[普通链接](https://example.com/readme)',
        '[不是|attachment标记](https://example.com/other)'
      ].join('\n\n');
      const surface2 = mode === 'rich' ? '#eeeeee' : '#222222';
      const { host, posted, send } = await mountRuntime({
        site,
        mode,
        markdown,
        runtimeStyle: true,
        theme: { ...TEST_THEME, surface2 }
      });
      await send(readOnlyMessage(true));
      const links = host.querySelectorAll('.composer-document a');
      expect(links[0]?.textContent).toBe(site === 'linuxdo' ? '报告.txt' : '报告.txt|attachment');
      expect(links[0]?.querySelector('strong')?.textContent).toBe('报告');
      expect(links[0]?.classList.contains('composer-attachment')).toBe(site === 'linuxdo');
      if (site === 'linuxdo') {
        const attachment = getComputedStyle(links[0]);
        expect(attachment.background).toBe('var(--surface-2)');
        expect(attachment.getPropertyValue('--surface-2')).toBe(surface2);
      }
      expect(links[1]?.textContent).toBe('普通链接');
      expect(links[2]?.textContent).toBe('不是|attachment标记');
      expect(links[1]?.classList.contains('composer-attachment')).toBe(false);
      expect(links[2]?.classList.contains('composer-attachment')).toBe(false);
      await send(readOnlyMessage(false));
      await send(modeMessage('rich'));
      await send(modeMessage('source'));
      expect(host.querySelector('.cm-content')?.textContent).toContain('|attachment');
      await send(modeMessage('rich'));
      await send(snapshotMessage('attachment-roundtrip'));
      const messages = posted();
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
    await send(initMessage({ documentEpoch: 1, site: 'nodeseek', intentKind: 'create-topic', markdown }));
    expect(host.querySelector('.composer-document a')?.textContent).toBe('文件.txt|attachment');
    expect(host.querySelector('.composer-attachment')).toBeNull();
  });

  it.each(casePairs(['create-topic', 'private-message'], ['rich', 'source']))(
    'leaves %s %s upload controls with the native host',
    async (intentKind, mode) => {
      const { host, command } = await mountRuntime({ intentKind, mode, markdown: '正文' });
      const id = { documentEpoch: 0, uploadId: 'native-progress' };
      await command({ name: 'begin-image-upload', ...id });
      const placeholder = host.querySelector('.composer-image-upload')!;
      expect(placeholder.querySelector('[role="status"]')?.textContent).toBe('上传中…');
      await command({ name: 'upload-feedback', ...id, label: '待发送', cancelable: true, fraction: 0.5 });
      expect(placeholder.querySelector('button,progress')).toBeNull();
      expect(placeholder.textContent).toBe('上传中…');
    }
  );

  it.each(['rich', 'source'] as const)(
    'rejects a native upload while %s is read-only instead of acknowledging an absent placeholder',
    async (mode) => {
      const { host, posted, send, command } = await mountRuntime({ mode, markdown: '保留' });
      await send(readOnlyMessage(true));
      await command({ name: 'begin-image-upload', documentEpoch: 0, uploadId: 'preview-upload' });
      expect(host.querySelector('.composer-image-upload')).toBeNull();
      expect(posted().findLast((event) => event.type === 'UPLOAD_COMMAND_RESULT').payload).toEqual({
        command: 'begin-image-upload',
        documentEpoch: 0,
        uploadId: 'preview-upload',
        accepted: false
      });
      await send(readOnlyMessage(false));
      await command({ name: 'begin-image-upload', documentEpoch: 0, uploadId: 'editing-upload' });
      expect(host.querySelector('.composer-image-upload')).not.toBeNull();
      expect(posted().findLast((event) => event.type === 'UPLOAD_COMMAND_RESULT').payload.accepted).toBe(true);
    }
  );
  describe('upload insertion (WRITE-04)', () => {
    const image = '![图](https://example.com/photo.png)';
    const upload = { uploadId: 'selection', documentEpoch: 0 };
    const begin = { name: 'begin-image-upload', ...upload } as const;
    const finish = { name: 'finish-image-upload', ...upload, markdown: image } as const;

    function textInput(host: ParentNode, mode: EditorMode) {
      if (mode === 'source') {
        const source = sourceView(host);
        return {
          select: (anchor: number, head = anchor) => act(async () => source.dispatch({ selection: { anchor, head } })),
          type: (text: string) =>
            act(async () => source.dispatch({ ...source.state.replaceSelection(text), userEvent: 'input.type' }))
        };
      }
      const { editor } = editorDocument(host, '.composer-document, .yaohuo-ubb');
      return {
        select: (from: number, to = from) =>
          act(async () => {
            editor.commands.setTextSelection({ from: from + 1, to: to + 1 });
          }),
        type: (text: string) => act(async () => editor.view.dispatch(editor.state.tr.insertText(text)))
      };
    }

    it.each(casePairs(['rich', 'source'], ['replace', 'inside', 'end', 'outside', 'move']))(
      'uses the original %s selection after %s during a toolbar upload',
      async (mode, edit) => {
        const { host, toolbarAction, requestsFor, activateToolbarUpload, respondTo, readDraft } = await mountRuntime({
          mode,
          intentKind: 'create-topic',
          markdown: '前原文后'
        });
        const input = textInput(host, mode);
        await input.select(1, 3);
        await toolbarAction('upload-image');
        const request = requestsFor('upload-image').at(-1);
        // The first edit can occur before native activation, while the anchor is still hidden.
        if (edit !== 'replace') await activateToolbarUpload(request);
        const [from, to, prefix] = (
          {
            replace: [1, 3, '前新'],
            inside: [2, 2, '前原新文'],
            end: [3, 3, '前原文新'],
            outside: [0, 0, '新前'],
            move: [0, 0, '前']
          } as const
        )[edit];
        await input.select(from, to);
        if (edit !== 'move') await input.type('新');
        if (edit === 'replace') await activateToolbarUpload(request);
        await respondTo(request, { result: { markdown: image } });
        expect((await readDraft('after-image')).markdown.replaceAll('\n', '')).toBe(prefix + image + '后');
      }
    );

    it.each(['bold', 'heading'] as const)('keeps %s applied to text selected before an upload', async (format) => {
      const { host, uploadCommand } = await mountRuntime({ markdown: '甲乙丙' });
      await textInput(host, 'rich').select(1, 2);
      expect(await uploadCommand(begin)).toBe(true);
      const { editor } = editorDocument(host);
      await act(async () => {
        if (format === 'bold') editor.commands.toggleBold();
        else editor.commands.setHeading({ level: 2 });
      });
      expect(await uploadCommand(finish)).toBe(true);
      expect(editor.state.doc.textContent).toBe('甲乙丙');
      if (format === 'bold') expect(editor.getHTML()).toContain('<strong>乙</strong>');
      else expect(editor.state.doc.firstChild?.type.name).toBe('heading');
    });

    it.each(casePairs(['rich', 'source'], ['linuxdo', 'yaohuo']))(
      'isolates the %s %s upload from typing immediately before and after it',
      async (mode, site) => {
        const { host, command, uploadCommand, readDraft } = await mountRuntime({ mode, site, markdown: '甲乙' });
        const { select, type } = textInput(host, mode);
        await select(1);
        expect(await uploadCommand(begin)).toBe(true);
        await type('新');
        const markdown = site === 'yaohuo' ? '[img]https://example.com/photo.png[/img]' : image;
        expect(await uploadCommand({ ...finish, markdown })).toBe(true);
        await type('续');
        const body = async () => (await readDraft('history')).markdown.replaceAll('\n', '');
        expect(await body()).toBe('甲新' + markdown + '续乙');
        for (const name of ['undo', 'redo'] as const) {
          await command({ name });
          expect(await body()).toBe('甲新' + markdown + '乙');
          await command({ name });
          expect(await body()).toBe(name === 'undo' ? '甲新乙' : '甲新' + markdown + '续乙');
        }
      }
    );

    it.each(['rich', 'source'] as const)('flushes a queued %s DOM edit before inserting an upload', async (mode) => {
      const { host, input, uploadCommand, readDraft } = await mountInput(mode, '草稿');
      await textInput(host, mode).select(2);
      expect(await uploadCommand(begin)).toBe(true);
      await act(async () => {
        const text = input.querySelector(mode === 'rich' ? 'p' : '.cm-line')!.firstChild as Text;
        text.appendData('拼');
        dispatchHostMessage({ type: 'COMMAND', payload: finish });
      });
      expect((await readDraft('dom')).markdown.replaceAll('\n', '')).toBe('草稿拼' + image);
    });

    it.each(['rich', 'source'] as const)('waits for %s composition before inserting an upload', async (mode) => {
      const { host, command, posted, uploadCommand, readDraft } = await mountInput(mode, '草稿');
      await textInput(host, mode).select(2);
      expect(await uploadCommand(begin)).toBe(true);
      const { commit } = await startComposition(host, mode);
      const replies = () =>
        posted().filter((event) => event.type === 'UPLOAD_COMMAND_RESULT' && event.payload.command === finish.name);
      await command(finish);
      expect(replies()).toEqual([]);
      expect(host.querySelector('.composer-image-upload')).not.toBeNull();
      await commit();
      await act(async () => {
        await vi.waitFor(() => expect(replies()).toMatchObject([{ payload: { accepted: true } }]));
      });
      expect((await readDraft('ime')).markdown.replaceAll('\n', '')).toBe('草稿拼' + image);
    });

    it.each(['timeout', 'replacement', 'read-only'] as const)(
      'rejects an upload still waiting for input after %s',
      async (exit) => {
        const { host, send, command, posted, uploadCommand, readDraft } = await mountInput('rich', '草稿');
        await textInput(host, 'rich').select(2);
        expect(await uploadCommand(begin)).toBe(true);
        const { commit } = await startComposition(host, 'rich');
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
        await command(finish);
        if (exit === 'replacement') {
          await send(initMessage({ documentEpoch: 1, markdown: '新稿' }));
          expect(await uploadCommand({ ...begin, documentEpoch: 1, uploadId: 'next' })).toBe(true);
        }
        if (exit === 'read-only') await send(readOnlyMessage(true));
        await advanceEditorTime(exit === 'timeout' ? 650 : 40);
        expect(posted().findLast((event) => event.type === 'UPLOAD_COMMAND_RESULT')?.payload).toEqual({
          command: finish.name,
          ...upload,
          accepted: false
        });
        if (exit !== 'replacement') {
          expect(await uploadCommand({ name: finish.name, ...upload })).toBe(true);
          if (exit === 'read-only') await send(readOnlyMessage(false));
          await commit();
        }
        expect((await readDraft('after-wait')).markdown).toBe(exit === 'replacement' ? '新稿' : '草稿拼');
        expect(Boolean(host.querySelector('.composer-image-upload'))).toBe(exit === 'replacement');
      }
    );
  });

  it.each(['rich', 'source'] as const)(
    'settles native image uploads at the mapped %s selection without focusing',
    async (mode) => {
      const { host, input, send, command, readDraft } = await mountInput(mode, '原文');
      await command({ name: 'begin-image-upload', uploadId: 'native-1', documentEpoch: 0 });
      expect(host.querySelector('.composer-image-upload')).not.toBeNull();
      // Typing at an empty upload anchor must be retained, not swallowed by the late image.
      await command({ name: 'insert-markdown', markdown: '新增' });
      await command({ name: 'blur' });
      const sourceUpdates = mode === 'source' ? vi.spyOn(sourceView(host), 'update') : null;
      const transactions: { changed: boolean; scroll: boolean }[] = [];
      const visibleImageFrames: boolean[] = [];
      if (mode === 'rich') {
        editorDocument(host).editor.on('transaction', ({ transaction }) => {
          transactions.push({ changed: transaction.docChanged, scroll: transaction.scrolledIntoView });
          visibleImageFrames.push(Boolean(host.querySelector('.composer-image-upload, .composer-image')));
        });
      }
      await command({
        name: 'finish-image-upload',
        uploadId: 'native-1',
        documentEpoch: 0,
        markdown: '![图](https://example.com/a.png)'
      });
      expect(host.querySelector('.composer-image-upload')).toBeNull();
      expect(document.activeElement).not.toBe(input);
      if (sourceUpdates) {
        for (const [batch] of sourceUpdates.mock.calls)
          for (const transaction of batch)
            transactions.push({ changed: transaction.docChanged, scroll: transaction.scrollIntoView });
        sourceUpdates.mockRestore();
      } else {
        expect(visibleImageFrames).not.toContain(false);
      }
      expect(transactions.some(({ changed }) => changed)).toBe(true);
      expect(transactions.some(({ scroll }) => scroll)).toBe(false);
      const snapshot = await readDraft('native-upload');
      expectIncludes(snapshot.markdown, '新增', '原文', '![图](https://example.com/a.png)');
      await command({ name: 'begin-image-upload', uploadId: 'stale', documentEpoch: 0 });
      await send(initMessage({ documentEpoch: 1, intentKind: 'create-topic', markdown: '新草稿', mode }));
      await command({ name: 'finish-image-upload', uploadId: 'stale', documentEpoch: 0, markdown: '错误图片' });
      expect((await readDraft('new-draft')).markdown.trim()).toBe('新草稿');
      expect(host.querySelector('.composer-image-upload')).toBeNull();
    }
  );
  it.each(['rich', 'source'] as const)(
    'holds the %s keyboard policy without changing content or selection before upload activation',
    async (mode) => {
      const runtime = await mountInput(mode, '前文后文');
      const { host, input, postMessage, posted, requestsFor, command, respondTo, readDraft, toolbarAction } = runtime;
      const editor = editorDocument(host).editor;
      const source = () => sourceView(host);
      await command({ name: 'focus' });
      await act(async () => {
        if (mode === 'rich') editor.commands.setTextSelection(3);
        else source().dispatch({ selection: { anchor: 2 } });
        await new Promise(requestAnimationFrame);
      });
      const atRequest = observeUploadRequest(runtime);
      const selection = window.getSelection()!;
      const caret = {
        anchorNode: selection.anchorNode,
        anchorOffset: selection.anchorOffset,
        focusNode: selection.focusNode,
        focusOffset: selection.focusOffset
      };
      const text = input.textContent;
      await toolbarAction('upload-image');
      expect(atRequest()).toMatchObject({ policy: 'manual', focused: true });
      expect(input.textContent).toBe(text);
      expect(selection.anchorNode).toBe(caret.anchorNode);
      expect(selection.focusNode).toBe(caret.focusNode);
      expect(selection.anchorOffset).toBe(caret.anchorOffset);
      expect(selection.focusOffset).toBe(caret.focusOffset);
      expectUploadPending(host, input);
      const request = requestsFor('upload-image').at(-1);
      const uploadId = request.payload.data.uploadId;
      for (const candidate of [
        { uploadId: 'another-upload', documentEpoch: 0 },
        { uploadId, documentEpoch: 99 }
      ]) {
        await command({ name: 'begin-image-upload', ...candidate });
        expect(posted().at(-1).payload.accepted).toBe(false);
        expectUploadPending(host, input);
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
      await command({ name: 'begin-image-upload', uploadId, documentEpoch: 0 });
      expect(focusedAtAck).toBe(false);
      expect(policyAtBlur).toBe('manual');
      expect(policyAtAck).toBeNull();
      expect(host.querySelector('.composer-image-upload [role="status"]')?.textContent).toBe('准备上传…');
      await respondTo(request, { result: { markdown: '![图](https://example.com/a.png)' } });
      const snapshot = await readDraft('mapped-handoff');
      expect(snapshot.markdown.replace(/\s/g, '')).toBe('前文新增![图](https://example.com/a.png)后文');
      expect(host.querySelector('.composer-image-upload')).toBeNull();
    }
  );
  it.each(['rich', 'source'] as const)(
    'cancels an unactivated %s upload without changing input and rejects its late activation',
    async (mode) => {
      const runtime = await mountInput(mode, '保留正文');
      const { host, input, readDraft } = runtime;
      await runtime.command({ name: 'focus' });
      input.setAttribute('virtualkeyboardpolicy', 'auto');
      const before = input.innerHTML;
      const begin = async () => {
        await runtime.toolbarAction('upload-image');
        return runtime.requestsFor('upload-image').at(-1);
      };
      const first = await begin();
      expect(input.getAttribute('virtualkeyboardpolicy')).toBe('manual');
      await runtime.respondTo(first, { error: '键盘交接取消' });
      expect(input.innerHTML).toBe(before);
      expect(document.activeElement).toBe(input);
      expect(input.getAttribute('virtualkeyboardpolicy')).toBe('auto');
      expect(host.querySelector('.composer-image-upload')).toBeNull();
      expect(runtime.toolbarState().imageBusy).toBe(false);
      const next = await begin();
      expect(input.getAttribute('virtualkeyboardpolicy')).toBe('manual');
      expect(next.payload.data.uploadId).not.toBe(first.payload.data.uploadId);
      await runtime.activateToolbarUpload(first, false);
      expectUploadPending(host, input);
      await runtime.activateToolbarUpload(next);
      expect(input.getAttribute('virtualkeyboardpolicy')).toBe('auto');
      await runtime.respondTo(next);
      expect(host.querySelector('.composer-image-upload')).toBeNull();
      expect(runtime.toolbarState().imageBusy).toBe(false);
      expect((await readDraft('cancel-retry')).markdown.trim()).toBe('保留正文');
    }
  );
  it.each(['linuxdo', 'nodeseek'] as const)(
    'inserts a new %s topic image between the chosen paragraphs',
    async (site) => {
      const markdown = '前文\n\n后文';
      const { host, requestsFor, send, activateToolbarUpload, respondTo, readDraft, toolbarAction, toolbarState } =
        await mountRuntime({
          site,
          markdown
        });
      expect(toolbarState().imageBusy).toBe(false);
      await send(initMessage({ site, intentKind: 'create-topic', markdown, nodeSeekMemberId: '54874' }));
      expect(host.querySelector('.runtime > .toolbar-stack, .runtime > .topic-toolbar')).toBeNull();
      const dom = editorDocument(host);
      const { editor } = dom;
      await act(async () => editor.commands.setTextSelection(3));
      await toolbarAction('upload-image');
      expect(host.querySelector('.composer-image-upload')).toBeNull();
      expect(editor.getMarkdown().trim()).toBe(markdown);
      const request = requestsFor('upload-image').at(-1);
      expect(request).toBeDefined();
      await activateToolbarUpload(request);
      expect(host.querySelector('.composer-image-upload [role="status"]')?.textContent).toBe('上传中…');
      // Moving the cursor while the native picker is active must not move its insertion anchor.
      await act(async () => editor.commands.setTextSelection(editor.state.doc.content.size - 1));
      await respondTo(request, { result: { markdown: '![图片](https://example.com/image.png)' } });
      expect(host.querySelector('.composer-image-upload')).toBeNull();
      expect(document.activeElement).not.toBe(dom);
      expect((await readDraft('topic-image')).markdown.replace(/\n{3,}/g, '\n\n').trim()).toBe(
        '前文\n\n![图片](https://example.com/image.png)\n\n后文'
      );
    }
  );

  it('shows the current read-only source when rich preview projection fails', async () => {
    const { host, send, command, readDraft, posted } = await mountRuntime({ markdown: '旧稿' });
    await send(modeMessage('source'));
    const source = sourceView(host);
    await changeSource(source, { from: 0, to: source.state.doc.length, insert: '当前源码' });
    vi.spyOn(editorDocument(host).editor, 'chain').mockImplementationOnce(() => {
      throw new Error('projection failed');
    });
    await send(readOnlyMessage(true));
    expect(posted().findLast((event) => event.type === 'ERROR')?.payload.code).toBe('markdown-parse-failed');
    expect(host.querySelector('.source-pane.active')?.textContent).toContain('当前源码');
    expect(source.contentDOM.getAttribute('contenteditable')).toBe('false');
    expect(host.querySelector('.editor-pane.active')).toBeNull();
    await command({ name: 'undo' });
    expect((await readDraft('failed-preview')).markdown).toBe('当前源码');
    await send(readOnlyMessage(false));
    await command({ name: 'undo' });
    expect((await readDraft('editable')).markdown).toBe('旧稿');
    await send(readOnlyMessage(true));
    expect(host.querySelector('.editor-pane.active')?.textContent).toContain('旧稿');
  });

  it.each(['rich', 'source'] as const)(
    'previews %s without changing the draft mode or allowing edits',
    async (mode) => {
      const { host, readDraft, send, command } = await mountRuntime({ markdown: '**保留草稿**', mode });
      await command({ name: 'insert-markdown', markdown: '新增' });
      const before = await readDraft('before-preview');
      await send(readOnlyMessage(true));
      expect(host.querySelector('.editor-pane.active')).not.toBeNull();
      expect(host.querySelector('.tiptap')?.getAttribute('contenteditable')).toBe('false');
      expect(buttonByLabel(host, '投票')).toBeNull();
      await command({ name: 'insert-markdown', markdown: '不应插入' });
      await command({ name: 'undo' });
      await send(modeMessage(mode === 'rich' ? 'source' : 'rich'));
      expect(await readDraft('preview')).toEqual(before);
      await send(readOnlyMessage(false));
      await command({ name: 'undo' });
      const after = await readDraft('after-preview');
      expect(after.mode).toBe(mode);
      expect(after.markdown.trim()).toBe('**保留草稿**');
    }
  );
  it('keeps a selected image non-draggable when ProseMirror tries to enable dragging again', async () => {
    const { host } = await mountRuntime({ markdown: '![图片](https://example.com/image.png)', mode: 'rich' });
    const document = editorDocument(host);
    const { editor } = document;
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

  it.each(casePairs(['rich', 'source'], [true, false], 'second'))(
    'keeps a replacement %s document unchanged when an old upload completes (activated: %s)',
    async (mode, activated) => {
      const alert = vi.spyOn(window, 'alert').mockImplementation(() => undefined);
      const {
        input,
        requestsFor,
        send,
        command,
        activateToolbarUpload,
        respondTo,
        readDraft,
        toolbarAction,
        toolbarState
      } = await mountInput(mode, '旧草稿');
      await command({ name: 'focus' });
      await toolbarAction('upload-image');
      expect(input.getAttribute('virtualkeyboardpolicy')).toBe('manual');
      const request = requestsFor('upload-image').at(-1);
      if (activated) await activateToolbarUpload(request);
      await send(initMessage({ documentEpoch: 1, markdown: '新文档必须完整保留', mode }));
      expect(input.getAttribute('virtualkeyboardpolicy')).toBeNull();
      expect(alert).not.toHaveBeenCalled();
      expect(toolbarState().imageBusy).toBe(false);
      await toolbarAction('upload-image');
      expect(input.getAttribute('virtualkeyboardpolicy')).toBe('manual');
      const currentRequest = requestsFor('upload-image').at(-1);
      expect(currentRequest.payload.requestId).not.toBe(request.payload.requestId);
      await respondTo(request, { result: { markdown: '![旧图片](https://example.com/old.png)' } });
      expect(input.getAttribute('virtualkeyboardpolicy')).toBe('manual');
      const snapshot = await readDraft('replacement-after-upload');
      expect(snapshot.markdown.trim()).toBe('新文档必须完整保留');
      expect(toolbarState().imageBusy).toBe(true);
      await respondTo(request, { error: '旧上传失败' });
      expect(alert).not.toHaveBeenCalled();
      expect(input.getAttribute('virtualkeyboardpolicy')).toBe('manual');
      await activateToolbarUpload(currentRequest);
      expect(input.getAttribute('virtualkeyboardpolicy')).toBeNull();
      await respondTo(currentRequest, { result: { markdown: '![新图片](https://example.com/new.png)' } });
      const currentSnapshot = await readDraft('current-after-upload');
      expectIncludes(currentSnapshot.markdown, '新文档必须完整保留', '![新图片](https://example.com/new.png)');
      expect(currentSnapshot.markdown).not.toContain('旧图片');
      expect(toolbarState().imageBusy).toBe(false);
    }
  );

  it.each(casePairs(['rich', 'source'], ['destroy', 'unmount'], 'second'))(
    'restores the %s input policy when pending upload ends by %s',
    async (mode, cleanup) => {
      const { host, input, root, postMessage, posted, send, command, toolbarAction } = await mountInput(
        mode,
        '保留正文'
      );
      input.setAttribute('virtualkeyboardpolicy', 'auto');
      await command({ name: 'focus' });
      await toolbarAction('upload-image');
      expect(input.getAttribute('virtualkeyboardpolicy')).toBe('manual');
      if (cleanup === 'destroy') await send({ type: 'DESTROY' });
      else {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const scheduled = watchEditorTimers();
        await act(async () => {
          if (mode === 'rich') {
            const editor = editorDocument(host).editor;
            editor.view.dispatch(editor.state.tr.insertText('待保存输入', 1));
          } else {
            const view = sourceView(host);
            view.dispatch({ changes: { from: view.state.doc.length, insert: '待保存输入' } });
          }
        });
        const pending = scheduled();
        await act(async () => root.unmount());
        pending.expectCancelled();
        const since = postMessage.mock.calls.length;
        await advanceEditorTime(650);
        expect(posted(since).filter((event) => event.type === 'SNAPSHOT' || event.type === 'STATE_CHANGED')).toEqual(
          []
        );
      }
      expect(input.getAttribute('virtualkeyboardpolicy')).toBe('auto');
    }
  );

  it('keeps replacement template loading independent of cancelled document requests', async () => {
    const { host, posted, requestsFor, send, respondTo, toolbarAction } = await mountRuntime();
    vi.spyOn(Date, 'now').mockReturnValue(1000);
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const openTemplates = async () => {
      await toolbarAction('templates');
      return requestsFor('load-linuxdo-templates').at(-1);
    };
    const oldRequest = await openTemplates();
    await send(initMessage({ documentEpoch: 1 }));
    const currentRequest = await openTemplates();
    expect(currentRequest.payload.requestId).not.toBe(oldRequest.payload.requestId);
    const templateRequests = posted().filter(({ payload }) => payload.action === 'load-linuxdo-templates');
    expect(templateRequests.map(({ payload }) => payload.documentEpoch)).toEqual([0, 1]);
    await respondTo(oldRequest, templateResult('old', '旧模板', '旧正文'));
    expect(host.textContent).not.toContain('旧模板');
    expect(host.textContent).toContain('正在读取模板…');
    expect(host.querySelector('.error')).toBeNull();
    await respondTo(currentRequest, templateResult('new', '新模板', '新正文'));
    expect(host.textContent).toContain('新模板');
    expectExcludes(host.textContent, '正在读取模板…', '旧模板');
  });

  it.each([
    ['rich', 'cancel'],
    ['source', 'failure'],
    ['rich', 'insertion-failure']
  ] as const)('does not refocus or modify the %s draft after upload %s', async (mode, outcome) => {
    const runtime = await mountInput(mode, '保留草稿');
    const { host, input, readDraft } = runtime;
    await runtime.command({ name: 'focus' });
    await runtime.toolbarAction('upload-image');
    const request = runtime.requestsFor('upload-image').at(-1);
    await runtime.activateToolbarUpload(request);
    expect(document.activeElement).not.toBe(input);
    expect((await readDraft('pending-image')).markdown.trim()).toBe('保留草稿');
    if (outcome === 'insertion-failure') {
      const editor = (input as HTMLElement & { editor: Editor }).editor;
      vi.spyOn(editor, 'chain').mockImplementationOnce(() => {
        throw new Error('插入失败');
      });
    }
    await runtime.respondTo(
      request,
      outcome === 'insertion-failure'
        ? { result: { markdown: '![测试](https://example.com/image.png)' } }
        : outcome === 'failure'
          ? { error: '上传失败' }
          : {}
    );
    expect(document.activeElement).not.toBe(input);
    expect(host.querySelector('.composer-image-upload')).toBeNull();
    expect(runtime.toolbarState().imageBusy).toBe(false);
    const snapshot = await readDraft('after-picker');
    expect(snapshot.markdown.trim()).toBe('保留草稿');
    if (outcome === 'failure')
      expect(runtime.posted()).toContainEqual(
        expect.objectContaining({ type: 'ERROR', payload: expect.objectContaining({ message: '上传失败' }) })
      );
  });

  it('resolves newly inserted uploads but fails closed for malformed or foreign-site short URLs', async () => {
    const { host, requestsFor, command, respondTo } = await mountRuntime();
    await command({ name: 'insert-markdown', markdown: '![new](upload://aB12.webp)' });
    const lookup = requestsFor('resolve-linuxdo-upload').at(-1);
    await respondTo(lookup, { result: { url: 'https://cdn.example.com/aB12.webp' } });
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
    const { host, requestsFor, send, respondTo, readDraft } = await mountRuntime({ markdown });
    const preview = () => host.querySelector<HTMLImageElement>('.composer-image img')!;
    const failedLookup = requestsFor('resolve-linuxdo-upload').at(-1);
    await respondTo(failedLookup, { error: 'lookup unavailable' });
    expect(host.querySelector('.composer-image-feedback')!.textContent).toContain('图片加载失败');
    await clickButton(host, '.composer-image-feedback');
    const lookup = requestsFor('resolve-linuxdo-upload').at(-1);
    expect(lookup.payload.requestId).not.toBe(failedLookup.payload.requestId);
    await respondTo(lookup, { result: { url: 'https://cdn.example.com/abc123.png' } });
    expect(preview().src).toBe('https://cdn.example.com/abc123.png');
    await imageEvent('error', preview());
    await clickButton(host, '.composer-image-feedback');
    expect(preview().src).toBe('https://cdn.example.com/abc123.png');
    const loadedPreview = preview();
    await send(modeMessage('source'));
    await send(modeMessage('rich'));
    expect(preview()).toBe(loadedPreview);
    expect(preview().src).toBe('https://cdn.example.com/abc123.png');
    const snapshot = await readDraft('upload-preview');
    expect(snapshot.markdown.trim()).toBe(markdown);
  });

  it('restarts identical upload previews for the replacement document', async () => {
    const markdown = '![photo](upload://abc123.png)';
    const { host, requestsFor, send, respondTo, readDraft } = await mountRuntime({
      markdown
    });
    const requests = () => requestsFor('resolve-linuxdo-upload');
    const oldRequest = requests().at(-1);
    await send(initMessage({ documentEpoch: 1, markdown }));
    expect(requests()).toHaveLength(2);
    await respondTo(oldRequest, { result: { url: 'https://cdn.example.com/old.png' } });
    expect(host.querySelector<HTMLImageElement>('.composer-image img')!.hasAttribute('src')).toBe(false);
    await respondTo(requests().at(-1), { result: { url: 'https://cdn.example.com/new.png' } });
    expect(host.querySelector<HTMLImageElement>('.composer-image img')!.src).toBe('https://cdn.example.com/new.png');
    expect(host.querySelector('.composer-image-feedback')!.textContent).not.toContain('图片加载失败');
    const snapshot = await readDraft('replacement-preview');
    expect(snapshot).toMatchObject({ revision: 0, isEmpty: false });
    expect(snapshot.markdown.trim()).toBe(markdown);
  });

  it.each(casePairs(['nodeseek', 'linuxdo'], ['rich', 'source'], 'second'))(
    'clears the submitted %s %s document before the next reply',
    async (site, mode) => {
      const { host, posted, send, command, readDraft } = await mountRuntime({
        site,
        mode,
        markdown: '已发送正文'
      });
      await command({ name: 'insert-markdown', markdown: '补充内容' });
      await send(initMessage({ documentEpoch: 7, site, mode, discourseEmoji: [] }));
      expect(host.querySelector('.ProseMirror')?.textContent).toBe('');
      expect(host.querySelector('.cm-content')?.textContent || '').toBe('');
      expect(posted().findLast((event) => event.type === 'READY').payload.documentEpoch).toBe(7);
      const snapshot = await readDraft('next-reply');
      expect(snapshot).toMatchObject({ markdown: '', isEmpty: true, pendingNodeSeekPolls: [] });
    }
  );

  it('reports trusted input without treating programmatic editor updates as activity', async () => {
    const add = vi.spyOn(document, 'addEventListener');
    const remove = vi.spyOn(document, 'removeEventListener');
    const { host, root, posted, send } = await mountRuntime();
    try {
      const captures = (options?: boolean | EventListenerOptions) => options === true || (options && options.capture);
      const registered = add.mock.calls.find(([event, , options]) => event === 'input' && captures(options));
      expect(registered).toBeDefined();
      const input = registered![1] as (event: Event) => void;
      await send(snapshotMessage('passive-read'));
      input({ isTrusted: false } as Event);
      expect(posted().map((message) => message.type)).not.toContain('USER_INTERACTION');
      input({ isTrusted: true } as Event);
      expect(posted().filter((event) => event.type === 'USER_INTERACTION')).toEqual([
        { type: 'USER_INTERACTION', payload: {} }
      ]);
      await act(async () => root.unmount());
      host.remove();
      expect(
        remove.mock.calls.some(
          ([event, handler, options]) => event === 'input' && handler === input && captures(options)
        )
      ).toBe(true);
    } finally {
      add.mockRestore();
      remove.mockRestore();
    }
  });
  it.each(['nodeseek', 'linuxdo'] as const)(
    'keeps pending and failed %s reply images visible and retries without changing the document',
    async (site) => {
      const markdown = '![长图](https://example.com/long.png "原图标题")';
      const { host, send } = await mountRuntime({ site, markdown });
      const dom = editorDocument(host);
      const { editor } = dom;
      const original = editor.getMarkdown();
      const feedback = dom.querySelector<HTMLButtonElement>('.composer-image-feedback');
      expect(feedback?.textContent).toBe('图片加载中…');
      expect(feedback?.hidden).toBe(false);
      const first = dom.querySelector('img')!;
      await imageEvent('error', first);
      expect(feedback?.textContent).toBe('图片加载失败，点击重试');
      expect(feedback?.disabled).toBe(false);
      await act(async () => feedback!.click());
      const retry = dom.querySelector('img')!;
      expect(retry).not.toBe(first);
      expect(retry.getAttribute('src')).toBe(first.getAttribute('src'));
      await imageEvent('load', first);
      expect(feedback?.hidden).toBe(false);
      await imageEvent('load', retry);
      expect(feedback?.hidden).toBe(true);
      expect(retry.hidden).toBe(false);
      expect(editor.getMarkdown()).toBe(original);
      expect(editor.can().undo()).toBe(false);
      await send(modeMessage('source'));
      await send(modeMessage('rich'));
      expect(editor.getMarkdown()).toBe(original);
      expect(dom.querySelector('img')).toBe(retry);
    }
  );

  it.each(['load', 'error', 'pending'] as const)(
    'deletes a selected %s image with the IME before the browser resets its selection',
    async (status) => {
      const markdown = '![图片](https://example.com/image.png)\n\n保留文字';
      const { host } = await mountRuntime({ markdown });
      const dom = editorDocument(host);
      const { editor } = dom;
      for (const inputType of ['deleteContentBackward', 'deleteContentForward']) {
        const image = dom.querySelector<HTMLImageElement>('.composer-image img')!;
        if (status !== 'pending') await imageEvent(status, image);
        const feedback = dom.querySelector<HTMLButtonElement>('.composer-image-feedback')!;
        expect(image.hidden).toBe(status !== 'load');
        expect(feedback.hidden).toBe(status === 'load');
        expect(feedback.disabled).toBe(status !== 'error');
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
      const dom = editorDocument(host);
      const { editor } = dom;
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
    const dom = editorDocument(host);
    const { editor } = dom;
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
    const { host, requestsFor, send, activateToolbarUpload, respondTo, toolbarAction, toolbarState } =
      await mountSource(markdown);
    await send(modeMessage('rich'));
    const editor = editorDocument(host).editor;
    expect(() => editor.state.doc.check()).not.toThrow();
    await act(async () => editor.commands.setTextSelection(editor.state.doc.content.size - 1));
    await toolbarAction('upload-image');
    const request = requestsFor('upload-image').at(-1);
    await activateToolbarUpload(request);
    await respondTo(request, { result: { markdown: '![第四张](https://example.com/four.png)' } });
    expect(() => editor.state.doc.check()).not.toThrow();
    expect(host.querySelectorAll('.composer-image')).toHaveLength(4);
    expect(toolbarState().imageBusy).toBe(false);
    expect(editor.getText()).toContain('前文');
    expect(editor.getText()).toContain('后文');
  });

  it.each([
    ['nodeseek', '[![封面](https://example.org/p.jpg)](https://example.org/article)'],
    ['nodeseek', String.raw`[![封面\]图](https://example.org/p.jpg)](https://example.org/article)`],
    ['linuxdo', '[![封面[正面]](upload://cover.jpg "图片")](https://example.org/article "文章 [![ 示例")'],
    ['linuxdo', '[![封面](upload://cover.jpg "图片")](https://example.org/article "文章")'],
    ['linuxdo', String.raw`[![封面](upload://cover.jpg '图片 "标题" \\\\ 路径')](https://example.org/article)`],
    ['nodeseek', `[![封面](https://example.org/p.jpg)](https://example.org/article '文章 "标题"')`],
    ['nodeseek', String.raw`[![封面[图]](<https://example.org/photo\>).jpg>)](<https://example.org/article 2>)`],
    ['linuxdo', String.raw`![封面\]图](upload://cover.jpg)`],
    ['nodeseek', String.raw`![a\\[b]c](https://example.org/p.jpg)`],
    ['nodeseek', '`` 代码 `[![封面[正面]](https://example.org/p.jpg)](https://example.org/article)` 结束 ``'],
    ['linuxdo', '```` `示例 `` 双 ``` 三` ````'],
    ['nodeseek', '[`A```B`](https://example.org/code "示例")', 'A```B'],
    ['linuxdo', '[见 www.example.com 的 `X``Y` 说明](https://example.org/code "示例")', 'X``Y'],
    ['nodeseek', '![预留](<> "待补图")'],
    ['linuxdo', `[报告.pdf|attachment](upload://report.pdf '附件 "标题"')`]
  ] as const)(
    '[WRITE-05] keeps images and links after editing a different paragraph on %s #%#',
    async (site, linked, expectedCode?: string) => {
      const options = { site, intentKind: 'edit-topic' } as const;
      const next = '[下篇](https://example.org/next)';
      const { host, send, readDraft } = await mountSource('介绍\n\n' + linked + next, options);
      await send(modeMessage('rich'));
      const editor = editorDocument(host).editor;
      const untouched = editor.getJSON().content!.slice(1);
      expect(untouched[0]?.type).toBe(/^\[?!\[/.test(linked) ? 'image' : 'paragraph');
      if (linked.startsWith('`')) expect(untouched[0]?.content?.[0]?.marks).toContainEqual({ type: 'code' });
      if (linked.startsWith('[![')) expect(untouched[0]?.attrs?.imageLink?.href).toBeTruthy();
      if (expectedCode) {
        editor.state.doc.check();
        const link = editorDocument(host).querySelector('a');
        expect(link?.querySelector('code')?.textContent).toBe(expectedCode);
        expect(link?.getAttribute('href')).toBe('https://example.org/code');
        expect(link?.title).toBe('示例');
      }
      await act(async () => editor.view.dispatch(editor.state.tr.insertText('新增', 1)));
      const draft = await readDraft('after');
      expect(draft.mode).toBe('rich');
      expect(draft.markdown).toContain('新增介绍');
      expect(draft.markdown).toContain(next);
      await send(initMessage({ ...options, markdown: draft.markdown }));
      expect(editor.getJSON().content!.slice(1)).toEqual(untouched);
    }
  );

  it.each([
    ['`', 'chart``x'],
    ['```', 'mermaid`a``b'],
    ['`', 'graphviz``x'],
    ['`', 'plain``x'],
    ['`', '[spoiler]literal[/spoiler]'],
    ['```', 'chart`a``[details]sample[/details]']
  ])(
    '[WRITE-05] keeps inline code and the next block separate after another paragraph is edited and reopened (#%#)',
    async (delimiter, text) => {
      const markdown = 'intro\n\nP' + delimiter + text + delimiter + 'Q\n\n```js\nbody\n```';
      const { host, send, readDraft } = await mountRuntime({ markdown });
      const editor = editorDocument(host).editor;
      const untouched = editor.getJSON().content!.slice(1);
      expect(untouched[0]?.content?.[1]).toEqual({ type: 'text', text, marks: [{ type: 'code' }] });
      expect(untouched[1]).toMatchObject({ type: 'codeBlock', attrs: { language: 'js' } });
      await act(async () => editor.view.dispatch(editor.state.tr.insertText('新增', 1)));
      const draft = await readDraft('after');
      expect(draft.markdown).toContain('新增intro');
      await send(initMessage({ markdown: draft.markdown }));
      expect(editor.getJSON().content!.slice(1)).toEqual(untouched);
    }
  );

  it('turns an image gap into one text paragraph and preserves images through undo and mode switches', async () => {
    const markdown = '![第一张](https://example.com/one.png)\n\n![第二张](https://example.com/two.png)';
    const { host, send, command } = await mountRuntime({ markdown });
    const dom = editorDocument(host);
    const { editor } = dom;
    await act(async () =>
      editor.view.dispatch(editor.state.tr.setSelection(new GapCursor(editor.state.doc.resolve(1))))
    );
    expect(editor.state.selection.$from.parent.type.name).toBe('paragraph');
    expect(editor.getJSON().content?.map((node) => node.type)).toEqual(['image', 'paragraph', 'image', 'paragraph']);
    const withTextGap = editor.getMarkdown();
    expect(withTextGap.replace(/\n{3,}/g, '\n\n').trim()).toBe(markdown);
    await command({ name: 'insert-markdown', markdown: '两图之间' });
    expect(dom.children[1]?.textContent).toBe('两图之间');
    await command({ name: 'undo' });
    expect(editor.getMarkdown()).toBe(withTextGap);
    expect(dom.querySelectorAll('img')).toHaveLength(2);
    await send(modeMessage('source'));
    await send(modeMessage('rich'));
    expect(editor.getMarkdown()).toBe(withTextGap);
    expect(editor.getJSON().content?.map((node) => node.type)).toEqual(['image', 'paragraph', 'image', 'paragraph']);
    expect(dom.querySelectorAll('img')).toHaveLength(2);
  });

  it.each(['nodeseek', 'linuxdo'] as const)('places typing after uploaded %s images', async (site) => {
    const { host, requestsFor, command, activateToolbarUpload, respondTo, toolbarAction } = await mountRuntime({
      site
    });
    await toolbarAction('upload-image');
    const request = requestsFor('upload-image').at(-1);
    await activateToolbarUpload(request);
    await respondTo(request, {
      result: { markdown: '![第一张](https://example.com/one.png)\n\n![第二张](https://example.com/two.png)' }
    });
    const dom = editorDocument(host);
    const { editor } = dom;
    expect(editor.state.selection.$from.parent.type.name).toBe('paragraph');
    expect(editor.state.selection.$from.nodeBefore).toBeNull();
    await command({ name: 'focus' });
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
    await command({ name: 'insert-markdown', markdown: '图片下方继续输入' });
    expect(editor.getJSON().content?.map((node) => node.type)).toEqual(['image', 'image', 'paragraph']);
    expect(dom.lastElementChild?.textContent).toBe('图片下方继续输入');
  });

  it.each([false, true])(
    'keeps typing after an uploaded image before existing content (first image selected: %s)',
    async (firstSelected) => {
      const { host, requestsFor, command, activateToolbarUpload, respondTo, toolbarAction } = await mountRuntime({
        markdown: `${firstSelected ? '![首图](https://example.com/first.png)' : '前文'}\n\n![原有图片](https://example.com/old.png)`
      });
      const dom = editorDocument(host);
      const { editor } = dom;
      await act(async () =>
        firstSelected ? editor.commands.setNodeSelection(0) : editor.commands.setTextSelection(3)
      );
      await toolbarAction('upload-image');
      const request = requestsFor('upload-image').at(-1);
      await activateToolbarUpload(request);
      await respondTo(request, { result: { markdown: '![上传图片](https://example.com/new.png)' } });
      await command({ name: 'insert-markdown', markdown: '继续输入' });
      const content = editor.state.doc.content.content.map((node) =>
        node.type.name === 'image' ? node.attrs.src : node.textContent
      );
      expect(content.slice(0, 4)).toEqual([
        firstSelected ? 'https://example.com/first.png' : '前文',
        'https://example.com/new.png',
        '继续输入',
        'https://example.com/old.png'
      ]);
    }
  );

  it('focuses the source input only after its pane is visible and preserves the document', async () => {
    const { host } = await mountRuntime({ markdown: '保留正文', runtimeStyle: true, waitForFrame: false });
    const richInput = host.querySelector<HTMLElement>('.ProseMirror')!;
    const pane = host.querySelector<HTMLElement>('.source-pane')!;
    await act(async () => richInput.focus());
    expect(document.activeElement).toBe(richInput);

    const frames = captureFrames();
    const observedFocus: { active: boolean; display: string }[] = [];
    const originalFocus = HTMLElement.prototype.focus;
    const focus = vi.spyOn(HTMLElement.prototype, 'focus').mockImplementation(function (this: HTMLElement, options) {
      if (this.classList.contains('cm-content') && pane.contains(this))
        observedFocus.push({ active: pane.classList.contains('active'), display: getComputedStyle(pane).display });
      originalFocus.call(this, options);
    });
    try {
      await act(async () => {
        dispatchHostMessage(modeMessage('source'));
        // Exercise a frame before the external bridge update commits.
        frames.flush();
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
      frames.restore();
    }
  });

  it.each(['rich', 'source'] as const)(
    'returns from expressions before focusing the next %s editing mode',
    async (nextMode) => {
      const { host, send, toolbarAction } = await mountRuntime({
        site: 'nodeseek',
        mode: nextMode === 'rich' ? 'source' : 'rich',
        markdown: '保留正文'
      });
      await toolbarAction('emoji');
      const expressions = () => host.querySelector<HTMLElement>('[data-expression-cache]')!;
      expect(expressions().hidden).toBe(false);
      const hiddenAtFocus: boolean[] = [];
      const focus = HTMLElement.prototype.focus;
      const spy = vi.spyOn(HTMLElement.prototype, 'focus').mockImplementation(function (this: HTMLElement, options) {
        if (this === bodyInput(host, nextMode)) hiddenAtFocus.push(expressions().hidden === true);
        focus.call(this, options);
      });
      try {
        await send(modeMessage(nextMode));
        expect(hiddenAtFocus).toContain(true);
        expect(hiddenAtFocus).not.toContain(false);
        expect(document.activeElement).toBe(bodyInput(host, nextMode));
      } finally {
        spy.mockRestore();
      }
      expect(expressions().hidden).toBe(true);
      expect(host.querySelector('.ProseMirror')?.textContent).toBe('保留正文');
    }
  );
  it('scrolls to the top only when changing sticker categories', async () => {
    const { host, toolbarAction } = await mountRuntime({ site: 'nodeseek' });
    await toolbarAction('emoji');
    const panel = host.querySelector<HTMLElement>('[data-expression-cache="stickers"]')!;
    const body = panel.querySelector<HTMLElement>('.builder-body')!;
    const rail = panel.querySelector<HTMLElement>('.category-rail')!;
    const categories = rail.querySelectorAll<HTMLButtonElement>('button');
    const firstImage = panel.querySelector<HTMLImageElement>('.expression-grid:not([hidden]) img')!;
    await imageEvent('load', firstImage);
    const select = async (index: number, scrollTop: number, expected: number) => {
      body.scrollTop = scrollTop;
      await act(async () => categories[index]!.click());
      expect(body.scrollTop).toBe(expected);
    };
    await select(1, 180, 0);
    await select(0, 120, 0);
    expect(panel.querySelector('.expression-grid:not([hidden]) img')).toBe(firstImage);
    await select(0, 60, 60);
  });

  it.each([
    ['nodeseek', 'rich', 'reply'],
    ['nodeseek', 'source', 'create-topic'],
    ['linuxdo', 'rich', 'create-topic'],
    ['linuxdo', 'source', 'private-message']
  ] as const)('preserves %s %s expressions, focus and scroll position in a %s', async (site, mode, intentKind) => {
    const { panel, body, reopen, visibleButtons, posted, readDraft } = await openExpressions(
      { site, mode, intentKind },
      'smile',
      'smirk'
    );
    const search = panel.querySelector<HTMLInputElement>('input[type="search"]');
    if (search) {
      await act(async () => {
        search.focus();
        setInputValue(search!, 'smi');
      });
    }
    const focus = document.activeElement;
    body.scrollTop = 120;
    const buttons = [...visibleButtons()].slice(0, 2);
    const images = buttons.map((button) => button.querySelector('img')!);
    for (const image of images) await imageEvent('load', image);
    for (const button of buttons) {
      await act(async () => button.click());
      expect(panel.hidden).toBe(false);
      expect(document.activeElement).toBe(focus);
      expect(body.scrollTop).toBe(120);
      if (search) expect(search.value).toBe('smi');
      expectExpressionPanel(posted());
    }
    expect((await readDraft('consecutive-expressions')).markdown).toBe(
      site === 'linuxdo'
        ? ':smile::smirk:'
        : NODESEEK_STICKER_CATEGORIES[0]!.items
            .slice(0, 2)
            .map((item) => item.code)
            .join('')
    );
    await clickButton(panel, 'button[aria-label="关闭"]');
    expect(panel.hidden).toBe(true);
    const reopened = await reopen();
    const current = visibleButtons();
    images.forEach((image, index) => expect(current[index]?.querySelector('img')).toBe(image));
    const currentBody = reopened.querySelector<HTMLElement>('.builder-body')!;
    expect(currentBody.scrollTop).toBe(120);
  });

  it.each(['nodeseek', 'linuxdo'] as const)(
    'retries failed %s expressions with backoff without inserting or reloading a successful image',
    async (site) => {
      const { panel, body, visibleButtons, readDraft } = await openExpressions(
        { site, markdown: 'draft', waitForFrame: false },
        'first',
        'second'
      );
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const [button, neighbor] = visibleButtons();
      const image = () => button.querySelector('img')!;
      const url = image().src;
      const loaded = neighbor.querySelector('img')!;
      await imageEvent('load', loaded);
      body.scrollTop = 180;
      const delays: number[] = [];
      for (let attempt = 0; attempt < 7; attempt++) {
        const pending = image();
        await imageEvent('error', pending);
        expect(button.getAttribute('aria-label')).toContain('重试');
        const start = Date.now();
        await act(async () => {
          vi.advanceTimersToNextTimer();
        });
        expect(image()).not.toBe(pending);
        expect(image().src).toBe(url);
        expect(button.getAttribute('aria-busy')).toBe('true');
        delays.push(Date.now() - start);
      }
      // Avoid tight retry loops and indefinite stalls while allowing different backoff schedules.
      expect(Math.min(...delays)).toBeGreaterThanOrEqual(500);
      expect(Math.max(...delays)).toBeLessThanOrEqual(60000);
      expect(delays.at(-1)).toBeGreaterThan(delays[0]);
      // Taps before an image loads may only retry and never insert an invisible code.
      await act(async () => button.click());
      const failed = image();
      await imageEvent('error', failed);
      await act(async () => button.click());
      const manual = image();
      expect(manual).not.toBe(failed);
      expect((await readDraft('retry')).markdown).toBe('draft');
      await imageEvent('load', manual);
      await advanceRetryTime(60000);
      expect(image()).toBe(manual);
      expect(button.getAttribute('aria-busy')).toBe('false');
      expect(neighbor.querySelector('img')).toBe(loaded);
      expect(body.scrollTop).toBe(180);
      await act(async () => button.click());
      expect(panel.hidden).toBe(false);
      expect((await readDraft('loaded')).markdown).toContain(
        site === 'linuxdo' ? ':first:' : NODESEEK_STICKER_CATEGORIES[0].items[0].code
      );
    }
  );

  it.each(['nodeseek', 'linuxdo'] as const)(
    'cancels queued %s expression retries when the panel closes or the composer becomes inactive',
    async (site) => {
      const { host, root, send, command, reopen, panel, button } = await mountRetryPanel(site, 'first');
      const image = () => button.querySelector('img')!;
      for (const close of [
        () => clickButton(panel, 'button[aria-label="关闭"]'),
        () => command({ name: 'blur' }),
        () => send(readOnlyMessage(true))
      ]) {
        const pending = image();
        await imageEvent('error', pending);
        await close();
        await advanceRetryTime(60000);
        expect(panel.hidden).toBe(true);
        expect(image()).toBe(pending);
        await send(readOnlyMessage(false));
        await reopen();
        const reopened = image();
        expect(reopened).not.toBe(pending);
        // Late callbacks and the old timer cannot reset the replacement attempt.
        await imageEvent('error', pending);
        await advanceRetryTime(60000);
        expect(image()).toBe(reopened);
      }
      const pending = image();
      const scheduled = watchEditorTimers();
      await imageEvent('error', pending);
      const retry = scheduled();
      await act(async () => root.unmount());
      retry.expectCancelled();
      host.remove();
      await advanceRetryTime(60000);
    }
  );

  it.each(['nodeseek', 'linuxdo'] as const)(
    'pauses failed %s expression retries while the WebView document is hidden',
    async (site) => {
      const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
      const { panel, button } = await mountRetryPanel(site, 'first');
      const failed = button.querySelector('img')!;
      await imageEvent('error', failed);
      visibility.mockReturnValue('hidden');
      await act(async () => document.dispatchEvent(new Event('visibilitychange')));
      await advanceRetryTime(60000);
      expect(button.querySelector('img')).toBe(failed);
      expect(panel.hidden).toBe(false);
      visibility.mockReturnValue('visible');
      await act(async () => document.dispatchEvent(new Event('visibilitychange')));
      const resumed = button.querySelector('img')!;
      expect(resumed).not.toBe(failed);
      await imageEvent('load', resumed);
      await advanceRetryTime(60000);
      expect(button.querySelector('img')).toBe(resumed);
    }
  );

  it('pauses failed sticker retries while another category is selected', async () => {
    const { panel, button } = await mountRetryPanel('nodeseek');
    const categories = panel.querySelectorAll<HTMLButtonElement>('.category-rail button');
    const failed = button.querySelector('img')!;
    await imageEvent('error', failed);
    await act(async () => categories[1]!.click());
    await advanceRetryTime(60000);
    expect(button.querySelector('img')).toBe(failed);
    await act(async () => categories[0]!.click());
    const retry = button.querySelector('img')!;
    expect(retry).not.toBe(failed);
    await imageEvent('error', retry);
    await advanceRetryTime(60000);
    expect(button.querySelector('img')).not.toBe(retry);
  });

  it.each(['rich', 'source'] as const)(
    'revalidates identical %s Markdown after account and pending-poll state changes',
    async (mode) => {
      const markdown =
        '`literal`\n\n<!-- wz:nodeseek-poll:local1234 -->\n\nnsapp://stardust-receive?member_id=123&ref_id=100&diff=5&description=test&onetime=true';
      const { send, readDraft } = await mountRuntime({
        markdown,
        mode,
        site: 'nodeseek',
        nodeSeekMemberId: '123'
      });
      const snapshot = async (requestId: string) => {
        return (await readDraft(requestId)).validationIssues;
      };
      expect(await snapshot('missing-sidecar')).toEqual([expect.objectContaining({ code: 'missing-poll-sidecar' })]);
      await send(
        initMessage({
          site: 'nodeseek',
          markdown,
          mode,
          nodeSeekMemberId: '456',
          pendingNodeSeekPolls: [{ ...publicNodeSeekPoll(), localId: 'local1234' }]
        })
      );
      expect(await snapshot('changed-account')).toEqual([
        expect.objectContaining({ code: 'stardust-receiver-mismatch' })
      ]);
    }
  );

  it.each([
    ['[poll', 0, 'linuxdo-poll'],
    ['İ [DeTaIlS]broken', 2, 'linuxdo-details'],
    ['İİ [PoLl]broken', 3, 'linuxdo-poll']
  ])('keeps UTF-16 error positions in %s', async (markdown, from, code) => {
    const { readDraft } = await mountSource(String(markdown));
    expect((await readDraft('unicode-offset')).validationIssues).toContainEqual(
      expect.objectContaining({ code, from })
    );
  });

  it.each(['[details]broken', '`[details]code`\n\n[details]broken'])(
    'reuses a complete code-range result for repeated snapshots of %s',
    async (markdown) => {
      const { readDraft } = await mountSource(markdown);
      const parser = vi.spyOn(Object.getPrototypeOf(markdownLanguage().language.parser), 'parse');
      for (const requestId of ['first-check', 'second-check']) {
        expect((await readDraft(requestId)).validationIssues).toEqual([
          expect.objectContaining({ code: 'linuxdo-details', from: markdown.lastIndexOf('[details]') })
        ]);
      }
      expect(parser.mock.calls.filter(([input]) => input === markdown).length).toBeLessThanOrEqual(1);
    }
  );

  it.each([
    ['[spoiler]İİ[/spoiler]TAIL', '[spoiler]İİ[/spoiler]', 'TAIL'],
    ['[details]İ[/details]\nNEXT', '[details]İ[/details]', 'NEXT'],
    ['İ\n\n[details]x[/details]', '[details]x[/details]', 'İ']
  ])('keeps Unicode private blocks and adjacent editable text intact in %s', (markdown, raw, adjacent) => {
    const editor = createMarkdownEditor(markdown);
    const output = editor.getMarkdown();
    expect(output).toContain(raw);
    expect(output).toContain(adjacent);
    if (raw === '[details]İ[/details]') {
      const html = document.createElement('div');
      html.innerHTML = editor.getHTML();
      expect(html.querySelector('.card-body')?.textContent).toBe('İ');
    }
  });

  it.each(['poll', 'details', 'spoiler'])('reports the outer unclosed %s at its UTF-16 offset (WRITE-05)', (tag) => {
    const prefix = '😀 İ ' + '\\[' + tag + ']\n';
    const outer = `[${tag}]`;
    const markdown = prefix + outer + `outer[${tag.toUpperCase()}]inner[/${tag}]`;
    expect(analyzeMarkdown(markdown, 'linuxdo').issues).toEqual([
      expect.objectContaining({ code: `linuxdo-${tag}`, from: prefix.length, to: prefix.length + tag.length + 1 })
    ]);
    expect(analyzeMarkdown(markdown + `[/${tag}]`, 'linuxdo').issues).toEqual([]);
  });

  it('ignores escaped markers but still pairs tags after a literal backslash (WRITE-05)', async () => {
    const markdown = String.raw`\[details]text \[spoiler] \[poll`;
    const { readDraft } = await mountSource(markdown, { site: 'linuxdo' });
    expect((await readDraft('escaped-tags')).validationIssues).toEqual([]);
    expect(analyzeMarkdown(String.raw`\\[details]text\[/details]`, 'linuxdo').issues).toEqual([
      expect.objectContaining({ code: 'linuxdo-details', from: 2 })
    ]);
  });

  it('keeps nested and adjacent mixed-case private blocks intact across code and escapes (WRITE-05)', () => {
    const outer = [
      '[DeTaIlS=outer]one',
      '[details]inner[/DETAILS]',
      '[spoiler]two[/spoiler]',
      '`[/details]` and \\[/details]',
      '',
      '~~~text',
      '[/details]',
      '~~~',
      '',
      'end[/dEtAiLs]'
    ].join('\n');
    const next = '[SPOILER]more[/spoiler]';
    const markdown = outer + next + 'tail';
    expect(analyzeMarkdown(markdown, 'linuxdo').issues).toEqual([]);
    const nodes = createMarkdownEditor(markdown).getJSON().content!;
    expect(nodes.map((node) => node.type)).toEqual(['forumPrivateBlock', 'forumPrivateBlock', 'paragraph']);
    expect(nodes[0]?.attrs?.raw).toBe(outer);
    expect(nodes[1]?.attrs?.raw).toBe(next);
    expect(nodes[2]?.content).toEqual([{ type: 'text', text: 'tail' }]);
  });

  it('keeps a Markdown link separate from a later private block with the same label (WRITE-05)', () => {
    const block = '[details][链接](https://example.org/answer)[/details]';
    const markdown = '[details](https://example.org)\n\n' + block + '[spoiler]隐藏[/spoiler]后文';
    const editor = createMarkdownEditor(markdown);
    const nodes = editor.getJSON().content!;
    expect(nodes[0]?.content?.[0]).toMatchObject({
      text: 'details',
      marks: [expect.objectContaining({ type: 'link' })]
    });
    expect(nodes[1]).toMatchObject({ type: 'forumPrivateBlock', attrs: { raw: block } });
    expect(editor.getMarkdown()).toBe(markdown);
  });

  it('ignores private tags inside code at the start of a paragraph and keeps a following real card (WRITE-05)', () => {
    const example = '[details]example[/details]';
    const real = '[details]actual[/details]';
    const editor = createMarkdownEditor('`' + example + '`' + real + 'tail');
    const nodes = editor.getJSON().content!;
    expect(nodes[0]?.content?.[0]).toEqual({ type: 'text', text: example, marks: [{ type: 'code' }] });
    expect(nodes[1]).toMatchObject({ type: 'forumPrivateBlock', attrs: { raw: real } });
    expect(nodes[2]?.content).toEqual([{ type: 'text', text: 'tail' }]);
  });

  it('keeps private block boundaries local to each nested quotation (WRITE-05)', () => {
    const inner = '[details]inner[/details]';
    const outer = '[DETAILS]outer quote[/details]';
    const last = '[details]after[/details]';
    const continuation = '[details]z[/details]';
    const editor = createMarkdownEditor(`> ${outer}\n${continuation}!\n>\n> > ${inner}\n\n${last}`);
    const blocks: string[] = [];
    editor.state.doc.descendants((node) => {
      if (node.type.name === 'forumPrivateBlock') blocks.push(String(node.attrs.raw).trimEnd());
    });
    expect(blocks).toEqual([outer, continuation, inner, last]);
  });

  it('keeps work on the remaining input bounded as the number of private blocks grows (WRITE-05)', () => {
    const tokenizer = composerEditorExtensions().find((node) => node.name === 'forumPrivateBlock')?.config
      .markdownTokenizer;
    if (!tokenizer) throw new Error('Missing private block tokenizer');
    const tokenize = tokenizer.tokenize;
    let work = 0;
    // Charge operations on this tokenizer's input only. Marked owns token boundaries and continuation.
    const measured = vi.spyOn(tokenizer, 'tokenize').mockImplementation((source, tokens, lexer) => {
      const input = Object.assign(source, {
        slice(start?: number, end?: number) {
          const text = source.slice(start, end);
          work += text.length;
          return text;
        },
        indexOf(text: string, start = 0) {
          const at = source.indexOf(text, start);
          work += (at < 0 ? source.length : at + text.length) - Math.min(Math.max(start, 0), source.length);
          return at;
        },
        matchAll(pattern: RegExp) {
          work += source.length;
          return source.matchAll(pattern);
        }
      });
      return tokenize(input, tokens, lexer);
    });
    try {
      for (const size of [64, 512]) {
        const blocks = Array.from({ length: size }, (_, i) => `[details]${i}[/details]`);
        const markdown = blocks.join('\n');
        measured.mockClear();
        work = 0;
        const nodes = createMarkdownEditor(markdown).getJSON().content!;
        expect(nodes.map((node) => node.attrs?.raw?.trimEnd())).toEqual(blocks);
        expect(measured).toHaveBeenCalled();
        expect(work).toBeLessThan(markdown.length * 8);
      }
    } finally {
      measured.mockRestore();
    }
  });

  it('preserves mixed-case private markers, their first closing tag and adjacent Markdown', () => {
    const blocks = [
      '[DeTaIlS=Info]İ A[/DETAILS]',
      '[WrAp=scroll]İ B[/wRaP]',
      '[MaTh]π[/MATH]',
      '$$x^2$$',
      '::: warning\nbody\n:::',
      '[ToC]',
      '<!-- ToC -->',
      '```GrApHvIz\ngraph G {}\n```',
      '[Future-Tag]\n[/future]\nkeep\n[/FUTURE-TAG]',
      '[Legacy-Tag]\nkeep\n[/LEGACY]'
    ];
    const markdown = [
      'İ [link](https://example.com)',
      ...blocks,
      '[/details] remains ordinary text',
      '```js\nconst example = "[spoiler]code[/spoiler]";\n```'
    ].join('\n\n');
    const editor = createMarkdownEditor(markdown);
    const output = editor.getMarkdown();
    for (const raw of blocks) expect(output).toContain(raw);
    expect(output).toContain('[link](https://example.com)');
    expect(output).toContain('remains ordinary text');
    expect(output).toContain('const example = "[spoiler]code[/spoiler]";');
  });

  it.each([
    ['```chart\nx\n```', 'chart'],
    ['````MeRmAiD\nx\n```\nmore\n`````', 'mermaid'],
    ['  ```graphviz\nx\n  ```', 'graphviz']
  ])('[WRITE-05] keeps only the complete diagram fence in %j as a card', (raw, kind) => {
    const editor = createMarkdownEditor('intro\n' + raw + '\nnext');
    const nodes = editor.getJSON().content!;
    expect(nodes.map((node) => node.type)).toEqual(['paragraph', 'forumPrivateBlock', 'paragraph']);
    expect(nodes[1]?.attrs).toMatchObject({ kind, raw });
    expect(nodes[2]?.content).toEqual([{ type: 'text', text: 'next' }]);
    expect(createMarkdownEditor(editor.getMarkdown()).getJSON()).toEqual(editor.getJSON());
  });

  it.each([
    ['```chart\nx', 'x'],
    ['````mermaid\nx\n```', 'x\n```'],
    ['~~~graphviz\nx\n~~~', 'x'],
    ['  ```js\n  x\n  ```', 'x']
  ])('[WRITE-05] keeps ordinary code and incomplete diagrams editable in %j', (raw, text) => {
    const editor = createMarkdownEditor(raw);
    const code = editor.getJSON().content![0]!;
    expect(code.type).toBe('codeBlock');
    expect(code.content).toEqual([{ type: 'text', text }]);
    expect(createMarkdownEditor(editor.getMarkdown()).getJSON().content![0]).toEqual(code);
  });

  it('round-trips GFM and protected site syntax without losing attributes or escaping emoji', () => {
    const table = '| 名称 | 数量 |\n| :--- | ---: |\n| A\\|B | 2 |';
    const syntax = [
      'Emoji :grinning_face:',
      '[poll type=multiple results=on_close min=1 max=2 public=true chartType=pie future="keep me"]\n# 标题\n* A\n* B\n[/poll]',
      'nsapp://stardust-receive?unknown=keep&member_id=42&ref_id=7&description=Pay&diff=5&onetime=true',
      '```mermaid\ngraph TD\n  A --> B\n```',
      '++下划线++',
      '时间：[date=2026-08-25 time=17:00 timezone="Asia/Shanghai"]',
      '脚注[^note]',
      '[^note]: 保留脚注内容',
      '[future-block mode="keep"]\n未知正文\n[/future-block]'
    ];
    const output = createMarkdownEditor([table, ...syntax].join('\n\n')).getMarkdown();
    expect(output).toMatch(/\| 名称\s+\| 数量\s+\|/);
    expectIncludes(output, '| A\\|B', ...syntax);
    expect(createMarkdownEditor(output).getMarkdown()).toBe(output);
  });

  it.each([
    ['inline code', '`[poll`'],
    ['fenced code', '```text\n[poll\n```'],
    ['indented code', '    [poll'],
    ['ordinary links', '[details](https://example.test/) [poll results](#a) [spoiler-free](#b)'],
    ['unit spans', '<table><tr><td rowspan="1" colspan=\'1\'>A</td><th colspan=1>B</th></tr></table>']
  ])('keeps private syntax inert inside %s', async (_name, markdown) => {
    const { readDraft } = await mountSource(markdown);

    expect((await readDraft('code-validation', 'SNAPSHOT')).validationIssues).toEqual([]);
  });

  it.each(['colspan="2"', 'rowspan=3'])('reports a real merged cell in a source snapshot (%s)', async (attribute) => {
    const { readDraft } = await mountSource(`<table><tr><td ${attribute}>正文</td></tr></table>`);
    const snapshot = await readDraft('merged-validation', 'SNAPSHOT');
    expect(snapshot.validationIssues).toContainEqual(expect.objectContaining({ code: 'merged-table' }));
  });

  it('keeps a legacy Stardust card readable but blocks publishing its invalid Ref', async () => {
    const markdown =
      'nsapp://stardust-receive?member_id=54874&ref_id=1&description=Pay+with+Stardust&diff=1&onetime=false';
    const { readDraft } = await mountSource(markdown, { site: 'nodeseek' });

    const snapshot = await readDraft('legacy-stardust-ref', 'SNAPSHOT');

    expect(snapshot.markdown).toContain('ref_id=1');
    expect(snapshot.validationIssues).toContainEqual(expect.objectContaining({ code: 'stardust-ref-invalid' }));
  });

  it('maps a pending source upload and rejects a mode switch without losing edits', async () => {
    const { posted, send, command, activateToolbarUpload, respondTo, readDraft, toolbarAction } =
      await mountSource('保留正文');

    await toolbarAction('upload-image');
    const uploadRequest = posted().findLast(isHostRequest('upload-image'));
    await command({ name: 'insert-markdown', markdown: '用户输入' });
    await send(modeMessage('rich'));
    await activateToolbarUpload(uploadRequest);
    await respondTo(uploadRequest, { result: { markdown: '![上传图片](https://example.com/image.png)' } });
    const snapshot = await readDraft('source-upload', 'SNAPSHOT');

    expect(snapshot).toMatchObject({ mode: 'source' });
    expectIncludes(snapshot.markdown, '用户输入', '![上传图片](https://example.com/image.png)');
    expect(
      posted().find(
        (entry: { type: string; payload?: { code?: string } }) =>
          entry.type === 'ERROR' && entry.payload?.code === 'image-upload-pending'
      )
    ).toBeDefined();
  });

  it('inserts a LinuxDo template before its usage counter settles', async () => {
    const { host, posted, respondTo, readDraft, toolbarAction } = await mountRuntime({ markdown: '已有正文' });

    await toolbarAction('templates');
    const loadRequest = posted().findLast(isHostRequest('load-linuxdo-templates'));
    await respondTo(loadRequest, templateResult('template-1', '测试模板', '模板正文'));
    await clickButton(host, '[aria-label="动态模板"] .template-list button');
    const usageRequest = posted().findLast(isHostRequest('use-linuxdo-template'));
    expect((await readDraft('template-before-usage', 'SNAPSHOT')).markdown).toContain('模板正文');
    await respondTo(usageRequest, { error: '计数失败' });
    expect((await readDraft('template-after-failure', 'SNAPSHOT')).markdown).toContain('模板正文');
    expect(
      posted().find(
        (entry: { type: string; payload?: { code?: string } }) =>
          entry.type === 'ERROR' && entry.payload?.code === 'template-usage-failed'
      )
    ).toBeDefined();
  });

  it('keeps a line-leading LinuxDo date in its dedicated inline node', () => {
    const raw = '[date=2026-08-26 time=12:00:00 timezone="Asia/Shanghai"]';
    const editor = createMarkdownEditor(raw);

    expect(editor.getJSON().content?.[0]?.content?.[0]?.type).toBe('linuxdoDate');
    const rendered = document.createElement('div');
    rendered.innerHTML = editor.getHTML();
    expect(rendered.textContent).toBe('日期 · 2026-08-26 12:00:00');
    expect(editor.getMarkdown()).toBe(raw);
  });

  it('accepts literal LinuxDo tags in NodeSeek source and still validates merged tables', async () => {
    const markdown = '说明 [details] 示例，以及 [poll] 与 [spoiler]';
    const { send, readDraft } = await mountSource(markdown, { site: 'nodeseek' });
    expect(await readDraft('literal')).toMatchObject({ markdown, validationIssues: [] });
    await send(modeMessage('rich'));
    expect((await readDraft('literal-rich')).mode).toBe('rich');
    await send(
      initMessage({
        site: 'nodeseek',
        mode: 'source',
        markdown: markdown + '\n\n<table><tr><td colspan="2">A</td></tr></table>'
      })
    );
    expect((await readDraft('merged')).validationIssues).toEqual([expect.objectContaining({ code: 'merged-table' })]);
  });

  it('keeps expression previews out of the Markdown document', () => {
    const editor = createMarkdownEditor(':wink:');

    expect(editor.getJSON().content?.[0]?.content?.[0]).toEqual({
      type: 'forumExpression',
      attrs: { raw: ':wink:' }
    });
    expect(editor.getMarkdown()).toBe(':wink:');
  });

  it('keeps source-inserted NodeSeek atoms after a terminal table across mode changes', async () => {
    const { host, send, command, readDraft, toolbarAction } = await mountRuntime({
      mode: 'source',
      site: 'nodeseek'
    });
    await command({
      name: 'insert-markdown',
      markdown: '| 验收项 | 结果 |\n| --- | --- |\n| 表格 | 通过 |'
    });

    await toolbarAction('poll');
    await submitNodeSeekPoll(host, '设备验收投票');
    await toolbarAction('stardust');
    await clickButton(host, '[aria-label="Stardust 收款卡片"] .primary');

    vi.stubGlobal(
      'URL',
      vi.fn(() => {
        throw new Error('custom schemes are not parseable in this WebView');
      })
    );
    await send(modeMessage('rich'));
    expect(host.querySelector('[data-composer-node="pending-nodeseek-poll"]')).not.toBeNull();
    expect(host.querySelector('[data-composer-node="nodeseek-stardust"]')).not.toBeNull();
    await send(modeMessage('source'));
    const snapshot = await readDraft('source-node-atoms', 'SNAPSHOT');
    expect(snapshot.markdown).toMatch(/\| 表格\s+\| 通过\s+\|\n{2,}<!-- wz:nodeseek-poll:/);
    expect(snapshot.markdown).toContain('\n\nnsapp://stardust-receive?');
  });

  it('keeps a writable paragraph and independent undo history after switching modes at a terminal table', async () => {
    const markdown = '| 表头 |\n| --- |\n| 内容 |';
    const { host, readDraft, send, command } = await mountRuntime({ markdown, site: 'nodeseek' });
    await send(modeMessage('source'));
    await send(modeMessage('rich'));
    await command({ name: 'undo' });
    const before = (await readDraft('rich-sync-undo')).markdown;
    expect(before).toMatch(/\|\s*内容\s*\|/);
    const editor = editorDocument(host).editor;
    await act(async () => editor.commands.setTextSelection(editor.state.doc.content.size - 1));
    await command({ name: 'insert-markdown', markdown: '最后输入' });
    expect((await readDraft('rich-user-input')).markdown).toMatch(/内容\s*\|\n+最后输入/);
    await command({ name: 'undo' });
    expect((await readDraft('rich-user-undo')).markdown).toBe(before);
  });

  it('pastes two tables as separate GFM tables and undoes the paste in one step', async () => {
    const before = '# 原标题\n\n原正文';
    const { host, command, readDraft } = await mountRuntime({ markdown: before });
    const editor = editorDocument(host).editor;
    const table = (title: string) => `<table><tbody><tr><td>${title}</td></tr><tr><td>数据</td></tr></tbody></table>`;
    await act(async () => {
      editor.commands.setTextSelection(editor.state.doc.content.size - 1);
      editor.view.pasteHTML(
        table('表一') + '<p>两表之间</p>' + table('表二'),
        Object.assign(new Event('paste', { bubbles: true, cancelable: true }), { clipboardData: null })
      );
    });
    expect([...host.querySelectorAll('th')].map((cell) => cell.textContent)).toEqual(['表一', '表二']);
    const pasted = (await readDraft('tables')).markdown;
    expectIncludes(pasted, '# 原标题', '原正文', '表一', '表二', '两表之间', '数据');
    await command({ name: 'undo' });
    expect((await readDraft('undo-paste')).markdown).toBe(before);
    await command({ name: 'redo' });
    expect((await readDraft('redo-paste')).markdown).toBe(pasted);
  });

  it('rejects a merged HTML table with one host message before paste changes the document', async () => {
    const alert = vi.spyOn(window, 'alert').mockImplementation(() => undefined);
    const table = '<table><tr><td colspan="2">x</td></tr></table>';
    const { host, posted } = await mountRuntime({ documentEpoch: 7, markdown: '正文' });
    const editor = editorDocument(host).editor;
    await act(async () => {
      const paste = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
      Object.defineProperty(paste, 'clipboardData', {
        value: { getData: (type: string) => (type === 'text/html' ? table : '') }
      });
      editor.view.pasteHTML(table, paste);
    });
    expect(editor.getMarkdown()).toBe('正文');
    expect(posted().filter((item) => item.type === 'ERROR')).toEqual([
      { type: 'ERROR', payload: expect.objectContaining({ code: 'merged-table-paste', documentEpoch: 7 }) }
    ]);
    expect(sanitizePastedHtml(table)).toBe('');
    expect(alert).not.toHaveBeenCalled();
    expect(sanitizePastedHtml('<p onclick="evil()">safe<script>evil()</script></p>')).toBe('<p>safe</p>');
  });

  it('authorizes styles for both editors under the WebView CSP', async () => {
    const { send } = await mountRuntime();
    expect(document.querySelector<HTMLStyleElement>('style[data-tiptap-style]')?.nonce).toBe('wz-composer-runtime');
    await send(modeMessage('source'));
    const codeMirrorStyle = [...document.querySelectorAll<HTMLStyleElement>('style')].find((style) =>
      style.textContent.includes('.cm-content')
    );
    expect(codeMirrorStyle?.nonce).toBe('wz-composer-runtime');
  });

  async function checkPollOptions(builder: HTMLElement, defaults?: [string, string]) {
    const options = () => builder.querySelectorAll('input[aria-label^="投票选项 "]');
    expect(options()).toHaveLength(2);
    if (defaults)
      defaults.forEach((text, index) => {
        expect(builder.querySelector<HTMLInputElement>(`input[aria-label="投票选项 ${index + 1}"]`)?.value).toBe(text);
      });
    await clickButton(builder, 'button[aria-label="添加投票选项"]');
    expect(options()).toHaveLength(3);
    await clickButton(builder, 'button[aria-label="删除投票选项 3"]');
    expect(options()).toHaveLength(2);
  }

  it('hides table controls while correcting a missing NodeSeek poll title', async () => {
    const { host, toolbarAction } = await mountRuntime({ site: 'nodeseek' });
    await toolbarAction('table');
    expect(document.querySelector('[aria-label="表格操作"]')).not.toBeNull();
    await toolbarAction('poll');
    expect(document.querySelector('[aria-label="表格操作"]')).toBeNull();
    await toolbarAction('poll');
    await checkPollOptions(findDialog(host, 'NodeSeek 投票')!, ['选项一', '选项二']);
    await clickButton(host, '[aria-label="NodeSeek 投票"] .primary');
    expect(host.querySelector('[aria-label="NodeSeek 投票"] .error')?.textContent).toBe('请输入投票标题');
    await act(async () => {
      host
        .querySelector<HTMLInputElement>('[aria-label="NodeSeek 投票"] input[aria-label="投票标题"]')!
        .dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(host.querySelector('[aria-label="NodeSeek 投票"] .error')).toBeNull();
  });

  it('returns focus to the editor after correcting an invalid link', async () => {
    const { host, toolbarAction } = await mountRuntime({ site: 'nodeseek' });
    const editable = host.querySelector<HTMLElement>('.ProseMirror')!;
    await toolbarAction('link');
    const linkPopover = document.querySelector<HTMLElement>('[aria-label="链接设置"]')!;
    expect(linkPopover).not.toBeNull();
    const linkInput = linkPopover.querySelector<HTMLInputElement>('input[type="url"]')!;
    linkInput.focus();
    await act(async () => {
      setInputValue(linkInput, 'not-a-url');
      buttonByLabel(linkPopover, '应用链接')!.click();
    });
    expect(linkPopover.querySelector('.error')?.textContent).toBe('请输入完整的 http/https 链接');
    expect(linkInput.getAttribute('aria-invalid')).toBe('true');
    expect(linkPopover.querySelector('[role="alert"]')?.id).toBe(linkInput.getAttribute('aria-describedby'));
    await act(async () => {
      setInputValue(linkInput, 'https://example.com');
      buttonByLabel(linkPopover, '应用链接')!.click();
      await new Promise(requestAnimationFrame);
    });
    expect(host.querySelector('a[href="https://example.com"]')?.textContent).toBe('链接文字');
    expect(document.querySelector('[aria-label="链接设置"]')).toBeNull();
    expect(document.activeElement).toBe(editable);
  });

  it('preserves the recipient and all edited fields when reopening a NodeSeek payment card', async () => {
    const { host, readDraft, toolbarAction } = await mountRuntime({ site: 'nodeseek' });
    const originalURL = URL;
    vi.stubGlobal(
      'URL',
      vi.fn(() => {
        throw new Error('custom schemes are not parseable in this WebView');
      })
    );
    await toolbarAction('stardust');
    const field = (name: string) =>
      [...findDialog(host, 'Stardust 收款卡片')!.querySelectorAll('label')]
        .find((label) => label.textContent.trim() === name)!
        .querySelector('input')!;
    expect(field('Ref ID').value).toMatch(/^\d+$/);
    await act(async () => {
      setInputValue(field('数额'), '17');
      setInputValue(field('备注'), 'Book club');
      field('一次性付款').click();
      setInputValue(field('Ref ID'), '123456');
    });
    await clickButton(host, '[aria-label="Stardust 收款卡片"] .primary');
    vi.stubGlobal('URL', originalURL);
    const stardustCard = host.querySelector<HTMLElement>('[data-composer-node="nodeseek-stardust"]');
    expectIncludes(
      stardustCard?.textContent,
      '17 Stardust 收款卡片',
      '收款人 #54874 · Ref 123456',
      'Book club',
      '一次性付款'
    );
    const elementFromPoint = Object.getOwnPropertyDescriptor(document, 'elementFromPoint');
    Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => stardustCard });
    try {
      await act(async () => {
        for (const type of ['mousedown', 'mouseup']) {
          stardustCard!.dispatchEvent(
            new MouseEvent(type, { bubbles: true, cancelable: true, clientX: 1, clientY: 1 })
          );
        }
        await new Promise(requestAnimationFrame);
      });
    } finally {
      if (elementFromPoint) Object.defineProperty(document, 'elementFromPoint', elementFromPoint);
      else Reflect.deleteProperty(document, 'elementFromPoint');
    }
    await toolbarAction('stardust');
    expect(field('收款人').value).toBe('54874');
    expect(field('数额').value).toBe('17');
    expect(field('备注').value).toBe('Book club');
    expect(field('一次性付款').checked).toBe(true);
    expect(field('Ref ID').value).toBe('123456');
    await clickButton(host, '[aria-label="Stardust 收款卡片"] button[aria-label="关闭"]');
    const snapshot = await readDraft('node-capabilities', 'SNAPSHOT');
    expect(snapshot.markdown).toContain(
      'nsapp://stardust-receive?member_id=54874&ref_id=123456&description=Book+club&diff=17&onetime=true'
    );
  });

  it('keeps source list and table boundaries when returning to rich mode', async () => {
    const { host, readDraft, toolbarAction, send } = await mountSource('原文', { site: 'nodeseek' });
    await toolbarAction('ordered-list');
    expect((await readDraft('source-list')).markdown).toContain('1. 列表项');
    await toolbarAction('table');
    expect((await readDraft('source-gfm-table', 'SNAPSHOT')).markdown).toMatch(/\n\n\| 表头 1 \| 表头 2 \|/);
    await send(modeMessage('rich'));
    expect(host.querySelector('table')).not.toBeNull();
  });

  it('updates all rich previews when replacing a catalog with duplicate names', async () => {
    const first = { name: 'smile', url: 'https://linux.do/first.png' };
    const duplicate = { name: first.name, url: 'https://linux.do/second.png' };
    const { host, command } = await mountRuntime({ markdown: ':smile::smile:', discourseEmoji: [first, duplicate] });
    expect(expressionUrls(host)).toEqual([first.url, first.url]);
    await command({ name: 'set-discourse-emoji', discourseEmoji: [duplicate] });
    expect(expressionUrls(host)).toEqual([duplicate.url, duplicate.url]);
  });

  it('keeps table commands contextual and the document strict GFM', async () => {
    const { host, replyFor, send, toolbarAction, toolbarState } = await mountRuntime({
      nodeSeekMemberId: null,
      runtimeStyle: true,
      site: 'nodeseek'
    });

    await toolbarAction('table');
    expect(buttonByLabel(host, '表头')).toBeNull();
    expect(toolbarState().table).toBe(true);
    const editable = host.querySelector<HTMLElement>('.ProseMirror')!;
    expect(document.activeElement).toBe(editable);
    const tableActions = document.querySelector(tableToolbar);
    expect(tableActions).not.toBeNull();
    for (const label of ['合并单元格', '拆分单元格']) {
      expect(document.querySelector(`button[aria-label="${label}"]`)).toBeNull();
    }
    const selectTableMenuItem = async (triggerLabel: string, itemLabel: string) => {
      await clickTableAction(triggerLabel);
      const item = document.querySelector<HTMLButtonElement>(
        `[role="menu"][aria-label="${triggerLabel}"] button[aria-label="${itemLabel}"]`
      );
      expect(item?.disabled).toBe(false);
      await clickAndWaitForFrame(item!);
    };

    const tableCount = host.querySelectorAll('table').length;
    await toolbarAction('table');
    expect(host.querySelectorAll('table')).toHaveLength(tableCount);

    const editor = editorDocument(host).editor;
    const selectCell = (row: number, column: number) => {
      const cell = host.querySelector('table')!.rows[row]!.cells[column]!;
      return act(async () => editor.commands.setTextSelection(editor.view.posAtDOM(cell.querySelector('p')!, 0)));
    };
    for (const [row, column, text] of [
      [0, 0, '参照'],
      [1, 0, '下方'],
      [0, 1, '右侧']
    ] as const) {
      await selectCell(row, column);
      await act(async () => editor.commands.insertContent(text));
    }
    for (const [menu, selector, inserts, remove, neighbor] of [
      ['行操作', 'table tr > :first-child', ['在上方插入', '在下方插入'], '删除当前行', '下方'],
      ['列操作', 'table tr:first-child > *', ['在左侧插入', '在右侧插入'], '删除当前列', '右侧']
    ] as const) {
      const cells = () => [...host.querySelectorAll(selector)].map((cell) => cell.textContent);
      const original = cells();
      expect(original.slice(0, 2)).toEqual(['参照', neighbor]);
      for (const [index, insert] of inserts.entries()) {
        await selectCell(0, 0);
        await selectTableMenuItem(menu, insert);
        const expected = original.slice();
        expected.splice(index, 0, '');
        expect(cells()).toEqual(expected);
        expect(host.querySelectorAll('table tr:first-child td, table tr:not(:first-child) th')).toHaveLength(0);
        expect(document.activeElement).toBe(editable);
        await selectCell(menu === '行操作' ? index : 0, menu === '列操作' ? index : 0);
        await selectTableMenuItem(menu, remove);
        expect(cells()).toEqual(original);
      }
    }
    await selectCell(0, 1);
    await clickTableAction('列对齐');
    const alignmentMenu = document.querySelector('[role="menu"][aria-label="列对齐"]');
    expect(alignmentMenu?.querySelector('button[aria-label="左对齐"]')?.getAttribute('aria-checked')).toBe('true');
    await act(async () => {
      buttonByLabel(alignmentMenu!, '居中')!.click();
      await new Promise(requestAnimationFrame);
      dispatchHostMessage(snapshotMessage('gfm-table'));
    });
    const snapshot = replyFor('gfm-table', 'SNAPSHOT');
    expect(snapshot.payload.snapshot.markdown).toContain(':---:');
    for (const row of host.querySelector('table')!.rows) {
      expect(row.cells[1].style.textAlign).toBe('center');
      expect(row.cells[0].style.textAlign).not.toBe('center');
    }

    await send(modeMessage('source'));
    expect(document.querySelector(tableToolbar)).toBeNull();
    await send(modeMessage('rich'));
    expect(document.querySelector(tableToolbar)).not.toBeNull();

    await send(initMessage({ site: 'nodeseek', discourseEmoji: [] }));
    expect(document.querySelector(tableToolbar)).toBeNull();
    expect(toolbarState().table).toBe(false);
    expect(host.querySelector('table')).toBeNull();
  });

  it('keeps template errors that arrive before the panel opens and retries the request', async () => {
    const { host, command, requestsFor, respondTo } = await mountRuntime();
    await command({ name: 'toolbar-action', documentEpoch: 0, action: 'templates' });
    await respondTo(requestsFor('load-linuxdo-templates')[0], { error: '模板服务未响应' });
    await respondTo(requestsFor('prepare-panel')[0]);
    const panel = findDialog(host, '动态模板')!;
    expect(panel.textContent).toContain('模板服务未响应');
    expect(panel.textContent).not.toContain('没有可用模板');
    await clickButton(panel, '[role="alert"] button');
    await respondTo(requestsFor('load-linuxdo-templates')[1], templateResult('ok', '已恢复模板', '内容'));
    expect(panel.textContent).toContain('已恢复模板');
    expect(panel.querySelector('[role="alert"]')).toBeNull();
  });

  it('keeps a late template failure out of the poll form', async () => {
    const { host, toolbarAction, requestsFor, respondTo } = await mountRuntime();
    await toolbarAction('templates');
    await clickButton(findDialog(host, '动态模板')!, '[aria-label="关闭"]');
    await toolbarAction('poll');
    await respondTo(requestsFor('load-linuxdo-templates')[0], { error: '模板服务未响应' });
    expect(findDialog(host, 'LinuxDo 投票')!.textContent).not.toContain('模板服务未响应');
  });

  it('preserves LinuxDo emoji previews when editing the source and restoring Markdown', async () => {
    const names = ['piñata', 'türkiye', '+1:t3', 'wave:t3', 'smile'];
    const { host, send, readDraft } = await openExpressions({ markdown: '前文' }, ...names);
    const urls = emojiImages(...names).map(({ url }) => url);
    for (const name of names) await clickButton(host, 'button[aria-label="' + name + '"]');
    expect(expressionUrls(host)).toEqual(urls);
    await send(modeMessage('source'));
    const source = sourceView(host);
    const markdown = source.state.doc.toString() + '尾';
    await changeSource(source, { from: source.state.doc.length, insert: '尾' });
    await send(modeMessage('rich'));
    expect(expressionUrls(host)).toEqual(urls);
    expect((await readDraft('after-source')).markdown).toEqual(markdown);
    await send(initMessage({ markdown, discourseEmoji: emojiImages(...names), documentEpoch: 1 }));
    expect(expressionUrls(host)).toEqual(urls);
  });

  it('keeps valid emoji in the initial document and catalog updates after a bad entry', async () => {
    const url = 'https://linux.do/images/emoji/blue.png';
    const validName = 'a'.repeat(100);
    const discourseEmoji = composerEmojiCatalog({
      smile: url,
      [validName + 'b']: url,
      bad: 'https://',
      external: 'data:image/png;base64,ignored',
      long: url + 'x'.repeat(2048),
      [validName]: url
    });
    const markdown = '前:smile::' + validName + ':';
    const { host, command } = await mountRuntime({ markdown, discourseEmoji });
    expect(expressionUrls(host)).toEqual([url, url]);
    const updated = 'https://linux.do/images/emoji/green.png';
    await command({
      name: 'set-discourse-emoji',
      discourseEmoji: composerEmojiCatalog({ ['z'.repeat(101)]: url, smile: updated })
    });
    expect(expressionUrls(host)).toEqual([updated]);
  });

  it('renders an existing emoji after a late catalog arrives and serializes the same code on insertion', async () => {
    const { host, command, readDraft, toolbarAction } = await mountRuntime({ markdown: 'draft :grinning_face:' });
    const existingExpression = host.querySelector<HTMLElement>('[data-composer-node="forum-expression"]');
    expect(existingExpression?.querySelector('img')).toBeNull();

    const url = 'https://linux.do/images/emoji/grinning-face.png';
    await command({ name: 'set-discourse-emoji', discourseEmoji: [{ name: 'grinning_face', url }] });
    expect(expressionUrls(host)).toEqual([url]);

    await toolbarAction('emoji');
    await clickButton(host, 'button[aria-label="grinning face"]');
    expect(expressionUrls(host)).toEqual([url, url]);
    expect((await readDraft('linuxdo-capabilities', 'SNAPSHOT')).markdown.match(/:grinning_face:/g)).toHaveLength(2);
  });

  it('inserts a hard line break in the rich body', async () => {
    const { host, toolbarAction } = await mountRuntime({ markdown: 'draft' });
    await toolbarAction('private');
    const breaks = () => host.querySelectorAll('.ProseMirror br:not(.ProseMirror-trailingBreak)');
    const initialBreaks = breaks().length;
    await clickLinuxDoTool(host, '硬换行');
    expect(breaks()).toHaveLength(initialBreaks + 1);
    expect(host.querySelector('.ProseMirror')?.textContent).not.toContain('\\');
  });

  it('keeps adjacent private blocks and returns insertion to trailing text', async () => {
    const { host, command, readDraft, toolbarAction } = await mountRuntime();

    await toolbarAction('private');
    await clickLinuxDoTool(host, 'Details');
    await toolbarAction('private');
    await clickLinuxDoTool(host, 'Spoiler');
    await command({ name: 'insert-markdown', markdown: '尾部文字' });
    const snapshot = await readDraft('private-blocks', 'SNAPSHOT');
    expect(snapshot.markdown.trim().split(/\n\n+/)).toEqual([
      expect.stringMatching(/^\[details="详情"\][\s\S]*\[\/details\]$/),
      expect.stringMatching(/^\[spoiler\][\s\S]*\[\/spoiler\]$/),
      '尾部文字'
    ]);
    expect(host.querySelectorAll('[data-composer-node="forum-private-block"]')).toHaveLength(2);
  });

  it.each(['甲乙', '甲\n乙', '甲\n\n乙'])(
    'formats the selected source code %j using the matching Markdown boundaries',
    async (text) => {
      const { host, toolbarAction, send } = await mountSource('前' + text + '后');
      const view = sourceView(host);
      await act(async () => view.dispatch({ selection: { anchor: 1, head: 1 + text.length } }));
      await toolbarAction('code');
      const block = text.includes('\n');
      const fence = block ? '```' : '`';
      const code = block ? '\n' + text + '\n' : text;
      const gap = block ? '\n\n' : '';
      expect(view.state.doc.toString()).toBe('前' + gap + fence + code + fence + gap + '后');
      await send(modeMessage('rich'));
      expect(editorDocument(host).querySelector(block ? 'pre code' : 'p code')?.textContent).toBe(text);
    }
  );

  it.each([
    ['code', 'a`b'],
    ['code', '`a``b`'],
    ['code', ' a`b '],
    ['code', 'a\n```\nb'],
    ['code-block', 'a\n````\nb']
  ] as const)('preserves backticks in %s selections %j (WRITE-05)', async (action, text) => {
    const { host, toolbarAction, send, command } = await mountSource('前' + text + '后');
    const view = sourceView(host);
    await act(async () => view.dispatch({ selection: { anchor: 1, head: 1 + text.length } }));
    await toolbarAction(action);
    await command({ name: 'undo' });
    expect(view.state.doc.toString()).toBe('前' + text + '后');
    await command({ name: 'redo' });
    await send(modeMessage('rich'));
    const doc = editorDocument(host);
    expect(Array.from(doc.querySelectorAll('code'), (code) => code.textContent)).toEqual([text]);
  });

  it('[WRITE-05] formats a diagram example as inline code without swallowing the next fence', async () => {
    const text = 'chart`a``b';
    const { host, toolbarAction, send } = await mountSource('前' + text + '后\n\n```js\nbody\n```');
    const view = sourceView(host);
    await act(async () => view.dispatch({ selection: { anchor: 1, head: 1 + text.length } }));
    await toolbarAction('code');
    await send(modeMessage('rich'));
    const doc = editorDocument(host);
    expect(doc.querySelector('p code')?.textContent).toBe(text);
    expect(doc.querySelector('pre code')?.textContent).toBe('body');
  });

  it('[WRITE-05] formats code inside a link without losing the destination or title', async () => {
    const text = 'X``Y';
    const markdown = '[' + text + '](/t/topic/123 "标题")';
    const { host, toolbarAction, send, command, readDraft } = await mountSource(markdown);
    const view = sourceView(host);
    await act(async () => view.dispatch({ selection: { anchor: 1, head: 1 + text.length } }));
    await toolbarAction('code');
    expect(view.state.selection.main.head).toBe(view.state.doc.toString().indexOf(']'));
    await command({ name: 'undo' });
    expect(view.state.doc.toString()).toBe(markdown);
    await command({ name: 'redo' });
    await send(modeMessage('rich'));
    const link = editorDocument(host).querySelector('a');
    expect(link?.querySelector('code')?.textContent).toBe(text);
    expect(link?.getAttribute('href')).toBe('/t/topic/123');
    expect(link?.title).toBe('标题');
    expect((await readDraft('formatted')).markdown).toBe(view.state.doc.toString());
  });

  it('[WRITE-05] formats code inside a link in rich mode and restores the original marks on undo', async () => {
    const markdown = '[**hello**](/docs "说明")';
    const { host, toolbarAction, readDraft, command } = await mountRuntime({ markdown });
    const doc = editorDocument(host);
    await act(async () => doc.editor.commands.setTextSelection({ from: 1, to: 6 }));
    await toolbarAction('code');
    expect(doc.querySelector('a code')?.textContent).toBe('hello');
    expect(doc.querySelector('strong')).toBeNull();
    expect((await readDraft('code-link')).markdown).toBe('[`hello`](/docs "说明")');
    await command({ name: 'undo' });
    expect(doc.querySelector('a strong')?.textContent).toBe('hello');
    expect((await readDraft('undo-link')).markdown).toBe(markdown);
  });

  function readArticle(editor: Editor) {
    return new DOMParser().parseFromString(nodeSeekMarkdownToHtml(editor.getMarkdown()), 'text/html');
  }

  it.each(['Q1. What?\nQ2. Why?', 'v2. New version', 'foo\n2. More', 'hello\nDr. Smith', '1. Q1. What?\n2. Q2. Why?'])(
    '[WRITE-05] does not turn text into a new list in %s',
    (source) => {
      const editor = createMarkdownEditor(source);
      for (const current of [editor, createMarkdownEditor(editor.getMarkdown())]) {
        expect(current.view.dom.querySelectorAll('ol')).toHaveLength(source.startsWith('1.') ? 1 : 0);
        expect(current.state.doc.textContent).toContain(source.startsWith('1.') ? 'Q1. What?' : source.split('\n')[0]);
      }
    }
  );

  it.each([
    ['1. First\n  2. Second\n  3. Third', 3],
    ['1.  foo\n   1. bar\n   2. baz\n2. last', 4]
  ] as const)('[WRITE-05] keeps list markers before the parent content column as siblings in %s', (source, count) => {
    const editor = createMarkdownEditor(source);
    for (const current of [editor, createMarkdownEditor(editor.getMarkdown())]) {
      expect(current.state.doc.child(0).childCount).toBe(count);
      expect(readArticle(current).querySelectorAll('body > ol > li')).toHaveLength(count);
    }
  });

  it.each([
    { site: 'nodeseek', parent: '1.', start: 2, nested: false },
    { site: 'nodeseek', parent: '1.', start: 2, nested: true },
    { site: 'linuxdo', parent: '1.', start: 12, nested: true },
    { site: 'nodeseek', parent: '-', start: 12, nested: true }
  ] as const)(
    '[WRITE-05] preserves numbered lines after a rich edit on $site ($parent, start $start, nested $nested)',
    async ({ site, parent, start, nested }) => {
      const indent = ' '.repeat(parent.length + 1);
      const lines = [`${start}. **red**`, `${start + 1}. blue`].map((line) => indent + line);
      const markdown = `intro\n\n${parent} Parent\n${nested ? '\n' : ''}${lines.join('\n')}`;
      const options = { site, intentKind: 'edit-topic', documentEpoch: 7 } as const;
      const { host, send, readDraft, replyFor } = await mountSource(markdown, options);
      await send(modeMessage('rich'));
      const { editor } = editorDocument(host);
      const check = (root: ParentNode) => {
        expect(root.querySelectorAll('li')).toHaveLength(nested ? 3 : 1);
        if (!nested) return expect(root.querySelector('li')?.textContent).toContain('2. red');
        const list = root.querySelector('li > ol')!;
        expect(list.getAttribute('start')).toBe(String(start));
        expect(list.querySelector('li strong')?.textContent).toBe('red');
        expect(list.lastElementChild?.textContent).toBe('blue');
      };
      check(editor.view.dom);
      await act(async () => editor.view.dispatch(editor.state.tr.insertText('updated ', 1)));
      const draft = await readDraft('list');
      expect(draft.markdown).toContain('updated intro');
      await send(submissionMessage('submit'));
      const submitted = replyFor('submit', 'SNAPSHOT').payload.snapshot;
      expect(submitted.markdown).toBe(draft.markdown);
      await send(initMessage({ ...options, markdown: draft.markdown }));
      check(editor.view.dom);
      if (site === 'nodeseek')
        check(new DOMParser().parseFromString(nodeSeekMarkdownToHtml(submitted.markdown), 'text/html'));
    }
  );

  it('[WRITE-05] reopens nested double-letter lists without splitting ordinary abbreviations', () => {
    const editor = createMarkdownEditor('1. Parent\n   Dr. Smith\n   AA. First\n   AB. Second\n2. Last');
    for (const current of [editor, createMarkdownEditor(editor.getMarkdown())]) {
      expect(current.view.dom.querySelectorAll('ol > li > ol > li')).toHaveLength(2);
      expect(current.state.doc.child(0).child(0).firstChild?.textContent).toContain('Dr. Smith');
    }
  });

  it.each([3, 4, 5, 6])('[WRITE-05] retains sibling list items indented %i spaces after reopening', (width) => {
    const children = ['1. Red', '2. Green', '3. Blue'].map((item) => ' '.repeat(width) + item);
    const editor = createMarkdownEditor(['1. Parent', ...children, '2. Next'].join('\n'));
    for (const current of [editor, createMarkdownEditor(editor.getMarkdown())]) {
      const list = current.state.doc.child(0);
      expect(list.childCount).toBe(2);
      const nested = list.child(0).child(1);
      expect(readArticle(current).querySelectorAll('ol > li > ol > li')).toHaveLength(3);
      expect(nested.content.content.map((item) => item.textContent)).toEqual(['Red', 'Green', 'Blue']);
    }
  });

  it.each([
    ['1. ```a``b``` end', 'code', 'a``b'],
    ['1. first\n   [spoiler]secret[/spoiler]', '.private-spoiler', ''],
    ['1. [spoiler]secret[/spoiler]', '.private-spoiler', '']
  ])('[WRITE-05] preserves the first list block in %s', async (first, selector, literal) => {
    const { host, readDraft } = await mountRuntime({ markdown: first + '\n2. next' });
    const doc = editorDocument(host);
    const saved = createMarkdownEditor((await readDraft('list')).markdown);
    if (literal) {
      const article = readArticle(saved);
      expect(article.querySelectorAll('ol > li')).toHaveLength(2);
      expect(article.querySelector('li code')?.textContent).toBe(literal);
    }
    for (const view of [doc, saved.view.dom]) {
      expect(view.querySelectorAll('ol > li')).toHaveLength(2);
      const block = view.querySelector('li ' + selector);
      expect(block).not.toBeNull();
      if (literal) {
        expect(block?.textContent).toBe(literal);
        expect(view.querySelector('li')?.firstElementChild?.textContent).toBe(literal + ' end');
      } else expect(view.textContent).not.toContain('secret');
    }
  });

  it('[WRITE-05] preserves separate code links and their titles on a round trip', () => {
    const editor = createMarkdownEditor('[`A`](/a)[`B`](/b "two")[`C`](/b "three")');
    const saved = createMarkdownEditor(editor.getMarkdown());
    expect(saved.getJSON()).toEqual(editor.getJSON());
    expect(saved.view.dom.querySelectorAll('a code')).toHaveLength(3);
    expect(
      Array.from(readArticle(saved).querySelectorAll('a'), (a) => [
        a.textContent,
        new URL(a.getAttribute('href')!, 'https://www.nodeseek.com').pathname
      ])
    ).toEqual([
      ['A', '/a'],
      ['B', '/b'],
      ['C', '/b']
    ]);
  });

  it('[WRITE-05] limits the link to its label when applying code across its boundary', async () => {
    const { host, toolbarAction, readDraft } = await mountRuntime({ markdown: '[npm](/tool) --help' });
    await act(async () => editorDocument(host).editor.commands.selectAll());
    await toolbarAction('code');
    const saved = createMarkdownEditor((await readDraft('mixed-link')).markdown);
    expect(saved.view.dom.querySelector('a[href="/tool"] code')?.textContent).toBe('npm');
    expect(saved.state.doc.textContent).toBe('npm --help');
    expect(readArticle(saved).querySelector('a code')?.textContent).toBe('npm');
    expect(saved.view.dom.querySelectorAll('code')).toHaveLength(2);
  });

  it('excludes rich-to-source synchronization from CodeMirror undo', async () => {
    const { send, command, readDraft } = await mountRuntime({ markdown: '保留正文' });

    await send(modeMessage('source'));
    await command({ name: 'undo' });
    const snapshot = await readDraft('source-undo', 'SNAPSHOT');
    expect(snapshot.markdown).toBe('保留正文');

    await command({ name: 'insert-markdown', markdown: '新增' });
    expect((await readDraft('source-user-edit')).markdown).toContain('新增');
    await command({ name: 'undo' });
    expect((await readDraft('source-user-undo', 'SNAPSHOT')).markdown).toBe('保留正文');
  });

  const pollRules = { canUseStaffResults: false, canCreate: true, maxOptions: 2, defaultPublic: true, minTrust: 1 };
  const designGroup = { id: 12, name: 'designers', displayName: '设计团队' };

  async function openGroupChooser(builder: HTMLElement) {
    await clickButton(builder, 'button[aria-label="展开高级设置"]');
    const trigger = buttonByLabel(builder, '允许用户组');
    expect(trigger).not.toBeNull();
    await act(async () => trigger!.click());
    return trigger!;
  }

  it('loads the searchable LinuxDo group chooser and derives a truthful poll card', async () => {
    const { host, posted, send, respondTo, readDraft, toolbarAction } = await mountRuntime();

    await toolbarAction('poll');
    const request = posted().findLast(isHostRequest('load-linuxdo-poll-capabilities'));
    expect(request).toBeDefined();
    await respondTo(request, {
      result: {
        groups: [
          { id: 10, name: 'staff', displayName: '管理人员' },
          { id: 11, name: 'trust_level_1', displayName: '信任级别 1' },
          { ...designGroup }
        ],
        ...pollRules
      }
    });

    const builder = findDialog(host, 'LinuxDo 投票')!;
    expect(builder.querySelector('select')).toBeNull();
    expect(buttonByLabel(builder, '添加投票选项')?.disabled).toBe(true);
    const groupTrigger = await openGroupChooser(builder);
    const search = document.querySelector<HTMLInputElement>('input[aria-label="搜索允许用户组"]');
    expect(search).not.toBeNull();
    await act(async () => setInputValue(search!, '信任'));
    const groupOption = buttonByLabel(document, '选择用户组 信任级别 1');
    expect(groupOption).not.toBeNull();
    expect(groupOption?.textContent).toContain('信任级别 1');
    await act(async () => groupOption!.click());
    const selectedGroup = buttonByLabel(builder, '移除用户组 信任级别 1');
    expect(selectedGroup).not.toBeNull();
    expect(groupTrigger?.textContent).toContain('信任级别 1');
    await act(async () => selectedGroup!.click());
    expect(buttonByLabel(builder, '移除用户组 信任级别 1')).toBeNull();
    await act(async () => groupOption!.click());
    expect(buttonByLabel(document, '仅 Staff')).toBeNull();

    const title = builder.querySelector<HTMLInputElement>('input[aria-label="投票标题"]');
    await act(async () => {
      setInputValue(title!, '真实标题');
      builder.querySelector<HTMLButtonElement>('.primary')!.click();
      await new Promise(requestAnimationFrame);
    });
    expect(host.querySelector('[data-composer-node="forum-private-block"]')?.textContent).toContain('真实标题');
    const snapshot = await readDraft('linuxdo-poll', 'SNAPSHOT');
    expectIncludes(snapshot.markdown, 'groups=trust_level_1', 'public=true');
    await send(modeMessage('source'));
    await send(modeMessage('rich'));
    expect(host.querySelector('[data-composer-node="forum-private-block"]')?.textContent).toContain('真实标题');
    await toolbarAction('poll');
    expect(posted().filter(isHostRequest('load-linuxdo-poll-capabilities'))).toHaveLength(2);
  });

  it('retries a failed LinuxDo group load through the current host request', async () => {
    const { host, posted, respondTo, toolbarAction } = await mountRuntime();
    const groupRequests = () => posted().filter(isHostRequest('load-linuxdo-poll-capabilities'));
    await toolbarAction('poll');
    const [firstRequest] = groupRequests();
    await respondTo(firstRequest, { error: '读取失败' });
    await clickButton(host, '[aria-label="LinuxDo 投票"] .inline-retry button');
    const requests = groupRequests();
    expect(requests).toHaveLength(2);
    expect(requests[1].payload.requestId).not.toBe(firstRequest.payload.requestId);
    await respondTo(requests[1], {
      result: {
        groups: [{ ...designGroup }],
        ...pollRules
      }
    });
    const builder = findDialog(host, 'LinuxDo 投票')!;
    const groupTrigger = await openGroupChooser(builder);
    const option = buttonByLabel(document, '选择用户组 设计团队');
    expect(option).not.toBeNull();
    await act(async () => option!.click());
    expect(groupTrigger.textContent).toContain('设计团队');
  });

  it('asks the host for current poll rules when reopening and preserves restricted settings on existing polls', async () => {
    const markdown =
      '[poll type=regular results=staff_only chartType=pie public=true]\n# Existing\n* Alpha\n* Beta\n[/poll]';
    const { host, posted, send, respondTo, toolbarAction } = await mountRuntime({ markdown });
    const groupRequests = () => posted().filter(isHostRequest('load-linuxdo-poll-capabilities'));
    const answer = async (canCreate: boolean, defaultPublic: boolean) =>
      respondTo(groupRequests().at(-1), {
        result: { ...defaultPollCapabilities(), canCreate, defaultPublic }
      });
    await toolbarAction('poll');
    await answer(true, false);
    await send(modeMessage('source'));
    await send(modeMessage('rich'));
    const composer = editorDocument(host);
    await act(async () => composer.editor.commands.setNodeSelection(0));
    await toolbarAction('poll');
    expect(groupRequests()).toHaveLength(2);
    await answer(false, false);
    const panel = findDialog(host, 'LinuxDo 投票')!;
    expect(panel.querySelector<HTMLButtonElement>('.primary')?.disabled).toBe(false);
    expect(panel.querySelector<HTMLSelectElement>('select')?.value).toBe('true');
    const results = buttonByLabel(panel, '结果显示')!;
    expect(results.textContent).toContain('仅 Staff');
    await act(async () => results.click());
    expect(buttonByLabel(document, '始终可见')).not.toBeNull();
    expect(buttonByLabel(document, '仅 Staff')).toBeNull();
    await act(async () => results.click());
    const chart = buttonByLabel(panel, '图表')!;
    expect(chart.textContent).toContain('饼图');
    await act(async () => chart.click());
    await clickButton(document, 'button[aria-label="柱状图"]');
    await clickAndWaitForFrame(panel.querySelector<HTMLButtonElement>('.primary')!);
    const blocks = host.querySelectorAll('[data-composer-node="forum-private-block"]');
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.textContent).toContain('Existing');
    const updated = composer.editor.state.doc.firstChild?.attrs.raw;
    expectIncludes(updated, 'results=staff_only', 'chartType=bar');
    expect(findDialog(host, 'LinuxDo 投票')).toBeNull();
  });

  it('incrementally exposes the complete LinuxDo Emoji directory', async () => {
    const discourseEmoji = Array.from({ length: 250 }, (_, index) => ({
      name: `emoji_${String(index).padStart(3, '0')}`,
      url: `https://linux.do/images/emoji/${index}.png`
    }));
    const { panel, visibleButtons, reopen } = await openExpressions({ discourseEmoji });
    const firstImage = panel.querySelector<HTMLImageElement>('button[aria-label="emoji 000"] img');
    expect(firstImage).not.toBeNull();
    const visibleEmoji = () => [...visibleButtons()].map((button) => button.getAttribute('aria-label'));
    const initialCount = visibleEmoji().length;
    expect(initialCount).toBeGreaterThan(0);
    expect(initialCount).toBeLessThan(discourseEmoji.length);
    await act(async () => {
      const scroller = panel.querySelector<HTMLElement>('.builder-body')!;
      Object.defineProperties(scroller, {
        clientHeight: { configurable: true, value: 400 },
        scrollHeight: { configurable: true, value: 800 },
        scrollTop: { configurable: true, value: 400 }
      });
      scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    expect(visibleEmoji().length).toBeGreaterThan(initialCount);
    await clickButton(panel, 'button[aria-label="加载更多 Emoji"]');
    const labels = discourseEmoji.map(({ name }) => name.replace('_', ' '));
    expect(visibleEmoji()).toEqual(labels);
    await clickButton(panel, 'button[aria-label="关闭"]');
    const reopened = await reopen();
    expect(reopened.querySelector<HTMLImageElement>('button[aria-label="emoji 000"] img')).toBe(firstImage);

    const search = reopened.querySelector<HTMLInputElement>('input[aria-label="搜索 Emoji"]')!;
    await act(async () => setInputValue(search, 'emoji_249'));
    expect(visibleEmoji()).toEqual(['emoji 249']);
    await act(async () => setInputValue(search, ''));
    expect(visibleEmoji()).toEqual(labels);
  });

  it.each([
    { order: 'old-first', outcome: 'success' },
    { order: 'old-first', outcome: 'failure' },
    { order: 'new-first', outcome: 'success' }
  ] as const)('keeps the latest template request owned when $outcome settles $order', async ({ order, outcome }) => {
    const { host, posted, respondTo, toolbarAction } = await mountRuntime();
    const requests = () => posted().filter(isHostRequest('load-linuxdo-templates'));
    await toolbarAction('templates');
    await toolbarAction('templates');
    expect(requests()).toHaveLength(2);
    const respondOld = () =>
      respondTo(
        requests()[0],
        outcome === 'failure' ? { error: '较早读取失败' } : templateResult('old', '早一轮模板', '旧正文')
      );
    const respondNew = () => respondTo(requests()[1], templateResult('new', '最新模板', '新正文'));
    if (order === 'new-first') {
      await respondNew();
      expect(host.textContent).toContain('最新模板');
      expect(host.textContent).not.toContain('正在读取模板…');
      await respondOld();
    } else {
      await respondOld();
      expect(host.textContent).toContain('正在读取模板…');
      expect(host.textContent).not.toContain('早一轮模板');
      expect(host.querySelector('.error')).toBeNull();
      await respondNew();
    }
    expect(host.textContent).toContain('最新模板');
    expectExcludes(host.textContent, '正在读取模板…', '早一轮模板');
    expect(host.querySelector('.error')).toBeNull();
  });

  it.each(['source', 'rich'] as const)(
    'keeps a failed %s document out of new-epoch snapshots and recovers only after explicit INIT',
    async (mode) => {
      const { host, postMessage, posted, send, requestSnapshot } = await mountRuntime({
        mode,
        markdown: '原文档正文',
        documentEpoch: 1
      });
      const source = mode === 'source' ? sourceView(host) : null;
      const editor = editorDocument(host).editor;
      const typeText = (text: string) =>
        act(async () => {
          if (source) source.dispatch({ changes: { from: source.state.doc.length, insert: text } });
          else editor.view.dispatch(editor.state.tr.insertText(text, 2));
        });
      await typeText('待保存编辑');
      const failure = source
        ? vi.spyOn(source, 'setState').mockImplementationOnce(() => {
            throw new Error('controlled view replacement failure');
          })
        : vi.spyOn(editor, 'chain').mockImplementationOnce(() => {
            throw new Error('controlled editor replacement failure');
          });
      const since = postMessage.mock.calls.length;
      try {
        await send(initMessage({ documentEpoch: 2, markdown: '新文档正文', mode }));
        expect(failure.mock.results[0]?.type).toBe('throw');
      } finally {
        failure.mockRestore();
      }
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const inactiveMarkdown = source ? source.state.doc.toString() : editor.getMarkdown();
      await typeText('失效文档期间输入');
      expect.soft(source ? source.state.doc.toString() : editor.getMarkdown()).toBe(inactiveMarkdown);
      await send(snapshotMessage('inactive-document'));
      await advanceEditorTime(650);
      const afterFailure = posted(since);
      expect(afterFailure).toContainEqual({
        type: 'ERROR',
        payload: expect.objectContaining({ documentEpoch: 2, code: 'document-init-failed' })
      });
      expect
        .soft(afterFailure.filter((event) => ['READY', 'SNAPSHOT', 'SNAPSHOT_METADATA'].includes(event.type)))
        .toEqual([]);
      await send(initMessage({ documentEpoch: 3, markdown: '显式重试新正文', mode }));
      const recovered = await requestSnapshot('recovered-document');
      expect(recovered.payload.documentEpoch).toBe(3);
      expect(recovered.payload.snapshot).toMatchObject({ markdown: '显式重试新正文', revision: 0 });
      await typeText('后续输入');
      const edited = await requestSnapshot('after-recovery-edit');
      expect(edited.payload.snapshot.revision).toBe(1);
      expect(edited.payload.snapshot.markdown).toContain('后续输入');
    }
  );

  it('retires a pending old-document autosnapshot before a replacement becomes ready', async () => {
    const { host, postMessage, posted, send } = await mountSource('原正文', { documentEpoch: 1 });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const source = sourceView(host);
    const scheduled = watchEditorTimers();
    await changeSource(source, { from: source.state.doc.length, insert: '旧输入' });
    const pending = scheduled();
    await send(initMessage({ documentEpoch: 2, markdown: '替换正文', mode: 'source' }));
    pending.expectCancelled();
    const since = postMessage.mock.calls.length;
    await act(async () => {
      // A callback already dequeued before retirement still belongs to the old observer generation.
      pending.callbacks.forEach((callback) => {
        expect(callback).toBeTypeOf('function');
        if (typeof callback === 'function') callback();
      });
    });
    await advanceEditorTime(650);
    const inherited = posted(since);
    expect(inherited.filter((event) => event.type === 'SNAPSHOT' || event.type === 'STATE_CHANGED')).toEqual([]);
    await changeSource(source, { from: source.state.doc.length, insert: '新输入' });
    await advanceEditorTime(650);
    const current = posted(since).findLast((event) => event.type === 'SNAPSHOT');
    expect(current.payload).toMatchObject({ documentEpoch: 2, snapshot: { markdown: '替换正文新输入', revision: 1 } });
  });

  it('settles a template bridge dispatch failure through the existing request error path', async () => {
    const { host, postMessage, requestsFor, command, respondTo, toolbarAction } = await mountRuntime();
    await toolbarAction('templates');
    const request = requestsFor('load-linuxdo-templates').at(-1);
    await respondTo(request, { result: { templates: [] } });
    postMessage.mockImplementation((raw) => {
      const message = JSON.parse(String(raw));
      if (isHostRequest('load-linuxdo-templates')(message)) throw new Error('模板桥接不可用');
    });
    await command({ name: 'toolbar-action', documentEpoch: 0, action: 'templates' });
    expect(host.querySelector('.error')?.textContent).toBe('模板桥接不可用');
    expect(host.textContent).not.toContain('正在读取模板…');
  });
});
