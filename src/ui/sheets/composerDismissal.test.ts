import { describe, expect, it, vi } from 'vitest';
import { createComposerDismissal } from './composerDismissal';

describe('composer dismissal after a failed snapshot', () => {
  it.each(['confirmed-draft', 'edited-confirmed', 'edited-close', 'resume', 'leave-route'] as const)(
    'settles a queued review after %s',
    async (outcome) => {
      const dismissal = createComposerDismissal();
      const capture = Promise.withResolvers<void>();
      const review = vi.fn();
      const close = vi.fn();
      dismissal.close(() => capture.promise, close);
      dismissal.back(review);
      capture.reject(new Error('snapshot failed'));
      await capture.promise.catch(() => {});
      expect(dismissal.snapshot().kind).toBe('failed');
      expect(close).not.toHaveBeenCalled();
      if (outcome === 'edited-confirmed' || outcome === 'edited-close') dismissal.edited();
      if (outcome === 'resume') dismissal.open(true, () => {});
      if (outcome === 'leave-route') dismissal.leaveRoute();
      const useConfirmedDraft = outcome === 'confirmed-draft' || outcome === 'edited-confirmed';
      dismissal.close(undefined, close, useConfirmedDraft);
      expect(close).toHaveBeenCalledOnce();
      expect(review).not.toHaveBeenCalled();
      dismissal.committedClosed();
      dismissal.committedClosed();
      expect(review).toHaveBeenCalledTimes(useConfirmedDraft ? 1 : 0);
    }
  );
});
