import { runNodeSeekAction } from '@/sources/nodeseek/actionClient';
import { buildNodeSeekAttendanceRequest } from '@/sources/nodeseek/actionRequest';

export function submitNodeSeekAttendance({
  random,
  ...transport
}: Omit<Parameters<typeof runNodeSeekAction>[0], 'request'> & { random: boolean }) {
  return runNodeSeekAction({ ...transport, request: buildNodeSeekAttendanceRequest({ random }) });
}
