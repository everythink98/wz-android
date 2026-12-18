import { describe, expect, it, vi } from 'vitest';
import { StoreError } from '@/domain/store/store';
import {
  prepareRequestToSend,
  RequestCanceledError,
  UPLOAD_SINGLE_SHOT_HEADER,
  type Fetcher
} from '@/platform/network/request';
import { createStoreRequest } from './storeRequest';

function setup(fetcher: Fetcher) {
  const controller = new AbortController();
  const canWrite = vi.fn(() => true);
  const onExpired = vi.fn();
  const request = createStoreRequest({
    canRead: () => true,
    canWrite,
    onExpired,
    fetcher,
    lifetime: controller.signal,
    session: { uid: '42', username: 'alice', fetcher, isAttached: () => true, isCurrent: () => true }
  });
  return { request, canWrite, onExpired, controller };
}
describe('商城请求', () => {
  it('保持原始 GET 地址和 Android 单次传输标记，正文拆包，明确不携带论坛 Cookie', async () => {
    const fetcher = vi.fn<Fetcher>(async () =>
      Response.json({ success: true, data: { success: true, data: { products: [] } } })
    );
    await expect(setup(fetcher).request('/products?page=1')).resolves.toEqual({ products: [] });
    const [url, init] = fetcher.mock.calls[0];
    expect(url).toBe('https://api2.ldspro.qzz.io/api/shop/products?page=1');
    expect(init?.credentials).toBe('omit');
    expect(init?.cache).toBeUndefined();
    expect(new Headers(init?.headers).get('cache-control')).toBe('no-store');
    expect(new Headers(init?.headers).get(UPLOAD_SINGLE_SHOT_HEADER)).toBe('1');
  });
  it('未授权的写入和跳出商城地址范围的请求均不发出', async () => {
    const fetcher = vi.fn<Fetcher>();
    const request = createStoreRequest({
      canRead: () => true,
      canWrite: () => true,
      fetcher,
      lifetime: new AbortController().signal,
      onExpired: vi.fn()
    });
    await expect(request('/orders', { method: 'POST' })).rejects.toMatchObject({ status: 401 });
    await expect(request('/../auth')).rejects.toThrow('地址无效');
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('等待代理期间账号切换阻止写入，已经交给网络层的异常保留待核对状态', async () => {
    const deferred = setup(async (_, init) => {
      deferred.canWrite.mockReturnValue(false);
      prepareRequestToSend(init);
      throw new Error();
    });
    await expect(deferred.request('/orders', { method: 'POST' })).rejects.toMatchObject({
      mayHaveSent: false,
      code: 'SESSION_CHANGED'
    });
    const fetcher = vi.fn<Fetcher>(async (_, init) => {
      prepareRequestToSend(init);
      throw new StoreError('传输失败');
    });
    await expect(setup(fetcher).request('/orders', { method: 'POST' })).rejects.toMatchObject({ mayHaveSent: true });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('区分页面取消、发送中的账号切换和传输失败', async () => {
    const read = setup(async () => {
      read.controller.abort();
      throw new Error();
    });
    await expect(read.request('/system-status')).rejects.toMatchObject({ code: 'SESSION_CHANGED', mayHaveSent: false });
    const { request } = setup(async (_, init) => {
      prepareRequestToSend(init);
      throw new RequestCanceledError();
    });
    await expect(request('/orders', { method: 'POST' })).rejects.toMatchObject({
      code: 'SESSION_CHANGED',
      mayHaveSent: true
    });
  });
  it('写入后响应地址异常保留协议错误与待核对标记', async () => {
    const { request } = setup(async (_, init) => {
      prepareRequestToSend(init);
      const response = Response.json({ success: true });
      Object.defineProperty(response, 'url', { value: 'https://example.invalid/different' });
      return response;
    });
    await expect(request('/orders', { method: 'POST' })).rejects.toMatchObject({
      code: 'INVALID_RESPONSE',
      status: 200,
      mayHaveSent: true
    });
  });
  it.each([
    [401, { success: false, error: { code: 'AUTH_REQUIRED' } }, false],
    [401, {}, true],
    [400, { success: false, error: {} }, true],
    [408, { success: false, error: { code: 'ORDER_PRICE_CHANGED' } }, true],
    [503, { success: false, error: { code: 'OTHER' } }, true],
    [409, { success: false, error: { code: 'ORDER_PRICE_CHANGED' } }, false]
  ] as const)('区分拒绝和未知回执 %s %j', async (status, body, mayHaveSent) => {
    const { request, onExpired } = setup(async (_, init) => {
      prepareRequestToSend(init);
      return Response.json(body, { status });
    });
    await expect(request('/orders', { method: 'POST' })).rejects.toMatchObject({ status, mayHaveSent });
    expect(onExpired).toHaveBeenCalledTimes(status === 401 ? 1 : 0);
  });
  it('超时后迟到的 401 不再影响重新连接的用户', async () => {
    vi.useFakeTimers();
    try {
      const body = Promise.withResolvers<unknown>();
      const response = new Response(null, { status: 401 });
      vi.spyOn(response, 'json').mockReturnValue(body.promise);
      const { request, onExpired } = setup(async () => response);
      const pending = expect(request('/orders')).rejects.toMatchObject({ code: 'NETWORK' });
      await vi.advanceTimersByTimeAsync(15001);
      await pending;
      body.resolve({ success: false });
      await vi.advanceTimersByTimeAsync(1);
      expect(onExpired).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
