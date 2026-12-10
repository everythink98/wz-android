import { describe, expect, it } from 'vitest';

import { canToggleDiscourseLike } from '@/domain/forum/discourseReactions';

it('respects a custom reaction undo restriction even when likes are synchronized', () => {
  expect(
    canToggleDiscourseLike({ liked: true, canLike: true, currentUserReaction: { id: 'bili_057', canUndo: false } })
  ).toBe(false);
  expect(canToggleDiscourseLike({ liked: false, currentUserReaction: { id: 'bili_057', canUndo: true } })).toBe(true);
});

describe('portable Discourse permissions', () => {
  it('fails closed when like permission is missing', () => {
    expect(canToggleDiscourseLike(undefined)).toBe(false);
    expect(canToggleDiscourseLike({})).toBe(false);
    expect(canToggleDiscourseLike({ canLike: false })).toBe(false);
    expect(canToggleDiscourseLike({ canLike: true })).toBe(true);
  });

  it('respects core like undo permission when currentUserReaction is absent (P3-LD-1)', () => {
    expect(canToggleDiscourseLike({ liked: true, canLike: true })).toBe(true);
    expect(canToggleDiscourseLike({ liked: true, canLike: false })).toBe(false);
    expect(canToggleDiscourseLike({ liked: true })).toBe(false);
  });
});
