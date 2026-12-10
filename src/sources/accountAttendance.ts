import { runNodeSeekAction } from '@/sources/nodeseek/actionClient';
import { buildNodeSeekAttendanceRequest } from '@/sources/nodeseek/actionRequest';
import { queryOptions } from '@tanstack/react-query';
import { forumQueryKeys } from '@/platform/query/serverState';
import type { ReadGateway } from './readGateway';

export function nodeSeekAttendanceKey(userId: string, sessionEpoch: number, readPlanScope: string) {
  return forumQueryKeys.accountData({ source: 'nodeseek', kind: 'attendance', userId, sessionEpoch, readPlanScope });
}

export function nodeSeekAttendanceQuery({
  gateway,
  userId,
  sessionEpoch,
  plan
}: {
  gateway: Pick<ReadGateway, 'getNodeSeekAttendanceBoard'>;
  userId: string;
  sessionEpoch: number;
  plan: ReturnType<ReadGateway['getReadPlan']>;
}) {
  return queryOptions({
    gcTime: Infinity,
    queryKey: nodeSeekAttendanceKey(userId, sessionEpoch, plan.cacheScope),
    queryFn: ({ signal }) => gateway.getNodeSeekAttendanceBoard({ userId, signal }, { plan })
  });
}

export function submitNodeSeekAttendance({
  random,
  ...transport
}: Omit<Parameters<typeof runNodeSeekAction>[0], 'request'> & { random: boolean }) {
  return runNodeSeekAction({ ...transport, request: buildNodeSeekAttendanceRequest({ random }) });
}
