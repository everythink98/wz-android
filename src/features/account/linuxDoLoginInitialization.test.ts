import { setDiagnosticWriter } from '@/platform/diagnostics/diagnostics';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { waitForLinuxDoLoginInitialization, type LinuxDoLoginPage } from './linuxDoLoginInitialization';
import { readManagedCookieHeader } from '@/platform/network/managedCookies';
import { expectNoCalls } from '../../../tests/unit/checks';

vi.mock('@/platform/network/managedCookies', async (original) => ({
  ...(await original<typeof import('@/platform/network/managedCookies')>()),
  readManagedCookieHeader: vi.fn()
}));
vi.mock('react-native', () => ({ NativeModules: {} }));

let page: LinuxDoLoginPage | null;
let current: boolean;
const run = () =>
  waitForLinuxDoLoginInitialization(
    () => page,
    () => current
  );
beforeEach(() => {
  vi.useFakeTimers();
  current = true;
  page = {
    documentKey: 'https://linux.do/latest:1',
    pageStatus: 'logged-in',
    hasChallengeMarker: false,
    hasSessionInitialization: false
  };
  vi.mocked(readManagedCookieHeader)
    .mockReset()
    .mockResolvedValue({ status: 'ok', header: '_t=PRIVATE; _rt=OLD_PRIVATE' });
});
afterEach(() => {
  setDiagnosticWriter(null);
  vi.useRealTimers();
});

describe('linux.do page initialization handoff', () => {
  it('waits for this document’s successful initialization and its HttpOnly cookie even if an old cookie exists', async () => {
    const done = vi.fn();
    const result = run().then(done);
    await vi.advanceTimersByTimeAsync(200);
    expectNoCalls({ done, readManagedCookieHeader });
    page!.hasSessionInitialization = true;
    vi.mocked(readManagedCookieHeader).mockResolvedValue({ status: 'ok', header: '_t=PRIVATE' });
    await vi.advanceTimersByTimeAsync(100);
    expect(done).not.toHaveBeenCalled();
    vi.mocked(readManagedCookieHeader).mockResolvedValue({ status: 'ok', header: '_t=PRIVATE; _rt=NEW_PRIVATE' });
    await vi.advanceTimersByTimeAsync(100);
    await result;
    expect(done).toHaveBeenCalledWith(true);
    expect(readManagedCookieHeader).toHaveBeenCalledWith('https://linux.do/');
  });

  it('requires both cookies before rechecking a previously signed in forum without a new login', async () => {
    page!.hasRenderedSession = true;
    vi.mocked(readManagedCookieHeader).mockResolvedValue({ status: 'ok', header: '_t=PRIVATE' });
    const done = vi.fn();
    const result = waitForLinuxDoLoginInitialization(
      () => page,
      () => current,
      (p) => p.hasRenderedSession === true
    ).then(done);
    await vi.advanceTimersByTimeAsync(150);
    expect(readManagedCookieHeader).toHaveBeenCalled();
    expect(done).not.toHaveBeenCalled();
    vi.mocked(readManagedCookieHeader).mockResolvedValue({ status: 'ok', header: '_t=PRIVATE; _rt=PRIVATE' });
    await vi.advanceTimersByTimeAsync(100);
    await result;
    expect(done).toHaveBeenCalledWith(true);
  });

  it('does not use a completed old document or a canceled read to release the page', async () => {
    page!.hasSessionInitialization = true;
    const read = Promise.withResolvers<Awaited<ReturnType<typeof readManagedCookieHeader>>>();
    vi.mocked(readManagedCookieHeader).mockReturnValue(read.promise);
    const result = run();
    page = { ...page!, documentKey: 'https://linux.do/latest:2' };
    read.resolve({ status: 'ok', header: '_t=PRIVATE; _rt=PRIVATE' });
    await expect(result).resolves.toBe(false);
    const canceledRead = Promise.withResolvers<Awaited<ReturnType<typeof readManagedCookieHeader>>>();
    vi.mocked(readManagedCookieHeader).mockReturnValueOnce(canceledRead.promise);
    const canceledResult = run();
    current = false;
    canceledRead.resolve({ status: 'ok', header: '_t=PRIVATE; _rt=PRIVATE' });
    await expect(canceledResult).resolves.toBe(false);
    await expect(run()).resolves.toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ['initialization', {}, '初始化尚未完成'],
    ['challenge', { hasChallengeMarker: true }, '网页验证'],
    ['page', { pageStatus: 'unknown' }, '账号状态'],
    ['cookies', { hasSessionInitialization: true }, '尚未同步']
  ] as const)('reports only the unresolved stage %s once at the deadline', async (stage, state, message) => {
    Object.assign(page!, state);
    vi.mocked(readManagedCookieHeader).mockResolvedValue({ status: 'ok', header: '_t=PRIVATE' });
    const events = vi.fn();
    setDiagnosticWriter(events);
    const result = expect(run()).rejects.toThrow(message);
    await vi.advanceTimersByTimeAsync(15_000);
    await result;
    expect(events).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        source: 'linuxdo',
        area: 'credential',
        operation: 'check',
        phase: 'finish',
        outcome: 'failure',
        initializationStage: stage
      })
    );
    expect(JSON.stringify(events.mock.calls)).not.toContain('PRIVATE');
  });

  it('bounds a pending native cookie read by the original initialization deadline', async () => {
    const read = Promise.withResolvers<Awaited<ReturnType<typeof readManagedCookieHeader>>>();
    vi.mocked(readManagedCookieHeader).mockReturnValue(read.promise);
    const completed = vi.fn();
    const failed = vi.fn();
    const result = run().then(completed, failed);
    await vi.advanceTimersByTimeAsync(5_000);
    page!.hasSessionInitialization = true;
    await vi.advanceTimersByTimeAsync(100);
    expect(readManagedCookieHeader).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(9_899);
    expect(failed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(failed).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining('初始化尚未完成') })
    );
    await result;
    expect(vi.getTimerCount()).toBe(0);

    read.resolve({ status: 'ok', header: '_t=PRIVATE; _rt=PRIVATE' });
    await Promise.resolve();
    expect(completed).not.toHaveBeenCalled();
    expect(failed).toHaveBeenCalledOnce();
  });

  it('rejects a late native receipt even if the timer callback has not run yet', async () => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(100);
    const read = Promise.withResolvers<Awaited<ReturnType<typeof readManagedCookieHeader>>>();
    vi.mocked(readManagedCookieHeader).mockReturnValue(read.promise);
    page!.hasSessionInitialization = true;
    try {
      const result = run();
      clock.mockReturnValue(15_100);
      vi.setSystemTime(Date.now() + 15_000);
      read.resolve({ status: 'ok', header: '_t=a; _rt=b' });
      await expect(result).rejects.toThrow('初始化尚未完成');
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      clock.mockRestore();
    }
  });

  it('survives same-documentInstance SPA URL changes while rejecting a new timeOrigin reload', async () => {
    const read = Promise.withResolvers<Awaited<ReturnType<typeof readManagedCookieHeader>>>();
    vi.mocked(readManagedCookieHeader).mockReturnValueOnce(read.promise);
    page = {
      documentKey: 'https://linux.do/latest:1',
      documentInstance: 'https://linux.do:1',
      pageStatus: 'logged-in',
      hasChallengeMarker: false,
      hasSessionInitialization: false
    };
    const result = run();
    await vi.advanceTimersByTimeAsync(100);
    // SPA route change during polling (same documentInstance) must not abort initialization wait.
    page = { ...page, documentKey: 'https://linux.do/:1', hasSessionInitialization: true };
    await vi.advanceTimersByTimeAsync(100);
    expect(readManagedCookieHeader).toHaveBeenCalledOnce();
    // SPA route change while native cookie read is in flight (same documentInstance) still succeeds.
    page = { ...page, documentKey: 'https://linux.do/categories:1' };
    read.resolve({ status: 'ok', header: '_t=PRIVATE; _rt=PRIVATE' });
    await expect(result).resolves.toBe(true);

    // Real reload (new timeOrigin -> new documentInstance) still returns false.
    const read2 = Promise.withResolvers<Awaited<ReturnType<typeof readManagedCookieHeader>>>();
    vi.mocked(readManagedCookieHeader).mockReturnValueOnce(read2.promise);
    const reloaded = run();
    page = { ...page, documentKey: 'https://linux.do/latest:2', documentInstance: 'https://linux.do:2' };
    read2.resolve({ status: 'ok', header: '_t=PRIVATE; _rt=PRIVATE' });
    await expect(reloaded).resolves.toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});
