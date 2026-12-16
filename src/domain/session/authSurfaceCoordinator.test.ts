import { describe, expect, it, vi } from 'vitest';
import {
  beginAuthSurface,
  canBeginSiteVerification,
  trackAuthReconciliation,
  closeOtherAuthSurfaces,
  createAuthSurfaceRegistry,
  discardLinuxDoHandoffs,
  finishAuthSurface,
  hasAuthSurfaceBarrierForSource,
  isAuthSurfaceVisible,
  needsAccountHandoff,
  pendingAuthHandoff,
  prepareLinuxDoSurfaceOpen,
  promoteUnresolvedReconciliations,
  releaseAuthSurface,
  showAuthSurface,
  takeLinuxDoCompanionHandoffs
} from './authSurfaceCoordinator';

describe('auth surface coordinator', () => {
  it('keeps a failed companion blocked through retry without interrupting other sites', async () => {
    const registry = createAuthSurfaceRegistry();
    const ticket = beginAuthSurface(registry, {
      source: 'nodeseek',
      surface: 'nodeimage-auth',
      identityKey: 'nodeseek:17',
      sessionEpoch: 1
    });
    finishAuthSurface(registry, ticket.surface, 'close-button', true);
    const stillSaving = Promise.withResolvers<void>();
    const showRetry = vi.fn();
    const first = trackAuthReconciliation(registry, ticket.source, stillSaving.promise, showRetry);
    await trackAuthReconciliation(registry, ticket.source, Promise.resolve(), showRetry);
    expect(pendingAuthHandoff(registry, 'linuxdo')).toBeUndefined();
    expect(needsAccountHandoff(registry, ticket.source)).toBe(false);
    expect(showRetry).not.toHaveBeenCalled();
    stillSaving.reject(new Error('offline'));
    await expect(first).rejects.toThrow('offline');
    expect(showRetry).toHaveBeenCalledTimes(1);
    expect(needsAccountHandoff(registry, ticket.source)).toBe(true);
    expect(needsAccountHandoff(registry, 'linuxdo')).toBe(false);
    const retry = Promise.withResolvers<void>();
    const second = trackAuthReconciliation(registry, ticket.source, retry.promise, showRetry);
    expect(needsAccountHandoff(registry, ticket.source)).toBe(true);
    releaseAuthSurface(registry, ticket.surface, ticket.generation);
    retry.resolve();
    await second;
    expect(needsAccountHandoff(registry, ticket.source)).toBe(false);
    expect(showRetry).toHaveBeenCalledTimes(1);
  });

  it('blocks a second linux.do document until the reading handoff settles', async () => {
    const registry = createAuthSurfaceRegistry();
    beginAuthSurface(
      registry,
      {
        source: 'linuxdo',
        surface: 'linuxdo-credit',
        identityKey: 'linuxdo:7',
        sessionEpoch: 2
      },
      false
    );
    const handoffOwner = prepareLinuxDoSurfaceOpen(registry);
    finishAuthSurface(registry, 'linuxdo-credit', 'switch-surface', true, { handoffOwner });
    showAuthSurface(registry, 'linuxdo-login');
    await trackAuthReconciliation(registry, 'linuxdo', Promise.resolve());
    expect(takeLinuxDoCompanionHandoffs(registry)).toHaveLength(1);
    finishAuthSurface(registry, 'linuxdo-login', 'authoritative-recovery');
    const check = Promise.withResolvers<void>();
    const active = trackAuthReconciliation(registry, 'linuxdo', check.promise);
    const handoff = pendingAuthHandoff(registry, 'linuxdo');
    expect(handoff).toBeDefined();
    expect(promoteUnresolvedReconciliations(registry, 'linuxdo')).toBe(false);
    expect(canBeginSiteVerification(registry, 'linuxdo')).toBe(false);
    expect(canBeginSiteVerification(registry, 'yaohuo')).toBe(true);
    check.reject(new Error('verification required'));
    await expect(active).rejects.toThrow('verification required');
    await handoff;
    expect(needsAccountHandoff(registry, 'linuxdo')).toBe(true);
    expect(hasAuthSurfaceBarrierForSource(registry, 'linuxdo')).toBe(true);
    expect(canBeginSiteVerification(registry, 'linuxdo')).toBe(true);
  });

  it('holds an invisible Credit authorization barrier without exposing a visible login surface', () => {
    const registry = createAuthSurfaceRegistry();
    const ticket = beginAuthSurface(
      registry,
      {
        surface: 'linuxdo-credit',
        source: 'linuxdo',
        identityKey: 'linuxdo:alice',
        sessionEpoch: 2
      },
      false
    );
    expect(registry.visible).toBeNull();
    expect(hasAuthSurfaceBarrierForSource(registry, 'linuxdo')).toBe(true);
    expect(finishAuthSurface(registry, 'linuxdo-credit', 'success', true)).toMatchObject({ shouldReconcile: true });
    expect(hasAuthSurfaceBarrierForSource(registry, 'linuxdo')).toBe(true);
    expect(releaseAuthSurface(registry, 'linuxdo-credit', ticket.generation)).toBe(true);
    expect(hasAuthSurfaceBarrierForSource(registry, 'linuxdo')).toBe(false);
  });
  it('reconciles a surface exactly once across every logical close path', () => {
    const reasons = [
      'close-button',
      'hardware-back',
      'navigation-away',
      'switch-surface',
      'cancel',
      'success'
    ] as const;

    for (const reason of reasons) {
      const registry = createAuthSurfaceRegistry();
      const ticket = beginAuthSurface(registry, {
        source: 'nodeseek',
        surface: 'nodeseek-login',
        identityKey: 'nodeseek:17',
        sessionEpoch: 4
      });
      const closed = finishAuthSurface(registry, 'nodeseek-login', reason);

      expect(closed).toEqual({
        ...ticket,
        closeReason: reason,
        shouldReconcile: true
      });
      expect(finishAuthSurface(registry, 'nodeseek-login', reason)).toBeNull();
    }
  });

  it('keeps an inactive linux.do WebView mounted as the same logical surface', () => {
    const registry = createAuthSurfaceRegistry();
    const ticket = beginAuthSurface(registry, {
      source: 'linuxdo',
      surface: 'linuxdo-login',
      identityKey: 'linuxdo:7',
      sessionEpoch: 2
    });

    expect(registry.active['linuxdo-login']).toEqual({ ...ticket, phase: 'open' });
    expect(
      beginAuthSurface(registry, {
        source: 'linuxdo',
        surface: 'linuxdo-login',
        identityKey: 'linuxdo:7',
        sessionEpoch: 2
      })
    ).toEqual(ticket);
    expect(registry.generation).toBe(1);
  });

  it('exposes an open surface as a source-scoped write barrier', () => {
    const registry = createAuthSurfaceRegistry();
    beginAuthSurface(registry, {
      source: 'nodeseek',
      surface: 'nodeimage-auth',
      identityKey: 'nodeseek:17',
      sessionEpoch: 4
    });

    expect(hasAuthSurfaceBarrierForSource(registry, 'nodeseek')).toBe(true);
    expect(hasAuthSurfaceBarrierForSource(registry, 'linuxdo')).toBe(false);
  });

  it('holds the linux.do barrier through a Credit authorization close without affecting NodeSeek', () => {
    const registry = createAuthSurfaceRegistry();
    const ticket = beginAuthSurface(registry, {
      source: 'linuxdo',
      surface: 'linuxdo-credit',
      identityKey: 'linuxdo:alice',
      sessionEpoch: 2
    });
    expect(hasAuthSurfaceBarrierForSource(registry, 'linuxdo')).toBe(true);
    expect(hasAuthSurfaceBarrierForSource(registry, 'nodeseek')).toBe(false);
    expect(finishAuthSurface(registry, 'linuxdo-credit', 'success', true)).toMatchObject({ shouldReconcile: true });
    expect(registry.visible).toBeNull();
    expect(hasAuthSurfaceBarrierForSource(registry, 'linuxdo')).toBe(true);
    expect(releaseAuthSurface(registry, 'linuxdo-credit', ticket.generation)).toBe(true);
    expect(hasAuthSurfaceBarrierForSource(registry, 'linuxdo')).toBe(false);
  });

  it('retains the source barrier while close reconciliation is unresolved', () => {
    const registry = createAuthSurfaceRegistry();
    const ticket = beginAuthSurface(registry, {
      source: 'nodeseek',
      surface: 'nodeseek-login',
      identityKey: 'nodeseek:17',
      sessionEpoch: 4
    });

    expect(finishAuthSurface(registry, 'nodeseek-login', 'close-button', true)).toMatchObject({
      shouldReconcile: true
    });
    expect(isAuthSurfaceVisible(registry, 'nodeseek-login')).toBe(false);
    expect(registry.active['nodeseek-login']?.phase).toBe('reconciling');
    expect(hasAuthSurfaceBarrierForSource(registry, 'nodeseek')).toBe(true);

    releaseAuthSurface(registry, 'nodeseek-login', ticket.generation);
    expect(hasAuthSurfaceBarrierForSource(registry, 'nodeseek')).toBe(false);
  });

  it('reuses an authoritative recovery result instead of probing twice', () => {
    const registry = createAuthSurfaceRegistry();
    beginAuthSurface(registry, {
      source: 'linuxdo',
      surface: 'linuxdo-login',
      identityKey: 'linuxdo:7',
      sessionEpoch: 1
    });

    expect(finishAuthSurface(registry, 'linuxdo-login', 'authoritative-recovery')).toMatchObject({
      shouldReconcile: false
    });
  });

  it.each([
    ['nodeseek', 'nodeseek-login', 'initialization-incomplete'],
    ['nodeseek', 'nodeseek-login', 'source-disabled'],
    ['nodeseek', 'nodeimage-auth', 'source-disabled'],
    ['linuxdo', 'linuxdo-login', 'source-disabled'],
    ['linuxdo', 'linuxdo-credit', 'source-disabled'],
    ['linuxdo', 'linuxdo-store', 'source-disabled'],
    ['yaohuo', 'yaohuo-login', 'source-disabled']
  ] as const)(
    'retains the %s barrier after closing %s for %s without starting reconciliation',
    (source, surface, reason) => {
      const registry = createAuthSurfaceRegistry();
      const ticket = beginAuthSurface(registry, {
        source,
        surface,
        identityKey: `${source}:17`,
        sessionEpoch: 4
      });

      expect(finishAuthSurface(registry, surface, reason, true)).toMatchObject({
        shouldReconcile: false
      });
      expect(registry.visible).toBeNull();
      expect(hasAuthSurfaceBarrierForSource(registry, source)).toBe(true);
      expect(releaseAuthSurface(registry, surface, ticket.generation)).toBe(true);
      expect(hasAuthSurfaceBarrierForSource(registry, source)).toBe(false);
    }
  );

  it('closes every other logical surface with switch-surface before opening a new one', () => {
    const close = vi.fn();

    closeOtherAuthSurfaces('yaohuo-login', close);

    expect(close).toHaveBeenCalledTimes(7);
    expect(close).toHaveBeenCalledWith('linuxdo-store', 'switch-surface');
    expect(close).toHaveBeenCalledWith('site-verification', 'switch-surface');
    expect(close).toHaveBeenCalledWith('linuxdo-packet', 'switch-surface');
    expect(close).toHaveBeenCalledWith('linuxdo-login', 'switch-surface');
    expect(close).toHaveBeenCalledWith('linuxdo-credit', 'switch-surface');
    expect(close).toHaveBeenCalledWith('nodeimage-auth', 'switch-surface');
    expect(close).toHaveBeenCalledWith('nodeseek-login', 'switch-surface');
    expect(close).not.toHaveBeenCalledWith('yaohuo-login', 'switch-surface');
  });

  it('offers one retry when a disabled reading document leaves a companion without work', async () => {
    const registry = createAuthSurfaceRegistry();
    const ticket = beginAuthSurface(registry, {
      source: 'linuxdo',
      surface: 'linuxdo-store',
      identityKey: 'linuxdo:7',
      sessionEpoch: 2
    });
    const handoffOwner = prepareLinuxDoSurfaceOpen(registry);
    finishAuthSurface(registry, ticket.surface, 'switch-surface', true, { handoffOwner });
    showAuthSurface(registry, 'linuxdo-login');
    await trackAuthReconciliation(registry, ticket.source, Promise.resolve());
    expect(needsAccountHandoff(registry, ticket.source)).toBe(false);
    expect(canBeginSiteVerification(registry, ticket.source)).toBe(false);

    discardLinuxDoHandoffs(registry);
    expect(finishAuthSurface(registry, 'linuxdo-login', 'source-disabled', true)).toBeNull();
    expect(promoteUnresolvedReconciliations(registry, ticket.source)).toBe(true);
    expect(pendingAuthHandoff(registry, ticket.source)).toBeUndefined();
    expect(needsAccountHandoff(registry, ticket.source)).toBe(true);
    expect(promoteUnresolvedReconciliations(registry, ticket.source)).toBe(false);
    expect(hasAuthSurfaceBarrierForSource(registry, ticket.source)).toBe(true);
    expect(canBeginSiteVerification(registry, ticket.source)).toBe(true);
  });

  it('keeps read recovery visible without creating an Account barrier', () => {
    const registry = createAuthSurfaceRegistry();

    showAuthSurface(registry, 'linuxdo-login');

    expect(isAuthSurfaceVisible(registry, 'linuxdo-login')).toBe(true);
    expect(hasAuthSurfaceBarrierForSource(registry, 'linuxdo')).toBe(false);
    expect(finishAuthSurface(registry, 'linuxdo-login', 'authoritative-recovery')).toBeNull();
    expect(isAuthSurfaceVisible(registry, 'linuxdo-login')).toBe(false);
  });

  it.each(['linuxdo-packet', 'linuxdo-credit', 'linuxdo-store'] as const)(
    'hands %s to the visible login instance',
    (surface) => {
      const registry = createAuthSurfaceRegistry();
      const identity = { source: 'linuxdo', identityKey: 'linuxdo:7', sessionEpoch: 2 } as const;
      const companion = beginAuthSurface(registry, { ...identity, surface }, false);
      const visibleInstance = prepareLinuxDoSurfaceOpen(registry);
      closeOtherAuthSurfaces(
        'linuxdo-login',
        (surface, reason, options) => finishAuthSurface(registry, surface, reason, true, options),
        { handoffOwner: visibleInstance }
      );
      showAuthSurface(registry, 'linuxdo-login');
      expect(prepareLinuxDoSurfaceOpen(registry)).toBe(visibleInstance);
      beginAuthSurface(registry, { ...identity, surface: 'linuxdo-login' });

      expect(takeLinuxDoCompanionHandoffs(registry)).toMatchObject([companion]);
      expect(takeLinuxDoCompanionHandoffs(registry)).toEqual([]);
      finishAuthSurface(registry, 'linuxdo-login', 'close-button', true);
      expect(prepareLinuxDoSurfaceOpen(registry)).toBeGreaterThan(visibleInstance);
    }
  );

  it('allows one visible surface while older close barriers reconcile', () => {
    const registry = createAuthSurfaceRegistry();
    beginAuthSurface(registry, {
      source: 'nodeseek',
      surface: 'nodeseek-login',
      identityKey: 'nodeseek:17',
      sessionEpoch: 4
    });

    closeOtherAuthSurfaces('yaohuo-login', (surface, reason) => {
      finishAuthSurface(registry, surface, reason, true);
    });
    beginAuthSurface(registry, {
      source: 'yaohuo',
      surface: 'yaohuo-login',
      identityKey: 'yaohuo:9',
      sessionEpoch: 2
    });

    expect(registry.visible).toBe('yaohuo-login');
    expect(registry.active['nodeseek-login']?.phase).toBe('reconciling');
    expect(registry.active['yaohuo-login']?.phase).toBe('open');
    expect(hasAuthSurfaceBarrierForSource(registry, 'nodeseek')).toBe(true);
    expect(hasAuthSurfaceBarrierForSource(registry, 'yaohuo')).toBe(true);
  });

  it('reopening a reconciling surface gives the new owner a fresh generation', () => {
    const registry = createAuthSurfaceRegistry();
    const first = beginAuthSurface(registry, {
      source: 'nodeseek',
      surface: 'nodeseek-login',
      identityKey: 'nodeseek:17',
      sessionEpoch: 4
    });
    finishAuthSurface(registry, 'nodeseek-login', 'close-button', true);

    const second = beginAuthSurface(registry, {
      source: 'nodeseek',
      surface: 'nodeseek-login',
      identityKey: 'nodeseek:17',
      sessionEpoch: 4
    });
    releaseAuthSurface(registry, 'nodeseek-login', first.generation);

    expect(second.generation).toBe(first.generation + 1);
    expect(registry.active['nodeseek-login']).toEqual({ ...second, phase: 'open' });
    expect(isAuthSurfaceVisible(registry, 'nodeseek-login')).toBe(true);
  });
});
