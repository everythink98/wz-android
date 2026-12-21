import { describe, expect, it, vi } from 'vitest';
import { applyReaderChange, createEmptyReaderState, projectReaderCommand } from '@/domain/reader/readerRecordState';
import type { Topic } from '@/domain/forum/models';
import { createReaderCommandQueue } from './readerCommandQueue';
vi.mock('@/platform/storage/readerDataStore', () => ({ loadReaderState: vi.fn() }));
import { loadInitialReaderData } from './useReaderRuntime';
import { createTestTopic } from '../../tests/helpers/topicFixtures';
const topic: Topic = createTestTopic('nodeseek', '1', { title: 'Topic', createdAt: '2026-01-01T00:00:00Z' });

const at = topic.createdAt;
const visit = (id: string) => ({ type: 'visit' as const, topic: { ...topic, id }, at });
const favorite = () => ({ type: 'favorite' as const, topic, enabled: true, at });

describe('reader runtime state projection', () => {
  it('withholds source access during recovery and after a late commit reaches frozen storage', () => {
    const queue = createReaderCommandQueue();
    const initial = createEmptyReaderState();
    expect(queue.snapshot.committedContentSources).toBeUndefined();
    queue.restored(initial, 'recovery');
    expect(queue.snapshot.committedContentSources).toBeUndefined();
    queue.restored(initial, 'ready');
    expect(queue.snapshot.committedContentSources?.enabled).toContain('nodeseek');
    const operation = queue.enqueue({ type: 'settings', patch: { theme: 'dark' } })!;
    queue.requireRestart();
    expect(queue.snapshot.committedContentSources).toBeUndefined();
    queue.settled(operation, { membership: [], counts: {}, changed: [], settings: queue.snapshot.data.settings });
    queue.restored(initial, 'ready');
    expect(queue.snapshot).toMatchObject({ status: 'restart-required', committedContentSources: undefined });
  });

  it('rebases a source edit over a completed import and keeps the imported preferences on rollback', () => {
    const queue = createReaderCommandQueue();
    queue.restored(createEmptyReaderState(), 'ready');
    const edit = queue.enqueue({
      type: 'settings',
      patch: { kind: 'set-source-enabled', source: 'nodeseek', enabled: false }
    })!;
    const imported = createEmptyReaderState();
    imported.settings.contentSources = imported.settings.contentSources.map((entry) =>
      entry.source === 'linuxdo' ? { ...entry, enabled: false } : entry
    );
    queue.restored(imported, 'ready');
    const visible = () =>
      queue.snapshot.data.settings.contentSources.filter((entry) => entry.enabled).map((entry) => entry.source);
    expect(visible()).not.toContain('nodeseek');
    expect(visible()).not.toContain('linuxdo');
    expect(queue.snapshot.committedContentSources?.enabled).toContain('nodeseek');
    queue.settled(edit);
    expect(visible()).toContain('nodeseek');
    expect(visible()).not.toContain('linuxdo');
    expect(queue.snapshot.committedContentSources?.disableCounts).toEqual({ linuxdo: 1 });
  });

  it('keeps snapshots and direct reads immutable across bursts of visits', () => {
    const queue = createReaderCommandQueue();
    const base = createEmptyReaderState();
    queue.restored(base, 'ready');
    queue.enqueue(visit('1'));
    queue.enqueue(visit('2'));
    const first = queue.dataRef.current;
    queue.enqueue(visit('3'));
    const second = queue.snapshot.data;
    queue.enqueue(visit('4'));
    queue.enqueue(visit('5'));
    expect(Object.keys(base.history)).toEqual([]);
    expect(Object.keys(first.history)).toEqual(['nodeseek:1', 'nodeseek:2']);
    expect(Object.keys(second.history)).toEqual(['nodeseek:1', 'nodeseek:2', 'nodeseek:3']);
    expect(queue.snapshot.data.counts.history).toBe(5);
  });

  it('keeps borrowed history snapshots intact when a restored queue rolls back a clear and retries a visit', () => {
    const queue = createReaderCommandQueue();
    const lifetime = queue.attached();
    queue.restored(projectReaderCommand(createEmptyReaderState(), visit('1')), 'ready');
    const clear = queue.enqueue({ type: 'clear-history', confirmedHistory: queue.snapshot.data.history, at })!;
    const addFavorite = queue.enqueue(favorite())!;
    const second = queue.enqueue(visit('2'))!;
    queue.enqueue(visit('3'));
    const published = queue.snapshot.data;

    lifetime.abort();
    queue.attached();
    expect(queue.current(lifetime.signal)).toBe(false);
    expect(queue.current(clear.owner)).toBe(true);
    const imported = projectReaderCommand(createEmptyReaderState(), visit('9'));
    queue.restored(imported, 'ready');
    expect(queue.snapshot.data.history['nodeseek:9']).toBe(true);
    queue.settled(clear);
    const rebased = queue.snapshot.data;
    queue.settled(addFavorite);
    queue.settled(second);
    queue.enqueue(visit('2'));

    expect(imported.favorites).toEqual({});
    expect(Object.keys(imported.history)).toEqual(['nodeseek:9']);
    expect(Object.keys(published.history)).toEqual(['nodeseek:2', 'nodeseek:3']);
    expect(Object.keys(rebased.history)).toEqual(['nodeseek:9', 'nodeseek:2', 'nodeseek:3']);
    expect(Object.keys(queue.dataRef.current.history)).toEqual(['nodeseek:9', 'nodeseek:3', 'nodeseek:2']);
    expect(rebased.favorites).toEqual({ 'nodeseek:1': true });
    expect(queue.snapshot.data.counts.history).toBe(3);
    expect(queue.snapshot.data.favorites).toBe(imported.favorites);
  });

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
            expect(committedContentSources?.enabled.includes(source)).toBe(committed);
            expect(committedContentSources?.disableCounts[source] ?? 0).toBe(disables);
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
    const command = favorite();
    const once = projectReaderCommand(createEmptyReaderState(), command);
    expect(projectReaderCommand(once, command)).toBe(once);
    expect(once.counts.favorites).toBe(1);
  });
  it('changes only the affected membership and deduplicates batch removal', () => {
    const current = projectReaderCommand(createEmptyReaderState(), favorite());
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
    const notify = vi.fn();
    const onLoaded = vi.fn();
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
    const onLoaded = vi.fn();
    const notify = vi.fn();
    const callbacks = { isActive: () => false, notify, onLoaded };
    await loadInitialReaderData({ ...callbacks, load: async () => createEmptyReaderState() });
    await loadInitialReaderData({
      ...callbacks,
      load: async () => {
        throw new Error('late');
      }
    });
    expect(onLoaded).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });
});
