import { createContext, useContext, useMemo, type ReactNode } from 'react';
import type { Source } from '@/domain/forum/models';
import { initialForumSessionEpochs, type ForumSessionEpochs } from '@/platform/query/sessionEpochs';
import type { MediaReadLane } from './mediaRequestContext';

type ForumMediaEpochContext = {
  sessionEpochs: ForumSessionEpochs;
  transportIdentity: string;
  readLanes: Readonly<Record<keyof ForumSessionEpochs, MediaReadLane>>;
};

const ForumSessionEpochContext = createContext<ForumMediaEpochContext>({
  sessionEpochs: initialForumSessionEpochs,
  readLanes: { nodeseek: 'public', linuxdo: 'public', yaohuo: 'public' },
  transportIdentity: 'ready'
});
const mediaProcessIdentity = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

export function mediaSessionIdentityForSource(
  source: Source | null | undefined,
  sessionEpochs: ForumSessionEpochs,
  transportIdentity = 'ready',
  readLane: MediaReadLane = 'public'
) {
  return source && source !== 'v2ex'
    ? `${source}:${mediaProcessIdentity}:${sessionEpochs[source]}:${transportIdentity}:${readLane}`
    : `public:0:${transportIdentity}`;
}

export function ForumSessionEpochProvider({
  children,
  sessionEpochs,
  readLanes,
  transportIdentity = 'ready'
}: {
  children: ReactNode;
  sessionEpochs: ForumSessionEpochs;
  readLanes: ForumMediaEpochContext['readLanes'];
  transportIdentity?: string;
}) {
  const value = useMemo(
    () => ({ sessionEpochs, transportIdentity, readLanes }),
    [sessionEpochs, transportIdentity, readLanes]
  );
  return <ForumSessionEpochContext.Provider value={value}>{children}</ForumSessionEpochContext.Provider>;
}

export function useForumMediaSessionIdentity(source?: Source | null) {
  return useForumMediaRequestContext(source).sessionIdentity;
}

export function useForumMediaRequestContext(source?: Source | null) {
  const { sessionEpochs, transportIdentity, readLanes } = useContext(ForumSessionEpochContext);
  const readLane = source && source !== 'v2ex' ? readLanes[source] : 'public';
  const sessionIdentity = mediaSessionIdentityForSource(source, sessionEpochs, transportIdentity, readLane);
  return useMemo(
    () => ({
      contentSource: source || null,
      readLane,
      sessionIdentity
    }),
    [readLane, sessionIdentity, source]
  );
}
