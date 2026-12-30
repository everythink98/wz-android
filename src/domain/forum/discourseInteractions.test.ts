import { describe, expect, it } from 'vitest';
import { discourseBoostStats, discourseReactionPreview } from './discourseInteractions';

describe('Discourse boost limits', () => {
  it('preserves likes supplied without a reaction breakdown', () => {
    const post = { likeCount: 6, liked: false };
    expect(discourseReactionPreview(post, 'heart', 'heart')).toMatchObject({
      likeCount: 7,
      reactionSummary: [{ id: 'heart', count: 7 }]
    });
    expect(discourseReactionPreview({ ...post, liked: true }, 'heart', 'heart')).toMatchObject({
      likeCount: 5,
      reactionSummary: [{ id: 'heart', count: 5 }]
    });
    expect(discourseReactionPreview(post, 'laughing', 'heart')).toMatchObject({
      likeCount: 6,
      reactionSummary: [
        { id: 'heart', count: 6 },
        { id: 'laughing', count: 1 }
      ]
    });
  });
  it('switches a single current reaction and cancels only the selected reaction', () => {
    const post = { currentUserReaction: { id: 'heart', canUndo: true }, reactionSummary: [{ id: 'heart', count: 2 }] };
    const switched = discourseReactionPreview(post, 'bili_057', 'heart');
    expect(switched).toMatchObject({
      currentUserReaction: { id: 'bili_057', canUndo: true },
      reactionSummary: [
        { id: 'heart', count: 1 },
        { id: 'bili_057', count: 1 }
      ],
      liked: false
    });
    expect(discourseReactionPreview({ ...post, ...switched }, 'bili_057', 'heart')).toMatchObject({
      currentUserReaction: null,
      reactionSummary: [{ id: 'heart', count: 1 }]
    });
  });
  it('counts complete catalog entries and leaves unknown tones as text', () => {
    const emojis = { heart: 'h', piñata: 'p', türkiye: 't', '+1:t3': 'tone' };
    expect(discourseBoostStats(':piñata::türkiye::+1:t3:', emojis)).toEqual({ length: 3, emojiCount: 3, valid: true });
    for (const token of [':heart:t9:', ':heart:t3:', ':+1:'])
      expect(discourseBoostStats(token, emojis)).toEqual({ length: token.length, emojiCount: 0, valid: true });
    expect(discourseBoostStats('1'.padEnd(1000), emojis).valid).toBe(true);
    expect(discourseBoostStats('1'.padEnd(1001), emojis).valid).toBe(false);
  });

  it('counts custom emoji shortcodes and Unicode clusters as visible characters', () => {
    const emojis = { bili_057: '/emoji/bili_057.png' };
    expect(discourseBoostStats('前排 :bili_057: 👨‍👩‍👧‍👦 👍🏽 🇨🇳', emojis)).toEqual({
      length: 10,
      emojiCount: 4,
      valid: true
    });
    expect(discourseBoostStats('e\u0301'.repeat(16), emojis)).toEqual({ length: 16, emojiCount: 0, valid: true });
    expect(discourseBoostStats('好'.repeat(17), emojis).valid).toBe(false);
    expect(discourseBoostStats(':bili_057:'.repeat(6), emojis).valid).toBe(false);
    expect(discourseBoostStats('   ', emojis).valid).toBe(false);
    expect(discourseBoostStats(':unknown:', emojis).length).toBe(9);
    expect(discourseBoostStats(':constructor:', emojis).emojiCount).toBe(0);
  });
});
