import { useCallback, useEffect, useMemo } from 'react';
import type { Reply, TopicDetail, Source } from '@/domain/forum/models';
import { topicKey } from '@/domain/forum/entityKeys';
import { quotedPostReferenceKey, replyForQuotedPost, topicOpeningPostAsReply } from '@/domain/forum/quotedPosts';
import { markCurrentNodeSeekOwnRepliesUnlikable } from './actions/actionHelpers';
import type { TopicSessionController } from './useTopicSessionController';
import { filterTopicReplies } from './model/topicDerivedData';
import type { TopicScreenRead } from './useTopicController';
import { useTopicQuoteLayout } from './useTopicQuoteLayout';
import { useTopicAcceptedAnswer } from './useTopicAcceptedAnswer';
import { createReplySearchCache } from './model/replySearch';
import {
  createReplyListProjector,
  imagePreviewDescriptorsForReplies,
  topicListItemSpacing,
  type TopicReplyListItem
} from './model/replyListModel';
import type { CompiledForumContentRow, ForumContentPart } from '@/domain/forum/topicContentSplit';
import { contentBoundaryForContinuation } from './rendering/htmlStyles';
import {
  terminalImagePairs,
  projectTopicListItems,
  topicListCompiledRow,
  topicListContentScope,
  topicListItemKey,
  topicListItemType,
  type TopicListItem
} from './model/topicListModel';
import {
  type buildTopicOpeningContent,
  buildTopicQuotedPostContentItems,
  type TopicContentItem
} from './model/topicOpeningPresentation';
import {
  createTerminalTabPreparer,
  topicDisclosureBlocks,
  useTopicSplitDisclosureStore,
  topicSemanticRowVisible
} from './rendering/TopicSplitDisclosure';

export const TOPIC_LIST_ROW_PROPS = {
  keyExtractor: topicListItemKey,
  getItemType: topicListItemType,
  maintainVisibleContentPosition: {
    shouldAnchorItem: (item: TopicListItem) =>
      item.type !== 'topicHeader' && item.type !== 'replyControls' && item.type !== 'replyWindowStart'
  }
};

function terminalReportId(row: CompiledForumContentRow) {
  return row.type === 'terminalReportHeader'
    ? row.semanticId
    : row.ancestorFrames.find((frame) => frame.kind === 'terminalTab')?.reportSemanticId;
}

function continuesSameLogicalContentGroup(leading: CompiledForumContentRow, trailing: CompiledForumContentRow) {
  const reportId = terminalReportId(leading);
  if (reportId && reportId === terminalReportId(trailing)) return true;

  let ancestorParts: Map<string, ForumContentPart> | undefined;
  for (const frame of trailing.ancestorFrames) {
    ancestorParts ??= new Map();
    ancestorParts.set(frame.semanticId, frame.part);
  }
  const continues = ({ semanticId, part }: Pick<CompiledForumContentRow, 'semanticId' | 'part'>) => {
    if (!contentBoundaryForContinuation(part).trimTrailing) return false;
    const next = ancestorParts?.get(semanticId) ?? (semanticId === trailing.semanticId ? trailing.part : undefined);
    return next !== undefined && contentBoundaryForContinuation(next).trimLeading;
  };
  return continues(leading) || leading.ancestorFrames.some(continues);
}

export function rowPresentationPart(row: CompiledForumContentRow) {
  return row.ancestorFrames[0]?.part || row.part;
}

function isOpeningItem(item: TopicListItem): item is Exclude<TopicListItem, TopicReplyListItem> {
  return item.type.startsWith('topic');
}

export function topicSeparatorHeight(leading: TopicListItem, trailing?: TopicListItem) {
  if (!trailing || leading.type === 'topicHeader' || trailing.type === 'topicHeader') return 0;
  if (trailing.type === 'topicQuoteContent' && topicListContentScope(leading) === topicListContentScope(trailing))
    return 0;
  const article =
    leading.type === 'topicContent' &&
    trailing.type === 'topicContent' &&
    leading.content.type !== 'poll' &&
    trailing.content.type !== 'poll';
  const spacing = article
    ? 0
    : isOpeningItem(leading) || isOpeningItem(trailing)
      ? 10
      : topicListItemSpacing(leading, trailing);
  const left = topicListCompiledRow(leading);
  const right = topicListCompiledRow(trailing);
  if (!left || !right) return spacing;
  // Continuation can only remove space. Two independent tables are the sole exception.
  const tables = left.type === 'table' && right.type === 'table';
  if (!spacing && !tables) return 0;
  if (topicListContentScope(leading) !== topicListContentScope(trailing)) return spacing;
  return continuesSameLogicalContentGroup(left, right) ? 0 : tables ? 12 : spacing;
}

type Visibility = Parameters<typeof topicSemanticRowVisible>[2];

function openingListItems(
  topicContentItems: readonly TopicContentItem[],
  openingQuoteReplies: readonly (Reply | undefined | null)[]
) {
  let quoteIndex = 0;
  return topicContentItems.flatMap<TopicListItem>((content) => {
    const { key } = content;
    if (content.type !== 'quoteSummary') return { type: 'topicContent', key, content };
    const reply = openingQuoteReplies[quoteIndex++];
    const summary: TopicListItem = {
      type: 'topicQuoteSummary',
      key,
      content,
      previewVisible: Boolean(content.quote.preview && !reply?.preparedContent)
    };
    if (!reply?.preparedContent) return summary;
    const {
      instanceKey,
      quote: {
        reference: { source }
      }
    } = content;
    return [
      summary,
      ...buildTopicQuotedPostContentItems({ instanceKey, reply, source }).map((row): TopicListItem => ({
        type: 'topicQuoteContent',
        key: `${key}:${row.key}`,
        content: row,
        instanceKey,
        source
      }))
    ];
  });
}

function topicListItemVisible(item: TopicListItem, disclosureStore: Visibility) {
  const row = topicListCompiledRow(item);
  if (!row?.ancestorFrames.length) return true;
  const scopeKey = topicListContentScope(item);
  return !scopeKey || topicSemanticRowVisible(row, scopeKey, disclosureStore);
}

type Opening = ReturnType<typeof buildTopicOpeningContent>;

// A new reply page can leave every visible quote or image unchanged. Retain only the last projection.
function reuseEqualEntries<Args extends unknown[], Entry>(project: (...args: Args) => readonly Entry[]) {
  let previous: readonly Entry[] = [];
  return (...args: Args) => {
    const next = project(...args);
    if (next.length !== previous.length || next.some((entry, index) => entry !== previous[index])) previous = next;
    return previous;
  };
}

// The gallery represents the whole loaded window, independent of search, sorting and disclosure.
function useTopicGallery(
  source: Source,
  topicId: string,
  openingPreviewImages: Opening['previewImages'],
  { topicReplies: sourceReplies, loadedQuotedReplies, authorOnlyQuotedReferences }: TopicScreenRead,
  answer: ReturnType<typeof useTopicAcceptedAnswer>['answer']
) {
  const openingImagePreviewDescriptors = useMemo(
    () =>
      source === 'linuxdo'
        ? openingPreviewImages.map((descriptor) => ({
            ...descriptor,
            readingOrigin: { topicId: topicId, floor: 1 }
          }))
        : openingPreviewImages,
    [source, openingPreviewImages, topicId]
  );
  const acceptedReferenceKey = answer?.reply ? quotedPostReferenceKey(answer.reference) : undefined;
  const selectReplyImages = useMemo(
    () => reuseEqualEntries((replies: readonly Reply[]) => imagePreviewDescriptorsForReplies(replies, source, topicId)),
    [source, topicId]
  );
  const selectQuoteImages = useMemo(
    () => reuseEqualEntries((replies: readonly Reply[]) => imagePreviewDescriptorsForReplies(replies, source)),
    [source]
  );
  const replyImages = useMemo(() => selectReplyImages(sourceReplies), [selectReplyImages, sourceReplies]);
  const quotedImages = useMemo(
    () =>
      selectQuoteImages(
        Object.entries(loadedQuotedReplies)
          .filter(([key]) => key === acceptedReferenceKey || !authorOnlyQuotedReferences?.has(key))
          .map(([, reply]) => reply)
      ),
    [acceptedReferenceKey, loadedQuotedReplies, authorOnlyQuotedReferences, selectQuoteImages]
  );
  return useMemo(
    () =>
      replyImages.length || quotedImages.length
        ? openingImagePreviewDescriptors.concat(replyImages, quotedImages)
        : openingImagePreviewDescriptors,
    [openingImagePreviewDescriptors, quotedImages, replyImages]
  );
}

export function useTopicListRows({
  topic,
  opening,
  read,
  state,
  active,
  mediaSessionIdentity,
  nodeSeekUserId,
  topicPostludeVisible,
  fontScale,
  highlightColor
}: {
  topic: TopicDetail | null;
  opening: Opening;
  read: TopicScreenRead;
  state: TopicSessionController['state'];
  active: boolean;
  mediaSessionIdentity: string;
  nodeSeekUserId: number | null;
  topicPostludeVisible: boolean;
  fontScale: number;
  highlightColor: string;
}) {
  const {
    selectedTopic,
    debouncedCommentQuery: replyHighlightQuery,
    filters: { replyFilter }
  } = state;
  const {
    topicReplies: sourceReplies,
    loadedQuotedReplies,
    loadingQuotedFloors,
    expandedQuotes,
    replyRowsPartial,
    replyNextCursor,
    repliesLoading,
    repliesError
  } = read;
  const { contentItems: topicContentItems, showsAccessNotice } = opening;
  const { source, id: topicId, replyCount } = topic ?? selectedTopic;
  const detailTopicStateKey = topicKey(topic ?? selectedTopic);
  const quoteSessionIdentity = JSON.stringify([mediaSessionIdentity, read.topicQueryKey]);
  const { card, answer: accepted } = useTopicAcceptedAnswer(
    topic,
    read,
    showsAccessNotice,
    active,
    quoteSessionIdentity
  );
  const imagePreviewDescriptors = useTopicGallery(source, topicId, opening.previewImages, read, accepted);
  const repliesByFloor = useMemo(() => {
    const byFloor = new Map<number, Reply>();
    if (topic) byFloor.set(1, topicOpeningPostAsReply(topic));
    for (const reply of sourceReplies) if (typeof reply.floor === 'number') byFloor.set(reply.floor, reply);
    return byFloor;
  }, [topic, sourceReplies]);
  const replyQuotes = useMemo(
    () => ({ expandedQuotes, loadedQuotedReplies, loadingQuotedFloors, repliesByFloor }),
    [expandedQuotes, loadedQuotedReplies, loadingQuotedFloors, repliesByFloor]
  );
  // Track just the expanded references. Appending unrelated replies must not rebuild the opening.
  const resolveOpeningQuotes = useMemo(() => {
    const quotes = topicContentItems.filter((content) => content.type === 'quoteSummary');
    const resolve = reuseEqualEntries(({ expandedQuotes, repliesByFloor, loadedQuotedReplies }: typeof replyQuotes) =>
      quotes.map(({ instanceKey, quote }) =>
        expandedQuotes[instanceKey]
          ? replyForQuotedPost(quote.reference, source, topicId, repliesByFloor, loadedQuotedReplies)
          : undefined
      )
    );
    return resolve;
  }, [topicId, source, topicContentItems]);
  const openingQuoteReplies = useMemo(() => resolveOpeningQuotes(replyQuotes), [resolveOpeningQuotes, replyQuotes]);
  const topicOpeningListItems = useMemo(
    () => openingListItems(topicContentItems, openingQuoteReplies),
    [topicContentItems, openingQuoteReplies]
  );

  const hasPrevious = !!read.replyPreviousCursor;
  const showOpening = !hasPrevious || read.readingEntry?.location?.kind === 'opening';
  const firstArticleBodyKey = useMemo(
    () => topicOpeningListItems.find((row) => row.type === 'topicContent' && row.content.type === 'content')?.key,
    [topicOpeningListItems]
  );
  // A background refetch leaves the displayed detail and its native viewport intact.
  const showReplies = !!topic && !showsAccessNotice;
  const searchCache = useMemo(
    () => (active ? createReplySearchCache() : undefined),
    // Discard the index immediately on an account or topic change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [active, mediaSessionIdentity, detailTopicStateKey]
  );
  useEffect(() => () => searchCache?.clear(), [searchCache]);
  const replies = useMemo(() => {
    if (!showReplies) return [];
    const visible = filterTopicReplies({
      commentQuery: replyHighlightQuery,
      replyFilter,
      source,
      topicDetail: topic,
      topicReplies: sourceReplies,
      searchCache
    });
    return source === 'nodeseek' ? markCurrentNodeSeekOwnRepliesUnlikable(visible, nodeSeekUserId) : visible;
  }, [showReplies, nodeSeekUserId, source, topic, sourceReplies, searchCache, replyFilter, replyHighlightQuery]);
  const replyDisplayCount =
    replyFilter !== 'all' || replyHighlightQuery.trim()
      ? replies.length
      : replyRowsPartial
        ? sourceReplies.length
        : replyCount;
  const { tokens: primedQuoteContentTokens, markLayout: markReplyQuoteContentLayout } =
    useTopicQuoteLayout(detailTopicStateKey);
  const projectReplyRows = useMemo(() => createReplyListProjector(), []);
  const replyListItems = useMemo(() => {
    if (!showReplies) return [];
    const items: TopicListItem[] = [{ type: 'replyControls', key: 'reply-controls' }];
    if (hasPrevious) items.push({ type: 'replyWindowStart', key: 'reply-window-start' });
    return replies.length
      ? items.concat(projectReplyRows({ ...replyQuotes, primedQuoteContentTokens, replies, source, topicId }))
      : items.concat({ type: 'emptyReplies', key: 'empty-replies' });
  }, [showReplies, hasPrevious, replies, projectReplyRows, replyQuotes, primedQuoteContentTokens, source, topicId]);
  const replyBoundaryConfirmed =
    showReplies &&
    !replyRowsPartial &&
    sourceReplies.length > 0 &&
    !replyNextCursor &&
    !repliesLoading &&
    !repliesError;
  const imagePairs = useMemo(
    () => terminalImagePairs(topicOpeningListItems, replyListItems),
    [topicOpeningListItems, replyListItems]
  );
  const disclosureBlocks = useMemo(
    () => topicDisclosureBlocks(topicOpeningListItems, replyListItems, card?.content ?? []),
    [topicOpeningListItems, replyListItems, card]
  );
  const prepareTerminalTab = useMemo(
    () =>
      createTerminalTabPreparer(disclosureBlocks, {
        replyHighlightQuery,
        highlightColor,
        fontScale
      }),
    [disclosureBlocks, replyHighlightQuery, fontScale, highlightColor]
  );
  const disclosureStore = useTopicSplitDisclosureStore(
    detailTopicStateKey,
    prepareTerminalTab,
    imagePairs,
    disclosureBlocks
  );

  const { activeTabByKey, expandedByKey } = disclosureStore;
  const visibility = useMemo(() => ({ activeTabByKey, expandedByKey }), [activeTabByKey, expandedByKey]);
  const openingProjection = useMemo(() => {
    const items: TopicListItem[] = [];
    if (showOpening) {
      items.push({ type: 'topicHeader', key: 'topic-header' });
      for (const row of topicOpeningListItems) items.push(row);
      if (card)
        items.push({
          ...card,
          content: card.content.filter(
            (content) => !('row' in content) || topicSemanticRowVisible(content.row, 'accepted-answer', visibility)
          )
        });
      if (topicPostludeVisible) items.push({ type: 'topicPostlude', key: 'topic-postlude' });
    }
    return projectTopicListItems(items, (row) => topicListItemVisible(row, visibility));
  }, [showOpening, topicOpeningListItems, card, topicPostludeVisible, visibility]);
  const replyProjection = useMemo(
    () => projectTopicListItems(replyListItems, (row) => topicListItemVisible(row, visibility)),
    [visibility, replyListItems]
  );
  const topicListItems = useMemo(
    () =>
      openingProjection.items.length ? openingProjection.items.concat(replyProjection.items) : replyProjection.items,
    [openingProjection, replyProjection]
  );
  // Neighbours are determined after applying disclosure and tab visibility.
  const quoteBoundary = useCallback(
    (instanceKey: string, index: number) => {
      const same = (row?: TopicListItem) => row?.type === 'topicQuoteContent' && row.instanceKey === instanceKey;
      return { first: !same(openingProjection.items[index - 1]), last: !same(openingProjection.items[index + 1]) };
    },
    [openingProjection]
  );
  const openingMedia = openingProjection.mediaPlanStats;
  const replyMedia = replyProjection.mediaPlanStats;
  return {
    topicListItems,
    showReplies,
    quoteBoundary,
    showOpening,
    firstArticleBodyKey,
    topicSelectionItems: openingProjection.selectionItems,
    networkMediaCount: openingMedia.networkMediaCount + replyMedia.networkMediaCount,
    plannedRowCount: openingMedia.plannedRowCount + replyMedia.plannedRowCount,
    replyWindowStartIndex: showReplies && hasPrevious ? openingProjection.items.length + 1 : -1,
    replyDisplayCount,
    hasReplies: replies.length > 0,
    replyBoundaryConfirmed,
    terminalReplyItemKey: replyBoundaryConfirmed && replies.length ? replyProjection.items.at(-1)?.key : undefined,
    accepted,
    replyQuotes,
    markReplyQuoteContentLayout,
    quoteSessionIdentity,
    imagePreviewDescriptors,
    disclosureStore
  };
}
