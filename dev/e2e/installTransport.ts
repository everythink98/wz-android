import { createOfflineFetch } from './transport';

// RN installs its lazy fetch, Headers and Response together. Overwriting fetch first
// suppresses the entire polyfill on a cold Hermes start.
if (typeof globalThis.fetch !== 'function' || typeof Headers !== 'function' || typeof Response !== 'function')
  throw new Error('离线验收缺少请求运行环境');
globalThis.fetch = createOfflineFetch(Date.now());
