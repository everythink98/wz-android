export const ownReplyDeletion = {
  floor: 2,
  quote: { userId: '123', money: 60, experience: 20, currency: '妖晶', attachments: 0 }
};

export function yaohuoDeletePage({ topicId = '42', replyId = '9', floor = 2, page = '1', lpage = '' } = {}) {
  return `<body>
    <script>window.replyDeleteConfig = {endpoint: '/bbs/book_re_del.aspx?format=json', token: 'fresh+value/=', myUserId: '123', unitMoney: 30, unitExp: 10, moneyName: '妖晶', balance: 100};</script>
    <div class="viewContent"><div class="recontent"><div class="forum-container">
      <div class="forum-post" data-floor="${floor}" data-reply-id="${replyId}" data-attach-count="0">
        <div class="post-header"><span class="user-name"><span class="user-nick"><a href="/bbs/userinfo.aspx?touserid=123">本人</a></span></span></div>
        <div class="post-content"><span class="retext">我的回复</span></div>
        <div class="admin-actions"><span class="operate"><a class="delete-myfloor" href="/bbs/Book_re_del.aspx?action=go&amp;siteid=1000&amp;classid=177&amp;lpage=${lpage}&amp;page=${page}&amp;reid=${replyId}&amp;id=${topicId}&amp;ot=0">删除</a></span></div>
      </div>
    </div></div></div>
  </body>`;
}
