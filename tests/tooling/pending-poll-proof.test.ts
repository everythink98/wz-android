import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { verifyPendingPollMaterialization } from '../../dev/review-remediation-proof/pendingPollProof';
import { completePendingPollMetrics } from '../../scripts/review-content-chain-metrics.mjs';
import { observePendingPollText } from '../helpers/pendingPollTextWork';

const { read } = vi.hoisted(() => ({
  read: vi.fn<(identity: string, localId: string) => Promise<{ remoteId: string }>>()
}));
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: { getItem: async () => 'isolated' }
}));
vi.mock('@/platform/persistence/nodeSeekPollJournal', () => ({
  saveNodeSeekPollJournalEntry: async () => {},
  readNodeSeekPollJournalEntry: read
}));

beforeEach(() => {
  vi.stubGlobal('HermesInternal', {});
  read.mockImplementation(async (_identity, localId) => ({ remoteId: String(Number(localId.split('_').at(-1)) + 1) }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  read.mockReset();
});

function pauseNextProof() {
  const entered = Promise.withResolvers<void>();
  const readResult = Promise.withResolvers<{ remoteId: string }>();
  read.mockImplementationOnce(() => {
    entered.resolve();
    return readResult.promise;
  });
  let metrics: Record<string, unknown> | undefined;
  const outcome = verifyPendingPollMaterialization(async (_name, task, receipt) => {
    metrics = receipt;
    await task();
  }).then(
    () => null,
    (reason: unknown) => reason
  );
  return { entered: entered.promise, readResult, outcome, metrics: () => metrics };
}
const descriptors = () =>
  (['split', 'slice'] as const).map((key) => Object.getOwnPropertyDescriptor(String.prototype, key));
const valid = (metrics: Record<string, unknown> | undefined) =>
  completePendingPollMetrics([{ name: 'content-hermes-pending-poll-materialization', passed: true, metrics }]);

it.each([false, true])(
  'keeps unrelated string operations isolated during a journal read (failure=%s)',
  async (fail) => {
    const failure = new Error('journal read failed');
    const originals = descriptors();
    const proof = pauseNextProof();
    await proof.entered;
    const waiting = descriptors();
    let unrelatedError: unknown;
    try {
      'independent'.repeat(524_288).slice().split(' ');
    } catch (error) {
      unrelatedError = error;
    } finally {
      if (fail) proof.readResult.reject(failure);
      else proof.readResult.resolve({ remoteId: '1' });
    }
    const outcome = await proof.outcome;
    expect.soft(waiting).toEqual(originals);
    expect.soft(descriptors()).toEqual(originals);
    expect.soft(unrelatedError).toBeUndefined();
    expect(outcome).toBe(fail ? failure : null);
    if (!fail) expect(valid(proof.metrics())).toBe(true);
  }
);

it('isolates both completion orders of two proofs for every journal success/failure pair', async () => {
  const originals = descriptors();
  for (const firstToFinish of [0, 1]) {
    for (const firstFails of [false, true]) {
      for (const secondFails of [false, true]) {
        const a = pauseNextProof();
        await a.entered;
        const b = pauseNextProof();
        await b.entered;
        for (const index of [firstToFinish, 1 - firstToFinish]) {
          const proof = index === 0 ? a : b;
          const fail = index === 0 ? firstFails : secondFails;
          const error = new Error('injected journal failure');
          if (fail) proof.readResult.reject(error);
          else proof.readResult.resolve({ remoteId: '1' });
          expect(await proof.outcome).toBe(fail ? error : null);
          expect(descriptors()).toEqual(originals);
          if (!fail) expect(valid(proof.metrics())).toBe(true);
        }
      }
    }
  }
});

it.each(['parse', 'replace'] as const)(
  'detects excess %s work and restores the exact descriptors after failure',
  (phase) => {
    const content = 'a'.repeat(64);
    const originals = descriptors();
    const metrics = { splitInputChars: 0, sliceOutputChars: 0, descriptorsRestored: false };
    const prepare = observePendingPollText(metrics, phase === 'parse' ? content.length - 1 : content.length);
    const run = phase === 'parse' ? () => prepare(content) : () => prepare(content).replace(new Map());
    expect(run).toThrow('Pending poll body was repeatedly scanned/copied');
    expect(metrics.descriptorsRestored).toBe(true);
    expect(descriptors()).toEqual(originals);
  }
);

it('counts only the draft while a marker getter does other synchronous work', () => {
  const token = '<!-- wz:nodeseek-poll:poll_001 -->';
  const original = descriptors();
  const metrics = { splitInputChars: 0, sliceOutputChars: 0, descriptorsRestored: false };
  const text = observePendingPollText(metrics, token.length * 6)(token);
  const markers = new Map([['poll_001', 'nsapp://vote?id=1']]);
  let inside: ReturnType<typeof descriptors> | undefined;
  Object.defineProperty(markers, 'get', {
    get() {
      inside = descriptors();
      'independent'.repeat(4096).slice().split(' ');
      return Map.prototype.get;
    }
  });
  expect(text.replace(markers)).toBe('nsapp://vote?id=1');
  expect(inside).toEqual(original);
  expect(metrics.splitInputChars).toBe(token.length);
  expect(metrics.sliceOutputChars).toBeGreaterThanOrEqual(token.length * 2);
  expect(descriptors()).toEqual(original);
});

it('does not undo a third-party descriptor change made from a reentrant getter', () => {
  const token = '<!-- wz:nodeseek-poll:poll_001 -->';
  const metrics = { splitInputChars: 0, sliceOutputChars: 0, descriptorsRestored: false };
  const text = observePendingPollText(metrics, 1000)(token);
  const markers = new Map([['poll_001', 'marker']]);
  const original = Object.getOwnPropertyDescriptor(String.prototype, 'split')!;
  const replacement = { ...original, enumerable: !original.enumerable };
  Object.defineProperty(markers, 'get', {
    get() {
      // eslint-disable-next-line no-extend-native -- Simulate a third-party change inside the marker lookup.
      Object.defineProperty(String.prototype, 'split', replacement);
      throw new Error('getter failed');
    }
  });
  let actual;
  let failure;
  try {
    text.replace(markers);
  } catch (error) {
    failure = error;
    actual = Object.getOwnPropertyDescriptor(String.prototype, 'split');
  } finally {
    // eslint-disable-next-line no-extend-native -- Undo only this test's descriptor change.
    Object.defineProperty(String.prototype, 'split', original);
  }
  expect(failure).toMatchObject({ message: 'getter failed' });
  expect(actual).toEqual(replacement);
  expect(metrics.descriptorsRestored).toBe(false);
});
