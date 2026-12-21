import { commitContentSources, type CommittedContentSources } from '@/domain/reader/contentSourcePreferences';
import {
  applyReaderChange,
  createEmptyReaderState,
  projectReaderCommand,
  projectReaderQueue,
  confirmsReaderProjection,
  type ReaderChange,
  type ReaderCommand,
  type ReaderState,
  type ReaderStatus
} from '@/domain/reader/readerRecordState';

type Operation = { readonly command: ReaderCommand; owner: AbortSignal };

export function createReaderCommandQueue() {
  let lifetime = new AbortController();
  let status: ReaderStatus = 'loading';
  let committed = createEmptyReaderState();
  let committedContentSources: CommittedContentSources | undefined;
  const pending: Operation[] = [];
  let projection = committed;
  const currentSnapshot = () => ({ data: projection, status, committedContentSources }) as const;
  let snapshot = currentSnapshot();
  const acceptCommitted = (next: ReaderState) => {
    if (status !== 'ready') committedContentSources = undefined;
    else if (!committedContentSources || next.settings.contentSources !== committed.settings.contentSources)
      committedContentSources = commitContentSources(next.settings.contentSources, committedContentSources);
    committed = next;
  };
  return {
    dataRef: {
      get current() {
        return projection;
      }
    },
    get signal() {
      return lifetime.signal;
    },
    get active() {
      return !lifetime.signal.aborted;
    },
    get status() {
      return status;
    },
    get snapshot() {
      if (
        snapshot.data !== projection ||
        snapshot.status !== status ||
        snapshot.committedContentSources !== committedContentSources
      )
        snapshot = currentSnapshot();
      return snapshot;
    },
    attached() {
      if (lifetime.signal.aborted) lifetime = new AbortController();
      for (const operation of pending) operation.owner = lifetime.signal;
      return lifetime;
    },
    current(owner: AbortSignal) {
      return !owner.aborted && lifetime.signal === owner;
    },
    restored(data: ReaderState, nextStatus: 'ready' | 'recovery') {
      if (status === 'restart-required') return;
      status = nextStatus;
      acceptCommitted(data);
      projection = projectReaderQueue(committed, pending);
    },
    enqueue(command: ReaderCommand): Readonly<Operation> | null {
      if (lifetime.signal.aborted || status !== 'ready') return null;
      const operation: Operation = { command, owner: lifetime.signal };
      pending.push(operation);
      projection = projectReaderCommand(projection, command);
      return operation;
    },
    requireRestart() {
      status = 'restart-required';
      committedContentSources = undefined;
    },
    settled(operation: Readonly<Operation>, change?: ReaderChange) {
      const previous = projection;
      const previousContentSources = committedContentSources;
      const matches =
        change && pending[0] === operation && confirmsReaderProjection(committed, operation.command, change);
      const index = pending.indexOf(operation);
      if (index >= 0) pending.splice(index, 1);
      if (change) acceptCommitted(matches && !pending.length ? projection : applyReaderChange(committed, change));
      if (!matches) projection = projectReaderQueue(committed, pending);
      return projection !== previous || committedContentSources !== previousContentSources;
    }
  };
}
