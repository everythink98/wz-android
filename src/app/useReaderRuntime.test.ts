import { describe, expect, it } from 'vitest';
import { createEmptyReaderState, projectReaderCommand } from '@/domain/reader/readerRecordState';
import type { Topic } from '@/domain/forum/models';
import { createReaderCommandQueue } from './readerCommandQueue';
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
    expect(queue.snapshot.data.favorites).toEqual({});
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
});
