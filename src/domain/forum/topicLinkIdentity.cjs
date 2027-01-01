// 应用和离线脚本都从同一套地址取站点和主题标识。
const roots = /** @type {const} */ ({
  nodeseek: 'nodeseek.com',
  linuxdo: 'linux.do',
  v2ex: 'v2ex.com',
  yaohuo: 'yaohuo.me'
});
/** @typedef {keyof typeof roots} Site */
const sites = /** @type {Site[]} */ (Object.keys(roots));

/** @param {string} hostname @param {string} rootHost */
function isForumHost(hostname, rootHost) {
  const host = hostname.toLowerCase();
  return host === rootHost || host.endsWith('.' + rootHost);
}
/** @param {string} host */
function sourceForForumHost(host) {
  return sites.find((source) => isForumHost(host, roots[source])) ?? null;
}
/** @param {string} host */
function isNodeSeekHost(host) {
  return isForumHost(host, roots.nodeseek);
}
/** @param {string} host */
function isYaohuoContentHost(host) {
  return host.toLowerCase().replace(/^www\./, '') === roots.yaohuo;
}

/** @param {URL} url @param {string} name */
function yaohuoLinkParameter(url, name) {
  const found = [];
  url.searchParams.forEach((value, key) => {
    if (key.toLowerCase() === name.toLowerCase()) found.push(value);
  });
  return found.length > 1 ? null : found[0];
}
const YAOHUO_TOPIC_PATH = /^\/(?:bbs-([0-9]+)\.html|(?:bbs\/)?(?:book_(?:view|re)|view)\.aspx)$/i;
/** @param {string[]} parts @returns {1|2} */
function discourseTopicIdIndex(parts) {
  return parts.length < 4 && /^\d+$/.test(parts[1]) ? 1 : 2;
}
/** @param {URL} url */
function discourseTopicJson(url) {
  if (url.hostname !== roots.linuxdo) return;
  const match = /^\/t\/(\d+)(?:\/(\d+|posts))?\.json$/.exec(url.pathname);
  if (match) return { id: match[1], batch: match[2] === 'posts' };
}
/** @param {string} id @param {unknown} slug @param {number} [floor] */
function discourseTopicPath(id, slug, floor) {
  const title = typeof slug === 'string' && slug && !/^\d+$/.test(slug) ? encodeURIComponent(slug) + '/' : '';
  return '/t/' + title + id + (floor ? '/' + floor : '');
}
/** @param {string|null|undefined} raw */
function positive(raw) {
  if (raw && /^\d+$/.test(raw) && Number.isSafeInteger(+raw) && +raw > 0) return +raw;
}

/**
 * @param {URL} url
 * @returns {{source:Site,id:string,categoryId?:string,floor?:number,commentId?:number,pageHint?:number}|null}
 */
function forumTopicRoute(url) {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  const source = sourceForForumHost(url.hostname);
  const path = url.pathname;
  switch (source) {
    case 'linuxdo': {
      const parts = path.split('/').filter(Boolean);
      const at = discourseTopicIdIndex(parts);
      const id = parts[at];
      return parts[0]?.toLowerCase() === 't' && /^\d+$/.test(id)
        ? { source, id, floor: positive(parts[at + 1]) }
        : null;
    }
    case 'nodeseek': {
      const hit = /^\/post-(\d+)-(\d+)\/?$/i.exec(path);
      return (
        hit && {
          source,
          id: hit[1],
          floor: positive(url.hash.slice(1)),
          pageHint: positive(hit[2])
        }
      );
    }
    case 'v2ex': {
      const hit = /^\/t\/(\d+)\/?$/i.exec(path);
      return (
        hit && {
          source,
          id: hit[1],
          commentId: positive(/^#r_(\d+)$/i.exec(url.hash)?.[1]),
          pageHint: positive(url.searchParams.get('p'))
        }
      );
    }
    case 'yaohuo': {
      const hit = YAOHUO_TOPIC_PATH.exec(path);
      if (!hit || !isYaohuoContentHost(url.hostname)) return null;
      const param = yaohuoLinkParameter(url, 'id');
      const id = hit[1] || param;
      if (!id || !/^\d+$/.test(id) || (param !== undefined && param !== id)) return null;
      const floor = /\/book_re\.aspx$/i.test(path) ? positive(yaohuoLinkParameter(url, 'tofloor')) : undefined;
      return {
        source,
        id,
        floor,
        categoryId: yaohuoLinkParameter(url, 'classid') ?? undefined
      };
    }
    default:
      return null;
  }
}
/** @param {URL} url */
function forumTopicIdentity(url) {
  const route = forumTopicRoute(url);
  return route && { source: route.source, id: route.id };
}
module.exports = {
  roots,
  sourceForForumHost,
  isForumHost,
  isNodeSeekHost,
  isYaohuoContentHost,
  YAOHUO_TOPIC_PATH,
  forumTopicIdentity,
  forumTopicRoute,
  yaohuoLinkParameter,
  discourseTopicIdIndex,
  discourseTopicJson,
  discourseTopicPath
};
