import { captureDiagnosticEvents } from '../../../tests/helpers/diagnosticEvents';
import { createRequire } from 'node:module';
import * as FileSystem from 'expo-file-system/legacy';
import * as MediaLibrary from 'expo-media-library';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { saveImageUriToLibrary, saveLocalImageFileToLibrary } from './imageSave';
import { setDiagnosticWriter } from '@/platform/diagnostics/diagnostics';
import { renderSvgPoster } from './svgPosterRenderer';

vi.mock('./svgPosterRenderer', () => ({ renderSvgPoster: vi.fn() }));
const rasterBudget = vi.hoisted(() => ({ bytes: undefined as number | undefined }));
vi.mock('./imageSaveBudget', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./imageSaveBudget')>();
  return {
    ...actual,
    get MAX_SAVED_RASTER_BYTES() {
      return rasterBudget.bytes ?? actual.MAX_SAVED_RASTER_BYTES;
    }
  };
});

const native = vi.hoisted(() => ({
  createDownload: vi.fn(() => 'download-1'),
  download: vi.fn(),
  validateInlineImage: vi.fn(),
  cancelDownload: vi.fn(),
  releaseDownload: vi.fn(),
  available: true
}));
const platform = vi.hoisted(() => ({ OS: 'android', Version: 35 }));
const createCacheFile = vi.hoisted(() => vi.fn<(uri: string) => void>());
vi.mock('react-native', () => ({ Platform: platform }));
vi.mock('expo', () => ({ requireOptionalNativeModule: () => (native.available ? native : null) }));
vi.mock('expo-file-system', () => ({
  File: class {
    constructor(private readonly uri: string) {}
    create() {
      createCacheFile(this.uri);
    }
  }
}));

const publicMediaOptions = {
  mediaContext: {
    contentSource: null,
    sessionIdentity: 'public:0'
  }
} as const;

vi.mock('expo-file-system/legacy', () => ({
  EncodingType: { Base64: 'base64' },
  cacheDirectory: 'file:///cache/',
  documentDirectory: 'file:///docs/',
  deleteAsync: vi.fn(),
  downloadAsync: vi.fn(),
  getInfoAsync: vi.fn(),
  readAsStringAsync: vi.fn(),
  writeAsStringAsync: vi.fn()
}));

vi.mock('expo-media-library', () => {
  class Asset {
    static create = vi.fn();
    id: string;

    constructor(id: string) {
      this.id = id;
    }
  }

  return { Asset, requestPermissionsAsync: vi.fn() };
});

describe('image library saving', () => {
  afterEach(() => {
    setDiagnosticWriter(null);
    vi.restoreAllMocks();
  });

  beforeEach(() => {
    rasterBudget.bytes = undefined;
    platform.OS = 'android';
    platform.Version = 35;
    vi.spyOn(Date, 'now').mockReturnValue(1234);
    native.available = true;
    createCacheFile.mockReset();
    native.createDownload.mockClear();
    native.cancelDownload.mockClear();
    native.releaseDownload.mockClear();
    native.validateInlineImage.mockReset().mockResolvedValue(undefined);
    native.download
      .mockReset()
      .mockResolvedValue({ uri: 'file:///cache/image-saves/native.png', contentType: 'image/png', byteCount: 12 });
    vi.mocked(FileSystem.deleteAsync).mockReset();
    vi.mocked(FileSystem.downloadAsync).mockReset();
    vi.mocked(FileSystem.getInfoAsync).mockReset();
    vi.mocked(FileSystem.readAsStringAsync).mockReset();
    vi.mocked(renderSvgPoster).mockReset();
    vi.mocked(FileSystem.writeAsStringAsync).mockReset();
    vi.mocked(MediaLibrary.requestPermissionsAsync).mockReset();
    vi.mocked(MediaLibrary.Asset.create).mockReset();
    vi.mocked(FileSystem.deleteAsync).mockResolvedValue(undefined);
    vi.mocked(FileSystem.writeAsStringAsync).mockResolvedValue(undefined);
    vi.mocked(MediaLibrary.Asset.create).mockResolvedValue(new MediaLibrary.Asset('content://media/external/images/1'));
    vi.mocked(MediaLibrary.requestPermissionsAsync).mockResolvedValue({
      granted: true
    } as MediaLibrary.PermissionResponse);
    vi.mocked(FileSystem.getInfoAsync).mockResolvedValue({
      exists: true,
      isDirectory: false,
      modificationTime: 1,
      size: 12,
      uri: 'file:///cache/forum-image-1234.jpg'
    });
  });

  const svgFile = 'file:///cache/image-saves/source.svg';
  const svgSource = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect width="1" height="1"/></svg>'
  );
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4AWMAgv8AAQQBAP8H9UQAAAAASUVORK5CYII=';
  it('counts decoded inline bytes before creating its temporary file', async () => {
    const image = Buffer.from(png, 'base64');
    rasterBudget.bytes = image.length;
    const wrapped = png.replace(/(.{20})/gu, '$1\r\n');
    for (const encoded of [wrapped, wrapped.replace(/=+$/u, '')]) {
      await saveImageUriToLibrary('data:image/png;base64,' + encoded, publicMediaOptions);
      expect(FileSystem.writeAsStringAsync).toHaveBeenLastCalledWith(expect.any(String), encoded, {
        encoding: 'base64'
      });
    }
    createCacheFile.mockClear();
    vi.mocked(FileSystem.writeAsStringAsync).mockClear();
    vi.mocked(MediaLibrary.Asset.create).mockClear();
    const tooLarge = Buffer.concat([image, Buffer.from([0])]).toString('base64');
    await expect(saveImageUriToLibrary('data:image/png;base64,' + tooLarge, publicMediaOptions)).rejects.toThrow(
      '图片文件过大'
    );
    expect(createCacheFile).not.toHaveBeenCalled();
    expect(FileSystem.writeAsStringAsync).not.toHaveBeenCalled();
    expect(MediaLibrary.Asset.create).not.toHaveBeenCalled();
  });

  it('rechecks the raster file size before asking for album access', async () => {
    platform.Version = 29;
    vi.mocked(FileSystem.getInfoAsync).mockResolvedValueOnce({
      exists: true,
      isDirectory: false,
      modificationTime: 1,
      size: 128 * 1024 * 1024 + 1,
      uri: 'file:///cache/oversize.png'
    });
    await expect(saveImageUriToLibrary('data:image/png;base64,' + png, publicMediaOptions)).rejects.toThrow(
      '图片文件过大'
    );
    expect(FileSystem.deleteAsync).toHaveBeenCalledTimes(1);
    expect(MediaLibrary.requestPermissionsAsync).not.toHaveBeenCalled();
    expect(MediaLibrary.Asset.create).not.toHaveBeenCalled();
  });
  function downloadedSvg() {
    native.download.mockResolvedValue({ uri: svgFile, contentType: 'image/svg+xml', byteCount: svgSource.length });
    vi.mocked(FileSystem.getInfoAsync).mockResolvedValue({
      exists: true,
      isDirectory: false,
      uri: svgFile,
      size: svgSource.length,
      modificationTime: 1
    });
    vi.mocked(FileSystem.readAsStringAsync).mockResolvedValue(svgSource.toString('base64'));
    vi.mocked(renderSvgPoster).mockResolvedValue({
      uri: 'data:image/png;base64,' + png,
      documentWidth: 1,
      documentHeight: 1,
      width: 1,
      height: 1
    });
  }

  it.each([29, 35])('saves downloaded SVG as a validated temporary PNG on Android %i', async (version) => {
    platform.Version = version;
    downloadedSvg();
    vi.mocked(MediaLibrary.Asset.create).mockImplementation(async (uri) => {
      if (uri.endsWith('.svg')) throw new Error('Invalid MIME type: image/svg+xml');
      expect(uri).toMatch(/\.png$/);
      const written = vi.mocked(FileSystem.writeAsStringAsync).mock.calls.find(([file]) => file === uri);
      const { PNG } = createRequire(import.meta.url)('pngjs');
      const image = PNG.sync.read(Buffer.from(written?.[1] || '', 'base64'));
      expect([image.width, image.height, ...image.data]).toEqual([1, 1, 0, 0, 0, 255]);
      return new MediaLibrary.Asset('fixture');
    });
    const result = await saveImageUriToLibrary('https://images.example/dynamic.png', publicMediaOptions);
    expect(result).toBe('svg-as-png');
    expect(MediaLibrary.requestPermissionsAsync).toHaveBeenCalledTimes(version === 29 ? 1 : 0);
    expect(FileSystem.readAsStringAsync).toHaveBeenCalledWith(svgFile, {
      encoding: 'base64',
      position: 0,
      length: svgSource.length
    });
    expect(renderSvgPoster).toHaveBeenCalledWith(svgSource.toString('base64'), null, expect.any(Number));
    const output = vi.mocked(MediaLibrary.Asset.create).mock.calls[0]![0];
    expect(FileSystem.writeAsStringAsync).toHaveBeenCalledWith(output, png, { encoding: 'base64' });
    expect(native.validateInlineImage).toHaveBeenCalledWith(output, 'png');
    expect(FileSystem.deleteAsync).toHaveBeenCalledWith(output, { idempotent: true });
    expect(native.releaseDownload).toHaveBeenCalledWith('download-1');
  });

  it.each(['conversion', 'invalid-png', 'permission', 'oversize'] as const)(
    'leaves the album untouched after SVG %s failure',
    async (stage) => {
      downloadedSvg();
      if (stage === 'conversion') vi.mocked(renderSvgPoster).mockRejectedValue(new Error('转换失败'));
      if (stage === 'invalid-png') native.validateInlineImage.mockRejectedValue(new Error('PNG 无效'));
      if (stage === 'permission') {
        platform.Version = 29;
        vi.mocked(MediaLibrary.requestPermissionsAsync).mockResolvedValue({
          granted: false
        } as MediaLibrary.PermissionResponse);
      }
      if (stage === 'oversize')
        vi.mocked(FileSystem.getInfoAsync).mockResolvedValue({
          exists: true,
          isDirectory: false,
          size: 1_048_577,
          uri: svgFile,
          modificationTime: 1
        });
      await expect(saveImageUriToLibrary('https://images.example/picture', publicMediaOptions)).rejects.toThrow();
      expect(MediaLibrary.Asset.create).not.toHaveBeenCalled();
      expect(native.releaseDownload).toHaveBeenCalledWith('download-1');
      if (stage === 'permission' || stage === 'oversize') expect(FileSystem.readAsStringAsync).not.toHaveBeenCalled();
      if (stage === 'invalid-png') {
        const temporary = vi.mocked(FileSystem.writeAsStringAsync).mock.calls[0]![0];
        expect(FileSystem.deleteAsync).toHaveBeenCalledWith(temporary, { idempotent: true });
      }
    }
  );

  it('releases the downloaded SVG and never writes a late PNG when its conversion is canceled', async () => {
    downloadedSvg();
    const controller = new AbortController();
    const poster = Promise.withResolvers<Awaited<ReturnType<typeof renderSvgPoster>>>();
    vi.mocked(renderSvgPoster).mockImplementation(() => poster.promise);
    const saving = saveImageUriToLibrary('https://images.example/file.svg', {
      ...publicMediaOptions,
      signal: controller.signal
    });
    try {
      await vi.waitFor(() => expect(renderSvgPoster).toHaveBeenCalled(), { timeout: 300 });
      controller.abort();
      await expect(saving).rejects.toThrow('取消');
      expect(native.releaseDownload).toHaveBeenCalledWith('download-1');
    } finally {
      poster.resolve({ uri: 'data:image/png;base64,' + png, documentHeight: 1, documentWidth: 1, height: 1, width: 1 });
      await saving.catch(() => undefined);
    }
    expect(FileSystem.writeAsStringAsync).not.toHaveBeenCalled();
    expect(MediaLibrary.Asset.create).not.toHaveBeenCalled();
  });

  it('keeps a caller-owned SVG and its temporary PNG until the album copy settles', async () => {
    downloadedSvg();
    const album = Promise.withResolvers<MediaLibrary.Asset>();
    vi.mocked(MediaLibrary.Asset.create).mockReturnValue(album.promise);
    const saving = saveLocalImageFileToLibrary(svgFile, () => undefined);
    const rejected = expect(saving).rejects.toThrow('相册已满');
    try {
      await vi.waitFor(() => expect(MediaLibrary.Asset.create).toHaveBeenCalled());
      expect(FileSystem.deleteAsync).not.toHaveBeenCalled();
    } finally {
      album.reject(new Error('相册已满'));
      await rejected;
    }
    const output = vi.mocked(MediaLibrary.Asset.create).mock.calls[0]![0];
    expect(output).not.toBe(svgFile);
    expect(FileSystem.deleteAsync).toHaveBeenCalledExactlyOnceWith(output, { idempotent: true });
    expect(native.releaseDownload).not.toHaveBeenCalled();
  });

  it.each(['png', 'jpeg'])('preserves the original bytes of ordinary %s downloads', async (format) => {
    const uri = 'file:///cache/image-saves/original.' + format;
    native.download.mockResolvedValue({ uri, contentType: 'image/' + format, byteCount: 12 });
    await saveImageUriToLibrary('https://images.example/file.svg', publicMediaOptions);
    expect(MediaLibrary.Asset.create).toHaveBeenCalledWith(uri);
    expect(renderSvgPoster).not.toHaveBeenCalled();
    expect(FileSystem.writeAsStringAsync).not.toHaveBeenCalled();
  });

  it.each(['图片下载失败', '下载内容不是图片'])(
    'surfaces native rejection %s and releases the download',
    async (message) => {
      native.download.mockRejectedValueOnce(new Error(message));
      await expect(saveImageUriToLibrary('https://cdn.example.com/file.jpg', publicMediaOptions)).rejects.toThrow(
        message
      );
      expect(MediaLibrary.Asset.create).not.toHaveBeenCalled();
      expect(FileSystem.writeAsStringAsync).not.toHaveBeenCalled();
      expect(native.releaseDownload).toHaveBeenCalledWith('download-1');
    }
  );

  it('rejects unsupported image URL schemes before downloading', async () => {
    await expect(saveImageUriToLibrary('javascript:alert(1)', publicMediaOptions)).rejects.toThrow(
      '图片地址不支持保存'
    );

    expect(MediaLibrary.requestPermissionsAsync).not.toHaveBeenCalled();
    expect(FileSystem.downloadAsync).not.toHaveBeenCalled();
    expect(FileSystem.writeAsStringAsync).not.toHaveBeenCalled();
    expect(MediaLibrary.Asset.create).not.toHaveBeenCalled();
  });

  it.each(['remote', 'data'] as const)(
    'records denied write permission for a %s image and releases its file',
    async (kind) => {
      platform.Version = 29;
      const events = captureDiagnosticEvents();
      vi.mocked(MediaLibrary.requestPermissionsAsync).mockResolvedValue({
        granted: false
      } as MediaLibrary.PermissionResponse);

      const uri =
        kind === 'remote' ? 'https://cdn.example.com/private-title-91827.jpg' : 'data:image/png;base64,abc123';
      await expect(saveImageUriToLibrary(uri, publicMediaOptions)).rejects.toThrow('没有图片保存权限');
      expect(MediaLibrary.requestPermissionsAsync).toHaveBeenCalledWith(true, ['photo']);
      expect(MediaLibrary.Asset.create).not.toHaveBeenCalled();
      if (kind === 'remote') expect(native.releaseDownload).toHaveBeenCalledWith('download-1');
      else expect(FileSystem.deleteAsync).toHaveBeenCalledWith(createCacheFile.mock.calls[0][0], { idempotent: true });

      expect(events[0]).toMatchObject({ area: 'media', operation: 'save-image', phase: 'intent', channel: kind });
      expect(events.at(-1)).toMatchObject({ phase: 'finish', outcome: 'blocked', reason: 'permission_denied' });
      expect(JSON.stringify(events)).not.toContain('private-title-91827');
      expect(JSON.stringify(events)).not.toContain('abc123');
    }
  );

  it('saves data images on Android 30 without photo access and releases the file', async () => {
    platform.Version = 30;
    vi.mocked(MediaLibrary.requestPermissionsAsync).mockResolvedValue({
      granted: false
    } as MediaLibrary.PermissionResponse);
    await saveImageUriToLibrary('data:image/png;base64,abc123', publicMediaOptions);

    expect(MediaLibrary.requestPermissionsAsync).not.toHaveBeenCalled();
    const file = createCacheFile.mock.calls[0][0];
    expect(file).toMatch(/^file:\/\/\/cache\/forum-image-.+\.png$/u);
    expect(FileSystem.writeAsStringAsync).toHaveBeenCalledWith(file, 'abc123', {
      encoding: FileSystem.EncodingType.Base64
    });
    expect(native.validateInlineImage).toHaveBeenCalledWith(file, 'png');
    expect(MediaLibrary.Asset.create).toHaveBeenCalledWith(file);
    expect(FileSystem.deleteAsync).toHaveBeenCalledWith(file, { idempotent: true });
  });

  it('saves remote images on Android 30 without photo access and releases the file', async () => {
    platform.Version = 30;
    vi.mocked(MediaLibrary.requestPermissionsAsync).mockResolvedValue({
      granted: false
    } as MediaLibrary.PermissionResponse);
    await saveImageUriToLibrary('https://cdn.example.com/photo.jpg', publicMediaOptions);
    expect(MediaLibrary.requestPermissionsAsync).not.toHaveBeenCalled();
    expect(native.download).toHaveBeenCalledWith('download-1', 'https://cdn.example.com/photo.jpg', expect.any(Object));
    expect(FileSystem.writeAsStringAsync).not.toHaveBeenCalled();
    expect(FileSystem.downloadAsync).not.toHaveBeenCalled();
    expect(MediaLibrary.Asset.create).toHaveBeenCalledWith('file:///cache/image-saves/native.png');
    expect(native.releaseDownload).toHaveBeenCalledWith('download-1');
  });

  it('keeps a replacement inline image intact when a canceled save finishes in the same clock tick', async () => {
    const files = new Map<string, string>();
    const saved: (string | undefined)[] = [];
    const firstWrite = Promise.withResolvers<void>();
    const secondWrite = Promise.withResolvers<void>();
    const firstEntered = Promise.withResolvers<void>();
    const secondEntered = Promise.withResolvers<void>();
    vi.mocked(FileSystem.writeAsStringAsync).mockImplementation(async (uri, data) => {
      files.set(uri, data);
      if (data === 'AAAA') {
        firstEntered.resolve();
        await firstWrite.promise;
      } else {
        secondEntered.resolve();
        await secondWrite.promise;
      }
    });
    vi.mocked(FileSystem.deleteAsync).mockImplementation(async (uri) => {
      files.delete(uri);
    });
    vi.mocked(MediaLibrary.Asset.create).mockImplementation(async (uri) => {
      saved.push(files.get(uri));
      return new MediaLibrary.Asset('content://media/external/images/2');
    });

    const controller = new AbortController();
    const old = saveImageUriToLibrary('data:image/png;base64,AAAA', {
      ...publicMediaOptions,
      signal: controller.signal
    });
    await firstEntered.promise;
    controller.abort();
    const next = saveImageUriToLibrary('data:image/png;base64,BBBB', publicMediaOptions);
    await secondEntered.promise;
    firstWrite.resolve();
    await expect(old).rejects.toThrow('图片保存已取消');
    secondWrite.resolve();
    await next;

    expect(saved).toEqual(['BBBB']);
    expect(files.size).toBe(0);
  });

  it('leaves an existing cache entry alone when exclusive creation fails', async () => {
    createCacheFile.mockImplementation(() => {
      throw new Error('already exists');
    });
    await expect(saveImageUriToLibrary('data:image/png;base64,AAAA', publicMediaOptions)).rejects.toThrow(
      'already exists'
    );
    expect(FileSystem.writeAsStringAsync).not.toHaveBeenCalled();
    expect(FileSystem.deleteAsync).not.toHaveBeenCalled();
  });

  it('keeps source credentials and referrer policy in the managed native request', async () => {
    await saveImageUriToLibrary('https://www.nodeseek.com/uploads/private.png', {
      mediaContext: {
        contentSource: 'nodeseek',
        sessionIdentity: 'nodeseek:4',
        referrer: { documentUrl: 'https://www.nodeseek.com/post-1' }
      },
      nodeSeekUserAgent: 'WZ-Save-Test',
      referrerPolicy: 'no-referrer'
    });
    const headers = native.download.mock.calls[0][2];
    expect(headers).toMatchObject({ 'User-Agent': 'WZ-Save-Test', 'X-WZ-Forum-Media-Source': 'nodeseek' });
    expect(headers).not.toHaveProperty('Cookie');
    expect(headers).not.toHaveProperty('Referer');
  });

  it('cancels the owned request and prevents a stale response from entering the library', async () => {
    const controller = new AbortController();
    native.download.mockImplementationOnce(async () => {
      controller.abort();
      return { uri: 'file:///cache/old.png', byteCount: 12 };
    });
    await expect(
      saveImageUriToLibrary('https://cdn.example.com/photo.jpg', { ...publicMediaOptions, signal: controller.signal })
    ).rejects.toThrow('取消');
    expect(native.cancelDownload).toHaveBeenCalledWith('download-1');
    expect(native.releaseDownload).toHaveBeenCalledWith('download-1');
    expect(MediaLibrary.Asset.create).not.toHaveBeenCalled();
  });

  it('deletes a partially written data image while preserving the write failure', async () => {
    const failure = new Error('partial write failed');
    vi.mocked(FileSystem.writeAsStringAsync).mockRejectedValueOnce(failure);

    await expect(saveImageUriToLibrary('data:image/png;base64,abc123', publicMediaOptions)).rejects.toBe(failure);

    const temporaryFile = vi.mocked(FileSystem.writeAsStringAsync).mock.calls[0][0];
    expect(FileSystem.deleteAsync).toHaveBeenCalledWith(temporaryFile, { idempotent: true });
    expect(native.createDownload).not.toHaveBeenCalled();
    expect(MediaLibrary.Asset.create).not.toHaveBeenCalled();
  });

  it('rejects an inline image with invalid file bytes before copying to the library', async () => {
    native.validateInlineImage.mockRejectedValueOnce(new Error('下载内容不是图片'));
    await expect(saveImageUriToLibrary('data:image/png;base64,abc123', publicMediaOptions)).rejects.toThrow(
      '下载内容不是图片'
    );
    expect(MediaLibrary.Asset.create).not.toHaveBeenCalled();
    expect(FileSystem.deleteAsync).toHaveBeenCalledWith(createCacheFile.mock.calls[0][0], { idempotent: true });
  });

  it('retains the native download until an already-started library copy settles', async () => {
    const controller = new AbortController();
    const entered = Promise.withResolvers<void>();
    const copy = Promise.withResolvers<MediaLibrary.Asset>();
    vi.mocked(MediaLibrary.Asset.create).mockImplementationOnce(() => {
      entered.resolve();
      return copy.promise;
    });
    const saving = saveImageUriToLibrary('https://cdn.example.com/photo.jpg', {
      ...publicMediaOptions,
      signal: controller.signal
    });

    await entered.promise;
    controller.abort();
    expect(native.cancelDownload).toHaveBeenCalledWith('download-1');
    expect(native.releaseDownload).not.toHaveBeenCalled();
    expect(FileSystem.deleteAsync).not.toHaveBeenCalled();

    copy.resolve(new MediaLibrary.Asset('content://media/external/images/1'));
    await expect(saving).resolves.toBeUndefined();
    expect(native.releaseDownload).toHaveBeenCalledTimes(1);
    expect(native.releaseDownload).toHaveBeenCalledWith('download-1');
  });

  it('checks the session again after file inspection before creating an asset', async () => {
    let current = true;
    vi.mocked(FileSystem.getInfoAsync).mockImplementationOnce(async () => {
      current = false;
      return { exists: true, isDirectory: false, size: 12, uri: 'file:///cache/a.png', modificationTime: 1 };
    });
    await expect(
      saveImageUriToLibrary('https://cdn.example.com/photo.jpg', {
        ...publicMediaOptions,
        assertCurrent: () => {
          if (!current) throw new Error('stale identity');
        }
      })
    ).rejects.toThrow('stale identity');
    expect(MediaLibrary.Asset.create).not.toHaveBeenCalled();
    expect(native.releaseDownload).toHaveBeenCalledWith('download-1');
  });

  it('releases the downloaded image when the session expires during write permission', async () => {
    platform.Version = 29;
    const controller = new AbortController();
    vi.mocked(MediaLibrary.requestPermissionsAsync).mockImplementationOnce(async () => {
      controller.abort();
      return { granted: true } as MediaLibrary.PermissionResponse;
    });
    await expect(
      saveImageUriToLibrary('https://cdn.example.com/photo.jpg', { ...publicMediaOptions, signal: controller.signal })
    ).rejects.toThrow('取消');
    expect(MediaLibrary.Asset.create).not.toHaveBeenCalled();
    expect(native.releaseDownload).toHaveBeenCalledWith('download-1');
  });

  it('rejects a missing native bridge without using an unmanaged downloader', async () => {
    native.available = false;
    await expect(saveImageUriToLibrary('https://cdn.example.com/photo.jpg', publicMediaOptions)).rejects.toThrow(
      '更新'
    );
    expect(FileSystem.downloadAsync).not.toHaveBeenCalled();
    expect(MediaLibrary.Asset.create).not.toHaveBeenCalled();
  });

  describe('local image files', () => {
    const uri = 'file:///cache/topic-share.png';

    it('saves a caller-owned image on Android 30 without requesting photo access', async () => {
      platform.Version = 30;
      await saveLocalImageFileToLibrary(uri, () => undefined);
      expect(MediaLibrary.requestPermissionsAsync).not.toHaveBeenCalled();
      expect(MediaLibrary.Asset.create).toHaveBeenCalledWith(uri);
      expect(FileSystem.deleteAsync).not.toHaveBeenCalled();
      expect(native.createDownload).not.toHaveBeenCalled();
    });

    it.each(['https://example.com/a.png', 'content://images/1', 'data:image/png;base64,a', 'file://', 'file:///'])(
      'rejects a non-file input %s before file or permission access',
      async (input) => {
        await expect(saveLocalImageFileToLibrary(input, () => undefined)).rejects.toThrow('本机文件');
        expect(FileSystem.getInfoAsync).not.toHaveBeenCalled();
        expect(MediaLibrary.requestPermissionsAsync).not.toHaveBeenCalled();
        expect(MediaLibrary.Asset.create).not.toHaveBeenCalled();
      }
    );

    it.each(['missing', 'directory', 'empty'] as const)(
      'rejects a %s local image without deleting it',
      async (state) => {
        vi.mocked(FileSystem.getInfoAsync).mockResolvedValueOnce(
          state === 'missing'
            ? { exists: false, isDirectory: false, uri }
            : {
                exists: true,
                isDirectory: state === 'directory',
                size: state === 'empty' ? 0 : 12,
                uri,
                modificationTime: 1
              }
        );
        await expect(saveLocalImageFileToLibrary(uri, () => undefined)).rejects.toThrow('图片文件无效');
        expect(MediaLibrary.requestPermissionsAsync).not.toHaveBeenCalled();
        expect(MediaLibrary.Asset.create).not.toHaveBeenCalled();
        expect(FileSystem.deleteAsync).not.toHaveBeenCalled();
      }
    );

    it.each(['android', 'ios'])('requests write-only permission for the legacy %s factory', async (os) => {
      platform.OS = os;
      platform.Version = 29;
      await saveLocalImageFileToLibrary(uri, () => undefined);
      expect(MediaLibrary.requestPermissionsAsync).toHaveBeenCalledWith(true, ['photo']);
      expect(MediaLibrary.Asset.create).toHaveBeenCalledWith(uri);
      expect(FileSystem.deleteAsync).not.toHaveBeenCalled();
    });

    it('keeps the caller file and creates no asset when write permission is denied', async () => {
      platform.Version = 29;
      vi.mocked(MediaLibrary.requestPermissionsAsync).mockResolvedValueOnce({
        granted: false
      } as MediaLibrary.PermissionResponse);
      await expect(saveLocalImageFileToLibrary(uri, () => undefined)).rejects.toThrow('没有图片保存权限');
      expect(MediaLibrary.Asset.create).not.toHaveBeenCalled();
      expect(FileSystem.deleteAsync).not.toHaveBeenCalled();
    });

    it.each(['file inspection', 'permission'] as const)(
      'does not save after the session expires during %s',
      async (stage) => {
        platform.Version = stage === 'permission' ? 29 : 35;
        let current = true;
        const assertCurrent = () => {
          if (!current) throw new Error('图片保存已取消');
        };
        if (stage === 'permission') {
          vi.mocked(MediaLibrary.requestPermissionsAsync).mockImplementationOnce(async () => {
            current = false;
            return { granted: true } as MediaLibrary.PermissionResponse;
          });
        } else {
          vi.mocked(FileSystem.getInfoAsync).mockImplementationOnce(async () => {
            current = false;
            return { exists: true, isDirectory: false, size: 12, uri, modificationTime: 1 };
          });
        }
        await expect(saveLocalImageFileToLibrary(uri, assertCurrent)).rejects.toThrow('图片保存已取消');
        expect(MediaLibrary.Asset.create).not.toHaveBeenCalled();
        expect(FileSystem.deleteAsync).not.toHaveBeenCalled();
      }
    );

    it('surfaces a native library failure without deleting the caller file', async () => {
      vi.mocked(MediaLibrary.Asset.create).mockRejectedValueOnce(new Error('相册写入失败'));
      await expect(saveLocalImageFileToLibrary(uri, () => undefined)).rejects.toThrow('相册写入失败');
      expect(FileSystem.deleteAsync).not.toHaveBeenCalled();
    });
  });
});
