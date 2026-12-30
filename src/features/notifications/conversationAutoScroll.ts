type ConversationAutoScrollController = {
  requestFollow: (contentKey: string) => (() => boolean) | null;
  cancelPendingFollow: () => void;
  userScrolled: () => void;
  viewportChanged: (distanceFromEnd: number) => boolean;
  reset: () => void;
};

type ConversationFollowPhase = 'initial-following' | 'following' | 'reader-controlled';

export function createConversationAutoScrollController(): ConversationAutoScrollController {
  let phase: ConversationFollowPhase = 'initial-following';
  let pendingFollow: object | null = null;
  const cancelPendingFollow = () => {
    pendingFollow = null;
  };

  return {
    requestFollow(contentKey) {
      if (!contentKey || phase === 'reader-controlled') return null;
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
      if (phase === 'initial-following') return false;
      const away = distanceFromEnd > 80;
      if (away) cancelPendingFollow();
      phase = away ? 'reader-controlled' : 'following';
      return away;
    },
    reset() {
      cancelPendingFollow();
      phase = 'initial-following';
    }
  };
}
