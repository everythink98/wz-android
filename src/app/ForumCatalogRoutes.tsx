import { useMemo, useSyncExternalStore, type ReactNode } from 'react';
import type { FeedRouteRuntimeValue } from '@/features/feed/FeedRoute';
import type { SearchRouteRuntimeValue } from '@/features/search/SearchRouteRuntime';
import { useForumCatalogRuntime } from './useForumCatalogRuntime';
import { titleEmojiQuery } from '@/sources/emojiCatalog';
import { TopicTitleEmojiQueryContext } from '@/ui/topic/TopicTitleEmoji';
import type { useAppRuntime } from './useAppRuntime';

type Runtime = ReturnType<typeof useAppRuntime>;
type RuntimeRoutes = NonNullable<Runtime['routes']>;
export function ForumCatalogRoutes({
  options,
  routes,
  children
}: {
  options: Runtime['forumCatalog'];
  routes: RuntimeRoutes | null;
  children: (
    routes: RuntimeRoutes & {
      feedRouteRuntime: FeedRouteRuntimeValue;
      searchRouteRuntime: SearchRouteRuntimeValue;
    }
  ) => ReactNode;
}) {
  // Keep route changes local to the queries whose access changes.
  const scope = useSyncExternalStore(options.subscribeNavigation, () => {
    if (!options.ready) return 'off';
    const screen = options.getCurrentScreen();
    if (screen === 'feed' && !options.feedContentReady) return 'first-feed';
    if (screen === 'feed' || screen === 'search') return 'lists';
    return screen === 'user' ? 'user' : 'off';
  });
  const { categories } = useForumCatalogRuntime({
    active: scope === 'first-feed' || scope === 'lists',
    deferSecondary: scope === 'first-feed',
    enabledFeedSources: options.enabledFeedSources,
    onSettled: options.onSettled,
    readGateway: options.readGateway
  });
  const titleEmojiActive = options.titleEmojiAllowed && (scope === 'lists' || scope === 'user');
  const emojiQuery = useMemo(
    () => titleEmojiQuery(options.readGateway.getEmojiUrls, titleEmojiActive),
    [options.readGateway.getEmojiUrls, titleEmojiActive]
  );
  const feed = routes?.feedRouteRuntime;
  const search = routes?.searchRouteRuntime;
  const feedRouteRuntime = useMemo(() => feed && { ...feed, catalogCategories: categories }, [feed, categories]);
  const searchRouteRuntime = useMemo(
    () => search && { ...search, catalogCategories: categories },
    [search, categories]
  );

  // Query enablement changes on reader focus even when the cached category data stays the same.
  const content = useMemo(
    () =>
      routes && feedRouteRuntime && searchRouteRuntime
        ? children({ ...routes, feedRouteRuntime, searchRouteRuntime })
        : null,
    [children, routes, feedRouteRuntime, searchRouteRuntime]
  );
  return <TopicTitleEmojiQueryContext.Provider value={emojiQuery}>{content}</TopicTitleEmojiQueryContext.Provider>;
}
