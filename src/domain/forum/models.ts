import type { PagePosition } from './pagination';
import type { DiscourseSource, FeedFilterSource, Source } from './sourceCatalog';
import type { MediaReferrerContext } from './mediaReferrer';
import type { DiscoursePostPolicy } from './discoursePolicy';

export type { FeedFilterSource, Source } from './sourceCatalog';
export type { MediaReferrerContext } from './mediaReferrer';
export type FeedSource = Source | 'all';
export type DiscourseFeedFilter = 'latest' | 'hot' | 'new-all' | 'new-topics' | 'new-replies';
export type NodeSeekFeedFilter = 'postTime' | 'replyTime';
export type V2exFeedFilter = 'all' | 'latest' | 'hot';
export type SourceFeedFilter = DiscourseFeedFilter | NodeSeekFeedFilter | V2exFeedFilter;
export type FeedFilterState = {
  [Site in FeedFilterSource]: Site extends DiscourseSource
    ? DiscourseFeedFilter
    : Site extends 'nodeseek'
      ? NodeSeekFeedFilter
      : Site extends 'v2ex'
        ? V2exFeedFilter
        : never;
};
export type SourceErrorKind =
  'login-required' | 'login-expired' | 'verification-required' | 'permission-denied' | 'ordinary';

export type SourceErrorInfo = {
  message: string;
  kind: SourceErrorKind;
  reason?: string;
  loginRequired?: boolean;
  retryable?: boolean;
  verificationRequired?: boolean;
};

export type SourceErrors = Partial<Record<FeedSource, SourceErrorInfo>>;
export type SourceLoadOutcomeKind = 'data' | 'empty' | 'partial' | 'error' | 'auth';

type SiteExtension = {
  boostCount?: number;
  boosts?: DiscourseBoost[];
  canBoost?: boolean;

  needsApproval?: boolean;
};

export interface AccessRequirement {
  type: 'login' | 'level' | 'permission';
  label: string;
  detail?: string;
}

interface PostAuthor {
  author: string;
  authorId?: string;
  authorAvatar?: string;
  authorLevelLabel?: string;
  authorUrl?: string;
}

export interface Topic extends PostAuthor {
  source: Source;
  id: string;
  /** A bare link or access notice supplies an identity without confirmed topic metadata. */
  isSummaryPlaceholder?: true;
  title: string;
  categoryId?: string;
  category?: string;
  url: string;
  createdAt: string;
  lastReplyAt?: string;
  displayTimeText?: string;
  replyCount?: number;
  /** Highest reply floor confirmed for the whole topic, never a partial window's maximum. */
  replyWatermark?: number;
  viewCount?: number;
  excerpt?: string;
  accessRequirement?: AccessRequirement;
  duplicateSources?: string[];
  tags?: string[];
  canCreatePost?: boolean;
  closed?: boolean;
  archived?: boolean;
  pinned?: boolean;
  solved?: boolean;
  acceptedAnswerFloor?: number;
  slowModeSeconds?: number;
  isAiGenerated?: boolean;
  siteExtension?: SiteExtension;
  reading?: DiscourseTopicReading;
  isPrivateMessage?: boolean;
  privateMessageScope?: { identityKey: string; sessionEpoch: number };
}

export interface DiscourseTopicReading {
  topicId: string;
  lastReadPostNumber?: number | null;
  highestPostNumber?: number;
  unreadPosts?: number;
  readPostNumbers?: number[];
}

export interface ReadingAnchor {
  floor: number;
  revision?: string;
  rowKey?: string;
  offset?: number;
}

export interface ReactionSummary {
  id: string;
  count: number;
}

export type CurrentUserReaction = { id: string; canUndo: boolean };

export type DiscourseBoost = {
  id: number;
  user: UserReference;
  content: ({ text: string } | { emoji: string; imageUrl: string })[];
  canDelete: boolean;
};

interface QuotedAuthorReference {
  avatar?: string;
  label: string;
  username?: string;
}

export interface QuotedPostReference {
  source: Source;
  topicId: string;
  postNumber: number;
}

export interface QuotedPostMetadata {
  reference: QuotedPostReference;
  occurrence?: number;
  author?: QuotedAuthorReference;
  preview?: string;
  topicTitle?: string;
  topicUrl?: string;
}

export interface ReplyTargetAuthor {
  name: string;
  id?: string;
  username?: string;
  url?: string;
}

interface ReplyTarget {
  floor?: number;
  author?: ReplyTargetAuthor;
}

export interface NodeSeekReplySearchCursor {
  topicId: string;
  commentId: number;
  nextPage: number;
  lastPage: number;
  seedPage: number;
}

export interface ReplyLocationTarget {
  commentId?: number;
  nodeSeekScan?: NodeSeekReplySearchCursor;
  floor?: number;
  pageHint?: number;
  expectedAuthorUsername?: string;
  /** Only an implicit reading resume may choose a neighbouring surviving post. */
  readingResume?: boolean;
}

export type TopicLocationTarget = { kind: 'opening' } | { kind: 'reply'; target: ReplyLocationTarget };

export type ReplyOrder = 'oldest' | 'newest';

type ReplyCompleteness = 'complete' | 'partial';

export type PreparedForumContent<ContentPlan = unknown> = {
  contentHtml: string;
  contentPlan: ContentPlan;
  contentPlanKey: string;
  topicId?: string;
};

export type ReplyWindowPosition =
  | { kind: 'start' }
  | { kind: 'cursor'; page: number; offset: number | null; endOffset?: number; requireComplete?: true }
  | { kind: 'target'; target: ReplyLocationTarget };

interface PostBody {
  contentHtml: string;
  preparedContent?: PreparedForumContent;
  polls?: TopicPoll[];
}

export interface ReplyBody extends PostBody {
  contentMarkdown?: string;
  quotedPosts?: QuotedPostMetadata[];
}

interface ForumPost {
  policy?: DiscoursePostPolicy;
  commentId?: number;
  canEdit?: boolean;
  upvoteCount?: number;
  likeCount?: number;
  dislikeCount?: number;
  upvoted?: boolean;
  liked?: boolean;
  disliked?: boolean;
  canLike?: boolean;
  bookmarkId?: number;
  bookmarked?: boolean;
  reactionSummary?: ReactionSummary[];
  currentUserReaction?: CurrentUserReaction | null;
}

export interface Reply extends PostAuthor, ForumPost, ReplyBody {
  postType?: 1 | 2 | 3 | 4;
  createdAt: string;
  floor?: number;
  serverRead?: boolean;
  /** Source conflict remains readable; a floor conflict does not invalidate a unique comment ID. */
  replyLocationConflict?: 'identity' | 'floor';
  canDelete?: boolean;
  deletePath?: string;
  yaohuoDeleteViewerId?: string;
  yaohuoDeleteQuote?: { userId: string; money: number; experience: number; currency: string; attachments: number };
  isOp?: boolean;
  hot?: boolean;
  pinned?: boolean;
  signatureHtml?: string;
  preparedSignature?: PreparedForumContent;
  replyTarget?: ReplyTarget;
  thanksCount?: number;
  acceptedAnswer?: boolean;
  wiki?: boolean;
  hidden?: boolean;
  folded?: boolean;
  systemAction?: boolean;
  actionCode?: string;
  siteExtension?: SiteExtension;
}

export interface UserReplyActivity {
  source: Source;
  id: string;
  topicId: string;
  topicTitle: string;
  topicUrl: string;
  url: string;
  categoryId?: string;
  category?: string;
  author?: string;
  authorId?: string;
  authorAvatar?: string;
  authorUrl?: string;
  createdAt?: string;
  displayTimeText?: string;
  floor?: number;
  excerpt?: string;
}

export interface Category {
  source: Source;
  id: string;
  name: string;
  slug?: string;
  parentId?: string;
  parentSlug?: string;
  topicCount?: number;
  readRestricted?: boolean;
}

export interface DiscourseTagOption {
  name: string;
  topicCount?: number;
}

export interface DiscourseUserOption {
  id: string;
  username: string;
  displayName?: string;
  avatar?: string;
}

export interface TopicPollOption {
  id: string;
  label: string;
  count?: number;
  selected?: boolean;
}

export interface TopicPoll {
  /** Account identified by the site on this poll's result page. */
  viewerId?: string;
  restrictedGroups?: string[];
  id?: string;
  ownerId?: string;
  name?: string;
  postId?: string;
  type?: string;
  title?: string;
  multiple?: boolean;
  voted?: boolean;
  closed?: boolean;
  public?: boolean;
  readonly?: boolean;
  participantCount?: number;
  min?: number;
  max?: number;
  options: TopicPollOption[];
}

export type YaohuoTopicPage = {
  mode: 'manage' | 'edit';
  topicId: string;
  categoryId: string;
  page: string;
};

export interface TopicDetail extends Topic, ForumPost, PostBody {
  yaohuoManagement?: YaohuoTopicPage;
  editHistory?: { author: string; authorId: string; time: string }[];
  postType?: Reply['postType'];
  mediaReferrer?: MediaReferrerContext;
  replies: Reply[];
  /** Optional reads still needed for this opening, scoped to the topic query. */
  pendingOpening?: { source: 'yaohuo'; id: string; title: string } | { source: 'nodeseek'; pollIds: string[] };
  /** Vote links in this NodeSeek page whose data belongs to the first replies query. */
  nodeSeekReplyPollIds?: string[];
  replyCompleteness?: ReplyCompleteness;
  currentUser?: UserProfile;
  replyHasMore?: boolean;
  replyNextPage?: number | null;
  replyNextOffset?: number | null;
  replyPreview?: RepliesResponse['preview'];
  collectionCount?: number;
  collected?: boolean;
}

interface UserReferenceBase {
  source: Source;
  displayName?: string;
  avatar?: string;
  url: string;
}

export type UserReference = UserReferenceBase & ({ id: string; username?: string } | { id?: string; username: string });

export interface UserIdentity extends UserReferenceBase {
  id: string;
  username: string;
  levelLabel?: string;
}

export type UserActivityTab = 'topics' | 'replies';

// Local read interfaces: existing canonical profile fields, without activity placeholders.
export interface UserDetails extends UserIdentity {
  bio?: string;
  joinedAt?: string;
  topicCount?: number;
  replyCount?: number;
  postCount?: number;
  daysVisited?: number;
  topicsEntered?: number;
  postsReadCount?: number;
  timeRead?: number;
  likesGiven?: number;
  likesReceived?: number;
}

export type UserActivityPage<Item> = { items: Item[]; nextCursor: string | null };
export type UserTopicsPage = UserActivityPage<Topic>;
export type UserRepliesPage = UserActivityPage<UserReplyActivity>;

// Account and follow snapshots do not carry live pagination state.
export interface UserProfile extends UserDetails {
  topics: Topic[];
  replies?: UserReplyActivity[];
}

export type FeedSourcePosition = {
  source: Source;
  buffer: Topic[];
  continuation?: PagePosition;
  manualContinuation?: true;
};

export type AggregateFeedCursor = {
  kind: 'aggregate';
  binding: string;
  states: readonly FeedSourcePosition[];
  pinnedKeys: readonly string[];
};

// Only provider cursors cross a transport boundary. Local feed positions retain the unread rows.
export type FeedCursor =
  | string
  | AggregateFeedCursor
  | { kind: 'remainder'; binding: string; page: number; items: Topic[]; next?: PagePosition };

export interface FeedResponse<Cursor = FeedCursor> {
  items: Topic[];
  carouselTopics?: Topic[];
  topicUpdates?: Topic[];
  errors: SourceErrors;
  validSources?: Source[];
  hasMore?: boolean;
  manualContinuation?: true;
  nextPage?: number | null;
  nextCursor?: Cursor | null;
}

export interface RepliesResponse {
  isPrivateMessage?: boolean;
  reading?: DiscourseTopicReading;
  nodeSeekPendingPollIds?: string[];
  items: Reply[];
  completeness?: ReplyCompleteness;
  /** Edge that must reload this sparse embedded window before paging past it. */
  preview?: {
    edge: 'start' | 'end';
    /** Already visible anchor rows beyond the first indexed page. */
    beyond?: { commentId: number; offset: number }[];
  };
  currentPage?: number;
  currentOffset?: number | null;
  /** Exclusive end of the chronological stream interval, including deleted slots. */
  streamEndOffset?: number;
  previousPage?: number | null;
  previousOffset?: number | null;
  hasMore: boolean;
  nextPage: number | null;
  nextOffset?: number | null;
  totalCount?: number;
  replyWatermark?: number;
}

export interface CategoriesResponse {
  items: Category[];
  errors: SourceErrors;
}

export interface SearchTopic extends Topic {
  matchedReplyAuthor?: Pick<Topic, 'author' | 'authorAvatar'>;
}

export type LinuxDoSearchContinuation = {
  page: number;
  offset: number;
  bufferedPage?: { rawItems: (SearchTopic | null)[]; hasMore: boolean };
};

export interface SearchResponse {
  items: SearchTopic[];
  errors: SourceErrors;
  /** The source confirmed zero matches on the first page before local filtering. */
  noMatches?: true;
  hasMore?: boolean;
  nextPage?: number | null;
  nextCursor?: string | null;
  timedOut?: true;
  continuation?: LinuxDoSearchContinuation;
}
