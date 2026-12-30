import { describe, expect, it } from 'vitest';
import { FORUM_BOUNDED_INLINE_IMAGE_ATTRIBUTE } from '@/domain/forum/forumContentMedia';

import { inlineForumImageAlignmentStyle, inlineForumImageDisplaySize } from './inlineMedia';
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
function xhjSticker(id: string, format = 'png') {
  return {
    class: 'sticker',
    alt: 'xhj' + id,
    src: 'https://www.nodeseek.com/static/image/sticker/xhj/' + id + '.' + format
  };
}

describe('inline media layout', () => {
  it('centers a Fabric image attachment in the text line', () => {
    expect(inlineForumImageAlignmentStyle(joy, inlineForumImageDisplaySize(joy), 1, 26)).toEqual({
      transform: [{ translateY: 3 }]
    });
    const large = { class: 'sticker', src: 'https://cdn.example.com/sticker.png', width: '48', height: '48' };
    expect(inlineForumImageAlignmentStyle(large, inlineForumImageDisplaySize(large), 1, 26)).toEqual({});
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
  it.each([
    ['4096', '1', 64, 1],
    ['1', '4096', 1, 64]
  ] as const)('keeps a visible edge for an inline sticker sized %s by %s', (width, height, w, h) => {
    const image = { class: 'sticker', src: sticker.src, width, height };
    expect(inlineForumImageDisplaySize(image)).toEqual({ width: w, height: h });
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
});
