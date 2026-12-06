import { describe, expect, it, vi } from 'vitest';
import { applyReaderChange, createEmptyReaderState, projectReaderCommand } from '@/domain/reader/readerRecordState';
import type { Topic } from '@/domain/forum/models';
import { createReaderCommandQueue } from './readerCommandQueue';
vi.mock('@/platform/storage/readerDataStore', () => ({ loadReaderState: vi.fn() }));
import { loadInitialReaderData } from './useReaderRuntime';
const topic: Topic = {
  source: 'nodeseek',
  id: '1',
  title: 'Topic',
  author: 'alice',
  url: 'https://www.nodeseek.com/post-1-1',
  createdAt: '2026-01-01T00:00:00Z'
};

describe('reader runtime state projection', () => {
  it('counts only committed disable edges while any two consecutive source edits settle or roll back', () => {
    const writes = [false, true].flatMap((enabled) => [false, true].map((succeeds) => ({ enabled, succeeds })));
    const source = 'nodeseek';
    const settings = (enabled: boolean) => {
      const defaults = createEmptyReaderState().settings;
      return {
        ...defaults,
        contentSources: defaults.contentSources.map((preference) =>
          preference.source === source ? { ...preference, enabled } : preference
        )
      };
    };
    for (const initial of [false, true]) {
      for (const first of writes) {
        for (const second of writes) {
          const queue = createReaderCommandQueue();
          queue.restored({ ...createEmptyReaderState(), settings: settings(initial) }, 'ready');
          let committed = initial;
          let disables = Number(!initial);
          const check = (projected: boolean) => {
            const { data, committedContentSources } = queue.snapshot;
            expect(data.settings.contentSources.find((p) => p.source === source)?.enabled).toBe(projected);
            expect(committedContentSources.preferences.find((p) => p.source === source)?.enabled).toBe(committed);
            expect(committedContentSources.disableCounts[source] ?? 0).toBe(disables);
          };
          const operations = [first, second].map(({ enabled }) =>
            queue.enqueue({ type: 'settings', patch: { kind: 'set-source-enabled', source, enabled } })
          );
          check(second.enabled);
          for (const [index, { enabled, succeeds }] of [first, second].entries()) {
            if (succeeds) {
              if (committed && !enabled) disables++;
              committed = enabled;
              queue.settled(operations[index]!, {
                membership: [],
                counts: {},
                changed: [],
                settings: settings(enabled)
              });
            } else {
              queue.settled(operations[index]!);
            }
            check(index === 0 ? second.enabled : committed);
          }
        }
      }
    }
  });

  it('keeps key references when committed visits only update an existing record', () => {
    const current = projectReaderCommand(createEmptyReaderState(), { type: 'visit', topic, at: topic.createdAt });
    const next = applyReaderChange(current, {
      membership: [{ collection: 'history', key: 'nodeseek:1', present: true }],
      counts: { history: 1 }
    });
    expect(next).toBe(current);
  });
  it('absolute favorite intent is idempotent during optimistic rebase', () => {
    const command = { type: 'favorite' as const, topic, enabled: true, at: topic.createdAt };
    const once = projectReaderCommand(createEmptyReaderState(), command);
    expect(projectReaderCommand(once, command)).toBe(once);
    expect(once.counts.favorites).toBe(1);
  });
  it('changes only the affected membership and deduplicates batch removal', () => {
    const current = projectReaderCommand(createEmptyReaderState(), {
      type: 'favorite',
      topic,
      enabled: true,
      at: topic.createdAt
    });
    const next = projectReaderCommand(current, {
      type: 'delete',
      collection: 'favorites',
      keys: ['nodeseek:1', 'nodeseek:1'],
      at: topic.createdAt
    });
    expect(next.counts.favorites).toBe(0);
    expect(next.history).toBe(current.history);
  });
  it('validates settings while preserving all record memberships', () => {
    const current = createEmptyReaderState();
    const next = projectReaderCommand(current, { type: 'settings', patch: { fontScale: 100, theme: 'dark' } });
    expect(next.settings.fontScale).toBe(1.4);
    expect(next.settings.theme).toBe('dark');
    expect(next.history).toBe(current.history);
    expect(next.favorites).toBe(current.favorites);
  });
  it('unchanged settings preserve the current state', () => {
    const current = createEmptyReaderState();
    expect(projectReaderCommand(current, { type: 'settings', patch: { theme: current.settings.theme } })).toBe(current);
  });
  it('enters existing recovery mode when local restore fails', async () => {
    const notify = vi.fn(),
      onLoaded = vi.fn();
    await loadInitialReaderData({
      isActive: () => true,
      load: async () => {
        throw new Error('storage failed');
      },
      notify,
      onLoaded
    });
    expect(onLoaded).toHaveBeenCalledWith(createEmptyReaderState(), 'recovery');
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('恢复模式'));
  });
  it('discards late load success and failure after unmount', async () => {
    const notify = vi.fn(),
      onLoaded = vi.fn();
    await loadInitialReaderData({
      isActive: () => false,
      load: async () => createEmptyReaderState(),
      notify,
      onLoaded
    });
    await loadInitialReaderData({
      isActive: () => false,
      load: async () => {
        throw new Error('late');
      },
      notify,
      onLoaded
    });
    expect(onLoaded).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });
});
