/** @param {string} hostname @param {string} rootHost */
function isForumHost(hostname, rootHost) {
  const host = hostname.toLowerCase();
  return host === rootHost || host.endsWith(`.${rootHost}`);
}

/** @param {string} hostname */
function isNodeSeekHost(hostname) {
  return isForumHost(hostname, 'nodeseek.com');
}

/** @param {string} hostname */
function isYaohuoContentHost(hostname) {
  const host = hostname.toLowerCase();
  return host === 'www.yaohuo.me' || host === 'yaohuo.me';
}

/** @param {URL} url @param {string} name */
function yaohuoLinkParameter(url, name) {
  for (const [key, value] of url.searchParams) if (key.toLowerCase() === name) return value;
  return null;
}

/** @param {string[]} parts */
function discourseTopicIdIndex(parts) {
  return parts.length >= 4 || !/^\d+$/.test(parts[1] || '') ? 2 : 1;
}

/** @param {string} id @param {unknown} slug @param {number=} floor */
function discourseTopicPath(id, slug, floor) {
  const prefix = typeof slug === 'string' && slug && !/^\d+$/.test(slug) ? encodeURIComponent(slug) + '/' : '';
  return '/t/' + prefix + encodeURIComponent(id) + (floor ? '/' + floor : '');
}

/**
 * @param {URL} url
 * @returns {{source: 'nodeseek' | 'linuxdo' | 'v2ex' | 'yaohuo', id: string} | null}
 */
function forumTopicIdentity(url) {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  const { hostname, pathname } = url;
  if (isNodeSeekHost(hostname)) {
    const id = pathname.match(/^\/post-(\d+)-\d+\/?$/i)?.[1];
    return id ? { source: 'nodeseek', id } : null;
  }
  if (isForumHost(hostname, 'linux.do')) {
    const parts = pathname.split('/').filter(Boolean);
    const id = parts[0]?.toLowerCase() === 't' ? parts[discourseTopicIdIndex(parts)] : '';
    return id && /^\d+$/.test(id) ? { source: 'linuxdo', id } : null;
  }
  if (isForumHost(hostname, 'v2ex.com')) {
    const id = pathname.match(/^\/t\/(\d+)\/?$/i)?.[1];
    return id ? { source: 'v2ex', id } : null;
  }
  if (isYaohuoContentHost(hostname)) {
    const id =
      pathname.match(/^\/bbs-(\d+)\.html$/i)?.[1] ||
      (/^\/(?:bbs\/)?(?:view|book_re|book_view)\.aspx$/i.test(pathname) ? yaohuoLinkParameter(url, 'id') || '' : '');
    return /^\d+$/.test(id) ? { source: 'yaohuo', id } : null;
  }
  return null;
}

exports.isForumHost = isForumHost;
exports.isNodeSeekHost = isNodeSeekHost;
exports.isYaohuoContentHost = isYaohuoContentHost;
exports.forumTopicIdentity = forumTopicIdentity;
exports.yaohuoLinkParameter = yaohuoLinkParameter;
exports.discourseTopicIdIndex = discourseTopicIdIndex;
exports.discourseTopicPath = discourseTopicPath;
