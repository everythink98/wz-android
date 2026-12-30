import { maskMarkdownCode } from './markdownCode';

export type ComposerSite = 'linuxdo' | 'nodeseek' | 'yaohuo';
export type ComposerMode = 'rich' | 'source';
export type ComposerPresentation = 'sheet' | 'fullscreen';
export const MAX_COMPOSER_MARKDOWN_LENGTH = 512 * 1024;
export const MAX_COMPOSER_POLL_COUNT = 20;
export const NODESEEK_POLL_LIMITS = { titleLength: 500, optionLength: 500, minOptions: 2, maxOptions: 100 } as const;
export const MAX_COMPOSER_VALIDATION_ISSUES = 100;
export type ComposerSubmissionSettlement = (complete: () => boolean) => Promise<boolean>;

export type ComposerIntent =
  | { kind: 'edit-topic'; site: ComposerSite; topicId: string; draftId: string }
  | {
      kind: 'create-topic';
      site: ComposerSite;
      draftId: string;
    }
  | {
      kind: 'reply';
      site: ComposerSite;
      topicId: string;
      replyTo?: { floor: number; author?: string; authorId?: string };
    }
  | {
      kind: 'edit-reply';
      site: ComposerSite;
      topicId: string;
      commentId: string;
    }
  | {
      kind: 'private-message';
      site: ComposerSite;
      conversationId: string;
    };

export function isTopicReplyIntent(kind: ComposerIntent['kind'] | undefined) {
  return kind === 'reply' || kind === 'edit-reply';
}

export type ComposerValidationIssue = {
  code: string;
  message: string;
  from?: number;
  to?: number;
};

export type PendingNodeSeekPoll = {
  localId: string;
  fingerprint: string;
  title: string;
  multiple: boolean;
  isPublic: boolean;
  options: string[];
  remoteId?: string;
};

export type ComposerSnapshot = {
  revision: number;
  markdown: string;
  mode: ComposerMode;
  isEmpty: boolean;
  validationIssues: ComposerValidationIssue[];
  pendingNodeSeekPolls: PendingNodeSeekPoll[];
};

// Verified files keep their object identity. WebView snapshots may contain new copies of the same polls.
export function sameDraftItems<T>(left: readonly T[], right: readonly T[]) {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  return left.every((item, index) => item === right[index]) || JSON.stringify(left) === JSON.stringify(right);
}

/** Keep a copyable record of local polls whose Markdown contains only an editor placeholder. */
export function replyEditRecoveryText(markdown: string, polls: PendingNodeSeekPoll[]) {
  if (!polls.length) return markdown;
  return [
    markdown,
    ...polls.map((poll) =>
      [
        `${poll.title}（${poll.multiple ? '多选' : '单选'}，${poll.isPublic ? '公开投票人' : '匿名'}）`,
        ...poll.options
      ].join('\n')
    )
  ].join('\n\n');
}

export type NodeSeekStardustReceive = {
  receiverMemberId: string;
  amount: number;
  refId: number;
  description: string;
  oneTime: boolean;
};

type ParsedNodeSeekStardustReceive = NodeSeekStardustReceive & {
  rawMarker: string;
};

export const NODESEEK_PENDING_POLL_PREFIX = '<!-- wz:nodeseek-poll:';
export const NODESEEK_PENDING_POLL_SUFFIX = ' -->';
export const NODESEEK_REMOTE_POLL_PREFIX = 'nsapp://vote?id=';
export const NODESEEK_STARDUST_PREFIX = 'nsapp://stardust-receive?';
const NODESEEK_STARDUST_MIN_REF_ID = 100;

function cleanLocalId(value: unknown) {
  const localId = String(value || '').trim();
  return /^[A-Za-z0-9_-]{8,80}$/.test(localId) ? localId : '';
}

function cleanPollText(value: unknown) {
  return String(value || '')
    .replace(/\r\n?/g, '\n')
    .trim();
}

export function generateNodeSeekPendingPollId() {
  return `poll_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export function nodeSeekPendingPollToken(localId: string) {
  const clean = cleanLocalId(localId);
  if (!clean) throw new Error('本地投票 id 不正确');
  return `${NODESEEK_PENDING_POLL_PREFIX}${clean}${NODESEEK_PENDING_POLL_SUFFIX}`;
}

export function nodeSeekPendingPollIdFromToken(value: string) {
  if (!value.startsWith(NODESEEK_PENDING_POLL_PREFIX) || !value.endsWith(NODESEEK_PENDING_POLL_SUFFIX)) return null;
  const localId = cleanLocalId(value.slice(NODESEEK_PENDING_POLL_PREFIX.length, -NODESEEK_PENDING_POLL_SUFFIX.length));
  return localId || null;
}

export function nodeSeekPendingPollTokenRanges(markdown: string) {
  const ranges: { from: number; to: number; localId: string }[] = [];
  let cursor = 0;
  while (cursor < markdown.length) {
    const first = markdown.indexOf(NODESEEK_PENDING_POLL_PREFIX, cursor);
    if (first < 0) break;
    const end = markdown.indexOf(NODESEEK_PENDING_POLL_SUFFIX, first + NODESEEK_PENDING_POLL_PREFIX.length);
    if (end < 0) break;
    const from = markdown.lastIndexOf(NODESEEK_PENDING_POLL_PREFIX, end);
    const to = end + NODESEEK_PENDING_POLL_SUFFIX.length;
    const localId = nodeSeekPendingPollIdFromToken(markdown.slice(from, to));
    if (localId) ranges.push({ from, to, localId });
    cursor = to;
  }
  return ranges;
}

function markerRanges<T extends { to: number }>(
  text: string,
  prefix: string,
  read: (text: string, from: number) => T | undefined
) {
  const ranges: T[] = [];
  let from = text.indexOf(prefix);
  while (from !== -1) {
    const range = read(text, from);
    if (range) ranges.push(range);
    from = text.indexOf(prefix, range?.to ?? from + prefix.length);
  }
  return ranges;
}

export function nodeSeekRemotePollAt(text: string, from = 0) {
  if (!text.startsWith(NODESEEK_REMOTE_POLL_PREFIX, from)) return;
  const digits = /\d+/y;
  digits.lastIndex = from + NODESEEK_REMOTE_POLL_PREFIX.length;
  const pollId = digits.exec(text)?.[0];
  if (pollId) return { from, to: digits.lastIndex, pollId };
}

export function nodeSeekRemotePollMarkerRanges(markdown: string) {
  return markerRanges(markdown, NODESEEK_REMOTE_POLL_PREFIX, nodeSeekRemotePollAt);
}

export function composerMarkdownIsEmpty(markdown: string) {
  const text = markdown.trimStart();
  if (!text.startsWith(NODESEEK_PENDING_POLL_PREFIX)) return !text.length;
  let cursor = 0;
  for (const { from, to } of nodeSeekPendingPollTokenRanges(text)) {
    if (text.slice(cursor, from).trim()) return false;
    cursor = to;
  }
  return !text.slice(cursor).trim();
}

type PollInput = Omit<PendingNodeSeekPoll, 'fingerprint'> | PendingNodeSeekPoll;

export function validatePendingNodeSeekPoll(value: PollInput) {
  const { titleLength, optionLength, minOptions, maxOptions } = NODESEEK_POLL_LIMITS;
  const localId = cleanLocalId(value.localId);
  const title = cleanPollText(value.title);
  const options = value.options.map(cleanPollText).filter(Boolean);
  if (!localId) throw new Error('本地投票 id 不正确');
  if (!title) throw new Error('请输入投票标题');
  if (title.length > titleLength) throw new Error(`投票标题最多 ${titleLength} 个字符`);
  if (options.length < minOptions) throw new Error('投票至少需要两个选项');
  if (options.length > maxOptions) throw new Error(`投票最多 ${maxOptions} 个选项`);
  if (options.some((option) => option.length > optionLength)) throw new Error(`每个选项最多 ${optionLength} 个字符`);
  if (new Set(options).size !== options.length) throw new Error('投票选项不能重复');
  return {
    localId,
    title,
    multiple: Boolean(value.multiple),
    isPublic: Boolean(value.isPublic),
    options,
    ...(value.remoteId && /^\d+$/.test(value.remoteId) ? { remoteId: value.remoteId } : {})
  };
}

function fnv1a(value: string, seed: number) {
  let hash = seed >>> 0;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

export function fingerprintNodeSeekPoll(value: PollInput) {
  return normalizePendingNodeSeekPoll(value).fingerprint;
}

export function normalizePendingNodeSeekPoll(value: PollInput): PendingNodeSeekPoll {
  const poll = validatePendingNodeSeekPoll(value);
  const { title, multiple, isPublic, options } = poll;
  const canonical = JSON.stringify({ title, multiple, isPublic, options });
  const fingerprint = `${fnv1a(canonical, 0x811c9dc5)}${fnv1a(canonical, 0x9e3779b9)}`;
  return { ...poll, fingerprint };
}

function positiveSafeInteger(value: unknown) {
  const number = typeof value === 'number' ? value : Number(String(value || '').trim());
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

export function normalizeNodeSeekStardustRefId(value: unknown) {
  const refId = positiveSafeInteger(value);
  return refId !== null && refId >= NODESEEK_STARDUST_MIN_REF_ID ? refId : null;
}

export function generateNodeSeekStardustRefId() {
  return NODESEEK_STARDUST_MIN_REF_ID + Math.floor(100_000_000 * Math.random());
}

function stardustBoolean(value: string | null) {
  if (value === 'true' || value === '1') return true;
  if (value === 'false' || value === '0') return false;
  return null;
}

export function parseNodeSeekStardustReceive(marker: string): ParsedNodeSeekStardustReceive | null {
  const rawMarker = marker.trim();
  if (!rawMarker.startsWith(NODESEEK_STARDUST_PREFIX) || /[\s<>"']/u.test(rawMarker)) return null;
  try {
    const params = new URLSearchParams(rawMarker.slice(NODESEEK_STARDUST_PREFIX.length));
    const receiverMemberId = String(params.get('member_id') || '').trim();
    const amount = positiveSafeInteger(params.get('diff'));
    const refId = positiveSafeInteger(params.get('ref_id'));
    const oneTime = stardustBoolean(params.get('onetime'));
    const description = params.get('description');
    if (!/^\d+$/.test(receiverMemberId) || !amount || !refId || oneTime === null || description === null) return null;
    return {
      receiverMemberId,
      amount,
      refId,
      description,
      oneTime,
      rawMarker
    };
  } catch {
    return null;
  }
}

export function serializeNodeSeekStardustReceive(value: NodeSeekStardustReceive) {
  const receiverMemberId = String(value.receiverMemberId || '').trim();
  const amount = positiveSafeInteger(value.amount);
  const refId = normalizeNodeSeekStardustRefId(value.refId);
  if (!/^\d+$/.test(receiverMemberId)) throw new Error('NodeSeek 收款人不正确');
  if (!amount) throw new Error('Stardust 数额必须为正安全整数');
  if (!refId) throw new Error('Ref ID 必须为大于等于 100 的安全整数');
  const params = new URLSearchParams();
  params.set('member_id', receiverMemberId);
  params.set('ref_id', String(refId));
  params.set('description', String(value.description || ''));
  params.set('diff', String(amount));
  params.set('onetime', value.oneTime ? 'true' : 'false');
  return `${NODESEEK_STARDUST_PREFIX}${params.toString()}`;
}

export function nodeSeekStardustAt(text: string, from = 0) {
  if (!text.startsWith(NODESEEK_STARDUST_PREFIX, from)) return;
  const delimiter = /[\s<>"']/gu;
  delimiter.lastIndex = from + NODESEEK_STARDUST_PREFIX.length;
  const to = delimiter.exec(text)?.index ?? text.length;
  const rawMarker = text.slice(from, to);
  return { from, to, rawMarker, receive: parseNodeSeekStardustReceive(rawMarker) };
}

export function nodeSeekStardustMarkerRanges(markdown: string) {
  return markerRanges(markdown, NODESEEK_STARDUST_PREFIX, nodeSeekStardustAt);
}

export function firstNodeSeekStardustIssue(markdown: string, memberId: string | undefined) {
  const issueFor = (text: string) => {
    for (const { receive } of nodeSeekStardustMarkerRanges(text)) {
      if (!receive) continue;
      if (!normalizeNodeSeekStardustRefId(receive.refId)) return 'Ref ID 必须为大于等于 100 的安全整数';
      if (receive.receiverMemberId !== memberId) return '收款卡片属于其他账号，请替换为当前账号或移除';
    }
  };
  const issue = issueFor(markdown);
  if (!issue) return;
  const active = maskMarkdownCode(markdown);
  return active === markdown ? issue : issueFor(active);
}

export function nodeSeekRemotePollToken(remoteId: string) {
  if (!/^\d+$/.test(remoteId)) throw new Error('NodeSeek 投票 id 不正确');
  return `${NODESEEK_REMOTE_POLL_PREFIX}${remoteId}`;
}

export function nodeSeekStardustReceiveFromAttributes(attributes: Record<string, string>) {
  const receiverMemberId = String(attributes['member-id'] || '').trim();
  const amount = positiveSafeInteger(attributes.amount);
  const refId = positiveSafeInteger(attributes['ref-id']);
  const oneTime = attributes['data-one-time'] === 'true';
  let description: string;
  try {
    description = decodeURIComponent(attributes.description || '');
  } catch {
    return null;
  }
  if (!/^\d+$/.test(receiverMemberId) || amount === null || refId === null) return null;
  return { receiverMemberId, amount, refId, description, oneTime } satisfies NodeSeekStardustReceive;
}
