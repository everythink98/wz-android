import { useLayoutEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { confirmedAccountIdentityKey, type SiteSessionViewModels } from '@/domain/session/siteSessionState';
import { createTopicEntryPrefetch } from '@/features/topic/model/topicEntryQuery';
import type { ReadGateway } from '@/sources/readGateway';
import type { Source } from '@/domain/forum/models';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import { installTopicRouteDispatch } from '@/ui/navigation/appRouteActions';
import type { Screen } from '@/ui/navigation/types';
import { appRouteKeys, hasAppRoute, navigationRef } from './appNavigation';

export function useAppTopicNavigationRuntime({
  appActive,
  enabledSources,
  readGateway,
  sessions,
  sessionsReady,
  publishNavigationScreen
}: {
  appActive: boolean;
  enabledSources: readonly Source[];
  readGateway: Pick<ReadGateway, 'getReadPlan' | 'getTopic'>;
  sessions: SiteSessionViewModels;
  sessionsReady: boolean;
  publishNavigationScreen: (screen: Screen, routeKey: string) => void;
}) {
  const queryClient = useQueryClient();
  const [entryPrefetch] = useState(() => createTopicEntryPrefetch(queryClient));

  const dispatchTopic = useLatestCallback((dispatch: () => void) => {
    const previousKey = navigationRef.getCurrentRoute()?.key;
    dispatch();
    const route = navigationRef.getCurrentRoute();
    if (route?.name !== 'Topic' || route.key === previousKey || !appActive || !sessionsReady) return;
    const destination = route.params;
    if (!destination || !enabledSources.includes(destination.topic.source)) return;
    const linuxDo = sessions.linuxdo;
    const identityKey = confirmedAccountIdentityKey(linuxDo);
    entryPrefetch.start({
      routeKey: route.key,
      topic: destination.topic,
      readGateway,
      linuxDoIdentityKey: identityKey
    });
  });
  useLayoutEffect(() => installTopicRouteDispatch(dispatchTopic), [dispatchTopic]);
  useLayoutEffect(() => () => entryPrefetch.discardRemoved(() => false), [entryPrefetch]);
  const onScreenChange = useLatestCallback((screen: Screen, routeKey: string) => {
    publishNavigationScreen(screen, routeKey);
    entryPrefetch.discardRemoved(hasAppRoute, appRouteKeys);
  });
  return { entryPrefetch, onScreenChange };
}
