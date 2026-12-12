import { check } from '../proofCheck';
import { observePendingPollText } from '../../tests/helpers/pendingPollTextWork';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  MAX_COMPOSER_MARKDOWN_LENGTH,
  MAX_COMPOSER_POLL_COUNT,
  nodeSeekPendingPollToken,
  normalizePendingNodeSeekPoll
} from '@/domain/forum/structuredComposer';
import { saveNodeSeekPollJournalEntry } from '@/platform/persistence/nodeSeekPollJournal';
import { materializePendingNodeSeekPolls } from '@/sources/pendingNodeSeekPolls';

export async function verifyPendingPollMaterialization(
  run: (name: string, task: () => Promise<void>, metrics?: Record<string, unknown>) => Promise<void>
) {
  const metrics = {
    inputChars: MAX_COMPOSER_MARKDOWN_LENGTH,
    pollCount: MAX_COMPOSER_POLL_COUNT,
    splitInputChars: 0,
    sliceOutputChars: 0,
    guards: 0,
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
      const expected =
        prefix +
        [...polls]
          .reverse()
          .map((_, index) => `nsapp://vote?id=${polls.length - index}`)
          .join('\n') +
        suffix;
      const prepareText = observePendingPollText(metrics, content.length * 6 + 10_000);
      const started = performance.now();
      let output: string;
      try {
        output = await materializePendingNodeSeekPolls(
          {
            content,
            polls,
            identityKey,
            assertCurrent() {
              metrics.guards++;
              check(identityKey.startsWith('nodeseek:review-pending-'), 'Fixture identity changed');
            },
            confirmReplacement: async () => {
              throw new Error('Known poll requested replacement confirmation');
            },
            createPoll: async () => {
              metrics.creates++;
              throw new Error('Remote creation denied by isolated proof');
            },
            notify: (message) => {
              throw new Error(message);
            }
          },
          prepareText
        );
      } finally {
        metrics.operationMs = performance.now() - started;
      }
      check(output === expected, 'Materialization changed ordinary body, code, media or marker order');
      check(output.endsWith('nsapp://vote?id=1\nafter\n'), 'Last marker or trailing body changed');
      check((output.match(/nsapp:\/\/vote\?id=\d+/g) || []).length === polls.length, 'Remote marker count changed');
      check(!output.includes('<!-- wz:nodeseek-poll:'), 'A local pending token survived');
      check(
        metrics.creates === 0 && metrics.guards === polls.length * 5,
        'Known-poll identity guards or no-create path changed'
      );
      check(metrics.descriptorsRestored, 'Native string descriptors changed during the proof');
      metrics.outputVerified = true;
    },
    metrics
  );
}
