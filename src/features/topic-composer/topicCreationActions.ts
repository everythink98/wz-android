import {
  type TopicDraftAttachment,
  type TopicCreationContext,
  topicAttachmentExtension,
  yaohuoFileSizeLimit
} from '@/domain/forum/topicComposer';
import type { Fetcher, UploadProgressEvent } from '@/platform/network/request';
import { validateUploadArtifact } from '@/platform/media/boundedUploadImage';
import { normalizeReplyImageAsset, replyImageMarkupForSource } from '@/sources/imageUpload';
import { normalizeYaohuoVideoAsset, type YaohuoImageBed } from '@/sources/composerGateway';
import { uploadHostedForumMedia, uploadLinuxDoDraftAttachment } from '@/sources/composerMedia';

type FileInfo = Pick<TopicDraftAttachment, 'kind' | 'uri' | 'name' | 'mimeType' | 'size'>;
function checkedFile(file: FileInfo, context: TopicCreationContext) {
  const { kind, size, name } = file;
  if (kind === 'video' && context.source === 'yaohuo') return normalizeYaohuoVideoAsset(file);
  if (context.source !== 'linuxdo' && kind === 'image') return normalizeReplyImageAsset(file);
  const linux = context.source === 'linuxdo';
  const files = context.source === 'yaohuo' && kind === 'yaohuo-file';
  if (!files && (!linux || (kind !== 'image' && kind !== 'attachment'))) throw new Error('当前版块不支持此文件类型');
  if (linux && kind === 'attachment' && !context.canUploadAttachments) throw new Error('当前账号不能上传附件');
  const extensions = linux ? context.allowedExtensions : context.allowedFileExtensions;
  const ext = topicAttachmentExtension(name);
  if (!ext || (!extensions.includes('*') && !extensions.includes(ext))) throw new Error('原站不支持此文件类型');
  const limit = linux
    ? kind === 'image'
      ? context.maxImageBytes
      : context.maxAttachmentBytes
    : yaohuoFileSizeLimit(file);
  if (size > limit) throw new Error('文件大小不能超过 ' + (limit / 1048576).toFixed(linux ? 1 : 0) + ' MiB');
  return file;
}

export function validateTopicAttachment(file: FileInfo, context: TopicCreationContext) {
  checkedFile(file, context);
}

type UploadInput = {
  file: TopicDraftAttachment;
  context: TopicCreationContext;
  fetcher: Fetcher;
  userAgent: string;
  nodeImageApiKey?: string | null;
  onProgress?: (event: UploadProgressEvent) => void;
  yaohuoBed?: YaohuoImageBed;
  signal: AbortSignal;
};
export async function uploadTopicAttachment({ file, context, nodeImageApiKey, yaohuoBed, ...transport }: UploadInput) {
  if (file.kind === 'yaohuo-file') throw new Error('文件帖附件仅在最终发布时上传');
  const asset = checkedFile(file, context);
  let url: string;
  if (context.source === 'linuxdo') {
    const image = file.kind === 'image';
    validateUploadArtifact(
      asset,
      image ? context.maxImageBytes : context.maxAttachmentBytes,
      image ? context : undefined
    );
    url = await uploadLinuxDoDraftAttachment(asset, transport);
    if (!image) return '[' + asset.name.replace(/[\[\]|\r\n]/g, '_') + '|attachment](' + url + ')';
  } else if (context.source === 'nodeseek') {
    if (!nodeImageApiKey) throw new Error('请先授权 NodeImage');
    url = await uploadHostedForumMedia(asset, { source: 'nodeseek', apiKey: nodeImageApiKey }, transport);
  } else {
    const video = file.kind === 'video';
    url = await uploadHostedForumMedia(
      asset,
      { source: 'yaohuo', kind: video ? 'video' : 'image', bed: yaohuoBed },
      transport
    );
    if (video) return '[movie]' + url + '[/movie]';
  }
  return replyImageMarkupForSource(context.source, url, asset.name);
}
