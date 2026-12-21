import { captureDiagnosticEvents } from '../../../tests/helpers/diagnosticEvents';
import { createRequire } from 'node:module';
import * as FileSystem from 'expo-file-system/legacy';
import * as MediaLibrary from 'expo-media-library';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { saveImageUriToLibrary, saveLocalImageFileToLibrary } from './imageSave';
import { setDiagnosticWriter } from '@/platform/diagnostics/diagnostics';
import { renderSvgPoster } from './svgPosterRenderer';
import { expectNoCalls } from '../../../tests/unit/checks';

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
  mediaContext: { contentSource: null, readLane: 'public' as const, sessionIdentity: 'public:0' }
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

const { deleteAsync, downloadAsync, getInfoAsync, readAsStringAsync, writeAsStringAsync } = vi.mocked(FileSystem, true);
const createAsset = vi.mocked(MediaLibrary.Asset.create);
const requestPermissionsAsync = vi.mocked(MediaLibrary.requestPermissionsAsync);

function permission(granted: boolean) {
  return { granted } as MediaLibrary.PermissionResponse;
}

function fileInfo(uri: string, size: number) {
  return { exists: true as const, isDirectory: false, uri, size, modificationTime: 1 };
}

function savePublicImage(uri: string, signal?: AbortSignal) {
  return saveImageUriToLibrary(uri, signal ? { ...publicMediaOptions, signal } : publicMediaOptions);
}

describe('image library saving', () => {
  afterEach(() => {
    setDiagnosticWriter(null);
    vi.restoreAllMocks();
  });

  beforeEach(() => {
    vi.resetAllMocks();
    rasterBudget.bytes = undefined;
    platform.OS = 'android';
    platform.Version = 35;
    vi.spyOn(Date, 'now').mockReturnValue(1234);
    native.available = true;
    native.validateInlineImage.mockResolvedValue(undefined);
    native.download.mockResolvedValue({
      uri: 'file:///cache/image-saves/native.png',
      contentType: 'image/png',
      byteCount: 12
    });
    deleteAsync.mockResolvedValue(undefined);
    writeAsStringAsync.mockResolvedValue(undefined);
    createAsset.mockResolvedValue(new MediaLibrary.Asset('content://media/external/images/1'));
    requestPermissionsAsync.mockResolvedValue(permission(true));
    getInfoAsync.mockResolvedValue(fileInfo('file:///cache/forum-image-1234.jpg', 12));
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
      await savePublicImage('data:image/png;base64,' + encoded);
      expect(writeAsStringAsync).toHaveBeenLastCalledWith(expect.any(String), encoded, {
        encoding: 'base64'
      });
    }
    createCacheFile.mockClear();
    writeAsStringAsync.mockClear();
    createAsset.mockClear();
    const tooLarge = Buffer.concat([image, Buffer.from([0])]).toString('base64');
    await expect(savePublicImage('data:image/png;base64,' + tooLarge)).rejects.toThrow('图片文件过大');
    expectNoCalls({ createCacheFile, writeAsStringAsync, createAsset });
  });

  it('rechecks the raster file size before asking for album access', async () => {
    platform.Version = 29;
    getInfoAsync.mockResolvedValueOnce(fileInfo('file:///cache/oversize.png', 128 * 1024 * 1024 + 1));
    await expect(savePublicImage('data:image/png;base64,' + png)).rejects.toThrow('图片文件过大');
    expect(deleteAsync).toHaveBeenCalledTimes(1);
    expectNoCalls({ requestPermissionsAsync, createAsset });
  });
  function downloadedSvg() {
    native.download.mockResolvedValue({ uri: svgFile, contentType: 'image/svg+xml', byteCount: svgSource.length });
    getInfoAsync.mockResolvedValue(fileInfo(svgFile, svgSource.length));
    readAsStringAsync.mockResolvedValue(svgSource.toString('base64'));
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
    createAsset.mockImplementation(async (uri) => {
      if (uri.endsWith('.svg')) throw new Error('Invalid MIME type: image/svg+xml');
      expect(uri).toMatch(/\.png$/);
      const written = writeAsStringAsync.mock.calls.find(([file]) => file === uri);
      const { PNG } = createRequire(import.meta.url)('pngjs');
      const image = PNG.sync.read(Buffer.from(written?.[1] || '', 'base64'));
      expect([image.width, image.height, ...image.data]).toEqual([1, 1, 0, 0, 0, 255]);
      return new MediaLibrary.Asset('fixture');
    });
    const result = await savePublicImage('https://images.example/dynamic.png');
    expect(result).toBe('svg-as-png');
    expect(requestPermissionsAsync).toHaveBeenCalledTimes(version === 29 ? 1 : 0);
    expect(readAsStringAsync).toHaveBeenCalledWith(svgFile, {
      encoding: 'base64',
      position: 0,
      length: svgSource.length
    });
    expect(renderSvgPoster).toHaveBeenCalledWith(
      svgSource.toString('base64'),
      null,
      expect.any(Number),
      expect.any(AbortSignal)
    );
    const output = createAsset.mock.calls[0]![0];
    expect(writeAsStringAsync).toHaveBeenCalledWith(output, png, { encoding: 'base64' });
    expect(native.validateInlineImage).toHaveBeenCalledWith(output, 'png');
    expect(deleteAsync).toHaveBeenCalledWith(output, { idempotent: true });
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
        requestPermissionsAsync.mockResolvedValue(permission(false));
      }
      if (stage === 'oversize') getInfoAsync.mockResolvedValue(fileInfo(svgFile, 1_048_577));
      await expect(savePublicImage('https://images.example/picture')).rejects.toThrow();
      expect(createAsset).not.toHaveBeenCalled();
      expect(native.releaseDownload).toHaveBeenCalledWith('download-1');
      if (stage === 'permission' || stage === 'oversize') expect(readAsStringAsync).not.toHaveBeenCalled();
      if (stage === 'invalid-png') {
        const temporary = writeAsStringAsync.mock.calls[0]![0];
        expect(deleteAsync).toHaveBeenCalledWith(temporary, { idempotent: true });
      }
    }
  );

  it('releases the downloaded SVG and never writes a late PNG when its conversion is canceled', async () => {
    downloadedSvg();
    const controller = new AbortController();
    const poster = Promise.withResolvers<Awaited<ReturnType<typeof renderSvgPoster>>>();
    vi.mocked(renderSvgPoster).mockImplementation(() => poster.promise);
    const saving = savePublicImage('https://images.example/file.svg', controller.signal);
    try {
      await vi.waitFor(() => expect(renderSvgPoster).toHaveBeenCalled(), { timeout: 300 });
      controller.abort();
      expect(vi.mocked(renderSvgPoster).mock.calls[0][3].aborted).toBe(true);
      await expect(saving).rejects.toThrow('取消');
      expect(native.releaseDownload).toHaveBeenCalledWith('download-1');
    } finally {
      poster.resolve({ uri: 'data:image/png;base64,' + png, documentHeight: 1, documentWidth: 1, height: 1, width: 1 });
      await saving.catch(() => undefined);
    }
    expectNoCalls({ writeAsStringAsync, createAsset });
  });

  it('keeps a caller-owned SVG and its temporary PNG until the album copy settles', async () => {
    downloadedSvg();
    const album = Promise.withResolvers<MediaLibrary.Asset>();
    createAsset.mockReturnValue(album.promise);
    const saving = saveLocalImageFileToLibrary(svgFile, () => undefined);
    const rejected = expect(saving).rejects.toThrow('相册已满');
    try {
      await vi.waitFor(() => expect(createAsset).toHaveBeenCalled());
      expect(deleteAsync).not.toHaveBeenCalled();
    } finally {
      album.reject(new Error('相册已满'));
      await rejected;
    }
    const output = createAsset.mock.calls[0]![0];
    expect(output).not.toBe(svgFile);
    expect(deleteAsync).toHaveBeenCalledExactlyOnceWith(output, { idempotent: true });
    expect(native.releaseDownload).not.toHaveBeenCalled();
  });

  it.each(['png', 'jpeg'])('preserves the original bytes of ordinary %s downloads', async (format) => {
    const uri = 'file:///cache/image-saves/original.' + format;
    native.download.mockResolvedValue({ uri, contentType: 'image/' + format, byteCount: 12 });
    await savePublicImage('https://images.example/file.svg');
    expect(createAsset).toHaveBeenCalledWith(uri);
    expectNoCalls({ renderSvgPoster, writeAsStringAsync });
  });

  it.each(['图片下载失败', '下载内容不是图片'])(
    'surfaces native rejection %s and releases the download',
    async (message) => {
      native.download.mockRejectedValueOnce(new Error(message));
      await expect(savePublicImage('https://cdn.example.com/file.jpg')).rejects.toThrow(message);
      expectNoCalls({ createAsset, writeAsStringAsync });
      expect(native.releaseDownload).toHaveBeenCalledWith('download-1');
    }
  );

  it('rejects unsupported image URL schemes before downloading', async () => {
    await expect(saveImageUriToLibrary('javascript:alert(1)', publicMediaOptions)).rejects.toThrow(
      '图片地址不支持保存'
    );

    expectNoCalls({ requestPermissionsAsync, downloadAsync, writeAsStringAsync, createAsset });
  });

  it.each(['remote', 'data'] as const)(
    'records denied write permission for a %s image and releases its file',
    async (kind) => {
      platform.Version = 29;
      const events = captureDiagnosticEvents();
      requestPermissionsAsync.mockResolvedValue(permission(false));

      const uri =
        kind === 'remote' ? 'https://cdn.example.com/private-title-91827.jpg' : 'data:image/png;base64,abc123';
      await expect(savePublicImage(uri)).rejects.toThrow('没有图片保存权限');
      expect(requestPermissionsAsync).toHaveBeenCalledWith(true, ['photo']);
      expect(createAsset).not.toHaveBeenCalled();
      if (kind === 'remote') expect(native.releaseDownload).toHaveBeenCalledWith('download-1');
      else expect(deleteAsync).toHaveBeenCalledWith(createCacheFile.mock.calls[0][0], { idempotent: true });

      expect(events[0]).toMatchObject({ area: 'media', operation: 'save-image', phase: 'intent', channel: kind });
      expect(events.at(-1)).toMatchObject({ phase: 'finish', outcome: 'blocked', reason: 'permission_denied' });
      expect(JSON.stringify(events)).not.toContain('private-title-91827');
      expect(JSON.stringify(events)).not.toContain('abc123');
    }
  );

  it('saves data images on Android 30 without photo access and releases the file', async () => {
    platform.Version = 30;
    requestPermissionsAsync.mockResolvedValue(permission(false));
    await savePublicImage('data:image/png;base64,abc123');

    expect(requestPermissionsAsync).not.toHaveBeenCalled();
    const file = createCacheFile.mock.calls[0][0];
    expect(file).toMatch(/^file:\/\/\/cache\/forum-image-.+\.png$/u);
    expect(writeAsStringAsync).toHaveBeenCalledWith(file, 'abc123', {
      encoding: FileSystem.EncodingType.Base64
    });
    expect(native.validateInlineImage).toHaveBeenCalledWith(file, 'png');
    expect(createAsset).toHaveBeenCalledWith(file);
    expect(deleteAsync).toHaveBeenCalledWith(file, { idempotent: true });
  });

  it('saves remote images on Android 30 without photo access and releases the file', async () => {
    platform.Version = 30;
    requestPermissionsAsync.mockResolvedValue(permission(false));
    await savePublicImage('https://cdn.example.com/photo.jpg');
    expect(requestPermissionsAsync).not.toHaveBeenCalled();
    expect(native.download).toHaveBeenCalledWith('download-1', 'https://cdn.example.com/photo.jpg', expect.any(Object));
    expectNoCalls({ writeAsStringAsync, downloadAsync });
    expect(createAsset).toHaveBeenCalledWith('file:///cache/image-saves/native.png');
    expect(native.releaseDownload).toHaveBeenCalledWith('download-1');
  });

  it('keeps a replacement inline image intact when a canceled save finishes in the same clock tick', async () => {
    const files = new Map<string, string>();
    const saved: (string | undefined)[] = [];
    const pendingWrite = () => ({ entered: Promise.withResolvers<void>(), complete: Promise.withResolvers<void>() });
    const first = pendingWrite();
    const second = pendingWrite();
    writeAsStringAsync.mockImplementation(async (uri, data) => {
      files.set(uri, data);
      const write = data === 'AAAA' ? first : second;
      write.entered.resolve();
      await write.complete.promise;
    });
    deleteAsync.mockImplementation(async (uri) => {
      files.delete(uri);
    });
    createAsset.mockImplementation(async (uri) => {
      saved.push(files.get(uri));
      return new MediaLibrary.Asset('content://media/external/images/2');
    });

    const controller = new AbortController();
    const old = savePublicImage('data:image/png;base64,AAAA', controller.signal);
    await first.entered.promise;
    controller.abort();
    const next = savePublicImage('data:image/png;base64,BBBB');
    await second.entered.promise;
    first.complete.resolve();
    await expect(old).rejects.toThrow('图片保存已取消');
    second.complete.resolve();
    await next;

    expect(saved).toEqual(['BBBB']);
    expect(files.size).toBe(0);
  });

  it('leaves an existing cache entry alone when exclusive creation fails', async () => {
    createCacheFile.mockImplementation(() => {
      throw new Error('already exists');
    });
    await expect(savePublicImage('data:image/png;base64,AAAA')).rejects.toThrow('already exists');
    expectNoCalls({ writeAsStringAsync, deleteAsync });
  });

  it('keeps source credentials and referrer policy in the managed native request', async () => {
    await saveImageUriToLibrary('https://www.nodeseek.com/uploads/private.png', {
      mediaContext: {
        contentSource: 'nodeseek',
        readLane: 'authenticated' as const,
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
    await expect(savePublicImage('https://cdn.example.com/photo.jpg', controller.signal)).rejects.toThrow('取消');
    expect(native.cancelDownload).toHaveBeenCalledWith('download-1');
    expect(native.releaseDownload).toHaveBeenCalledWith('download-1');
    expect(createAsset).not.toHaveBeenCalled();
  });

  it('deletes a partially written data image while preserving the write failure', async () => {
    const failure = new Error('partial write failed');
    writeAsStringAsync.mockRejectedValueOnce(failure);

    await expect(savePublicImage('data:image/png;base64,abc123')).rejects.toBe(failure);

    const temporaryFile = writeAsStringAsync.mock.calls[0][0];
    expect(deleteAsync).toHaveBeenCalledWith(temporaryFile, { idempotent: true });
    expectNoCalls({ createDownload: native.createDownload, createAsset });
  });

  it('rejects an inline image with invalid file bytes before copying to the library', async () => {
    native.validateInlineImage.mockRejectedValueOnce(new Error('下载内容不是图片'));
    await expect(savePublicImage('data:image/png;base64,abc123')).rejects.toThrow('下载内容不是图片');
    expect(createAsset).not.toHaveBeenCalled();
    expect(deleteAsync).toHaveBeenCalledWith(createCacheFile.mock.calls[0][0], { idempotent: true });
  });

  it('retains the native download until an already-started library copy settles', async () => {
    const controller = new AbortController();
    const entered = Promise.withResolvers<void>();
    const copy = Promise.withResolvers<MediaLibrary.Asset>();
    createAsset.mockImplementationOnce(() => {
      entered.resolve();
      return copy.promise;
    });
    const saving = savePublicImage('https://cdn.example.com/photo.jpg', controller.signal);

    await entered.promise;
    controller.abort();
    expect(native.cancelDownload).toHaveBeenCalledWith('download-1');
    expectNoCalls({ releaseDownload: native.releaseDownload, deleteAsync });

    copy.resolve(new MediaLibrary.Asset('content://media/external/images/1'));
    await expect(saving).resolves.toBeUndefined();
    expect(native.releaseDownload).toHaveBeenCalledTimes(1);
    expect(native.releaseDownload).toHaveBeenCalledWith('download-1');
  });

  it('checks the session again after file inspection before creating an asset', async () => {
    let current = true;
    getInfoAsync.mockImplementationOnce(async () => {
      current = false;
      return fileInfo('file:///cache/a.png', 12);
    });
    await expect(
      saveImageUriToLibrary('https://cdn.example.com/photo.jpg', {
        ...publicMediaOptions,
        assertCurrent: () => {
          if (!current) throw new Error('stale identity');
        }
      })
    ).rejects.toThrow('stale identity');
    expect(createAsset).not.toHaveBeenCalled();
    expect(native.releaseDownload).toHaveBeenCalledWith('download-1');
  });

  it('releases the downloaded image when the session expires during write permission', async () => {
    platform.Version = 29;
    const controller = new AbortController();
    requestPermissionsAsync.mockImplementationOnce(async () => {
      controller.abort();
      return permission(true);
    });
    await expect(savePublicImage('https://cdn.example.com/photo.jpg', controller.signal)).rejects.toThrow('取消');
    expect(createAsset).not.toHaveBeenCalled();
    expect(native.releaseDownload).toHaveBeenCalledWith('download-1');
  });

  it('rejects a missing native bridge without using an unmanaged downloader', async () => {
    native.available = false;
    await expect(savePublicImage('https://cdn.example.com/photo.jpg')).rejects.toThrow('更新');
    expectNoCalls({ downloadAsync, createAsset });
  });

  describe('local image files', () => {
    const uri = 'file:///cache/topic-share.png';

    it('saves a caller-owned image on Android 30 without requesting photo access', async () => {
      platform.Version = 30;
      await saveLocalImageFileToLibrary(uri, () => undefined);
      expect(requestPermissionsAsync).not.toHaveBeenCalled();
      expect(createAsset).toHaveBeenCalledWith(uri);
      expectNoCalls({ deleteAsync, createDownload: native.createDownload });
    });

    it.each(['https://example.com/a.png', 'content://images/1', 'data:image/png;base64,a', 'file://', 'file:///'])(
      'rejects a non-file input %s before file or permission access',
      async (input) => {
        await expect(saveLocalImageFileToLibrary(input, () => undefined)).rejects.toThrow('本机文件');
        expectNoCalls({ getInfoAsync, requestPermissionsAsync, createAsset });
      }
    );

    it.each(['missing', 'directory', 'empty'] as const)(
      'rejects a %s local image without deleting it',
      async (state) => {
        getInfoAsync.mockResolvedValueOnce(
          state === 'missing'
            ? { exists: false, isDirectory: false, uri }
            : { ...fileInfo(uri, state === 'empty' ? 0 : 12), isDirectory: state === 'directory' }
        );
        await expect(saveLocalImageFileToLibrary(uri, () => undefined)).rejects.toThrow('图片文件无效');
        expectNoCalls({ requestPermissionsAsync, createAsset, deleteAsync });
      }
    );

    it.each(['android', 'ios'])('requests write-only permission for the legacy %s factory', async (os) => {
      platform.OS = os;
      platform.Version = 29;
      await saveLocalImageFileToLibrary(uri, () => undefined);
      expect(requestPermissionsAsync).toHaveBeenCalledWith(true, ['photo']);
      expect(createAsset).toHaveBeenCalledWith(uri);
      expect(deleteAsync).not.toHaveBeenCalled();
    });

    it('keeps the caller file and creates no asset when write permission is denied', async () => {
      platform.Version = 29;
      requestPermissionsAsync.mockResolvedValueOnce(permission(false));
      await expect(saveLocalImageFileToLibrary(uri, () => undefined)).rejects.toThrow('没有图片保存权限');
      expectNoCalls({ createAsset, deleteAsync });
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
          requestPermissionsAsync.mockImplementationOnce(async () => {
            current = false;
            return permission(true);
          });
        } else {
          getInfoAsync.mockImplementationOnce(async () => {
            current = false;
            return fileInfo(uri, 12);
          });
        }
        await expect(saveLocalImageFileToLibrary(uri, assertCurrent)).rejects.toThrow('图片保存已取消');
        expectNoCalls({ createAsset, deleteAsync });
      }
    );

    it('surfaces a native library failure without deleting the caller file', async () => {
      createAsset.mockRejectedValueOnce(new Error('相册写入失败'));
      await expect(saveLocalImageFileToLibrary(uri, () => undefined)).rejects.toThrow('相册写入失败');
      expect(deleteAsync).not.toHaveBeenCalled();
    });
  });
});
