import { focusManager } from '@tanstack/react-query';
import { holdNewTopicSubscription } from '@/platform/android/newTopicBackground';

const BACKGROUND_MS = 5 * 60_000;
type Poll =
  | { phase: 'foreground'; owner: AbortController }
  | { phase: 'background'; owner: AbortController; until: number; release: () => void };

export function followNewTopicFocus(
  start: (poll: { signal: AbortSignal; backgroundWindow: () => 'open' | 'expired' | undefined }) => void
) {
  let poll: Poll | undefined;
  function stop() {
    const previous = poll;
    poll = undefined;
    previous?.owner.abort();
    if (previous?.phase === 'background') previous.release();
  }
  function transition(focused: boolean) {
    if (focused) {
      if (poll?.phase === 'foreground') return;
      // Even a short background stay may have suspended the network.
      stop();
      const owner = new AbortController();
      poll = { phase: 'foreground', owner };
      start({
        signal: owner.signal,
        backgroundWindow: () => {
          if (poll?.phase !== 'background') return;
          return performance.now() < poll.until ? 'open' : 'expired';
        }
      });
    } else if (poll?.phase === 'foreground') {
      const { owner } = poll;
      const until = performance.now() + BACKGROUND_MS;
      const release = holdNewTopicSubscription(BACKGROUND_MS, () => {
        if (poll?.owner === owner) stop();
      });
      poll = { phase: 'background', owner, until, release };
    }
  }
  const unsubscribe = focusManager.subscribe(transition);
  transition(focusManager.isFocused());
  return () => {
    unsubscribe();
    stop();
  };
}
