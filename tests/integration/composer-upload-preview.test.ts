// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, onTestFinished, vi } from 'vitest';
import { discourseImageUrlFromUploadResponse } from '@/sources/discourse/actionRequest';
import { replyImageMarkupForSource } from '@/sources/imageUpload';
import { TEST_THEME } from '../helpers/editorRuntime';
import type { ComposerHostMessage } from '@/ui/composer/structuredComposerBridge';
import { ComposerEditorRuntime } from '@/ui/composer/editorRuntime';
import { resolveLinuxDoUpload } from '@/sources/linuxdo/uploadUrls';

it('carries an upload response through Markdown to the real Composer image view', async () => {
  const markdown = replyImageMarkupForSource(
    'linuxdo',
    discourseImageUrlFromUploadResponse({ short_url: 'upload://abc123.png' }, 'https://linux.do', 'linux.do'),
    'photo'
  );
  const host = document.createElement('div');
  onTestFinished(() => {
    host.remove();
    vi.unstubAllGlobals();
  });
  const postMessage = vi.fn<(message: string) => void>();
  const messages = () => postMessage.mock.calls.map(([raw]) => JSON.parse(raw));
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ReactNativeWebView', { postMessage });
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    }
  );
  document.body.append(host);
  const root = createRoot(host);
  const send = async (message: ComposerHostMessage) =>
    act(async () => {
      window.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) }));
    });
  try {
    await act(async () => root.render(createElement(ComposerEditorRuntime)));
    await send({
      type: 'INIT',
      payload: {
        site: 'linuxdo',
        intentKind: 'reply',
        markdown,
        pendingNodeSeekPolls: [],
        mode: 'rich',
        discourseEmoji: [],
        theme: TEST_THEME
      }
    });
    const requests = messages().filter((event) => event.payload?.action === 'resolve-linuxdo-upload');
    expect(requests).toHaveLength(1);
    const [lookup] = requests;
    expect(lookup).toMatchObject({
      type: 'REQUEST_HOST_ACTION',
      payload: { requestId: expect.any(String), data: { shortUrl: 'upload://abc123.png' } }
    });
    const fetcher = vi.fn(async (input: string, init?: RequestInit) => {
      if (input.endsWith('/session/csrf')) return Response.json({ csrf: 'test-csrf' });
      expect(input).toBe('https://linux.do/uploads/lookup-urls');
      expect(JSON.parse(String(init?.body))).toEqual({ short_urls: ['upload://abc123.png'] });
      return Response.json([
        { short_url: 'upload://other.png', url: 'https://cdn3.ldstatic.com/original/other.png' },
        { short_url: 'upload://abc123.png', url: 'https://cdn3.ldstatic.com/original/example.png' }
      ]);
    });
    const url = await resolveLinuxDoUpload({
      shortUrl: lookup.payload.data.shortUrl,
      fetcher,
      userAgent: 'test-agent'
    });
    await send({
      type: 'COMMAND',
      payload: { name: 'host-action-result', requestId: lookup.payload.requestId, result: { url } }
    });
    expect(host.querySelector<HTMLImageElement>('img[alt="photo"]')?.src).toBe(
      'https://cdn3.ldstatic.com/original/example.png'
    );
    await send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'preview' } });
    const snapshot = messages().findLast((event) => event.type === 'SNAPSHOT' && event.payload.requestId === 'preview');
    expect(snapshot?.payload.snapshot.markdown.trim()).toBe(markdown);
  } finally {
    await act(async () => root.unmount());
  }
});

it('rejects malformed short URLs and unsafe or unrelated lookup results', async () => {
  const fetcher = vi.fn();
  await expect(
    resolveLinuxDoUpload({ shortUrl: 'https://other.test/image.png', fetcher, userAgent: '' })
  ).rejects.toThrow('图片短地址');
  expect(fetcher).not.toHaveBeenCalled();
  await expect(lookupResource('javascript:alert(1)')).rejects.toThrow('显示地址');
  await expect(
    lookupResource('https://cdn3.ldstatic.com/original/other.png', 'upload://different.png')
  ).rejects.toThrow('显示地址');
});

function lookupResource(url: string, responseShortUrl = 'upload://abc.png') {
  const fetcher = async (input: string) =>
    Response.json(input.endsWith('/session/csrf') ? { csrf: 'fixture' } : [{ short_url: responseShortUrl, url }]);
  return resolveLinuxDoUpload({ shortUrl: 'upload://abc.png', fetcher, userAgent: '' });
}

it.each(['', '   ', '#only', '?only', '/', 'https://'])(
  'requires an image resource path in the lookup response: %j',
  async (url) => {
    await expect(lookupResource(url)).rejects.toThrow('显示地址');
  }
);

it('resolves a relative resource in an upload lookup against the forum origin', async () => {
  await expect(lookupResource('/uploads/example.png')).resolves.toBe('https://linux.do/uploads/example.png');
});
