import { describe, expect, it, vi } from 'vitest';
import { createStardustPayments } from './stardustPayments';

const outcomes = ['submitted', 'canceled', 'failed', 'unknown', 'throw'] as const;
type PaymentResult = Exclude<(typeof outcomes)[number], 'throw'>;

describe.each([true, false])('Stardust payment, oneTime=%s', (oneTime) => {
  it.each(outcomes)('keeps simultaneous keys independent and settles a %s result', async (outcome) => {
    const payments = createStardustPayments();
    const request = Promise.withResolvers<PaymentResult>();
    const duplicate = vi.fn(async () => 'submitted' as const);
    const other = vi.fn(async () => 'failed' as const);
    expect(payments.phase('A')).toBe('idle');
    const pending = payments.pay('A', oneTime, () => request.promise);
    expect(payments.phase('A')).toBe('paying');
    await expect(payments.pay('A', oneTime, duplicate)).resolves.toBeUndefined();
    await expect(payments.pay('B', oneTime, other)).resolves.toBe('failed');
    expect(other).toHaveBeenCalledOnce();
    expect(duplicate).not.toHaveBeenCalled();
    expect(payments.phase('B')).toBe('idle');

    if (outcome === 'throw') {
      const error = new Error('payment failed');
      const rejected = expect(pending).rejects.toBe(error);
      request.reject(error);
      await rejected;
    } else {
      request.resolve(outcome);
      await expect(pending).resolves.toBe(outcome);
    }
    const final = outcome === 'unknown' ? 'unknown' : outcome === 'submitted' && oneTime ? 'paid' : 'idle';
    expect(payments.phase('A')).toBe(final);
    await payments.pay('A', oneTime, duplicate);
    expect(duplicate).toHaveBeenCalledTimes(final === 'idle' ? 1 : 0);
  });
});
