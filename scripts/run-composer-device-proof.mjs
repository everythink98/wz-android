import { proofActivity, proofPackage as pkg, readProofAvd, sharedApi35Avd } from './isolated-proof-avd.mjs';
import { evidence, evidenceKey } from './verification-evidence.mjs';
import { readDeviceProofReceipt } from './device-proof-runtime.mjs';
import { checkAndroidArtifact, checkReplayInputs, recordReplayInput } from './android-artifact.mjs';
import { runProofCleanup } from './proof-cleanup.mjs';
import { resolveNewScratchOutput } from './scratch-output.mjs';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { PNG } from 'pngjs';
import { assertAgentDeviceVersion, deviceBlockCode, runAgentDevice } from './agent-device-runtime.mjs';
import { buildDeviceProof } from './device-proof-build.mjs';
import { listDependencyPatches, unsignedReleaseChildEnv } from './release-environment.mjs';
import {
  captureComposerExpressionGeometry,
  assertComposerExpressionGeometry,
  assertComposerExpressionInsets
} from './composer-expression-geometry.mjs';
import { installCheckedDeviceApk, readInstalledDeviceApk } from './device-apk-install.mjs';

const root = path.resolve(import.meta.dirname, '..');
const allowedProofAvds = [
  sharedApi35Avd,
  'WZ_ComposerInsets_0916',
  'WZ_TopicCreation_Test_API35',
  'WZ_ComposerExpressions_Test_API35_20261005',
  'WZ_StateModel_Composer_API35_20261114',
  'WZ_Review_Composer_API35'
];
export function openComposerFixture(agent, launcher) {
  agent(['open', pkg]);
  agent(['wait', 'text', launcher, '15000']);
  agent(['press', `text="${launcher}"`]);
}
export function assertComposerProofAvd(avd) {
  if (!allowedProofAvds.includes(avd)) throw new Error(`Refusing non-proof device: ${avd}`);
}
export function composerImeStressLimits(values) {
  const cycles = Number(values['ime-cycles'] ?? 20);
  const chars = Number(values['ime-chars'] ?? 512);
  const minutes = Number(values['ime-timeout-minutes'] ?? 20);
  if (!Number.isInteger(cycles) || cycles < 1 || cycles > 100)
    throw new Error('--ime-cycles must be an integer between 1 and 100');
  if (!Number.isInteger(chars) || chars < 32 || chars > 4096)
    throw new Error('--ime-chars must be an integer between 32 and 4096');
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 60)
    throw new Error('--ime-timeout-minutes must be an integer between 1 and 60');
  return { cycles, chars, timeoutMs: minutes * 60000 };
}
export function assertComposerImeEdit(before, after, input) {
  if (
    !input ||
    before.includes(input) ||
    after.length !== before.length + input.length ||
    !after.includes(input) ||
    after.replace(input, '') !== before
  )
    throw new Error('Native input did not preserve the complete WebView document exactly once');
}
export function composerImeInput(cycle, chars) {
  let input = '';
  for (let part = 0; input.length < chars; part += 1)
    input += `wz${String(cycle).padStart(3, '0')}p${String(part).padStart(3, '0')}${hash(`${cycle}:${part}`)}`.slice(
      0,
      64
    );
  return input.slice(0, chars);
}
export function injectComposerImeInput(adb, input) {
  const batches = [];
  // API 35 input text timestamps the entire generated KeyEvent[] once. A
  // single batch taking >10s expires in InputDispatcher; fresh commands renew
  // that timestamp without retrying input or changing the real keyboard.
  for (let offset = 0; offset < input.length; offset += 64) {
    const batch = input.slice(offset, offset + 64);
    const started = Date.now();
    adb('shell', 'input', 'text', batch);
    batches.push({ offset, chars: batch.length, elapsedMs: Date.now() - started });
  }
  return batches;
}
export function composerImeEditEvidence(before, after, input) {
  const occurrences = input ? after.split(input).length - 1 : 0;
  const retained = occurrences === 1 ? after.replace(input, '') : after;
  let prefix = 0;
  let suffix = 0;
  while (prefix < Math.min(before.length, retained.length) && before[prefix] === retained[prefix]) prefix += 1;
  while (
    suffix < Math.min(before.length, retained.length) - prefix &&
    before[before.length - suffix - 1] === retained[retained.length - suffix - 1]
  )
    suffix += 1;
  return {
    expectedChars: before.length + input.length,
    actualChars: after.length,
    inputOccurrences: occurrences,
    exactInsertion: occurrences === 1 && retained === before,
    comparison: 'Remove one full input match; repeated characters cannot identify which copy was lost',
    commonPrefix: prefix,
    unmatchedBefore: before.slice(prefix, before.length - suffix),
    unmatchedAfter: retained.slice(prefix, retained.length - suffix)
  };
}
// After reopening, Android may expose the WebView but omit its text descendants.
// Check the host on Android and the actual editable document inside that host.
function hasVisibleComposerFrame(nodes) {
  const frame = nodes.find((node) => node.identifier === 'structured-composer-webview');
  return frame?.rect?.width > 0 && frame.rect.height > 0 && frame.visibleToUser !== false;
}
export function assertComposerInputMode({ editors }, mode) {
  const visible = editors.filter((editor) => editor.visible);
  const classes = visible[0]?.className?.split(/\s+/) ?? [];
  if (
    visible.length !== 1 ||
    visible[0].editable !== true ||
    !['rich', 'source'].includes(mode) ||
    classes.includes('ProseMirror') !== (mode === 'rich') ||
    classes.includes('cm-content') !== (mode === 'source')
  )
    throw new Error(`Expected one editable draft in ${mode} mode`);
  return visible[0];
}

/** @param {{ requestId: string, mode?: 'rich' | 'source', markdown?: string, plainText?: string }} expected */
export function assertComposerDocument(nodes, observation, reply, expected) {
  const { requestId, mode, markdown, plainText } = expected;
  if (!hasVisibleComposerFrame(nodes)) throw new Error('Composer editor is hidden');
  const snapshot = reply?.payload?.snapshot;
  if (
    reply?.type !== 'SNAPSHOT' ||
    reply.payload?.requestId !== requestId ||
    typeof snapshot?.markdown !== 'string' ||
    (mode !== undefined && snapshot.mode !== mode)
  )
    throw new Error('Missing or mismatched composer snapshot');
  const editor = assertComposerInputMode(observation, snapshot.mode);
  // Only short plain drafts have an exact DOM text representation. Source views can be virtualized.
  if (
    (markdown !== undefined && snapshot.markdown !== markdown) ||
    (plainText !== undefined && (editor.text !== plainText || snapshot.markdown !== plainText)) ||
    (plainText === '' && snapshot.isEmpty !== true)
  )
    throw new Error('Reopened editor did not restore the editable draft');
  return snapshot;
}

export function assertNativeMessageDraft(nodes, expected) {
  const fields = nodes.filter((node) => node.type === 'android.widget.EditText' && node.visibleToUser);
  const field = fields[0];
  if (fields.length !== 1 || !field.enabled || !field.focused || !(field.rect?.width > 0 && field.rect.height > 0))
    throw new Error('Expected one visible editable private message');
  // Android can expose the placeholder as the text. A typed copy would enable Send.
  const placeholder = field.value === '输入回复内容' && field.label === '输入回复内容';
  if (expected === '') {
    if (
      ((field.value === '' && field.label === '私信回复内容') || placeholder) &&
      nodes.some((node) => node.label === '发送回复' && node.visibleToUser && node.enabled === false)
    )
      return;
  } else if (field.value === expected) return;
  throw new Error('Unexpected reopened private message draft');
}
export function assertComposerImeDom(value) {
  if (
    value.baseURI !== 'https://composer.local/' ||
    !value.editors?.some((editor) => /\b(?:ProseMirror|cm-content)\b/.test(editor.className))
  )
    throw new Error('DOM diagnostics target is not the initialized composer document');
}
// Serialized into the isolated proof WebView via CDP. Only observes DOM/events;
// never changes focus, selection, input, or the editor's private state.
export function captureComposerImeDom(document, phase) {
  const key = '__wzComposerImeObservation';
  const roots = () => [...document.querySelectorAll('.ProseMirror, .cm-content')];
  const bodyText = (node) => {
    const text = node.textContent;
    const placeholder = node.querySelector('.cm-placeholder[aria-hidden="true"]');
    return node.classList.contains('cm-content') && placeholder?.textContent === text ? '' : text;
  };
  const selection = () => {
    const value = document.getSelection();
    const root = roots().find((node) => node.contains(value?.anchorNode) && node.contains(value?.focusNode));
    const offset = (node, position) => {
      if (!root || !node) return null;
      const range = document.createRange();
      range.selectNodeContents(root);
      range.setEnd(node, position);
      return range.toString().length;
    };
    return {
      root: root?.className ?? null,
      collapsed: value?.isCollapsed ?? null,
      anchor: offset(value?.anchorNode, value?.anchorOffset),
      focus: offset(value?.focusNode, value?.focusOffset),
      text: value?.toString() ?? '',
      activeElement: document.activeElement?.className ?? null
    };
  };
  const previous = document[key];
  if (previous && phase !== 'read')
    for (const type of previous.types) document.removeEventListener(type, previous.listener, true);
  if (phase === 'start') {
    const observation = {
      types: [
        'keydown',
        'keyup',
        'beforeinput',
        'input',
        'compositionstart',
        'compositionupdate',
        'compositionend',
        'pointerdown',
        'pointerup',
        'pointercancel',
        'click',
        'dblclick',
        'contextmenu'
      ],
      count: 0,
      counts: {},
      inputTypes: {},
      dataChars: {},
      chineseInput: null,
      compositionEnd: null,
      trustedCompositionStarts: 0,
      imageEvents: [],
      printableKeyChars: {},
      anomalyCount: 0,
      anomalies: [],
      first: [],
      last: [],
      listener: undefined
    };
    observation.listener = (event) => {
      const target = event.target?.closest?.('.ProseMirror, .cm-content');
      if (!target) return;
      observation.count += 1;
      observation.counts[event.type] = (observation.counts[event.type] ?? 0) + 1;
      if (event.isTrusted && event.type === 'compositionstart') observation.trustedCompositionStarts++;
      if (event.isTrusted && event.type === 'input' && event.isComposing && /\p{Script=Han}/u.test(event.data || ''))
        observation.chineseInput = event.data;
      if (event.type === 'compositionend') observation.compositionEnd = { text: event.data, trusted: event.isTrusted };
      if (['pointerdown', 'pointerup', 'pointercancel', 'click', 'dblclick', 'contextmenu'].includes(event.type)) {
        if (
          event.target.closest('.composer-image')?.querySelector('img')?.alt === 'wz-proof-image' &&
          observation.imageEvents.length < 32
        )
          observation.imageEvents.push({
            type: event.type,
            at: event.timeStamp,
            trusted: event.isTrusted,
            pointer: event.pointerType ?? null
          });
        return;
      }
      if (event.type === 'keydown' || event.type === 'keyup') {
        observation.printableKeyChars[event.type] =
          (observation.printableKeyChars[event.type] ?? 0) + (event.key?.length === 1 ? 1 : 0);
        return;
      }
      const inputType = `${event.type}:${event.inputType ?? ''}`;
      observation.inputTypes[inputType] = (observation.inputTypes[inputType] ?? 0) + 1;
      observation.dataChars[event.type] = (observation.dataChars[event.type] ?? 0) + (event.data?.length ?? 0);
      const entry = {
        at: Date.now(),
        type: event.type,
        trusted: event.isTrusted,
        inputType: event.inputType ?? null,
        composing: event.isComposing ?? null,
        data: event.data?.slice(0, 32) ?? null,
        dataChars: event.data?.length ?? 0,
        documentChars: target.textContent.length,
        targetRanges: [...(event.getTargetRanges?.() ?? [])].map((value) => {
          const range = document.createRange();
          range.setStart(value.startContainer, value.startOffset);
          range.setEnd(value.endContainer, value.endOffset);
          return { text: range.toString(), startOffset: value.startOffset, endOffset: value.endOffset };
        }),
        selection: selection()
      };
      if (
        entry.composing ||
        entry.inputType !== 'insertText' ||
        !entry.selection.collapsed ||
        entry.targetRanges.some((range) => range.text.length > 0)
      ) {
        observation.anomalyCount += 1;
        if (observation.anomalies.length < 16) observation.anomalies.push(entry);
      }
      if (observation.first.length < 16) observation.first.push(entry);
      else {
        observation.last.push(entry);
        if (observation.last.length > 16) observation.last.shift();
      }
    };
    document[key] = observation;
    for (const type of observation.types) document.addEventListener(type, observation.listener, true);
  } else if (phase === 'stop') delete document[key];
  return {
    at: Date.now(),
    url: document.URL,
    baseURI: document.baseURI,
    selection: selection(),
    // Source-mode DOM can be virtualized. The receipt remains the full-document oracle.
    editors: roots().map((node) => ({
      className: node.className,
      editable: node.isContentEditable,
      visible:
        node.getClientRects().length > 0 &&
        !node.closest('[aria-hidden="true"]') &&
        document.defaultView.getComputedStyle(node).visibility === 'visible',
      text: bodyText(node),
      html: node.innerHTML
    })),
    events: previous
      ? {
          count: previous.count,
          counts: previous.counts,
          inputTypes: previous.inputTypes,
          dataChars: previous.dataChars,
          chineseInput: previous.chineseInput,
          compositionEnd: previous.compositionEnd,
          trustedCompositionStarts: previous.trustedCompositionStarts,
          imageEvents: previous.imageEvents,
          printableKeyChars: previous.printableKeyChars,
          anomalyCount: previous.anomalyCount,
          anomalies: previous.anomalies,
          first: previous.first,
          last: previous.last
        }
      : null
  };
}
// Observe the actual runtime reply to its public bridge command. Forward every
// reply to the production native host and restore the bridge before returning.
export function captureComposerSnapshotReply(window, requestId) {
  const bridge = window.ReactNativeWebView;
  if (!bridge?.postMessage) throw new Error('Composer native bridge unavailable');
  const original = bridge.postMessage;
  let reply;
  bridge.postMessage = function (raw) {
    const value = JSON.parse(raw);
    if (['SNAPSHOT', 'ERROR'].includes(value.type) && value.payload.requestId === requestId) reply = value;
    return original.call(this, raw);
  };
  try {
    window.dispatchEvent(
      new window.MessageEvent('message', {
        data: JSON.stringify({ type: 'REQUEST_SNAPSHOT', payload: { requestId } })
      })
    );
    if (!reply) throw new Error('Composer runtime did not answer the snapshot request');
    return reply;
  } finally {
    bridge.postMessage = original;
  }
}
export function captureTopicFormatPanel(document) {
  const panel = document.querySelector('[role="dialog"][aria-label="文字格式"]');
  const button = panel?.querySelector('button[aria-label="粗体"]');
  const visible = (element) => {
    if (!element || element.closest('[hidden], [aria-hidden="true"]')) return false;
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    for (let ancestor = element; ancestor; ancestor = ancestor.parentElement) {
      const style = document.defaultView.getComputedStyle(ancestor);
      if (style.display === 'none' || ['hidden', 'collapse'].includes(style.visibility) || style.opacity === '0')
        return false;
    }
    return true;
  };
  const panelVisible = visible(panel);
  const buttonVisible = visible(button);
  const panelHeight = panel?.closest('.builder-backdrop')?.getBoundingClientRect().height ?? null;
  const documentPane = document.querySelector('.editor-pane.active, .source-pane.active');
  const rect = button?.getBoundingClientRect();
  const center = rect && { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  const target = panelVisible && buttonVisible ? document.elementFromPoint(center.x, center.y) : null;
  const element = (node) =>
    node && { tag: node.localName, id: node.id, class: node.getAttribute('class'), role: node.getAttribute('role') };
  const web = document.defaultView;
  const viewport = web.visualViewport;
  const viewportWidth = viewport?.width ?? web.innerWidth;
  const viewportHeight = viewport?.height ?? web.innerHeight;
  const hit = Boolean(button && target && button.contains(target));
  const enabled = Boolean(button && !button.matches(':disabled') && button.getAttribute('aria-disabled') !== 'true');
  return {
    panelVisible,
    panelHeight,
    documentPaneHeight: documentPane?.getBoundingClientRect().height ?? null,
    buttonVisible,
    label: button?.getAttribute('aria-label') ?? null,
    pressed: button?.getAttribute('aria-pressed') ?? null,
    enabled,
    hit,
    center,
    target: element(target),
    targetParent: element(target?.parentElement),
    active: element(document.activeElement),
    focused: document.hasFocus(),
    viewport: {
      width: viewportWidth,
      height: viewportHeight,
      top: viewport?.offsetTop ?? 0,
      left: viewport?.offsetLeft ?? 0
    },
    centerInViewport: Boolean(
      center && center.x >= 0 && center.y >= 0 && center.x < viewportWidth && center.y < viewportHeight
    ),
    editorScrollTop: documentPane?.scrollTop ?? null,
    rect: rect ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : null,
    ready: panelVisible && buttonVisible && enabled && hit
  };
}

export function captureComposerImageHit(document) {
  const image = document.querySelector('.ProseMirror .composer-image img[alt="wz-proof-image"]');
  if (!image) return null;
  const rect = image.getBoundingClientRect();
  const center = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  const target = document.elementFromPoint(center.x, center.y);
  return {
    center,
    viewportWidth: document.defaultView.innerWidth,
    width: image.naturalWidth,
    height: image.naturalHeight,
    ready: image.complete && image.naturalWidth === 128 && image.naturalHeight === 96 && target === image,
    hit: target?.localName ?? null,
    selected: image.closest('.composer-image').classList.contains('ProseMirror-selectednode')
  };
}

export function assertChineseImeCommit(before, after, expected, events) {
  if (
    !expected ||
    !/\p{Script=Han}/u.test(expected) ||
    !(events?.trustedCompositionStarts > 0) ||
    events?.chineseInput !== expected ||
    events?.compositionEnd?.text !== expected
  )
    throw new Error('No trusted Chinese composition start and matching committed candidate in the focused editor');
  assertComposerImeEdit(before, after, expected);
}

export function captureComposerExpressionTarget(document, targetLabel) {
  const panel = document.querySelector('[data-expression-cache]:not([hidden])');
  const button = [...(panel?.querySelectorAll('.expression-grid:not([hidden]) button') || [])].find((item) =>
    [targetLabel, `${targetLabel}，加载失败，点击重试`].includes(item.getAttribute('aria-label'))
  );
  const image = button?.querySelector('img');
  const label = button?.getAttribute('aria-label') ?? null;
  const status = button?.getAttribute('data-image-status') ?? null;
  const ariaBusy = button?.getAttribute('aria-busy') ?? null;
  const imageComplete = image?.complete === true;
  const naturalWidth = image?.naturalWidth ?? 0;
  return {
    label,
    status,
    ariaBusy,
    imageComplete,
    naturalWidth,
    ready: label === targetLabel && status === 'loaded' && ariaBusy !== 'true' && imageComplete && naturalWidth > 0
  };
}
/** @param {(...args: string[]) => string} adb */
export async function connectComposerImeDom(adb) {
  const pid = adb('shell', 'pidof', pkg);
  if (!/^\d+$/.test(pid)) throw new Error('Expected one composer proof process for DOM diagnostics');
  const port = adb('forward', 'tcp:0', `localabstract:webview_devtools_remote_${pid}`);
  const owner = new AbortController();
  /** @type {Set<(error: unknown) => void>} */
  const pending = new Set();
  owner.signal.addEventListener(
    'abort',
    () => {
      for (const cancel of pending) cancel(owner.signal.reason);
    },
    { once: true }
  );
  let socket;
  /**
   * @type {{ kind: 'forward-only' } |
   *   { kind: 'socket-and-forward' | 'socket-only', releaseSocket: () => void } |
   *   { kind: 'released' }}
   */
  let cleanupState = { kind: 'forward-only' };
  const close = () => {
    owner.abort(new Error('Composer DOM connection closed'));
    /** @type {unknown[]} */
    const failures = [];
    try {
      if (cleanupState.kind === 'socket-and-forward' || cleanupState.kind === 'socket-only') {
        cleanupState.releaseSocket();
        cleanupState = cleanupState.kind === 'socket-and-forward' ? { kind: 'forward-only' } : { kind: 'released' };
      }
    } catch (error) {
      failures.push(error);
    }
    try {
      if (cleanupState.kind === 'socket-and-forward' || cleanupState.kind === 'forward-only') {
        adb('forward', '--remove', `tcp:${port}`);
        cleanupState =
          cleanupState.kind === 'socket-and-forward'
            ? { kind: 'socket-only', releaseSocket: cleanupState.releaseSocket }
            : { kind: 'released' };
      }
    } catch (error) {
      failures.push(error);
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, 'Composer DOM cleanup failed');
  };
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(5000) });
    // loadDataWithBaseURL reports about:blank in DevTools. Verify the real
    // document baseURI and editor DOM before installing the observer below.
    const pages = (await response.json()).filter((page) => page.type === 'page');
    if (pages.length !== 1) throw new Error(`Expected one composer DOM target, found ${pages.length}`);
    socket = new WebSocket(pages[0].webSocketDebuggerUrl);
    const failed = () => owner.abort(new Error('Composer DOM connection failed'));
    const closed = () => owner.abort(new Error('Composer DOM connection closed'));
    socket.addEventListener('error', failed);
    socket.addEventListener('close', closed);
    cleanupState = {
      kind: 'socket-and-forward',
      releaseSocket: () => {
        socket.removeEventListener('error', failed);
        socket.removeEventListener('close', closed);
        socket.close();
      }
    };
    await new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        socket.removeEventListener('open', opened);
        owner.signal.removeEventListener('abort', canceled);
      };
      const opened = () => {
        cleanup();
        resolve();
      };
      const canceled = () => {
        cleanup();
        reject(owner.signal.reason);
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error('Composer DOM connection timed out'));
      }, 5000);
      socket.addEventListener('open', opened, { once: true });
      owner.signal.addEventListener('abort', canceled, { once: true });
      if (owner.signal.aborted) canceled();
    });
    let id = 0;
    const request = (method, params) =>
      new Promise((resolve, reject) => {
        if (owner.signal.aborted) {
          reject(owner.signal.reason);
          return;
        }
        const requestId = ++id;
        /** @type {'inactive' | 'waiting'} */
        let settlement = 'inactive';
        /** @param {{error: unknown} | {value: unknown}} result */
        const finish = (result) => {
          if (settlement !== 'waiting') return;
          settlement = 'inactive';
          pending.delete(cancel);
          clearTimeout(timer);
          socket.removeEventListener('message', listener);
          if ('error' in result) reject(result.error);
          else resolve(result.value);
        };
        const cancel = (error) => finish({ error });
        const listener = (event) => {
          const message = JSON.parse(event.data);
          if (message.id !== requestId) return;
          if (message.error || message.result?.exceptionDetails)
            cancel(new Error(`Composer DOM capture failed: ${JSON.stringify(message)}`));
          else
            finish({
              value: method === 'Runtime.evaluate' ? message.result.result.value : message.result
            });
        };
        const timer = setTimeout(() => cancel(new Error('Composer DOM capture timed out')), 5000);
        pending.add(cancel);
        settlement = 'waiting';
        socket.addEventListener('message', listener);
        try {
          socket.send(
            JSON.stringify({
              id: requestId,
              method,
              params
            })
          );
        } catch (error) {
          cancel(error);
        }
      });
    const connection = {
      close,
      evaluate: (expression) => request('Runtime.evaluate', { expression, returnByValue: true }),
      insertText: (text) => request('Input.insertText', { text })
    };
    const capture = (phase) =>
      connection.evaluate(`(${captureComposerImeDom.toString()})(document, ${JSON.stringify(phase)})`);
    assertComposerImeDom(await capture('read'));
    return {
      ...connection,
      capture,
      snapshot: (requestId) =>
        connection.evaluate(`(${captureComposerSnapshotReply.toString()})(window, ${JSON.stringify(requestId)})`),
      expressions: () => connection.evaluate(`(${captureComposerExpressionGeometry.toString()})(document)`)
    };
  } catch (error) {
    try {
      close();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Composer DOM connection and cleanup failed');
    }
    throw error;
  }
}
function composerFailureMessages(error) {
  return error instanceof AggregateError
    ? error.errors.flatMap(composerFailureMessages)
    : [error?.message || String(error)];
}

export function recordComposerFailure({ result, error, persist, evidence }) {
  result.passed = false;
  result.error = error?.message || String(error);
  result.detail = error?.stderr || error?.stdout;
  if (error instanceof AggregateError) result.causes = composerFailureMessages(error);
  persist();
  const failures = [];
  for (const [name, collect] of Object.entries(evidence)) {
    try {
      collect();
    } catch (failure) {
      failures.push(`${name}: ${failure?.message || String(failure)}`);
    }
  }
  if (failures.length) result.evidenceError = failures.join('\n');
  persist();
}
export function composerReplayArgs({ name, avd, submitLabel, launcher = '打开测试回复', close = '收起回复' }) {
  assertComposerProofAvd(avd);
  return [
    'replay',
    `dev/composer-proof/${name}.ad`,
    '-e',
    `SUBMIT_LABEL=${submitLabel}`,
    '-e',
    `LAUNCHER=${launcher}`,
    '-e',
    `CLOSE_LABEL=${close}`,
    '-e',
    `PROOF_DEVICE=${avd}`
  ];
}
export function isTopicEditorReady(nodes, title) {
  return (
    nodes.some(
      (node) => node.type === 'android.widget.EditText' && node.value === title && node.enabled && node.visibleToUser
    ) &&
    nodes.some((node) => node.label === '发帖常用工具栏') &&
    nodes.some(
      (node) => node.type === 'android.widget.Button' && node.label === '输入正文' && node.visibleToUser && node.enabled
    ) &&
    hasVisibleComposerFrame(nodes) &&
    !/正在初始化编辑器|编辑器初始化中|正在恢复草稿|正在读取原站发帖规则/.test(JSON.stringify(nodes))
  );
}
function settledTopicRoute(status) {
  return status === 'posted' ? 'Topic' : status === 'enqueued' ? 'MainTabs' : 'TopicComposer';
}

export function isTopicCreationReceiptSettled(receipt, source, status) {
  const value = receipt.topic;
  return value?.writes > 0 && value.attempts?.[source] === status && value.route === settledTopicRoute(status);
}
const hash = (data) => createHash('sha256').update(data).digest('hex');
export const topicCreationCases = [
  ...['nodeseek', 'linuxdo', 'yaohuo'].flatMap((source) =>
    ['success', 'rejected', 'unconfirmed'].map((outcome) => ({
      id: `topic-${source}-${outcome}`,
      source,
      entry: 'topic',
      outcome
    }))
  ),
  { id: 'topic-linuxdo-enqueued', source: 'linuxdo', entry: 'topic', outcome: 'enqueued' },
  { id: 'topic-linuxdo-network-error', source: 'linuxdo', entry: 'topic', outcome: 'network-error' },
  { id: 'topic-inactive-receipt', source: 'nodeseek', entry: 'topic', outcome: 'success', stress: 'inactive-receipt' },
  ...['gift', 'poll', 'resources', 'files'].map((stress) => ({
    id: `topic-yaohuo-${stress}`,
    source: 'yaohuo',
    entry: 'topic',
    outcome: 'success',
    stress
  })),
  { id: 'topic-switch-drafts', source: 'nodeseek', entry: 'topic', stress: 'switch' },
  { id: 'topic-restart-drafts', source: 'yaohuo', entry: 'topic', stress: 'restart' },
  { id: 'topic-yaohuo-ubb-roundtrip', source: 'yaohuo', entry: 'topic', stress: 'ubb-roundtrip' },
  { id: 'topic-nodeseek-panel-keyboard', source: 'nodeseek', entry: 'topic', stress: 'panel-keyboard' },
  { id: 'topic-linuxdo-panel-keyboard', source: 'linuxdo', entry: 'topic', stress: 'panel-keyboard', dark: true },
  ...['nodeseek', 'linuxdo'].map((source) => ({
    id: `topic-${source}-image-gestures`,
    source,
    entry: 'topic',
    stress: 'image-gestures'
  })),
  { id: 'topic-linuxdo-pinyin', source: 'linuxdo', entry: 'topic', stress: 'pinyin' }
];
export const composerCases = [
  ...['nodeseek', 'linuxdo'].flatMap((source) =>
    ['rich', 'source'].map((mode) => ({
      id: `submission-lock-${source}-${mode}`,
      source,
      entry: 'reply',
      mode,
      presentation: 'fullscreen',
      keyboard: 'shown',
      stress: 'submission-lock',
      outcome: 'success'
    }))
  ),
  {
    id: 'snapshot-nodeseek-source-over-limit',
    source: 'nodeseek',
    entry: 'reply',
    mode: 'source',
    presentation: 'fullscreen',
    keyboard: 'shown',
    stress: 'snapshot-limit'
  },
  ...[1, 1.3].map((fontScale) => ({
    id: fontScale === 1 ? 'long-draft' : 'long-draft-large-font',
    source: 'nodeseek',
    entry: 'reply',
    mode: 'source',
    presentation: 'fullscreen',
    keyboard: 'shown',
    stress: 'long-draft',
    fontScale
  })),
  ...['nodeseek', 'linuxdo'].map((source) => ({
    id: `expressions-${source}-large-font`,
    source,
    entry: 'reply',
    mode: 'rich',
    presentation: 'sheet',
    stress: 'expressions',
    keyboard: 'hidden',
    dark: true,
    fontScale: 1.3
  })),
  ...['nodeseek', 'linuxdo'].flatMap((source) =>
    ['message', 'topic'].map((entry) => ({
      id: `expressions-${source}-${entry}`,
      source,
      entry,
      mode: 'rich',
      presentation: 'sheet',
      stress: 'expressions',
      keyboard: 'hidden'
    }))
  ),
  ...['nodeseek', 'linuxdo'].flatMap((source) =>
    ['rich', 'source'].flatMap((mode) =>
      ['sheet', 'fullscreen'].map((presentation) => ({
        id: `expressions-${source}-${mode}-${presentation}`,
        source,
        mode,
        presentation,
        entry: 'reply',
        stress: 'expressions',
        keyboard: 'hidden',
        dark: mode === 'source'
      }))
    )
  ),
  ...['nodeseek', 'linuxdo', 'yaohuo'].map((source) => ({
    id: `topic-edit-${source}-success`,
    source,
    entry: 'topic-edit',
    outcome: 'success'
  })),
  { id: 'topic-edit-nodeseek-unknown', source: 'nodeseek', entry: 'topic-edit', outcome: 'unconfirmed' },
  {
    id: 'topic-edit-nodeseek-newer-draft',
    source: 'nodeseek',
    entry: 'topic-edit',
    outcome: 'success',
    stress: 'newer-draft'
  },
  { id: 'topic-edit-yaohuo-restart', source: 'yaohuo', entry: 'topic-edit', stress: 'restart' },
  ...topicCreationCases,
  ...['nodeseek', 'linuxdo'].flatMap((source) =>
    ['rich', 'source'].flatMap((mode) =>
      ['sheet', 'fullscreen'].flatMap((presentation) =>
        ['shown', 'hidden'].map((keyboard) => ({
          id: `${source}-${mode}-${presentation}-${keyboard}`,
          source,
          mode,
          presentation,
          keyboard,
          entry: 'reply'
        }))
      )
    )
  ),
  ...['nodeseek', 'linuxdo', 'yaohuo'].flatMap((source) =>
    (source === 'yaohuo' ? ['reply', 'message'] : ['floor', 'edit', 'message']).flatMap((entry) =>
      ['success', 'network-error'].map((outcome) => ({
        id: `${source}-${entry}-${outcome}`,
        source,
        entry,
        outcome,
        mode: 'rich',
        presentation: 'sheet',
        keyboard: 'shown'
      }))
    )
  ),
  ...['reopen', 'cycles', 'image', 'delay', 'ime-fast', 'ime-slow'].map((stress) => ({
    id: `stress-${stress}`,
    source: 'nodeseek',
    entry: 'reply',
    outcome: 'success',
    stress,
    mode: 'rich',
    presentation: 'fullscreen',
    keyboard: stress === 'image' ? 'hidden' : 'shown'
  })),
  ...[false, true].map((dark) => ({
    id: `fullscreen-${dark ? 'dark' : 'light'}`,
    source: 'nodeseek',
    entry: 'reply',
    outcome: 'success',
    dark,
    mode: 'rich',
    presentation: 'fullscreen',
    keyboard: 'hidden'
  }))
];

export async function withComposerDomEvidence(dom, writeEvidence, run) {
  let failure;
  try {
    return await run(dom);
  } catch (error) {
    failure = { error };
    throw error;
  } finally {
    runProofCleanup(failure, 'Composer observation and cleanup failed', [() => dom.close(), writeEvidence]);
  }
}

function readImeSubtype(adb) {
  return adb('shell', 'settings', 'get', 'secure', 'selected_input_method_subtype');
}

function knownImeSubtype(subtype) {
  return /^-?\d+$/.test(subtype) && String(subtype) !== '-1';
}

export async function withPinyinLanguage({ adb, ime, original, subtype, languageSwitch, taps, checkKeyboard }, run) {
  const target = String(subtype);
  const current = () => {
    if (adb('shell', 'settings', 'get', 'secure', 'default_input_method') !== ime)
      throw new Error('BLOCKED_BY_ENV: the keyboard changed during Pinyin verification');
    return readImeSubtype(adb);
  };
  const verifyKeyboard = (from, points) => {
    checkKeyboard(points);
    if (current() !== from) throw new Error('BLOCKED_BY_ENV: the active keyboard language changed');
  };
  if (!knownImeSubtype(original) || !knownImeSubtype(target))
    throw new Error('BLOCKED_BY_ENV: cannot establish the original or requested keyboard language');
  verifyKeyboard(original, original === target ? taps : [languageSwitch]);
  if (target === original) return run();
  const switchLanguage = async (desired) => {
    adb('shell', 'input', 'tap', ...languageSwitch.map(String));
    const deadline = Date.now() + 2000;
    while (current() !== desired) {
      if (Date.now() >= deadline) throw new Error('The requested keyboard language was not selected');
      await delay(100);
    }
  };
  let failure;
  try {
    await switchLanguage(target);
    verifyKeyboard(target, taps);
    return await run();
  } catch (error) {
    failure = { error };
    throw error;
  } finally {
    try {
      const active = current();
      if (active !== original) {
        if (active !== target) throw new Error('Keyboard language changed outside this proof');
        verifyKeyboard(target, [languageSwitch]);
        await switchLanguage(original);
      }
    } catch (error) {
      throw new AggregateError(
        failure ? [failure.error, error] : [error],
        'BLOCKED_BY_ENV: could not verify restoration of the original keyboard language'
      );
    }
  }
}

export function composerPinyinInput(values, scenarios) {
  if (!scenarios.some((c) => c.stress === 'pinyin')) return undefined;
  if (!values['pinyin-taps'])
    throw new Error('Supply --pinyin-taps with the current keyboard coordinates and expected candidate');
  const { expected, taps, subtype, languageSwitch } = JSON.parse(readFileSync(values['pinyin-taps'], 'utf8'));
  const point = (p) => Array.isArray(p) && p.length === 2 && p.every((v) => Number.isInteger(v) && v >= 0);
  if (
    typeof expected !== 'string' ||
    !/\p{Script=Han}/u.test(expected) ||
    !Array.isArray(taps) ||
    taps.length < 2 ||
    !taps.every(point) ||
    !knownImeSubtype(subtype) ||
    !point(languageSwitch)
  )
    throw new Error('Invalid Pinyin candidate or screen coordinates');
  return { expected, taps, subtype, languageSwitch };
}

export function selectComposerCases(values = {}) {
  const chosen =
    values.cases !== undefined
      ? values.cases.split(',').map((id) => {
          const scenario = composerCases.find((value) => value.id === id);
          if (!scenario) throw new Error(`Unknown composer case: ${id}`);
          return scenario;
        })
      : composerCases.filter((scenario) => scenario.stress !== 'pinyin' || values['pinyin-taps']);

  if (new Set(chosen).size !== chosen.length) throw new Error('Duplicate composer case');
  if (chosen.some((c) => c.stress === 'pinyin') && !values['pinyin-taps'])
    throw new Error('Supply --pinyin-taps for pinyin');
  return chosen;
}

export function assertTopicCreationReceipt(receipt, expected) {
  assertComposerReceipt(receipt, expected);
  const value = receipt.topic;
  if (!value?.ready || value.error || value.blockedRequests !== 0)
    throw new Error('Topic proof is not ready or made an unmatched request');
  const sources = ['nodeseek', 'linuxdo', 'yaohuo'];
  if (expected.noWrites) {
    if (
      value.writes !== 0 ||
      Object.keys(value.attempts).length !== 0 ||
      sources.some((source) =>
        source === expected.editedSource ? !value.drafts[source]?.exists : !value.drafts[source]?.retained
      )
    )
      throw new Error('Local topic interaction lost a draft or dispatched a request');
    return;
  }
  if (value.writes !== 1 || value.attempts[expected.source] !== expected.status)
    throw new Error('Topic submission count or durable attempt status mismatch');
  const accepted = ['posted', 'enqueued'].includes(expected.status);
  if (accepted ? value.drafts[expected.source]?.exists !== false : !value.drafts[expected.source]?.retained)
    throw new Error('Topic outcome did not preserve/clear the correct draft');
  if (sources.filter((source) => source !== expected.source).some((source) => !value.drafts[source]?.retained))
    throw new Error('Topic outcome changed another site draft');
  if (value.route !== settledTopicRoute(expected.status)) throw new Error('Topic outcome route mismatch');
  if (expected.source === 'yaohuo') {
    const fields = value.lastWrite?.fields || {};
    const kind = expected.kind || 'normal';
    const paths = { normal: 'add', gift: 'sendmoney', poll: 'addvote', resources: 'addurl', files: 'addfile' };
    if (
      value.lastWrite?.path !== `/bbs/book_view_${paths[kind]}.aspx` ||
      fields.book_title !== 1 ||
      fields.book_content !== 1
    )
      throw new Error('Yaohuo form target or common fields mismatch');
    const required =
      kind === 'gift'
        ? { freemoney: 1, freerule2: 1 }
        : kind === 'poll'
          ? { vote: 3, num: 1 }
          : kind === 'resources'
            ? { file_title: 1, file_url: 1, file_size: 1, file_ext: 1, file_info: 1 }
            : kind === 'files'
              ? { book_file: 1, book_file_info: 1, num: 1 }
              : { sendmoney: 1 };
    if (Object.entries(required).some(([name, count]) => fields[name] !== count))
      throw new Error('Yaohuo active form fields mismatch');
    const forbidden =
      kind === 'normal'
        ? ['freemoney', 'vote', 'book_file', 'file_url']
        : kind === 'gift'
          ? ['sendmoney', 'vote', 'book_file', 'file_url']
          : kind === 'poll'
            ? ['sendmoney', 'book_file', 'file_url']
            : kind === 'resources'
              ? ['sendmoney', 'freemoney', 'vote', 'book_file']
              : ['sendmoney', 'freemoney', 'vote', 'file_url'];
    if (forbidden.some((name) => fields[name])) throw new Error('Yaohuo submitted inactive fields');
  }
}

export function assertTopicEditReceipt(receipt, expected) {
  assertComposerReceipt(receipt, expected);
  const value = receipt.topic;
  const edit = value?.edit;
  if (
    !value?.ready ||
    value.error ||
    value.blockedRequests ||
    !edit ||
    edit.blockedRequests ||
    (expected.newerDraft ? !edit.newerDraft : !edit.bodyExact) ||
    !edit.otherDraftRetained ||
    Object.values(value.drafts).some((draft) => !draft.retained) ||
    Object.keys(value.attempts).length
  )
    throw new Error('Editing changed raw text, another draft or used an unmatched request');
  if (!expected.title || (edit.status === 'saved' ? edit.savedTitle : edit.title) !== expected.title)
    throw new Error('Edited topic title mismatch');
  if (expected.newerDraft) {
    if (
      edit.status !== 'saved' ||
      edit.writes !== 1 ||
      !edit.exists ||
      edit.title !== expected.title ||
      value.route !== 'TopicComposer' ||
      !edit.newerDraftRebased
    )
      throw new Error('The older edit receipt lost or dismissed a newer persisted revision');
  } else if (expected.noWrites) {
    if (edit.writes !== 0 || edit.status) throw new Error('Editing draft was not retained without writes');
  } else if (
    edit.writes !== (expected.writes ?? 1) ||
    edit.status !== expected.status ||
    (expected.status === 'saved'
      ? edit.exists || value.route === 'TopicComposer'
      : !edit.exists || value.route !== 'TopicComposer')
  )
    throw new Error('Edit receipt or target-only cleanup mismatch');
}

export function assertComposerReceipt(receipt, expected) {
  if (
    !receipt ||
    receipt.token !== expected.token ||
    receipt.buildId !== expected.buildId ||
    receipt.isHermes !== true ||
    receipt.isDev !== false
  )
    throw new Error('Stale or mismatched composer receipt');
  if (
    expected.closed &&
    (receipt.visible !== false ||
      receipt.content !== '' ||
      receipt.busy !== false ||
      receipt.keyboardShown !== false ||
      receipt.confirmations !== 1 ||
      receipt.requests !== (expected.requests ?? 1))
  )
    throw new Error('Submission did not settle exactly once into an empty closed composer');
}
export function assertComposerSubmissionLocked(receipt, reply, dom, expected) {
  assertComposerReceipt(receipt, expected);
  const editors = dom.editors.filter((editor) => editor.visible);
  if (
    receipt.requests !== 1 ||
    receipt.confirmations !== 0 ||
    receipt.busy !== true ||
    receipt.visible !== true ||
    !expected.submitted ||
    receipt.content !== expected.submitted ||
    receipt.submittedContents?.[0] !== expected.submitted ||
    editors.length !== 1 ||
    editors[0].editable !== false ||
    reply?.type !== 'SNAPSHOT' ||
    reply.payload.requestId !== expected.requestId ||
    reply.payload.documentEpoch !== expected.documentEpoch ||
    reply.payload.snapshot.mode !== expected.mode ||
    reply.payload.snapshot.revision !== expected.beforeRevision ||
    reply.payload.snapshot.markdown !== expected.submitted
  )
    throw new Error('Pending submission must hold one unchanged, non-editable document');
}
export function assertComposerSnapshotLimit(reply, expected) {
  if (
    reply?.type !== 'ERROR' ||
    reply.payload.requestId !== expected.requestId ||
    reply.payload.documentEpoch !== expected.documentEpoch ||
    !Number.isSafeInteger(expected.beforeRevision) ||
    !Number.isSafeInteger(reply.payload.revision) ||
    reply.payload.revision <= expected.beforeRevision ||
    reply.payload.code !== 'too-long'
  )
    throw new Error('Oversized runtime document did not produce a current request error');
}

export function assertComposerClosed(nodes, before, after) {
  if (
    nodes.some(
      (node) => node.identifier === 'composer-bottom-sheet' && node.visibleToUser !== false && node.rect?.height > 0
    )
  )
    throw new Error('Successful submission left a visible Bottom Sheet');
  if (before.width !== after.width || before.height !== after.height) throw new Error('Screen geometry changed');
  // Empty right edge of the fixture detects a remaining dim backdrop independently of accessibility.
  for (const fraction of [0.5, 0.75]) {
    const offset = (Math.floor(before.height * fraction) * before.width + before.width - 2) * 4;
    if (!before.data.subarray(offset, offset + 3).equals(after.data.subarray(offset, offset + 3)))
      throw new Error('Closed composer left visible sheet/backdrop pixels');
  }
}

export function composerSafeTop(windowInsets, requireCutout = false) {
  const bar = windowInsets.match(/type=statusBars[^\r\n]*frame=\[0,0\]\[\d+,(\d+)\]/);
  if (!bar) throw new Error('Status bar geometry unavailable');
  const cutout = Math.max(
    0,
    ...Array.from(windowInsets.matchAll(/mDisplayCutout=DisplayCutout\{insets=Rect\(\d+, (\d+) - /g), (match) =>
      Number(match[1])
    )
  );
  if (requireCutout && cutout === 0) throw new Error('Requested cutout has no effective safe inset');
  return Math.max(Number(bar[1]), cutout);
}

function topicKeyboardWindow(windowInsets) {
  const display = windowInsets.match(/mDisplayFrame=Rect\(0, 0 - (\d+), (\d+)\)/);
  const ime = windowInsets.match(/type=ime[^\r\n]*?\bframe=\[0,(\d+)\]\[(\d+),(\d+)\][^\r\n]*?\bvisible=(true|false)/);
  if (!display || !ime) throw new Error('Topic native window geometry unavailable');
  if (!/mCurrentFocus=Window\{[^\r\n]*com\.wz\.reader\.probe\/com\.wz\.reader\.MainActivity\}/.test(windowInsets))
    throw new Error('Topic activity has not regained window focus');
  const width = Number(display[1]);
  const height = Number(display[2]);
  const imeVisible = ime[4] === 'true';
  return { width, height, imeVisible, imeTop: Number(ime[1]), imeRight: Number(ime[2]), imeBottom: Number(ime[3]) };
}

export function assertPinyinKeyboard(windowInsets, keyboardSize, points) {
  const { width, height, imeVisible, imeTop, imeRight, imeBottom } = topicKeyboardWindow(windowInsets);
  if (
    !imeVisible ||
    width !== keyboardSize.width ||
    height !== keyboardSize.height ||
    imeRight !== width ||
    imeBottom > height ||
    points.some(([x, y]) => x >= imeRight || y < imeTop || y >= imeBottom)
  )
    throw new Error('BLOCKED_BY_ENV: cannot confirm the active Pinyin keyboard geometry');
}

export function assertTopicCreationKeyboardGeometry(nodes, windowInsets, keyboardShown) {
  const { width, height, imeVisible, imeTop } = topicKeyboardWindow(windowInsets);
  const navigation = windowInsets.match(/type=navigationBars[^\r\n]*?\bframe=\[0,(\d+)\]\[(\d+),(\d+)\]/);
  if (!navigation) throw new Error('Topic native window geometry unavailable');
  if (imeVisible !== keyboardShown) throw new Error('Topic native IME visibility did not settle');
  const navigationTop = Number(navigation[1]);
  const footerBottom = imeVisible ? imeTop : navigationTop;
  const safeAreaBottom = footerBottom + height - navigationTop;
  const safeArea = nodes.find((node) => node.identifier === 'create-topic-safe-area')?.rect;
  const footer = nodes.find((node) => node.label === '发帖常用工具栏')?.rect;
  const near = (actual, expected) => Number.isFinite(actual) && Math.abs(actual - expected) <= 3;
  if (
    !safeArea ||
    !near(safeArea.x, 0) ||
    !near(safeArea.y, 0) ||
    !near(safeArea.width, width) ||
    !near(safeArea.y + safeArea.height, safeAreaBottom)
  )
    throw new Error(`Topic safe area retained incorrect keyboard space: ${JSON.stringify(safeArea)}`);
  if (!footer || !(footer.height > 0) || !near(footer.y + footer.height, footerBottom))
    throw new Error(`Topic footer is detached from the visible bottom: ${JSON.stringify(footer)}`);
  const editor = nodes.find((node) => node.identifier === 'structured-composer-editor-frame')?.rect;
  const imageButton = nodes.find((node) => node.label === '图片')?.rect;
  if (!editor || !imageButton || imageButton.y - editor.y < imageButton.height)
    throw new Error('Topic body has less than one toolbar target of visible editing space');
  return { width, height, imeVisible, navigationTop, footerBottom, safeArea, footer, editor, imageButton };
}

export function assertComposerFullscreen(nodes, screenshot, safeTop) {
  const sheet = nodes.find((node) => node.identifier === 'composer-bottom-sheet');
  if (!sheet || sheet.rect.y !== 0) throw new Error(`Fullscreen background starts at ${sheet?.rect?.y}, expected 0`);
  const close = nodes.find((node) => ['收起回复', '取消楼层回复', '取消编辑', '取消'].includes(node.label));
  if (!close || close.rect.y < safeTop) throw new Error('Fullscreen toolbar overlaps the safe top inset');
  const pixel = (y) =>
    screenshot.data.subarray(
      (y * screenshot.width + screenshot.width - 2) * 4,
      (y * screenshot.width + screenshot.width - 2) * 4 + 3
    );
  if (!pixel(Math.floor(safeTop / 2)).equals(pixel(safeTop + 3)))
    throw new Error('Fullscreen status-bar background has a seam');
}

export async function runComposerDeviceProof() {
  const { values } = parseArgs({
    options: {
      serial: { type: 'string' },
      output: { type: 'string' },
      build: { type: 'boolean' },
      'first-install': { type: 'boolean' },
      apk: { type: 'string' },
      'require-cutout': { type: 'boolean' },
      cases: { type: 'string' },
      'ime-cycles': { type: 'string' },
      'ime-chars': { type: 'string' },
      'pinyin-taps': { type: 'string' },
      'ime-timeout-minutes': { type: 'string' }
    }
  });
  if (!values.serial || !values.output || Boolean(values.build) === Boolean(values.apk))
    throw new Error('Use --serial --output and exactly one of --build / --apk');
  const startedAt = Date.now();
  const chosen = selectComposerCases(values);
  const pinyin = composerPinyinInput(values, chosen);
  const imeLimits = composerImeStressLimits(values);
  let apk = values.apk && path.resolve(values.apk);
  const entry = 'dev/composer-proof/index.tsx';
  let artifact = apk && checkAndroidArtifact(root, apk, { entry });
  const output = resolveNewScratchOutput(
    path.join(root, '.codex-tmp'),
    values.output,
    'Use a new .codex-tmp output directory'
  );
  const env = unsignedReleaseChildEnv(process.env, {});
  const toolVersion = assertAgentDeviceVersion(root, env);
  mkdirSync(output, { recursive: true });
  const adb = (...args) =>
    execFileSync('adb', ['-s', values.serial, ...args], {
      encoding: 'utf8',
      windowsHide: true,
      env,
      timeout: args[0] === 'install' ? 180000 : 30000
    }).trim();
  const avd = readProofAvd(adb);
  assertComposerProofAvd(avd);
  const before = values['first-install'] ? null : readInstalledDeviceApk(adb, pkg);
  const ime = adb('shell', 'settings', 'get', 'secure', 'default_input_method');
  if (ime.includes('imehelper')) throw new Error('Select a real keyboard on the isolated device before running');
  const originalSubtype = pinyin ? readImeSubtype(adb) : undefined;
  if (pinyin && !knownImeSubtype(originalSubtype))
    throw new Error('BLOCKED_BY_ENV: cannot establish the original keyboard language');
  const restoreIme = () => {
    if (pinyin) {
      const active = adb('shell', 'settings', 'get', 'secure', 'default_input_method');
      if (active === ime) return;
      if (active !== 'com.callstack.agentdevice.imehelper/.TestInputMethodService')
        throw new Error('BLOCKED_BY_ENV: keyboard changed outside the proof');
    }
    adb('shell', 'ime', 'set', ime);
  };
  const windowAnimationScale = adb('shell', 'settings', 'get', 'global', 'window_animation_scale');
  const setWindowAnimationScale = (value) =>
    value === 'null'
      ? adb('shell', 'settings', 'delete', 'global', 'window_animation_scale')
      : adb('shell', 'settings', 'put', 'global', 'window_animation_scale', value);
  for (const patch of listDependencyPatches(root))
    execFileSync('git', ['apply', '--reverse', '--check', '--whitespace=nowarn', '--', patch], {
      cwd: root,
      env,
      windowsHide: true
    });
  if (values.build) {
    const config = buildDeviceProof(root, {
      name: 'composer-proof',
      entryFile: entry,
      scheme: 'wzcomposerproof'
    });
    apk = config.apk;
    artifact = { ...config.artifact, scope: 'current' };
  }
  const {
    certificate,
    uid,
    firstInstallTime: installedAt
  } = installCheckedDeviceApk(root, artifact, {
    adb,
    pkg,
    apk,
    expected: before,
    allowNew: before === null,
    previousApk: path.join(output, 'previous.apk')
  });
  const report = {
    artifact,
    runnerHash: hash(readFileSync(fileURLToPath(import.meta.url))),
    expressionOracleHash: hash(readFileSync(path.join(root, 'scripts/composer-expression-geometry.mjs'))),
    replays: {},
    apk,
    avd,
    serial: values.serial,
    installedAt,
    ime,
    originalSubtype,
    windowAnimationScale,
    certificate,
    webView: adb('shell', 'dumpsys', 'webviewupdate'),
    size: adb('shell', 'wm', 'size'),
    fontScale: adb('shell', 'settings', 'get', 'system', 'font_scale'),
    overlays: adb('shell', 'cmd', 'overlay', 'list'),
    toolVersion,
    results: []
  };
  writeFileSync(path.join(output, 'environment.json'), JSON.stringify(report, null, 2));
  const session = `composer-${randomUUID()}`;
  const agent = (args, capture = true) =>
    runAgentDevice(
      [
        ...args,
        ...(args.includes('--json') ? [] : ['--json']),
        '--platform',
        'android',
        '--serial',
        values.serial,
        '--device',
        avd.replaceAll('_', ' '),
        '--session',
        session,
        '--state-dir',
        path.join(output, 'agent')
      ],
      { capture, echoCapture: false, env, cwd: root }
    );
  const replay = (name, submitLabel, launcher = '打开测试回复', close = '收起回复') => {
    const args = composerReplayArgs({ name, avd, submitLabel, launcher, close });
    recordReplayInput(root, report.replays, path.resolve(root, args[1]));
    return agent(args);
  };
  const launch = (url) => {
    adb('shell', 'am', 'force-stop', pkg);
    adb('shell', 'am', 'start', '-n', proofActivity, '-a', 'android.intent.action.VIEW', '-d', url);
  };
  const capture = (directory, name) => {
    const image = execFileSync('adb', ['-s', values.serial, 'exec-out', 'screencap', '-p'], {
      env,
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024
    });
    writeFileSync(path.join(directory, `${name}.png`), image);
    return PNG.sync.read(image);
  };
  const readReceipt = () =>
    readDeviceProofReceipt(() => adb('shell', 'run-as', pkg, 'cat', 'cache/composer-proof.json'));
  async function receipt(token, condition = () => true, timeout = 20000) {
    const deadline = Date.now() + timeout;
    let lastReceipt;
    while (Date.now() < deadline) {
      const value = readReceipt();
      if (value?.token === token) lastReceipt = value;
      if (value?.token === token && condition(value)) {
        assertComposerReceipt(value, { token, buildId: artifact.buildId });
        return value;
      }
      await delay(100);
    }
    throw Object.assign(new Error('Composer receipt timed out'), { lastReceipt });
  }
  const snapshot = (directory, name) => {
    const result = JSON.parse(agent(['snapshot', '--json']));
    writeFileSync(path.join(directory, `${name}.json`), JSON.stringify(result));
    if (!result.success || !Array.isArray(result.data?.nodes)) throw new Error('Native snapshot unavailable');
    return result.data.nodes;
  };
  const readComposerDocument = async (nodes, requestId, expected = {}) => {
    const dom = await connectComposerImeDom(adb);
    try {
      return assertComposerDocument(nodes, await dom.capture('read'), await dom.snapshot(requestId), {
        requestId,
        ...expected
      });
    } finally {
      dom.close();
    }
  };
  const verifyLongDraft = async (token, submitLabel, launcher, closeLabel) => {
    const length = 131_072;
    const dom = await connectComposerImeDom(adb);
    const read = async (stage, mode) => {
      const reply = await dom.snapshot(`${token}-${stage}`);
      if (reply.type !== 'SNAPSHOT' || reply.payload.snapshot.mode !== mode)
        throw new Error(`Expected a ${mode} document at ${stage}`);
      return reply.payload.snapshot.markdown;
    };
    let expected;
    try {
      const first = await read('initial', 'source');
      const paragraph = 'abcdefghijklmnop'.repeat(12);
      const text =
        Array.from({ length: Math.ceil(length / paragraph.length) }, (_, i) => `paragraph${i}x${paragraph}`)
          .join('\n\n')
          .slice(0, length - first.length - 2) + 'x';
      await dom.evaluate("document.querySelector('.cm-content').focus()");
      await dom.insertText(text);
      const inserted = await read('inserted', 'source');
      assertComposerImeEdit(first, inserted, text);
      adb('shell', 'input', 'text', 'Z');
      const source = await read('edited', 'source');
      assertComposerImeEdit(inserted, source, 'Z');
      if (source.length !== length) throw new Error('Incorrect long draft length');
      agent(['press', 'label="富文本"']);
      const deadline = Date.now() + 15000;
      while (!(await dom.evaluate("document.querySelector('.editor-pane.active .ProseMirror')?.isContentEditable"))) {
        if (Date.now() > deadline) throw new Error('Rich editor did not become editable');
        await delay(50);
      }
      if ((await read('converted', 'rich')) !== source) throw new Error('Rich mode changed the long draft');
      adb('shell', 'input', 'text', 'J');
      expected = await read('last-input', 'rich');
      assertComposerImeEdit(source, expected, 'J');
    } finally {
      dom.close();
    }
    replay('manual-close', submitLabel, launcher, closeLabel);
    const closed = await receipt(token, (value) => !value.visible && !value.keyboardShown);
    if (closed.content !== expected || closed.requests !== 0 || closed.confirmations !== 0)
      throw new Error('Closing the long draft changed its content or sent it');
    replay('open-editor', submitLabel, launcher);
    await receipt(token, (value) => value.visible && value.keyboardShown);
    const reopened = await connectComposerImeDom(adb);
    try {
      const proof = await reopened.snapshot(`${token}-restored`);
      if (proof.type !== 'SNAPSHOT' || proof.payload.snapshot.markdown !== expected)
        throw new Error('Reopening the long draft lost the final edit');
    } finally {
      reopened.close();
    }
    return { sourceChars: length, restoredChars: expected.length };
  };
  const waitForTopicEditor = async (
    directory,
    name,
    source,
    { title = `Local ${source} topic proof`, body = '' } = {}
  ) => {
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      const nodes = snapshot(directory, name);
      if (isTopicEditorReady(nodes, title) && (!body || nodes.some((node) => node.label?.includes(body)))) return nodes;
      await delay(300);
    }
    throw new Error(`Topic title or editor did not become ready for ${source} (${name})`);
  };
  const waitForClosed = async (directory, name, before) => {
    const deadline = Date.now() + 8000;
    let closeError;
    do {
      try {
        assertComposerClosed(snapshot(directory, name), before, capture(directory, name));
        return;
      } catch (error) {
        closeError = error;
      }
      await delay(150);
    } while (Date.now() < deadline);
    throw closeError;
  };
  const verifyExpressions = async (scenario, token, directory, restoredLabel) => {
    // A topic open may select agent-device's headless IME. Geometry uses the real keyboard.
    adb('shell', 'ime', 'set', ime);
    const waitForKeyboard = async (shown) => {
      const deadline = Date.now() + 30000;
      do {
        const windowInsets = adb('shell', 'dumpsys', 'window');
        writeFileSync(path.join(directory, 'expressions-window.txt'), windowInsets);
        const ime = windowInsets.match(/type=ime[^\r\n]*?\bvisible=(true|false)/);
        if (ime && (ime[1] === 'true') === shown) return;
        await delay(100);
      } while (Date.now() < deadline);
      throw new Error('Expression native keyboard visibility did not settle');
    };
    const verifyInsets = (name, keyboardShown) => {
      const windowInsets = adb('shell', 'dumpsys', 'window');
      writeFileSync(path.join(directory, `${name}-window.txt`), windowInsets);
      const native = snapshot(directory, name);
      const insets = assertComposerExpressionInsets(native, windowInsets, keyboardShown);
      writeFileSync(path.join(directory, `${name}-insets.json`), JSON.stringify(insets));
      return native;
    };
    replay('expressions-open', restoredLabel);
    await waitForKeyboard(false);
    agent(['wait', 'label="关闭"']);
    const dom = await connectComposerImeDom(adb);
    try {
      const waitForVisibleImage = async (category, previous) => {
        const imageDeadline = Date.now() + 30000;
        do {
          const geometry = await dom.expressions();
          if ((!category || geometry.category === category) && geometry.visibleLoadedImages > 0)
            return assertComposerExpressionGeometry(geometry, previous);
          await delay(100);
        } while (Date.now() < imageDeadline);
        throw new Error('Expression images did not load in the selected category');
      };
      const opened = await waitForVisibleImage();
      writeFileSync(path.join(directory, 'expressions-opened-geometry.json'), JSON.stringify(opened));
      const nativeNodes = verifyInsets('expressions-opened', false);
      capture(directory, 'expressions-opened');
      if (scenario.source === 'nodeseek') {
        agent(['scroll', 'down', '700']);
        const scrolled = assertComposerExpressionGeometry(await dom.expressions(), opened);
        if (scrolled.scrollTop <= 0) throw new Error('Sticker scroll did not move the image grid');
        writeFileSync(path.join(directory, 'expressions-scrolled.json'), JSON.stringify(scrolled));
        capture(directory, 'expressions-scrolled');
        agent(['press', 'label="洋葱头"']);
        const switched = await waitForVisibleImage('洋葱头', opened);
        if (switched.scrollTop !== 0) throw new Error('Changed category did not start at the top');
        agent(['press', 'label="AC娘"']);
      } else {
        // Android can omit the search input's name. Its actual AX rectangle
        // distinguishes it from the draft input above the picker.
        const close = nativeNodes.find((node) => node.label === '关闭')?.rect;
        if (!close) throw new Error('Expression close control is not accessible');
        const search = nativeNodes.find(
          (node) => node.type === 'android.widget.EditText' && Math.abs(node.rect.y - close.y) < close.height / 2
        );
        if (!search?.ref) throw new Error('Expression search input is not accessible');
        agent(['press', `@${search.ref}`]);
        await waitForKeyboard(true);
        const searched = assertComposerExpressionGeometry(await dom.expressions());
        verifyInsets('expressions-search', true);
        writeFileSync(path.join(directory, 'expressions-search.json'), JSON.stringify(searched));
        capture(directory, 'expressions-search');
        adb('shell', 'input', 'keyevent', 'KEYCODE_ESCAPE');
        await waitForKeyboard(false);
      }
      replay('expressions-close', restoredLabel);
      const restored = snapshot(directory, 'expressions-restored');
      if (!restored.some((node) => node.label === restoredLabel) || !restored.some((node) => node.label === '表情'))
        throw new Error('Expression close did not restore composer controls');
      capture(directory, 'expressions-restored');
      if (scenario.entry !== 'topic') {
        const readBody = () =>
          dom.evaluate(
            `document.querySelector('.editor-pane.active .ProseMirror, .source-pane.active .cm-content')?.textContent.trim()`
          );
        const content = await readBody();
        replay('expressions-open', restoredLabel);
        agent(['press', `label="${scenario.mode === 'source' ? '富文本' : '源码'}"`]);
        await receipt(token, (value) => value.keyboardShown === true);
        if ((await readBody()) !== content) throw new Error('Mode return changed the actual editor document');
        const switched = snapshot(directory, 'expressions-mode-return');
        if (switched.some((node) => node.label === '关闭'))
          throw new Error('Mode focus left expressions behind the keyboard');
        capture(directory, 'expressions-mode-return');
        agent(['press', `label="${scenario.mode === 'source' ? '源码' : '富文本'}"`]);
        await receipt(token, (value) => value.keyboardShown === true);
      }
      if (scenario.source === 'nodeseek' && scenario.entry !== 'topic') {
        const evidence = { target: 'ac01', initialCount: null, targetStates: [], selections: [] };
        try {
          replay('expressions-open', restoredLabel);
          const countStickers = () =>
            dom.evaluate(
              `document.querySelector('.source-pane.active .cm-content')
              ? (document.querySelector('.source-pane.active .cm-content').textContent.match(/:ac01:/g) || []).length
              : document.querySelectorAll('.editor-pane.active [data-composer-node="forum-expression"][aria-label="ac01"]').length`
            );
          const before = await countStickers();
          evidence.initialCount = before;
          const started = Date.now();
          const deadline = started + 30000;
          let previousTarget;
          for (let inserted = 1; inserted <= 2; inserted += 1) {
            let target;
            do {
              if (Date.now() >= deadline)
                throw new Error('Target expression ac01 did not satisfy the loaded-image prerequisite within 30000ms');
              target = await dom.evaluate(`(${captureComposerExpressionTarget.toString()})(document, "ac01")`);
              const serialized = JSON.stringify(target);
              if (serialized !== previousTarget) {
                const state = { beforeSelection: inserted, elapsedMs: Date.now() - started, ...target };
                if (evidence.targetStates.length < 100) evidence.targetStates.push(state);
                else evidence.targetStates[99] = state;
                previousTarget = serialized;
              }
              if (Date.now() >= deadline)
                throw new Error('Target expression ac01 did not satisfy the loaded-image prerequisite within 30000ms');
              if (target.ready) break;
              await delay(100);
            } while (true);
            const selection = { inserted, target, actualCount: null, pickerOpen: null };
            evidence.selections.push(selection);
            agent(['press', 'label="ac01"']);
            await waitForKeyboard(false);
            selection.actualCount = await countStickers();
            if (selection.actualCount !== before + inserted)
              throw new Error('Each sticker selection must insert exactly once into the actual editor document');
            selection.pickerOpen = snapshot(directory, `expressions-selected-${inserted}`).some(
              (node) => node.label === '关闭'
            );
            if (!selection.pickerOpen)
              throw new Error('Expression picker closed before consecutive selections finished');
          }
          capture(directory, 'expressions-selected');
          replay('expressions-close', restoredLabel);
        } finally {
          writeFileSync(path.join(directory, 'expressions-selection.json'), JSON.stringify(evidence, null, 2));
        }
      }
    } finally {
      dom.close();
    }
  };
  const verifyTopicFormatPanel = async (directory, stage, open, existingDom) => {
    const dom = existingDom ?? (await connectComposerImeDom(adb));
    try {
      const deadline = Date.now() + 30000;
      do {
        const panel = await dom.evaluate(`(${captureTopicFormatPanel.toString()})(document)`);
        writeFileSync(path.join(directory, `${stage}-dom.json`), JSON.stringify(panel));
        if (open ? panel.ready : !panel.panelVisible) return;
        await delay(100);
      } while (Date.now() < deadline);
      throw new Error(open ? 'Topic format tools did not become ready' : 'Title focus left the format panel visible');
    } finally {
      if (!existingDom) dom.close();
    }
  };
  let primaryFailure;
  let blocked = false;
  try {
    for (const scenario of chosen) {
      const token = randomUUID().replaceAll('-', '');
      const directory = path.join(output, scenario.id);
      mkdirSync(directory);
      const result = { ...scenario, token, passed: false };
      report.results.push(result);
      const persist = () => writeFileSync(path.join(output, 'results.json'), JSON.stringify(report, null, 2));
      try {
        result.windowAnimationScale =
          scenario.stress === 'ime-fast' ? '0' : scenario.stress === 'ime-slow' ? '5' : windowAnimationScale;
        setWindowAnimationScale(result.windowAnimationScale);
        launch(
          `'wzcomposerproof://${token}?source=${scenario.source}&entry=${scenario.entry}&outcome=${scenario.outcome || 'success'}&theme=${scenario.dark ? 'dark' : 'light'}&fontScale=${scenario.fontScale || 1}&stress=${scenario.stress || ''}'`
        );
        await receipt(token, undefined, 60000);
        if (scenario.entry === 'topic-edit') {
          await receipt(token, (value) => value.topic?.ready === true);
          openComposerFixture(agent, '编辑测试主帖');
          await receipt(token, (value) => value.topic?.route === 'TopicComposer');
          const original = await waitForTopicEditor(directory, 'original', scenario.source, { body: '原始正文' });
          capture(directory, 'original');
          const title = '中文主帖编辑验证';
          const titleInput = original.find(
            (node) => node.type === 'android.widget.EditText' && node.value === `Local ${scenario.source} topic proof`
          );
          if (!titleInput?.ref) throw new Error('Original editable title is missing');
          agent(['press', `@${titleInput.ref}`]);
          const focusedTitle = snapshot(directory, 'title-focused').find(
            (node) => node.type === 'android.widget.EditText' && node.value === `Local ${scenario.source} topic proof`
          );
          if (!focusedTitle?.ref) throw new Error('Focused editable title is missing');
          agent(['fill', `@${focusedTitle.ref}`, title]);
          // Restore the real IME after the automation keyboard finishes entering Chinese text.
          adb('shell', 'ime', 'set', ime);
          await receipt(token, (value) => value.topic?.edit?.title === title);
          adb('shell', 'input', 'keyevent', 'KEYCODE_ESCAPE');
          await receipt(token, (value) => value.keyboardShown === false);
          const editedInput = snapshot(directory, 'title-entered').find(
            (node) => node.type === 'android.widget.EditText' && node.value === title
          );
          if (!editedInput?.ref) throw new Error('Chinese title input was not retained');
          agent(['press', `@${editedInput.ref}`]);
          await receipt(token, (value) => value.keyboardShown === true && value.topic?.edit?.title === title);
          const focusedEditor = snapshot(directory, 'keyboard-shown');
          capture(directory, 'keyboard-shown');
          adb('shell', 'input', 'keyevent', 'KEYCODE_ESCAPE');
          await receipt(token, (value) => value.keyboardShown === false);
          if (scenario.stress === 'restart') {
            const before = await readComposerDocument(focusedEditor, `${token}-before-restart`);
            if (!before.markdown.includes('原始正文')) throw new Error('Original topic body is missing');
            agent(['press', 'label="返回"']);
            await receipt(token, (value) => value.topic?.route === 'MainTabs');
            launch(`'wzcomposerproof://${token}?source=${scenario.source}&entry=topic-edit&stress=restart'`);
            await receipt(token, (value) => value.topic?.ready && value.topic.route === 'MainTabs');
            openComposerFixture(agent, '编辑测试主帖');
            const restored = await receipt(
              token,
              (value) => value.topic?.route === 'TopicComposer' && value.topic?.edit?.title === title
            );
            assertTopicEditReceipt(restored, { token, buildId: artifact.buildId, noWrites: true, title });
            const editor = await waitForTopicEditor(directory, 'restored-editor', scenario.source, { title });
            await readComposerDocument(editor, `${token}-after-restart`, { markdown: before.markdown });
            writeFileSync(path.join(directory, 'restored.json'), JSON.stringify(restored));
          } else if (scenario.stress === 'newer-draft') {
            agent(['press', 'label="保存修改"']);
            await receipt(
              token,
              (value) =>
                value.topic?.edit?.status === 'saved' && value.topic.route === 'MainTabs' && value.topic.edit.newerDraft
            );
            openComposerFixture(agent, '编辑测试主帖');
            const resumed = await receipt(
              token,
              (value) => value.topic?.route === 'TopicComposer' && value.topic.edit?.newerDraftRebased
            );
            assertTopicEditReceipt(resumed, { token, buildId: artifact.buildId, newerDraft: true, title });
            const editor = await waitForTopicEditor(directory, 'reopened-editor', scenario.source, { title });
            await readComposerDocument(editor, `${token}-newer-draft`, {
              plainText: '另一页在旧回执返回前保存的新正文'
            });
            writeFileSync(path.join(directory, 'reopened-newer-body.json'), JSON.stringify(resumed));
          } else {
            agent(['press', 'label="保存修改"']);
            const status = scenario.outcome === 'success' ? 'saved' : 'unknown';
            const settled = await receipt(
              token,
              (value) =>
                value.topic?.edit?.status === status &&
                (status === 'saved' ? value.topic.route === 'MainTabs' : value.topic.route === 'TopicComposer')
            );
            assertTopicEditReceipt(settled, { token, buildId: artifact.buildId, status, title });
            writeFileSync(path.join(directory, 'settled.json'), JSON.stringify(settled));
            if (status === 'saved') {
              agent(['press', 'text="编辑测试主帖"']);
              await receipt(token, (value) => value.topic?.route === 'TopicComposer');
              // Reacquire the test IME after the first pass restored the real keyboard.
              agent(['open', pkg, '--test-ime']);
              const deadline = Date.now() + 30000;
              let reopened;
              do {
                reopened = snapshot(directory, 'reopened').find(
                  (node) => node.type === 'android.widget.EditText' && node.value === title
                );
                if (reopened?.ref) break;
                if (Date.now() > deadline) throw new Error('Saved topic could not be edited again');
                await delay(300);
              } while (true);
              const nextTitle = '中文主帖再次编辑验证';
              agent(['fill', `@${reopened.ref}`, nextTitle]);
              adb('shell', 'ime', 'set', ime);
              await receipt(token, (value) => value.topic?.edit?.title === nextTitle);
              adb('shell', 'input', 'keyevent', 'KEYCODE_ESCAPE');
              await receipt(token, (value) => value.keyboardShown === false);
              agent(['press', 'label="保存修改"']);
              const repeated = await receipt(
                token,
                (value) =>
                  value.topic?.edit?.writes === 2 &&
                  value.topic?.edit?.status === 'saved' &&
                  value.topic.route === 'MainTabs'
              );
              assertTopicEditReceipt(repeated, {
                token,
                buildId: artifact.buildId,
                status,
                writes: 2,
                title: nextTitle
              });
              writeFileSync(path.join(directory, 'repeated.json'), JSON.stringify(repeated));
            }
          }
          snapshot(directory, 'settled-view');
          capture(directory, 'settled');
          result.passed = true;
        } else if (scenario.entry === 'topic') {
          await receipt(token, (value) => value.topic?.ready === true);
          openComposerFixture(agent, '打开测试发帖');
          await waitForTopicEditor(directory, 'opened', scenario.source);
          capture(directory, 'opened');
          if (scenario.stress === 'ubb-roundtrip') {
            const before = await receipt(token, (value) => typeof value.topic?.drafts.yaohuo?.body === 'string');
            const raw = before.topic.drafts.yaohuo.body;
            if (!raw.startsWith('A \t\r\nB\rC\n')) throw new Error('Invalid mixed-line-ending UBB fixture');
            const expected = 'Z' + raw.slice(1);
            const rich = () => agent(['press', 'label="切换到可视化"']);
            const source = () => agent(['press', 'label="切换到源码"']);
            const verifyPreview = async (dom, mode) => {
              agent(['press', 'label="预览"']);
              const deadline = Date.now() + 5000;
              do {
                const rendered = await dom.evaluate(`(() => {
                  const preview = document.querySelector('[aria-label="帖子正文预览"]');
                  return Boolean(preview?.clientHeight && preview.textContent.includes('B\\nC\\n') &&
                    preview.querySelectorAll('.yaohuo-video-card').length === 2 &&
                    preview.querySelector('pre code')?.textContent.includes('[movie]') &&
                    !preview.querySelector('video, iframe, [contenteditable="true"]'));
                })()`);
                if (rendered) {
                  capture(directory, 'preview-' + mode);
                  await verify(dom, mode + '-preview', expected);
                  agent(['press', 'label="继续编辑"']);
                  await verify(dom, mode + '-resumed', expected);
                  return;
                }
                await delay(100);
              } while (Date.now() < deadline);
              throw new Error('Yaohuo ' + mode + ' preview did not render static media and literal code');
            };
            const verify = async (dom, step, expectedBody) => {
              let actual = '';
              const deadline = Date.now() + 3000;
              do {
                const snapshot = await dom.snapshot('ubb-' + step);
                actual = snapshot.payload.snapshot?.markdown ?? '';
                if (actual === expectedBody) return;
                await delay(50);
              } while (Date.now() < deadline);
              const offset =
                [...Array(Math.min(actual.length, expectedBody.length)).keys()].find(
                  (index) => actual[index] !== expectedBody[index]
                ) ?? Math.min(actual.length, expectedBody.length);
              throw new Error(
                step +
                  ': UBB differs at ' +
                  offset +
                  ' (length ' +
                  actual.length +
                  ' vs ' +
                  expectedBody.length +
                  ', character ' +
                  String(actual.charCodeAt(offset)) +
                  ' vs ' +
                  String(expectedBody.charCodeAt(offset)) +
                  ')'
              );
            };
            let dom = await connectComposerImeDom(adb);
            try {
              await verify(dom, 'initial', raw);
              // Use one live CodeMirror transaction to isolate the UBB codec from IME selection behavior.
              const edited = await dom.evaluate(
                "(function(){const view=document.querySelector('.cm-content')?.cmTile?.root?.view; if(view?.state.doc.sliceString(0,1)!=='A') return false; view.dispatch({changes:{from:0,to:1,insert:'Z'},selection:{anchor:1},userEvent:'input.type'}); return true;})()"
              );
              if (!edited) throw new Error('Could not apply the source edit to the live CodeMirror document');
              await verify(dom, 'source-edit', expected);
              // Failed poster images are removed by the card's error handler. Inspect their policy before removal.
              await dom.evaluate(`(() => {
                window.ubbCspViolations = 0;
                document.addEventListener('securitypolicyviolation', () => window.ubbCspViolations++);
                window.ubbFailedCovers = new WeakMap();
                document.addEventListener('error', ({ target }) => {
                  if (!(target instanceof HTMLImageElement)) return;
                  const card = target.closest('.yaohuo-video-card');
                  if (card) window.ubbFailedCovers.set(card, target.getAttribute('referrerpolicy'));
                }, true);
                return true;
              })()`);
              rich();
              await verify(dom, 'rich', expected);
              const media = await dom.evaluate(`(() => {
                const cards = [...document.querySelectorAll('.yaohuo-video-card')];
                return {
                  covers: cards.map(card => {
                    const cover = card.querySelector('img');
                    return cover ? cover.getAttribute('referrerpolicy') : window.ubbFailedCovers.get(card);
                  }),
                  failedCovers: cards.filter(card => window.ubbFailedCovers.has(card)).length,
                  video: document.querySelectorAll('video').length,
                  connect: document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.content,
                  violations: window.ubbCspViolations
                };
              })()`);
              result.failedCovers = media.failedCovers;
              if (
                media.covers.length !== 2 ||
                media.covers.some((policy) => policy !== 'no-referrer') ||
                media.video !== 0 ||
                media.violations !== 0 ||
                !media.connect?.includes("media-src 'none'") ||
                !media.connect?.includes("connect-src 'none'")
              )
                throw new Error('Static UBB video card or editor content security policy did not match');
              await verifyPreview(dom, 'rich');
              source();
              await verify(dom, 'source', expected);
              await verifyPreview(dom, 'source');
              rich();
              await verify(dom, 'rich-again', expected);
              await receipt(token, (value) => value.topic?.drafts.yaohuo?.body === expected);
            } finally {
              dom.close();
            }
            agent(['press', 'label="返回"']);
            await receipt(token, (value) => value.topic?.route === 'MainTabs');
            launch("'wzcomposerproof://" + token + "?source=yaohuo&entry=topic&stress=ubb-roundtrip'");
            await receipt(
              token,
              (value) =>
                value.topic?.ready && value.topic?.route === 'MainTabs' && value.topic?.drafts.yaohuo?.body === expected
            );
            openComposerFixture(agent, '打开测试发帖');
            await waitForTopicEditor(directory, 'ubb-restarted', 'yaohuo');
            dom = await connectComposerImeDom(adb);
            try {
              await verify(dom, 'reopened', expected);
              source();
              await verify(dom, 'reopened-source', expected);
            } finally {
              dom.close();
            }
          } else if (scenario.stress === 'pinyin') {
            // The coordinates come from the current device's Pinyin keyboard, including the candidate tap.
            const { expected, taps, subtype, languageSwitch } = pinyin;
            restoreIme();
            replay('topic-focus-body', '发布');
            await receipt(token, (value) => value.keyboardShown);
            // The RN keyboard receipt can precede Gboard's final on-screen button positions.
            let previousKeys;
            let keyboardSize;
            let stableSince = Date.now();
            const keyboardDeadline = stableSince + 5000;
            do {
              const screen = capture(directory, 'pinyin-keyboard');
              keyboardSize = { width: screen.width, height: screen.height };
              const rowBytes = screen.width * 4;
              const keys = hash(
                screen.data.subarray(
                  Math.floor(screen.height * 0.65) * rowBytes,
                  Math.floor(screen.height * 0.94) * rowBytes
                )
              );
              if (keys !== previousKeys) {
                previousKeys = keys;
                stableSince = Date.now();
              } else if (Date.now() - stableSince >= 300) break;
              if (Date.now() >= keyboardDeadline) throw new Error('Gboard key rows did not stop moving');
              await delay(100);
            } while (true);
            const checkKeyboard = (points) => {
              const state = readReceipt();
              assertComposerReceipt(state, { token, buildId: artifact.buildId });
              if (!state.keyboardShown || state.topic?.route !== 'TopicComposer')
                throw new Error('BLOCKED_BY_ENV: cannot confirm the active composer keyboard');
              assertPinyinKeyboard(adb('shell', 'dumpsys', 'window'), keyboardSize, points);
            };
            await withPinyinLanguage(
              { adb, ime, original: originalSubtype, subtype, languageSwitch, taps, checkKeyboard },
              async () => {
                const evidence = { ime, subtype: readImeSubtype(adb), expected };
                await withComposerDomEvidence(
                  await connectComposerImeDom(adb),
                  () => writeFileSync(path.join(directory, 'pinyin.json'), JSON.stringify(evidence, null, 2)),
                  async (dom) => {
                    const original = await dom.snapshot(`${token}-before-pinyin`);
                    const before = original.payload.snapshot.markdown;
                    await dom.capture('start');
                    for (const [x, y] of taps) {
                      adb('shell', 'input', 'tap', String(x), String(y));
                      await delay(180);
                    }
                    const reply = await dom.snapshot(`${token}-after-pinyin`);
                    const after = reply.payload.snapshot.markdown;
                    const observation = await dom.capture('stop');
                    evidence.events = observation.events;
                    if (adb('shell', 'settings', 'get', 'secure', 'default_input_method') !== ime)
                      throw new Error('Input method changed during candidate selection');
                    assertChineseImeCommit(before, after, expected, observation.events);
                    await receipt(token, (value) => value.topic?.drafts[scenario.source]?.body === after);
                    result.chineseCandidate = expected;
                  }
                );
              }
            );
          }
          if (scenario.stress === 'image-gestures') {
            const dom = await connectComposerImeDom(adb);
            const stages = {};
            try {
              // A decoded local PNG exercises the normal image NodeView without a picker, upload or remote host.
              await dom.evaluate(`(() => {
                const canvas = document.createElement('canvas'); canvas.width = 128; canvas.height = 96;
                const paint = canvas.getContext('2d'); paint.fillStyle = '#157387'; paint.fillRect(0, 0, 128, 96);
                window.dispatchEvent(new MessageEvent('message', {data: JSON.stringify({
                  type: 'COMMAND', payload: {name: 'insert-markdown', markdown: '![wz-proof-image](' + canvas.toDataURL('image/png') + ')'}
                })}));
              })()`);
              if ((await receipt(token)).keyboardShown) adb('shell', 'input', 'keyevent', 'KEYCODE_ESCAPE');
              await receipt(token, (value) => !value.keyboardShown);
              const imageHit = () => dom.evaluate(`(${captureComposerImageHit.toString()})(document)`);
              for (const gesture of ['tap', 'double', 'long']) {
                const deadline = Date.now() + 5000;
                let hit;
                do {
                  hit = await imageHit();
                  if (!hit?.ready) await delay(75);
                } while (!hit?.ready && Date.now() < deadline);
                if (!hit?.ready) throw new Error(`Decoded image was not hittable before ${gesture}`);
                const nodes = snapshot(directory, `image-${gesture}-before`);
                const web =
                  nodes.find((node) => node.identifier === 'structured-composer-webview' && node.rect)?.rect ??
                  nodes.find((node) => node.type === 'android.webkit.WebView' && node.rect)?.rect;
                if (!web) throw new Error('Cannot map DOM coordinates to the Android WebView bounds');
                const scale = web.width / hit.viewportWidth;
                const x = String(Math.round(web.x + hit.center.x * scale));
                const y = String(Math.round(web.y + hit.center.y * scale));
                await dom.capture('start');
                if (gesture === 'long') adb('shell', 'input', 'swipe', x, y, x, y, '750');
                else {
                  adb('shell', 'input', 'tap', x, y);
                  if (gesture === 'double') adb('shell', 'input', 'tap', x, y);
                }
                const events = (await dom.capture('stop')).events?.imageEvents ?? [];
                const selected = await imageHit();
                stages[gesture] = { hit, x, y, selected, events };
                const down = events.filter((e) => e.trusted && e.type === 'pointerdown' && e.pointer === 'touch');
                const up = events.findLast((e) => e.trusted && e.type === 'pointerup');
                if (
                  !down.length ||
                  (gesture === 'tap' && !selected?.selected) ||
                  (gesture === 'double' && (down.length !== 2 || down[1].at - down[0].at > 400)) ||
                  (gesture === 'long' &&
                    !events.some((e) => e.trusted && e.type === 'contextmenu') &&
                    (!up || up.at - down[0].at < 500))
                )
                  throw new Error(`Android ${gesture} did not reach the decoded editor image`);
                agent(['press', 'label="更多编辑工具"']);
                agent(['press', 'label="预览"']);
                agent(['press', 'label="继续编辑"']);
                const roundTrip = await dom.snapshot(`${token}-${gesture}`);
                if (!roundTrip.payload.snapshot?.markdown.includes('![wz-proof-image]('))
                  throw new Error('Image lost after preview');
              }
              result.imageGestures = Object.keys(stages);
            } finally {
              dom.close();
              writeFileSync(path.join(directory, 'image-gestures.json'), JSON.stringify(stages, null, 2));
            }
          }
          if (scenario.stress === 'expressions') {
            await verifyExpressions(scenario, token, directory, '表情');
            result.expressions = true;
          }
          if (scenario.stress === 'panel-keyboard') {
            const verifyGeometry = async (stage, keyboardShown) => {
              const observed = await receipt(token, (value) => value.keyboardShown === keyboardShown);
              assertTopicCreationReceipt(observed, { token, buildId: artifact.buildId, noWrites: true });
              const nodes = snapshot(directory, stage);
              const windowInsets = adb('shell', 'dumpsys', 'window');
              writeFileSync(path.join(directory, `${stage}-window.txt`), windowInsets);
              writeFileSync(path.join(directory, `${stage}-receipt.json`), JSON.stringify(observed));
              capture(directory, stage);
              const geometry = assertTopicCreationKeyboardGeometry(nodes, windowInsets, keyboardShown);
              writeFileSync(path.join(directory, `${stage}-geometry.json`), JSON.stringify(geometry));
            };
            adb('shell', 'ime', 'set', ime);
            if ((await receipt(token)).keyboardShown) adb('shell', 'input', 'keyevent', 'KEYCODE_ESCAPE');
            await verifyGeometry('before-keyboard', false);
            replay('topic-focus-body', '发布');
            await verifyGeometry('keyboard-shown', true);
            agent(['press', 'label="文字格式"']);
            await receipt(token, (value) => value.keyboardShown === false);
            await verifyTopicFormatPanel(directory, 'format-panel', true);
            const formatNodes = snapshot(directory, 'format-panel');
            capture(directory, 'format-panel');
            agent(['press', 'label="查看标题与标签"']);
            await receipt(token, (value) => value.keyboardShown === true);
            await verifyTopicFormatPanel(directory, 'title-restored', false);
            const titleNodes = snapshot(directory, 'title-restored');
            if (
              !titleNodes.some(
                (node) =>
                  node.type === 'android.widget.EditText' && node.value === `Local ${scenario.source} topic proof`
              )
            )
              throw new Error('Title focus did not replace the format panel');
            capture(directory, 'title-restored');
            agent(['press', 'label="输入正文"']);
            await verifyGeometry('keyboard-restored', true);
            replay('topic-panel-close', '发布');
            await verifyGeometry('after-panel-close', false);
            const evidence = {
              input: '100 ASCII lines with the automation input method',
              originalIme: ime,
              phase: 'input'
            };
            await withComposerDomEvidence(
              await connectComposerImeDom(adb),
              () => writeFileSync(path.join(directory, 'long-panel-input.json'), JSON.stringify(evidence, null, 2)),
              async (longDom) => {
                try {
                  await longDom.capture('start');
                  agent(['open', pkg, '--test-ime']);
                  replay('topic-focus-body', '发布');
                  agent(['type', 'Long draft line\n'.repeat(100)]);
                  adb('shell', 'ime', 'set', ime);
                  const reply = await longDom.snapshot(`${token}-long`);
                  const retainedLines =
                    reply.type === 'SNAPSHOT'
                      ? reply.payload.snapshot.markdown
                          .split(/\r?\n/)
                          .filter((line) => line.includes('Long draft line')).length
                      : 0;
                  evidence.retainedLines = retainedLines;
                  if (retainedLines !== 100)
                    throw new Error(`Long editor retained ${retainedLines} of 100 input lines`);
                  evidence.phase = 'hide-keyboard';
                  agent(['press', 'label="文字格式"']);
                  await receipt(token, (value) => value.keyboardShown === false);
                  evidence.phase = 'hit-format-control';
                  await verifyTopicFormatPanel(directory, 'long-format-panel', true, longDom);
                  evidence.phase = 'ready';
                } finally {
                  try {
                    const observed = await longDom.capture('stop');
                    evidence.events = observed.events;
                    evidence.selection = observed.selection;
                    evidence.panel = await longDom.evaluate(`(${captureTopicFormatPanel.toString()})(document)`);
                    evidence.ime = adb('shell', 'settings', 'get', 'secure', 'default_input_method');
                    const windowState = adb('shell', 'dumpsys', 'window');
                    evidence.imeVisible = windowState.match(/type=ime[^\r\n]*?\bvisible=(true|false)/)?.[1] ?? null;
                  } catch (captureError) {
                    evidence.captureError = captureError instanceof Error ? captureError.message : String(captureError);
                  }
                }
              }
            );
            const longFormatNodes = snapshot(directory, 'long-format-panel');
            capture(directory, 'long-format-panel');
            if (!longFormatNodes.some((node) => String(node.value || node.label || '').includes('Long draft line')))
              throw new Error('Long topic body was not entered');
            const shortToolbar = formatNodes.find((node) => node.label === '图片')?.rect;
            const longToolbar = longFormatNodes.find((node) => node.label === '图片')?.rect;
            if (!shortToolbar || !longToolbar || Math.abs(shortToolbar.y - longToolbar.y) > 3)
              throw new Error('Long topic body squeezed the format panel');
            agent(['press', 'label="更多编辑工具"']);
            agent(['press', 'label="撤销"']);
            await receipt(token, (value) => value.topic?.drafts[scenario.source]?.retained);
            replay('topic-panel-close', '发布');
            await verifyGeometry('after-long-panel-close', false);
          }
          if (
            scenario.outcome === 'success' &&
            (!scenario.stress || ['files', 'resources'].includes(scenario.stress))
          ) {
            // Inspect settings, image history and supported file panels without picking or uploading.
            agent(['press', 'label="帖子设置"']);
            snapshot(directory, 'posting-options');
            capture(directory, 'posting-options');
            agent(['press', 'label="关闭发帖选项"']);
            agent(['press', 'label="附件与草稿"']);
            snapshot(directory, 'more-actions');
            agent(['press', scenario.source === 'yaohuo' ? 'label="图片与视频上传记录"' : 'label="图片上传记录"']);
            snapshot(directory, 'image-records');
            capture(directory, 'image-records');
            agent(['press', 'label="关闭发帖选项"']);
            if (scenario.source === 'linuxdo' || scenario.stress === 'files') {
              agent(['press', 'label="附件与草稿"']);
              agent(['press', `label="${scenario.source === 'linuxdo' ? '附件' : '文件 1'}"`]);
              snapshot(directory, 'file-panel');
              capture(directory, 'file-panel');
              agent(['press', 'label="关闭发帖选项"']);
            }
            await waitForTopicEditor(directory, 'ready-after-panels', scenario.source);
          }
          if (scenario.stress === 'switch') {
            for (const [source, label] of [
              ['linuxdo', 'linux.do'],
              ['yaohuo', '妖火'],
              ['nodeseek', 'NodeSeek']
            ]) {
              agent(['press', 'label="切换发帖网站"']);
              agent(['press', `label="选择 ${label}"`]);
              await waitForTopicEditor(directory, `switched-${source}`, source);
              capture(directory, `switched-${source}`);
            }
          } else if (scenario.stress === 'restart') {
            launch(`'wzcomposerproof://${token}?source=${scenario.source}&entry=topic&stress=restart'`);
            await receipt(token, (value) => value.topic?.ready && value.topic?.route === 'MainTabs');
            openComposerFixture(agent, '打开测试发帖');
            await waitForTopicEditor(directory, 'restarted', scenario.source);
            capture(directory, 'restarted');
          }
          if (
            [
              'switch',
              'restart',
              'panel-keyboard',
              'expressions',
              'pinyin',
              'image-gestures',
              'ubb-roundtrip'
            ].includes(scenario.stress)
          ) {
            const settled = await receipt(token, (value) => value.topic?.route === 'TopicComposer');
            assertTopicCreationReceipt(settled, {
              token,
              buildId: artifact.buildId,
              noWrites: true,
              editedSource: ['pinyin', 'image-gestures', 'ubb-roundtrip'].includes(scenario.stress)
                ? scenario.source
                : undefined
            });
            writeFileSync(path.join(directory, 'settled.json'), JSON.stringify(settled));
          } else {
            agent(['press', 'label="发布"']);
            if (scenario.stress === 'gift') agent(['press', 'text="确认发布"']);
            const status =
              scenario.outcome === 'success'
                ? 'posted'
                : scenario.outcome === 'enqueued'
                  ? 'enqueued'
                  : scenario.outcome === 'rejected'
                    ? 'rejected'
                    : 'unknown';
            const settled = await receipt(token, (value) =>
              isTopicCreationReceiptSettled(value, scenario.source, status)
            );
            assertTopicCreationReceipt(settled, {
              token,
              buildId: artifact.buildId,
              source: scenario.source,
              status,
              kind: scenario.stress
            });
            writeFileSync(path.join(directory, 'settled.json'), JSON.stringify(settled));
            snapshot(directory, 'settled-view');
            capture(directory, 'settled');
            if (scenario.stress === 'inactive-receipt') {
              agent(['press', 'text="返回发帖"']);
              await receipt(token, (value) => value.topic?.route === 'TopicComposer');
              const nodes = snapshot(directory, 'returned');
              if (JSON.stringify(nodes).includes('上次发布结果尚未确认'))
                throw new Error('Confirmed receipt remained unresolved on the retained route');
              if (nodes.some((node) => node.label?.includes(`Local ${scenario.source} topic proof`)))
                throw new Error('Accepted draft remained in the retained editor');
              const nextTitle = 'Retained route remains editable';
              agent(['fill', 'label="标题"', nextTitle]);
              agent(['press', 'label="返回"']);
              const next = await receipt(
                token,
                (value) => value.topic?.route === 'MainTabs' && value.topic.drafts[scenario.source]?.exists
              );
              const draft = next.topic.drafts[scenario.source];
              if (
                next.topic.writes !== 1 ||
                next.topic.blockedRequests !== 0 ||
                draft.title !== nextTitle ||
                draft.body !== ''
              )
                throw new Error('Returning to the retained editor did not save just the new title');
              writeFileSync(path.join(directory, 'next-draft.json'), JSON.stringify(next));
              snapshot(directory, 'left-after-edit');
              capture(directory, 'left-after-edit');
            }
          }
          result.passed = true;
        } else {
          const submitLabel = scenario.entry === 'edit' ? '保存编辑' : '发送回复';
          const message = scenario.entry === 'message';
          const launcher = message ? (scenario.source === 'nodeseek' ? '发私信' : '回复私信') : '打开测试回复';
          const closeLabel = message
            ? '取消'
            : scenario.entry === 'edit'
              ? '取消编辑'
              : scenario.entry === 'floor'
                ? '取消楼层回复'
                : '收起回复';
          if (scenario.entry === 'edit') {
            agent(['open', pkg]);
            agent(['wait', 'text="touches=0"', '30000']);
          } else replay(message ? 'open-message' : 'open', submitLabel);
          adb('shell', 'ime', 'set', ime);
          const before = capture(directory, 'before');
          replay('open-editor', submitLabel, launcher);
          await receipt(token, (value) => value.keyboardShown === true);
          if (scenario.source !== 'yaohuo' || !message)
            agent(['press', `label="${scenario.mode === 'source' ? '源码' : '富文本'}"`]);
          if (message) {
            // agent-device caches its test IME ownership after open. Restore that IME only
            // for text entry, then use the real keyboard for every layout/submit assertion.
            adb('shell', 'ime', 'set', 'com.callstack.agentdevice.imehelper/.TestInputMethodService');
            replay('message-input', submitLabel);
            adb('shell', 'ime', 'set', ime);
            // Wait for the real IME before Back so it closes the keyboard, not the editor.
            await receipt(
              token,
              (value) =>
                value.keyboardShown && /type=ime[^\r\n]*?\bvisible=true/.test(adb('shell', 'dumpsys', 'window'))
            );
            adb('shell', 'input', 'keyevent', 'KEYCODE_BACK');
            await receipt(token, (value) => value.keyboardShown === false);
            agent(['press', scenario.source === 'yaohuo' ? 'editable=true' : 'id="structured-composer-webview"']);
            await receipt(token, (value) => value.keyboardShown);
          }
          if (scenario.presentation === 'fullscreen') replay('fullscreen', submitLabel);
          if (scenario.stress === 'expressions') {
            await verifyExpressions(scenario, token, directory, submitLabel);
            result.expressions = true;
          }
          if (scenario.stress === 'submission-lock') {
            replay('submit', submitLabel);
            const posted = await receipt(token, (value) => value.requests === 1 && value.busy && value.visible);
            const dom = await connectComposerImeDom(adb);
            try {
              const initial = await dom.snapshot(`${token}-posted`);
              const submitted = posted.submittedContents?.[0];
              if (initial.type !== 'SNAPSHOT' || initial.payload.snapshot.markdown !== submitted)
                throw new Error('Posted body differs from the actual runtime document');
              agent(['press', 'id="structured-composer-webview"']);
              injectComposerImeInput(adb, composerImeInput(901, 32));
              const requestId = `${token}-locked`;
              const reply = await dom.snapshot(requestId);
              const observed = await dom.capture('read');
              const pending = await receipt(token);
              assertComposerSubmissionLocked(pending, reply, observed, {
                token,
                buildId: artifact.buildId,
                requestId,
                documentEpoch: initial.payload.documentEpoch,
                mode: scenario.mode,
                submitted,
                beforeRevision: initial.payload.snapshot.revision
              });
              writeFileSync(path.join(directory, 'locked.json'), JSON.stringify({ pending, reply, observed }));
            } finally {
              dom.close();
            }
            adb(
              'shell',
              'am',
              'start',
              '-n',
              proofActivity,
              '-a',
              'android.intent.action.VIEW',
              '-d',
              `wzcomposerproof://${token}/confirm`
            );
            const settled = await receipt(token, (value) => !value.busy && !value.visible && !value.keyboardShown);
            assertComposerReceipt(settled, { token, buildId: artifact.buildId, closed: true });
            await waitForClosed(directory, 'closed', before);
            result.passed = true;
            persist();
            console.log(`PASS ${scenario.id}: blocked input until confirmation and closed empty`);
            continue;
          }
          if (scenario.stress === 'long-draft') {
            result.longDraft = await verifyLongDraft(token, submitLabel, launcher, closeLabel);
            result.passed = true;
            persist();
            console.log(`PASS ${scenario.id}: edited, switched to rich text and reopened without submitting`);
            continue;
          }
          if (scenario.stress === 'snapshot-limit') {
            let dom;
            const evidence = { insertedChars: 512 * 1024 + 1 };
            try {
              dom = await connectComposerImeDom(adb);
              evidence.before = await dom.snapshot(`${token}-valid`);
              if (evidence.before.type !== 'SNAPSHOT' || evidence.before.payload.snapshot.mode !== 'source')
                throw new Error('A valid source document did not answer REQUEST_SNAPSHOT');
              evidence.beforeDom = await dom.capture('start');
              // EditContext-backed editors accept standard CDP input instead of DOM execCommand.
              await dom.evaluate(`(() => {
                const editor = document.querySelector('.cm-content');
                if (!editor) throw new Error('Source editor unavailable');
                editor.focus();
              })()`);
              await dom.insertText('a'.repeat(evidence.insertedChars));
              await delay(100);
              evidence.afterDom = await dom.capture('stop');
              const expected = {
                documentEpoch: evidence.before.payload.documentEpoch,
                beforeRevision: evidence.before.payload.snapshot.revision
              };
              evidence.replies = [];
              for (const stage of ['over-limit', 'over-limit-again']) {
                const requestId = `${token}-${stage}`;
                const reply = await dom.snapshot(requestId);
                evidence.replies.push(reply);
                assertComposerSnapshotLimit(reply, { ...expected, requestId });
              }
              const settled = await receipt(token);
              if (settled.requests !== 0 || settled.confirmations !== 0)
                throw new Error('Snapshot limit proof unexpectedly dispatched a POST');
              result.snapshotLimit = {
                maxChars: 512 * 1024,
                inputMethod: 'CDP Input.insertText into the actual focused source editor',
                validRequestAnswered: true,
                repeatedOversizedRequestsRejected: true,
                documentEpoch: expected.documentEpoch,
                revision: evidence.replies[0].payload.revision
              };
              result.passed = true;
            } finally {
              dom?.close();
              writeFileSync(path.join(directory, 'snapshot-limit.json'), JSON.stringify(evidence, null, 2));
            }
            persist();
            console.log(`PASS ${scenario.id}: real runtime immediately rejected two oversized snapshot requests`);
            continue;
          }
          let imeContent;
          if (['ime-fast', 'ime-slow'].includes(scenario.stress)) {
            const started = Date.now();
            const deadline = started + imeLimits.timeoutMs;
            const checkpoints = [];
            result.ime = {
              ...imeLimits,
              inputMethod: 'Android InputManager ASCII keyevents with the real IME active',
              compositionInputVerified: false,
              diagnostics: 'Read-only CDP DOM/selection/event observation; adds driver overhead',
              inputBatchChars: 64,
              completedCycles: 0,
              checkpoints
            };
            const imeReceipt = (condition) => {
              const remaining = deadline - Date.now();
              if (remaining <= 0) throw new Error('IME stress observation deadline reached');
              return receipt(token, condition, Math.min(30000, remaining));
            };
            imeContent = (await imeReceipt((value) => value.keyboardShown && value.visible)).content;
            for (let cycle = 1; cycle <= imeLimits.cycles; cycle += 1) {
              if (Date.now() >= deadline) throw new Error('IME stress observation deadline reached');
              const mode = cycle % 2 ? 'source' : 'rich';
              const stage = `ime-${String(cycle).padStart(3, '0')}`;
              const phase = (name) => {
                result.ime.active = { cycle, mode, phase: name, at: Date.now() };
                persist();
              };
              phase('switch-mode');
              agent(['press', `label="${mode === 'source' ? '源码' : '富文本'}"`]);
              phase('focus-editor');
              agent(['press', 'id="structured-composer-webview"']);
              phase('wait-focused-receipt');
              await imeReceipt((value) => value.keyboardShown && value.content === imeContent);
              if (adb('shell', 'settings', 'get', 'secure', 'default_input_method') !== ime)
                throw new Error('IME stress switched away from the real keyboard');
              // Android keyevents enter the actual focused WebView DOM. This does not
              // claim soft-keyboard composition/candidate behavior or Chinese input.
              const input = composerImeInput(cycle, imeLimits.chars);
              const evidence = { cycle, mode, before: imeContent, input };
              const saveEvidence = () =>
                writeFileSync(path.join(directory, `${stage}-input.json`), JSON.stringify(evidence, null, 2));
              let dom;
              let edited;
              let inputStarted;
              try {
                phase('observe-before-input');
                writeFileSync(
                  path.join(directory, `${stage}-before-input-method.txt`),
                  adb('shell', 'dumpsys', 'input_method')
                );
                dom = await connectComposerImeDom(adb);
                evidence.beforeDom = await dom.capture('start');
                saveEvidence();
                assertComposerInputMode(evidence.beforeDom, mode);
                phase('native-input');
                inputStarted = Date.now();
                evidence.batches = injectComposerImeInput(adb, input);
                evidence.inputReturnedAt = Date.now();
                // Collect immediately after key injection, before polling can hide selection changes.
                evidence.afterInputDom = await dom.capture('read');
                saveEvidence();
                assertComposerInputMode(evidence.afterInputDom, mode);
                phase('wait-edited-receipt');
                edited = await imeReceipt(
                  (value) => value.content.length === imeContent.length + input.length && value.content.includes(input)
                );
                evidence.after = edited.content;
                evidence.diff = composerImeEditEvidence(imeContent, edited.content, input);
                evidence.settledDom = await dom.capture('stop');
                saveEvidence();
                assertComposerInputMode(evidence.settledDom, mode);
                assertComposerImeEdit(imeContent, edited.content, input);
              } catch (error) {
                evidence.error = error.message;
                if (error.lastReceipt) {
                  evidence.lastReceipt = error.lastReceipt;
                  evidence.diff = composerImeEditEvidence(imeContent, error.lastReceipt.content, input);
                }
                try {
                  if (dom) evidence.failureDom = await dom.capture('stop');
                  writeFileSync(
                    path.join(directory, `${stage}-failure-input-method.txt`),
                    adb('shell', 'dumpsys', 'input_method')
                  );
                } catch (failure) {
                  evidence.captureError = failure.message;
                }
                saveEvidence();
                error.message = `${stage} ${result.ime.active.phase}: ${error.message}`;
                throw error;
              } finally {
                dom?.close();
              }
              imeContent = edited.content;
              const checkpoint = {
                cycle,
                mode,
                inputChars: input.length,
                documentChars: imeContent.length,
                documentHash: hash(imeContent),
                inputToReceiptMs: Date.now() - inputStarted,
                elapsedMs: Date.now() - started,
                reopened: false
              };
              checkpoints.push(checkpoint);
              persist();
              phase('verify-open-geometry');
              const windowInsets = adb('shell', 'dumpsys', 'window');
              writeFileSync(path.join(directory, `${stage}-window.txt`), windowInsets);
              assertComposerFullscreen(
                snapshot(directory, `${stage}-opened`),
                capture(directory, `${stage}-opened`),
                composerSafeTop(windowInsets, values['require-cutout'])
              );
              phase('close-editor');
              replay('manual-close', submitLabel, launcher, closeLabel);
              phase('wait-closed-receipt');
              await imeReceipt((value) => !value.visible && !value.keyboardShown && value.content === imeContent);
              phase('verify-closed-geometry');
              await waitForClosed(directory, `${stage}-closed`, before);
              phase('reopen-editor');
              replay('open-editor', submitLabel, launcher);
              phase('wait-reopened-receipt');
              await imeReceipt((value) => value.visible && value.keyboardShown && value.content === imeContent);
              replay('fullscreen', submitLabel);
              checkpoint.reopened = true;
              checkpoint.elapsedMs = Date.now() - started;
              result.ime.completedCycles = cycle;
              phase('cycle-complete');
              console.log(`${scenario.id}: cycle ${cycle}/${imeLimits.cycles}, ${imeContent.length} document chars`);
            }
          }
          if (scenario.stress === 'cycles') {
            for (let cycle = 0; cycle < 3; cycle++) {
              replay('manual-close', submitLabel, launcher, closeLabel);
              await receipt(token, (value) => !value.visible && !value.keyboardShown);
              replay('open-editor', submitLabel, launcher);
              await receipt(token, (value) => value.visible && value.keyboardShown);
              replay('fullscreen', submitLabel);
            }
          }
          if (scenario.stress === 'image') {
            replay('image-cancel', submitLabel);
            await receipt(token, (value) => value.visible && !value.busy);
            if (!(await receipt(token)).content.includes('Local mock reply; never sent.'))
              throw new Error('Picker cancellation lost draft');
          }
          if (scenario.keyboard === 'hidden') {
            if ((await receipt(token)).keyboardShown) adb('shell', 'input', 'keyevent', 'KEYCODE_ESCAPE');
            await receipt(token, (value) => value.keyboardShown === false);
          }
          if (adb('shell', 'settings', 'get', 'secure', 'default_input_method') !== ime)
            throw new Error('The real IME must be active for layout and submission');
          const beforeSubmit = await receipt(token, (value) => value.keyboardShown === (scenario.keyboard === 'shown'));
          writeFileSync(path.join(directory, 'before-submit.json'), JSON.stringify(beforeSubmit));
          const windowInsets = adb('shell', 'dumpsys', 'window');
          writeFileSync(path.join(directory, 'window-insets.txt'), windowInsets);
          const opened = snapshot(directory, 'opened');
          if (!scenario.stress && scenario.entry === 'reply') {
            const document = await readComposerDocument(opened, `${token}-before-submit`, { mode: scenario.mode });
            result.submissionMode = document.mode;
          }
          if (scenario.presentation === 'fullscreen') {
            try {
              result.safeTop = composerSafeTop(windowInsets, values['require-cutout']);
              assertComposerFullscreen(opened, capture(directory, 'fullscreen'), result.safeTop);
            } catch (error) {
              result.fullscreenError = error.message;
            }
          }
          replay('submit', submitLabel);
          if (scenario.stress === 'reopen') {
            const reopened = await receipt(
              token,
              (value) =>
                value.visible && value.content === '' && !value.busy && value.confirmations === 1 && value.keyboardShown
            );
            writeFileSync(path.join(directory, 'reopened-during-close-receipt.json'), JSON.stringify(reopened));
            if (!snapshot(directory, 'reopened-during-close').some((node) => node.label === '发送回复'))
              throw new Error('Old close covered the new session');
            replay('manual-close', submitLabel, launcher, closeLabel);
            result.reopenedDuringClose = true;
          }
          if (scenario.outcome === 'network-error') {
            const rejected = await receipt(
              token,
              (value) =>
                value.requests === 1 &&
                value.confirmations === 0 &&
                (message || (value.busy === false && value.notice === 'Mock network offline'))
            );
            writeFileSync(path.join(directory, 'failed-receipt.json'), JSON.stringify(rejected));
            if (message) replay('failed', submitLabel);
            const failed = snapshot(directory, 'failed');
            if (!failed.some((node) => node.label?.includes('Local mock reply; never sent.')))
              throw new Error('Failed request lost the visible draft');
            replay('manual-close', submitLabel, launcher, closeLabel);
            await receipt(token, (value) => !value.keyboardShown && (message || !value.visible));
            agent(['press', 'text="下一次成功"']);
            replay('open-editor', submitLabel, message ? '继续编辑私信草稿' : launcher);
            await receipt(token, (value) => value.keyboardShown);
            const retained = snapshot(directory, 'retained');
            if (message && scenario.source === 'yaohuo')
              assertNativeMessageDraft(retained, 'Local mock reply; never sent.');
            else
              await readComposerDocument(retained, `${token}-retained`, { plainText: 'Local mock reply; never sent.' });
            replay('submit', submitLabel);
          }
          const settled = await receipt(
            token,
            (value) =>
              (message ? value.notice === '回复已发送' : value.visible === false) && !value.busy && !value.keyboardShown
          );
          writeFileSync(path.join(directory, 'settled.json'), JSON.stringify(settled));
          assertComposerReceipt(settled, {
            token,
            buildId: artifact.buildId,
            closed: !message,
            requests: scenario.outcome === 'network-error' ? 2 : 1
          });
          if (settled.confirmations !== 1 || settled.requests !== (scenario.outcome === 'network-error' ? 2 : 1))
            throw new Error('Submission count mismatch');
          if (imeContent !== undefined && settled.submittedContents?.[0] !== imeContent)
            throw new Error('The final submission did not contain the complete stressed WebView document');
          // Poll the actual view until it exits; time is a deadline, never the success oracle.
          await waitForClosed(directory, 'closed', before);
          replay('closed', submitLabel);
          result.closed = true;
          replay(
            'open-editor',
            scenario.entry === 'edit' ? '发送回复' : submitLabel,
            scenario.entry === 'edit' ? '打开空白回复' : launcher
          );
          await receipt(token, (value) => value.keyboardShown);
          const reopened = snapshot(directory, 'reopened');
          if (message && scenario.source === 'yaohuo') assertNativeMessageDraft(reopened, '');
          else await readComposerDocument(reopened, `${token}-reopened`, { plainText: '' });
          replay('manual-close', submitLabel, launcher, scenario.entry === 'edit' ? '收起回复' : closeLabel);
          result.reopenedEmpty = true;
          if (result.fullscreenError) throw new Error(result.fullscreenError);
          result.passed = true;
        }
      } catch (error) {
        blocked = Boolean(deviceBlockCode(error));
        if (!blocked) {
          try {
            blocked = adb('get-state') !== 'device';
          } catch {
            blocked = true;
          }
        }
        recordComposerFailure({
          result,
          error,
          persist,
          evidence: blocked
            ? {}
            : {
                receipt: () => {
                  const failure = readReceipt();
                  assertComposerReceipt(failure, { token, buildId: artifact.buildId });
                  writeFileSync(path.join(directory, 'failure-receipt.json'), JSON.stringify(failure));
                },
                screenshot: () => capture(directory, 'failure')
              }
        });
      }
      persist();
      console.log(
        `${blocked ? 'BLOCKED_BY_ENV' : result.passed ? 'PASS' : 'FAIL'} ${scenario.id}: ${result.error || 'settled and visually closed'}`
      );
      if (blocked) break;
    }
  } catch (error) {
    primaryFailure = { error };
    throw error;
  } finally {
    runProofCleanup(primaryFailure, 'Composer proof cleanup failed', [
      () => {
        try {
          agent(['close']);
        } catch (error) {
          if (!String(error?.stderr).includes('SESSION_NOT_FOUND')) throw error;
        }
      },
      restoreIme,
      () => {
        if (!pinyin) return;
        report.restoredIme = adb('shell', 'settings', 'get', 'secure', 'default_input_method');
        report.restoredSubtype = readImeSubtype(adb);
        writeFileSync(path.join(output, 'results.json'), JSON.stringify(report, null, 2));
        if (report.restoredIme !== ime || report.restoredSubtype !== originalSubtype)
          throw new Error('BLOCKED_BY_ENV: original keyboard and language restoration unconfirmed');
      },
      () => setWindowAnimationScale(windowAnimationScale)
    ]);
  }
  const failed = report.results.filter((result) => !result.passed).map((result) => result.id);
  const checks = chosen.map((scenario) => scenario.id);
  const skipped = checks.slice(report.results.length);
  const status = blocked ? 'BLOCKED_BY_ENV' : failed.length || skipped.length ? 'FAIL' : 'PASS';
  if (status === 'PASS') checkReplayInputs(root, report.replays);
  writeFileSync(
    path.join(output, 'summary.json'),
    JSON.stringify(
      evidence({
        scope: 'composer:device',
        status,
        checks,
        startedAt,
        skipped,
        failed,
        inputs: {
          artifact,
          imeLimits,
          runnerHash: report.runnerHash,
          expressionOracleHash: report.expressionOracleHash,
          replays: report.replays,
          toolVersion,
          installation: evidenceKey([uid, installedAt]),
          device: evidenceKey([report.serial, report.avd, report.ime, report.webView, report.fontScale, report.size])
        }
      }),
      null,
      2
    )
  );
  if (status !== 'PASS') process.exitCode = 1;
}
if (import.meta.main) await runComposerDeviceProof();
