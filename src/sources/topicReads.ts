import { RequestCanceledError } from '@/platform/network/request';
import { markDiagnosticStage } from '@/platform/diagnostics/diagnostics';
import type { DiagnosticTrace } from '@/platform/diagnostics/diagnosticPolicy';
import { copySourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
import type { Source, Topic, TopicDetail, TopicExtrasTarget } from '@/domain/forum/models';
import {
  prepareRepliesContent,
  prepareReplyContent,
  prepareTopicContent,
  type PreparedRepliesResponse,
  type PreparedReply,
  type PreparedTopicDetail
} from '@/domain/forum/topicContentSplit';
import type { LinuxDoReadAuth } from '@/sources/linuxdo/reader';
import type {
  getReply as getForumReply,
  getReplies as getForumReplies,
  getTopic as getForumTopic,
  TopicRequest,
  RepliesRequest,
  ReplyRequest
} from './sourceRead';
import type { ReadGatewayReadContext } from './readSession';
import type { SiteRead, SiteReadCredentials, SiteReadDependencies } from './siteRead';

const loadSourceRead = () => import('./sourceRead');
const loadYaohuoReader = () => import('@/sources/yaohuo/reader');

type GetTopicOptions = Parameters<typeof getForumTopic>[0];

export async function getTopic(options: GetTopicOptions, trace?: DiagnosticTrace): Promise<PreparedTopicDetail> {
  const { getTopic: getForumTopic } = await loadSourceRead();
  const detail = await getForumTopic({ ...options, diagnosticTrace: trace });
  const sourcePreparedAndTraced = options.source === 'nodeseek' && Boolean(detail.preparedContent);
  if (trace && !sourcePreparedAndTraced) {
    markDiagnosticStage(trace, 'parse', { source: options.source, state: 'source-parsed' });
  }
  const preparedDetail = prepareTopicContent(detail);
  if (trace && !sourcePreparedAndTraced) {
    markDiagnosticStage(trace, 'parse', {
      source: options.source,
      state: 'content-plan-ready',
      plannedRowCount: preparedDetail.preparedContent.contentPlan.rows.length,
      networkMediaCount: preparedDetail.preparedContent.contentPlan.previewImages.length
    });
  }
  return copySourceDiagnosticSummary(
    preparedDetail.replyCompleteness ? preparedDetail : { ...preparedDetail, replyCompleteness: 'partial' as const },
    detail
  );
}

type GetRepliesOptions = Parameters<typeof getForumReplies>[0];

export async function getReplies(
  options: GetRepliesOptions,
  trace?: DiagnosticTrace
): Promise<PreparedRepliesResponse> {
  const { getReplies: getForumReplies } = await loadSourceRead();
  const response = await getForumReplies(options);
  if (trace) markDiagnosticStage(trace, 'parse', { source: options.source, state: 'source-parsed' });
  const preparedResponse = prepareRepliesContent(response, options.source, options.id);
  if (trace) markDiagnosticStage(trace, 'parse', { source: options.source, state: 'content-plan-ready' });
  return copySourceDiagnosticSummary(
    preparedResponse.completeness ? preparedResponse : { ...preparedResponse, completeness: 'partial' as const },
    response
  );
}

async function getReply(options: Parameters<typeof getForumReply>[0], trace?: DiagnosticTrace): Promise<PreparedReply> {
  const { getReply: getForumReply } = await loadSourceRead();
  const reply = await getForumReply(options);
  if (trace) markDiagnosticStage(trace, 'parse', { source: options.source, state: 'source-parsed' });
  const prepared = prepareReplyContent(reply, options.source, 'quoted-reply');
  if (trace) markDiagnosticStage(trace, 'parse', { source: options.source, state: 'content-plan-ready' });
  return copySourceDiagnosticSummary(prepared, reply);
}

type NodeSeekVerification = { identityKey: string; sessionEpoch: number; commentId?: number };
type ManagedGetTopicOptions = TopicRequest & { nodeSeekVerification?: NodeSeekVerification };
type ManagedGetRepliesOptions = RepliesRequest & {
  privateMessageScope?: Topic['privateMessageScope'];
  nodeSeekVerification?: NodeSeekVerification;
};

function assertPrivateMessageSession(expected: Topic['privateMessageScope'], auth?: LinuxDoReadAuth) {
  if (expected && (auth?.identityKey !== expected.identityKey || auth.sessionEpoch !== expected.sessionEpoch))
    throw new Error('私信所属登录会话已变化，请从消息列表重新打开');
}

function withReplyReading(options: ManagedGetRepliesOptions, result: PreparedRepliesResponse): PreparedRepliesResponse {
  if (options.isPrivateMessage || result.isPrivateMessage)
    return copySourceDiagnosticSummary({ ...result, isPrivateMessage: true, reading: undefined }, result);
  if (options.source !== 'linuxdo') return result;
  const read = new Set(result.reading?.readPostNumbers);
  for (const reply of result.items) {
    if (reply.postType !== 4 && reply.serverRead && reply.floor) read.add(reply.floor);
  }
  const reading = { ...result.reading, topicId: options.id, readPostNumbers: [...read] };
  return copySourceDiagnosticSummary({ ...result, reading }, result);
}

export function createTopicReads(read: SiteRead, current: SiteReadDependencies['readSessionRuntimeSnapshot']) {
  function nodeSeekVerifiedTarget(source: Source, expected?: NodeSeekVerification) {
    if (!expected) return undefined;
    const session = current('nodeseek');
    if (
      source !== 'nodeseek' ||
      !session.authenticated ||
      session.identityTrust !== 'confirmed' ||
      session.identityKey !== expected.identityKey ||
      session.sessionEpoch !== expected.sessionEpoch ||
      !/^nodeseek:[1-9]\d*$/.test(expected.identityKey)
    )
      throw new RequestCanceledError();
    return { userId: expected.identityKey.slice('nodeseek:'.length), commentId: expected.commentId };
  }

  // 私信只允许原登录会话打开。NodeSeek 的验证回读还必须在结果返回后复核目标账号。
  async function readChecked<
    Input extends (ManagedGetTopicOptions | ManagedGetRepliesOptions) & SiteReadCredentials,
    Result
  >(
    input: Input,
    message: Topic['privateMessageScope'],
    load: (
      request: Omit<Input, 'trace'> & { nodeSeekVerifiedTarget?: ReturnType<typeof nodeSeekVerifiedTarget> },
      trace: DiagnosticTrace
    ) => Promise<Result>
  ) {
    const { trace, ...request } = input;
    assertPrivateMessageSession(message, request.discourseAuth);
    const verify = () => nodeSeekVerifiedTarget(request.source, request.nodeSeekVerification);
    const result = await load({ ...request, nodeSeekVerifiedTarget: verify() }, trace);
    verify();
    return result;
  }

  return {
    getTopic(options: ManagedGetTopicOptions, context?: ReadGatewayReadContext) {
      return read(options, { operation: 'topic', diagnostic: 'getTopic', context }, (input) =>
        readChecked(input, input.topic?.privateMessageScope, getTopic)
      );
    },
    getYaohuoOpeningPage(topic: TopicDetail, signal: AbortSignal, context: ReadGatewayReadContext) {
      return read(
        { source: 'yaohuo', signal },
        { operation: 'topic', diagnostic: 'getYaohuoOpeningPage', context },
        async ({ fetcher, signal }) =>
          (await loadYaohuoReader()).getYaohuoOpeningPage(topic, { yaohuoFetcher: fetcher, signal })
      );
    },
    getTopicExtras(pending: TopicExtrasTarget, signal: AbortSignal, context: ReadGatewayReadContext) {
      return read(
        { source: pending.source, signal },
        { operation: 'topic', diagnostic: 'getTopicExtras', context },
        async ({ source, ...credentials }) => (await loadSourceRead()).getTopicExtras(pending, credentials)
      );
    },
    getReplies(options: ManagedGetRepliesOptions, context?: ReadGatewayReadContext) {
      return read(
        options,
        {
          operation: 'replies',
          diagnostic: 'getReplies',
          context,
          fields: { replyOrder: options.order, positionKind: options.position.kind }
        },
        async (input) => {
          const result = await readChecked(input, input.privateMessageScope, getReplies);
          return withReplyReading(input, result);
        }
      );
    },
    getReply(options: ReplyRequest, context?: ReadGatewayReadContext) {
      return read(options, { operation: 'reply', diagnostic: 'getReply', context }, ({ trace, ...input }) =>
        getReply(input, trace)
      );
    }
  };
}
