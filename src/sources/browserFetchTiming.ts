export const NODESEEK_BROWSER_FETCH_TIMEOUT_MS = 15_000;
export const NODESEEK_BROWSER_POLL_INTERVAL_MS = 500;
// The document checks its deadline on a poll and delivers the result over the native bridge.
export const NODESEEK_ACCOUNT_DOCUMENT_TIMEOUT_MS =
  NODESEEK_BROWSER_FETCH_TIMEOUT_MS + 2 * NODESEEK_BROWSER_POLL_INTERVAL_MS;
