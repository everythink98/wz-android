import { useMemo } from 'react';
import { NavigationContainer } from '@react-navigation/native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { QueryClientProvider } from '@tanstack/react-query';
import { AppFrame } from '@/app/AppComposition';
import { useAppRuntime } from '@/app/useAppRuntime';
import { forumReadPlans, resolveForumReadPlan } from '@/domain/forum/readPlan';
import { prepareRepliesContent, prepareTopicContent } from '@/domain/forum/topicContentSplit';
import { TopicRoute } from '@/features/topic/TopicRoute';
import { TopicRouteRuntimeProvider, type TopicRouteRuntimeValue } from '@/features/topic/TopicRouteRuntime';
import { appQueryClient } from '@/platform/query/serverState';
import type { TopicReadGateway } from '@/sources/readGateway';
import { orientReplyWindow } from '@/sources/replyWindows';
import type { RootStackParamList } from '@/ui/navigation/appRouteTypes';
import { ReaderStyleProvider } from '@/ui/theme/ReaderStyleProvider';
import { createSessionRuntimeSnapshot } from '../../tests/helpers/accountSessions';
import { createTestReply, createTestTopic } from '../../tests/helpers/topicFixtures';

const Stack = createNativeStackNavigator<RootStackParamList>();
const source = 'nodeseek';
const guest = createSessionRuntimeSnapshot(source, { sessionEpoch: 0 });
const getReadPlan: TopicReadGateway['getReadPlan'] = (site, operation) =>
  resolveForumReadPlan(site, operation, site === source, guest);
const topic = createTestTopic(source, '42', { title: '周末徒步路线分享', createdAt: '2026-05-20T09:00:00Z' });
const pageSize = 10;
const lastFloor = 32;
const lastPage = Math.ceil(lastFloor / pageSize);
const lastReply = [
  '<p>从山脚出发，走北坡的石阶上山。沿途有两处岔路，第二处向左就能看到山脊。</p>',
  '<pre><code>北坡入口 → 松林\n松林 → 观景台\n观景台 → 山顶</code></pre>',
  '<p>这次走得比较慢，中途还停下来拍了一会儿照片。把到达时间也贴出来供大家参考。</p>',
  '<table><tr><th>地点</th><th>时间</th></tr><tr><td>松林</td><td>15:20</td></tr>' +
    '<tr><td>观景台</td><td>16:10</td></tr><tr><td>山顶</td><td>17:00</td></tr></table>',
  '<p>在山顶等日落，远处的云慢慢散开了。回程走西侧的小路，一路都能看见山下的灯。</p>'
].join('');
const replies = Array.from({ length: lastFloor }, (_, index) => {
  const floor = index + 1;
  const body = floor === lastFloor ? lastReply : `<p>第 ${floor} 楼的路线记录</p>`;
  return createTestReply(floor, '行者' + floor, body, {
    commentId: 4200 + floor,
    createdAt: new Date(Date.parse(topic.createdAt) + floor * 60_000).toISOString()
  });
});

// The opening only knows the pager. The last floor is confirmed by the fourth page.
const detail = prepareTopicContent({
  ...topic,
  contentHtml: '<p>想周末去看日落，大家推荐哪条上山路线？</p>',
  replies: replies.slice(0, pageSize),
  nodeSeekLastPage: lastPage,
  replyCompleteness: 'complete',
  replyHasMore: true,
  replyNextPage: 2,
  replyNextOffset: pageSize
});
const getReplies: TopicReadGateway['getReplies'] = async ({ source: site, id, position, order }) => {
  if (site !== source || id !== topic.id) throw new Error('未登记的主题');
  let page = order === 'oldest' ? 1 : lastPage;
  if (position.kind === 'cursor') page = position.page;
  if (position.kind === 'target') page = Math.ceil((position.target.floor ?? 0) / pageSize);
  if (page < 1 || page > lastPage) throw new Error('未登记的楼层');
  const offset = (page - 1) * pageSize;
  const result = orientReplyWindow(
    {
      items: replies.slice(offset, offset + pageSize),
      currentPage: page,
      currentOffset: offset,
      previousPage: page > 1 ? page - 1 : null,
      previousOffset: page > 1 ? offset - pageSize : null,
      hasMore: page < lastPage,
      nextPage: page < lastPage ? page + 1 : null,
      nextOffset: page < lastPage ? offset + pageSize : null,
      replyWatermark: page === lastPage ? lastFloor : undefined,
      completeness: 'partial'
    },
    order
  );
  return prepareRepliesContent(result, source, id);
};

function Frame() {
  const { routes, readerStyleContext, appStyles, theme } = useAppRuntime();
  const runtime = routes?.topicRouteRuntime;
  const value = useMemo<TopicRouteRuntimeValue | undefined>(() => {
    if (!runtime) return;
    return {
      ...runtime,
      enabledSources: [source],
      reader: { ...runtime.reader, commit: () => undefined },
      account: {
        ...runtime.account,
        readGateway: {
          ...runtime.account.readGateway,
          getReadPlan,
          getReadPlans: (site, ...operations) => forumReadPlans(operations, (op) => getReadPlan(site, op)),
          getTopic: async ({ source: site, id }) => {
            if (site !== source || id !== topic.id) throw new Error('未登记的主题');
            return detail;
          },
          getReplies
        }
      }
    };
  }, [runtime]);
  return (
    <ReaderStyleProvider value={readerStyleContext}>
      <AppFrame styles={appStyles} dark={theme.dark}>
        {value && (
          <TopicRouteRuntimeProvider value={value}>
            <NavigationContainer>
              <Stack.Navigator screenOptions={{ headerShown: false }}>
                <Stack.Screen name="Topic" component={TopicRoute} initialParams={{ topic }} />
              </Stack.Navigator>
            </NavigationContainer>
          </TopicRouteRuntimeProvider>
        )}
      </AppFrame>
    </ReaderStyleProvider>
  );
}

export function NodeSeekFloors() {
  return (
    <QueryClientProvider client={appQueryClient}>
      <Frame />
    </QueryClientProvider>
  );
}
