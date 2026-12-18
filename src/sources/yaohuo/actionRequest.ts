import { isYaohuoContentHost } from '@/domain/forum/topicLinkIdentity.cjs';
import type { Reply } from '@/domain/forum/models';
import { YAOHUO_BASE_URL } from './protocol';
import { YAOHUO_FILE_REPLY_PATH, YAOHUO_REPLY_FILE_LIMIT, type YaohuoReplyFile } from './replyFiles';

export interface YaohuoActionRequest {
  path: string;
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
  replyFiles?: readonly YaohuoReplyFile[];
  replyDeletion?: YaohuoReplyDeletion;
}

export const YAOHUO_REPLY_DELETE_PATH = '/bbs/book_re_del.aspx?format=json';
export interface YaohuoReplyDeletion {
  topicId: string;
  replyId: string;
  classId: string;
  floor: number;
  quote: NonNullable<Reply['yaohuoDeleteQuote']>;
}

export const YAOHUO_MESSAGE_MAX_LENGTH = 2000;

export function buildYaohuoMessageReplyRequest({
  content,
  fields,
  path = '/bbs/messagelist_add.aspx',
  ajax = true,
  referer
}: {
  content: string;
  fields: Record<string, string>;
  path?: string;
  ajax?: boolean;
  referer?: string;
}): YaohuoActionRequest {
  const normalized = normalizeYaohuoContent(content);
  if (normalized.replace(/\r\n/g, '\n').length > YAOHUO_MESSAGE_MAX_LENGTH) {
    throw new Error(`妖火私信内容不能超过 ${YAOHUO_MESSAGE_MAX_LENGTH} 字`);
  }
  const params = new URLSearchParams(fields);
  params.set('content', normalized);
  if (ajax) params.set('ajax', '1');
  else params.delete('ajax');
  return {
    path,
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
      ...(referer ? { referer } : {})
    },
    body: params.toString()
  };
}

function cleanPositiveInteger(value: string | number, name: string) {
  const text = String(value).trim();
  if (!/^\d+$/.test(text)) {
    throw new Error(`${name} 不正确`);
  }
  const number = Number(text);
  if (!Number.isInteger(number) || number <= 0) {
    throw new Error(`${name} 不正确`);
  }
  return String(number);
}

function cleanRequiredText(value: string, message: string) {
  const text = String(value || '').trim();
  if (!text) {
    throw new Error(message);
  }
  return text;
}

function normalizeYaohuoContent(content: string) {
  return cleanRequiredText(content, '请输入回复内容').replace(/\r?\n/g, '\r\n');
}

function normalizeYaohuoReplyContent(content: string) {
  return cleanRequiredText(content, '请输入回复内容')
    .replace(/\r\n?/g, '\n')
    .replace(/\n/g, '[br]')
    .replace(/\$\(/g, '$ (');
}

type YaohuoDeleteTarget = { topicId: string; replyId?: string };

function yaohuoDeleteUrl(deletePath: string, expected?: YaohuoDeleteTarget) {
  const text = String(deletePath || '').trim();
  let url: URL;
  try {
    url = new URL(text, YAOHUO_BASE_URL);
  } catch {
    throw new Error('妖火删除链接不正确');
  }
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    !isYaohuoContentHost(url.hostname) ||
    !/^\/bbs\/book_re_del\.aspx$/i.test(url.pathname)
  ) {
    throw new Error('妖火删除链接不正确');
  }
  const queryNames = [...url.searchParams.keys()].map((name) => name.toLowerCase());
  if (
    !/^(go|godel)$/i.test(url.searchParams.get('action') || '') ||
    ['action', 'id', 'reid', 'classid', 'siteid', 'lpage', 'page'].some(
      (name) => queryNames.filter((key) => key === name).length > 1
    )
  ) {
    throw new Error('妖火删除链接不正确');
  }
  const replyId = url.searchParams.get('reid') || '';
  const topicId = url.searchParams.get('id') || '';
  cleanPositiveInteger(replyId, '回复 id');
  cleanPositiveInteger(topicId, '帖子 id');
  cleanPositiveInteger(url.searchParams.get('classid') || '', '分区 id');
  if (expected && (topicId !== expected.topicId || (expected.replyId !== undefined && replyId !== expected.replyId))) {
    throw new Error('妖火删除目标与当前回复不一致');
  }
  url.searchParams.delete('sid');
  url.protocol = 'https:';
  url.hostname = 'www.yaohuo.me';
  return { url, topicId, replyId };
}

export function normalizeYaohuoReplyDeletePath(deletePath: string, expected?: YaohuoDeleteTarget) {
  const { url } = yaohuoDeleteUrl(deletePath, expected);
  return `${url.pathname}${url.search}`;
}

export function yaohuoReplyDeleteIdentity(deletePath: string, expectedTopicId: string) {
  const { topicId, replyId } = yaohuoDeleteUrl(deletePath, { topicId: expectedTopicId });
  return { topicId: topicId.trim().replace(/^0+/, ''), replyId: replyId.trim().replace(/^0+/, '') };
}

export function extractYaohuoSid(cookieHeader: string) {
  const activeSids = new Set<string>();
  for (const part of String(cookieHeader || '').split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0 || part.slice(0, separator).trim().toLowerCase() !== 'sidyaohuo') {
      continue;
    }
    const value = part.slice(separator + 1).trim();
    if (value && value !== '-2') {
      activeSids.add(value);
    }
  }
  if (activeSids.size > 1) {
    throw new Error('妖火登录状态存在冲突，请重新检测登录状态');
  }
  return activeSids.values().next().value || '';
}

export function buildYaohuoReplyRequest({
  topicId,
  classId,
  content,
  face,
  replyFloor,
  toUserId,
  notifyTopicAuthor,
  files
}: {
  topicId: string | number;
  classId?: string | number;
  content: string;
  face?: string;
  replyFloor?: string | number;
  toUserId?: string | number;
  notifyTopicAuthor?: boolean;
  files?: readonly YaohuoReplyFile[];
}): YaohuoActionRequest {
  if (files?.length) {
    if (replyFloor || toUserId || notifyTopicAuthor || files.length > YAOHUO_REPLY_FILE_LIMIT)
      throw new Error('妖火附件只能随普通回复发送，且文件回复无法通知楼主');
    const params = new URLSearchParams({
      id: cleanPositiveInteger(topicId, '帖子 id'),
      book_content: normalizeYaohuoContent(content)
    });
    if (face !== undefined) params.set('face', face.trim());
    if (classId !== undefined) params.set('classid', cleanPositiveInteger(classId, '分区 id'));
    return { path: YAOHUO_FILE_REPLY_PATH, method: 'POST', headers: {}, body: params.toString(), replyFiles: files };
  }
  const params = new URLSearchParams({
    content: normalizeYaohuoReplyContent(content),
    action: 'add',
    id: cleanPositiveInteger(topicId, '帖子 id'),
    siteid: '1000',
    lpage: '1',
    g: '快速回复'
  });
  if (face?.trim()) params.set('face', face.trim());
  if (notifyTopicAuthor) params.set('sendmsg', '1');
  if (classId !== undefined) params.set('classid', cleanPositiveInteger(classId, '分区 id'));
  if (Boolean(replyFloor) !== Boolean(toUserId)) throw new Error('妖火定向回复目标不完整');
  if (replyFloor && toUserId) {
    params.set('reply', cleanPositiveInteger(replyFloor, '楼层'));
    params.set('touserid', cleanPositiveInteger(toUserId, '用户 id'));
  }

  return {
    path: '/bbs/book_re.aspx',
    method: 'POST',
    headers: {
      accept: '*/*',
      'content-type': 'application/x-www-form-urlencoded;charset=utf-8;',
      'sec-fetch-dest': 'empty',
      'sec-fetch-mode': 'cors'
    },
    body: params.toString()
  };
}

export function buildYaohuoDeleteReplyRequest({
  deletePath,
  expectedTopicId,
  expectedReplyId,
  floor,
  quote
}: {
  deletePath: string;
  expectedTopicId: string;
  expectedReplyId?: number;
  floor: Reply['floor'];
  quote: Reply['yaohuoDeleteQuote'];
}): YaohuoActionRequest {
  const { url, topicId, replyId } = yaohuoDeleteUrl(deletePath, {
    topicId: expectedTopicId,
    replyId: expectedReplyId?.toString()
  });
  if (!floor || !Number.isSafeInteger(floor) || floor < 1 || !quote) throw new Error('请刷新原帖核对删除楼层和费用');
  return {
    path: YAOHUO_REPLY_DELETE_PATH,
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/x-www-form-urlencoded;charset=UTF-8',
      'sec-fetch-dest': 'empty',
      'sec-fetch-mode': 'cors'
    },
    replyDeletion: { topicId, replyId, classId: url.searchParams.get('classid')!, floor, quote }
  };
}

export function buildYaohuoFavoriteRequest({
  topicId,
  classId
}: {
  topicId: string | number;
  classId: string | number;
}): YaohuoActionRequest {
  const params = new URLSearchParams({
    action: 'fav',
    siteid: '1000',
    classid: cleanPositiveInteger(classId, '分区 id'),
    id: cleanPositiveInteger(topicId, '帖子 id')
  });
  return {
    path: '/bbs/Share.aspx?format=json',
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/x-www-form-urlencoded; charset=UTF-8'
    },
    body: params.toString()
  };
}

export function buildYaohuoDeleteFavoriteRequest({ favoriteId }: { favoriteId: string | number }): YaohuoActionRequest {
  const params = new URLSearchParams({
    action: 'delete',
    siteid: '1000',
    favtypeid: '0',
    id: cleanPositiveInteger(favoriteId, '收藏记录 id'),
    ajax: '1'
  });
  return {
    path: '/bbs/favlist.aspx',
    method: 'POST',
    headers: { accept: '*/*', 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8' },
    body: params.toString()
  };
}

export function buildYaohuoVoteRequest({
  topicId,
  classId,
  voteId,
  voteIds
}: {
  topicId: string | number;
  classId?: string | number;
  voteId?: string | number;
  voteIds?: (string | number)[];
}): YaohuoActionRequest {
  const rawVoteIds = voteIds ?? (voteId !== undefined ? [voteId] : []);
  if (!rawVoteIds.length) {
    throw new Error('请选择投票选项');
  }
  const cleanVoteIds = rawVoteIds.map((id) => cleanPositiveInteger(id, '投票 id'));
  const params = new URLSearchParams({ siteid: '1000' });
  if (classId !== undefined) params.set('classid', cleanPositiveInteger(classId, '分区 id'));
  cleanVoteIds.forEach((id) => params.append('vid', id));
  params.set('vpage', '1');
  params.set('lpage', '2');
  params.set('id', cleanPositiveInteger(topicId, '帖子 id'));
  return {
    path: '/bbs/book_view_toVote.aspx',
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8' },
    body: params.toString()
  };
}
