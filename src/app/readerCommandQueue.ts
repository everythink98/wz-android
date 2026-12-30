import { commitContentSources, type CommittedContentSources } from '@/domain/reader/contentSourcePreferences';
import { readerCollections } from '@/domain/reader/readerData';
import {
  applyReaderChange,
  createEmptyReaderState,
  projectReaderCommand,
  type ReaderChange,
  type ReaderCommand,
  type ReaderState,
  type ReaderStatus
} from '@/domain/reader/readerRecordState';

interface Operation {
  command: ReaderCommand;
}
interface Snapshot {
  data: ReaderState;
  status: ReaderStatus;
  committedContentSources?: CommittedContentSources;
}

// Reuse a published index only when the receipt really confirmed that view.
// Repeated visits touch no keys. Evictions, imports and rollbacks can change them.
function sameIndex(a: ReaderState, b: ReaderState) {
  return (
    a === b ||
    (a.settings === b.settings &&
      readerCollections.every((group) => {
        if (a.counts[group] !== b.counts[group]) return false;
        if (a[group] === b[group]) return true;
        const keys = Object.keys(a[group]);
        return (
          keys.length === Object.keys(b[group]).length &&
          keys.every(
            (key) => Object.hasOwn(b[group], key) && (group !== 'followedUsers' || a[group][key] === b[group][key])
          )
        );
      }))
  );
}

export function createReaderCommandQueue() {
  const pending = new Set<Operation>();
  let committed = createEmptyReaderState();
  let snapshot: Snapshot = { data: committed, status: 'loading' };
  let lifetime = new AbortController();

  function publish(data: ReaderState, status = snapshot.status) {
    const committedContentSources =
      status === 'ready'
        ? commitContentSources(committed.settings.contentSources, snapshot.committedContentSources)
        : undefined;
    if (
      snapshot.data !== data ||
      snapshot.status !== status ||
      snapshot.committedContentSources !== committedContentSources
    )
      snapshot = { data, status, committedContentSources };
  }
  function rebase(base: ReaderState, status = snapshot.status) {
    committed = base;
    let data = committed;
    for (const { command } of pending) data = projectReaderCommand(data, command);
    publish(data, status);
  }
  return {
    dataRef: {
      get current() {
        return snapshot.data;
      }
    },
    get signal() {
      return lifetime.signal;
    },
    get snapshot() {
      return snapshot;
    },
    get status() {
      return snapshot.status;
    },
    attached() {
      lifetime.abort();
      lifetime = new AbortController();
      return lifetime;
    },
    current: (owner: AbortSignal) => owner === lifetime.signal && !owner.aborted,
    restored(data: ReaderState, status: 'ready' | 'recovery') {
      if (snapshot.status !== 'restart-required') rebase(data, status);
    },
    enqueue(command: ReaderCommand) {
      if (snapshot.status !== 'ready' || lifetime.signal.aborted) return null;
      // A local write belongs to the queue across detach/attach cycles.
      const operation = { command };
      const next = projectReaderCommand(snapshot.data, command);
      pending.add(operation);
      publish(next);
      return operation;
    },
    requireRestart() {
      pending.clear();
      publish(committed, 'restart-required');
    },
    settled(operation: Operation, receipt?: ReaderChange) {
      if (!pending.delete(operation)) return;
      const saved = receipt ? applyReaderChange(committed, receipt) : committed;
      // The first pending command may have been applied in front of other previews.
      if (
        receipt &&
        sameIndex(saved, pending.size ? projectReaderCommand(committed, operation.command) : snapshot.data)
      ) {
        committed = pending.size ? saved : snapshot.data;
        publish(snapshot.data);
      } else rebase(saved);
    }
  };
}
