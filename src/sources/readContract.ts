import type { TopicExtrasTarget } from '@/domain/forum/models';

export const AGGREGATE_SOURCE_BUDGET_MS = 5_000;

// A new opening owns its lookups even when it lists exactly the same poll IDs.
let openingSequence = 0;
export function deferOpening(target: TopicExtrasTarget) {
  return { pendingOpening: { readId: ++openingSequence, target } };
}

export type TopicRecovery = {
  retainResponse: () => boolean;
  canRetryInterruption: (error: unknown) => boolean;
};
