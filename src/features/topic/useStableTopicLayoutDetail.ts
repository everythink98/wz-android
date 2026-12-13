import { useLayoutEffect, useRef } from 'react';
import type { TopicDetail } from '@/domain/forum/models';
import { hasSameYaohuoTopicLayout } from './model/topicContentIdentity';

export function useStableTopicLayoutDetail(topicDetail: TopicDetail | null) {
  const stableDetailRef = useRef(topicDetail);
  const previous = stableDetailRef.current;
  const stableDetail =
    previous === topicDetail || hasSameYaohuoTopicLayout(previous, topicDetail) ? previous : topicDetail;
  useLayoutEffect(() => {
    stableDetailRef.current = stableDetail;
  }, [stableDetail]);
  return stableDetail;
}
