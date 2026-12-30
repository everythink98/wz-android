import { describe, expect, it } from 'vitest';

import {
  isFeedFilterSource,
  isDiscourseSource,
  isNotificationSource,
  isSessionSource,
  isNodeSeekHost,
  sourceValues,
  sourceSupportsTopicAction
} from './sourceCatalog';

describe('source capability catalog', () => {
  it('orders sites and offers feed filters for supported sources only', () => {
    expect(sourceValues).toEqual(['nodeseek', 'linuxdo', 'v2ex', 'yaohuo']);
    expect(sourceValues.filter(isDiscourseSource)).toEqual(['linuxdo']);
    expect(sourceValues.filter(isFeedFilterSource)).toEqual(['nodeseek', 'linuxdo', 'v2ex']);
  });

  it('does not offer account actions or uploads without a selected source', () => {
    expect(isSessionSource(undefined)).toBe(false);
    expect(isNotificationSource(undefined)).toBe(false);
    expect(sourceSupportsTopicAction(undefined, 'upload')).toBe(false);
  });

  it.each([
    ['nodeseek.com', true],
    ['www.nodeseek.com', true],
    ['STATIC.NODESEEK.COM', true],
    ['nodeseek.com.example', false],
    ['evilnodeseek.com', false],
    ['', false]
  ] as const)('classifies the NodeSeek host boundary for %s', (hostname, expected) => {
    expect(isNodeSeekHost(hostname)).toBe(expected);
  });
});
