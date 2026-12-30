import assert from 'node:assert/strict';
import { describe, expect, it } from 'vitest';
import { thrownBy } from './proofErrors';
import { runReviewProofCheck } from '../../dev/review-remediation-proof/check';
import { HTMLElement, TextNode } from 'node-html-parser';
import { parseHtml } from '../../src/domain/forum/html';
import { sanitizeContentHtml } from '../../src/domain/forum/contentSanitizer';
import {
  contentChainCases,
  createContentWorkSample,
  measureContentWork
} from '../../dev/review-remediation-proof/contentChainProof';
import {
  completeContentChainMetrics,
  completeDeepContentMetrics,
  completePendingPollMetrics,
  completeReviewProofResults,
  completeReadingEntryMetrics,
  REVIEW_CHECK_NAMES,
  deepWorkLayouts,
  layouts
} from '../../scripts/review-content-chain-metrics.mjs';

function workSample(layout: string, size: number) {
  return {
    layout,
    size,
    inputChars: size * 20,
    fixtureNodes: size + 2,
    operationMs: 1,
    arrayVisits: size * 8,
    arrayCopies: size * 4,
    domReads: size * 16,
    decodedInputChars: size,
    rawTextChars: size,
    serializedChars: size * 20,
    replaceInputChars: size * 40,
    sliceOutputChars: size * 20,
    regexInputWork: size * 16,
    outputVerified: true,
    descriptorsRestored: true
  };
}

function receipt() {
  return [
    {
      name: 'content-hermes-body-poll-chain-audit',
      passed: true,
      metrics: {
        workInstrumentation: 'native-array+native-string+real-DOM+decoder-input',
        codeCopiesVerified: 8,
        samples: layouts.flatMap((layout) =>
          (layout.startsWith('compiler-') ? [2048, 16_384] : [512, 4096]).map((size) => workSample(layout, size))
        )
      }
    }
  ];
}

function deepReceipt() {
  return Object.entries(deepWorkLayouts).map(([name, variants]) => ({
    name: `content-hermes-${name}`,
    passed: true,
    metrics: {
      workInstrumentation: 'native-array+native-string+real-DOM+decoder-input',
      samples: variants.flatMap((layout) => [2048, 16_384].map((size) => workSample(layout, size))),
      auxOutputs:
        name === 'text-index-new-subtrees'
          ? [
              'multiple-new-trees',
              'detached-tree',
              'replace-root-child',
              'br-hand-descendants',
              'held-range-tape-immutable'
            ].map((name) => ({ name, outputVerified: true }))
          : [1, 2, 2048, 16_384].map((count) => ({ count, outputVerified: true }))
    }
  }));
}

const matrices = [
  { create: receipt, validate: completeContentChainMetrics },
  { create: deepReceipt, validate: completeDeepContentMetrics }
];

describe('body and poll chain device work receipts', () => {
  it.each(
    contentChainCases.filter(
      ({ layout }) =>
        layout.startsWith('wide-shell-') ||
        ['wide-cloudflare', 'wide-video', 'wide-audio', 'wide-onebox', 'wide-magic-tabs', 'wide-ansi-reports'].includes(
          layout
        )
    )
  )('rejects missing or partial transformations in $layout', ({ fixture, execute, verify, layout }) => {
    const input = fixture(3);
    verify(execute(input), 3);
    expect(() => verify(input, 3)).toThrow();
    if (!layout.startsWith('wide-shell-')) expect(() => verify(execute(fixture(1)), 3)).toThrow();
  });
  const prototypes: object[] = [
    HTMLElement.prototype,
    TextNode.prototype,
    RegExp.prototype,
    Array.prototype,
    String.prototype
  ];
  const descriptors = () => prototypes.map((prototype) => Object.getOwnPropertyDescriptors(prototype));
  it('reports both failures and restores shared globals even when one measured node cannot be restored', () => {
    const root = parseHtml('<div>probe</div>');
    const node = root.querySelector('div')!;
    const sample = createContentWorkSample('failed-restoration', 1, '<div>probe</div>', root);
    const before = descriptors();
    try {
      const error = thrownBy(() =>
        measureContentWork(
          sample,
          () => {
            Object.defineProperty(node, 'childNodes', { configurable: false });
            throw undefined;
          },
          root
        )
      );
      expect(error).toBeInstanceOf(AggregateError);
      expect((error as AggregateError).errors).toEqual([undefined, expect.any(TypeError)]);
      expect(sample.descriptorsRestored).toBe(false);
      assert.deepEqual(descriptors(), before);
    } finally {
      prototypes.forEach((prototype, i) => Object.defineProperties(prototype, before[i]));
    }
  });
  it.each([false, true])(
    'counts cached regex and attribute work and restores native descriptors after throw=%s',
    (throws) => {
      const html = `<div data-probe="yes">${'cache'.repeat(100)}</div>`;
      const root = parseHtml(html);
      const node = root.querySelector('div')!;
      const cached = node.text;
      const sample = createContentWorkSample('native-observer', 1, html, root);
      const originals = descriptors();
      const run = () =>
        measureContentWork(
          sample,
          () => {
            const before = { dom: sample.domReads, regex: sample.regexInputWork };
            for (let index = 0; index < 4; index++) {
              node.getAttribute('data-probe');
              node.firstChild!.text.replace('cache', 'other').slice(0);
              /absent/.test(cached);
              /absent/.exec(cached);
            }
            node.rawTagName = 'section';
            if (throws) throw new Error('probe task failed');
            return { dom: sample.domReads - before.dom, regex: sample.regexInputWork - before.regex };
          },
          root
        );
      if (throws) expect(run).toThrow('probe task failed');
      else expect(run()).toEqual({ dom: sample.domReads, regex: sample.regexInputWork });
      expect(node.rawTagName).toBe('section');
      expect(sample.domReads).toBeGreaterThanOrEqual(4);
      expect(sample.regexInputWork).toBeGreaterThanOrEqual(cached.length * 8);
      for (const seen of [sample.decodedInputChars, sample.replaceInputChars, sample.sliceOutputChars])
        expect(seen).toBeGreaterThanOrEqual(cached.length * 4);
      expect(sample.descriptorsRestored).toBe(true);
      assert.deepEqual(descriptors(), originals);
    }
  );
  it('counts direct tree reads on nodes parsed inside the measured operation without a selector', () => {
    const html = '<div><span>plain</span></div>';
    const sample = createContentWorkSample('direct-walk', 2, html);
    const { span, tag, reads } = measureContentWork(sample, () => {
      const root = parseHtml(html);
      const before = sample.domReads;
      const span = root.childNodes[0].childNodes[0] as HTMLElement;
      const tag = span.rawTagName;
      return { span, tag, reads: sample.domReads - before };
    });
    expect(tag).toBe('span');
    expect(reads).toBeGreaterThanOrEqual(5);
    expect(Object.getOwnPropertyDescriptor(span, 'rawTagName')?.value).toBe('span');
    expect(sample.descriptorsRestored).toBe(true);
  });
  it.each(['<div hidden>drop</div>', '<script>drop</script>'])('counts DOM reads while filtering %s', (fragment) => {
    const html = `<section>${fragment.repeat(16)}<p>keep</p></section>`;
    const sample = createContentWorkSample('filter', 16, html);
    const output = measureContentWork(sample, () => sanitizeContentHtml(html, 'https://www.nodeseek.com'));
    expect(output).toBe('<section><p>keep</p></section>');
    expect(sample.domReads).toBeGreaterThan(0);
  });
  it('requires one successful receipt per check regardless of completion order', async () => {
    const results = REVIEW_CHECK_NAMES.map((name) => ({ name, passed: true }));
    expect(completeReviewProofResults(results.toReversed())).toBe(true);
    expect(completeReviewProofResults(results.slice(1))).toBe(false);
    for (const invalid of [
      { name: 'unexpected-legacy-name', passed: true },
      await runReviewProofCheck(results[0].name, () => Promise.reject(undefined)),
      { ...results[0], passed: 'passed' },
      results[1]
    ])
      expect(completeReviewProofResults([invalid, ...results.slice(1)])).toBe(false);
  });
  it('requires independent reading-window and real Native receipts for both entry modes', () => {
    const valid = ['cold', 'cached'].map((mode) => ({
      name: `reading-native-${mode}`,
      passed: true,
      metrics: {
        reading: {
          mode,
          nativeHost: 10,
          entry: { ready: true, windowReady: false, positionReady: false },
          windowBeforeNative: { heldCommands: 1, positionReady: false },
          obsoleteOffset: { completed: 0, currentPixel: 1000, height: 800 },
          initialTarget: { command: 1, floor: 16, index: 21, pixel: 0, height: 800 },
          finalTarget: { command: 2, floor: 16, index: 37, pixel: 0, height: 800 },
          native: [{ timestamp: 10, offset: 200, height: 800 }],
          positions: [{ command: 1 }, { command: 2 }],
          orders: [
            { order: 'newest', firstFloor: 40, nativeHost: 10, pixel: 0, height: 800, uiAcknowledged: true },
            { order: 'oldest', firstFloor: 2, nativeHost: 10, pixel: 0, height: 800, uiAcknowledged: true }
          ]
        }
      }
    }));
    expect(completeReadingEntryMetrics(valid)).toBe(true);
    expect(completeReadingEntryMetrics(valid.slice(1))).toBe(false);
    expect(completeReadingEntryMetrics([...valid, valid[0]])).toBe(false);
    const [newest, oldest] = valid[0].metrics.reading.orders;
    const { initialTarget, finalTarget, obsoleteOffset, positions, native } = valid[0].metrics.reading;
    for (const corrupt of [
      { initialTarget: { ...initialTarget, floor: 17 } },
      { finalTarget: { ...finalTarget, floor: 17 } },
      { initialTarget: { ...initialTarget, index: undefined } },
      { finalTarget: { ...finalTarget, pixel: null } },
      { finalTarget: { ...finalTarget, pixel: -1, height: 0 } },
      { obsoleteOffset: { ...obsoleteOffset, currentPixel: '1000' } },
      { native: [{ ...native[0], height: '800' }] },
      { native: [null] },
      { positions: [null, positions[1]] },
      { orders: [newest, null] },
      { orders: [{ ...newest, pixel: '0' }, oldest] },
      { orders: [newest, { ...oldest, pixel: null }] },
      { orders: [newest, { ...oldest, height: '800' }] },
      { native: [] },
      { positions: [{ command: 2 }, { command: 2 }] },
      { positions: [{ command: 1 }, { command: 2 }, { command: 2 }] },
      { windowBeforeNative: { heldCommands: 1, positionReady: true } },
      { obsoleteOffset: { completed: 1, currentPixel: 1000, height: 800 } },
      { finalTarget: { command: 1, pixel: 0, height: 800 } },
      { orders: [newest] },
      { orders: [{ ...newest, nativeHost: 99 }, oldest] },
      { orders: [newest, { ...oldest, uiAcknowledged: false }] }
    ])
      expect(
        completeReadingEntryMetrics([
          { ...valid[0], metrics: { reading: { ...valid[0].metrics.reading, ...corrupt } } },
          valid[1]
        ]),
        JSON.stringify(corrupt)
      ).toBe(false);
  });
  it('requires exact materialization output, no remote creation, stale owner rejection and linear string work', () => {
    const valid = {
      name: 'content-hermes-pending-poll-materialization',
      passed: true,
      metrics: {
        inputChars: 524_288,
        pollCount: 20,
        staleBlocked: true,
        creates: 0,
        textWorkChars: 524_288,
        operationMs: 1,
        outputVerified: true,
        descriptorsRestored: true
      }
    };
    const measured = (change: Partial<typeof valid.metrics>) =>
      completePendingPollMetrics([{ ...valid, metrics: { ...valid.metrics, ...change } }]);
    expect(measured({})).toBe(true);
    expect(measured({ textWorkChars: 0 })).toBe(true);
    for (const change of [
      { creates: 1 },
      { staleBlocked: false },
      { outputVerified: false },
      { descriptorsRestored: false },
      { pollCount: 19 },
      { textWorkChars: NaN },
      { textWorkChars: Infinity },
      { textWorkChars: -1 },
      { textWorkChars: 0.5 },
      { textWorkChars: 524_288 * 6 + 10_001 }
    ]) {
      expect(measured(change)).toBe(false);
    }
    expect(completePendingPollMetrics([])).toBe(false);
    expect(completePendingPollMetrics([valid, valid])).toBe(false);
    expect(completePendingPollMetrics([{ ...valid, passed: false }])).toBe(false);
  });
  it('accepts complete two-size matrices with every decoder operation and subtree order', () => {
    expect(completeContentChainMetrics(receipt())).toBe(true);
    const results = deepReceipt();
    expect(new Set(deepWorkLayouts['deep-entity-boundaries'].map((layout) => layout.split(':')[1]))).toEqual(
      new Set(['createForumTextIndex', 'sanitizeContentHtmlWithRoot', 'normalizeRenderedNodeSeekPollRoot'])
    );
    expect(new Set(deepWorkLayouts['text-index-new-subtrees'].map((layout) => layout.split(':')[1]))).toEqual(
      new Set(['root-first', 'leaves-first', 'moved-known'])
    );
    expect(completeDeepContentMetrics(results)).toBe(true);
  });
  it.each([
    'arrayVisits',
    'arrayCopies',
    'domReads',
    'decodedInputChars',
    'rawTextChars',
    'serializedChars',
    'replaceInputChars',
    'sliceOutputChars',
    'regexInputWork'
  ] as const)('rejects excessive or invalid %s work', (key) => {
    for (const { create, validate } of matrices) {
      const results = create();
      results[0].metrics.samples[0][key] = Number.MAX_SAFE_INTEGER;
      expect(validate(results)).toBe(false);
    }
  });
  it('rejects missing, duplicate, skipped and unverified samples', () => {
    expect(completeContentChainMetrics([{ name: 'content-hermes-body-poll-chain-audit', passed: true }])).toBe(false);
    expect(completeContentChainMetrics([...receipt(), ...receipt()])).toBe(false);
    const invalidCode = receipt();
    invalidCode[0].metrics.codeCopiesVerified = 3;
    expect(completeContentChainMetrics(invalidCode)).toBe(false);

    for (const { create, validate } of matrices) {
      const missing = create();
      missing[0].metrics.samples.pop();
      expect(validate(missing)).toBe(false);
      const duplicate = create();
      duplicate[0].metrics.samples[1] = duplicate[0].metrics.samples[0];
      expect(validate(duplicate)).toBe(false);
      const failed = create();
      failed[0].passed = false;
      expect(validate(failed)).toBe(false);

      const [sample] = create()[0].metrics.samples;
      for (const change of [
        { size: String(sample.size) },
        { size: sample.size - 1 },
        { layout: [sample.layout] },
        { operationMs: NaN },
        { domReads: 0 },
        { domReads: -1 },
        { domReads: Infinity },
        { domReads: 0.5 },
        { descriptorsRestored: false },
        { outputVerified: false }
      ]) {
        const results = create();
        Object.assign(results[0].metrics.samples[0], change);
        expect(validate(results)).toBe(false);
      }
    }
  });
  it('rejects missing or duplicate deep checks, samples and auxiliary output', () => {
    const valid = deepReceipt();
    expect(completeDeepContentMetrics(valid.slice(1))).toBe(false);
    expect(completeDeepContentMetrics([...valid, valid[0]])).toBe(false);
    const auxIndexes = ['text-index-new-subtrees', 'nodeseek-duplicate-poll-placeholders'].map((name) =>
      valid.findIndex((check) => check.name === `content-hermes-${name}`)
    );
    for (const index of auxIndexes) {
      for (const key of ['samples', 'auxOutputs'] as const) {
        const missing = deepReceipt();
        missing[index].metrics[key].pop();
        expect(completeDeepContentMetrics(missing)).toBe(false);
        const duplicate = deepReceipt();
        const items = duplicate[index].metrics[key];
        items[1] = items[0];
        expect(completeDeepContentMetrics(duplicate)).toBe(false);
      }
      const unverified = deepReceipt();
      unverified[index].metrics.auxOutputs[0].outputVerified = false;
      expect(completeDeepContentMetrics(unverified)).toBe(false);
    }
    for (const name of ['deep-entity-boundaries', 'text-index-new-subtrees', 'nodeseek-restricted-fallback']) {
      const results = deepReceipt();
      const check = results.find((check) => check.name === 'content-hermes-' + name)!;
      const sample = check.metrics.samples[0];
      Object.assign(sample, { regexInputWork: 0, replaceInputChars: 0 });
      expect(completeDeepContentMetrics(results)).toBe(true);
      Object.assign(sample, { decodedInputChars: 0, rawTextChars: 0, sliceOutputChars: 0 });
      expect(completeDeepContentMetrics(results)).toBe(false);
    }
  });
});
