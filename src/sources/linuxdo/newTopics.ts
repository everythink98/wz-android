import { isRecord } from '@/domain/shared/record';
import { resolveWebViewUserAgent } from '@/platform/android/resolveWebViewUserAgent';
import { nativeSecureRandomHex } from '@/platform/android/secureRandom';
import { withBrowserFetchIntent } from '@/platform/network/browserFetchIntent';
import {
  isCloudflareChallengeResponse,
  LinuxDoCloudflareError,
  responseRetryAfterMs
} from '@/platform/network/cloudflareChallenge';
import {
  fetchWithTimeout,
  RequestTimeoutError,
  waitForNextRequest,
  withSingleShotRequest,
  type Fetcher
} from '@/platform/network/request';
import { proveForumReadResponse } from '@/sources/forumSourceReadAttempt';
import { sourceErrorFromUnknown } from '@/sources/sourceErrors';
import { linuxDoSubscription, LINUXDO_MESSAGE_BUS_ORIGIN as BUS_ORIGIN } from './preloadedData';
import { LINUXDO_BASE_URL } from './protocol';
import { LIST_PAGE_SIZE } from './reader';
import { matchesLinuxDoFeedCategory } from './feed';

const CHANNEL = '/new';
// Discourse renews the Redis binding for seven days when issuing the document.
const SESSION_KEY_LIFETIME_MS = 7 * 24 * 60 * 60_000;
type NewTopic = { id: string; createdAt: string; backlog?: true };
type Replay = { since: number; through: number; retained?: { topics: NewTopic[]; next: number } };
export type NewTopicListener = {
  signal: AbortSignal;
  sessionSignal?: AbortSignal;
  backgroundWindow?: () => 'open' | 'expired' | undefined;
  category?: string;
  parentCategory?: (id: string) => string | undefined;
  onBlocked?: (renew?: (signal: AbortSignal) => Promise<void>) => void;
  cursor?: number;
  since?: number;
  /** The first resume poll ended, including an empty result or a recoverable failure. */
  onCaughtUp?: () => void;
  onTopics: (topics: NewTopic[], cursor: number) => void;
};

type SubscriptionData = NonNullable<ReturnType<typeof linuxDoSubscription>>;
type SubscriptionKey = SubscriptionData & { expiresAt: number; userAgent: string };
export type NewTopicSession = {
  current?: SubscriptionKey | { pending: Promise<SubscriptionKey>; owner: AbortSignal; userAgent: string };
};

async function acquireSubscriptionKey(
  session: NewTopicSession,
  owner: AbortSignal,
  userAgent: string,
  load?: (userAgent: string) => Promise<SubscriptionData>
) {
  const current = session.current;
  if (current?.userAgent === userAgent) {
    if ('pending' in current) {
      if (current.owner === owner) return current.pending;
    } else if (current.expiresAt > Date.now()) return current;
  }
  if (!load) return;
  const pending = load(userAgent).then((subscription) => ({
    ...subscription,
    userAgent,
    expiresAt: Date.now() + SESSION_KEY_LIFETIME_MS
  }));
  const request = { pending, owner, userAgent };
  session.current = request;
  try {
    const result = await pending;
    if (session.current === request && !owner.aborted) session.current = result;
    return result;
  } finally {
    if (session.current === request) session.current = undefined;
  }
}

function checkResponse(response: Response, origin: string) {
  if (!response.ok || !response.url || new URL(response.url).origin !== origin)
    throw Object.assign(new Error('linux.do 新帖订阅暂不可用'), {
      status: response.status,
      retryAfterMs: responseRetryAfterMs(response.headers)
    });
}

export async function readLinuxDoSubscription(fetcher: Fetcher, signal: AbortSignal, userAgent: string) {
  return fetchWithTimeout(
    LINUXDO_BASE_URL + '/latest',
    withBrowserFetchIntent(
      { headers: { Accept: 'text/html', 'User-Agent': userAgent } },
      { owner: 'feed', priority: 'background' }
    ),
    { fetcher, signal },
    (response) =>
      proveForumReadResponse(response, async () => {
        const bodyText = await response.text();
        const subscription = linuxDoSubscription(response, bodyText);
        if (
          isCloudflareChallengeResponse({
            status: response.status,
            headers: response.headers,
            bodyText,
            embeddedTurnstile: !!subscription
          })
        )
          throw new LinuxDoCloudflareError(response);
        checkResponse(response, LINUXDO_BASE_URL);
        if (!subscription) throw new Error('无法确认 linux.do 新帖订阅');
        return subscription;
      })
  );
}

function readEvents(
  messages: unknown,
  cursor: number,
  { category, parentCategory }: NewTopicListener,
  replay: Replay | undefined,
  reconnecting: boolean,
  muted?: ReadonlySet<number>
) {
  if (!Array.isArray(messages)) throw new Error('无法解析新帖订阅');
  const topics: NewTopic[] = [];
  let next = cursor;
  let oldestReplayed: number | undefined;
  for (const message of messages) {
    if (!isRecord(message) || !isRecord(message.data)) continue;
    const { channel, data, message_id: id } = message;
    if (channel === '/__status') {
      const position = data[CHANNEL];
      // A status-only reset can move a live cursor backwards. Do not lose messages
      // delivered after the server sampled its channel positions for this response.
      if (typeof position === 'number' && Number.isSafeInteger(position) && position >= 0)
        next = next > cursor ? Math.max(next, position) : position;
      continue;
    }
    // message_id is per channel. global_id would skip unrelated stretches of /new.
    if (channel !== CHANNEL || !Number.isSafeInteger(id) || typeof id !== 'number' || id <= cursor) continue;
    next = Math.max(next, id);
    const { topic_id: topicId, payload } = data;
    if (
      cursor < 0 ||
      data.message_type !== 'new_topic' ||
      !isRecord(payload) ||
      payload.archetype !== 'regular' ||
      typeof topicId !== 'number' ||
      !Number.isSafeInteger(topicId) ||
      topicId <= 0 ||
      typeof payload.created_at !== 'string'
    )
      continue;
    const created = Date.parse(payload.created_at);
    if (!Number.isFinite(created)) continue;
    // Only history up to the handshake needs a time boundary. Live publications may arrive out of order.
    if (replay && id <= replay.through) {
      // Group filtering can leave holes anywhere in the channel, including cursor + 1.
      oldestReplayed = Math.min(oldestReplayed ?? created, created);
      if (created < replay.since) continue;
    }
    const categoryId = String(payload.category_id);
    if (!matchesLinuxDoFeedCategory(category, categoryId, parentCategory)) continue;
    // A muted child is hidden in its parent and "all", but not in the child itself.
    if (category !== categoryId && muted?.has(Number(categoryId))) continue;
    const topic: NewTopic = { id: String(topicId), createdAt: payload.created_at };
    // The first successful poll after a gap can include older pages. Publications
    // beyond a fresh handshake are live even if the server returns them together.
    if (replay ? id <= replay.through : reconnecting) topic.backlog = true;
    topics.push(topic);
  }
  if (next < 0) throw new Error('未收到新帖订阅位置');
  const needsHistory = replay !== undefined && oldestReplayed !== undefined && oldestReplayed > replay.since;
  return { topics, next, needsHistory };
}

export async function watchLinuxDoNewTopics(
  listener: NewTopicListener,
  {
    fetcher,
    loadSubscription,
    session = {},
    userAgent,
    isCurrent
  }: {
    fetcher: Fetcher;
    loadSubscription?: (userAgent: string, recoverySignal?: AbortSignal) => Promise<SubscriptionData>;
    session?: NewTopicSession;
    userAgent?: string;
    isCurrent: () => boolean;
  }
) {
  const { signal, since, onTopics, onBlocked } = listener;
  let cursor = listener.cursor ?? -1;
  let url: string | undefined;
  let sequence = 0;
  let backoff = 0;
  let replay: Replay | undefined;
  let onCaughtUp = listener.cursor === undefined ? undefined : listener.onCaughtUp;
  function finishCatchUp() {
    const complete = onCaughtUp;
    onCaughtUp = undefined;
    complete?.();
  }
  while (!signal.aborted && isCurrent()) {
    const started = performance.now();
    let credential: SubscriptionKey | undefined;
    try {
      url ??= BUS_ORIGIN + '/message-bus/' + (await nativeSecureRandomHex(16)) + '/poll';
      userAgent = await resolveWebViewUserAgent(userAgent, signal);
      if (signal.aborted || !isCurrent()) break;
      if (loadSubscription) {
        // Background polling may reuse a subscription but cannot start a credential read.
        credential = await acquireSubscriptionKey(
          session,
          listener.sessionSignal ?? signal,
          userAgent,
          listener.backgroundWindow?.() === undefined ? loadSubscription : undefined
        );
        if (!credential) break;
      }
      if (signal.aborted || !isCurrent()) break;
      // Drain a saved position without waiting for the next live publication.
      const catchUp = cursor >= 0 && (sequence === 0 || !!replay || backoff > 0);
      // The native gateway also needs the long wait budget before the first response byte.
      const timeoutMs = catchUp ? undefined : 90_000;
      const messages = await fetchWithTimeout(
        catchUp ? url + '?dlp=t' : url,
        withSingleShotRequest(
          {
            method: 'POST',
            credentials: 'omit',
            redirect: 'error',
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
              'User-Agent': userAgent,
              'Dont-Chunk': 'true',
              ...(credential ? { 'X-Shared-Session-Key': credential.key } : {})
            },
            body: new URLSearchParams({ [CHANNEL]: String(cursor), __seq: String(++sequence) }).toString()
          },
          timeoutMs
        ),
        { fetcher, signal, timeoutMs },
        async (response) => {
          checkResponse(response, BUS_ORIGIN);
          return JSON.parse(await response.text()) as unknown;
        }
      );
      if (signal.aborted || !isCurrent()) break;
      const reconnecting = cursor >= 0 && (sequence === 1 || backoff > 0);
      const { topics, next, needsHistory } = readEvents(
        messages,
        cursor,
        listener,
        replay,
        reconnecting,
        credential?.muted
      );
      if (cursor < 0 && next > 0 && since !== undefined) {
        // The list was already visible before /__status. Do not commit a resume cursor across this gap.
        replay = { since, through: next };
        cursor = Math.max(0, next - LIST_PAGE_SIZE);
      } else if (replay && cursor > 0 && needsHistory) {
        // Extend once when visible history has not reached the list's time boundary.
        replay.retained = { topics, next };
        cursor = 0;
      } else {
        const retained = replay?.retained;
        const position = replay ? Math.max(replay.through, next, retained?.next ?? 0) : next;
        if (retained) {
          const combined = new Map([...topics, ...retained.topics].map((topic) => [topic.id, topic]));
          onTopics([...combined.values()], position);
        } else if (replay || position !== cursor) onTopics(topics, position);
        cursor = position;
        replay = undefined;
      }
      backoff = 0;
      // Only the handshake and its single extension bypass the polling interval.
      if (replay) continue;
      finishCatchUp();
      await waitForNextRequest(500 - (performance.now() - started), signal);
    } catch (error) {
      if (signal.aborted || !isCurrent()) break;
      finishCatchUp();
      if (sourceErrorFromUnknown('linuxdo', error).kind === 'verification-required') {
        // Verification ends this poll. Only an explicit recovery can load the
        // subscription again, with its own lifetime and the same account.
        const agent = userAgent;
        onBlocked?.(
          loadSubscription && agent
            ? async (recoverySignal) => {
                await acquireSubscriptionKey(session, recoverySignal, agent, (ua) =>
                  loadSubscription(ua, recoverySignal)
                );
              }
            : undefined
        );
        return;
      }
      if (
        credential &&
        session.current === credential &&
        isRecord(error) &&
        (error.status === 401 || error.status === 403)
      )
        session.current = undefined;
      const retry = isRecord(error) && typeof error.retryAfterMs === 'number' ? error.retryAfterMs : 0;
      // Reconnect once promptly on transport loss. Keep the server-error floor
      // and Retry-After even if a network failure preceded the response.
      const minimum = error instanceof TypeError || error instanceof RequestTimeoutError ? 1_000 : 5_000;
      backoff = Math.min(60_000, Math.max(minimum, backoff * 2));
      await waitForNextRequest(Math.max(backoff, retry), signal);
    }
  }
  finishCatchUp();
}
