import type { AccessRequirement, DiscourseTopicReading, Topic } from '@/domain/forum/models';
import { mergeTopics } from '@/domain/forum/feed';
import { accessRequirementLevelValue, accessRequirementSpecificity } from '@/domain/forum/presentation';

type LinuxDoResponseReadingEvidence = {
  scope: string;
  trustworthyUnseen: boolean;
  requiresBackfillConfirmation: boolean;
  malformedReading: boolean;
};

const linuxDoResponseReadingEvidence = new WeakMap<Topic, LinuxDoResponseReadingEvidence>();

function hasValidHighestPostNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function hasMalformedLinuxDoReadingField(raw: Record<string, unknown>) {
  if (
    raw.last_read_post_number !== undefined &&
    raw.last_read_post_number !== null &&
    !isNonNegativeSafeInteger(raw.last_read_post_number)
  ) {
    return true;
  }
  if (raw.unread_posts !== undefined && raw.unread_posts !== null && !isNonNegativeSafeInteger(raw.unread_posts)) {
    return true;
  }
  if (raw.unseen === true) {
    if (raw.last_read_post_number !== undefined && raw.last_read_post_number !== null) return true;
    if (raw.unread !== undefined && raw.unread !== null && raw.unread !== false) return true;
    if (raw.unread_posts !== undefined && raw.unread_posts !== null && raw.unread_posts !== 0) return true;
    if (raw.new_posts !== undefined && raw.new_posts !== null && raw.new_posts !== 0) return true;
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

function sameNumberList(left?: readonly number[], right?: readonly number[]) {
  const a = left ?? [];
  const b = right ?? [];
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function hasLinuxDoReadingChange(previous?: DiscourseTopicReading, next?: DiscourseTopicReading) {
  if (previous === next) return false;
  if (!previous || !next) return true;
  return (
    previous.lastReadPostNumber !== next.lastReadPostNumber ||
    previous.highestPostNumber !== next.highestPostNumber ||
    previous.unreadPosts !== next.unreadPosts ||
    !sameNumberList(previous.readPostNumbers, next.readPostNumbers)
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
  linuxDoResponseReadingEvidence.set(topic, {
    scope: evidence.scope,
    trustworthyUnseen,
    requiresBackfillConfirmation: evidence.requiresBackfillConfirmation,
    malformedReading: evidence.malformedReading
  });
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
  ) {
    return true;
  }
  const firstLast = first.reading?.lastReadPostNumber;
  const secondLast = second.reading?.lastReadPostNumber;
  if (firstLast !== undefined && secondLast !== undefined && firstLast !== secondLast) {
    return true;
  }
  const firstUnseen = firstEvidence?.trustworthyUnseen === true;
  const secondUnseen = secondEvidence?.trustworthyUnseen === true;
  if (firstUnseen !== secondUnseen) {
    return true;
  }
  const firstUnread = first.reading?.unreadPosts;
  const secondUnread = second.reading?.unreadPosts;
  if (firstUnread !== undefined && secondUnread !== undefined && firstUnread !== secondUnread) {
    return true;
  }
  const firstReadCount = first.reading?.readPostNumbers?.length ?? 0;
  const secondReadCount = second.reading?.readPostNumbers?.length ?? 0;
  if (
    ((firstLast === null || firstLast === 0 || firstUnseen) && secondReadCount > 0) ||
    ((secondLast === null || secondLast === 0 || secondUnseen) && firstReadCount > 0)
  ) {
    return true;
  }
  return false;
}

export function mergeSameResponseDuplicateLinuxDoTopic(first: Topic, second: Topic): Topic {
  const firstEvidence = readingEvidenceForTopic(first);
  const secondEvidence = readingEvidenceForTopic(second);
  const scope = secondEvidence?.scope || firstEvidence?.scope;
  const pinned = first.pinned === true || second.pinned === true ? true : first.pinned;
  const updatedAccess = shouldUpdateAccessRequirement(first.accessRequirement, second.accessRequirement);
  const accessRequirement = updatedAccess ? second.accessRequirement : first.accessRequirement;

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
    if (scope) {
      nextEvidence = {
        scope,
        trustworthyUnseen: false,
        requiresBackfillConfirmation: true,
        malformedReading: false
      };
    }
  } else {
    const firstLast = first.reading?.lastReadPostNumber;
    const secondLast = second.reading?.lastReadPostNumber;
    const lastReadPostNumber = firstLast !== undefined ? firstLast : secondLast;
    const firstUnread = first.reading?.unreadPosts;
    const secondUnread = second.reading?.unreadPosts;
    const unreadPosts = firstUnread !== undefined ? firstUnread : secondUnread;
    const readPostNumbers = mergeReadPostNumbers(first.reading?.readPostNumbers, second.reading?.readPostNumbers);
    if (first.reading || second.reading) {
      reading = {
        topicId: first.reading?.topicId || second.reading?.topicId || first.id,
        ...(lastReadPostNumber !== undefined ? { lastReadPostNumber } : {}),
        ...(highestPostNumber !== undefined ? { highestPostNumber } : {}),
        ...(unreadPosts !== undefined ? { unreadPosts } : {}),
        readPostNumbers
      };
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

  const merged: Topic = {
    ...first,
    ...(pinned !== undefined ? { pinned } : {}),
    ...(accessRequirement ? { accessRequirement } : {}),
    ...(reading ? { reading } : {})
  };
  if (!reading && 'reading' in merged) {
    delete merged.reading;
  }
  setLinuxDoResponseReadingEvidence(merged, nextEvidence);
  return merged;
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
  const lastReadPostNumber =
    later.lastReadPostNumber !== undefined ? later.lastReadPostNumber : earlier.lastReadPostNumber;
  const highestPostNumber = hasValidHighestPostNumber(later.highestPostNumber)
    ? later.highestPostNumber
    : earlier.highestPostNumber;
  const floorChanged =
    later.lastReadPostNumber !== undefined && later.lastReadPostNumber !== earlier.lastReadPostNumber;
  const floorRegressed =
    later.lastReadPostNumber !== undefined && (later.lastReadPostNumber || 0) < (earlier.lastReadPostNumber || 0);
  const unreadPosts =
    later.unreadPosts !== undefined ? later.unreadPosts : floorChanged ? undefined : earlier.unreadPosts;
  const readPostNumbers = floorRegressed
    ? [...(later.readPostNumbers || [])]
    : mergeReadPostNumbers(earlier.readPostNumbers, later.readPostNumbers);
  return {
    topicId: earlier.topicId || later.topicId,
    ...(lastReadPostNumber !== undefined ? { lastReadPostNumber } : {}),
    ...(highestPostNumber !== undefined ? { highestPostNumber } : {}),
    ...(unreadPosts !== undefined ? { unreadPosts } : {}),
    readPostNumbers
  };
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
  const pinChanged = pinned !== earlier.pinned;
  const nextEvidence: LinuxDoResponseReadingEvidence | undefined = laterEvidence
    ? {
        scope: laterEvidence.scope,
        trustworthyUnseen:
          laterEvidence.trustworthyUnseen &&
          !laterEvidence.requiresBackfillConfirmation &&
          reading?.lastReadPostNumber === undefined,
        requiresBackfillConfirmation: laterEvidence.requiresBackfillConfirmation,
        malformedReading: laterEvidence.malformedReading
      }
    : earlierEvidence && reading?.lastReadPostNumber === undefined
      ? earlierEvidence
      : undefined;
  const evidenceChanged =
    Boolean(earlierEvidence?.trustworthyUnseen) !== Boolean(nextEvidence?.trustworthyUnseen) ||
    Boolean(earlierEvidence?.requiresBackfillConfirmation) !== Boolean(nextEvidence?.requiresBackfillConfirmation) ||
    Boolean(earlierEvidence?.malformedReading) !== Boolean(nextEvidence?.malformedReading) ||
    earlierEvidence?.scope !== nextEvidence?.scope;
  if (!pinChanged && !updatedAccess && !readingChanged && !evidenceChanged) {
    return earlier;
  }
  const merged: Topic = {
    ...earlier,
    ...(pinned !== undefined ? { pinned } : {}),
    ...(accessRequirement ? { accessRequirement } : {}),
    ...(reading ? { reading } : {})
  };
  if (!reading && 'reading' in merged) {
    delete merged.reading;
  }
  setLinuxDoResponseReadingEvidence(merged, nextEvidence);
  return merged;
}

export function stripLinuxDoTopicReading(topic: Topic): Topic {
  if (topic.source !== 'linuxdo') return topic;
  const hadEvidence = linuxDoResponseReadingEvidence.has(topic);
  if (topic.reading === undefined && !hadEvidence) return topic;
  const stripped: Topic = { ...topic };
  delete stripped.reading;
  return stripped;
}

export function mergeTopicsWithLinuxDoMetadata(current: Topic[], incoming: Topic[]): Topic[] {
  const merged = mergeTopics(current, incoming);
  const candidatesByLinuxDoId = new Map<string, Topic[]>();
  for (const topic of [...current, ...incoming]) {
    if (topic.source !== 'linuxdo') continue;
    const list = candidatesByLinuxDoId.get(topic.id);
    if (list) list.push(topic);
    else candidatesByLinuxDoId.set(topic.id, [topic]);
  }
  for (let index = 0; index < merged.length; index++) {
    const topic = merged[index]!;
    if (topic.source !== 'linuxdo') continue;
    const group = candidatesByLinuxDoId.get(topic.id);
    if (!group?.length) continue;
    let resolved = group[0]!;
    for (let groupIndex = 1; groupIndex < group.length; groupIndex++) {
      resolved = applyFeedTopicUpdate(resolved, group[groupIndex]!);
    }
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

function hasSufficientExplicitUnseenEvidence(raw: Record<string, unknown>, topic: Topic) {
  if (raw.unseen !== true || topic.source !== 'linuxdo' || topic.isPrivateMessage) return false;
  if (raw.last_read_post_number !== undefined && raw.last_read_post_number !== null) return false;
  if (topic.reading?.lastReadPostNumber !== undefined) return false;
  if (
    !hasValidHighestPostNumber(raw.highest_post_number) ||
    !hasValidHighestPostNumber(topic.reading?.highestPostNumber)
  ) {
    return false;
  }
  if (raw.unread !== undefined && raw.unread !== null && raw.unread !== false) return false;
  if (raw.unread_posts !== undefined && raw.unread_posts !== null && raw.unread_posts !== 0) return false;
  if (raw.new_posts !== undefined && raw.new_posts !== null && raw.new_posts !== 0) return false;
  if (topic.reading?.readPostNumbers?.length) return false;
  return true;
}

export function isExplicitlyUnseenLinuxDoTopic(value: unknown, expectedScope?: string): boolean {
  const evidence = readingEvidenceForTopic(value);
  if (!evidence || !evidence.trustworthyUnseen || evidence.requiresBackfillConfirmation || evidence.malformedReading) {
    return false;
  }
  return expectedScope === undefined || evidence.scope === expectedScope;
}

export function hasTrustedLinuxDoFeedReading(value: unknown, expectedScope: string | undefined): boolean {
  const evidence = readingEvidenceForTopic(value);
  return Boolean(
    evidence && evidence.scope === expectedScope && !evidence.requiresBackfillConfirmation && !evidence.malformedReading
  );
}

export function linuxDoTopicRequiresReadingConfirmation(value: unknown, expectedScope?: string): boolean {
  const evidence = readingEvidenceForTopic(value);
  if (!evidence || !evidence.requiresBackfillConfirmation) {
    return false;
  }
  return expectedScope === undefined || evidence.scope === expectedScope;
}

export function shouldUpdateAccessRequirement(current?: AccessRequirement, incoming?: AccessRequirement) {
  if (!incoming) return false;
  if (!current) return true;
  const currentSpecificity = accessRequirementSpecificity(current);
  const incomingSpecificity = accessRequirementSpecificity(incoming);
  if (incomingSpecificity !== currentSpecificity) return incomingSpecificity > currentSpecificity;
  if (current.type === 'level' && incoming.type === 'level') {
    const currentLevel = accessRequirementLevelValue(current);
    const incomingLevel = accessRequirementLevelValue(incoming);
    if (currentLevel !== incomingLevel) {
      if (!currentLevel) return Boolean(incomingLevel);
      if (!incomingLevel) return false;
      return incomingLevel > currentLevel;
    }
  }
  return current.label !== incoming.label || current.detail !== incoming.detail;
}

export function recordLinuxDoFeedReading(topic: Topic, raw: Record<string, unknown>, scope: string | null) {
  if (!scope || topic.isPrivateMessage) return;
  const malformedReading = hasMalformedLinuxDoReadingField(raw);
  setLinuxDoResponseReadingEvidence(topic, {
    scope,
    trustworthyUnseen: !malformedReading && hasSufficientExplicitUnseenEvidence(raw, topic),
    requiresBackfillConfirmation: false,
    malformedReading
  });
}
