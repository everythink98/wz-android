import { parseInteractiveHtml } from '@/domain/forum/html';
import { YAOHUO_URL } from '@/domain/forum/sourceUrls';
import { isYaohuoContentHost } from '@/domain/forum/topicLinkIdentity.cjs';

export const YAOHUO_LOGIN_FORM = {
  loginUrl: `${YAOHUO_URL}/waplogin.aspx?siteid=1000`,
  acceptQueryless: true,
  accountSelector: '#logname[name="logname"]',
  passwordSelector: '#password[name="logpass"]',
  formName: 'login',
  formMethod: 'post'
} as const;

export function isYaohuoRequestDestination(url: URL) {
  return url.protocol === 'https:' && !url.port && !url.username && !url.password && isYaohuoContentHost(url.hostname);
}

export function isYaohuoLoginUrl(value: string, baseUrl?: string) {
  try {
    const actual = new URL(value, baseUrl);
    const expected = new URL(YAOHUO_LOGIN_FORM.loginUrl);
    if (!isYaohuoRequestDestination(actual) || actual.pathname.toLowerCase() !== expected.pathname) return false;
    if (!actual.search) return YAOHUO_LOGIN_FORM.acceptQueryless;
    const siteIds = [...actual.searchParams].filter(([name]) => name.toLowerCase() === 'siteid');
    return siteIds.length === 1 && siteIds[0]?.[1] === expected.searchParams.get('siteid');
  } catch {
    return false;
  }
}

export function isYaohuoLoginFormHtml(html: string | ReturnType<typeof parseInteractiveHtml>, responseUrl = '') {
  if (!responseUrl || !isYaohuoLoginUrl(responseUrl)) return false;
  const { formName, formMethod, accountSelector, passwordSelector } = YAOHUO_LOGIN_FORM;
  const document = typeof html === 'string' ? parseInteractiveHtml(html) : html;
  return document
    .querySelectorAll(`form[name="${formName}"]`)
    .some(
      (form) =>
        !form.closest('template') &&
        form.getAttribute('method')?.toLowerCase() === formMethod &&
        form.querySelectorAll(accountSelector).some((field) => !field.closest('template')) &&
        form.querySelectorAll(passwordSelector).some((field) => !field.closest('template'))
    );
}
