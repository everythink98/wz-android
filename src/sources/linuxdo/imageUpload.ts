import { prepareBoundedUploadImage } from '@/platform/media/boundedUploadImage';
import { MAX_REPLY_IMAGE_UPLOAD_BYTES, normalizeReplyImageAsset } from '@/sources/imageUpload';
import type { QueryClient } from '@tanstack/react-query';
import { forumQueryKeys } from '@/platform/query/serverState';
import { RequestCanceledError } from '@/platform/network/request';
import { linuxDoUploadByteLimit, linuxDoUploadExtensions, loadLinuxDoComposerRules } from './pollCapabilities';

export async function loadLinuxDoUploadRules(
  options: Parameters<typeof loadLinuxDoComposerRules>[0] & {
    queryClient: QueryClient;
    expectedIdentityKey: string;
    sessionEpoch: number;
    assertCurrent?: () => void;
  }
) {
  function assertCurrent() {
    if (options.signal?.aborted) throw new RequestCanceledError();
    options.assertCurrent?.();
  }
  assertCurrent();
  const key = forumQueryKeys.linuxDoUploadRules(options.expectedIdentityKey, options.sessionEpoch);
  const cached = options.queryClient.getQueryState<{ allowedExtensions: string[]; maxImageBytes: number }>(key);
  if (cached?.data && Date.now() - cached.dataUpdatedAt < 5 * 60_000) return cached.data;
  const { settings } = await loadLinuxDoComposerRules(options, true);
  assertCurrent();
  const allowedExtensions = linuxDoUploadExtensions(settings.authorized_extensions);
  const maxImageBytes = linuxDoUploadByteLimit(settings.max_image_size_kb);
  if (!allowedExtensions.length || !maxImageBytes) throw new Error('linux.do 未返回完整的图片上传规则');
  const rules = { allowedExtensions, maxImageBytes };
  options.queryClient.setQueryData(key, rules);
  return rules;
}

export async function prepareLinuxDoUploadImage(
  asset: Parameters<typeof normalizeReplyImageAsset>[0],
  rules: Parameters<typeof prepareBoundedUploadImage>[1],
  signal?: AbortSignal
) {
  const maxInputBytes = Math.max(MAX_REPLY_IMAGE_UPLOAD_BYTES, rules.maxImageBytes);
  return prepareBoundedUploadImage(normalizeReplyImageAsset(asset, maxInputBytes), rules, maxInputBytes, signal);
}
