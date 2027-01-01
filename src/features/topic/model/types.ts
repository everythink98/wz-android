import type { Reply } from '@/domain/forum/models';
import type { ReplyWriteReceipt } from '@/domain/forum/replyReceipt';
import type { WritableSessionTicket } from '@/domain/session/writableSessionGate';

import type { ReplyCommentIdRefreshTarget, ReplyCursorPosition, ReplyDeletion } from './replyPagination';

export type TopicReadRecovery = { owns(): boolean; signal?: AbortSignal };

export type ReplyFilter = 'all' | 'author' | 'images';

export interface ReplyTarget {
  floor: number;
  author?: string;
  authorId?: string;
}

export type ReplyEditSnapshot = Pick<
  Reply,
  'author' | 'authorId' | 'authorUrl' | 'contentHtml' | 'createdAt' | 'floor'
>;

export interface ReplyEditTarget {
  commentId: number;
  floor?: number;
  contentMarkdown: string;
  topicId: string;
  ticket: WritableSessionTicket;
  isPrivateMessage?: boolean;
  cachedReply?: ReplyEditSnapshot;
}

export type ReplyRefreshCommand =
  | { kind: 'manual'; silent?: boolean }
  | { kind: 'partial'; silent?: boolean }
  | {
      kind: 'created';
      createdTarget: Extract<ReplyWriteReceipt, { kind: 'confirmed' }>['target'] | 'latest';
      silent?: boolean;
    }
  | {
      kind: 'edited';
      target: ReplyCommentIdRefreshTarget;
      contentMarkdown: string;
      silent?: boolean;
    }
  | (ReplyDeletion & {
      kind: 'deleted';
      position?: ReplyCursorPosition;
      silent?: boolean;
    });
