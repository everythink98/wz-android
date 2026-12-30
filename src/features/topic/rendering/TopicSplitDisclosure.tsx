import {
  createContext,
  type ReactNode,
  useCallback,
  use,
  useLayoutEffect,
  useMemo,
  useState,
  useSyncExternalStore
} from 'react';
import type { CompiledForumContentRow, ForumContentAncestorFrame } from '@/domain/forum/topicContentSplit';
import { createListenerSet } from '@/domain/shared/listenerSet';
import { replaceEqualDeep } from '@tanstack/react-query';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import type { TopicContentItem, TopicRenderableContentRow } from '../model/topicOpeningPresentation';
import { topicListCompiledRow, topicListContentScope, type TopicListItem } from '../model/topicListModel';
import {
  createTerminalReportPresentation,
  prepareTerminalText,
  type TerminalDocument,
  type TerminalReportPresentation
} from './TerminalText';

type TopicSplitDisclosureKind = 'callout' | 'details';
type PrepareTab = (
  scopeKey: string,
  reportId: string,
  tabId: string,
  publish?: (doc: TerminalDocument) => void
) => Promise<unknown> | undefined;
type ConfirmTab = () => Promise<boolean>;
type SelectTabOptions = { defaultTabId?: string; ready?: Promise<unknown>; confirm?: ConfirmTab };

type TopicSplitDisclosureStoreValue = {
  imagePairs?: ReadonlyMap<TopicRenderableContentRow, TopicRenderableContentRow>;
  activeTabByKey: Readonly<Record<string, string>>;
  expandedByKey: Readonly<Record<string, boolean>>;
  galleries: Map<string, ReturnType<typeof createGalleryPosition>>;
  reports: Map<string, TerminalReportPresentation>;
  prepareTab?: PrepareTab;
  selectTab: (key: string, tabId: string, options?: SelectTabOptions) => void;
  toggle: (key: string, defaultExpanded: boolean) => void;
};

const TopicSplitDisclosureStoreContext = createContext<TopicSplitDisclosureStoreValue | null>(null);
const TopicSplitDisclosureScopeContext = createContext<string | null>(null);

type DisclosureBlocks = ReadonlyMap<string, readonly CompiledForumContentRow[]>;

export function topicDisclosureBlocks(
  opening: readonly TopicListItem[],
  replies: readonly TopicListItem[],
  answer: readonly TopicContentItem[]
): DisclosureBlocks | undefined {
  const blocks = new Map<string, CompiledForumContentRow[]>();
  const add = (key: string, row: CompiledForumContentRow) => {
    const rows = blocks.get(key);
    if (rows) rows.push(row);
    else blocks.set(key, [row]);
  };
  const visit = (row: CompiledForumContentRow, scope: string) => {
    if (row.type === 'terminalReportHeader') add(topicTerminalReportKey(scope, row.semanticId), row);
    if (row.type === 'disclosureHeader') add(topicSplitDisclosureKey(scope, row.disclosureKind, row.semanticId), row);
    for (const frame of row.ancestorFrames) {
      if (frame.kind === 'terminalTab') add(topicTerminalReportKey(scope, frame.reportSemanticId), row);
      if (frame.kind === 'details' || frame.kind === 'callout')
        add(topicSplitDisclosureKey(scope, frame.kind, frame.semanticId), row);
    }
  };
  for (const items of [opening, replies]) {
    for (const item of items) {
      const row = topicListCompiledRow(item);
      if (row && (row.ancestorFrames.length || row.type === 'terminalReportHeader' || row.type === 'disclosureHeader'))
        visit(row, topicListContentScope(item));
    }
  }
  for (const item of answer) if ('row' in item) visit(item.row, 'accepted-answer');
  return blocks.size ? blocks : undefined;
}

export function createTerminalTabPreparer(
  blocks: DisclosureBlocks | undefined,
  {
    fontScale,
    highlightColor,
    replyHighlightQuery
  }: {
    fontScale: number;
    highlightColor: string;
    replyHighlightQuery: string;
  }
): PrepareTab | undefined {
  if (!blocks) return;
  return (scope, reportId, tabId, publish) => {
    const rows = blocks.get(topicTerminalReportKey(scope, reportId));
    if (!rows) return;
    const query = scope === 'opening' ? '' : replyHighlightQuery;
    const pending: Promise<void>[] = [];
    for (const row of rows) {
      if (row.type !== 'codeBlock' || row.variant !== 'terminal') continue;
      const tab = row.ancestorFrames.find(
        (frame) => frame.kind === 'terminalTab' && frame.reportSemanticId === reportId && frame.tabId === tabId
      );
      if (tab?.kind !== 'terminalTab') continue;
      const ready = prepareTerminalText(
        { row, query, highlightColor, fontScale },
        tab.singleTerminalBlock ? publish : undefined
      );
      if (ready) pending.push(ready);
    }
    return pending.length ? Promise.all(pending) : undefined;
  };
}

type TopicSplitDisclosureState = {
  blocks?: DisclosureBlocks;
  activeTabByKey: Record<string, string>;
  expandedByKey: Record<string, boolean>;
  scope: {
    identity?: string;
    galleries: Map<string, ReturnType<typeof createGalleryPosition>>;
    reports: Map<string, TerminalReportPresentation>;
    pendingTabs: Map<string, { tabId: string }>;
  };
};

function createGalleryPosition() {
  let index = 0;
  const listeners = createListenerSet();
  return {
    getSnapshot: () => index,
    subscribe: listeners.subscribe,
    select: (next: number) => {
      if (index === next) return;
      index = next;
      listeners.notify();
    }
  };
}

function initialDisclosureState(identity?: string, blocks?: DisclosureBlocks): TopicSplitDisclosureState {
  return {
    blocks,
    activeTabByKey: {},
    expandedByKey: {},
    scope: { identity, galleries: new Map(), reports: new Map(), pendingTabs: new Map() }
  };
}

// A semantic ID describes a path, so a refreshed post can reuse it for different content.
function refreshDisclosureState(state: TopicSplitDisclosureState, blocks?: DisclosureBlocks) {
  const changed = new Set<string>();
  for (const [key, previous] of state.blocks ?? []) {
    if (replaceEqualDeep(previous, blocks?.get(key)) !== previous) changed.add(key);
  }
  if (!changed.size) return { ...state, blocks };
  const activeTabByKey = { ...state.activeTabByKey };
  const expandedByKey = { ...state.expandedByKey };
  const reports = new Map(state.scope.reports);
  const pendingTabs = new Map(state.scope.pendingTabs);
  for (const key of changed) {
    delete expandedByKey[key];
    reports.delete(key);
    pendingTabs.delete(key);
    const selected = activeTabByKey[key];
    if (!selected) continue;
    const tabTitle = (rows?: readonly CompiledForumContentRow[]) => {
      for (const row of rows ?? []) {
        if (row.type !== 'terminalReportHeader') continue;
        const tab = row.tabs.find((item) => item.id === selected);
        if (tab) return tab.title;
      }
    };
    const title = tabTitle(blocks?.get(key));
    if (!title || title !== tabTitle(state.blocks?.get(key))) delete activeTabByKey[key];
  }
  return { blocks, activeTabByKey, expandedByKey, scope: { ...state.scope, reports, pendingTabs } };
}

export function useTopicSplitDisclosureStore(
  identity?: string,
  prepareTab?: PrepareTab,
  imagePairs?: TopicSplitDisclosureStoreValue['imagePairs'],
  blocks?: DisclosureBlocks
) {
  const [state, setState] = useState(() => initialDisclosureState(identity, blocks));
  const { activeTabByKey, expandedByKey, scope } = state;
  const currentScope = useCommittedRef(scope);
  if (scope.identity !== identity) setState(initialDisclosureState(identity, blocks));
  else if (state.blocks !== blocks) setState(refreshDisclosureState(state, blocks));
  useLayoutEffect(() => () => scope.pendingTabs.clear(), [scope]);
  const selectTab = useCallback(
    (key: string, tabId: string, { defaultTabId, ready, confirm }: SelectTabOptions = {}) => {
      if (scope !== currentScope.current) return;
      const request = { tabId };
      scope.pendingTabs.set(key, request);
      const finish = (accepted: boolean) => {
        const owner = currentScope.current;
        if (owner.pendingTabs.get(key) !== request) return;
        owner.pendingTabs.delete(key);
        if (!accepted) return;
        setState((current) => {
          if (current.scope !== owner || (current.activeTabByKey[key] ?? defaultTabId) === tabId) return current;
          return { ...current, activeTabByKey: { ...current.activeTabByKey, [key]: tabId } };
        });
      };
      const decide = () => {
        if (currentScope.current.pendingTabs.get(key) !== request) return;
        if (confirm) void confirm().then(finish, () => finish(false));
        else finish(true);
      };
      // A failed background preparation can still render through the synchronous constructor.
      if (ready) void ready.then(decide, decide);
      else decide();
    },
    [currentScope, scope]
  );
  const toggle = useCallback(
    (key: string, defaultExpanded: boolean) => {
      setState((current) => {
        if (current.scope !== scope) return current;
        const expanded = current.expandedByKey;
        return {
          ...current,
          expandedByKey: {
            ...expanded,
            [key]: Object.prototype.hasOwnProperty.call(expanded, key) ? !expanded[key] : !defaultExpanded
          }
        };
      });
    },
    [scope]
  );
  return useMemo(
    () => ({
      activeTabByKey,
      expandedByKey,
      galleries: scope.galleries,
      imagePairs,
      reports: scope.reports,
      prepareTab,
      selectTab,
      toggle
    }),
    [activeTabByKey, expandedByKey, scope, imagePairs, prepareTab, selectTab, toggle]
  );
}

export function TopicSplitDisclosureProvider({
  children,
  value
}: {
  children: ReactNode;
  value: TopicSplitDisclosureStoreValue;
}) {
  return (
    <TopicSplitDisclosureStoreContext.Provider value={value}>{children}</TopicSplitDisclosureStoreContext.Provider>
  );
}

export function TopicSplitDisclosureScope({ children, scopeKey }: { children: ReactNode; scopeKey: string }) {
  return (
    <TopicSplitDisclosureScopeContext.Provider value={scopeKey}>{children}</TopicSplitDisclosureScopeContext.Provider>
  );
}

export function useTopicSplitDisclosureScopeKey() {
  return use(TopicSplitDisclosureScopeContext);
}

export function useTerminalImagePeer(row: TopicRenderableContentRow) {
  return use(TopicSplitDisclosureStoreContext)?.imagePairs?.get(row);
}

export function useTopicImageGallery(semanticId: string) {
  const store = use(TopicSplitDisclosureStoreContext);
  const scopeKey = useTopicSplitDisclosureScopeKey();
  if (!store || !scopeKey) throw new Error('TopicSplitDisclosureProvider and scope are required');
  const key = `${scopeKey}\u0000imageGallery\u0000${semanticId}`;
  let gallery = store.galleries.get(key);
  if (!gallery) {
    gallery = createGalleryPosition();
    store.galleries.set(key, gallery);
  }
  const index = useSyncExternalStore(gallery.subscribe, gallery.getSnapshot, gallery.getSnapshot);
  return { index, select: gallery.select };
}

function topicSplitDisclosureKey(scopeKey: string, kind: TopicSplitDisclosureKind, semanticId: string) {
  return `${scopeKey}\u0000${kind}\u0000${semanticId}`;
}

function topicTerminalReportKey(scopeKey: string, semanticId: string) {
  return `${scopeKey}\u0000terminalReport\u0000${semanticId}`;
}

export function useTerminalReportPresentation(semanticId?: string) {
  if (!semanticId || !createTerminalReportPresentation) return;
  const store = use(TopicSplitDisclosureStoreContext);
  const scopeKey = use(TopicSplitDisclosureScopeContext);
  if (!store || !scopeKey) return;
  const key = topicTerminalReportKey(scopeKey, semanticId);
  const existing = store.reports.get(key);
  if (existing) return existing;
  const report = createTerminalReportPresentation();
  store.reports.set(key, report);
  return report;
}

function frameExpanded(
  frame: Extract<ForumContentAncestorFrame, { kind: 'callout' | 'details' }>,
  scopeKey: string,
  store: Pick<TopicSplitDisclosureStoreValue, 'expandedByKey'>
) {
  const key = topicSplitDisclosureKey(scopeKey, frame.kind, frame.semanticId);
  return store.expandedByKey[key] ?? frame.defaultExpanded;
}

export function topicSemanticRowVisible(
  row: CompiledForumContentRow,
  scopeKey: string,
  store: Pick<TopicSplitDisclosureStoreValue, 'activeTabByKey' | 'expandedByKey'>
) {
  return row.ancestorFrames.every((frame) => {
    if (frame.kind === 'callout' || frame.kind === 'details') return frameExpanded(frame, scopeKey, store);
    if (frame.kind !== 'terminalTab') return true;
    const key = topicTerminalReportKey(scopeKey, frame.reportSemanticId);
    return (store.activeTabByKey[key] || frame.defaultTabId) === frame.tabId;
  });
}

export function useTopicSplitDisclosure({
  defaultExpanded,
  kind,
  semanticId
}: {
  defaultExpanded: boolean;
  kind: TopicSplitDisclosureKind;
  semanticId: string;
}) {
  const store = use(TopicSplitDisclosureStoreContext);
  const scopeKey = useTopicSplitDisclosureScopeKey();
  if (!store || !scopeKey) throw new Error('TopicSplitDisclosureProvider and scope are required');
  const key = topicSplitDisclosureKey(scopeKey, kind, semanticId);
  const expanded = store.expandedByKey[key] ?? defaultExpanded;
  const toggle = useCallback(() => store.toggle(key, defaultExpanded), [defaultExpanded, key, store]);
  return { expanded, toggle };
}

export function useTopicTerminalReport({ defaultTabId, semanticId }: { defaultTabId: string; semanticId: string }) {
  const store = use(TopicSplitDisclosureStoreContext);
  const scopeKey = useTopicSplitDisclosureScopeKey();
  const presentation = useTerminalReportPresentation(semanticId);
  if (!store || !scopeKey) throw new Error('TopicSplitDisclosureProvider and scope are required');
  const key = topicTerminalReportKey(scopeKey, semanticId);
  const { activeTabByKey, prepareTab, selectTab } = store;
  const activeTabId = activeTabByKey[key] || defaultTabId;
  const select = useCallback(
    (tabId: string, eventTime = -1) => {
      let document: TerminalDocument | null = null;
      const ready = prepareTab?.(scopeKey, semanticId, tabId, (value) => {
        document = value;
      });
      selectTab(key, tabId, {
        defaultTabId,
        ready,
        confirm: presentation ? () => presentation.choose(tabId, eventTime, document) : undefined
      });
    },
    [defaultTabId, key, prepareTab, presentation, scopeKey, semanticId, selectTab]
  );
  return { activeTabId, presentation, select };
}
