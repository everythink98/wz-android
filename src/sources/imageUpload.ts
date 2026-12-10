import type { Source } from '@/domain/forum/models';
import { topicAttachmentExtension } from '@/domain/forum/topicComposer';
import type { UploadImageAsset } from '@/platform/media/prepareUploadImage';

type ReplyImageAsset = {
  uri: string;
  name?: string | null;
  mimeType?: string | null;
  size?: number;
};

export type NormalizedReplyImageAsset = UploadImageAsset;

export const MAX_REPLY_IMAGE_UPLOAD_BYTES = 20 * 1024 * 1024;

export function normalizeReplyImageAsset(
  asset: ReplyImageAsset,
  maxBytes = MAX_REPLY_IMAGE_UPLOAD_BYTES
): NormalizedReplyImageAsset {
  const uri = String(asset.uri || '').trim();
  if (!uri) {
    throw new Error('请选择图片文件');
  }
  const name = asset.name?.trim() || fileNameFromUri(uri);
  const mimeType = asset.mimeType?.trim() || imageMimeTypeFromName(name);
  if (!/^image\//i.test(mimeType)) {
    throw new Error('请选择图片文件');
  }
  if (asset.size !== undefined && (!Number.isSafeInteger(asset.size) || asset.size <= 0))
    throw new Error('图片文件为空或无法读取');
  if (asset.size !== undefined && asset.size > maxBytes) {
    throw new Error(`图片不能超过 ${Number((maxBytes / 1024 / 1024).toFixed(2))}MB`);
  }
  return {
    uri,
    name: name || 'image.jpg',
    mimeType,
    ...(asset.size ? { size: asset.size } : {})
  };
}

export function replyImageMarkupForSource(source: Source, url: string, name: string) {
  const cleanUrl = String(url || '').trim();
  if (!cleanUrl) {
    throw new Error('图片上传返回缺少地址');
  }
  if (source === 'yaohuo') return `[img]${cleanUrl}[/img]`;
  const destination = cleanUrl.replace(/\s/g, encodeURIComponent).replace(/\(/g, '%28').replace(/\)/g, '%29');
  return `![${safeImageAlt(name)}](${destination})`;
}

export function appendReplyImageMarkup(content: string, markup: string) {
  const cleanMarkup = markup.trim();
  if (!cleanMarkup) {
    return content;
  }
  return `${content}${content && !content.endsWith('\n') ? '\n' : ''}${cleanMarkup}`;
}

export function appendFileToFormData(body: FormData, fieldName: string, file: NormalizedReplyImageAsset) {
  const uploadFile = {
    uri: file.uri,
    name: file.name,
    type: file.mimeType
  };
  body.append(fieldName, uploadFile as unknown as Blob);
}

function fileNameFromUri(uri: string) {
  const clean = uri.split(/[?#]/)[0] || '';
  const name = clean.slice(clean.lastIndexOf('/') + 1);
  try {
    return decodeURIComponent(name || '').trim();
  } catch {
    return name.trim();
  }
}

function imageMimeTypeFromName(name: string) {
  const extension = topicAttachmentExtension(name);
  if (extension === 'jpg' || extension === 'jpeg') return 'image/jpeg';
  if (extension === 'svg') return 'image/svg+xml';
  if (extension === 'tif') return 'image/tiff';
  return /^(?:png|apng|webp|gif|avif|heic|heif|bmp|tiff|jxl)$/.test(extension) ? `image/${extension}` : '';
}

function safeImageAlt(name: string) {
  return (
    String(name || 'image')
      .replace(/[\r\n[\]<>]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim() || 'image'
  );
}
