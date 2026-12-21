import { describe, expect, it } from 'vitest';
import type { SessionRuntimeSnapshot } from '@/domain/session/writableSessionGate';
import { createSessionRuntimeSnapshot } from '../../../tests/helpers/accountSessions';
import {
  forumReadOperationIsPublic,
  aggregateForumReadPlan,
  resolveForumReadPlan,
  type ForumReadOperation
} from './readPlan';

const session = (source: SessionRuntimeSnapshot['source'], overrides: Partial<SessionRuntimeSnapshot> = {}) =>
  createSessionRuntimeSnapshot(source, { sessionEpoch: 3, ...overrides });

const confirmed = { authenticated: true, identityTrust: 'confirmed' } as const;
const pending = { ...confirmed, sessionTransitionPending: true };
const publicRead = { state: 'ready', lane: 'public', cacheScope: 'public:omit' };

function blocked(source: SessionRuntimeSnapshot['source'], operation: ForumReadOperation, reason: string) {
  return { source, operation, sessionEpoch: 3, state: 'blocked', reason, cacheScope: 'blocked:' + reason };
}

describe('forum read plans', () => {
  it('keeps local quote expansion in the original account scope without granting a remote floor lookup', () => {
    expect(resolveForumReadPlan('v2ex', 'reply', true)).toMatchObject({
      state: 'ready',
      lane: 'local',
      transport: 'none',
      cacheScope: 'public:omit'
    });
    for (const source of ['nodeseek', 'yaohuo'] as const) {
      expect(resolveForumReadPlan(source, 'reply', true, session(source, confirmed))).toMatchObject({
        state: 'ready',
        lane: 'local',
        transport: 'none',
        cacheScope: 'authenticated:3'
      });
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

  it.each(['linuxdo', 'nodeseek'] as const)('keeps %s clearance on every public identity state', (source) => {
    for (const state of [
      { authenticated: false, identityTrust: 'none' as const },
      { authenticated: true, identityTrust: 'unknown' as const },
      { authenticated: true, identityTrust: 'confirmed' as const, sessionTransitionPending: true }
    ]) {
      expect(resolveForumReadPlan(source, 'topic', true, session(source, state))).toMatchObject({
        lane: 'public',
        transport: 'native-clearance-only'
      });
    }
    expect(resolveForumReadPlan(source, 'topic', true, session(source, confirmed))).toMatchObject({
      lane: 'authenticated',
      transport: 'managed-session'
    });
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
      sessionEpoch: 0,
      state: 'ready',
      lane: 'public',
      transport: 'native-no-cookie',
      cacheScope: 'public:omit'
    });
    expect(resolveForumReadPlan('linuxdo', 'topic', true, session('linuxdo'))).toMatchObject(publicRead);
    for (const source of ['linuxdo', 'nodeseek'] as const) {
      expect(resolveForumReadPlan(source, 'search', true, session(source))).toMatchObject({
        state: 'ready',
        lane: 'public',
        transport: 'none'
      });
    }
    expect(resolveForumReadPlan('linuxdo', 'user-profile', true, session('linuxdo', pending))).toMatchObject(
      publicRead
    );
  });

  it('separates Yaohuo local categories from its credential-required remote reads', () => {
    expect(resolveForumReadPlan('yaohuo', 'categories', true, session('yaohuo'))).toEqual({
      source: 'yaohuo',
      operation: 'categories',
      sessionEpoch: 3,
      state: 'ready',
      lane: 'local',
      transport: 'none',
      cacheScope: 'local'
    });
    expect(resolveForumReadPlan('yaohuo', 'categories', true, session('yaohuo', confirmed))).toMatchObject({
      state: 'ready',
      lane: 'authenticated',
      transport: 'managed-session'
    });
    expect(resolveForumReadPlan('yaohuo', 'feed', true, session('yaohuo'))).toEqual(
      blocked('yaohuo', 'feed', 'identity-unavailable')
    );
    expect(resolveForumReadPlan('yaohuo', 'topic', true, session('yaohuo', { identityTrust: 'none' }))).toEqual(
      blocked('yaohuo', 'topic', 'login-required')
    );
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
    expect(resolveForumReadPlan(source, operation, true, session(source))).toEqual(
      blocked(source, operation, 'identity-unavailable')
    );
  });

  it.each(['nodeseek', 'yaohuo'] as const)('requires the confirmed %s identity for private account data', (source) => {
    expect(forumReadOperationIsPublic(source, 'account-data')).toBe(false);
    const read = (state: Partial<SessionRuntimeSnapshot>) =>
      resolveForumReadPlan(source, 'account-data', true, session(source, state));
    expect(read({ identityTrust: 'none' })).toMatchObject({ state: 'blocked', reason: 'login-required' });
    expect(read(pending)).toMatchObject({ state: 'blocked', reason: 'identity-pending' });
    expect(read(confirmed)).toMatchObject({ state: 'ready', lane: 'authenticated', cacheScope: 'authenticated:3' });
  });

  it('keeps unknown identity terminal without blocking public reads or pretending logout', () => {
    const unknown = session('linuxdo', { identityTrust: 'unknown' });
    expect(resolveForumReadPlan('linuxdo', 'topic', true, unknown)).toMatchObject(publicRead);
    expect(resolveForumReadPlan('linuxdo', 'level', true, unknown)).toEqual(
      blocked('linuxdo', 'level', 'identity-unavailable')
    );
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
      cacheScope: 'authenticated:8',
      sessionEpoch: 8
    });
    expect(authenticated.cacheScope).not.toBe(publicPlan.cacheScope);
    expect(resolveForumReadPlan('linuxdo', 'topic', false, session('linuxdo'))).toEqual(
      blocked('linuxdo', 'topic', 'source-disabled')
    );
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
