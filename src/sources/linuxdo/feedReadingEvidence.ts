import type { DiscourseTopicReading, Topic } from '@/domain/forum/models';
import { mergeTopics } from '@/domain/forum/feed';
import { shouldUpdateAccessRequirement } from '@/domain/forum/accessRequirements';

type LinuxDoResponseReadingEvidence = {
  scope: string;
  trustworthyUnseen: boolean;
  requiresBackfillConfirmation: boolean;
  malformedReading: boolean;
};

const linuxDoResponseReadingEvidence = new WeakMap<Topic, LinuxDoResponseReadingEvidence>();

const hasValidHighestPostNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

const isNonNegativeSafeInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

function hasMalformedLinuxDoReadingField(raw: Record<string, unknown>) {
  if (raw.last_read_post_number != null && !isNonNegativeSafeInteger(raw.last_read_post_number)) return true;
  if (raw.unread_posts != null && !isNonNegativeSafeInteger(raw.unread_posts)) return true;
  if (raw.unseen === true) {
    return (
      raw.last_read_post_number != null ||
      (raw.unread != null && raw.unread !== false) ||
      (raw.unread_posts != null && raw.unread_posts !== 0) ||
      (raw.new_posts != null && raw.new_posts !== 0)
    );
  }
  return false;
}

function mergeReadPostNumbers(current?: readonly number[], incoming?: readonly number[]) {
  if (!incoming?.length) return current ? [...current] : [];
  if (!current?.length) return [...new Set(incoming)];
  const merged = new Set(current);
  for (const floor of incoming) merged.add(floor);
  return [...merged];
}

function buildTopicReading(
  topicId: string,
  readPostNumbers: number[],
  {
    lastReadPostNumber,
    highestPostNumber,
    unreadPosts
  }: { lastReadPostNumber?: number | null; highestPostNumber?: number; unreadPosts?: number }
): DiscourseTopicReading {
  return {
    topicId,
    ...(lastReadPostNumber !== undefined ? { lastReadPostNumber } : {}),
    ...(highestPostNumber !== undefined ? { highestPostNumber } : {}),
    ...(unreadPosts !== undefined ? { unreadPosts } : {}),
    readPostNumbers
  };
}

function applyTopicReading(
  base: Topic,
  pinned: boolean | undefined,
  accessRequirement: Topic['accessRequirement'],
  reading: DiscourseTopicReading | undefined,
  evidence: LinuxDoResponseReadingEvidence | undefined
): Topic {
  const merged: Topic = {
    ...base,
    ...(pinned !== undefined ? { pinned } : {}),
    ...(accessRequirement ? { accessRequirement } : {}),
    ...(reading ? { reading } : {})
  };
  if (!reading && 'reading' in merged) delete merged.reading;
  setLinuxDoResponseReadingEvidence(merged, evidence);
  return merged;
}

function hasLinuxDoReadingChange(previous?: DiscourseTopicReading, next?: DiscourseTopicReading) {
  if (previous === next) return false;
  if (!previous || !next) return true;
  const a = previous.readPostNumbers ?? [];
  const b = next.readPostNumbers ?? [];
  return (
    previous.lastReadPostNumber !== next.lastReadPostNumber ||
    previous.highestPostNumber !== next.highestPostNumber ||
    previous.unreadPosts !== next.unreadPosts ||
    a.length !== b.length ||
    a.some((value, index) => value !== b[index])
  );
}

export function readingEvidenceForTopic(value: unknown): LinuxDoResponseReadingEvidence | undefined {
  return value && typeof value === 'object' ? linuxDoResponseReadingEvidence.get(value as Topic) : undefined;
}

export function setLinuxDoResponseReadingEvidence(topic: Topic, evidence?: LinuxDoResponseReadingEvidence) {
  if (!evidence || topic.source !== 'linuxdo' || topic.isPrivateMessage) return;
  const trustworthyUnseen =
    evidence.trustworthyUnseen &&
    !evidence.requiresBackfillConfirmation &&
    !evidence.malformedReading &&
    topic.reading?.lastReadPostNumber === undefined &&
    hasValidHighestPostNumber(topic.reading?.highestPostNumber) &&
    !topic.reading.unreadPosts &&
    !topic.reading.readPostNumbers?.length;
  linuxDoResponseReadingEvidence.set(topic, { ...evidence, trustworthyUnseen });
}

function sameResponseReadingConflict(
  first: Topic,
  second: Topic,
  firstEvidence?: LinuxDoResponseReadingEvidence,
  secondEvidence?: LinuxDoResponseReadingEvidence
) {
  if (
    firstEvidence?.requiresBackfillConfirmation ||
    secondEvidence?.requiresBackfillConfirmation ||
    firstEvidence?.malformedReading ||
    secondEvidence?.malformedReading
  )
    return true;
  const firstLast = first.reading?.lastReadPostNumber;
  const secondLast = second.reading?.lastReadPostNumber;
  if (firstLast !== undefined && secondLast !== undefined && firstLast !== secondLast) return true;
  const firstUnseen = firstEvidence?.trustworthyUnseen === true;
  const secondUnseen = secondEvidence?.trustworthyUnseen === true;
  if (firstUnseen !== secondUnseen) return true;
  const firstUnread = first.reading?.unreadPosts;
  const secondUnread = second.reading?.unreadPosts;
  if (firstUnread !== undefined && secondUnread !== undefined && firstUnread !== secondUnread) return true;
  const firstReadCount = first.reading?.readPostNumbers?.length ?? 0;
  const secondReadCount = second.reading?.readPostNumbers?.length ?? 0;
  return (
    ((firstLast === null || firstLast === 0 || firstUnseen) && secondReadCount > 0) ||
    ((secondLast === null || secondLast === 0 || secondUnseen) && firstReadCount > 0)
  );
}

export function mergeSameResponseDuplicateLinuxDoTopic(first: Topic, second: Topic): Topic {
  const firstEvidence = readingEvidenceForTopic(first);
  const secondEvidence = readingEvidenceForTopic(second);
  const scope = secondEvidence?.scope || firstEvidence?.scope;
  const pinned = first.pinned === true || second.pinned === true ? true : first.pinned;
  const accessRequirement = shouldUpdateAccessRequirement(first.accessRequirement, second.accessRequirement)
    ? second.accessRequirement
    : first.accessRequirement;

  const firstHigh = first.reading?.highestPostNumber;
  const secondHigh = second.reading?.highestPostNumber;
  const highestPostNumber =
    hasValidHighestPostNumber(firstHigh) && hasValidHighestPostNumber(secondHigh)
      ? Math.max(firstHigh, secondHigh)
      : hasValidHighestPostNumber(secondHigh)
        ? secondHigh
        : firstHigh;

  const conflict = sameResponseReadingConflict(first, second, firstEvidence, secondEvidence);
  let reading: DiscourseTopicReading | undefined;
  let nextEvidence: LinuxDoResponseReadingEvidence | undefined;
  if (conflict) {
    reading =
      highestPostNumber !== undefined ? { topicId: first.id, highestPostNumber, readPostNumbers: [] } : undefined;
    if (scope)
      nextEvidence = { scope, trustworthyUnseen: false, requiresBackfillConfirmation: true, malformedReading: false };
  } else {
    if (first.reading || second.reading) {
      reading = buildTopicReading(
        first.reading?.topicId || second.reading?.topicId || first.id,
        mergeReadPostNumbers(first.reading?.readPostNumbers, second.reading?.readPostNumbers),
        {
          lastReadPostNumber:
            first.reading?.lastReadPostNumber !== undefined
              ? first.reading.lastReadPostNumber
              : second.reading?.lastReadPostNumber,
          highestPostNumber,
          unreadPosts:
            first.reading?.unreadPosts !== undefined ? first.reading.unreadPosts : second.reading?.unreadPosts
        }
      );
    }
    if (scope) {
      nextEvidence = {
        scope,
        trustworthyUnseen: Boolean(firstEvidence?.trustworthyUnseen && secondEvidence?.trustworthyUnseen),
        requiresBackfillConfirmation: false,
        malformedReading: false
      };
    }
  }
  return applyTopicReading(first, pinned, accessRequirement, reading, nextEvidence);
}

function mergeSequentialLinuxDoReading(
  earlier?: DiscourseTopicReading,
  later?: DiscourseTopicReading,
  laterEvidence?: LinuxDoResponseReadingEvidence
): DiscourseTopicReading | undefined {
  if (laterEvidence?.requiresBackfillConfirmation) {
    const highestPostNumber = hasValidHighestPostNumber(later?.highestPostNumber)
      ? later.highestPostNumber
      : earlier?.highestPostNumber;
    return highestPostNumber !== undefined
      ? { topicId: earlier?.topicId || later?.topicId || '', highestPostNumber, readPostNumbers: [] }
      : undefined;
  }
  if (!later) return earlier;
  if (!earlier) return later;
  const floorChanged =
    later.lastReadPostNumber !== undefined && later.lastReadPostNumber !== earlier.lastReadPostNumber;
  const floorRegressed =
    later.lastReadPostNumber !== undefined && (later.lastReadPostNumber || 0) < (earlier.lastReadPostNumber || 0);
  return buildTopicReading(
    earlier.topicId || later.topicId,
    floorRegressed
      ? [...(later.readPostNumbers || [])]
      : mergeReadPostNumbers(earlier.readPostNumbers, later.readPostNumbers),
    {
      lastReadPostNumber:
        later.lastReadPostNumber !== undefined ? later.lastReadPostNumber : earlier.lastReadPostNumber,
      highestPostNumber: hasValidHighestPostNumber(later.highestPostNumber)
        ? later.highestPostNumber
        : earlier.highestPostNumber,
      unreadPosts: later.unreadPosts !== undefined ? later.unreadPosts : floorChanged ? undefined : earlier.unreadPosts
    }
  );
}

export function applyFeedTopicUpdate(earlier: Topic, later: Topic): Topic {
  const earlierEvidence = readingEvidenceForTopic(earlier);
  const laterEvidence = readingEvidenceForTopic(later);
  const pinned = earlier.pinned === true || later.pinned === true ? true : earlier.pinned;
  const updatedAccess = shouldUpdateAccessRequirement(earlier.accessRequirement, later.accessRequirement);
  const accessRequirement = updatedAccess ? later.accessRequirement : earlier.accessRequirement;
  const reading =
    earlier.source === 'linuxdo'
      ? mergeSequentialLinuxDoReading(earlier.reading, later.reading, laterEvidence)
      : earlier.reading;
  const readingChanged = earlier.source === 'linuxdo' && hasLinuxDoReadingChange(earlier.reading, reading);
  const nextEvidence: LinuxDoResponseReadingEvidence | undefined = laterEvidence
    ? {
        ...laterEvidence,
        trustworthyUnseen:
          laterEvidence.trustworthyUnseen &&
          !laterEvidence.requiresBackfillConfirmation &&
          reading?.lastReadPostNumber === undefined
      }
    : earlierEvidence && reading?.lastReadPostNumber === undefined
      ? earlierEvidence
      : undefined;
  const evidenceChanged =
    Boolean(earlierEvidence?.trustworthyUnseen) !== Boolean(nextEvidence?.trustworthyUnseen) ||
    Boolean(earlierEvidence?.requiresBackfillConfirmation) !== Boolean(nextEvidence?.requiresBackfillConfirmation) ||
    Boolean(earlierEvidence?.malformedReading) !== Boolean(nextEvidence?.malformedReading) ||
    earlierEvidence?.scope !== nextEvidence?.scope;
  if (pinned === earlier.pinned && !updatedAccess && !readingChanged && !evidenceChanged) return earlier;
  return applyTopicReading(earlier, pinned, accessRequirement, reading, nextEvidence);
}

export function stripLinuxDoTopicReading(topic: Topic): Topic {
  if (topic.source !== 'linuxdo' || (topic.reading === undefined && !linuxDoResponseReadingEvidence.has(topic)))
    return topic;
  const stripped: Topic = { ...topic };
  delete stripped.reading;
  return stripped;
}

export function mergeTopicsWithLinuxDoMetadata(current: Topic[], incoming: Topic[]): Topic[] {
  const merged = mergeTopics(current, incoming);
  const byId = new Map<string, Topic>();
  for (const page of [current, incoming]) {
    for (const topic of page) {
      if (topic.source !== 'linuxdo') continue;
      const earlier = byId.get(topic.id);
      byId.set(topic.id, earlier ? applyFeedTopicUpdate(earlier, topic) : topic);
    }
  }
  if (!byId.size) return merged;
  for (let index = 0; index < merged.length; index++) {
    const topic = merged[index]!;
    if (topic.source !== 'linuxdo') continue;
    const resolved = byId.get(topic.id)!;
    if (topic.duplicateSources?.length && !resolved.duplicateSources?.length) {
      const withDuplicateSources: Topic = { ...resolved, duplicateSources: topic.duplicateSources };
      setLinuxDoResponseReadingEvidence(withDuplicateSources, readingEvidenceForTopic(resolved));
      merged[index] = withDuplicateSources;
    } else {
      merged[index] = resolved;
    }
  }
  return merged;
}

export function isExplicitlyUnseenLinuxDoTopic(value: unknown, expectedScope?: string): boolean {
  const evidence = readingEvidenceForTopic(value);
  return Boolean(
    evidence?.trustworthyUnseen &&
    !evidence.requiresBackfillConfirmation &&
    !evidence.malformedReading &&
    (expectedScope === undefined || evidence.scope === expectedScope)
  );
}

export function hasTrustedLinuxDoFeedReading(value: unknown, expectedScope: string | undefined): boolean {
  const evidence = readingEvidenceForTopic(value);
  return Boolean(
    evidence && evidence.scope === expectedScope && !evidence.requiresBackfillConfirmation && !evidence.malformedReading
  );
}

export function linuxDoTopicRequiresReadingConfirmation(value: unknown, expectedScope?: string): boolean {
  const evidence = readingEvidenceForTopic(value);
  return Boolean(
    evidence?.requiresBackfillConfirmation && (expectedScope === undefined || evidence.scope === expectedScope)
  );
}

export function recordLinuxDoFeedReading(topic: Topic, raw: Record<string, unknown>, scope: string | null) {
  if (!scope || topic.isPrivateMessage) return;
  const malformedReading = hasMalformedLinuxDoReadingField(raw);
  setLinuxDoResponseReadingEvidence(topic, {
    scope,
    trustworthyUnseen: !malformedReading && raw.unseen === true && hasValidHighestPostNumber(raw.highest_post_number),
    requiresBackfillConfirmation: false,
    malformedReading
  });
}
