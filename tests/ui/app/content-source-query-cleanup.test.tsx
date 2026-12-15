import { QueryClientProvider } from '@tanstack/react-query';
import { renderHook } from '@testing-library/react-native';
import type { ReactNode } from 'react';
import { describe, expect, it } from '@jest/globals';
import { useContentSourceQueryCleanup } from '@/app/useContentSourceQueryCleanup';
import type { Source } from '@/domain/forum/models';
import { sources, sourceSelection, topicKey, feedKey, sourceQueryClient } from '../../helpers/contentSourceQueries';

describe('content source query cleanup', () => {
  it('keeps initial caches and advances the previous scope through disable and reenable', async () => {
    const client = sourceQueryClient();
    const allKey = sourceSelection().enabledSourcesKey;
    const disabledKey = sourceSelection('linuxdo').enabledSourcesKey;
    const linuxDo = topicKey('linuxdo', 'scope-hook');
    const v2ex = topicKey('v2ex', 'scope-hook');
    const allFeed = feedKey(allKey);
    const disabledFeed = feedKey(disabledKey);
    client.setQueryData(linuxDo, 'linuxdo cached');
    client.setQueryData(v2ex, 'v2ex retained');
    client.setQueryData(allFeed, 'initial aggregate');
    function Wrapper({ children }: { children: ReactNode }) {
      return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    }
    type Props = { sources: readonly Source[]; scopeKey: string };
    const hook = await renderHook((props: Props) => useContentSourceQueryCleanup(props.sources, props.scopeKey), {
      initialProps: { sources, scopeKey: allKey },
      wrapper: Wrapper
    });
    try {
      expect(client.getQueryData(linuxDo)).toBe('linuxdo cached');
      expect(client.getQueryData(allFeed)).toBe('initial aggregate');
      await hook.rerender({ sources: sources.filter((source) => source !== 'linuxdo'), scopeKey: disabledKey });
      expect(client.getQueryData(linuxDo)).toBeUndefined();
      expect(client.getQueryData(allFeed)).toBeUndefined();
      expect(client.getQueryData(v2ex)).toBe('v2ex retained');
      client.setQueryData(disabledFeed, 'previous disabled aggregate');
      client.setQueryData(allFeed, 'reenabled aggregate');
      await hook.rerender({ sources, scopeKey: allKey });
      expect(client.getQueryData(disabledFeed)).toBeUndefined();
      expect(client.getQueryData(allFeed)).toBe('reenabled aggregate');
      expect(client.getQueryData(v2ex)).toBe('v2ex retained');
    } finally {
      await hook.unmount();
      client.clear();
    }
  });
});
