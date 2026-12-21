import assert from 'node:assert/strict';
import { describe, expect, it } from 'vitest';
import type { Source } from '@/domain/forum/sourceCatalog';
import {
  applyContentSourceEdit,
  commitContentSources,
  defaultContentSourcePreferences,
  normalizeContentSourcePreferences,
  projectContentSourcePreferences,
  projectReaderSources
} from './contentSourcePreferences';

describe('content source preferences', () => {
  it('keeps restored access independent of preview order and never authorizes missing sources', () => {
    const preview = defaultContentSourcePreferences();
    expect(projectReaderSources(preview, undefined)).toMatchObject({
      hasCommittedSourceSettings: false,
      visibleContentSources: [],
      visibleSessionSources: [],
      visibleNotificationSources: [],
      persistedNotificationAccess: { enabled: [] }
    });
    const saved = commitContentSources([{ source: 'nodeseek', enabled: true }]);
    const projected = projectReaderSources(preview, saved);
    expect(projected.visibleNotificationSources).toContain('linuxdo');
    expect(projected.persistedNotificationAccess.enabled).toEqual(['nodeseek']);
    const initial = commitContentSources(preview);
    const reversed = [...preview].reverse();
    const reordered = commitContentSources(reversed, initial);
    expect(reordered).toEqual(initial);
    expect(projectReaderSources(reversed, reordered).visibleContentSources).toEqual(
      reversed.map(({ source }) => source)
    );
  });

  it('preserves source membership, flags and relative order for every four-source edit', () => {
    const permutations = (sources: Source[]): Source[][] =>
      sources.length === 0
        ? [[]]
        : sources.flatMap((first) =>
            permutations(sources.filter((source) => source !== first)).map((tail) => [first, ...tail])
          );
    const orders = permutations(['linuxdo', 'nodeseek', 'v2ex', 'yaohuo']);
    for (const order of orders) {
      for (let mask = 0; mask < 2 ** order.length; mask++) {
        const before = order.map((source, index) => Object.freeze({ source, enabled: Boolean(mask & (1 << index)) }));
        Object.freeze(before);
        for (const [index, entry] of before.entries()) {
          const { source } = entry;
          for (const enabled of [false, true]) {
            const after = applyContentSourceEdit(before, { kind: 'set-source-enabled', source, enabled });
            assert.deepEqual(
              after,
              before.map((item) => (item.source === source ? { source, enabled } : item))
            );
            if (enabled === entry.enabled) assert.equal(after, before);
          }
          const checkMove = (after: typeof before, targetIndex: number) => {
            assert.equal(after.length, before.length);
            if (!before[targetIndex] || targetIndex === index) {
              assert.equal(after, before);
            } else {
              assert.equal(after[targetIndex], entry);
              assert.deepEqual(
                after.filter((item) => item !== entry),
                before.filter((item) => item !== entry)
              );
            }
          };
          for (const offset of [-1, 1] as const) {
            checkMove(applyContentSourceEdit(before, { kind: 'move-source', source, offset }), index + offset);
          }
          for (const [targetIndex, target] of order.entries()) {
            for (const fromOrder of orders) {
              const after = applyContentSourceEdit(before, {
                kind: 'drop-source',
                source,
                target,
                fromOrder: [...fromOrder]
              });
              if (fromOrder === order) checkMove(after, targetIndex);
              else assert.equal(after, before);
            }
          }
        }
      }
    }
  });

  it('uses the current home order with every source enabled by default', () => {
    const preferences = defaultContentSourcePreferences();
    expect(preferences).toEqual([
      { source: 'v2ex', enabled: true },
      { source: 'linuxdo', enabled: true },
      { source: 'nodeseek', enabled: true },
      { source: 'yaohuo', enabled: true }
    ]);
    expect(preferences.map((preference) => preference.source)).toEqual(['v2ex', 'linuxdo', 'nodeseek', 'yaohuo']);
    expect(preferences.every((preference) => preference.enabled)).toBe(true);
  });

  it('drops invalid entries, keeps each source first valid value, and adds missing defaults', () => {
    expect(
      normalizeContentSourcePreferences([
        { source: 'unknown', enabled: true },
        { source: 'toString', enabled: true },
        { source: 'v2ex', enabled: 'true' },
        { source: 'v2ex', enabled: false },
        { source: 'v2ex', enabled: true },
        { source: 'linuxdo', enabled: true }
      ])
    ).toEqual([
      { source: 'v2ex', enabled: false },
      { source: 'linuxdo', enabled: true },
      { source: 'nodeseek', enabled: true },
      { source: 'yaohuo', enabled: true }
    ]);
  });

  it('projects enabled sources into ordered Catalog capability subsets', () => {
    expect(
      projectContentSourcePreferences([
        { source: 'linuxdo', enabled: true },
        { source: 'v2ex', enabled: true },
        { source: 'yaohuo', enabled: true },
        { source: 'linuxdo', enabled: false },
        { source: 'nodeseek', enabled: true }
      ])
    ).toEqual({
      orderedSources: ['linuxdo', 'v2ex', 'yaohuo', 'nodeseek'],
      enabledSources: ['linuxdo', 'v2ex', 'yaohuo', 'nodeseek'],
      sessionSources: ['linuxdo', 'yaohuo', 'nodeseek'],
      notificationSources: ['linuxdo', 'yaohuo', 'nodeseek']
    });
  });

  it('supports an all-disabled selection', () => {
    expect(
      projectContentSourcePreferences(
        defaultContentSourcePreferences().map((preference) => ({ ...preference, enabled: false }))
      )
    ).toEqual({
      orderedSources: ['v2ex', 'linuxdo', 'nodeseek', 'yaohuo'],
      enabledSources: [],
      sessionSources: [],
      notificationSources: []
    });
  });

  it('projects no source capabilities before persisted preferences settle', () => {
    expect(projectContentSourcePreferences(undefined, false)).toEqual({
      orderedSources: [],
      enabledSources: [],
      sessionSources: [],
      notificationSources: []
    });
  });

  it('preserves enabled membership when only preference order changes', () => {
    const sourceSet = [
      { source: 'v2ex', enabled: true },
      { source: 'linuxdo', enabled: false },
      { source: 'nodeseek', enabled: true },
      { source: 'yaohuo', enabled: true },
      { source: 'linuxdo', enabled: false }
    ];

    expect(new Set(projectContentSourcePreferences(sourceSet).enabledSources)).toEqual(
      new Set(['nodeseek', 'v2ex', 'yaohuo'])
    );
    expect(new Set(projectContentSourcePreferences([...sourceSet].reverse()).enabledSources)).toEqual(
      new Set(['nodeseek', 'v2ex', 'yaohuo'])
    );
  });
});
