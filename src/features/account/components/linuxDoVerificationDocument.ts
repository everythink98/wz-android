import { LINUXDO_URL } from '@/domain/forum/sourceUrls';
import type { LinuxDoVerificationEntry } from '../linuxDoOperation';

export const LINUXDO_VERIFICATION_ORIGINS = [LINUXDO_URL, 'https://cdk.linux.do'];
export const LINUXDO_MAIN_CHALLENGE_URL = LINUXDO_URL + '/challenge';
export function isMainChallenge(url: string) {
  const path = url.split(/[?#]/, 1)[0];
  return path === LINUXDO_MAIN_CHALLENGE_URL || path === LINUXDO_MAIN_CHALLENGE_URL + '/';
}
export const LINUXDO_CHALLENGE_URL = 'https://cdk.linux.do/';
const CHALLENGE_ORIGIN = LINUXDO_CHALLENGE_URL.slice(0, -1);
const RETURN_URL = LINUXDO_CHALLENGE_URL + 'login';

type DocumentFailure = HttpFailure & { kind: 'awaiting-finish' | 'finished' };
type HttpFailure = { url: string; statusCode: number; mitigated: boolean };
type Receipt = 'challenge-entry' | 'challenge-return' | 'ignored-message' | 'main-challenge';
type ChallengeMessage =
  'unrelated' | 'returned' | 'checking' | 'ignored' | 'ignored-first' | 'challenge' | 'no-challenge' | 'denied';
type DocumentView = { injectJavaScript: (script: string) => void };

export function createLinuxDoVerificationDocument() {
  let documentUrl = '';
  let failure: DocumentFailure | null = null;
  let deferredHttpFailure: HttpFailure | null = null;
  let sequence = 0;
  let confirmation: { id: number; documentKey: string } | undefined;
  const receipts = new Set<Receipt>();
  const applyHttpFailure = (http: HttpFailure) => {
    failure = { ...http, kind: 'awaiting-finish' };
    if (http.mitigated && isMainChallenge(http.url)) receipts.add('main-challenge');
  };
  const adoptHttpFailure = (url: string) => {
    if (deferredHttpFailure?.url !== url) return undefined;
    const { statusCode } = deferredHttpFailure;
    applyHttpFailure(deferredHttpFailure);
    deferredHttpFailure = null;
    return statusCode;
  };

  const ignored = () => {
    if (receipts.has('ignored-message')) return 'ignored';
    receipts.add('ignored-message');
    return 'ignored-first';
  };

  return {
    get documentUrl() {
      return documentUrl;
    },
    reset() {
      confirmation = undefined;
      documentUrl = '';
      failure = null;
      deferredHttpFailure = null;
      receipts.clear();
    },
    mainFrameStarted() {
      confirmation = undefined;
      // Android can report the new HTTP failure before either start callback,
      // even when the previous page had exactly the same URL.
      documentUrl = '';
      if (failure?.kind === 'finished') failure = null;
    },
    started(url: string, loading: boolean, challenge: boolean) {
      const newDocument = documentUrl !== url;
      const httpStatus = adoptHttpFailure(url);
      const earlyFailure = failure?.url === url && (newDocument || failure.kind === 'awaiting-finish');
      if (newDocument || loading) {
        confirmation = undefined;
        if (!earlyFailure) failure = null;
        deferredHttpFailure = null;
      }
      documentUrl = url;
      if (loading) receipts.delete('ignored-message');
      const logChallengeEntry = challenge && !receipts.has('challenge-entry');
      if (logChallengeEntry) receipts.add('challenge-entry');
      return { logChallengeEntry, hasLoadError: failure?.url === url, httpStatus };
    },
    finished(url: string, syntheticError: boolean) {
      const httpStatus = adoptHttpFailure(url);
      if (failure?.url === url) failure = { ...failure, kind: 'finished' };
      return { hasLoadError: failure?.url === url || syntheticError, httpStatus };
    },
    httpFailed(url: string, statusCode: number, mitigated = false) {
      if (documentUrl && documentUrl !== url) {
        deferredHttpFailure = { url, statusCode, mitigated };
        return false;
      }
      applyHttpFailure({ url, statusCode, mitigated });
      return true;
    },
    challengeMessage(
      raw: string,
      url: string,
      entry: LinuxDoVerificationEntry | false,
      view: DocumentView | null
    ): ChallengeMessage {
      if (!entry && url !== CHALLENGE_ORIGIN && !url.startsWith(LINUXDO_CHALLENGE_URL)) return 'unrelated';
      const main = entry === 'main';
      const expectedDocument = main ? isMainChallenge(documentUrl) : documentUrl === RETURN_URL;
      const matchingSender =
        url === documentUrl || (main ? url === LINUXDO_URL || url === LINUXDO_URL + '/' : url === CHALLENGE_ORIGIN);
      if (!entry || !expectedDocument || !matchingSender || receipts.has('challenge-return')) return ignored();
      const error = failure?.url === documentUrl ? failure : null;
      if (!main && error) return ignored();

      let message: Record<string, unknown>;
      try {
        message = JSON.parse(raw);
      } catch {
        return ignored();
      }
      const prefix = documentUrl + ':';
      const documentKey = message?.documentKey;
      if (
        message?.type !== 'linuxdo-webview' ||
        typeof message.hasChallengeMarker !== 'boolean' ||
        typeof documentKey !== 'string' ||
        !documentKey.startsWith(prefix)
      )
        return ignored();
      const timeOrigin = Number(documentKey.slice(prefix.length));
      if (!Number.isFinite(timeOrigin) || timeOrigin <= 0 || (!main && message.hasChallengeMarker)) return ignored();

      // A previous document's message may arrive after a same-URL reload. The live main
      // frame must report its current content and identity again for this navigation.
      if (message.verificationId === undefined && view) {
        confirmation = { id: ++sequence, documentKey };
        view.injectJavaScript(`window.__WZ_LINUXDO_CONFIRM_PAGE__?.(${sequence}); true;`);
        return 'checking';
      }
      if (!confirmation || message.verificationId !== confirmation.id || documentKey !== confirmation.documentKey)
        return ignored();
      confirmation = undefined;
      if (main) {
        if (message.hasChallengeMarker || error?.mitigated) {
          receipts.add('main-challenge');
          return 'challenge';
        }
        if (error && error.statusCode !== 404) return 'denied';
        if (!receipts.has('main-challenge')) return 'no-challenge';
      }
      receipts.add('challenge-return');
      return 'returned';
    }
  };
}
