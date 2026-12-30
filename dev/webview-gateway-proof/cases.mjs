export const capabilityIds = ['MORE-01', 'ACCOUNT-01', 'ACCOUNT-02'];

export function routeDTrials() {
  const browser = [
    ['ready', 'baseline'],
    ['ready', 'accept'],
    ['origins', 'accept'],
    ['auth', 'accept'],
    ['forms307', 'accept'],
    ['suite', 'accept'],
    ['ready', 'plain'],
    ['ready', 'dnsfail'],
    ['ready', 'reject'],
    ['ready', 'cert'],
    ['ready', 'reflected'],
    ['parallel', 'accept'],
    ['ranges', 'accept'],
    ['ready', 'http1'],
    ['forms307', 'http1'],
    ['ranges', 'http1']
  ].map(([page, mode], i) => ({
    id: 101 + i,
    purpose: 'browser',
    page,
    mode,
    run: ['browser', page, mode].join('-')
  }));
  // Same endpoint and synthetic POST as the browser's disconnect case.
  const managed = [
    ['verification', 'chunked'],
    ['verification', 'forms307'],
    ['credentials', 'submit']
  ].map(([purpose, page], i) => ({
    id: 117 + i,
    purpose,
    page,
    mode: 'http1',
    run: [purpose, page, 'http1'].join('-')
  }));
  const coverage = [
    ['browser', 'forms', 'accept'],
    ['browser', 'files', 'accept'],
    ['browser', 'start', 'accept'],
    ['browser', 'cancel', 'cancel'],
    ['browser', 'ready', 'slow'],
    ['verification', 'forms', 'accept'],
    ['verification', 'start', 'accept'],
    ['verification', 'cancel', 'cancel'],
    ['verification', 'parallel', 'accept'],
    ['browser', 'ready', 'stall'],
    ['browser', 'ready', 'fallback']
  ].map(([purpose, page, mode], i) => ({
    id: 120 + i,
    purpose,
    page,
    mode,
    run: [purpose, page, mode].join('-')
  }));
  return [
    ...browser,
    { id: 31, purpose: 'credentials', page: 'submit', mode: 'accept', run: 'credentials-submit-accept' },
    ...managed,
    ...coverage
  ];
}
