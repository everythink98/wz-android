export const uploadProofCases = Object.freeze(
  /** @type {const} */ ([
    'headers-200-then-drop-mid-body',
    'slow-upload-exceeds-fixed-timeout',
    'hang-after-upload-write',
    'redirect-307',
    'redirect-308',
    'redirect-301',
    'redirect-302',
    'redirect-303',
    'status-408-default',
    'status-408-retry-after-0',
    'status-503-retry-after-0',
    'drop-after-receive',
    'cancel-mid-upload',
    'cancel-in-sending-before-send',
    'stall-mid-upload',
    'small-fast-200',
    'cf-challenge-403',
    'credentials-omit-no-cookie'
  ])
);
