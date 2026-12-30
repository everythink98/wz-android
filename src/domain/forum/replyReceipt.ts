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

// The server owns an enqueued reply even if moderation delays its appearance.
export function replyAccepted(receipt: ReplyWriteReceipt) {
  return receipt.kind === 'confirmed' || receipt.kind === 'enqueued';
}
