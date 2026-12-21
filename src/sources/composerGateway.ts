import type { WritableSessionTicket } from '@/domain/session/writableSessionGate';
import { RequestCanceledError, withFetchGuard, type Fetcher } from '@/platform/network/request';
import { fetchLinuxDoPollCapabilities } from '@/sources/linuxdo/pollCapabilities';

export async function loadLinuxDoEditorPollRules({
  ticket,
  isCurrent,
  fetcher,
  signal,
  userAgent
}: {
  ticket: WritableSessionTicket;
  isCurrent: (ticket: WritableSessionTicket) => boolean;
  fetcher: Fetcher;
  signal: AbortSignal;
  userAgent: string;
}) {
  const assertSession = () => {
    if (ticket.source !== 'linuxdo' || signal.aborted || !isCurrent(ticket)) throw new RequestCanceledError();
  };
  assertSession();
  const rules = await fetchLinuxDoPollCapabilities({
    fetcher: withFetchGuard(fetcher, assertSession),
    userAgent,
    signal,
    expectedIdentityKey: ticket.identityKey
  });
  assertSession();
  return rules;
}

export { prepareLinuxDoUploadImage } from '@/sources/linuxdo/imageUpload';
export { loadYaohuoEmoji } from '@/sources/yaohuo/emojiCatalog';
export { loadYaohuoMentions } from '@/sources/yaohuo/mentions';
export {
  MAX_YAOHUO_VIDEO_UPLOAD_BYTES,
  normalizeYaohuoVideoAsset,
  type YaohuoImageBed
} from '@/sources/yaohuo/imageUpload';
export { YAOHUO_REPLY_FILE_LIMIT, validateYaohuoReplyFile, type YaohuoReplyFile } from '@/sources/yaohuo/replyFiles';

export { fetchLinuxDoTemplates, recordLinuxDoTemplateUse } from '@/sources/linuxdo/templates';
export { resolveLinuxDoUpload } from '@/sources/linuxdo/uploadUrls';
