import { describe, expect, it } from 'vitest';
import { ownReplyDeletion } from '../../../tests/helpers/yaohuoReplyDelete';
import {
  buildYaohuoDeleteFavoriteRequest,
  buildYaohuoDeleteReplyRequest,
  buildYaohuoFavoriteRequest,
  buildYaohuoReplyRequest,
  buildYaohuoVoteRequest,
  extractYaohuoSid
} from './actionRequest';

function bodyParams(body?: string) {
  return new URLSearchParams(body || '');
}

const topic = { topicId: '123', classId: '177' };

function deleteRequest(expectedTopicId: string, deletePath: string) {
  return buildYaohuoDeleteReplyRequest({ ...ownReplyDeletion, expectedTopicId, deletePath });
}

describe('yaohuo action request builders', () => {
  it('extracts exactly one active sidyaohuo from duplicate Cookie scopes', () => {
    expect(extractYaohuoSid('ASP.NET_SessionId=session; sidyaohuo=abc123; GUID=guid')).toBe('abc123');
    expect(extractYaohuoSid('sidyaohuo=-2; SIDYAOHUO=abc123; sidyaohuo=abc123')).toBe('abc123');
    expect(extractYaohuoSid('sidyaohuo= ; sidyaohuo=-2; GUID=guid')).toBe('');
  });

  it('rejects conflicting active sidyaohuo values', () => {
    expect(() => extractYaohuoSid('sidyaohuo=first-session; SIDYAOHUO=second-session')).toThrow('妖火登录状态存在冲突');
  });

  it('rejects a cached control for a different topic', () => {
    expect(() => deleteRequest('456', '/bbs/book_re_del.aspx?action=go&classid=177&reid=9&id=123')).toThrow('目标');
  });

  it('rejects yaohuo reply delete links outside yaohuo or without required ids', () => {
    expect(() =>
      deleteRequest('798458', 'https://evil.example/bbs/Book_re_del.aspx?action=go&classid=177&reid=17080475&id=798458')
    ).toThrow('妖火删除链接不正确');

    expect(() => deleteRequest('798458', '/bbs/Book_re_del.aspx?action=go&classid=177&id=798458')).toThrow(
      '回复 id 不正确'
    );
  });

  it.each(['id=456', 'ID=456', 'reid=10', 'REID=10', 'classid=213', 'CLASSID=213', 'action=godel', 'ACTION=godel'])(
    'rejects a deletion URL with an ambiguous %s field',
    (duplicate) => {
      expect(() =>
        deleteRequest('123', `/bbs/book_re_del.aspx?action=go&classid=177&reid=9&id=123&${duplicate}`)
      ).toThrow('妖火删除链接不正确');
    }
  );

  it.each(['', 'action=&', 'action=+&'])('rejects a deletion URL without a clear action: %s', (action) => {
    expect(() => deleteRequest('123', `/bbs/book_re_del.aspx?${action}classid=177&reid=9&id=123`)).toThrow(
      '妖火删除链接不正确'
    );
  });

  it('preserves exact decimal IDs across write requests and rejects unsafe numeric IDs', () => {
    const id = '9007199254740993';
    const reply = buildYaohuoReplyRequest({
      topicId: id,
      classId: '177',
      content: '回复',
      replyFloor: 2,
      toUserId: id
    });
    expect(bodyParams(reply.body).get('id')).toBe(id);
    expect(bodyParams(reply.body).get('touserid')).toBe(id);
    expect(bodyParams(buildYaohuoFavoriteRequest({ topicId: id, classId: '177' }).body).get('id')).toBe(id);
    expect(bodyParams(buildYaohuoDeleteFavoriteRequest({ favoriteId: id }).body).get('id')).toBe(id);
    const vote = bodyParams(buildYaohuoVoteRequest({ topicId: id, voteId: id }).body);
    expect(vote.get('id')).toBe(id);
    expect(vote.get('vid')).toBe(id);
    expect(() => buildYaohuoVoteRequest({ ...topic, voteId: Number(id) })).toThrow('投票 id 不正确');
  });

  it('rejects empty reply content and invalid ids', () => {
    expect(() => buildYaohuoReplyRequest({ ...topic, content: '   ' })).toThrow('请输入回复内容');

    expect(() => buildYaohuoVoteRequest({ ...topic, voteId: 'bad' })).toThrow('投票 id 不正确');

    expect(() => buildYaohuoVoteRequest({ ...topic, voteIds: [] })).toThrow('请选择投票选项');
  });
});
