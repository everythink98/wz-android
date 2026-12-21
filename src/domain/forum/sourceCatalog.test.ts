import { describe, expect, it } from 'vitest';

import {
  isFeedFilterSource,
  isDiscourseSource,
  isSessionSource,
  isNotificationSource,
  isNodeSeekHost,
  notificationSources,
  sessionSources,
  sourceCatalog,
  sourceValues,
  sourceSupportsTopicAction
} from './sourceCatalog';

describe('source capability catalog', () => {
  it('registers linux.do as the Discourse source', () => {
    expect(isDiscourseSource('linuxdo')).toBe(true);
    expect(isDiscourseSource('nodeseek')).toBe(false);
    expect(isFeedFilterSource('linuxdo')).toBe(true);
    expect(isFeedFilterSource('yaohuo')).toBe(false);
  });

  it.each([
    ['like', ['nodeseek', 'linuxdo']],
    ['edit-topic', ['nodeseek', 'linuxdo', 'yaohuo']],
    ['edit-reply', ['nodeseek', 'linuxdo']],
    ['delete-topic', ['yaohuo']],
    ['delete-reply', ['linuxdo', 'yaohuo']],
    ['manage-poll', ['nodeseek']],
    ['pay', ['nodeseek']]
  ] as const)('advertises %s only on supported sites', (action, supported) => {
    const allowed = new Set<string>(supported);
    for (const source of sourceValues)
      expect(sourceSupportsTopicAction(source, action), source).toBe(allowed.has(source));
  });

  it('supports image uploads only where an upload path is known', () => {
    expect(sourceValues.filter((source) => sourceSupportsTopicAction(source, 'upload'))).toEqual([
      'nodeseek',
      'linuxdo',
      'yaohuo'
    ]);
    expect(sourceSupportsTopicAction(undefined, 'upload')).toBe(false);
  });

  it('keeps the canonical source and session order', () => {
    expect(sourceValues).toEqual(['nodeseek', 'linuxdo', 'v2ex', 'yaohuo']);
    expect(sessionSources).toEqual(['nodeseek', 'linuxdo', 'yaohuo']);
  });

  it('derives managed sessions from their own catalog capability', () => {
    expect(Object.fromEntries(sourceValues.map((source) => [source, sourceCatalog[source].managedSession]))).toEqual({
      nodeseek: true,
      v2ex: false,
      linuxdo: true,
      yaohuo: true
    });
    expect(sourceValues.filter(isSessionSource)).toEqual(sessionSources);
  });

  it('derives notification registration from the catalog and keeps V2EX out until its protocol exists', () => {
    expect(notificationSources).toEqual(['nodeseek', 'linuxdo', 'yaohuo']);
    expect(sourceValues.filter(isNotificationSource)).toEqual(notificationSources);
    expect(sourceCatalog.v2ex.notifications).toBe(false);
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
