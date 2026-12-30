import { testAccountNavigation } from '../account/testAccountNavigation';
import { queryPlan, aggregateQueryPlan } from '../../helpers/readPlans';
import { jsonTextResponse } from '../../helpers/jsonResponse';
import { cdkReadyMessages, linuxDoWebViewMessage } from '../../helpers/linuxDoWebViewMessage';
import { withResponseUrl } from '../../helpers/linuxDoComposerResponses';
import { reportLinuxDoWebLogin } from '../reportLinuxDoWebLogin';
import { createTopicEditTransport } from '../../helpers/topicEditingTransport';
import { refreshEditedTopic } from '@/features/topic-composer/refreshEditedTopic';
import { createTestTopic, createTestReply } from '../../helpers/topicFixtures';
import { prepareTopicContent } from '@/domain/forum/topicContentSplit';
import { applyBookmarkToTopic } from '@/domain/forum/topicActionState';
import { createTopicProofTransport } from '../../helpers/topicCreationTransport';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { act, waitFor } from '@testing-library/react-native';
import { focusManager } from '@tanstack/react-query';
import { createListenerSet } from '@/domain/shared/listenerSet';
import { actAndWait, actResolveAndWait } from '../../helpers/actAndWait';
import { Buffer } from 'node:buffer';
import { AppDialog } from '@/ui/controls/appDialog';
import { readNodeSeekPollJournalEntry } from '@/platform/persistence/nodeSeekPollJournal';
import { useTopicComposerController } from '@/features/topic-composer/useTopicComposerController';
import type { TopicComposerRouteRuntimeValue } from '@/features/topic-composer/TopicComposerRouteRuntime';
import { accountSessionIdentityKey } from '@/domain/session/siteSessionState';
import { prepareRequestToSend, type Fetcher } from '@/platform/network/request';
import { loadTopicDraft, readTopicSubmissionAttempt } from '@/platform/persistence/topicDrafts';
import * as topicDraftStore from '@/platform/persistence/topicDrafts';
import type { ComposerSnapshot } from '@/domain/forum/structuredComposer';
import { nodeSeekPendingPollToken, normalizePendingNodeSeekPoll } from '@/domain/forum/structuredComposer';
import { draftFromTopicEdit, type TopicCreationSource, type TopicDraft } from '@/domain/forum/topicComposer';
import { checkedAccountSnapshot, testAccountUser } from '../../helpers/accountSessions';
import { useAccountRuntime } from '@/features/account/useAccountRuntime';
import { systemProxy } from '../account/loginRuntimeFixture';
import { createAccountSurfaceOpener } from '@/features/account/openAccountSurface';
import * as SecureStore from 'expo-secure-store';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { savePendingAccountMigrations, saveAccountSessionSnapshot } from '@/platform/storage/accountSessionStore';
import { appQueryClient, forumQueryKeys } from '@/platform/query/serverState';
import { browserFetchIntentFromInit } from '@/platform/network/browserFetchIntent';
import { QueryTestWrapper } from '../QueryTestWrapper';
import { render, fireEvent } from '../render';
import { mockUploadReceipt } from '../../helpers/uploadReceipt';
import {
  challengeResponse,
  attachEditor,
  composerSnapshot,
  createComposerRuntime,
  expectReadRecovery,
  loadTopicEditContextForSource,
  mockAlertPress,
  renderHookWithQuery,
  seedSettledSubmissionAttempt
} from './composerTestHelpers';
import { expectNoCalls } from '../checks';

jest.mock('expo-file-system', () => {
  const native = jest.requireActual<typeof import('expo-file-system')>('expo-file-system');
  return {
    ...native,
    File: class extends native.File {
      constructor(...parts: ConstructorParameters<typeof native.File>) {
        super(...parts);
        if (this.uri === 'file:///private/draft/doc-1.pdf') {
          Object.defineProperties(this, { exists: { value: true }, size: { value: 128 } });
        }
      }
    }
  };
});

const mockWebViewInjectJavaScript = jest.fn<(script: string) => void>();
jest.mock('react-native-webview', () =>
  require('../webViewMock').createWebViewMock({
    handle: () => ({ stopLoading: jest.fn(), injectJavaScript: mockWebViewInjectJavaScript }),
    testID: 'login-webview'
  })
);
jest.mock('@/platform/network/managedCookies', () => ({
  ...jest.requireActual<typeof import('@/platform/network/managedCookies')>('@/platform/network/managedCookies'),
  setLinuxDoCookieResponseBarrier: jest.fn(async () => undefined),
  readManagedCookieHeader: jest.fn(async (url: string) => ({
    status: 'ok',
    header: url.startsWith('https://linux.do/') ? '_t=fixture-auth; _rt=fixture-runtime' : 'fixture=synthetic'
  }))
}));

let mockFailNextWrite = false;
jest.mock('expo-sqlite', () =>
  require('./composerSqlite').composerSqlite({
    beforeStatement: (_sql: string, operation: string) => {
      if (mockFailNextWrite && operation === 'run') {
        mockFailNextWrite = false;
        throw new Error('disk full');
      }
    }
  })
);

function pauseDraftSave(wait: () => Promise<void>) {
  const save = topicDraftStore.saveTopicDraft;
  jest.spyOn(topicDraftStore, 'saveTopicDraft').mockImplementationOnce(async (...args) => {
    await wait();
    return save(...args);
  });
}

function pauseReceipt(wait: () => Promise<void>) {
  const settle = topicDraftStore.settleTopicSubmissionAttempt;
  jest.spyOn(topicDraftStore, 'settleTopicSubmissionAttempt').mockImplementationOnce(async (...args) => {
    await wait();
    return settle(...args);
  });
}

type Controller = ReturnType<typeof useTopicComposerController>;
type RenderedController = Awaited<
  ReturnType<typeof renderHookWithQuery<Controller, { value: TopicComposerRouteRuntimeValue; active?: boolean }>>
>;

function wrapControllerHook(hook: RenderedController) {
  return {
    rerender: hook.rerender,
    unmount: hook.unmount,
    get current() {
      return hook.result.current;
    },
    change: (updater: Parameters<Controller['change']>[0]) => act(() => hook.result.current.change(updater)),
    patch: (fields: Partial<TopicDraft>) =>
      act(() => hook.result.current.change((draft) => ({ ...draft, ...fields }) as TopicDraft)),
    submit: () => actAndWait(() => hook.result.current.submit()),
    flush: () => actAndWait(() => hook.result.current.flush())
  };
}

let sequence = 0;
async function setup(
  source: TopicCreationSource = 'nodeseek',
  editing = false,
  beforeRead?: (transport: ReturnType<typeof createTopicEditTransport>) => Response | undefined
) {
  const id = editing ? String(40000 + ++sequence) : `submit-${++sequence}`;
  const editTransport = createTopicEditTransport(source, id);
  const proofTransport = createTopicProofTransport('success');
  let postedResponse: () => Promise<Response> = async () =>
    jsonTextResponse({ success: true, redirect: '/post-123-1' });
  let requiredGroup = false;
  let tagResult: (url: URL) => object = () => ({ results: [] });
  let beforeDispatch: (() => void) | undefined;
  const fetcher = jest.fn(async (url: string, init?: RequestInit): Promise<Response> => {
    if (editing) {
      beforeDispatch?.();
      if (url.endsWith('/t/123.json') && (init?.method || 'GET') === 'GET') {
        const response = beforeRead?.(editTransport);
        if (response) return response;
      }
      return editTransport.fetcher(url, init);
    }
    if (init?.method === 'POST' && !url.endsWith('/session/csrf')) beforeDispatch?.();
    const request = prepareRequestToSend(init);
    if (request?.method === 'POST' && !url.endsWith('/session/csrf')) return postedResponse();
    if (source === 'yaohuo') return proofTransport.fetcher(url, init);
    if (url.endsWith('/new-discussion')) {
      const config = Buffer.from(
        JSON.stringify({ user: { rank: 2 }, allCategory: [{ key: 'tech', cn_text: '技术' }] })
      ).toString('base64');
      return new Response(`<script>decode('${config}')</script>`);
    }
    if (url.endsWith('/latest')) {
      const settings = {
        min_topic_title_length: 6,
        min_first_post_length: 20,
        max_post_length: 64000,
        max_tags_per_topic: 8,
        authorized_extensions: 'png|pdf',
        post_voting_enabled: true
      };
      const preload = JSON.stringify({ siteSettings: JSON.stringify(settings) }).replace(/"/g, '&quot;');
      return withResponseUrl(new Response(`<div data-preloaded="${preload}"></div>`), url);
    }
    if (url.endsWith('/site.json')) {
      return withResponseUrl(
        jsonTextResponse({
          categories: [
            { id: 4, name: '技术', permission: 1 },
            { id: 5, name: '反馈', permission: 1, topic_template: '反馈模板' }
          ],
          groups: [],
          can_create_tag: true
        }),
        url
      );
    }
    if (url.endsWith('/session/current.json')) {
      return withResponseUrl(
        jsonTextResponse({ current_user: { id: 2, username: id, trust_level: 2, can_create_topic: true } }),
        url
      );
    }
    if (url.includes('/tags/filter/search'))
      return jsonTextResponse({
        ...tagResult(new URL(url)),
        ...(requiredGroup ? { required_tag_group: { name: '领域', min_count: 2 } } : {})
      });
    if (url.endsWith('/session/csrf')) return new Response('{"csrf":"fixture"}');
    throw new Error(`Unexpected request ${url}`);
  });
  let ticketCurrent = true;
  const runtime = createComposerRuntime({
    accountId: id,
    fetcher,
    isWritableSessionTicketCurrent: () => ticketCurrent
  });
  const onPosted = jest.fn();
  const closeEditor = jest.fn();
  const routeLeave = createListenerSet();
  const reopen = async ({ runtime: initialRuntime = runtime } = {}) =>
    wrapControllerHook(
      await renderHookWithQuery(
        ({ value, active = true }: { value: TopicComposerRouteRuntimeValue; active?: boolean }) =>
          useTopicComposerController({
            runtime: value,
            intent: editing ? { kind: 'edit', source, topicId: '123' } : { kind: 'create', initialSource: source },
            active,
            onPosted,
            closeEditor,
            subscribeRouteLeave: routeLeave.subscribe,
            isRouteFocused: () => active
          }),
        { initialProps: { value: initialRuntime } }
      )
    );
  const initial = await reopen();
  const identity = accountSessionIdentityKey(runtime.sessions[source]);
  const defaultTarget: Parameters<typeof loadTopicDraft>[2] = editing ? 'edit:123' : 'create';
  return Object.assign(initial, {
    routeLeave,
    identity,
    reopen,
    reopenEdit: async (options?: { runtime?: TopicComposerRouteRuntimeValue }) => {
      const next = await reopen(options);
      await waitFor(() => expect(next.current.editContext).not.toBeNull());
      return next;
    },
    editTransport,
    runtime,
    source,
    fetcher,
    onPosted,
    closeEditor,
    loadDraft: (target = defaultTarget) => loadTopicDraft(source, identity, target),
    readAttempt: (target = defaultTarget) => readTopicSubmissionAttempt(source, identity, target),
    setActive: (active: boolean) => initial.rerender({ value: runtime, active }),
    switchAccount: (nextId: string, overrides: Partial<TopicComposerRouteRuntimeValue> = {}) => {
      const prior = runtime.sessions[source];
      return initial.rerender({
        value: {
          ...runtime,
          sessions: {
            ...runtime.sessions,
            [source]: { ...prior, currentUser: { ...testAccountUser(source), ...prior.currentUser, id: nextId } }
          },
          ...overrides
        }
      });
    },
    posts: () => fetcher.mock.calls.filter(([url, init]) => init?.method === 'POST' && !url.endsWith('/session/csrf')),
    response: (fn: () => Promise<Response>) => {
      postedResponse = fn;
    },
    requireGroup: () => {
      requiredGroup = true;
    },
    tagResults: (fn: typeof tagResult) => {
      tagResult = fn;
    },
    expireAtDispatch: () => {
      beforeDispatch = () => {
        ticketCurrent = false;
        beforeDispatch = undefined;
      };
      return () => {
        ticketCurrent = true;
      };
    }
  });
}

type SubmitTest = Awaited<ReturnType<typeof setup>>;

function retainTopic(test: SubmitTest) {
  const {
    source,
    runtime,
    editTransport: { state }
  } = test;
  const plan = runtime.getReadPlan(source, 'topic');
  const key = forumQueryKeys.topic(plan, '123');
  const topic = createTestTopic(source, '123', {});
  const opening = () => prepareTopicContent({ ...topic, title: state.title, contentHtml: state.body, replies: [] });
  const previous = {
    ...opening(),
    replies: [createTestReply(10, '读者', '原回复')],
    replyHasMore: true,
    replyNextOffset: 60
  };
  appQueryClient.setQueryData(key, previous);
  const getTopic = jest.spyOn(runtime, 'getTopic').mockImplementation(async () => opening());
  return { key, plan, previous, opening, getTopic, cached: () => appQueryClient.getQueryData(key) };
}

async function setupEdit(
  source: TopicCreationSource = 'nodeseek',
  beforeRead?: (transport: ReturnType<typeof createTopicEditTransport>) => Response | undefined
) {
  const test = await setup(source, true, beforeRead);
  await waitFor(() => expect(test.current.editContext?.source).toBe(source));
  return test;
}

const readyBody = '这是长度足够的正文，用来验证发布之前的保存、检查和结果处理。';
async function setupReady(source: TopicCreationSource = 'nodeseek', editing = false) {
  const test = await setup(source, editing);
  await waitFor(() => expect(test.current.context?.source).toBe(source));
  await test.patch({
    title: '这是一个完整主题标题',
    body: readyBody,
    categoryId: source === 'linuxdo' ? '4' : source === 'yaohuo' ? '213' : 'tech'
  });
  return test;
}

function writeGate() {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  return {
    started: started.promise,
    release,
    block: () => {
      started.resolve();
      return release.promise;
    }
  };
}

async function unknownYaohuoPost() {
  const test = await setupReady('yaohuo');
  test.response(async () => new Response('<title>未识别的发布结果</title>'));
  await test.submit();
  expect(test.current.attempt?.status).toBe('unknown');
  return test;
}

it.each(['create', 'edit'])('tracks a lost poll receipt independently of the unsent %s (WRITE-07)', async (mode) => {
  const editing = mode === 'edit';
  const test = editing ? await setupEdit() : await setupReady();
  const poll = normalizePendingNodeSeekPoll({
    localId: editing ? 'edit-child-poll-proof' : 'child-poll-dispatch',
    title: editing ? '未确认编辑投票' : '未确认投票',
    multiple: false,
    isPublic: true,
    options: ['A', 'B']
  });
  await test.patch({ body: nodeSeekPendingPollToken(poll.localId), pendingNodeSeekPolls: [poll] });
  if (editing) {
    test.editTransport.respond((path) => {
      if (path === '/api/vote/info') throw new Error('connection lost after edit child poll dispatch');
      return undefined;
    });
  } else {
    test.response(async () => {
      throw new Error('connection lost after poll dispatch');
    });
  }
  await test.submit();
  expect(test.posts()).toHaveLength(1);
  expect(test.posts()[0]?.[0]).toBe('https://www.nodeseek.com/api/vote/info');
  expect(test.current.attempt?.status).toBe('rejected');
  const readPoll = () => readNodeSeekPollJournalEntry(test.identity, poll.localId, poll.fingerprint);
  const unconfirmed = { localId: poll.localId, remoteId: null };
  expect(await readPoll()).toMatchObject(unconfirmed);
  await test.unmount();
  const reopened = await test.reopen();
  await waitFor(() => expect(reopened.current.context?.source).toBe('nodeseek'));
  await reopened.submit();
  expect(reopened.current.error).toContain('上次创建结果未知');
  expect(test.posts()).toHaveLength(1);
  expect(await readPoll()).toMatchObject(unconfirmed);
});

const linuxDoPublication = {
  posted: { post: { id: 101, topic_id: 123, post_number: 1 } },
  enqueued: { success: true, action: 'enqueued' },
  rejected: { errors: ['Mock rejected'] },
  unknown: {}
};

function snapshot(markdown: string, validationIssues: ComposerSnapshot['validationIssues'] = []): ComposerSnapshot {
  return composerSnapshot(markdown, { validationIssues, mode: 'source', revision: 3, isEmpty: false });
}

function createOfflineRuntime(test: SubmitTest, isOffline = () => true): TopicComposerRouteRuntimeValue {
  const offlineFetcher: Fetcher = async (url, init) => {
    if (isOffline()) throw new Error('网络连接失败');
    return test.runtime.fetcher(url, init);
  };
  return {
    ...test.runtime,
    fetcher: offlineFetcher,
    getTopicEditContext: (options) => loadTopicEditContextForSource({ ...options, fetcher: offlineFetcher })
  };
}

function expectSavedLocally(reopened: ReturnType<typeof wrapControllerHook>, body: string) {
  expect(reopened.current.draft?.body).toBe(body);
  expect(reopened.current.saveStatus).toBe('已保存到本机');
}

function expectBodyRetry(test: SubmitTest) {
  expect(test.editTransport.writes().map((row) => row.path)).toEqual([
    '/t/-/123.json',
    '/posts/789.json',
    '/posts/789.json'
  ]);
  expect(test.closeEditor).toHaveBeenCalledTimes(1);
}
async function seedCurrentDraftReceiptAndReopen(status: 'unknown' | 'conflict', message: string) {
  const test = await setupEdit();
  const savedDraft = test.current.draft!;
  const localBody = savedDraft.body;
  await topicDraftStore.saveTopicDraft(savedDraft);
  await seedSettledSubmissionAttempt(
    {
      id: `attempt-${status}-current`,
      source: 'nodeseek',
      identityKey: test.identity,
      target: 'edit:123',
      draftId: savedDraft.id,
      revision: savedDraft.revision
    },
    { status, message }
  );
  await test.unmount();

  test.editTransport.state.body = '原站更新后的正文';
  const reopened = await test.reopen();
  await waitFor(() => expect(reopened.current.editContext?.original.body).toBe('原站更新后的正文'));
  await waitFor(() => expect(reopened.current.loading).toBe(false));
  expect(reopened.current.draft?.id).toBe(savedDraft.id);
  expect(reopened.current.draft?.body).toBe(localBody);
  expect(reopened.current.attempt).toMatchObject({ draftId: savedDraft.id, status });
  expect(reopened.current.saveStatus).toBe('已恢复本机草稿');
  return { test, reopened, localBody };
}

function createDeferredAlertTrigger(dialog: jest.SpiedFunction<typeof AppDialog.show>, buttonText: string) {
  return async (invoke: () => Promise<void>) => {
    const expectedCalls = dialog.mock.calls.length + 1;
    const { pending } = await act(() => ({ pending: invoke() }));
    await waitFor(() => expect(dialog).toHaveBeenCalledTimes(expectedCalls));
    const press = dialog.mock.calls.at(-1)?.[2]?.find((button) => button.text === buttonText)?.onPress;
    if (!press) throw new Error(`Missing alert button: ${buttonText}`);
    return () =>
      act(async () => {
        press();
        await pending;
      });
  };
}

beforeEach(async () => {
  await AsyncStorage.clear();
  mockFailNextWrite = false;
  appQueryClient.clear();
});
afterEach(() => {
  appQueryClient.clear();
  jest.restoreAllMocks();
});

it.each(['stardust-ref-invalid', 'stardust-receiver-mismatch'] as const)(
  'checks a restored NodeSeek editor at revision zero for %s',
  async (code) => {
    const test = await setupEdit();
    await act(() => {
      test.current.change((value) => ({ ...value, title: '本机修改的标题' }));
      const draft = test.current.draft;
      if (!draft) throw new Error('Edit not initialized');
      test.current.acceptSnapshot({ ...snapshot(draft.body, [{ code, message: '星辰卡片无效' }]), revision: 0 });
    });
    await test.submit();
    expect(test.editTransport.writes()).toHaveLength(0);
    expect(test.current.errors.body).toContain('星辰卡片无效');
  }
);

it('allows documented Stardust examples in NodeSeek code without paying the example recipient', async () => {
  const test = await setupEdit();
  const marker = 'nsapp://stardust-receive?member_id=999&diff=1&ref_id=5&onetime=false&description=example';
  const body = ['收款标记语法示例', '`' + marker + '`', '~~~text\n' + marker + '\n~~~', '    ' + marker].join('\n\n');
  await test.patch({ body });
  await test.submit();
  expect(test.current.error).toBe('');
  expect(test.editTransport.writes()).toHaveLength(1);
  expect(test.editTransport.state.body).toBe(body);
});

it.each(['create', 'edit'] as const)('keeps a NodeSeek %s draft with a fenced poll', async (mode) => {
  const test = mode === 'edit' ? await setupEdit() : await setupReady();
  const poll = normalizePendingNodeSeekPoll({
    localId: 'poll_fenced_topic',
    title: '代码中的投票',
    multiple: false,
    isPublic: true,
    options: ['A', 'B']
  });
  const body = `${readyBody}\n\n~~~text\n${nodeSeekPendingPollToken(poll.localId)}\n~~~`;
  await test.patch({ body, mode: 'source', pendingNodeSeekPolls: [poll] });
  await test.submit();
  expect(test.posts()).toHaveLength(0);
  expect(test.editTransport.writes()).toHaveLength(0);
  expect(test.current.error).toContain('本地投票');
  expect(await test.loadDraft()).toMatchObject({ body, pendingNodeSeekPolls: [poll] });
});

it.each(['legacy Ref', 'foreign receiver'] as const)(
  'blocks an active NodeSeek Stardust marker with a %s even when the same marker appears in code',
  async (invalid) => {
    const test = await setupEdit();
    const memberId = invalid === 'foreign receiver' ? '999' : test.runtime.sessions.nodeseek.currentUser!.id;
    const refId = invalid === 'legacy Ref' ? 5 : 100;
    const marker = `nsapp://stardust-receive?member_id=${memberId}&diff=1&ref_id=${refId}&onetime=false&description=example`;
    await test.patch({ body: `\`${marker}\`\n\n${marker}` });
    await test.submit();
    expect(test.current.errors.body).toMatch(invalid === 'legacy Ref' ? /Ref ID/ : /其他账号/);
    expect(test.editTransport.writes()).toHaveLength(0);
  }
);

it.each(['title', 'body'] as const)(
  'validates legacy LinuxDo Markdown only when sending the body while editing %s',
  async (field) => {
    const originalBody = '<table><tr><td colspan="2">原帖中的旧合并单元格</td></tr></table>';
    const test = await setupEdit('linuxdo', (transport) => {
      transport.state.body = originalBody;
      transport.state.canEditBody = field === 'body';
      return undefined;
    });
    await act(() => {
      test.current.change((draft) =>
        field === 'title' ? { ...draft, title: '只改标题' } : { ...draft, body: `${draft.body}\n补充正文` }
      );
      const draft = test.current.draft;
      if (!draft) throw new Error('Edit not initialized');
      test.current.acceptSnapshot({
        ...snapshot(draft.body, [{ code: 'merged-table', message: '合并单元格无法无损发布为 GFM' }]),
        revision: 0
      });
    });
    await test.submit();
    if (field === 'title') {
      expect(test.editTransport.writes().map(({ path }) => path)).toEqual(['/t/-/123.json']);
      expect(test.editTransport.state.title).toBe('只改标题');
      expect(test.editTransport.state.body).toBe(originalBody);
    } else {
      expect(test.editTransport.writes()).toHaveLength(0);
      expect(test.current.errors.body).toContain('合并单元格');
    }
  }
);

it.each(['queued', 'failed', 'unknown'] as const)(
  'saves a title-only edit and keeps the %s attachment in the stored draft',
  async (status) => {
    const test = await setupEdit('linuxdo');
    const file = {
      id: 'photo',
      uri: 'file:///private/draft/photo.png',
      name: 'photo.png',
      mimeType: 'image/png',
      size: 128,
      kind: 'image',
      status,
      description: ''
    } as const;
    await test.patch({ title: '仅修改原帖标题', attachments: [file] });
    await test.submit();
    expect(test.editTransport.state.title).toBe('仅修改原帖标题');
    expect((await test.loadDraft())?.attachments).toEqual([file]);
  }
);

it('shares the initial linux.do poll rules but rechecks edit permissions on save (WRITE-07)', async () => {
  const test = await setupEdit('linuxdo');
  const rules = test.current.editContext?.rules;
  if (rules?.source !== 'linuxdo') throw new Error('Expected linux.do edit rules');
  const key = forumQueryKeys.linuxDoPollCapabilities(test.identity, test.runtime.sessionEpochs.linuxdo);
  expect(appQueryClient.getQueryData(key)).toEqual(rules.pollCapabilities);
  const reads = () => test.fetcher.mock.calls.filter(([url]) => url.endsWith('/t/123.json'));
  expect(reads()).toHaveLength(1);
  test.editTransport.state.canEditBody = false;
  await test.patch({ body: readyBody });
  await test.submit();
  expect(reads()).toHaveLength(2);
  expect(test.current.attempt?.status).toBe('rejected');
  expect(test.editTransport.writes()).toHaveLength(0);
  expect((await test.loadDraft())?.body).toBe(readyBody);
});

it('resumes the initial linux.do edit read after verification without dispatching an edit', async () => {
  let challenged = true;
  const test = await setup('linuxdo', true, () => (challenged ? challengeResponse() : undefined));
  await waitFor(() => expect(test.current.loading).toBe(false));
  expect(test.current.draft).toBeNull();
  await actAndWait(() => test.current.recoverInitialEditRead?.());
  expect(test.runtime.openAccount).toHaveBeenCalledWith('linuxdo', expect.any(String), expect.any(Object));
  const recovery = expectReadRecovery(test.runtime.openAccount);
  challenged = false;
  await act(async () => expect(await recovery.resume()).toBe('completed'));
  await waitFor(() => expect(test.current.editContext?.source).toBe('linuxdo'));
  expect(test.fetcher.mock.calls.filter(([url]) => url.endsWith('/t/123.json'))).toHaveLength(2);
  expect(test.editTransport.writes()).toHaveLength(0);
});

it('uses the new account for the edit read after an earlier account verified the same route', async () => {
  let challenged = true;
  const test = await setup('linuxdo', true, () => (challenged ? challengeResponse() : undefined));
  await waitFor(() => expect(test.current.loading).toBe(false));
  await act(async () => test.current.recoverInitialEditRead?.());
  const recovery = expectReadRecovery(test.runtime.openAccount);
  challenged = false;
  await act(async () => expect(await recovery.resume()).toBe('completed'));
  await waitFor(() => expect(test.current.editContext?.source).toBe('linuxdo'));
  await test.patch({ title: '保留原账号的本机草稿' });
  const getTopicEditContext = jest.fn(test.runtime.getTopicEditContext);
  await test.switchAccount('second-edit-account', {
    sessionEpochs: { ...test.runtime.sessionEpochs, linuxdo: test.runtime.sessionEpochs.linuxdo + 1 },
    getTopicEditContext
  });
  await waitFor(() => expect(test.current.loading).toBe(false));
  expect(getTopicEditContext).toHaveBeenCalledTimes(1);
  expect(getTopicEditContext).toHaveBeenCalledWith(
    expect.objectContaining({ identityKey: 'linuxdo:second-edit-account' })
  );
  expect(test.current.editContext).toBeNull();
  expect(test.current.error).toContain('原站未确认本人主帖或原始正文');
  expect(await test.loadDraft()).toMatchObject({ title: '保留原账号的本机草稿' });
  expect(test.editTransport.writes()).toHaveLength(0);
});

async function mountAccountComposer(source: TopicCreationSource, id: string, fetcher: Fetcher) {
  await saveAccountSessionSnapshot(checkedAccountSnapshot(source, { ...testAccountUser(source), id }));
  await savePendingAccountMigrations([]);
  jest
    .spyOn(SecureStore, 'getItemAsync')
    .mockImplementation(async (key) => (key.endsWith('-user-agent') ? 'Saved fixture browser UA' : null));
  let chain!: {
    account: ReturnType<typeof useAccountRuntime>;
    controller: Controller;
    runtime: TopicComposerRouteRuntimeValue;
  };
  const loginNavigation = { linuxdo: () => true, nodeseek: () => true, yaohuo: () => true, nodeimage: () => true };
  function ComposerHarness({
    runtime,
    account
  }: {
    runtime: TopicComposerRouteRuntimeValue;
    account: ReturnType<typeof useAccountRuntime>;
  }) {
    const controller = useTopicComposerController({
      runtime,
      intent: { kind: 'create', initialSource: source },
      active: true,
      onPosted: () => {},
      isRouteFocused: () => true,
      closeEditor: jest.fn()
    });
    chain = { account, controller, runtime };
    return null;
  }
  function Harness() {
    const account = useAccountRuntime({
      ...systemProxy,
      ...testAccountNavigation,
      initialAuthDeepLinkSettled: true,
      appActive: true,
      visibleContentSources: [source],
      fetcher,
      loginNavigation,
      notify: () => {},
      nodeSeekRecoveryThreshold: 1,
      openUser: async () => {},
      readerDataLoaded: true,
      hasCommittedSourceSettings: true,
      isMoreSectionActive: () => false,
      webViewBlockMessage: ''
    });
    const runtime: TopicComposerRouteRuntimeValue = {
      enabledSources: [source],
      sessions: account.read.accountSessionViewModels,
      sessionEpochs: account.read.forumSessionEpochs,
      appActive: true,
      fetcher,
      ensureNetworkProxyReady: async () => {},
      ...account.write,
      getUserAgent: () => 'synthetic',
      getEmojiUrls: account.read.readGateway.getEmojiUrls,
      getReadPlan: account.read.readGateway.getReadPlan,
      getLinuxDoTopicCreationContext: account.read.readGateway.getLinuxDoTopicCreationContext,
      getTopicEditContext: account.read.readGateway.getTopicEditContext,
      getTopic: account.read.readGateway.getTopic,
      checkAccount: (site) => void account.center.handleAccountCenterCommand({ type: 'check-site', site }),
      openAccount: createAccountSurfaceOpener(account),
      notify: () => {}
    };
    return (
      <>
        {account.read.sessionsReady ? <ComposerHarness runtime={runtime} account={account} /> : null}
        {account.hosts.element}
      </>
    );
  }
  const view = await render(<Harness />, { wrapper: QueryTestWrapper });
  await waitFor(() => expect(chain?.account.read.sessionsReady).toBe(true));
  await act(async () => {
    await chain.account.read.checkRestoredAccount(source);
  });
  await waitFor(() => expect(chain.account.read.accountSessionViewModels[source].identityTrust).toBe('confirmed'));
  await waitFor(() => expect(chain.controller.context?.source).toBe(source));
  return { view, chain: () => chain, id };
}

async function setupAccountChain(
  source: TopicCreationSource,
  failureStatus: number | 'challenge' | 'tag-challenge',
  probeOutcome = 'same'
) {
  const id = String(50000 + ++sequence);
  const transport = createTopicProofTransport('success', false, id);
  let writeStatus = failureStatus;
  let writes = 0;
  let probes = 0;
  const fetcher: Fetcher = async (input, init) => {
    if (input === 'https://linux.do/cdn-cgi/trace') return new Response('ip=192.0.2.17\nhttp=h2\n');
    if (
      browserFetchIntentFromInit(init)?.owner === 'account' ||
      (source === 'yaohuo' && input.endsWith('/wapindex.aspx?sid=-2'))
    ) {
      // Verify the restored account first. Only a post-dispatch check sees the simulated login failure.
      const outcome = writes ? probeOutcome : 'same';
      if (writes) probes++;
      if (outcome === 'unknown') return new Response('{"errors":["请先登录"]}', { status: 403 });
      if (source === 'linuxdo' && outcome === 'expired' && probes === 1) return new Response('', { status: 404 });
      if (source === 'linuxdo')
        return jsonTextResponse({ current_user: outcome === 'anonymous' ? null : { id, username: id } });
      if (source === 'nodeseek') return new Response(`<a class="Username" href="/space/${id}">proof</a>`);
      return new Response(
        `<div class="top2"><a href="/myfile.aspx">我的地盘</a><a href="/bbs/userinfo.aspx?touserid=${id}">proof</a><a href="/bbs/book_list_search.aspx">帖子</a><a href="/bbs/messagelist.aspx">信箱</a></div>`
      );
    }
    if (writeStatus === 'tag-challenge' && input.includes('/tags/filter/search')) return challengeResponse();
    if (init?.method === 'POST' && !input.endsWith('/session/csrf')) {
      prepareRequestToSend(init);
      writes++;
      if (writeStatus === 'challenge') return challengeResponse('<html>验证</html>');
      if (typeof writeStatus === 'number' && writeStatus)
        return new Response(source === 'yaohuo' ? '<div class="tip">请先登录网站</div>' : '{"errors":["请先登录"]}', {
          status: writeStatus
        });
    }
    return transport.fetcher(input, init);
  };
  const mounted = await mountAccountComposer(source, id, fetcher);
  await act(() =>
    mounted.chain().controller.change((draft) => ({
      ...draft,
      title: '写入恢复完整标题',
      body: '需要完整保留的草稿正文，这条synthetic请求绝不会到达真实原站。',
      categoryId: source === 'linuxdo' ? '4' : source === 'yaohuo' ? '213' : 'tech'
    }))
  );
  return {
    ...mounted,
    writes: () => writes,
    probes: () => probes,
    succeed: () => {
      writeStatus = 0;
    }
  };
}

describe('写入账号恢复接线', () => {
  it.each(['nodeseek', 'linuxdo', 'yaohuo'] as const)(
    'preserves a %s draft through login expiry and respects the original submission receipt',
    async (source) => {
      const test = await setupAccountChain(source, 401, 'expired');
      const originalEpoch = test.chain().runtime.sessionEpochs[source];
      await actAndWait(() => test.chain().controller.submit());
      await waitFor(() => expect(test.chain().account.read.accountSessionViewModels[source].isLoggedIn).toBe(false));
      expect(test.chain().runtime.sessionEpochs[source]).toBe(originalEpoch + 1);
      expect((await loadTopicDraft(source, `${source}:${test.id}`))?.body).toContain('需要完整保留');
      const status = source === 'yaohuo' ? 'unknown' : 'rejected';
      expect(await readTopicSubmissionAttempt(source, `${source}:${test.id}`)).toMatchObject({
        status,
        result: { status, message: expect.stringContaining('登录') }
      });
      expect(test.writes()).toBe(1);
      await actAndWait(() => test.chain().runtime.openAccount(source));
      expect(await test.view.findByTestId('custom-login-account-input')).toBeTruthy();
      expect(test.view.queryByText('检测登录')).toBeNull();
      await fireEvent.press(await test.view.findByTestId('login-method-site-webview'));
      await test.view.findByTestId('unified-login-site-webview');
      expect(test.chain().account.hosts.surfaces[source]).toBe(true);
      if (source === 'linuxdo')
        await reportLinuxDoWebLogin(test.view.getByTestId('login-webview'), mockWebViewInjectJavaScript.mock.calls);
      await fireEvent.press(test.view.getByText('检测登录'));
      await waitFor(() => expect(test.chain().account.read.accountSessionViewModels[source].isLoggedIn).toBe(true));
      await waitFor(() => expect(test.chain().account.hosts.surfaces[source]).toBe(false));
      await waitFor(() => expect(test.chain().controller.context?.source).toBe(source));
      expect(test.writes()).toBe(1);
      expect(test.chain().controller.draft?.body).toContain('需要完整保留');
      test.succeed();
      if (source === 'yaohuo') {
        await act(async () => test.chain().controller.submit());
        expect(test.writes()).toBe(1);
        expect(test.chain().controller.attempt?.status).toBe('unknown');
        const alert = mockAlertPress('已核对，未发布');
        try {
          await act(async () => test.chain().controller.acknowledgeUnknown());
          expect(test.chain().controller.attempt).toBeNull();
          expect(test.writes()).toBe(1);
        } finally {
          alert.mockRestore();
        }
      }
      await actAndWait(() => test.chain().controller.submit());
      expect(test.writes()).toBe(2);
      expect(test.chain().controller.attempt?.status).toBe('posted');
    }
  );

  it.each([
    ['anonymous', 403],
    ['same', 404],
    ['unknown', 404]
  ] satisfies [string, number][])(
    'settles publishing Account as %s after login HTTP %s without replaying the write',
    async (outcome, status) => {
      const test = await setupAccountChain('linuxdo', status, outcome);
      await actAndWait(() => test.chain().controller.submit());
      await waitFor(() => expect(test.probes()).toBe(1));
      await waitFor(() => expect(test.chain().account.read.accountSessionViewModels.linuxdo.isVerifying).toBe(false));
      expect(test.chain().account.read.accountSessionViewModels.linuxdo.isLoggedIn).toBe(outcome !== 'anonymous');
      expect(test.writes()).toBe(1);
      expect((await loadTopicDraft('linuxdo', `linuxdo:${test.id}`))?.body).toContain('需要完整保留');
      expect(await readTopicSubmissionAttempt('linuxdo', `linuxdo:${test.id}`)).toMatchObject({
        status: 'rejected',
        result: { status: 'rejected', message: expect.stringContaining('登录') }
      });
      await actAndWait(() => test.chain().runtime.openAccount('linuxdo'));
      expect(await test.view.findByTestId('custom-login-account-input')).toBeTruthy();
      expect(test.view.queryByText('检测登录')).toBeNull();
      await fireEvent.press(test.view.getByLabelText('关闭'));
      await waitFor(() => expect(test.chain().account.hosts.surfaces.linuxdo).toBe(false));
      expect(test.writes()).toBe(1);
    }
  );

  async function completeLinuxDoVerification({ view, chain }: Awaited<ReturnType<typeof mountAccountComposer>>) {
    const challenge = await view.findByTestId('login-webview');
    expect(challenge.props.source.uri).toBe('https://cdk.linux.do/');
    expect(chain().account.hosts.surfaces.linuxdo).toBe(true);

    await fireEvent(challenge, 'loadStart', { nativeEvent: { url: 'https://cdk.linux.do/login', loading: true } });
    for (const message of cdkReadyMessages('https://cdk.linux.do/login:9998'))
      await fireEvent(challenge, 'message', message);
    await waitFor(() => expect(view.getByTestId('login-webview').props.source.uri).toBe('https://linux.do/latest'));
    await fireEvent(view.getByTestId('login-webview'), 'loadStart', {
      nativeEvent: { url: 'https://linux.do/latest', loading: true }
    });
    await fireEvent.press(view.getByText('检测并继续'));
    await fireEvent(
      view.getByTestId('login-webview'),
      'message',
      linuxDoWebViewMessage('https://linux.do', {
        documentKey: 'https://linux.do/latest:9999',
        userAgent: 'Saved fixture browser UA',
        status: 'logged-in',
        hasChallengeMarker: false,
        hasSessionInitialization: true
      })
    );
    await waitFor(() => expect(chain().account.hosts.surfaces.linuxdo).toBe(false));
    await waitFor(() => expect(chain().account.read.accountSessionViewModels.linuxdo.isLoggedIn).toBe(true));
  }

  it.each(['tag-challenge', 'challenge'] as const)('requires a new submit after a linux.do %s', async (challenge) => {
    const test = await setupAccountChain('linuxdo', challenge);
    const writes = challenge === 'tag-challenge' ? 0 : 1;
    const submit = () => actAndWait(() => test.chain().controller.submit());
    await submit();
    expect(test.writes()).toBe(writes);
    expect(test.chain().controller.attempt?.status).toBe(writes ? 'rejected' : undefined);
    test.succeed();
    await completeLinuxDoVerification(test);
    await waitFor(() => expect(test.chain().controller.context?.source).toBe('linuxdo'));
    expect(test.writes()).toBe(writes);
    expect(test.chain().controller.draft?.title).toBe('写入恢复完整标题');
    await submit();
    expect(test.writes()).toBe(writes + 1);
    expect(test.chain().controller.attempt?.status).toBe('posted');
  });

  it('opens verification for a challenged linux.do attachment upload and waits for user decision after verification completes', async () => {
    const id = String(50000 + ++sequence);
    const transport = createTopicProofTransport('success', false, id);
    let challengeActive = true;
    let uploadPosts = 0;
    const fetcher: Fetcher = async (input, init) => {
      if (input === 'https://linux.do/cdn-cgi/trace') return new Response('ip=192.0.2.17\nhttp=h2\n');
      if (browserFetchIntentFromInit(init)?.owner === 'account') {
        return jsonTextResponse({ current_user: { id, username: id } });
      }
      if (input.endsWith('/uploads.json') && init?.method === 'POST') {
        prepareRequestToSend(init);
        uploadPosts += 1;
        return mockUploadReceipt(
          challengeActive
            ? challengeResponse('<html>验证</html>')
            : Response.json({ short_url: 'upload://verified.pdf' }),
          input
        );
      }
      return transport.fetcher(input, init);
    };
    const test = await mountAccountComposer('linuxdo', id, fetcher);
    const { chain } = test;
    const file = {
      id: 'doc-1',
      uri: 'file:///private/draft/doc-1.pdf',
      name: 'doc-1.pdf',
      mimeType: 'application/pdf',
      size: 128,
      kind: 'attachment' as const,
      status: 'queued' as const,
      description: ''
    };
    await act(() => {
      chain().controller.change((draft) => ({ ...draft, attachments: [file] }));
    });
    await actAndWait(() => chain().controller.uploadFiles([file], 'editor'));
    expect(uploadPosts).toBe(1);
    expect(chain().controller.draft?.attachments[0]?.status).toBe('unknown');
    challengeActive = false;
    await completeLinuxDoVerification(test);
    expect(uploadPosts).toBe(1);
    expect(chain().controller.draft?.attachments[0]?.status).toBe('unknown');

    // Only an explicit user retry sends the second upload POST.
    mockAlertPress('已核对，重新上传');
    await actAndWait(() => chain().controller.uploadFiles(chain().controller.draft!.attachments, 'editor'));
    expect(uploadPosts).toBe(2);
    expect(chain().controller.draft?.attachments[0]).toMatchObject({
      id: 'doc-1',
      status: 'uploaded',
      markup: '[doc-1.pdf|attachment](upload://verified.pdf)'
    });
  });
});

describe('创建主题发布控制器', () => {
  it('[WRITE-07] discards late input with its original draft and saves the next draft', async () => {
    const test = await setupReady();
    await test.flush();
    const draft = test.current.draft!;
    const gate = writeGate();
    const discard = topicDraftStore.discardTopicDraft;
    jest.spyOn(topicDraftStore, 'discardTopicDraft').mockImplementationOnce(async (...args) => {
      await gate.block();
      return discard(...args);
    });
    mockAlertPress('丢弃');
    const { pending } = await act(() => ({ pending: test.current.discard() }));
    await gate.started;
    try {
      expect(test.current.traveling).toBe(true);
      await test.patch({ title: '锁定期间的输入' });
      expect(test.current.draft?.title).toBe(draft.title);
      await act(() => test.current.acceptSnapshot(snapshot('丢弃前的最后输入'), draft.id));
    } finally {
      await actResolveAndWait(gate.release, () => pending, undefined);
    }
    expect(await test.loadDraft()).toBeNull();
    await test.patch({ title: '全新标题' });
    await act(() => test.current.acceptSnapshot(snapshot('旧页面延迟回执'), draft.id));
    await test.flush();
    expect(await test.loadDraft()).toMatchObject({ title: '全新标题', body: '' });
  });

  it.each(['app', 'route'])(
    'requires a fresh publish after the %s leaves and returns during preflight in one render',
    async (owner) => {
      const test = await setupReady();
      const gate = writeGate();
      test.runtime.ensureNetworkProxyReady = gate.block;
      const { pending } = await act(() => ({ pending: test.current.submit() }));
      await gate.started;
      try {
        await act(() => {
          if (owner === 'route') test.routeLeave.notify();
          else {
            focusManager.setFocused(false);
            focusManager.setFocused(true);
          }
        });
        await actResolveAndWait(gate.release, () => pending, undefined);
        expect(test.posts().length).toBe(0);
        expect(await test.loadDraft()).toMatchObject({ body: readyBody });
        await test.submit();
        expect(test.posts()).toHaveLength(1);
      } finally {
        focusManager.setFocused(undefined);
      }
    }
  );

  const loginFailures: [TopicCreationSource, number][] = [
    ['linuxdo', 401],
    ['linuxdo', 404],
    ['nodeseek', 401],
    ['yaohuo', 401]
  ];
  function loginResponse(source: TopicCreationSource, status: number) {
    return new Response(
      source === 'yaohuo' ? '<div class="tip">请先登录网站</div>' : '{"errors":["您需要登录才能执行此操作。"]}',
      { status }
    );
  }

  function expectLoginFailure({ source, runtime, current }: SubmitTest, status: number) {
    expect(current.attempt?.status).toBe(source === 'yaohuo' ? 'unknown' : 'rejected');
    const { onSessionExpired, requestAccountRecheck } = runtime;
    if (status === 401) {
      expect(onSessionExpired).toHaveBeenCalledWith(source, 0);
      expect(requestAccountRecheck).not.toHaveBeenCalled();
    } else {
      expect(requestAccountRecheck).toHaveBeenCalledWith(source, 0);
      expect(onSessionExpired).not.toHaveBeenCalled();
    }
  }

  it.each(loginFailures)(
    'reports a %s main-post edit HTTP %s failure and retains the edit without replaying',
    async (source, status) => {
      const test = await setupEdit(source);
      await test.patch({ title: '需要保留的编辑标题' });
      test.editTransport.respond(() => loginResponse(source, status));
      await test.submit();
      expect(test.editTransport.writes()).toHaveLength(1);
      expectLoginFailure(test, status);
      expect(await test.loadDraft()).toMatchObject({ title: '需要保留的编辑标题' });
    }
  );

  it('keeps a LINUX DO post draft when the server returns a verification page with HTTP 401', async () => {
    const test = await setupReady('linuxdo');
    test.response(
      async () =>
        new Response('<title>Just a moment...</title>', { status: 401, headers: { 'content-type': 'text/html' } })
    );
    await test.submit();
    expect(test.posts()).toHaveLength(1);
    expect(await test.loadDraft()).toMatchObject({ body: readyBody });
    expect(test.runtime.onSessionExpired).not.toHaveBeenCalled();
    expect(test.runtime.requestAccountRecheck).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'reports a late publishing 401 to the original session after blur (returned: %s)',
    async (returned) => {
      const test = await setupReady('linuxdo');
      const response = Promise.withResolvers<Response>();
      test.response(() => response.promise);
      const { pending } = await act(() => ({ pending: test.current.submit() }));
      await waitFor(() => expect(test.posts()).toHaveLength(1));
      await test.setActive(false);
      if (returned) await test.setActive(true);
      await actResolveAndWait(response, () => pending, loginResponse('linuxdo', 401));
      expect(test.runtime.onSessionExpired).toHaveBeenCalledWith('linuxdo', 0);
      expect(test.runtime.onSessionExpired).toHaveBeenCalledTimes(1);
      expect(test.posts()).toHaveLength(1);
      expect((await test.readAttempt())?.status).toBe('rejected');
      expect((await test.loadDraft())?.body).toBe(readyBody);
      expect(test.closeEditor).not.toHaveBeenCalled();
    }
  );

  it.each([401, 404])(
    'ignores a stale linux.do publishing HTTP %s response while retaining its rejected receipt',
    async (status) => {
      const test = await setupReady('linuxdo');
      test.response(async () => {
        test.runtime.isWritableSessionTicketCurrent = () => false;
        return loginResponse('linuxdo', status);
      });
      await test.submit();
      expect(test.posts()).toHaveLength(1);
      expect(test.current.attempt?.status).toBe('rejected');
      expect(test.runtime.onSessionExpired).not.toHaveBeenCalled();
      expect(test.runtime.requestAccountRecheck).not.toHaveBeenCalled();
    }
  );

  it('sends the selected tea house normal form once and keeps the original draft for an unclear site notice', async () => {
    const test = await setupReady('yaohuo');
    const title = '茶馆的普通主题';
    const body = '第一段有特殊符号 & +\n[b]这行需要加粗[/b]';
    await test.patch({ categoryId: '177', title, body });
    const notice = '请核实内容后再操作';
    test.response(
      async () =>
        new Response(`<div class="upload-container"><div class="tip"><b>${notice}</b></div>
      <div class="content"><form method="post" action="/bbs/book_view_add.aspx"><input type="hidden" name="classid" value="177">
      <input name="book_title"><textarea name="book_content"></textarea></form></div></div>`)
    );
    await test.submit();
    expect(test.posts()).toHaveLength(1);
    const [url, init] = test.posts()[0]!;
    expect(url).toBe('https://www.yaohuo.me/bbs/book_view_add.aspx');
    expect(Object.fromEntries(new URLSearchParams(String(init?.body)))).toEqual({
      __CSRFToken: 'synthetic-only',
      siteid: '1000',
      action: 'gomod',
      classid: '177',
      book_title: title,
      book_content: body.replace('\n', '\r\n'),
      sendmoney: ''
    });
    expect(test.current.error).toContain(notice);
    expect(test.current.attempt?.status).toBe('unknown');
    expect(test.current.draft).toMatchObject({ title, body, categoryId: '177' });
    await test.submit();
    expect(test.posts()).toHaveLength(1);
  });

  it.each([false, true])('reconciles a manually verified post and keeps later edits (changed=%s)', async (changed) => {
    const test = await setupReady('yaohuo');
    test.response(async () => {
      throw new Error('connection lost');
    });
    await test.submit();
    expect(test.current.attempt?.status).toBe('unknown');
    if (changed) await test.patch({ body: '这是发布之后新写的正文，不能清除' });
    mockAlertPress('确认已发布');
    await actAndWait(() => test.current.acknowledgeUnknown('posted'));
    expect(test.posts()).toHaveLength(1);
    expect((await test.readAttempt())?.status).toBe('posted');
    if (changed) {
      expect((await test.loadDraft())?.body).toBe('这是发布之后新写的正文，不能清除');
      expect(test.current.draft?.body).toBe('这是发布之后新写的正文，不能清除');
    } else {
      expect(await test.loadDraft()).toBeNull();
      expect(test.current.draft?.body).toBe('');
    }
  });

  it('retains input arriving while confirming a published Yaohuo draft (WRITE-07)', async () => {
    const test = await unknownYaohuoPost();
    const submitted = test.current.draft!;
    const recording = writeGate();
    pauseReceipt(recording.block);
    mockAlertPress('确认已发布');
    const latest = '手动确认旧帖发布时，编辑器送达的最后一次修改';
    const { pending } = await act(() => ({ pending: test.current.acknowledgeUnknown('posted') }));
    try {
      await recording.started;
      await act(() => test.current.acceptSnapshot(snapshot(latest), submitted.id));
    } finally {
      await actResolveAndWait(recording.release, () => pending);
    }
    expect(await test.readAttempt()).toMatchObject({
      status: 'posted',
      draftId: submitted.id,
      revision: submitted.revision
    });
    expect(test.current.draft?.body).toBe(latest);
    expect(test.posts()).toHaveLength(1);
    expectNoCalls({ onPosted: test.onPosted, closeEditor: test.closeEditor });
    await test.unmount();
    expect(await test.loadDraft()).toMatchObject({ id: submitted.id, body: latest });
  });

  it('does not restore an unknown receipt read before manual review on refocus (WRITE-07)', async () => {
    const test = await unknownYaohuoPost();
    const checkpoint = await test.readAttempt();
    expect(checkpoint?.status).toBe('unknown');
    await test.setActive(false);
    const delayed = Promise.withResolvers<typeof checkpoint>();
    const read = jest.spyOn(topicDraftStore, 'readTopicSubmissionAttempt').mockReturnValueOnce(delayed.promise);
    await test.setActive(true);
    expect(read).toHaveBeenCalledTimes(1);
    mockAlertPress('已核对，未发布');
    await actAndWait(() => test.current.acknowledgeUnknown());
    expect(test.current.attempt).toBeNull();
    await actResolveAndWait(delayed, () => delayed.promise, checkpoint);
    expect(test.current.attempt).toBeNull();
    expect(await test.readAttempt()).toBeNull();
    expect((await test.loadDraft())?.id).toBe(checkpoint?.draftId);
    expect(test.posts()).toHaveLength(1);
  });

  it.each([
    {
      source: 'nodeseek',
      receipt: async () => {
        throw new Error('connection lost');
      }
    },
    {
      source: 'linuxdo',
      receipt: async () => Response.json({ success: true, errors: ['upstream timeout'] }, { status: 499 })
    },
    { source: 'yaohuo', receipt: async () => new Response('<div class="tip">发表成功，但发生错误，等待审核</div>') }
  ] as const)(
    'blocks duplicate $source posts until verified, including after reopening',
    async ({ source, receipt }) => {
      const test = await setupReady(source);
      test.response(receipt);
      await actAndWait(() => Promise.all([test.current.submit(), test.current.submit()]));
      const attempt = await test.readAttempt();
      expect(attempt?.status).toBe('unknown');
      expect((await test.loadDraft())?.body).toBe(readyBody);
      await test.submit();
      expect(test.posts()).toHaveLength(1);
      expect(test.onPosted).not.toHaveBeenCalled();
      await test.unmount();
      const reopened = await test.reopen();
      await waitFor(() => expect(reopened.current.context?.source).toBe(source));
      expect(reopened.current.draft).toMatchObject({ id: attempt?.draftId, body: readyBody });
      expect(reopened.current.attempt).toMatchObject({ id: attempt?.id, status: 'unknown' });
      await reopened.submit();
      expect(test.posts()).toHaveLength(1);
    }
  );

  it('allows a corrected Yaohuo post after a definite rejection', async () => {
    const test = await setupReady('yaohuo');
    test.response(async () => new Response('<div class="tip">妖晶不足</div>', { status: 422 }));
    await test.submit();
    expect(test.current.attempt?.status).toBe('rejected');
    expect((await test.loadDraft())?.body).toBe(readyBody);
    test.response(async () => new Response('<div class="tip">发表成功！<a href="/bbs-123.html">查看帖子</a></div>'));
    await test.patch({ title: '修改后重新发布' });
    await test.submit();
    expect(test.posts()).toHaveLength(2);
    expect(test.onPosted).toHaveBeenCalledTimes(1);
  });

  it.each(['nodeseek', 'yaohuo'] as const)(
    'allows a fresh %s save when the edit read failed after dispatch (WRITE-07)',
    async (source) => {
      const test = await setupEdit(source);
      if (source === 'yaohuo') mockAlertPress('确认保存');
      await test.patch(source === 'yaohuo' ? { additionalReward: '1000' } : { title: '第一次保存的标题' });
      test.fetcher.mockImplementationOnce(async (_url, init) => {
        prepareRequestToSend(init);
        throw new Error('预检断网');
      });
      await test.submit();
      expect(test.editTransport.writes()).toHaveLength(0);
      expect(await test.readAttempt()).toMatchObject({ status: 'rejected', result: { message: '预检断网' } });
      await test.unmount();
      const reopened = await test.reopenEdit();
      await reopened.patch({ title: '重新保存的标题', additionalReward: '' });
      await reopened.submit();
      expect(test.editTransport.writes()).toHaveLength(1);
      expect(test.editTransport.state.title).toBe('重新保存的标题');
    }
  );

  it('only offers website verification for the current linux.do edit preflight (WRITE-07)', async () => {
    const test = await setupEdit('linuxdo');
    await test.patch({ body: readyBody });
    test.fetcher.mockResolvedValueOnce(challengeResponse());
    await test.submit();
    const request = jest.mocked(test.runtime.openAccount).mock.calls[0]?.[2];
    expect(request).toMatchObject({ kind: 'website' });
    expect(request).not.toHaveProperty('resume');
    expect(request?.isCurrent()).toBe(true);
    expect(test.editTransport.writes()).toHaveLength(0);
    await test.setActive(false);
    await test.setActive(true);
    expect(request?.isCurrent()).toBe(false);
    expect(test.editTransport.writes()).toHaveLength(0);
    await test.submit();
    expect(test.editTransport.writes()).toHaveLength(1);
  });

  it('returns from Yaohuo password verification to the edited draft without replaying a save (WRITE-07)', async () => {
    const test = await setupEdit('yaohuo');
    await test.patch({ body: readyBody });
    test.fetcher
      .mockImplementationOnce(test.editTransport.fetcher)
      .mockImplementationOnce(
        async (url) =>
          new Response(
            '<title>请输入密码</title><form method="post" action="' +
              url +
              '"><input name="needpassword" type="password"><button type="submit">确认</button></form>'
          )
      );
    await test.submit();
    expect(test.current.editPasswordPage).toMatchObject({ mode: 'edit', topicId: '123', categoryId: '213' });
    expect(test.current.error).toContain('密码');
    expect(test.current.dismissEditPassword).toBeDefined();
    await act(() => test.current.resumeEditRead(test.current.editContext!));
    expect(test.current.editPasswordPage).toBeUndefined();
    expect(test.current.error).toBe('');
    expect(test.current.draft?.body).toBe(readyBody);
    expect(test.editTransport.writes()).toHaveLength(0);
    await test.submit();
    expect(test.editTransport.writes()).toHaveLength(1);
    expect(test.editTransport.state.body).toBe(readyBody);
  });

  it('ignores an edit preflight challenge that arrived after switching accounts (WRITE-07)', async () => {
    const test = await setupEdit('linuxdo');
    const read = writeGate();
    await test.patch({ body: readyBody });
    test.fetcher.mockImplementationOnce(async () => {
      await read.block();
      return challengeResponse();
    });
    const { pending } = await act(() => ({ pending: test.current.submit() }));
    await read.started;
    await test.switchAccount('next-account');
    await actResolveAndWait(read.release, () => pending);
    expect(test.runtime.openAccount).not.toHaveBeenCalled();
    expect(test.editTransport.writes()).toHaveLength(0);
    expect(await test.loadDraft()).toMatchObject({ body: readyBody });
  });

  it.each([
    { tag: { id: 12, name: 'Infra', disabled: true }, allowed: false },
    { tag: { id: 12, name: 'Infra' }, allowed: false },
    { tag: undefined, allowed: true }
  ])('rechecks a new tag saved in a draft against the current posting category ($tag)', async ({ tag, allowed }) => {
    const test = await setupReady('linuxdo');
    await test.change((draft) =>
      draft.source === 'linuxdo' ? { ...draft, categoryId: '5', tags: [{ name: 'infra' }] } : draft
    );
    test.tagResults((url) => ({
      results: tag && url.searchParams.get('categoryId') === '5' && url.searchParams.get('q') === 'infra' ? [tag] : []
    }));
    test.response(async () => Response.json(linuxDoPublication.posted));
    await test.submit();
    expect(test.posts()).toHaveLength(allowed ? 1 : 0);
    if (allowed) expect(test.onPosted).toHaveBeenCalledTimes(1);
    else expect(test.current.errors.tags).toBeTruthy();
  });

  it.each([false, true])(
    'clears corrected editor errors without dropping other field errors (edit=%s)',
    async (editing) => {
      const test = await setupReady('nodeseek', editing);
      const pendingNodeSeekPolls = [
        { localId: 'poll_local_1', fingerprint: '', title: '', options: [], multiple: false, isPublic: true }
      ];
      await test.patch({ title: '', body: '', pendingNodeSeekPolls });
      await test.submit();
      expect(test.current.errors).toMatchObject({
        title: '请输入标题',
        body: '请输入正文',
        poll: '请输入投票标题'
      });

      await act(() => test.current.acceptSnapshot({ ...snapshot(''), mode: 'rich', pendingNodeSeekPolls }));
      expect(test.current.errors.body).toBe('请输入正文');
      expect(test.current.errors.poll).toBe('请输入投票标题');
      await act(() => test.current.acceptSnapshot(snapshot('已经补充完整的正文内容。')));
      expect(test.current.errors).toEqual({ title: '请输入标题' });
      await test.submit();
      expect(test.current.errors).toEqual({ title: '请输入标题' });
      expect(test.posts()).toHaveLength(0);
      expect(test.editTransport.writes()).toHaveLength(0);
    }
  );

  it.each(['nodeseek', 'linuxdo', 'yaohuo'] as const)(
    'preserves untouched raw body across consecutive %s edits without publishing',
    async (source) => {
      const test = await setupEdit(source);
      const retained = retainTopic(test);
      const original = test.current.draft!.body;
      expect(original).toBe(test.editTransport.state.body);
      await test.submit();
      expect(test.editTransport.writes()).toHaveLength(0);
      await act(() => {
        test.current.change((value) => ({ ...value, title: '第一次编辑' }));
        if (source !== 'yaohuo')
          test.current.acceptSnapshot({ ...snapshot('编辑器初始化时的归一化文本'), revision: 0 });
      });
      await test.submit();
      expect(test.current.error).toBe('');
      expect(retained.getTopic).toHaveBeenCalledWith(
        expect.objectContaining({ source, id: '123', trackVisit: false }),
        { plan: retained.plan }
      );
      expect(retained.cached()).toMatchObject({
        title: '第一次编辑',
        contentHtml: original,
        replies: retained.previous.replies
      });
      expect(test.closeEditor).toHaveBeenCalledTimes(1);
      expect(test.onPosted).not.toHaveBeenCalled();
      expect(test.editTransport.state.body).toBe(original);
      expect(test.editTransport.writes()).toHaveLength(1);
      expect(await test.loadDraft()).toBeNull();
      await test.unmount();
      const returned = await test.reopenEdit();
      expect(test.closeEditor).toHaveBeenCalledTimes(1);
      expect(returned.current.draft?.title).toBe('第一次编辑');
      await returned.patch({ title: '第二次编辑' });
      await returned.submit();
      expect(test.editTransport.writes()).toHaveLength(2);
      expect(test.editTransport.state.title).toBe('第二次编辑');
      expect(test.editTransport.state.body).toBe(original);
    }
  );

  it.each(['current', 'account changed', 'reopened'] as const)(
    'applies a delayed saved opening only to its existing authenticated topic (%s, WRITE-02)',
    async (owner) => {
      const test = await setupEdit('linuxdo');
      const { plan, previous, key, getTopic, opening, cached } = retainTopic(test);
      const replyKey = forumQueryKeys.replies(key, 'oldest', plan.cacheScope, 'topic-route');
      const publicKey = forumQueryKeys.topic(queryPlan('linuxdo', 'topic', 'public:omit'), '123');
      const list = forumQueryKeys.feed(aggregateQueryPlan('feed', ['linuxdo', 'yaohuo']));
      const otherSession = forumQueryKeys.feed(queryPlan('linuxdo', 'feed', 'authenticated:1', 1));
      const unrelated = forumQueryKeys.feed(aggregateQueryPlan('feed', ['yaohuo']));
      for (const feed of [list, otherSession, unrelated])
        appQueryClient.setQueryData(feed, { pages: [], pageParams: [] });
      appQueryClient.setQueryData(publicKey, previous);
      const read = Promise.withResolvers<ReturnType<typeof opening>>();
      getTopic.mockReturnValueOnce(read.promise);
      await test.patch({ title: '改后的标题', body: '改后的正文' });
      await test.submit();
      expect(getTopic).toHaveBeenCalledTimes(1);
      expect(getTopic).toHaveBeenCalledWith(expect.objectContaining({ trackVisit: false, id: '123' }), { plan });
      expect(test.closeEditor).toHaveBeenCalledTimes(1);
      expect(appQueryClient.getQueryState(list)?.isInvalidated).toBe(true);
      for (const feed of [otherSession, unrelated])
        expect(appQueryClient.getQueryState(feed)?.isInvalidated).toBe(false);

      const next = {
        ...applyBookmarkToTopic(previous, { bookmarked: true, bookmarkId: 88 }),
        reading: { topicId: '123', lastReadPostNumber: 22 },
        replyWatermark: 31,
        replies: [createTestReply(31, '读者', '新加载的回复')],
        replyHasMore: false,
        replyNextPage: null,
        replyNextOffset: null,
        replyCompleteness: 'complete'
      };
      const window = {
        pages: [
          {
            items: next.replies,
            currentPage: 3,
            currentOffset: 60,
            hasMore: false,
            nextPage: null,
            position: { kind: 'cursor', page: 3, offset: 60 }
          }
        ]
      };
      if (owner === 'account changed') test.runtime.isWritableSessionTicketCurrent = () => false;
      if (owner === 'reopened') appQueryClient.removeQueries({ queryKey: key, exact: true });
      appQueryClient.setQueryData(key, next);
      appQueryClient.setQueryData(replyKey, window);
      const fresh = { ...opening(), categoryId: '25', category: '开发', tags: ['修复'] };
      await act(() => read.resolve(fresh));
      const { title, contentHtml, preparedContent, categoryId, category, tags } = fresh;
      expect(cached()).toEqual(
        owner === 'current' ? { ...next, title, contentHtml, preparedContent, categoryId, category, tags } : next
      );
      expect(appQueryClient.getQueryData(replyKey)).toBe(window);
      expect(appQueryClient.getQueryData(publicKey)).toBe(previous);
      expect(appQueryClient.getQueryState(publicKey)?.isInvalidated).toBe(false);
    }
  );

  it.each(['success', 'failure'])(
    'keeps a newer save when the superseded read ends in %s (WRITE-02)',
    async (outcome) => {
      const test = await setupEdit('linuxdo');
      const { getTopic, opening, cached } = retainTopic(test);
      const read = Promise.withResolvers<ReturnType<typeof opening>>();
      getTopic.mockReturnValueOnce(read.promise);
      await test.patch({ title: '第一次修改' });
      await test.submit();
      const first = opening();
      await test.unmount();
      const second = await test.reopenEdit();
      await second.patch({ title: '第二次修改' });
      await second.submit();
      expect(getTopic.mock.calls[0][0].signal?.aborted).toBe(true);
      expect(cached()).toMatchObject({ title: '第二次修改' });
      await act(() => (outcome === 'success' ? read.resolve(first) : read.reject(new Error('旧回读失败'))));
      expect(cached()).toMatchObject({ title: '第二次修改' });
      expect(test.runtime.notify).not.toHaveBeenCalledWith('正文刷新失败，可在主题菜单刷新全文');
    }
  );

  it('reports a failed opening without canceling another topic refresh (WRITE-02)', async () => {
    const test = await setupEdit('linuxdo');
    const { plan, getTopic, opening, cached } = retainTopic(test);
    const first = Promise.withResolvers<ReturnType<typeof opening>>();
    getTopic.mockReturnValueOnce(first.promise).mockRejectedValueOnce(new Error('阅读失败'));
    await test.patch({ title: '保存后的新标题' });
    await test.submit();
    const other = { ...opening(), id: '456', title: '另一主题' };
    const key = forumQueryKeys.topic(plan, other.id);
    appQueryClient.setQueryData(key, other);
    const ticket = await test.runtime.ensureWritableSession('linuxdo');
    refreshEditedTopic(appQueryClient, () => test.runtime, ticket, other.id, 'saved');
    await waitFor(() => expect(test.runtime.notify).toHaveBeenCalledWith('正文刷新失败，可在主题菜单刷新全文'));
    expect(getTopic.mock.calls[0][0].signal?.aborted).toBe(false);
    await act(() => first.resolve(opening()));
    expect(cached()).toMatchObject({ title: '保存后的新标题' });
    expect(appQueryClient.getQueryData(key)).toBe(other);
  });

  it.each(['reviewLatest', 'rebaseEdit'] as const)(
    'keeps the draft and reports a local save failure during %s',
    async (action) => {
      const test = await setupEdit();
      await test.patch({ title: '必须保留的本机标题' });
      jest.spyOn(topicDraftStore, 'saveTopicDraft').mockRejectedValueOnce(new Error('disk full'));
      await actAndWait(() => expect(test.current[action]()).resolves.toBe(action === 'rebaseEdit' ? false : undefined));
      expect(test.current.error).toContain('disk');
      expect(test.current.draft?.title).toBe('必须保留的本机标题');
      expect(test.editTransport.writes()).toHaveLength(0);
    }
  );

  it.each(['nodeseek', 'yaohuo'] as const)('confirms %s editing charges before any save request', async (source) => {
    const test = await setupEdit(source);
    await test.change((value) =>
      value.source === 'nodeseek' ? { ...value, rank: 255 } : { ...value, additionalReward: '1000' }
    );
    let accept = false;
    const dialog = mockAlertPress((buttons) =>
      buttons.find((button) => button.text === (accept ? '确认保存' : '取消'))
    );
    await test.submit();
    expect(dialog).toHaveBeenCalledWith(
      expect.any(String),
      expect.stringContaining(source === 'nodeseek' ? '10 鸡腿' : '1000 妖晶'),
      expect.any(Array),
      expect.any(Object)
    );
    expect(test.editTransport.writes()).toHaveLength(0);
    accept = true;
    await test.submit();
    expect(test.editTransport.writes()).toHaveLength(1);
    expect(test.closeEditor).toHaveBeenCalledTimes(1);
  });

  it.each(['nodeseek', 'yaohuo'] as const)(
    'ignores a stale %s charge confirmation after returning to the editor',
    async (source) => {
      const test = await setupEdit(source);
      await test.change((value) =>
        value.source === 'nodeseek' ? { ...value, rank: 255 } : { ...value, additionalReward: '1000' }
      );
      const dialog = jest.spyOn(AppDialog, 'show').mockImplementation(() => undefined);
      const askCharge = createDeferredAlertTrigger(dialog, '确认保存');
      const oldConfirmation = await askCharge(() => test.current.submit());
      await test.setActive(false);
      await test.setActive(true);
      await oldConfirmation();
      expect(test.editTransport.writes().length).toBe(0);
      expect(await test.readAttempt()).toBeNull();

      const currentConfirmation = await askCharge(() => test.current.submit());
      await currentConfirmation();
      expect(test.editTransport.writes().length).toBe(1);
      expect(test.closeEditor).toHaveBeenCalledTimes(1);
    }
  );

  it('keeps local conflicting edits until the user reviews and explicitly rebases them', async () => {
    const test = await setupEdit();
    await test.patch({ title: '本机标题' });
    test.editTransport.state.body = '其他客户端修改的正文';
    await test.submit();
    expect(test.current.attempt?.status).toBe('conflict');
    expect(test.editTransport.writes()).toHaveLength(0);
    await actAndWait(() => test.current.reviewLatest());
    expect(test.current.draft?.title).toBe('本机标题');
    expect(test.current.draft?.body).not.toBe(test.editTransport.state.body);
    mockAlertPress('继续编辑');
    await actAndWait(() => test.current.rebaseEdit());
    expect(test.current.draft).toMatchObject({ title: '本机标题', body: test.editTransport.state.body });
    await test.submit();
    expect(test.closeEditor).toHaveBeenCalledTimes(1);
    expect(test.editTransport.writes()).toHaveLength(1);
  });

  it.each(['saved', 'partial'] as const)(
    'keeps the canonical title after a %s edit when a newer snapshot changes only the body',
    async (status) => {
      const test = await setupEdit('linuxdo');
      const canonical = status === 'saved' ? '本机提交的标题…' : test.editTransport.state.title;
      await test.patch({
        title: status === 'saved' ? '本机提交的标题...' : canonical + ' ',
        ...(status === 'partial' ? { body: '第一次尝试保存的正文' } : {})
      });
      const latest = '服务器处理标题时继续输入的新正文，读者明确只希望更新正文这一项。';
      test.editTransport.respond(async (path) => {
        if (path === '/t/-/123.json') {
          if (status === 'saved') test.current.acceptSnapshot(snapshot(latest));
          test.editTransport.state.title = canonical;
          return jsonTextResponse({ basic_topic: { id: 123, title: canonical } });
        }
        if (path === '/posts/789.json' && status === 'partial') {
          test.current.acceptSnapshot(snapshot(latest));
          return new Response('{"errors":["正文拒绝"]}', { status: 422 });
        }
        return undefined;
      });
      await test.submit();
      const retained = test.current.draft;
      test.editTransport.respond(undefined);
      await test.submit();
      expect(test.editTransport.writes().map((request) => request.path)).toEqual([
        '/t/-/123.json',
        ...(status === 'partial' ? ['/posts/789.json'] : []),
        '/posts/789.json'
      ]);
      expect(retained).toMatchObject({ title: canonical, body: latest, edit: { original: { title: canonical } } });
    }
  );

  it.each(['pending', 'flushed', 'committing receipt'])(
    'retains newer input across a successful edit and reopening (%s)',
    async (stage) => {
      const test = await setupEdit();
      const retained = retainTopic(test);
      const dispatch = writeGate();
      test.editTransport.respond(async (path) => {
        if (path.includes('edit-discussion')) {
          await dispatch.block();
        }
        return undefined;
      });
      await test.patch({ title: '第一版提交的标题' });
      const { saving } = await act(() => ({ saving: test.current.submit() }));
      await dispatch.started;
      const latest = '保存上次修改时继续输入的正文';
      const recording = writeGate();
      if (stage === 'committing receipt') {
        pauseReceipt(recording.block);
        dispatch.release.resolve();
        await recording.started;
      }
      await act(() => test.current.acceptSnapshot(snapshot(latest)));
      if (stage === 'flushed') await test.flush();
      await act(async () => {
        dispatch.release.resolve();
        recording.release.resolve();
        await saving;
      });
      expect(test.closeEditor).not.toHaveBeenCalled();
      expect(retained.cached()).toMatchObject({
        title: '第一版提交的标题',
        contentHtml: retained.previous.contentHtml
      });
      expect(await test.loadDraft()).toMatchObject({ body: latest, edit: { original: { title: '第一版提交的标题' } } });
      await test.unmount();
      const resumed = await test.reopenEdit();
      expect(test.closeEditor).not.toHaveBeenCalled();
      expect(resumed.current.draft?.body).toBe(latest);
      expect(retained.getTopic).toHaveBeenCalledTimes(1);
      expect(test.editTransport.writes()).toHaveLength(1);
      await resumed.submit();
      expect(test.editTransport.state.body).toBe(latest);
      expect(test.editTransport.writes()).toHaveLength(2);
      expect(test.closeEditor).toHaveBeenCalledTimes(1);
    }
  );

  it('blocks submitting a restored draft with an invalid initial editor snapshot', async () => {
    const test = await setupReady();
    await test.flush();
    const draft = test.current.draft!;
    await test.unmount();
    const reopened = await test.reopen();
    await waitFor(() => expect(reopened.current.context?.source).toBe('nodeseek'));
    expect(reopened.current.draft).toMatchObject({ id: draft.id, body: draft.body, revision: draft.revision });
    attachEditor(reopened.current, {
      requestSnapshot: async () => ({
        ...snapshot(draft.body, [{ code: 'poll-invalid', message: '请补充投票选项' }]),
        revision: 0
      })
    });
    await reopened.submit();
    expect(reopened.current.errors.body).toBe('请补充投票选项');
    expect(test.posts()).toHaveLength(0);
  });

  it('reopens an untouched edit from the latest source and saves subsequent changes against that body', async () => {
    const test = await setupEdit();
    const draft = test.current.draft!;
    await topicDraftStore.saveTopicDraft(draft);
    await test.unmount();

    test.editTransport.state.body = '原站更新后的正文';
    const reopened = await test.reopen();
    await waitFor(() => expect(reopened.current.editContext?.original.body).toBe('原站更新后的正文'));
    expect(reopened.current.draft?.body).toBe('原站更新后的正文');
    expect(reopened.current.saveStatus).toBe('已载入原站最新内容');
    expect(reopened.current.draft?.id).toBe(draft.id);
    expect(reopened.current.draft?.revision).toBe(0);
    await reopened.flush();
    expect(reopened.current.saveStatus).toBe('已载入原站最新内容');
    await reopened.patch({ title: '基于原站最新正文的新标题' });
    await reopened.flush();
    expect(reopened.current.saveStatus).toBe('已保存到本机');
    expect(await test.loadDraft()).toMatchObject({
      id: draft.id,
      revision: 1,
      title: '基于原站最新正文的新标题',
      body: '原站更新后的正文'
    });
  });

  it('reports local draft restoration when reopening an edit draft with local modifications', async () => {
    const test = await setupEdit();
    await test.patch({ body: '本机修改后尚未发布的正文' });
    await test.flush();
    await test.unmount();

    test.editTransport.state.body = '原站更新后的正文';
    const reopened = await test.reopen();
    await waitFor(() => expect(reopened.current.draft?.body).toBe('本机修改后尚未发布的正文'));
    expect(reopened.current.saveStatus).toBe('已恢复本机草稿');
    expect(await test.loadDraft()).toMatchObject({ revision: 1, body: '本机修改后尚未发布的正文' });
  });

  it.each([false, true])(
    'detects peer changes after restoring a later draft beside an unrelated saved receipt (offline=%s)',
    async (offline) => {
      const test = await setupEdit();
      const firstDraftId = test.current.draft!.id;
      await test.patch({ title: '第一次已保存的标题' });
      await test.submit();
      expect(await test.readAttempt()).toMatchObject({ draftId: firstDraftId, status: 'saved' });
      await test.unmount();

      test.editTransport.state.body = '旧草稿正文';
      const context = await test.runtime.getTopicEditContext({
        source: 'nodeseek',
        identityKey: test.identity,
        topicId: '123',
        userAgent: 'fixture'
      });
      const olderDraft = draftFromTopicEdit(context);
      expect(await topicDraftStore.saveTopicDraft(olderDraft)).toBe(true);
      test.editTransport.state.body = '原站更新后的正文';
      const reopened = await test.reopen({ runtime: offline ? createOfflineRuntime(test) : test.runtime });
      await waitFor(() => expect(reopened.current.loading).toBe(false));
      expect(reopened.current.draft).toMatchObject({
        id: olderDraft.id,
        revision: 0,
        body: offline ? olderDraft.body : test.editTransport.state.body
      });
      expect(reopened.current.attempt).toBeNull();
      expect(reopened.current.saveStatus).toBe(offline ? '已恢复本机草稿' : '已载入原站最新内容');
      const peerUpdated: TopicDraft = {
        ...olderDraft,
        title: '另一页保存的冲突标题',
        revision: 1,
        updatedAt: Date.now()
      };
      expect(await topicDraftStore.saveTopicDraft(peerUpdated, 0)).toBe(true);
      await reopened.patch({ title: '本页冲突标题' });
      const confirmExit = mockAlertPress({ style: 'cancel' });
      await act(async () => expect(await reopened.current.leave()).toBe(false));
      expect(confirmExit).toHaveBeenCalledTimes(1);
      expect(reopened.current.saveStatus).toContain('其他页面更新');
      expect(await test.loadDraft()).toMatchObject({
        id: olderDraft.id,
        revision: 1,
        title: '另一页保存的冲突标题'
      });
    }
  );

  it('blocks edits and rebase until the previous discarded draft’s unknown receipt is reviewed', async () => {
    const test = await setupEdit();
    const discardedDraftId = test.current.draft!.id;
    await test.patch({ title: '结果未确认的旧提交标题' });
    test.editTransport.respond((path) =>
      path.includes('edit-discussion') ? Promise.reject(new Error('连接中断')) : undefined
    );
    await test.submit();
    expect(test.current.attempt).toMatchObject({ draftId: discardedDraftId, status: 'unknown' });
    const writesBeforeReopen = test.editTransport.writes().length;
    expect(writesBeforeReopen).toBe(1);

    mockAlertPress('丢弃');
    await actAndWait(() => test.current.discard());
    expect(await test.loadDraft()).toBeNull();
    expect(await test.readAttempt()).toMatchObject({ draftId: discardedDraftId, status: 'unknown' });
    await test.unmount();

    test.editTransport.respond(undefined);
    test.editTransport.state.body = '旧本机未改草稿正文';
    const olderContext = await test.runtime.getTopicEditContext({
      source: 'nodeseek',
      identityKey: test.identity,
      topicId: '123',
      userAgent: 'fixture'
    });
    const olderDraft = draftFromTopicEdit(olderContext);
    expect(olderDraft.id).not.toBe(discardedDraftId);
    expect(olderDraft.revision).toBe(0);
    expect(await topicDraftStore.saveTopicDraft(olderDraft)).toBe(true);
    expect(await test.loadDraft()).toMatchObject({ id: olderDraft.id, revision: 0, body: '旧本机未改草稿正文' });
    expect(await test.readAttempt()).toMatchObject({ draftId: discardedDraftId, status: 'unknown' });

    test.editTransport.state.body = '原站更新后的正文';
    let offline = true;
    const reopened = await test.reopen({ runtime: createOfflineRuntime(test, () => offline) });
    await waitFor(() => expect(reopened.current.loading).toBe(false));
    expect(reopened.current.editing).toBe(true);
    expect(reopened.current.draft).toMatchObject({ id: olderDraft.id, revision: 0, body: '旧本机未改草稿正文' });
    expect(reopened.current.attempt).toMatchObject({ draftId: discardedDraftId, status: 'unknown' });
    expect(reopened.current.saveStatus).toBe('已恢复本机草稿');
    await waitFor(() => expect(reopened.current.contextError).toContain('网络连接失败'));

    await reopened.flush();
    expectSavedLocally(reopened, '旧本机未改草稿正文');

    await reopened.patch({ title: '离线编辑后的标题' });
    offline = false;
    await act(() => {
      reopened.current.reloadContext();
    });
    await waitFor(() => expect(reopened.current.editContext?.original.body).toBe('原站更新后的正文'));
    expect(reopened.current.draft?.body).toBe('旧本机未改草稿正文');
    expect(reopened.current.attempt).toMatchObject({ draftId: discardedDraftId, status: 'unknown' });

    await reopened.submit();
    expect(test.editTransport.writes()).toHaveLength(writesBeforeReopen);
    expect(reopened.current.error).toBe('请先核对上次保存结果');
    expect(reopened.current.attempt).toMatchObject({ draftId: discardedDraftId, status: 'unknown' });
    await act(async () => expect(await reopened.current.rebaseEdit()).toBe(false));

    mockAlertPress('已核对，未保存');
    await actAndWait(() => reopened.current.acknowledgeUnknown());
    expect(reopened.current.attempt).toBeNull();
    expect(await test.readAttempt()).toBeNull();
    expect(reopened.current.draft?.body).toBe('旧本机未改草稿正文');
  });

  it('keeps the local edit draft and local save status when an unsettled receipt belongs to the current draft', async () => {
    const { test, reopened, localBody } = await seedCurrentDraftReceiptAndReopen(
      'unknown',
      '提交结果未知，请先到原站核对，勿重复提交'
    );
    await reopened.flush();
    expectSavedLocally(reopened, localBody);

    await reopened.submit();
    expect(test.editTransport.writes()).toHaveLength(0);
    expect(reopened.current.attempt?.status).toBe('unknown');
  });

  it('preserves a current-draft edit conflict and local save status without claiming remote latest content', async () => {
    const { reopened, localBody } = await seedCurrentDraftReceiptAndReopen(
      'conflict',
      '原站内容已更新，请先核对后再保存'
    );
    await actAndWait(() => reopened.current.reviewLatest());
    expectSavedLocally(reopened, localBody);

    await reopened.flush();
    expectSavedLocally(reopened, localBody);
  });

  it.each(['reopened', 'still mounted'])(
    'does not repeat an acknowledged Yaohuo reward from a %s editor with newer body text',
    async (state) => {
      const test = await setupEdit('yaohuo');
      mockAlertPress('确认保存');
      await test.patch({ additionalReward: '1000' } as Partial<TopicDraft>);
      await test.flush();
      let other = await test.reopenEdit();
      const dispatch = writeGate();
      test.editTransport.respond(async () => {
        await dispatch.block();
        return undefined;
      });
      const { saving } = await act(() => ({ saving: test.current.submit() }));
      await dispatch.started;
      const latest = '另一个编辑器保留的正文';
      await other.patch({ body: latest });
      await other.flush();
      await actResolveAndWait(dispatch.release, () => saving);
      await test.unmount();
      test.editTransport.respond(undefined);
      if (state === 'reopened') {
        await other.unmount();
        other = await test.reopenEdit();
        expect(other.current.draft).toMatchObject({ body: latest, additionalReward: '' });
      }
      await other.submit();
      expect(
        test.editTransport.writes().map((write) => new URLSearchParams(write.body).getAll('additionalReward'))
      ).toEqual([['1000'], ['']]);
      expect(test.editTransport.state.body).toBe(latest);
    }
  );

  it('preserves editor input received while reviewing a new baseline and while persisting it', async () => {
    const test = await setupEdit('linuxdo');
    await test.patch({ body: '保留本机初稿' });
    test.editTransport.state.title = '其他客户端的新标题';
    await actAndWait(() => test.current.reviewLatest());
    const confirm = Promise.withResolvers<() => void>();
    jest.spyOn(AppDialog, 'show').mockImplementation((_title, _message, buttons) => {
      confirm.resolve(() => buttons?.find((button) => button.text === '继续编辑')?.onPress?.());
    });
    const persist = writeGate();
    const { rebasing } = await act(() => ({ rebasing: test.current.rebaseEdit() }));
    const accept = await confirm.promise;
    await expect(test.current.rebaseEdit()).resolves.toBe(false);
    await test.patch({ title: '确认期间修改的标题' });
    pauseDraftSave(persist.block);
    await act(() => accept());
    await persist.started;
    const latest = '写入新基准期间又输入的正文';
    await act(() => test.current.acceptSnapshot(snapshot(latest)));
    await act(async () => {
      persist.release.resolve();
      await rebasing;
      await test.current.flush();
    });
    const expected = {
      title: '确认期间修改的标题',
      body: latest,
      edit: { original: { title: test.editTransport.state.title } }
    };
    expect(test.current.draft).toMatchObject(expected);
    expect(await test.loadDraft()).toMatchObject(expected);
    expect(test.editTransport.writes()).toHaveLength(0);
  });

  it.each([false, true])(
    'shares session poll rules with the active linux.do editor only (editing: %s)',
    async (editing) => {
      const test = editing ? await setupEdit('linuxdo') : await setupReady('linuxdo');
      const key = forumQueryKeys.linuxDoPollCapabilities(
        test.current.draft!.identityKey,
        test.runtime.sessionEpochs.linuxdo
      );
      const rules = { groups: [{ id: 81, name: 'fixture_group' }], canUseStaffResults: false };
      appQueryClient.setQueryData(key, rules);
      const read = test.current.editorServices.onLoadLinuxDoPollCapabilities;
      const before = test.fetcher.mock.calls.length;
      await expect(read()).resolves.toEqual(rules);
      await test.setActive(false);
      await expect(read()).rejects.toThrow();
      expect(test.fetcher).toHaveBeenCalledTimes(before);
    }
  );

  it.each([false, true])(
    'records the selected dynamic template once for the active linux.do topic editor (editing: %s)',
    async (editing) => {
      const test = editing ? await setupEdit('linuxdo') : await setupReady('linuxdo');
      if (editing) {
        test.editTransport.respond((path) =>
          path === '/discourse_templates/24/use' ? new Response('{"success":true}') : undefined
        );
      }
      await actAndWait(() => test.current.editorServices.onUseLinuxDoTemplate('24'));
      expect(test.posts().map(([url]) => new URL(url).pathname)).toEqual(['/discourse_templates/24/use']);
      await test.setActive(false);
      await expect(test.current.editorServices.onUseLinuxDoTemplate('25')).rejects.toThrow();
      expect(test.posts()).toHaveLength(1);
      expectNoCalls({ onPosted: test.onPosted, closeEditor: test.closeEditor });
    }
  );

  it.each([
    [422, '正文拒绝'],
    [409, '此帖子已被其他用户编辑，请重新加载后再试。']
  ])('restores a partial edit after HTTP %s and sends only remaining body after remount', async (status, message) => {
    const test = await setupEdit('linuxdo');
    const retained = retainTopic(test);
    test.editTransport.respond((path) =>
      path === '/posts/789.json' ? jsonTextResponse({ errors: [message] }, { status }) : undefined
    );
    await test.patch({ title: '已保存标题', body: '待保存正文' });
    await test.submit();
    expect(test.current.attempt?.status).toBe('partial');
    expect(test.current.draft?.edit?.original.title).toBe('已保存标题');
    expect(retained.cached()).toMatchObject({ title: '已保存标题', contentHtml: retained.previous.contentHtml });
    await test.unmount();
    test.editTransport.respond(undefined);
    const resumed = await test.reopen();
    await waitFor(() => expect(resumed.current.context?.source).toBe('linuxdo'));
    expect(resumed.current.error).toContain('部分修改已保存');
    expect(resumed.current.error).toContain(message);
    expect(resumed.current.draft?.body).toBe('待保存正文');
    await resumed.submit();
    expectBodyRetry(test);
  });

  it.each(['retry local save', 'restart'] as const)(
    'retains confirmed edit steps after local persistence fails and %s',
    async (recovery) => {
      const test = await setupEdit('linuxdo');
      test.editTransport.respond((path) => {
        if (path !== '/posts/789.json') return undefined;
        jest.spyOn(topicDraftStore, 'saveTopicDraft').mockRejectedValueOnce(new Error('disk full'));
        return new Response('{"errors":["正文拒绝"]}', { status: 422 });
      });
      await test.patch({ title: '已确认标题', body: '待保存正文' });
      await test.submit();
      expect(await test.readAttempt()).toMatchObject({ status: 'partial', confirmed: { title: '已确认标题' } });
      expect(test.current.receiptRecovery?.message).toContain('最新草稿保存失败');
      await test.patch({ title: '之后继续修改的标题', body: '之后继续修改的正文' });
      let resumed: Awaited<ReturnType<SubmitTest['reopen']>> = test;
      if (recovery === 'retry local save') {
        jest.spyOn(topicDraftStore, 'saveTopicDraft').mockRejectedValueOnce(new Error('disk full'));
        await actAndWait(() => test.current.receiptRecovery!.retry());
        expect(test.current.receiptRecovery?.message).toContain('最新草稿保存失败');
        await actAndWait(() => test.current.receiptRecovery!.retry());
        expect(test.current.receiptRecovery).toBeUndefined();
        expect(await test.loadDraft()).toMatchObject({
          title: '之后继续修改的标题',
          edit: { original: { title: '已确认标题' } }
        });
      } else {
        await test.flush();
        await test.unmount();
        resumed = await test.reopenEdit();
      }
      expect(resumed.current.draft?.edit?.original.title).toBe('已确认标题');
      expect(resumed.current.draft?.title).toBe('之后继续修改的标题');
      expect(resumed.current.draft?.body).toBe('之后继续修改的正文');
      await resumed.patch({ title: '已确认标题' });
      test.editTransport.respond(undefined);
      await resumed.submit();
      expectBodyRetry(test);
    }
  );

  it('preserves a late editor snapshot while confirmed fields are being saved locally', async () => {
    const test = await setupEdit('linuxdo');
    const persist = writeGate();
    test.editTransport.respond((path) => {
      if (path !== '/posts/789.json') return undefined;
      pauseDraftSave(persist.block);
      return new Response('{"errors":["正文拒绝"]}', { status: 422 });
    });
    await test.patch({ title: '已确认标题', body: '已提交正文' });
    const { pending } = await act(() => ({ pending: test.current.submit() }));
    await persist.started;
    await act(() => test.current.acceptSnapshot(snapshot('编辑器晚到的最新正文')));
    await actResolveAndWait(persist.release, () => pending);
    expect(test.current.draft?.body).toBe('编辑器晚到的最新正文');
    await test.flush();
    expect(await test.loadDraft()).toMatchObject({
      body: '编辑器晚到的最新正文',
      edit: { original: { title: '已确认标题' } }
    });
  });

  it.each(['unknown', 'saved'] as const)('keeps a stored %s edit receipt when an older read fails', async (status) => {
    const test = await setupEdit();
    await test.patch({ title: '检查中的标题' });
    const read = writeGate();
    test.fetcher.mockImplementationOnce(async () => {
      await read.block();
      throw new Error('过期读取失败');
    });
    let saving: Promise<void> | undefined;
    try {
      await act(() => {
        saving = test.current.submit();
      });
      await read.started;
      const pending = await test.readAttempt();
      if (pending?.status !== 'sending') throw new Error('Missing pending edit');
      await topicDraftStore.settleTopicSubmissionAttempt(pending, { status, message: '原站核对结果' });
      await actResolveAndWait(read.release, () => saving);
      expect(test.current.attempt).toEqual(await test.readAttempt());
      expect(test.current.error).toBe(status === 'saved' ? '' : '原站核对结果');
      expect(test.editTransport.writes()).toHaveLength(0);
    } finally {
      read.release.resolve();
      await saving;
    }
  });

  it('keeps confirmed edit content available when its response arrives behind another screen', async () => {
    const test = await setupEdit();
    const dispatch = writeGate();
    test.editTransport.respond(async () => {
      await dispatch.block();
      return undefined;
    });
    await test.patch({ body: readyBody });
    const { saving } = await act(() => ({ saving: test.current.submit() }));
    await dispatch.started;
    await test.setActive(false);
    await actResolveAndWait(dispatch.release, () => saving);
    await test.setActive(true);
    expect(test.current.attempt?.status).toBe('saved');
    expect(await test.loadDraft()).toBeNull();
    expect(test.current.draft?.body).toBe(readyBody);
    expect(test.current.hasChanges).toBe(false);
    expect(test.closeEditor).not.toHaveBeenCalled();
    await test.patch({ title: '接着编辑的新标题' });
    await test.flush();
    expect(await test.loadDraft()).toMatchObject({
      title: '接着编辑的新标题',
      edit: { original: { body: readyBody } }
    });
    expect(test.editTransport.writes()).toHaveLength(1);
  });

  async function verifyReopenedEdit(test: Awaited<ReturnType<typeof setupEdit>>, submitted: string) {
    await test.flush();
    await test.unmount();
    const resumed = await test.reopenEdit();
    const retained = retainTopic(test);
    mockAlertPress('确认已保存');
    test.editTransport.state.body = '原站另有改动，与提交不一致';
    await actAndWait(() => resumed.current.acknowledgeUnknown('saved'));
    expect((await test.readAttempt())?.status).toBe('unknown');
    test.editTransport.state.body = submitted;
    await actAndWait(() => resumed.current.acknowledgeUnknown('saved'));
    expect(await test.readAttempt()).toMatchObject({ status: 'saved', confirmed: { body: submitted } });
    expect(retained.getTopic).toHaveBeenCalledTimes(1);
    expect(retained.cached()).toMatchObject({ contentHtml: submitted });
    expect(test.closeEditor).not.toHaveBeenCalled();
    return resumed;
  }

  it.each(['linuxdo', 'yaohuo'] as const)(
    'verifies the submitted %s edit without replacing a later body (WRITE-07)',
    async (source) => {
      const test = await setupEdit(source);
      const later = '在本机接着写的下一版正文，还没有保存到原站。';
      const title = source === 'linuxdo' ? '已确认标题…' : test.editTransport.state.title;
      await test.patch({ title: source === 'linuxdo' ? '已确认标题...' : title, body: readyBody });
      test.editTransport.respond((path) => {
        if (path === '/t/-/123.json') {
          test.editTransport.state.title = title;
          return jsonTextResponse({ basic_topic: { id: 123, title } });
        }
        throw new Error('connection lost');
      });
      await test.submit();
      test.editTransport.respond(undefined);
      await test.patch({ body: later });
      await verifyReopenedEdit(test, readyBody);
      if (source === 'linuxdo') expect(await test.readAttempt()).toMatchObject({ confirmed: { title } });
      expect(await test.loadDraft()).toMatchObject({ body: later, edit: { original: { title, body: readyBody } } });
      expect(test.editTransport.writes()).toHaveLength(source === 'linuxdo' ? 2 : 1);
    }
  );

  it.each(['title', 'options'])(
    'reconciles a lost NodeSeek poll edit after changing its %s locally (WRITE-07)',
    async (change) => {
      const test = await setupEdit('nodeseek');
      const poll = normalizePendingNodeSeekPoll({
        localId: 'review-poll',
        title: '选择投票',
        multiple: false,
        isPublic: true,
        options: ['A', 'B']
      });
      const body = readyBody + '\n' + nodeSeekPendingPollToken(poll.localId);
      const submitted = readyBody + '\nnsapp://vote?id=1234';
      await test.patch({ body, pendingNodeSeekPolls: [poll] });
      let recordedBody: string | undefined;
      test.editTransport.respond(async (path) => {
        if (path === '/api/vote/info') return jsonTextResponse({ id: 1234, success: true });
        recordedBody = (await test.readAttempt())?.submitted?.body;
        throw new Error('connection lost');
      });
      await test.submit();
      expect(recordedBody).toBe(submitted);
      expect(JSON.parse(test.editTransport.writes()[1]!.body!).content).toBe(submitted);
      test.editTransport.respond(undefined);
      const title = '回执丢失后在本机改过的标题';
      const edited = normalizePendingNodeSeekPoll({ ...poll, options: ['A', 'C'] });
      await test.patch(change === 'title' ? { title } : { pendingNodeSeekPolls: [edited] });
      const resumed = await verifyReopenedEdit(test, submitted);
      expect(test.editTransport.writes()).toHaveLength(2);
      if (change === 'options') {
        expect(await test.loadDraft()).toMatchObject({
          body,
          pendingNodeSeekPolls: [edited],
          edit: { original: { body: submitted } }
        });
        return;
      }
      expect(await test.loadDraft()).toMatchObject({ title, body: submitted, pendingNodeSeekPolls: [] });
      await resumed.submit();
      expect(test.editTransport.state.title).toBe(title);
      expect(test.editTransport.writes()).toHaveLength(3);
    }
  );

  it('does not unlock a lost Yaohuo reward from a body match or a negative acknowledgement', async () => {
    const test = await setupEdit('yaohuo');
    mockAlertPress('确认保存');
    await test.patch({ additionalReward: '1000' } as Partial<TopicDraft>);
    test.editTransport.respond(() => {
      throw new Error('connection lost');
    });
    await test.submit();
    expect(await test.readAttempt()).toMatchObject({ status: 'unknown', additionalReward: '1000' });
    mockAlertPress('已核对，未保存');
    await actAndWait(() => test.current.acknowledgeUnknown());
    await actAndWait(() => test.current.acknowledgeUnknown('saved'));
    expect(await test.readAttempt()).toMatchObject({ status: 'unknown', additionalReward: '1000' });
    await test.submit();
    expect(test.editTransport.writes()).toHaveLength(1);
  });

  it.each(['posted', 'saved'] as const)(
    'settles an earlier %s receipt after discard without consuming or blocking the replacement (WRITE-07)',
    async (status) => {
      const edit = status === 'saved';
      const test = edit ? await setupEdit() : await unknownYaohuoPost();
      if (edit) {
        await test.patch({ title: '待核对标题' });
        test.editTransport.respond(() => {
          throw new Error('connection lost');
        });
        await test.submit();
        test.editTransport.state.title = '待核对标题';
        test.editTransport.respond(undefined);
      }
      const prior = test.current.attempt!;
      const writes = edit ? test.editTransport.writes : test.posts;
      await test.submit();
      expect(writes()).toHaveLength(1);
      expect(test.closeEditor).not.toHaveBeenCalled();
      mockAlertPress('丢弃');
      await actAndWait(() => test.current.discard());
      await test.unmount();
      const reopened = await test.reopen();
      await waitFor(() => expect(reopened.current.context?.source).toBe(test.source));
      expect(reopened.current.attempt).toMatchObject({ id: prior.id, status: 'unknown' });
      await reopened.patch({ title: '新草稿标题', body: readyBody, ...(edit ? {} : { categoryId: '213' }) });
      const draft = reopened.current.draft!;
      expect(draft.id).not.toBe(prior.draftId);
      mockAlertPress(edit ? '确认已保存' : '确认已发布');
      await actAndWait(() => reopened.current.acknowledgeUnknown(status));
      expect(await test.readAttempt()).toMatchObject({ id: prior.id, status });
      expect(reopened.current.attempt).toBeNull();
      expect(reopened.current.error).toBe('');
      expect(await test.loadDraft()).toEqual(draft);
      expect(reopened.current.draft).toEqual(draft);
      expect(writes()).toHaveLength(1);
      await reopened.submit();
      expect(writes()).toHaveLength(2);
    }
  );

  it('does not submit editing content after the account ticket expires', async () => {
    const test = await setupEdit();
    await test.patch({ title: '另一账号不能发送此稿' });
    test.expireAtDispatch();
    await test.submit();
    expect(test.editTransport.writes()).toHaveLength(0);
    expect(test.closeEditor).not.toHaveBeenCalled();
  });

  it.each(['posted', 'enqueued', 'rejected', 'unknown'] as const)(
    'settles a %s receipt while its retained route is inactive and allows editing on return',
    async (status) => {
      const test = await setupReady('linuxdo');
      const previousDraft = test.current.draft!;
      const filter = { feedFilter: 'latest' };
      const feedKeys = [
        forumQueryKeys.feed(queryPlan('linuxdo', 'feed'), filter),
        forumQueryKeys.feed(aggregateQueryPlan('feed', ['linuxdo', 'v2ex']), filter),
        forumQueryKeys.feed(aggregateQueryPlan('feed', ['nodeseek', 'v2ex']), filter),
        forumQueryKeys.feed(queryPlan('v2ex', 'feed'), filter)
      ];
      for (const key of feedKeys) appQueryClient.setQueryData(key, { pages: [], pageParams: [] });
      const response = Promise.withResolvers<Response>();
      test.response(() => response.promise);
      const { submitting } = await act(() => ({ submitting: test.current.submit() }));
      await waitFor(() => expect(test.posts()).toHaveLength(1));
      await test.setActive(false);
      await actResolveAndWait(
        response,
        () => submitting,
        jsonTextResponse(linuxDoPublication[status], { status: status === 'rejected' ? 422 : 200 })
      );
      expect((await test.readAttempt())?.status).toBe(status);
      expect(feedKeys.map((key) => appQueryClient.getQueryState(key)?.isInvalidated)).toEqual([
        status === 'posted',
        status === 'posted',
        false,
        false
      ]);
      expectNoCalls({ onPosted: test.onPosted, closeEditor: test.closeEditor });
      await test.setActive(true);
      expect(test.current.attempt?.status).toBe(status);
      if (status === 'posted' || status === 'enqueued') {
        expect(test.current.draft?.id).not.toBe(previousDraft.id);
        expect(test.current.draft?.body).toBe('');
      } else expect(test.current.draft?.body).toBe(previousDraft.body);
      await test.patch({ title: '返回后继续编辑' });
      const allowed = await act(async () => await test.current.leave());
      expect(allowed).toBe(true);
      expect((await test.loadDraft())?.title).toBe('返回后继续编辑');
      expect(test.posts()).toHaveLength(1);
    }
  );

  it('does not submit a draft with a writable ticket from a newer login', async () => {
    const test = await setupReady('linuxdo');
    const draft = test.current.draft!;
    test.runtime.ensureWritableSession = async (source) => ({
      source,
      identityKey: draft.identityKey,
      sessionEpoch: 1
    });
    await test.submit();
    expect(test.posts()).toHaveLength(0);
    expect(await test.readAttempt()).toBeNull();
    expect(test.current.draft?.body).toBe(draft.body);
  });

  it.each(['queued', 'preparing', 'dispatched'] as const)(
    'keeps a %s publication tied to its original editor visit',
    async (stage) => {
      const test = await setupReady('linuxdo');
      const prepared = Promise.withResolvers<void>();
      const response = Promise.withResolvers<Response>();
      try {
        const draft = test.current.draft!;
        const prepare = jest.fn(() => prepared.promise);
        test.runtime.ensureNetworkProxyReady = prepare;
        test.response(() => response.promise);
        const submitAction = test.current.submit;
        let pending: Promise<void> | undefined;
        if (stage !== 'queued') {
          if (stage === 'dispatched') prepared.resolve();
          await act(() => {
            pending = submitAction();
          });
          await waitFor(() => expect(prepare).toHaveBeenCalled());
          if (stage === 'dispatched') await waitFor(() => expect(test.posts()).toHaveLength(1));
        }
        await test.setActive(false);
        await test.setActive(true);
        await act(async () => {
          prepared.resolve();
          response.resolve(Response.json(linuxDoPublication.posted));
          await (pending ?? submitAction());
        });
        expect(test.posts()).toHaveLength(stage === 'dispatched' ? 1 : 0);
        expect(test.onPosted).not.toHaveBeenCalled();
        const attempt = await test.readAttempt();
        if (stage === 'dispatched') {
          expect(attempt?.status).toBe('posted');
          expect(test.current.draft?.id).not.toBe(draft.id);
        } else {
          expect(attempt).toBeNull();
          expect(test.current.draft?.body).toBe(draft.body);
          await test.submit();
          expect(test.posts()).toHaveLength(1);
          expect(test.onPosted).toHaveBeenCalledTimes(1);
        }
      } finally {
        prepared.resolve();
        response.resolve(new Response('{}'));
      }
    }
  );

  it('ignores a discard requested before a new login to the same account', async () => {
    const test = await setupReady();
    const dialog = mockAlertPress('丢弃');
    const before = test.current;
    await test.rerender({
      value: { ...test.runtime, sessionEpochs: { ...test.runtime.sessionEpochs, nodeseek: 1 } }
    });
    await act(async () => before.discard());
    expect(dialog).not.toHaveBeenCalled();
    expect(test.current.draft?.body).toBe(before.draft?.body);
    await act(async () => test.current.discard());
    expect(dialog).toHaveBeenCalledTimes(1);
    expect(test.current.draft?.body).toBe('');
  });

  it('does not reconcile or resend a submission while its original request is pending', async () => {
    const test = await setupReady();
    const response = Promise.withResolvers<Response>();
    test.response(() => response.promise);
    const alert = mockAlertPress('已核对，未发布');
    const { pending } = await act(() => ({ pending: test.current.submit() }));
    await waitFor(() => expect(test.posts()).toHaveLength(1));
    await act(async () => {
      await test.current.acknowledgeUnknown();
      await test.current.submit();
    });
    const reconciled = alert.mock.calls.length;
    await actResolveAndWait(response, () => pending, jsonTextResponse({ success: true, redirect: '/post-123-1' }));
    expect(reconciled).toBe(0);
    expect(test.posts()).toHaveLength(1);
    expect(test.onPosted).toHaveBeenCalledTimes(1);
  });

  it('分类切换先读取最后输入，不用新分类模板覆盖尚未自动保存的正文', async () => {
    const test = await setupReady('linuxdo');
    await test.change((draft) =>
      draft.source === 'linuxdo' ? { ...draft, body: '旧模板', appliedTemplate: '旧模板' } : draft
    );
    attachEditor(test.current, {
      requestSnapshot: async () => snapshot('旧模板\n刚刚输入的最后一个字')
    });
    await actAndWait(() => test.current.changeCategory('5'));
    expect(test.current.draft).toMatchObject({ categoryId: '5', body: '旧模板\n刚刚输入的最后一个字' });
  });

  it('取得最后输入并落盘后发送一次，成功仅清理提交的草稿版本', async () => {
    const test = await setupReady();
    const draft = test.current.draft!;
    const body = '最后输入的中文字符字';
    attachEditor(test.current, {
      requestSnapshot: async () => snapshot(body)
    });
    const saving = writeGate();
    const response = Promise.withResolvers<Response>();
    const dispatched = jest.fn(() => response.promise);
    test.response(dispatched);
    pauseDraftSave(saving.block);
    const { pending } = await act(() => ({ pending: test.current.submit() }));
    try {
      await saving.started;
      expect(test.posts()).toHaveLength(0);
      await act(() => saving.release.resolve());
      await waitFor(() => expect(dispatched).toHaveBeenCalledTimes(1));
      const stored = await test.loadDraft();
      expect(stored).toMatchObject({ id: draft.id, body });
      expect(stored!.revision).toBeGreaterThan(draft.revision);
      expect(await test.readAttempt()).toMatchObject({
        draftId: draft.id,
        revision: stored!.revision,
        status: 'sending'
      });
    } finally {
      saving.release.resolve();
      await actResolveAndWait(response, () => pending, jsonTextResponse({ success: true, redirect: '/post-123-1' }));
    }
    expect(test.posts()).toHaveLength(1);
    expect(JSON.parse(String(test.posts()[0]![1]?.body))).toHaveProperty('content', body);
    expect(test.onPosted).toHaveBeenCalledWith(expect.objectContaining({ id: '123' }));
    expect(await test.loadDraft()).toBeNull();
    expect(await test.readAttempt()).toHaveProperty('status', 'posted');
  });

  it.each(['posted', 'enqueued'] as const)(
    'keeps the latest draft editable when its save fails during %s settlement and retries only local work',
    async (status) => {
      const test = await setupReady('linuxdo');
      const submitted = test.current.draft!.body;
      const receipt = writeGate();
      const latest = '编辑器在提交前已产生、延迟送达的快照';
      test.response(async () => jsonTextResponse(linuxDoPublication[status]));
      pauseReceipt(receipt.block);
      const { pending } = await act(() => ({ pending: test.current.submit() }));
      await receipt.started;
      const save = topicDraftStore.saveTopicDraft;
      let full = true;
      jest.spyOn(topicDraftStore, 'saveTopicDraft').mockImplementation(async (...args) => {
        if (args[0].body === latest && full) throw new Error('disk full');
        return save(...args);
      });
      await act(() => test.current.acceptSnapshot(snapshot(latest)));
      await actResolveAndWait(receipt.release, () => pending);
      expect(JSON.parse(String(test.posts()[0]![1]?.body)).raw).toBe(submitted);
      expectNoCalls({ onPosted: test.onPosted, closeEditor: test.closeEditor });
      expect((await test.readAttempt())?.status).toBe(status);
      expect(test.current.draft?.body).toBe(latest);
      expect(test.current.receiptRecovery?.message).toContain('最新草稿');
      expect(test.current.canRetrySave).toBe(false);
      await test.submit();
      expect(test.posts()).toHaveLength(1);
      const retry = test.current.receiptRecovery!.retry;
      await actAndWait(retry);
      expectNoCalls({ onPosted: test.onPosted, closeEditor: test.closeEditor });

      full = false;
      await test.patch({ title: '继续编辑的标题' });
      const resume = test.current.receiptRecovery!.retry;
      await actAndWait(resume);
      await actAndWait(resume);
      expect(test.current.receiptRecovery).toBeUndefined();
      expect(test.posts()).toHaveLength(1);
      expect(topicDraftStore.settleTopicSubmissionAttempt).toHaveBeenCalledTimes(1);
      expect(status === 'posted' ? test.onPosted : test.closeEditor).toHaveBeenCalledTimes(1);
      await test.unmount();
      expect(await test.loadDraft()).toMatchObject({ body: latest, title: '继续编辑的标题' });
    }
  );

  it('编辑器报告未完成节点时保留完整正文并定位错误，零发布请求', async () => {
    const test = await setupReady();
    attachEditor(test.current, {
      requestSnapshot: async () => snapshot('尚未完成的投票', [{ code: 'poll-invalid', message: '请补充投票选项' }])
    });
    await test.submit();
    expect(test.current.errors.body).toBe('请补充投票选项');
    expect(test.posts()).toHaveLength(0);
    expect(await test.loadDraft()).toHaveProperty('body', '尚未完成的投票');
  });

  it.each([
    { editing: false, returned: false },
    { editing: false, returned: true },
    { editing: true, returned: false },
    { editing: true, returned: true }
  ])(
    'keeps unknown writes protected from stale native confirmation (editing=$editing, returned=$returned)',
    async ({ editing, returned }) => {
      const loseResponse = async () => {
        throw new Error('connection lost after dispatch');
      };
      const test = editing ? await setupEdit() : await setupReady();
      if (editing) {
        await test.patch({ body: '保存后的响应丢失，需要在原站核对。' });
        test.editTransport.respond(loseResponse);
      } else {
        test.response(loseResponse);
      }
      const writes = editing ? test.editTransport.writes : test.posts;
      const alert = jest.spyOn(AppDialog, 'show').mockImplementation(() => undefined);
      const askAcknowledge = createDeferredAlertTrigger(alert, editing ? '已核对，未保存' : '已核对，未发布');
      await test.submit();
      const checkpoint = await test.readAttempt();
      expect(checkpoint?.status).toBe('unknown');
      expect(writes()).toHaveLength(1);

      const oldConfirmation = await askAcknowledge(() => test.current.acknowledgeUnknown());
      await test.setActive(false);
      if (returned) await test.setActive(true);
      await oldConfirmation();
      if (!returned) await test.setActive(true);
      await test.submit();
      expect(writes()).toHaveLength(1);
      expect(await test.readAttempt()).toEqual(checkpoint);

      const currentConfirmation = await askAcknowledge(() => test.current.acknowledgeUnknown());
      await currentConfirmation();
      expect(await test.readAttempt()).toBeNull();
      expect(writes()).toHaveLength(1);
    }
  );

  it('发送守卫拒绝过期凭证时记录明确未发送并允许修正后重试', async () => {
    const test = await setupReady();
    const dispatched = jest.fn(async () => jsonTextResponse({ success: true, redirect: '/post-123-1' }));
    test.response(dispatched);
    const restoreTicket = test.expireAtDispatch();
    await test.submit();
    expect(test.posts()).toHaveLength(1);
    expect(dispatched).not.toHaveBeenCalled();
    expect(test.current.attempt?.status).toBe('rejected');
    expect(test.onPosted).not.toHaveBeenCalled();
    expect(test.current.error).toContain('账号已变化');
    restoreTicket();
    await test.submit();
    expect(dispatched).toHaveBeenCalledTimes(1);
    expect(test.onPosted).toHaveBeenCalledTimes(1);
    expect(await test.readAttempt()).toMatchObject({ status: 'posted' });
  });

  async function switchToNextAccount(test: SubmitTest) {
    await test.switchAccount('next-account');
    await waitFor(() => expect(test.current.draft?.identityKey).toBe('nodeseek:next-account'));
    await waitFor(() => expect(test.current.loading).toBe(false));
    return test.current.draft;
  }

  it.each(['account change', 'blur and failed settlement'])(
    'retires the recorded attempt before dispatch on %s',
    async (event) => {
      const test = await setupReady();
      const record = writeGate();
      const begin = topicDraftStore.beginTopicSubmissionAttempt;
      jest.spyOn(topicDraftStore, 'beginTopicSubmissionAttempt').mockImplementationOnce(async (attempt) => {
        await begin(attempt);
        await record.block();
      });
      const { pending } = await act(() => ({ pending: test.current.submit() }));
      try {
        await record.started;
        if (event === 'account change') {
          const draft = await switchToNextAccount(test);
          await actResolveAndWait(record.release, () => pending);
          expect(test.current.draft).toBe(draft);
          expect(test.current.attempt).toBeNull();
        } else {
          await test.setActive(false);
          mockFailNextWrite = true;
          await actResolveAndWait(record.release, () => pending);
          await test.setActive(true);
          expect(test.current.receiptRecovery).toBeDefined();
          await actAndWait(() => test.current.receiptRecovery!.retry());
        }
        expect(test.posts()).toHaveLength(0);
        expect(await test.readAttempt()).toMatchObject({ status: 'rejected' });
      } finally {
        await actResolveAndWait(record.release, () => pending);
      }
    }
  );

  it('keeps a restored account draft clear of an older publication adapter failure', async () => {
    const test = await setupReady();
    const settle = writeGate();
    const actualSettle = topicDraftStore.settleTopicSubmissionAttempt;
    // This is the adapter's return boundary, after the real journal transaction has committed.
    // It proves UI publication ownership, not a SQLite transaction or unknown-receipt failure.
    jest.spyOn(topicDraftStore, 'settleTopicSubmissionAttempt').mockImplementationOnce(async (...args) => {
      await actualSettle(...args);
      await settle.block();
      throw new Error('旧发布 adapter 回执失败');
    });
    let submitting: Promise<void> | undefined;
    try {
      await act(() => {
        submitting = test.current.submit();
      });
      await settle.started;
      const draft = await switchToNextAccount(test);
      const error = test.current.error;
      await actResolveAndWait(settle.release, () => submitting);
      expect(test.current.error).toBe(error);
      expect(test.current.draft).toBe(draft);
      expectNoCalls({ onPosted: test.onPosted, closeEditor: test.closeEditor });
      expect(test.posts()).toHaveLength(1);
      expect(await test.readAttempt()).toMatchObject({ status: 'posted' });
    } finally {
      await actResolveAndWait(settle.release, () => submitting);
    }
  });

  it('返回成功前账号变化，只结算原账号记录且不跳转新账号页面', async () => {
    const test = await setupReady();
    const response = Promise.withResolvers<Response>();
    test.response(() => response.promise);
    const { submitting } = await act(() => ({ submitting: test.current.submit() }));
    await waitFor(() => expect(test.posts()).toHaveLength(1));
    await test.switchAccount('other-account');
    await waitFor(() => expect(test.current.draft?.identityKey).toBe('nodeseek:other-account'));
    await actResolveAndWait(response, () => submitting, new Response('{"success":true,"redirect":"/post-123-1"}'));
    expect(test.onPosted).not.toHaveBeenCalled();
    expect(await test.loadDraft()).toBeNull();
    expect(test.current.draft?.identityKey).toBe('nodeseek:other-account');
  });

  it('linux.do 发布前重新核对必选标签组，缺少组时不发送', async () => {
    const test = await setupReady('linuxdo');
    test.requireGroup();
    await test.submit();
    expect(test.current.errors.tags).toContain('领域');
    expect(test.posts()).toHaveLength(0);
  });

  it('审核回执只关闭编辑页，不把审核ID作为主题ID', async () => {
    const test = await setupReady('linuxdo');
    test.response(async () => new Response('{"success":true,"action":"enqueued","pending_post":{"id":99}}'));
    await test.submit();
    expect(test.closeEditor).toHaveBeenCalledTimes(1);
    expect(test.onPosted).not.toHaveBeenCalled();
    expect(test.runtime.notify).toHaveBeenCalledWith(expect.stringContaining('审核'));
  });

  it.each(['other', 'renewed', 'returned'] as const)(
    'reconciles a completed publication only for its owner after a login change (%s)',
    async (kind) => {
      const test = await setupReady();
      const response = Promise.withResolvers<Response>();
      test.response(() => response.promise);
      const { pending } = await act(() => ({ pending: test.current.submit() }));
      await waitFor(() => expect(test.posts()).toHaveLength(1));
      const base = test.runtime.sessionEpochs;
      if (kind !== 'renewed') {
        await test.switchAccount('other-account', { sessionEpochs: { ...base, nodeseek: base.nodeseek + 1 } });
        await waitFor(() => expect(test.current.draft?.identityKey).toBe('nodeseek:other-account'));
      }
      if (kind !== 'other') {
        await test.rerender({ value: { ...test.runtime, sessionEpochs: { ...base, nodeseek: base.nodeseek + 2 } } });
        await waitFor(() => expect(test.current.draft?.identityKey).toBe(test.identity));
      }
      await actResolveAndWait(response, () => pending, jsonTextResponse({ success: true, redirect: '/post-123-1' }));
      expect((await test.readAttempt())?.status).toBe('posted');
      await waitFor(() => expect(test.current.attempt?.status).not.toBe('sending'));
      if (kind === 'other') expect(test.current.attempt).toBeNull();
      await act(() => test.current.acceptSnapshot(snapshot('切换登录后输入的正文')));
      await test.flush();
      const owner = kind === 'other' ? 'nodeseek:other-account' : test.identity;
      expect((await loadTopicDraft('nodeseek', owner))?.body).toBe('切换登录后输入的正文');
      expectNoCalls({ onPosted: test.onPosted, closeEditor: test.closeEditor });
      expect(test.posts()).toHaveLength(1);
    }
  );

  it('换号后旧页面的本机重试不能清除草稿或再次发送', async () => {
    const test = await setupReady();
    test.response(async () => {
      mockFailNextWrite = true;
      return new Response('{"success":true}');
    });
    await test.submit();
    const retry = test.current.receiptRecovery!.retry;
    const oldDraft = test.current.draft!;
    await test.switchAccount('other-account');
    await waitFor(() => expect(test.current.draft?.identityKey).toBe('nodeseek:other-account'));
    await actAndWait(retry);
    expect(test.current.receiptRecovery).toBeUndefined();
    expect(test.posts()).toHaveLength(1);
    expect((await test.readAttempt())?.status).toBe('unknown');
    expect((await test.loadDraft())?.id).toBe(oldDraft.id);
    expectNoCalls({ closeEditor: test.closeEditor, onPosted: test.onPosted });
  });

  it('同账号重新登录后能重试本机结算，保留尚未同步的正文且不重发或跳转', async () => {
    const test = await setupReady();
    test.response(async () => {
      mockFailNextWrite = true;
      return new Response('{"success":true}');
    });
    let body = readyBody;
    attachEditor(test.current, { requestSnapshot: async () => snapshot(body) });
    await test.submit();
    const epochs = test.runtime.sessionEpochs;
    await test.rerender({ value: { ...test.runtime, sessionEpochs: { ...epochs, nodeseek: epochs.nodeseek + 1 } } });
    body += '新输入的内容';
    jest.spyOn(topicDraftStore, 'saveTopicDraft').mockRejectedValueOnce(new Error('disk full'));
    await actAndWait(() => test.current.receiptRecovery!.retry());
    expect((await test.readAttempt())?.status).toBe('posted');
    expect(test.current.receiptRecovery?.message).toContain('最新草稿');
    expect(test.current.draft?.body).toBe(body);
    expectNoCalls({ onPosted: test.onPosted, closeEditor: test.closeEditor });
    await actAndWait(() => test.current.receiptRecovery!.retry());

    expect((await test.loadDraft())?.body).toBe(body);
    expect((await test.readAttempt())?.status).toBe('posted');
    expect(test.current.receiptRecovery).toBeUndefined();
    expectNoCalls({ onPosted: test.onPosted, closeEditor: test.closeEditor });
    expect(test.posts()).toHaveLength(1);
  });

  it('原站成功后的本机结算失败保留发送门禁，不能再次发布', async () => {
    const test = await setupReady();
    test.response(async () => {
      mockFailNextWrite = true;
      return new Response('{"success":true}');
    });
    await test.submit();
    expect(test.current.receiptRecovery?.message).toContain('发帖成功');
    expect(test.current.receiptRecovery?.message).toContain('本机记录保存失败');
    expect(test.current.attempt?.status).toBe('posted');
    expect((await test.readAttempt())?.status).toBe('unknown');
    expect(test.closeEditor).not.toHaveBeenCalled();
    await test.submit();
    expect(test.posts()).toHaveLength(1);
    expect(await test.loadDraft()).not.toBeNull();
    await test.setActive(false);
    await test.setActive(true);
    mockFailNextWrite = true;
    await actAndWait(() => test.current.receiptRecovery!.retry());
    expect(test.current.receiptRecovery?.message).toContain('发帖成功');
    const retry = test.current.receiptRecovery!.retry;
    await actAndWait(retry);
    await actAndWait(retry);
    expect((await test.readAttempt())?.status).toBe('posted');
    expect(test.current.receiptRecovery).toBeUndefined();
    expect(await test.loadDraft()).toBeNull();
    expect(test.posts()).toHaveLength(1);
    expect(test.closeEditor).toHaveBeenCalledTimes(1);
  });
});
