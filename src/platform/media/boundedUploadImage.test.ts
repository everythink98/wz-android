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

vi.mock('expo-file-system', async () => {
  const { createHeaderExpoFileSystemMock } = await import('../../../tests/helpers/expoFileSystemMock');
  return createHeaderExpoFileSystemMock(native.files, { onDelete: (uri) => native.delete(uri) });
});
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

function binaryHeader(value: string) {
  return Uint8Array.from(value, (c) => c.charCodeAt(0));
}

function saveWebp(uri: string, size: number) {
  native.files.set(uri, { size, header: new TextEncoder().encode('RIFF1234WEBPVP8 ') });
  native.saveAsync.mockResolvedValue({ uri });
  return uri;
}

function pngInput(name: string, size: number) {
  const input = { ...asset, name, mimeType: 'image/png' };
  native.files.set(input.uri, { size, header: binaryHeader('\x89PNG\r\n\x1a\n') });
  return input;
}

function scaledSize(width: number, height: number) {
  const bounds = native.manipulate.mock.calls.at(-1)?.[1] as { maxWidth: number; maxHeight: number };
  const scale = Math.min(1, bounds.maxWidth / width, bounds.maxHeight / height);
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

const mif1Heic = binaryHeader('\x00\x00\x00\x18ftypmif1\x00\x00\x00\x00mif1heic');
const miafMif1 = binaryHeader('\x00\x00\x00\x14ftypmiaf\x00\x00\x00\x00mif1');
const savedHeif = { uri: 'file:///draft/saved.heif', name: 'saved.heif', mimeType: 'image/heif' };
const uploadRules = (...allowedExtensions: string[]) => ({ allowedExtensions, maxImageBytes: 4 * mib });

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
    const uri = saveWebp('file:///thumbnail.webp', Math.floor(1.4 * mib));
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
      const uri = saveWebp('file:///small.webp', 42);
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
      native.files.set(input.uri, { size, header: binaryHeader(head) });
      if (extension === 'heic') native.getSize.mockRejectedValue(new Error('encoded dimensions unavailable'));
      else native.getSize.mockResolvedValue({ width: 3840, height: 2160 });
      const uri = saveWebp('file:///small.webp', 100 * 1024);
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
    const input = pngInput('long.png', 2 * mib);
    native.getSize.mockResolvedValue(dimensions);
    const result = await prepareBoundedUploadImage(input, rules, 20 * mib);
    expect(result.file).toMatchObject({ uri: input.uri, name: 'long.png', mimeType: 'image/png', size: 2 * mib });
    expect(native.manipulate).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'wide-long', width: 2160, height: 10000, size: 2 * mib, converted: 600 * 1024, bound: 8606 },
    { name: 'very-tall', width: 1080, height: 20000, size: 5 * mib, converted: 1.5 * mib, bound: 16383 }
  ])(
    'keeps the short edge readable and WebP-safe for $name screenshots',
    async ({ name, width, height, size, converted, bound }) => {
      const input = pngInput(name + '.png', size);
      native.getSize.mockResolvedValue({ width, height });
      const uri = saveWebp('file:///' + name + '.webp', converted);
      const result = await prepareBoundedUploadImage(input, rules, 20 * mib);
      expect(result.file.uri).toBe(uri);
      expect(native.manipulate).toHaveBeenCalledWith(input.uri, { maxWidth: bound, maxHeight: bound });
    }
  );

  it('keeps an over-limit tall scrolling screenshot readable on pass 1 and scales gently when PNG-only', async () => {
    const input = { ...asset, name: 'scrolling.png', mimeType: 'image/png' };
    const header = widePngWithMetadata(false);
    native.files.set(input.uri, { size: 5 * mib, header });
    native.getSize.mockResolvedValue({ width: 1080, height: 10000 });
    native.render.mockImplementation(async () => ({
      ...scaledSize(1080, 10000),
      saveAsync: native.saveAsync,
      release: native.release
    }));
    native.saveAsync.mockImplementation(async () => {
      const pass = native.saveAsync.mock.calls.length;
      const uri = `file:///scrolling-pass-${pass}.png`;
      native.files.set(uri, { size: pass === 1 ? 5 * mib : Math.floor(3.4 * mib), header });
      return { uri };
    });
    const result = await prepareBoundedUploadImage(input, uploadRules('png'), 20 * mib);
    expect(native.manipulate.mock.calls.map(([, bounds]) => bounds)).toEqual([
      { maxWidth: 10000, maxHeight: 10000 },
      { maxWidth: 8228, maxHeight: 8228 }
    ]);
    expect(result.file.size).toBe(Math.floor(3.4 * mib));
    result.cleanup();
    expect([...native.files.keys()]).toEqual([input.uri]);
  });

  it.each([
    ['avif', 'compatible brands', 'image/avif', '\x00\x00\x00\x18ftypmif10000miafavif'],
    [
      'svg',
      'XML and doctype',
      'image/svg+xml',
      '<?xml version="1.0"?><!-- exported -->\n<!DOCTYPE svg PUBLIC "id" "source"><svg/>'
    ],
    ['svg', 'leading comment', 'image/svg+xml', '<!--JXL --><svg/>'],
    ['jxl', 'codestream', 'image/jxl', '\xff\x0a\x00\x00'],
    ['jxl', 'container', 'image/jxl', '\x00\x00\x00\x0cJXL \r\n\x87\n']
  ])(
    'recognizes a valid %s preamble (%s) and preserves the original file',
    async (extension, _format, mimeType, header) => {
      const input = { ...asset, name: 'input.' + extension, mimeType };
      native.files.set(input.uri, { size: header.length, header: binaryHeader(header) });
      const result = await prepareBoundedUploadImage(
        input,
        { allowedExtensions: [extension], maxImageBytes: mib },
        mib
      );
      expect(result.file).toMatchObject({ uri: input.uri, mimeType });
    }
  );

  it.each([
    ['heic', 'image/heic', '\x00\x00\x00\x18ftypmiaf\x00\x00\x00\x00mif1heic'],
    ['heif', 'image/heif', '\x00\x00\x00\x14ftypmiaf\x00\x00\x00\x00mif1']
  ] as const)('recognizes MIAF-major %s via compatible brands', async (extension, mimeType, header) => {
    const input = { ...asset, name: 'miaf.' + extension, mimeType };
    native.files.set(input.uri, { size: header.length, header: binaryHeader(header) });
    const result = await prepareBoundedUploadImage(input, { allowedExtensions: [extension], maxImageBytes: mib }, mib);
    expect(result.file).toMatchObject({ uri: input.uri, mimeType });
    expect(validateUploadArtifact(result.file, mib, { allowedExtensions: [extension], maxImageBytes: mib })).toBe(
      header.length
    );
  });

  it.each([
    ['saved.heif', 'image/heif', 256 * 1024, mif1Heic, 'heif'],
    ['large.heif', 'image/heif', Math.floor(1.5 * mib), mif1Heic, 'heif'],
    ['saved.heic', 'image/heic', 200 * 1024, miafMif1, 'heic']
  ] as const)(
    'preserves a compatible HEIF draft %s without a transcode target',
    async (name, mimeType, size, header, extension) => {
      const input = { uri: 'file:///draft/' + name, name, mimeType };
      const allowed = uploadRules(extension);
      native.files.set(input.uri, { size, header });
      expect(validateUploadArtifact(input, allowed.maxImageBytes, allowed)).toBe(size);
      const prepared = await prepareBoundedUploadImage(input, allowed, 20 * mib);
      expect(prepared.file).toMatchObject({ ...input, size });
      expect(validateUploadArtifact(prepared.file, allowed.maxImageBytes, allowed)).toBe(size);
    }
  );

  it.each([
    ['saved.heif', 'image/heic', 256 * 1024, 'heif'],
    ['compat.heic', 'image/heif', 200 * 1024, 'heic']
  ] as const)('accepts compatible MIME for %s', (name, mimeType, size, extension) => {
    const input = { uri: 'file:///draft/' + name, name, mimeType };
    native.files.set(input.uri, { size, header: mif1Heic });
    expect(validateUploadArtifact(input, 4 * mib, uploadRules(extension))).toBe(size);
  });

  it.each([
    ['jpg', 'image/jpeg'],
    ['png', 'image/png']
  ])('rejects an incompatible %s MIME for HEIF', (extension, mimeType) => {
    native.files.set(savedHeif.uri, { size: 256 * 1024, header: mif1Heic });
    const file = { ...savedHeif, mimeType };
    expect(() => validateUploadArtifact(file, 4 * mib, uploadRules('heif', extension))).toThrow(
      '图片类型与文件内容不一致'
    );
  });

  it.each([
    { name: 'fake.png', mimeType: 'image/png', allowed: uploadRules('png', 'heif'), error: '图片格式与文件名不一致' },
    ...[uploadRules('jpg', 'png'), uploadRules('heic')].map((allowed) => ({
      ...savedHeif,
      allowed,
      error: 'linux.do 当前不允许此图片格式'
    }))
  ])(
    'rejects $name both before and after preparation under $allowed.allowedExtensions',
    async ({ name, mimeType, allowed, error }) => {
      const file = { uri: savedHeif.uri, name, mimeType };
      native.files.set(file.uri, { size: 256 * 1024, header: mif1Heic });
      expect(() => validateUploadArtifact(file, 4 * mib, allowed)).toThrow(error);
      await expect(prepareBoundedUploadImage(file, allowed, 20 * mib)).rejects.toThrow(error);
    }
  );

  it('enforces the HEIF limit and converts only when a transcode target is allowed', async () => {
    native.files.set(savedHeif.uri, { size: 5 * mib, header: mif1Heic });
    const plain = uploadRules('heif');
    expect(() => validateUploadArtifact(savedHeif, 4 * mib, plain)).toThrow('4.0 MiB');
    await expect(prepareBoundedUploadImage(savedHeif, plain, 20 * mib)).rejects.toThrow('无可用的图片压缩格式');
    const uri = saveWebp('file:///cache/saved.webp', mib);
    const allowed = uploadRules('heif', 'webp');
    const compressed = await prepareBoundedUploadImage(savedHeif, allowed, 20 * mib);
    expect(native.saveAsync).toHaveBeenCalledTimes(1);
    expect(compressed.file).toMatchObject({ uri, name: 'saved.webp', mimeType: 'image/webp', size: mib });
    expect(validateUploadArtifact(compressed.file, 4 * mib, allowed)).toBe(mib);
    compressed.cleanup();
    expect(native.files.has(uri)).toBe(false);
  });

  it.each([
    ['jxl-codestream', '\xff\x0a\x00\x00'],
    ['jxl-container', '\x00\x00\x00\x0cJXL \r\n\x87\n']
  ] as const)('detects %s before running TextDecoder for SVG inspection', async (_label, header) => {
    const input = { ...asset, name: 'photo.jxl', mimeType: 'image/jxl' };
    native.files.set(input.uri, { size: header.length, header: binaryHeader(header) });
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
    native.files.set(input.uri, { size: header.length, header: binaryHeader(header) });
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
    native.render.mockImplementation(async () => ({
      ...scaledSize(3840, 2160),
      saveAsync: native.saveAsync,
      release: native.release
    }));
    native.saveAsync.mockImplementation(async () => {
      const pass = native.saveAsync.mock.calls.length;
      const { width, height } = scaledSize(3840, 2160);
      const pixelRatio = (width * height) / (1920 * 1080);
      // Simulate pass 1 narrowly over 4 MiB and slight resampling deflate inflation (~3%) on downscale.
      const size = pass === 1 ? Math.floor(4.08 * mib) : Math.floor(4.08 * mib * pixelRatio * 1.03);
      const uri = `file:///dense-${pass}.png`;
      native.files.set(uri, { size, header });
      return { uri };
    });
    const result = await prepareBoundedUploadImage(input, uploadRules('png'), 20 * mib);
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
