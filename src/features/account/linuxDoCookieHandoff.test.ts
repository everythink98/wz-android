import { describe, expect, it } from 'vitest';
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
