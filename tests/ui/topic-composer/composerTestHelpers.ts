import { jest } from '@jest/globals';
import { focusManager } from '@tanstack/react-query';
import { act, renderHook as renderNativeHook } from '@testing-library/react-native';
import type { DatabaseSync } from 'node:sqlite';
import { AppDialog, type DialogButton } from '@/ui/controls/appDialog';
import {
  authenticatedReadPlan,
  createSiteSessionStates,
  projectTestAccountSessions,
  testAccountUser
} from '../../helpers/accountSessions';
import { QueryTestWrapper } from '../QueryTestWrapper';
import type { ComposerSnapshot } from '@/domain/forum/structuredComposer';
import type {
  TopicCreationSource,
  TopicDraft,
  TopicDraftAttachment,
  TopicSubmissionAttempt
} from '@/domain/forum/topicComposer';
import { accountSessionIdentityKey } from '@/domain/session/siteSessionState';
import type { TopicComposerRouteRuntimeValue } from '@/features/topic-composer/TopicComposerRouteRuntime';
import type { Fetcher } from '@/platform/network/request';
import { beginTopicSubmissionAttempt, settleTopicSubmissionAttempt } from '@/platform/persistence/topicDrafts';
import { initialForumSessionEpochs } from '@/platform/query/sessionEpochs';
import { loadLinuxDoTopicCreationContext } from '@/sources/linuxdo/topicCreation';
import { loadLinuxDoTopicEditContext } from '@/sources/linuxdo/topicEditing';
import { loadNodeSeekTopicEditContext } from '@/sources/nodeseek/topicEditing';
import { loadYaohuoTopicEditContext } from '@/sources/yaohuo/topicEditing';
import type { StructuredReplyComposerHandle } from '@/ui/composer/StructuredReplyComposer';

export const COMPOSER_SOURCES = ['nodeseek', 'linuxdo', 'yaohuo'] as const;

export const renderHookWithQuery: typeof renderNativeHook = (callback, options) =>
  renderNativeHook(callback, { ...options, wrapper: QueryTestWrapper });

export function loggedInComposerSessions(id: string) {
  return projectTestAccountSessions(
    createSiteSessionStates(
      Object.fromEntries(
        COMPOSER_SOURCES.map((site) => [
          site,
          {
            site,
            status: 'logged-in' as const,
            cookieSummary: ['fixture'],
            isVerifying: false,
            currentUser: { ...testAccountUser(site), id }
          }
        ])
      )
    )
  );
}

export function loadTopicEditContextForSource(
  options: Parameters<TopicComposerRouteRuntimeValue['getTopicEditContext']>[0] & { fetcher: Fetcher }
) {
  return options.source === 'linuxdo'
    ? loadLinuxDoTopicEditContext(options)
    : options.source === 'nodeseek'
      ? loadNodeSeekTopicEditContext(options)
      : loadYaohuoTopicEditContext(options);
}

export function createComposerRuntime({
  accountId = '123',
  fetcher,
  sessionEpochs,
  appActive = true,
  ...overrides
}: {
  accountId?: string;
  fetcher: Fetcher;
  sessionEpochs?: TopicComposerRouteRuntimeValue['sessionEpochs'];
  appActive?: boolean;
} & Partial<
  Omit<TopicComposerRouteRuntimeValue, 'fetcher' | 'sessionEpochs' | 'appActive'>
>): TopicComposerRouteRuntimeValue {
  const sessions = overrides.sessions ?? loggedInComposerSessions(accountId);
  const epochs = sessionEpochs ? { ...sessionEpochs } : { ...initialForumSessionEpochs };
  const runtime: TopicComposerRouteRuntimeValue = {
    enabledSources: [...COMPOSER_SOURCES],
    sessions,
    sessionEpochs: epochs,
    appActive,
    fetcher,
    ensureNetworkProxyReady: async () => undefined,
    ensureWritableSession: async (site) => ({
      source: site,
      identityKey: accountSessionIdentityKey(runtime.sessions[site]),
      sessionEpoch: runtime.sessionEpochs[site]
    }),
    isWritableSessionTicketCurrent: () => true,
    onSessionExpired: jest.fn(),
    requestAccountRecheck: jest.fn(),
    ensureNodeImageApiKey: async () => null,
    getUserAgent: () => 'fixture',
    getReadPlan: authenticatedReadPlan(),
    getTopic: async () => {
      throw new Error('No cached topic in fixture');
    },
    getTopicEditContext: (options) => loadTopicEditContextForSource({ ...options, fetcher }),
    getEmojiUrls: async () => ({}),
    getLinuxDoTopicCreationContext: ({ signal }) =>
      loadLinuxDoTopicCreationContext({ fetcher, userAgent: 'fixture', signal }),
    checkAccount: jest.fn(),
    openAccount: jest.fn<TopicComposerRouteRuntimeValue['openAccount']>(),
    notify: jest.fn(),
    ...overrides
  };
  return runtime;
}

export function clearTopicDraftTables(db: DatabaseSync | undefined) {
  if (!db) return;
  try {
    db.exec(
      'DELETE FROM topic_drafts; DELETE FROM discarded_topic_drafts; DELETE FROM topic_submission_attempts; DELETE FROM topic_creation_preferences;'
    );
  } catch {
    // Table not created yet for non-draft DBs.
  }
}

export function challengeResponse(body = '') {
  return new Response(body, {
    status: 403,
    headers: {
      ...(body ? { 'content-type': 'text/html' } : {}),
      'cf-mitigated': 'challenge'
    }
  });
}

export function composerSnapshot(markdown: string, overrides: Partial<ComposerSnapshot> = {}): ComposerSnapshot {
  return {
    markdown,
    revision: 1,
    mode: 'rich',
    isEmpty: !markdown,
    validationIssues: [],
    pendingNodeSeekPolls: [],
    ...overrides
  };
}

export function composerEditorHandle(
  overrides: Partial<StructuredReplyComposerHandle> = {}
): StructuredReplyComposerHandle {
  return {
    requestCloseSnapshot: async () => undefined,
    requestSnapshot: async () => composerSnapshot('保留的正文'),
    insertMarkup: async () => undefined,
    beginImageUpload: async () => 'upload-placeholder',
    finishImageUpload: async () => undefined,
    ...overrides
  };
}

export type AlertButtonMatcher =
  string | { style: NonNullable<DialogButton['style']> } | ((buttons: DialogButton[]) => DialogButton | undefined);

export function mockAlertPress(match: AlertButtonMatcher, { once = false } = {}) {
  const select =
    typeof match === 'string'
      ? (buttons: DialogButton[]) => buttons.find((button) => button.text === match)
      : typeof match === 'function'
        ? match
        : (buttons: DialogButton[]) => buttons.find((button) => button.style === match.style);
  const impl: typeof AppDialog.show = (_title, _message, buttons) => {
    if (buttons) select(buttons)?.onPress?.();
  };
  const spy = jest.spyOn(AppDialog, 'show');
  return once ? spy.mockImplementationOnce(impl) : spy.mockImplementation(impl);
}

export function captureAlertButton(text: string) {
  let latest: (() => void) | undefined;
  const spy = jest.spyOn(AppDialog, 'show').mockImplementation((_title, _message, buttons) => {
    const press = buttons?.find((button) => button.text === text)?.onPress;
    latest = press ? () => press() : undefined;
  });
  return {
    spy,
    get press() {
      return latest;
    }
  };
}

export function setAppFocused(focused: boolean | undefined) {
  return act(() => {
    focusManager.setFocused(focused);
  });
}

export function expectReadRecovery(openAccount: TopicComposerRouteRuntimeValue['openAccount']) {
  const recovery = jest.mocked(openAccount).mock.calls[0]?.[2];
  if (!recovery || !('queryKey' in recovery)) throw new Error('Missing edit/read verification recovery');
  return recovery;
}

export function createTestAttachment(
  draft: Pick<TopicDraft, 'source' | 'identityKey' | 'id'>,
  id: string,
  overrides: Partial<TopicDraftAttachment> & { ext?: string } = {}
): TopicDraftAttachment {
  const { ext = 'gif', ...rest } = overrides;
  const name = rest.name ?? `${id}.${ext}`;
  const uri =
    rest.uri ??
    `file:///private/topic-draft-attachments/${draft.source}/account-${encodeURIComponent(draft.identityKey)}/${draft.id}/${id}.${ext}`;
  return {
    id,
    uri,
    name,
    mimeType: ext === 'png' ? 'image/png' : ext === 'pdf' ? 'application/pdf' : 'image/gif',
    size: 20,
    kind: ext === 'pdf' ? 'attachment' : 'image',
    status: 'queued',
    description: '',
    ...rest
  };
}

export async function seedSettledSubmissionAttempt(
  attempt: {
    id: string;
    source: TopicCreationSource;
    identityKey: string;
    target: TopicSubmissionAttempt['target'];
    draftId: string;
    revision: number;
  },
  settlement: Parameters<typeof settleTopicSubmissionAttempt>[1]
) {
  const record: TopicSubmissionAttempt = {
    ...attempt,
    startedAt: Date.now(),
    status: 'sending'
  };
  await beginTopicSubmissionAttempt(record);
  await settleTopicSubmissionAttempt(record, settlement);
  return record;
}
