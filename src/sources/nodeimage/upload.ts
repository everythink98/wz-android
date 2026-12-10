import {
  fetchWithTimeout,
  isDefinitiveHttpRejection,
  withUploadTransport,
  type Fetcher,
  type UploadProgressEvent
} from '@/platform/network/request';
import {
  appendFileToFormData,
  MAX_REPLY_IMAGE_UPLOAD_BYTES,
  type NormalizedReplyImageAsset
} from '@/sources/imageUpload';
import { prepareUploadImage } from '@/platform/media/prepareUploadImage';
import { isHttpOrHttpsUrl } from '@/platform/media/imageRequestSource';
import { assertUploadResponseOrigin } from '@/platform/network/uploadOutcome';
import { isCloudflareChallengeResponse } from '@/platform/network/cloudflareChallenge';

const NODEIMAGE_UPLOAD_URL = 'https://api.nodeimage.com/api/upload';
export const NODEIMAGE_API_KEY_UNAVAILABLE_MESSAGE = 'NodeImage API Key 不可用，请到账号中心重新获取授权或手动粘贴';
type NodeImageUploadError = Error & { nodeImageApiKeyExpired?: boolean };
type NodeImageApiKeyProvider = () => Promise<string | null | undefined>;

export function nodeImageUrlFromUploadResponse(data: unknown) {
  const record = data && typeof data === 'object' ? (data as Record<string, unknown>) : {};
  const links = record.links && typeof record.links === 'object' ? (record.links as Record<string, unknown>) : {};
  const dataRecord = record.data && typeof record.data === 'object' ? (record.data as Record<string, unknown>) : {};
  const image = record.image && typeof record.image === 'object' ? (record.image as Record<string, unknown>) : {};
  const url = String(links.direct || dataRecord.url || image.url || record.url || '').trim();
  if (!url) {
    throw new Error('NodeImage 返回缺少图片地址');
  }
  if (!isHttpOrHttpsUrl(url)) throw new Error('NodeImage 返回的图片地址无效');
  return url;
}

function nodeImageSiteError(data: unknown) {
  return data && typeof data === 'object' && 'error' in data && typeof data.error === 'string' ? data.error.trim() : '';
}

export function nodeImageUploadErrorMessage(data: unknown, status: number) {
  const siteError = nodeImageSiteError(data);
  if (siteError) return siteError;
  if (data && typeof data === 'object' && 'message' in data && typeof data.message === 'string' && data.message.trim())
    return data.message.trim();
  if (status === 401 || status === 403) return NODEIMAGE_API_KEY_UNAVAILABLE_MESSAGE;
  return `NodeImage 上传失败：HTTP ${status}`;
}

export function nodeImageApiKeyFromResponse(data: unknown) {
  const record = data && typeof data === 'object' ? (data as Record<string, unknown>) : {};
  const dataRecord = record.data && typeof record.data === 'object' ? (record.data as Record<string, unknown>) : {};
  return String(record.api_key || record.apiKey || dataRecord.api_key || dataRecord.apiKey || '').trim();
}

export function isNodeImageApiKeyExpiredError(error: unknown) {
  return Boolean(error && typeof error === 'object' && (error as NodeImageUploadError).nodeImageApiKeyExpired);
}

export async function uploadNodeSeekReplyImage({
  apiKey,
  file,
  fetcher = fetch,
  signal,
  onProgress,
  timeoutMs = 30_000
}: {
  apiKey: string;
  file: NormalizedReplyImageAsset;
  fetcher?: Fetcher;
  signal?: AbortSignal;
  onProgress?: (event: UploadProgressEvent) => void;
  timeoutMs?: number;
}) {
  const cleanApiKey = apiKey.trim();
  if (!cleanApiKey) {
    throw new Error('请先保存 NodeImage API Key');
  }
  onProgress?.({ phase: 'preparing', indeterminate: true });
  const prepared = await prepareUploadImage(file, MAX_REPLY_IMAGE_UPLOAD_BYTES, signal);
  try {
    const body = new FormData();
    appendFileToFormData(body, 'image', prepared.file);
    const response = await fetchWithTimeout(
      NODEIMAGE_UPLOAD_URL,
      withUploadTransport(
        {
          method: 'POST',
          credentials: 'omit',
          headers: { Accept: 'application/json', 'X-API-Key': cleanApiKey },
          body
        },
        { onProgress }
      ),
      {
        fetcher,
        signal,
        timeoutMs
      }
    );
    assertUploadResponseOrigin(response, NODEIMAGE_UPLOAD_URL);
    const bodyText = await response.text();
    if (isCloudflareChallengeResponse({ status: response.status, headers: response.headers, bodyText }))
      throw Object.assign(new Error('NodeImage 需要完成 Cloudflare 验证'), { reason: 'verification_required' });
    let data: unknown;
    try {
      data = JSON.parse(bodyText);
    } catch {
      data = null;
    }
    const rejected = data !== null && typeof data === 'object' && 'success' in data && data.success === false;
    if (!response.ok || rejected) {
      const confirmed =
        (response.ok || isDefinitiveHttpRejection(response.status)) && (rejected || nodeImageSiteError(data));
      const error = new Error(nodeImageUploadErrorMessage(data, response.status)) as NodeImageUploadError;
      error.nodeImageApiKeyExpired = response.status === 401 || response.status === 403;
      Object.assign(error, {
        ...(confirmed && { uploadOutcome: 'rejected' }),
        reason: error.nodeImageApiKeyExpired
          ? 'missing_credential'
          : confirmed || (response.status >= 400 && response.status < 500)
            ? 'upload_rejected'
            : 'http_error'
      });
      throw error;
    }
    return nodeImageUrlFromUploadResponse(data);
  } finally {
    prepared.cleanup();
  }
}

export async function uploadNodeSeekReplyImageWithApiKey({
  ensureApiKey,
  file,
  fetcher = fetch,
  signal,
  onProgress,
  timeoutMs = 30_000
}: {
  ensureApiKey: NodeImageApiKeyProvider;
  file: NormalizedReplyImageAsset;
  fetcher?: Fetcher;
  signal?: AbortSignal;
  onProgress?: (event: UploadProgressEvent) => void;
  timeoutMs?: number;
}) {
  const apiKey = await ensureApiKey();
  if (!apiKey) {
    return '';
  }
  return uploadNodeSeekReplyImage({ apiKey, file, fetcher, signal, onProgress, timeoutMs });
}
