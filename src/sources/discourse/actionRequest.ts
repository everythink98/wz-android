import { appendFileToFormData, type NormalizedReplyImageAsset } from '@/sources/imageUpload';
import { isRecord } from '@/domain/forum/html';
import { discoursePostId } from './model';

// PostsController can return either a post or a nested result. Check identity
// independently of success/errors so a conflicting receipt remains visible.
export function discourseCreatedReplyId(data: Record<string, unknown>, topicId: string) {
  const post = data.post === undefined ? data : data.post;
  if (!isRecord(post)) return;
  if (post.topic_id !== undefined && String(discoursePostId(post.topic_id)) !== topicId) return;
  if (post.post_number !== undefined && (discoursePostId(post.post_number) ?? 0) <= 1) return;
  return discoursePostId(post.id);
}

export function discourseCreatedReplyTarget(data: unknown, topicId: string) {
  if (!isRecord(data) || data.action === 'enqueued') return;
  const post = isRecord(data.post) ? data.post : data;
  if (post.topic_id === undefined || typeof post.id !== 'number' || typeof post.post_number !== 'number') return;
  const commentId = discourseCreatedReplyId(data, topicId);
  if (commentId && discourseWriteEvidence(data, 'applied') === 'success') return { commentId, floor: post.post_number };
}

export interface DiscourseActionRequest {
  path: string;
  method: 'GET' | 'POST' | 'DELETE' | 'PUT';
  headers: Record<string, string>;
  body?: string | FormData;
  /** Local receipt scope. Only headers and body are sent to the forum. */
  replyTopicId?: string;
}

export type DiscourseAction =
  | { type: 'get-post'; postId: string | number }
  | { type: 'toggle-reaction'; postId: string | number; reactionId: string }
  | { type: 'create-boost'; postId: string | number; content: string }
  | { type: 'delete-boost'; boostId: string | number }
  | {
      type: 'reply';
      topicId: string | number;
      content: string;
      replyToPostNumber?: string | number;
    }
  | {
      type: 'set-like';
      postId: string | number;
      active: boolean;
    }
  | {
      type: 'edit-post';
      postId: string | number;
      content: string;
      originalContent: string;
    }
  | {
      type: 'delete-post';
      postId: string | number;
    }
  | {
      type: 'set-bookmark';
      targetId: string | number;
      targetType: 'Topic' | 'Post';
      active: boolean;
      bookmarkId?: string | number;
    }
  | {
      type: 'vote';
      postId: string | number;
      pollName: string;
      optionIds: string[];
    }
  | {
      type: 'upload';
      file: NormalizedReplyImageAsset;
      privateMessage?: boolean;
    };

function declaresFailure(data: Record<string, unknown>) {
  return data.success === false || data.failed === 'FAILED';
}

export function discourseActionRejected(data: Record<string, unknown>) {
  return (
    declaresFailure(data) ||
    (typeof data.error === 'string' && Boolean(data.error.trim())) ||
    (Array.isArray(data.errors) && data.errors.some((error) => typeof error === 'string' && error.trim()))
  );
}

// A serialized topic or post can be a receipt without a success flag. Error
// text alone does not establish whether a failed transport delivered a write.
export function discourseWriteEvidence(data: unknown, receipt?: 'applied' | 'unchanged') {
  if (!isRecord(data)) return 'unknown';
  const success = data.success === true || data.success === 'OK';
  const hasErrors = Boolean(data.error || (Array.isArray(data.errors) ? data.errors.length : data.errors));
  // Unexpected flag values cannot authorize clearing a draft or repeating a write.
  if (data.failed !== undefined && data.failed !== 'FAILED') return 'unknown';
  if (!success && data.success !== undefined && data.success !== false) return 'unknown';
  if (success || receipt === 'applied') return declaresFailure(data) || hasErrors ? 'unknown' : 'success';
  if (declaresFailure(data)) return 'rejected';
  if (discourseActionRejected(data)) return receipt === 'unchanged' ? 'rejected' : 'errors';
  return hasErrors ? 'unknown' : 'unmarked';
}

export function discourseActionResponseMessage(data: Record<string, unknown>, fallback: string) {
  if (typeof data.error === 'string' && data.error.trim()) return data.error.trim();
  if (typeof data.message === 'string' && data.message.trim()) return data.message.trim();
  if (Array.isArray(data.errors)) {
    const message = data.errors
      .map((item) => String(item || '').trim())
      .filter(Boolean)
      .join('；');
    if (message) return message;
  }
  return fallback;
}

function positiveInteger(value: string | number, name: string) {
  const text = String(value).trim();
  if (!/^\d+$/.test(text) || Number(text) <= 0) {
    throw new Error(`${name} 不正确`);
  }
  return text;
}

function requiredText(value: string, message: string) {
  if (!value.trim()) {
    throw new Error(message);
  }
  return value;
}

function formRequest(method: 'POST' | 'PUT', path: string, params: URLSearchParams): DiscourseActionRequest {
  return {
    path,
    method,
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: params.toString()
  };
}

function deleteRequest(path: string): DiscourseActionRequest {
  return { path, method: 'DELETE', headers: {}, body: undefined };
}

export function buildDiscourseActionRequest(action: DiscourseAction): DiscourseActionRequest {
  if (action.type === 'get-post')
    return { path: `/posts/${positiveInteger(action.postId, '帖子 id')}.json`, method: 'GET', headers: {} };
  if (action.type === 'toggle-reaction') {
    if (!/^[a-z0-9_+-]+$/.test(action.reactionId)) throw new Error('表情反应不正确');
    return {
      path: `/discourse-reactions/posts/${positiveInteger(action.postId, '帖子 id')}/custom-reactions/${encodeURIComponent(action.reactionId)}/toggle.json`,
      method: 'PUT',
      headers: {}
    };
  }
  if (action.type === 'create-boost') {
    const content = requiredText(action.content.trim(), '请输入加电内容');
    if (content.length > 1000) throw new Error('加电内容过长');
    return formRequest(
      'POST',
      `/discourse-boosts/posts/${positiveInteger(action.postId, '帖子 id')}/boosts.json`,
      new URLSearchParams({ raw: content })
    );
  }
  if (action.type === 'delete-boost')
    return {
      path: `/discourse-boosts/boosts/${positiveInteger(action.boostId, '加电 id')}.json`,
      method: 'DELETE',
      headers: {}
    };
  if (action.type === 'upload') {
    const body = new FormData();
    body.append('type', 'composer');
    body.append('synchronous', 'true');
    appendFileToFormData(body, 'file', action.file);
    if (action.privateMessage) body.append('for_private_message', 'true');
    return {
      path: '/uploads.json',
      method: 'POST',
      headers: {},
      body
    };
  }
  if (action.type === 'vote') {
    const optionIds = action.optionIds.map((id) => String(id || '').trim()).filter(Boolean);
    if (!optionIds.length) {
      throw new Error('请选择投票选项');
    }
    const params = new URLSearchParams({
      post_id: positiveInteger(action.postId, '帖子 id'),
      poll_name: requiredText(action.pollName.trim(), '投票名称不正确')
    });
    optionIds.forEach((id) => params.append('options[]', id));
    return formRequest('PUT', '/polls/vote', params);
  }
  if (action.type === 'set-bookmark') {
    if (!action.active) {
      if (!action.bookmarkId) {
        throw new Error('当前收藏缺少 id，刷新主题后再试。');
      }
      return deleteRequest(`/bookmarks/${positiveInteger(action.bookmarkId, '收藏 id')}.json`);
    }
    return formRequest(
      'POST',
      '/bookmarks.json',
      new URLSearchParams({
        bookmarkable_id: positiveInteger(action.targetId, '收藏对象 id'),
        bookmarkable_type: action.targetType
      })
    );
  }
  if (action.type === 'edit-post' || action.type === 'delete-post') {
    const postId = positiveInteger(action.postId, '回复 id');
    if (action.type === 'delete-post') {
      return deleteRequest(`/posts/${postId}.json`);
    }
    return formRequest(
      'PUT',
      `/posts/${postId}.json`,
      new URLSearchParams({
        'post[raw]': requiredText(action.content, '请输入回复内容'),
        'post[original_text]': action.originalContent
      })
    );
  }
  if (action.type === 'set-like') {
    const postId = positiveInteger(action.postId, '帖子 id');
    return action.active
      ? formRequest('POST', '/post_actions', new URLSearchParams({ id: postId, post_action_type_id: '2' }))
      : deleteRequest(`/post_actions/${postId}?post_action_type_id=2`);
  }
  const replyTopicId = positiveInteger(action.topicId, '主题 id');
  const params = new URLSearchParams({
    topic_id: replyTopicId,
    raw: requiredText(action.content, '请输入回复内容')
  });
  if (action.replyToPostNumber !== undefined) {
    params.set('reply_to_post_number', positiveInteger(action.replyToPostNumber, '楼层'));
  }
  return { ...formRequest('POST', '/posts.json', params), replyTopicId };
}

function uploadMarkdownUrl(markdown: string) {
  const open = markdown.indexOf('](');
  if (open < 0) return '';
  let depth = 1;
  for (let index = open + 2; index < markdown.length; index++) {
    const char = markdown[index];
    if (char === '\\') index++;
    else if (char === '(') depth++;
    else if (char === ')' && --depth === 0) return markdown.slice(open + 2, index).replace(/\\([\\()])/g, '$1');
  }
  return '';
}

export function discourseImageUrlFromUploadResponse(data: unknown, baseUrl: string, siteName: string) {
  const record = data && typeof data === 'object' ? (data as Record<string, unknown>) : {};
  const markdown = typeof record.markdown === 'string' ? record.markdown : '';
  const rawUrl = String(record.short_url || record.url || uploadMarkdownUrl(markdown)).trim();
  if (!rawUrl) {
    throw new Error(`${siteName} 上传返回缺少图片地址`);
  }
  if (rawUrl.startsWith('//')) {
    return `https:${rawUrl}`;
  }
  return rawUrl.startsWith('/') ? new URL(rawUrl, baseUrl).toString() : rawUrl;
}
