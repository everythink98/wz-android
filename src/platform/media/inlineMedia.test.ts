import { describe, expect, it } from 'vitest';
import { FORUM_BOUNDED_INLINE_IMAGE_ATTRIBUTE } from '@/domain/forum/forumContentMedia';

import {
  inlineForumImageAlignmentStyle,
  inlineForumImageAttachmentSize,
  inlineForumImageDisplaySize
} from './inlineMedia';
import { forumBlockImageDisplaySize } from './imageDisplayDimensions';

it('preserves rounded icon dimensions but ignores a cropped thumbnail', () => {
  const size = (width: number, height: number, naturalWidth: number, naturalHeight: number) =>
    forumBlockImageDisplaySize(
      { width: String(width), height: String(height) },
      { width: naturalWidth, height: naturalHeight },
      360
    );
  expect(size(200, 113, 1920, 1080).width).toBe(200);
  expect(size(120, 80, 241, 161).width).toBe(120);
  expect(size(120, 80, 1200, 1600)).toEqual({ width: 360, height: 480 });
  for (const invalid of [0, -1, Number.NaN, Infinity])
    expect(size(120, 80, invalid, invalid)).toEqual({ width: 120, height: 80 });
});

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
function xhjSticker(id: string, format = 'png') {
  return {
    class: 'sticker',
    alt: 'xhj' + id,
    src: 'https://www.nodeseek.com/static/image/sticker/xhj/' + id + '.' + format
  };
}

const xhj = { alt: 'xhj032', src: 'https://cdn.example.com/xhj032.png' };

describe('inline media layout', () => {
  it.each([
    ['small forum emoji', joy, 20, 20],
    ['xhj without dimensions', xhj, 48, 48],
    ['known NodeSeek sticker', sticker, 100, 87],
    ['xhj placeholder', xhjSticker('001'), 48, 48],
    ['readable sticker', { ...sticker, width: '30', height: '26' }, 30, 26],
    ['oversized xhj', { ...xhj, title: 'xhj032', width: '120', height: '99' }, 64, 53],
    [
      'generic large emoji',
      {
        class: 'emoji',
        alt: ':party:',
        title: ':party:',
        src: 'https://cdn.example.com/emoji/party.png',
        width: '64',
        height: '64'
      },
      24,
      24
    ]
  ] as const)('sizes the %s at default scale', (_label, attributes, width, height) => {
    expect(inlineForumImageDisplaySize(attributes)).toEqual({ width, height });
  });

  it('centers a Fabric image attachment in the text line', () => {
    expect(inlineForumImageAlignmentStyle(joy, inlineForumImageDisplaySize(joy), 1, 26)).toEqual({
      transform: [{ translateY: 3 }]
    });
    const large = { class: 'sticker', src: 'https://cdn.example.com/sticker.png', width: '48', height: '48' };
    expect(inlineForumImageAlignmentStyle(large, inlineForumImageDisplaySize(large), 1, 26)).toEqual({});
  });

  it('gives inline text real horizontal attachment space without changing alignment', () => {
    expect(inlineForumImageAttachmentSize(joy)).toEqual({ height: 20, width: 24 });
    expect(inlineForumImageAlignmentStyle(joy, inlineForumImageAttachmentSize(joy), 1, 26)).toEqual({
      transform: [{ translateY: 3 }]
    });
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

  const bounded = { [FORUM_BOUNDED_INLINE_IMAGE_ATTRIBUTE]: 'true', src: 'https://forum.example/face/wave.gif' };
  it.each([
    [100, 100, 100, 100],
    [60, 30, 60, 30],
    [800, 400, 100, 50],
    [200, 800, 25, 100]
  ])('caps a bounded %dx%d image without font scaling', (width, height, displayWidth, displayHeight) => {
    expect(inlineForumImageDisplaySize(bounded, 1.6, 320, { width, height })).toEqual({
      width: displayWidth,
      height: displayHeight
    });
  });
  it('uses explicit bounded dimensions before decoded dimensions', () => {
    const image = { ...bounded, height: '40', width: '80' };
    expect(inlineForumImageDisplaySize(image, 1.6, 320, { width: 800, height: 400 })).toEqual({
      width: 80,
      height: 40
    });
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
        { width: 24, height: 24 },
        1,
        26
      )
    ).toEqual({ marginRight: 6, transform: [{ translateY: 1 }] });
  });
  it.each([
    ['4096', '1', 64, 1],
    ['1', '4096', 1, 64]
  ] as const)('keeps a visible edge for an inline sticker sized %s by %s', (width, height, w, h) => {
    const image = { class: 'sticker', src: sticker.src, width, height };
    expect(inlineForumImageDisplaySize(image)).toEqual({ width: w, height: h });
  });

  it('uses NodeSeek sticker source dimensions as the fallback row size', () => {
    expect(inlineForumImageDisplaySize(stickerRow)).toEqual({ width: 100, height: 87 });
    for (const [pack, id] of [
      ['emoji', '35'],
      ['duck', '01']
    ]) {
      const src = `https://www.nodeseek.com/static/image/sticker/${pack}/${id}.png`;
      expect(inlineForumImageDisplaySize({ ...stickerRow, alt: pack + id, src })).toEqual({ width: 100, height: 100 });
    }
  });

  it.each([
    [1, 180, 99, 86],
    [1.6, 320, 100, 87]
  ])('fits sticker rows at font scale %s and content width %s', (scale, content, width, height) => {
    expect(inlineForumImageDisplaySize(stickerRow, scale, content)).toEqual({ width, height });
  });

  it('keeps decoded sticker dimensions within 100dp after reader font scaling', () => {
    const decoded = { width: 82, height: 82 };
    expect(inlineForumImageDisplaySize(xhjSticker('015', 'gif'), 1.3, 320, decoded)).toEqual({
      width: 100,
      height: 100
    });
  });

  it('fills one missing sticker axis from the decoded aspect ratio', () => {
    const attributes = xhjSticker('003');
    const decoded = { width: 57, height: 48 };
    for (const axis of [{ width: '57' }, { height: '48' }]) {
      expect(inlineForumImageDisplaySize({ ...attributes, ...axis }, 1, 320, decoded)).toEqual({
        width: 57,
        height: 48
      });
    }
  });

  it.each([
    [30, 26],
    [120, 99]
  ])('keeps a %dx%d sticker row at its explicit size without a known width', (width, height) => {
    const attributes = { ...stickerRow, width: String(width), height: String(height) };
    expect(inlineForumImageDisplaySize(attributes)).toEqual({ width, height });
  });
});
