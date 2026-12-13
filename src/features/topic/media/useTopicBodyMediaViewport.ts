import { projectRegionRows, sameMediaSequence } from './mediaSequence';
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { topicListCompiledRow, topicListContentScope, type TopicListItem } from '../model/topicListModel';

type ViewableTopicListItem = {
  index?: number | null;
  isViewable?: boolean;
  item: TopicListItem;
};

type RegionSnapshot = {
  identity: string;
  rowKeys: readonly string[];
};

type ViewportSnapshot = {
  regions: readonly RegionSnapshot[];
  rowKeys: readonly string[];
  scrollingForward: boolean;
  sessionIdentity: string;
  visibleIndexSpan: number;
  visibleRowKeys: readonly string[];
};

type ViewportItemMetadata = {
  indexByKey: ReadonlyMap<string, number>;
  regionMembership: ReadonlyMap<string, readonly string[]>;
  regionsByIndex: ReadonlyMap<number, readonly string[]>;
};

function dynamicRegionIdentities(item: TopicListItem) {
  const identities: string[] = [];
  if (item.type === 'topicQuoteContent' || item.type === 'replyQuoteContent')
    identities.push(`quote:${item.instanceKey}`);
  else if (item.type === 'topicQuoteSummary') identities.push(`quote:${item.content.instanceKey}`);
  else if (item.type === 'replyQuoteSummary') identities.push(`quote:${item.key}`);
  else if (item.type === 'topicAcceptedAnswer') identities.push(`accepted:${item.key}`);

  const row = topicListCompiledRow(item);
  // Ordinary rows never need a region key, which can include a hash of the reply body.
  if (!row || (!row.ancestorFrames.length && row.type !== 'disclosureHeader' && row.type !== 'terminalReportHeader'))
    return identities;
  const scope = topicListContentScope(item, 'media');
  if (!scope) return identities;
  if (row.type === 'disclosureHeader') {
    identities.push(`${scope}:disclosure:${row.disclosureKind}:${row.semanticId}`);
  }
  if (row.type === 'terminalReportHeader') identities.push(`${scope}:terminal:${row.semanticId}`);
  for (const frame of row.ancestorFrames) {
    if (frame.kind === 'details' || frame.kind === 'callout') {
      identities.push(`${scope}:disclosure:${frame.kind}:${frame.semanticId}`);
    } else if (frame.kind === 'terminalTab') {
      identities.push(`${scope}:terminal:${frame.reportSemanticId}`);
    }
  }
  return identities.length > 1 ? [...new Set(identities)] : identities;
}

function createViewportItemMetadata(items: readonly TopicListItem[]): ViewportItemMetadata {
  const indexByKey = new Map<string, number>();
  const membership = new Map<string, string[]>();
  const regionsByIndex = new Map<number, readonly string[]>();
  items.forEach((item, index) => {
    indexByKey.set(item.key, index);
    const regions = dynamicRegionIdentities(item);
    if (!regions.length) return;
    regionsByIndex.set(index, regions);
    for (const identity of regions) {
      const rowKeys = membership.get(identity);
      if (rowKeys) rowKeys.push(item.key);
      else membership.set(identity, [item.key]);
    }
  });
  return { indexByKey, regionMembership: membership, regionsByIndex };
}

function sameSnapshot(left: ViewportSnapshot, right: ViewportSnapshot) {
  if (left === right) return true;
  return (
    left.sessionIdentity === right.sessionIdentity &&
    left.scrollingForward === right.scrollingForward &&
    left.visibleIndexSpan === right.visibleIndexSpan &&
    sameMediaSequence(left.rowKeys, right.rowKeys) &&
    sameMediaSequence(left.visibleRowKeys, right.visibleRowKeys) &&
    left.regions.length === right.regions.length &&
    left.regions.every(
      (region, index) =>
        region.identity === right.regions[index]?.identity &&
        sameMediaSequence(region.rowKeys, right.regions[index]?.rowKeys || [])
    )
  );
}

function emptySnapshot(sessionIdentity: string): ViewportSnapshot {
  return {
    regions: [],
    rowKeys: [],
    scrollingForward: true,
    sessionIdentity,
    visibleIndexSpan: 0,
    visibleRowKeys: []
  };
}

function directionalWindowIndexes(visibleIndexes: readonly number[], scrollingForward: boolean, itemCount: number) {
  const firstVisibleIndex = visibleIndexes[0];
  const lastVisibleIndex = visibleIndexes.at(-1);
  if (firstVisibleIndex === undefined || lastVisibleIndex === undefined) return [];
  const nearbyIndexes = scrollingForward
    ? [lastVisibleIndex + 1, lastVisibleIndex + 2, firstVisibleIndex - 1]
    : [firstVisibleIndex - 1, firstVisibleIndex - 2, lastVisibleIndex + 1];
  // The visible indexes are sorted and unique. Each neighbor lies strictly outside that range.
  return visibleIndexes.concat(nearbyIndexes.filter((index) => index >= 0 && index < itemCount));
}

function reconcileSnapshot(
  snapshot: ViewportSnapshot,
  items: readonly TopicListItem[],
  metadata: ViewportItemMetadata,
  sessionIdentity: string
): ViewportSnapshot {
  if (snapshot.sessionIdentity !== sessionIdentity) return emptySnapshot(sessionIdentity);

  const { indexByKey, regionMembership: membership, regionsByIndex } = metadata;
  const changedRegions = snapshot.regions.filter(
    (region) => !sameMediaSequence(region.rowKeys, membership.get(region.identity) || [])
  );
  const present = (key: string) => indexByKey.has(key);
  if (!changedRegions.length && snapshot.rowKeys.every(present) && snapshot.visibleRowKeys.every(present))
    return snapshot;
  const stableRowKeys = snapshot.rowKeys.filter(present);
  const stableVisibleRowKeys = snapshot.visibleRowKeys.filter(present);
  if (!changedRegions.length) {
    return { ...snapshot, rowKeys: stableRowKeys, visibleRowKeys: stableVisibleRowKeys };
  }

  const projectedVisibleRowKeys = new Set(stableVisibleRowKeys);
  const missingKeys = snapshot.visibleRowKeys.filter((key) => !indexByKey.has(key));
  for (const region of changedRegions) {
    const replacements = projectRegionRows(region.rowKeys, membership.get(region.identity), missingKeys);
    for (const key of replacements) if (key) projectedVisibleRowKeys.add(key);
  }

  const candidateIndexes = Array.from(projectedVisibleRowKeys, (key) => indexByKey.get(key)!).sort((a, b) => a - b);
  const firstVisibleIndex = candidateIndexes[0];
  if (firstVisibleIndex === undefined) {
    return { ...snapshot, regions: [], rowKeys: stableRowKeys, visibleRowKeys: stableVisibleRowKeys };
  }

  const changedRegionIds = new Set(changedRegions.map((region) => region.identity));
  const stableRowKeySet = new Set(stableRowKeys);
  // Expansion leaves the rows above it in place but can push the following row far beyond the measured window.
  const projectedVisibleIndexes = candidateIndexes.filter(
    (index) => index - firstVisibleIndex <= snapshot.visibleIndexSpan
  );
  const visibleRowKeys = projectedVisibleIndexes.map((index) => items[index].key);
  const rowKeys = directionalWindowIndexes(projectedVisibleIndexes, snapshot.scrollingForward, items.length)
    .filter(
      (index) =>
        stableRowKeySet.has(items[index].key) || regionsByIndex.get(index)?.some((id) => changedRegionIds.has(id))
    )
    .map((index) => items[index].key);
  const visibleRegions = new Set(projectedVisibleIndexes.flatMap((index) => regionsByIndex.get(index) || []));
  const regions = snapshot.regions
    .filter((region) => visibleRegions.has(region.identity))
    .map((region) => ({ identity: region.identity, rowKeys: membership.get(region.identity) || [] }));
  return { ...snapshot, regions, rowKeys, visibleRowKeys };
}

export function useTopicBodyMediaViewport({
  items,
  sessionIdentity
}: {
  items: readonly TopicListItem[];
  sessionIdentity: string;
}) {
  const [snapshot, setSnapshot] = useState<ViewportSnapshot>(() => emptySnapshot(sessionIdentity));
  const snapshotRef = useRef(snapshot);
  const previousVisibleRef = useRef({ firstKey: '', firstIndex: -1, scrollingForward: true, sessionIdentity });
  const itemMetadata = useMemo(() => createViewportItemMetadata(items), [items]);
  const reconciledSnapshot = useMemo(
    () => reconcileSnapshot(snapshot, items, itemMetadata, sessionIdentity),
    [itemMetadata, items, sessionIdentity, snapshot]
  );

  useLayoutEffect(() => {
    snapshotRef.current = reconciledSnapshot;
    if (!sameSnapshot(snapshot, reconciledSnapshot)) setSnapshot(reconciledSnapshot);
  }, [reconciledSnapshot, snapshot]);

  const observeViewableItems = useCallback(
    ({ viewableItems }: { viewableItems: readonly ViewableTopicListItem[] }) => {
      const { indexByKey, regionMembership: membership, regionsByIndex } = itemMetadata;
      const visible = new Set<number>();
      for (const { index, isViewable, item } of viewableItems) {
        if (isViewable === false) continue;
        const stableIndex = indexByKey.get(item.key);
        if (stableIndex !== undefined) visible.add(stableIndex);
        else if (typeof index === 'number' && items[index]?.key === item.key) visible.add(index);
      }
      const visibleIndexes = [...visible].sort((left, right) => left - right);
      const firstVisibleIndex = visibleIndexes[0];
      const previous = previousVisibleRef.current;
      const previousFirstIndex = indexByKey.get(previous.firstKey) ?? previous.firstIndex;
      const scrollingForward =
        previous.sessionIdentity !== sessionIdentity || previousFirstIndex < 0
          ? true
          : firstVisibleIndex === undefined || firstVisibleIndex === previousFirstIndex
            ? previous.scrollingForward
            : firstVisibleIndex > previousFirstIndex;
      previousVisibleRef.current = {
        firstKey: firstVisibleIndex === undefined ? '' : items[firstVisibleIndex].key,
        firstIndex: firstVisibleIndex ?? -1,
        scrollingForward,
        sessionIdentity
      };

      const keysAt = (indexes: readonly number[]) => indexes.map((index) => items[index]?.key).filter(Boolean);
      const visibleRowKeys = keysAt(visibleIndexes);
      const rowKeys = keysAt(directionalWindowIndexes(visibleIndexes, scrollingForward, items.length));
      const activeRegionIdentities = [...new Set(visibleIndexes.flatMap((index) => regionsByIndex.get(index) || []))];
      const nextSnapshot = {
        regions: activeRegionIdentities.map((identity) => ({ identity, rowKeys: membership.get(identity) || [] })),
        rowKeys,
        scrollingForward,
        sessionIdentity,
        visibleIndexSpan: (visibleIndexes.at(-1) ?? 0) - (firstVisibleIndex ?? 0),
        visibleRowKeys
      };
      if (sameSnapshot(snapshotRef.current, nextSnapshot)) return;
      snapshotRef.current = nextSnapshot;
      setSnapshot((current) => (sameSnapshot(current, nextSnapshot) ? current : nextSnapshot));
    },
    [itemMetadata, items, sessionIdentity]
  );

  return {
    observeViewableItems,
    visibleRowKeys: reconciledSnapshot.visibleRowKeys,
    viewportRowKeys: reconciledSnapshot.rowKeys
  };
}
