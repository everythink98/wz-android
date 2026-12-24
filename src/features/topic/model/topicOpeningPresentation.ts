import type {
  QuotedPostMetadata,
  QuotedPostReference,
  Reply,
  Source,
  TopicDetail,
  TopicPoll
} from '@/domain/forum/models';
import type { ForumImagePreviewDescriptor } from '@/domain/forum/forumContentMedia';
import { accessRequirementFromNoticeText } from '@/domain/forum/accessRequirements';
import { textContentFromHtml } from '@/domain/forum/html';
import { forumAccessRequirementText } from '@/domain/forum/presentation';
import { type CompiledForumContentRow, requirePreparedForumContent } from '@/domain/forum/topicContentSplit';
import {
  quotedPostReferenceFromReply,
  quotedPostReferenceKey,
  topicQuotedPostInstanceKey
} from '@/domain/forum/quotedPosts';
import { isDiscourseSource } from '@/domain/forum/sourceCatalog';
import { stableTextHash } from './contentIdentity';

export type TopicRenderableContentRow = Exclude<CompiledForumContentRow, { type: 'poll' | 'quote' }>;

export type TopicContentItem =
  | { type: 'content'; key: string; row: TopicRenderableContentRow }
  | {
      type: 'quoteSummary';
      key: string;
      instanceKey: string;
      quote: QuotedPostMetadata;
      row: Extract<CompiledForumContentRow, { type: 'quote' }>;
    }
  | { type: 'poll'; key: string; poll: TopicPoll; row: Extract<CompiledForumContentRow, { type: 'poll' }> }
  | { type: 'accessNotice'; key: string; label: string; detail: string };

type AcceptedAnswerPresentation = {
  floor: number;
  instanceKey: string;
  reference: QuotedPostReference;
  reply?: Reply;
};

type TopicOpeningSeed = Pick<
  TopicDetail,
  'accessRequirement' | 'contentHtml' | 'id' | 'polls' | 'preparedContent' | 'source'
>;
type AcceptedAnswerSeed = Pick<TopicDetail, 'acceptedAnswerFloor' | 'id' | 'replies' | 'source'>;

type PlannedTopicContent = {
  contentItems: TopicContentItem[];
  previewImages: readonly ForumImagePreviewDescriptor[];
};

const plannedReplyContentCache = new WeakMap<Reply, Map<string, PlannedTopicContent>>();

type NoticeTopic = Partial<Pick<TopicOpeningSeed, 'accessRequirement' | 'contentHtml' | 'preparedContent'>>;
const accessNotices = new WeakMap<NoticeTopic, { contentHtml?: string; notice: boolean }>();

export function isTopicAccessNotice(topic: NoticeTopic) {
  if (!topic.accessRequirement) return false;
  const { contentHtml, preparedContent } = topic;
  const key = preparedContent && preparedContent.contentHtml === contentHtml ? preparedContent : topic;
  const previous = accessNotices.get(key);
  if (previous && previous.contentHtml === contentHtml) return previous.notice;
  const text = textContentFromHtml(contentHtml || '');
  const notice = !text || Boolean(accessRequirementFromNoticeText(text));
  accessNotices.set(key, { contentHtml, notice });
  return notice;
}

function plannedContentItemsFromCompilation(
  compilation: ReturnType<typeof requirePreparedForumContent>,
  keyPrefix: string,
  topicId?: string
): PlannedTopicContent {
  let quoteIndex = 0;
  const occurrences = new Map<string, number>();
  return {
    contentItems: compilation.rows.map((row): TopicContentItem => {
      if (row.type === 'poll') {
        return {
          type: 'poll',
          key: `${keyPrefix}-poll-${row.poll.name || row.poll.id || row.keySuffix}`,
          poll: row.poll,
          row
        };
      }
      if (row.type === 'quote') {
        const index = quoteIndex++;
        const referenceKey = quotedPostReferenceKey(row.quote.reference);
        const occurrence = occurrences.get(referenceKey) ?? 0;
        occurrences.set(referenceKey, occurrence + 1);
        return {
          type: 'quoteSummary',
          key: `${keyPrefix}-quote-${index}-${referenceKey}`,
          instanceKey: topicQuotedPostInstanceKey(topicId!, row.quote.reference, occurrence),
          quote: row.quote,
          row
        };
      }
      return {
        type: 'content',
        key: `${keyPrefix}-${row.type}-${row.semanticId}-${row.segmentIndex}`,
        row
      };
    }),
    previewImages: compilation.previewImages
  };
}

export function requireOpeningContent(topic: TopicOpeningSeed) {
  return requirePreparedForumContent(topic.preparedContent, topic.contentHtml, {
    polls: topic.polls,
    role: 'opening',
    source: topic.source,
    topicId: topic.id
  });
}

function topicContent(topic: TopicOpeningSeed, showsAccessNotice: boolean): PlannedTopicContent {
  if (showsAccessNotice) {
    return {
      contentItems: [
        {
          type: 'accessNotice',
          key: 'topic-access-notice',
          label: forumAccessRequirementText(topic.accessRequirement),
          detail: topic.accessRequirement?.detail || '当前账号暂无权限查看这个帖子'
        }
      ],
      previewImages: []
    };
  }
  return plannedContentItemsFromCompilation(requireOpeningContent(topic), 'topic', topic.id);
}

function plannedReplyContentItems(
  reply: Reply,
  source: Source,
  keyPrefix: string,
  role: 'accepted-answer' | 'quoted-reply'
) {
  const cacheKey = `${source}:${keyPrefix}:${role}`;
  const cached = plannedReplyContentCache.get(reply)?.get(cacheKey);
  if (cached) return cached;
  const items = plannedContentItemsFromCompilation(
    requirePreparedForumContent(reply.preparedContent, reply.contentHtml, {
      polls: reply.polls,
      role,
      source
    }),
    keyPrefix
  );
  const replyCache = plannedReplyContentCache.get(reply) || new Map<string, PlannedTopicContent>();
  replyCache.set(cacheKey, items);
  plannedReplyContentCache.set(reply, replyCache);
  return items;
}

export function buildTopicQuotedPostContentItems({
  instanceKey,
  reply,
  source
}: {
  instanceKey: string;
  reply: Reply;
  source: Source;
}) {
  return plannedReplyContentItems(reply, source, `topic-quote-${stableTextHash(instanceKey)}`, 'quoted-reply')
    .contentItems;
}

export function buildAcceptedAnswerContentItems({
  floor,
  reply,
  source
}: {
  floor: number;
  reply: Reply;
  source: Source;
}) {
  const fullItems = plannedReplyContentItems(reply, source, `accepted-answer-${floor}`, 'accepted-answer').contentItems;
  const previewItems = fullItems.slice(0, 1);
  const firstItem = previewItems[0];
  const header = firstItem?.type === 'content' ? firstItem.row : undefined;
  if (header?.type === 'terminalReportHeader') {
    const remainingTabIds = new Set(header.tabs.map((tab) => tab.id));
    for (let index = 1; index < fullItems.length; index++) {
      const item = fullItems[index];
      if (!('row' in item)) continue;
      const frame = item.row.ancestorFrames.find(
        (frame) => frame.kind === 'terminalTab' && frame.reportSemanticId === header.semanticId
      );
      if (frame?.kind === 'terminalTab' && remainingTabIds.delete(frame.tabId)) previewItems.push(item);
      if (!remainingTabIds.size) break;
    }
  }
  const firstAdditionalPoll = fullItems.find((item, index) => index > 0 && item.type === 'poll');
  if (firstAdditionalPoll && !previewItems.includes(firstAdditionalPoll)) previewItems.push(firstAdditionalPoll);
  return { fullItems, previewItems };
}

export function buildAcceptedAnswerPresentation({
  loadedQuotedReplies,
  showsAccessNotice,
  sourceReplies,
  topic
}: {
  loadedQuotedReplies: Record<string, Reply>;
  showsAccessNotice: boolean;
  sourceReplies: Reply[];
  topic: AcceptedAnswerSeed | null;
}): AcceptedAnswerPresentation | null {
  if (!topic || showsAccessNotice || !isDiscourseSource(topic.source)) return null;
  const flaggedReply =
    sourceReplies.find((reply) => reply.acceptedAnswer) || topic.replies.find((reply) => reply.acceptedAnswer);
  const acceptedFloor = flaggedReply?.floor ?? topic.acceptedAnswerFloor;
  const reference = quotedPostReferenceFromReply(topic.source, topic.id, acceptedFloor);
  if (!reference) return null;
  const referenceKey = quotedPostReferenceKey(reference);
  const candidate =
    sourceReplies.find((reply) => reply.floor === acceptedFloor) ||
    topic.replies.find((reply) => reply.floor === acceptedFloor) ||
    loadedQuotedReplies[referenceKey] ||
    flaggedReply;
  return {
    floor: reference.postNumber,
    instanceKey: `accepted-answer:${topic.id}:${referenceKey}`,
    reference,
    ...(candidate && !candidate.systemAction && candidate.contentHtml.trim() ? { reply: candidate } : {})
  };
}

export function hasStandalonePolls(topic: TopicOpeningSeed) {
  return !isDiscourseSource(topic.source) && topic.source !== 'nodeseek' && Boolean(topic.polls?.length);
}

export function buildTopicOpeningContent(topic: TopicOpeningSeed | null) {
  if (!topic) {
    return {
      contentItems: [] as TopicContentItem[],
      legacyPollsVisible: false,
      polls: [] as TopicPoll[],
      previewImages: [] as readonly ForumImagePreviewDescriptor[],
      showsAccessNotice: false
    };
  }
  const showsAccessNotice = isTopicAccessNotice(topic);
  const polls = topic.polls || [];
  const content = topicContent(topic, showsAccessNotice);
  return {
    contentItems: content.contentItems,
    legacyPollsVisible: !showsAccessNotice && hasStandalonePolls(topic),
    polls,
    previewImages: content.previewImages,
    showsAccessNotice
  };
}
