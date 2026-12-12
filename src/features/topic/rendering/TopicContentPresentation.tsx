import { createContext, type ReactNode, useContext, useMemo } from 'react';
import type { TNode } from 'react-native-render-html';
import type { ForumContentPart } from '@/domain/forum/topicContentSplit';
import { contentBoundaryForContinuation } from './htmlStyles';

type TopicContentPresentation = {
  imageMaxHeight?: number;
  trimLeading: boolean;
  trimTrailing: boolean;
};

const DEFAULT_TOPIC_CONTENT_PRESENTATION: TopicContentPresentation = {
  trimLeading: false,
  trimTrailing: false
};

const TopicContentPresentationContext = createContext<TopicContentPresentation>(DEFAULT_TOPIC_CONTENT_PRESENTATION);

export function TopicContentPresentationProvider({
  children,
  continuation,
  imageMaxHeight,
  trimTrailing = false
}: {
  children: ReactNode;
  continuation: ForumContentPart;
  imageMaxHeight?: number;
  trimTrailing?: boolean;
}) {
  const boundary = contentBoundaryForContinuation(continuation);
  const value = useMemo<TopicContentPresentation>(
    () => ({
      imageMaxHeight,
      trimLeading: boundary.trimLeading,
      trimTrailing: boundary.trimTrailing || trimTrailing
    }),
    [boundary.trimLeading, boundary.trimTrailing, imageMaxHeight, trimTrailing]
  );
  return <TopicContentPresentationContext.Provider value={value}>{children}</TopicContentPresentationContext.Provider>;
}

export function useContentImageMaxHeight() {
  return useContext(TopicContentPresentationContext).imageMaxHeight;
}

function isDocumentEdgeDescendant(tnode: TNode, edge: 'leading' | 'trailing') {
  let child = tnode;
  for (let parent = child.parent; parent; parent = parent.parent) {
    const expectedIndex = edge === 'leading' ? 0 : parent.children.length - 1;
    if (child.nodeIndex !== expectedIndex) return false;
    child = parent;
  }
  return true;
}

export function useContentBoundarySpacing(tnode: TNode) {
  const presentation = useContext(TopicContentPresentationContext);
  const trimLeading = presentation.trimLeading && isDocumentEdgeDescendant(tnode, 'leading');
  const trimTrailing = presentation.trimTrailing && isDocumentEdgeDescendant(tnode, 'trailing');
  if (!trimLeading && !trimTrailing) return undefined;
  return {
    ...(trimLeading ? { marginTop: 0 as const } : {}),
    ...(trimTrailing ? { marginBottom: 0 as const } : {})
  };
}
