import { describe, expect, it } from 'vitest';
import * as contentTags from './contentTags';

describe('canonical forum content placeholder tags', () => {
  it('defines unique lowercase forum-* placeholder tag names across all content domains', () => {
    const values = Object.values(contentTags);
    expect(new Set(values).size).toBe(values.length);
    for (const tag of values) {
      expect(tag).toMatch(/^forum-[a-z]+(?:-[a-z]+)*$/);
    }
  });
});
