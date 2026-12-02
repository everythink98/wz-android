import type { NodeSeekReplySearchCursor, Topic } from './models';
export type { NodeSeekReplySearchCursor } from './models';

export class NodeSeekReplySearchIncomplete extends Error {
  constructor(readonly cursor: NodeSeekReplySearchCursor) {
    super('已查找部分页面，继续查找可读取下一批回复。');
  }
}

export class NodeSeekNotificationSearchIncomplete extends NodeSeekReplySearchIncomplete {
  constructor(
    cursor: NodeSeekReplySearchCursor,
    readonly topic: Topic,
    readonly itemId: string,
    readonly identityKey: string
  ) {
    super(cursor);
  }
}
