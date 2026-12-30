import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { act, waitFor } from '@testing-library/react-native';
import { actRejectAndWait, actResolveAndWait, actAndWait } from '../../helpers/actAndWait';
import { focusManager } from '@tanstack/react-query';
import { AppState } from 'react-native';
import { AppDialog } from '@/ui/controls/appDialog';
import { AppDialogHost } from '@/ui/controls/AppDialogHost';
import { render } from '../render';
import { Buffer } from 'node:buffer';
import { clearTopicDraftTables } from './composerSqlite';
import * as draftStore from '@/platform/persistence/topicDrafts';
import * as DocumentPicker from 'expo-document-picker';
import {
  emptyTopicDraft,
  type TopicComposerIntent,
  type TopicDraft,
  type TopicDraftAttachment
} from '@/domain/forum/topicComposer';
import { loadTopicDraft, saveTopicDraft } from '@/platform/persistence/topicDrafts';
import { appQueryClient } from '@/platform/query/serverState';
import { prepareRequestToSend, type Fetcher } from '@/platform/network/request';
import { UNKNOWN_UPLOAD_MESSAGE } from '@/platform/network/uploadOutcome';
import { currentNodeImageApiKeyGeneration } from '@/platform/storage/nodeImageCredentials';
import { loadLinuxDoTopicCreationContext } from '@/sources/linuxdo/topicCreation';
import { loadLinuxDoTopicEditContext } from '@/sources/linuxdo/topicEditing';
import { useTopicComposerController } from '@/features/topic-composer/useTopicComposerController';
import type { TopicComposerRouteRuntimeValue } from '@/features/topic-composer/TopicComposerRouteRuntime';
import { normalizePendingNodeSeekPoll, type ComposerSnapshot } from '@/domain/forum/structuredComposer';
import { composerEditorMessageSchema } from '@/ui/composer/structuredComposerBridge';
import type { StructuredReplyComposerHandle } from '@/ui/composer/StructuredReplyComposer';
import { createTestSiteSessionViewModel } from '../../helpers/accountSessions';
import { createTopicProofTransport } from '../../helpers/topicCreationTransport';
import { createTopicEditTransport } from '../../helpers/topicEditingTransport';
import { mockUploadReceipt, mockYaohuoUploadCapability } from '../../helpers/uploadReceipt';
import {
  captureAlertButton,
  challengeResponse,
  attachEditor,
  composerSnapshot as snapshot,
  createComposerRuntime,
  createTestAttachment,
  expectReadRecovery,
  mockAlertPress,
  renderHookWithQuery,
  setAppFocused
} from './composerTestHelpers';

let mockMissingFiles = false;
const mockDeletedFiles: string[] = [];
const mockCopiedFiles = new Set<string>();
const mockFileSizes = new Map<string, number>();
const mockCopyFailures = new Set<string>();
const mockFileSizeResults = new Map<string, 'zero' | 'unavailable'>();
jest.mock('expo-sqlite', () => require('./composerSqlite').composerSqlite());

function failDraftSave() {
  return jest.spyOn(draftStore, 'saveTopicDraft').mockRejectedValue(new Error('disk unavailable'));
}

jest.mock('expo-file-system', () => {
  const uri = (parts: (string | { uri: string })[]) =>
    parts.map((part) => (typeof part === 'string' ? part : part.uri)).join('/');
  class Directory {
    uri: string;
    constructor(...parts: (string | { uri: string })[]) {
      this.uri = uri(parts);
    }
    create() {}
  }
  class File extends Directory {
    get exists() {
      return !mockMissingFiles && (!this.uri.includes('/attachment-') || mockCopiedFiles.has(this.uri));
    }
    get size() {
      const result = mockFileSizeResults.get(this.uri);
      if (result === 'unavailable') throw new Error('provider does not report size');
      return result === 'zero' ? 0 : (mockFileSizes.get(this.uri) ?? 20);
    }
    copy(target: File) {
      if (mockCopyFailures.has(this.uri)) throw new Error('无法读取此附件');
      mockCopiedFiles.add(target.uri);
      mockFileSizes.set(target.uri, mockFileSizes.get(this.uri) ?? 20);
    }
    delete() {
      mockDeletedFiles.push(this.uri);
    }
    open() {
      return {
        readBytesSync: (length: number) =>
          /\.png$/i.test(this.uri)
            ? Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a).slice(0, length)
            : Uint8Array.from('GIF89a1234567'.slice(0, length), (letter) => letter.charCodeAt(0)),
        close() {}
      };
    }
  }
  return { Directory, File, Paths: { document: 'file:///private', cache: 'file:///cache' } };
});
jest.mock('expo-document-picker', () => ({ getDocumentAsync: jest.fn() }));
jest.mock('@/platform/storage/nodeImageCredentials', () => ({ currentNodeImageApiKeyGeneration: jest.fn() }));
jest.mock('@/platform/media/prepareUploadImage', () => ({
  prepareUploadImage: async (file: unknown) => ({ file, cleanup() {} })
}));

function response(body: string, status = 200) {
  return new Response(new TextEncoder().encode(body), { status });
}
const config = Buffer.from(
  JSON.stringify({ user: { rank: 2 }, allCategory: [{ key: 'tech', cn_text: '技术' }] })
).toString('base64');
const nodeSeekConfigResponse = () => response(`<script>decode('${config}')</script>`);

const imageReceipt = (name: string) => response(JSON.stringify({ url: `https://img.invalid/${name}` }));

function runtimeFor(
  id = '123',
  fetcher?: Fetcher,
  sessionEpochs: TopicComposerRouteRuntimeValue['sessionEpochs'] = { nodeseek: 0, linuxdo: 0, yaohuo: 0 }
): TopicComposerRouteRuntimeValue {
  const wrappedFetcher: Fetcher =
    (fetcher &&
      (async (url, init) => {
        const result = await fetcher(url, init);
        return init?.method === 'POST' && /\/(?:uploads\.json|api\/upload|upload\.php|uploadmt)$/.test(url)
          ? mockUploadReceipt(result, url)
          : result;
      })) ||
    (async (_url, init) => {
      prepareRequestToSend(init);
      return nodeSeekConfigResponse();
    });
  return createComposerRuntime({
    accountId: id,
    fetcher: wrappedFetcher,
    sessionEpochs,
    ensureNodeImageApiKey: async () => 'fixture-key',
    getTopicEditContext: async () => {
      throw new Error('Unexpected edit context request');
    },
    getLinuxDoTopicCreationContext: ({ signal }) =>
      loadLinuxDoTopicCreationContext({
        fetcher: fetcher || (async () => response('{}')),
        userAgent: 'fixture',
        signal
      })
  });
}

function nodeImageRuntime(onUpload: (url: string, init?: RequestInit) => Response | Promise<Response>, id = '123') {
  return runtimeFor(id, async (url, init) => {
    prepareRequestToSend(init);
    return url.includes('api.nodeimage') ? onUpload(url, init) : nodeSeekConfigResponse();
  });
}

function nodeImageTransport(onUpload: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const transport = createTopicProofTransport('success');
  const fetcher: Fetcher = async (url, init) => {
    if (url !== 'https://api.nodeimage.com/api/upload') return transport.fetcher(url, init);
    prepareRequestToSend(init);
    return onUpload(url, init);
  };
  return { transport, runtime: runtimeFor('123', fetcher) };
}
function linuxDoUpload(onUpload: () => Response | Promise<Response>, onCsrf?: () => Response) {
  const transport = createTopicProofTransport('success');
  const upload = jest.fn(onUpload);
  const openAccount = jest.fn<TopicComposerRouteRuntimeValue['openAccount']>();
  const fetcher: Fetcher = (url, init) => {
    prepareRequestToSend(init);
    if (onCsrf && url.endsWith('/session/csrf')) return Promise.resolve(onCsrf());
    if (url.endsWith('/uploads.json') && init?.method === 'POST') return Promise.resolve(upload());
    return transport.fetcher(url, init);
  };
  return { upload, transport, openAccount, fetcher, runtime: { ...runtimeFor('123', fetcher), openAccount } };
}

function tagSearchRuntime(
  onTagSearch: (url: string, init?: RequestInit) => Response | Promise<Response>,
  overrides: Partial<TopicComposerRouteRuntimeValue> = {}
) {
  const transport = createTopicProofTransport('success');
  const fetcher: Fetcher = (url, init) =>
    String(url).includes('/tags/filter/search')
      ? Promise.resolve(onTagSearch(String(url), init))
      : transport.fetcher(url, init);
  return { transport, fetcher, runtime: { ...runtimeFor('123', fetcher), ...overrides } };
}

function readStoredDraft({ source, identityKey }: TopicDraft) {
  return loadTopicDraft(source, identityKey);
}
function storedDraft(id = 'draft-one'): TopicDraft {
  return {
    ...emptyTopicDraft('nodeseek', 'nodeseek:123'),
    id,
    revision: 1,
    title: '保留的标题',
    body: '保留的正文',
    categoryId: 'tech'
  };
}
function storedPollDraft(id: string): TopicDraft {
  return {
    ...storedDraft(id),
    body: '原始 *Markdown* 正文\n\n<!-- wz:nodeseek-poll:poll_keep -->',
    pendingNodeSeekPolls: [
      normalizePendingNodeSeekPoll({
        localId: 'poll_keep',
        title: '保留的投票',
        multiple: false,
        isPublic: true,
        options: ['选项一', '选项二']
      })
    ]
  };
}
function attachment(draft: TopicDraft, id = 'file-one', overrides?: Partial<TopicDraftAttachment>) {
  return createTestAttachment(draft, id, overrides);
}
function pdfAttachment(draft: TopicDraft, id: string, overrides?: Partial<TopicDraftAttachment>) {
  return createTestAttachment(draft, id, { ext: 'pdf', ...overrides });
}
function storedDraftWithAttachment(): TopicDraft {
  const saved = storedDraft();
  saved.attachments = [attachment(saved)];
  return saved;
}
function pickedAsset(
  name: string,
  overrides: Partial<DocumentPicker.DocumentPickerAsset> = {}
): DocumentPicker.DocumentPickerAsset {
  const mimeType = name.endsWith('.mp4')
    ? 'video/mp4'
    : name.endsWith('.mov')
      ? 'video/quicktime'
      : name.endsWith('.gif')
        ? 'image/gif'
        : 'application/octet-stream';
  return { uri: `file:///${name}`, name, mimeType, size: 20, lastModified: 0, ...overrides };
}
const pickedFiles = (...assets: DocumentPicker.DocumentPickerAsset[]): DocumentPicker.DocumentPickerResult => ({
  canceled: false,
  assets
});

const pickDocument = jest.mocked(DocumentPicker.getDocumentAsync);
function holdPicker() {
  const picker = Promise.withResolvers<DocumentPicker.DocumentPickerResult>();
  pickDocument.mockReturnValueOnce(picker.promise);
  return picker;
}

function prepareYaohuoVideoPick(onUpload: () => void) {
  const picker = holdPicker();
  const transport = createTopicProofTransport('success');
  const owner = runtimeFor('123', async (url, init) => {
    if (init?.method === 'POST' && url === 'https://tc.qdqqd.com/uploadmt') {
      prepareRequestToSend(init);
      onUpload();
      return response(JSON.stringify({ data: 'https://proof.invalid/clip.mp4' }));
    }
    return transport.fetcher(url, init);
  });
  const saved = emptyTopicDraft('yaohuo', 'yaohuo:123');
  return { owner, picker, saved };
}

async function mountController(
  runtime: TopicComposerRouteRuntimeValue,
  intent: TopicComposerIntent = { kind: 'create', initialSource: 'nodeseek' },
  active = true
) {
  const { result, rerender, unmount } = await renderHookWithQuery(
    ({
      owner,
      active: isActive = true,
      intent: currentIntent = intent
    }: {
      owner: TopicComposerRouteRuntimeValue;
      active?: boolean;
      intent?: TopicComposerIntent;
    }) =>
      useTopicComposerController({
        runtime: owner,
        intent: currentIntent,
        active: isActive,
        onPosted: () => {},
        isRouteFocused: () => isActive,
        closeEditor: jest.fn()
      }),
    { initialProps: { owner: runtime, active, intent } }
  );
  return {
    rerender,
    unmount,
    get current() {
      return result.current;
    }
  };
}
async function setup(saved = storedDraft(), runtime = runtimeFor()) {
  await saveTopicDraft(saved);
  const hook = await mountController(runtime, { kind: 'create', initialSource: saved.source });
  await waitFor(() => expect(hook.current.context?.source).toBe(saved.source));
  return hook;
}

async function pendingImageDraft() {
  const saved = storedDraftWithAttachment();
  const upload = Promise.withResolvers<Response>();
  const send = jest.fn(() => upload.promise);
  const owner = nodeImageRuntime(send);
  const hook = await setup(saved, owner);
  return { hook, owner, saved, upload, send };
}

type DraftHook = Awaited<ReturnType<typeof mountController>>;

async function withDraftTimers<T>(run: () => Promise<T>) {
  // Mount under the same clock that schedules and cancels the draft's first autosave.
  jest.useFakeTimers({ doNotFake: ['queueMicrotask', 'Date'] });
  try {
    return await run();
  } finally {
    jest.useRealTimers();
  }
}

async function startPick(
  hook: DraftHook,
  kind: 'image' | 'video' | 'attachment',
  insertionOwner: 'panel' | 'editor' = 'panel'
) {
  const { pending } = await act(() => ({ pending: hook.current.pickAttachments(kind, insertionOwner) }));
  await waitFor(() => expect(pickDocument).toHaveBeenCalledTimes(1));
  return { pending };
}

async function startUpload(
  hook: DraftHook,
  files: TopicDraftAttachment[],
  insertionOwner: 'panel' | 'editor' = 'panel'
) {
  return act(() => ({ pending: hook.current.uploadFiles(files, insertionOwner) }));
}

beforeEach(() => {
  pickDocument.mockReset();
  mockMissingFiles = false;
  mockDeletedFiles.length = 0;
  mockCopiedFiles.clear();
  mockFileSizes.clear();
  mockCopyFailures.clear();
  mockFileSizeResults.clear();
  clearTopicDraftTables();
  jest.mocked(currentNodeImageApiKeyGeneration).mockReturnValue(1);
});
afterEach(() => {
  focusManager.setFocused(undefined);
  jest.restoreAllMocks();
});

describe('topic draft lifecycle', () => {
  it('opens the last working create site from All, then prefers the latest edited draft (WRITE-07)', async () => {
    const owner = runtimeFor('123', createTopicProofTransport('success').fetcher);
    await draftStore.saveLastTopicCreationSource('nodeseek');
    const direct = await mountController(owner, { kind: 'create', initialSource: 'yaohuo' });
    await waitFor(() => expect(direct.current.context?.source).toBe('yaohuo'));
    expect(await draftStore.readLastTopicCreationSource()).toBe('yaohuo');
    await actAndWait(() => direct.current.change((value) => ({ ...value, title: '写了一半' })));
    await actAndWait(() => direct.current.leave());
    await direct.unmount();
    const saved = await loadTopicDraft('yaohuo', 'yaohuo:123');
    expect(saved?.title).toBe('写了一半');
    await saveTopicDraft({ ...storedDraft(), updatedAt: saved!.updatedAt - 1 });
    const explicit = await mountController(owner, { kind: 'create', initialSource: 'nodeseek' });
    await waitFor(() => expect(explicit.current.context?.source).toBe('nodeseek'));
    expect(await draftStore.readLastTopicCreationSource()).toBe('nodeseek');
    await explicit.unmount();
    const all = await mountController(owner, { kind: 'create' });
    await waitFor(() => expect(all.current.draft?.title).toBe('写了一半'));
    expect(all.current.source).toBe('yaohuo');
    expect(all.current.draftSites).toMatchObject({ nodeseek: true, yaohuo: true });
  });

  it('ignores disabled, unconfirmed and foreign drafts when opening All (WRITE-07)', async () => {
    const owner = runtimeFor('123', createTopicProofTransport('success').fetcher);
    await draftStore.saveLastTopicCreationSource('linuxdo');
    await saveTopicDraft({ ...storedDraft(), updatedAt: 10 });
    await saveTopicDraft({ ...emptyTopicDraft('linuxdo', 'linuxdo:123'), revision: 1, title: '未核实', updatedAt: 40 });
    await saveTopicDraft({ ...emptyTopicDraft('yaohuo', 'yaohuo:123'), revision: 1, title: '已停用', updatedAt: 50 });
    await saveTopicDraft({ ...emptyTopicDraft('nodeseek', 'nodeseek:456'), revision: 1, title: '他人', updatedAt: 60 });
    const hook = await mountController(
      {
        ...owner,
        enabledSources: ['linuxdo', 'nodeseek'],
        sessions: {
          ...owner.sessions,
          linuxdo: { ...owner.sessions.linuxdo, hasConfirmedAccount: false, identityTrust: 'unknown' }
        }
      },
      { kind: 'create' }
    );
    await waitFor(() => expect(hook.current.draft?.title).toBe('保留的标题'));
    expect(hook.current.draftSites.linuxdo).toBeFalsy();
    await actAndWait(() => hook.current.change((value) => ({ ...value, title: '继续输入' })));
    await hook.rerender({ owner });
    await waitFor(() => expect(hook.current.draftSites.yaohuo).toBe(true));
    expect(hook.current.draft?.title).toBe('继续输入');
  });

  it('keeps the last usable create site after a failed switch (WRITE-07)', async () => {
    const owner = runtimeFor('123', async () => {
      throw new Error('offline');
    });
    await draftStore.saveLastTopicCreationSource('nodeseek');
    const hook = await mountController(owner);
    await waitFor(() => expect(hook.current.draft?.source).toBe('nodeseek'));
    await actAndWait(() => hook.current.switchSource('yaohuo'));
    await waitFor(() => expect(hook.current.contextError).toBeTruthy());
    expect(await draftStore.readLastTopicCreationSource()).toBe('nodeseek');
  });

  it('waits for the selected account before restoring a draft, even on the last site (WRITE-07)', async () => {
    const owner = runtimeFor('123', createTopicProofTransport('success').fetcher);
    await draftStore.saveLastTopicCreationSource('linuxdo');
    await saveTopicDraft({ ...emptyTopicDraft('linuxdo', 'linuxdo:123'), revision: 1, title: '本人可见' });
    const hook = await mountController(
      {
        ...owner,
        sessions: {
          ...owner.sessions,
          linuxdo: { ...owner.sessions.linuxdo, hasConfirmedAccount: false, identityTrust: 'unknown' }
        }
      },
      { kind: 'create' }
    );
    await waitFor(() => expect(hook.current).toMatchObject({ source: 'linuxdo', loading: false }));
    expect(hook.current.draft).toBeNull();
    await hook.rerender({ owner });
    await waitFor(() => expect(hook.current.draft?.title).toBe('本人可见'));
  });

  it('does not prefer a site which denied topic creation (WRITE-07)', async () => {
    const owner = runtimeFor('123', createTopicProofTransport('success').fetcher);
    const read = owner.getLinuxDoTopicCreationContext;
    owner.getLinuxDoTopicCreationContext = async (options) => ({ ...(await read(options)), canCreateTopic: false });
    await draftStore.saveLastTopicCreationSource('nodeseek');
    const hook = await mountController(owner, { kind: 'create', initialSource: 'linuxdo' });
    await waitFor(() => expect(hook.current.context).toMatchObject({ source: 'linuxdo', canCreateTopic: false }));
    expect(await draftStore.readLastTopicCreationSource()).toBe('nodeseek');
  });

  it.each([false, true])(
    'removes published files only if no newer snapshot arrived during cleanup (newer=%s, WRITE-04)',
    async (newer) => {
      const saved = storedDraft();
      const file = attachment(saved, 'photo', { status: 'uploaded', markup: '![图片](https://img.invalid/photo.gif)' });
      saved.attachments = [file];
      const transport = createTopicProofTransport('success');
      const hook = await setup(saved, runtimeFor('123', transport.fetcher));
      const release = Promise.withResolvers<void>();
      const load = draftStore.loadTopicDraft;
      const checkingFiles = Promise.withResolvers<void>();
      jest.spyOn(draftStore, 'loadTopicDraft').mockImplementation(async (...args) => {
        const current = await load(...args);
        if (!current && args[1] === saved.identityKey) {
          checkingFiles.resolve();
          await release.promise;
        }
        return current;
      });
      const latest = '发布后继续输入的正文';
      const { pending } = await act(() => ({ pending: hook.current.submit() }));
      try {
        await checkingFiles.promise;
        if (newer) await act(() => hook.current.acceptSnapshot(snapshot(latest), saved.id));
      } finally {
        await actResolveAndWait(release, () => pending);
      }
      expect(transport.writes).toHaveLength(1);
      expect(mockDeletedFiles).toEqual(newer ? [] : [file.uri]);
      const stored = await readStoredDraft(saved);
      if (newer) expect(stored).toMatchObject({ body: latest, attachments: [file] });
      else expect(stored).toBeNull();
    }
  );

  it('restores the owned copies and retries pending attachments after saving only the title', async () => {
    const transport = createTopicEditTransport('linuxdo', '123');
    const upload = jest.fn();
    const runtime = runtimeFor('123', async (url, init) => {
      if (!url.endsWith('/uploads.json')) return transport.fetcher(url, init);
      prepareRequestToSend(init);
      upload();
      return Response.json({ short_url: 'upload://restored.pdf' });
    });
    runtime.getTopicEditContext = (options) => loadLinuxDoTopicEditContext({ ...options, fetcher: runtime.fetcher });
    const openEditor = () => mountController(runtime, { kind: 'edit', source: 'linuxdo', topicId: '123' });
    let page = await openEditor();
    await waitFor(() => expect(page.current.editContext).toBeTruthy());
    const draft = page.current.draft!;
    const files = (['queued', 'failed'] as const).map((status) => pdfAttachment(draft, 'retry-' + status, { status }));
    await act(() => page.current.change((current) => ({ ...current, title: '只更改原帖标题', attachments: files })));
    await act(() => page.current.submit());
    expect(transport.state.title).toBe('只更改原帖标题');
    expect(mockDeletedFiles).toEqual([]);
    await page.unmount();
    page = await openEditor();
    await waitFor(() => expect(page.current.editContext).toBeTruthy());
    expect(page.current.draft?.attachments).toEqual(files);
    expect(upload).not.toHaveBeenCalled();
    await act(() => page.current.uploadFiles(files, 'editor').then(() => undefined));
    expect(upload).toHaveBeenCalledTimes(2);
    expect((await loadTopicDraft('linuxdo', draft.identityKey, 'edit:123'))?.attachments).toMatchObject([
      { status: 'uploaded', markup: expect.stringContaining('upload://restored.pdf') },
      { status: 'uploaded', markup: expect.stringContaining('upload://restored.pdf') }
    ]);
    expect(mockDeletedFiles).toEqual([]);
  });

  it('keeps an untouched new draft out of SQLite through mode toggle, autosave, flush and discard', async () => {
    await withDraftTimers(async () => {
      const hook = await mountController(runtimeFor());
      await waitFor(() => expect(hook.current.context?.source).toBe('nodeseek'));
      expect(hook.current.saveStatus).toBe('自动保存到本机');
      await act(() => {
        hook.current.acceptSnapshot(snapshot('', { revision: 0, mode: 'source' }));
      });
      await actAndWait(() => jest.advanceTimersByTimeAsync(450));
      await actAndWait(() => hook.current.flush());
      expect(await loadTopicDraft('nodeseek', 'nodeseek:123')).toBeNull();

      mockAlertPress('丢弃');
      await act(async () => hook.current.submit());
      expect(hook.current.errors).toHaveProperty('title');
      await act(async () => hook.current.discard());
      expect(hook.current.errors).toEqual({});
      await actAndWait(() => jest.advanceTimersByTimeAsync(450));
      expect(await loadTopicDraft('nodeseek', 'nodeseek:123')).toBeNull();
    });
  });

  it.each(['normalized', 'synthetic fingerprint collision'])(
    'ignores a replayed poll but saves edits to its options after reopening (%s)',
    async (scenario) => {
      const saved = storedPollDraft('draft-poll');
      const hook = await setup(saved);
      const poll = hook.current.draft!.pendingNodeSeekPolls[0]!;
      const update = (revision: number, value: typeof poll) => {
        const message = composerEditorMessageSchema.parse({
          type: 'SNAPSHOT',
          payload: { snapshot: snapshot(saved.body, { revision, pendingNodeSeekPolls: [value] }) }
        });
        if (message.type !== 'SNAPSHOT') throw new Error('Expected a poll snapshot');
        return act(() => hook.current.acceptSnapshot(message.payload.snapshot, saved.id));
      };
      await update(1, poll);
      expect(hook.current.draft?.revision).toBe(saved.revision);
      const edited = normalizePendingNodeSeekPoll({ ...poll, options: ['选项一', '修改的选项'] });
      if (scenario === 'synthetic fingerprint collision') edited.fingerprint = poll.fingerprint;
      await update(2, edited);
      await actAndWait(() => hook.current.flush());
      expect(await readStoredDraft(saved)).toMatchObject({
        revision: saved.revision + 1,
        body: saved.body,
        pendingNodeSeekPolls: [edited]
      });
    }
  );

  it('persists a mode-only switch on a reopened saved new-topic draft while preserving body, polls, attachments and conflict detection', async () => {
    const saved = storedPollDraft('draft-mode-only');
    saved.updatedAt = 123;
    saved.revision = 3;
    saved.mode = 'rich';
    saved.attachments = [attachment(saved, 'file-keep')];

    const content = {
      id: saved.id,
      body: saved.body,
      pendingNodeSeekPolls: saved.pendingNodeSeekPolls,
      attachments: saved.attachments
    };
    const hook = await withDraftTimers(async () => {
      const page = await setup(saved);
      expect(page.current.saveStatus).toBe('已恢复本机草稿');
      expect(page.current.draft).toMatchObject({ ...content, revision: 3, mode: 'rich' });
      await act(() => {
        page.current.acceptSnapshot(
          snapshot('编辑器归一化后的 **Markdown** 正文', { revision: 0, mode: 'source' }),
          saved.id
        );
      });
      await actAndWait(() => jest.advanceTimersByTimeAsync(450));
      return page;
    });

    const persisted = await loadTopicDraft('nodeseek', 'nodeseek:123');
    const switched = { ...content, revision: 4, mode: 'source' };
    expect(persisted).toMatchObject(switched);
    expect(persisted?.updatedAt).toBe(saved.updatedAt);
    expect(hook.current.saveStatus).toBe('已保存到本机');

    // Reopen and verify persisted mode + intact fields, plus conflict detection against a concurrent writer.
    const peer = await setup(persisted!);
    expect(peer.current.saveStatus).toBe('已恢复本机草稿');
    expect(peer.current.draft).toMatchObject(switched);
    await act(() => {
      peer.current.change((draft) => ({ ...draft, title: '另一页更新后的标题' }));
    });
    await act(async () => expect(await peer.current.leave()).toBe(true));

    await act(() => {
      hook.current.acceptSnapshot(snapshot('不应覆盖正文', { revision: 0, mode: 'rich' }), saved.id);
    });
    const confirmExit = mockAlertPress({ style: 'cancel' });
    await act(async () => expect(await hook.current.leave()).toBe(false));
    expect(confirmExit).toHaveBeenCalledTimes(1);
    expect(hook.current.saveStatus).toContain('其他页面更新');
    expect(await loadTopicDraft('nodeseek', 'nodeseek:123')).toMatchObject({
      ...switched,
      revision: 5,
      title: '另一页更新后的标题'
    });
  });

  it.each(['success', 'failure'] as const)(
    'isolates a late account hydration %s from the current draft',
    async (outcome) => {
      await saveTopicDraft(storedDraft());
      const previous = Promise.withResolvers<void>();
      const read = draftStore.readTopicDraftAndAttempt;
      const entered = Promise.withResolvers<void>();
      jest.spyOn(draftStore, 'readTopicDraftAndAttempt').mockImplementationOnce(async (...args) => {
        const result = await read(...args);
        entered.resolve();
        await previous.promise;
        return result;
      });
      const hook = await mountController(runtimeFor());
      try {
        await entered.promise;
        const oldRetry = hook.current.retryDraft;
        await hook.rerender({ owner: runtimeFor('456') });
        await waitFor(() => expect(hook.current.draft?.identityKey).toBe('nodeseek:456'));
        await act(() => hook.current.change((draft) => ({ ...draft, body: '新账号的正文' })));
        await act(async () => {
          if (outcome === 'success') previous.resolve();
          else previous.reject(new Error('旧账号读取失败'));
          oldRetry();
        });
        expect(hook.current.loading).toBe(false);
        expect(hook.current.error).toBe('');
        expect(hook.current.draft).toMatchObject({ identityKey: 'nodeseek:456', body: '新账号的正文' });
        await actAndWait(() => hook.current.flush());
        expect((await loadTopicDraft('nodeseek', 'nodeseek:456'))?.body).toBe('新账号的正文');
        expect((await loadTopicDraft('nodeseek', 'nodeseek:123'))?.id).toBe('draft-one');
      } finally {
        previous.resolve();
      }
    }
  );

  it('opens the local picker without waiting for upload network preparation', async () => {
    const owner = runtimeFor();
    const hook = await setup(storedDraft(), owner);
    const prepare = jest.fn<() => Promise<void>>().mockRejectedValue(new Error('网络不可用'));
    await hook.rerender({ owner: { ...owner, ensureNetworkProxyReady: prepare } });
    pickDocument.mockResolvedValueOnce({ canceled: true, assets: null });
    await actAndWait(() => hook.current.pickAttachments('image', 'panel'));
    expect(pickDocument).toHaveBeenCalledTimes(1);
    expect(prepare).not.toHaveBeenCalled();
    expect(hook.current.error).toBe('');
  });

  it('opens only one document picker for repeated attachment taps', async () => {
    const picker = Promise.withResolvers<DocumentPicker.DocumentPickerResult>();
    const upload = Promise.withResolvers<Response>();
    const saved = storedDraftWithAttachment();
    let uploads = 0;
    pickDocument.mockClear().mockReturnValue(picker.promise);
    const { runtime } = nodeImageTransport(() => {
      uploads++;
      return upload.promise.then((value) => value.clone());
    });
    const hook = await setup(saved, runtime);
    const actions: Promise<unknown>[] = [];
    try {
      await act(() => {
        actions.push(hook.current.pickAttachments('image', 'panel'));
        actions.push(hook.current.pickAttachments('image', 'panel'));
      });
      await waitFor(() => expect(pickDocument).toHaveBeenCalledTimes(1));
      await act(() => {
        actions.push(hook.current.uploadFiles(saved.attachments, 'editor'));
      });
      await waitFor(() => expect(uploads).toBe(1));
      await actResolveAndWait(picker, () => Promise.all(actions.slice(0, 2)), { canceled: true, assets: null });
      let duplicateResult: 'pending' | 'resolved' | 'rejected' = 'pending';
      await act(() => {
        actions.push(
          hook.current.uploadFiles(saved.attachments, 'editor').then(
            () => {
              duplicateResult = 'resolved';
            },
            () => {
              duplicateResult = 'rejected';
            }
          )
        );
      });
      await waitFor(() => expect(duplicateResult !== 'pending' || uploads > 1).toBe(true));
      expect(uploads).toBe(1);
      expect(duplicateResult).toBe('resolved');
    } finally {
      await act(async () => {
        picker.resolve({ canceled: true, assets: null });
        upload.resolve(imageReceipt('picker-retained.gif'));
        await Promise.allSettled(actions);
      });
      await hook.unmount();
    }
    expect(pickDocument).toHaveBeenCalledTimes(1);
    expect((await readStoredDraft(saved))?.attachments[0]?.status).toBe('uploaded');
  });

  it.each(['nodeseek', 'linuxdo', 'yaohuo'] as const)(
    'keeps completed %s rules on foreground return and refreshes them only on explicit retry or session change',
    async (source) => {
      const transport = createTopicProofTransport('success');
      const fetcher = jest.fn<Fetcher>(transport.fetcher);
      const owner = runtimeFor('123', fetcher);
      const saved = emptyTopicDraft(source, `${source}:123`);
      const hook = await setup(saved, owner);
      await waitFor(() => expect(hook.current.contextLoading).toBe(false));
      const loaded = hook.current.context;
      const calls = fetcher.mock.calls.length;
      await setAppFocused(false);
      await hook.rerender({ owner: { ...owner, appActive: false } });
      await setAppFocused(true);
      await hook.rerender({ owner });
      expect(hook.current.context).toBe(loaded);
      expect(hook.current.contextLoading).toBe(false);
      expect(fetcher).toHaveBeenCalledTimes(calls);
      await act(() => hook.current.reloadContext());
      await waitFor(() => expect(hook.current.contextLoading).toBe(false));
      expect(fetcher.mock.calls.length).toBeGreaterThan(calls);
      const refreshed = fetcher.mock.calls.length;
      await hook.rerender({ owner: runtimeFor('123', fetcher, { ...owner.sessionEpochs, [source]: 1 }) });
      await waitFor(() => expect(hook.current.contextLoading).toBe(false));
      expect(fetcher.mock.calls.length).toBeGreaterThan(refreshed);
    }
  );

  it('treats the current category as a no-op and leaves missing-tag guidance inline after a category change', async () => {
    const transport = createTopicProofTransport('success');
    const owner = runtimeFor('123', transport.fetcher);
    const original = owner.getLinuxDoTopicCreationContext;
    owner.getLinuxDoTopicCreationContext = async (options) => ({
      ...(await original(options)),
      categories: [
        { id: '4', name: '技术' },
        { id: '5', name: '反馈', minimumTags: 2 }
      ]
    });
    const saved = { ...emptyTopicDraft('linuxdo', 'linuxdo:123'), categoryId: '4', body: '正文' };
    const hook = await setup(saved, owner);
    const requestSnapshot = jest.fn(async () => snapshot(saved.body));
    attachEditor(hook.current, { requestSnapshot });
    await actAndWait(() => hook.current.changeCategory('4'));
    expect(requestSnapshot).not.toHaveBeenCalled();
    await actAndWait(() => hook.current.changeCategory('5'));
    expect(requestSnapshot).toHaveBeenCalledTimes(1);
    expect(hook.current.draft?.categoryId).toBe('5');
    expect(hook.current.errors).toEqual({});
  });

  it('captures the outgoing editor only once when switching sites', async () => {
    const transport = createTopicProofTransport('success');
    const saved = storedDraft();
    const hook = await setup(saved, runtimeFor('123', transport.fetcher));
    const pendingSnapshot = Promise.withResolvers<ComposerSnapshot>();
    const requestSnapshot = jest.fn(() => pendingSnapshot.promise);
    attachEditor(hook.current, { requestSnapshot });
    const actions: Promise<unknown>[] = [];
    let switching!: Promise<void>;
    try {
      await act(() => {
        switching = hook.current.switchSource('linuxdo');
        actions.push(switching);
      });
      await waitFor(() => expect(requestSnapshot).toHaveBeenCalledTimes(1));
      let leaveResult: boolean | 'pending' | 'rejected' = 'pending';
      await act(() => {
        actions.push(hook.current.switchSource('yaohuo'));
        actions.push(
          hook.current.leave().then(
            (allow) => {
              leaveResult = allow;
            },
            () => {
              leaveResult = 'rejected';
            }
          )
        );
        actions.push(hook.current.submit());
      });
      await waitFor(() => expect(leaveResult !== 'pending' || requestSnapshot.mock.calls.length > 1).toBe(true));
      expect(requestSnapshot).toHaveBeenCalledTimes(1);
      expect(leaveResult).toBe(false);
      expect(hook.current.source).toBe('nodeseek');
      expect(hook.current.busy).toBe(false);
      expect(transport.writes).toEqual([]);
      await actResolveAndWait(pendingSnapshot, () => switching, snapshot(saved.body));
      await waitFor(() => expect(hook.current.draft?.source).toBe('linuxdo'));
      expect(requestSnapshot).toHaveBeenCalledTimes(1);
      expect((await loadTopicDraft('nodeseek', saved.identityKey))?.body).toBe(saved.body);
    } finally {
      await actResolveAndWait(pendingSnapshot, () => Promise.allSettled(actions), snapshot(saved.body));
    }
  });

  it('retains unresolved upload records when their local copies are missing', async () => {
    const draft = storedDraft();
    draft.attachments = [
      { ...attachment(draft, 'stale'), status: 'uploading' },
      { ...attachment(draft, 'unconfirmed'), status: 'unknown' },
      { ...attachment(draft, 'confirmed'), status: 'uploaded', markup: '![confirmed](https://proof.invalid/a.gif)' }
    ];
    mockMissingFiles = true;
    const hook = await setup(draft);
    expect((await loadTopicDraft(draft.source, draft.identityKey))?.attachments.map((file) => file.status)).toEqual([
      'unknown',
      'unknown',
      'uploaded'
    ]);
    expect(hook.current.draft?.attachments[0]?.error).toContain('本机文件已丢失');
  });

  it('retains all valid picked files and reports the invalid file by name', async () => {
    const saved = emptyTopicDraft('linuxdo', 'linuxdo:123');
    const { upload, transport, runtime } = linuxDoUpload(() => imageReceipt('file.pdf'));
    const hook = await setup(saved, runtime);
    attachEditor(hook.current);
    pickDocument.mockResolvedValueOnce(
      pickedFiles(...['first.pdf', 'invalid.exe', 'last.pdf'].map((name) => pickedAsset(name)))
    );
    await actAndWait(() => hook.current.pickAttachments('attachment', 'panel'));
    expect(hook.current.draft?.attachments.map((file) => file.name)).toEqual(['first.pdf', 'last.pdf']);
    expect(hook.current.error).toContain('invalid.exe');
    expect(upload).toHaveBeenCalledTimes(2);
    expect(transport.writes).toEqual([]);
  });

  it('hands a challenged tag search to dedicated verification and resumes only that read', async () => {
    const tagUrls: string[] = [];
    let blocked = true;
    const openAccount = jest.fn<TopicComposerRouteRuntimeValue['openAccount']>(async () => true);
    const { transport, runtime } = tagSearchRuntime(
      (url) => {
        tagUrls.push(url);
        return blocked
          ? response('<title>Just a moment...</title>', 403)
          : response(JSON.stringify({ results: [{ id: 9, name: 'OpenAI' }] }));
      },
      { openAccount }
    );
    const saved = {
      ...emptyTopicDraft('linuxdo', 'linuxdo:123'),
      categoryId: '4',
      title: '保留的标题',
      body: '保留的正文',
      tags: [{ id: 7, name: '人工智能' }]
    };
    const hook = await setup(saved, runtime);
    const { searching } = await act(() => ({ searching: hook.current.searchTags('open') }));
    await waitFor(() => expect(openAccount).toHaveBeenCalledTimes(1));
    const recovery = expectReadRecovery(openAccount);
    expect(recovery.isCurrent?.()).toBe(true);
    await act(async () => expect(await recovery.resume()).toBe('verification-required'));
    expect(openAccount).toHaveBeenCalledTimes(1);
    blocked = false;
    await act(async () => {
      expect(await recovery.resume()).toBe('completed');
      expect(await searching).toEqual({ tags: [{ id: 9, name: 'OpenAI' }] });
    });
    expect(tagUrls).toHaveLength(3);
    for (const url of tagUrls) {
      expect(new URL(url).searchParams.get('q')).toBe('open');
      expect(new URL(url).searchParams.getAll('selected_tag_ids[]')).toEqual(['7']);
    }
    expect(hook.current.draft).toMatchObject({ title: saved.title, body: saved.body, tags: saved.tags });
    expect(transport.writes).toEqual([]);
  });

  it('removes the previous account draft marker on logout', async () => {
    const owner = runtimeFor('123');
    const hook = await setup(storedDraft(), owner);
    await waitFor(() => expect(hook.current.draftSites.nodeseek).toBe(true));
    const anonymous = createTestSiteSessionViewModel('nodeseek');
    await hook.rerender({ owner: { ...owner, sessions: { ...owner.sessions, nodeseek: anonymous } } });
    await waitFor(() => expect(hook.current.draft).toBeNull());
    expect(hook.current.draftSites.nodeseek).toBeFalsy();
  });

  it.each(['resume', 'switch source'])(
    'keeps creation rule verification scoped to the challenged draft on %s',
    async (action) => {
      const transport = createTopicProofTransport('success');
      let blocked = true;
      const runtime = runtimeFor('123', transport.fetcher);
      const openAccount = jest.fn<TopicComposerRouteRuntimeValue['openAccount']>(async () => true);
      const owner = {
        ...runtime,
        openAccount,
        getLinuxDoTopicCreationContext: async (input: Parameters<typeof runtime.getLinuxDoTopicCreationContext>[0]) => {
          if (blocked)
            throw Object.assign(new Error('linux.do 需要完成 Cloudflare 验证'), {
              verificationRequired: true,
              source: 'linuxdo'
            });
          return runtime.getLinuxDoTopicCreationContext(input);
        }
      };
      const hook = await mountController(owner, { kind: 'create', initialSource: 'linuxdo' });
      await waitFor(() => expect(openAccount).toHaveBeenCalledTimes(1));
      const recovery = expectReadRecovery(openAccount);
      blocked = false;
      if (action === 'switch source') {
        await actAndWait(() => hook.current.switchSource('nodeseek'));
        await waitFor(() => expect(hook.current.context?.source).toBe('nodeseek'));
        expect(recovery.isCurrent()).toBe(false);
        expect(await recovery.resume()).toBe('stale');
        expect(openAccount).toHaveBeenCalledTimes(1);
      } else {
        await act(async () => expect(await recovery.resume()).toBe('completed'));
        await waitFor(() => expect(hook.current.context?.source).toBe('linuxdo'));
      }
      expect(hook.current.contextError).toBe('');
      expect(transport.writes).toEqual([]);
    }
  );

  it.each(['cancel', 'abort', 'account'] as const)(
    'settles a pending tag verification on %s without a late read or write',
    async (action) => {
      let reads = 0;
      let blocked = true;
      const openAccount = jest.fn<TopicComposerRouteRuntimeValue['openAccount']>(async () => true);
      const { transport, fetcher, runtime } = tagSearchRuntime(
        () => {
          reads += 1;
          return blocked ? response('<title>Just a moment...</title>', 403) : response('{"results":[]}');
        },
        { openAccount }
      );
      const hook = await setup({ ...emptyTopicDraft('linuxdo', 'linuxdo:123'), categoryId: '4' }, runtime);
      const abort = new AbortController();
      let searching!: ReturnType<typeof hook.current.searchTags>;
      await act(() => {
        searching = hook.current.searchTags('old', abort.signal);
        void searching.catch(() => undefined);
      });
      await waitFor(() => expect(openAccount).toHaveBeenCalledTimes(1));
      const recovery = expectReadRecovery(openAccount);
      if (action === 'account') await hook.rerender({ owner: { ...runtimeFor('456', fetcher), openAccount } });
      await act(async () => {
        if (action === 'cancel') recovery.cancel!();
        if (action === 'abort') abort.abort();
        expect(await recovery.resume()).toBe('stale');
        if (action === 'cancel') await expect(searching).rejects.toThrow('验证已取消');
        else expect(await searching).toBeUndefined();
      });
      expect(reads).toBe(1);
      expect(transport.writes).toEqual([]);
      if (action === 'cancel') {
        blocked = false;
        await act(async () => expect(await hook.current.searchTags('new')).toEqual({ tags: [] }));
        expect(reads).toBe(2);
      }
    }
  );

  it('reads tags only for an explicit search and includes the current selection once', async () => {
    const transport = createTopicProofTransport('success');
    const tagUrls: string[] = [];
    const fetcher: Fetcher = (url, init) => {
      if (String(url).includes('/tags/filter/search')) tagUrls.push(String(url));
      return transport.fetcher(url, init);
    };
    const hook = await setup(
      { ...emptyTopicDraft('linuxdo', 'linuxdo:123'), categoryId: '4' },
      runtimeFor('123', fetcher)
    );
    expect(tagUrls).toEqual([]);
    await act(async () =>
      hook.current.change((draft) =>
        draft.source === 'linuxdo' ? { ...draft, tags: [{ id: 7, name: '技术' }] } : draft
      )
    );
    expect(tagUrls).toEqual([]);
    await actAndWait(() => hook.current.searchTags('交流'));
    expect(tagUrls).toHaveLength(1);
    const params = new URL(tagUrls[0]).searchParams;
    expect(params.get('q')).toBe('交流');
    expect(params.getAll('selected_tag_ids[]')).toEqual(['7']);
    expect(transport.writes).toEqual([]);
  });

  it('does not send cancelled tag searches or report their late errors', async () => {
    const pending = Promise.withResolvers<Response>();
    let requests = 0;
    const { runtime } = tagSearchRuntime(() => {
      requests += 1;
      return pending.promise;
    });
    const hook = await setup({ ...emptyTopicDraft('linuxdo', 'linuxdo:123'), categoryId: '4' }, runtime);
    const abort = new AbortController();
    abort.abort();
    await actAndWait(() => hook.current.searchTags('取消', abort.signal));
    expect(requests).toBe(0);
    const active = new AbortController();
    const { search } = await act(() => ({ search: hook.current.searchTags('旧查询', active.signal) }));
    await waitFor(() => expect(requests).toBe(1));
    active.abort();
    await actRejectAndWait(pending, () => search, new Error('旧查询连接失败'));
    expect(hook.current.error).toBe('');
  });

  it('restores a draft without reading context in the background and loads rules automatically on foreground entry', async () => {
    const saved = storedDraft();
    await saveTopicDraft(saved);
    const fetcher = jest.fn<Fetcher>(async () => nodeSeekConfigResponse());
    focusManager.setFocused(false);
    const owner = { ...runtimeFor('123', fetcher), appActive: false };
    const hook = await mountController(owner, { kind: 'create', initialSource: saved.source });
    await waitFor(() => expect(hook.current.loading).toBe(false));
    expect(hook.current.draft).toMatchObject({ title: saved.title, body: saved.body });
    expect(fetcher).not.toHaveBeenCalled();
    expect(hook.current.contextError).toBe('');
    await setAppFocused(true);
    await hook.rerender({ owner: { ...owner, appActive: true } });
    await waitFor(() => expect(hook.current.context?.source).toBe('nodeseek'));
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(hook.current.contextError).toBe('');
    expect(hook.current.draft).toMatchObject({ title: saved.title, body: saved.body });
  });

  it('cancels a context read on backgrounding and ignores its late response before reloading in the foreground', async () => {
    const pending = Promise.withResolvers<Response>();
    const fetcher = jest
      .fn<Fetcher>()
      .mockReturnValueOnce(pending.promise)
      .mockImplementation(async () => nodeSeekConfigResponse());
    const owner = runtimeFor('123', fetcher);
    const saved = storedDraft();
    await saveTopicDraft(saved);
    const hook = await mountController(owner, { kind: 'create', initialSource: saved.source });
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    const signal = fetcher.mock.calls[0]![1]?.signal;
    await setAppFocused(false);
    await hook.rerender({ owner: { ...owner, appActive: false } });
    expect(signal?.aborted).toBe(true);
    await act(async () => pending.resolve(response('<html>late invalid response</html>')));
    expect(hook.current.context).toBeNull();
    expect(hook.current.contextError).toBe('');
    expect(hook.current.contextAccountAction).toBeUndefined();
    expect(fetcher).toHaveBeenCalledTimes(1);
    await setAppFocused(true);
    await hook.rerender({ owner });
    await waitFor(() => expect(hook.current.context?.source).toBe('nodeseek'));
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(hook.current.contextError).toBe('');
  });

  it.each([
    ['nodeseek', 'https://api.nodeimage.com/api/upload'],
    ['linuxdo', 'https://linux.do/uploads.json'],
    ['yaohuo', 'https://tc.qdqqd.com/uploadmt']
  ] as const)(
    'uploads a picked %s image without another confirmation even when its provider omits the MIME type',
    async (source, uploadUrl) => {
      const saved = { ...emptyTopicDraft(source, `${source}:123`), revision: 1 };
      const transport = createTopicProofTransport('success');
      let uploads = 0;
      const hook = await setup(
        saved,
        runtimeFor('123', async (url, init) => {
          if (source === 'yaohuo' && init?.method === 'OPTIONS') {
            prepareRequestToSend(init);
            return url === uploadUrl
              ? mockYaohuoUploadCapability(url)
              : mockUploadReceipt(new Response(null, { status: 405 }), url);
          }
          if (init?.method !== 'POST' || url !== uploadUrl) return transport.fetcher(url, init);
          prepareRequestToSend(init);
          uploads++;
          if (source === 'yaohuo') {
            return response(JSON.stringify({ data: 'https://img.invalid/picker.png' }));
          }
          return response(
            JSON.stringify({
              url: 'https://img.invalid/picker.png',
              code: 200,
              data: { url: 'https://img.invalid/picker.png' }
            })
          );
        })
      );
      pickDocument.mockResolvedValueOnce({
        canceled: false,
        assets: [{ uri: 'file:///picker.png', name: 'picker.png', size: 20, lastModified: 0 }]
      });
      const prompt = mockAlertPress('取消');
      await actAndWait(() => hook.current.pickAttachments('image', 'editor'));
      expect(hook.current.error).toBe('');
      expect((await loadTopicDraft(source, saved.identityKey))?.attachments[0]).toMatchObject({
        name: 'picker.png',
        mimeType: 'image/png',
        status: 'uploaded'
      });
      expect(prompt).not.toHaveBeenCalled();
      expect(uploads).toBe(1);
      expect(transport.writes).toEqual([]);
      expect(transport.blockedRequests).toBe(0);
    }
  );

  it.each([
    [422, { success: false, message: '超过本次上传额度' }, '超过本次上传额度', 'queued'],
    [401, { error: '未认证，请先通过NodeSeek授权登录' }, '未认证，请先通过NodeSeek授权登录', 'queued'],
    [422, { error: '超过本次上传额度' }, '超过本次上传额度', 'unknown']
  ] as const)(
    'shows the NodeImage rejection reason for HTTP %i in the draft and upload record (%j, %s, %s)',
    async (status, body, reason, previous) => {
      const saved = emptyTopicDraft('nodeseek', 'nodeseek:123');
      saved.attachments = [attachment(saved, 'file-one', { status: previous })];
      if (previous === 'unknown') mockAlertPress('已核对，重新上传', { once: true });
      const upload = jest.fn(() => response(JSON.stringify(body), status));
      const { runtime } = nodeImageTransport(upload);
      const hook = await setup(saved, runtime);
      await actAndWait(() => hook.current.uploadFiles(saved.attachments, 'editor'));
      expect(upload).toHaveBeenCalledTimes(1);
      const message = previous === 'unknown' ? reason + '\n上次上传结果未知，请先核对，勿重复上传' : reason;
      expect(hook.current.error).toBe(message);
      expect((await loadTopicDraft('nodeseek', saved.identityKey))?.attachments[0]).toMatchObject({
        status: previous === 'unknown' ? 'unknown' : 'failed',
        error: message
      });
      expect(runtime.onSessionExpired).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['linuxdo', 'csrf', 'network', 'failed'],
    ['linuxdo', 'upload', 422, 'failed'],
    ['linuxdo', 'upload', 401, 'unknown'],
    ['linuxdo', 'upload', 'login-404', 'unknown'],
    ['linuxdo', 'upload', 408, 'unknown'],
    ['nodeseek', 'upload', 401, 'unknown'],
    ['yaohuo', 'upload', 401, 'unknown'],
    ['nodeseek', 'upload', 422, 'unknown'],
    ['yaohuo', 'upload', 'network', 'unknown']
  ] as const)('retains %s %s %s as %s without retrying the request', async (source, phase, outcome, expected) => {
    const saved = { ...emptyTopicDraft(source, `${source}:123`), revision: 1 };
    saved.attachments = [
      source === 'linuxdo'
        ? { ...attachment(saved), name: 'notes.pdf', mimeType: 'application/pdf', kind: 'attachment' as const }
        : attachment(saved)
    ];
    const transport = createTopicProofTransport('success');
    const uploads: string[] = [];
    const fetcher: Fetcher = async (url, init) => {
      prepareRequestToSend(init);
      if (source === 'yaohuo' && init?.method === 'OPTIONS') return mockYaohuoUploadCapability(url);
      const upload = init?.method === 'POST';
      if (upload) uploads.push(url);
      if (upload || (phase === 'csrf' && url.endsWith('/session/csrf'))) {
        if (outcome === 'network') throw new Error('connection lost');
        if (outcome === 'login-404') return response('{"errors":["请先登录"]}', 404);
        return response('{"errors":["Upload rejected"],"message":"Upload rejected"}', Number(outcome));
      }
      return transport.fetcher(url, init);
    };
    const runtime = runtimeFor('123', fetcher);
    const hook = await setup(saved, runtime);
    await actAndWait(() => hook.current.uploadFiles(saved.attachments, 'editor'));
    expect(uploads).toHaveLength(phase === 'csrf' ? 0 : 1);
    expect(hook.current.draft?.attachments[0]?.status).toBe(expected);
    expect((await loadTopicDraft(source, saved.identityKey))?.attachments[0]?.status).toBe(expected);
    if (source === 'linuxdo' && outcome === 401) expect(runtime.onSessionExpired).toHaveBeenCalledWith(source, 0);
    else expect(runtime.onSessionExpired).not.toHaveBeenCalled();
    if (outcome === 'login-404') expect(runtime.requestAccountRecheck).toHaveBeenCalledWith(source, 0);
    else expect(runtime.requestAccountRecheck).not.toHaveBeenCalled();
    expect(mockDeletedFiles).toEqual([]);
  });

  it.each([
    ['csrf-403', 'failed', 0],
    ['post-200', 'unknown', 1],
    ['post-200-article', 'unknown', 1]
  ] satisfies [string, TopicDraftAttachment['status'], number][])(
    'classifies the %s attachment response, records %s and sends %i upload POST',
    async (scenario, expectedStatus, expectedPosts) => {
      const saved = { ...emptyTopicDraft('linuxdo', 'linuxdo:123'), revision: 2, categoryId: '4' };
      const preUploaded = pdfAttachment(saved, 'already-done', {
        name: 'already.pdf',
        status: 'uploaded',
        markup: '[already.pdf|attachment](upload://already.pdf)'
      });
      saved.attachments = [
        preUploaded,
        pdfAttachment(saved, 'target-file', { name: 'target.pdf' }),
        pdfAttachment(saved, 'trailing-file', { name: 'trailing.pdf' })
      ];

      const csrf = jest.fn(() =>
        scenario === 'csrf-403' ? challengeResponse('<html>验证</html>') : response('{"csrf":"fixture"}')
      );
      const { upload, openAccount, runtime } = linuxDoUpload(() => {
        if (scenario === 'post-403') return challengeResponse('<html>验证</html>');
        const body =
          scenario === 'post-200'
            ? '<title>Just a moment...</title><h1>Checking your browser</h1>'
            : '<title>Just a moment...</title><article>普通文章</article>';
        return new Response(body, { status: 200, headers: { 'content-type': 'text/html' } });
      }, csrf);
      const hook = await setup(saved, runtime);
      await actAndWait(() => hook.current.uploadFiles(saved.attachments, 'editor'));
      expect(csrf).toHaveBeenCalledTimes(1);
      expect(upload).toHaveBeenCalledTimes(expectedPosts);
      if (scenario === 'post-200-article') expect(openAccount).not.toHaveBeenCalled();
      else {
        expect(openAccount).toHaveBeenCalledTimes(1);
        expect(openAccount).toHaveBeenCalledWith(
          'linuxdo',
          expect.stringContaining('验证'),
          expect.objectContaining({ kind: 'website', isCurrent: expect.any(Function) })
        );
      }
      if (expectedStatus === 'unknown') expect(hook.current.error).toContain('上传结果未知');
      else expect(hook.current.error).toContain('验证');

      const persisted = await loadTopicDraft('linuxdo', saved.identityKey);
      expect(persisted?.attachments.map((file) => [file.id, file.status])).toEqual([
        ['already-done', 'uploaded'],
        ['target-file', expectedStatus],
        ['trailing-file', 'queued']
      ]);
      expect(persisted?.attachments[0]?.markup).toBe(preUploaded.markup);
      expect(hook.current.draft?.attachments).toEqual(persisted?.attachments);
      expect(runtime.onSessionExpired).not.toHaveBeenCalled();
      expect(runtime.requestAccountRecheck).not.toHaveBeenCalled();
      expect(mockDeletedFiles).toEqual([]);
    }
  );

  it.each([
    'invalidated-draft',
    'disabled-source',
    'switched-account',
    'changed-session-epoch',
    'expired-ticket',
    'background-app',
    'inactive-page',
    'unmounted-page'
  ] as const)('does not open verification when a linux.do upload challenge settles after %s', async (invalidation) => {
    const saved = { ...emptyTopicDraft('linuxdo', 'linuxdo:123'), revision: 2, categoryId: '4' };
    saved.attachments = [pdfAttachment(saved, 'inflight-file', { name: 'inflight.pdf' })];
    const uploadResponse = Promise.withResolvers<Response>();
    const { upload, fetcher, openAccount, runtime } = linuxDoUpload(() => uploadResponse.promise);
    let ticketCurrent = true;
    const baseRuntime = { ...runtime, isWritableSessionTicketCurrent: () => ticketCurrent };
    const hook = await setup(saved, baseRuntime);
    try {
      const { pending } = await startUpload(hook, saved.attachments, 'editor');
      await waitFor(() => expect(upload).toHaveBeenCalledTimes(1));

      if (invalidation === 'invalidated-draft') {
        const external = { ...saved, revision: saved.revision + 2, title: '其他页面已更新的草稿' };
        expect(await saveTopicDraft(external, saved.revision + 1)).toBe(true);
      } else if (invalidation === 'disabled-source') {
        await hook.rerender({ owner: { ...baseRuntime, enabledSources: ['nodeseek', 'yaohuo'] } });
      } else if (invalidation === 'switched-account') {
        await hook.rerender({ owner: { ...runtimeFor('456', fetcher), openAccount } });
      } else if (invalidation === 'changed-session-epoch') {
        await hook.rerender({
          owner: { ...baseRuntime, sessionEpochs: { ...baseRuntime.sessionEpochs, linuxdo: 1 } }
        });
      } else if (invalidation === 'expired-ticket') {
        ticketCurrent = false;
      } else if (invalidation === 'background-app') {
        await setAppFocused(false);
        await hook.rerender({ owner: { ...baseRuntime, appActive: false } });
      } else if (invalidation === 'inactive-page') {
        await hook.rerender({ owner: baseRuntime, active: false });
      } else {
        await hook.unmount();
      }

      await actResolveAndWait(uploadResponse, () => pending, challengeResponse('<html>验证</html>'));

      expect(upload).toHaveBeenCalledTimes(1);
      expect(openAccount).not.toHaveBeenCalled();
      if (invalidation === 'switched-account') {
        await waitFor(() => expect(hook.current.draft?.identityKey).toBe('linuxdo:456'));
        expect(hook.current.error).toBe('');
        expect((await loadTopicDraft('linuxdo', 'linuxdo:123'))?.attachments[0]?.status).toBe('unknown');
      }
    } finally {
      uploadResponse.resolve(imageReceipt('cleanup.pdf'));
      if (invalidation !== 'unmounted-page') await hook.unmount();
    }
  });

  it('clears a prior snapshot failure only after a successful flush of the same already-saved revision', async () => {
    const saved = storedDraft();
    const hook = await setup(saved);
    const requestSnapshot = jest
      .fn<() => Promise<ComposerSnapshot>>()
      .mockRejectedValueOnce(new Error('无法取得最新正文，草稿已保留'))
      .mockResolvedValue(snapshot(saved.body));
    attachEditor(hook.current, { requestSnapshot });
    await act(async () => expect(await hook.current.leave()).toBe(false));
    expect(hook.current.saveStatus).toContain('无法取得最新正文');
    await act(async () => expect(await hook.current.leave()).toBe(true));
    expect(hook.current.saveStatus).toBe('已保存到本机');
    expect((await readStoredDraft(saved))?.revision).toBe(saved.revision);
  });

  it('persists confirmed text across a picker without racing the paused editor on resume', async () => {
    const saved = storedDraft();
    const hook = await setup(saved);
    const onAppState = jest.mocked(AppState.addEventListener).mock.calls.findLast(([event]) => event === 'change')![1];
    const requestSnapshot = jest.fn(async () => {
      throw new Error('无法取得最新正文，草稿已保留');
    });
    attachEditor(hook.current, { requestSnapshot });
    await act(() => hook.current.acceptSnapshot(snapshot('最后确认的正文'), saved.id));
    await act(() => onAppState('background'));
    await waitFor(async () => {
      expect((await readStoredDraft(saved))?.body).toBe('最后确认的正文');
    });
    expect(requestSnapshot).not.toHaveBeenCalled();
    await act(() => onAppState('active'));
    expect(requestSnapshot).not.toHaveBeenCalled();
    expect(hook.current.saveStatus).toBe('已保存到本机');
    await act(async () => {
      hook.current.acceptSnapshot(snapshot('最后确认的正文和最后输入的字'), saved.id);
    });
    await waitFor(async () => {
      expect((await readStoredDraft(saved))?.body).toBe('最后确认的正文和最后输入的字');
    });
    await act(() => onAppState('active'));
    expect(requestSnapshot).not.toHaveBeenCalled();
    expect(hook.current.saveStatus).toBe('已保存到本机');
  });

  it('keeps background disk failures visible and refuses leaving until the confirmed draft can be saved', async () => {
    const saved = storedDraft();
    const hook = await setup(saved);
    const onAppState = jest.mocked(AppState.addEventListener).mock.calls.findLast(([event]) => event === 'change')![1];
    const requestSnapshot = jest.fn(async () => snapshot('未落盘的正文'));
    attachEditor(hook.current, { requestSnapshot });
    await act(() => hook.current.acceptSnapshot(snapshot('未落盘的正文'), saved.id));
    failDraftSave();
    await act(() => onAppState('background'));
    await waitFor(() => expect(hook.current.saveStatus).toContain('disk unavailable'));
    expect(requestSnapshot).not.toHaveBeenCalled();
    await act(async () => expect(await hook.current.leave()).toBe(false));
    expect((await readStoredDraft(saved))?.body).toBe(saved.body);
    expect(hook.current.draft?.body).toBe('未落盘的正文');
  });

  it('does not replace the new account save status with an old snapshot rejection', async () => {
    const hook = await setup();
    const previous = Promise.withResolvers<ComposerSnapshot>();
    const requestSnapshot = jest
      .fn<() => Promise<ComposerSnapshot>>()
      .mockReturnValueOnce(previous.promise)
      .mockResolvedValue(snapshot('保留的正文'));
    attachEditor(hook.current, { requestSnapshot });
    const { leaving } = await act(() => ({ leaving: hook.current.leave() }));
    await hook.rerender({ owner: runtimeFor('456') });
    await waitFor(() => expect(hook.current.draft?.identityKey).toBe('nodeseek:456'));
    const status = hook.current.saveStatus;
    await act(async () => {
      previous.reject(new Error('无法取得最新正文，草稿已保留'));
      expect(await leaving).toBe(false);
    });
    expect(hook.current.saveStatus).toBe(status);
  });

  it('automatically retries the optional emoji catalog without losing rules or the draft', async () => {
    const transport = createTopicProofTransport('success');
    const first = Promise.withResolvers<Record<string, string>>();
    const previous = Promise.withResolvers<Record<string, string>>();
    const getEmojiUrls = jest
      .fn<TopicComposerRouteRuntimeValue['getEmojiUrls']>()
      .mockReturnValueOnce(first.promise)
      .mockRejectedValueOnce(new Error('still offline'))
      .mockReturnValueOnce(previous.promise)
      .mockResolvedValue({ heart: 'https://linux.do/recovered-heart.png' });
    const notify = jest.fn();
    const owner = { ...runtimeFor('123', transport.fetcher), getEmojiUrls, notify };
    const saved = { ...emptyTopicDraft('linuxdo', 'linuxdo:123'), revision: 1, body: '保留的草稿' };
    const hook = await setup(saved, owner);
    const rules = hook.current.context;
    await waitFor(() => expect(getEmojiUrls).toHaveBeenCalledTimes(1));
    jest.useFakeTimers();
    try {
      await act(async () => first.reject(new Error('offline')));
      await act(async () => jest.advanceTimersByTimeAsync(1_000));
      expect(getEmojiUrls).toHaveBeenCalledTimes(2);
      await act(async () => jest.advanceTimersByTimeAsync(2_000));
      expect(getEmojiUrls).toHaveBeenCalledTimes(3);
      const previousSignal = getEmojiUrls.mock.calls[2]![0].signal;
      await setAppFocused(false);
      await hook.rerender({ owner: { ...owner, appActive: false } });
      expect(previousSignal?.aborted).toBe(true);
      await act(async () => previous.resolve({ heart: 'https://linux.do/obsolete-heart.png' }));
      await act(async () => jest.advanceTimersByTimeAsync(60_000));
      expect(getEmojiUrls).toHaveBeenCalledTimes(3);
      expect(hook.current.emojiUrls).toEqual({});
      await setAppFocused(true);
      await hook.rerender({ owner });
      await act(async () => jest.advanceTimersByTimeAsync(1));
      expect(hook.current.emojiUrls).toEqual({ heart: 'https://linux.do/recovered-heart.png' });
      await act(async () => jest.advanceTimersByTimeAsync(60_000));
      expect(getEmojiUrls).toHaveBeenCalledTimes(4);
      expect(hook.current.context).toBe(rules);
      expect(hook.current.contextLoading).toBe(false);
      expect(hook.current.draft?.body).toBe(saved.body);
      expect(notify).not.toHaveBeenCalled();
      expect(transport.writes).toEqual([]);
    } finally {
      first.resolve({});
      previous.resolve({});
      await hook.unmount();
      jest.useRealTimers();
    }
  });

  it.each(['identity', 'new document'] as const)('isolates an emoji catalog after a change of %s', async (change) => {
    const transport = createTopicProofTransport('success');
    const previous = Promise.withResolvers<Record<string, string>>();
    const current = Promise.withResolvers<Record<string, string>>();
    const getEmojiUrls = jest
      .fn<TopicComposerRouteRuntimeValue['getEmojiUrls']>()
      .mockReturnValueOnce(previous.promise)
      .mockReturnValue(current.promise);
    const owner = { ...runtimeFor('123', transport.fetcher), getEmojiUrls };
    const saved = { ...emptyTopicDraft('linuxdo', 'linuxdo:123'), revision: 1, body: '旧草稿' };
    const hook = await setup(saved, owner);
    await waitFor(() => expect(getEmojiUrls).toHaveBeenCalledTimes(1));
    const previousSignal = getEmojiUrls.mock.calls[0]![0].signal;
    if (change === 'identity') {
      await hook.rerender({ owner: { ...runtimeFor('456', transport.fetcher), getEmojiUrls } });
    } else {
      mockAlertPress('丢弃');
      await act(async () => hook.current.discard());
    }
    await waitFor(() => expect(getEmojiUrls).toHaveBeenCalledTimes(2));
    expect(previousSignal?.aborted).toBe(true);
    const draft = hook.current.draft;
    expect(draft?.id).not.toBe(saved.id);
    jest.useFakeTimers();
    try {
      await act(async () => previous.resolve({ heart: 'https://linux.do/obsolete-heart.png' }));
      await act(async () => jest.advanceTimersByTimeAsync(60_000));
      expect(getEmojiUrls).toHaveBeenCalledTimes(2);
      expect(hook.current.emojiUrls).toEqual({});
      await act(async () => current.resolve({ heart: 'https://linux.do/current-heart.png' }));
      expect(hook.current.emojiUrls).toEqual({ heart: 'https://linux.do/current-heart.png' });
      expect(hook.current.draft).toEqual(draft);
      expect(transport.writes).toEqual([]);
    } finally {
      previous.resolve({});
      current.resolve({});
      await hook.unmount();
      jest.useRealTimers();
    }
  });

  it('keeps loaded linux.do rules usable when the optional emoji read requires verification', async () => {
    const transport = createTopicProofTransport('success');
    const emojis = Promise.withResolvers<Record<string, string>>();
    const notify = jest.fn();
    const owner = { ...runtimeFor('123', transport.fetcher), getEmojiUrls: () => emojis.promise, notify };
    const saved = { ...emptyTopicDraft('linuxdo', 'linuxdo:123'), revision: 1 };
    const hook = await setup(saved, owner);
    const loaded = hook.current.context;
    expect(hook.current.contextLoading).toBe(false);
    await act(async () =>
      emojis.reject(
        Object.assign(new Error('linux.do 需要完成 Cloudflare 验证'), {
          source: 'linuxdo',
          verificationRequired: true
        })
      )
    );
    await waitFor(() => expect(hook.current.contextLoading).toBe(false));
    expect(hook.current.context).toEqual(loaded);
    expect(hook.current.contextError).toBe('');
    expect(hook.current.contextAccountAction).toBeUndefined();
    expect(notify).not.toHaveBeenCalled();
    expect(transport.writes).toEqual([]);
  });

  it('loads linux.do creation rules through the managed read capability instead of the write transport', async () => {
    const runtime = runtimeFor();
    const loadRules = jest.fn<TopicComposerRouteRuntimeValue['getLinuxDoTopicCreationContext']>(async () => ({
      source: 'linuxdo' as const,
      categories: [{ id: '4', name: '技术', canCreate: true }],
      titleMin: 6,
      titleMax: 255,
      bodyMin: 20,
      bodyMax: 64000,
      maxTags: 8,
      canCreateTag: false,
      postVotingEnabled: false,
      allowedExtensions: ['png'],
      maxImageBytes: 4096 * 1024,
      maxAttachmentBytes: 4096 * 1024,
      canUploadAttachments: true,
      pollCapabilities: { groups: [], canUseStaffResults: false }
    }));
    const native = jest.fn<Fetcher>(async () => response('Cloudflare challenge', 403));
    const hook = await mountController(
      { ...runtime, fetcher: native, getLinuxDoTopicCreationContext: loadRules },
      { kind: 'create', initialSource: 'linuxdo' }
    );
    await waitFor(() => expect(hook.current.context?.source).toBe('linuxdo'));
    expect(loadRules).toHaveBeenCalledTimes(1);
    expect(loadRules).toHaveBeenCalledWith({ source: 'linuxdo', signal: expect.any(AbortSignal) });
    expect(native).not.toHaveBeenCalled();
  });

  it.each([true, false])('offers login only for an authentication error (%s)', async (auth) => {
    const failure = Object.assign(new Error('规则读取受阻'), auth ? { loginRequired: true } : { status: 403 });
    const openAccount = jest.fn<TopicComposerRouteRuntimeValue['openAccount']>();
    const transport = createTopicProofTransport('success');
    const owner = runtimeFor('123', transport.fetcher);
    let blocked = true;
    const runtime = {
      ...owner,
      getLinuxDoTopicCreationContext: (input: Parameters<typeof owner.getLinuxDoTopicCreationContext>[0]) => {
        if (blocked) throw failure;
        return owner.getLinuxDoTopicCreationContext(input);
      },
      openAccount
    };
    const hook = await mountController(runtime, { kind: 'create', initialSource: 'linuxdo' });
    await waitFor(() => expect(hook.current.contextError).toBe('规则读取受阻'));
    expect(hook.current.contextAccountAction).toBe(auth ? 'login' : undefined);
    expect(openAccount).not.toHaveBeenCalled();
    blocked = false;
    await act(() => hook.current.reloadContext());
    expect(hook.current.contextError).toBe('');
    expect(hook.current.contextAccountAction).toBeUndefined();
    await waitFor(() => expect(hook.current.context?.source).toBe('linuxdo'));
    expect(openAccount).not.toHaveBeenCalled();
    expect(transport.writes).toEqual([]);
  });

  it('retains the edited draft and refuses leaving or changing sites when durable save fails', async () => {
    const hook = await setup();
    await act(() => hook.current.change((draft) => ({ ...draft, title: '未保存的新标题' })));
    const failure = failDraftSave();
    await act(async () => {
      expect(await hook.current.leave()).toBe(false);
      await hook.current.switchSource('yaohuo');
    });
    expect(hook.current.source).toBe('nodeseek');
    expect(hook.current.draft?.title).toBe('未保存的新标题');
    expect(hook.current.saveStatus).toContain('保存失败');
    failure.mockRestore();
    await act(async () => expect(await hook.current.leave()).toBe(true));
    expect((await loadTopicDraft('nodeseek', 'nodeseek:123'))?.title).toBe('未保存的新标题');
  });

  it('retains the original account draft after a failed account transition and restores the new account only after retry saves it', async () => {
    const hook = await setup();
    await act(() => hook.current.change((draft) => ({ ...draft, body: '账号 A 的未保存内容' })));
    const failure = failDraftSave();
    await hook.rerender({ owner: runtimeFor('456') });
    await waitFor(() => expect(hook.current.error).toContain('disk unavailable'));
    expect(hook.current.draft?.identityKey).toBe('nodeseek:123');
    await act(() => hook.current.change((draft) => ({ ...draft, body: '不能写入账号 B' })));
    expect(hook.current.draft?.body).toBe('账号 A 的未保存内容');
    failure.mockRestore();
    await act(() => hook.current.retryDraft());
    await waitFor(() => expect(hook.current.draft?.identityKey).toBe('nodeseek:456'));
    expect(hook.current.draft?.body).toBe('');
    expect((await loadTopicDraft('nodeseek', 'nodeseek:123'))?.body).toBe('账号 A 的未保存内容');
  });

  it('preserves both writers until the user explicitly leaves the conflicting editor', async () => {
    const saved = storedDraft();
    const hook = await setup(saved);
    const other = await setup(saved);
    await act(() => other.current.change((draft) => ({ ...draft, title: '其他页面改动' })));
    await act(async () => expect(await other.current.leave()).toBe(true));
    await act(() => {
      hook.current.change((draft) => ({ ...draft, body: '第一次输入' }));
      hook.current.change((draft) => ({ ...draft, body: '第二次输入' }));
    });
    const confirmExit = mockAlertPress({ style: 'cancel' });
    await act(async () => expect(await hook.current.leave()).toBe(false));
    expect(hook.current.draft?.body).toBe('第二次输入');
    expect(hook.current.saveStatus).toContain('其他页面更新');
    expect(confirmExit).toHaveBeenCalledTimes(1);
    confirmExit.mockImplementation((_title, _message, buttons) =>
      buttons?.find((button) => button.text === '放弃本页修改并返回')?.onPress?.()
    );
    await act(async () => expect(await hook.current.leave()).toBe(true));
    expect(await readStoredDraft(saved)).toMatchObject({
      title: '其他页面改动',
      body: saved.body
    });
  });

  it('removes only the selected file when a legacy draft contains the same ID with two extensions', async () => {
    const saved = storedDraft();
    const first = attachment(saved, 'attachment-rs-i-i');
    const second = { ...first, uri: first.uri.replace(/\.gif$/, '.png'), name: 'second.png', mimeType: 'image/png' };
    saved.attachments = [first, second];
    mockCopiedFiles.add(first.uri);
    mockCopiedFiles.add(second.uri);
    const hook = await setup(saved);
    await act(() => hook.current.removeAttachment(first));
    expect((await readStoredDraft(saved))?.attachments).toEqual([second]);
    expect(mockDeletedFiles).toEqual([first.uri]);
  });

  it('persists missing-file recovery with a newer revision and preserves the rest of the draft', async () => {
    const saved = storedDraftWithAttachment();
    mockMissingFiles = true;
    const hook = await setup(saved);
    expect(hook.current.draft?.body).toBe(saved.body);
    const restored = await loadTopicDraft('nodeseek', 'nodeseek:123');
    expect(restored?.revision).toBe(2);
    expect(restored?.attachments[0]).toMatchObject({ status: 'failed', error: '本机附件已丢失或变化，请重新选择文件' });
  });

  it('keeps the draft and all attachment files when discard cannot commit', async () => {
    const saved = storedDraftWithAttachment();
    const hook = await setup(saved);
    mockAlertPress('丢弃');
    jest.spyOn(draftStore, 'discardTopicDraft').mockImplementationOnce(async () => {
      hook.current.acceptSnapshot(snapshot('丢弃前的最后输入'), saved.id);
      throw new Error('disk unavailable');
    });
    await actAndWait(() => hook.current.discard());
    expect(hook.current.draft?.id).toBe(saved.id);
    expect(mockDeletedFiles).toEqual([]);
    await actAndWait(() => hook.current.flush());
    expect(await readStoredDraft(saved)).toMatchObject({
      id: saved.id,
      body: '丢弃前的最后输入',
      attachments: saved.attachments
    });
  });

  it.each([false, true])(
    'keeps the draft after an old discard confirmation following navigation (returned=%s)',
    async (returned) => {
      const saved = storedDraftWithAttachment();
      const owner = runtimeFor();
      const hook = await setup(saved, owner);
      const dialogs = await render(<AppDialogHost />);
      const alert = jest.spyOn(AppDialog, 'show');
      const { discard } = await act(() => ({ discard: hook.current.discard() }));
      expect(dialogs.getByText('丢弃当前草稿')).toBeTruthy();
      const discardAnswer = alert.mock.calls[0]?.[2]?.find((button) => button.text === '丢弃')?.onPress;
      expect(discardAnswer).toBeDefined();
      await hook.rerender({ owner, active: false });
      expect(dialogs.queryByTestId('app-dialog')).toBeNull();
      if (returned) await hook.rerender({ owner, active: true });
      await act(async () => {
        discardAnswer?.();
        await discard;
      });
      expect({
        storedDraftId: (await readStoredDraft(saved))?.id,
        deletedFiles: mockDeletedFiles
      }).toEqual({
        storedDraftId: saved.id,
        deletedFiles: []
      });
    }
  );

  it.each(['queued', 'failed', 'unknown'] as const)(
    'restores the %s attachment for retry when its pre-upload save fails',
    async (status) => {
      const saved = storedDraft();
      saved.attachments = [
        attachment(saved, 'file-one', { status, error: status === 'queued' ? undefined : '原有提示' })
      ];
      const upload = jest.fn(() => imageReceipt('one.gif'));
      const hook = await setup(saved, nodeImageRuntime(upload));
      const send = () => {
        if (status === 'unknown') mockAlertPress('已核对，重新上传', { once: true });
        return actAndWait(() => hook.current.uploadFiles(hook.current.draft!.attachments, 'editor'));
      };
      const failure = failDraftSave();
      await send();
      failure.mockRestore();
      expect(upload).not.toHaveBeenCalled();
      expect(hook.current.draft?.attachments).toEqual(saved.attachments);
      await send();
      expect(upload).toHaveBeenCalledTimes(1);
      expect((await readStoredDraft(saved))?.attachments[0]).toMatchObject({
        status: 'uploaded'
      });
    }
  );

  it('starts one transient placeholder per file before HTTP and durably records each link before replacing it', async () => {
    const begin = Promise.withResolvers<string>();
    const firstUpload = Promise.withResolvers<Response>();
    const saved = storedDraftWithAttachment();
    saved.attachments.push(attachment(saved, 'file-two'));
    let posts = 0;
    const hook = await setup(
      saved,
      nodeImageRuntime(() => (++posts === 1 ? firstUpload.promise : imageReceipt('two.gif')))
    );
    const beginImageUpload = jest
      .fn<() => Promise<string>>()
      .mockReturnValueOnce(begin.promise)
      .mockResolvedValueOnce('second-placeholder');
    const atReplacement: (TopicDraft | null)[] = [];
    const finishImageUpload = jest.fn<StructuredReplyComposerHandle['finishImageUpload']>(async () => {
      atReplacement.push(await readStoredDraft(saved));
    });
    const insertMarkup = jest.fn(async () => {});
    attachEditor(hook.current, { beginImageUpload, finishImageUpload, insertMarkup });
    const { pending } = await startUpload(hook, saved.attachments);
    await waitFor(() => expect(beginImageUpload).toHaveBeenCalledTimes(1));
    expect(posts).toBe(0);
    expect((await readStoredDraft(saved))?.body).toBe(saved.body);
    await act(async () => begin.resolve('first-placeholder'));
    await waitFor(() => expect(posts).toBe(1));
    await actResolveAndWait(firstUpload, () => pending, imageReceipt('one.gif'));
    expect(beginImageUpload).toHaveBeenCalledTimes(2);
    expect(finishImageUpload).toHaveBeenCalledTimes(2);
    expect(finishImageUpload).toHaveBeenNthCalledWith(1, 'first-placeholder', expect.stringContaining('/one.gif'));
    expect(finishImageUpload).toHaveBeenNthCalledWith(2, 'second-placeholder', expect.stringContaining('/two.gif'));
    for (const [index, [, markup]] of finishImageUpload.mock.calls.entries()) {
      expect(atReplacement[index]?.attachments[index]).toMatchObject({ status: 'uploaded', markup });
      expect(atReplacement[index]?.body).toBe(saved.body);
    }
    expect(hook.current.error).toBe('');
    expect(insertMarkup).not.toHaveBeenCalled();
    expect(posts).toBe(2);
  });

  it.each([
    ['panel', false],
    ['panel', true],
    ['editor', false],
    ['editor', true]
  ] as const)(
    'reopens the latest image and text after %s insertion (autosaved before receipt=%s)',
    async (origin, savedFirst) => {
      await withDraftTimers(async () => {
        const { hook, owner, saved, send, upload } = await pendingImageDraft();
        // The panel receives a snapshot before finish resolves. Toolbar snapshots arrive after uploadFiles returns.
        const receiveInsertion = (markup: string) =>
          hook.current.acceptSnapshot(snapshot(`保留的新${markup}正文`, { revision: 2 }), saved.id);
        const finishImageUpload = jest.fn<StructuredReplyComposerHandle['finishImageUpload']>(async (_id, markup) => {
          if (markup) receiveInsertion(markup);
        });
        attachEditor(hook.current, { finishImageUpload });
        const { pending } = await startUpload(hook, saved.attachments, origin);
        await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
        const autosave = () => actAndWait(() => jest.advanceTimersByTimeAsync(450));
        await act(() => hook.current.acceptSnapshot(snapshot('保留的新正文'), saved.id));
        if (savedFirst) await autosave();
        expect((await readStoredDraft(saved))?.body).toBe(savedFirst ? '保留的新正文' : saved.body);

        await actResolveAndWait(upload, () => pending, imageReceipt('retained.gif'));
        const markup = origin === 'editor' ? await pending : finishImageUpload.mock.calls[0]?.[1];
        expect(markup).toContain('/retained.gif');
        expect(finishImageUpload).toHaveBeenCalledTimes(origin === 'panel' ? 1 : 0);
        if (origin === 'editor' && markup) await act(() => receiveInsertion(markup));
        const body = `保留的新${markup}正文`;
        if (origin === 'panel') expect((await readStoredDraft(saved))?.body).toBe(body);
        await autosave();
        const expected = { id: saved.id, body, attachments: [{ status: 'uploaded', markup }] };
        expect(await readStoredDraft(saved)).toMatchObject(expected);
        await hook.unmount();
        appQueryClient.clear();
        const reopened = await mountController(owner);
        await waitFor(() => expect(reopened.current.draft).toMatchObject(expected));
        expect(send).toHaveBeenCalledTimes(1);
        await reopened.unmount();
      });
    }
  );

  it('clears a failed upload placeholder while preserving the local file and unknown receipt', async () => {
    const saved = storedDraftWithAttachment();
    const hook = await setup(
      saved,
      nodeImageRuntime(() => {
        throw new Error('connection lost');
      })
    );
    const finishImageUpload = jest.fn<StructuredReplyComposerHandle['finishImageUpload']>(async () => {});
    attachEditor(hook.current, { finishImageUpload });
    await actAndWait(() => hook.current.uploadFiles(saved.attachments, 'panel'));
    expect(finishImageUpload).toHaveBeenCalledWith('upload-placeholder');
    expect((await readStoredDraft(saved))?.attachments[0]).toMatchObject({
      uri: saved.attachments[0]!.uri,
      status: 'unknown'
    });
    expect(mockDeletedFiles).toEqual([]);
  });

  it('sends no upload when the editor rejects its placeholder and preserves the file for retry', async () => {
    const saved = storedDraftWithAttachment();
    const posts = jest.fn(nodeSeekConfigResponse);
    const hook = await setup(saved, nodeImageRuntime(posts));
    attachEditor(hook.current, {
      beginImageUpload: async () => {
        throw new Error('请先退出预览');
      }
    });
    await actAndWait(() => hook.current.uploadFiles(saved.attachments, 'panel'));
    expect(posts).not.toHaveBeenCalled();
    expect(hook.current.error).toBe('请先退出预览');
    expect((await readStoredDraft(saved))?.attachments[0]).toMatchObject({
      uri: saved.attachments[0]!.uri,
      status: 'failed',
      error: '请先退出预览'
    });
    expect(mockDeletedFiles).toEqual([]);
  });

  it('keeps an uploaded link in the original account when its response arrives after an account switch', async () => {
    const { hook, saved, upload, send } = await pendingImageDraft();
    const oldFinish = jest.fn<StructuredReplyComposerHandle['finishImageUpload']>(async () => {});
    const newFinish = jest.fn(async () => {});
    attachEditor(hook.current, { finishImageUpload: oldFinish });
    const { pending } = await startUpload(hook, saved.attachments);
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    await hook.rerender({ owner: nodeImageRuntime(send, '456') });
    attachEditor(hook.current, { finishImageUpload: newFinish });
    await actResolveAndWait(upload, () => pending, response('{"links":{"direct":"https://img.invalid/one.gif"}}'));
    await waitFor(() => expect(hook.current.draft?.identityKey).toBe('nodeseek:456'));
    expect(hook.current.draft?.attachments).toEqual([]);
    const original = await loadTopicDraft('nodeseek', 'nodeseek:123');
    expect(original?.attachments[0]).toMatchObject({
      status: 'uploaded',
      markup: expect.stringContaining('https://img.invalid/one.gif')
    });
    expect(oldFinish).toHaveBeenCalledWith('upload-placeholder');
    expect(newFinish).not.toHaveBeenCalled();
  });

  it('captures the NodeImage credential generation after key acquisition', async () => {
    let posts = 0;
    const owner = nodeImageRuntime(() => {
      posts++;
      return imageReceipt('new-key.gif');
    });
    owner.ensureNodeImageApiKey = async () => {
      jest.mocked(currentNodeImageApiKeyGeneration).mockReturnValue(2);
      return 'new-key';
    };
    const saved = storedDraftWithAttachment();
    const hook = await setup(saved, owner);
    const beginImageUpload = jest.fn(async () => 'host-upload-placeholder');
    const finishImageUpload = jest.fn(async () => {});
    attachEditor(hook.current, { beginImageUpload, finishImageUpload });
    await actAndWait(() => hook.current.uploadFiles(saved.attachments, 'editor'));
    expect(hook.current.error).toBe('');
    expect(posts).toBe(1);
    expect(hook.current.draft?.attachments[0]?.status).toBe('uploaded');
    expect(beginImageUpload).not.toHaveBeenCalled();
    expect(finishImageUpload).not.toHaveBeenCalled();
  });

  it.each(['leave', 'switch'] as const)(
    'finishes attachment insertion before making the editor read only for %s',
    async (action) => {
      const { hook, saved, upload, send } = await pendingImageDraft();
      let body = saved.body;
      attachEditor(hook.current, {
        requestSnapshot: async () => snapshot(body),
        finishImageUpload: async (_id, markup) => {
          if (!markup) return;
          if (hook.current.traveling) throw new Error('请先退出预览');
          body += '\n' + markup;
        }
      });
      const { pending } = await startUpload(hook, saved.attachments);
      await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
      const waitPrompt = captureAlertButton('等待上传完成');
      const { departure } = await act(() => ({
        departure: action === 'leave' ? hook.current.leave() : hook.current.switchSource('linuxdo')
      }));
      try {
        expect(waitPrompt.press).toBeDefined();
        expect(hook.current.traveling).toBe(false);
        expect(hook.current.change((draft) => ({ ...draft, title: '不应改动' }))).toBe(false);
        await act(async () => {
          waitPrompt.press?.();
          upload.resolve(imageReceipt('wait.gif'));
          await pending;
          if (action === 'leave') expect(await departure).toBe(true);
          else await departure;
        });
        expect(await readStoredDraft(saved)).toMatchObject({
          title: saved.title,
          body: expect.stringContaining('https://img.invalid/wait.gif')
        });
        if (action === 'switch') expect(hook.current.source).toBe('linuxdo');
      } finally {
        await act(async () => {
          waitPrompt.press?.();
          upload.resolve(imageReceipt('wait.gif'));
          await Promise.all([pending, departure]);
        });
      }
    }
  );

  it('makes staying during an upload explicit and preserves a confirmed link when editor insertion fails', async () => {
    const { hook, saved, upload, send } = await pendingImageDraft();
    const finishImageUpload = jest.fn<StructuredReplyComposerHandle['finishImageUpload']>(async () => {
      throw new Error('编辑器未确认上传位置，请重试');
    });
    attachEditor(hook.current, { finishImageUpload });
    const { pending } = await startUpload(hook, saved.attachments);
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    mockAlertPress((buttons) => {
      expect(buttons.map((button) => button.text)).toEqual(['留在此页', '取消剩余上传', '等待上传完成']);
      return buttons[0];
    });
    await act(async () => expect(await hook.current.leave()).toBe(false));
    await actResolveAndWait(upload, () => pending, imageReceipt('retained.gif'));
    expect(finishImageUpload).toHaveBeenCalledTimes(1);
    expect(finishImageUpload).toHaveBeenCalledWith('upload-placeholder', expect.stringContaining('/retained.gif'));
    expect((await loadTopicDraft('nodeseek', saved.identityKey))?.attachments[0]?.status).toBe('uploaded');
    expect(hook.current.error).toContain('附件已上传，可从上传记录再次插入');
  });

  it.each(['known', 'zero', 'unavailable'] as const)(
    'rejects a 24 MiB topic image with %s source size',
    async (sourceSize) => {
      const saved = storedDraft();
      const hook = await setup(saved);
      const uri = 'file:///oversize.gif';
      mockFileSizes.set(uri, 24 * 1024 * 1024);
      if (sourceSize !== 'known') mockFileSizeResults.set(uri, sourceSize);
      pickDocument.mockResolvedValueOnce({
        canceled: false,
        assets: [{ uri, name: 'oversize.gif', mimeType: 'image/gif', lastModified: 0 }]
      });
      await actAndWait(() => hook.current.pickAttachments('image', 'panel'));
      expect(hook.current.error).toContain('图片不能超过 20MB');
      expect((await loadTopicDraft('nodeseek', saved.identityKey))?.attachments).toEqual([]);
      expect(mockCopiedFiles.size).toBe(sourceSize === 'known' ? 0 : 1);
      expect(mockDeletedFiles).toEqual([...mockCopiedFiles]);
    }
  );

  it('uploads the other selected images when copying a single file fails', async () => {
    const saved = storedDraft();
    const hook = await setup(
      saved,
      nodeImageRuntime(() => imageReceipt('retained.gif'))
    );
    mockCopyFailures.add('file:///broken.gif');
    pickDocument.mockResolvedValueOnce(
      pickedFiles(...['first.gif', 'broken.gif', 'last.gif'].map((name) => pickedAsset(name)))
    );

    await actAndWait(() => hook.current.pickAttachments('image', 'editor'));
    expect(
      (await loadTopicDraft('nodeseek', saved.identityKey))?.attachments.map(({ name, status }) => [name, status])
    ).toEqual([
      ['first.gif', 'uploaded'],
      ['last.gif', 'uploaded']
    ]);
    expect(hook.current.error).toContain('broken.gif');
  });

  it.each(['panel', 'toolbar'] as const)('keeps a stored attachment while the %s picker is open', async (origin) => {
    const picker = holdPicker();
    const saved = storedDraft();
    const file = attachment(saved);
    saved.attachments = [file];
    mockCopiedFiles.add(file.uri);
    const hook = await setup(saved);
    const { pending: picking } = await startPick(hook, 'image', origin === 'toolbar' ? 'editor' : 'panel');
    expect(hook.current.isAttachmentUploadInProgress()).toBe(origin === 'panel');

    const alert = mockAlertPress({ style: 'cancel' });
    await act(async () => {
      await hook.current.submit();
      await hook.current.discard();
      await hook.current.removeAttachment(file);
      picker.resolve({ canceled: true, assets: null });
      await picking;
    });
    expect(hook.current.errors).toEqual({});
    expect(alert).not.toHaveBeenCalled();
    expect(hook.current.isAttachmentUploadInProgress()).toBe(false);
    expect((await loadTopicDraft('nodeseek', saved.identityKey))?.attachments).toEqual([file]);
  });

  it('retains picked files without uploading when the app backgrounds before auto-upload starts', async () => {
    const picker = holdPicker();
    const apiKeyGate = Promise.withResolvers<string | null>();
    let requestedApiKey = false;
    let posts = 0;
    const owner = {
      ...runtimeFor('123', async (_url, init) => {
        prepareRequestToSend(init);
        if (init?.method === 'POST') posts++;
        return nodeSeekConfigResponse();
      }),
      ensureNodeImageApiKey: () => {
        requestedApiKey = true;
        return apiKeyGate.promise;
      }
    };
    const prompt = jest.spyOn(AppDialog, 'show');
    const saved = storedDraft();
    const hook = await setup(saved, owner);
    const { pending } = await startPick(hook, 'image');
    await act(async () => picker.resolve(pickedFiles(pickedAsset('picker.gif'))));
    await waitFor(() => expect(requestedApiKey).toBe(true));
    await setAppFocused(false);
    await hook.rerender({ owner: { ...owner, appActive: false } });
    await actResolveAndWait(apiKeyGate, () => pending, 'fixture-key');
    expect(hook.current.draft?.attachments).toHaveLength(1);
    expect((await loadTopicDraft('nodeseek', saved.identityKey))?.attachments[0]).toMatchObject({
      name: 'picker.gif',
      status: 'queued'
    });
    expect(prompt).not.toHaveBeenCalled();
    expect(posts).toBe(0);
    expect(hook.current.error).toBe('');
    await setAppFocused(true);
    await hook.rerender({ owner });
    expect(hook.current.draft?.attachments).toHaveLength(1);
  });

  it('releases the picker copy after the draft stores its own attachment', async () => {
    const saved = storedDraft();
    const hook = await setup(saved, runtimeFor('123'));
    const uri = 'file:///cache/DocumentPicker/12345678-1234-1234-1234-123456789abc.gif';
    pickDocument.mockResolvedValueOnce(pickedFiles(pickedAsset('picker.gif', { uri })));
    await actAndWait(() => hook.current.pickAttachments('image', 'panel'));
    expect(mockCopiedFiles.size).toBe(1);
    expect(mockDeletedFiles).toContain(uri);
    expect(mockDeletedFiles).not.toContain([...mockCopiedFiles][0]);
  });

  it('rejects picked files when the writable ticket expires even before the foreground commit', async () => {
    const picker = holdPicker();
    const owner = runtimeFor();
    const hook = await setup(storedDraft(), owner);
    const prompt = jest.spyOn(AppDialog, 'show');
    const { pending } = await startPick(hook, 'image');
    await hook.rerender({ owner: { ...owner, appActive: false, isWritableSessionTicketCurrent: () => false } });
    await actResolveAndWait(picker, () => pending, pickedFiles(pickedAsset('picker.gif')));
    expect(hook.current.draft?.attachments).toEqual([]);
    expect(prompt).not.toHaveBeenCalled();
    expect(hook.current.error).toBe('站点或账号已变化，请重新确认后重试');
  });

  it('ignores a picker result returned after its account was replaced', async () => {
    const picker = holdPicker();
    const hook = await setup();
    const { pending } = await startPick(hook, 'image');
    await hook.rerender({ owner: runtimeFor('456') });
    await waitFor(() => expect(hook.current.draft?.identityKey).toBe('nodeseek:456'));
    await actResolveAndWait(picker, () => pending, pickedFiles(pickedAsset('picker.gif')));
    expect(hook.current.draft?.attachments).toEqual([]);
    expect(hook.current.error).toBe('');
  });

  it('requires remote review before discarding an unresolved upload and preserves a pre-dispatch retry error', async () => {
    const saved = storedDraft();
    saved.attachments = [attachment(saved, 'file-one', { status: 'unknown' })];
    const hook = await setup(saved);
    attachEditor(hook.current, {
      beginImageUpload: async () => {
        throw new Error('编辑器不可用');
      }
    });
    const alerts = jest.spyOn(AppDialog, 'show').mockImplementation((title, _message, buttons) => {
      const button =
        title === '丢弃当前草稿'
          ? buttons?.find((b) => b.style === 'cancel')
          : buttons?.find((b) => b.text === '已核对，重新上传');
      button?.onPress?.();
    });
    await actAndWait(() => hook.current.discard());
    expect(alerts.mock.calls[0]?.[1]).toContain('核对');
    await actAndWait(() => hook.current.uploadFiles(saved.attachments, 'panel'));
    expect(hook.current.error).toContain('编辑器不可用');
    expect((await loadTopicDraft('nodeseek', saved.identityKey))?.attachments[0]).toMatchObject({
      status: 'unknown',
      error: expect.stringContaining('上次上传结果未知')
    });
  });

  it('does not stack a navigation alert while confirming an upload retry', async () => {
    const saved = storedDraft();
    saved.attachments = [attachment(saved, 'file-one', { status: 'unknown' })];
    const hook = await setup(saved);
    const alerts = jest.spyOn(AppDialog, 'show').mockImplementation((title, _message, buttons) => {
      if (title !== '核对上次上传结果') buttons?.find((button) => button.style === 'cancel')?.onPress?.();
    });
    const { pending } = await startUpload(hook, saved.attachments, 'editor');
    await act(async () => expect(await hook.current.leave()).toBe(false));
    expect(alerts.mock.calls.map(([title]) => title)).toEqual(['核对上次上传结果']);
    await act(async () => {
      alerts.mock.calls[0]?.[2]?.find((button) => button.style === 'cancel')?.onPress?.();
      await pending;
    });
  });

  it('drops the video confirmation after leaving the draft and ignores its late button', async () => {
    const saved = emptyTopicDraft('yaohuo', 'yaohuo:123');
    const transport = createTopicProofTransport('success');
    const owner = runtimeFor('123', transport.fetcher);
    const hook = await setup(saved, owner);
    const dialogs = await render(<AppDialogHost />);
    const prompt = jest.spyOn(AppDialog, 'show');
    pickDocument.mockResolvedValueOnce(pickedFiles(pickedAsset('clip.mov')));
    const { picking } = await act(() => ({ picking: hook.current.pickAttachments('video', 'panel') }));
    expect(await dialogs.findByText('确认视频格式')).toBeTruthy();
    const confirm = prompt.mock.calls[0]?.[2]?.find((button) => button.text === '继续上传')?.onPress;
    if (!confirm) throw new Error('Missing continue-upload action');
    await hook.rerender({ owner, active: false });
    await waitFor(() => expect(hook.current.attachmentPhase).toBe('idle'));
    expect(dialogs.queryByText('确认视频格式')).toBeNull();
    await hook.rerender({ owner, active: true });
    await act(async () => {
      confirm();
      await picking;
    });
    expect(hook.current.draft?.attachments).toEqual([]);
    expect(transport.writes).toEqual([]);
    expect(transport.blockedRequests).toBe(0);
    expect(mockCopiedFiles.size).toBe(0);
  });

  it.each(['leave', 'switch'] as const)(
    'ignores a stale %s confirmation after leaving and returning to the route',
    async (action) => {
      const { hook, owner, saved, upload, send } = await pendingImageDraft();
      const { pending } = await startUpload(hook, saved.attachments, 'editor');
      await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
      const dialogs = await render(<AppDialogHost />);
      const prompt = jest.spyOn(AppDialog, 'show');
      const { travel } = await act(() => ({
        travel: action === 'switch' ? hook.current.switchSource('linuxdo') : hook.current.leave()
      }));
      const cancel = prompt.mock.calls[0]?.[2]?.find((button) => button.text === '取消剩余上传')?.onPress;
      expect(cancel).toBeDefined();
      expect(dialogs.getByText('上传尚未结束')).toBeTruthy();
      await hook.rerender({ owner, active: false });
      expect(dialogs.queryByTestId('app-dialog')).toBeNull();
      await hook.rerender({ owner, active: true });
      await act(async () => {
        cancel?.();
        upload.resolve(imageReceipt('confirmed.gif'));
        await pending;
        await travel;
      });
      expect((await loadTopicDraft('nodeseek', saved.identityKey))?.attachments[0]?.status).toBe('unknown');
      expect(hook.current.source).toBe('nodeseek');
      if (action === 'leave') expect(await travel).toBe(false);
    }
  );

  it('retains earlier uploaded files and marks a dispatched canceled upload unknown before allowing leave', async () => {
    const waiting = Promise.withResolvers<Response>();
    let posts = 0;
    const saved = storedDraftWithAttachment();
    saved.attachments.push(attachment(saved, 'file-two'));
    const hook = await setup(
      saved,
      nodeImageRuntime(() => (++posts === 1 ? imageReceipt('first.gif') : waiting.promise))
    );
    const { pending } = await startUpload(hook, saved.attachments, 'editor');
    await waitFor(() => expect(posts).toBe(2));
    mockAlertPress('取消剩余上传');
    await act(async () => {
      expect(await hook.current.leave()).toBe(true);
      await pending;
    });
    expect((await loadTopicDraft('nodeseek', saved.identityKey))?.attachments.map((file) => file.status)).toEqual([
      'uploaded',
      'unknown'
    ]);
    waiting.resolve(imageReceipt('late.gif'));
    mockAlertPress('取消');
    await actAndWait(() => hook.current.uploadFiles([hook.current.draft!.attachments[1]], 'editor'));
    expect(posts).toBe(2);
  });

  it('settles 20 repeated picker and upload cancellation/retry cycles without losing receipts or retaining files', async () => {
    const saved = storedDraft();
    const responses: (Response | Promise<Response>)[] = [];
    const requests: Promise<Response>[] = [];
    const signals: AbortSignal[] = [];
    const held = new Set<PromiseWithResolvers<Response>>();
    const pickers = new Set<PromiseWithResolvers<DocumentPicker.DocumentPickerResult>>();
    const actions: Promise<unknown>[] = [];
    let active = 0;
    let peak = 0;
    const { transport, runtime } = nodeImageTransport((_url, init) => {
      signals.push(init!.signal!);
      const result = responses.shift();
      const request = (async () => {
        peak = Math.max(peak, ++active);
        try {
          if (!result) throw new Error('Unexpected upload in pressure fixture');
          return await result;
        } finally {
          active--;
        }
      })();
      requests.push(request);
      return request;
    });
    const hook = await setup(saved, runtime);
    attachEditor(hook.current);
    let choice = '取消剩余上传';
    const alerts = mockAlertPress((buttons) => {
      const selected = buttons.find((button) => button.text === choice);
      expect(selected).toBeDefined();
      return selected;
    });
    const success = (cycle: number, name: string) =>
      response(JSON.stringify({ url: `https://img.invalid/${cycle}-${name}.gif` }));
    try {
      for (let cycle = 0; cycle < 20; cycle++) {
        const canceledPicker = Promise.withResolvers<DocumentPicker.DocumentPickerResult>();
        pickers.add(canceledPicker);
        pickDocument.mockReturnValueOnce(canceledPicker.promise);
        let selecting: Promise<unknown>[] = [];
        await act(() => {
          selecting = Array.from({ length: 20 }, () => hook.current.pickAttachments('image', 'editor'));
          actions.push(...selecting);
        });
        await waitFor(() => expect(pickDocument).toHaveBeenCalledTimes(cycle * 2 + 1));
        await actResolveAndWait(canceledPicker, () => Promise.all(selecting), { canceled: true, assets: null });
        pickers.delete(canceledPicker);
        expect(hook.current.draft?.attachments).toEqual([]);
        expect(requests).toHaveLength(cycle * 5);

        const canceledUpload = Promise.withResolvers<Response>();
        held.add(canceledUpload);
        responses.push(success(cycle, 'first'), canceledUpload.promise);
        pickDocument.mockResolvedValueOnce(
          pickedFiles(
            ...[0, 1, 2].map((index) =>
              pickedAsset(`picked-${index}.gif`, { uri: `file:///picked-${cycle}-${index}.gif` })
            )
          )
        );
        await act(() => {
          selecting = Array.from({ length: 20 }, () => hook.current.pickAttachments('image', 'editor'));
          actions.push(...selecting);
        });
        await waitFor(() => expect(requests).toHaveLength(cycle * 5 + 2));
        expect(pickDocument).toHaveBeenCalledTimes(cycle * 2 + 2);
        expect(active).toBe(1);
        choice = '取消剩余上传';
        await act(async () => {
          expect(await hook.current.leave()).toBe(true);
          await Promise.all(selecting);
        });
        expect(signals.at(-1)?.aborted).toBe(true);
        const canceled = await readStoredDraft(saved);
        expect(canceled?.attachments.map((file) => file.status)).toEqual(['uploaded', 'unknown', 'queued']);
        await actResolveAndWait(canceledUpload, () => Promise.all(requests), success(cycle, 'late'));
        held.delete(canceledUpload);
        expect(await readStoredDraft(saved)).toEqual(canceled);
        expect(active).toBe(0);

        choice = '取消';
        await actAndWait(() => hook.current.uploadFiles(hook.current.draft!.attachments, 'editor'));
        expect(requests).toHaveLength(cycle * 5 + 2);
        choice = '已核对，重新上传';
        responses.push(response('{"message":"Synthetic rejected upload"}', 422));
        await actAndWait(() => hook.current.uploadFiles(hook.current.draft!.attachments, 'editor'));
        expect(requests).toHaveLength(cycle * 5 + 3);
        expect((await readStoredDraft(saved))?.attachments.map((file) => file.status)).toEqual([
          'uploaded',
          'unknown',
          'queued'
        ]);

        const recovering = Promise.withResolvers<Response>();
        held.add(recovering);
        responses.push(recovering.promise, success(cycle, 'third'));
        let retries: Promise<unknown>[] = [];
        await act(() => {
          retries = Array.from({ length: 20 }, () =>
            hook.current.uploadFiles(hook.current.draft!.attachments, 'editor')
          );
          actions.push(...retries);
        });
        await waitFor(() => expect(requests).toHaveLength(cycle * 5 + 4));
        expect(active).toBe(1);
        await actResolveAndWait(recovering, () => Promise.all(retries), success(cycle, 'second'));
        held.delete(recovering);
        expect(requests).toHaveLength(cycle * 5 + 5);
        const complete = await readStoredDraft(saved);
        expect(complete?.body).toBe(saved.body);
        expect(complete?.attachments.map((file) => file.status)).toEqual(['uploaded', 'uploaded', 'uploaded']);
        for (const [index, name] of ['first', 'second', 'third'].entries())
          expect(complete?.attachments[index]?.markup).toContain(`/${cycle}-${name}.gif`);
        expect(hook.current.attachmentPhase).toBe('idle');
        expect(hook.current.error).toBe('');
        await act(async () => {
          for (const file of complete!.attachments) await hook.current.removeAttachment(file);
        });
        expect((await readStoredDraft(saved))?.attachments).toEqual([]);
        expect(mockDeletedFiles).toHaveLength((cycle + 1) * 3);
        expect(new Set(mockDeletedFiles)).toEqual(mockCopiedFiles);
        expect(active).toBe(0);
      }
      expect(peak).toBe(1); // The production queue awaits each file before dispatching the next one.
      expect(alerts).toHaveBeenCalledTimes(80);
      expect(mockCopiedFiles.size).toBe(60);
      expect(responses).toEqual([]);
      expect(transport.blockedRequests).toBe(0);
    } finally {
      await hook.unmount();
      await act(async () => {
        for (const picker of pickers) picker.resolve({ canceled: true, assets: null });
        for (const item of held) item.resolve(success(99, 'cleanup'));
        await Promise.allSettled([...actions, ...requests]);
      });
    }
  }, 40_000);

  it('retains an attachment when its draft rejects removal after the account changes', async () => {
    const saved = storedDraft();
    const file = attachment(saved, 'file-one', { status: 'unknown' });
    saved.attachments = [file];
    const runtime = runtimeFor();
    const hook = await setup(saved, runtime);
    const removalPrompt = captureAlertButton('已核对，移除记录');
    const { removal } = await act(() => ({ removal: hook.current.removeAttachment(file) }));
    expect(removalPrompt.press).toBeDefined();
    await act(async () => {
      Object.assign(runtime.sessions, { nodeseek: runtimeFor('456').sessions.nodeseek });
      removalPrompt.press?.();
      await removal;
    });
    expect(mockDeletedFiles).not.toContain(file.uri);
    expect((await loadTopicDraft('nodeseek', saved.identityKey))?.attachments).toContainEqual(file);
  });

  it('does not delete an attachment file while removing its durable reference fails', async () => {
    const saved = storedDraftWithAttachment();
    const hook = await setup(saved);
    failDraftSave();
    await actAndWait(() => hook.current.removeAttachment(saved.attachments[0]));
    expect(mockDeletedFiles).toEqual([]);
    expect((await loadTopicDraft('nodeseek', saved.identityKey))?.attachments).toHaveLength(1);
    await act(async () => expect(await hook.current.leave()).toBe(false));
  });

  it.each([
    { when: 'focusManager resumes before React commits appActive', resumedFirst: false },
    { when: 'a lagged appActive=false commits after focusManager resumes', resumedFirst: true }
  ])('completes a Yaohuo video pick when $when', async ({ resumedFirst }) => {
    const upload = jest.fn();
    const { owner, picker, saved } = prepareYaohuoVideoPick(upload);
    const hook = await setup(saved, owner);
    const { pending } = await startPick(hook, 'video', 'editor');
    const video = pickedFiles(pickedAsset('clip.mp4', { size: 128 }));
    if (resumedFirst) {
      await act(() => {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
      });
    } else await setAppFocused(false);
    await hook.rerender({ owner: { ...owner, appActive: false } });
    if (!resumedFirst) {
      await act(async () => picker.resolve(video));
      expect(upload).not.toHaveBeenCalled();
      expect(hook.current.draft?.attachments).toEqual([]);
    }
    const markup = await act(async () => {
      if (resumedFirst) picker.resolve(video);
      else focusManager.setFocused(true);
      return await pending;
    });
    expect(upload).toHaveBeenCalledTimes(1);
    expect(markup).toBe('[movie]https://proof.invalid/clip.mp4[/movie]');
    expect(hook.current.error).toBe('');
    const expectedVideo = {
      name: 'clip.mp4',
      kind: 'video',
      status: 'uploaded',
      markup: '[movie]https://proof.invalid/clip.mp4[/movie]'
    };
    expect(hook.current.draft?.attachments).toHaveLength(1);
    expect(hook.current.draft?.attachments[0]).toMatchObject(expectedVideo);
    expect((await loadTopicDraft('yaohuo', saved.identityKey))?.attachments[0]).toMatchObject(expectedVideo);
    await hook.rerender({ owner });
    expect(hook.current.draft?.attachments[0]?.status).toBe('uploaded');
    expect(upload).toHaveBeenCalledTimes(1);
  });

  it('does not add or upload a Yaohuo video when the app remains in background', async () => {
    const upload = jest.fn();
    const { owner, picker, saved } = prepareYaohuoVideoPick(upload);
    const hook = await setup(saved, owner);
    jest.useFakeTimers();
    try {
      const { pending } = await startPick(hook, 'video', 'editor');
      await setAppFocused(false);
      await act(async () => {
        picker.resolve(pickedFiles(pickedAsset('clip.mp4', { size: 128 })));
        await jest.advanceTimersByTimeAsync(5_000);
        await pending;
      });
      expect(upload).not.toHaveBeenCalled();
      expect(hook.current.draft?.attachments).toEqual([]);
      expect((await loadTopicDraft('yaohuo', saved.identityKey))?.attachments).toEqual([]);
      expect(hook.current.error).toBe('');
      expect(hook.current.attachmentPhase).toBe('idle');
    } finally {
      await hook.unmount();
      jest.useRealTimers();
    }
  });

  it('offers verification for a picked attachment challenged after returning to the same draft', async () => {
    const picker = holdPicker();
    const saved = { ...emptyTopicDraft('linuxdo', 'linuxdo:123'), revision: 2, categoryId: '4' };
    const { upload, openAccount, runtime } = linuxDoUpload(() => challengeResponse('<html>验证</html>'));
    const hook = await setup(saved, runtime);
    const { pending } = await startPick(hook, 'image', 'editor');
    await setAppFocused(false);
    await hook.rerender({ owner: { ...runtime, appActive: false } });
    await act(async () => picker.resolve(pickedFiles(pickedAsset('picker.png', { mimeType: 'image/png' }))));
    await hook.rerender({ owner: runtime });
    await act(async () => {
      focusManager.setFocused(true);
      await pending;
    });
    expect(hook.current.error).toContain('上传结果未知');
    expect(upload).toHaveBeenCalledTimes(1);
    expect(hook.current.draft?.attachments[0]?.status).toBe('unknown');
    expect(openAccount).toHaveBeenCalledTimes(1);
    expect(openAccount).toHaveBeenCalledWith(
      'linuxdo',
      expect.stringContaining('验证'),
      expect.objectContaining({ kind: 'website' })
    );
  });

  it('auto-uploads a picked image when focusManager resumes before React commits appActive', async () => {
    const picker = holdPicker();
    let uploads = 0;
    const owner = nodeImageRuntime(() => {
      uploads++;
      return imageReceipt('resumed.gif');
    });
    const saved = storedDraft();
    const hook = await setup(saved, owner);
    const { pending } = await startPick(hook, 'image', 'editor');
    await setAppFocused(false);
    await hook.rerender({ owner: { ...owner, appActive: false } });
    await act(async () => picker.resolve(pickedFiles(pickedAsset('picker.gif'))));
    expect(uploads).toBe(0);
    let markup: string | undefined | void;
    await act(async () => {
      focusManager.setFocused(true);
      markup = await pending;
    });
    expect(uploads).toBe(1);
    expect(markup).toContain('https://img.invalid/resumed.gif');
    expect(hook.current.error).toBe('');
    expect((await loadTopicDraft('nodeseek', saved.identityKey))?.attachments[0]).toMatchObject({
      name: 'picker.gif',
      status: 'uploaded'
    });
    await hook.rerender({ owner });
    expect(hook.current.error).toBe('');
  });

  it('drops a retry from the previous visit without blocking future uploads', async () => {
    const saved = storedDraftWithAttachment();
    const request = jest.fn(nodeSeekConfigResponse);
    const owner = nodeImageRuntime(request);
    const hook = await setup(saved, owner);
    const retry = hook.current.uploadFiles;
    await hook.rerender({ owner, active: false });
    await hook.rerender({ owner, active: true });
    await waitFor(() => expect(hook.current.context?.source).toBe('nodeseek'));
    expect(hook.current.draft?.id).toBe(saved.id);
    await actAndWait(() => retry(saved.attachments, 'panel'));
    expect(hook.current.attachmentPhase).toBe('idle');
    expect(hook.current.isAttachmentUploadInProgress()).toBe(false);
    expect(request).not.toHaveBeenCalled();
    await actAndWait(() => hook.current.uploadFiles(saved.attachments, 'editor'));
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('stays silent when uploadFiles is blurred or canceled during pre-upload setup', async () => {
    const sessionGate = Promise.withResolvers<{ source: 'nodeseek'; identityKey: string; sessionEpoch: number }>();
    const posts = jest.fn(nodeSeekConfigResponse);
    const owner = nodeImageRuntime(posts);
    const saved = storedDraftWithAttachment();
    const hook = await setup(saved, owner);
    const blurredOwner = { ...owner, ensureWritableSession: async () => sessionGate.promise };
    await hook.rerender({ owner: blurredOwner });

    let { pending } = await startUpload(hook, saved.attachments, 'editor');
    await hook.rerender({ owner: blurredOwner, active: false });
    await actResolveAndWait(sessionGate, () => pending, {
      source: 'nodeseek',
      identityKey: 'nodeseek:123',
      sessionEpoch: 0
    });
    expect(posts).not.toHaveBeenCalled();
    expect(hook.current.error).toBe('');
    expect(hook.current.draft?.attachments[0]?.status).toBe('queued');

    const keyGate = Promise.withResolvers<string | null>();
    const canceledOwner = { ...owner, ensureNodeImageApiKey: () => keyGate.promise };
    await hook.rerender({ owner: canceledOwner, active: true });
    ({ pending } = await startUpload(hook, saved.attachments, 'editor'));
    await act(() => {
      hook.current.cancelAttachmentUpload();
    });
    await actRejectAndWait(keyGate, () => pending, new Error('NodeImage 授权读取失败'));
    expect(posts).not.toHaveBeenCalled();
    expect(hook.current.error).toBe('');
    expect(hook.current.draft?.attachments[0]?.status).toBe('queued');
  });

  it.each(['in-flight', 'pre-upload'] as const)(
    'does not leak an outgoing draft %s upload error onto a newly hydrated target',
    async (stage) => {
      const upload = Promise.withResolvers<Response>();
      const apiKey = Promise.withResolvers<string | null>();
      let uploadDispatched = false;
      const saved = storedDraftWithAttachment();
      await saveTopicDraft(saved);

      const editDraft: TopicDraft = {
        ...emptyTopicDraft('nodeseek', 'nodeseek:123'),
        id: 'edit-888',
        revision: 1,
        title: '编辑草稿标题',
        body: '编辑草稿正文',
        categoryId: 'tech',
        edit: { topicId: '888', original: { title: '原站标题', body: '原站正文', categoryId: 'tech', rank: 0 } }
      };
      await saveTopicDraft(editDraft);

      const owner = nodeImageRuntime(() => {
        uploadDispatched = true;
        return upload.promise;
      });
      if (stage === 'pre-upload') owner.ensureNodeImageApiKey = () => apiKey.promise;

      const hook = await mountController(owner, { kind: 'create', initialSource: 'nodeseek' });
      await waitFor(() => expect(hook.current.context?.source).toBe('nodeseek'));

      const { pending } = await startUpload(hook, saved.attachments, 'editor');
      if (stage === 'in-flight') await waitFor(() => expect(uploadDispatched).toBe(true));

      await hook.rerender({ owner, intent: { kind: 'edit', source: 'nodeseek', topicId: '888' } });
      await act(async () => {
        if (stage === 'in-flight') upload.reject(new Error('connection lost'));
        else apiKey.reject(new Error('NodeImage 服务异常'));
        await pending;
      });
      await waitFor(() => expect(hook.current.draft?.id).toBe('edit-888'));
      expect(hook.current.error).toBe('');
      if (stage === 'in-flight') {
        expect((await loadTopicDraft('nodeseek', saved.identityKey))?.attachments[0]?.status).toBe('unknown');
      }
    }
  );

  it('keeps clean UNKNOWN_UPLOAD_MESSAGE when canceling a retry of an unknown attachment before dispatch', async () => {
    const saved = storedDraft();
    saved.attachments = [attachment(saved, 'file-one', { status: 'unknown', error: UNKNOWN_UPLOAD_MESSAGE })];
    const begin = Promise.withResolvers<string>();
    const posts = jest.fn(nodeSeekConfigResponse);
    const hook = await setup(saved, nodeImageRuntime(posts));
    const beginImageUpload = jest.fn(() => begin.promise);
    attachEditor(hook.current, { beginImageUpload });
    mockAlertPress('已核对，重新上传', { once: true });

    const { pending } = await startUpload(hook, saved.attachments, 'panel');
    await waitFor(() => expect(beginImageUpload).toHaveBeenCalledTimes(1));
    await act(async () => {
      hook.current.cancelAttachmentUpload();
      begin.resolve('upload-placeholder');
      await pending;
    });
    expect(posts).not.toHaveBeenCalled();
    expect(hook.current.error).toBe(UNKNOWN_UPLOAD_MESSAGE);
    expect((await loadTopicDraft('nodeseek', saved.identityKey))?.attachments[0]).toMatchObject({
      status: 'unknown',
      error: UNKNOWN_UPLOAD_MESSAGE
    });
  });
});
