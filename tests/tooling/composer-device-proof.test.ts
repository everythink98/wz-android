import { getEventListeners } from 'node:events';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { expectCauses, rejectionOf, thrownBy } from './proofErrors';
import {
  captureComposerExpressionGeometry,
  assertComposerExpressionGeometry,
  assertComposerExpressionInsets
} from '../../scripts/composer-expression-geometry.mjs';
import {
  connectComposerImeDom,
  withPinyinLanguage,
  withComposerDomEvidence,
  assertPinyinKeyboard,
  assertComposerClosed,
  openComposerFixture,
  assertComposerFullscreen,
  assertTopicCreationKeyboardGeometry,
  assertComposerReceipt,
  composerSafeTop,
  composerImeStressLimits,
  assertComposerImeEdit,
  composerImeEditEvidence,
  composerImeInput,
  injectComposerImeInput,
  captureComposerImeDom,
  captureComposerImageHit,
  assertChineseImeCommit,
  captureComposerSnapshotReply,
  captureComposerExpressionTarget,
  captureTopicFormatPanel,
  assertComposerSubmissionLocked,
  assertComposerSnapshotLimit,
  assertComposerImeDom,
  assertComposerDocument,
  assertComposerInputMode,
  assertNativeMessageDraft,
  composerCases,
  assertTopicCreationReceipt,
  assertTopicEditReceipt,
  assertComposerProofAvd,
  composerReplayArgs,
  isTopicCreationReceiptSettled,
  isTopicEditorReady,
  recordComposerFailure,
  topicCreationCases
} from '../../scripts/run-composer-device-proof.mjs';

function openDom(...args: ConstructorParameters<typeof JSDOM>) {
  const { window } = new JSDOM(...args);
  onTestFinished(() => window.close());
  return window;
}

function formatPanel(html: string) {
  const { document, DOMRect } = openDom(html);
  const panel = document.querySelector('div');
  const button = document.querySelector('button');
  if (!panel || !button) throw new Error('Format fixture unavailable');
  panel.getBoundingClientRect = () => new DOMRect(0, 400, 400, 288);
  button.getBoundingClientRect = () => new DOMRect(12, 455, 61, 48);
  return { document, panel, button };
}

describe('composer device evidence', () => {
  it('recognizes the visible named format button through its real DOM hit target', () => {
    const { document, button } = formatPanel(`<div role="dialog" aria-label="文字格式">
      <button aria-label="粗体" aria-pressed="false"><svg></svg></button>
    </div>`);
    Object.defineProperty(document, 'elementFromPoint', { value: () => button.firstElementChild });
    expect(captureTopicFormatPanel(document)).toMatchObject({
      panelVisible: true,
      label: '粗体',
      pressed: 'false',
      enabled: true,
      hit: true,
      ready: true
    });
  });

  it.each(['hidden', 'disabled', 'covered', 'wrong-label', 'title-focus'])(
    'rejects an unavailable format button while retaining the actual panel visibility: %s',
    (condition) => {
      const { document, panel, button } =
        formatPanel(`<input aria-label="标题"><div role="dialog" aria-label="文字格式">
        <button aria-label="粗体" aria-pressed="false"><svg></svg></button>
      </div><div id="cover"></div>`);
      Object.defineProperty(document, 'elementFromPoint', {
        value: () => (condition === 'covered' ? document.getElementById('cover') : button)
      });
      if (condition === 'hidden') panel.hidden = true;
      if (condition === 'disabled' || condition === 'title-focus') button.disabled = true;
      if (condition === 'wrong-label') button.setAttribute('aria-label', '斜体');
      if (condition === 'title-focus') document.querySelector('input')?.focus();
      const evidence = captureTopicFormatPanel(document);
      expect(evidence).toMatchObject({ panelVisible: condition !== 'hidden', ready: false });
      if (condition === 'covered')
        expect(evidence).toMatchObject({
          target: { id: 'cover', tag: 'div' },
          hit: false,
          centerInViewport: true
        });
      // A still-open panel must not satisfy the title-return oracle just because its button is unavailable.
      if (condition === 'title-focus') {
        panel.remove();
        expect(captureTopicFormatPanel(document)).toMatchObject({ panelVisible: false, ready: false });
      }
    }
  );

  it('requires a decoded, unoccluded editor image and observes node selection independently', () => {
    const { document, DOMRect } = openDom(
      '<div class="ProseMirror"><div class="composer-image ProseMirror-selectednode"><img alt="wz-proof-image"></div></div><aside></aside>'
    );
    const image = document.querySelector('img')!;
    const cover = document.querySelector('aside');
    let target: Element | null = cover;
    image.getBoundingClientRect = () => new DOMRect(4, 8, 128, 96);
    const capture = (complete = true, width = 128, height = 96) => {
      Object.defineProperties(image, {
        complete: { configurable: true, value: complete },
        naturalWidth: { configurable: true, value: width },
        naturalHeight: { configurable: true, value: height }
      });
      return captureComposerImageHit(document);
    };
    Object.defineProperty(document, 'elementFromPoint', { value: () => target });
    expect(capture()).toMatchObject({ ready: false, hit: 'aside', selected: true });
    target = image;
    expect(capture(false)).toMatchObject({ ready: false, hit: 'img' });
    expect(capture(true, 127)).toMatchObject({ ready: false, hit: 'img' });
    expect(capture(true, 128, 95)).toMatchObject({ ready: false, hit: 'img' });
    expect(capture()).toMatchObject({ ready: true, hit: 'img', selected: true, center: { x: 68, y: 56 } });
    image.parentElement!.classList.remove('ProseMirror-selectednode');
    expect(capture()).toMatchObject({ ready: true, hit: 'img', selected: false });
  });

  it('distinguishes actual Chinese composition from ASCII, paste and synthetic composition', () => {
    const composition = {
      trustedCompositionStarts: 1,
      chineseInput: '你',
      compositionEnd: { text: '你', trusted: false }
    };
    for (const events of [
      null,
      { chineseInput: '你' },
      { ...composition, trustedCompositionStarts: 0 },
      { ...composition, chineseInput: '泥' },
      { ...composition, compositionEnd: { ...composition.compositionEnd, text: '泥' } }
    ])
      expect(() => assertChineseImeCommit('body', 'body你', '你', events)).toThrow('No trusted Chinese composition');
    const ascii = { ...composition, chineseInput: 'ni', compositionEnd: { text: 'ni', trusted: true } };
    expect(() => assertChineseImeCommit('body', 'bodyni', 'ni', ascii)).toThrow('No trusted Chinese composition');
    expect(() => assertChineseImeCommit('body', 'body你你', '你', composition)).toThrow();
    expect(() => assertChineseImeCommit('body', 'bo你dy', '你', composition)).not.toThrow();
  });

  it('requires the intended expression image itself to be loaded before consecutive selections', () => {
    const { document } = openDom(`<div data-expression-cache><div class="expression-grid">
      <button aria-label="ac01" aria-busy="true" data-image-status="loading"><img></button>
      <button aria-label="ac02" aria-busy="false" data-image-status="loaded"><img></button>
    </div></div>`);
    const target = document.querySelector('button')!;
    const image = target.querySelector('img')!;
    const other = document.querySelectorAll('img')[1];
    Object.defineProperties(other, { complete: { value: true }, naturalWidth: { value: 32 } });
    const update = (status: string, complete: boolean, naturalWidth: number, busy = 'false') => {
      target.setAttribute('data-image-status', status);
      target.setAttribute('aria-busy', busy);
      Object.defineProperties(image, {
        complete: { configurable: true, value: complete },
        naturalWidth: { configurable: true, value: naturalWidth }
      });
    };
    update('loading', false, 0, 'true');
    expect(captureComposerExpressionTarget(document, 'ac02').ready).toBe(true);
    expect(captureComposerExpressionTarget(document, 'ac01')).toMatchObject({
      label: 'ac01',
      status: 'loading',
      ariaBusy: 'true',
      imageComplete: false,
      naturalWidth: 0,
      ready: false
    });
    for (const [status, complete, width, busy] of [
      ['loading', true, 32, 'true'],
      ['failed', true, 0, 'false'],
      ['loaded', false, 32, 'false'],
      ['loaded', true, 0, 'false'],
      ['loaded', true, 32, 'true']
    ] as const) {
      update(status, complete, width, busy);
      expect(captureComposerExpressionTarget(document, 'ac01').ready).toBe(false);
    }
    update('loaded', true, 32);
    expect(captureComposerExpressionTarget(document, 'ac01').ready).toBe(true);
    target.setAttribute('aria-label', 'ac03');
    expect(captureComposerExpressionTarget(document, 'ac01').ready).toBe(false);
    target.setAttribute('aria-label', 'ac01，加载失败，点击重试');
    update('failed', true, 0);
    expect(captureComposerExpressionTarget(document, 'ac01')).toMatchObject({ status: 'failed', ready: false });
    target.setAttribute('aria-label', 'ac01');
    update('loaded', true, 32);
    target.parentElement!.hidden = true;
    expect(captureComposerExpressionTarget(document, 'ac01').ready).toBe(false);
    target.parentElement!.hidden = false;
    target.parentElement!.parentElement!.hidden = true;
    expect(captureComposerExpressionTarget(document, 'ac01').ready).toBe(false);
  });

  it('waits for the requested launcher and never presses after a readiness failure', () => {
    const launcher = '编辑测试主帖';
    const run = vi.fn((args: string[]) => {
      if (args[0] === 'wait') throw new Error('not ready');
      return '';
    });
    expect(() => openComposerFixture(run, launcher)).toThrow('not ready');
    expect(run.mock.calls.map(([[command]]) => command)).toEqual(['open', 'wait']);
    expect(run.mock.calls[1][0]).toContain(launcher);
    run.mockClear().mockReturnValue('');
    openComposerFixture(run, launcher);
    expect(run.mock.calls.map(([[command]]) => command)).toEqual(['open', 'wait', 'press']);
    expect(run.mock.calls[2][0]).toContain(`text="${launcher}"`);
  });
  it('captures the matching real bridge reply, forwards every message and restores the public bridge', () => {
    const window = openDom('');
    const forwarded: string[] = [];
    const bridge = { postMessage: (raw: string) => forwarded.push(raw) };
    const original = bridge.postMessage;
    Object.defineProperty(window, 'ReactNativeWebView', { value: bridge });
    window.addEventListener('message', (event: MessageEvent<string>) => {
      const request = JSON.parse(event.data) as { payload: { requestId: string } };
      bridge.postMessage(JSON.stringify({ type: 'SNAPSHOT', payload: { requestId: 'unrelated' } }));
      bridge.postMessage(
        JSON.stringify({ type: 'ERROR', payload: { requestId: request.payload.requestId, code: 'too-long' } })
      );
    });
    expect(captureComposerSnapshotReply(window, 'requested')).toEqual({
      type: 'ERROR',
      payload: { requestId: 'requested', code: 'too-long' }
    });
    expect(forwarded).toHaveLength(2);
    expect(bridge.postMessage).toBe(original);
  });
  it('rejects a silent snapshot runtime and restores its bridge after observation failure', () => {
    const window = openDom('');
    const bridge = { postMessage: () => undefined };
    const original = bridge.postMessage;
    Object.defineProperty(window, 'ReactNativeWebView', { value: bridge });
    expect(() => captureComposerSnapshotReply(window, 'missing')).toThrow('did not answer');
    expect(bridge.postMessage).toBe(original);
  });
  it('checks that native typing cannot change an in-flight draft or create a second POST', () => {
    const expected = {
      token: 'run-a',
      buildId: 'build-a',
      requestId: 'current-request',
      documentEpoch: 7,
      mode: 'rich',
      submitted: 'old',
      beforeRevision: 1
    };
    const proof = {
      ...receipt,
      visible: true,
      busy: true,
      confirmations: 0,
      content: 'old',
      submittedContents: ['old']
    };
    const dom = { editors: [{ visible: true, editable: false }] };
    const reply = {
      type: 'SNAPSHOT',
      payload: {
        requestId: expected.requestId,
        documentEpoch: expected.documentEpoch,
        snapshot: { mode: expected.mode, revision: 1, markdown: proof.content }
      }
    };
    expect(() => assertComposerSubmissionLocked(proof, reply, dom, expected)).not.toThrow();
    for (const change of [
      { visible: false },
      { busy: false },
      { requests: 2 },
      { confirmations: 1 },
      { content: 'oldnew' },
      { submittedContents: ['oldnew'] }
    ])
      expect(() => assertComposerSubmissionLocked({ ...proof, ...change }, reply, dom, expected)).toThrow();
    for (const editors of [[], [{ visible: true, editable: true }]])
      expect(() => assertComposerSubmissionLocked(proof, reply, { editors }, expected)).toThrow();
    for (const change of [{ revision: 2 }, { markdown: 'oldnew' }]) {
      const snapshot = { ...reply.payload.snapshot, ...change };
      expect(() =>
        assertComposerSubmissionLocked(proof, { ...reply, payload: { ...reply.payload, snapshot } }, dom, expected)
      ).toThrow();
    }
    expect(() => assertComposerSubmissionLocked(proof, reply, dom, { ...expected, documentEpoch: 8 })).toThrow();
  });
  it('requires a current request ERROR for oversized snapshots rather than a stale reply or snapshot', () => {
    const expected = { requestId: 'current-request', documentEpoch: 7, beforeRevision: 1 };
    const reply = {
      type: 'ERROR',
      payload: { requestId: expected.requestId, documentEpoch: 7, revision: 2, code: 'too-long' }
    };
    expect(() => assertComposerSnapshotLimit(reply, expected)).not.toThrow();
    expect(() => assertComposerSnapshotLimit({ ...reply, type: 'SNAPSHOT' }, expected)).toThrow();
    expect(() => assertComposerSnapshotLimit(reply, { ...expected, requestId: 'expired' })).toThrow();
    expect(() => assertComposerSnapshotLimit(reply, { ...expected, beforeRevision: 2 })).toThrow();
    for (const revision of [undefined, '3', Number.NaN, Infinity, 2.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() =>
        assertComposerSnapshotLimit({ ...reply, payload: { ...reply.payload, revision } }, expected)
      ).toThrow();
      expect(() => assertComposerSnapshotLimit(reply, { ...expected, beforeRevision: revision })).toThrow();
    }
  });
  it('checks the actual native picker bottom against the real IME and navigation frames', () => {
    const insets =
      'type=ime frame=[0,1517][1080,2400] visible=true\n' + 'type=navigationBars frame=[0,2274][1080,2400]';
    const nodes = [{ identifier: 'structured-composer-editor-frame', rect: { y: 521, height: 997 } }];
    expect(() => assertComposerExpressionInsets(nodes, insets, true)).not.toThrow();
    expect(() => assertComposerExpressionInsets(nodes, insets, false)).toThrow('not settled');
    expect(() =>
      assertComposerExpressionInsets([{ ...nodes[0], rect: { y: 1200, height: 997 } }], insets, true)
    ).toThrow('covers');
  });
  it('counts only decoded images in fully visible buttons of the selected expression grid', () => {
    const dom = new JSDOM(`<div class="runtime"><div class="editor-pane active"></div>
      <div data-expression-cache="stickers"><div class="builder-header">
        <div class="category-rail"><button aria-pressed="true">洋葱头</button></div>
        <button aria-label="关闭"></button></div>
        <div class="builder-body"><div class="expression-grid" hidden><button><img></button></div>
        <div class="expression-grid"><button><img></button></div></div></div></div>`);
    onTestFinished(() => dom.window.close());
    const { document } = dom.window;
    const grid = document.querySelector('.expression-grid:not([hidden])')!;
    const image = grid.querySelector('img')!;
    const capture = () => captureComposerExpressionGeometry(document);
    const rect = (top: number) => new dom.window.DOMRect(0, top, 60, 60);
    for (const element of document.querySelectorAll('.builder-body,.expression-grid *')) {
      element.getBoundingClientRect = () => rect(0);
    }
    Object.defineProperty(document.querySelector('img')!, 'naturalWidth', { value: 40 });
    expect(capture()).toMatchObject({ category: '洋葱头', visibleLoadedImages: 0 });
    Object.defineProperty(image, 'naturalWidth', { value: 40 });
    expect(capture().visibleLoadedImages).toBe(1);
    image.closest('button')!.getBoundingClientRect = () => rect(1);
    expect(capture().visibleLoadedImages).toBe(0);
    grid.replaceChildren();
    expect(capture()).toMatchObject({ visibleLoadedImages: 0, rowCapacity: 0 });
  });
  it('rejects squeezed expression grids, moving tabs and images leaking above the grid', () => {
    const rect = (top: number, height: number) => ({ top, bottom: top + height, width: 400, height });
    const value = {
      runtime: rect(0, 380),
      header: rect(0, 50),
      navigation: rect(0, 50),
      body: rect(50, 330),
      close: { width: 48, height: 48 },
      rowCapacity: 4,
      itemHeight: 60,
      navigationInScroller: false,
      leakedGrid: false,
      missingLoadingFeedback: false,
      editorHidden: true
    };
    expect(() => assertComposerExpressionGeometry(value)).not.toThrow();
    expect(() => assertComposerExpressionGeometry({ ...value, missingLoadingFeedback: true })).toThrow(
      'loading feedback'
    );
    expect(() => assertComposerExpressionGeometry({ ...value, rowCapacity: 1 })).toThrow('complete rows');
    expect(() => assertComposerExpressionGeometry({ ...value, rowCapacity: NaN })).toThrow('complete rows');
    expect(() => assertComposerExpressionGeometry({ ...value, itemHeight: NaN })).toThrow('touch');
    expect(() => assertComposerExpressionGeometry({ ...value, navigationInScroller: true })).toThrow('overlap');
    expect(() => assertComposerExpressionGeometry({ ...value, leakedGrid: true })).toThrow('overlap');
    expect(() => assertComposerExpressionGeometry({ ...value, editorHidden: false })).toThrow('shares');
    expect(() => assertComposerExpressionGeometry({ ...value, header: rect(105, 50) })).toThrow('fill');
    expect(() => assertComposerExpressionGeometry({ ...value, navigation: rect(8, 50) }, value)).toThrow('moves');
    expect(() => assertComposerExpressionGeometry({ ...value, close: { width: 40, height: 40 } })).toThrow('touch');
    const tall = {
      ...value,
      runtime: rect(0, 800),
      header: rect(440, 50),
      body: rect(490, 310),
      editor: rect(0, 440),
      editorHidden: false,
      editorAccessible: true
    };
    expect(() => assertComposerExpressionGeometry(tall)).not.toThrow();
    expect(() => assertComposerExpressionGeometry({ ...tall, editorHidden: true })).toThrow('draft preview');
    expect(() => assertComposerExpressionGeometry({ ...tall, header: rect(0, 50) })).toThrow('draft preview');
  });
  const frame = { identifier: 'structured-composer-webview', rect: { width: 240, height: 90 }, visibleToUser: true };
  const rich = { className: 'ProseMirror composer-document', visible: true, editable: true, text: '' };
  const source = { ...rich, className: 'cm-content cm-lineWrapping' };
  const requestId = 'editor-check';
  const documentReply = (mode: string, markdown: string) => ({
    type: 'SNAPSHOT',
    payload: { requestId, snapshot: { mode, markdown, isEmpty: markdown === '' } }
  });

  it('verifies the visible editable draft even when Android only exposes the WebView', () => {
    const body = { ...rich, text: '另一页保存的新正文' };
    const stale = { ...body, text: '旧正文' };
    const hidden = { ...body, visible: false };
    const check = (editors: (typeof body)[], node = frame) =>
      assertComposerDocument([node], { editors }, documentReply('rich', body.text), {
        requestId,
        plainText: body.text
      });
    expect(() => check([body])).not.toThrow();
    expect(() => check([body], { ...frame, visibleToUser: false })).toThrow('hidden');
    expect(() => check([body], { ...frame, rect: { width: 0, height: 90 } })).toThrow('hidden');
    for (const editors of [
      [stale, hidden],
      [body, stale],
      [{ ...body, editable: false }],
      [{ ...body, text: body.text + '旧正文' }]
    ])
      expect(() => check(editors)).toThrow('editable draft');
  });
  it('checks restored topic markdown exactly even when a source view shows just part of it', () => {
    const markdown = '  原始正文\n[custom]保留 &amp; 原文[/custom]\n';
    const observation = { editors: [{ ...source, text: '原始正文' }] };
    const check = (actual: string) =>
      assertComposerDocument([frame], observation, documentReply('source', actual), { requestId, markdown });
    expect(check(markdown)).toMatchObject({ markdown });
    for (const actual of ['', markdown.trim(), '原始正文']) expect(() => check(actual)).toThrow('editable draft');
  });
  it('proves an empty reopened draft in both the visible WebView and the complete document', () => {
    const blank = documentReply('rich', '');
    const expected = { requestId, plainText: '' };
    const observed = { editors: [rich] };
    expect(() => assertComposerDocument([frame], observed, blank, expected)).not.toThrow();
    expect(() => assertComposerDocument([], observed, blank, expected)).toThrow('hidden');
    expect(() => assertComposerDocument([frame], { editors: [] }, blank, expected)).toThrow('editable');
    expect(() => assertComposerDocument([frame], { editors: [{ ...rich, text: 'x' }] }, blank, expected)).toThrow(
      'editable'
    );
    for (const markdown of ['x', '![old](image.png)'])
      expect(() => assertComposerDocument([frame], observed, documentReply('rich', markdown), expected)).toThrow(
        'editable'
      );
  });
  it('ignores only CodeMirror presentation text and refuses hidden editor panes with a layout box', () => {
    const { document } = openDom(
      '<div class="cm-content"><span class="cm-placeholder" aria-hidden="true">输入回复内容…</span></div>'
    );
    const body = document.querySelector('div')!;
    Object.defineProperties(body, { isContentEditable: { value: true }, getClientRects: { value: () => [{}] } });
    const check = () =>
      assertComposerDocument([frame], captureComposerImeDom(document, 'read'), documentReply('source', ''), {
        requestId,
        plainText: ''
      });
    expect(check).not.toThrow();
    body.append('x');
    expect(check).toThrow('editable draft');
    body.lastChild?.remove();
    body.style.visibility = 'hidden';
    expect(check).toThrow('editable');
    body.style.visibility = 'visible';
    body.setAttribute('aria-hidden', 'true');
    expect(check).toThrow('editable');
  });
  it('requires exactly one visible editable IME target and confirms the requested mode in the submit snapshot', () => {
    const observation = { editors: [source, { ...rich, visible: false }] };
    expect(() => assertComposerInputMode(observation, 'source')).not.toThrow();
    expect(() => assertComposerInputMode({ editors: [rich] }, 'rich')).not.toThrow();
    for (const editors of [
      [rich],
      [source, rich],
      [{ ...source, editable: false }],
      [{ ...source, className: 'cm-content ProseMirror' }]
    ])
      expect(() => assertComposerInputMode({ editors }, 'source')).toThrow('source mode');
    const expected = { requestId, mode: 'source' } as const;
    const reply = documentReply('source', 'exact body');
    expect(assertComposerDocument([frame], observation, reply, expected)).toMatchObject({ mode: 'source' });
    expect(() => assertComposerDocument([frame], { editors: [rich] }, reply, expected)).toThrow('source mode');
    for (const mismatch of [
      undefined,
      { ...reply, type: 'ERROR' },
      { ...reply, payload: { ...reply.payload, requestId: 'old' } },
      documentReply('rich', 'exact body')
    ])
      expect(() => assertComposerDocument([frame], observation, mismatch, expected)).toThrow('snapshot');
  });
  it('distinguishes the native private-message placeholder from a real or incompletely restored draft', () => {
    const input = {
      type: 'android.widget.EditText',
      focused: true,
      enabled: true,
      visibleToUser: true,
      rect: { width: 220, height: 80 },
      label: '私信回复内容',
      value: ''
    };
    const send = { label: '发送回复', enabled: false, visibleToUser: true };
    const placeholder = { ...input, value: '输入回复内容', label: '输入回复内容' };
    for (const blank of [input, placeholder]) expect(() => assertNativeMessageDraft([blank, send], '')).not.toThrow();
    for (const fields of [
      [],
      [input, input],
      [{ ...input, enabled: false }],
      [{ ...input, visibleToUser: false }],
      [{ ...input, focused: false }],
      [{ ...input, value: undefined }],
      [{ ...input, value: 'x' }]
    ])
      expect(() => assertNativeMessageDraft([...fields, send], '')).toThrow();
    expect(() => assertNativeMessageDraft([placeholder, { ...send, enabled: true }], '')).toThrow();
    const expected = 'Local mock reply; never sent.';
    expect(() => assertNativeMessageDraft([{ ...input, value: expected }], expected)).not.toThrow();
    expect(() => assertNativeMessageDraft([{ ...input, value: expected + 'x' }], expected)).toThrow();
  });
  it('recognizes a base-URL composer whose DevTools URL is about:blank and rejects unrelated pages', () => {
    const window = openDom('<base href="https://composer.local/"><div class="ProseMirror composer-document"></div>');
    const evidence = captureComposerImeDom(window.document, 'read');
    expect(evidence.url).toBe('about:blank');
    expect(evidence.baseURI).toBe('https://composer.local/');
    expect(() => assertComposerImeDom(evidence)).not.toThrow();
    expect(() => assertComposerImeDom({ ...evidence, baseURI: 'https://example.com/' })).toThrow('not the initialized');
    expect(() => assertComposerImeDom({ ...evidence, editors: [] })).toThrow('not the initialized');
  });
  it('injects distinguishable, bounded native input batches without retrying partial input', () => {
    const input = composerImeInput(1, 513);
    expect(input).toMatch(/^[a-z0-9]{513}$/);
    expect(composerImeInput(2, 513)).not.toBe(input);
    const adb = vi.fn((..._args: string[]) => {});
    injectComposerImeInput(adb, input);
    const chunks = adb.mock.calls.map(([shell, command, operation, text]) => {
      expect([shell, command, operation]).toEqual(['shell', 'input', 'text']);
      expect(text.length).toBeLessThanOrEqual(64);
      return text;
    });
    expect(chunks.join('')).toBe(input);
    expect(new Set(chunks).size).toBe(chunks.length);
    adb
      .mockClear()
      .mockImplementationOnce(() => {})
      .mockImplementationOnce(() => {
        throw new Error('Native input failed');
      });
    expect(() => injectComposerImeInput(adb, input)).toThrow('Native input failed');
    expect(adb).toHaveBeenCalledTimes(2);
  });
  it('reports missing characters without claiming repeated filler identifies old-text deletion', () => {
    const before = 'Local ' + 'x'.repeat(2589 - 13) + 'r sent.';
    const input = 'wzime006'.padEnd(512, 'x');
    const after = before.slice(0, 2371) + input + before.slice(2582);
    expect(() => assertComposerImeEdit(before, after, input)).toThrow('preserve the complete');
    expect(composerImeEditEvidence(before, after, input)).toMatchObject({
      expectedChars: 3101,
      actualChars: 2890,
      inputOccurrences: 1,
      exactInsertion: false,
      commonPrefix: 2371,
      unmatchedBefore: 'x'.repeat(211),
      unmatchedAfter: ''
    });
    expect(composerImeEditEvidence(before, before + input, input).exactInsertion).toBe(true);
    expect(composerImeEditEvidence(before, before + input + input, input).inputOccurrences).toBe(2);
  });
  it('observes the selected replacement and bounded native event history without moving the caret or changing text', () => {
    const window = openDom('<div class="ProseMirror" contenteditable="true">keep old text</div>', {
      url: 'https://composer.local/'
    });
    const document = window.document;
    const editor = document.querySelector('.ProseMirror')!;
    const range = document.createRange();
    range.setStart(editor.firstChild!, 5);
    range.setEnd(editor.firstChild!, 8);
    document.getSelection()!.addRange(range);
    const before = captureComposerImeDom(document, 'start');
    expect(before.selection).toMatchObject({ collapsed: false, anchor: 5, focus: 8, text: 'old' });
    for (const type of ['keydown', 'keyup'])
      editor.dispatchEvent(new window.KeyboardEvent(type, { bubbles: true, key: 'a' }));
    for (let index = 0; index < 100; index += 1)
      editor.dispatchEvent(
        new window.InputEvent('beforeinput', {
          bubbles: true,
          inputType: 'insertText',
          data: `key${index}`,
          isComposing: index === 0
        })
      );
    const after = captureComposerImeDom(document, 'read');
    expect(after.editors[0].text).toBe('keep old text');
    expect(after.selection).toEqual(before.selection);
    expect(after.events).toMatchObject({
      count: 102,
      counts: { keydown: 1, keyup: 1, beforeinput: 100 },
      printableKeyChars: { keydown: 1, keyup: 1 },
      inputTypes: { 'beforeinput:insertText': 100 },
      dataChars: { beforeinput: 490 },
      anomalyCount: 100
    });
    expect(after.events?.anomalies).toHaveLength(16);
    expect(after.events?.first).toHaveLength(16);
    expect(after.events?.last).toHaveLength(16);
    expect(after.events?.first[0]).toMatchObject({
      type: 'beforeinput',
      inputType: 'insertText',
      data: 'key0',
      composing: true,
      selection: { text: 'old', collapsed: false }
    });
    expect(after.events?.last.at(-1)).toMatchObject({ data: 'key99' });
    editor.dispatchEvent(new window.InputEvent('input', { bubbles: true }));
    const stopped = captureComposerImeDom(document, 'stop');
    expect(stopped.events?.count).toBe(103);
    expect(stopped.events?.last.at(-1)).toMatchObject({ type: 'input' });
    editor.dispatchEvent(new window.InputEvent('input', { bubbles: true }));
    expect(captureComposerImeDom(document, 'stop').events).toBeNull();
  });
  it('bounds repeated native input and refuses loss or duplication anywhere in the WebView document', () => {
    expect(composerImeStressLimits({})).toEqual({ cycles: 20, chars: 512, timeoutMs: 1200000 });
    expect(composerImeStressLimits({ 'ime-cycles': '3', 'ime-chars': '1024', 'ime-timeout-minutes': '5' })).toEqual({
      cycles: 3,
      chars: 1024,
      timeoutMs: 300000
    });
    for (const values of [
      { 'ime-cycles': '0' },
      { 'ime-cycles': '101' },
      { 'ime-cycles': '1.5' },
      { 'ime-chars': '31' },
      { 'ime-chars': '4097' },
      { 'ime-chars': 'NaN' },
      { 'ime-timeout-minutes': '0' },
      { 'ime-timeout-minutes': '61' }
    ])
      expect(() => composerImeStressLimits(values)).toThrow();
    const before = 'Local draft remains intact.';
    const input = 'wzime001xxxxxxxx';
    for (const position of [0, 10, before.length]) {
      const after = before.slice(0, position) + input + before.slice(position);
      expect(() => assertComposerImeEdit(before, after, input)).not.toThrow();
    }
    for (const after of [before, before + input + input, before.slice(1) + input, before.toUpperCase() + input])
      expect(() => assertComposerImeEdit(before, after, input)).toThrow();
    expect(() => assertComposerImeEdit(before, before, '')).toThrow();
  });
  it('requires edit receipts to preserve original body and every unrelated draft', () => {
    const receipt = {
      token: 'edit',
      buildId: 'build',
      isHermes: true,
      isDev: false,
      topic: {
        ready: true,
        blockedRequests: 0,
        route: 'MainTabs',
        drafts: { nodeseek: { retained: true } },
        attempts: {},
        edit: {
          exists: false,
          savedTitle: '已保存标题',
          bodyExact: true,
          otherDraftRetained: true,
          status: 'saved',
          writes: 1,
          blockedRequests: 0
        }
      }
    };
    const expected = { token: 'edit', buildId: 'build', status: 'saved', title: '已保存标题' };
    expect(() => assertTopicEditReceipt(receipt, expected)).not.toThrow();
    const second = { ...expected, writes: 2, title: '再次编辑标题' };
    const repeated = (savedTitle: string | undefined) => ({
      ...receipt,
      topic: { ...receipt.topic, edit: { ...receipt.topic.edit, writes: 2, savedTitle } }
    });
    expect(() => assertTopicEditReceipt(repeated(second.title), second)).not.toThrow();
    expect(() => assertTopicEditReceipt(receipt, second)).toThrow();
    for (const stale of [undefined, expected.title])
      expect(() => assertTopicEditReceipt(repeated(stale), second)).toThrow();
    const retained = {
      ...receipt.topic.edit,
      exists: true,
      title: '已保存标题',
      bodyExact: false,
      newerDraft: true,
      newerDraftRebased: true
    };
    const resumed = (patch: Partial<typeof retained>) => ({
      ...receipt,
      topic: { ...receipt.topic, route: 'TopicComposer', edit: { ...retained, ...patch } }
    });
    const newer = { token: 'edit', buildId: 'build', title: retained.title, newerDraft: true };
    expect(() => assertTopicEditReceipt(resumed({}), newer)).not.toThrow();
    for (const patch of [{ newerDraft: false }, { newerDraftRebased: false }, { writes: 2 }, { savedTitle: '旧标题' }])
      expect(() => assertTopicEditReceipt(resumed(patch), newer)).toThrow();
    const unknown = { ...expected, status: 'unknown' };
    const unconfirmed = (title: string) => resumed({ title, status: 'unknown', bodyExact: true, savedTitle: '旧标题' });
    expect(() => assertTopicEditReceipt(unconfirmed(expected.title), unknown)).not.toThrow();
    expect(() => assertTopicEditReceipt(unconfirmed('旧标题'), unknown)).toThrow();
    for (const patch of [
      { bodyExact: false },
      { otherDraftRetained: false },
      { writes: 2 },
      { blockedRequests: 1 },
      { exists: true }
    ])
      expect(() =>
        assertTopicEditReceipt(
          { ...receipt, topic: { ...receipt.topic, edit: { ...receipt.topic.edit, ...patch } } },
          expected
        )
      ).toThrow();
  });
  it('closes the observation even when collecting and persisting the evidence both fail', async () => {
    const read = new Error('Read subtype failed');
    const close = new Error('Remove port failed');
    const write = new Error('Write evidence failed');
    const dom = {
      close: vi.fn((): void => {
        throw close;
      })
    };
    const persist = vi.fn(() => {
      throw write;
    });
    const failure = await rejectionOf(
      withComposerDomEvidence(dom, persist, async () => {
        throw read;
      })
    );
    expectCauses(failure, read, close, write);
    const result = {};
    recordComposerFailure({ result, error: failure, persist: vi.fn(), evidence: {} });
    expect(result).toMatchObject({ passed: false, causes: [read.message, close.message, write.message] });
    dom.close.mockImplementation(() => {});
    await expect(withComposerDomEvidence(dom, persist, async () => {})).rejects.toBe(write);
    expect(dom.close).toHaveBeenCalledTimes(2);
    expect(persist).toHaveBeenCalledTimes(2);
  });

  function keyboard(original = '42') {
    const state = { ime: 'fixture.IME', subtype: original, switches: 0, visible: true };
    const settings = {
      ime: state.ime,
      original,
      subtype: 88,
      languageSwitch: [250, 2100],
      taps: [
        [320, 1700],
        [330, 2000]
      ],
      checkKeyboard: () => {
        if (!state.visible) throw new Error('Keyboard hidden');
      },
      adb: (...args: string[]) => {
        switch (args.join(' ')) {
          case 'shell settings get secure default_input_method':
            return state.ime;
          case 'shell settings get secure selected_input_method_subtype':
            return state.subtype;
          case 'shell input tap 250 2100':
            state.switches++;
            state.subtype = state.subtype === original ? '88' : original;
            return '';
          default:
            throw new Error('Unexpected keyboard command');
        }
      }
    };
    return { state, settings };
  }

  it('restores a switch made for Pinyin on success and failure without switching an already selected language', async () => {
    for (const original of ['42', '88']) {
      const { state, settings } = keyboard(original);
      await withPinyinLanguage(settings, async () => expect(state.subtype).toBe('88'));
      expect(state).toMatchObject({ subtype: original, switches: original === '88' ? 0 : 2 });
    }
    const { state, settings } = keyboard();
    const write = new Error('Evidence volume full');
    await expect(
      withPinyinLanguage(settings, async () => {
        throw write;
      })
    ).rejects.toBe(write);
    expect(state).toMatchObject({ subtype: '42', switches: 2 });
  });

  it('blocks uncertain keyboard restoration without tapping another IME, language or window', async () => {
    for (const original of ['null', '-1']) {
      const { state, settings } = keyboard(original);
      await expect(withPinyinLanguage(settings, vi.fn())).rejects.toThrow('BLOCKED_BY_ENV');
      expect(state.switches).toBe(0);
    }
    for (const changed of [{ ime: 'user.IME' }, { subtype: '23' }, { visible: false }]) {
      const { state, settings } = keyboard();
      const error = new Error('Pinyin proof failed');
      const failure = await rejectionOf(
        withPinyinLanguage(settings, async () => {
          Object.assign(state, changed);
          throw error;
        })
      );
      expect(failure).toMatchObject({ message: expect.stringContaining('BLOCKED_BY_ENV') });
      expect((failure as AggregateError).errors[0]).toBe(error);
      expect(state.switches).toBe(1);
    }
  });

  it('persists the original failure before best-effort evidence and retains capture errors without retrying', () => {
    const result = { passed: true, error: '', detail: '', evidenceError: '' };
    const saved: (typeof result)[] = [];
    const operations: string[] = [];
    recordComposerFailure({
      result,
      error: { message: 'Original agent failure', stderr: 'original stderr' },
      persist: () => {
        operations.push('persist');
        saved.push({ ...result });
      },
      evidence: {
        receipt: () => {
          operations.push('receipt');
          throw new Error('ADB device offline');
        },
        screenshot: () => {
          operations.push('screenshot');
          throw new Error('screencap disconnected');
        }
      }
    });
    expect(operations).toEqual(['persist', 'receipt', 'screenshot', 'persist']);
    expect(saved[0]).toMatchObject({
      passed: false,
      error: 'Original agent failure',
      detail: 'original stderr',
      evidenceError: ''
    });
    expect(result).toMatchObject({
      passed: false,
      error: 'Original agent failure',
      detail: 'original stderr',
      evidenceError: 'receipt: ADB device offline\nscreenshot: screencap disconnected'
    });
    expect(saved[1]).toEqual(result);
  });
  const proofAvds = [
    'WZ_Performance_Isolated_20261201',
    'WZ_ComposerInsets_0916',
    'WZ_TopicCreation_Test_API35',
    'WZ_ComposerExpressions_Test_API35_20261005',
    'WZ_StateModel_Composer_API35_20261114',
    'WZ_Review_Composer_API35'
  ];
  it('passes the exact allowlisted device into replay context variables', () => {
    for (const avd of proofAvds) {
      const args = composerReplayArgs({ name: 'submit', avd, submitLabel: '发送回复' });
      expect(args).toContain(`PROOF_DEVICE=${avd}`);
      expect(args.slice(0, 2)).toEqual(['replay', 'dev/composer-proof/submit.ad']);
      expect(args).toContain('SUBMIT_LABEL=发送回复');
    }
    expect(() => composerReplayArgs({ name: 'open', avd: 'main', submitLabel: '发送回复' })).toThrow(
      'Refusing non-proof device'
    );
  });
  it('waits for request and SQLite observations to agree without hiding duplicate dispatch', () => {
    const receipt = { topic: { writes: 0, attempts: { nodeseek: 'unknown' }, route: 'TopicComposer' } };
    expect(isTopicCreationReceiptSettled(receipt, 'nodeseek', 'unknown')).toBe(false);
    for (const writes of [1, 2])
      expect(isTopicCreationReceiptSettled({ topic: { ...receipt.topic, writes } }, 'nodeseek', 'unknown')).toBe(true);
    expect(isTopicCreationReceiptSettled({ topic: { ...receipt.topic, writes: 1 } }, 'nodeseek', 'posted')).toBe(false);
  });
  it('opens the restored draft for inspection once the user can choose 输入正文', () => {
    const title = {
      type: 'android.widget.EditText',
      enabled: true,
      visibleToUser: true,
      value: 'Local nodeseek topic proof'
    };
    const toolbar = { label: '发帖常用工具栏' };
    const input = { type: 'android.widget.Button', label: '输入正文', enabled: true, visibleToUser: true };
    const frame = { identifier: 'structured-composer-webview', rect: { width: 240, height: 90 }, visibleToUser: true };
    const nodes = [title, toolbar, frame, input];
    expect(isTopicEditorReady(nodes, title.value)).toBe(true);
    expect(isTopicEditorReady([title, toolbar, input], title.value)).toBe(false);
    expect(isTopicEditorReady([title, frame, input], title.value)).toBe(false);
    expect(isTopicEditorReady([{ label: title.value }, toolbar, frame, input], title.value)).toBe(false);
    const edited = { ...title, value: '中文主帖编辑验证' };
    const reopened = [edited, toolbar, frame];
    expect(isTopicEditorReady(nodes, edited.value)).toBe(false);
    expect(isTopicEditorReady(reopened, edited.value)).toBe(false);
    for (const change of [{ enabled: false }, { visibleToUser: false }, { type: 'android.widget.TextView' }])
      expect(isTopicEditorReady([...reopened, { ...input, ...change }], edited.value)).toBe(false);
    expect(isTopicEditorReady([...reopened, input], edited.value)).toBe(true);
    for (const change of [{ enabled: false }, { visibleToUser: false }])
      expect(isTopicEditorReady([{ ...edited, ...change }, toolbar, frame, input], edited.value)).toBe(false);
    expect(isTopicEditorReady([edited, toolbar, input, { ...frame, visibleToUser: false }], edited.value)).toBe(false);
    for (const label of ['正在初始化编辑器…', '编辑器初始化中', '正在恢复草稿…', '正在读取原站发帖规则…'])
      expect(isTopicEditorReady([...nodes, { label }], title.value)).toBe(false);
  });
  it('accepts only the exact isolated proof AVD names', () => {
    for (const name of proofAvds) expect(() => assertComposerProofAvd(name)).not.toThrow();
    for (const name of [
      '',
      'emulator-5554',
      'Pixel_8_API_35',
      'WZ_TopicCreation_Test_API35_copy',
      'WZ_TopicCreation_Test_API35 ',
      'wz_topiccreation_test_api35',
      'WZ_ComposerInsets_0916_backup',
      'WZ_StateModel_Composer_API35_20261114_copy',
      'WZ_StateModel_Composer_API35_20261114 ',
      'wz_statemodel_composer_api35_20261114',
      'WZ_Review_Composer_API35_copy',
      'WZ_Performance_Isolated_20261201_copy'
    ])
      expect(() => assertComposerProofAvd(name)).toThrow('Refusing non-proof device');
  });
  const expected = { token: 'run-a', buildId: 'build-a', closed: true };
  const receipt = {
    ...expected,
    isHermes: true,
    isDev: false,
    visible: false,
    content: '',
    busy: false,
    keyboardShown: false,
    confirmations: 1,
    requests: 1
  };
  const screen = { width: 10, height: 20, data: Buffer.alloc(10 * 20 * 4, 255) };
  it('requires the current run, Release Hermes, one confirmation and complete settlement', () => {
    expect(() => assertComposerReceipt(receipt, expected)).not.toThrow();
    for (const change of [
      { token: 'old' },
      { buildId: 'old' },
      { isDev: true },
      { isHermes: false },
      { visible: true },
      { content: 'old' },
      { busy: true },
      { keyboardShown: true },
      { confirmations: 0 },
      { requests: 2 }
    ])
      expect(() => assertComposerReceipt({ ...receipt, ...change }, expected)).toThrow();
  });
  it('rejects visible native residue or a remaining backdrop independently of settlement', () => {
    expect(() => assertComposerClosed([], screen, screen)).not.toThrow();
    expect(() =>
      assertComposerClosed([{ identifier: 'composer-bottom-sheet', rect: { height: 9 } }], screen, screen)
    ).toThrow();
    expect(() => assertComposerClosed([], screen, { ...screen, data: Buffer.alloc(screen.data.length, 0) })).toThrow();
  });
  it('rejects a top gap, unsafe toolbar or discontinuous status-bar background', () => {
    const nodes = [
      { identifier: 'composer-bottom-sheet', rect: { y: 0 } },
      { label: '收起回复', rect: { y: 3 } }
    ];
    expect(() => assertComposerFullscreen(nodes, screen, 3)).not.toThrow();
    expect(() => assertComposerFullscreen([{ ...nodes[0], rect: { y: 1 } }, nodes[1]], screen, 3)).toThrow();
    expect(() => assertComposerFullscreen(nodes, screen, 4)).toThrow();
    const image = { ...screen, data: Buffer.from(screen.data) };
    image.data[(1 * image.width + image.width - 2) * 4] = 0;
    expect(() => assertComposerFullscreen(nodes, image, 3)).toThrow();
  });
  it('uses effective cutout Insets and rejects an enabled overlay without a larger safe area', () => {
    const flat = 'type=statusBars frame=[0,0][1080,63]\nmDisplayCutout=DisplayCutout{insets=Rect(0, 0 - 0, 0)}';
    expect(composerSafeTop(flat)).toBe(63);
    expect(() => composerSafeTop(flat, true)).toThrow('no effective safe inset');
    expect(composerSafeTop(flat.replace('Rect(0, 0 -', 'Rect(0, 180 -'), true)).toBe(180);
    expect(composerSafeTop(flat.replace('[1080,63]', '[1080,180]').replace('Rect(0, 0 -', 'Rect(0, 180 -'), true)).toBe(
      180
    );
    expect(() => composerSafeTop('')).toThrow('geometry unavailable');
  });
  const windowInsets = (visible: boolean) =>
    `mCurrentFocus=Window{fixture u0 com.wz.reader.probe/com.wz.reader.MainActivity}
    mDisplayFrame=Rect(0, 0 - 1080, 2400)
    InsetsSource id=3 type=ime frame=[0,1517][1080,2400] visible=${visible}
    InsetsSource id=4 type=navigationBars frame=[0,2337][1080,2400] visible=true`;
  it('requires the proof window and a visible keyboard around Pinyin taps at the original screen size', () => {
    const size = { width: 1080, height: 2400 };
    const points = [[250, 2100]];
    const visible = windowInsets(true);
    expect(() => assertPinyinKeyboard(visible, size, points)).not.toThrow();
    expect(() => assertPinyinKeyboard(visible.replace('MainActivity', 'OtherActivity'), size, points)).toThrow('focus');
    expect(() => assertPinyinKeyboard(windowInsets(false), size, points)).toThrow('geometry');
    expect(() => assertPinyinKeyboard(visible, { ...size, width: 1920 }, points)).toThrow('geometry');
    expect(() => assertPinyinKeyboard(visible, size, [[250, 1500]])).toThrow('geometry');
  });
  it('restores the language when candidate taps leave the keyboard but the switch remains reachable', async () => {
    const { state, settings } = keyboard();
    const checkKeyboard = (points: number[][]) => {
      const keyboard = windowInsets(true).replace('1517', state.subtype === '88' ? '1850' : '1517');
      assertPinyinKeyboard(keyboard, { width: 1080, height: 2400 }, points);
    };
    const input = vi.fn();
    await expect(withPinyinLanguage({ ...settings, checkKeyboard }, input)).rejects.toThrow('geometry');
    expect(state).toMatchObject({ subtype: '42', switches: 2 });
    expect(input).not.toHaveBeenCalled();
  });

  it('requires the topic footer and safe area to follow actual IME visibility after a native panel closes', () => {
    const nodes = (height: number, footerBottom: number, footerHeight = 157) => [
      { identifier: 'create-topic-safe-area', rect: { x: 0, y: 0, width: 1080, height } },
      {
        label: '发帖常用工具栏',
        rect: { x: 0, y: footerBottom - footerHeight, width: 1080, height: footerHeight }
      },
      {
        identifier: 'structured-composer-editor-frame',
        rect: { x: 0, y: 400, width: 1080, height: footerBottom - 400 }
      },
      { label: '图片', rect: { x: 160, y: footerBottom - 136, width: 126, height: 126 } }
    ];
    expect(() => assertTopicCreationKeyboardGeometry(nodes(2400, 2337), windowInsets(false), false)).not.toThrow();
    expect(() => assertTopicCreationKeyboardGeometry(nodes(2400, 2337, 240), windowInsets(false), false)).not.toThrow();
    expect(() => assertTopicCreationKeyboardGeometry(nodes(1580, 1517), windowInsets(true), true)).not.toThrow();
    // Actual failing Android geometry: IME hidden while the old 819px padding remains.
    expect(() => assertTopicCreationKeyboardGeometry(nodes(1581, 1518), windowInsets(false), false)).toThrow(
      'safe area'
    );
    expect(() => assertTopicCreationKeyboardGeometry(nodes(2400, 1518), windowInsets(false), false)).toThrow('footer');
    expect(() => assertTopicCreationKeyboardGeometry(nodes(1580, 1517), windowInsets(true), false)).toThrow(
      'IME visibility'
    );
    expect(() => assertTopicCreationKeyboardGeometry(nodes(2400, 2337), '', false)).toThrow('geometry unavailable');
    expect(() => assertTopicCreationKeyboardGeometry([], windowInsets(false), false)).toThrow('safe area');
    const compressed = nodes(1580, 1517);
    compressed[2].rect.y = compressed[3].rect.y - 60;
    expect(() => assertTopicCreationKeyboardGeometry(compressed, windowInsets(true), true)).toThrow('editing space');
  });
  it('keeps each reply configuration independently selectable, including locked submissions and long drafts', () => {
    expect(new Set(composerCases.map(({ id }) => id)).size).toBe(composerCases.length);
    const replies = composerCases.filter((item) => item.entry === 'reply');
    const ordinary = replies.filter((item) => !('stress' in item) && !('outcome' in item));
    const fullscreen = { presentation: 'fullscreen', keyboard: 'shown' };
    for (const source of ['nodeseek', 'linuxdo']) {
      for (const mode of ['rich', 'source']) {
        expect(replies).toContainEqual(
          expect.objectContaining({ ...fullscreen, source, mode, stress: 'submission-lock', outcome: 'success' })
        );
        for (const presentation of ['sheet', 'fullscreen'])
          for (const keyboard of ['shown', 'hidden'])
            expect(ordinary).toContainEqual(expect.objectContaining({ source, mode, presentation, keyboard }));
      }
    }
    const sourceMode = { ...fullscreen, source: 'nodeseek', mode: 'source' };
    expect(replies).toContainEqual(expect.objectContaining({ ...sourceMode, stress: 'snapshot-limit' }));
    for (const fontScale of [1, 1.3])
      expect(replies).toContainEqual(expect.objectContaining({ ...sourceMode, stress: 'long-draft', fontScale }));
  });
  it('requires durable topic outcomes, one dispatch and independent drafts', () => {
    const expectedTopic = { token: 'run-a', buildId: 'build-a', source: 'linuxdo', status: 'enqueued' };
    const proof = {
      ...receipt,
      topic: {
        ready: true,
        route: 'MainTabs',
        writes: 1,
        blockedRequests: 0,
        attempts: { linuxdo: 'enqueued' },
        drafts: { nodeseek: { retained: true }, linuxdo: { exists: false }, yaohuo: { retained: true } }
      }
    };
    expect(() => assertTopicCreationReceipt(proof, expectedTopic)).not.toThrow();
    for (const [status, target] of [
      ['posted', 'Topic'],
      ['enqueued', 'MainTabs']
    ] as const) {
      const expected = { ...expectedTopic, status };
      for (const route of [target, '', undefined, 'Other', status === 'posted' ? 'MainTabs' : 'Topic']) {
        const value = { ...proof, topic: { ...proof.topic, attempts: { linuxdo: status }, route } };
        expect(isTopicCreationReceiptSettled(value, 'linuxdo', status)).toBe(route === target);
        if (route === target) expect(() => assertTopicCreationReceipt(value, expected)).not.toThrow();
        else expect(() => assertTopicCreationReceipt(value, expected)).toThrow('route');
      }
    }
    for (const update of [
      { writes: 2 },
      { blockedRequests: 1 },
      { route: 'TopicComposer' },
      { attempts: { linuxdo: 'unknown' } },
      { drafts: { ...proof.topic.drafts, nodeseek: { retained: false } } },
      { drafts: { ...proof.topic.drafts, linuxdo: { exists: true } } },
      { drafts: { ...proof.topic.drafts, linuxdo: {} } }
    ])
      expect(() =>
        assertTopicCreationReceipt({ ...proof, topic: { ...proof.topic, ...update } }, expectedTopic)
      ).toThrow();
    const unknown = {
      ...proof,
      topic: {
        ...proof.topic,
        route: 'TopicComposer',
        attempts: { linuxdo: 'unknown' },
        drafts: { ...proof.topic.drafts, linuxdo: { retained: true } }
      }
    };
    expect(() => assertTopicCreationReceipt(unknown, { ...expectedTopic, status: 'unknown' })).not.toThrow();
    expect(() => assertTopicCreationReceipt(unknown, { ...expectedTopic, noWrites: true })).toThrow();
  });
  it('covers every creation provider, Yaohuo form kind and durable draft transition', () => {
    for (const source of ['nodeseek', 'linuxdo', 'yaohuo'])
      for (const outcome of ['success', 'rejected', 'unconfirmed'])
        expect(topicCreationCases).toContainEqual(expect.objectContaining({ source, outcome }));
    for (const stress of ['gift', 'poll', 'resources', 'files'])
      expect(topicCreationCases).toContainEqual(expect.objectContaining({ source: 'yaohuo', stress }));
    for (const stress of ['switch', 'restart', 'panel-keyboard'])
      expect(topicCreationCases).toContainEqual(expect.objectContaining({ stress }));
  });
  it('requires Yaohuo active multipart fields and refuses dispatch hidden by a process restart', () => {
    const base = {
      ...receipt,
      topic: {
        ready: true,
        route: 'Topic',
        writes: 1,
        blockedRequests: 0,
        attempts: { yaohuo: 'posted' },
        drafts: { nodeseek: { retained: true }, linuxdo: { retained: true }, yaohuo: { exists: false } },
        lastWrite: {
          path: '/bbs/book_view_addfile.aspx',
          fields: { book_title: 1, book_content: 1, book_file: 1, book_file_info: 1, num: 1 }
        }
      }
    };
    const expectedTopic = { token: 'run-a', buildId: 'build-a', source: 'yaohuo', status: 'posted', kind: 'files' };
    expect(() => assertTopicCreationReceipt(base, expectedTopic)).not.toThrow();
    // A file-only draft was previously reported as empty because its two text fields were blank.
    const residual = { ...base.topic.drafts, yaohuo: { exists: true, empty: true } };
    expect(() =>
      assertTopicCreationReceipt({ ...base, topic: { ...base.topic, drafts: residual } }, expectedTopic)
    ).toThrow('draft');
    for (const change of [
      { path: '/bbs/book_view_add.aspx' },
      { fields: { ...base.topic.lastWrite.fields, book_file: 0 } },
      { fields: { ...base.topic.lastWrite.fields, vote: 3 } }
    ])
      expect(() =>
        assertTopicCreationReceipt(
          { ...base, topic: { ...base.topic, lastWrite: { ...base.topic.lastWrite, ...change } } },
          expectedTopic
        )
      ).toThrow();
    const restored = {
      ...base,
      topic: { ...base.topic, writes: 0, drafts: { ...base.topic.drafts, yaohuo: { retained: true } }, attempts: {} }
    };
    expect(() =>
      assertTopicCreationReceipt(restored, { token: 'run-a', buildId: 'build-a', noWrites: true })
    ).not.toThrow();
    expect(() =>
      assertTopicCreationReceipt(
        { ...restored, topic: { ...restored.topic, attempts: { yaohuo: 'unknown' } } },
        { token: 'run-a', buildId: 'build-a', noWrites: true }
      )
    ).toThrow();
  });
});

class ComposerSocket extends EventTarget {
  requests: number[] = [];
  close = vi.fn(() => this.dispatchEvent(new Event('close')));
  send = vi.fn((raw: string) => {
    const { id } = JSON.parse(raw);
    this.requests.push(id);
    if (this.requests.length === 1)
      this.reply(id, {
        result: { value: { baseURI: 'https://composer.local/', editors: [{ className: 'ProseMirror' }] } }
      });
  });
  reply(id: number, result: unknown) {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id, result }) }));
  }
}

async function openComposerConnection(configure?: (socket: ComposerSocket) => void) {
  vi.useFakeTimers();
  const socket = new ComposerSocket();
  const removePort = vi.fn((_endpoint: string) => '');
  const adb = (...args: string[]) => {
    if (args.includes('pidof')) return '1212';
    if (args[0] === 'forward' && args[1] === 'tcp:0') return '37001';
    if (args[0] === 'forward' && args[1] === '--remove') return removePort(args[2]);
    throw new Error(`Unexpected adb command: ${args.join(' ')}`);
  };
  vi.stubGlobal(
    'WebSocket',
    class {
      constructor() {
        configure?.(socket);
        void Promise.resolve().then(() => socket.dispatchEvent(new Event('open')));
        return socket;
      }
    }
  );
  vi.stubGlobal('fetch', async () => Response.json([{ type: 'page', webSocketDebuggerUrl: 'ws://fake.invalid' }]));
  onTestFinished(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  const dom = await connectComposerImeDom(adb);
  onTestFinished(() => dom.close());
  return { dom, socket, removePort };
}

it('matches out-of-order DOM replies to input and evaluation and releases completed listeners', async () => {
  const { dom, socket } = await openComposerConnection();
  const idle = getEventListeners(socket, 'message').length;
  const text = 'public input 😀';
  const expression = 'document.activeElement.className';
  const inserted = dom.insertText(text);
  const evaluated = dom.evaluate(expression);
  const [input, read] = socket.send.mock.calls.slice(-2).map(([raw]) => JSON.parse(raw));
  expect(input).toMatchObject({ method: 'Input.insertText', params: { text } });
  expect(read).toMatchObject({ method: 'Runtime.evaluate', params: { expression, returnByValue: true } });
  socket.reply(read.id, { result: { value: 'cm-content' } });
  socket.reply(input.id, {});
  expect(await Promise.all([inserted, evaluated])).toEqual([{}, 'cm-content']);
  expect(getEventListeners(socket, 'message')).toHaveLength(idle);
  expect(vi.getTimerCount()).toBe(0);
});

it('retires failed sends and timed-out RPCs without leaking listeners', async () => {
  const { dom, socket } = await openComposerConnection();
  const idle = getEventListeners(socket, 'message').length;
  const failure = new Error('send failed');
  socket.send.mockImplementationOnce(() => {
    throw failure;
  });
  await expect(dom.insertText('failed')).rejects.toBe(failure);
  expect(vi.getTimerCount()).toBe(0);
  const expired = expect(dom.evaluate('expired')).rejects.toThrow('timed out');
  await vi.advanceTimersByTimeAsync(5000);
  await expired;
  expect(getEventListeners(socket, 'message')).toHaveLength(idle);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['close', 'error', 'dispose'])('retires all RPCs on %s and refuses further sends', async (event) => {
  const { dom, socket, removePort } = await openComposerConnection();
  const pending = Promise.allSettled([dom.evaluate('0'), dom.insertText('1')]);
  if (event === 'dispose') dom.close();
  else socket.dispatchEvent(new Event(event));
  expect((await pending).map((r) => r.status)).toEqual(['rejected', 'rejected']);
  const sent = socket.requests.length;
  await expect(dom.evaluate('late')).rejects.toThrow();
  expect(socket.requests).toHaveLength(sent);
  dom.close();
  expect(removePort).toHaveBeenCalledExactlyOnceWith('tcp:37001');
  expect(getEventListeners(socket, 'message')).toHaveLength(0);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['socket', 'port', 'both'])('retries only the failed parts of %s cleanup', async (failure) => {
  const { dom, socket, removePort } = await openComposerConnection();
  const socketError = new Error('socket');
  const portError = new Error('port');
  if (failure !== 'port')
    socket.close.mockImplementationOnce(() => {
      throw socketError;
    });
  if (failure !== 'socket')
    removePort.mockImplementationOnce(() => {
      throw portError;
    });
  const error = thrownBy(dom.close);
  if (failure === 'both') expectCauses(error, socketError, portError);
  else expect(error).toBe(failure === 'socket' ? socketError : portError);
  dom.close();
  expect(socket.close).toHaveBeenCalledTimes(failure === 'port' ? 1 : 2);
  expect(removePort).toHaveBeenCalledTimes(failure === 'socket' ? 1 : 2);
});

it('preserves the original connection failure when cleanup also fails', async () => {
  const original = new Error('initial capture failed');
  const cleanup = new Error('socket close failed');
  const error = await rejectionOf(
    openComposerConnection((socket) => {
      socket.send.mockImplementationOnce(() => {
        throw original;
      });
      socket.close.mockImplementationOnce(() => {
        throw cleanup;
      });
    })
  );
  expectCauses(error, original, cleanup);
});

it('rejects a connection error before open without leaving a deadline active', async () => {
  await expect(
    openComposerConnection((socket) => {
      void Promise.resolve().then(() => socket.dispatchEvent(new Event('error')));
    })
  ).rejects.toThrow('connection failed');
  expect(vi.getTimerCount()).toBe(0);
});
