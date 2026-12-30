import { check } from '../proofCheck';
import { createContentWorkSample, measureContentWork } from './contentChainProof';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  MAX_COMPOSER_MARKDOWN_LENGTH,
  MAX_COMPOSER_POLL_COUNT,
  nodeSeekPendingPollToken,
  normalizePendingNodeSeekPoll
} from '@/domain/forum/structuredComposer';
import { saveNodeSeekPollJournalEntry } from '@/platform/persistence/nodeSeekPollJournal';
import { materializePendingNodeSeekPolls, preparePendingPollText } from '@/sources/pendingNodeSeekPolls';

export async function verifyPendingPollMaterialization(
  run: (name: string, task: () => Promise<void>, metrics?: Record<string, unknown>) => Promise<void>
) {
  const metrics = {
    inputChars: MAX_COMPOSER_MARKDOWN_LENGTH,
    pollCount: MAX_COMPOSER_POLL_COUNT,
    textWorkChars: 0,
    staleBlocked: false,
    creates: 0,
    operationMs: 0,
    outputVerified: false,
    descriptorsRestored: false
  };
  await run(
    'content-hermes-pending-poll-materialization',
    async () => {
      check('HermesInternal' in globalThis, 'Pending poll proof requires Hermes');
      check(
        (await AsyncStorage.getItem('reader-storage-proof-owner')) === 'isolated',
        'Refusing unowned journal storage'
      );
      // The isolated runner checkpoints composer-journal.db and its WAL/SHM before this fixture writes.
      const identityKey = `nodeseek:review-pending-${Date.now()}-${Math.random().toString(16).slice(2)}`;
      const polls = Array.from({ length: MAX_COMPOSER_POLL_COUNT }, (_, index) =>
        normalizePendingNodeSeekPoll({
          localId: `proof_poll_${String(index).padStart(8, '0')}`,
          title: `Question ${index}`,
          options: ['A', 'B'],
          multiple: false,
          isPublic: false
        })
      );
      for (const [index, poll] of polls.entries()) {
        await saveNodeSeekPollJournalEntry(identityKey, {
          localId: poll.localId,
          fingerprint: poll.fingerprint,
          remoteId: String(index + 1)
        });
      }
      const tokens = [...polls]
        .reverse()
        .map((poll) => nodeSeekPendingPollToken(poll.localId))
        .join('\n');
      const controls = 'before\n<img src="/safe.png">\n```text\nordinary code\n```\n';
      const suffix = '\nafter\n';
      const prefix =
        controls +
        'x'.repeat(MAX_COMPOSER_MARKDOWN_LENGTH - controls.length - tokens.length - suffix.length - 1) +
        '\n';
      const content = prefix + tokens + suffix;
      const expected = prefix + polls.map((_, index) => `nsapp://vote?id=${polls.length - index}`).join('\n') + suffix;
      const sample = { ...createContentWorkSample('poll-draft', polls.length, content), searchChars: 0 };
      // Keep native observers inside the synchronous partition, outside Markdown parsing and journal I/O.
      const draft = measureContentWork(sample, () => preparePendingPollText(content));
      check(draft?.slots.size === polls.length, 'Missing draft slots');
      metrics.textWorkChars =
        sample.searchChars + sample.sliceOutputChars + sample.regexInputWork + sample.replaceInputChars;
      metrics.descriptorsRestored = sample.descriptorsRestored;
      check(metrics.textWorkChars <= content.length * 6 + 10_000, 'Pending poll body was repeatedly scanned/copied');
      const started = performance.now();
      let output: string;
      let current = true;
      const stale = new Error('Poll owner changed');
      const options = {
        identityKey,
        assertCurrent() {
          if (!current) throw stale;
        },
        confirmReplacement: async () => {
          throw new Error('Known poll requested replacement confirmation');
        },
        createPoll: async () => {
          metrics.creates++;
          throw new Error('Remote creation denied by isolated proof');
        },
        notify: (message: string) => {
          throw new Error(message);
        }
      };
      try {
        output = await materializePendingNodeSeekPolls({ ...options, content, polls });
      } finally {
        metrics.operationMs = performance.now() - started;
      }
      check(output === expected, 'Materialization changed ordinary body, code, media or marker order');
      const pending = materializePendingNodeSeekPolls({
        ...options,
        content: nodeSeekPendingPollToken(polls[0].localId),
        polls: [polls[0]]
      });
      current = false;
      metrics.staleBlocked = await pending.then(
        () => false,
        (error: unknown) => error === stale
      );
      check(metrics.staleBlocked && metrics.creates === 0, 'A changed owner or duplicate poll was admitted');
      check(metrics.descriptorsRestored, 'Native string descriptors changed during the proof');
      metrics.outputVerified = true;
    },
    metrics
  );
}
