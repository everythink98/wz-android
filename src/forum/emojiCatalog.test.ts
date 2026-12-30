import { getEventListeners } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RequestCanceledError } from '@/platform/network/request';
import { LinuxDoCloudflareError } from '@/platform/network/cloudflareChallenge';
import type { DiscourseEmojiUrlMap } from '@/domain/forum/discourseReactions';
import { retryEmojiCatalog } from './emojiCatalog';

describe('emoji catalog retry resources', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('does not automatically retry a challenged foreground catalog (TOPIC-01)', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const challenge = new LinuxDoCloudflareError({ status: 403, headers: new Headers({ 'Retry-After': '120' }) });
    const read = vi.fn(async () => {
      throw challenge;
    });
    const result = retryEmojiCatalog(read, controller.signal).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(180_000);
    controller.abort();
    expect(read).toHaveBeenCalledOnce();
    expect(await result).toBe(challenge);
  });

  it('rejects an already canceled catalog without starting a read', async () => {
    const controller = new AbortController();
    const read = vi.fn(async () => ({}));
    controller.abort();

    await expect(retryEmojiCatalog(read, controller.signal)).rejects.toBeInstanceOf(RequestCanceledError);

    expect(read).not.toHaveBeenCalled();
  });

  it.each(['success', 'failure'] as const)(
    'cancels a signal-ignoring read immediately and ignores its late %s',
    async (outcome) => {
      vi.useFakeTimers();
      const controller = new AbortController();
      const response = Promise.withResolvers<DiscourseEmojiUrlMap>();
      const read = vi.fn(() => response.promise);
      const pending = retryEmojiCatalog(read, controller.signal);
      const canceled = expect(pending).rejects.toBeInstanceOf(RequestCanceledError);

      controller.abort();
      await canceled;
      if (outcome === 'success') response.resolve({ heart: 'https://linux.do/late-heart.png' });
      else response.reject(new Error('late failure'));
      await vi.advanceTimersByTimeAsync(60_000);

      expect(read).toHaveBeenCalledTimes(1);
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(0);
    }
  );

  it('releases a waiting retry timer and its abort listener when canceled', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const read = vi.fn(async () => {
      throw new Error('offline');
    });
    const pending = retryEmojiCatalog(read, controller.signal);
    const canceled = expect(pending).rejects.toBeInstanceOf(RequestCanceledError);
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);

    controller.abort();
    await canceled;
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(read).toHaveBeenCalledTimes(1);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });

  it('preserves a provider cancellation error and stops retrying without aborting its signal', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const failure = new RequestCanceledError();
    const read = vi.fn(async () => {
      throw failure;
    });

    await expect(retryEmojiCatalog(read, controller.signal)).rejects.toBe(failure);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(controller.signal.aborted).toBe(false);
    expect(read).toHaveBeenCalledTimes(1);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('backs off after temporary failures and stops at 30 seconds until the catalog succeeds', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const read = vi.fn<() => Promise<DiscourseEmojiUrlMap>>().mockRejectedValue(new Error('offline'));
    const result = retryEmojiCatalog(read, controller.signal);
    for (const delay of [1, 2, 4, 8, 16, 30, 30]) {
      const calls = read.mock.calls.length;
      await vi.advanceTimersByTimeAsync(delay * 1000 - 1);
      expect(read).toHaveBeenCalledTimes(calls);
      if (calls === 7) read.mockResolvedValue({});
      await vi.advanceTimersByTimeAsync(1);
      expect(read).toHaveBeenCalledTimes(calls + 1);
    }
    await expect(result).resolves.toEqual({});
    expect(vi.getTimerCount()).toBe(0);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });

  it('releases its abort listener after success', async () => {
    const controller = new AbortController();
    const urls = { heart: 'https://linux.do/heart.png' };
    const read = vi.fn(async () => urls);
    const pending = retryEmojiCatalog(read, controller.signal);

    await expect(pending).resolves.toEqual(urls);

    expect(read).toHaveBeenCalledTimes(1);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });
});
