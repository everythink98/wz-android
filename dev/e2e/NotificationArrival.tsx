import { useMemo, useState } from 'react';
import { Button, Text, View } from 'react-native';
import { Portal } from '@gorhom/portal';
import { uuid } from 'expo';
import { DEFAULT_ACTION_IDENTIFIER } from 'expo-notifications';
import emitter from 'expo-notifications/build/NotificationsEmitterModule';
import { AppRoutes } from '@/app/AppRoutes';
import { pushTopicRoute } from '@/app/appNavigation';
import type { useAppRuntime } from '@/app/useAppRuntime';
import { ForumCatalogRoutes } from '@/app/ForumCatalogRoutes';
import type { Topic } from '@/domain/forum/models';
import type { ForumNotification } from '@/domain/notifications/models';
import { sheetLayer } from '@/ui/sheets/styles';

// Deliver a tap directly to the SDK's JS listeners without posting a system notification.
function tap() {
  emitter.emit('onDidReceiveNotificationResponse', {
    actionIdentifier: DEFAULT_ACTION_IDENTIFIER,
    notification: {
      date: Date.now(),
      request: {
        identifier: 'offline-arrival',
        trigger: null,
        content: {
          data: { source: 'linuxdo', openReceiptId: uuid.v4() },
          title: '离线消息',
          body: null,
          subtitle: null,
          categoryIdentifier: null,
          threadIdentifier: null,
          sound: null
        }
      }
    }
  });
}

type Runtime = ReturnType<typeof useAppRuntime>;

export function NotificationArrival({
  routes,
  forumCatalog,
  topic,
  notification
}: {
  routes: NonNullable<Runtime['routes']>;
  forumCatalog: Runtime['forumCatalog'];
  topic: Topic;
  notification: ForumNotification;
}) {
  const [counts, setCounts] = useState({ blocked: 0, arrived: 0 });
  const inbox = routes.notificationRouteRuntime;
  const observed = useMemo<typeof inbox>(() => {
    const owner = inbox.notificationOpen;
    function observe(kind: keyof typeof counts, receipt: string, run: () => void) {
      const current = owner.isCurrent(receipt);
      run();
      if (current && !owner.isCurrent(receipt)) setCounts((last) => ({ ...last, [kind]: last[kind] + 1 }));
    }
    return {
      ...inbox,
      notificationOpen: {
        ...owner,
        blocked: (id) => observe('blocked', id, () => owner.blocked(id)),
        arrived: (id, source) => observe('arrived', id, () => owner.arrived(id, source))
      },
      gateway: {
        ...inbox.gateway,
        getCategories: async () => [{ id: 'all', label: '所有通知' }],
        listPage: async () => ({ quality: 'complete', items: [notification], cursor: null, hasMore: false })
      }
    };
  }, [inbox, notification]);
  return (
    <>
      <ForumCatalogRoutes routes={routes} options={forumCatalog}>
        {(ready) => (
          <AppRoutes
            {...ready}
            notificationRouteRuntime={observed}
            onReady={() => {
              ready.onReady();
              pushTopicRoute({ topic });
            }}
          />
        )}
      </ForumCatalogRoutes>
      <Portal hostName="notification-tap">
        <View
          style={{
            position: 'absolute',
            top: 40,
            right: 8,
            backgroundColor: 'white',
            zIndex: sheetLayer.zIndex + 1,
            elevation: sheetLayer.elevation + 1
          }}
        >
          <Text style={{ color: 'black' }}>
            拦截 {counts.blocked} 次，抵达 {counts.arrived} 次
          </Text>
          {inbox.ready && <Button title="点击通知" onPress={tap} />}
        </View>
      </Portal>
    </>
  );
}
