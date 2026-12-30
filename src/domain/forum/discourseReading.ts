import { isRecord } from '@/domain/shared/record';
import type { DiscourseTopicReading, ReadingAnchor, Reply } from './models';

const nonNegativeInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

export function discourseReadingFromJson(raw: unknown): DiscourseTopicReading | undefined {
  if (!isRecord(raw) || !/^\d+$/.test(String(raw.id ?? ''))) return;
  if (raw.archetype === 'private_message') return;
  if (!Object.hasOwn(raw, 'last_read_post_number') && !Object.hasOwn(raw, 'highest_post_number')) return;
  const readPostNumbers: number[] = [];
  if (isRecord(raw.post_stream) && Array.isArray(raw.post_stream.posts)) {
    for (const post of raw.post_stream.posts) {
      if (!isRecord(post) || post.read !== true || post.post_type === 4) continue;
      if (nonNegativeInteger(post.post_number) && post.post_number > 0) readPostNumbers.push(post.post_number);
    }
  }
  const reading: DiscourseTopicReading = { topicId: String(raw.id) };
  if (raw.last_read_post_number === null || nonNegativeInteger(raw.last_read_post_number))
    reading.lastReadPostNumber = raw.last_read_post_number;
  if (nonNegativeInteger(raw.highest_post_number) && raw.highest_post_number > 0)
    reading.highestPostNumber = raw.highest_post_number;
  if (nonNegativeInteger(raw.unread_posts)) reading.unreadPosts = raw.unread_posts;
  reading.readPostNumbers = readPostNumbers;
  return reading;
}

interface DiscourseReadingEntry {
  server: DiscourseTopicReading;
  visited: boolean;
  anchor?: ReadingAnchor;
  highestKnown: number;
  localVersion: number;
  requestSequence: number;
  readPosts: Record<number, true>;
}

export type DiscourseReadingState = Readonly<Record<string, DiscourseReadingEntry>>;
type ReadingBadge = Readonly<{ visited: boolean; hasNewReplies?: boolean }>;
export type DiscourseVisitedState = Readonly<Record<string, ReadingBadge>>;
export const EMPTY_DISCOURSE_READING_STATE: DiscourseReadingState = {};

// Query observers can compare these four values by reference even as anchors move.
function readingBadges(visited: boolean) {
  return {
    current: Object.freeze({ visited, hasNewReplies: false }),
    updated: Object.freeze({ visited, hasNewReplies: true })
  };
}
const visitedBadges = readingBadges(true);
const unvisitedBadges = readingBadges(false);

export function discourseReadingBadge({ visited, highestKnown, server }: DiscourseReadingEntry): ReadingBadge {
  const badges = visited ? visitedBadges : unvisitedBadges;
  return highestKnown > 0 && (server.highestPostNumber || 0) > highestKnown ? badges.updated : badges.current;
}

export function selectDiscourseVisited(
  state: DiscourseReadingState,
  previous?: DiscourseVisitedState
): DiscourseVisitedState {
  const ids = Object.keys(state);
  if (
    previous &&
    ids.length === Object.keys(previous).length &&
    ids.every((id) => previous[id] === discourseReadingBadge(state[id]))
  )
    return previous;
  return Object.fromEntries(ids.map((id) => [id, discourseReadingBadge(state[id])]));
}

export function discourseReplyReadingFloor(reply: Reply) {
  const floor = reply.floor;
  if (floor == null || !Number.isSafeInteger(floor) || floor <= 1) return;
  if (reply.hidden || reply.systemAction || reply.postType === 4 || reply.replyLocationConflict) return;
  return floor;
}

export function findReadingResumeReply(replies: readonly Reply[], floor: number) {
  let successor: Reply | undefined;
  let predecessor: Reply | undefined;
  for (const reply of replies) {
    const candidate = discourseReplyReadingFloor(reply);
    if (candidate === undefined) continue;
    if (candidate === floor) return reply;
    // Keep the first successor and the last predecessor when floors tie.
    if (candidate > floor) {
      if (!successor || candidate < successor.floor!) successor = reply;
    } else if (!predecessor || candidate >= predecessor.floor!) {
      predecessor = reply;
    }
  }
  return successor ?? predecessor;
}

export function readingResumeAnchor(entry: DiscourseReadingEntry | undefined): ReadingAnchor | undefined {
  if (entry?.anchor) return entry.anchor;
  const last = entry?.server.lastReadPostNumber;
  if (!last) return;
  return { floor: Math.min(last + 1, entry.server.highestPostNumber || last) };
}

export function mergeDiscourseReading(
  previous: DiscourseReadingEntry | undefined,
  incoming: DiscourseTopicReading,
  request: { sequence: number; localVersion: number },
  pending: boolean
): DiscourseReadingEntry {
  const current: DiscourseReadingEntry = previous || {
    server: { topicId: incoming.topicId },
    visited: false,
    highestKnown: 0,
    localVersion: 0,
    requestSequence: 0,
    readPosts: {}
  };
  if (request.sequence < current.requestSequence) return current;
  const last = incoming.lastReadPostNumber;
  const unchangedLocally = current.localVersion <= request.localVersion;
  const reset =
    unchangedLocally && !pending && last !== undefined && (last || 0) < (current.server.lastReadPostNumber || 0);
  const advancedElsewhere = unchangedLocally && (last || 0) > current.highestKnown;
  let readPosts: DiscourseReadingEntry['readPosts'] = reset ? {} : current.readPosts;
  incoming.readPostNumbers?.forEach((floor) => {
    if (readPosts[floor]) return;
    if (readPosts === current.readPosts) readPosts = { ...readPosts };
    readPosts[floor] = true;
  });
  return {
    ...current,
    server: {
      ...current.server,
      ...incoming,
      ...(!reset && last !== undefined && (last || 0) < (current.server.lastReadPostNumber || 0)
        ? { lastReadPostNumber: current.server.lastReadPostNumber }
        : {})
    },
    visited: current.visited || (last || 0) > 0 || Boolean(incoming.readPostNumbers?.length),
    anchor: reset || advancedElsewhere ? undefined : current.anchor,
    highestKnown: reset ? last || 0 : Math.max(current.highestKnown, unchangedLocally ? last || 0 : 0),
    requestSequence: request.sequence,
    readPosts
  };
}
