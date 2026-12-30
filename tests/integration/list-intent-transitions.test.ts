import { describe, expect, it } from 'vitest';
import { createFeedRefreshIntent } from '@/features/feed/feedRefreshIntent';
import { createUserListInteraction } from '@/features/user/userListInteraction';

describe('list intent transitions', () => {
  it('allows one automatic page per drag even when a previous scroll reset finishes late', () => {
    const list = createUserListInteraction();
    expect(list.consumePage()).toBe(false);
    list.requestReset();
    list.dragged();
    list.resetCompleted();
    expect(list.needsReset).toBe(false);
    expect(list.consumePage()).toBe(true);
    expect(list.consumePage()).toBe(false);
    list.dragged();
    list.disarm();
    expect(list.consumePage()).toBe(false);
  });

  it('cancels pending pagination on reset and keeps the reset pending until completion', () => {
    const list = createUserListInteraction();
    list.dragged();
    list.requestReset();
    expect(list.consumePage()).toBe(false);
    list.disarm();
    expect(list.needsReset).toBe(true);
    list.resetCompleted();
    expect(list.needsReset).toBe(false);
  });

  it('ignores a late refresh after replacement or invalidation', () => {
    const refresh = createFeedRefreshIntent();
    const previous = refresh.begin();
    const current = refresh.begin();
    refresh.finished(previous);
    expect(refresh.refreshing).toBe(true);
    expect(refresh.owns(previous)).toBe(false);
    expect(refresh.owns(current)).toBe(true);
    refresh.invalidate();
    expect(refresh.owns(current)).toBe(false);
    expect(refresh.refreshing).toBe(false);
    const next = refresh.begin();
    refresh.finished(current);
    expect(refresh.owns(next)).toBe(true);
    refresh.finished(next);
    expect(refresh.refreshing).toBe(false);
  });
});
