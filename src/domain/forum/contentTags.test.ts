import { describe, expect, it } from 'vitest';
import { FORUM_CONTENT_PLACEHOLDER_TAGS, FORUM_NODESEEK_STARDUST_TAG } from './contentTags';
import {
  FORUM_INLINE_MEDIA_LINE_TAG,
  FORUM_STICKER_ROW_TAG,
  FORUM_STICKER_TAG,
  INLINE_FORUM_IMAGE_TAG
} from './forumContentMedia';
import {
  FORUM_AUDIO_TAG,
  FORUM_LINK_CARD_TAG,
  FORUM_MATH_BLOCK_TAG,
  FORUM_MATH_INLINE_TAG,
  FORUM_TERMINAL_REPORT_TAG,
  FORUM_TERMINAL_TAB_TAG,
  FORUM_VIDEO_STICKER_TAG,
  FORUM_VIDEO_TAG
} from './html';
import { FORUM_REPLY_REFERENCE_TAG } from './topicContentHtml';

describe('canonical forum content placeholder tags', () => {
  it('defines unique lowercase forum-* placeholder tag names across all content domains', () => {
    const values = Object.values(FORUM_CONTENT_PLACEHOLDER_TAGS);
    expect(new Set(values).size).toBe(values.length);
    for (const tag of values) {
      expect(tag).toMatch(/^forum-[a-z]+(?:-[a-z]+)*$/);
    }
  });

  it('stays consistent with re-exported domain modules', () => {
    expect(FORUM_AUDIO_TAG).toBe(FORUM_CONTENT_PLACEHOLDER_TAGS.audio);
    expect(FORUM_VIDEO_TAG).toBe(FORUM_CONTENT_PLACEHOLDER_TAGS.video);
    expect(FORUM_VIDEO_STICKER_TAG).toBe(FORUM_CONTENT_PLACEHOLDER_TAGS.videoSticker);
    expect(FORUM_LINK_CARD_TAG).toBe(FORUM_CONTENT_PLACEHOLDER_TAGS.linkCard);
    expect(FORUM_MATH_BLOCK_TAG).toBe(FORUM_CONTENT_PLACEHOLDER_TAGS.mathBlock);
    expect(FORUM_MATH_INLINE_TAG).toBe(FORUM_CONTENT_PLACEHOLDER_TAGS.mathInline);
    expect(FORUM_TERMINAL_REPORT_TAG).toBe(FORUM_CONTENT_PLACEHOLDER_TAGS.terminalReport);
    expect(FORUM_TERMINAL_TAB_TAG).toBe(FORUM_CONTENT_PLACEHOLDER_TAGS.terminalTab);
    expect(INLINE_FORUM_IMAGE_TAG).toBe(FORUM_CONTENT_PLACEHOLDER_TAGS.inlineImage);
    expect(FORUM_INLINE_MEDIA_LINE_TAG).toBe(FORUM_CONTENT_PLACEHOLDER_TAGS.inlineMediaLine);
    expect(FORUM_STICKER_TAG).toBe(FORUM_CONTENT_PLACEHOLDER_TAGS.sticker);
    expect(FORUM_STICKER_ROW_TAG).toBe(FORUM_CONTENT_PLACEHOLDER_TAGS.stickerRow);
    expect(FORUM_REPLY_REFERENCE_TAG).toBe(FORUM_CONTENT_PLACEHOLDER_TAGS.replyReference);
    expect(FORUM_NODESEEK_STARDUST_TAG).toBe('forum-nodeseek-stardust');
  });
});
