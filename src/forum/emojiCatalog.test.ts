import { getEventListeners } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RequestCanceledError } from '@/platform/network/request';
import { LinuxDoCloudflareError } from '@/platform/network/cloudflareChallenge';
import type { DiscourseEmojiUrlMap } from '@/domain/forum/discourseReactions';
import { createAppQueryClient, forumQueryKeys } from '@/platform/query/serverState';
import { discourseEmojiQuery, readEmojiCatalogOnce, retryEmojiCatalog, titleEmojiQuery } from './emojiCatalog';

describe('emoji catalog ownership', () => {
  it.each(['observer', 'action'] as const)(
    'keeps the accepted catalog when a challenge and an action finish together (%s first, TOPIC-01)',
    async (first) => {
      const client = createAppQueryClient();
      const pending = Promise.withResolvers<DiscourseEmojiUrlMap>();
      const direct = Promise.withResolvers<DiscourseEmojiUrlMap>();
      const challenge = new LinuxDoCloudflareError({ status: 403, headers: new Headers() });
      const catalog = { heart: 'first' };
      const read = vi
        .fn(async (): Promise<DiscourseEmojiUrlMap> => ({ heart: 'late' }))
        .mockImplementationOnce(() => pending.promise)
        .mockImplementationOnce(() => direct.promise);
      const query = discourseEmojiQuery('linuxdo', read);
      const topic = client.fetchQuery(query.request).catch((error: unknown) => error);
      const action = readEmojiCatalogOnce(client, read);
      if (first === 'observer') pending.reject(challenge);
      direct.resolve(catalog);
      if (first === 'action') pending.reject(challenge);
      await expect(action).resolves.toEqual(catalog);
      expect(await topic).toBe(challenge);
      expect(client.getQueryState(query.queryKey)).toMatchObject({
        data: catalog,
        status: 'success',
        isInvalidated: false
      });

      await expect(readEmojiCatalogOnce(client, read)).resolves.toEqual(catalog);
      await client.fetchQuery({ ...query.request, staleTime: 0 });
      expect(client.getQueryData(query.queryKey)).toEqual(catalog);
      expect(read).toHaveBeenCalledTimes(2);
    }
  );

  it('keeps the draft result when a parallel title read subsequently fails', async () => {
    const client = createAppQueryClient();
    const pending = Promise.withResolvers<DiscourseEmojiUrlMap>();
    const title = client.fetchQuery(titleEmojiQuery(() => pending.promise, true).request);
    await readEmojiCatalogOnce(client, async () => ({}));
    pending.reject(new Error('offline'));
    await expect(title).rejects.toThrow('offline');
    const next = vi.fn(async () => ({ heart: 'late' }));
    await expect(readEmojiCatalogOnce(client, next)).resolves.toEqual({});
    expect(next).not.toHaveBeenCalled();
  });

  it('shares the first successful response if a topic and a user action finish together', async () => {
    const client = createAppQueryClient();
    const initial = Promise.withResolvers<DiscourseEmojiUrlMap>();
    const next = Promise.withResolvers<DiscourseEmojiUrlMap>();
    const topic = client.fetchQuery(discourseEmojiQuery('linuxdo', () => initial.promise).request);
    const action = readEmojiCatalogOnce(client, () => next.promise);
    initial.resolve({});
    next.resolve({ heart: 'late' });
    await topic;
    await expect(action).resolves.toEqual({});
    expect(client.getQueryData(forumQueryKeys.emojiUrls('linuxdo'))).toEqual({});
  });

  it.each(['failed', 'canceled', 'late success'])(
    'retains the first empty success when a separate draft read ends with %s (TOPIC-01)',
    async (outcome) => {
      const client = createAppQueryClient();
      const controller = new AbortController();
      const pending = Promise.withResolvers<DiscourseEmojiUrlMap>();
      const failure = new Error('offline');
      const old = readEmojiCatalogOnce(client, () => pending.promise, controller.signal);
      const read = vi.fn(async () => ({}));
      await client.fetchQuery(titleEmojiQuery(read, true).request);
      expect(client.getQueryData(forumQueryKeys.emojiUrls('linuxdo'))).toEqual({});
      if (outcome === 'failed') {
        pending.reject(failure);
        await expect(old).rejects.toBe(failure);
      } else {
        if (outcome === 'canceled') controller.abort();
        pending.resolve({ heart: 'old' });
        if (controller.signal.aborted) await expect(old).rejects.toBeInstanceOf(RequestCanceledError);
        else await expect(old).resolves.toEqual({});
      }
      await expect(readEmojiCatalogOnce(client, read)).resolves.toEqual({});
      expect(read).toHaveBeenCalledTimes(1);
    }
  );

  it('isolates clients, retries failures and rejects an old read after removal (MORE-05)', async () => {
    const client = createAppQueryClient();
    const pending = Promise.withResolvers<DiscourseEmojiUrlMap>();
    const old = readEmojiCatalogOnce(client, () => pending.promise);
    const queryKey = forumQueryKeys.emojiUrls('linuxdo');
    client.removeQueries({ queryKey });
    const catalog = { heart: 'new' };
    const read = vi.fn(async () => catalog).mockRejectedValueOnce(new Error('offline'));
    await expect(readEmojiCatalogOnce(client, read)).rejects.toThrow('offline');
    await expect(readEmojiCatalogOnce(client, read)).resolves.toEqual(catalog);
    pending.resolve({ heart: 'stale' });
    await expect(old).rejects.toBeInstanceOf(RequestCanceledError);
    await client.fetchQuery(discourseEmojiQuery('linuxdo', read).request);
    expect(client.getQueryData(queryKey)).toEqual(catalog);
    expect(read).toHaveBeenCalledTimes(2);
    await readEmojiCatalogOnce(createAppQueryClient(), read);
    await client.invalidateQueries({ queryKey });
    await readEmojiCatalogOnce(client, read);
    expect(read).toHaveBeenCalledTimes(4);
  });
});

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
