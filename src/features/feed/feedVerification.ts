import type { FeedCursor, Source } from '@/domain/forum/models';
import type { PagePosition } from '@/domain/forum/pagination';

export type FeedChallenge = {
  source: Source;
  message: string;
  next?: PagePosition<FeedCursor>;
  categories?: true;
};

type Verification =
  | { phase: 'eligible'; scope: string; challenge?: FeedChallenge }
  | { phase: 'presented'; scope: string; challenge: FeedChallenge; group: object };

export function createFeedVerification(onChange: () => void) {
  let current: Verification | undefined;
  function replace(next?: Verification) {
    current = next;
    onChange();
  }
  return {
    blocked(scope: string) {
      return current?.scope === scope ? current.challenge : undefined;
    },
    reset(scope: string, retained?: FeedChallenge) {
      replace({ phase: 'eligible', scope, challenge: retained });
    },
    show(scope: string, challenge: FeedChallenge, explicit: boolean) {
      if (current?.scope === scope && current.phase === 'presented') {
        if (!explicit) return;
        return current.group;
      }
      const group = {};
      replace({ phase: 'presented', scope, challenge, group });
      return group;
    },
    owns(group: object) {
      return current?.phase === 'presented' && current.group === group;
    },
    leaveUnless(scope: string) {
      if (current && current.scope !== scope) replace();
    }
  };
}
