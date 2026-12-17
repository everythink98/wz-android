import { describe, expect, it, vi } from 'vitest';
import { feedOutcomeKind } from './useFeedController';
import type { SourceErrors } from '@/domain/forum/models';

vi.mock('@/platform/android/newTopicBackground', () => ({ holdNewTopicSubscription: vi.fn() }));

describe('feedOutcomeKind', () => {
  const verify: SourceErrors = { linuxdo: { kind: 'verification-required', message: 'verify' } };
  it.each([
    { expected: 'data', itemCount: 1, errors: {} },
    { expected: 'empty', itemCount: 0, errors: {} },
    { expected: 'partial', itemCount: 1, errors: { v2ex: { kind: 'ordinary', message: 'timeout' } } },
    { expected: 'error', itemCount: 0, errors: { v2ex: { kind: 'ordinary', message: 'timeout' } } },
    { expected: 'error', itemCount: 0, errors: { v2ex: { kind: 'permission-denied', message: 'forbidden' } } },
    { expected: 'partial', itemCount: 1, errors: { v2ex: { kind: 'permission-denied', message: 'forbidden' } } },
    { expected: 'auth', itemCount: 1, errors: { nodeseek: { kind: 'verification-required', message: 'verify' } } },
    { expected: 'auth', itemCount: 0, errors: { linuxdo: { kind: 'login-expired', message: 'login' } } },
    { expected: 'partial', itemCount: 1, errors: verify, partialAuth: true },
    { expected: 'auth', itemCount: 0, errors: verify, partialAuth: true }
  ] satisfies { expected: string; itemCount: number; errors: SourceErrors; partialAuth?: boolean }[])(
    'classifies $itemCount items and $errors as $expected (partialAuth=$partialAuth)',
    ({ expected, itemCount, errors, partialAuth }) => {
      expect(feedOutcomeKind(itemCount, errors, partialAuth ? { partialAuth } : undefined)).toBe(expected);
    }
  );
});
