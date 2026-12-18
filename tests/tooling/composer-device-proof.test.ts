import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi, type Mock } from 'vitest';
import { JSDOM } from 'jsdom';
import {
  assertComposerExpressionGeometry,
  assertComposerExpressionInsets
} from '../../scripts/composer-expression-geometry.mjs';
import {
  connectComposerImeDom,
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
  composerCases,
  composerSourceHash,
  assertTopicCreationReceipt,
  assertTopicEditReceipt,
  assertComposerProofAvd,
  composerReplayArgs,
  isTopicCreationReceiptSettled,
  isTopicCreationViewReady,
  recordComposerFailure,
  topicCreationCases
} from '../../scripts/run-composer-device-proof.mjs';

describe('composer device evidence', () => {
  it('recognizes the visible named format button through its real DOM hit target', () => {
    const dom = new JSDOM(`<div role="dialog" aria-label="文字格式">
      <button aria-label="粗体" aria-pressed="false"><svg></svg></button>
    </div>`);
    try {
      const document = dom.window.document;
      const panel = document.querySelector('div');
      const button = document.querySelector('button');
      if (!panel || !button) throw new Error('Format fixture unavailable');
      panel.getBoundingClientRect = () => new dom.window.DOMRect(0, 400, 400, 288);
      button.getBoundingClientRect = () => new dom.window.DOMRect(12, 455, 61, 48);
      Object.defineProperty(document, 'elementFromPoint', { value: () => button.firstElementChild });
      expect(captureTopicFormatPanel(document)).toMatchObject({
        panelVisible: true,
        label: '粗体',
        pressed: 'false',
        enabled: true,
        hit: true,
        ready: true
      });
    } finally {
      dom.window.close();
    }
  });

  it.each(['hidden', 'disabled', 'covered', 'wrong-label', 'title-focus'])(
    'rejects an unavailable format button while retaining the actual panel visibility: %s',
    (condition) => {
      const dom = new JSDOM(`<input aria-label="标题"><div role="dialog" aria-label="文字格式">
        <button aria-label="粗体" aria-pressed="false"><svg></svg></button>
      </div><div id="cover"></div>`);
      try {
        const document = dom.window.document;
        const panel = document.querySelector('div');
        const button = document.querySelector('button');
        if (!panel || !button) throw new Error('Format fixture unavailable');
        panel.getBoundingClientRect = () => new dom.window.DOMRect(0, 400, 400, 288);
        button.getBoundingClientRect = () => new dom.window.DOMRect(12, 455, 61, 48);
        Object.defineProperty(document, 'elementFromPoint', {
          value: () => (condition === 'covered' ? document.getElementById('cover') : button)
        });
        if (condition === 'hidden') panel.hidden = true;
        if (condition === 'disabled' || condition === 'title-focus') button.disabled = true;
        if (condition === 'wrong-label') button.setAttribute('aria-label', '斜体');
        if (condition === 'title-focus') document.querySelector('input')?.focus();
        expect(captureTopicFormatPanel(document)).toMatchObject({
          panelVisible: condition !== 'hidden',
          ready: false
        });
        if (condition === 'covered')
          expect(captureTopicFormatPanel(document)).toMatchObject({
            target: { id: 'cover', tag: 'div' },
            hit: false,
            centerInViewport: true
          });
        // A still-open panel must not satisfy the title-return oracle just because its button is unavailable.
        if (condition === 'title-focus') {
          panel.remove();
          expect(captureTopicFormatPanel(document)).toMatchObject({ panelVisible: false, ready: false });
        }
      } finally {
        dom.window.close();
      }
    }
  );

  it('requires a decoded, unoccluded editor image and observes node selection independently', () => {
    const dom = new JSDOM(
      '<div class="ProseMirror"><div class="composer-image ProseMirror-selectednode"><img alt="wz-proof-image"></div></div><aside></aside>'
    );
    try {
      const document = dom.window.document;
      const image = document.querySelector('img')!;
      const cover = document.querySelector('aside');
      let target: Element | null = cover;
      image.getBoundingClientRect = () => new dom.window.DOMRect(4, 8, 128, 96);
      Object.defineProperties(image, {
        complete: { value: true },
        naturalWidth: { value: 128 },
        naturalHeight: { value: 96 }
      });
      Object.defineProperty(document, 'elementFromPoint', { value: () => target });
      expect(captureComposerImageHit(document)).toMatchObject({ ready: false, hit: 'aside', selected: true });
      target = image;
      expect(captureComposerImageHit(document)).toMatchObject({ ready: true, hit: 'img', center: { x: 68, y: 56 } });
    } finally {
      dom.window.close();
    }
  });

  it('distinguishes actual Chinese composition from ASCII, paste and synthetic composition', () => {
    for (const events of [
      null,
      {},
      { chineseInput: '你' },
      { trustedCompositionStarts: 1, chineseInput: '泥' },
      { trustedCompositionStarts: 1, compositionEnd: { text: '你', trusted: false } }
    ])
      expect(() => assertChineseImeCommit('body', 'body你', '你', events)).toThrow();
    const composition = {
      trustedCompositionStarts: 1,
      chineseInput: '你',
      compositionEnd: { text: '你', trusted: false }
    };
    expect(() => assertChineseImeCommit('body', 'body你你', '你', composition)).toThrow();
    expect(() => assertChineseImeCommit('body', 'bo你dy', '你', composition)).not.toThrow();
  });

  it('requires the intended expression image itself to be loaded before consecutive selections', () => {
    const dom = new JSDOM(`<div data-expression-cache><div class="expression-grid">
      <button aria-label="ac01" aria-busy="true" data-image-status="loading"><img></button>
      <button aria-label="ac02" aria-busy="false" data-image-status="loaded"><img></button>
    </div></div>`);
    try {
      const document = dom.window.document;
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
      expect(other.complete && other.naturalWidth > 0).toBe(true);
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
    } finally {
      dom.window.close();
    }
  });

  it.each(['编辑测试主帖', '打开测试发帖'])(
    'opens %s only after its native accessibility target becomes readable',
    (launcher) => {
      let appOpened = false;
      let targetReadable = false;
      let presses = 0;
      openComposerFixture((args: string[]) => {
        if (args[0] === 'open') {
          appOpened = true;
          targetReadable = false;
        } else if (args[0] === 'wait') {
          expect(appOpened).toBe(true);
          expect(args.slice(1)).toEqual(['text', launcher, '15000']);
          targetReadable = true;
        } else if (args[0] === 'press') {
          if (!targetReadable || args[1] !== `text="${launcher}"`)
            throw new Error('Android snapshot helper returned insufficient foreground app content');
          presses++;
        }
        return '';
      }, launcher);
      expect(presses).toBe(1);
    }
  );
  it('preserves the readiness failure without pressing or relaunching the fixture', () => {
    const failure = new Error('Native entry did not become readable before the deadline');
    const commands: string[][] = [];
    expect(() =>
      openComposerFixture((args: string[]) => {
        commands.push(args);
        if (args[0] === 'wait') throw failure;
        return '';
      }, '编辑测试主帖')
    ).toThrow(failure);
    expect(commands.filter(([command]) => command === 'open')).toHaveLength(1);
    expect(commands.filter(([command]) => command === 'wait')).toHaveLength(1);
    expect(commands.some(([command]) => command === 'press')).toBe(false);
  });
  it('captures the matching real bridge reply, forwards every message and restores the public bridge', () => {
    const dom = new JSDOM('');
    const forwarded: string[] = [];
    const bridge = { postMessage: (raw: string) => forwarded.push(raw) };
    const original = bridge.postMessage;
    Object.defineProperty(dom.window, 'ReactNativeWebView', { value: bridge });
    dom.window.addEventListener('message', (event: MessageEvent<string>) => {
      const request = JSON.parse(event.data) as { payload: { requestId: string } };
      bridge.postMessage(JSON.stringify({ type: 'SNAPSHOT', payload: { requestId: 'unrelated' } }));
      bridge.postMessage(
        JSON.stringify({ type: 'ERROR', payload: { requestId: request.payload.requestId, code: 'too-long' } })
      );
    });
    try {
      expect(captureComposerSnapshotReply(dom.window, 'requested')).toEqual({
        type: 'ERROR',
        payload: { requestId: 'requested', code: 'too-long' }
      });
      expect(forwarded).toHaveLength(2);
      expect(bridge.postMessage).toBe(original);
    } finally {
      dom.window.close();
    }
  });
  it('rejects a silent snapshot runtime and restores its bridge after observation failure', () => {
    const dom = new JSDOM('');
    const bridge = { postMessage: () => undefined };
    const original = bridge.postMessage;
    Object.defineProperty(dom.window, 'ReactNativeWebView', { value: bridge });
    try {
      expect(() => captureComposerSnapshotReply(dom.window, 'missing')).toThrow('did not answer');
      expect(bridge.postMessage).toBe(original);
    } finally {
      dom.window.close();
    }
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
  it('recognizes a base-URL composer whose DevTools URL is about:blank and rejects unrelated pages', () => {
    const dom = new JSDOM('<base href="https://composer.local/"><div class="ProseMirror composer-document"></div>');
    try {
      const evidence = captureComposerImeDom(dom.window.document, 'read');
      expect(evidence.url).toBe('about:blank');
      expect(evidence.baseURI).toBe('https://composer.local/');
      expect(() => assertComposerImeDom(evidence)).not.toThrow();
      expect(() => assertComposerImeDom({ ...evidence, baseURI: 'https://example.com/' })).toThrow(
        'not the initialized'
      );
      expect(() => assertComposerImeDom({ ...evidence, editors: [] })).toThrow('not the initialized');
    } finally {
      dom.window.close();
    }
  });
  it('preserves 20 rounds of 512 distinguishable ASCII characters across fresh bounded native input batches', () => {
    const calls: string[][] = [];
    const adb = (...args: string[]) => {
      calls.push(args);
    };
    for (let cycle = 1; cycle <= 20; cycle += 1) {
      const input = composerImeInput(cycle, 512);
      expect(input).toMatch(/^[a-z0-9]{512}$/);
      expect(input).toBe(composerImeInput(cycle, 512));
      expect(input).not.toBe(composerImeInput(cycle + 1, 512));
      const start = calls.length;
      expect(injectComposerImeInput(adb, input)).toHaveLength(8);
      const batches = calls.slice(start);
      expect(batches.every((args) => args.slice(0, 3).join(' ') === 'shell input text')).toBe(true);
      expect(batches.map((args) => args[3]).join('')).toBe(input);
      expect(batches.every((args) => args[3].length === 64)).toBe(true);
      expect(new Set(batches.map((args) => args[3])).size).toBe(8);
    }
    expect(calls).toHaveLength(160);
    let attempts = 0;
    expect(() =>
      injectComposerImeInput(
        () => {
          attempts += 1;
          if (attempts === 2) throw new Error('Native input failed');
        },
        composerImeInput(1, 512)
      )
    ).toThrow('Native input failed');
    expect(attempts).toBe(2);
  });
  it('reports missing characters without claiming repeated filler identifies old-text deletion', () => {
    const before = 'Local ' + 'x'.repeat(2589 - 13) + 'r sent.';
    const input = 'wzime006'.padEnd(512, 'x');
    const after = before.slice(0, 2371) + input + before.slice(2582);
    expect(before).toHaveLength(2589);
    expect(after).toHaveLength(2890);
    expect(() => assertComposerImeEdit(before, after, input)).toThrow('preserve the complete');
    expect(composerImeEditEvidence(before, after, input)).toEqual({
      expectedChars: 3101,
      actualChars: 2890,
      inputOccurrences: 1,
      exactInsertion: false,
      comparison: 'Remove one full input match; repeated characters cannot identify which copy was lost',
      commonPrefix: 2371,
      unmatchedBefore: 'x'.repeat(211),
      unmatchedAfter: ''
    });
    expect(composerImeEditEvidence(before, before + input, input).exactInsertion).toBe(true);
    expect(composerImeEditEvidence(before, before + input + input, input).inputOccurrences).toBe(2);
  });
  it('observes the selected replacement and bounded native event history without moving the caret or changing text', () => {
    const dom = new JSDOM('<div class="ProseMirror" contenteditable="true">keep old text</div>', {
      url: 'https://composer.local/'
    });
    try {
      const document = dom.window.document;
      const editor = document.querySelector('.ProseMirror')!;
      const range = document.createRange();
      range.setStart(editor.firstChild!, 5);
      range.setEnd(editor.firstChild!, 8);
      document.getSelection()!.addRange(range);
      const before = captureComposerImeDom(document, 'start');
      expect(before.selection).toMatchObject({ collapsed: false, anchor: 5, focus: 8, text: 'old' });
      for (const type of ['keydown', 'keyup'])
        editor.dispatchEvent(new dom.window.KeyboardEvent(type, { bubbles: true, key: 'a' }));
      for (let index = 0; index < 100; index += 1)
        editor.dispatchEvent(
          new dom.window.InputEvent('beforeinput', {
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
      editor.dispatchEvent(new dom.window.InputEvent('input', { bubbles: true }));
      const stopped = captureComposerImeDom(document, 'stop');
      expect(stopped.events?.count).toBe(103);
      expect(stopped.events?.last.at(-1)).toMatchObject({ type: 'input' });
      editor.dispatchEvent(new dom.window.InputEvent('input', { bubbles: true }));
      expect(captureComposerImeDom(document, 'stop').events).toBeNull();
    } finally {
      dom.window.close();
    }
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
          bodyExact: true,
          otherDraftRetained: true,
          status: 'saved',
          writes: 1,
          blockedRequests: 0
        }
      }
    };
    expect(() => assertTopicEditReceipt(receipt, { token: 'edit', buildId: 'build', status: 'saved' })).not.toThrow();
    const repeated = { ...receipt, topic: { ...receipt.topic, edit: { ...receipt.topic.edit, writes: 2 } } };
    expect(() =>
      assertTopicEditReceipt(repeated, { token: 'edit', buildId: 'build', status: 'saved', writes: 2 })
    ).not.toThrow();
    expect(() =>
      assertTopicEditReceipt(receipt, { token: 'edit', buildId: 'build', status: 'saved', writes: 2 })
    ).toThrow();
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
    for (const patch of [{ newerDraft: false }, { newerDraftRebased: false }, { writes: 2 }])
      expect(() => assertTopicEditReceipt(resumed(patch), newer)).toThrow();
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
          { token: 'edit', buildId: 'build', status: 'saved' }
        )
      ).toThrow();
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
  it('passes the exact allowlisted device into replay context variables', () => {
    for (const avd of [
      'WZ_Performance_Isolated_20261201',
      'WZ_ComposerInsets_0916',
      'WZ_TopicCreation_Test_API35',
      'WZ_ComposerExpressions_Test_API35_20261005',
      'WZ_StateModel_Composer_API35_20261114',
      'WZ_Review_Composer_API35'
    ]) {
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
  it('waits for the native editor initialization and draft restoration states to disappear', () => {
    const title = { label: 'Local nodeseek topic proof' };
    const toolbar = { label: '发帖常用工具栏' };
    expect(isTopicCreationViewReady([title, toolbar], 'nodeseek')).toBe(true);
    expect(isTopicCreationViewReady([title], 'nodeseek')).toBe(false);
    expect(isTopicCreationViewReady([title], 'linuxdo')).toBe(false);
    for (const label of ['正在初始化编辑器…', '编辑器初始化中', '正在恢复草稿…', '正在读取原站发帖规则…'])
      expect(isTopicCreationViewReady([title, toolbar, { label }], 'nodeseek')).toBe(false);
  });
  it('accepts only the exact isolated proof AVD names', () => {
    for (const name of [
      'WZ_ComposerInsets_0916',
      'WZ_TopicCreation_Test_API35',
      'WZ_ComposerExpressions_Test_API35_20261005',
      'WZ_StateModel_Composer_API35_20261114',
      'WZ_Review_Composer_API35'
    ])
      expect(() => assertComposerProofAvd(name)).not.toThrow();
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
  it('requires the topic footer and safe area to follow actual IME visibility after a native panel closes', () => {
    const windowInsets = (visible: boolean) =>
      `mCurrentFocus=Window{fixture u0 com.wz.reader/com.wz.reader.MainActivity}
      mDisplayFrame=Rect(0, 0 - 1080, 2400)
      InsetsSource id=3 type=ime frame=[0,1517][1080,2400] visible=${visible}
      InsetsSource id=4 type=navigationBars frame=[0,2337][1080,2400] visible=true`;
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
  it('covers every structured reply state, submission lock and oversized snapshot exactly once', () => {
    const ids = composerCases.map((scenario) => scenario.id);
    expect(new Set(ids).size).toBe(ids.length);
    const expected = ['nodeseek', 'linuxdo'].flatMap((source) =>
      ['rich', 'source'].flatMap((mode) =>
        ['sheet', 'fullscreen'].flatMap((panel) =>
          ['shown', 'hidden'].map((ime) => `${source}-${mode}-${panel}-${ime}`)
        )
      )
    );
    expect(
      new Set(ids.filter((id) => /^(nodeseek|linuxdo)-(rich|source)-(sheet|fullscreen)-(shown|hidden)$/.test(id)))
    ).toEqual(new Set(expected));
    expect(
      new Set(
        composerCases
          .filter((scenario) => 'stress' in scenario && scenario.stress === 'submission-lock')
          .map(({ id }) => id)
      )
    ).toEqual(
      new Set([
        'submission-lock-nodeseek-rich',
        'submission-lock-nodeseek-source',
        'submission-lock-linuxdo-rich',
        'submission-lock-linuxdo-source'
      ])
    );
    expect(ids).toContain('snapshot-nodeseek-source-over-limit');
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
        drafts: { nodeseek: { retained: true }, linuxdo: { empty: true }, yaohuo: { retained: true } }
      }
    };
    expect(() => assertTopicCreationReceipt(proof, expectedTopic)).not.toThrow();
    for (const update of [
      { writes: 2 },
      { blockedRequests: 1 },
      { route: 'TopicComposer' },
      { attempts: { linuxdo: 'unknown' } },
      { drafts: { ...proof.topic.drafts, nodeseek: { retained: false } } },
      { drafts: { ...proof.topic.drafts, linuxdo: { empty: false } } }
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
    expect(new Set(topicCreationCases.map(({ id }) => id)).size).toBe(topicCreationCases.length);
    for (const source of ['nodeseek', 'linuxdo', 'yaohuo'])
      for (const outcome of ['success', 'rejected', 'unconfirmed'])
        expect(topicCreationCases).toContainEqual(expect.objectContaining({ source, outcome }));
    for (const stress of ['gift', 'poll', 'resources', 'files', 'switch', 'restart', 'panel-keyboard'])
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
        drafts: { nodeseek: { retained: true }, linuxdo: { retained: true }, yaohuo: { empty: true } },
        lastWrite: {
          path: '/bbs/book_view_addfile.aspx',
          fields: { book_title: 1, book_content: 1, book_file: 1, book_file_info: 1, num: 1 }
        }
      }
    };
    const expectedTopic = { token: 'run-a', buildId: 'build-a', source: 'yaohuo', status: 'posted', kind: 'files' };
    expect(() => assertTopicCreationReceipt(base, expectedTopic)).not.toThrow();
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

async function withComposerDomConnection(
  run: (fixture: {
    dom: Awaited<ReturnType<typeof connectComposerImeDom>>;
    socket: FakeComposerSocket;
    adb: Mock<(...args: string[]) => string>;
    pending: Promise<unknown>[];
  }) => Promise<void>,
  configure?: (socket: FakeComposerSocket) => void
) {
  vi.useFakeTimers();
  const sockets: FakeComposerSocket[] = [];
  const pending: Promise<unknown>[] = [];
  const adb = vi.fn((...args: string[]) => {
    if (args.includes('pidof')) return '1212';
    if (args[0] === 'forward' && args[1] === 'tcp:0') return '37001';
    if (args[0] === 'forward' && args[1] === '--remove') {
      return '';
    }
    throw new Error(`Unexpected fake adb: ${args.join(' ')}`);
  });
  const initialAdb = adb.getMockImplementation();
  class ConnectionSocket extends FakeComposerSocket {
    constructor() {
      super();
      sockets.push(this);
      configure?.(this);
      void Promise.resolve().then(() => this.dispatchEvent(new Event('open')));
    }
  }
  vi.stubGlobal('WebSocket', ConnectionSocket);
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json([{ type: 'page', webSocketDebuggerUrl: 'ws://fake.invalid' }]))
  );
  let dom: Awaited<ReturnType<typeof connectComposerImeDom>> | undefined;
  try {
    dom = await connectComposerImeDom(adb);
    const socket = sockets[0];
    if (!socket) throw new Error('No actual connection socket created');
    await run({ dom, socket, adb, pending });
  } finally {
    try {
      if (initialAdb) adb.mockImplementation(initialAdb);
      for (const socket of sockets) {
        socket.sendFailure = undefined;
        socket.closeFailure = undefined;
      }
      try {
        dom?.close();
      } finally {
        await vi.advanceTimersByTimeAsync(5000);
        await Promise.allSettled(pending);
      }
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  }
}

class FakeComposerSocket extends EventTarget {
  initial = true;
  sendFailure: Error | undefined;
  closeFailure: Error | undefined;
  requests: number[] = [];
  send = vi.fn((raw: string) => {
    if (this.sendFailure) throw this.sendFailure;
    const { id } = JSON.parse(raw);
    this.requests.push(id);
    if (this.initial) {
      this.initial = false;
      void Promise.resolve().then(() =>
        this.reply(id, { baseURI: 'https://composer.local/', editors: [{ className: 'ProseMirror' }] })
      );
    }
  });
  close = vi.fn(() => {
    if (this.closeFailure) throw this.closeFailure;
    this.dispatchEvent(new Event('close'));
  });
  reply(id: number, value: unknown) {
    this.replyResult(id, { result: { value } });
  }
  replyResult(id: number, result: unknown) {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id, result }) }));
  }
}

it('settles public text input with an empty protocol result while preserving evaluated values', async () => {
  await withComposerDomConnection(async ({ dom, socket }) => {
    const inserted = dom.insertText('public input 😀');
    const evaluated = dom.evaluate('document.activeElement.className');
    expect(socket.send.mock.calls.slice(-2).map(([raw]) => JSON.parse(raw))).toEqual([
      { id: socket.requests[1], method: 'Input.insertText', params: { text: 'public input 😀' } },
      {
        id: socket.requests[2],
        method: 'Runtime.evaluate',
        params: { expression: 'document.activeElement.className', returnByValue: true }
      }
    ]);
    socket.replyResult(socket.requests[1], {});
    socket.reply(socket.requests[2], { className: 'cm-content' });
    expect(await inserted).toEqual({});
    expect(await evaluated).toEqual({ className: 'cm-content' });
    expect(vi.getTimerCount()).toBe(0);
  });
});

it.each(['evaluate', 'insertText'] as const)(
  'retires a failed synchronous %s send timer and response listener',
  async (method) => {
    await withComposerDomConnection(async ({ dom, socket }) => {
      const failure = new Error('controlled send failure');
      const remove = vi.spyOn(socket, 'removeEventListener');
      socket.sendFailure = failure;
      await expect(dom[method]('failed')).rejects.toBe(failure);
      expect(vi.getTimerCount()).toBe(0);
      expect(remove.mock.calls.filter(([event]) => event === 'message')).toHaveLength(1);
    });
  }
);

it.each(['evaluate', 'insertText'] as const)(
  'settles an owned pending %s RPC when the connection is closed',
  async (method) => {
    await withComposerDomConnection(async ({ dom, pending }) => {
      let outcome = 'pending';
      const waiting = dom[method]('pending').then(
        () => {
          outcome = 'resolved';
        },
        () => {
          outcome = 'rejected';
        }
      );
      pending.push(waiting);
      dom.close();
      await Promise.resolve();
      expect(outcome).toBe('rejected');
      expect(vi.getTimerCount()).toBe(0);
    });
  }
);

it('consumes the owned port cleanup once across repeated close', async () => {
  await withComposerDomConnection(async ({ dom, adb }) => {
    dom.close();
    dom.close();
    expect(adb.mock.calls.filter((args) => args[0] === 'forward' && args[1] === '--remove')).toHaveLength(1);
  });
});

it('still removes the owned port when socket close throws', async () => {
  await withComposerDomConnection(async ({ dom, socket, adb }) => {
    const failure = new Error('controlled socket close failure');
    socket.closeFailure = failure;
    expect(() => dom.close()).toThrow(failure);
    expect(adb.mock.calls.filter((args) => args[0] === 'forward' && args[1] === '--remove')).toHaveLength(1);
    socket.closeFailure = undefined;
    dom.close();
    expect(socket.close).toHaveBeenCalledTimes(2);
    expect(adb.mock.calls.filter((args) => args[0] === 'forward' && args[1] === '--remove')).toHaveLength(1);
  });
});

it('keeps concurrent RPC identity and the existing request deadline', async () => {
  await withComposerDomConnection(async ({ dom, socket, pending }) => {
    const a = dom.evaluate('a');
    const b = dom.evaluate('b');
    socket.reply(socket.requests[2], 'b-result');
    socket.reply(socket.requests[1], 'a-result');
    expect(await Promise.all([a, b])).toEqual(['a-result', 'b-result']);
    expect(vi.getTimerCount()).toBe(0);
    const inputExpired = expect(dom.insertText('expired')).rejects.toThrow('Composer DOM capture timed out');
    pending.push(inputExpired);
    const expired = expect(dom.evaluate('expired')).rejects.toThrow('Composer DOM capture timed out');
    pending.push(expired);
    await vi.advanceTimersByTimeAsync(5000);
    await Promise.all([expired, inputExpired]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

it.each(['close', 'error'])('settles all owned RPCs after a native socket %s event', async (event) => {
  await withComposerDomConnection(async ({ dom, socket, pending }) => {
    const outcomes = ['pending', 'pending'];
    for (const index of [0, 1]) {
      pending.push(
        (index === 0 ? dom.evaluate(String(index)) : dom.insertText(String(index))).then(
          () => {
            outcomes[index] = 'resolved';
          },
          () => {
            outcomes[index] = 'rejected';
          }
        )
      );
    }
    socket.dispatchEvent(new Event(event));
    await Promise.resolve();
    expect(outcomes).toEqual(['rejected', 'rejected']);
    expect(vi.getTimerCount()).toBe(0);
  });
});

it('rejects a retired connection before allocating another RPC or timer', async () => {
  await withComposerDomConnection(async ({ dom, socket, pending }) => {
    dom.close();
    const rejected = expect(dom.evaluate('retired')).rejects.toThrow('Composer DOM connection closed');
    pending.push(rejected);
    expect(socket.send).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    await rejected;
  });
});

it('retries only the unconfirmed port cleanup after a successful socket close', async () => {
  await withComposerDomConnection(async ({ dom, socket, adb }) => {
    const original = adb.getMockImplementation();
    if (!original) throw new Error('Missing fake adb');
    const failure = new Error('controlled port removal failure');
    adb.mockImplementation((...args) => {
      if (args[0] === 'forward' && args[1] === '--remove') throw failure;
      return original(...args);
    });
    let caught: unknown;
    try {
      dom.close();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBe(failure);
    adb.mockImplementation(original);
    dom.close();
    expect(socket.close).toHaveBeenCalledTimes(1);
    expect(adb.mock.calls.filter((args) => args[0] === 'forward' && args[1] === '--remove')).toHaveLength(2);
  });
});

it('preserves both socket and port cleanup failures', async () => {
  await withComposerDomConnection(async ({ dom, socket, adb }) => {
    const original = adb.getMockImplementation();
    if (!original) throw new Error('Missing fake adb');
    const socketFailure = new Error('controlled socket cleanup');
    const portFailure = new Error('controlled port cleanup');
    socket.closeFailure = socketFailure;
    adb.mockImplementation((...args) => {
      if (args[0] === 'forward' && args[1] === '--remove') throw portFailure;
      return original(...args);
    });
    try {
      let caught: unknown;
      try {
        dom.close();
      } catch (error) {
        caught = error;
      }
      if (!(caught instanceof AggregateError)) throw new Error('Missing compound cleanup failure');
      expect(caught.errors).toHaveLength(2);
      expect(caught.errors[0]).toBe(socketFailure);
      expect(caught.errors[1]).toBe(portFailure);
    } finally {
      socket.closeFailure = undefined;
      adb.mockImplementation(original);
    }
  });
});

it('preserves the original connection failure when cleanup also fails', async () => {
  const original = new Error('controlled initial capture send');
  const cleanup = new Error('controlled initial capture close');
  let caught: unknown;
  try {
    await withComposerDomConnection(
      async () => {
        throw new Error('Connection must not succeed');
      },
      (socket) => {
        socket.sendFailure = original;
        socket.closeFailure = cleanup;
      }
    );
  } catch (error) {
    caught = error;
  }
  if (!(caught instanceof AggregateError)) throw new Error('Missing connection and cleanup causes');
  expect(caught.errors).toHaveLength(2);
  expect(caught.errors[0]).toBe(original);
  expect(caught.errors[1]).toBe(cleanup);
});

it('retires completed RPC cancellation callbacks before closing the connection', async () => {
  await withComposerDomConnection(async ({ dom, socket }) => {
    const remove = vi.spyOn(socket, 'removeEventListener');
    for (let index = 0; index < 25; index++) {
      const reply = dom.evaluate(String(index));
      socket.reply(socket.requests[socket.requests.length - 1], index);
      expect(await reply).toBe(index);
    }
    const removed = () => remove.mock.calls.filter(([event]) => event === 'message').length;
    expect(removed()).toBe(25);
    dom.close();
    expect(removed()).toBe(25);
    expect(vi.getTimerCount()).toBe(0);
  });
});

it('retires the opening wait when a native connection error precedes open', async () => {
  await expect(
    withComposerDomConnection(
      async () => {
        throw new Error('Connection must not succeed');
      },
      (socket) => {
        void Promise.resolve().then(() => socket.dispatchEvent(new Event('error')));
      }
    )
  ).rejects.toThrow('Composer DOM connection failed');
});

it('invalidates a proof APK when native code, resources or its build input changes, without hashing native build output', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'wz-composer-hash-'));
  const write = (file: string, contents = '') => {
    const target = path.join(root, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, contents);
  };
  try {
    for (const directory of ['src', 'plugins', 'patches', 'dev/composer-proof'])
      mkdirSync(path.join(root, directory), { recursive: true });
    for (const name of ['forum-platform', 'forum-content-selection']) {
      mkdirSync(path.join(root, 'modules', name, 'android/src/main'), { recursive: true });
      write(`modules/${name}/android/build.gradle`);
      write(`modules/${name}/expo-module.config.json`, '{}');
    }
    for (const file of [
      'tests/ui/composerSubmissionFixture.tsx',
      'tests/ui/composerMessageFixture.tsx',
      'tests/ui/topicCreationFixture.tsx',
      'tests/helpers/topicCreationTransport.ts',
      'tests/helpers/uploadReceipt.ts',
      'tests/helpers/topicEditingTransport.ts',
      'tests/helpers/jsonResponse.ts',
      'tests/helpers/accountSessions.ts',
      'modules/forum-platform/android/consumer-rules.pro',
      'scripts/device-proof-build.mjs',
      'scripts/release-environment.mjs',
      'package-lock.json',
      'app.json'
    ])
      write(file);
    let previous = composerSourceHash(root);
    for (const file of [
      'modules/forum-platform/android/src/main/Example.kt',
      'modules/forum-platform/android/src/main/AndroidManifest.xml',
      'modules/forum-platform/android/src/main/res/xml/provider.xml',
      'modules/forum-content-selection/android/src/main/Selection.kt',
      'tests/helpers/jsonResponse.ts',
      'scripts/device-proof-build.mjs'
    ]) {
      write(file, 'changed build input');
      const next = composerSourceHash(root);
      expect(next).not.toBe(previous);
      previous = next;
    }
    write('modules/forum-platform/android/build/generated/output.kt', 'generated');
    write('modules/forum-platform/android/src/test/ExampleTest.kt', 'test-only');
    expect(composerSourceHash(root)).toBe(previous);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
