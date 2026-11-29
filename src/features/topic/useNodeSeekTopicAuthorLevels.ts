import { useCallback, useMemo, useState } from 'react';
import { useQueries, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import type { Reply, UserDetails } from '@/domain/forum/models';
import { nodeSeekUserIdFromValue } from '@/domain/forum/userNavigation';
import { sourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
import type { ForumSessionEpochs } from '@/platform/query/sessionEpochs';
import { forumQueryKeys } from '@/platform/query/serverState';
import type { ReadGateway } from '@/sources/readGateway';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import type { TopicListItem } from './model/topicListModel';

export type NodeSeekAuthorProfiles = {
  gateway: Pick<ReadGateway, 'getReadPlan' | 'getUserDetails'>;
  sessionEpochs: ForumSessionEpochs;
};

type Author = Pick<Reply, 'authorId' | 'authorUrl' | 'authorLevelLabel'>;

function authorId(author?: Author) {
  return nodeSeekUserIdFromValue(author?.authorId) || nodeSeekUserIdFromValue(author?.authorUrl);
}

export function useNodeSeekTopicAuthorLevels(
  profiles: NodeSeekAuthorProfiles | undefined,
  topicKey: string,
  active: boolean,
  openingAuthor: Author | undefined
) {
  const client = useQueryClient();
  const plan = profiles?.gateway.getReadPlan('nodeseek', 'user-profile');
  const readPlanScope = plan?.state === 'ready' ? plan.cacheScope : undefined;
  const sessionEpochs = profiles?.sessionEpochs;
  const scope = readPlanScope === undefined ? '' : `${topicKey}:${sessionEpochs?.nodeseek}:${readPlanScope}`;
  const activeScope = useCommittedRef(active ? scope : '');
  const [visible, setVisible] = useState<{ scope: string; ids: string[] }>({ scope: '', ids: [] });
  const openingId = authorId(openingAuthor);
  const ids = useMemo(
    () => [...new Set([openingId, ...(visible.scope === scope ? visible.ids : [])].filter(Boolean))],
    [openingId, scope, visible]
  );

  const observeVisibleAuthors = useCallback(
    (rows: readonly { item: TopicListItem }[]) => {
      if (!scope || activeScope.current !== scope) return;
      const next = new Set<string>();
      for (const { item } of rows) {
        if (item.type !== 'reply' && item.type !== 'replyStart') continue;
        if (item.reply.hidden || item.reply.systemAction) continue;
        const id = authorId(item.reply);
        if (id) next.add(id);
      }
      setVisible((current) =>
        current.scope === scope && current.ids.length === next.size && current.ids.every((id) => next.has(id))
          ? current
          : { scope, ids: [...next] }
      );
    },
    [activeScope, scope]
  );

  const profileKey = useCallback(
    (id: string) =>
      sessionEpochs && forumQueryKeys.user({ source: 'nodeseek', userId: id, scope: sessionEpochs, readPlanScope }),
    [readPlanScope, sessionEpochs]
  );
  const levels = useQueries({
    queries:
      profiles && plan?.state === 'ready'
        ? ids.flatMap((id) => {
            const queryKey = profileKey(id);
            if (!queryKey) return [];
            return [
              {
                queryKey,
                enabled: active,
                retryOnMount: false,
                queryFn: async ({ signal }: { signal: AbortSignal }) => {
                  const profile = await profiles.gateway.getUserDetails(
                    { source: 'nodeseek', id, signal, browserFetchIntent: { owner: 'topic', priority: 'background' } },
                    { plan }
                  );
                  if (profile.id !== id || sourceDiagnosticSummary(profile)?.isParseEmpty) {
                    throw new Error('NodeSeek 用户主页资料不完整');
                  }
                  return profile;
                },
                select: (profile: UserDetails) => profile.levelLabel
              }
            ];
          })
        : [],
    subscribed: active,
    combine: useCallback(
      (results: UseQueryResult<string | undefined>[]) =>
        Object.fromEntries(results.map((result, index) => [ids[index], result.data])),
      [ids]
    )
  });

  const levelLabelFor = useCallback(
    (author: Author) => {
      if (readPlanScope === undefined) return author.authorLevelLabel;
      const id = authorId(author);
      const key = id ? profileKey(id) : undefined;
      const level = key ? levels[id] || client.getQueryData<UserDetails>(key)?.levelLabel : undefined;
      return level && author.authorLevelLabel && level !== author.authorLevelLabel
        ? `${level} · ${author.authorLevelLabel}`
        : level || author.authorLevelLabel;
    },
    [client, levels, profileKey, readPlanScope]
  );
  return { levelLabelFor, observeVisibleAuthors };
}
