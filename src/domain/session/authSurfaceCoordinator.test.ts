import { describe, expect, it, vi } from 'vitest';
import {
  beginAccountSurface,
  beginAuthSurface,
  canBeginSiteVerification,
  claimAuthSurfaceReconciliation,
  trackAuthReconciliation,
  closeOtherAuthSurfaces,
  closeDisabledSourceSurfaces,
  closeAccountNavigationSurfaces,
  createAuthSurfaceRegistry,
  discardLinuxDoHandoffs,
  finishAuthSurface,
  hasAuthSurfaceBarrierForSource,
  isAuthSurfaceVisible,
  needsAccountHandoff,
  openSurfacePreparation,
  pendingAuthHandoff,
  prepareLinuxDoSurfaceOpen,
  promoteUnresolvedReconciliations,
  releaseAuthSurface,
  showAuthSurface,
  takeLinuxDoCompanionHandoffs
} from './authSurfaceCoordinator';

describe('auth surface coordinator', () => {
  const linuxDo = { source: 'linuxdo', identityKey: 'linuxdo:7', sessionEpoch: 2 } as const;
  const nodeSeek = { source: 'nodeseek', identityKey: 'nodeseek:17', sessionEpoch: 4 } as const;
  const nodeLogin = { ...nodeSeek, surface: 'nodeseek-login' } as const;
  const linuxLogin = { ...linuxDo, surface: 'linuxdo-login' } as const;

  const account = () =>
    ({
      source: 'linuxdo',
      identityKey: 'linuxdo:7',
      identityTrust: 'confirmed',
      authenticated: true,
      sourceEnabled: true,
      sessionTransitionPending: false,
      sessionEpoch: 2
    }) as const;

  it('rejects an earlier close even when a replacement for the same identity has already finished', () => {
    const registry = createAuthSurfaceRegistry();
    const prepare = vi.fn(async () => undefined);
    const first = beginAccountSurface(registry, 'linuxdo-store', true, account, prepare);
    finishAuthSurface(registry, first.ticket.surface, 'cancel');
    const closing = claimAuthSurfaceReconciliation(registry, 'linuxdo', { untouchedLogin: true });
    expect(closing.untouchedTicket).toEqual(first.ticket);
    expect(closing.ownsDocuments()).toBe(true);
    const next = beginAccountSurface(registry, 'linuxdo-login', true, account, prepare);
    finishAuthSurface(registry, next.ticket.surface, 'authoritative-recovery');
    expect(closing.isCurrent()).toBe(false);
    expect(closing.canComplete()).toBe(false);
    expect(closing.ownsDocuments()).toBe(false);
    expect(hasAuthSurfaceBarrierForSource(registry, 'linuxdo')).toBe(true);
  });

  it('requires reconciliation after taking over a visible login, even if the replacement never mounted', () => {
    const registry = createAuthSurfaceRegistry();
    const prepare = vi.fn(async () => undefined);
    const first = beginAccountSurface(registry, 'linuxdo-login', true, account, prepare);
    const replacement = beginAccountSurface(registry, 'linuxdo-login', true, account, prepare);
    expect(prepare).toHaveBeenCalledOnce();
    expect(replacement.ticket).toEqual(first.ticket);
    expect(openSurfacePreparation(registry, 'linuxdo')).toBe(first.preparation);
    finishAuthSurface(registry, first.ticket.surface, 'cancel');
    expect(openSurfacePreparation(registry, 'linuxdo')).toBeUndefined();
    expect(
      claimAuthSurfaceReconciliation(registry, 'linuxdo', { untouchedLogin: true }).untouchedTicket
    ).toBeUndefined();
  });

  it('keeps a failed companion blocked through retry without interrupting other sites', async () => {
    const registry = createAuthSurfaceRegistry();
    const ticket = beginAuthSurface(registry, { ...nodeSeek, surface: 'nodeimage-auth', sessionEpoch: 1 });
    finishAuthSurface(registry, ticket.surface, 'close-button');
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
    beginAuthSurface(registry, { ...linuxDo, surface: 'linuxdo-credit' }, false);
    const handoffOwner = prepareLinuxDoSurfaceOpen(registry);
    finishAuthSurface(registry, 'linuxdo-credit', 'switch-surface', { handoffOwner });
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

  it.each([true, false])('retains the Credit barrier across close (visible=%s)', (visible) => {
    const registry = createAuthSurfaceRegistry();
    const credit = { ...linuxDo, surface: 'linuxdo-credit', identityKey: 'linuxdo:alice' } as const;
    const ticket = visible ? beginAuthSurface(registry, credit) : beginAuthSurface(registry, credit, false);
    expect(registry.visible).toBe(visible ? 'linuxdo-credit' : null);
    expect(hasAuthSurfaceBarrierForSource(registry, 'linuxdo')).toBe(true);
    expect(hasAuthSurfaceBarrierForSource(registry, 'nodeseek')).toBe(false);
    expect(finishAuthSurface(registry, 'linuxdo-credit', 'success')).toMatchObject({ shouldReconcile: true });
    expect(registry.visible).toBeNull();
    expect(hasAuthSurfaceBarrierForSource(registry, 'linuxdo')).toBe(true);
    expect(releaseAuthSurface(registry, 'linuxdo-credit', ticket.generation)).toBe(true);
    expect(hasAuthSurfaceBarrierForSource(registry, 'linuxdo')).toBe(false);
  });

  it.each(['close-button', 'hardware-back', 'navigation-away', 'switch-surface', 'cancel', 'success'] as const)(
    'reconciles a surface exactly once on %s',
    (reason) => {
      const registry = createAuthSurfaceRegistry();
      const ticket = beginAuthSurface(registry, nodeLogin);
      const closed = finishAuthSurface(registry, 'nodeseek-login', reason);
      expect(closed).toEqual({ ...ticket, closeReason: reason, shouldReconcile: true });
      expect(finishAuthSurface(registry, 'nodeseek-login', reason)).toBeNull();
    }
  );

  it('keeps an inactive linux.do WebView mounted as the same logical surface', () => {
    const registry = createAuthSurfaceRegistry();
    const ticket = beginAuthSurface(registry, { ...linuxLogin });

    expect(registry.active['linuxdo-login']).toEqual({ ...ticket, phase: 'open' });
    expect(beginAuthSurface(registry, { ...linuxLogin })).toEqual(ticket);
    expect(registry.generation).toBe(1);
  });

  it('exposes an open surface as a source-scoped write barrier', () => {
    const registry = createAuthSurfaceRegistry();
    beginAuthSurface(registry, { ...nodeSeek, surface: 'nodeimage-auth' });

    expect(hasAuthSurfaceBarrierForSource(registry, 'nodeseek')).toBe(true);
    expect(hasAuthSurfaceBarrierForSource(registry, 'linuxdo')).toBe(false);
  });

  it('retains the source barrier while close reconciliation is unresolved', () => {
    const registry = createAuthSurfaceRegistry();
    const ticket = beginAuthSurface(registry, { ...nodeLogin });

    expect(finishAuthSurface(registry, 'nodeseek-login', 'close-button')).toMatchObject({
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
    beginAuthSurface(registry, { ...linuxLogin, sessionEpoch: 1 });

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

      expect(finishAuthSurface(registry, surface, reason)).toMatchObject({
        shouldReconcile: false
      });
      expect(registry.visible).toBeNull();
      expect(hasAuthSurfaceBarrierForSource(registry, source)).toBe(true);
      expect(releaseAuthSurface(registry, surface, ticket.generation)).toBe(true);
      expect(hasAuthSurfaceBarrierForSource(registry, source)).toBe(false);
    }
  );

  it('keeps a topic packet open on account navigation, and closes it only with its own site', () => {
    const close = vi.fn();
    closeAccountNavigationSurfaces(close);
    expect(close.mock.calls.map(([surface]) => surface).sort()).toEqual([
      'linuxdo-credit',
      'linuxdo-login',
      'linuxdo-store',
      'nodeimage-auth',
      'nodeseek-login',
      'site-verification',
      'yaohuo-login'
    ]);
    expect(close.mock.calls.every(([, reason]) => reason === 'navigation-away')).toBe(true);
    close.mockClear();
    closeDisabledSourceSurfaces('nodeseek', close);
    expect(close.mock.calls).toEqual([
      ['nodeimage-auth', 'source-disabled'],
      ['nodeseek-login', 'source-disabled']
    ]);
    close.mockClear();
    closeDisabledSourceSurfaces('yaohuo', close);
    expect(close.mock.calls).toEqual([['yaohuo-login', 'source-disabled']]);
    close.mockClear();
    closeDisabledSourceSurfaces('linuxdo', close);
    expect(close.mock.calls.map(([surface]) => surface).sort()).toEqual([
      'linuxdo-credit',
      'linuxdo-login',
      'linuxdo-packet',
      'linuxdo-store'
    ]);
    expect(close.mock.calls.every(([, reason]) => reason === 'source-disabled')).toBe(true);
  });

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
    const ticket = beginAuthSurface(registry, { ...linuxDo, surface: 'linuxdo-store' });
    const handoffOwner = prepareLinuxDoSurfaceOpen(registry);
    finishAuthSurface(registry, ticket.surface, 'switch-surface', { handoffOwner });
    showAuthSurface(registry, 'linuxdo-login');
    await trackAuthReconciliation(registry, ticket.source, Promise.resolve());
    expect(needsAccountHandoff(registry, ticket.source)).toBe(false);
    expect(canBeginSiteVerification(registry, ticket.source)).toBe(false);

    discardLinuxDoHandoffs(registry);
    expect(finishAuthSurface(registry, 'linuxdo-login', 'source-disabled')).toBeNull();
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
        (surface, reason, options) => finishAuthSurface(registry, surface, reason, options),
        { handoffOwner: visibleInstance }
      );
      showAuthSurface(registry, 'linuxdo-login');
      expect(prepareLinuxDoSurfaceOpen(registry)).toBe(visibleInstance);
      beginAuthSurface(registry, { ...identity, surface: 'linuxdo-login' });

      expect(takeLinuxDoCompanionHandoffs(registry)).toMatchObject([companion]);
      expect(takeLinuxDoCompanionHandoffs(registry)).toEqual([]);
      finishAuthSurface(registry, 'linuxdo-login', 'close-button');
      expect(prepareLinuxDoSurfaceOpen(registry)).toBeGreaterThan(visibleInstance);
    }
  );

  it('allows one visible surface while older close barriers reconcile', () => {
    const registry = createAuthSurfaceRegistry();
    beginAuthSurface(registry, { ...nodeLogin });

    closeOtherAuthSurfaces('yaohuo-login', (surface, reason) => {
      finishAuthSurface(registry, surface, reason);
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
    const first = beginAuthSurface(registry, { ...nodeLogin });
    finishAuthSurface(registry, 'nodeseek-login', 'close-button');

    const second = beginAuthSurface(registry, { ...nodeLogin });
    releaseAuthSurface(registry, 'nodeseek-login', first.generation);

    expect(second.generation).toBe(first.generation + 1);
    expect(registry.active['nodeseek-login']).toEqual({ ...second, phase: 'open' });
    expect(isAuthSurfaceVisible(registry, 'nodeseek-login')).toBe(true);
  });
});
