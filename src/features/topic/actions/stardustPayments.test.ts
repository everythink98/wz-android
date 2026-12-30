import { describe, expect, it, vi } from 'vitest';
import { createStardustPayments, stardustTransfer } from './stardustPayments';

const outcomes = ['submitted', 'canceled', 'failed', 'unknown', 'throw'] as const;
type PaymentResult = Exclude<(typeof outcomes)[number], 'throw'>;

it.each([
  { marker: 'before', outcome: 'submitted', repeats: 0 },
  { marker: 'during', outcome: 'submitted', repeats: 0 },
  { marker: 'during', outcome: 'unknown', repeats: 0 },
  { marker: 'never', outcome: 'submitted', repeats: 1 },
  { marker: 'before', outcome: 'failed', repeats: 1 }
] as const)(
  'settles a $outcome payment after recycling both cards (single-use marker: $marker)',
  async ({ marker, outcome, repeats }) => {
    const payments = createStardustPayments();
    const receive = { receiverMemberId: '42', amount: 3, refId: 100, description: '', oneTime: false };
    const transfer = stardustTransfer('7', 'session', receive);
    const { paymentKey, recordsKey } = transfer;
    const mount = () =>
      payments.subscribeRecords(recordsKey, paymentKey, {
        current: () => true,
        notify() {},
        read: async () => ({ closed: false, paid: false, participantCount: 0, totalAmount: 0, paymentCount: 0 })
      });
    const first = mount();
    await payments.loadStatus(recordsKey, 'initial', false);
    const second = mount();
    await payments.loadStatus(recordsKey, 'initial', marker === 'before');
    const request = Promise.withResolvers<PaymentResult>();
    const paying = payments.paymentCommand('7', 'session', () => request.promise)(receive);
    if (marker === 'during') await payments.loadStatus(recordsKey, 'initial', true);
    first();
    second();
    request.resolve(outcome);
    await paying;

    const unmount = mount();
    await payments.loadStatus(recordsKey, 'initial', false);
    if (outcome === 'unknown') {
      const payment = payments.snapshot(paymentKey);
      if (payment?.phase !== 'unknown') throw new Error('missing review');
      payments.acceptPages(
        transfer,
        [
          {
            records: [{ id: 12, payerId: 8, amount: 3, createdAt: '' }],
            continuation: { kind: 'end' }
          }
        ],
        payment.review
      );
      expect(payments.records(recordsKey).status?.paid).toBe(false);
    }
    const retry = vi.fn(async () => 'submitted' as const);
    await payments.paymentCommand('7', 'session', retry)(receive);
    expect(retry).toHaveBeenCalledTimes(repeats);
    const otherPayer = vi.fn(async () => 'submitted' as const);
    await payments.paymentCommand('8', 'other session', otherPayer)(receive);
    expect(otherPayer).toHaveBeenCalledOnce();
    unmount();
  }
);

describe.each([true, false])('Stardust payment, oneTime=%s', (oneTime) => {
  const receive = { receiverMemberId: '42', amount: 3, refId: 100, description: '', oneTime };
  const transfer = stardustTransfer('7', 'session', receive);
  const key = transfer.paymentKey;

  it.each(outcomes)('keeps simultaneous keys independent and settles a %s result', async (outcome) => {
    const payments = createStardustPayments();
    const request = Promise.withResolvers<PaymentResult>();
    const duplicate = vi.fn(async () => 'submitted' as const);
    const other = vi.fn(async () => 'failed' as const);
    const release = payments.subscribe(key, () => {});
    const repeat = payments.paymentCommand('7', 'new session', duplicate);
    expect(payments.snapshot(key)).toBeUndefined();
    const pending = payments.paymentCommand('7', 'session', () => request.promise)(receive);
    expect(payments.snapshot(key)?.phase).toBe('paying');
    await expect(repeat({ ...receive, receiverMemberId: '042' })).resolves.toBe('canceled');
    await expect(payments.paymentCommand('8', 'session', other)(receive)).resolves.toBe('failed');
    expect(other).toHaveBeenCalledOnce();
    expect(duplicate).not.toHaveBeenCalled();
    expect(payments.snapshot(stardustTransfer('8', 'session', receive).paymentKey)).toBeUndefined();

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
    expect(payments.snapshot(key)?.phase ?? 'idle').toBe(final);
    release();
    expect(payments.snapshot(key)?.phase ?? 'idle').toBe(final);
    await repeat(receive);
    expect(duplicate).toHaveBeenCalledTimes(final === 'idle' ? 1 : 0);
  });

  it('keeps a single-use receipt even when the last card disappeared before confirmation', async () => {
    const payments = createStardustPayments();
    const request = Promise.withResolvers<'submitted'>();
    const release = payments.subscribe(key, () => {});
    const pending = payments.paymentCommand('7', 'session', () => request.promise)(receive);
    release();
    request.resolve('submitted');
    await pending;
    const duplicate = vi.fn(async () => 'canceled' as const);
    await payments.paymentCommand('7', 'session', duplicate)(receive);
    expect(duplicate).toHaveBeenCalledTimes(oneTime ? 0 : 1);
  });

  it('keeps the new attempt locked after an earlier review completes late', async () => {
    const payments = createStardustPayments();
    const send = vi.fn(async () => 'unknown' as const);
    const pay = payments.paymentCommand('7', 'session', send);
    await pay(receive);
    const first = payments.snapshot(key);
    if (first?.phase !== 'unknown') throw new Error('missing pending payment');
    const empty = [{ records: [], continuation: { kind: 'end' as const } }];
    payments.acceptPages(transfer, empty, first.review);
    expect(payments.snapshot(key)).toBe(first);
    const release = payments.subscribeRecords(transfer.recordsKey, key, {
      current: () => true,
      notify: vi.fn(),
      read: async () => {
        throw new Error('offline');
      }
    });
    payments.acceptPages(transfer, [{ records: [], continuation: { kind: 'unavailable' } }], first.review);
    expect(payments.snapshot(key)).toBe(first);
    payments.acceptPages(transfer, empty, first.review);
    expect(send).toHaveBeenCalledOnce();
    expect(payments.snapshot(key)).toBeUndefined();
    await pay(receive);
    payments.acceptPages(transfer, empty, first.review);
    expect(payments.snapshot(key)?.phase).toBe('unknown');
    await pay(receive);
    expect(send).toHaveBeenCalledTimes(2);
    release();
  });
});
