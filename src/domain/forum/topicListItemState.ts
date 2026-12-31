import type { ReaderMembership } from '@/domain/reader/readerRecordState';
import { topicKey } from './entityKeys';
import type { ReaderSettings } from '@/domain/reader/readerData';
import { createListenerSet } from '@/domain/shared/listenerSet';
import type { Topic } from './models';
import type { DiscourseVisitedState } from './discourseReading';

export interface TopicListItemState {
  favorite: boolean;
  listDensity: ReaderSettings['listDensity'];
  read: boolean;
  hasNewReplies?: boolean;
}
export interface TopicListItemStateIndex {
  reading?: DiscourseVisitedState;
  favorites: ReaderMembership['favorites'];
  history: ReaderMembership['history'];
  listDensity: ReaderSettings['listDensity'];
}

type TopicListItemStateData = Pick<ReaderMembership, 'favorites' | 'history'> & {
  reading?: DiscourseVisitedState;
  settings: Pick<ReaderSettings, 'listDensity'>;
};

export function createTopicListItemStateIndex(data: TopicListItemStateData): TopicListItemStateIndex {
  return {
    ...(data.reading ? { reading: data.reading } : {}),
    favorites: data.favorites,
    history: data.history,
    listDensity: data.settings.listDensity
  };
}

export function getTopicListItemStateFromIndex(index: TopicListItemStateIndex, topic: Topic): TopicListItemState {
  const key = topicKey(topic);
  return {
    favorite: Object.hasOwn(index.favorites, key),
    listDensity: index.listDensity,
    read: isTopicVisited(index.history, topic, index.reading?.visited),
    ...(topic.source === 'linuxdo' && !topic.isPrivateMessage && index.reading?.hasNewReplies.has(topic.id)
      ? { hasNewReplies: true }
      : {})
  };
}

type TopicListItemSelection = {
  getSnapshot(): TopicListItemState;
  subscribe(listener: () => void): () => void;
};

export function sameTopicListItemState(a: TopicListItemState, b: TopicListItemState) {
  return (
    a === b ||
    (a.favorite === b.favorite &&
      a.read === b.read &&
      a.hasNewReplies === b.hasNewReplies &&
      a.listDensity === b.listDensity)
  );
}

export function createTopicListItemStateStore(initial: TopicListItemStateIndex) {
  let index = initial;
  const listeners = createListenerSet();
  return {
    getSnapshot: () => index,
    subscribe: listeners.subscribe,
    select(topic: Topic): TopicListItemSelection {
      let currentIndex = index;
      let snapshot = getTopicListItemStateFromIndex(index, topic);
      const getSnapshot = () => {
        if (currentIndex !== index) {
          currentIndex = index;
          const next = getTopicListItemStateFromIndex(index, topic);
          if (!sameTopicListItemState(next, snapshot)) snapshot = next;
        }
        return snapshot;
      };
      return {
        getSnapshot,
        subscribe(listener) {
          let previous = getSnapshot();
          return listeners.subscribe(() => {
            const next = getSnapshot();
            if (next === previous) return;
            previous = next;
            listener();
          });
        }
      };
    },
    setIndex(next: TopicListItemStateIndex) {
      if (
        next.history === index.history &&
        next.favorites === index.favorites &&
        next.listDensity === index.listDensity &&
        next.reading === index.reading
      )
        return;
      index = next;
      listeners.notify();
    }
  };
}

export type TopicListItemStateSource =
  | TopicListItemStateIndex
  | Pick<ReturnType<typeof createTopicListItemStateStore>, 'select' | 'getSnapshot' | 'subscribe'>;

export function selectTopicListItemState(source: TopicListItemStateSource, topic: Topic): TopicListItemSelection {
  if ('select' in source) return source.select(topic);
  const snapshot = getTopicListItemStateFromIndex(source, topic);
  return { getSnapshot: () => snapshot, subscribe: () => () => undefined };
}

export function isTopicVisited(history: ReaderMembership['history'], topic: Topic, visited?: ReadonlySet<string>) {
  return (
    Object.hasOwn(history, topicKey(topic)) ||
    (topic.source === 'linuxdo' && !topic.isPrivateMessage && !!visited?.has(topic.id))
  );
}
