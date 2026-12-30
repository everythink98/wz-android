import { formFields } from '../../../tests/helpers/formFields';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import {
  buildDiscourseActionRequest,
  discourseCreatedReplyTarget,
  discourseImageUrlFromUploadResponse
} from './actionRequest';

describe('Discourse action requests', () => {
  it('targets reactions and boosts by post ID without creating a reply', () => {
    expect(buildDiscourseActionRequest({ type: 'toggle-reaction', postId: 101, reactionId: '+1' })).toEqual({
      path: '/discourse-reactions/posts/101/custom-reactions/%2B1/toggle.json',
      method: 'PUT',
      headers: {}
    });
    const create = buildDiscourseActionRequest({ type: 'create-boost', postId: 101, content: ' 合影 :bili_057: ' });
    expect(create).toMatchObject({ path: '/discourse-boosts/posts/101/boosts.json', method: 'POST' });
    expect(new URLSearchParams(String(create.body)).get('raw')).toBe('合影 :bili_057:');
    expect(buildDiscourseActionRequest({ type: 'delete-boost', boostId: 51 })).toMatchObject({
      path: '/discourse-boosts/boosts/51.json',
      method: 'DELETE'
    });
    expect(() =>
      buildDiscourseActionRequest({ type: 'toggle-reaction', postId: 101, reactionId: '../heart' })
    ).toThrow();
    expect(() => buildDiscourseActionRequest({ type: 'create-boost', postId: 101, content: ' ' })).toThrow();
  });
  it('locates only a valid created post belonging to the submitted topic', () => {
    const post = { id: 121, post_number: 21, topic_id: 42 };
    expect(discourseCreatedReplyTarget(post, '42')).toEqual({ commentId: 121, floor: 21 });
    expect(discourseCreatedReplyTarget({ post }, '42')).toEqual({ commentId: 121, floor: 21 });
    for (const result of [
      null,
      {},
      { success: true },
      { action: 'enqueued', post },
      { success: false, post },
      { post, errors: ['保存失败'] },
      { ...post, topic_id: 43 },
      { ...post, id: 0 },
      { ...post, id: '121' },
      { ...post, post_number: 1 },
      { ...post, post_number: 1.5 },
      { ...post, post_number: Number.MAX_SAFE_INTEGER + 1 }
    ]) {
      expect(discourseCreatedReplyTarget(result, '42')).toBeUndefined();
    }
  });
  it('builds an existing-topic reply without knowing the site', () => {
    const request = buildDiscourseActionRequest({
      type: 'reply',
      topicId: '42',
      content: '    hello forum  \n',
      replyToPostNumber: 3
    });

    expect(request).toMatchObject({
      path: '/posts.json',
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' }
    });
    expect(formFields(request.body)).toEqual({ topic_id: '42', raw: '    hello forum  \n', reply_to_post_number: '3' });
  });

  it('removes a like from the specified post', () => {
    expect(buildDiscourseActionRequest({ type: 'set-like', postId: 101, active: false })).toEqual({
      path: '/post_actions/101?post_action_type_id=2',
      method: 'DELETE',
      headers: {},
      body: undefined
    });
  });

  it('builds edit and delete requests with shared validation', () => {
    const edit = buildDiscourseActionRequest({
      type: 'edit-post',
      postId: 1002,
      content: '  edited  ',
      originalContent: ' old\n'
    });
    expect(edit).toMatchObject({
      path: '/posts/1002.json',
      method: 'PUT',
      headers: { 'content-type': 'application/x-www-form-urlencoded' }
    });
    expect(formFields(edit.body)).toEqual({ 'post[raw]': '  edited  ', 'post[original_text]': ' old\n' });
    expect(buildDiscourseActionRequest({ type: 'delete-post', postId: 1002 })).toEqual({
      path: '/posts/1002.json',
      method: 'DELETE',
      headers: {},
      body: undefined
    });
    expect(() => buildDiscourseActionRequest({ type: 'delete-post', postId: 'bad' })).toThrow('回复 id 不正确');
  });

  it('builds standard bookmark and unbookmark requests', () => {
    const bookmark = { type: 'set-bookmark', targetId: 42, targetType: 'Topic' } as const;
    const request = buildDiscourseActionRequest({ ...bookmark, active: true });
    expect(request).toMatchObject({
      path: '/bookmarks.json',
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' }
    });
    expect(formFields(request.body)).toEqual({ bookmarkable_id: '42', bookmarkable_type: 'Topic' });
    expect(buildDiscourseActionRequest({ ...bookmark, active: false, bookmarkId: 900 })).toEqual({
      path: '/bookmarks/900.json',
      method: 'DELETE',
      headers: {},
      body: undefined
    });
  });

  it('builds a standard poll vote request', () => {
    const request = buildDiscourseActionRequest({
      type: 'vote',
      postId: 1001,
      pollName: 'poll',
      optionIds: ['a1', 'b2']
    });

    expect(request).toMatchObject({
      path: '/polls/vote',
      method: 'PUT',
      headers: { 'content-type': 'application/x-www-form-urlencoded' }
    });
    expect(formFields(request.body)).toEqual({ post_id: '1001', poll_name: 'poll', 'options[]': ['a1', 'b2'] });
  });

  it('builds a Discourse composer upload request without forcing a multipart boundary', () => {
    const file = { uri: 'file:///cache/demo.png', name: 'demo.png', mimeType: 'image/png' };
    const append = vi.spyOn(FormData.prototype, 'append');
    onTestFinished(() => append.mockRestore());
    const request = buildDiscourseActionRequest({ type: 'upload', file });

    expect(request).toEqual({ path: '/uploads.json', method: 'POST', headers: {}, body: expect.any(FormData) });
    // Node stringifies React Native file descriptors when they enter FormData.
    const parts = append.mock.calls.filter((_, index) => append.mock.contexts[index] === request.body);
    expect(parts).toHaveLength(3);
    expect(Object.fromEntries(parts)).toEqual({
      type: 'composer',
      synchronous: 'true',
      file: { uri: file.uri, name: file.name, type: file.mimeType }
    });
  });

  function linuxDoImage(payload: unknown) {
    return discourseImageUrlFromUploadResponse(payload, 'https://linux.do', 'linux.do');
  }

  it('retains the complete upload destination when the filename contains parentheses or escaped parentheses', () => {
    const path = '/uploads/example (copy).png';
    for (const response of [
      { markdown: `![photo](${path})` },
      { markdown: '![photo](/wrong)', short_url: path },
      { url: '/wrong', short_url: path }
    ]) {
      expect(linuxDoImage(response)).toBe('https://linux.do/uploads/example%20(copy).png');
    }

    const escapedMarkdown = String.raw`![photo](/uploads/file\(v2\).png)`;
    expect(linuxDoImage({ markdown: escapedMarkdown })).toBe('https://linux.do/uploads/file(v2).png');
  });

  it('reads Discourse upload URLs from known response shapes', () => {
    expect(linuxDoImage({ markdown: '![demo.png](upload://abc.png)' })).toBe('upload://abc.png');
    expect(linuxDoImage({ short_url: 'upload://abc.png' })).toBe('upload://abc.png');

    const expected = 'https://linux.do/uploads/default/original/1X/a.png';
    expect(linuxDoImage({ url: '//linux.do/uploads/default/original/1X/a.png' })).toBe(expected);
    expect(linuxDoImage({ url: '/uploads/default/original/1X/a.png' })).toBe(expected);

    expect(
      discourseImageUrlFromUploadResponse(
        { url: '/uploads/default/original/a.png' },
        'https://forum.example.com',
        '示例站'
      )
    ).toBe('https://forum.example.com/uploads/default/original/a.png');
  });
});
