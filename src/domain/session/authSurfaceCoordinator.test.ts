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
  isAuthTicketOpen,
  needsAccountHandoff,
  openSurfacePreparation,
  pendingAuthHandoff,
  promoteUnresolvedReconciliations,
  releaseAuthSurfaceTickets,
  showAuthSurface
} from './authSurfaceCoordinator';

describe('auth surface coordinator', () => {
  const linuxDo = { source: 'linuxdo', identityKey: 'linuxdo:7', sessionEpoch: 2 } as const;
  const nodeSeek = { source: 'nodeseek', identityKey: 'nodeseek:17', sessionEpoch: 4 } as const;
  const nodeLogin = { ...nodeSeek, surface: 'nodeseek-login' } as const;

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
    finishAuthSurface(registry, first.ticket, 'cancel');
    const closing = claimAuthSurfaceReconciliation(registry, 'linuxdo', {
      kind: 'closed',
      ticket: first.ticket,
      untouchedLogin: true
    })!;
    expect(closing.untouchedTicket).toEqual(first.ticket);
    expect(closing.ownsDocuments()).toBe(true);
    const next = beginAccountSurface(registry, 'linuxdo-login', true, account, prepare);
    finishAuthSurface(registry, next.ticket, 'authoritative-recovery');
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
    finishAuthSurface(registry, first.ticket, 'cancel');
    expect(openSurfacePreparation(registry, 'linuxdo')).toBeUndefined();
    expect(
      claimAuthSurfaceReconciliation(registry, 'linuxdo', {
        kind: 'closed',
        ticket: first.ticket,
        untouchedLogin: true
      })!.untouchedTicket
    ).toBeUndefined();
  });

  it('requires a fresh marker when retrying a failed login preparation on the same page', async () => {
    const registry = createAuthSurfaceRegistry();
    const open = (marker: Promise<void>) => {
      const { preparation } = beginAccountSurface(registry, 'linuxdo-login', true, account, () => marker);
      if (!preparation) throw new Error('Expected a new login preparation');
      return preparation;
    };
    const failed = open(Promise.reject(new Error('storage failure')));
    await failed.promise.catch(() => failed.failed('登录会话保存失败'));
    expect(failed.ready).toBe(false);

    const retry = open(Promise.resolve());
    expect(openSurfacePreparation(registry, 'linuxdo')).toBe(retry);
    expect(retry.ready).toBe(false);
    expect(retry.error).toBe('');
    await retry.promise.then(() => retry.prepared());
    expect(retry.ready).toBe(true);
    expect(failed.ready).toBe(false);
  });

  it('keeps a failed companion blocked through retry without interrupting other sites', async () => {
    const registry = createAuthSurfaceRegistry();
    const ticket = beginAuthSurface(registry, { ...nodeSeek, surface: 'nodeimage-auth', sessionEpoch: 1 });
    finishAuthSurface(registry, ticket, 'close-button');
    const stillSaving = Promise.withResolvers<void>();
    const first = trackAuthReconciliation(registry, ticket.source, stillSaving.promise);
    await trackAuthReconciliation(registry, ticket.source, Promise.resolve());
    expect(pendingAuthHandoff(registry, 'linuxdo')).toBeUndefined();
    expect(needsAccountHandoff(registry, ticket.source)).toBe(false);
    stillSaving.reject(new Error('offline'));
    await expect(first).rejects.toThrow('offline');
    expect(needsAccountHandoff(registry, ticket.source)).toBe(true);
    expect(needsAccountHandoff(registry, 'linuxdo')).toBe(false);
    const retry = Promise.withResolvers<void>();
    const second = trackAuthReconciliation(registry, ticket.source, retry.promise);
    expect(needsAccountHandoff(registry, ticket.source)).toBe(true);
    releaseAuthSurfaceTickets(registry, [ticket]);
    retry.resolve();
    await second;
    expect(needsAccountHandoff(registry, ticket.source)).toBe(false);
  });

  it('blocks a second linux.do document until the reading handoff settles', async () => {
    const registry = createAuthSurfaceRegistry();
    beginAuthSurface(registry, { ...linuxDo, surface: 'linuxdo-credit' }, false);
    closeOtherAuthSurfaces(registry, 'linuxdo-login', (surface, reason) => {
      const ticket = registry.active[surface];
      if (ticket) finishAuthSurface(registry, ticket, reason);
    });
    showAuthSurface(registry, 'linuxdo-login');
    await trackAuthReconciliation(registry, 'linuxdo', Promise.resolve());
    const closed = finishAuthSurface(registry, 'linuxdo-reading', 'authoritative-recovery');
    expect(closed?.companions).toMatchObject([{ surface: 'linuxdo-credit' }]);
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

      expect(finishAuthSurface(registry, ticket, reason)).toMatchObject({
        shouldReconcile: false
      });
      expect(registry.visible).toBeNull();
      expect(hasAuthSurfaceBarrierForSource(registry, source)).toBe(true);
      releaseAuthSurfaceTickets(registry, [ticket]);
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

  it('offers one retry when a disabled reading document leaves a companion without work', async () => {
    const registry = createAuthSurfaceRegistry();
    const ticket = beginAuthSurface(registry, { ...linuxDo, surface: 'linuxdo-store' });
    closeOtherAuthSurfaces(registry, 'linuxdo-login', (surface, reason) => {
      if (surface === ticket.surface) finishAuthSurface(registry, ticket, reason);
    });
    showAuthSurface(registry, 'linuxdo-login');
    await trackAuthReconciliation(registry, ticket.source, Promise.resolve());
    expect(needsAccountHandoff(registry, ticket.source)).toBe(false);
    expect(canBeginSiteVerification(registry, ticket.source)).toBe(false);

    discardLinuxDoHandoffs(registry);
    expect(finishAuthSurface(registry, 'linuxdo-reading', 'source-disabled')?.companions).toEqual([]);
    expect(promoteUnresolvedReconciliations(registry, ticket.source)).toBe(true);
    expect(pendingAuthHandoff(registry, ticket.source)).toBeUndefined();
    expect(needsAccountHandoff(registry, ticket.source)).toBe(true);
    expect(promoteUnresolvedReconciliations(registry, ticket.source)).toBe(false);
    expect(hasAuthSurfaceBarrierForSource(registry, ticket.source)).toBe(true);
    expect(canBeginSiteVerification(registry, ticket.source)).toBe(true);
  });

  it('does not transfer a replacement document to an earlier login', () => {
    const registry = createAuthSurfaceRegistry();
    const credit = { ...linuxDo, surface: 'linuxdo-credit' } as const;
    const first = beginAuthSurface(registry, credit, false);
    closeOtherAuthSurfaces(registry, 'linuxdo-login', (name, reason) => {
      if (name === first.surface) finishAuthSurface(registry, first, reason);
    });
    showAuthSurface(registry, 'linuxdo-login');
    const replacement = beginAuthSurface(registry, credit, false);
    expect(finishAuthSurface(registry, first, 'success')).toBeNull();
    expect(finishAuthSurface(registry, 'linuxdo-reading', 'close-button')?.companions).toEqual([]);
    expect(isAuthTicketOpen(registry, replacement)).toBe(true);
  });

  it('allows one visible surface while older close barriers reconcile', () => {
    const registry = createAuthSurfaceRegistry();
    const first = beginAuthSurface(registry, { ...nodeLogin });

    closeOtherAuthSurfaces(registry, 'yaohuo-login', (surface, reason) => {
      if (surface === first.surface) finishAuthSurface(registry, first, reason);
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
});
