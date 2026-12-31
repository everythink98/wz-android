import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { TopicDetail, ReplyLocationTarget } from '@/domain/forum/models';
import { discourseReplyReadingFloor } from '@/domain/forum/discourseReading';
import { findReplyLocation } from '@/domain/forum/replyLocation';
import { quotedPostReferenceKey } from '@/domain/forum/quotedPosts';
import type { TopicScreenRead } from './useTopicController';
import type { TopicListItem } from './model/topicListModel';
import { buildAcceptedAnswerContentItems, buildAcceptedAnswerPresentation } from './model/topicOpeningPresentation';

export function useTopicAcceptedAnswer(
  topic: TopicDetail | null,
  {
    topicReplies: sourceReplies,
    loadedQuotedReplies,
    loadingQuotedFloors,
    toggleTopicBodyQuote: requestQuote
  }: TopicScreenRead,
  showsAccessNotice: boolean,
  enabled: boolean,
  session: string
) {
  const answer = useMemo(
    () => buildAcceptedAnswerPresentation({ topic, sourceReplies, loadedQuotedReplies, showsAccessNotice }),
    [topic, sourceReplies, loadedQuotedReplies, showsAccessNotice]
  );
  const reply = answer?.reply;
  const loading = Boolean(answer && !reply && loadingQuotedFloors[quotedPostReferenceKey(answer.reference)]);
  const viewKey = answer ? JSON.stringify([session, answer.instanceKey]) : '';
  const [view, setView] = useState({ key: '', expanded: true, content: 'preview' as 'preview' | 'full' });
  const lastRequested = useRef('');
  useEffect(() => {
    setView((current) => (current.key === viewKey ? current : { key: viewKey, expanded: true, content: 'preview' }));
  }, [viewKey]);
  const load = useCallback(() => {
    if (!enabled || !viewKey) return;
    lastRequested.current = viewKey;
    if (answer)
      requestQuote({ instanceKey: answer.instanceKey, prefetch: 'accepted-answer', reference: answer.reference });
  }, [answer, enabled, viewKey, requestQuote]);
  useEffect(() => {
    if (reply || loading || lastRequested.current === viewKey) return;
    load();
  }, [reply, load, loading, viewKey]);
  const expand = useCallback(
    (expanded: boolean) =>
      setView((current) => ({
        key: viewKey,
        expanded,
        content: current.key === viewKey ? current.content : 'preview'
      })),
    [viewKey]
  );
  const revealFull = useCallback(() => setView({ key: viewKey, expanded: true, content: 'full' }), [viewKey]);
  const loadedTarget = useMemo<ReplyLocationTarget | undefined>(() => {
    if (!reply || !answer) return;
    const target = {
      floor: answer.floor,
      ...(reply.commentId ? { commentId: reply.commentId } : {})
    };
    return findReplyLocation(sourceReplies, target) ? target : undefined;
  }, [answer, reply, sourceReplies]);

  const expanded = view.key !== viewKey || view.expanded;
  const preview = view.key !== viewKey || view.content === 'preview';
  const floor = answer?.floor;
  const source = topic?.source;
  const content = useMemo(
    () => (reply && source && floor !== undefined ? buildAcceptedAnswerContentItems({ floor, reply, source }) : null),
    [floor, reply, source]
  );
  // A flagged reply identifies the answer even when the site provides no reading floor.
  const readingFloor = reply && discourseReplyReadingFloor(reply);
  const confirmedFloor = readingFloor === topic?.acceptedAnswerFloor ? readingFloor : undefined;
  const card = useMemo<Extract<TopicListItem, { type: 'topicAcceptedAnswer' }> | undefined>(
    () =>
      floor === undefined
        ? undefined
        : {
            type: 'topicAcceptedAnswer',
            key: 'topic-accepted-answer-' + floor,
            preview,
            content: expanded && content ? (preview ? content.previewItems : content.fullItems) : [],
            readingFloor: confirmedFloor
          },
    [content, expanded, floor, preview, confirmedFloor]
  );
  // Keep controls out of the projected row. A loading change should not rebuild the selection or media plan.
  const presentation = useMemo(
    () => answer && { ...answer, expanded, viewKey, loadedTarget, loading, expand, revealFull, load },
    [answer, expanded, viewKey, loadedTarget, loading, expand, revealFull, load]
  );
  return { card, answer: presentation };
}
