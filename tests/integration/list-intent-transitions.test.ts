import { describe, expect, it } from 'vitest';
import { createFeedRefreshIntent } from '@/features/feed/feedRefreshIntent';
import { createSearchRecoveryOwner } from '@/features/search/searchRecoveryOwner';
import { createUserListInteraction } from '@/features/user/userListInteraction';

describe('list intent transitions', () => {
  it('consumes pagination only on a user drag and preserves an outstanding scroll reset', () => {
    const transitions = {
      resting: ['reset-pending', 'resting', 'auto-page-armed', 'resting', 'resting'],
      'reset-pending': ['reset-pending', 'resting', 'auto-page-armed', 'reset-pending', 'reset-pending'],
      'auto-page-armed': ['reset-pending', 'auto-page-armed', 'auto-page-armed', 'resting', 'resting']
    } as const;
    const actions = ['requestReset', 'resetCompleted', 'dragged', 'disarm', 'consumePage'] as const;
    for (const initial of ['resting', 'reset-pending', 'auto-page-armed'] as const) {
      for (const [index, action] of actions.entries()) {
        const list = createUserListInteraction();
        if (initial === 'reset-pending') list.requestReset();
        if (initial === 'auto-page-armed') list.dragged();
        const result = list[action]();
        const expected = transitions[initial][index];
        if (action === 'consumePage') expect(result).toBe(initial === 'auto-page-armed');
        expect(list.needsReset).toBe(expected === 'reset-pending');
        expect(list.consumePage()).toBe(expected === 'auto-page-armed');
        expect(list.consumePage()).toBe(false);
      }
    }
  });

  it('allows only the current refresh token to close the feed spinner across both reachable states', () => {
    for (const active of [true, false]) {
      for (const action of ['begin', 'finish-current', 'finish-old', 'invalidate'] as const) {
        const refresh = createFeedRefreshIntent();
        const old = refresh.begin();
        const current = refresh.begin();
        if (!active) refresh.invalidate();
        const replacement = action === 'begin' ? refresh.begin() : null;
        if (action === 'finish-current') refresh.finished(current);
        if (action === 'finish-old') refresh.finished(old);
        if (action === 'invalidate') refresh.invalidate();
        const expected = replacement ?? (active && action === 'finish-old' ? current : null);
        expect(refresh.refreshing).toBe(Boolean(expected));
        expect(refresh.owns(old)).toBe(false);
        expect(refresh.owns(current)).toBe(expected === current);
        if (replacement) expect(refresh.owns(replacement)).toBe(true);
      }
    }
  });

  it('retires search recovery when leaving a scope and when submitting again in the same scope', () => {
    for (const other of [null, 'other-scope']) {
      const recovery = createSearchRecoveryOwner();
      recovery.observe('original-scope');
      const first = recovery.capture();
      recovery.observe(other);
      recovery.observe('original-scope');
      expect(recovery.current(first)).toBe(false);
      const second = recovery.capture();
      expect(recovery.current(second)).toBe(true);
      recovery.newIntent('submit', 'yaohuo');
      expect(recovery.current(second)).toBe(false);
    }
  });
});
