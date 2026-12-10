import { prepareBoundedUploadImage } from '@/platform/media/boundedUploadImage';
import type { UploadImageAsset } from '@/platform/media/prepareUploadImage';
import { MAX_REPLY_IMAGE_UPLOAD_BYTES } from '@/sources/imageUpload';
import { appQueryClient, forumQueryKeys } from '@/platform/query/serverState';
import { RequestCanceledError } from '@/platform/network/request';
import { linuxDoUploadByteLimit, linuxDoUploadExtensions, loadLinuxDoComposerRules } from './pollCapabilities';

export async function loadLinuxDoUploadRules(
  options: Parameters<typeof loadLinuxDoComposerRules>[0] & { expectedIdentityKey: string; sessionEpoch: number }
) {
  if (options.signal?.aborted) throw new RequestCanceledError();
  const key = forumQueryKeys.linuxDoUploadRules(options.expectedIdentityKey, options.sessionEpoch);
  const cached = appQueryClient.getQueryState<{ allowedExtensions: string[]; maxImageBytes: number }>(key);
  if (cached?.data && Date.now() - cached.dataUpdatedAt < 5 * 60_000) return cached.data;
  const { settings } = await loadLinuxDoComposerRules(options, true);
  const allowedExtensions = linuxDoUploadExtensions(settings.authorized_extensions);
  const maxImageBytes = linuxDoUploadByteLimit(settings.max_image_size_kb);
  if (!allowedExtensions.length || !maxImageBytes) throw new Error('linux.do 未返回完整的图片上传规则');
  if (options.signal?.aborted) throw new RequestCanceledError();
  const rules = { allowedExtensions, maxImageBytes };
  appQueryClient.setQueryData(key, rules);
  return rules;
}

export function prepareLinuxDoUploadImage(
  asset: UploadImageAsset,
  rules: Parameters<typeof prepareBoundedUploadImage>[1],
  signal?: AbortSignal
) {
  return prepareBoundedUploadImage(asset, rules, Math.max(MAX_REPLY_IMAGE_UPLOAD_BYTES, rules.maxImageBytes), signal);
}
