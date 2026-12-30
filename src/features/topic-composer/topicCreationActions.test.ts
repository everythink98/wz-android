import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
const nativeFiles = vi.hoisted(() => new Map<string, { size: number; header: Uint8Array }>());
vi.mock('expo-secure-store', async () => (await import('../../../tests/helpers/storageMocks')).emptySecureStore());
vi.mock('expo-file-system', async () =>
  (await import('../../../tests/helpers/expoFileSystemMock')).createHeaderExpoFileSystemMock(nativeFiles)
);
import type { TopicCreationContext, TopicDraftAttachment } from '@/domain/forum/topicComposer';
import type { Fetcher } from '@/platform/network/request';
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
const mif1Heic = Uint8Array.from('\x00\x00\x00\x18ftypmif1\x00\x00\x00\x00mif1heic', (c) => c.charCodeAt(0));
const heifContext: TopicCreationContext = { ...linuxdo, allowedExtensions: ['heif'] };

function upload(file: TopicDraftAttachment, context: TopicCreationContext, fetcher: Fetcher) {
  return uploadTopicAttachment({
    file,
    context,
    fetcher,
    userAgent: 'fixture',
    signal: new AbortController().signal
  });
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
    await expect(upload(file({ kind: 'yaohuo-file' }), context, fetcher)).rejects.toThrow('最终发布');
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
    const validate = (ext: string, size: number) =>
      validateTopicAttachment(
        file({ name: `large.${ext}`, mimeType: `image/${ext}`, kind: 'yaohuo-file', size }),
        context
      );
    expect(() => validate('webp', 10 * 1024 * 1024)).not.toThrow();
    expect(() => validate('png', 10 * 1024 * 1024 + 1)).toThrow('10 MiB');
    expect(() => validate('gif', 1024 * 1024 + 1)).toThrow('1 MiB');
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
      upload(
        file({ uri: 'file:///private/draft/photo.png', name: 'photo.png', mimeType: 'image/png', kind: 'image' }),
        { source: 'yaohuo', categories: [], kinds: ['normal'], allowedFileExtensions: [] },
        fetcher
      )
    ).resolves.toBe('[img]https://cdn.example.com/topic.png[/img]');
    expect(fetcher.mock.calls.map(([, init]) => init?.method)).toEqual(['OPTIONS', 'POST']);
  });

  it('linux.do 重传旧草稿中的 HEIF（mif1+heic）图片时使用 image/heif，并按模拟上传回执生成标记', async () => {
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

    await expect(upload(draftAttachment, heifContext, fetcher)).resolves.toBe('![old.heif](upload://saved-heif.heif)');
    expect(fetcher.mock.calls.map(([url, init]) => `${init?.method ?? 'GET'} ${url}`)).toEqual([
      'GET https://linux.do/session/csrf',
      'POST https://linux.do/uploads.json'
    ]);
  });

  it('linux.do 提交前拒绝类型、扩展名与大小不符的 HEIF 草稿附件', async () => {
    const uri = 'file:///private/draft/prepared.heif';
    nativeFiles.set(uri, { size: 128 * 1024, header: mif1Heic });

    const original = { uri, name: 'prepared.heif', mimeType: 'image/heif', size: 128 * 1024 };
    const blockedFetcher = vi.fn();
    for (const [overrides, allowedExtensions, error] of [
      [{ mimeType: 'image/jpeg' }, ['heif', 'jpg'], '图片类型与文件内容不一致'],
      [{ name: 'spoof.png', mimeType: 'image/png' }, ['png', 'heif'], '图片格式与文件名不一致'],
      [{}, ['heic'], '文件类型']
    ] as const) {
      const candidate = file({ ...original, kind: 'image', ...overrides });
      const context = { ...linuxdo, allowedExtensions: [...allowedExtensions] };
      await expect(upload(candidate, context, blockedFetcher)).rejects.toThrow(error);
    }
    nativeFiles.set(uri, { size: 5 * 1024 * 1024, header: mif1Heic });
    await expect(upload(file({ ...original, kind: 'image' }), heifContext, blockedFetcher)).rejects.toThrow('4.0 MiB');
    expect(blockedFetcher).not.toHaveBeenCalled();
  });
});
