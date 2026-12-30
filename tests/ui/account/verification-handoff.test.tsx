import { expect, it, jest } from '@jest/globals';
import { act, renderHook, waitFor } from '@testing-library/react-native';
import { useAccountVerification } from '@/features/account/useAccountVerification';
import type { ReadRecovery } from '../../../src/forum/readRecovery';
import { casePairs } from '../../helpers/casePairs';

it.each(casePairs(['close', 'continue'], ['success', 'failure']))(
  'retires only the first read when a replacement opens during native %s (%s)',
  async (action, result) => {
    const gate = Promise.withResolvers<void>();
    const first = {
      queryKey: ['old'],
      isCurrent: () => true,
      cancel: jest.fn(),
      resume: jest.fn<ReadRecovery['resume']>()
    };
    const next = {
      queryKey: ['new'],
      isCurrent: () => true,
      cancel: jest.fn(),
      resume: jest.fn<ReadRecovery['resume']>().mockResolvedValue('completed')
    };
    const close = jest.fn<() => Promise<void>>().mockReturnValueOnce(gate.promise).mockResolvedValue(undefined);
    const hook = await renderHook(() =>
      useAccountVerification(
        () => ({ ready: Promise.resolve(), isCurrent: () => true, close }),
        () => false,
        jest.fn()
      )
    );
    const failed = jest.fn();
    await act(async () => hook.result.current.showConnectVerification(first, failed));
    const oldPage = hook.result.current.page!;
    await act(async () => {
      if (action === 'close') oldPage.onClose();
      else oldPage.onContinue();
      hook.result.current.cancel();
      hook.result.current.showReadVerification('yaohuo', next);
      oldPage.onClose();
      if (result === 'failure') gate.reject(new Error('retired close'));
      else gate.resolve();
    });
    expect(failed).not.toHaveBeenCalled();
    expect(first.cancel).toHaveBeenCalledTimes(1);
    expect(first.resume).not.toHaveBeenCalled();
    expect(hook.result.current.page?.target).toBe('yaohuo');
    await act(async () => hook.result.current.page!.onContinue());
    expect(next.resume).toHaveBeenCalledTimes(1);
    expect(next.cancel).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(2);
  }
);

it.each(casePairs(['connect', 'yaohuo'], ['current', 'session-changed', 'unmounted']))(
  'continues the original %s read once after native handoff and reports failure only while current (%s)',
  async (target, state) => {
    const { promise: closed, resolve: handoff } = Promise.withResolvers<void>();
    const close = jest.fn(() => closed);
    const { promise: response, resolve: finish } = Promise.withResolvers<'failed'>();
    const resume = jest.fn((_signal?: AbortSignal) => response);
    const cancel = jest.fn();
    const notify = jest.fn();
    const read: ReadRecovery = { queryKey: ['one'], isCurrent: () => true, resume, cancel };
    let sameSession = true;
    const hook = await renderHook(() =>
      useAccountVerification(
        () => ({ ready: Promise.resolve(), isCurrent: () => sameSession, close }),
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
      sameSession = state !== 'session-changed';
      handoff();
    });
    if (state === 'session-changed') {
      expect(resume).not.toHaveBeenCalled();
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(notify).not.toHaveBeenCalled();
      return;
    }
    await waitFor(() => expect(resume).toHaveBeenCalledTimes(1));
    const signal = resume.mock.calls[0]![0];
    expect(signal?.aborted).toBe(false);
    if (state === 'unmounted') {
      await hook.unmount();
      expect(signal?.aborted).toBe(true);
      expect(cancel).toHaveBeenCalledTimes(1);
    }
    await act(async () => {
      finish('failed');
      await response;
    });
    expect(cancel).toHaveBeenCalledTimes(1);
    if (state === 'unmounted') expect(notify).not.toHaveBeenCalled();
    else {
      expect(notify.mock.calls).toEqual([
        [target === 'connect' ? '等级读取失败，请稍后重试。' : '妖火读取失败，请稍后重试。']
      ]);
    }
  }
);
