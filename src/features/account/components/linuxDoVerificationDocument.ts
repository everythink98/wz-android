export const LINUXDO_CHALLENGE_URL = 'https://cdk.linux.do/';
const CHALLENGE_ORIGIN = LINUXDO_CHALLENGE_URL.slice(0, -1);
const RETURN_URL = LINUXDO_CHALLENGE_URL + 'login';

type Stage = 'account' | 'challenge' | 'returning';
type DocumentLocation = { kind: 'empty' } | { kind: 'observed'; url: string };
type DocumentFailure = { kind: 'none' } | { kind: 'failed'; url: string };
type HttpFailure = { url: string; statusCode: number };
type Renderer = 'usable' | 'remount-required';
type Receipt = 'challenge-entry' | 'challenge-return' | 'ignored-message';
type ChallengeMessage = 'unrelated' | 'returned' | 'ignored' | 'ignored-first';
type PageSnapshot = Readonly<{ stage: Stage; needsRemount: boolean }>;

export function createLinuxDoVerificationDocument(initialChallenge: boolean) {
  let stage: Stage = initialChallenge ? 'challenge' : 'account';
  let location: DocumentLocation = { kind: 'empty' };
  let failure: DocumentFailure = { kind: 'none' };
  let deferredHttpFailure: HttpFailure | null = null;
  let renderer: Renderer = 'usable';
  let observedVisibility: 'hidden' | 'visible' = 'hidden';
  const receipts = new Set<Receipt>();
  let snapshot: PageSnapshot = { stage, needsRemount: false };
  const documentUrl = () => (location.kind === 'observed' ? location.url : '');
  const failedUrl = () => (failure.kind === 'failed' ? failure.url : null);
  const adoptHttpFailure = (url: string) => {
    if (deferredHttpFailure?.url !== url) return undefined;
    const { statusCode } = deferredHttpFailure;
    deferredHttpFailure = null;
    failure = { kind: 'failed', url };
    return statusCode;
  };

  return {
    get documentUrl() {
      return documentUrl();
    },
    get snapshot() {
      const needsRemount = renderer === 'remount-required';
      if (snapshot.stage !== stage || snapshot.needsRemount !== needsRemount) snapshot = { stage, needsRemount };
      return snapshot;
    },
    observeVisibility(visible: boolean, dedicated: boolean, loginFormMode: boolean) {
      if (!visible || loginFormMode || observedVisibility === 'hidden')
        stage = visible && dedicated && !loginFormMode ? 'challenge' : 'account';
      observedVisibility = visible ? 'visible' : 'hidden';
    },
    resetDocument() {
      location = { kind: 'empty' };
      failure = { kind: 'none' };
      deferredHttpFailure = null;
      receipts.clear();
      renderer = 'usable';
    },
    showChallenge() {
      stage = 'challenge';
    },
    started(url: string, loading: boolean, committedStage: Stage) {
      const newDocument = documentUrl() !== url;
      const httpStatus = adoptHttpFailure(url);
      const earlyFailure = (newDocument && failedUrl() === url) || httpStatus !== undefined;
      if (newDocument || loading) {
        if (!earlyFailure) failure = { kind: 'none' };
        deferredHttpFailure = null;
      }
      location = { kind: 'observed', url };
      if (loading) receipts.delete('ignored-message');
      const logChallengeEntry = committedStage === 'challenge' && !receipts.has('challenge-entry');
      if (logChallengeEntry) receipts.add('challenge-entry');
      return { logChallengeEntry, hasLoadError: failedUrl() === url, httpStatus };
    },
    finished(url: string, syntheticError: boolean) {
      const httpStatus = adoptHttpFailure(url);
      return { hasLoadError: failedUrl() === url || syntheticError, httpStatus };
    },
    httpFailed(url: string, statusCode: number) {
      if (documentUrl() && documentUrl() !== url) {
        deferredHttpFailure = { url, statusCode };
        return false;
      }
      failure = { kind: 'failed', url };
      return true;
    },
    failed(url: string) {
      failure = { kind: 'failed', url };
    },
    requireRemount() {
      renderer = 'remount-required';
    },
    challengeMessage(raw: string, url: string, committedStage: Stage): ChallengeMessage {
      if (committedStage !== 'challenge' && url !== CHALLENGE_ORIGIN && !url.startsWith(LINUXDO_CHALLENGE_URL))
        return 'unrelated';
      if (
        committedStage === 'challenge' &&
        !receipts.has('challenge-return') &&
        documentUrl() === RETURN_URL &&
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
            failedUrl() !== RETURN_URL
          ) {
            receipts.add('challenge-return');
            stage = 'returning';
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
