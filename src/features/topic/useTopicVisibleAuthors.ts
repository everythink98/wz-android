import { useCallback, useEffect, useRef, type RefObject } from 'react';
import type { Reply, Topic } from '@/domain/forum/models';
import {
  quotedPostReferenceKey,
  replyForQuotedPost,
  type ToggleTopicBodyQuoteOptions
} from '@/domain/forum/quotedPosts';
import { unresolvedLinuxDoAuthorReferences, type TopicListItem } from './model/topicListModel';

export type VisibleTopicRows = { topicKey: string; rows: { index?: number | null; item: TopicListItem }[] };

export function useTopicVisibleAuthors({
  enabled,
  topic,
  topicKey,
  sessionIdentity,
  viewport,
  expandedAnswer,
  repliesByFloor,
  loadedQuotedReplies,
  prefetch
}: {
  enabled: boolean;
  topic?: Topic | null;
  topicKey: string;
  sessionIdentity: string;
  viewport: RefObject<VisibleTopicRows>;
  expandedAnswer?: Reply;
  repliesByFloor: Map<number, Reply>;
  loadedQuotedReplies: Record<string, Reply>;
  prefetch: (options: ToggleTopicBodyQuoteOptions) => unknown;
}) {
  const reads = useRef<{ scope: string; seen: Set<string> }>({ scope: '', seen: new Set() });
  const scope = JSON.stringify([topicKey, sessionIdentity]);
  const read = useCallback(() => {
    if (!enabled || topic?.source !== 'linuxdo' || viewport.current.topicKey !== topicKey) return;
    if (reads.current.scope !== scope) reads.current = { scope, seen: new Set() };
    for (const { item } of viewport.current.rows) {
      for (const reference of unresolvedLinuxDoAuthorReferences(item, topic.id, expandedAnswer)) {
        const key = quotedPostReferenceKey(reference);
        if (
          reads.current.seen.has(key) ||
          replyForQuotedPost(reference, topic.source, topic.id, repliesByFloor, loadedQuotedReplies)
        )
          continue;
        reads.current.seen.add(key);
        void prefetch({ instanceKey: `author:${key}`, reference, prefetch: 'author' });
      }
    }
  }, [enabled, expandedAnswer, loadedQuotedReplies, prefetch, repliesByFloor, scope, topic, topicKey, viewport]);
  useEffect(read, [read]);
  return read;
}
