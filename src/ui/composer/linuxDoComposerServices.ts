import type { LinuxDoPollCapabilities } from '@/domain/forum/linuxDoPoll';
import type { LinuxDoTemplate } from '@/domain/forum/topicComposer';
import { RequestCanceledError } from '@/platform/network/request';
import type { ComposerHostActionRequest } from './structuredComposerBridge';
import type { LinuxDoComposerServices } from './useComposerHostActionBridge';

export type LinuxDoEditorErrorHandler = (error: unknown, operation: ComposerHostActionRequest['action']) => void;

export function linuxDoComposerServices({
  getSignal,
  isCurrent,
  loadPollCapabilities,
  resolveUpload,
  loadTemplates,
  useTemplate,
  onError
}: {
  getSignal: () => AbortSignal | null;
  isCurrent: () => boolean;
  loadPollCapabilities: (signal: AbortSignal) => Promise<LinuxDoPollCapabilities>;
  resolveUpload: (shortUrl: string, signal: AbortSignal) => Promise<string>;
  loadTemplates: (signal: AbortSignal) => Promise<LinuxDoTemplate[]>;
  useTemplate: (id: string, signal: AbortSignal) => Promise<void>;
  onError: LinuxDoEditorErrorHandler;
}): Required<LinuxDoComposerServices> {
  async function run<T>(operation: ComposerHostActionRequest['action'], request: (signal: AbortSignal) => Promise<T>) {
    const signal = getSignal();
    if (!signal || signal.aborted || !isCurrent()) throw new RequestCanceledError();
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
    onLoadLinuxDoPollCapabilities: () => run('load-linuxdo-poll-capabilities', loadPollCapabilities),
    onResolveLinuxDoUpload: (url) => run('resolve-linuxdo-upload', (signal) => resolveUpload(url, signal)),
    onLoadLinuxDoTemplates: () => run('load-linuxdo-templates', loadTemplates),
    onUseLinuxDoTemplate: (id) => run('use-linuxdo-template', (signal) => useTemplate(id, signal))
  };
}
