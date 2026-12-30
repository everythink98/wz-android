import { LINUXDO_URL } from '@/domain/forum/sourceUrls';
import { createTrace, finishDiagnosticTrace } from '@/platform/diagnostics/diagnostics';
import { cookieNamesFromHeader } from '@/platform/network/cookieHeaderNames';
import { managedCookieHeaderOrThrow, readManagedCookieHeader } from '@/platform/network/managedCookies';

export type LinuxDoLoginPage = {
  documentKey: string;
  documentInstance?: string;
  pageStatus: 'logged-in' | 'logged-out' | 'unknown';
  hasChallengeMarker?: boolean;
  hasInterstitial?: boolean;
  hasSessionInitialization?: boolean;
  hasRenderedSession?: boolean;
};

// Page evidence only permits a cookie read. The account check owns identity.
export function linuxDoSessionCheck(
  page: LinuxDoLoginPage | null,
  canRecheckSession?: (page: LinuxDoLoginPage) => boolean
) {
  if (!page || page.hasChallengeMarker !== false || page.pageStatus === 'unknown') return null;
  if (page.pageStatus === 'logged-out') return 'guest';
  if (page.hasSessionInitialization) return 'initialized';
  return canRecheckSession?.(page) ? 'recheck' : null;
}

function hasLoginCookies(names: readonly string[]) {
  return names.includes('_t') && names.includes('_rt');
}

export async function hasLinuxDoInitializationCookies(): Promise<boolean> {
  const cookies = await readManagedCookieHeader(LINUXDO_URL + '/');
  return cookies.status === 'ok' && hasLoginCookies(cookieNamesFromHeader(cookies.header));
}

export async function waitForLinuxDoLoginInitialization(
  readPage: () => LinuxDoLoginPage | null,
  isCurrent: () => boolean,
  canRecheckSession?: (page: LinuxDoLoginPage) => boolean
): Promise<boolean> {
  const trace = createTrace('credential', 'check');
  const deadline = performance.now() + 15_000;
  const timeoutError = () => {
    const page = readPage();
    const stage = page?.hasChallengeMarker
      ? 'challenge'
      : !page || page.pageStatus === 'unknown' || page.hasChallengeMarker !== false
        ? 'page'
        : !linuxDoSessionCheck(page, canRecheckSession)
          ? 'initialization'
          : 'cookies';
    if (isCurrent()) finishDiagnosticTrace(trace, 'failure', { source: 'linuxdo', initializationStage: stage });
    if (stage === 'challenge') return new Error('请先完成主站网页验证');
    if (stage === 'page') return new Error('主站页面尚未显示账号状态');
    if (stage === 'initialization') return new Error('网站登录初始化尚未完成，正在等待主站确认登录');
    return new Error('网站登录初始化尚未完成，浏览器会话与网页状态尚未同步');
  };
  let documentIdentity: string | undefined;
  while (isCurrent()) {
    if (performance.now() >= deadline) throw timeoutError();
    const page = readPage();
    if (page) {
      const nextIdentity = page.documentInstance ?? page.documentKey;
      if (documentIdentity && nextIdentity !== documentIdentity) return false;
      documentIdentity = nextIdentity;
      if (linuxDoSessionCheck(page, canRecheckSession)) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        let names: string[];
        try {
          const cookies = await Promise.race([
            readManagedCookieHeader(LINUXDO_URL + '/'),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(timeoutError()), Math.max(0, deadline - performance.now()));
            })
          ]);
          names = cookieNamesFromHeader(managedCookieHeaderOrThrow(cookies));
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
        if (!isCurrent()) return false;
        if (performance.now() >= deadline) throw timeoutError();
        // The document can navigate or restart initialization while the native read is pending.
        const current = readPage();
        if (!current || (current.documentInstance ?? current.documentKey) !== documentIdentity) return false;
        const check = linuxDoSessionCheck(current, canRecheckSession);
        if (check && (check === 'guest' ? !names.includes('_t') : hasLoginCookies(names))) {
          finishDiagnosticTrace(trace, 'success', { source: 'linuxdo', initializationStage: check });
          return true;
        }
      }
    } else if (documentIdentity) return false;
    await new Promise<void>((resolve) => setTimeout(resolve, Math.min(100, Math.max(0, deadline - performance.now()))));
  }
  return false;
}
