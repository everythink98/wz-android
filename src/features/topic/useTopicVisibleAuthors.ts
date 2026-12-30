import { useCallback, useEffect, useRef, type RefObject } from 'react';
import type { QuotedPostReference, Reply, Topic } from '@/domain/forum/models';
import { quotedPostReferenceKey } from '@/domain/forum/quotedPosts';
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
  showAuthors
}: {
  enabled: boolean;
  topic?: Topic | null;
  topicKey: string;
  sessionIdentity: string;
  viewport: RefObject<VisibleTopicRows>;
  expandedAnswer?: Reply;
  repliesByFloor: Map<number, Reply>;
  showAuthors: (references: readonly QuotedPostReference[]) => boolean;
}) {
  const visible = useRef<{ scope: string; keys: Set<string>; owner: typeof showAuthors } | null>(null);
  const scope = JSON.stringify([topicKey, sessionIdentity]);
  const read = useCallback(() => {
    if (!enabled || topic?.source !== 'linuxdo' || viewport.current.topicKey !== topicKey) return;
    const keys = new Set<string>();
    const references: QuotedPostReference[] = [];
    for (const { item } of viewport.current.rows) {
      for (const reference of unresolvedLinuxDoAuthorReferences(item, topic.id, expandedAnswer)) {
        const key = quotedPostReferenceKey(reference);
        if (keys.has(key) || (reference.topicId === topic.id && repliesByFloor.has(reference.postNumber))) continue;
        keys.add(key);
        references.push(reference);
      }
    }
    // Loaded authors stay in the query cache. Keep observing only those still on screen.
    const previous = visible.current;
    if (
      previous?.scope === scope &&
      previous.owner === showAuthors &&
      previous.keys.size === keys.size &&
      [...keys].every((key) => previous.keys.has(key))
    )
      return;
    // A queued event can arrive before the new visit owns the detail. Retry the same rows on admission.
    if ((keys.size || previous?.keys.size) && !showAuthors(references)) return;
    visible.current = { scope, keys, owner: showAuthors };
  }, [enabled, expandedAnswer, repliesByFloor, scope, showAuthors, topic, topicKey, viewport]);
  useEffect(read, [read]);
  return read;
}
