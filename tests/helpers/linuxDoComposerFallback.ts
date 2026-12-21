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
  const directSession = currentSession({ username: 'reader' });
  const siteCommit = vi.fn(async () => undefined);
  const sessionCommit = vi.fn(async () => undefined);
  const latestCommit = vi.fn(async () => undefined);
  // A direct session read carries no fallback evidence. The first fallback is then /site.json.
  const makeFetcher = (session?: () => Response) =>
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/session/current.json')) {
        return session ? withLinuxDoFallback(init, session(), { commit: sessionCommit, ordinal: 1 }) : directSession();
      }
      if (url.endsWith('/site.json')) {
        const response = withResponseUrl(jsonResponse({ site_settings: site }), siteUrl);
        return withLinuxDoFallback(init, response, { commit: siteCommit, ordinal: session ? 2 : 1 });
      }
      return withLinuxDoFallback(init, latest(), { commit: latestCommit, ordinal: session ? 3 : 2 });
    });
  return { makeFetcher, siteCommit, sessionCommit, latestCommit };
}
