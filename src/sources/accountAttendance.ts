import { runNodeSeekAction } from '@/sources/nodeseek/actionClient';
import { buildNodeSeekAttendanceRequest } from '@/sources/nodeseek/actionRequest';
import { queryOptions } from '@tanstack/react-query';
import { forumQueryKeys } from '@/platform/query/serverState';
import type { ReadGateway } from './readGateway';

export function nodeSeekAttendanceQuery({
  gateway,
  userId,
  plan
}: {
  gateway: Pick<ReadGateway, 'getNodeSeekAttendanceBoard'>;
  userId: string;
  plan: ReturnType<ReadGateway['getReadPlan']>;
}) {
  return queryOptions({
    gcTime: Infinity,
    queryKey: forumQueryKeys.accountData({ plan, kind: 'attendance', userId }),
    queryFn: ({ signal }) => gateway.getNodeSeekAttendanceBoard({ userId, signal }, { plan })
  });
}

export function submitNodeSeekAttendance({
  random,
  ...transport
}: Omit<Parameters<typeof runNodeSeekAction>[0], 'request'> & { random: boolean }) {
  return runNodeSeekAction({ ...transport, request: buildNodeSeekAttendanceRequest({ random }) });
}
