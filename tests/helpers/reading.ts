import { QueryClient } from '@tanstack/react-query';
import { createDiscourseReadingRuntime } from '@/platform/query/discourseReadingRuntime';

export function inactiveReading() {
  return createDiscourseReadingRuntime({
    queryClient: new QueryClient(),
    scope: () => null,
    send: async () => {
      throw new Error('Reading is inactive');
    },
    onVerificationRequired: () => {
      throw new Error('Reading is inactive');
    }
  });
}

export function inactiveReadingDependencies() {
  return { reading: inactiveReading(), linuxDoUserAgent: () => '' };
}
