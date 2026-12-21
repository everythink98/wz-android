import { expect, it } from '@jest/globals';
import { renderHook, waitFor } from '@testing-library/react-native';
import { useStardustReads } from '@/features/topic/actions/useTopicStardust';

it('cancels both public and personal Stardust requests when the card releases its read', async () => {
  const finish = Promise.withResolvers<Response>();
  const signals: (AbortSignal | null | undefined)[] = [];
  const hook = await renderHook(() =>
    useStardustReads(
      {
        isRouteFocused: () => true,
        getNodeSeekUserAgent: () => 'safe-agent',
        reject401Fetcher: async (_input, init) => {
          signals.push(init?.signal);
          return finish.promise;
        }
      },
      '7',
      'nodeseek:7'
    )
  );
  const controller = new AbortController();
  const receive = { receiverMemberId: '42', amount: 5, refId: 1001, description: '', oneTime: false };
  const result = hook.result.current.loadNodeSeekStardustStatus(receive, controller.signal);
  try {
    await waitFor(() => expect(signals).toHaveLength(2));
    expect(signals.every((signal) => signal?.aborted === false)).toBe(true);
    controller.abort();
    expect(signals.every((signal) => signal?.aborted)).toBe(true);
    await expect(result).rejects.toThrow('已取消');
  } finally {
    finish.resolve(Response.json({ success: true, records: [], exist_more: false }));
  }
});
