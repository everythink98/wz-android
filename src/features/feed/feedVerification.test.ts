import { expect, it, vi } from 'vitest';
import { createFeedVerification } from './feedVerification';

it('keeps a pending recovery from silencing a new account or pull-to-refresh', async () => {
  const gate = createFeedVerification(vi.fn());
  const oldRead = Promise.withResolvers<void>();
  const opened = gate.openPrompt('account-a', 1);
  const pending = opened.resume(() => oldRead.promise);
  const error = { kind: 'verification-required' as const, message: 'verify' };
  gate.recordBlocked({ scope: 'account-a', at: 2, error });
  expect(gate.receiptFor('account-a')?.promptAt).toBeUndefined();

  gate.selectRead('account-b');
  gate.resetGroup();
  gate.recordBlocked({ scope: 'account-b', at: 3, error });
  expect(gate.receiptFor('account-b')?.promptAt).toBe(3);
  expect(gate.claimAutomaticPrompt(3)).toBe(true);

  gate.refresh();
  gate.recordBlocked({ scope: 'account-a', at: 4, error });
  expect(opened.isCurrentRound()).toBe(false);
  expect(gate.receiptFor('account-a')?.promptAt).toBe(4);
  oldRead.resolve();
  await pending;
});
