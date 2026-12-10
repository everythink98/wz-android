import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
const nativeFiles = vi.hoisted(() => new Map<string, { size: number; header: Uint8Array }>());
vi.mock('expo-secure-store', () => ({
  getItemAsync: vi.fn(async () => null),
  setItemAsync: vi.fn(),
  deleteItemAsync: vi.fn()
}));
vi.mock('expo-file-system', () => ({
  File: class {
    constructor(readonly uri: string) {}
    get exists() {
      return nativeFiles.has(this.uri);
    }
    get size() {
      return nativeFiles.get(this.uri)?.size ?? 0;
    }
    open() {
      const bytes = nativeFiles.get(this.uri)!.header;
      return {
        offset: 0,
        readBytesSync(length: number) {
          const part = bytes.subarray(this.offset, this.offset + length);
          this.offset += part.length;
          return part;
        },
        close: () => undefined
      };
    }
    delete() {
      nativeFiles.delete(this.uri);
    }
  }
}));
import type { TopicCreationContext, TopicDraftAttachment } from '@/domain/forum/topicComposer';
import { prepareLinuxDoUploadImage } from '@/sources/linuxdo/imageUpload';
import { uploadTopicAttachment, validateTopicAttachment } from './topicCreationActions';
import { mockUploadReceipt, mockYaohuoUploadCapability } from '../../../tests/helpers/uploadReceipt';

const linuxdo: TopicCreationContext = {
  source: 'linuxdo',
  categories: [],
  maxTags: 8,
  canCreateTag: false,
  postVotingEnabled: true,
  allowedExtensions: ['png', 'pdf'],
  maxImageBytes: 4 * 1024 * 1024,
  maxAttachmentBytes: 4 * 1024 * 1024,
  canUploadAttachments: true,
  pollCapabilities: { groups: [], canUseStaffResults: false }
};
function file(patch: Partial<TopicDraftAttachment> = {}): TopicDraftAttachment {
  return {
    id: 'attachment-one',
    uri: 'file:///private/draft/sample.pdf',
    name: 'sample.pdf',
    mimeType: 'application/pdf',
    size: 128,
    kind: 'attachment',
    description: '',
    status: 'queued',
    ...patch
  };
}
describe('创建主题附件边界', () => {
  beforeEach(() => {
    nativeFiles.clear();
  });

  it('按当前账号能力、扩展名和服务端大小限制校验，保留可重试文件', () => {
    expect(() => validateTopicAttachment(file(), { ...linuxdo, canUploadAttachments: false })).toThrow('账号不能上传');
    expect(() => validateTopicAttachment(file({ name: 'script.exe' }), linuxdo)).toThrow('文件类型');
    expect(() => validateTopicAttachment(file({ name: 'pdf' }), linuxdo)).toThrow('文件类型');
    expect(() => validateTopicAttachment(file({ size: 4 * 1024 * 1024 + 1 }), linuxdo)).toThrow('4.0 MiB');
    expect(() => validateTopicAttachment(file({ size: 4 * 1024 * 1024 }), linuxdo)).not.toThrow();
  });
  it('妖火文件帖只在最终发布上传，此入口零请求', async () => {
    const context: TopicCreationContext = {
      source: 'yaohuo',
      categories: [],
      kinds: ['files'],
      allowedFileExtensions: ['pdf', 'png']
    };
    const fetcher = vi.fn();
    await expect(
      uploadTopicAttachment({
        source: 'yaohuo',
        file: file({ kind: 'yaohuo-file' }),
        context,
        fetcher,
        userAgent: 'fixture',
        signal: new AbortController().signal,
        ensureNodeImageApiKey: async () => null
      })
    ).rejects.toThrow('最终发布');
    expect(fetcher).not.toHaveBeenCalled();
    expect(() => validateTopicAttachment(file({ kind: 'yaohuo-file', size: 1024 * 1024 + 1 }), context)).toThrow(
      '1 MiB'
    );
  });
  it('妖火文件选择遵循静态图片 10 MiB 与其他文件 1 MiB 的原站限制', () => {
    const context: TopicCreationContext = {
      source: 'yaohuo',
      categories: [],
      kinds: ['files'],
      allowedFileExtensions: ['webp', 'png', 'gif']
    };
    expect(() =>
      validateTopicAttachment(
        file({ name: 'large.webp', mimeType: 'image/webp', kind: 'yaohuo-file', size: 10 * 1024 * 1024 }),
        context
      )
    ).not.toThrow();
    expect(() =>
      validateTopicAttachment(
        file({ name: 'large.png', mimeType: 'image/png', kind: 'yaohuo-file', size: 10 * 1024 * 1024 + 1 }),
        context
      )
    ).toThrow('10 MiB');
    expect(() =>
      validateTopicAttachment(
        file({ name: 'large.gif', mimeType: 'image/gif', kind: 'yaohuo-file', size: 1024 * 1024 + 1 }),
        context
      )
    ).toThrow('1 MiB');
  });
  it('妖火正文图片复用已验证的图床协议并返回 UBB，不触发文件帖发布', async () => {
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe('https://aapi.helioho.st/upload.php');
      if (init?.method === 'OPTIONS') return mockYaohuoUploadCapability(url);
      expect(init?.body).toBeInstanceOf(FormData);
      expect(init?.headers).toEqual({ Origin: 'https://www.yaohuo.me' });
      return mockUploadReceipt(Response.json({ code: 200, data: { url: 'https://cdn.example.com/topic.png' } }), url);
    });
    await expect(
      uploadTopicAttachment({
        source: 'yaohuo',
        file: file({ uri: 'file:///private/draft/photo.png', name: 'photo.png', mimeType: 'image/png', kind: 'image' }),
        context: { source: 'yaohuo', categories: [], kinds: ['normal'], allowedFileExtensions: [] },
        fetcher,
        userAgent: 'fixture',
        signal: new AbortController().signal,
        ensureNodeImageApiKey: async () => null
      })
    ).resolves.toBe('[img]https://cdn.example.com/topic.png[/img]');
    expect(fetcher.mock.calls.map(([, init]) => init?.method)).toEqual(['OPTIONS', 'POST']);
  });

  it('linux.do 重传旧草稿中的 HEIF（mif1+heic）图片时兼容 image/heif 并真实完成上传', async () => {
    const mif1Heic = Uint8Array.from('\x00\x00\x00\x18ftypmif1\x00\x00\x00\x00mif1heic', (c) => c.charCodeAt(0));
    const draftAttachment = file({
      uri: 'file:///private/draft/old.heif',
      name: 'old.heif',
      mimeType: 'image/heif',
      size: 256 * 1024,
      kind: 'image',
      status: 'failed'
    });
    nativeFiles.set(draftAttachment.uri, { size: draftAttachment.size, header: mif1Heic });

    const append = vi.spyOn(FormData.prototype, 'append');
    onTestFinished(() => append.mockRestore());
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/session/csrf')) return mockUploadReceipt(Response.json({ csrf: 'csrf-token' }), url);
      expect(url).toBe('https://linux.do/uploads.json');
      expect(init?.body).toBeInstanceOf(FormData);
      const parts = append.mock.calls.filter((_, index) => append.mock.contexts[index] === init?.body);
      expect(parts).toContainEqual(['file', { uri: draftAttachment.uri, name: 'old.heif', type: 'image/heif' }]);
      return mockUploadReceipt(Response.json({ short_url: 'upload://saved-heif.heif' }), url);
    });

    const context: TopicCreationContext = { ...linuxdo, allowedExtensions: ['heif'] };
    await expect(
      uploadTopicAttachment({
        source: 'linuxdo',
        file: draftAttachment,
        context,
        fetcher,
        userAgent: 'fixture',
        signal: new AbortController().signal,
        ensureNodeImageApiKey: async () => null
      })
    ).resolves.toBe('![old.heif](upload://saved-heif.heif)');
    expect(fetcher.mock.calls.map(([url, init]) => `${init?.method ?? 'GET'} ${url}`)).toEqual([
      'GET https://linux.do/session/csrf',
      'POST https://linux.do/uploads.json'
    ]);
  });

  it('linux.do 预处理并重传 HEIF（mif1+heic）时保留兼容 MIME，并对伪造类型、扩展名或超限零请求拒绝', async () => {
    const mif1Heic = Uint8Array.from('\x00\x00\x00\x18ftypmif1\x00\x00\x00\x00mif1heic', (c) => c.charCodeAt(0));
    const heifContext: TopicCreationContext = { ...linuxdo, allowedExtensions: ['heif'] };
    const uri = 'file:///private/draft/prepared.heif';
    nativeFiles.set(uri, { size: 128 * 1024, header: mif1Heic });

    const prepared = await prepareLinuxDoUploadImage(
      { uri, name: 'prepared.heif', mimeType: 'image/heif', size: 128 * 1024 },
      heifContext
    );
    try {
      expect(prepared.file).toMatchObject({ uri, name: 'prepared.heif', mimeType: 'image/heif', size: 128 * 1024 });
      const uploadFetcher = vi.fn(async (url: string) => {
        if (url.endsWith('/session/csrf')) return mockUploadReceipt(Response.json({ csrf: 'csrf-token' }), url);
        return mockUploadReceipt(Response.json({ short_url: 'upload://prepared-heif.heif' }), url);
      });
      await expect(
        uploadTopicAttachment({
          source: 'linuxdo',
          file: file({ ...prepared.file, size: prepared.file.size ?? 128 * 1024, kind: 'image' }),
          context: heifContext,
          fetcher: uploadFetcher,
          userAgent: 'fixture',
          signal: new AbortController().signal,
          ensureNodeImageApiKey: async () => null
        })
      ).resolves.toBe('![prepared.heif](upload://prepared-heif.heif)');
      expect(uploadFetcher).toHaveBeenCalledTimes(2);
    } finally {
      prepared.cleanup();
    }

    const blockedFetcher = vi.fn();
    await expect(
      uploadTopicAttachment({
        source: 'linuxdo',
        file: file({ uri, name: 'prepared.heif', mimeType: 'image/jpeg', size: 128 * 1024, kind: 'image' }),
        context: { ...linuxdo, allowedExtensions: ['heif', 'jpg'] },
        fetcher: blockedFetcher,
        userAgent: 'fixture',
        signal: new AbortController().signal,
        ensureNodeImageApiKey: async () => null
      })
    ).rejects.toThrow('图片类型与文件内容不一致');

    await expect(
      uploadTopicAttachment({
        source: 'linuxdo',
        file: file({ uri, name: 'spoof.png', mimeType: 'image/png', size: 128 * 1024, kind: 'image' }),
        context: { ...linuxdo, allowedExtensions: ['png', 'heif'] },
        fetcher: blockedFetcher,
        userAgent: 'fixture',
        signal: new AbortController().signal,
        ensureNodeImageApiKey: async () => null
      })
    ).rejects.toThrow('图片格式与文件名不一致');

    await expect(
      uploadTopicAttachment({
        source: 'linuxdo',
        file: file({ uri, name: 'prepared.heif', mimeType: 'image/heif', size: 128 * 1024, kind: 'image' }),
        context: { ...linuxdo, allowedExtensions: ['heic'] },
        fetcher: blockedFetcher,
        userAgent: 'fixture',
        signal: new AbortController().signal,
        ensureNodeImageApiKey: async () => null
      })
    ).rejects.toThrow('文件类型');

    nativeFiles.set(uri, { size: 5 * 1024 * 1024, header: mif1Heic });
    await expect(
      uploadTopicAttachment({
        source: 'linuxdo',
        file: file({ uri, name: 'prepared.heif', mimeType: 'image/heif', size: 128 * 1024, kind: 'image' }),
        context: heifContext,
        fetcher: blockedFetcher,
        userAgent: 'fixture',
        signal: new AbortController().signal,
        ensureNodeImageApiKey: async () => null
      })
    ).rejects.toThrow('4.0 MiB');
    expect(blockedFetcher).not.toHaveBeenCalled();
  });
});
