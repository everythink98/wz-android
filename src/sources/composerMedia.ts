import { validateUploadArtifact } from '@/platform/media/boundedUploadImage';
import type { Fetcher, UploadProgressEvent } from '@/platform/network/request';
import {
  buildDiscourseActionRequest,
  discourseImageUrlFromUploadResponse,
  type DiscourseAction
} from '@/sources/discourse/actionRequest';
import type { NormalizedReplyImageAsset } from './imageUpload';
import { runLinuxDoAction } from '@/sources/linuxdo/actionClient';
import { loadLinuxDoUploadRules, prepareLinuxDoUploadImage } from '@/sources/linuxdo/imageUpload';
import { LINUXDO_BASE_URL } from '@/sources/linuxdo/protocol';
import { readLinuxDoReplyTarget } from '@/sources/linuxdo/reader';
import { uploadNodeSeekReplyImage } from '@/sources/nodeimage/upload';
import { uploadYaohuoReplyImage, uploadYaohuoVideo, type YaohuoImageBed } from '@/sources/yaohuo/imageUpload';

type MediaTransport = {
  fetcher: Fetcher;
  signal?: AbortSignal;
  onProgress?: (event: UploadProgressEvent) => void;
  timeoutMs?: number;
};

type HostedMediaTarget =
  { source: 'nodeseek'; apiKey: string } | { source: 'yaohuo'; kind: 'image' | 'video'; bed?: YaohuoImageBed };

export function uploadHostedForumMedia(
  file: NormalizedReplyImageAsset,
  target: HostedMediaTarget,
  transport: MediaTransport
) {
  if (target.source === 'nodeseek') return uploadNodeSeekReplyImage({ ...transport, file, apiKey: target.apiKey });
  if (target.kind === 'video') return uploadYaohuoVideo({ ...transport, file });
  return uploadYaohuoReplyImage({ ...transport, file, bed: target.bed });
}

type UploadAction = Extract<DiscourseAction, { type: 'upload' }>;
type LinuxDoTransport = MediaTransport & { userAgent?: string };

function sendLinuxDoUpload(action: UploadAction, transport: LinuxDoTransport) {
  return runLinuxDoAction({
    fetcher: transport.fetcher,
    signal: transport.signal,
    timeoutMs: transport.timeoutMs,
    userAgent: transport.userAgent,
    onUploadProgress: transport.onProgress,
    request: buildDiscourseActionRequest(action)
  });
}

export async function uploadLinuxDoDraftAttachment(file: NormalizedReplyImageAsset, transport: LinuxDoTransport) {
  const data = await sendLinuxDoUpload({ type: 'upload', file }, transport);
  return discourseImageUrlFromUploadResponse(data, LINUXDO_BASE_URL, 'linux.do');
}

type ReplyImageTarget =
  | { kind: 'private-conversation'; conversationId: string }
  | { kind: 'topic'; privateMessage?: boolean; runAction: (action: UploadAction) => Promise<unknown> };

export async function uploadLinuxDoReplyImage(
  file: NormalizedReplyImageAsset,
  access: LinuxDoTransport & { expectedIdentityKey: string; sessionEpoch: number; assertCurrent?: () => void },
  target: ReplyImageTarget
) {
  access.onProgress?.({ phase: 'preparing', indeterminate: true });
  const rules = await loadLinuxDoUploadRules(access);
  access.assertCurrent?.();
  const prepared = await prepareLinuxDoUploadImage(file, rules, access.signal);
  try {
    if (target.kind === 'private-conversation') {
      await readLinuxDoReplyTarget(target.conversationId, {
        fetcher: access.fetcher,
        signal: access.signal,
        timeoutMs: access.timeoutMs,
        linuxDoAccess: { authenticated: true, identityKey: access.expectedIdentityKey, userAgent: access.userAgent },
        expectPrivateMessage: true
      });
    }
    validateUploadArtifact(prepared.file, rules.maxImageBytes, rules);
    const data =
      target.kind === 'topic'
        ? await target.runAction({ type: 'upload', file: prepared.file, privateMessage: target.privateMessage })
        : await sendLinuxDoUpload({ type: 'upload', file: prepared.file, privateMessage: true }, access);
    return discourseImageUrlFromUploadResponse(data, LINUXDO_BASE_URL, 'linux.do');
  } finally {
    prepared.cleanup();
  }
}
