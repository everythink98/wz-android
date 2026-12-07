import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { normalizeDiagnosticReason } from '@/platform/diagnostics/diagnosticPolicy';
import { type Fetcher, withRequestBeforeSend } from '@/platform/network/request';
import { prepareUploadImage } from '@/platform/media/prepareUploadImage';

const nativeImage = vi.hoisted(() => ({
  bytes: new Uint8Array([0xff, 0xd8, 0xff]),
  size: 1024,
  outputSize: 512,
  readBytesSync: vi.fn<(length: number) => Uint8Array>(),
  delete: vi.fn(),
  close: vi.fn(),
  releaseContext: vi.fn(),
  releaseImage: vi.fn(),
  save: vi.fn(),
  render: vi.fn()
}));
vi.mock('expo-file-system', () => ({
  File: class {
    constructor(readonly uri: string) {}
    exists = true;
    get size() {
      return this.uri.endsWith('converted.webp') ? nativeImage.outputSize : nativeImage.size;
    }
    open() {
      return { readBytesSync: nativeImage.readBytesSync, close: nativeImage.close };
    }
    delete() {
      nativeImage.delete(this.uri);
    }
  }
}));
vi.mock('expo-image-manipulator', () => ({
  SaveFormat: { WEBP: 'webp' },
  ImageManipulator: { manipulate: () => ({ renderAsync: nativeImage.render, release: nativeImage.releaseContext }) }
}));

beforeEach(() => {
  vi.clearAllMocks();
  nativeImage.bytes = new Uint8Array([0xff, 0xd8, 0xff]);
  nativeImage.readBytesSync.mockImplementation((length) => nativeImage.bytes.subarray(0, length));
  nativeImage.size = 1024;
  nativeImage.outputSize = 512;
  nativeImage.save.mockResolvedValue({ uri: 'file:///cache/converted.webp', width: 400, height: 600 });
  nativeImage.render.mockResolvedValue({ saveAsync: nativeImage.save, release: nativeImage.releaseImage });
});
import { buildNodeSeekReplyRequest } from '@/sources/nodeseek/actionRequest';
import { appendReplyImageMarkup, normalizeReplyImageAsset, replyImageMarkupForSource } from '@/sources/imageUpload';
import {
  nodeImageApiKeyFromResponse,
  isNodeImageApiKeyExpiredError,
  nodeImageUploadErrorMessage,
  nodeImageUrlFromUploadResponse,
  uploadNodeSeekReplyImage,
  uploadNodeSeekReplyImageWithApiKey
} from '@/sources/nodeimage/upload';
import { uploadYaohuoReplyImage, yaohuoImageUrlFromUploadResponse } from '@/sources/yaohuo/imageUpload';

function imageUploadFetcher(expected: { uri: string; name: string; type: string }, response: Response) {
  const append = vi.spyOn(FormData.prototype, 'append');
  onTestFinished(() => append.mockRestore());
  return vi.fn<Fetcher>(async (_url, init) => {
    const body = init?.body;
    if (!(body instanceof FormData)) throw new Error('Expected a multipart request body');
    expect(body.getAll('image')).toHaveLength(1);
    // Node stringifies RN file descriptors. Read the original values appended to the body actually sent.
    const parts = append.mock.calls.filter((_, index) => append.mock.contexts[index] === body);
    expect(parts).toEqual([['image', expected]]);
    return response;
  });
}

describe('reply image upload helpers', () => {
  const localImage = { uri: 'file:///cache/wechat.jpg', name: 'wechat.jpg', mimeType: 'image/jpeg' };
  const uploaded = () => new Response(JSON.stringify({ url: 'https://img.example/photo.webp' }));

  it.each([
    ['GIF89a123456', 'gif'],
    ['RIFF1234WEBP', 'webp']
  ])(
    'uploads the original %s file with its detected type even when the picker names it JPEG',
    async (header, extension) => {
      nativeImage.bytes = Uint8Array.from(header, (char) => char.charCodeAt(0));
      const fetcher = imageUploadFetcher(
        { uri: localImage.uri, name: `wechat.${extension}`, type: `image/${extension}` },
        uploaded()
      );
      await uploadNodeSeekReplyImage({ apiKey: 'key', file: localImage, fetcher });
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(nativeImage.render).not.toHaveBeenCalled();
      expect(nativeImage.delete).not.toHaveBeenCalled();
      expect(nativeImage.readBytesSync).toHaveBeenCalledExactlyOnceWith(12);
      expect(nativeImage.close).toHaveBeenCalledTimes(1);
    }
  );

  it('closes an unreadable original without converting or deleting it', async () => {
    nativeImage.readBytesSync.mockImplementationOnce(() => {
      throw new Error('File header unreadable');
    });
    await expect(prepareUploadImage(localImage, 20 * 1024 * 1024)).rejects.toMatchObject({
      reason: 'image_conversion_failed'
    });
    expect(nativeImage.close).toHaveBeenCalledOnce();
    expect(nativeImage.render).not.toHaveBeenCalled();
    expect(nativeImage.delete).not.toHaveBeenCalled();
  });

  it.each(['input-limit', 'output-limit', 'empty-output', 'decode-failure', 'save-failure'])(
    'rejects %s before any network upload and releases owned resources',
    async (failure) => {
      if (failure === 'input-limit') nativeImage.size = 20 * 1024 * 1024 + 1;
      if (failure === 'output-limit') nativeImage.outputSize = 20 * 1024 * 1024 + 1;
      if (failure === 'empty-output') nativeImage.outputSize = 0;
      if (failure === 'decode-failure') nativeImage.render.mockRejectedValueOnce(new Error('decode'));
      if (failure === 'save-failure') nativeImage.save.mockRejectedValueOnce(new Error('save'));
      const fetcher = vi.fn(async () => uploaded());
      await expect(uploadNodeSeekReplyImage({ apiKey: 'key', file: localImage, fetcher })).rejects.toMatchObject({
        reason: 'image_conversion_failed'
      });
      expect(fetcher).not.toHaveBeenCalled();
      expect(nativeImage.delete).toHaveBeenCalledTimes(['output-limit', 'empty-output'].includes(failure) ? 1 : 0);
      expect(nativeImage.releaseContext).toHaveBeenCalledTimes(failure === 'input-limit' ? 0 : 1);
      expect(nativeImage.releaseImage).toHaveBeenCalledTimes(
        ['input-limit', 'decode-failure'].includes(failure) ? 0 : 1
      );
    }
  );

  it.each(['cancel', 'identity', 'key-generation'])(
    'blocks %s changes during conversion before sending the file',
    async (change) => {
      const controller = new AbortController();
      let current = true;
      nativeImage.save.mockImplementationOnce(async () => {
        if (change === 'cancel') controller.abort();
        else current = false;
        return { uri: 'file:///cache/converted.webp' };
      });
      const transport = vi.fn(async () => uploaded());
      const fetcher = withRequestBeforeSend(transport, () => {
        if (!current) throw Object.assign(new Error(change), { reason: 'stale' });
      });
      await expect(
        uploadNodeSeekReplyImage({ apiKey: 'key', file: localImage, fetcher, signal: controller.signal })
      ).rejects.toBeInstanceOf(Error);
      expect(transport).not.toHaveBeenCalled();
      expect(nativeImage.delete).toHaveBeenCalledExactlyOnceWith('file:///cache/converted.webp');
    }
  );

  it.each(['success', 'network-failure'])('releases the converted copy after %s without retrying', async (outcome) => {
    const fetcher = vi.fn(async () => {
      if (outcome === 'network-failure') throw new TypeError('Network request failed');
      return uploaded();
    });
    const result = uploadNodeSeekReplyImage({ apiKey: 'key', file: localImage, fetcher });
    if (outcome === 'success') await expect(result).resolves.toBe('https://img.example/photo.webp');
    else await expect(result).rejects.toThrow('Network request failed');
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(nativeImage.delete).toHaveBeenCalledExactlyOnceWith('file:///cache/converted.webp');
  });

  it.each(['rendered-empty', 'image-release', 'context-release'] as const)(
    'preserves resource cleanup and failure order after %s',
    async (stage) => {
      const mocks = [nativeImage.render, nativeImage.releaseImage, nativeImage.releaseContext, nativeImage.delete];
      const implementations = mocks.map((mock) => mock.getMockImplementation());
      const failure = Object.assign(new Error('release failed'), { reason: 'image_conversion_failed' });
      const events: string[] = [];
      nativeImage.releaseImage.mockImplementation(() => {
        events.push('image');
        if (stage === 'image-release') throw failure;
      });
      nativeImage.releaseContext.mockImplementation(() => {
        events.push('context');
        if (stage === 'context-release') throw failure;
      });
      nativeImage.delete.mockImplementation((uri) => events.push(`delete:${uri}`));
      if (stage === 'rendered-empty') nativeImage.render.mockResolvedValueOnce(undefined);
      const fetcher = vi.fn(async () => uploaded());
      try {
        const upload = uploadNodeSeekReplyImage({ apiKey: 'key', file: localImage, fetcher });
        if (stage === 'rendered-empty') {
          await expect(upload).rejects.toMatchObject({ reason: 'image_conversion_failed' });
          expect(events).toEqual(['context']);
          expect(nativeImage.save).not.toHaveBeenCalled();
        } else {
          await expect(upload).rejects.toBe(failure);
          expect(events).toEqual(
            stage === 'image-release'
              ? ['image', 'delete:file:///cache/converted.webp']
              : ['image', 'context', 'delete:file:///cache/converted.webp']
          );
        }
        expect(fetcher).not.toHaveBeenCalled();
      } finally {
        mocks.forEach((mock, index) => {
          mock.mockReset();
          const implementation = implementations[index];
          if (implementation) mock.mockImplementation(implementation);
        });
      }
    }
  );

  it('keeps converted-file cleanup repeatable after a deletion failure', async () => {
    const implementation = nativeImage.delete.getMockImplementation();
    nativeImage.delete.mockImplementationOnce(() => {
      throw new Error('delete denied');
    });
    try {
      const prepared = await prepareUploadImage(localImage, 20 * 1024 * 1024);
      expect(() => prepared.cleanup()).not.toThrow();
      expect(() => prepared.cleanup()).not.toThrow();
      expect(nativeImage.delete.mock.calls.map(([uri]) => uri)).toEqual([
        'file:///cache/converted.webp',
        'file:///cache/converted.webp'
      ]);
      expect(nativeImage.releaseImage).toHaveBeenCalledTimes(1);
      expect(nativeImage.releaseContext).toHaveBeenCalledTimes(1);
    } finally {
      nativeImage.delete.mockReset();
      if (implementation) nativeImage.delete.mockImplementation(implementation);
    }
  });

  it('uploads a quality-100 WebP copy and releases it after server rejection', async () => {
    const fetcher = imageUploadFetcher(
      { uri: 'file:///cache/converted.webp', name: 'wechat.webp', type: 'image/webp' },
      new Response(JSON.stringify({ message: '文件类型验证失败' }), { status: 400 })
    );
    await expect(uploadNodeSeekReplyImage({ apiKey: 'test-key', file: localImage, fetcher })).rejects.toSatisfy(
      (error: unknown) => normalizeDiagnosticReason(error) === 'upload_rejected'
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(nativeImage.save).toHaveBeenCalledWith({ format: 'webp', compress: 1 });
    expect(nativeImage.delete).toHaveBeenCalledExactlyOnceWith('file:///cache/converted.webp');
    expect(nativeImage.releaseContext).toHaveBeenCalledTimes(1);
    expect(nativeImage.releaseImage).toHaveBeenCalledTimes(1);
  });

  it('normalizes selected image files before upload', () => {
    expect(
      normalizeReplyImageAsset({
        uri: 'file:///cache/photo.JPG',
        name: '',
        mimeType: '',
        size: 1024
      })
    ).toEqual({
      uri: 'file:///cache/photo.JPG',
      name: 'photo.JPG',
      mimeType: 'image/jpeg',
      size: 1024
    });
  });

  it('keeps a selected image whose system uri contains malformed percent encoding', () => {
    expect(
      normalizeReplyImageAsset({
        uri: 'file:///cache/photo%broken.jpg',
        name: '',
        mimeType: '',
        size: 1024
      })
    ).toEqual({
      uri: 'file:///cache/photo%broken.jpg',
      name: 'photo%broken.jpg',
      mimeType: 'image/jpeg',
      size: 1024
    });
  });

  it('rejects non-images and oversized files', () => {
    expect(
      normalizeReplyImageAsset({
        uri: 'file:///cache/photo.avif',
        name: '',
        mimeType: '',
        size: 1024
      })
    ).toEqual({
      uri: 'file:///cache/photo.avif',
      name: 'photo.avif',
      mimeType: 'image/avif',
      size: 1024
    });

    expect(() =>
      normalizeReplyImageAsset({
        uri: 'file:///cache/file.txt',
        name: 'file.txt',
        mimeType: 'text/plain'
      })
    ).toThrow('请选择图片文件');

    expect(() =>
      normalizeReplyImageAsset({
        uri: 'file:///cache/big.jpg',
        name: 'big.jpg',
        mimeType: 'image/jpeg',
        size: 21 * 1024 * 1024
      })
    ).toThrow('图片不能超过 20MB');
  });

  it('builds reply markup for uploaded images', () => {
    expect(replyImageMarkupForSource('nodeseek', 'https://images.example/a (copy).png', 'demo.png')).toBe(
      '![demo.png](https://images.example/a%20%28copy%29.png)'
    );
    expect(replyImageMarkupForSource('linuxdo', 'upload://abc.png', 'demo image.png')).toBe(
      '![demo image.png](upload://abc.png)'
    );
    expect(replyImageMarkupForSource('linuxdo', 'upload://xyz.png', 'demo.png')).toBe('![demo.png](upload://xyz.png)');
    expect(replyImageMarkupForSource('nodeseek', 'https://cdn.nodeimage.com/i/a.png', 'demo.png')).toBe(
      '![demo.png](https://cdn.nodeimage.com/i/a.png)'
    );
    expect(replyImageMarkupForSource('yaohuo', 'https://cdn.example.com/a.png', 'demo.png')).toBe(
      '[img]https://cdn.example.com/a.png[/img]'
    );
  });

  it('appends uploaded image markup to the current draft', () => {
    expect(appendReplyImageMarkup('', '![a](upload://a.png)')).toBe('![a](upload://a.png)');
    expect(appendReplyImageMarkup('hello', '![a](upload://a.png)')).toBe('hello\n![a](upload://a.png)');
  });

  it('reads yaohuo image bed responses', () => {
    expect(
      yaohuoImageUrlFromUploadResponse({
        code: 200,
        data: { url: 'https://img.meituan.net/content/example.png' }
      })
    ).toBe('https://img.meituan.net/content/example.png');

    expect(
      yaohuoImageUrlFromUploadResponse({
        code: 200,
        data: { url: 'https://cdn.example.com/b.png' }
      })
    ).toBe('https://cdn.example.com/b.png');
  });

  it.each([
    { code: 500, msg: '上传限制', data: { url: 'https://cdn.example.com/rejected.png' } },
    { data: { url: 'https://cdn.example.com/unconfirmed.png' } },
    { code: '200', data: { url: 'https://cdn.example.com/unconfirmed.png' } },
    { code: 200, data: 'https://cdn.example.com/legacy.png' },
    { code: 200, data: { url: 'javascript:alert(1)' } },
    { code: 200, data: { url: 'file:///cache/image.png' } },
    { code: 200, data: { url: '/image.png' } },
    { code: 200, data: { url: '' } }
  ])('requires an explicit Yaohuo image success and a remote HTTP URL: %j', (data) => {
    expect(() => yaohuoImageUrlFromUploadResponse(data)).toThrow();
  });

  it('uploads Yaohuo reply images once through the original editor default using multipart', async () => {
    const file = { uri: 'file:///cache/photo.png', name: '测试图片.png', mimeType: 'image/png' };
    const fetcher = imageUploadFetcher(
      { uri: file.uri, name: file.name, type: file.mimeType },
      Response.json({ code: 200, data: { url: 'https://cdn.example.com/uploaded.png' } })
    );
    await expect(uploadYaohuoReplyImage({ file, fetcher })).resolves.toBe('https://cdn.example.com/uploaded.png');
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(
      'https://aapi.helioho.st/upload.php',
      expect.objectContaining({ method: 'POST', headers: { Origin: 'https://www.yaohuo.me' } })
    );
    expect(nativeImage.render).not.toHaveBeenCalled();
  });

  it.each([200, 502])(
    'keeps a provider rejection message at HTTP %s without falling back or retrying',
    async (status) => {
      const fetcher = vi.fn(
        async () => new Response(JSON.stringify({ code: 500, msg: '图片服务暂时不可用', data: null }), { status })
      );
      await expect(uploadYaohuoReplyImage({ file: localImage, fetcher })).rejects.toThrow('图片服务暂时不可用');
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(nativeImage.delete).not.toHaveBeenCalled();
    }
  );

  it.each([0, -1, 1.5, Number.NaN, 21 * 1024 * 1024])(
    'rejects an unreadable or oversized Yaohuo image before uploading: %s bytes',
    async (size) => {
      const fetcher = vi.fn();
      await expect(uploadYaohuoReplyImage({ file: { ...localImage, size }, fetcher })).rejects.toThrow();
      expect(fetcher).not.toHaveBeenCalled();
    }
  );

  it('reads NodeImage upload responses', () => {
    expect(() => nodeImageUrlFromUploadResponse({ url: 'file:///cache/picture.png' })).toThrow('图片地址');
    expect(
      nodeImageUrlFromUploadResponse({
        success: true,
        links: {
          direct: 'https://cdn.nodeimage.com/i/a.png',
          markdown: '![image](https://cdn.nodeimage.com/i/a.png)'
        }
      })
    ).toBe('https://cdn.nodeimage.com/i/a.png');

    expect(
      nodeImageUrlFromUploadResponse({
        data: { url: 'https://cdn.nodeimage.com/i/b.png' }
      })
    ).toBe('https://cdn.nodeimage.com/i/b.png');

    expect(() => nodeImageUrlFromUploadResponse({ success: true })).toThrow('NodeImage 返回缺少图片地址');
  });

  it('uses NodeImage error messages when upload fails', () => {
    expect(nodeImageUploadErrorMessage({ message: 'API Key 无效' }, 401)).toBe('API Key 无效');
    expect(nodeImageUploadErrorMessage(null, 500)).toBe('NodeImage 上传失败：HTTP 500');
  });

  it('returns the business rejection when a 200 upload also contains an image URL', async () => {
    const fetcher = vi.fn(async () =>
      Response.json({ success: false, message: '超过本次上传额度', url: 'https://images.example.test/picture.png' })
    );
    await expect(
      uploadNodeSeekReplyImage({
        apiKey: 'fixture',
        file: { uri: 'file:///cache/photo.png', name: 'photo.png', mimeType: 'image/png' },
        fetcher
      })
    ).rejects.toMatchObject({ message: '超过本次上传额度', reason: 'upload_rejected' });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('reads NodeImage API key responses', () => {
    expect(nodeImageApiKeyFromResponse({ api_key: ' secret ' })).toBe('secret');
    expect(nodeImageApiKeyFromResponse({ data: { apiKey: 'next-secret' } })).toBe('next-secret');
    expect(nodeImageApiKeyFromResponse({ ok: true })).toBe('');
  });

  it('uploads NodeSeek reply images through NodeImage with an API key', async () => {
    const fetcher = imageUploadFetcher(
      { uri: 'file:///cache/converted.webp', name: 'photo.webp', type: 'image/webp' },
      Response.json({ success: true, links: { direct: 'https://cdn.nodeimage.com/i/a.png' } })
    );

    await expect(
      uploadNodeSeekReplyImage({
        apiKey: ' secret ',
        file: {
          uri: 'file:///cache/photo.png',
          name: 'photo.png',
          mimeType: 'image/png'
        },
        fetcher
      })
    ).resolves.toBe('https://cdn.nodeimage.com/i/a.png');
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(
      'https://api.nodeimage.com/api/upload',
      expect.objectContaining({ method: 'POST', headers: expect.objectContaining({ 'X-API-Key': 'secret' }) })
    );
  });

  it('rejects NodeSeek image uploads without a NodeImage API key', async () => {
    await expect(
      uploadNodeSeekReplyImage({
        apiKey: ' ',
        file: {
          uri: 'file:///cache/photo.png',
          name: 'photo.png',
          mimeType: 'image/png'
        },
        fetcher: async () => new Response('{}')
      })
    ).rejects.toThrow('请先保存 NodeImage API Key');
  });

  it('marks NodeImage 401 and 403 upload failures as expired API keys', async () => {
    await expect(
      uploadNodeSeekReplyImage({
        apiKey: 'old-secret',
        file: {
          uri: 'file:///cache/photo.png',
          name: 'photo.png',
          mimeType: 'image/png'
        },
        fetcher: async () => new Response(JSON.stringify({ message: 'API Key 无效' }), { status: 403 })
      })
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof Error && error.message === 'API Key 无效' && isNodeImageApiKeyExpiredError(error)
    );
  });

  it('never replays the same NodeImage upload after an authorization failure', async () => {
    const headers: string[] = [];
    let ensureCalls = 0;
    const fetcher = async (_input: string, init?: RequestInit) => {
      headers.push((init?.headers as Record<string, string>)['X-API-Key']);
      if (headers.length === 1) {
        return new Response(JSON.stringify({ message: 'API Key 无效' }), { status: 401 });
      }
      return new Response(
        JSON.stringify({
          links: { direct: 'https://cdn.nodeimage.com/i/retry.png' }
        }),
        { status: 200 }
      );
    };

    await expect(
      uploadNodeSeekReplyImageWithApiKey({
        ensureApiKey: async () => {
          ensureCalls += 1;
          return 'old-secret';
        },
        file: {
          uri: 'file:///cache/photo.png',
          name: 'photo.png',
          mimeType: 'image/png'
        },
        fetcher
      })
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof Error && error.message === 'API Key 无效' && isNodeImageApiKeyExpiredError(error)
    );

    expect(headers).toEqual(['old-secret']);
    expect(ensureCalls).toBe(1);
  });

  it('dry-runs a successful NodeSeek image upload into a floor reply payload without posting it', async () => {
    const imageUrl = await uploadNodeSeekReplyImage({
      apiKey: 'secret',
      file: {
        uri: 'file:///cache/photo.png',
        name: 'photo.png',
        mimeType: 'image/png'
      },
      fetcher: async () =>
        new Response(
          JSON.stringify({
            success: true,
            links: { direct: 'https://cdn.nodeimage.com/i/fake.png' }
          }),
          { status: 200 }
        )
    });
    const markup = replyImageMarkupForSource('nodeseek', imageUrl, 'photo.png');
    const draft = appendReplyImageMarkup('', markup);
    const request = buildNodeSeekReplyRequest({
      postId: '723704',
      content: draft,
      csrfToken: 'fixed-csrf-token',
      replyTarget: {
        floor: 18,
        author: 'Butachi'
      }
    });

    expect(request).toMatchObject({
      path: '/api/content/new-comment',
      method: 'POST'
    });
    expect(JSON.parse(request.body || '{}')).toEqual({
      content:
        '@Butachi [#18](https://www.nodeseek.com/post-723704-2#18)\n\n![photo.png](https://cdn.nodeimage.com/i/fake.png)',
      mode: 'new-comment',
      postId: 723704
    });
  });
});
