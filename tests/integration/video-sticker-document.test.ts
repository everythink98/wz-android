import { JSDOM } from 'jsdom';
import { afterEach, describe, expect, it } from 'vitest';
import {
  videoStickerBrowserHtml,
  VIDEO_STICKER_READY_MESSAGE,
  VIDEO_STICKER_ERROR_MESSAGE,
  VIDEO_STICKER_PROGRESS_MESSAGE
} from '@/features/topic/rendering/videoStickerDocument';

const html = videoStickerBrowserHtml(
  'https://www.nodeseek.com/static/image/sticker/fixture.webm',
  'https://www.nodeseek.com',
  'origin'
);

const documents: JSDOM[] = [];
afterEach(() => {
  for (const document of documents.splice(0)) document.window.close();
});

function runDocument(initialReady = 0) {
  const document = new JSDOM(html, {
    url: 'https://www.nodeseek.com/',
    runScripts: 'outside-only',
    pretendToBeVisual: true
  });
  documents.push(document);
  const page = document.window;
  const video = page.document.querySelector('video');
  if (!video) throw new Error('Production document has no video');
  const messages: string[] = [];
  const frames: FrameRequestCallback[] = [];
  let buffered: [number, number][] = [];
  let ready = initialReady;
  // Only decode readiness/TimeRanges and frame delivery cross the browser boundary.
  Object.defineProperty(video, 'readyState', { get: () => ready });
  Object.defineProperty(video, 'buffered', {
    get: () => ({ length: buffered.length, end: (index: number) => buffered[index]?.[1] ?? Number.NaN })
  });
  video.play = async () => undefined;
  video.pause = () => undefined;
  Object.defineProperty(page, 'ReactNativeWebView', {
    value: {
      postMessage(message: unknown) {
        if (typeof message !== 'string') throw new Error('Non-string bridge message');
        messages.push(message);
      }
    }
  });
  page.requestAnimationFrame = (callback) => {
    frames.push(callback);
    return frames.length;
  };
  // jsdom's outside-only mode does not enforce the document's script policy.
  const script = page.document.querySelector<HTMLScriptElement>('script[nonce]');
  if (!script?.textContent || !script.nonce) throw new Error('Video document has no script with a nonce');
  const policy = page.document.querySelector<HTMLMetaElement>('meta[http-equiv="Content-Security-Policy"]')?.content;
  const scripts = policy
    ?.split(';')
    .map((directive) => directive.trim().split(/\s+/))
    .find(([key]) => key === 'script-src');
  expect(scripts).toEqual(['script-src', `'nonce-${script.nonce}'`]);
  page.eval(script.textContent);
  return {
    messages,
    progress(value: [number, number][], event: 'progress' | 'loadedmetadata' = 'progress') {
      buffered = value;
      video.dispatchEvent(new page.Event(event));
    },
    loaded() {
      ready = 2;
      video.dispatchEvent(new page.Event('loadeddata'));
    },
    error() {
      video.dispatchEvent(new page.Event('error'));
    },
    frame() {
      for (const callback of frames.splice(0)) callback(0);
    }
  };
}

describe('production video sticker document protocol', () => {
  it('claims one two-frame READY across initial readiness and repeated DOM loadeddata events', () => {
    const page = runDocument(2);
    page.progress([[0, 4]]);
    expect(page.messages).toEqual([]);
    page.loaded();
    page.loaded();
    page.progress([[0, 8]]);
    expect(page.messages).toEqual([]);
    page.frame();
    expect(page.messages).toEqual([]);
    page.frame();
    page.frame();
    expect(page.messages).toEqual([VIDEO_STICKER_READY_MESSAGE]);
  });

  it('reports only finite strictly increasing buffered watermarks from metadata and progress events', () => {
    const page = runDocument();
    page.progress([[0, 2]], 'loadedmetadata');
    expect(page.messages).toEqual([`${VIDEO_STICKER_PROGRESS_MESSAGE}:3`]);
    page.progress([[0, 2]]);
    page.progress([[0, 1]]);
    page.progress([[0, Number.NaN]]);
    page.progress([[0, Number.POSITIVE_INFINITY]]);
    page.progress([
      [0, 1],
      [3, 6]
    ]);
    expect(page.messages).toEqual([`${VIDEO_STICKER_PROGRESS_MESSAGE}:3`, `${VIDEO_STICKER_PROGRESS_MESSAGE}:7`]);
  });

  it('keeps a media ERROR independent from a READY that has already claimed its frame callbacks', () => {
    const page = runDocument();
    page.loaded();
    page.error();
    page.error();
    page.frame();
    page.frame();
    expect(page.messages).toEqual([VIDEO_STICKER_ERROR_MESSAGE, VIDEO_STICKER_READY_MESSAGE]);
  });
});
