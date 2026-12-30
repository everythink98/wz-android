import { sourceForForumHost, type Source } from '@/domain/forum/sourceCatalog';

export const ACCOUNT_READ_OWNERS = ['account', 'account-overview'] as const;
export type BrowserFetchOwner = 'feed' | 'topic' | 'user' | 'search' | 'write' | (typeof ACCOUNT_READ_OWNERS)[number];
export type BrowserFetchPriority = 'background' | 'foreground' | 'write';

export function isAccountBrowserRead(owner: BrowserFetchOwner | undefined) {
  return ACCOUNT_READ_OWNERS.some((account) => account === owner);
}

export type BrowserFallbackPolicy = (url: string, trigger: 'transport' | 'response') => boolean;

export type BrowserFetchIntent = {
  owner: BrowserFetchOwner;
  priority: BrowserFetchPriority;
};

const BROWSER_FETCH_INTENT = Symbol.for('wz.browserFetchIntent');

export const FORUM_READ_SOURCE_HEADER = 'X-WZ-Forum-Read-Source';
const FORUM_READ_CANCEL_CLASS_HEADER = 'X-WZ-Forum-Read-Cancel-Class';
export const FORUM_READ_COOKIE_POLICY_HEADER = 'X-WZ-Forum-Read-Cookie-Policy';

type ForumReadCancelClass = 'content' | 'health' | 'retained';

type BrowserFetchIntentInit = RequestInit & {
  [BROWSER_FETCH_INTENT]?: BrowserFetchIntent;
};

export function withBrowserFetchIntent(init: RequestInit, intent: BrowserFetchIntent): RequestInit {
  return {
    ...init,
    [BROWSER_FETCH_INTENT]: intent
  } as RequestInit;
}

export function browserFetchIntentFromInit(init: RequestInit | undefined) {
  return (init as BrowserFetchIntentInit | undefined)?.[BROWSER_FETCH_INTENT];
}

function forumReadSourceForUrl(input: string): Source | null {
  try {
    const url = new URL(input);
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    return sourceForForumHost(url.hostname);
  } catch {
    return null;
  }
}

function forumReadCancelClass(intent: BrowserFetchIntent): ForumReadCancelClass {
  if (intent.owner === 'write') return 'retained';
  if (intent.owner === 'account' && intent.priority === 'background') return 'health';
  return 'content';
}

export function withNativeForumReadIntent(input: string, init: RequestInit | undefined): RequestInit | undefined {
  const intent = browserFetchIntentFromInit(init);
  const source = intent ? forumReadSourceForUrl(input) : null;
  if (!intent || !source) return init;
  const headers = new Headers(init?.headers);
  headers.set(FORUM_READ_SOURCE_HEADER, source);
  headers.set(FORUM_READ_CANCEL_CLASS_HEADER, forumReadCancelClass(intent));
  return { ...init, headers };
}

export function withDefaultBrowserFetchIntent<T extends { browserFetchIntent?: BrowserFetchIntent }>(
  options: T,
  owner: BrowserFetchOwner,
  priority: BrowserFetchPriority
): T {
  if (options.browserFetchIntent) {
    return options;
  }
  return {
    ...options,
    browserFetchIntent: { owner, priority }
  };
}
