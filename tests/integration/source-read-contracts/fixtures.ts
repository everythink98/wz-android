import { sourceValues } from '@/domain/forum/sourceCatalog';
import { confirmedSessionSnapshot, createSessionRuntimeSnapshot } from '../../helpers/accountSessions';
import { unexpectedFetch } from '../../helpers/unexpectedFetch';
import { inactiveReadingDependencies } from '../../helpers/reading';
import { encodeNodeSeekPayload } from '../../helpers/nodeSeekPayload';
import { withResponseUrl } from '../../helpers/jsonResponse';
import { vi } from 'vitest';
import type { SessionSource, Source } from '@/domain/forum/sourceCatalog';
import type { SessionRuntimeSnapshot } from '@/domain/session/writableSessionGate';
import { createReadGateway as createProductionReadGateway } from '@/sources/readGateway';
import type { Fetcher } from '@/platform/network/request';

function publicSessionSnapshot(source: SessionSource): SessionRuntimeSnapshot {
  return createSessionRuntimeSnapshot(source, { identityTrust: 'none', sessionEpoch: 0 });
}

export function createReadGateway(dependencies: {
  anonymousFetcher: Fetcher;
  fetcher: Fetcher;
  readSessionRuntimeSnapshot?: typeof publicSessionSnapshot;
  getVisibleContentSources?: () => readonly Source[];
  linuxDoUserAgent?: () => string;
  nodeSeekUserAgent?: () => string;
}) {
  return createProductionReadGateway({
    ...inactiveReadingDependencies(),
    nodeSeekUserAgent: () => '',
    getVisibleContentSources: () => sourceValues,
    beforeRequest: async () => undefined,
    readSessionRuntimeSnapshot: publicSessionSnapshot,
    ...dependencies
  });
}

export function signedInGateway(source: SessionSource, fetcher: Fetcher) {
  return createReadGateway({
    fetcher,
    anonymousFetcher: unexpectedFetch,
    getVisibleContentSources: () => [source],
    readSessionRuntimeSnapshot: (site) => confirmedSessionSnapshot(site, site + ':reader', 1),
    linuxDoUserAgent: () => 'LinuxDo WebView UA',
    nodeSeekUserAgent: () => 'NodeSeek WebView UA'
  });
}

export function abortableHangingFetcher(errorFactory: () => unknown = () => new DOMException('aborted', 'AbortError')) {
  return vi.fn(
    (_input: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(errorFactory()), { once: true });
      })
  );
}

export function html(value: string) {
  return new Response(value, {
    headers: { 'content-type': 'text/html' }
  });
}

export function htmlFetcher(body: string) {
  return vi.fn(async () => html(body));
}

export function htmlAt(value: string, url: string) {
  return withResponseUrl(html(value), url);
}

type Route = readonly [
  match: string | RegExp | { exact: string } | ((url: string, init?: RequestInit) => boolean),
  respond: Response | ((url: string, init?: RequestInit) => Response | Promise<Response>)
];

export function failingRoute(match: Route[0], message: string): Route {
  return [
    match,
    () => {
      throw new Error(message);
    }
  ];
}

export function routeFetcher(routes: readonly Route[]) {
  const fetcher: Fetcher = async (input, init) => {
    const url = String(input);
    for (const [match, respond] of routes) {
      const matches =
        typeof match === 'function'
          ? match(url, init)
          : typeof match === 'string'
            ? url.includes(match)
            : match instanceof RegExp
              ? match.test(url)
              : url === match.exact;
      if (matches) {
        return typeof respond === 'function' ? respond(url, init) : respond.clone();
      }
    }
    throw new Error(`Unexpected request: ${url}`);
  };
  return vi.fn(fetcher);
}

export const nodeSeekPayload = encodeNodeSeekPayload({
  rotateTopics: [
    {
      postId: 101,
      titleText: 'NodeSeek topic',
      titleLink: '/post-101-1',
      op: { name: 'alice', avatar: '/avatar.png' },
      category: { key: 'tech', name: '技术' },
      time: { createdDate: '2026-05-20T00:00:00.000Z' },
      updatedDate: '2026-05-20T01:00:00.000Z',
      comments: 2,
      views: '1.2k',
      content: 'NodeSeek body'
    }
  ],
  allCategory: [
    { key: 'tech', cn_text: '技术' },
    { key: 'admin', cn_text: '管理', adminOnly: true }
  ]
});
