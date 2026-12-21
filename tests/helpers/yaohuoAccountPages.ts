import { vi } from 'vitest';

const loginForm = `
          <script src="/NetCSS/CSS/Login/Gocaptcha/gocaptcha.global.js"></script>
          <form name="login" method="post">
            <input id="logname" name="logname" />
            <input id="password" name="logpass" type="password" />
          </form>
        `;

export function signedInHome(id: string, name: string) {
  return new Response(
    `<div class="top2"><a href="/myfile.aspx">我的地盘</a><a href="/bbs/userinfo.aspx?touserid=${id}">${name}</a><a href="/bbs/book_list_search.aspx">帖子</a><a href="/bbs/messagelist.aspx">信箱</a></div>`
  );
}

export function signedInPages(name: string, profile?: () => Response) {
  return vi.fn(async (input: string) => {
    if (input === 'https://www.yaohuo.me/wapindex.aspx?sid=-2') return signedInHome('7', name);
    if (input === 'https://www.yaohuo.me/bbs/userinfo.aspx?touserid=7&siteid=1000' && profile) return profile();
    throw new Error(`unexpected ${input}`);
  });
}

export function guestPages(loginHtml = loginForm) {
  return vi.fn(async (input: string) => {
    if (input === 'https://www.yaohuo.me/wapindex.aspx?sid=-2') {
      return new Response('<div class="listdata"><a href="/bbs-123.html">公开主题</a></div>');
    }
    if (input === 'https://www.yaohuo.me/waplogin.aspx?siteid=1000') return new Response(loginHtml);
    throw new Error(`unexpected ${input}`);
  });
}
