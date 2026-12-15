import type { Source } from '@/domain/forum/sourceCatalog';
import {
  applyReaderChange,
  createEmptyReaderState,
  projectReaderCommand,
  projectReaderQueue,
  readerCollections,
  readerCommandChange,
  type ReaderChange,
  type ReaderCommand,
  type ReaderState,
  type ReaderStatus
} from '@/domain/reader/readerRecordState';

type Operation = { readonly command: ReaderCommand; owner: AbortSignal };

function confirmsProjection(base: ReaderState, command: ReaderCommand, change: ReaderChange) {
  const expected = readerCommandChange(base, command);
  // A record's title or timestamp can change without changing its membership.
  const membership = change.membership.filter(
    (item) => Object.hasOwn(base[item.collection], item.key) !== item.present
  );
  if (membership.length !== expected.membership.length) return false;
  if (
    !membership.every((item, i) => {
      const other = expected.membership[i]!;
      return item.collection === other.collection && item.key === other.key && item.present === other.present;
    })
  )
    return false;
  if (
    !readerCollections.every(
      (key) => (change.counts[key] ?? base.counts[key]) === (expected.counts[key] ?? base.counts[key])
    )
  )
    return false;
  const settings = change.settings ?? base.settings;
  const projectedSettings = expected.settings ?? base.settings;
  return settings === projectedSettings || JSON.stringify(settings) === JSON.stringify(projectedSettings);
}

export function createReaderCommandQueue() {
  let lifetime = new AbortController();
  let status: ReaderStatus = 'loading';
  let committed = createEmptyReaderState();
  let committedContentSources: {
    preferences: ReaderState['settings']['contentSources'];
    disableCounts: Partial<Record<Source, number>>;
  } = { preferences: committed.settings.contentSources, disableCounts: {} };
  const pending: Operation[] = [];
  let projection = committed;
  // Between reads, a burst of commands can share the same unpublished collection copies.
  let published = projection;
  const expose = () => (published = projection);
  const currentSnapshot = () => ({ data: expose(), status, committedContentSources }) as const;
  let snapshot = currentSnapshot();
  const acceptCommitted = (next: ReaderState) => {
    committed = next;
    const preferences = next.settings.contentSources;
    const previous = committedContentSources.preferences;
    if (
      preferences === previous ||
      (preferences.length === previous.length &&
        preferences.every(
          (entry, index) => entry.source === previous[index]?.source && entry.enabled === previous[index]?.enabled
        ))
    )
      return;
    // React may render once for two committed writes. Keep a disable visible across a rapid re-enable.
    let { disableCounts } = committedContentSources;
    for (const { source, enabled } of preferences) {
      if (!enabled && previous.some((entry) => entry.source === source && entry.enabled))
        disableCounts = { ...disableCounts, [source]: (disableCounts[source] ?? 0) + 1 };
    }
    committedContentSources = { preferences, disableCounts };
  };
  const project = () => {
    projection = projectReaderQueue(committed, pending);
    published = projection;
  };
  const dataRef = {
    get current() {
      return expose();
    }
  };
  return {
    dataRef,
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
      acceptCommitted(data);
      status = nextStatus;
      project();
    },
    enqueue(command: ReaderCommand): Readonly<Operation> | null {
      if (lifetime.signal.aborted || status !== 'ready') return null;
      const operation: Operation = { command, owner: lifetime.signal };
      pending.push(operation);
      projection = projectReaderCommand(projection, command, published);
      return operation;
    },
    requireRestart() {
      status = 'restart-required';
    },
    settled(operation: Readonly<Operation>, change?: ReaderChange) {
      const previous = projection;
      const previousContentSources = committedContentSources;
      const matches = change && pending[0] === operation && confirmsProjection(committed, operation.command, change);
      const index = pending.indexOf(operation);
      if (index >= 0) pending.splice(index, 1);
      if (change) acceptCommitted(matches && !pending.length ? projection : applyReaderChange(committed, change));
      if (!matches) project();
      else if (!pending.length) published = projection;
      return projection !== previous || committedContentSources !== previousContentSources;
    }
  };
}
