import { expect, it } from 'vitest';
import { notificationReadAction } from './notificationReadBlocks';

it.each([
  ['verification-required', 'verify'],
  ['login-required', 'login'],
  ['login-expired', 'login'],
  ['permission-denied', 'retry'],
  ['ordinary', 'retry'],
  [undefined, 'retry']
] as const)('offers the expected notification recovery action for %s', (kind, action) => {
  expect(notificationReadAction(kind && { kind, message: 'failed' })).toBe(action);
});
