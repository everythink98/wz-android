import type { Reply, Source, Topic } from '@/domain/forum/models';

function topicUrl(source: Source, id: string) {
  switch (source) {
    case 'nodeseek':
      return 'https://www.nodeseek.com/post-' + id + '-1';
    case 'linuxdo':
      return 'https://linux.do/t/' + id;
    case 'v2ex':
      return 'https://www.v2ex.com/t/' + id;
    case 'yaohuo':
      return 'https://www.yaohuo.me/bbs-' + id + '.html';
  }
}

export function createTestTopic<S extends Source, T extends Partial<Omit<Topic, 'source' | 'id'>>>(
  source: S,
  id: string,
  fields: T
) {
  return { source, id, title: 'Topic ' + id, author: 'alice', createdAt: '', url: topicUrl(source, id), ...fields };
}

export function testForumUser<S extends Source>(source: S, id: string, username: string) {
  const urls = {
    nodeseek: 'https://www.nodeseek.com/space/' + id,
    linuxdo: 'https://linux.do/u/' + encodeURIComponent(username),
    v2ex: 'https://www.v2ex.com/member/' + encodeURIComponent(username),
    yaohuo: 'https://www.yaohuo.me/bbs/userinfo.aspx?touserid=' + id
  };
  return { source, id, username, url: urls[source] };
}

export function createTestReply(
  floor: number,
  author: string,
  contentHtml: string,
  fields: Partial<Pick<Reply, 'createdAt' | 'commentId'>> = {}
): Reply {
  return { floor, author, contentHtml, createdAt: '', ...fields };
}
