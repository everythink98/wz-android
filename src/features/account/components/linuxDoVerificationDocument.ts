export const LINUXDO_CHALLENGE_URL = 'https://cdk.linux.do/';
const CHALLENGE_ORIGIN = LINUXDO_CHALLENGE_URL.slice(0, -1);
const RETURN_URL = LINUXDO_CHALLENGE_URL + 'login';

type DocumentFailure = { kind: 'awaiting-finish' | 'finished'; url: string };
type HttpFailure = { url: string; statusCode: number };
type Receipt = 'challenge-entry' | 'challenge-return' | 'ignored-message';
type ChallengeMessage = 'unrelated' | 'returned' | 'ignored' | 'ignored-first';

export function createLinuxDoVerificationDocument() {
  let documentUrl = '';
  let failure: DocumentFailure | null = null;
  let deferredHttpFailure: HttpFailure | null = null;
  const receipts = new Set<Receipt>();
  const adoptHttpFailure = (url: string) => {
    if (deferredHttpFailure?.url !== url) return undefined;
    const { statusCode } = deferredHttpFailure;
    deferredHttpFailure = null;
    failure = { kind: 'awaiting-finish', url };
    return statusCode;
  };

  return {
    get documentUrl() {
      return documentUrl;
    },
    reset() {
      documentUrl = '';
      failure = null;
      deferredHttpFailure = null;
      receipts.clear();
    },
    mainFrameStarted() {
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
      if (failure?.url === url) failure = { kind: 'finished', url };
      return { hasLoadError: failure?.url === url || syntheticError, httpStatus };
    },
    httpFailed(url: string, statusCode: number) {
      if (documentUrl && documentUrl !== url) {
        deferredHttpFailure = { url, statusCode };
        return false;
      }
      failure = { kind: 'awaiting-finish', url };
      return true;
    },
    challengeMessage(raw: string, url: string, challenge: boolean): ChallengeMessage {
      if (!challenge && url !== CHALLENGE_ORIGIN && !url.startsWith(LINUXDO_CHALLENGE_URL)) return 'unrelated';
      if (
        challenge &&
        !receipts.has('challenge-return') &&
        documentUrl === RETURN_URL &&
        (url === CHALLENGE_ORIGIN || url === RETURN_URL)
      ) {
        try {
          const message = JSON.parse(raw);
          const prefix = RETURN_URL + ':';
          const timeOrigin =
            typeof message.documentKey === 'string' && message.documentKey.startsWith(prefix)
              ? Number(message.documentKey.slice(prefix.length))
              : 0;
          if (
            message.type === 'linuxdo-webview' &&
            message.hasChallengeMarker === false &&
            Number.isFinite(timeOrigin) &&
            timeOrigin > 0 &&
            failure?.url !== RETURN_URL
          ) {
            receipts.add('challenge-return');
            return 'returned';
          }
        } catch {
          // Foreign page messages never enter account state.
        }
      }
      if (receipts.has('ignored-message')) return 'ignored';
      receipts.add('ignored-message');
      return 'ignored-first';
    }
  };
}
