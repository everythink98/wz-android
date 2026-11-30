import { describe, expect, it, vi } from 'vitest';
import {
  createNotificationSourceLifecycleRegistry,
  notificationSourceCleanupSettled
} from './notificationSourceLifecycle';

describe('notification source lifecycle', () => {
  it('agrees with the reachable three-source cleanup and read states for every transition', async () => {
    const sources = ['nodeseek', 'linuxdo', 'yaohuo'] as const;
    type Source = (typeof sources)[number];
    type Phase = 'ready' | 'needs-read' | 'cleanup-required' | 'cleaning' | 'cleanup-failed';
    type Event = { type: 'read' } | { type: 'mark' | 'start' | 'succeed' | 'fail'; source: Source };
    const events: Event[] = [{ type: 'read' }];
    for (const source of sources) {
      for (const type of ['mark', 'start', 'succeed', 'fail'] as const) events.push({ type, source });
    }

    const explore = async (path: Event[]) => {
      const registry = createNotificationSourceLifecycleRegistry();
      let loaded = registry.getSnapshot();
      const model: Record<Source, Phase> = { nodeseek: 'ready', linuxdo: 'ready', yaohuo: 'ready' };
      const pending = new Map<Source, ReturnType<typeof Promise.withResolvers<void>>>();
      try {
        for (const event of path) {
          if (event.type === 'read') {
            loaded = registry.getSnapshot();
            for (const source of sources) if (model[source] === 'needs-read') model[source] = 'ready';
            continue;
          }
          const { source, type } = event;
          const before = registry.getSnapshot();
          if (type === 'mark') {
            registry.markCleaning([source]);
            if (model[source] !== 'cleaning') model[source] = 'cleanup-required';
          } else if (type === 'start') {
            const gate = Promise.withResolvers<void>();
            const result = registry.runCleanup(source, () => gate.promise);
            const existing = before[source];
            if (model[source] === 'cleaning') {
              expect(existing.phase === 'cleaning' && result.operation === existing.operation).toBe(true);
              expect(result.started).toBe(false);
              gate.resolve();
            } else {
              expect(result.started).toBe(true);
              pending.set(source, gate);
              model[source] = 'cleaning';
            }
          } else {
            const existing = before[source];
            if (existing.phase !== 'cleaning') throw new Error('Missing running cleanup');
            const gate = pending.get(source)!;
            pending.delete(source);
            if (type === 'succeed') gate.resolve();
            else gate.reject(new Error('failed cleanup'));
            await Promise.allSettled([existing.operation]);
            model[source] = type === 'succeed' ? 'needs-read' : 'cleanup-failed';
          }
          for (const sibling of sources) {
            if (sibling !== source) expect(registry.getSnapshot()[sibling]).toBe(before[sibling]);
          }
        }
        const live = registry.getSnapshot();
        for (const source of sources) {
          const expected = model[source];
          expect(live[source].phase).toBe(expected === 'ready' || expected === 'needs-read' ? 'clean' : expected);
          expect(notificationSourceCleanupSettled(live, loaded, source)).toBe(expected === 'ready');
        }
        return model;
      } finally {
        const operations: Promise<void>[] = [];
        for (const [source, gate] of pending) {
          const running = registry.getSnapshot()[source];
          if (running.phase === 'cleaning') operations.push(running.operation);
          gate.resolve();
        }
        await Promise.allSettled(operations);
      }
    };

    const paths: Event[][] = [[]];
    const reached = new Set<string>();
    for (let i = 0; i < paths.length; ++i) {
      const path = paths[i]!;
      const state = await explore(path);
      const key = sources.map((source) => state[source]).join('|');
      if (reached.has(key)) continue;
      reached.add(key);
      for (const event of events) {
        if ((event.type === 'succeed' || event.type === 'fail') && state[event.source] !== 'cleaning') continue;
        paths.push([...path, event]);
      }
    }
    expect(reached.size).toBe(125);
    expect(paths.length - 1).toBe(1025);
  });

  it('requires a fresh store read only for the source whose cleanup finished', async () => {
    const registry = createNotificationSourceLifecycleRegistry();
    const loaded = registry.getSnapshot();
    expect(notificationSourceCleanupSettled(registry.getSnapshot(), loaded, 'nodeseek')).toBe(true);
    registry.markCleaning(['nodeseek']);
    expect(notificationSourceCleanupSettled(registry.getSnapshot(), loaded, 'nodeseek')).toBe(false);
    await registry.runCleanup('nodeseek', async () => undefined).operation;
    expect(notificationSourceCleanupSettled(registry.getSnapshot(), loaded, 'nodeseek')).toBe(false);
    expect(notificationSourceCleanupSettled(registry.getSnapshot(), loaded, 'linuxdo')).toBe(true);
    const reloaded = registry.getSnapshot();
    expect(notificationSourceCleanupSettled(registry.getSnapshot(), reloaded, 'nodeseek')).toBe(true);
  });

  it('serializes cleanup and keeps failures paused until a successful retry', async () => {
    const registry = createNotificationSourceLifecycleRegistry();
    let rejectCleanup!: (error: Error) => void;
    const cleanup = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectCleanup = reject;
        })
    );
    registry.markCleaning(['nodeseek']);

    const first = registry.runCleanup('nodeseek', cleanup);
    const duplicate = registry.runCleanup('nodeseek', cleanup);
    await Promise.resolve();
    rejectCleanup(new Error('cleanup failed'));
    await expect(first.operation).rejects.toThrow('cleanup failed');

    expect(duplicate).toEqual({ operation: first.operation, started: false });
    expect(cleanup).toHaveBeenCalledOnce();
    expect(registry.getSnapshot().nodeseek.phase).toBe('cleanup-failed');

    const retry = registry.runCleanup('nodeseek', async () => undefined);
    await expect(retry.operation).resolves.toBeUndefined();
    expect(registry.getSnapshot().nodeseek.phase).toBe('clean');
  });
});
