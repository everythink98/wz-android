import {
  fetchWithTimeout,
  readTextResponse,
  prepareRequestToSend,
  RequestTimeoutError,
  withRequestBeforeSend,
  withUploadTransport,
  type Fetcher,
  type RequestOptions,
  type UploadProgressEvent
} from '@/platform/network/request';
import {
  appendFileToFormData,
  MAX_REPLY_IMAGE_UPLOAD_BYTES,
  type NormalizedReplyImageAsset
} from '@/sources/imageUpload';
import { YAOHUO_BASE_URL } from './protocol';
import { topicAttachmentExtension } from '@/domain/forum/topicComposer';
import { isRecord } from '@/domain/shared/record';
import { yaohuoMediaUrl } from '@/domain/forum/yaohuoUbbDocument';
import { assertUploadResponseOrigin } from '@/platform/network/uploadOutcome';
import {
  canContainCloudflareChallengePage,
  isCloudflareChallengeResponse
} from '@/platform/network/cloudflareChallenge';

const YAOHUO_IMAGE_BED_UPLOAD_URL = 'https://aapi.helioho.st/upload.php';
const YAOHUO_MEDIA_BED_UPLOAD_URL = 'https://tc.qdqqd.com/uploadmt';
export const MAX_YAOHUO_VIDEO_UPLOAD_BYTES = 50 * 1024 * 1024;
export type YaohuoImageBed = 'auto' | 'primary' | 'backup';

const videoTypes: Record<string, string> = {
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  m4v: 'video/mp4',
  webm: 'video/webm',
  '3gp': 'video/3gpp',
  mkv: 'video/x-matroska',
  avi: 'video/x-msvideo'
};

export function normalizeYaohuoVideoAsset(asset: {
  uri: string;
  name: string;
  mimeType?: string | null;
  size?: number;
}) {
  const extension = topicAttachmentExtension(asset.name);
  const mimeType = videoTypes[extension];
  if (
    !mimeType ||
    (asset.mimeType && !/^video\//i.test(asset.mimeType) && asset.mimeType !== 'application/octet-stream')
  )
    throw new Error('请选择受支持的视频文件');
  if (!asset.uri.trim() || (asset.size !== undefined && (!Number.isSafeInteger(asset.size) || asset.size <= 0)))
    throw new Error('视频文件为空或无法读取');
  if (asset.size && asset.size > MAX_YAOHUO_VIDEO_UPLOAD_BYTES) throw new Error('视频不能超过 50 MiB');
  return { ...asset, mimeType };
}

function uploadMessage(data: unknown) {
  const message = isRecord(data) ? data.msg : undefined;
  return typeof message === 'string' ? message.trim() : '';
}

export function yaohuoImageUrlFromUploadResponse(data: unknown) {
  const record = isRecord(data) ? data : {};
  if (record.code !== 200) {
    throw new Error(`图床上传失败：${uploadMessage(data) || '未返回成功状态'}`);
  }
  const image = isRecord(record.data) ? record.data : {};
  const url = typeof image.url === 'string' && yaohuoMediaUrl(image.url.trim());
  if (!url) throw new Error('图床返回的图片地址无效');
  return url;
}

type UploadOptions = RequestOptions & {
  file: NormalizedReplyImageAsset;
  onProgress?: (event: UploadProgressEvent) => void;
};

function checkUploadCapability(endpoint: string, fetcher: Fetcher, signal?: AbortSignal) {
  const probeDispatch = { mayHaveSent: false };
  return fetchWithTimeout(
    endpoint,
    {
      method: 'OPTIONS',
      credentials: 'omit',
      headers: { Origin: YAOHUO_BASE_URL, 'Access-Control-Request-Method': 'POST' }
    },
    {
      fetcher: withRequestBeforeSend(
        fetcher === fetch ? (url, init) => fetch(url, prepareRequestToSend(init)) : fetcher,
        () => undefined,
        probeDispatch
      ),
      signal,
      timeoutMs: 5_000
    },
    async (response) => {
      assertUploadResponseOrigin(response, endpoint);
      if ([401, 403, 407, 429].includes(response.status) || isCloudflareChallengeResponse(response)) {
        throw new Error('图床访问受限，请核对后重试');
      }
      if (response.status !== 204 && canContainCloudflareChallengePage(response.headers)) {
        const bodyText = await response.text();
        if (isCloudflareChallengeResponse({ status: response.status, headers: response.headers, bodyText })) {
          throw new Error('图床需要完成验证');
        }
      }
      const allowedOrigin = response.headers.get('access-control-allow-origin');
      const allowedMethods = response.headers.get('access-control-allow-methods');
      return (
        response.ok &&
        (allowedOrigin === '*' || allowedOrigin === YAOHUO_BASE_URL) &&
        Boolean(allowedMethods?.split(',').some((method) => ['POST', '*'].includes(method.trim())))
      );
    }
  ).catch((error: unknown) => {
    if (
      probeDispatch.mayHaveSent &&
      !signal?.aborted &&
      (error instanceof RequestTimeoutError || error instanceof TypeError)
    ) {
      return false;
    }
    throw error;
  });
}

async function uploadYaohuoMedia({
  file,
  fetcher = fetch,
  signal,
  onProgress,
  timeoutMs = 30_000,
  kind,
  bed
}: UploadOptions & { kind: 'image' | 'video'; bed: YaohuoImageBed }) {
  onProgress?.({ phase: 'preparing', indeterminate: true });
  const size = file.size ?? new (await import('expo-file-system')).File(file.uri).size;
  if (!Number.isSafeInteger(size) || size <= 0) throw new Error('媒体文件为空或无法读取');
  if (size > (kind === 'video' ? MAX_YAOHUO_VIDEO_UPLOAD_BYTES : MAX_REPLY_IMAGE_UPLOAD_BYTES))
    throw new Error(kind === 'video' ? '视频不能超过 50 MiB' : '图片不能超过 20 MiB');
  if (bed === 'auto') {
    if (await checkUploadCapability(YAOHUO_IMAGE_BED_UPLOAD_URL, fetcher, signal)) {
      bed = 'primary';
    } else if (await checkUploadCapability(YAOHUO_MEDIA_BED_UPLOAD_URL, fetcher, signal)) {
      bed = 'backup';
    } else {
      throw new Error('妖火图床暂时不可用，请稍后重试');
    }
  }
  const onMediaBed = bed === 'backup';
  const endpoint = onMediaBed ? YAOHUO_MEDIA_BED_UPLOAD_URL : YAOHUO_IMAGE_BED_UPLOAD_URL;
  const body = new FormData();
  appendFileToFormData(body, onMediaBed ? 'file' : 'image', file);
  const { response, text } = await fetchWithTimeout(
    endpoint,
    withUploadTransport(
      { method: 'POST', credentials: 'omit', headers: { Origin: YAOHUO_BASE_URL }, body },
      { onProgress }
    ),
    {
      fetcher,
      signal,
      timeoutMs
    },
    (response) => {
      assertUploadResponseOrigin(response, endpoint);
      return readTextResponse(response);
    }
  );
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  if (response.status !== 200) {
    throw new Error(`图床上传失败：${uploadMessage(data) || `HTTP ${response.status}`}`);
  }
  if (!onMediaBed) return yaohuoImageUrlFromUploadResponse(data);
  const record = isRecord(data) ? data : {};
  const rejected = record.success === false || record.ok === false;
  if (rejected || (typeof record.code === 'number' && record.code >= 400 && record.code < 600)) {
    const error = new Error(`图床上传失败：${uploadMessage(data) || '服务端返回失败状态'}`);
    if (rejected && record.success !== true && record.ok !== true) Object.assign(error, { uploadOutcome: 'rejected' });
    throw error;
  }
  for (const value of [
    data,
    record.code === 200 && isRecord(record.data) ? record.data.url : undefined,
    Array.isArray(record.data) ? record.data[0] : record.data,
    record.url
  ]) {
    const url = typeof value === 'string' && yaohuoMediaUrl(value.trim());
    if (url) return url;
  }
  throw new Error(uploadMessage(data) || '图床上传回执缺少媒体地址');
}

export function uploadYaohuoReplyImage({ bed = 'auto', ...options }: UploadOptions & { bed?: YaohuoImageBed }) {
  return uploadYaohuoMedia({ ...options, kind: 'image', bed });
}

export async function uploadYaohuoVideo(options: UploadOptions) {
  return uploadYaohuoMedia({
    ...options,
    file: normalizeYaohuoVideoAsset(options.file),
    kind: 'video',
    bed: 'backup'
  });
}
