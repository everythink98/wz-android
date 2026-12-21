export type ReplyWriteReceipt =
  | {
      kind: 'confirmed';
      postId?: number;
      target?: { floor: number; commentId?: number; pageHint?: number };
      message?: string;
    }
  | { kind: 'enqueued'; message: string }
  | { kind: 'rejected'; message: string }
  | { kind: 'unconfirmed'; message: string };
