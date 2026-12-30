import { describe, expect, it, vi } from 'vitest';
import {
  ensureWritableSessionTicket,
  validateWritableSessionTicket,
  WritableSessionBlockedError,
  type WritableSessionSnapshot
} from './writableSessionGate';

const confirmed: WritableSessionSnapshot = {
  source: 'nodeseek',
  sourceEnabled: true,
  authenticated: true,
  sessionTransitionPending: false,
  identityKey: 'nodeseek:42',
  identityTrust: 'confirmed',
  sessionEpoch: 3
};

describe('writable session gate', () => {
  it('refuses admission and stale tickets when a runtime omits source availability', async () => {
    const incomplete = { ...confirmed };
    Reflect.deleteProperty(incomplete, 'sourceEnabled');
    const reconcile = vi.fn();
    await expect(ensureWritableSessionTicket(() => incomplete, reconcile)).rejects.toMatchObject({
      reason: 'source-disabled'
    });
    expect(
      validateWritableSessionTicket({ source: 'nodeseek', identityKey: 'nodeseek:42', sessionEpoch: 3 }, incomplete)
    ).toBe(false);
    expect(reconcile).not.toHaveBeenCalled();
  });

  it('does not probe a clean confirmed session', async () => {
    const reconcile = vi.fn();

    await expect(ensureWritableSessionTicket(() => confirmed, reconcile)).resolves.toEqual({
      source: 'nodeseek',
      identityKey: 'nodeseek:42',
      sessionEpoch: 3
    });
    expect(reconcile).not.toHaveBeenCalled();
  });

  it('only issues a ticket after a dirty session reconciles to the same identity', async () => {
    let snapshot: WritableSessionSnapshot = { ...confirmed, identityTrust: 'unknown' };
    const reconcile = vi.fn(async () => {
      snapshot = confirmed;
      return { status: 'same' as const };
    });

    await expect(ensureWritableSessionTicket(() => snapshot, reconcile)).resolves.toEqual({
      source: 'nodeseek',
      identityKey: 'nodeseek:42',
      sessionEpoch: 3
    });
    expect(reconcile).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['changed', 'identity_changed'],
    ['anonymous', 'login_required'],
    ['unknown', 'identity_unavailable'],
    ['stale', 'stale']
  ] as const)('rejects %s even if the snapshot again confirms the same user', async (status, reason) => {
    let snapshot: WritableSessionSnapshot = { ...confirmed, identityTrust: 'unknown' };
    const ticket = ensureWritableSessionTicket(
      () => snapshot,
      async () => {
        snapshot = confirmed;
        return { status };
      }
    );
    await expect(ticket).rejects.toBeInstanceOf(WritableSessionBlockedError);
    await expect(ticket).rejects.toMatchObject({ reason });
  });

  it('invalidates a ticket before upload or transport when identity state changes', () => {
    const ticket = {
      source: 'nodeseek' as const,
      identityKey: 'nodeseek:42',
      sessionEpoch: 3
    };

    expect(validateWritableSessionTicket(ticket, confirmed)).toBe(true);
    expect(validateWritableSessionTicket(ticket, { ...confirmed, sessionEpoch: 4 })).toBe(false);
    expect(validateWritableSessionTicket(ticket, { ...confirmed, identityKey: 'nodeseek:84' })).toBe(false);
    expect(validateWritableSessionTicket(ticket, { ...confirmed, identityTrust: 'unknown' })).toBe(false);
    expect(validateWritableSessionTicket(ticket, { ...confirmed, sessionTransitionPending: true })).toBe(false);
  });

  it('fails closed before reconciliation and invalidates old tickets when its source is disabled', async () => {
    const reconcile = vi.fn();
    const disabled = { ...confirmed, sourceEnabled: false };

    await expect(ensureWritableSessionTicket(() => disabled, reconcile)).rejects.toMatchObject({
      reason: 'source-disabled'
    });
    expect(reconcile).not.toHaveBeenCalled();
    expect(
      validateWritableSessionTicket({ source: 'nodeseek', identityKey: 'nodeseek:42', sessionEpoch: 3 }, disabled)
    ).toBe(false);
  });

  it.each(['same', 'anonymous', 'stale'] as const)(
    'reports source disablement after a pending %s reconciliation',
    async (status) => {
      let snapshot: WritableSessionSnapshot = { ...confirmed, identityTrust: 'unknown', sourceEnabled: true };
      const reconciliation = Promise.withResolvers<{ status: typeof status }>();
      const ticket = ensureWritableSessionTicket(
        () => snapshot,
        () => reconciliation.promise
      );

      snapshot = { ...confirmed, sourceEnabled: false };
      reconciliation.resolve({ status });

      await expect(ticket).rejects.toMatchObject({ reason: 'source-disabled' });
    }
  );

  it.each([
    { after: { authenticated: false, identityTrust: 'none' as const }, reason: 'login_required' },
    { after: { identityTrust: 'unknown' as const }, reason: 'identity_unavailable' },
    { after: { sessionTransitionPending: true }, reason: 'identity_pending' },
    { after: { identityKey: 'nodeseek:84' }, reason: 'identity_changed' }
  ])('preserves $reason when reconciliation leaves the source enabled', async ({ after, reason }) => {
    let snapshot: WritableSessionSnapshot = { ...confirmed, identityTrust: 'unknown', sourceEnabled: true };
    await expect(
      ensureWritableSessionTicket(
        () => snapshot,
        async () => {
          snapshot = { ...confirmed, ...after, sourceEnabled: true };
          return { status: 'same' };
        }
      )
    ).rejects.toMatchObject({ reason });
  });

  it('reports an unchanged anonymous reconciliation as login-required', async () => {
    let anonymous: WritableSessionSnapshot = {
      ...confirmed,
      authenticated: false,
      identityKey: 'nodeseek:anonymous',
      identityTrust: 'unknown'
    };
    await expect(
      ensureWritableSessionTicket(
        () => anonymous,
        async () => {
          anonymous = { ...anonymous, identityTrust: 'none' };
          return { status: 'same' };
        }
      )
    ).rejects.toMatchObject({ reason: 'login_required' });
  });

  it('blocks an open auth surface without probing the account endpoint', async () => {
    const reconcile = vi.fn();

    await expect(
      ensureWritableSessionTicket(() => ({ ...confirmed, sessionTransitionPending: true }), reconcile)
    ).rejects.toMatchObject({ reason: 'identity_pending' });
    expect(reconcile).not.toHaveBeenCalled();
  });
});
