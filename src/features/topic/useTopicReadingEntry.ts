import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Topic, TopicDetail, TopicLocationTarget } from '@/domain/forum/models';
import { topicKey } from '@/domain/reader/readerData';
import { readHistoryReplyBaseline } from '@/platform/storage/readerDataStore';
import type { ReaderCommand } from '@/domain/reader/readerRecordState';
import { readingResumeAnchor } from '@/domain/forum/discourseReading';
import type { ReadGateway } from '@/sources/readGateway';

import { topicEntryVisibility, type TopicEntryVisit } from './model/topicEntryVisit';
import type { EntryChoice } from './useTopicLocationRequest';

export function useTopicReadingEntry({
  active,
  focused,
  topic,
  detail,
  updatedAt,
  location,
  hasCachedFloor,
  visit,
  gateway,
  commit
}: {
  active: boolean;
  focused: boolean;
  topic: Topic;
  detail: TopicDetail | null;
  updatedAt: number;
  location?: TopicLocationTarget;
  hasCachedFloor: (floor: number) => boolean;
  visit: TopicEntryVisit;
  gateway: Pick<ReadGateway, 'reading' | 'getTopicReading'>;
  commit: (command: ReaderCommand) => void;
}) {
  const { reading, getTopicReading } = gateway;
  const visibility = topicEntryVisibility(topic, detail);
  const ordinaryTopic = topic.source === 'linuxdo' && visibility.kind !== 'private';
  const readerTopic = visibility.kind === 'public' ? visibility.topic : undefined;
  const enabled = ordinaryTopic && reading !== undefined;
  const key = topicKey(topic);
  const [baseline, setBaseline] = useState<{ key: string } & Pick<Topic, 'replyCount' | 'replyWatermark'>>();
  const recorded = useRef<{ key: string; revision?: string } | null>(null);
  const [decisionReleased, releaseDecision] = useState<TopicEntryVisit>();
  const canRegister = visit.cached || Boolean(detail);
  function choose(): EntryChoice | undefined {
    if (!enabled) return { location };
    const current = reading.state()[topic.id];
    const cached =
      visit.cached && detail && current?.anchor && (current.anchor.floor <= 1 || hasCachedFloor(current.anchor.floor));
    if (!location && reading.scope() && !cached && !(active && (visit.settled || decisionReleased === visit))) return;
    const anchor = location ? undefined : readingResumeAnchor(current);
    return {
      location:
        location ??
        (anchor &&
          (anchor.floor <= 1
            ? { kind: 'opening' }
            : { kind: 'reply', target: { floor: anchor.floor, readingResume: true } })),
      anchor,
      baseline: current?.highestKnown || undefined,
      highest: current?.server.highestPostNumber,
      waitFor:
        anchor && anchor.floor > 1 && !cached ? 'window' : anchor || location?.kind === 'reply' ? 'viewport' : undefined
    };
  }

  // Non-Discourse unread counts compare against the value before this visit.
  useEffect(() => {
    if (!readerTopic || ordinaryTopic || !detail || baseline?.key === key) return;
    let current = true;
    void readHistoryReplyBaseline(key).then(
      (value) => {
        if (current) setBaseline({ key, ...value });
      },
      () => {
        if (current) setBaseline({ key });
      }
    );
    return () => {
      current = false;
    };
  }, [baseline, detail, key, ordinaryTopic, readerTopic]);

  useLayoutEffect(() => {
    if (!active || !readerTopic || (!ordinaryTopic && (!detail || !updatedAt || baseline?.key !== key))) return;
    const revision = detail && updatedAt ? `${updatedAt}:${detail.replyCount}:${detail.replyWatermark}` : undefined;
    if (recorded.current?.key !== key) {
      const entry = ordinaryTopic ? readerTopic : detail!;
      recorded.current = { key, revision: entry === detail ? revision : undefined };
      commit({ type: 'visit', topic: entry, at: new Date().toISOString() });
    }
    if (!detail || detail.isSummaryPlaceholder || !revision || recorded.current.revision === revision) return;
    recorded.current = { key, revision };
    commit({ type: 'topic-summary', topic: detail });
  }, [active, baseline, commit, detail, key, ordinaryTopic, readerTopic, updatedAt]);

  useEffect(() => {
    if (!focused || !enabled || !canRegister) return;
    // Another consumer may have supplied the in-flight Query without registering this entry.
    const controller = new AbortController();
    if (!visit.claimVisit(controller.signal, 'cached')) return;
    void getTopicReading(topic.id, { signal: controller.signal, trackVisit: true })
      .catch(() => undefined)
      .finally(() => {
        if (controller.signal.aborted) return;
        visit.settleRequest(controller.signal);
        releaseDecision(visit);
      });
    return () => controller.abort();
  }, [focused, canRegister, enabled, getTopicReading, topic.id, visit]);

  useEffect(() => {
    if (!active || !enabled || !canRegister || location || visit.settled || decisionReleased === visit) return;
    const timer = setTimeout(() => releaseDecision(visit), 1000);
    return () => clearTimeout(timer);
  }, [active, canRegister, decisionReleased, enabled, location, visit]);

  return { choose, baseline: baseline?.key === key ? baseline : undefined };
}
