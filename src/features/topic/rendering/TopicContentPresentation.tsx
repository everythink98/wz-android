import { createContext, type ReactNode, useContext, useMemo } from 'react';
import type { TNode } from 'react-native-render-html';
import { FORUM_FLOW_AFTER, FORUM_FLOW_BEFORE } from '@/domain/forum/forumContentMedia';
import type { ForumContentPart, ForumProseTag } from '@/domain/forum/topicContentSplit';
import { FORUM_IMAGE_SPACING, FORUM_PROSE_SPACING } from '@/ui/content/forumHtmlStyles';
import { contentBoundaryForContinuation } from './htmlStyles';

type TopicContentPresentation = {
  imageMaxHeight?: number;
  continuation: ForumContentPart;
  previousSiblingTag?: ForumProseTag;
  trimTrailing: boolean;
};

const DEFAULT_TOPIC_CONTENT_PRESENTATION: TopicContentPresentation = {
  continuation: 'only',
  trimTrailing: false
};

const TopicContentPresentationContext = createContext<TopicContentPresentation>(DEFAULT_TOPIC_CONTENT_PRESENTATION);

export function TopicContentPresentationProvider({
  children,
  continuation,
  imageMaxHeight,
  previousSiblingTag,
  trimTrailing = false
}: {
  children: ReactNode;
  continuation: ForumContentPart;
  imageMaxHeight?: number;
  previousSiblingTag?: ForumProseTag;
  trimTrailing?: boolean;
}) {
  const value = useMemo<TopicContentPresentation>(
    () => ({ continuation, imageMaxHeight, previousSiblingTag, trimTrailing }),
    [continuation, imageMaxHeight, previousSiblingTag, trimTrailing]
  );
  return <TopicContentPresentationContext.Provider value={value}>{children}</TopicContentPresentationContext.Provider>;
}

export function useContentImageMaxHeight() {
  return useContext(TopicContentPresentationContext).imageMaxHeight;
}

function isEdgeChild(child: TNode, parent: TNode, edge: 'leading' | 'trailing') {
  const sibling = parent.children[edge === 'leading' ? 0 : parent.children.length - 1];
  // Hoisting an image out of an inline run can clone its link and change the sibling indices.
  return sibling === child || (!!child.domNode && sibling?.domNode === child.domNode);
}

function isDocumentEdgeDescendant(tnode: TNode, edge: 'leading' | 'trailing') {
  let child = tnode;
  for (let parent = child.parent; parent; parent = parent.parent) {
    if (!isEdgeChild(child, parent, edge)) return false;
    child = parent;
  }
  return true;
}

export function useContentBoundarySpacing(tnode: TNode) {
  const { continuation, previousSiblingTag, trimTrailing } = useContext(TopicContentPresentationContext);
  const boundary = contentBoundaryForContinuation(continuation);
  let marginTop =
    tnode.tagName === 'p' && tnode.attributes[FORUM_FLOW_BEFORE] === 'text'
      ? FORUM_PROSE_SPACING.p.marginBottom
      : undefined;
  if ((boundary.trimLeading || previousSiblingTag) && isDocumentEdgeDescendant(tnode, 'leading')) {
    if (boundary.trimLeading) marginTop = 0;
    else if (previousSiblingTag && tnode.tagName && Object.hasOwn(FORUM_PROSE_SPACING, tnode.tagName)) {
      // RenderHTML collapses sibling margins only within one source.
      const top = FORUM_PROSE_SPACING[tnode.tagName as ForumProseTag].marginTop;
      marginTop = Math.max(0, top - FORUM_PROSE_SPACING[previousSiblingTag].marginBottom);
    }
  }
  const trimBottom = (boundary.trimTrailing || trimTrailing) && isDocumentEdgeDescendant(tnode, 'trailing');
  if (marginTop === undefined && !trimBottom) return undefined;
  return {
    ...(marginTop === undefined ? {} : { marginTop }),
    ...(trimBottom ? { marginBottom: 0 as const } : {})
  };
}

function atParagraphEdge(tnode: TNode, edge: 'leading' | 'trailing', continued: boolean) {
  let child = tnode;
  for (let parent = child.parent; parent; parent = parent.parent) {
    if (!isEdgeChild(child, parent, edge)) return false;
    if (parent.tagName === 'p') return !continued || !isDocumentEdgeDescendant(parent, edge);
    child = parent;
  }
  return false;
}

export function useContentImageSpacing(tnode: TNode) {
  const { continuation, imageMaxHeight, trimTrailing } = useContext(TopicContentPresentationContext);
  if (imageMaxHeight !== undefined) return { marginTop: 0, marginBottom: 0 };
  const boundary = contentBoundaryForContinuation(continuation);
  // Paragraphs own their outer spacing. A cut inside one paragraph still has adjacent image lines.
  const first = tnode.attributes[FORUM_FLOW_BEFORE] === 'p' || atParagraphEdge(tnode, 'leading', boundary.trimLeading);
  const after = tnode.attributes[FORUM_FLOW_AFTER];
  const last =
    after === 'image' ||
    atParagraphEdge(tnode, 'trailing', boundary.trimTrailing) ||
    (trimTrailing && isDocumentEdgeDescendant(tnode, 'trailing'));
  return {
    marginTop: first ? 0 : FORUM_IMAGE_SPACING.marginTop,
    marginBottom: last ? 0 : after === 'p' ? FORUM_PROSE_SPACING.p.marginBottom : FORUM_IMAGE_SPACING.marginBottom
  };
}
