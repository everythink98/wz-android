import type { FileUriPart } from '../../../tests/helpers/expoFileUri';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { shareTopicImageFile } from './shareTopicImageFile';

const boundary = vi.hoisted(() => ({
  directory: '',
  failCopy: false,
  available: true,
  randomSequence: 0,
  beforeCopy: vi.fn(async () => {}),
  onAvailable: () => {},
  onCopied: () => {},
  share: vi.fn(async (_uri: string, _options: unknown) => {})
}));

vi.mock('@/platform/android/secureRandom', () => ({
  nativeSecureRandomHex: async () => (++boundary.randomSequence).toString(16).padStart(32, '0')
}));
vi.mock('react-native', () => ({ Image: {} }));
vi.mock('@/sources/composerGateway', () => ({ validateYaohuoReplyFile: vi.fn() }));
vi.mock('expo-sharing', () => ({
  isAvailableAsync: async () => {
    boundary.onAvailable();
    return boundary.available;
  },
  shareAsync: boundary.share
}));
vi.mock('expo-file-system', async () => {
  const fs = await import('node:fs');
  const { copyFile } = await import('node:fs/promises');
  const { fileURLToPath, pathToFileURL } = await import('node:url');
  const { fileUriFor } = await import('../../../tests/helpers/expoFileUri');
  class File {
    uri: string;
    constructor(...parts: FileUriPart[]) {
      this.uri = fileUriFor(parts);
    }
    get name() {
      return this.uri.split('/').at(-1);
    }
    get exists() {
      return fs.existsSync(fileURLToPath(this.uri));
    }
    get size() {
      return fs.statSync(fileURLToPath(this.uri)).size;
    }
    async copy(target: File) {
      await boundary.beforeCopy();
      if (boundary.failCopy) {
        fs.writeFileSync(fileURLToPath(target.uri), 'partial');
        throw new Error('disk full');
      }
      await copyFile(fileURLToPath(this.uri), fileURLToPath(target.uri));
      boundary.onCopied();
    }
    delete() {
      fs.unlinkSync(fileURLToPath(this.uri));
    }
  }
  class Directory {
    uri: string;
    constructor(...parts: FileUriPart[]) {
      this.uri = fileUriFor(parts);
    }
    create() {
      fs.mkdirSync(fileURLToPath(this.uri), { recursive: true });
    }
    get exists() {
      return fs.existsSync(fileURLToPath(this.uri));
    }
    list() {
      return fs
        .readdirSync(fileURLToPath(this.uri), { withFileTypes: true })
        .map((entry) => (entry.isDirectory() ? new Directory(this, entry.name) : new File(this, entry.name)));
    }
  }
  return {
    Directory,
    File,
    Paths: {
      get cache() {
        return pathToFileURL(boundary.directory).href;
      }
    }
  };
});

const now = Date.parse('2026-10-02T04:00:00Z');
const retention = 24 * 60 * 60 * 1000;
const imageBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 1, 2, 255]);
const image = () => {
  const path = join(boundary.directory, 'view-shot.png');
  writeFileSync(path, imageBytes);
  return pathToFileURL(path).href;
};

beforeEach(() => {
  boundary.directory = mkdtempSync(join(tmpdir(), 'wz-topic-share-'));
  boundary.failCopy = false;
  boundary.available = true;
  boundary.randomSequence = 0;
  boundary.beforeCopy.mockReset();
  boundary.onAvailable = () => {};
  boundary.onCopied = () => {};
  boundary.share.mockReset();
  vi.spyOn(Date, 'now').mockReturnValue(now);
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(boundary.directory, { recursive: true, force: true });
});

it('reclaims only prior-process reply files and keeps current picks, originals and unrelated cache entries', async () => {
  const replies = await import('./replyAttachmentFiles');
  const picked = { uri: image(), name: 'note.txt', mimeType: 'text/plain' };
  const first = await replies.stageReplyAttachmentFile(picked);
  const unrelated = join(dirname(fileURLToPath(first.uri)), 'untouched.txt');
  writeFileSync(unrelated, 'keep');
  const second = await replies.stageReplyAttachmentFile(picked);
  replies.assertReplyAttachmentFiles([first, second]);
  vi.resetModules();
  const reopened = await import('./replyAttachmentFiles');
  reopened.reclaimOrphanedReplyFiles();
  expect([first, second].map((file) => existsSync(fileURLToPath(file.uri)))).toEqual([false, false]);
  const current = await reopened.stageReplyAttachmentFile({ ...picked, name: 'new.zip' });
  reopened.reclaimOrphanedReplyFiles();
  reopened.assertReplyAttachmentFiles([current]);
  reopened.removeReplyAttachmentFiles([current, picked]);
  expect(existsSync(fileURLToPath(current.uri))).toBe(false);
  expect(existsSync(fileURLToPath(picked.uri))).toBe(true);
  expect(readFileSync(unrelated, 'utf8')).toBe('keep');
  expect(() => reopened.assertReplyAttachmentFiles([second])).toThrow('本机附件已丢失');
});

describe('topic image sharing', () => {
  it('retains unique copies for a late receiving app after the chooser closes and the capture is released', async () => {
    const original = image();
    await shareTopicImageFile(original, '正文图片');
    await shareTopicImageFile(original, '另一张正文图片');
    rmSync(fileURLToPath(original));

    const shared = boundary.share.mock.calls.map(([uri]) => uri);
    expect(new Set(shared).size).toBe(2);
    for (const uri of shared) {
      expect(readFileSync(fileURLToPath(uri))).toEqual(imageBytes);
      expect(fileURLToPath(uri)).toContain(join(boundary.directory, 'topic-share'));
    }
    expect(boundary.share.mock.calls[0]?.[1]).toEqual({
      dialogTitle: '正文图片',
      mimeType: 'image/png',
      UTI: 'public.png'
    });
  });

  it('prunes only owned PNG files older than 24 hours within the share directory', async () => {
    const folder = join(boundary.directory, 'topic-share');
    mkdirSync(folder);
    const oldName = `topic-${now - retention - 1}-${'a'.repeat(32)}.png`;
    const retainedNames = [
      `topic-${now - retention}-${'b'.repeat(32)}.png`,
      `topic-${now + 1}-${'c'.repeat(32)}.png`,
      `topic-${now - retention - 1}-other.png`,
      `topic-${now - retention - 1}-${'d'.repeat(32)}.txt`,
      `topic--0-${'d'.repeat(32)}.png`,
      `topic-0001-${'d'.repeat(32)}.png`,
      `topic--8640000000000001-${'d'.repeat(32)}.png`,
      'someone-elses.png'
    ];
    for (const name of [oldName, ...retainedNames]) writeFileSync(join(folder, name), imageBytes);
    const childDirectory = join(folder, `topic-${now - retention - 1}-${'e'.repeat(32)}.png`);
    mkdirSync(childDirectory);
    writeFileSync(join(childDirectory, oldName), imageBytes);
    writeFileSync(join(boundary.directory, oldName), imageBytes);

    await shareTopicImageFile(image(), '正文图片');

    expect(existsSync(join(folder, oldName))).toBe(false);
    for (const name of retainedNames) expect(readFileSync(join(folder, name))).toEqual(imageBytes);
    expect(readFileSync(join(childDirectory, oldName))).toEqual(imageBytes);
    expect(readFileSync(join(boundary.directory, oldName))).toEqual(imageBytes);
  });

  it('reports unavailable sharing without copying or opening the chooser', async () => {
    boundary.available = false;
    const original = image();

    await expect(shareTopicImageFile(original, '正文图片')).rejects.toThrow('当前设备不支持分享图片。');

    expect(boundary.share).not.toHaveBeenCalled();
    expect(readdirSync(boundary.directory)).toEqual(['view-shot.png']);
    expect(readFileSync(fileURLToPath(original))).toEqual(imageBytes);
  });

  it('reports a full 128 MiB cache without deleting an unexpired image or copying a new one', async () => {
    const folder = join(boundary.directory, 'topic-share');
    mkdirSync(folder);
    const retainedName = `topic-${now}-${'f'.repeat(32)}.png`;
    const retainedPath = join(folder, retainedName);
    writeFileSync(retainedPath, imageBytes);
    truncateSync(retainedPath, 128 * 1024 * 1024);
    const original = image();

    await expect(shareTopicImageFile(original, '正文图片')).rejects.toThrow('分享图片缓存已满，请稍后重试或分享链接。');

    expect(boundary.share).not.toHaveBeenCalled();
    expect(readdirSync(folder)).toEqual([retainedName]);
    expect(statSync(retainedPath).size).toBe(128 * 1024 * 1024);
    expect(readFileSync(fileURLToPath(original))).toEqual(imageBytes);
  });

  it.each([-1, 0])(
    'counts a copy created at %i against the limit through its last retained millisecond',
    async (createdAt) => {
      const folder = join(boundary.directory, 'topic-share');
      mkdirSync(folder);
      const other = join(folder, `topic-${now}-${'f'.repeat(32)}.png`);
      writeFileSync(other, '');
      truncateSync(other, 128 * 1024 * 1024 - imageBytes.length);
      const original = image();
      vi.mocked(Date.now).mockReturnValue(createdAt);
      await shareTopicImageFile(original, 'first');
      const first = fileURLToPath(boundary.share.mock.calls[0]![0]);

      vi.mocked(Date.now).mockReturnValue(createdAt + retention);
      await expect(shareTopicImageFile(original, 'second')).rejects.toThrow('分享图片缓存已满');
      expect(readFileSync(first)).toEqual(imageBytes);

      vi.mocked(Date.now).mockReturnValue(createdAt + retention + 1);
      await shareTopicImageFile(original, 'second');
      expect(existsSync(first)).toBe(false);
      expect(boundary.share).toHaveBeenCalledTimes(2);
    }
  );

  it('reserves capacity while the native copy is waiting to create its destination', async () => {
    const folder = join(boundary.directory, 'topic-share');
    mkdirSync(folder);
    const retained = join(folder, `topic-${now}-${'f'.repeat(32)}.png`);
    writeFileSync(retained, '');
    truncateSync(retained, 128 * 1024 * 1024 - imageBytes.length);
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    boundary.beforeCopy.mockImplementationOnce(() => {
      entered.resolve();
      return resume.promise;
    });
    const original = image();
    const first = shareTopicImageFile(original, 'first');
    try {
      await entered.promise;
      await expect(shareTopicImageFile(original, 'second')).rejects.toThrow('分享图片缓存已满');
    } finally {
      resume.resolve();
      await first;
    }
    expect(boundary.beforeCopy).toHaveBeenCalledTimes(1);
    expect(boundary.share).toHaveBeenCalledTimes(1);
  });

  it('removes a partial failed copy while preserving the original capture', async () => {
    boundary.failCopy = true;
    const original = image();

    await expect(shareTopicImageFile(original, '正文图片')).rejects.toThrow('disk full');

    expect(boundary.share).not.toHaveBeenCalled();
    expect(readdirSync(join(boundary.directory, 'topic-share'))).toEqual([]);
    expect(readFileSync(fileURLToPath(original))).toEqual(imageBytes);
  });

  it('removes a share copy rejected before opening the chooser and allows retry', async () => {
    const failure = Object.assign(new Error('another share is already open'), { code: 'ERR_SHARING_NOT_STARTED' });
    boundary.share.mockRejectedValueOnce(failure);
    const original = image();
    const folder = join(boundary.directory, 'topic-share');

    await expect(shareTopicImageFile(original, '正文图片')).rejects.toBe(failure);

    expect(readdirSync(folder)).toEqual([]);
    expect(readFileSync(fileURLToPath(original))).toEqual(imageBytes);
    await shareTopicImageFile(original, '正文图片');
    const [shared] = boundary.share.mock.calls[1]!;
    expect(readFileSync(fileURLToPath(shared))).toEqual(imageBytes);
  });

  it.each(['rejection', 'throw'] as const)('keeps an attempted share copy after an unknown %s', async (kind) => {
    const failure = new Error('unknown chooser failure');
    if (kind === 'rejection') boundary.share.mockRejectedValueOnce(failure);
    else {
      boundary.share.mockImplementationOnce(() => {
        throw failure;
      });
    }
    const original = image();

    await expect(shareTopicImageFile(original, '正文图片')).rejects.toBe(failure);

    const [shared] = boundary.share.mock.calls[0]!;
    expect(readFileSync(fileURLToPath(shared))).toEqual(imageBytes);
    expect(readFileSync(fileURLToPath(original))).toEqual(imageBytes);
  });

  it('does not copy or open sharing when its preview has already closed', async () => {
    await shareTopicImageFile(image(), '正文图片', () => false);

    expect(boundary.share).not.toHaveBeenCalled();
    expect(readdirSync(boundary.directory)).toEqual(['view-shot.png']);
  });

  it('ignores a late availability result after its preview closes', async () => {
    let current = true;
    boundary.available = false;
    boundary.onAvailable = () => {
      current = false;
    };

    await expect(shareTopicImageFile(image(), '正文图片', () => current)).resolves.toBeUndefined();

    expect(boundary.share).not.toHaveBeenCalled();
    expect(readdirSync(boundary.directory)).toEqual(['view-shot.png']);
  });

  it('discards the unshared copy when its preview closes during the file copy', async () => {
    let current = true;
    boundary.onCopied = () => {
      current = false;
    };

    const original = image();
    await shareTopicImageFile(original, '正文图片', () => current);

    expect(boundary.share).not.toHaveBeenCalled();
    expect(readdirSync(join(boundary.directory, 'topic-share'))).toEqual([]);
    expect(readFileSync(fileURLToPath(original))).toEqual(imageBytes);
  });
});
