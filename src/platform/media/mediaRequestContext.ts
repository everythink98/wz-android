import { sourceCatalog, sourceValues, type Source } from '@/domain/forum/sourceCatalog';
import type { MediaReferrerContext } from '@/domain/forum/models';

export const FORUM_MEDIA_SOURCE_HEADER = 'X-WZ-Forum-Media-Source';
export const FORUM_MEDIA_IDENTITY_HEADER = 'X-WZ-Forum-Media-Identity';

export type MediaReadLane = 'public' | 'authenticated';
export type ForumMediaRequestContext = Readonly<{
  contentSource: Source | null;
  readLane?: MediaReadLane;
  referrer?: MediaReferrerContext;
  sessionIdentity: string;
}>;

export function forumMediaSourceHeaderValue(context: ForumMediaRequestContext | null | undefined) {
  return context?.readLane === 'public' ? 'anonymous' : context?.contentSource || 'anonymous';
}

export function forumMediaIdentityHeaderValue(context: ForumMediaRequestContext | null | undefined) {
  return context?.sessionIdentity || 'public:0';
}

export function forumMediaTargetClass(
  url: string,
  contentSource: Source | null
): 'same-source' | 'cross-source' | 'unmanaged' | 'data' {
  if (/^data:/i.test(url.trim())) {
    return 'data';
  }
  try {
    const host = new URL(url).hostname.toLowerCase();
    const targetSource = sourceValues.find((source) => {
      const sourceHost = new URL(sourceCatalog[source].baseUrl).hostname.toLowerCase();
      return host === sourceHost || host.endsWith(`.${sourceHost}`);
    });
    if (!targetSource) {
      return 'unmanaged';
    }
    return targetSource === contentSource ? 'same-source' : 'cross-source';
  } catch {
    return 'unmanaged';
  }
}
