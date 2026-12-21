import { QueryObserver, type QueryClient } from '@tanstack/react-query';
import type { LinuxDoTemplate } from '@/domain/forum/topicComposer';
import { RequestCanceledError, withAbortableTimeout } from '@/platform/network/request';
import type { linuxDoPollCapabilitiesQuery } from '@/platform/query/serverState';
import type { ComposerHostActionRequest } from './structuredComposerBridge';
import type { LinuxDoComposerServices } from './useComposerHostActionBridge';

type PollQuery = ReturnType<typeof linuxDoPollCapabilitiesQuery>;
export type LinuxDoEditorErrorHandler = (error: unknown, operation: ComposerHostActionRequest['action']) => void;

export function linuxDoComposerServices({
  queryClient,
  getSignal,
  isCurrent,
  pollQuery,
  resolveUpload,
  loadTemplates,
  useTemplate,
  onError
}: {
  queryClient: QueryClient;
  getSignal: () => AbortSignal | null;
  isCurrent: () => boolean;
  pollQuery: () => PollQuery | Promise<PollQuery>;
  resolveUpload: (shortUrl: string, signal: AbortSignal) => Promise<string>;
  loadTemplates: (signal: AbortSignal) => Promise<LinuxDoTemplate[]>;
  useTemplate: (id: string, signal: AbortSignal) => Promise<void>;
  onError: LinuxDoEditorErrorHandler;
}): Required<LinuxDoComposerServices> {
  async function run<T>(operation: ComposerHostActionRequest['action'], request: (signal: AbortSignal) => Promise<T>) {
    const signal = getSignal();
    if (!signal || !isCurrent()) throw new RequestCanceledError();
    try {
      const result = await request(signal);
      if (signal.aborted || !isCurrent()) throw new RequestCanceledError();
      return result;
    } catch (error) {
      if (!signal.aborted && isCurrent()) onError(error, operation);
      throw error;
    }
  }

  return {
    onLoadLinuxDoPollCapabilities: () =>
      run('load-linuxdo-poll-capabilities', async (signal) => {
        const options = await pollQuery();
        if (signal.aborted || !isCurrent()) throw new RequestCanceledError();
        // Only the query owns the transport. Each editor subscribes for the duration
        // of its own wait, including when joining another editor's in-flight read.
        const observer = new QueryObserver(queryClient, { ...options, enabled: false });
        const unsubscribe = observer.subscribe(() => {});
        try {
          return await withAbortableTimeout(queryClient.fetchQuery(options), { signal });
        } finally {
          unsubscribe();
        }
      }),
    onResolveLinuxDoUpload: (url) => run('resolve-linuxdo-upload', (signal) => resolveUpload(url, signal)),
    onLoadLinuxDoTemplates: () => run('load-linuxdo-templates', loadTemplates),
    onUseLinuxDoTemplate: (id) => run('use-linuxdo-template', (signal) => useTemplate(id, signal))
  };
}
