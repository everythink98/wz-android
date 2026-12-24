import { createContext, type ReactNode, useContext, useMemo } from 'react';
import type { CustomBlockRenderer, TNode } from 'react-native-render-html';
import { FORUM_FLOW_AFTER, FORUM_FLOW_BEFORE, FORUM_STICKER_ROW_TAG } from '@/domain/forum/forumContentMedia';
import type { ForumContentPart, ForumProseTag } from '@/domain/forum/topicContentSplit';
import { FORUM_IMAGE_SPACING, FORUM_PROSE_SPACING, HTML_ALLOWED_INLINE_STYLES } from '@/ui/content/forumHtmlStyles';
import { contentBoundaryForContinuation } from './htmlStyles';

// Both the reading list's engine provider and the share sheet must process the same allowed inline styles.
export const topicHtmlEngine = {
  allowedStyles: HTML_ALLOWED_INLINE_STYLES,
  enableCSSInlineProcessing: true,
  enableUserAgentStyles: true
} as const;

export const topicHtmlFlow = {
  enableExperimentalBRCollapsing: true,
  enableExperimentalGhostLinesPrevention: true,
  enableExperimentalMarginCollapsing: true
} as const;

const ContentBoundarySpacingRenderer: CustomBlockRenderer = ({ InternalRenderer, ...props }) => {
  const boundarySpacing = useContentBoundarySpacing(props.tnode);
  return <InternalRenderer {...props} style={boundarySpacing ? { ...props.style, ...boundarySpacing } : props.style} />;
};

export const topicProseRenderers = {
  blockquote: ContentBoundarySpacingRenderer,
  h1: ContentBoundarySpacingRenderer,
  h2: ContentBoundarySpacingRenderer,
  h3: ContentBoundarySpacingRenderer,
  h4: ContentBoundarySpacingRenderer,
  h5: ContentBoundarySpacingRenderer,
  h6: ContentBoundarySpacingRenderer,
  hr: ContentBoundarySpacingRenderer,
  ol: ContentBoundarySpacingRenderer,
  p: ContentBoundarySpacingRenderer,
  ul: ContentBoundarySpacingRenderer
};

type TopicContentPresentation = {
  mediaGroup?: boolean;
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
  mediaGroup,
  previousSiblingTag,
  trimTrailing = false
}: Omit<TopicContentPresentation, 'trimTrailing'> & { children: ReactNode; trimTrailing?: boolean }) {
  const value = useMemo<TopicContentPresentation>(
    () => ({ continuation, imageMaxHeight, mediaGroup, previousSiblingTag, trimTrailing }),
    [continuation, imageMaxHeight, mediaGroup, previousSiblingTag, trimTrailing]
  );
  return <TopicContentPresentationContext.Provider value={value}>{children}</TopicContentPresentationContext.Provider>;
}

export function useContentImageSizing() {
  return useContext(TopicContentPresentationContext);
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
  const stickerRow = tnode.tagName === FORUM_STICKER_ROW_TAG;
  if (stickerRow && atParagraphEdge(tnode, 'leading', boundary.trimLeading)) marginTop = 0;
  const trimBottom =
    ((boundary.trimTrailing || trimTrailing) && isDocumentEdgeDescendant(tnode, 'trailing')) ||
    (stickerRow && atParagraphEdge(tnode, 'trailing', boundary.trimTrailing));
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

export function forumImageRowAlignment(tnode: TNode): 'center' | 'flex-end' | 'flex-start' {
  const textAlign = tnode.styles?.nativeTextFlow?.textAlign;
  if (textAlign === 'center') return 'center';
  if (textAlign === 'right') return 'flex-end';
  return 'flex-start';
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
