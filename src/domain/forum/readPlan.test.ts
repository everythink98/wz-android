import { describe, expect, it } from 'vitest';
import type { SessionRuntimeSnapshot } from '@/domain/session/writableSessionGate';
import { createSessionRuntimeSnapshot } from '../../../tests/helpers/accountSessions';
import {
  aggregateForumReadPlan,
  resolveForumReadPlan,
  sameReadAccess,
  type ForumReadOperation,
  type ForumReadPlan
} from './readPlan';

const session = (source: SessionRuntimeSnapshot['source'], overrides: Partial<SessionRuntimeSnapshot> = {}) =>
  createSessionRuntimeSnapshot(source, { sessionEpoch: 3, ...overrides });

const confirmed = { authenticated: true, identityTrust: 'confirmed' } as const;
const pending = { ...confirmed, sessionTransitionPending: true };

describe('forum read plans', () => {
  it('keeps local quote expansion in the original account scope without granting a remote floor lookup', () => {
    const localQuote = { state: 'ready', lane: 'local', transport: 'none' };
    const v2ex = resolveForumReadPlan('v2ex', 'reply', true);
    expect(v2ex).toMatchObject({ ...localQuote, sessionEpoch: 0 });
    expect(v2ex.cacheScope).toBe(resolveForumReadPlan('v2ex', 'topic', true).cacheScope);
    for (const source of ['nodeseek', 'yaohuo'] as const) {
      const owner = session(source, confirmed);
      const quote = resolveForumReadPlan(source, 'reply', true, owner);
      expect(quote).toMatchObject({ ...localQuote, sessionEpoch: 3 });
      expect(quote.cacheScope).toBe(resolveForumReadPlan(source, 'topic', true, owner).cacheScope);
      expect(quote.cacheScope).not.toBe(
        resolveForumReadPlan(source, 'reply', true, { ...owner, sessionEpoch: 4 }).cacheScope
      );
    }
    expect(resolveForumReadPlan('yaohuo', 'reply', true, session('yaohuo', { identityTrust: 'none' }))).toMatchObject({
      state: 'blocked',
      reason: 'login-required'
    });
    expect(resolveForumReadPlan('linuxdo', 'reply', true, session('linuxdo', confirmed))).toMatchObject({
      state: 'ready',
      lane: 'authenticated',
      transport: 'managed-session'
    });
  });

  it.each(['linuxdo', 'nodeseek'] as const)('allows public %s reads without granting account access', (source) => {
    const anonymous = session(source, { identityTrust: 'none' });
    for (const operation of ['topic', 'user-profile', 'search'] as const) {
      const read = (owner: SessionRuntimeSnapshot) => resolveForumReadPlan(source, operation, true, owner);
      const privateRead = read(session(source, confirmed));
      const publicRead = read(anonymous);
      expect(privateRead).toMatchObject({ state: 'ready', lane: 'authenticated', transport: 'managed-session' });
      expect(privateRead.cacheScope).not.toBe(publicRead.cacheScope);
      for (const access of [
        anonymous,
        session(source, { authenticated: true, identityTrust: 'unknown' }),
        session(source, pending)
      ]) {
        expect(read(access)).toMatchObject({
          state: 'ready',
          lane: 'public',
          transport: operation === 'search' ? 'none' : 'native-clearance-only',
          cacheScope: publicRead.cacheScope
        });
      }
    }
  });

  it('separates Yaohuo local categories from its credential-required remote reads', () => {
    const local = resolveForumReadPlan('yaohuo', 'categories', true, session('yaohuo'));
    const remote = resolveForumReadPlan('yaohuo', 'categories', true, session('yaohuo', confirmed));
    expect(local).toMatchObject({ state: 'ready', lane: 'local', transport: 'none' });
    expect(remote).toMatchObject({ state: 'ready', lane: 'authenticated', transport: 'managed-session' });
    expect(local.cacheScope).not.toBe(remote.cacheScope);
    expect(resolveForumReadPlan('yaohuo', 'feed', true, session('yaohuo'))).toMatchObject({
      state: 'blocked',
      reason: 'identity-unavailable'
    });
  });

  it.each<ForumReadOperation>(['user-resolution', 'semantic-search', 'search-tags', 'search-users', 'level'])(
    'keeps %s credential-required while identity is unknown',
    (operation) => {
      const source = operation === 'user-resolution' ? 'nodeseek' : 'linuxdo';
      expect(resolveForumReadPlan(source, operation, true, session(source))).toMatchObject({
        source,
        operation,
        sessionEpoch: 3,
        state: 'blocked',
        reason: 'identity-unavailable'
      });
    }
  );

  it.each(['linuxdo', 'nodeseek', 'yaohuo'] as const)(
    'requires the confirmed %s identity for private account data',
    (source) => {
      const read = (state: Partial<SessionRuntimeSnapshot>) =>
        resolveForumReadPlan(source, 'account-data', true, session(source, state));
      const loggedOut = read({ identityTrust: 'none' });
      const unknown = read({ identityTrust: 'unknown' });
      const duringLogin = read(pending);
      const disabled = read({ ...confirmed, sourceEnabled: false });
      const active = read(confirmed);
      const publicRead = resolveForumReadPlan(source, 'topic', true, session(source, { identityTrust: 'none' }));
      expect(loggedOut).toMatchObject({ state: 'blocked', reason: 'login-required' });
      expect(duringLogin).toMatchObject({ state: 'blocked', reason: 'identity-pending' });
      expect(unknown).toMatchObject({ state: 'blocked', reason: 'identity-unavailable' });
      expect(disabled).toMatchObject({ state: 'blocked', reason: 'source-disabled' });
      expect(active).toMatchObject({ state: 'ready', lane: 'authenticated', sessionEpoch: 3 });
      for (const blocked of [loggedOut, unknown, duringLogin, disabled]) {
        expect(blocked.cacheScope).not.toBe(active.cacheScope);
        if (publicRead.state === 'ready') expect(blocked.cacheScope).not.toBe(publicRead.cacheScope);
      }
      expect(read({ ...confirmed, sessionEpoch: 4 }).cacheScope).not.toBe(active.cacheScope);
    }
  );

  it('shares an aggregate cache across reorderings only within the same sites and account access', () => {
    const v2ex = resolveForumReadPlan('v2ex', 'feed', true);
    const signedIn = (source: 'linuxdo' | 'nodeseek', sessionEpoch: number) =>
      resolveForumReadPlan(source, 'feed', true, session(source, { ...confirmed, sessionEpoch }));
    const nodeSeek = signedIn('nodeseek', 4);
    const scope = (...sites: ForumReadPlan[]) => aggregateForumReadPlan('feed', sites).cacheScope;
    const current = scope(v2ex, nodeSeek);
    expect(scope(nodeSeek, v2ex)).toBe(current);
    expect(scope(v2ex)).not.toBe(current);
    expect(scope(v2ex, signedIn('linuxdo', 4))).not.toBe(current);
    expect(scope(v2ex, signedIn('nodeseek', 5))).not.toBe(current);
    expect(scope(v2ex, resolveForumReadPlan('nodeseek', 'feed', true, session('nodeseek')))).not.toBe(current);
    expect(scope(resolveForumReadPlan('v2ex', 'feed', false))).not.toBe(scope(v2ex));
  });

  it('ignores a change of blocking reason only within one aggregate Feed session', () => {
    const blocked = (
      identityBlock: 'identity-pending' | 'identity-unavailable',
      sessionEpoch = 3,
      operation: ForumReadOperation = 'feed'
    ) => resolveForumReadPlan('yaohuo', operation, true, { ...session('yaohuo', { sessionEpoch }), identityBlock });
    const waiting = blocked('identity-pending');
    const unavailable = blocked('identity-unavailable');
    const allowed = resolveForumReadPlan('yaohuo', 'feed', true, session('yaohuo', confirmed));
    const scope = (plan: ForumReadPlan) => aggregateForumReadPlan('feed', [plan]).cacheScope;
    expect(scope(waiting)).toBe(scope(unavailable));
    expect(sameReadAccess(waiting, unavailable, 'all')).toBe(true);
    expect(sameReadAccess(waiting, unavailable)).toBe(false);
    expect(
      sameReadAccess(blocked('identity-pending', 3, 'search'), blocked('identity-unavailable', 3, 'search'), 'all')
    ).toBe(false);
    for (const other of [allowed, blocked('identity-pending', 4)]) {
      expect(scope(waiting)).not.toBe(scope(other));
      expect(sameReadAccess(waiting, other, 'all')).toBe(false);
      expect(sameReadAccess(other, waiting, 'all')).toBe(false);
    }
  });
});
