export const FORUM_AUDIO_TAG = 'forum-audio';
export const FORUM_VIDEO_TAG = 'forum-video';
export const FORUM_VIDEO_STICKER_TAG = 'forum-video-sticker';
export const FORUM_LINK_CARD_TAG = 'forum-link-card';
export const FORUM_MATH_BLOCK_TAG = 'forum-math-block';
export const FORUM_MATH_INLINE_TAG = 'forum-math-inline';
export const FORUM_TERMINAL_REPORT_TAG = 'forum-terminal-report';
export const FORUM_TERMINAL_TAB_TAG = 'forum-terminal-tab';
export const FORUM_TERMINAL_CODE_TAG = 'forum-terminal-code';
export const FORUM_DISCOURSE_POLL_TAG = 'forum-discourse-poll';
export const FORUM_NODESEEK_POLL_TAG = 'forum-nodeseek-poll';
export const FORUM_NODESEEK_STARDUST_TAG = 'forum-nodeseek-stardust';
export const FORUM_INLINE_IMAGE_TAG = 'forum-inline-image';
export const FORUM_INLINE_MEDIA_LINE_TAG = 'forum-inline-media-line';
export const FORUM_STICKER_TAG = 'forum-sticker';
export const FORUM_STICKER_ROW_TAG = 'forum-sticker-row';
export const FORUM_REPLY_REFERENCE_TAG = 'forum-reply-reference';
export const FORUM_SHARE_EMBED_TAG = 'forum-share-embed';

export const FORUM_CONTENT_PLACEHOLDER_TAGS = {
  audio: FORUM_AUDIO_TAG,
  video: FORUM_VIDEO_TAG,
  videoSticker: FORUM_VIDEO_STICKER_TAG,
  linkCard: FORUM_LINK_CARD_TAG,
  mathBlock: FORUM_MATH_BLOCK_TAG,
  mathInline: FORUM_MATH_INLINE_TAG,
  terminalReport: FORUM_TERMINAL_REPORT_TAG,
  terminalTab: FORUM_TERMINAL_TAB_TAG,
  terminalCode: FORUM_TERMINAL_CODE_TAG,
  discoursePoll: FORUM_DISCOURSE_POLL_TAG,
  nodeSeekPoll: FORUM_NODESEEK_POLL_TAG,
  nodeSeekStardust: FORUM_NODESEEK_STARDUST_TAG,
  inlineImage: FORUM_INLINE_IMAGE_TAG,
  inlineMediaLine: FORUM_INLINE_MEDIA_LINE_TAG,
  sticker: FORUM_STICKER_TAG,
  stickerRow: FORUM_STICKER_ROW_TAG,
  replyReference: FORUM_REPLY_REFERENCE_TAG,
  shareEmbed: FORUM_SHARE_EMBED_TAG
} as const;

export type ForumContentPlaceholderTag =
  (typeof FORUM_CONTENT_PLACEHOLDER_TAGS)[keyof typeof FORUM_CONTENT_PLACEHOLDER_TAGS];
