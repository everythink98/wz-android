import { describe, expect, it } from 'vitest';
import type { SessionRuntimeSnapshot } from '@/domain/session/writableSessionGate';
import {
  forumReadOperationIsPublic,
  aggregateForumReadPlan,
  resolveForumReadPlan,
  type ForumReadOperation
} from './readPlan';

function session(
  source: SessionRuntimeSnapshot['source'],
  overrides: Partial<SessionRuntimeSnapshot> = {}
): SessionRuntimeSnapshot {
  return {
    source,
    authenticated: false,
    authSurfaceOpen: false,
    identityKey: `${source}:anonymous`,
    identityTrust: 'unknown',
    sessionEpoch: 3,
    sourceEnabled: true,
    ...overrides
  };
}

describe('forum read plans', () => {
  it.each(['linuxdo', 'nodeseek'] as const)('keeps %s clearance on every public identity state', (source) => {
    for (const state of [
      { authenticated: false, identityTrust: 'none' as const },
      { authenticated: true, identityTrust: 'unknown' as const },
      { authenticated: true, identityTrust: 'confirmed' as const, authSurfaceOpen: true }
    ]) {
      expect(resolveForumReadPlan(source, 'topic', true, session(source, state))).toMatchObject({
        lane: 'public',
        transport: 'native-clearance-only'
      });
    }
    expect(
      resolveForumReadPlan(
        source,
        'topic',
        true,
        session(source, {
          authenticated: true,
          identityTrust: 'confirmed'
        })
      )
    ).toMatchObject({ lane: 'authenticated', transport: 'managed-session' });
  });
  it('keeps public reads available while identity is unknown or an auth surface is open', () => {
    expect(
      ['v2ex', 'linuxdo', 'nodeseek'].filter((source) =>
        forumReadOperationIsPublic(source as SessionRuntimeSnapshot['source'] | 'v2ex', 'search')
      )
    ).toEqual(['v2ex', 'linuxdo', 'nodeseek']);
    expect(forumReadOperationIsPublic('yaohuo', 'search')).toBe(false);
    expect(resolveForumReadPlan('v2ex', 'topic', true)).toEqual({
      source: 'v2ex',
      operation: 'topic',
      state: 'ready',
      lane: 'public',
      transport: 'native-no-cookie',
      cacheScope: 'public:omit'
    });
    expect(resolveForumReadPlan('linuxdo', 'topic', true, session('linuxdo'))).toMatchObject({
      state: 'ready',
      lane: 'public',
      cacheScope: 'public:omit'
    });
    expect(resolveForumReadPlan('linuxdo', 'search', true, session('linuxdo'))).toMatchObject({
      state: 'ready',
      lane: 'public',
      transport: 'none'
    });
    expect(resolveForumReadPlan('nodeseek', 'search', true, session('nodeseek'))).toMatchObject({
      state: 'ready',
      lane: 'public',
      transport: 'none'
    });
    expect(
      resolveForumReadPlan(
        'linuxdo',
        'user-profile',
        true,
        session('linuxdo', { authenticated: true, authSurfaceOpen: true, identityTrust: 'confirmed' })
      )
    ).toMatchObject({ state: 'ready', lane: 'public', cacheScope: 'public:omit' });
  });

  it('separates Yaohuo local categories from its credential-required remote reads', () => {
    expect(resolveForumReadPlan('yaohuo', 'categories', true, session('yaohuo'))).toEqual({
      source: 'yaohuo',
      operation: 'categories',
      state: 'ready',
      lane: 'local',
      transport: 'none',
      cacheScope: 'local'
    });
    expect(
      resolveForumReadPlan(
        'yaohuo',
        'categories',
        true,
        session('yaohuo', {
          authenticated: true,
          identityTrust: 'confirmed'
        })
      )
    ).toMatchObject({ state: 'ready', lane: 'authenticated', transport: 'managed-session' });
    expect(resolveForumReadPlan('yaohuo', 'feed', true, session('yaohuo'))).toEqual({
      source: 'yaohuo',
      operation: 'feed',
      state: 'blocked',
      reason: 'identity-unavailable',
      cacheScope: 'blocked:identity-unavailable'
    });
    expect(resolveForumReadPlan('yaohuo', 'topic', true, session('yaohuo', { identityTrust: 'none' }))).toEqual({
      source: 'yaohuo',
      operation: 'topic',
      state: 'blocked',
      reason: 'login-required',
      cacheScope: 'blocked:login-required'
    });
  });

  it.each<ForumReadOperation>([
    'user-resolution',
    'semantic-search',
    'search-tags',
    'search-users',
    'level',
    'account-data'
  ])('keeps %s credential-required while identity is unknown', (operation) => {
    const source = operation === 'user-resolution' ? 'nodeseek' : 'linuxdo';
    expect(resolveForumReadPlan(source, operation, true, session(source))).toEqual({
      source,
      operation,
      state: 'blocked',
      reason: 'identity-unavailable',
      cacheScope: 'blocked:identity-unavailable'
    });
  });

  it.each(['nodeseek', 'yaohuo'] as const)('requires the confirmed %s identity for private account data', (source) => {
    expect(forumReadOperationIsPublic(source, 'account-data')).toBe(false);
    expect(
      resolveForumReadPlan(source, 'account-data', true, session(source, { identityTrust: 'none' }))
    ).toMatchObject({
      state: 'blocked',
      reason: 'login-required'
    });
    expect(
      resolveForumReadPlan(
        source,
        'account-data',
        true,
        session(source, {
          authenticated: true,
          identityTrust: 'confirmed',
          authSurfaceOpen: true
        })
      )
    ).toMatchObject({ state: 'blocked', reason: 'identity-pending' });
    expect(
      resolveForumReadPlan(
        source,
        'account-data',
        true,
        session(source, {
          authenticated: true,
          identityTrust: 'confirmed'
        })
      )
    ).toMatchObject({ state: 'ready', lane: 'authenticated', cacheScope: 'authenticated:3' });
  });

  it('keeps unknown identity terminal without blocking public reads or pretending logout', () => {
    const unknown = session('linuxdo', { identityTrust: 'unknown' });
    expect(resolveForumReadPlan('linuxdo', 'topic', true, unknown)).toMatchObject({
      state: 'ready',
      lane: 'public',
      cacheScope: 'public:omit'
    });
    expect(resolveForumReadPlan('linuxdo', 'level', true, unknown)).toEqual({
      source: 'linuxdo',
      operation: 'level',
      state: 'blocked',
      reason: 'identity-unavailable',
      cacheScope: 'blocked:identity-unavailable'
    });
  });

  it('isolates authenticated cache scope and makes disabled state authoritative', () => {
    const authenticated = resolveForumReadPlan(
      'linuxdo',
      'topic',
      true,
      session('linuxdo', {
        authenticated: true,
        identityKey: 'linuxdo:42',
        identityTrust: 'confirmed',
        sessionEpoch: 8
      })
    );
    const publicPlan = resolveForumReadPlan('linuxdo', 'topic', true, session('linuxdo'));

    expect(authenticated).toMatchObject({
      state: 'ready',
      lane: 'authenticated',
      cacheScope: 'authenticated:8'
    });
    expect(authenticated.cacheScope).not.toBe(publicPlan.cacheScope);
    expect(resolveForumReadPlan('linuxdo', 'topic', false, session('linuxdo'))).toEqual({
      source: 'linuxdo',
      operation: 'topic',
      state: 'blocked',
      reason: 'source-disabled',
      cacheScope: 'blocked:source-disabled'
    });
  });

  it('canonicalizes an aggregate plan snapshot without making user order part of the key', () => {
    const v2ex = resolveForumReadPlan('v2ex', 'feed', true);
    const nodeSeek = resolveForumReadPlan(
      'nodeseek',
      'feed',
      true,
      session('nodeseek', {
        authenticated: true,
        identityTrust: 'confirmed',
        sessionEpoch: 4
      })
    );
    const aggregate = aggregateForumReadPlan('feed', [v2ex, nodeSeek]);
    expect(aggregate.cacheScope).toBe('nodeseek:authenticated:4,v2ex:public:omit');
    expect(aggregate.cacheScope).toBe(aggregateForumReadPlan('feed', [nodeSeek, v2ex]).cacheScope);
    expect(aggregateForumReadPlan('feed', [v2ex]).cacheScope).not.toBe(
      aggregateForumReadPlan('feed', [resolveForumReadPlan('v2ex', 'feed', false)]).cacheScope
    );
  });
});
