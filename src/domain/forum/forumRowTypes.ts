import { type ForumTableGrid } from './forumTableGrid';
import { type DiscourseCalloutType } from './callouts';
import type {
  PreparedForumContent,
  QuotedPostMetadata,
  RepliesResponse,
  Reply,
  Source,
  TopicDetail,
  TopicPoll
} from './models';
import { type MediaReferrerPolicy } from './mediaReferrer';
import { type ForumImagePreviewDescriptor } from './forumContentMedia';
type ForumContentCompileRole = 'accepted-answer' | 'opening' | 'quoted-reply' | 'reply' | 'signature';
export type ForumContentMaterializationBudget = {
  readonly metrics: NodeMetrics | null;
  readonly regionCount: number;
};
export type ForumContentPart = 'only' | 'first' | 'middle' | 'last';
export type ForumProseTag = 'p' | 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6' | 'hr';
export type ForumContentAncestorFrameSeed = {
  readonly semanticId: string;
} & (
  | {
      readonly kind: 'blockquote';
    }
  | {
      readonly kind: 'callout';
      readonly calloutType: DiscourseCalloutType;
      readonly defaultExpanded: boolean;
    }
  | {
      readonly kind: 'details';
      readonly defaultExpanded: boolean;
    }
  | {
      readonly kind: 'list';
      readonly ordered: boolean;
      readonly start?: number;
    }
  | {
      readonly kind: 'listItem';
      readonly marker?: number;
    }
  | {
      readonly defaultTabId: string;
      readonly kind: 'terminalTab';
      readonly reportSemanticId: string;
      readonly imagePanel?: true;
      readonly singleTerminalBlock?: true;
      readonly tabId: string;
    }
);
export type ForumContentAncestorFrame = ForumContentAncestorFrameSeed & {
  readonly part: ForumContentPart;
};
export type ForumCodeTextStyle = {
  backgroundColor?: string;
  color?: string;
  fontStyle?: 'italic' | 'normal';
  fontWeight?: '100' | '200' | '300' | '400' | '500' | '600' | '700' | '800' | '900' | 'bold' | 'normal';
  textDecorationLine?: 'line-through' | 'none' | 'underline' | 'underline line-through';
};
export type ForumCodeTextRun = {
  readonly style?: ForumCodeTextStyle;
  readonly text: string;
};
export type ForumSemanticRowBase = {
  readonly ancestorFrames: readonly ForumContentAncestorFrame[];
  readonly expandedHtml?: string | null;
  readonly keySuffix: string;
  readonly networkMediaCount: number;
  readonly part: ForumContentPart;
  readonly segmentIndex: number;
  readonly selectionToken: string;
  readonly semanticId: string;
};
type ForumHtmlSemanticRowBase = ForumSemanticRowBase & {
  readonly html: string;
  readonly inlineImages?: number;
};
type ForumRow<Poll> =
  | (ForumSemanticRowBase & {
      readonly slides: readonly [string, ...string[]];
      readonly type: 'imageGallery';
    })
  | (ForumHtmlSemanticRowBase & {
      readonly type: 'richText';
      readonly mediaOnly?: true;
      readonly prosePart?: Exclude<ForumContentPart, 'only'>;
      readonly previousSiblingTag?: ForumProseTag;
    })
  | (ForumHtmlSemanticRowBase & {
      readonly columns: number;
      readonly cellPositions: ForumTableGrid;
      readonly type: 'table';
    })
  | (ForumHtmlSemanticRowBase & {
      poster?: string;
      referrerPolicy?: MediaReferrerPolicy;
      src: string;
      type: 'video';
      contentType?: 'hls';
    })
  | (ForumSemanticRowBase & {
      readonly runs: readonly ForumCodeTextRun[];
      readonly text: string;
      readonly type: 'codeBlock';
      readonly variant?: 'terminal';
    })
  | (ForumSemanticRowBase & {
      readonly calloutType?: DiscourseCalloutType;
      readonly defaultExpanded: boolean;
      readonly disclosureKind: 'callout' | 'details';
      readonly hasBody: boolean;
      readonly titleHtml?: string;
      readonly titleLabel: string;
      readonly type: 'disclosureHeader';
    })
  | (ForumSemanticRowBase & {
      readonly defaultTabId: string;
      readonly tabs: readonly {
        readonly id: string;
        readonly title: string;
      }[];
      readonly type: 'terminalReportHeader';
    })
  | (ForumSemanticRowBase &
      Poll & {
        readonly type: 'poll';
        readonly includedInHeading?: true;
      })
  | (ForumSemanticRowBase & {
      readonly quote: QuotedPostMetadata;
      readonly type: 'quote';
    });
type ForumContent<Row> = {
  materializationBudget: ForumContentMaterializationBudget;
  previewImages: readonly ForumImagePreviewDescriptor[];
  rows: readonly Row[];
};
export type LayoutRow = ForumRow<{
  readonly pollIndex: number;
}>;
export type ForumContentLayout = ForumContent<LayoutRow>;
export type CompiledForumContentRow = ForumRow<{
  readonly poll: TopicPoll;
}>;
export type CompiledForumContent = ForumContent<CompiledForumContentRow>;
export type PreparedReply = Reply & {
  preparedContent: PreparedForumContent<ForumContentLayout>;
  preparedSignature?: PreparedForumContent<ForumContentLayout>;
};
export type PreparedTopicDetail = TopicDetail & {
  preparedContent: PreparedForumContent<ForumContentLayout>;
  replies: PreparedReply[];
};
export type PreparedRepliesResponse = RepliesResponse & {
  items: PreparedReply[];
};
export const forumRowLimits = {
  depth: 64,
  nodes: 80,
  media: 4,
  text: 12000,
  markup: 16384,
  frames: 16384,
  breakAfter: 2200
};

type FragmentMetrics = {
  domNodes: number;
  inlineImages: number;
  mediaSlots: number;
  serializedChars: number;
  textChars: number;
};
export type NodeMetrics = FragmentMetrics & {
  elementDepth: number;
};
export type ForumContentCompileOptions = {
  polls?: readonly TopicPoll[];
  role: ForumContentCompileRole;
  source: Source;
  topicId?: string;
};
