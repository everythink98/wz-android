import { describe, expect, it, vi } from 'vitest';
import { createAuthSurfacePreparation } from './authSurfacePreparation';

describe('account handoff marker', () => {
  it('requires the owning runtime to observe the captured marker before admitting a new page', async () => {
    const marker = Promise.withResolvers<void>();
    const preparation = createAuthSurfacePreparation(marker.promise);
    const observed = vi.fn();
    const waiting = preparation.promise.then(observed);
    await Promise.resolve();
    expect(observed).not.toHaveBeenCalled();
    marker.resolve();
    await waiting;
    expect(preparation.ready).toBe(false);

    preparation.prepared();
    expect(preparation.ready).toBe(true);
    expect(preparation.pending).toBe(true);
  });

  it.each(['fulfilled', 'rejected'] as const)(
    'keeps completed handoff facts when the same %s marker is observed again',
    async (outcome) => {
      const marker = outcome === 'fulfilled' ? Promise.resolve() : Promise.reject(new Error('storage failure'));
      const preparation = createAuthSurfacePreparation(marker);
      preparation.persisted();
      const observe = () =>
        preparation.promise.then(
          () => preparation.prepared(),
          () => preparation.failed('登录会话保存失败')
        );

      await Promise.all([observe(), observe()]);

      expect(preparation.ready).toBe(outcome === 'fulfilled');
      expect(preparation.error).toBe(outcome === 'rejected' ? '登录会话保存失败' : '');
      expect(preparation.pending).toBe(false);
    }
  );
});
