import { expect, it, jest } from '@jest/globals';
import { act, renderHook, waitFor } from '@testing-library/react-native';
import { useAccountVerification } from '@/features/account/useAccountVerification';
import type { ReadRecovery } from '@/platform/query/readRecovery';

it.each(['connect', 'yaohuo'] as const)(
  'continues the original %s read once after native handoff and cancels it on navigation',
  async (target) => {
    let handoff!: () => void;
    const closed = new Promise<void>((resolve) => {
      handoff = resolve;
    });
    const close = jest.fn(() => closed);
    let finish!: (value: 'failed') => void;
    const response = new Promise<'failed'>((resolve) => {
      finish = resolve;
    });
    const resume = jest.fn((_signal?: AbortSignal) => response);
    const cancel = jest.fn();
    const notify = jest.fn();
    const read: ReadRecovery = { queryKey: ['one'], isCurrent: () => true, resume, cancel };
    const hook = await renderHook(() =>
      useAccountVerification(
        () => ({ ready: Promise.resolve(), isCurrent: () => true, close }),
        () => false,
        notify
      )
    );
    await act(async () => {
      hook.result.current.showReadVerification(target, read);
    });
    await waitFor(() => expect(hook.result.current.page).toBeDefined());
    const page = hook.result.current.page!;
    await act(async () => {
      page.onContinue();
      page.onContinue();
    });
    expect(close).toHaveBeenCalledTimes(1);
    expect(resume).toHaveBeenCalledTimes(0);
    await act(async () => {
      handoff();
    });
    await waitFor(() => expect(resume).toHaveBeenCalledTimes(1));
    const signal = resume.mock.calls[0]![0];
    expect(signal?.aborted).toBe(false);
    await hook.unmount();
    expect(signal?.aborted).toBe(true);
    expect(cancel).toHaveBeenCalledTimes(1);
    finish('failed');
    await response;
    expect(notify).toHaveBeenCalledTimes(0);
  }
);
