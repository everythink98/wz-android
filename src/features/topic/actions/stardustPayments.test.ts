import { describe, expect, it, vi } from 'vitest';
import { nodeSeekStardustStatus } from '@/domain/forum/nodeSeekStardust';
import { createStardustPayments } from './stardustPayments';

const outcomes = ['submitted', 'canceled', 'failed', 'unknown', 'throw'] as const;
type PaymentResult = Exclude<(typeof outcomes)[number], 'throw'>;

describe.each([true, false])('Stardust payment, oneTime=%s', (oneTime) => {
  it.each(outcomes)('keeps simultaneous keys independent and settles a %s result', async (outcome) => {
    const payments = createStardustPayments();
    const request = Promise.withResolvers<PaymentResult>();
    const duplicate = vi.fn(async () => 'submitted' as const);
    const other = vi.fn(async () => 'failed' as const);
    const release = payments.subscribe('A', () => {});
    expect(payments.snapshot('A')).toBeUndefined();
    const pending = payments.pay('A', oneTime, () => request.promise);
    expect(payments.snapshot('A')?.phase).toBe('paying');
    await expect(payments.pay('A', oneTime, duplicate)).resolves.toBeUndefined();
    await expect(payments.pay('B', oneTime, other)).resolves.toBe('failed');
    expect(other).toHaveBeenCalledOnce();
    expect(duplicate).not.toHaveBeenCalled();
    expect(payments.snapshot('B')).toBeUndefined();

    if (outcome === 'throw') {
      const error = new Error('payment failed');
      const rejected = expect(pending).rejects.toBe(error);
      request.reject(error);
      await rejected;
    } else {
      request.resolve(outcome);
      await expect(pending).resolves.toBe(outcome);
    }
    const final = outcome === 'unknown' ? 'unknown' : outcome === 'submitted' && oneTime ? 'closed' : 'idle';
    expect(payments.snapshot('A')?.phase ?? 'idle').toBe(final);
    release();
    expect(payments.snapshot('A')?.phase ?? 'idle').toBe(final);
    await payments.pay('A', oneTime, duplicate);
    expect(duplicate).toHaveBeenCalledTimes(final === 'idle' ? 1 : 0);
  });

  it('keeps a single-use receipt even when the last card disappeared before confirmation', async () => {
    const payments = createStardustPayments();
    const request = Promise.withResolvers<'submitted'>();
    const release = payments.subscribe('A', () => {});
    const pending = payments.pay('A', oneTime, () => request.promise);
    release();
    request.resolve('submitted');
    await pending;
    const duplicate = vi.fn(async () => 'canceled' as const);
    await payments.pay('A', oneTime, duplicate);
    expect(duplicate).toHaveBeenCalledTimes(oneTime ? 0 : 1);
  });

  it('keeps the new attempt locked after an earlier review completes late', async () => {
    const payments = createStardustPayments();
    const send = vi.fn(async () => 'unknown' as const);
    await payments.pay('A', oneTime, send);
    const first = payments.snapshot('A');
    if (first?.phase !== 'unknown') throw new Error('missing pending payment');
    payments.reviewed(
      'A',
      first.review,
      nodeSeekStardustStatus({ pages: [{ records: [], continuation: { kind: 'unavailable' } }], oneTime })
    );
    expect(payments.snapshot('A')).toBe(first);
    const empty = nodeSeekStardustStatus({ pages: [{ records: [], continuation: { kind: 'end' } }], oneTime });
    payments.reviewed('A', first.review, empty);
    expect(send).toHaveBeenCalledOnce();
    expect(payments.snapshot('A')).toBeUndefined();
    await payments.pay('A', oneTime, send);
    payments.reviewed('A', first.review, empty);
    expect(payments.snapshot('A')?.phase).toBe('unknown');
    await payments.pay('A', oneTime, send);
    expect(send).toHaveBeenCalledTimes(2);
  });
});
