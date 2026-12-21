function front(avatar: string, id = 121) {
  return `<div class="cell item">${avatar}<span class="item_title"><a class="topic-link" href="/t/${id}#reply3">V2EX latest</a></span><span class="topic_info"><a class="node" href="/go/create">分享创造</a> &nbsp;•&nbsp; <strong><a href="/member/neo">neo</a></strong> &nbsp;•&nbsp; <span title="2026-05-28 20:35:00 +08:00"></span></span><td width="70" align="right"><a href="/t/${id}#reply3" class="count_livid">3</a></td></div><a href="/recent">更多新主题</a>`;
}

// Shared wire samples for the source contract and the offline Android build.
export const v2exRead = {
  front: front('<a href="/member/neo"><img class="avatar" src="//cdn.v2ex.com/a.png" alt="neo"></a>'),
  offlineFront: (id: number) => front('', id),
  latest: [
    {
      id: 121,
      title: 'V2EX latest',
      url: 'https://www.v2ex.com/t/121',
      created: 1780000000,
      last_touched: 1780000100,
      replies: 3,
      node: { name: 'create', title: '分享创造' },
      member: { username: 'neo', avatar_normal: '//cdn.v2ex.com/a.png' },
      content: 'latest body'
    }
  ],
  page2:
    '<div class="cell"><a class="topic-link" href="/t/122#reply1">V2EX page 2</a><a class="node" href="/go/create">分享创造</a><a href="/member/bob">bob</a><span title="2026-05-20 10:00:00"></span><a class="count_livid">1</a></div><a href="/recent?p=3">下一页</a>',
  topic: [
    {
      id: 121,
      title: 'V2EX detail',
      url: 'https://www.v2ex.com/t/121',
      created: 1780000000,
      replies: 1,
      node: { name: 'create', title: '分享创造' },
      member: { username: 'neo' },
      content_rendered: '<p>detail</p>'
    }
  ],
  replies: [{ member: { username: 'bob' }, content_rendered: '<p>reply</p>', created: 1780000200 }]
};
