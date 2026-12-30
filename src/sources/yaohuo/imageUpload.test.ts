import { describe, expect, it, vi } from 'vitest';
import { prepareRequestToSend, RequestTimeoutError, type Fetcher } from '@/platform/network/request';
import { mockUploadReceipt, mockYaohuoUploadCapability } from '../../../tests/helpers/uploadReceipt';
import { deferredTextResponse } from '../../../tests/helpers/pendingFetch';
import { MAX_YAOHUO_VIDEO_UPLOAD_BYTES, uploadYaohuoReplyImage, uploadYaohuoVideo } from './imageUpload';

const file = { uri: 'file:///video.mp4', name: 'video.mp4', mimeType: 'video/mp4', size: 100 };
const image = { ...file, uri: 'file:///photo.png', name: 'photo.png', mimeType: 'image/png' };
const direct = 'https://proof.invalid/video.mp4';
const photo = 'https://proof.invalid/photo.png';
const primary = 'https://aapi.helioho.st/upload.php';
const backup = 'https://tc.qdqqd.com/uploadmt';

describe('妖火图床回执', () => {
  it('cancels while reading the upload response body without switching beds', async () => {
    const controller = new AbortController();
    const body = deferredTextResponse();
    const fetcher = vi.fn<Fetcher>(async (url, init) =>
      init?.method === 'OPTIONS' ? mockYaohuoUploadCapability(url) : mockUploadReceipt(body.response, url)
    );
    const result = uploadYaohuoReplyImage({ file: image, fetcher, signal: controller.signal });
    await body.reading;
    controller.abort();
    body.release(JSON.stringify({ code: 200, data: { url: photo } }));
    await expect(result).rejects.toMatchObject({ name: 'RequestCanceledError' });
    expect(fetcher.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
      [primary, 'OPTIONS'],
      [primary, 'POST']
    ]);
  });

  it('accepts a wildcard preflight for an upload without credentials', async () => {
    const fetcher = vi.fn<Fetcher>(async (url, init) => {
      expect(url).toBe(primary);
      if (init?.method === 'POST') return mockUploadReceipt(Response.json({ code: 200, data: { url: photo } }), url);
      return mockUploadReceipt(
        new Response(null, {
          status: 204,
          headers: {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': '*'
          }
        }),
        url
      );
    });
    await expect(uploadYaohuoReplyImage({ file: image, fetcher })).resolves.toBe(photo);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each([
    [{ name: 'mp4' }, '请选择受支持的视频文件'],
    [{ uri: '   ' }, '视频文件为空或无法读取'],
    [{ size: MAX_YAOHUO_VIDEO_UPLOAD_BYTES + 1 }, '50 MiB']
  ] as const)('rejects invalid video %j before sending', async (values, reason) => {
    const fetcher = vi.fn<Fetcher>();
    await expect(uploadYaohuoVideo({ file: { ...file, ...values }, fetcher })).rejects.toThrow(reason);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([{ success: false }, { ok: false }])(
    'recognizes an explicit rejection from the media bed even when the response includes a URL (%j)',
    async (result) => {
      const fetcher = vi.fn(async (url: string) =>
        mockUploadReceipt(Response.json({ ...result, msg: '容量不足', data: photo }), url)
      );
      await expect(uploadYaohuoReplyImage({ file: image, bed: 'backup', fetcher })).rejects.toMatchObject({
        message: expect.stringContaining('容量不足'),
        uploadOutcome: 'rejected'
      });
      expect(fetcher).toHaveBeenCalledTimes(1);
    }
  );

  it.each([{ code: 403 }, { code: 503 }, { success: false, ok: true }])(
    'leaves a code alone or conflicting success flags unconfirmed after upload (%j)',
    async (result) => {
      const fetcher = vi.fn(async (url: string) =>
        mockUploadReceipt(Response.json({ ...result, msg: '服务异常', data: photo }), url)
      );
      const error = await uploadYaohuoReplyImage({ file: image, bed: 'backup', fetcher }).catch(
        (cause: unknown) => cause
      );
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toHaveProperty('uploadOutcome');
      expect(fetcher).toHaveBeenCalledTimes(1);
    }
  );

  it.each([
    ['direct', photo],
    ['nested', { code: 200, data: { url: photo } }],
    ['array', { data: [photo] }],
    ['url', { url: photo }]
  ] as const)('accepts %s media addresses from the website uploader', async (_shape, body) => {
    const fetcher = vi.fn(async (url: string) =>
      mockUploadReceipt(typeof body === 'string' ? new Response(body) : Response.json(body), url)
    );
    await expect(uploadYaohuoReplyImage({ file: image, bed: 'backup', fetcher })).resolves.toBe(photo);
  });
  it.each(['unsupported', 'timeout', 'network'])(
    'switches before sending the image when the primary probe is %s',
    async (failure) => {
      const fetcher = vi.fn<Fetcher>(async (url, init) => {
        const request = prepareRequestToSend(init);
        expect(request?.credentials).toBe('omit');
        if (request?.method === 'OPTIONS') {
          expect(request.body).toBeUndefined();
          if (url === backup) return mockYaohuoUploadCapability(url);
          if (failure === 'timeout') throw new RequestTimeoutError();
          if (failure === 'network') throw new TypeError('Network request failed');
          return mockUploadReceipt(new Response(null, { status: 405 }), url);
        }
        expect(request?.body).toBeInstanceOf(FormData);
        expect((request?.body as FormData).has('file')).toBe(true);
        return mockUploadReceipt(Response.json({ data: photo }), url);
      });
      await expect(uploadYaohuoReplyImage({ file: image, fetcher })).resolves.toBe(photo);
      expect(fetcher.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
        [primary, 'OPTIONS'],
        [backup, 'OPTIONS'],
        [backup, 'POST']
      ]);
    }
  );

  it.each(['unverified receipt', 'connection lost'])(
    'does not switch after the primary upload ends with %s',
    async (failure) => {
      const fetcher = vi.fn<Fetcher>(async (url, init) => {
        prepareRequestToSend(init);
        if (init?.method === 'OPTIONS') return mockYaohuoUploadCapability(url);
        if (failure === 'connection lost') throw new TypeError('Network request failed');
        return mockUploadReceipt(Response.json({ code: 400, msg: '上传失败' }, { status: 400 }), url);
      });
      await expect(uploadYaohuoReplyImage({ file: image, fetcher })).rejects.toThrow();
      expect(fetcher.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
        [primary, 'OPTIONS'],
        [primary, 'POST']
      ]);
    }
  );

  it.each(['proxy not ready', 'forbidden', 'verification required', 'canceled', 'cross-origin'])(
    'ends the upload before probing the backup when the primary probe is %s',
    async (failure) => {
      const abort = new AbortController();
      const fetcher = vi.fn<Fetcher>(async (url, init) => {
        if (failure === 'proxy not ready') throw new RequestTimeoutError();
        prepareRequestToSend(init);
        if (failure === 'canceled') abort.abort();
        if (failure === 'forbidden') return mockUploadReceipt(new Response(null, { status: 403 }), url);
        if (failure === 'cross-origin') return mockYaohuoUploadCapability(backup);
        return mockUploadReceipt(
          new Response('<title>Just a moment...</title>', { status: 503, headers: { 'content-type': 'text/html' } }),
          url
        );
      });
      await expect(uploadYaohuoReplyImage({ file: image, fetcher, signal: abort.signal })).rejects.toThrow();
      expect(fetcher).toHaveBeenCalledExactlyOnceWith(primary, expect.objectContaining({ method: 'OPTIONS' }));
    }
  );

  it('routes video directly to the media bed and requires its same-origin string receipt', async () => {
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe('https://tc.qdqqd.com/uploadmt');
      expect(init?.credentials).toBe('omit');
      expect((init?.body as FormData).has('file')).toBe(true);
      return mockUploadReceipt(Response.json({ data: direct }), url);
    });
    await expect(uploadYaohuoVideo({ file, fetcher })).resolves.toBe(direct);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it.each([
    ['missing URL', '', { data: direct }, 200],
    ['foreign URL', 'https://elsewhere.invalid/uploadmt', { data: direct }, 200],
    ['nested URL', 'https://tc.qdqqd.com/uploadmt', { data: { url: direct } }, 200],
    ['server denial', 'https://tc.qdqqd.com/uploadmt', { data: direct }, 403]
  ] as const)('rejects a backup receipt (%s) without starting another upload', async (_reason, url, body, status) => {
    const receipt = Response.json(body, { status });
    Object.defineProperty(receipt, 'url', { value: url });
    const fetcher = vi.fn(async () => receipt);
    await expect(
      uploadYaohuoReplyImage({
        file: { ...file, name: 'photo.png', mimeType: 'image/png' },
        bed: 'backup',
        fetcher
      })
    ).rejects.toThrow();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
