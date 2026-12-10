/** @satisfies {Readonly<Record<string, 'android-full-chain' | 'android-simulated-event'>>} */
export const uploadProofCases = Object.freeze({
  'headers-200-then-drop-mid-body': 'android-full-chain',
  'slow-upload-exceeds-fixed-timeout': 'android-full-chain',
  'hang-after-upload-write': 'android-full-chain',
  'redirect-307': 'android-full-chain',
  'redirect-308': 'android-full-chain',
  'redirect-301': 'android-full-chain',
  'redirect-302': 'android-full-chain',
  'redirect-303': 'android-full-chain',
  'status-408-default': 'android-full-chain',
  'status-408-retry-after-0': 'android-full-chain',
  'status-503-retry-after-0': 'android-full-chain',
  'drop-after-receive': 'android-full-chain',
  'cancel-mid-upload': 'android-full-chain',
  'cancel-in-sending-before-send': 'android-full-chain',
  'stall-mid-upload': 'android-full-chain',
  'small-fast-200': 'android-full-chain',
  'unknown-total-indeterminate': 'android-simulated-event',
  'loaded-gt-total-then-valid-progress': 'android-simulated-event',
  'cf-challenge-403': 'android-full-chain',
  'credentials-omit-no-cookie': 'android-full-chain'
});
