import { useState } from 'react';
import { createTopicEntryVisit } from './model/topicEntryVisit';
import { topicEntryQuery } from './model/topicEntryQuery';
import { useQueryClient, useQuery, hashKey } from '@tanstack/react-query';
import { getQueryEntry } from '@/platform/query/queryEntry';
import { readingResumeAnchor } from '@/domain/forum/discourseReading';
import type { ReplyLocationTarget } from '@/domain/forum/models';
import type { Visit } from './topicAccess';
import type { pageReader } from './topicPages';

export function useTopicAdmission({ topic, access, input }: Visit) {
  const client = useQueryClient();
  const { readGateway, linuxDoIdentityKey, routeKey, entryPrefetch, location } = input;
  const entry = topicEntryQuery(client, readGateway, topic, access.topic, linuxDoIdentityKey);
  const scope = hashKey(entry.queryKey);
  const owner = JSON.stringify([
    scope,
    routeKey,
    access.replies.cacheScope,
    topic.privateMessageScope,
    topic.isPrivateMessage,
    topic.source === 'linuxdo' && linuxDoIdentityKey
  ]);

  // 详情抵达可能同步更新阅读记录，进页时的续读位置必须先保存。
  function start() {
    const topicQueryKey = entry.queryKey;
    const prefetched = routeKey ? entryPrefetch?.getVisit(routeKey, scope) : undefined;
    const cached = client.getQueryState(topicQueryKey);
    const runtime = readGateway.reading;
    const readingScope =
      topic.source === 'linuxdo' &&
      topic.isPrivateMessage === false &&
      !location &&
      !cached?.data &&
      access.replies.state === 'ready' &&
      access.replies.lane === 'authenticated'
        ? runtime.scope()
        : null;
    return {
      owner,
      topicQueryKey,
      readingScope,
      visit: prefetched ?? createTopicEntryVisit(scope, !!cached?.data),
      retry: !prefetched && cached?.status === 'error',
      initial: readingScope ? readingResumeAnchor(runtime.state()[topic.id]) : undefined
    };
  }
  const [previous, setVisit] = useState(start);
  const admission = previous.owner === owner ? previous : start();
  if (previous !== admission) setVisit(admission);
  return { ...admission, entry };
}

export function useReadingPreview(
  visit: Visit,
  admission: ReturnType<typeof useTopicAdmission>,
  read: ReturnType<typeof pageReader>
) {
  const client = useQueryClient();
  const {
    topic,
    access,
    input: { readGateway, focused, location, topicSession }
  } = visit;
  const { initial, topicQueryKey: topicKey, readingScope } = admission;
  const runtime = readGateway.reading;
  const queryKey = [...topicKey, 'entry-resume', initial?.floor];
  const options = {
    queryKey,
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      const request = runtime.startRequest();
      const page = await read(
        topic,
        'oldest',
        { kind: 'target', target: { floor: initial?.floor, readingResume: true } },
        signal,
        undefined,
        undefined,
        true
      );
      return { page, request };
    }
  };
  // The speculative window and both of its cursors are in ascending order.
  const active =
    !!initial && focused && !location && topicSession.state.replyOrder === 'oldest' && runtime.scope() === readingScope;
  useQuery({ ...options, subscribed: active, enabled: active && !client.getQueryData(topicKey), gcTime: 0 });
  return async (target: ReplyLocationTarget, isCurrent: () => boolean) => {
    if (!active || !target.readingResume || target.floor !== initial.floor) return;
    const entry = getQueryEntry<Awaited<ReturnType<typeof options.queryFn>>>(client, queryKey);
    const result = entry?.state.data ?? (await entry?.promise?.catch(() => undefined));
    if (!result || !isCurrent() || !visit.permits(access.replies) || runtime.scope() !== readingScope) return;
    if (result.page.reading) runtime.observe([result.page.reading], result.request);
    return result.page;
  };
}
