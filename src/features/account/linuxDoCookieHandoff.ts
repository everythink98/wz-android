import { CancelledError } from '@tanstack/react-query';
import type { setLinuxDoCookieResponseBarrier } from '@/platform/network/managedCookies';

type CookiePreparation = {
  owner: AbortSignal;
  promise: Promise<void>;
};
type MountReceipt = { phase: 'unmounted' } | { phase: 'mounted'; waiters: Set<() => void> };
type CookieBarrierReason = Parameters<typeof setLinuxDoCookieResponseBarrier>[1];
type CookieReleaseIntent = {
  generation: number;
  reason: CookieBarrierReason;
  isCurrent: () => boolean;
  apply: (reason: CookieBarrierReason) => Promise<void>;
};
type CookieRelease =
  | { phase: 'applying'; intent: CookieReleaseIntent; promise: Promise<void> }
  | { phase: 'unconfirmed'; intent: CookieReleaseIntent };

export function createLinuxDoCookieHandoff() {
  let mount: MountReceipt = { phase: 'unmounted' };
  let preparation: CookiePreparation | null = null;
  let handoff: Promise<void> | null = null;
  let companion: Promise<void> | null = null;
  let release: CookieRelease | null = null;
  let barrierGeneration = 0;
  const cancelHandoff = () => {
    const nativeOwned = handoff !== null;
    handoff = null;
    companion = null;
    return nativeOwned;
  };
  const invalidateBarrier = () => {
    barrierGeneration++;
    preparation = null;
    release = null;
    cancelHandoff();
  };
  const currentRelease = (generation: number) =>
    release?.intent.generation === generation && release.intent.isCurrent() ? release : null;
  const releaseBarrier = (intent: CookieReleaseIntent) => {
    if (!intent.isCurrent()) return Promise.reject(new CancelledError());
    const apply = intent.apply(intent.reason);
    const attempt: CookieRelease = {
      phase: 'applying',
      intent,
      promise: apply.then(
        () => {
          if (release !== attempt || !intent.isCurrent()) throw new CancelledError();
          release = null;
        },
        (error) => {
          if (release !== attempt || !intent.isCurrent()) throw new CancelledError();
          release = { phase: 'unconfirmed', intent };
          throw error;
        }
      )
    };
    release = attempt;
    return attempt.promise;
  };
  const releaseWaiters = () => {
    if (mount.phase !== 'mounted') return;
    const waiters = [...mount.waiters];
    mount.waiters.clear();
    waiters.forEach((resolve) => resolve());
  };
  const awaitUnmount = () =>
    mount.phase === 'unmounted'
      ? Promise.resolve()
      : new Promise<void>((resolve) => {
          if (mount.phase === 'mounted') mount.waiters.add(resolve);
        });

  return {
    awaitUnmount,
    get barrierGeneration() {
      return barrierGeneration;
    },
    invalidateBarrier,
    releaseBarrier,
    hasUnconfirmedRelease(generation: number) {
      return currentRelease(generation) !== null;
    },
    retryRelease(generation: number) {
      const pending = currentRelease(generation);
      if (!pending) return Promise.resolve();
      return pending.phase === 'applying' ? pending.promise : releaseBarrier(pending.intent);
    },
    observeMount(mounted: boolean) {
      if (mounted) {
        if (mount.phase === 'unmounted') mount = { phase: 'mounted', waiters: new Set() };
      } else {
        releaseWaiters();
        mount = { phase: 'unmounted' };
      }
    },
    prepare({
      owner,
      marker,
      ownerIsCurrent,
      apply
    }: {
      owner: AbortSignal;
      marker?: Promise<void>;
      ownerIsCurrent: (owner: AbortSignal) => boolean;
      apply: () => Promise<void>;
    }) {
      invalidateBarrier();
      const generation = barrierGeneration;
      const next: CookiePreparation = {
        owner,
        promise: Promise.resolve(marker).then(() => {
          if (
            barrierGeneration !== generation ||
            preparation !== next ||
            next.owner.aborted ||
            !ownerIsCurrent(next.owner)
          ) {
            throw new CancelledError();
          }
          return apply();
        })
      };
      preparation = next;
      void next.promise
        .finally(() => {
          if (preparation === next) preparation = null;
        })
        .catch(() => undefined);
      return next.promise;
    },
    adoptPreparation(previousOwner: AbortSignal, nextOwner: AbortSignal) {
      if (preparation?.owner === previousOwner) preparation.owner = nextOwner;
    },
    async settlePreparation() {
      // An untouched page still needs a release if its in-flight barrier fails after cancellation.
      await preparation?.promise.catch(() => undefined);
    },
    close(apply: (generation: number) => Promise<void>) {
      if (handoff) return handoff;
      const generation = barrierGeneration;
      const next = Promise.all([awaitUnmount(), preparation?.promise]).then(() => {
        if (handoff !== next) throw new CancelledError();
        return apply(generation);
      });
      handoff = next;
      void next.catch(() => {
        if (handoff === next) handoff = null;
      });
      return next;
    },
    cancelHandoff,
    reconcileCompanions(operation: () => Promise<void>) {
      const next = Promise.resolve(handoff).then(async () => {
        if (companion !== next) throw new CancelledError();
        await operation();
        if (companion !== next) throw new CancelledError();
      });
      companion = next;
      void next
        .catch(() => undefined)
        .finally(() => {
          if (companion === next) companion = null;
        });
      return next;
    },
    async settled() {
      await Promise.all([handoff, companion]);
    },
    release() {
      cancelHandoff();
      release = null;
      releaseWaiters();
    }
  };
}
