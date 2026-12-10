import { File } from 'expo-file-system';
import { topicAttachmentExtension } from '@/domain/forum/topicComposer';
import { RequestCanceledError } from '@/platform/network/request';
import { hasPngAnimation, type UploadImageAsset } from './prepareUploadImage';

type ImageRules = { allowedExtensions: readonly string[]; maxImageBytes: number };
type ImageDimensions = { width: number; height: number };
type InspectedImage = {
  extensions: readonly string[];
  type: string;
  mimeTypes: readonly string[];
  preserve?: boolean;
};

const STANDARD_MAX_EDGE = 1920;
const EXTREME_ASPECT_RATIO = 2.5;
const MAX_EXTREME_PIXELS = 16_000_000;
const MAX_ENCODED_EDGE = 16_383;
const CONVERGENCE_SAFETY_FACTOR = 0.92;

function hasValidDimensions(size: ImageDimensions | undefined): size is ImageDimensions {
  return Boolean(
    size && Number.isFinite(size.width) && Number.isFinite(size.height) && size.width > 0 && size.height > 0
  );
}

function shouldKeepOriginalWithinLimit(size: ImageDimensions | undefined) {
  if (!hasValidDimensions(size)) return true;
  const shortEdge = Math.min(size.width, size.height);
  const longEdge = Math.max(size.width, size.height);
  if (longEdge <= STANDARD_MAX_EDGE) return true;
  return longEdge / shortEdge >= EXTREME_ASPECT_RATIO && shortEdge <= STANDARD_MAX_EDGE;
}

function computeInitialMaxEdge(size: ImageDimensions | undefined) {
  if (!hasValidDimensions(size)) return STANDARD_MAX_EDGE;
  const shortEdge = Math.min(size.width, size.height);
  const longEdge = Math.max(size.width, size.height);
  if (longEdge / shortEdge < EXTREME_ASPECT_RATIO) return STANDARD_MAX_EDGE;
  const scale = Math.min(
    1,
    STANDARD_MAX_EDGE / shortEdge,
    MAX_ENCODED_EDGE / longEdge,
    Math.sqrt(MAX_EXTREME_PIXELS / (shortEdge * longEdge))
  );
  return Math.max(1, Math.floor(longEdge * scale));
}

function hasJxlMagic(bytes: Uint8Array, header: string) {
  if (bytes[0] === 0xff && bytes[1] === 0x0a) return true;
  return (
    bytes.length >= 12 &&
    bytes[0] === 0x00 &&
    bytes[1] === 0x00 &&
    bytes[2] === 0x00 &&
    bytes[3] === 0x0c &&
    header.slice(4, 8) === 'JXL ' &&
    bytes[8] === 0x0d &&
    bytes[9] === 0x0a &&
    bytes[10] === 0x87 &&
    bytes[11] === 0x0a
  );
}

function inspectImage(file: File): InspectedImage {
  const reader = file.open();
  try {
    const bytes = reader.readBytesSync(Math.min(file.size, 64 * 1024));
    const header = String.fromCharCode(...bytes.subarray(0, 24));
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
      return { extensions: ['jpg', 'jpeg'], type: 'jpeg', mimeTypes: ['image/jpeg'] };
    if (bytes[0] === 0x89 && header.slice(1, 4) === 'PNG')
      return { extensions: ['png'], type: 'png', mimeTypes: ['image/png'] };
    if (/^GIF8[79]a/.test(header))
      return { extensions: ['gif'], type: 'gif', mimeTypes: ['image/gif'], preserve: true };
    if (header.startsWith('RIFF') && header.slice(8, 12) === 'WEBP')
      return {
        extensions: ['webp'],
        type: 'webp',
        mimeTypes: ['image/webp'],
        preserve: header.slice(12, 16) === 'VP8X' && Boolean((bytes[20] ?? 0) & 2)
      };
    if (header.slice(4, 8) === 'ftyp' && bytes.length >= 16) {
      const brand = header.slice(8, 12);
      const boxSize = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0);
      const brands = [brand];
      if (boxSize >= 16) {
        const end = Math.min(boxSize, bytes.length);
        for (let i = 16; i + 4 <= end; i += 4) brands.push(String.fromCharCode(...bytes.subarray(i, i + 4)));
      }
      if (brands.some((item) => item === 'avif' || item === 'avis'))
        return { extensions: ['avif'], type: 'avif', mimeTypes: ['image/avif'], preserve: true };
      if (brands.some((item) => /^hei[cfmsx]$|^mif1$|^msf1$/.test(item)))
        return {
          extensions: ['heic', 'heif'],
          type: brands.some((item) => /^hei[cfmsx]$/.test(item)) ? 'heic' : 'heif',
          mimeTypes: ['image/heic', 'image/heif']
        };
    }
    if (hasJxlMagic(bytes, header))
      return { extensions: ['jxl'], type: 'jxl', mimeTypes: ['image/jxl'], preserve: true };
    const text = new TextDecoder().decode(bytes);
    const declaration = /\s*(?:<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<!doctype\s+svg\b[^>[\]]*(?:\[[\s\S]*?\]\s*)?>)/iy;
    let start = 0;
    while (declaration.test(text)) start = declaration.lastIndex;
    if (/^\s*<svg(?=[\s/>])/i.test(text.slice(start)))
      return { extensions: ['svg'], type: 'svg+xml', mimeTypes: ['image/svg+xml'], preserve: true };
    throw new Error('无法识别图片格式');
  } finally {
    reader.close();
  }
}

function resolvedImageMimeType(image: InspectedImage, extension: string) {
  const byExtension = `image/${extension}`;
  return image.mimeTypes.includes(byExtension) ? byExtension : `image/${image.type}`;
}

function inspectAllowedImage(file: File, asset: UploadImageAsset, rules: ImageRules) {
  if (!file.exists || file.size <= 0) throw new Error('图片文件为空或无法读取');
  const extension = topicAttachmentExtension(asset.name);
  if (!rules.allowedExtensions.includes(extension)) throw new Error('linux.do 当前不允许此图片格式');
  const image = inspectImage(file);
  if (!image.extensions.includes(extension)) throw new Error('图片格式与文件名不一致');
  return { file, image, extension };
}

export function validateUploadArtifact(asset: UploadImageAsset, limit: number, imageRules?: ImageRules) {
  const file = new File(asset.uri);
  if (imageRules) {
    const { image } = inspectAllowedImage(file, asset, imageRules);
    const declaredMimeType = (asset.mimeType || '').trim().toLowerCase();
    if (!image.mimeTypes.includes(declaredMimeType)) throw new Error('图片类型与文件内容不一致');
  }
  if (!file.exists || file.size <= 0) throw new Error('文件为空或无法读取');
  if (file.size > limit) throw new Error(`文件不能超过 ${(limit / 1024 / 1024).toFixed(1)} MiB`);
  return file.size;
}

function dispose(resource?: File | { release(): void }) {
  try {
    if (resource instanceof File) {
      if (resource.exists) resource.delete();
    } else resource?.release();
  } catch {
    // Cache and native cleanup must not replace a cancellation or a confirmed result.
  }
}

export async function prepareBoundedUploadImage(
  asset: UploadImageAsset,
  rules: ImageRules,
  maxInputBytes: number,
  signal?: AbortSignal
) {
  const checkCanceled = () => {
    if (signal?.aborted) throw new RequestCanceledError();
  };
  checkCanceled();
  const { file, image, extension: sourceExtension } = inspectAllowedImage(new File(asset.uri), asset, rules);
  const original = { ...asset, mimeType: resolvedImageMimeType(image, sourceExtension), size: file.size };
  const kept = { file: original, cleanup: () => undefined };
  const overLimit = file.size > rules.maxImageBytes;
  if (file.size > maxInputBytes) throw new Error('图片超出本机选取上限');
  if (!overLimit && file.size <= 512 * 1024) return kept;
  if (image.preserve || (image.type === 'png' && hasPngAnimation(file))) {
    if (overLimit) throw new Error('图片超出 linux.do 当前上传上限');
    return kept;
  }

  const extension = ['webp', 'jpg', 'jpeg', 'png'].find((item) => rules.allowedExtensions.includes(item));
  if (!extension) {
    if (!overLimit) return kept;
    throw new Error('linux.do 当前无可用的图片压缩格式');
  }
  const { Image } = await import('react-native');
  const size = await Image.getSize(asset.uri).catch(() => undefined);
  checkCanceled();
  if (!overLimit && shouldKeepOriginalWithinLimit(size)) return kept;
  const { ImageManipulator, SaveFormat } = await import('expo-image-manipulator');
  const format = extension === 'webp' ? SaveFormat.WEBP : extension === 'png' ? SaveFormat.PNG : SaveFormat.JPEG;
  let maxEdge = computeInitialMaxEdge(size);
  for (const compress of [0.85, 0.72, 0.65, 0.58, 0.55]) {
    checkCanceled();
    const context = ImageManipulator.manipulate(asset.uri, { maxWidth: maxEdge, maxHeight: maxEdge });
    let output: File | undefined;
    try {
      let rendered;
      try {
        rendered = await context.renderAsync();
      } catch (cause) {
        checkCanceled();
        if (image.type !== 'heic' && image.type !== 'heif') throw cause;
        if (!overLimit) return kept;
        throw Object.assign(
          new Error(
            '这张 HEIC/HEIF 图片超过 linux.do 单张上传上限，当前设备无法解码压缩。请转换格式或选择较小的图片。',
            { cause }
          ),
          { reason: 'image_conversion_failed' }
        );
      }
      try {
        checkCanceled();
        output = new File((await rendered.saveAsync({ format, compress })).uri);
        checkCanceled();
        if (output.exists && output.size > rules.maxImageBytes) {
          const renderedEdge = Math.max(rendered.width, rendered.height);
          const currentEdge =
            Number.isFinite(renderedEdge) && renderedEdge > 0 ? Math.min(maxEdge, renderedEdge) : maxEdge;
          const scale = CONVERGENCE_SAFETY_FACTOR * Math.sqrt(rules.maxImageBytes / output.size);
          maxEdge = Math.max(1, Math.min(currentEdge - 1, Math.floor(currentEdge * scale)));
        }
      } finally {
        dispose(rendered);
      }
      checkCanceled();
      if (output.exists && output.size > 0 && output.size <= rules.maxImageBytes && output.size < file.size) {
        const generated = output;
        output = undefined;
        return {
          file: {
            uri: generated.uri,
            name: `${asset.name.replace(/\.[^.]+$/, '')}.${extension}`,
            mimeType: `image/${format === SaveFormat.JPEG ? 'jpeg' : extension}`,
            size: generated.size
          },
          cleanup: () => dispose(generated)
        };
      }
    } finally {
      dispose(context);
      dispose(output);
    }
    if (!overLimit) return kept;
  }
  throw new Error('压缩后的图片仍超出 linux.do 当前上传上限');
}
