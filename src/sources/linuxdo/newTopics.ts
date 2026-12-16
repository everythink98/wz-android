import { htmlElementAttribute, isRecord, parseHtml } from '@/domain/forum/html';
import { resolveWebViewUserAgent } from '@/platform/android/resolveWebViewUserAgent';
import { nativeSecureRandomHex } from '@/platform/android/secureRandom';
import { withBrowserFetchIntent } from '@/platform/network/browserFetchIntent';
import {
  isCloudflareChallengeResponse,
  LinuxDoCloudflareError,
  responseRetryAfterMs
} from '@/platform/network/cloudflareChallenge';
import { fetchWithTimeout, withSingleShotRequest, type Fetcher } from '@/platform/network/request';
import { proveForumReadResponse } from '@/sources/forumSourceReadAttempt';
import { sourceErrorFromUnknown } from '@/sources/sourceErrors';
import { linuxDoPreloadedData, parseLinuxDoRecord } from './preloadedData';
import { LINUXDO_BASE_URL } from './protocol';
import { LIST_PAGE_SIZE, matchesLinuxDoFeedCategory } from './reader';

const BUS_ORIGIN = 'https://ping.ldstatic.com';
const CHANNEL = '/new';
// Discourse renews the Redis binding for seven days when issuing the document.
const SESSION_KEY_LIFETIME_MS = 7 * 24 * 60 * 60_000;
type NewTopic = { id: string; createdAt: string; backlog?: true };
type Replay = { since: number; through: number; retained?: { topics: NewTopic[]; next: number } };
export type NewTopicListener = {
  signal: AbortSignal;
  category?: string;
  parentCategory?: (id: string) => string | undefined;
  onBlocked?: () => void;
  cursor?: number;
  since?: number;
  onTopics: (topics: NewTopic[], cursor: number) => void;
};

function checkResponse(response: Response, origin: string) {
  if (!response.ok || !response.url || new URL(response.url).origin !== origin)
    throw Object.assign(new Error('linux.do 新帖订阅暂不可用'), {
      status: response.status,
      retryAfterMs: responseRetryAfterMs(response.headers)
    });
}

export async function readLinuxDoSubscriptionKey(fetcher: Fetcher, signal: AbortSignal, userAgent: string) {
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
        if (isCloudflareChallengeResponse({ status: response.status, headers: response.headers, bodyText }))
          throw new LinuxDoCloudflareError(response);
        checkResponse(response, LINUXDO_BASE_URL);
        const root = parseHtml(bodyText);
        const preload = linuxDoPreloadedData(root);
        const settings = parseLinuxDoRecord(preload.siteSettings ?? preload.site_settings);
        const base = settings.long_polling_base_url;
        const key = htmlElementAttribute(root.querySelector('meta[name="shared_session_key"]'), 'content');
        // Never forward a session key to a URL supplied by the document.
        if (!key || (base !== BUS_ORIGIN && base !== BUS_ORIGIN + '/')) throw new Error('无法确认 linux.do 新帖订阅');
        return key;
      })
  );
}

function readEvents(
  messages: unknown,
  cursor: number,
  { category, parentCategory }: NewTopicListener,
  replay: Replay | undefined,
  reconnecting: boolean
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
    if (!matchesLinuxDoFeedCategory(category, String(payload.category_id), parentCategory)) continue;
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

function waitForPoll(delay: number, signal: AbortSignal) {
  if (signal.aborted || delay <= 0) return;
  return new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, Math.min(delay, 2_147_483_647));
    signal.addEventListener('abort', finish, { once: true });
  });
}

export async function watchLinuxDoNewTopics(
  listener: NewTopicListener,
  {
    fetcher,
    loadSessionKey,
    userAgent,
    isCurrent
  }: {
    fetcher: Fetcher;
    loadSessionKey?: (userAgent: string) => Promise<string>;
    userAgent?: string;
    isCurrent: () => boolean;
  }
) {
  const { signal, since, onTopics, onBlocked } = listener;
  let cursor = listener.cursor ?? -1;
  const client = await nativeSecureRandomHex(16);
  const url = BUS_ORIGIN + '/message-bus/' + client + '/poll';
  let sequence = 0;
  let session: { key: string; expiresAt: number } | undefined;
  let backoff = 0;
  let replay: Replay | undefined;
  while (!signal.aborted && isCurrent()) {
    const started = Date.now();
    try {
      userAgent = await resolveWebViewUserAgent(userAgent, signal);
      if (loadSessionKey && (!session || started >= session.expiresAt))
        session = { key: await loadSessionKey(userAgent), expiresAt: started + SESSION_KEY_LIFETIME_MS };
      if (signal.aborted || !isCurrent()) return;
      const messages = await fetchWithTimeout(
        url,
        withSingleShotRequest({
          method: 'POST',
          credentials: 'omit',
          redirect: 'error',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
            'User-Agent': userAgent,
            'Dont-Chunk': 'true',
            ...(session ? { 'X-Shared-Session-Key': session.key } : {})
          },
          body: new URLSearchParams({ [CHANNEL]: String(cursor), __seq: String(++sequence) }).toString()
        }),
        { fetcher, signal, timeoutMs: 90_000 },
        async (response) => {
          checkResponse(response, BUS_ORIGIN);
          return JSON.parse(await response.text()) as unknown;
        }
      );
      if (signal.aborted || !isCurrent()) return;
      const reconnecting = cursor >= 0 && (sequence === 1 || backoff > 0);
      const { topics, next, needsHistory } = readEvents(messages, cursor, listener, replay, reconnecting);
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
      await waitForPoll(500 - (Date.now() - started), signal);
    } catch (error) {
      if (signal.aborted || !isCurrent()) return;
      if (sourceErrorFromUnknown('linuxdo', error).kind === 'verification-required') {
        onBlocked?.();
        return;
      }
      if (isRecord(error) && (error.status === 401 || error.status === 403)) session = undefined;
      const retry = isRecord(error) && typeof error.retryAfterMs === 'number' ? error.retryAfterMs : 0;
      backoff = Math.min(60_000, backoff ? backoff * 2 : 5_000);
      await waitForPoll(Math.max(backoff, retry), signal);
    }
  }
}
