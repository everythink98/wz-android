import { describe, expect, it, vi } from 'vitest';
import {
  createNotificationSourceLifecycleRegistry,
  notificationSourceCleanupSettled
} from './notificationSourceLifecycle';

describe('notification source lifecycle', () => {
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
