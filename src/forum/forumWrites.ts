import type { QueryClient } from '@tanstack/react-query';
import type { DiscoursePostCheck } from '@/domain/forum/discourseInteractions';
import type { Source, TopicPoll } from '@/domain/forum/models';
import type { WritableSessionTicket } from '@/domain/session/writableSessionGate';
import { createListenerSet } from '@/domain/shared/listenerSet';
import type { DiscoursePostPolicy } from '@/domain/forum/discoursePolicy';

export type WriteOwner = Readonly<WritableSessionTicket>;
export type ReplyAttempt = { phase: 'sending' | 'uncertain' };
type PollAttempt = { phase: 'sending' | 'awaiting-read'; token: symbol };
type PolicyReceipt = Pick<DiscoursePostPolicy, 'postId' | 'version' | 'accepted'>;
export type PolicyRecord =
  | { phase: 'sending' | 'awaiting-readback' | 'unconfirmed'; receipt: PolicyReceipt; operation: symbol }
  | { phase: 'observed'; policy: DiscoursePostPolicy; operation: symbol };
export type PolicyState = Readonly<Record<string, PolicyRecord>>;
export type SettledMark = {
  phase: 'idle' | 'confirmed' | 'retryable';
  messages: ReadonlyMap<string, 'attempted' | 'confirmed'>;
  confirmedPrivateFloor: number;
  unconfirmedPrivateFloor?: number;
};
export type NotificationReadState = SettledMark | { phase: 'pending'; previous: SettledMark; token: symbol };

export type PostVoteCheck = Pick<TopicPoll, 'id' | 'postId' | 'name'> & {
  kind: 'vote';
  topicId: string;
  optionIds: readonly string[];
  accepted: boolean;
  replacedBy?: string;
};
type InteractionCheck = DiscoursePostCheck | { kind: 'state' } | PostVoteCheck;

// An independent poll ID may change while a linux.do post and its poll name stay the same.
// Seeing the new card alone cannot release the original operation.
export function pendingPostVote(
  checks: ReadonlyMap<string, InteractionCheck> | undefined,
  key: string,
  topicId: string,
  poll: TopicPoll
) {
  const exact = checks?.get(key);
  if (exact?.kind === 'vote') return { key, check: exact };
  if (!checks || !poll.postId || !poll.name) return;
  for (const [originalKey, check] of checks) {
    if (
      check.kind === 'vote' &&
      check.topicId === topicId &&
      check.postId === poll.postId &&
      check.name === poll.name &&
      (!check.replacedBy || check.replacedBy !== poll.id)
    )
      return { key: originalKey, check };
  }
}

function createInteractionChecks() {
  const changes = createListenerSet();
  let pending: ReadonlyMap<string, InteractionCheck> = new Map();
  return {
    subscribe: changes.subscribe,
    snapshot: () => pending,
    mark(actionKey: string, check: InteractionCheck = { kind: 'state' }) {
      // The entry is also the identity of this attempt. A late read must not settle its successor.
      pending = new Map(pending).set(actionKey, { ...check });
      changes.notify();
    },
    confirm(actionKey: string, check: InteractionCheck | undefined) {
      if (!check || pending.get(actionKey) !== check) return;
      const next = new Map(pending);
      next.delete(actionKey);
      pending = next;
      changes.notify();
    }
  };
}

function createSession(owner: WriteOwner, interactions: ReturnType<typeof createInteractionChecks>) {
  const changes = createListenerSet();
  const policies: PolicyState = {};
  const session = {
    owner,
    active: true,
    replies: new Map<string, ReplyAttempt>(),
    replyChanges: new Map<string, ReplyAttempt>(),
    polls: new Map<string, PollAttempt>() as ReadonlyMap<string, PollAttempt>,
    updatePoll(key: string, attempt: PollAttempt | null) {
      if (!session.active) return;
      const next = new Map(session.polls);
      if (attempt) next.set(key, attempt);
      else next.delete(key);
      session.polls = next;
      changes.notify();
    },
    uploads: new Map<string, readonly symbol[]>(),
    interactions,
    marks: new Map<string, NotificationReadState>(),
    policies,
    subscribe: changes.subscribe,
    notify: changes.notify,
    end() {
      session.active = false;
      session.replies.clear();
      session.replyChanges.clear();
      session.polls = new Map();
      session.uploads.clear();
      session.marks.clear();
      session.policies = {};
      changes.notify();
    }
  };
  return session;
}

export type ForumWrites = ReturnType<typeof createSession>;

// The provider identifies the application instance. Queries never hold or evict a write.
type ApplicationWrites = {
  sessions: Map<string, ForumWrites>;
  nodeSeekChecks: Map<string, ReturnType<typeof createInteractionChecks>>;
};
const applications = new WeakMap<QueryClient, ApplicationWrites>();

export function forumWrites(client: QueryClient, { source, identityKey, sessionEpoch }: WriteOwner) {
  let app = applications.get(client);
  if (!app) {
    app = { sessions: new Map(), nodeSeekChecks: new Map() };
    applications.set(client, app);
  }
  const key = JSON.stringify([source, identityKey, sessionEpoch]);
  let session = app.sessions.get(key);
  if (!session) {
    // NodeSeek reactions and collections must still be checked after the same user logs back in.
    const checks = source === 'nodeseek' ? app.nodeSeekChecks.get(identityKey) : undefined;
    session = createSession({ source, identityKey, sessionEpoch }, checks ?? createInteractionChecks());
    if (source === 'nodeseek') app.nodeSeekChecks.set(identityKey, session.interactions);
    app.sessions.set(key, session);
  }
  return session;
}

export function endForumWrites(client: QueryClient, source?: Source) {
  const app = applications.get(client);
  if (!app) return;
  if (!source) applications.delete(client);
  for (const [key, session] of [...app.sessions]) {
    if (source && session.owner.source !== source) continue;
    app.sessions.delete(key);
    session.end();
  }
}
