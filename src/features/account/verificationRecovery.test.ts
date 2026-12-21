import { expect, it, vi } from 'vitest';
import { resolveForumReadPlan } from '@/domain/forum/readPlan';
import type { ReadRecovery } from '@/platform/query/readRecovery';
import {
  continueWebsiteVerification,
  linuxDoReadDecision,
  nodeSeekAfterCheck,
  resumeVerifiedRead,
  sameRecoveryScope
} from './verificationRecovery';

function originalRead(): ReadRecovery {
  return { queryKey: ['visit'], isCurrent: () => true, resume: vi.fn(async () => 'completed' as const) };
}

it('allows anonymous Linux.do recovery only for the original public read and retires expired reading records', () => {
  const read = originalRead();
  read.plans = [
    resolveForumReadPlan('linuxdo', 'topic', true, {
      source: 'linuxdo',
      identityKey: 'linuxdo:anonymous',
      identityTrust: 'none',
      sessionEpoch: 1,
      authenticated: false,
      sourceEnabled: true,
      sessionTransitionPending: false
    })
  ];
  expect(linuxDoReadDecision(read, true, true, () => true)).toBe('resume');
  read.plans = [...read.plans, resolveForumReadPlan('linuxdo', 'account-data', true)];
  expect(linuxDoReadDecision(read, true, true, () => true)).toBe('login-required');
  expect(linuxDoReadDecision(read, false, true, () => false)).toBe('stale');
  expect(
    linuxDoReadDecision(
      {
        kind: 'reading',
        batchId: 1,
        isCurrent: () => true,
        isExpired: () => true,
        cancel: vi.fn(),
        resume: async () => 'completed' as const
      },
      false,
      true,
      () => true
    )
  ).toBe('stale');
  const scope = { sourceEnabled: true, identityKey: 'one', identityTrust: 'confirmed', sessionEpoch: 1 } as const;
  for (const change of [
    { sessionEpoch: 2 },
    { identityKey: 'two' },
    { sourceEnabled: false },
    { identityTrust: 'unknown' as const }
  ])
    expect(sameRecoveryScope(scope, { ...scope, ...change })).toBe(false);
});

it('separates a new NodeSeek login from recovery of an old page', () => {
  const read = originalRead();
  expect(nodeSeekAfterCheck('changed', null, false)).toBe('new-account');
  expect(nodeSeekAfterCheck('changed', read, false)).toBe('cancel');
  expect(nodeSeekAfterCheck('unknown', read, true)).toBe('wait');
  expect(nodeSeekAfterCheck('same', read, true)).toBe('resume');
  read.isCurrent = () => false;
  expect(nodeSeekAfterCheck('same', read, true)).toBe('cancel');
});

it('a logout challenge checks identity only, while a website-only challenge returns control to the user', async () => {
  const signal = new AbortController().signal;
  const recheck = vi.fn(async () => undefined);
  expect(await continueWebsiteVerification({ purpose: 'logout', recheck }, 'yaohuo', signal)).toBe('checked');
  expect(await continueWebsiteVerification({ purpose: 'website' }, 'yaohuo', signal)).toBe('manual');
  expect(recheck).toHaveBeenCalledTimes(1);
});

it('ignores a late result even if the transport ignored cancellation', async () => {
  const owner = new AbortController();
  const read = originalRead();
  const result = resumeVerifiedRead({ site: 'nodeseek', read }, owner.signal);
  owner.abort();
  expect(await result).toBe('stale');
  expect(await resumeVerifiedRead({ site: 'nodeseek', read }, owner.signal)).toBe('stale');
  expect(read.resume).toHaveBeenCalledTimes(1);
});
