import { useState } from 'react';
import { AppState, Button, Text, View } from 'react-native';
import { focusManager, QueryClientProvider, useQuery, type InfiniteData } from '@tanstack/react-query';
import { useAppLifecycleRuntime } from '@/app/useAppLifecycleRuntime';
import type { FeedResponse } from '@/domain/forum/models';
import { useLinuxDoNewTopics } from '@/features/feed/useLinuxDoNewTopics';
import { createAppQueryClient, forumQueryKeys } from '@/platform/query/serverState';
import type { ReadGateway } from '@/sources/readGateway';
import { authenticatedReadPlan } from '../../tests/helpers/accountSessions';
import { createTestTopic } from '../../tests/helpers/topicFixtures';

const plan = authenticatedReadPlan()('linuxdo', 'feed');
const queryKey = forumQueryKeys.feed(plan, { feedFilter: 'latest' });
function topic(offset: number) {
  const createdAt = new Date(Date.UTC(2026, 0, 1, 0, 0, offset)).toISOString();
  return createTestTopic('linuxdo', String(100 + offset), { createdAt });
}

const original = topic(0);
const publications = Array.from({ length: 55 }, (_, i) => topic(i + 1));
const latest = [...publications].reverse();
const expected = latest.slice(0, 30).concat(original);
const replay = [topic(-1), ...publications.slice(28)].map(({ id, createdAt }) => ({
  id,
  createdAt,
  backlog: true as const
}));
type Transport = Pick<ReadGateway, 'watchLinuxDoNewTopics' | 'getLinuxDoNewTopics'>;
type Phase = 'starting' | 'ready' | 'background' | 'caught-up' | 'pressed';

function Timeline() {
  useAppLifecycleRuntime();
  const { data } = useQuery<InfiniteData<FeedResponse>>({
    queryKey,
    enabled: false,
    initialData: { pages: [{ items: [original], errors: {} }], pageParams: [1] }
  });
  const [phase, setPhase] = useState<Phase>('starting');
  const [reads, setReads] = useState<string[]>([]);
  const [error, fail] = useState('');
  const [gateway] = useState<Transport>(() => ({
    watchLinuxDoNewTopics(listener) {
      const { signal, cursor, onTopics } = listener;
      if (cursor === undefined) {
        onTopics([], 100);
        setPhase('ready');
        // Only the product subscription can keep this timer running after HOME.
        let timer: ReturnType<typeof setTimeout> | undefined;
        const unsubscribe = focusManager.subscribe((focused) => {
          if (focused) return;
          timer = setTimeout(() => {
            if (signal.aborted) return;
            if (
              AppState.currentState !== 'background' ||
              focusManager.isFocused() ||
              listener.backgroundWindow?.() !== 'open'
            )
              return fail('后台续听窗口未打开');
            onTopics(publications.slice(0, 31), 131);
            setPhase('background');
          }, 400);
        });
        signal.addEventListener('abort', () => {
          unsubscribe();
          clearTimeout(timer);
        });
        return;
      }
      if (cursor !== 131) return fail('未收到后台 31 条消息，恢复游标为 ' + cursor);
      const timer = setTimeout(() => {
        if (signal.aborted) return;
        if (AppState.currentState !== 'active' || !focusManager.isFocused()) return fail('未在前台补查');
        onTopics(replay, 159);
        listener.onCaughtUp?.();
        setPhase('caught-up');
      }, 150);
      signal.addEventListener('abort', () => clearTimeout(timer));
    },
    async getLinuxDoNewTopics(request) {
      const { ids } = request;
      const requested = new Set(ids);
      const items = latest.filter((item) => requested.has(item.id)).slice(0, 30);
      const background = 'background' in request && request.background;
      if (background || !focusManager.isFocused() || AppState.currentState !== 'active') fail('后台发生取帖请求');
      if (ids.length !== publications.length || publications.some((topic) => !requested.has(topic.id)))
        fail('请求的新帖编号与累计的 55 条消息不符');
      setReads((calls) => [...calls, ids.length + '→' + items.length]);
      return { items, errors: {} };
    }
  }));
  const { newTopics } = useLinuxDoNewTopics({
    active: true,
    paused: false,
    categories: [],
    requestReadVerification: async (site, message) => {
      fail(message || site + ' 意外请求验证');
      return false;
    },
    scope: plan.cacheScope,
    queryKey,
    plan: plan.state === 'ready' ? plan : undefined,
    data,
    busy: false,
    readGateway: gateway,
    notify: fail
  });

  const items = data.pages.flatMap((page) => page.items);
  const distinct = new Set(items.map((item) => item.id)).size;
  const ordered = items.length === expected.length && items.every((item, i) => item.id === expected[i]!.id);
  const resumed = phase === 'caught-up' || phase === 'pressed';
  const banner = newTopics?.count ?? 0;
  const inserted = phase === 'pressed' && items.length > 1;
  const failure =
    error ||
    newTopics?.retryLabel ||
    (phase !== 'pressed' && reads.length > 0 && '点击前已发起取帖请求') ||
    ((reads.length > 1 || reads.some((read) => read !== '55→30')) && '取帖次数或数量不符') ||
    (phase !== 'pressed' && items.length !== 1 && '点击前列表已改变') ||
    (inserted && (!ordered || distinct !== items.length) && '插入数量、顺序或去重有误') ||
    (inserted && banner > 0 && '点击后仍有新帖提示');
  const passed = inserted && !failure && !newTopics && reads.length === 1;
  return (
    <View style={{ flex: 1, justifyContent: 'center', backgroundColor: 'white', padding: 28, gap: 16 }}>
      <Text accessibilityRole="header" style={{ color: '#141920', fontSize: 22 }}>
        L 站最新 · 新帖累计
      </Text>
      <Text testID="linuxdo-new-summary" style={{ color: '#303846', lineHeight: 24 }}>
        后台收到 {phase === 'background' || resumed ? 31 : 0} 条，游标补查 {resumed ? replay.length : 0} 条{'\n'}
        补查样本含 3 条重叠、1 条旧消息和 24 个新帖
        {'\n'}请求数与返回数　{reads.join('，') || '未取帖'}
        {'\n'}列表共 {items.length} 条，去重后 {distinct} 条，含原帖
        {'\n'}
        {ordered ? '新帖按时间倒序排列，原帖保留在末尾' : '原帖编号 ' + original.id}
      </Text>
      {failure ? (
        <Text testID="linuxdo-new-error" style={{ color: '#962521' }}>
          {failure}
        </Text>
      ) : passed ? (
        <Text testID="linuxdo-new-pass" style={{ color: '#19683c' }}>
          通过，累计 55 个新帖，已插入最新 30 个，横幅已清空
        </Text>
      ) : phase === 'ready' ? (
        <Text testID="linuxdo-new-ready" style={{ color: '#141920' }}>
          已就绪，请切到后台
        </Text>
      ) : phase === 'caught-up' && newTopics && !newTopics.loading && banner > 0 ? (
        <Button
          testID="linuxdo-new-banner"
          title={`查看 ${banner} 个新帖`}
          disabled={newTopics.disabled}
          onPress={() => {
            if (banner !== 55 || reads.length !== 0) return fail('点击前应累计 55 个新帖且尚未取帖');
            setPhase('pressed');
            newTopics.onPress();
          }}
        />
      ) : (
        <Text style={{ color: '#303846' }}>{inserted ? '检查是否仍有提示' : '等待新帖'}</Text>
      )}
    </View>
  );
}

export function LinuxDoNewTopics() {
  const [client] = useState(createAppQueryClient);
  return (
    <QueryClientProvider client={client}>
      <Timeline />
    </QueryClientProvider>
  );
}
