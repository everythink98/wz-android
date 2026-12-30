import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { verifyPendingPollMaterialization } from '../../dev/review-remediation-proof/pendingPollProof';
import { completePendingPollMetrics } from '../../scripts/review-content-chain-metrics.mjs';
import { createContentWorkSample, measureContentWork } from '../../dev/review-remediation-proof/contentChainProof';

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
  (['split', 'slice', 'indexOf', 'lastIndexOf'] as const).map((key) =>
    Object.getOwnPropertyDescriptor(String.prototype, key)
  );
const valid = (metrics: Record<string, unknown> | undefined) =>
  completePendingPollMetrics([{ name: 'content-hermes-pending-poll-materialization', passed: true, metrics }]);

it.each([false, true])(
  'restores string observers before overlapping journal reads (first fails=%s)',
  async (firstFails) => {
    const originals = descriptors();
    const a = pauseNextProof();
    await a.entered;
    const b = pauseNextProof();
    await b.entered;
    expect.soft(descriptors()).toEqual(originals);
    expect.soft(() => 'independent'.repeat(524_288).slice().split(' ')).not.toThrow();
    for (const proof of firstFails ? [a, b] : [b, a]) {
      const failure = new Error('journal read failed');
      if (proof === a) proof.readResult.reject(failure);
      else proof.readResult.resolve({ remoteId: '1' });
      expect.soft(await proof.outcome).toBe(proof === a ? failure : null);
      expect.soft(descriptors()).toEqual(originals);
    }
    expect(valid(b.metrics())).toBe(true);
    expect(b.metrics()?.textWorkChars).toBeLessThan(524_288 * 6);
  }
);

it('accepts one forward scan but catches a full search for each poll', () => {
  const tokens = Array.from({ length: 20 }, (_, index) => 'token_' + String(index).padStart(2, '0'));
  const text = 'x'.repeat(1024) + tokens.join(' ');
  const inspect = (restart: boolean) => {
    const sample = { ...createContentWorkSample('poll-draft', tokens.length, text), searchChars: 0 };
    const offsets = measureContentWork(sample, () => {
      let start = 0;
      return tokens.map((token) => {
        const index = text.indexOf(token, restart ? 0 : start);
        start = index + token.length;
        return index;
      });
    });
    return { offsets, work: sample.searchChars };
  };
  const once = inspect(false);
  const repeated = inspect(true);
  expect(repeated.offsets).toEqual(once.offsets);
  expect(once.work).toBeLessThan(text.length * 6 + 10_000);
  expect(repeated.work).toBeGreaterThan(text.length * 6 + 10_000);
});
