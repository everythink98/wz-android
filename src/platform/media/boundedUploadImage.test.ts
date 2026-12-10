import { beforeEach, describe, expect, it, vi } from 'vitest';
import { widePngWithMetadata } from '../../../tests/helpers/uploadPng';
import { prepareBoundedUploadImage, validateUploadArtifact } from './boundedUploadImage';

const native = vi.hoisted(() => ({
  files: new Map<string, { size: number; header: Uint8Array }>(),
  getSize: vi.fn(),
  manipulate: vi.fn(),
  render: vi.fn(),
  delete: vi.fn(),
  saveAsync: vi.fn(),
  release: vi.fn()
}));

vi.mock('expo-file-system', () => ({
  File: class {
    constructor(readonly uri: string) {}
    get exists() {
      return native.files.has(this.uri);
    }
    get size() {
      return native.files.get(this.uri)?.size ?? 0;
    }
    open() {
      const bytes = native.files.get(this.uri)!.header;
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
      native.delete(this.uri);
      native.files.delete(this.uri);
    }
  }
}));
vi.mock('react-native', () => ({ Image: { getSize: native.getSize } }));
vi.mock('expo-image-manipulator', () => ({
  SaveFormat: { WEBP: 'webp', PNG: 'png', JPEG: 'jpeg' },
  ImageManipulator: {
    manipulate: (uri: string, bounds?: { maxWidth: number; maxHeight: number }) => {
      native.manipulate(uri, bounds);
      return {
        release: native.release,
        renderAsync: native.render
      };
    }
  }
}));

const mib = 1024 * 1024;
const rules = { allowedExtensions: ['jpg', 'png', 'gif', 'svg', 'webp'], maxImageBytes: 4 * mib };
const asset = { uri: 'file:///original.jpg', name: 'original.jpg', mimeType: 'image/jpeg' };

describe('bounded upload image', () => {
  beforeEach(() => {
    native.files.clear();
    native.getSize.mockReset().mockResolvedValue({ width: 3840, height: 2160 });
    native.render
      .mockReset()
      .mockResolvedValue({ width: 1920, height: 1080, saveAsync: native.saveAsync, release: native.release });
    native.manipulate.mockClear();
    native.delete.mockReset();
    native.saveAsync.mockReset();
    native.release.mockReset();
  });
  it('prepares an oversized photo from disk and checks the real output again before sending', async () => {
    native.files.set(asset.uri, { size: Math.floor(6.2 * mib), header: Uint8Array.of(0xff, 0xd8, 0xff) });
    const uri = 'file:///thumbnail.webp';
    native.files.set(uri, { size: Math.floor(1.4 * mib), header: new TextEncoder().encode('RIFF1234WEBPVP8 ') });
    native.saveAsync.mockResolvedValue({ uri });
    const result = await prepareBoundedUploadImage(asset, rules, 20 * mib);
    expect(native.manipulate).toHaveBeenCalledWith(asset.uri, { maxWidth: 1920, maxHeight: 1920 });
    expect(native.saveAsync).toHaveBeenCalledWith({ format: 'webp', compress: 0.85 });
    expect(result.file).toMatchObject({
      uri,
      name: 'original.webp',
      mimeType: 'image/webp',
      size: Math.floor(1.4 * mib)
    });
    expect(validateUploadArtifact(result.file, rules.maxImageBytes, rules)).toBe(result.file.size);
    expect(() => validateUploadArtifact(result.file, 1 * mib, rules)).toThrow('1.0 MiB');
    result.cleanup();
    expect(native.files.has(uri)).toBe(false);
    expect(native.files.has(asset.uri)).toBe(true);
  });

  it.each([
    [true, 'png'],
    [false, 'webp']
  ] as const)(
    'keeps animation and still compresses static PNGs with a textual acTL (animated=%s)',
    async (animated, ext) => {
      const bytes = widePngWithMetadata(animated);
      const input = { uri: 'file:///wide.png', name: 'wide.png', mimeType: 'image/png' };
      native.files.set(input.uri, { size: bytes.length, header: bytes });
      const uri = 'file:///small.webp';
      native.files.set(uri, { size: 42, header: new TextEncoder().encode('RIFF1234WEBPVP8 ') });
      native.saveAsync.mockResolvedValue({ uri });
      const result = await prepareBoundedUploadImage(input, rules, 20 * mib);
      expect(result.file).toMatchObject({
        uri: animated ? input.uri : uri,
        name: 'wide.' + ext,
        mimeType: 'image/' + ext
      });
      expect(validateUploadArtifact(result.file, rules.maxImageBytes, rules)).toBe(animated ? bytes.length : 42);
      if (animated) {
        await expect(
          prepareBoundedUploadImage(input, { ...rules, maxImageBytes: bytes.length - 1 }, 20 * mib)
        ).rejects.toThrow('当前上传上限');
        expect(native.saveAsync).not.toHaveBeenCalled();
      }
    }
  );

  it.each([
    ['gif', 'GIF89a', 'image/gif'],
    ['svg', '<?xml version="1.0"?><svg xmlns="x">', 'image/svg+xml']
  ])('rejects an oversized %s without decoding or flattening it', async (extension, header, mimeType) => {
    const image = { uri: 'file:///animated.' + extension, name: 'animated.' + extension, mimeType };
    native.files.set(image.uri, { size: 5 * mib, header: new TextEncoder().encode(header) });
    await expect(prepareBoundedUploadImage(image, rules, 20 * mib)).rejects.toThrow('当前上传上限');
    expect(native.manipulate).not.toHaveBeenCalled();
    expect(native.saveAsync).not.toHaveBeenCalled();
    expect(native.files.has(image.uri)).toBe(true);
  });

  it.each([
    ['heic', 'image/heic', '\x00\x00\x00\x18ftypheic0000mif1heic', 5 * mib, 4 * mib],
    ['png', 'image/png', '\x89PNG\r\n\x1a\n', 2 * mib, 4 * mib],
    ['jpg', 'image/jpeg', '\xff\xd8\xff', 400 * 1024, 256 * 1024]
  ] as const)(
    'applies native length and width bounds when processing normal high-res %s',
    async (extension, mimeType, head, size, limit) => {
      const input = { ...asset, name: 'input.' + extension, mimeType };
      native.files.set(input.uri, { size, header: Uint8Array.from(head, (value) => value.charCodeAt(0)) });
      if (extension === 'heic') native.getSize.mockRejectedValue(new Error('encoded dimensions unavailable'));
      else native.getSize.mockResolvedValue({ width: 3840, height: 2160 });
      const uri = 'file:///small.webp';
      native.files.set(uri, { size: 100 * 1024, header: new TextEncoder().encode('RIFF1234WEBPVP8 ') });
      native.saveAsync.mockResolvedValue({ uri });
      const result = await prepareBoundedUploadImage(
        input,
        { allowedExtensions: [extension, 'webp'], maxImageBytes: limit },
        20 * mib
      );
      expect(result.file.uri).toBe(uri);
      expect(native.manipulate).toHaveBeenCalledWith(input.uri, { maxWidth: 1920, maxHeight: 1920 });
    }
  );

  it.each([
    ['tall scrolling screenshot', { width: 1080, height: 10000 }],
    ['ultra-wide banner', { width: 10000, height: 1080 }]
  ] as const)('keeps a within-limit %s at full readable resolution', async (_label, dimensions) => {
    const input = { ...asset, name: 'long.png', mimeType: 'image/png' };
    native.files.set(input.uri, {
      size: 2 * mib,
      header: Uint8Array.from('\x89PNG\r\n\x1a\n', (c) => c.charCodeAt(0))
    });
    native.getSize.mockResolvedValue(dimensions);
    const result = await prepareBoundedUploadImage(input, rules, 20 * mib);
    expect(result.file).toMatchObject({ uri: input.uri, name: 'long.png', mimeType: 'image/png', size: 2 * mib });
    expect(native.manipulate).not.toHaveBeenCalled();
  });

  it('downscales a within-limit extra-wide scrolling screenshot without crushing its short edge to 1920 long-edge', async () => {
    const input = { ...asset, name: 'wide-long.png', mimeType: 'image/png' };
    native.files.set(input.uri, {
      size: 2 * mib,
      header: Uint8Array.from('\x89PNG\r\n\x1a\n', (c) => c.charCodeAt(0))
    });
    native.getSize.mockResolvedValue({ width: 2160, height: 10000 });
    const uri = 'file:///wide-long.webp';
    native.files.set(uri, { size: 600 * 1024, header: new TextEncoder().encode('RIFF1234WEBPVP8 ') });
    native.saveAsync.mockResolvedValue({ uri });
    const result = await prepareBoundedUploadImage(input, rules, 20 * mib);
    expect(result.file.uri).toBe(uri);
    expect(native.manipulate).toHaveBeenCalledWith(input.uri, { maxWidth: 8606, maxHeight: 8606 });
  });

  it('keeps an over-limit tall scrolling screenshot readable on pass 1 and scales gently when PNG-only', async () => {
    const input = { ...asset, name: 'scrolling.png', mimeType: 'image/png' };
    const header = widePngWithMetadata(false);
    native.files.set(input.uri, { size: 5 * mib, header });
    native.getSize.mockResolvedValue({ width: 1080, height: 10000 });
    native.render.mockImplementation(async () => {
      const bounds = native.manipulate.mock.calls.at(-1)?.[1] as { maxWidth: number; maxHeight: number };
      const scale = Math.min(1, bounds.maxWidth / 1080, bounds.maxHeight / 10000);
      return {
        width: Math.max(1, Math.round(1080 * scale)),
        height: Math.max(1, Math.round(10000 * scale)),
        saveAsync: native.saveAsync,
        release: native.release
      };
    });
    native.saveAsync.mockImplementation(async () => {
      const pass = native.saveAsync.mock.calls.length;
      const uri = `file:///scrolling-pass-${pass}.png`;
      native.files.set(uri, { size: pass === 1 ? 5 * mib : Math.floor(3.4 * mib), header });
      return { uri };
    });
    const result = await prepareBoundedUploadImage(
      input,
      { allowedExtensions: ['png'], maxImageBytes: 4 * mib },
      20 * mib
    );
    expect(native.manipulate.mock.calls.map(([, bounds]) => bounds)).toEqual([
      { maxWidth: 10000, maxHeight: 10000 },
      { maxWidth: 8228, maxHeight: 8228 }
    ]);
    expect(result.file.size).toBe(Math.floor(3.4 * mib));
    result.cleanup();
    expect([...native.files.keys()]).toEqual([input.uri]);
  });

  it('caps extreme-height over-limit screenshots to WebP-safe max edge without crushing width to 1920 long-edge', async () => {
    const input = { ...asset, name: 'very-tall.png', mimeType: 'image/png' };
    native.files.set(input.uri, {
      size: 5 * mib,
      header: Uint8Array.from('\x89PNG\r\n\x1a\n', (c) => c.charCodeAt(0))
    });
    native.getSize.mockResolvedValue({ width: 1080, height: 20000 });
    const uri = 'file:///very-tall.webp';
    native.files.set(uri, { size: 1.5 * mib, header: new TextEncoder().encode('RIFF1234WEBPVP8 ') });
    native.saveAsync.mockResolvedValue({ uri });
    const result = await prepareBoundedUploadImage(input, rules, 20 * mib);
    expect(result.file.uri).toBe(uri);
    expect(native.manipulate).toHaveBeenCalledWith(input.uri, { maxWidth: 16383, maxHeight: 16383 });
  });

  it.each([
    ['avif', 'image/avif', '\x00\x00\x00\x18ftypmif10000miafavif'],
    ['svg', 'image/svg+xml', '<?xml version="1.0"?><!-- exported -->\n<!DOCTYPE svg PUBLIC "id" "source"><svg/>'],
    ['svg', 'image/svg+xml', '<!--JXL --><svg/>'],
    ['jxl', 'image/jxl', '\xff\x0a\x00\x00'],
    ['jxl', 'image/jxl', '\x00\x00\x00\x0cJXL \r\n\x87\n']
  ])('recognizes a valid %s preamble and preserves the original file', async (extension, mimeType, header) => {
    const input = { ...asset, name: 'input.' + extension, mimeType };
    native.files.set(input.uri, {
      size: header.length,
      header: Uint8Array.from(header, (value) => value.charCodeAt(0))
    });
    const result = await prepareBoundedUploadImage(input, { allowedExtensions: [extension], maxImageBytes: mib }, mib);
    expect(result.file).toMatchObject({ uri: input.uri, mimeType });
  });

  it.each([
    ['heic', 'image/heic', '\x00\x00\x00\x18ftypmiaf\x00\x00\x00\x00mif1heic'],
    ['heif', 'image/heif', '\x00\x00\x00\x14ftypmiaf\x00\x00\x00\x00mif1']
  ] as const)('recognizes MIAF-major %s via compatible brands', async (extension, mimeType, header) => {
    const input = { ...asset, name: 'miaf.' + extension, mimeType };
    native.files.set(input.uri, {
      size: header.length,
      header: Uint8Array.from(header, (value) => value.charCodeAt(0))
    });
    const result = await prepareBoundedUploadImage(input, { allowedExtensions: [extension], maxImageBytes: mib }, mib);
    expect(result.file).toMatchObject({ uri: input.uri, mimeType });
    expect(validateUploadArtifact(result.file, mib, { allowedExtensions: [extension], maxImageBytes: mib })).toBe(
      header.length
    );
  });

  it('accepts a persisted HEIF draft with mif1+heic brands when site allows heif and keeps compatible MIME types', async () => {
    const mif1Heic = Uint8Array.from('\x00\x00\x00\x18ftypmif1\x00\x00\x00\x00mif1heic', (c) => c.charCodeAt(0));
    const miafMif1 = Uint8Array.from('\x00\x00\x00\x14ftypmiaf\x00\x00\x00\x00mif1', (c) => c.charCodeAt(0));
    const heifRules = { allowedExtensions: ['heif'], maxImageBytes: 4 * mib };
    const heicRules = { allowedExtensions: ['heic'], maxImageBytes: 4 * mib };

    const savedHeif = { uri: 'file:///draft/saved.heif', name: 'saved.heif', mimeType: 'image/heif' };
    native.files.set(savedHeif.uri, { size: 256 * 1024, header: mif1Heic });
    expect(validateUploadArtifact(savedHeif, heifRules.maxImageBytes, heifRules)).toBe(256 * 1024);
    expect(validateUploadArtifact({ ...savedHeif, mimeType: 'image/heic' }, heifRules.maxImageBytes, heifRules)).toBe(
      256 * 1024
    );
    const preparedHeif = await prepareBoundedUploadImage(savedHeif, heifRules, 20 * mib);
    expect(preparedHeif.file).toMatchObject({
      uri: savedHeif.uri,
      name: 'saved.heif',
      mimeType: 'image/heif',
      size: 256 * 1024
    });
    expect(validateUploadArtifact(preparedHeif.file, heifRules.maxImageBytes, heifRules)).toBe(256 * 1024);

    // Within-limit (> 512 KiB) HEIF with no transcode target still preserves original and validates cleanly.
    const largeWithinLimit = { uri: 'file:///draft/large.heif', name: 'large.heif', mimeType: 'image/heif' };
    native.files.set(largeWithinLimit.uri, { size: Math.floor(1.5 * mib), header: mif1Heic });
    const keptLarge = await prepareBoundedUploadImage(largeWithinLimit, heifRules, 20 * mib);
    expect(keptLarge.file).toMatchObject({
      uri: largeWithinLimit.uri,
      name: 'large.heif',
      mimeType: 'image/heif',
      size: Math.floor(1.5 * mib)
    });
    expect(validateUploadArtifact(keptLarge.file, heifRules.maxImageBytes, heifRules)).toBe(Math.floor(1.5 * mib));

    // Compatible HEIC filename with mif1-only or mif1+heic container also validates under HEIC rules.
    const savedHeicFromMif1 = { uri: 'file:///draft/saved.heic', name: 'saved.heic', mimeType: 'image/heic' };
    native.files.set(savedHeicFromMif1.uri, { size: 200 * 1024, header: miafMif1 });
    expect(validateUploadArtifact(savedHeicFromMif1, heicRules.maxImageBytes, heicRules)).toBe(200 * 1024);
    const preparedHeic = await prepareBoundedUploadImage(savedHeicFromMif1, heicRules, 20 * mib);
    expect(preparedHeic.file).toMatchObject({ uri: savedHeicFromMif1.uri, name: 'saved.heic', mimeType: 'image/heic' });

    const savedHeicWithHeifMime = { uri: 'file:///draft/compat.heic', name: 'compat.heic', mimeType: 'image/heif' };
    native.files.set(savedHeicWithHeifMime.uri, { size: 200 * 1024, header: mif1Heic });
    expect(validateUploadArtifact(savedHeicWithHeifMime, heicRules.maxImageBytes, heicRules)).toBe(200 * 1024);
  });

  it('still rejects mismatched MIME, mismatched extension, disallowed format, and enforces byte limits on mif1+heic', async () => {
    const mif1Heic = Uint8Array.from('\x00\x00\x00\x18ftypmif1\x00\x00\x00\x00mif1heic', (c) => c.charCodeAt(0));
    const heifFile = { uri: 'file:///draft/saved.heif', name: 'saved.heif', mimeType: 'image/heif' };
    native.files.set(heifFile.uri, { size: 256 * 1024, header: mif1Heic });

    // Mismatched MIME types must still be rejected.
    expect(() =>
      validateUploadArtifact({ ...heifFile, mimeType: 'image/jpeg' }, 4 * mib, {
        allowedExtensions: ['heif', 'jpg'],
        maxImageBytes: 4 * mib
      })
    ).toThrow('图片类型与文件内容不一致');
    expect(() =>
      validateUploadArtifact({ ...heifFile, mimeType: 'image/png' }, 4 * mib, {
        allowedExtensions: ['heif', 'png'],
        maxImageBytes: 4 * mib
      })
    ).toThrow('图片类型与文件内容不一致');

    // Mismatched filename extension must still be rejected.
    const spoofedPng = { uri: heifFile.uri, name: 'fake.png', mimeType: 'image/png' };
    expect(() =>
      validateUploadArtifact(spoofedPng, 4 * mib, { allowedExtensions: ['png', 'heif'], maxImageBytes: 4 * mib })
    ).toThrow('图片格式与文件名不一致');
    await expect(
      prepareBoundedUploadImage(spoofedPng, { allowedExtensions: ['png', 'heif'], maxImageBytes: 4 * mib }, 20 * mib)
    ).rejects.toThrow('图片格式与文件名不一致');

    // Disallowed extensions (neither heif allowed, or only heic allowed) must still be rejected.
    for (const allowedExtensions of [['jpg', 'png'], ['heic']]) {
      expect(() => validateUploadArtifact(heifFile, 4 * mib, { allowedExtensions, maxImageBytes: 4 * mib })).toThrow(
        'linux.do 当前不允许此图片格式'
      );
      await expect(
        prepareBoundedUploadImage(heifFile, { allowedExtensions, maxImageBytes: 4 * mib }, 20 * mib)
      ).rejects.toThrow('linux.do 当前不允许此图片格式');
    }

    // Over-limit mif1+heic still enforces maxImageBytes and compresses when a transcode target is allowed.
    native.files.set(heifFile.uri, { size: 5 * mib, header: mif1Heic });
    expect(() =>
      validateUploadArtifact(heifFile, 4 * mib, { allowedExtensions: ['heif'], maxImageBytes: 4 * mib })
    ).toThrow('4.0 MiB');
    await expect(
      prepareBoundedUploadImage(heifFile, { allowedExtensions: ['heif'], maxImageBytes: 4 * mib }, 20 * mib)
    ).rejects.toThrow('无可用的图片压缩格式');

    const convertedUri = 'file:///cache/saved.webp';
    native.files.set(convertedUri, { size: mib, header: new TextEncoder().encode('RIFF1234WEBPVP8 ') });
    native.saveAsync.mockResolvedValueOnce({ uri: convertedUri });
    const compressed = await prepareBoundedUploadImage(
      heifFile,
      { allowedExtensions: ['heif', 'webp'], maxImageBytes: 4 * mib },
      20 * mib
    );
    expect(compressed.file).toMatchObject({ uri: convertedUri, name: 'saved.webp', mimeType: 'image/webp', size: mib });
    expect(
      validateUploadArtifact(compressed.file, 4 * mib, { allowedExtensions: ['heif', 'webp'], maxImageBytes: 4 * mib })
    ).toBe(mib);
    compressed.cleanup();
    expect(native.files.has(convertedUri)).toBe(false);
  });

  it.each([
    ['jxl-codestream', '\xff\x0a\x00\x00'],
    ['jxl-container', '\x00\x00\x00\x0cJXL \r\n\x87\n']
  ] as const)('detects %s before running TextDecoder for SVG inspection', async (_label, header) => {
    const input = { ...asset, name: 'photo.jxl', mimeType: 'image/jxl' };
    native.files.set(input.uri, {
      size: header.length,
      header: Uint8Array.from(header, (value) => value.charCodeAt(0))
    });
    const decodeSpy = vi.spyOn(TextDecoder.prototype, 'decode');
    try {
      const result = await prepareBoundedUploadImage(input, { allowedExtensions: ['jxl'], maxImageBytes: mib }, mib);
      expect(result.file).toMatchObject({ uri: input.uri, mimeType: 'image/jxl' });
      expect(decodeSpy).not.toHaveBeenCalled();
    } finally {
      decodeSpy.mockRestore();
    }
  });

  it('does not scan compatible brands past a corrupt ftyp box with size < 16', async () => {
    const input = { ...asset, name: 'corrupt.avif', mimeType: 'image/avif' };
    const header = '\x00\x00\x00\x00ftypisom\x00\x00\x00\x00avif';
    native.files.set(input.uri, {
      size: header.length,
      header: Uint8Array.from(header, (value) => value.charCodeAt(0))
    });
    await expect(
      prepareBoundedUploadImage(input, { allowedExtensions: ['avif'], maxImageBytes: mib }, mib)
    ).rejects.toThrow('无法识别图片格式');
  });

  it('keeps an allowed HEIF within the limit even when Android cannot read its dimensions', async () => {
    const input = { ...asset, name: 'photo.heif', mimeType: 'image/heif' };
    native.files.set(input.uri, { size: mib, header: new TextEncoder().encode('\x00\x00\x00\x14ftypmif10000mif1') });
    native.getSize.mockRejectedValue(new Error('encoded dimensions unavailable'));
    const result = await prepareBoundedUploadImage(
      input,
      { allowedExtensions: ['heif', 'jpg'], maxImageBytes: 2 * mib },
      20 * mib
    );
    expect(result.file.uri).toBe(input.uri);
    expect(native.manipulate).not.toHaveBeenCalled();
  });

  it.each(['within-limit', 'over-limit', 'canceled'] as const)(
    'handles an Android HEIC decoder failure when %s',
    async (state) => {
      const input = { ...asset, name: 'proof.heic', mimeType: 'image/heic' };
      const size = state === 'within-limit' ? 600 * 1024 : 466253;
      const limit = state === 'within-limit' ? mib : 65536;
      const controller = new AbortController();
      native.files.set(input.uri, { size, header: new TextEncoder().encode('\x00\x00\x00\x18ftypheic0000mif1heic') });
      native.render.mockImplementationOnce(async () => {
        if (state === 'canceled') controller.abort();
        throw new Error('Loading bitmap failed');
      });
      const result = prepareBoundedUploadImage(
        input,
        { allowedExtensions: ['heic', 'jpg'], maxImageBytes: limit },
        20 * mib,
        controller.signal
      );
      if (state === 'within-limit')
        await expect(result).resolves.toMatchObject({ file: { uri: input.uri, mimeType: 'image/heic' } });
      else if (state === 'over-limit')
        await expect(result).rejects.toMatchObject({
          message: expect.stringContaining('当前设备无法解码'),
          reason: 'image_conversion_failed'
        });
      else await expect(result).rejects.toMatchObject({ name: 'RequestCanceledError' });
      expect(native.render).toHaveBeenCalledTimes(1);
      expect(native.saveAsync).not.toHaveBeenCalled();
      expect(native.files.has(input.uri)).toBe(true);
    }
  );

  it('keeps a conversion cancellation and still disposes the output when resource cleanup throws', async () => {
    const controller = new AbortController();
    const uri = 'file:///incomplete.webp';
    native.files.set(asset.uri, { size: 6 * mib, header: Uint8Array.of(0xff, 0xd8, 0xff) });
    native.saveAsync.mockImplementationOnce(async () => {
      native.files.set(uri, { size: 2048, header: new Uint8Array() });
      controller.abort();
      return { uri };
    });
    native.release.mockImplementation(() => {
      throw new Error('resource release failed');
    });
    native.delete.mockImplementationOnce(() => {
      throw new Error('cache deletion failed');
    });
    await expect(prepareBoundedUploadImage(asset, rules, 20 * mib, controller.signal)).rejects.toMatchObject({
      name: 'RequestCanceledError'
    });
    expect(native.delete).toHaveBeenCalledWith(uri);
  });

  it('downsamples further when PNG is the only format and its first result is over the byte limit', async () => {
    const input = { ...asset, name: 'portrait.png', mimeType: 'image/png' };
    const header = widePngWithMetadata(false);
    native.files.set(input.uri, { size: 9 * mib, header });
    native.saveAsync.mockImplementation(async () => {
      const uri = 'file:///copy-' + native.saveAsync.mock.calls.length + '.png';
      native.files.set(uri, { size: native.saveAsync.mock.calls.length === 1 ? 8 * mib : mib, header });
      return { uri };
    });
    const result = await prepareBoundedUploadImage(
      input,
      { allowedExtensions: ['png'], maxImageBytes: 2 * mib },
      20 * mib
    );
    expect(result.file).toMatchObject({ name: 'portrait.png', mimeType: 'image/png', size: mib });
    expect(native.manipulate.mock.calls.map(([, bounds]) => bounds)).toEqual([
      { maxWidth: 1920, maxHeight: 1920 },
      { maxWidth: 883, maxHeight: 883 }
    ]);
    result.cleanup();
    expect([...native.files.keys()]).toEqual([input.uri]);
  });

  it('converges within 5 passes when a lossless PNG is narrowly over the byte limit despite resampling overhead', async () => {
    const input = { ...asset, name: 'dense.png', mimeType: 'image/png' };
    const header = widePngWithMetadata(false);
    native.files.set(input.uri, { size: 5 * mib, header });
    native.render.mockImplementation(async () => {
      const bounds = native.manipulate.mock.calls.at(-1)?.[1] as { maxWidth: number; maxHeight: number };
      const scale = Math.min(1, bounds.maxWidth / 3840, bounds.maxHeight / 2160);
      return {
        width: Math.max(1, Math.round(3840 * scale)),
        height: Math.max(1, Math.round(2160 * scale)),
        saveAsync: native.saveAsync,
        release: native.release
      };
    });
    native.saveAsync.mockImplementation(async () => {
      const pass = native.saveAsync.mock.calls.length;
      const bounds = native.manipulate.mock.calls.at(-1)?.[1] as { maxWidth: number; maxHeight: number };
      const scale = Math.min(1, bounds.maxWidth / 3840, bounds.maxHeight / 2160);
      const width = Math.max(1, Math.round(3840 * scale));
      const height = Math.max(1, Math.round(2160 * scale));
      const pixelRatio = (width * height) / (1920 * 1080);
      // Simulate pass 1 narrowly over 4 MiB and slight resampling deflate inflation (~3%) on downscale.
      const size = pass === 1 ? Math.floor(4.08 * mib) : Math.floor(4.08 * mib * pixelRatio * 1.03);
      const uri = `file:///dense-${pass}.png`;
      native.files.set(uri, { size, header });
      return { uri };
    });
    const result = await prepareBoundedUploadImage(
      input,
      { allowedExtensions: ['png'], maxImageBytes: 4 * mib },
      20 * mib
    );
    expect(result.file.size).toBeLessThanOrEqual(4 * mib);
    expect(native.manipulate.mock.calls.map(([, bounds]) => bounds)).toEqual([
      { maxWidth: 1920, maxHeight: 1920 },
      { maxWidth: 1748, maxHeight: 1748 }
    ]);
    result.cleanup();
    expect([...native.files.keys()]).toEqual([input.uri]);
  });

  it('deletes every intermediate output when the image cannot be compressed under the limit', async () => {
    native.files.set(asset.uri, { size: 7 * mib, header: Uint8Array.of(0xff, 0xd8, 0xff) });
    native.saveAsync.mockImplementation(async () => {
      const uri = 'file:///prepared-' + native.saveAsync.mock.calls.length;
      native.files.set(uri, { size: Math.floor(4.3 * mib), header: new Uint8Array() });
      return { uri };
    });
    await expect(prepareBoundedUploadImage(asset, rules, 20 * mib)).rejects.toThrow('压缩后的图片仍超出');
    expect(native.saveAsync).toHaveBeenCalledTimes(5);
    expect([...native.files.keys()]).toEqual([asset.uri]);
  });
});
