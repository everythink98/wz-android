import { maskMarkdownCode } from '@/domain/forum/markdownCode';
import {
  NODESEEK_PENDING_POLL_PREFIX,
  fingerprintNodeSeekPoll,
  nodeSeekPendingPollToken,
  nodeSeekPendingPollTokenRanges,
  nodeSeekRemotePollToken,
  type PendingNodeSeekPoll
} from '@/domain/forum/structuredComposer';
import { createKeyedSerialRunner } from '@/platform/concurrency/keyedSerialRunner';
import {
  claimNodeSeekPollJournalEntry,
  readNodeSeekPollJournalEntry,
  releaseNodeSeekPollJournalEntry,
  saveNodeSeekPollJournalEntry
} from '@/platform/persistence/nodeSeekPollJournal';
import type { RequestDispatchState } from '@/platform/network/request';
import { explicitWriteRejection } from '@/platform/network/writeOutcome';
import { nodeSeekCreatedPollId, runNodeSeekAction } from '@/sources/nodeseek/actionClient';
import { buildNodeSeekPollCreateRequest } from '@/sources/nodeseek/actionRequest';
import type { NodeSeekTopicAction } from './topicActionGateway';

const creations = createKeyedSerialRunner<string>();

export class PendingNodeSeekPollError extends Error {
  constructor(
    message: string,
    readonly outcome: 'blocked' | 'canceled' = 'blocked'
  ) {
    super(message);
  }
}

// Partition the original text once. The journal can then fill slots in any poll order.
export function preparePendingPollText(content: string) {
  const ranges = nodeSeekPendingPollTokenRanges(content);
  const parts: string[] = [];
  const slots = new Map<string, number>();
  let offset = 0;
  for (const { from, to, localId } of ranges) {
    if (content.indexOf(NODESEEK_PENDING_POLL_PREFIX, offset) !== from || slots.has(localId)) return;
    parts.push(content.slice(offset, from));
    slots.set(localId, parts.length);
    parts.push('');
    offset = to;
  }
  if (content.indexOf(NODESEEK_PENDING_POLL_PREFIX, offset) >= 0) return;
  parts.push(content.slice(offset));
  return { parts, slots, ranges };
}

export async function materializePendingNodeSeekPolls({
  content,
  polls,
  identityKey,
  assertCurrent,
  confirmReplacement,
  createPoll,
  notify
}: {
  content: string;
  polls: PendingNodeSeekPoll[];
  identityKey: string;
  assertCurrent: () => void;
  confirmReplacement: (poll: PendingNodeSeekPoll) => Promise<boolean>;
  createPoll: (request: NodeSeekTopicAction<'create-poll'>, dispatch: RequestDispatchState) => Promise<unknown>;
  notify: (message: string) => void;
}) {
  const invalid = (message: string) => {
    notify(message);
    return new PendingNodeSeekPollError(message);
  };
  const text = preparePendingPollText(content);
  // Source mode keeps poll data even inside code. Only exact, active tokens authorize creation.
  const active = text?.ranges.length ? maskMarkdownCode(content) : '';
  const pollIds = new Set(polls.map((poll) => poll.localId));
  if (
    !text ||
    text.slots.size !== polls.length ||
    text.ranges.some(
      ({ from, to, localId }) => !pollIds.has(localId) || active.slice(from, to) !== nodeSeekPendingPollToken(localId)
    )
  )
    throw invalid('本地投票数据不完整或位于代码中，请在代码外重新插入');
  for (const poll of polls) {
    assertCurrent();
    if (fingerprintNodeSeekPoll(poll) !== poll.fingerprint) throw invalid('投票草稿校验失败，请重新打开投票编辑器');
  }
  const approved = new Set<string>();
  const unknown = () => invalid('该投票上次创建结果未知。请先到 NodeSeek 原站确认，修改或移除投票后再发送。');
  const checkedRemoteId = async (poll: PendingNodeSeekPoll) => {
    assertCurrent();
    const journal = await readNodeSeekPollJournalEntry(identityKey, poll.localId, poll.fingerprint);
    assertCurrent();
    if (journal?.remoteId) return journal.remoteId;
    if (journal) throw unknown();
    const previous = await readNodeSeekPollJournalEntry(identityKey, poll.localId);
    assertCurrent();
    if (previous && !approved.has(poll.localId)) {
      if (!(await confirmReplacement(poll))) throw new PendingNodeSeekPollError('已取消创建新投票', 'canceled');
      approved.add(poll.localId);
    }
    assertCurrent();
    return undefined;
  };
  const key = (poll: PendingNodeSeekPoll) => `${identityKey}\u0000${poll.localId}\u0000${poll.fingerprint}`;
  // Check the entire draft before creating any remote object.
  for (const poll of polls) await creations.run(key(poll), () => checkedRemoteId(poll));
  for (const poll of polls) {
    const intent = { localId: poll.localId, fingerprint: poll.fingerprint };
    const remoteId = await creations.run(key(poll), async () => {
      const existing = await checkedRemoteId(poll);
      if (existing) return existing;
      const reservation = await claimNodeSeekPollJournalEntry(identityKey, intent);
      if (!reservation.claimed) {
        if (reservation.entry.remoteId) return reservation.entry.remoteId;
        throw unknown();
      }
      const dispatch = { mayHaveSent: false };
      let id: string | undefined;
      try {
        assertCurrent();
        const request = buildNodeSeekPollCreateRequest({ poll });
        await createPoll(
          {
            kind: 'create-poll',
            async send(transport) {
              // 先归到原账号，再让请求方复核当前页面。保存失败也不能重建已拿到编号的票。
              id = nodeSeekCreatedPollId(await runNodeSeekAction({ ...transport, request }));
              await saveNodeSeekPollJournalEntry(identityKey, { ...intent, remoteId: id });
            }
          },
          dispatch
        );
        assertCurrent();
        if (!id) throw new Error('NodeSeek 未确认投票 id');
        return id;
      } catch (error) {
        if (id) throw error;
        if (!dispatch.mayHaveSent || explicitWriteRejection(error))
          await releaseNodeSeekPollJournalEntry(identityKey, intent);
        else notify('投票创建结果未知。请先到 NodeSeek 原站确认，修改或移除投票后再发送。');
        throw error;
      }
    });
    text.parts[text.slots.get(poll.localId)!] = nodeSeekRemotePollToken(remoteId);
  }
  return text.parts.join('');
}
