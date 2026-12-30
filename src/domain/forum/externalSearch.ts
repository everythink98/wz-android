import type { Source } from './models';

const externalSearchPrefixes = {
  linuxdo: 'site:linux.do ',
  nodeseek: 'site:nodeseek.com '
} satisfies Partial<Record<Source, string>>;

export type ExternalForumSearchSource = keyof typeof externalSearchPrefixes;

export function isExternalForumSearchSource(source: Source): source is ExternalForumSearchSource {
  return Object.hasOwn(externalSearchPrefixes, source);
}

export function buildExternalForumSearchUrl(source: ExternalForumSearchSource, query: string) {
  const params = new URLSearchParams({ q: externalSearchPrefixes[source] + query.trim() });
  return `https://www.google.com/search?${params.toString()}`;
}

export function isExternalForumSearchUrl(input: string) {
  try {
    const url = new URL(input);
    const query = url.searchParams.get('q') || '';
    const scopedQuery = Object.values(externalSearchPrefixes).some(
      (prefix) => query.startsWith(prefix) && Boolean(query.slice(prefix.length).trim())
    );
    return (
      url.protocol === 'https:' &&
      url.hostname === 'www.google.com' &&
      url.port === '' &&
      !url.username &&
      !url.password &&
      url.pathname === '/search' &&
      !url.hash &&
      [...url.searchParams.keys()].length === 1 &&
      scopedQuery
    );
  } catch {
    return false;
  }
}
