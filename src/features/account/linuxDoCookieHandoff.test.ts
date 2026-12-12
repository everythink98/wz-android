import { isCancelledError } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import { createLinuxDoCookieHandoff } from './linuxDoCookieHandoff';

describe('LinuxDo Cookie handoff ownership', () => {
  it('waits for the physical unmount and preparation and retains the separate Credit settlement', async () => {
    const cookies = createLinuxDoCookieHandoff();
    const owner = new AbortController();
    const marker = Promise.withResolvers<void>();
    const credit = Promise.withResolvers<void>();
    const calls: string[] = [];
    cookies.observeMount(true);
    void cookies.prepare({
      owner: owner.signal,
      marker: marker.promise,
      ownerIsCurrent: () => true,
      apply: async () => {
        calls.push('prepared');
      }
    });
    const close = cookies.close(async () => {
      calls.push('closed');
    });
    cookies.reconcileCompanions(() => credit.promise);
    let settled = false;
    const completed = cookies.settled().then(() => {
      settled = true;
    });
    marker.resolve();
    await Promise.resolve();
    expect(calls).toEqual(['prepared']);
    expect(settled).toBe(false);
    cookies.observeMount(false);
    await close;
    expect(calls).toEqual(['prepared', 'closed']);
    expect(settled).toBe(false);
    credit.resolve();
    await completed;
    expect(settled).toBe(true);
  });

  it.each(['invalidateBarrier', 'cancelHandoff', 'release'] as const)(
    'does not start a queued Credit check after %s or make a new close wait for it',
    async (retire) => {
      const cookies = createLinuxDoCookieHandoff();
      const started = Promise.withResolvers<void>();
      const native = Promise.withResolvers<void>();
      const reconcile = vi.fn(async () => undefined);
      const closed = cookies.close(() => {
        started.resolve();
        return native.promise;
      });
      cookies.reconcileCompanions(reconcile);
      const first = cookies.settled().then(
        () => 'completed',
        (error) => (isCancelledError(error) ? 'canceled' : 'failed')
      );
      await started.promise;
      cookies[retire]();
      await cookies.close(async () => undefined);
      const second = cookies.settled().then(
        () => 'ready',
        () => 'failed'
      );
      const independent = await Promise.race([
        second,
        new Promise<string>((resolve) => setImmediate(() => resolve('blocked')))
      ]);
      native.resolve();
      await closed;
      expect({ independent, first: await first, second: await second, checks: reconcile.mock.calls.length }).toEqual({
        independent: 'ready',
        first: 'canceled',
        second: 'ready',
        checks: 0
      });
    }
  );

  it('does not deliver a retired account result or release the new reconciliation', async () => {
    const cookies = createLinuxDoCookieHandoff();
    const previous = Promise.withResolvers<void>();
    const current = Promise.withResolvers<void>();
    await cookies.close(async () => undefined);
    cookies.reconcileCompanions(() => previous.promise);
    const retired = cookies.settled().catch(isCancelledError);
    await Promise.resolve();
    cookies.invalidateBarrier();
    await cookies.close(async () => undefined);
    cookies.reconcileCompanions(() => current.promise);
    const resumed = vi.fn();
    const settled = cookies.settled().then(resumed);
    previous.resolve();
    expect(await retired).toBe(true);
    expect(resumed).not.toHaveBeenCalled();
    current.resolve();
    await settled;
    expect(resumed).toHaveBeenCalledOnce();
  });

  it('does not unlock a new handoff when an older unmount wait completes', async () => {
    const cookies = createLinuxDoCookieHandoff();
    const generations: number[] = [];
    cookies.observeMount(true);
    cookies.invalidateBarrier();
    const retired = cookies.close(async (generation) => {
      generations.push(generation);
    });
    const retiredResult = retired.catch(() => 'retired');
    cookies.invalidateBarrier();
    const current = cookies.close(async (generation) => {
      generations.push(generation);
    });
    cookies.observeMount(false);
    await expect(retiredResult).resolves.toBe('retired');
    await current;
    expect(generations).toEqual([2]);
  });

  it('releases the barrier without waiting for an invalidated marker or re-blocking after it resolves', async () => {
    const cookies = createLinuxDoCookieHandoff();
    const marker = Promise.withResolvers<void>();
    const calls: boolean[] = [];
    const prepared = cookies
      .prepare({
        owner: new AbortController().signal,
        marker: marker.promise,
        ownerIsCurrent: () => true,
        apply: async () => {
          calls.push(true);
        }
      })
      .catch(() => undefined);

    cookies.invalidateBarrier();
    const close = cookies.close((generation) =>
      cookies.releaseBarrier({
        generation,
        reason: 'source-change',
        isCurrent: () => cookies.barrierGeneration === generation,
        apply: async () => {
          calls.push(false);
        }
      })
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    const beforeMarker = [...calls];
    marker.resolve();
    await Promise.all([prepared, close]);

    expect({ beforeMarker, calls }).toEqual({ beforeMarker: [false], calls: [false] });
    expect(cookies.hasUnconfirmedRelease(cookies.barrierGeneration)).toBe(false);
  });
});
