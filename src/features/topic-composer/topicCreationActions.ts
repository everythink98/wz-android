import {
  topicAttachmentExtension,
  yaohuoFileSizeLimit,
  type TopicCreationContext,
  type TopicDraftAttachment,
  type TopicCreationSource
} from '@/domain/forum/topicComposer';
import type { Fetcher, UploadProgressEvent } from '@/platform/network/request';
import { validateUploadArtifact } from '@/platform/media/boundedUploadImage';
import { uploadHostedForumMedia, uploadLinuxDoDraftAttachment } from '@/sources/composerMedia';
import {
  normalizeYaohuoVideoAsset,
  MAX_YAOHUO_VIDEO_UPLOAD_BYTES,
  type YaohuoImageBed
} from '@/sources/composerGateway';
import { normalizeReplyImageAsset, replyImageMarkupForSource } from '@/sources/imageUpload';

export function validateTopicAttachment(
  file: Pick<TopicDraftAttachment, 'kind' | 'uri' | 'name' | 'mimeType' | 'size'>,
  context: TopicCreationContext
) {
  if (!Number.isFinite(file.size) || file.size <= 0) throw new Error('文件为空或无法读取');
  if (file.kind === 'video') {
    if (context.source !== 'yaohuo') throw new Error('当前站点不支持上传视频');
    normalizeYaohuoVideoAsset(file);
    return;
  }
  const extension = topicAttachmentExtension(file.name);
  if (file.kind === 'yaohuo-file') {
    if (context.source !== 'yaohuo' || !context.allowedFileExtensions.includes(extension))
      throw new Error('原站不支持此文件类型');
    const limit = yaohuoFileSizeLimit(file);
    if (file.size > limit) throw new Error(`妖火的此类文件不能超过 ${limit / 1024 / 1024} MiB`);
    return;
  }
  if (context.source === 'linuxdo') {
    if (!context.allowedExtensions.includes(extension)) throw new Error('linux.do 当前不允许此文件类型');
    if (file.kind === 'attachment' && !context.canUploadAttachments) throw new Error('当前账号不能上传附件');
    const limit = file.kind === 'image' ? context.maxImageBytes : context.maxAttachmentBytes;
    if (file.size > limit) throw new Error(`文件不能超过 ${(limit / 1024 / 1024).toFixed(1)} MiB`);
  } else {
    if (file.kind !== 'image') throw new Error('当前站点只支持图床图片');
    normalizeReplyImageAsset(file);
  }
}

export async function uploadTopicAttachment({
  file,
  source,
  context,
  fetcher,
  userAgent,
  nodeImageApiKey,
  onProgress,
  yaohuoBed,
  signal
}: {
  file: TopicDraftAttachment;
  source: TopicCreationSource;
  context: TopicCreationContext;
  fetcher: Fetcher;
  userAgent: string;
  nodeImageApiKey?: string | null;
  onProgress?: (event: UploadProgressEvent) => void;
  yaohuoBed?: YaohuoImageBed;
  signal: AbortSignal;
}) {
  validateTopicAttachment(file, context);
  const transport = { fetcher, signal, onProgress, userAgent };
  if (file.kind === 'yaohuo-file') throw new Error('文件帖在最终发布时上传');
  if (file.kind === 'video') {
    const size = validateUploadArtifact(file, MAX_YAOHUO_VIDEO_UPLOAD_BYTES);
    const url = await uploadHostedForumMedia({ ...file, size }, { source: 'yaohuo', kind: 'video' }, transport);
    return `[movie]${url}[/movie]`;
  }
  if (source === 'linuxdo') {
    if (context.source !== 'linuxdo') throw new Error('linux.do 上传规则已失效');
    validateUploadArtifact(
      file,
      file.kind === 'image' ? context.maxImageBytes : context.maxAttachmentBytes,
      file.kind === 'image' ? context : undefined
    );
    const url = await uploadLinuxDoDraftAttachment(file, transport);
    if (file.kind === 'image') return replyImageMarkupForSource(source, url, file.name);
    const name = file.name.replace(/[\[\]<>|\r\n]/g, ' ');
    return `[${name}|attachment](${url})`;
  }
  const image = normalizeReplyImageAsset(file);
  let url: string;
  if (source === 'nodeseek') {
    if (!nodeImageApiKey) throw new Error('请到账号中心获取 NodeImage 授权');
    url = await uploadHostedForumMedia(image, { source, apiKey: nodeImageApiKey }, transport);
  } else {
    url = await uploadHostedForumMedia(image, { source, kind: 'image', bed: yaohuoBed }, transport);
  }
  return replyImageMarkupForSource(source, url, file.name);
}
