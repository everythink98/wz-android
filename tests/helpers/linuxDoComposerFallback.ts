import { vi } from 'vitest';
import { jsonResponse } from './jsonResponse';
import { withLinuxDoFallback, withResponseUrl } from './linuxDoComposerResponses';

export function currentSession(
  user: { username: string; staff?: boolean },
  url = 'https://linux.do/session/current.json'
) {
  return () => withResponseUrl(jsonResponse({ current_user: user }), url);
}

export function composerResponses(
  site: Record<string, unknown>,
  latest: () => Response,
  siteUrl = 'https://linux.do/site.json'
) {
  const siteCommit = vi.fn(async () => undefined);
  const sessionCommit = vi.fn(async () => undefined);
  const latestCommit = vi.fn(async () => undefined);
  const makeFetcher = (session: () => Response) =>
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/session/current.json')) {
        return withLinuxDoFallback(init, session(), { commit: sessionCommit, ordinal: 1 });
      }
      if (url.endsWith('/site.json')) {
        const response = withResponseUrl(jsonResponse({ site_settings: site }), siteUrl);
        return withLinuxDoFallback(init, response, { commit: siteCommit, ordinal: 2 });
      }
      if (url.endsWith('/latest')) return withLinuxDoFallback(init, latest(), { commit: latestCommit, ordinal: 3 });
      throw new Error('Unexpected rule request: ' + url);
    });
  return { makeFetcher, siteCommit, sessionCommit, latestCommit };
}
