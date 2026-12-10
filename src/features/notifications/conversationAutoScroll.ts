type ConversationAutoScrollController = {
  requestFollow: (contentKey: string) => (() => boolean) | null;
  cancelPendingFollow: () => void;
  userScrolled: () => void;
  viewportChanged: (distanceFromEnd: number) => void;
  reset: () => void;
  observesViewport: () => boolean;
};

// A viewport getter can reset observation before the admitted event finishes.
type ConversationFollowPhase = 'initial-following' | 'initial-reader-controlled' | 'following' | 'reader-controlled';

export function createConversationAutoScrollController(): ConversationAutoScrollController {
  let phase: ConversationFollowPhase = 'initial-following';
  let pendingFollow: object | null = null;
  const cancelPendingFollow = () => {
    pendingFollow = null;
  };

  return {
    requestFollow(contentKey) {
      if (!contentKey || (phase !== 'initial-following' && phase !== 'following')) return null;
      const request = {};
      pendingFollow = request;
      return () => {
        if (pendingFollow !== request) return false;
        cancelPendingFollow();
        return true;
      };
    },
    cancelPendingFollow,
    userScrolled() {
      cancelPendingFollow();
      phase = 'reader-controlled';
    },
    viewportChanged(distanceFromEnd) {
      const away = distanceFromEnd > 80;
      if (away) cancelPendingFollow();
      const observing = phase === 'following' || phase === 'reader-controlled';
      phase = away
        ? observing
          ? 'reader-controlled'
          : 'initial-reader-controlled'
        : observing
          ? 'following'
          : 'initial-following';
    },
    reset() {
      cancelPendingFollow();
      phase = 'initial-following';
    },
    observesViewport() {
      return phase === 'following' || phase === 'reader-controlled';
    }
  };
}
