import { describe, expect, it } from 'vitest';
import { FORUM_BOUNDED_INLINE_IMAGE_ATTRIBUTE } from '@/domain/forum/forumContentMedia';

import {
  inlineForumImageAlignmentStyle,
  inlineForumImageAttachmentSize,
  inlineForumImageDisplaySize
} from './inlineMedia';
const joy = {
  class: 'emoji',
  src: 'https://cdn.ldstatic.com/images/emoji/twemoji/joy.png?v=15',
  alt: ':joy:',
  title: ':joy:',
  width: '20',
  height: '20'
};
const sticker = { class: 'sticker', alt: 'ac01', src: 'https://www.nodeseek.com/static/image/sticker/ac/01.png' };
const stickerRow = { ...sticker, 'data-forum-sticker-row': 'true' };
const xhj = { alt: 'xhj032', src: 'https://cdn.example.com/xhj032.png' };

describe('inline media layout', () => {
  it('uses the source dimensions for small forum emoji display', () => {
    expect(inlineForumImageDisplaySize(joy)).toEqual({ width: 20, height: 20 });
  });

  it('centers a Fabric image attachment in the text line', () => {
    expect(inlineForumImageAlignmentStyle(joy, 1, 26)).toEqual({ transform: [{ translateY: 3 }] });
    const large = { class: 'sticker', src: 'https://cdn.example.com/sticker.png', width: '48', height: '48' };
    expect(inlineForumImageAlignmentStyle(large, 1, 26)).toEqual({});
  });

  it('gives inline text real horizontal attachment space without changing alignment', () => {
    expect(inlineForumImageAttachmentSize(joy)).toEqual({ height: 20, width: 24 });
    expect(inlineForumImageAlignmentStyle(joy, 1, 26)).toEqual({ transform: [{ translateY: 3 }] });
  });

  it('keeps ordinary flow images at natural size independent of reader font scale', () => {
    const attributes = { src: 'https://pic.example.com/reply.gif' };
    const small = { width: 30, height: 30 };
    expect(inlineForumImageDisplaySize(attributes, 1.6, 320, small)).toEqual({ width: 30, height: 30 });
    expect(inlineForumImageAttachmentSize(attributes, 1.6, 320, small)).toEqual({ width: 34, height: 30 });
    expect(inlineForumImageDisplaySize(attributes, 1.6, 320, { width: 800, height: 400 })).toEqual({
      width: 316,
      height: 158
    });
  });

  it('caps trusted bounded assets without font scaling or dimension guesses', () => {
    const attributes = {
      [FORUM_BOUNDED_INLINE_IMAGE_ATTRIBUTE]: 'true',
      src: 'https://forum.example/face/wave.gif'
    };

    expect(inlineForumImageDisplaySize(attributes, 1.6, 320, { width: 100, height: 100 })).toEqual({
      width: 100,
      height: 100
    });
    expect(inlineForumImageDisplaySize(attributes, 1.6, 320, { width: 60, height: 30 })).toEqual({
      width: 60,
      height: 30
    });
    expect(inlineForumImageDisplaySize(attributes, 1.6, 320, { width: 800, height: 400 })).toEqual({
      width: 100,
      height: 50
    });
    expect(inlineForumImageDisplaySize(attributes, 1.6, 320, { width: 200, height: 800 })).toEqual({
      width: 25,
      height: 100
    });
    expect(
      inlineForumImageDisplaySize({ ...attributes, height: '40', width: '80' }, 1.6, 320, {
        width: 800,
        height: 400
      })
    ).toEqual({ width: 80, height: 40 });
  });

  it('leaves breathing room after an inline quote avatar', () => {
    expect(
      inlineForumImageAlignmentStyle(
        {
          class: 'avatar',
          src: 'https://cdn.ldstatic.com/user_avatar/linux.do/alice/48/1.png',
          width: '24',
          height: '24'
        },
        1,
        26
      )
    ).toEqual({ marginRight: 6, transform: [{ translateY: 1 }] });
  });
  it('uses a readable inline size for xhj sticker images without explicit dimensions', () => {
    expect(inlineForumImageDisplaySize(xhj)).toEqual({ width: 48, height: 48 });
  });

  it('uses known NodeSeek sticker source dimensions when source omits dimensions', () => {
    expect(inlineForumImageDisplaySize(sticker)).toEqual({ width: 64, height: 55 });
  });

  it('uses a neutral placeholder instead of guessing one size for every xhj sticker', () => {
    expect(
      inlineForumImageDisplaySize({
        class: 'sticker',
        alt: 'xhj001',
        src: 'https://www.nodeseek.com/static/image/sticker/xhj/001.png'
      })
    ).toEqual({ width: 48, height: 48 });
  });

  it('keeps inline sticker source dimensions when they are already readable', () => {
    expect(inlineForumImageDisplaySize({ ...sticker, width: '30', height: '26' })).toEqual({ width: 30, height: 26 });
  });
  it.each([
    ['4096', '1', { width: 64, height: 1 }],
    ['1', '4096', { width: 1, height: 64 }]
  ])('keeps a visible edge for an inline sticker sized %s by %s', (width, height, expected) => {
    expect(
      inlineForumImageDisplaySize({
        class: 'sticker',
        src: 'https://www.nodeseek.com/static/image/sticker/ac/01.png',
        width: String(width),
        height: String(height)
      })
    ).toEqual(expected);
  });

  it('caps inline NodeSeek xhj sticker source dimensions without treating them as emoji', () => {
    const large = { ...xhj, title: 'xhj032', width: '120', height: '99' };
    expect(inlineForumImageDisplaySize(large)).toEqual({ width: 64, height: 53 });
  });

  it('uses NodeSeek sticker source dimensions as the fallback row size', () => {
    expect(inlineForumImageDisplaySize(stickerRow)).toEqual({ width: 150, height: 130 });
    for (const [pack, id] of [
      ['emoji', '35'],
      ['duck', '01']
    ]) {
      const src = `https://www.nodeseek.com/static/image/sticker/${pack}/${id}.png`;
      expect(inlineForumImageDisplaySize({ ...stickerRow, alt: pack + id, src })).toEqual({ width: 100, height: 100 });
    }
  });

  it('scales sticker rows down to the app content width while preserving aspect ratio', () => {
    expect(inlineForumImageDisplaySize(stickerRow, 1, 180)).toEqual({ width: 99, height: 86 });
  });

  it('does not scale sticker rows with the reader font size', () => {
    expect(inlineForumImageDisplaySize(stickerRow, 1.6, 320)).toEqual({ width: 100, height: 87 });
  });

  it('keeps decoded sticker dimensions within 100dp after reader font scaling', () => {
    expect(
      inlineForumImageDisplaySize(
        {
          class: 'sticker',
          alt: 'xhj015',
          src: 'https://www.nodeseek.com/static/image/sticker/xhj/015.gif'
        },
        1.3,
        320,
        { width: 82, height: 82 }
      )
    ).toEqual({ width: 100, height: 100 });
  });

  it('fills one missing sticker axis from the decoded aspect ratio', () => {
    const attributes = {
      class: 'sticker',
      alt: 'xhj003',
      src: 'https://www.nodeseek.com/static/image/sticker/xhj/003.png'
    };

    const decoded = { width: 57, height: 48 };
    for (const axis of [{ width: '57' }, { height: '48' }]) {
      expect(inlineForumImageDisplaySize({ ...attributes, ...axis }, 1, 320, decoded)).toEqual({
        width: 57,
        height: 48
      });
    }
  });

  it('keeps small standalone sticker row source dimensions instead of enlarging them', () => {
    expect(inlineForumImageDisplaySize({ ...stickerRow, width: '30', height: '26' })).toEqual({
      width: 30,
      height: 26
    });
  });

  it('uses explicit sticker row dimensions when content width is unknown', () => {
    expect(inlineForumImageDisplaySize({ ...stickerRow, width: '120', height: '99' })).toEqual({
      width: 120,
      height: 99
    });
  });

  it('caps generic forum emoji near text size when source dimensions are large', () => {
    expect(
      inlineForumImageDisplaySize({
        class: 'emoji',
        alt: ':party:',
        title: ':party:',
        src: 'https://cdn.example.com/emoji/party.png',
        width: '64',
        height: '64'
      })
    ).toEqual({ width: 24, height: 24 });
  });
});
