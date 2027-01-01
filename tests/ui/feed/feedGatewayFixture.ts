import type { Source } from '@/domain/forum/models';
import { createReadGateway, type ReadGateway } from '@/sources/readGateway';
import { inactiveReadingDependencies } from '../../helpers/reading';

export const defaultControllerSources: Source[] = ['linuxdo'];

export function createTestFeedGateway(
  fetcher: Parameters<typeof createReadGateway>[0]['fetcher'],
  options: {
    enabledSources?: Source[];
    authenticated?: boolean;
    identityTrust?: 'confirmed' | 'unknown' | 'none';
    userAgent?: string;
    includeLinuxDoUserAgent?: boolean;
    reading?: ReadGateway['reading'];
  } = {}
) {
  const enabledSources = options.enabledSources ?? defaultControllerSources;
  const authenticated = options.authenticated ?? false;
  const userAgent = options.userAgent ?? 'saved';
  return createReadGateway({
    ...inactiveReadingDependencies(),
    ...(options.reading && { reading: options.reading }),
    beforeRequest: async () => undefined,
    fetcher,
    anonymousFetcher: fetcher,
    getVisibleContentSources: () => enabledSources,
    ...(options.includeLinuxDoUserAgent === false ? {} : { linuxDoUserAgent: () => userAgent }),
    nodeSeekUserAgent: () => userAgent,
    readSessionRuntimeSnapshot: (source) => ({
      source,
      sourceEnabled: enabledSources.includes(source),
      authenticated,
      sessionTransitionPending: false,
      identityKey: authenticated ? `${source}:7` : `${source}:anonymous`,
      identityTrust: options.identityTrust ?? (authenticated ? 'confirmed' : 'unknown'),
      sessionEpoch: 0
    })
  });
}
