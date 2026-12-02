import { createRouteRuntime } from '@/ui/navigation/createRouteRuntime';
import type { ReaderState, ReaderCommand } from '@/domain/reader/readerRecordState';
import type { Source } from '@/domain/forum/sourceCatalog';
import type { TopicListItemStateSource } from '@/domain/forum/topicListItemState';
import type { ReadGateway } from '@/sources/readGateway';

export type LibraryRouteRuntimeValue = {
  readingGateway?: Pick<ReadGateway, 'getReadingBatch' | 'reading'>;
  enabledSources: readonly Source[];
  notify: (message: string) => void;
  topicStateIndex: TopicListItemStateSource;
  reader: {
    commit: (command: ReaderCommand) => void;
    data: ReaderState;
    dataRef: { current: ReaderState };
    loaded: boolean;
  };
};

export const { Provider: LibraryRouteRuntimeProvider, useRuntime: useLibraryRouteRuntime } =
  createRouteRuntime<LibraryRouteRuntimeValue>('LibraryRouteRuntimeProvider');
