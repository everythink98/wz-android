import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { act, renderHook as renderNativeHook, waitFor } from '@testing-library/react-native';
import { focusManager } from '@tanstack/react-query';
import { Alert, AppState } from 'react-native';
import { Buffer } from 'node:buffer';
import type { DatabaseSync } from 'node:sqlite';
import * as DocumentPicker from 'expo-document-picker';
import { authenticatedReadPlan, projectTestAccountSessions, testAccountUser } from '../../helpers/accountSessions';
import { createSiteSessionStates, siteSessionIdentityKey } from '@/domain/session/siteSessionState';
import {
  emptyTopicDraft,
  type TopicCreationSource,
  type TopicDraft,
  type TopicDraftAttachment
} from '@/domain/forum/topicComposer';
import { loadTopicDraft, saveTopicDraft } from '@/platform/persistence/topicDrafts';
import { prepareRequestToSend, type Fetcher } from '@/platform/network/request';
import { UNKNOWN_UPLOAD_MESSAGE } from '@/platform/network/uploadOutcome';
import { currentNodeImageApiKeyGeneration } from '@/platform/storage/nodeImageCredentials';
import { loadLinuxDoTopicCreationContext } from '@/sources/linuxdo/topicCreation';
import { loadLinuxDoTopicEditContext } from '@/sources/linuxdo/topicEditing';
import { useTopicComposerController } from '@/features/topic-composer/useTopicComposerController';
import type { TopicComposerRouteRuntimeValue } from '@/features/topic-composer/TopicComposerRouteRuntime';
import type { ComposerSnapshot } from '@/domain/forum/structuredComposer';
import type { StructuredReplyComposerHandle } from '@/ui/composer/StructuredReplyComposer';
import { createTopicProofTransport } from '../../helpers/topicCreationTransport';
import { createTopicEditTransport } from '../../helpers/topicEditingTransport';
import { QueryTestWrapper } from '../QueryTestWrapper';

import { mockUploadReceipt, mockYaohuoUploadCapability } from '../../helpers/uploadReceipt';

const renderHook: typeof renderNativeHook = (callback, options) =>
  renderNativeHook(callback, { ...options, wrapper: QueryTestWrapper });

let mockDatabase: DatabaseSync | undefined;
let mockDiskFailure = false;
let mockMissingFiles = false;
let mockDraftRead: ((identityKey: string) => Promise<void>) | undefined;
const mockDeletedFiles: string[] = [];
const mockCopiedFiles = new Set<string>();
const mockFileSizes = new Map<string, number>();
const mockCopyFailures = new Set<string>();
const mockFileSizeResults = new Map<string, 'zero' | 'unavailable'>();
jest.mock('expo-sqlite', () => ({
  openDatabaseAsync: async () => {
    const { DatabaseSync } = jest.requireActual<typeof import('node:sqlite')>('node:sqlite');
    const db = (mockDatabase ??= new DatabaseSync(':memory:'));
    const check = (sql: string) => {
      if (mockDiskFailure && /INSERT INTO topic_drafts|DELETE FROM topic_drafts/.test(sql))
        throw new Error('disk unavailable');
    };
    return {
      execAsync: async (sql: string) => {
        check(sql);
        db.exec(sql);
      },
      runAsync: async (sql: string, ...args: (string | number | null)[]) => {
        check(sql);
        return db.prepare(sql).run(...args);
      },
      getFirstAsync: async (sql: string, ...args: (string | number | null)[]) => {
        const row = db.prepare(sql).get(...args) ?? null;
        if (sql.startsWith('SELECT payload FROM topic_drafts ') && typeof args[1] === 'string')
          await mockDraftRead?.(args[1]);
        return row;
      },
      getAllAsync: async (sql: string, ...args: (string | number | null)[]) => db.prepare(sql).all(...args)
    };
  }
}));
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

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function response(body: string, status = 200) {
  return new Response(new TextEncoder().encode(body), { status });
}
const config = Buffer.from(
  JSON.stringify({ user: { rank: 2 }, allCategory: [{ key: 'tech', cn_text: '技术' }] })
).toString('base64');
function runtimeFor(
  id = '123',
  fetcher?: Fetcher,
  sessionEpochs: TopicComposerRouteRuntimeValue['sessionEpochs'] = { nodeseek: 0, linuxdo: 0, yaohuo: 0 }
): TopicComposerRouteRuntimeValue {
  const states = createSiteSessionStates();
  for (const site of ['nodeseek', 'linuxdo', 'yaohuo'] as const)
    states[site] = { ...states[site], status: 'logged-in', currentUser: { ...testAccountUser(site), id } };
  const sessions = projectTestAccountSessions(states);
  return {
    enabledSources: ['nodeseek', 'linuxdo', 'yaohuo'],
    sessions,
    sessionEpochs,
    appActive: true,
    fetcher:
      (fetcher &&
        (async (url, init) => {
          const result = await fetcher(url, init);
          return init?.method === 'POST' && /\/(?:uploads\.json|api\/upload|upload\.php|uploadmt)$/.test(url)
            ? mockUploadReceipt(result, url)
            : result;
        })) ||
      (async (_url, init) => {
        prepareRequestToSend(init);
        return response(`<script>decode('${config}')</script>`);
      }),
    ensureNetworkProxyReady: async () => {},
    onSessionExpired: jest.fn(),
    requestAccountRecheck: jest.fn(),
    ensureWritableSession: async (source) => ({
      source,
      identityKey: siteSessionIdentityKey(sessions[source]),
      sessionEpoch: sessionEpochs[source]
    }),
    isWritableSessionTicketCurrent: () => true,
    ensureNodeImageApiKey: async () => 'fixture-key',
    getUserAgent: () => 'fixture',
    getReadPlan: authenticatedReadPlan(),
    getTopic: async () => {
      throw new Error('No cached topic in this fixture');
    },
    getTopicEditContext: async () => {
      throw new Error('Unexpected edit context request');
    },
    getEmojiUrls: async () => ({}),
    getLinuxDoTopicCreationContext: ({ signal }) =>
      loadLinuxDoTopicCreationContext({
        fetcher: fetcher || (async () => response('{}')),
        userAgent: 'fixture',
        signal
      }),
    openAccount: () => {},
    notify: () => {}
  };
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
      {
        localId: 'poll_keep',
        fingerprint: 'fp-keep',
        title: '保留的投票',
        multiple: false,
        isPublic: true,
        options: ['选项一', '选项二']
      }
    ]
  };
}
function attachment(draft: TopicDraft, id = 'file-one'): TopicDraftAttachment {
  return {
    id,
    uri: `file:///private/topic-draft-attachments/${draft.source}/account-${encodeURIComponent(draft.identityKey)}/${draft.id}/${id}.gif`,
    name: `${id}.gif`,
    mimeType: 'image/gif',
    size: 20,
    kind: 'image',
    status: 'queued',
    description: ''
  };
}
function snapshot(markdown: string): ComposerSnapshot {
  return { markdown, revision: 1, mode: 'rich', isEmpty: !markdown, validationIssues: [], pendingNodeSeekPolls: [] };
}
function editorHandle(overrides: Partial<StructuredReplyComposerHandle> = {}): StructuredReplyComposerHandle {
  return {
    requestCloseSnapshot: async () => snapshot('保留的正文'),
    requestSnapshot: async () => snapshot('保留的正文'),
    insertMarkup: async () => {},
    beginImageUpload: async () => 'upload-placeholder',
    finishImageUpload: async () => {},
    ...overrides
  };
}
async function setup(saved = storedDraft(), runtime = runtimeFor()) {
  await saveTopicDraft(saved);
  const hook = await renderHook(
    ({ owner, active = true }: { owner: TopicComposerRouteRuntimeValue; active?: boolean }) =>
      useTopicComposerController({
        runtime: owner,
        intent: { kind: 'create', initialSource: saved.source },
        active,
        onPosted: () => {},
        onAccepted: () => {}
      }),
    { initialProps: { owner: runtime } }
  );
  await waitFor(() => expect(hook.result.current.context?.source).toBe(saved.source));
  return hook;
}

beforeEach(() => {
  jest.mocked(DocumentPicker.getDocumentAsync).mockReset();
  mockDiskFailure = false;
  mockMissingFiles = false;
  mockDraftRead = undefined;
  mockDeletedFiles.length = 0;
  mockCopiedFiles.clear();
  mockFileSizes.clear();
  mockCopyFailures.clear();
  mockFileSizeResults.clear();
  mockDatabase?.exec(
    'DELETE FROM topic_drafts; DELETE FROM discarded_topic_drafts; DELETE FROM topic_submission_attempts; DELETE FROM topic_creation_preferences;'
  );
  jest.mocked(currentNodeImageApiKeyGeneration).mockReturnValue(1);
});
afterEach(() => {
  focusManager.setFocused(undefined);
  jest.restoreAllMocks();
});

describe('topic draft lifecycle', () => {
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
    const openEditor = () =>
      renderHook(() =>
        useTopicComposerController({
          runtime,
          intent: { kind: 'edit', source: 'linuxdo', topicId: '123' },
          active: true,
          onPosted: jest.fn(),
          onAccepted: jest.fn()
        })
      );
    let page = await openEditor();
    try {
      await waitFor(() => expect(page.result.current.editContext).toBeTruthy());
      const draft = page.result.current.draft!;
      const files = (['queued', 'failed'] as const).map((status) => {
        const file = attachment(draft, 'retry-' + status);
        return {
          ...file,
          name: file.id + '.pdf',
          uri: file.uri.replace(/\.gif$/, '.pdf'),
          kind: 'attachment' as const,
          mimeType: 'application/pdf',
          status
        };
      });
      await act(() =>
        page.result.current.change((current) => ({ ...current, title: '只更改原帖标题', attachments: files }))
      );
      await act(() => page.result.current.submit());
      expect(transport.state.title).toBe('只更改原帖标题');
      expect(mockDeletedFiles).toEqual([]);
      await page.unmount();
      page = await openEditor();
      await waitFor(() => expect(page.result.current.editContext).toBeTruthy());
      expect(page.result.current.draft?.attachments).toEqual(files);
      expect(upload).not.toHaveBeenCalled();
      await act(() => page.result.current.uploadFiles(files, false).then(() => undefined));
      expect(upload).toHaveBeenCalledTimes(2);
      expect((await loadTopicDraft('linuxdo', draft.identityKey, 'edit:123'))?.attachments).toMatchObject([
        { status: 'uploaded', markup: expect.stringContaining('upload://restored.pdf') },
        { status: 'uploaded', markup: expect.stringContaining('upload://restored.pdf') }
      ]);
      expect(mockDeletedFiles).toEqual([]);
    } finally {
      await page.unmount();
    }
  });

  it('keeps an untouched new draft out of SQLite through mode toggle, autosave, flush and discard', async () => {
    const runtime = runtimeFor();
    const hook = await renderHook(() =>
      useTopicComposerController({
        runtime,
        intent: { kind: 'create', initialSource: 'nodeseek' },
        active: true,
        onPosted: () => {},
        onAccepted: () => {}
      })
    );
    try {
      await waitFor(() => expect(hook.result.current.context?.source).toBe('nodeseek'));
      expect(hook.result.current.saveStatus).toBe('自动保存到本机');
      await act(() => {
        hook.result.current.acceptSnapshot({
          markdown: '',
          revision: 0,
          mode: 'source',
          isEmpty: true,
          validationIssues: [],
          pendingNodeSeekPolls: []
        });
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 450));
        await hook.result.current.flush();
      });
      expect(await loadTopicDraft('nodeseek', 'nodeseek:123')).toBeNull();
      expect(mockDatabase?.prepare('SELECT COUNT(*) AS count FROM topic_drafts').get()).toEqual({ count: 0 });

      jest.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons) => {
        buttons?.find((button) => button.text === '丢弃')?.onPress?.();
      });
      await act(async () => hook.result.current.submit());
      expect(hook.result.current.errors).toHaveProperty('title');
      await act(async () => hook.result.current.discard());
      expect(hook.result.current.errors).toEqual({});
      await act(async () => new Promise((resolve) => setTimeout(resolve, 450)));
      expect(await loadTopicDraft('nodeseek', 'nodeseek:123')).toBeNull();
      expect(mockDatabase?.prepare('SELECT COUNT(*) AS count FROM topic_drafts').get()).toEqual({ count: 0 });
    } finally {
      await hook.unmount();
    }
  });

  it('ignores a replayed poll but saves changed options with the same Markdown placeholder', async () => {
    const saved = storedPollDraft('draft-poll');
    const hook = await setup(saved);
    try {
      const poll = saved.pendingNodeSeekPolls[0]!;
      const update = (revision: number, options: string[]) =>
        act(() =>
          hook.result.current.acceptSnapshot(
            {
              ...snapshot(saved.body),
              revision,
              pendingNodeSeekPolls: [{ ...poll, options }]
            },
            saved.id
          )
        );
      await update(1, [...poll.options]);
      expect(hook.result.current.draft?.revision).toBe(saved.revision);
      const edited = ['选项一', '修改的选项'];
      await update(2, edited);
      await act(async () => {
        await hook.result.current.flush();
      });
      expect(await loadTopicDraft(saved.source, saved.identityKey)).toMatchObject({
        revision: saved.revision + 1,
        body: saved.body,
        pendingNodeSeekPolls: [{ ...poll, options: edited }]
      });
    } finally {
      await hook.unmount();
    }
  });

  it('persists a mode-only switch on a reopened saved new-topic draft while preserving body, polls, attachments and conflict detection', async () => {
    const saved = storedPollDraft('draft-mode-only');
    saved.revision = 3;
    saved.mode = 'rich';
    saved.attachments = [attachment(saved, 'file-keep')];

    const hook = await setup(saved);
    try {
      expect(hook.result.current.saveStatus).toBe('已恢复本机草稿');
      expect(hook.result.current.draft).toMatchObject({
        id: saved.id,
        revision: 3,
        mode: 'rich',
        body: saved.body,
        pendingNodeSeekPolls: saved.pendingNodeSeekPolls,
        attachments: saved.attachments
      });

      await act(() => {
        hook.result.current.acceptSnapshot(
          {
            markdown: '编辑器归一化后的 **Markdown** 正文',
            revision: 0,
            mode: 'source',
            isEmpty: false,
            validationIssues: [],
            pendingNodeSeekPolls: []
          },
          saved.id
        );
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 450));
      });

      const persisted = await loadTopicDraft('nodeseek', 'nodeseek:123');
      expect(mockDatabase?.prepare('SELECT COUNT(*) AS count FROM topic_drafts').get()).toEqual({ count: 1 });
      expect(persisted).toMatchObject({
        id: saved.id,
        revision: 4,
        mode: 'source',
        body: saved.body,
        pendingNodeSeekPolls: saved.pendingNodeSeekPolls,
        attachments: saved.attachments
      });
      expect(hook.result.current.saveStatus).toBe('已保存到本机');

      // Reopen and verify persisted mode + intact fields, plus conflict detection against a concurrent writer.
      const peer = await setup(persisted!);
      try {
        expect(peer.result.current.saveStatus).toBe('已恢复本机草稿');
        expect(peer.result.current.draft).toMatchObject({
          id: saved.id,
          revision: 4,
          mode: 'source',
          body: saved.body,
          pendingNodeSeekPolls: saved.pendingNodeSeekPolls,
          attachments: saved.attachments
        });
        await act(() => {
          peer.result.current.change((draft) => ({ ...draft, title: '另一页更新后的标题' }));
        });
        await act(async () => {
          expect(await peer.result.current.leave()).toBe(true);
        });

        await act(() => {
          hook.result.current.acceptSnapshot(
            {
              markdown: '不应覆盖正文',
              revision: 0,
              mode: 'rich',
              isEmpty: false,
              validationIssues: [],
              pendingNodeSeekPolls: []
            },
            saved.id
          );
        });
        const confirmExit = jest
          .spyOn(Alert, 'alert')
          .mockImplementation((_title, _message, buttons) =>
            buttons?.find((button) => button.style === 'cancel')?.onPress?.()
          );
        await act(async () => {
          expect(await hook.result.current.leave()).toBe(false);
        });
        expect(confirmExit).toHaveBeenCalledTimes(1);
        expect(hook.result.current.saveStatus).toContain('其他页面更新');
        expect(await loadTopicDraft('nodeseek', 'nodeseek:123')).toMatchObject({
          id: saved.id,
          revision: 5,
          title: '另一页更新后的标题',
          mode: 'source',
          body: saved.body,
          pendingNodeSeekPolls: saved.pendingNodeSeekPolls,
          attachments: saved.attachments
        });
      } finally {
        await peer.unmount();
      }
    } finally {
      await hook.unmount();
    }
  });

  it.each(['success', 'failure'] as const)(
    'ignores an old account hydration %s while the new read is pending',
    async (outcome) => {
      const previous = deferred<void>();
      const current = deferred<void>();
      const reading: string[] = [];
      await saveTopicDraft(storedDraft());
      mockDraftRead = (identityKey) => {
        reading.push(identityKey);
        return identityKey === 'nodeseek:123'
          ? previous.promise
          : identityKey === 'nodeseek:456'
            ? current.promise
            : Promise.resolve();
      };
      const hook = await renderHook(
        ({ owner }: { owner: TopicComposerRouteRuntimeValue }) =>
          useTopicComposerController({
            runtime: owner,
            intent: { kind: 'create', initialSource: 'nodeseek' },
            active: true,
            onPosted: () => {},
            onAccepted: () => {}
          }),
        { initialProps: { owner: runtimeFor() } }
      );
      try {
        await waitFor(() => expect(reading).toContain('nodeseek:123'));
        await hook.rerender({ owner: runtimeFor('456') });
        await act(async () => {
          if (outcome === 'success') previous.resolve();
          else previous.reject(new Error('旧账号读取失败'));
        });
        await waitFor(() => expect(reading).toContain('nodeseek:456'));
        expect(hook.result.current.draft).toBeNull();
        expect(hook.result.current.loading).toBe(true);
        expect(hook.result.current.error).toBe('');
        await act(async () => current.resolve());
        await waitFor(() => expect(hook.result.current.draft?.identityKey).toBe('nodeseek:456'));
        expect(hook.result.current.error).toBe('');
        mockDraftRead = undefined;
        expect((await loadTopicDraft('nodeseek', 'nodeseek:123'))?.id).toBe('draft-one');
      } finally {
        previous.resolve();
        current.resolve();
        await hook.unmount();
      }
    }
  );

  it('ignores a retained draft recovery retry after another account has finished restoring', async () => {
    const hook = await setup();
    const oldRetry = hook.result.current.retryDraft;
    const reading: string[] = [];
    try {
      await hook.rerender({ owner: runtimeFor('456') });
      await waitFor(() => expect(hook.result.current.draft?.identityKey).toBe('nodeseek:456'));
      await waitFor(() => expect(hook.result.current.loading).toBe(false));
      await waitFor(() => expect(hook.result.current.context?.source).toBe('nodeseek'));
      const current = hook.result.current.draft;
      if (!current) throw new Error('New account did not restore its draft');
      const requestSnapshot = jest.fn(async () => snapshot('新账号正文'));
      hook.result.current.editorRef.current = editorHandle({ requestSnapshot });
      mockDraftRead = async (identityKey) => {
        reading.push(identityKey);
      };
      await act(async () => {
        oldRetry();
        await Promise.resolve();
      });
      expect(reading).toEqual([]);
      expect(requestSnapshot).not.toHaveBeenCalled();
      expect(hook.result.current.loading).toBe(false);
      expect(hook.result.current.draft).toBe(current);
      await act(async () => {
        hook.result.current.retryDraft();
      });
      await waitFor(() => expect(reading).toContain('nodeseek:456'));
      await waitFor(() => expect(hook.result.current.loading).toBe(false));
      expect(requestSnapshot).toHaveBeenCalledTimes(1);
    } finally {
      mockDraftRead = undefined;
      await hook.unmount();
    }
  });

  it('opens the local picker without waiting for upload network preparation', async () => {
    const owner = runtimeFor();
    const hook = await setup(storedDraft(), owner);
    const prepare = jest.fn<() => Promise<void>>().mockRejectedValue(new Error('网络不可用'));
    await hook.rerender({ owner: { ...owner, ensureNetworkProxyReady: prepare } });
    jest.mocked(DocumentPicker.getDocumentAsync).mockResolvedValueOnce({ canceled: true, assets: null });
    await act(async () => {
      await hook.result.current.pickAttachments('image');
    });
    expect(DocumentPicker.getDocumentAsync).toHaveBeenCalledTimes(1);
    expect(prepare).not.toHaveBeenCalled();
    expect(hook.result.current.error).toBe('');
  });

  it('opens only one document picker for repeated attachment taps', async () => {
    const picker = deferred<DocumentPicker.DocumentPickerResult>();
    const upload = deferred<Response>();
    const transport = createTopicProofTransport('success');
    const saved = storedDraft();
    saved.attachments = [attachment(saved)];
    let uploads = 0;
    jest.mocked(DocumentPicker.getDocumentAsync).mockClear().mockReturnValue(picker.promise);
    const hook = await setup(
      saved,
      runtimeFor('123', (url, init) => {
        if (url !== 'https://api.nodeimage.com/api/upload') return transport.fetcher(url, init);
        prepareRequestToSend(init);
        uploads++;
        return upload.promise.then((value) => value.clone());
      })
    );
    const actions: Promise<unknown>[] = [];
    try {
      await act(() => {
        actions.push(hook.result.current.pickAttachments('image'));
        actions.push(hook.result.current.pickAttachments('image'));
      });
      await waitFor(() => expect(DocumentPicker.getDocumentAsync).toHaveBeenCalledTimes(1));
      await act(() => {
        actions.push(hook.result.current.uploadFiles(saved.attachments, false));
      });
      await waitFor(() => expect(uploads).toBe(1));
      await act(async () => {
        picker.resolve({ canceled: true, assets: null });
        await Promise.all(actions.slice(0, 2));
      });
      let duplicateResult: 'pending' | 'resolved' | 'rejected' = 'pending';
      await act(() => {
        actions.push(
          hook.result.current.uploadFiles(saved.attachments, false).then(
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
        upload.resolve(response('{"url":"https://img.invalid/picker-retained.gif"}'));
        await Promise.allSettled(actions);
      });
      await hook.unmount();
    }
    expect(DocumentPicker.getDocumentAsync).toHaveBeenCalledTimes(1);
    expect((await loadTopicDraft(saved.source, saved.identityKey))?.attachments[0]?.status).toBe('uploaded');
  });

  it.each(['nodeseek', 'linuxdo', 'yaohuo'] as const)(
    'keeps completed %s rules on foreground return and refreshes them only on explicit retry or session change',
    async (source) => {
      const transport = createTopicProofTransport('success');
      const fetcher = jest.fn<Fetcher>(transport.fetcher);
      const owner = runtimeFor('123', fetcher);
      const saved = emptyTopicDraft(source, `${source}:123`);
      const hook = await setup(saved, owner);
      await waitFor(() => expect(hook.result.current.contextLoading).toBe(false));
      const loaded = hook.result.current.context;
      const calls = fetcher.mock.calls.length;
      await act(() => {
        focusManager.setFocused(false);
      });
      await hook.rerender({ owner: { ...owner, appActive: false } });
      await act(() => {
        focusManager.setFocused(true);
      });
      await hook.rerender({ owner });
      expect(hook.result.current.context).toBe(loaded);
      expect(hook.result.current.contextLoading).toBe(false);
      expect(fetcher).toHaveBeenCalledTimes(calls);
      await act(() => hook.result.current.reloadContext());
      await waitFor(() => expect(hook.result.current.contextLoading).toBe(false));
      expect(fetcher.mock.calls.length).toBeGreaterThan(calls);
      const refreshed = fetcher.mock.calls.length;
      await hook.rerender({ owner: runtimeFor('123', fetcher, { ...owner.sessionEpochs, [source]: 1 }) });
      await waitFor(() => expect(hook.result.current.contextLoading).toBe(false));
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
    hook.result.current.editorRef.current = editorHandle({ requestSnapshot });
    await act(async () => {
      await hook.result.current.changeCategory('4');
    });
    expect(requestSnapshot).not.toHaveBeenCalled();
    await act(async () => {
      await hook.result.current.changeCategory('5');
    });
    expect(requestSnapshot).toHaveBeenCalledTimes(1);
    expect(hook.result.current.draft?.categoryId).toBe('5');
    expect(hook.result.current.errors).toEqual({});
  });

  it('captures the outgoing editor only once when switching sites', async () => {
    const transport = createTopicProofTransport('success');
    const saved = storedDraft();
    const hook = await setup(saved, runtimeFor('123', transport.fetcher));
    const pendingSnapshot = deferred<ComposerSnapshot>();
    const requestSnapshot = jest.fn(() => pendingSnapshot.promise);
    hook.result.current.editorRef.current = editorHandle({ requestSnapshot });
    const actions: Promise<unknown>[] = [];
    let switching!: Promise<void>;
    try {
      await act(() => {
        switching = hook.result.current.switchSource('linuxdo');
        actions.push(switching);
      });
      await waitFor(() => expect(requestSnapshot).toHaveBeenCalledTimes(1));
      let leaveResult: boolean | 'pending' | 'rejected' = 'pending';
      await act(() => {
        actions.push(hook.result.current.switchSource('yaohuo'));
        actions.push(
          hook.result.current.leave().then(
            (allow) => {
              leaveResult = allow;
            },
            () => {
              leaveResult = 'rejected';
            }
          )
        );
        actions.push(hook.result.current.submit());
      });
      await waitFor(() => expect(leaveResult !== 'pending' || requestSnapshot.mock.calls.length > 1).toBe(true));
      expect(requestSnapshot).toHaveBeenCalledTimes(1);
      expect(leaveResult).toBe(false);
      expect(hook.result.current.source).toBe('nodeseek');
      expect(hook.result.current.busy).toBe(false);
      expect(transport.writes).toEqual([]);
      await act(async () => {
        pendingSnapshot.resolve(snapshot(saved.body));
        await switching;
      });
      await waitFor(() => expect(hook.result.current.draft?.source).toBe('linuxdo'));
      expect(requestSnapshot).toHaveBeenCalledTimes(1);
      expect((await loadTopicDraft('nodeseek', saved.identityKey))?.body).toBe(saved.body);
    } finally {
      await act(async () => {
        pendingSnapshot.resolve(snapshot(saved.body));
        await Promise.allSettled(actions);
      });
      await hook.unmount();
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
    expect(hook.result.current.draft?.attachments[0]?.error).toContain('本机文件已丢失');
  });

  it('retains all valid picked files and reports the invalid file by name', async () => {
    const transport = createTopicProofTransport('success');
    const saved = emptyTopicDraft('linuxdo', 'linuxdo:123');
    let uploads = 0;
    const hook = await setup(
      saved,
      runtimeFor('123', async (url, init) => {
        if (!url.endsWith('/uploads.json')) return transport.fetcher(url, init);
        prepareRequestToSend(init);
        uploads++;
        return response('{"url":"https://img.invalid/file.pdf"}');
      })
    );
    hook.result.current.editorRef.current = editorHandle();
    jest.mocked(DocumentPicker.getDocumentAsync).mockResolvedValueOnce({
      canceled: false,
      assets: ['first.pdf', 'invalid.exe', 'last.pdf'].map((name) => ({
        uri: `file:///${name}`,
        name,
        mimeType: 'application/octet-stream',
        size: 20,
        lastModified: 0
      }))
    });
    await act(async () => {
      await hook.result.current.pickAttachments('attachment');
    });
    expect(hook.result.current.draft?.attachments.map((file) => file.name)).toEqual(['first.pdf', 'last.pdf']);
    expect(hook.result.current.error).toContain('invalid.exe');
    expect(uploads).toBe(2);
    expect(transport.writes).toEqual([]);
  });

  it('hands a challenged tag search to dedicated verification and resumes only that read', async () => {
    const transport = createTopicProofTransport('success');
    const tagUrls: string[] = [];
    let blocked = true;
    const fetcher: Fetcher = (url, init) => {
      if (String(url).includes('/tags/filter/search')) {
        tagUrls.push(String(url));
        return Promise.resolve(
          blocked
            ? response('<title>Just a moment...</title>', 403)
            : response(JSON.stringify({ results: [{ id: 9, name: 'OpenAI' }] }))
        );
      }
      return transport.fetcher(url, init);
    };
    const openAccount = jest.fn<TopicComposerRouteRuntimeValue['openAccount']>(async () => true);
    const saved = {
      ...emptyTopicDraft('linuxdo', 'linuxdo:123'),
      categoryId: '4',
      title: '保留的标题',
      body: '保留的正文',
      tags: [{ id: 7, name: '人工智能' }]
    };
    const hook = await setup(saved, { ...runtimeFor('123', fetcher), openAccount });
    let searching!: ReturnType<typeof hook.result.current.searchTags>;
    await act(() => {
      searching = hook.result.current.searchTags('open');
    });
    await waitFor(() => expect(openAccount).toHaveBeenCalledTimes(1));
    const recovery = openAccount.mock.calls[0][2];
    if (!recovery || !('queryKey' in recovery)) throw new Error('Missing tag read recovery');
    expect(recovery.isCurrent?.()).toBe(true);
    await act(async () => {
      expect(await recovery.resume()).toBe('verification-required');
    });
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
    expect(hook.result.current.draft).toMatchObject({ title: saved.title, body: saved.body, tags: saved.tags });
    expect(transport.writes).toEqual([]);
  });

  it('recovers creation rules through the dedicated verification callback without another page reload', async () => {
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
    const hook = await renderHook(() =>
      useTopicComposerController({
        runtime: owner,
        intent: { kind: 'create', initialSource: 'linuxdo' },
        active: true,
        onPosted: () => {},
        onAccepted: () => {}
      })
    );
    await waitFor(() => expect(openAccount).toHaveBeenCalledTimes(1));
    const recovery = openAccount.mock.calls[0][2];
    if (!recovery || !('queryKey' in recovery)) throw new Error('Missing creation context read recovery');
    blocked = false;
    await act(async () => {
      expect(await recovery.resume()).toBe('completed');
    });
    await waitFor(() => expect(hook.result.current.context?.source).toBe('linuxdo'));
    expect(hook.result.current.contextError).toBe('');
    expect(transport.writes).toEqual([]);
  });

  it.each(['cancel', 'abort', 'account'] as const)(
    'settles a pending tag verification on %s without a late read or write',
    async (action) => {
      const transport = createTopicProofTransport('success');
      let reads = 0;
      let blocked = true;
      const fetcher: Fetcher = (url, init) => {
        if (String(url).includes('/tags/filter/search')) {
          reads += 1;
          return Promise.resolve(
            blocked ? response('<title>Just a moment...</title>', 403) : response('{"results":[]}')
          );
        }
        return transport.fetcher(url, init);
      };
      const openAccount = jest.fn<TopicComposerRouteRuntimeValue['openAccount']>(async () => true);
      const hook = await setup(
        { ...emptyTopicDraft('linuxdo', 'linuxdo:123'), categoryId: '4' },
        { ...runtimeFor('123', fetcher), openAccount }
      );
      const abort = new AbortController();
      let searching!: ReturnType<typeof hook.result.current.searchTags>;
      await act(() => {
        searching = hook.result.current.searchTags('old', abort.signal);
        void searching.catch(() => undefined);
      });
      await waitFor(() => expect(openAccount).toHaveBeenCalledTimes(1));
      const recovery = openAccount.mock.calls[0][2];
      if (!recovery || !('queryKey' in recovery)) throw new Error('Missing tag read recovery');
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
        await act(async () => {
          expect(await hook.result.current.searchTags('new')).toEqual({ tags: [] });
        });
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
    const saved = { ...emptyTopicDraft('linuxdo', 'linuxdo:123'), categoryId: '4' };
    const hook = await setup(saved, runtimeFor('123', fetcher));
    expect(tagUrls).toEqual([]);
    await act(async () =>
      hook.result.current.change((draft) =>
        draft.source === 'linuxdo' ? { ...draft, tags: [{ id: 7, name: '技术' }] } : draft
      )
    );
    expect(tagUrls).toEqual([]);
    await act(async () => {
      await hook.result.current.searchTags('交流');
    });
    expect(tagUrls).toHaveLength(1);
    const params = new URL(tagUrls[0]).searchParams;
    expect(params.get('q')).toBe('交流');
    expect(params.getAll('selected_tag_ids[]')).toEqual(['7']);
    expect(transport.writes).toEqual([]);
  });

  it('does not send cancelled tag searches or report their late errors', async () => {
    const transport = createTopicProofTransport('success');
    const pending = deferred<Response>();
    let requests = 0;
    const fetcher: Fetcher = (url, init) => {
      if (String(url).includes('/tags/filter/search')) {
        requests += 1;
        return pending.promise;
      }
      return transport.fetcher(url, init);
    };
    const hook = await setup(
      { ...emptyTopicDraft('linuxdo', 'linuxdo:123'), categoryId: '4' },
      runtimeFor('123', fetcher)
    );
    const abort = new AbortController();
    abort.abort();
    await act(async () => {
      await hook.result.current.searchTags('取消', abort.signal);
    });
    expect(requests).toBe(0);
    const active = new AbortController();
    let search!: ReturnType<typeof hook.result.current.searchTags>;
    await act(() => {
      search = hook.result.current.searchTags('旧查询', active.signal);
    });
    await waitFor(() => expect(requests).toBe(1));
    active.abort();
    await act(async () => {
      pending.reject(new Error('旧查询连接失败'));
      await search;
    });
    expect(hook.result.current.error).toBe('');
  });

  it('restores a draft without reading context in the background and loads rules automatically on foreground entry', async () => {
    const saved = storedDraft();
    await saveTopicDraft(saved);
    const fetcher = jest.fn<Fetcher>(async () => response(`<script>decode('${config}')</script>`));
    focusManager.setFocused(false);
    const owner = { ...runtimeFor('123', fetcher), appActive: false };
    const hook = await renderHook(
      ({ value }: { value: TopicComposerRouteRuntimeValue }) =>
        useTopicComposerController({
          runtime: value,
          intent: { kind: 'create', initialSource: saved.source },
          active: true,
          onPosted: () => {},
          onAccepted: () => {}
        }),
      { initialProps: { value: owner } }
    );
    await waitFor(() => expect(hook.result.current.loading).toBe(false));
    expect(hook.result.current.draft).toMatchObject({ title: saved.title, body: saved.body });
    expect(fetcher).not.toHaveBeenCalled();
    expect(hook.result.current.contextError).toBe('');
    await act(() => {
      focusManager.setFocused(true);
    });
    await hook.rerender({ value: { ...owner, appActive: true } });
    await waitFor(() => expect(hook.result.current.context?.source).toBe('nodeseek'));
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(hook.result.current.contextError).toBe('');
    expect(hook.result.current.draft).toMatchObject({ title: saved.title, body: saved.body });
  });

  it('cancels a context read on backgrounding and ignores its late response before reloading in the foreground', async () => {
    const pending = deferred<Response>();
    const fetcher = jest.fn<Fetcher>();
    fetcher
      .mockReturnValueOnce(pending.promise)
      .mockImplementation(async () => response(`<script>decode('${config}')</script>`));
    const owner = runtimeFor('123', fetcher);
    const saved = storedDraft();
    await saveTopicDraft(saved);
    const hook = await renderHook(
      ({ value }: { value: TopicComposerRouteRuntimeValue }) =>
        useTopicComposerController({
          runtime: value,
          intent: { kind: 'create', initialSource: saved.source },
          active: true,
          onPosted: () => {},
          onAccepted: () => {}
        }),
      { initialProps: { value: owner } }
    );
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    const signal = fetcher.mock.calls[0]![1]?.signal;
    await act(() => {
      focusManager.setFocused(false);
    });
    await hook.rerender({ value: { ...owner, appActive: false } });
    expect(signal?.aborted).toBe(true);
    await act(async () => {
      pending.resolve(response('<html>late invalid response</html>'));
    });
    expect(hook.result.current.context).toBeNull();
    expect(hook.result.current.contextError).toBe('');
    expect(hook.result.current.contextNeedsVerification).toBe(false);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await act(() => {
      focusManager.setFocused(true);
    });
    await hook.rerender({ value: owner });
    await waitFor(() => expect(hook.result.current.context?.source).toBe('nodeseek'));
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(hook.result.current.contextError).toBe('');
  });

  it.each(['nodeseek', 'linuxdo', 'yaohuo'] as const)(
    'uploads a picked %s image without another confirmation even when its provider omits the MIME type',
    async (source) => {
      const saved = { ...emptyTopicDraft(source, `${source}:123`), revision: 1 };
      const transport = createTopicProofTransport('success');
      let uploads = 0;
      const hook = await setup(
        saved,
        runtimeFor('123', async (url, init) => {
          if (source === 'yaohuo' && init?.method === 'OPTIONS') {
            prepareRequestToSend(init);
            return url === 'https://tc.qdqqd.com/uploadmt'
              ? mockYaohuoUploadCapability(url)
              : mockUploadReceipt(new Response(null, { status: 405 }), url);
          }
          if (init?.method !== 'POST') return transport.fetcher(url, init);
          prepareRequestToSend(init);
          uploads++;
          if (source === 'yaohuo') {
            expect(url).toBe('https://tc.qdqqd.com/uploadmt');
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
      jest.mocked(DocumentPicker.getDocumentAsync).mockResolvedValueOnce({
        canceled: false,
        assets: [{ uri: 'file:///picker.png', name: 'picker.png', size: 20, lastModified: 0 }]
      });
      const prompt = jest
        .spyOn(Alert, 'alert')
        .mockImplementation((_title, _message, buttons) =>
          buttons?.find((button) => button.text === '取消')?.onPress?.()
        );
      await act(async () => {
        await hook.result.current.pickAttachments('image', true);
      });
      expect(hook.result.current.error).toBe('');
      expect((await loadTopicDraft(source, saved.identityKey))?.attachments[0]).toMatchObject({
        name: 'picker.png',
        mimeType: 'image/png',
        status: 'uploaded'
      });
      expect(prompt).not.toHaveBeenCalled();
      expect(uploads).toBe(1);
      expect(transport.writes).toEqual([]);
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
      saved.attachments = [{ ...attachment(saved), status: previous }];
      if (previous === 'unknown') {
        jest.spyOn(Alert, 'alert').mockImplementationOnce((_title, _message, buttons) => {
          buttons?.find((button) => button.text === '已核对，重新上传')?.onPress?.();
        });
      }
      const transport = createTopicProofTransport('success');
      const uploads: string[] = [];
      const runtime = runtimeFor('123', async (url, init) => {
        if (url !== 'https://api.nodeimage.com/api/upload') return transport.fetcher(url, init);
        prepareRequestToSend(init);
        uploads.push(url);
        return response(JSON.stringify(body), status);
      });
      const hook = await setup(saved, runtime);
      try {
        await act(async () => {
          await hook.result.current.uploadFiles(saved.attachments, false);
        });
        expect(uploads).toHaveLength(1);
        const message = previous === 'unknown' ? reason + '\n上次上传结果未知，请先核对，勿重复上传' : reason;
        expect(hook.result.current.error).toBe(message);
        expect((await loadTopicDraft('nodeseek', saved.identityKey))?.attachments[0]).toMatchObject({
          status: previous === 'unknown' ? 'unknown' : 'failed',
          error: message
        });
        expect(runtime.onSessionExpired).not.toHaveBeenCalled();
      } finally {
        await hook.unmount();
      }
    }
  );

  it.each([
    ['linuxdo', 'csrf', 'network', 'failed'],
    ['linuxdo', 'csrf', 502, 'failed'],
    ['linuxdo', 'upload', 422, 'failed'],
    ['linuxdo', 'upload', 403, 'unknown'],
    ['linuxdo', 'upload', 401, 'unknown'],
    ['linuxdo', 'upload', 'login-404', 'unknown'],
    ['nodeseek', 'upload', 401, 'unknown'],
    ['yaohuo', 'upload', 401, 'unknown'],
    ['nodeseek', 'upload', 422, 'unknown'],
    ['yaohuo', 'upload', 422, 'unknown'],
    ['linuxdo', 'upload', 408, 'unknown'],
    ...(['nodeseek', 'linuxdo', 'yaohuo'] as const).flatMap((source) =>
      [502, 'network'].map((outcome) => [source, 'upload', outcome, 'unknown'])
    )
  ])('retains %s %s %s as %s without retrying the request', async (site, phase, outcome, expected) => {
    const source = site as TopicCreationSource;
    const saved = { ...emptyTopicDraft(source, `${source}:123`), revision: 1 };
    saved.attachments = [
      {
        ...attachment(saved),
        ...(source === 'linuxdo' ? { name: 'notes.pdf', mimeType: 'application/pdf', kind: 'attachment' as const } : {})
      }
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
    await act(async () => {
      await hook.result.current.uploadFiles(saved.attachments, false);
    });
    expect(uploads).toHaveLength(phase === 'csrf' ? 0 : 1);
    expect(hook.result.current.draft?.attachments[0]?.status).toBe(expected);
    expect((await loadTopicDraft(source, saved.identityKey))?.attachments[0]?.status).toBe(expected);
    if (source === 'linuxdo' && outcome === 401) expect(runtime.onSessionExpired).toHaveBeenCalledWith(source, 0);
    else expect(runtime.onSessionExpired).not.toHaveBeenCalled();
    if (outcome === 'login-404') expect(runtime.requestAccountRecheck).toHaveBeenCalledWith(source, 0);
    else expect(runtime.requestAccountRecheck).not.toHaveBeenCalled();
    expect(mockDeletedFiles).toEqual([]);
  });

  it.each([
    ['csrf-403', 'failed', 0],
    ['post-403', 'unknown', 1],
    ['post-200', 'unknown', 1],
    ['post-200-article', 'unknown', 1]
  ] satisfies [string, TopicDraftAttachment['status'], number][])(
    'classifies the %s attachment response, records %s and sends %i upload POST',
    async (scenario, expectedStatus, expectedPosts) => {
      const saved = { ...emptyTopicDraft('linuxdo', 'linuxdo:123'), revision: 2, categoryId: '4' };
      const preUploaded: TopicDraftAttachment = {
        ...attachment(saved, 'already-done'),
        name: 'already.pdf',
        mimeType: 'application/pdf',
        kind: 'attachment',
        status: 'uploaded',
        markup: '[already.pdf|attachment](upload://already.pdf)'
      };
      const target: TopicDraftAttachment = {
        ...attachment(saved, 'target-file'),
        name: 'target.pdf',
        mimeType: 'application/pdf',
        kind: 'attachment',
        status: 'queued'
      };
      const trailing: TopicDraftAttachment = {
        ...attachment(saved, 'trailing-file'),
        name: 'trailing.pdf',
        mimeType: 'application/pdf',
        kind: 'attachment',
        status: 'queued'
      };
      saved.attachments = [preUploaded, target, trailing];

      const transport = createTopicProofTransport('success');
      let csrfGets = 0;
      let uploadPosts = 0;
      const fetcher: Fetcher = async (url, init) => {
        prepareRequestToSend(init);
        if (url.endsWith('/session/csrf')) {
          csrfGets += 1;
          if (scenario === 'csrf-403') {
            return new Response('<html>验证</html>', {
              status: 403,
              headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' }
            });
          }
          return response('{"csrf":"fixture"}');
        }
        if (url.endsWith('/uploads.json') && init?.method === 'POST') {
          uploadPosts += 1;
          if (scenario === 'post-403') {
            return new Response('<html>验证</html>', {
              status: 403,
              headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' }
            });
          }
          const body =
            scenario === 'post-200'
              ? '<title>Just a moment...</title><h1>Checking your browser</h1>'
              : '<title>Just a moment...</title><article>普通文章</article>';
          return new Response(body, {
            status: 200,
            headers: { 'content-type': 'text/html' }
          });
        }
        return transport.fetcher(url, init);
      };
      const openAccount = jest.fn<TopicComposerRouteRuntimeValue['openAccount']>();
      const runtime = { ...runtimeFor('123', fetcher), openAccount };
      const hook = await setup(saved, runtime);
      try {
        await act(async () => {
          await hook.result.current.uploadFiles(saved.attachments, false);
        });
        expect(csrfGets).toBe(1);
        expect(uploadPosts).toBe(expectedPosts);
        if (scenario === 'post-200-article') expect(openAccount).not.toHaveBeenCalled();
        else {
          expect(openAccount).toHaveBeenCalledTimes(1);
          expect(openAccount).toHaveBeenCalledWith(
            'linuxdo',
            expect.stringContaining('验证'),
            expect.objectContaining({ kind: 'website', isCurrent: expect.any(Function) })
          );
        }
        if (expectedStatus === 'unknown') expect(hook.result.current.error).toContain('上传结果未知');
        else expect(hook.result.current.error).toContain('验证');

        const persisted = await loadTopicDraft('linuxdo', saved.identityKey);
        expect(persisted?.attachments.map((file) => [file.id, file.status])).toEqual([
          ['already-done', 'uploaded'],
          ['target-file', expectedStatus],
          ['trailing-file', 'queued']
        ]);
        expect(persisted?.attachments[0]?.markup).toBe(preUploaded.markup);
        expect(hook.result.current.draft?.attachments).toEqual(persisted?.attachments);
        expect(runtime.onSessionExpired).not.toHaveBeenCalled();
        expect(runtime.requestAccountRecheck).not.toHaveBeenCalled();
        expect(mockDeletedFiles).toEqual([]);
      } finally {
        await hook.unmount();
      }
    }
  );

  it.each([
    ['json-permission', '{"errors":["您没有权限上传此类型附件"]}', 'application/json'],
    ['plain-html', '<html><body>Access Denied</body></html>', 'text/html']
  ] satisfies [string, string, string][])(
    'locks retry and keeps verification closed for unconfirmed linux.do 403 (%s)',
    async (_kind, body, contentType) => {
      const saved = { ...emptyTopicDraft('linuxdo', 'linuxdo:123'), revision: 1, categoryId: '4' };
      saved.attachments = [
        {
          ...attachment(saved, 'denied-file'),
          name: 'denied.pdf',
          mimeType: 'application/pdf',
          kind: 'attachment',
          status: 'queued'
        }
      ];
      const transport = createTopicProofTransport('success');
      let uploadPosts = 0;
      const fetcher: Fetcher = async (url, init) => {
        prepareRequestToSend(init);
        if (url.endsWith('/uploads.json') && init?.method === 'POST') {
          uploadPosts += 1;
          return new Response(body, { status: 403, headers: { 'content-type': contentType } });
        }
        return transport.fetcher(url, init);
      };
      const openAccount = jest.fn<TopicComposerRouteRuntimeValue['openAccount']>();
      const runtime = { ...runtimeFor('123', fetcher), openAccount };
      const hook = await setup(saved, runtime);
      try {
        await act(async () => {
          await hook.result.current.uploadFiles(saved.attachments, false);
        });
        expect(uploadPosts).toBe(1);
        expect(openAccount).not.toHaveBeenCalled();
        expect(hook.result.current.error).toContain('上传结果未知');
        expect((await loadTopicDraft('linuxdo', saved.identityKey))?.attachments[0]).toMatchObject({
          id: 'denied-file',
          status: 'unknown',
          error: expect.stringContaining('上传结果未知')
        });
      } finally {
        await hook.unmount();
      }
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
    saved.attachments = [
      {
        ...attachment(saved, 'inflight-file'),
        name: 'inflight.pdf',
        mimeType: 'application/pdf',
        kind: 'attachment',
        status: 'queued'
      }
    ];
    const transport = createTopicProofTransport('success');
    const uploadResponse = deferred<Response>();
    let uploadPosts = 0;
    const fetcher: Fetcher = (url, init) => {
      prepareRequestToSend(init);
      if (url.endsWith('/uploads.json') && init?.method === 'POST') {
        uploadPosts += 1;
        return uploadResponse.promise;
      }
      return transport.fetcher(url, init);
    };
    const openAccount = jest.fn<TopicComposerRouteRuntimeValue['openAccount']>();
    let ticketCurrent = true;
    const baseRuntime = {
      ...runtimeFor('123', fetcher),
      openAccount,
      isWritableSessionTicketCurrent: () => ticketCurrent
    };
    const hook = await setup(saved, baseRuntime);
    let pending!: Promise<string | undefined>;
    try {
      await act(() => {
        pending = hook.result.current.uploadFiles(saved.attachments, false);
      });
      await waitFor(() => expect(uploadPosts).toBe(1));

      if (invalidation === 'invalidated-draft') {
        const external = { ...saved, revision: saved.revision + 2, title: '其他页面已更新的草稿' };
        expect(await saveTopicDraft(external, saved.revision + 1)).toBe(true);
      } else if (invalidation === 'disabled-source') {
        await hook.rerender({
          owner: {
            ...baseRuntime,
            enabledSources: ['nodeseek', 'yaohuo']
          }
        });
      } else if (invalidation === 'switched-account') {
        await hook.rerender({ owner: { ...runtimeFor('456', fetcher), openAccount } });
      } else if (invalidation === 'changed-session-epoch') {
        await hook.rerender({
          owner: {
            ...baseRuntime,
            sessionEpochs: { ...baseRuntime.sessionEpochs, linuxdo: 1 }
          }
        });
      } else if (invalidation === 'expired-ticket') {
        ticketCurrent = false;
      } else if (invalidation === 'background-app') {
        await act(() => {
          focusManager.setFocused(false);
        });
        await hook.rerender({ owner: { ...baseRuntime, appActive: false } });
      } else if (invalidation === 'inactive-page') {
        await hook.rerender({ owner: baseRuntime, active: false });
      } else {
        await hook.unmount();
      }

      await act(async () => {
        uploadResponse.resolve(
          new Response('<html>验证</html>', {
            status: 403,
            headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' }
          })
        );
        await pending;
      });

      expect(uploadPosts).toBe(1);
      expect(openAccount).not.toHaveBeenCalled();
      if (invalidation === 'switched-account') {
        await waitFor(() => expect(hook.result.current.draft?.identityKey).toBe('linuxdo:456'));
        expect(hook.result.current.error).toBe('');
        expect((await loadTopicDraft('linuxdo', 'linuxdo:123'))?.attachments[0]?.status).toBe('unknown');
      }
    } finally {
      uploadResponse.resolve(response('{"url":"https://img.invalid/cleanup.pdf"}'));
      if (invalidation !== 'unmounted-page') await hook.unmount();
    }
  });

  it('clears a prior snapshot failure only after a successful flush of the same already-saved revision', async () => {
    const saved = storedDraft();
    const hook = await setup(saved);
    const requestSnapshot = jest.fn<() => Promise<ComposerSnapshot>>();
    requestSnapshot.mockRejectedValueOnce(new Error('无法取得最新正文，草稿已保留'));
    requestSnapshot.mockResolvedValue(snapshot(saved.body));
    hook.result.current.editorRef.current = editorHandle({ requestSnapshot });
    await act(async () => {
      expect(await hook.result.current.leave()).toBe(false);
    });
    expect(hook.result.current.saveStatus).toContain('无法取得最新正文');
    await act(async () => {
      expect(await hook.result.current.leave()).toBe(true);
    });
    expect(hook.result.current.saveStatus).toBe('已保存到本机');
    expect((await loadTopicDraft(saved.source, saved.identityKey))?.revision).toBe(saved.revision);
  });

  it('persists confirmed text across a picker without racing the paused editor on resume', async () => {
    const saved = storedDraft();
    const hook = await setup(saved);
    const onAppState = jest.mocked(AppState.addEventListener).mock.calls.findLast(([event]) => event === 'change')![1];
    const requestSnapshot = jest.fn(async () => {
      throw new Error('无法取得最新正文，草稿已保留');
    });
    hook.result.current.editorRef.current = editorHandle({ requestSnapshot });
    await act(() => hook.result.current.acceptSnapshot(snapshot('最后确认的正文'), saved.id));
    await act(() => onAppState('background'));
    await waitFor(async () => {
      expect((await loadTopicDraft(saved.source, saved.identityKey))?.body).toBe('最后确认的正文');
    });
    expect(requestSnapshot).not.toHaveBeenCalled();
    await act(() => onAppState('active'));
    expect(requestSnapshot).not.toHaveBeenCalled();
    expect(hook.result.current.saveStatus).toBe('已保存到本机');
    await act(async () => {
      hook.result.current.acceptSnapshot(snapshot('最后确认的正文和最后输入的字'), saved.id);
    });
    await waitFor(async () => {
      expect((await loadTopicDraft(saved.source, saved.identityKey))?.body).toBe('最后确认的正文和最后输入的字');
    });
    await act(() => onAppState('active'));
    expect(requestSnapshot).not.toHaveBeenCalled();
    expect(hook.result.current.saveStatus).toBe('已保存到本机');
  });

  it('keeps background disk failures visible and refuses leaving until the confirmed draft can be saved', async () => {
    const saved = storedDraft();
    const hook = await setup(saved);
    const onAppState = jest.mocked(AppState.addEventListener).mock.calls.findLast(([event]) => event === 'change')![1];
    const requestSnapshot = jest.fn(async () => snapshot('未落盘的正文'));
    hook.result.current.editorRef.current = editorHandle({ requestSnapshot });
    await act(() => hook.result.current.acceptSnapshot(snapshot('未落盘的正文'), saved.id));
    mockDiskFailure = true;
    await act(() => onAppState('background'));
    await waitFor(() => expect(hook.result.current.saveStatus).toContain('disk unavailable'));
    expect(requestSnapshot).not.toHaveBeenCalled();
    await act(async () => {
      expect(await hook.result.current.leave()).toBe(false);
    });
    expect((await loadTopicDraft(saved.source, saved.identityKey))?.body).toBe(saved.body);
    expect(hook.result.current.draft?.body).toBe('未落盘的正文');
  });

  it('does not replace the new account save status with an old snapshot rejection', async () => {
    const hook = await setup();
    const previous = deferred<ComposerSnapshot>();
    const requestSnapshot = jest.fn<() => Promise<ComposerSnapshot>>();
    requestSnapshot.mockReturnValueOnce(previous.promise).mockResolvedValue(snapshot('保留的正文'));
    hook.result.current.editorRef.current = editorHandle({ requestSnapshot });
    let leaving!: Promise<boolean>;
    await act(() => {
      leaving = hook.result.current.leave();
    });
    await hook.rerender({ owner: runtimeFor('456') });
    await waitFor(() => expect(hook.result.current.draft?.identityKey).toBe('nodeseek:456'));
    const status = hook.result.current.saveStatus;
    await act(async () => {
      previous.reject(new Error('无法取得最新正文，草稿已保留'));
      expect(await leaving).toBe(false);
    });
    expect(hook.result.current.saveStatus).toBe(status);
  });

  it('automatically retries the optional emoji catalog without losing rules or the draft', async () => {
    const transport = createTopicProofTransport('success');
    const first = deferred<Record<string, string>>();
    const previous = deferred<Record<string, string>>();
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
    const rules = hook.result.current.context;
    await waitFor(() => expect(getEmojiUrls).toHaveBeenCalledTimes(1));
    jest.useFakeTimers();
    try {
      await act(async () => first.reject(new Error('offline')));
      await act(async () => jest.advanceTimersByTimeAsync(1_000));
      expect(getEmojiUrls).toHaveBeenCalledTimes(2);
      await act(async () => jest.advanceTimersByTimeAsync(2_000));
      expect(getEmojiUrls).toHaveBeenCalledTimes(3);
      const previousSignal = getEmojiUrls.mock.calls[2]![0].signal;
      await act(() => {
        focusManager.setFocused(false);
      });
      await hook.rerender({ owner: { ...owner, appActive: false } });
      expect(previousSignal?.aborted).toBe(true);
      await act(async () => previous.resolve({ heart: 'https://linux.do/obsolete-heart.png' }));
      await act(async () => jest.advanceTimersByTimeAsync(60_000));
      expect(getEmojiUrls).toHaveBeenCalledTimes(3);
      expect(hook.result.current.emojiUrls).toEqual({});
      await act(() => {
        focusManager.setFocused(true);
      });
      await hook.rerender({ owner });
      await act(async () => jest.advanceTimersByTimeAsync(1));
      expect(hook.result.current.emojiUrls).toEqual({ heart: 'https://linux.do/recovered-heart.png' });
      await act(async () => jest.advanceTimersByTimeAsync(60_000));
      expect(getEmojiUrls).toHaveBeenCalledTimes(4);
      expect(hook.result.current.context).toBe(rules);
      expect(hook.result.current.contextLoading).toBe(false);
      expect(hook.result.current.draft?.body).toBe(saved.body);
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
    const previous = deferred<Record<string, string>>();
    const current = deferred<Record<string, string>>();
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
      jest
        .spyOn(Alert, 'alert')
        .mockImplementation((_title, _message, buttons) =>
          buttons?.find((button) => button.text === '丢弃')?.onPress?.()
        );
      await act(async () => hook.result.current.discard());
    }
    await waitFor(() => expect(getEmojiUrls).toHaveBeenCalledTimes(2));
    expect(previousSignal?.aborted).toBe(true);
    const draft = hook.result.current.draft;
    expect(draft?.id).not.toBe(saved.id);
    jest.useFakeTimers();
    try {
      await act(async () => previous.resolve({ heart: 'https://linux.do/obsolete-heart.png' }));
      await act(async () => jest.advanceTimersByTimeAsync(60_000));
      expect(getEmojiUrls).toHaveBeenCalledTimes(2);
      expect(hook.result.current.emojiUrls).toEqual({});
      await act(async () => current.resolve({ heart: 'https://linux.do/current-heart.png' }));
      expect(hook.result.current.emojiUrls).toEqual({ heart: 'https://linux.do/current-heart.png' });
      expect(hook.result.current.draft).toEqual(draft);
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
    const emojis = deferred<Record<string, string>>();
    const notify = jest.fn();
    const owner = {
      ...runtimeFor('123', transport.fetcher),
      getEmojiUrls: () => emojis.promise,
      notify
    };
    const saved = { ...emptyTopicDraft('linuxdo', 'linuxdo:123'), revision: 1 };
    const hook = await setup(saved, owner);
    const loaded = hook.result.current.context;
    expect(hook.result.current.contextLoading).toBe(false);
    await act(async () => {
      emojis.reject(
        Object.assign(new Error('linux.do 需要完成 Cloudflare 验证'), {
          source: 'linuxdo',
          verificationRequired: true
        })
      );
    });
    await waitFor(() => expect(hook.result.current.contextLoading).toBe(false));
    expect(hook.result.current.context).toEqual(loaded);
    expect(hook.result.current.contextError).toBe('');
    expect(hook.result.current.contextNeedsVerification).toBe(false);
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
    const owner = { ...runtime, fetcher: native, getLinuxDoTopicCreationContext: loadRules };
    const hook = await renderHook(() =>
      useTopicComposerController({
        runtime: owner,
        intent: { kind: 'create', initialSource: 'linuxdo' },
        active: true,
        onPosted: () => {},
        onAccepted: () => {}
      })
    );
    await waitFor(() => expect(hook.result.current.context?.source).toBe('linuxdo'));
    expect(loadRules).toHaveBeenCalledTimes(1);
    expect(loadRules).toHaveBeenCalledWith({ source: 'linuxdo', signal: expect.any(AbortSignal) });
    expect(native).not.toHaveBeenCalled();
  });

  it.each([true, false])('offers explicit account verification only for an authentication error (%s)', async (auth) => {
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
    const hook = await renderHook(() =>
      useTopicComposerController({
        runtime,
        intent: { kind: 'create', initialSource: 'linuxdo' },
        active: true,
        onPosted: () => {},
        onAccepted: () => {}
      })
    );
    await waitFor(() => expect(hook.result.current.contextError).toBe('规则读取受阻'));
    expect(hook.result.current.contextNeedsVerification).toBe(auth);
    expect(openAccount).not.toHaveBeenCalled();
    blocked = false;
    await act(() => hook.result.current.reloadContext());
    expect(hook.result.current.contextError).toBe('');
    expect(hook.result.current.contextNeedsVerification).toBe(false);
    await waitFor(() => expect(hook.result.current.context?.source).toBe('linuxdo'));
    expect(openAccount).not.toHaveBeenCalled();
    expect(transport.writes).toEqual([]);
  });

  it('retains the edited draft and refuses leaving or changing sites when durable save fails', async () => {
    const hook = await setup();
    await act(() => hook.result.current.change((draft) => ({ ...draft, title: '未保存的新标题' })));
    mockDiskFailure = true;
    await act(async () => {
      expect(await hook.result.current.leave()).toBe(false);
      await hook.result.current.switchSource('yaohuo');
    });
    expect(hook.result.current.source).toBe('nodeseek');
    expect(hook.result.current.draft?.title).toBe('未保存的新标题');
    expect(hook.result.current.saveStatus).toContain('保存失败');
    mockDiskFailure = false;
    await act(async () => {
      expect(await hook.result.current.leave()).toBe(true);
    });
    expect((await loadTopicDraft('nodeseek', 'nodeseek:123'))?.title).toBe('未保存的新标题');
  });

  it('retains the original account draft after a failed account transition and restores the new account only after retry saves it', async () => {
    const hook = await setup();
    await act(() => hook.result.current.change((draft) => ({ ...draft, body: '账号 A 的未保存内容' })));
    mockDiskFailure = true;
    await hook.rerender({ owner: runtimeFor('456') });
    await waitFor(() => expect(hook.result.current.error).toContain('disk unavailable'));
    expect(hook.result.current.draft?.identityKey).toBe('nodeseek:123');
    await act(() => hook.result.current.change((draft) => ({ ...draft, body: '不能写入账号 B' })));
    expect(hook.result.current.draft?.body).toBe('账号 A 的未保存内容');
    mockDiskFailure = false;
    await act(() => hook.result.current.retryDraft());
    await waitFor(() => expect(hook.result.current.draft?.identityKey).toBe('nodeseek:456'));
    expect(hook.result.current.draft?.body).toBe('');
    expect((await loadTopicDraft('nodeseek', 'nodeseek:123'))?.body).toBe('账号 A 的未保存内容');
  });

  it('preserves both writers until the user explicitly leaves the conflicting editor', async () => {
    const saved = storedDraft();
    const hook = await setup(saved);
    const other = await setup(saved);
    await act(() => other.result.current.change((draft) => ({ ...draft, title: '其他页面改动' })));
    await act(async () => expect(await other.result.current.leave()).toBe(true));
    await act(() => {
      hook.result.current.change((draft) => ({ ...draft, body: '第一次输入' }));
      hook.result.current.change((draft) => ({ ...draft, body: '第二次输入' }));
    });
    const confirmExit = jest
      .spyOn(Alert, 'alert')
      .mockImplementation((_title, _message, buttons) =>
        buttons?.find((button) => button.style === 'cancel')?.onPress?.()
      );
    await act(async () => {
      expect(await hook.result.current.leave()).toBe(false);
    });
    expect(hook.result.current.draft?.body).toBe('第二次输入');
    expect(hook.result.current.saveStatus).toContain('其他页面更新');
    expect(confirmExit).toHaveBeenCalledTimes(1);
    confirmExit.mockImplementation((_title, _message, buttons) =>
      buttons?.find((button) => button.text === '放弃本页修改并返回')?.onPress?.()
    );
    await act(async () => expect(await hook.result.current.leave()).toBe(true));
    expect(await loadTopicDraft(saved.source, saved.identityKey)).toMatchObject({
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
    await act(() => hook.result.current.removeAttachment(first));
    expect((await loadTopicDraft(saved.source, saved.identityKey))?.attachments).toEqual([second]);
    expect(mockDeletedFiles).toEqual([first.uri]);
  });

  it('persists missing-file recovery with a newer revision and preserves the rest of the draft', async () => {
    const saved = storedDraft();
    saved.attachments = [attachment(saved)];
    mockMissingFiles = true;
    const hook = await setup(saved);
    expect(hook.result.current.draft?.body).toBe(saved.body);
    const restored = await loadTopicDraft('nodeseek', 'nodeseek:123');
    expect(restored?.revision).toBe(2);
    expect(restored?.attachments[0]).toMatchObject({ status: 'failed', error: '本机附件已丢失或变化，请重新选择文件' });
  });

  it('keeps the draft and all attachment files when discard cannot commit', async () => {
    const saved = storedDraft();
    saved.attachments = [attachment(saved)];
    const hook = await setup(saved);
    jest
      .spyOn(Alert, 'alert')
      .mockImplementation((_title, _message, buttons) =>
        buttons?.find((button) => button.text === '丢弃')?.onPress?.()
      );
    mockDiskFailure = true;
    await act(async () => {
      await hook.result.current.discard();
    });
    expect(hook.result.current.draft?.id).toBe(saved.id);
    expect(mockDeletedFiles).toEqual([]);
    expect((await loadTopicDraft('nodeseek', saved.identityKey))?.id).toBe(saved.id);
  });

  it.each([false, true])(
    'keeps the draft after an old discard confirmation following navigation (returned=%s)',
    async (returned) => {
      const saved = storedDraft();
      saved.attachments = [attachment(saved)];
      const owner = runtimeFor();
      const hook = await setup(saved, owner);
      let answer: (() => void) | undefined;
      jest.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons) => {
        const press = buttons?.find((button) => button.text === '丢弃')?.onPress;
        answer = press ? () => press() : undefined;
      });
      let discard!: Promise<void>;
      await act(() => {
        discard = hook.result.current.discard();
      });
      if (!answer) throw new Error('Expected the real native discard prompt');
      await hook.rerender({ owner, active: false });
      if (returned) await hook.rerender({ owner, active: true });
      const discardAnswer = answer;
      await act(async () => {
        discardAnswer();
        await discard;
      });
      expect({
        storedDraftId: (await loadTopicDraft(saved.source, saved.identityKey))?.id,
        deletedFiles: mockDeletedFiles
      }).toEqual({
        storedDraftId: saved.id,
        deletedFiles: []
      });
    }
  );

  it('starts one transient placeholder per file before HTTP and durably records each link before replacing it', async () => {
    const begin = deferred<string>();
    const firstUpload = deferred<Response>();
    const saved = storedDraft();
    saved.attachments = [attachment(saved), attachment(saved, 'file-two')];
    let posts = 0;
    const hook = await setup(
      saved,
      runtimeFor('123', async (url, init) => {
        prepareRequestToSend(init);
        if (url.includes('api.nodeimage')) {
          posts++;
          return posts === 1 ? firstUpload.promise : response('{"url":"https://img.invalid/two.gif"}');
        }
        return response(`<script>decode('${config}')</script>`);
      })
    );
    const beginImageUpload = jest
      .fn<() => Promise<string>>()
      .mockReturnValueOnce(begin.promise)
      .mockResolvedValueOnce('second-placeholder');
    const finishImageUpload = jest.fn(async (id: string, markup?: string) => {
      if (!markup) return;
      const savedNow = await loadTopicDraft(saved.source, saved.identityKey);
      const index = id === 'first-placeholder' ? 0 : 1;
      expect(savedNow?.attachments[index]).toMatchObject({ status: 'uploaded', markup });
      expect(savedNow?.body).toBe(saved.body);
    });
    const insertMarkup = jest.fn(async () => {});
    hook.result.current.editorRef.current = editorHandle({ beginImageUpload, finishImageUpload, insertMarkup });
    let pending!: Promise<string | undefined>;
    await act(() => {
      pending = hook.result.current.uploadFiles(saved.attachments);
    });
    await waitFor(() => expect(beginImageUpload).toHaveBeenCalledTimes(1));
    expect(posts).toBe(0);
    expect((await loadTopicDraft(saved.source, saved.identityKey))?.body).toBe(saved.body);
    await act(async () => {
      begin.resolve('first-placeholder');
    });
    await waitFor(() => expect(posts).toBe(1));
    await act(async () => {
      firstUpload.resolve(response('{"url":"https://img.invalid/one.gif"}'));
      await pending;
    });
    expect(beginImageUpload).toHaveBeenCalledTimes(2);
    expect(finishImageUpload).toHaveBeenNthCalledWith(1, 'first-placeholder', expect.stringContaining('/one.gif'));
    expect(finishImageUpload).toHaveBeenNthCalledWith(2, 'second-placeholder', expect.stringContaining('/two.gif'));
    expect(insertMarkup).not.toHaveBeenCalled();
    expect(posts).toBe(2);
  });

  it('clears a failed upload placeholder while preserving the local file and unknown receipt', async () => {
    const saved = storedDraft();
    saved.attachments = [attachment(saved)];
    const hook = await setup(
      saved,
      runtimeFor('123', async (url, init) => {
        prepareRequestToSend(init);
        if (url.includes('api.nodeimage')) throw new Error('connection lost');
        return response(`<script>decode('${config}')</script>`);
      })
    );
    const finishImageUpload = jest.fn<StructuredReplyComposerHandle['finishImageUpload']>(async () => {});
    hook.result.current.editorRef.current = editorHandle({ finishImageUpload });
    await act(async () => {
      await hook.result.current.uploadFiles(saved.attachments);
    });
    expect(finishImageUpload).toHaveBeenCalledWith('upload-placeholder');
    expect((await loadTopicDraft(saved.source, saved.identityKey))?.attachments[0]).toMatchObject({
      uri: saved.attachments[0]!.uri,
      status: 'unknown'
    });
    expect(mockDeletedFiles).toEqual([]);
  });

  it('sends no upload when the editor rejects its placeholder and preserves the file for retry', async () => {
    const saved = storedDraft();
    saved.attachments = [attachment(saved)];
    let posts = 0;
    const hook = await setup(
      saved,
      runtimeFor('123', async (url, init) => {
        prepareRequestToSend(init);
        if (url.includes('api.nodeimage')) posts++;
        return response(`<script>decode('${config}')</script>`);
      })
    );
    hook.result.current.editorRef.current = editorHandle({
      beginImageUpload: async () => {
        throw new Error('请先退出预览');
      }
    });
    await act(async () => {
      await hook.result.current.uploadFiles(saved.attachments);
    });
    expect(posts).toBe(0);
    expect(hook.result.current.error).toBe('请先退出预览');
    expect((await loadTopicDraft(saved.source, saved.identityKey))?.attachments[0]).toMatchObject({
      uri: saved.attachments[0]!.uri,
      status: 'failed',
      error: '请先退出预览'
    });
    expect(mockDeletedFiles).toEqual([]);
  });

  it('keeps an uploaded link in the original account when its response arrives after an account switch', async () => {
    const upload = deferred<Response>();
    let sent = false;
    const fetcher: Fetcher = async (url, init) => {
      prepareRequestToSend(init);
      if (url.includes('api.nodeimage')) {
        sent = true;
        return upload.promise;
      }
      return response(`<script>decode('${config}')</script>`);
    };
    const saved = storedDraft();
    saved.attachments = [attachment(saved)];
    const hook = await setup(saved, runtimeFor('123', fetcher));
    const oldFinish = jest.fn<StructuredReplyComposerHandle['finishImageUpload']>(async () => {});
    const newFinish = jest.fn(async () => {});
    hook.result.current.editorRef.current = editorHandle({ finishImageUpload: oldFinish });
    let pending!: Promise<string | undefined>;
    await act(() => {
      pending = hook.result.current.uploadFiles(saved.attachments);
    });
    await waitFor(() => expect(sent).toBe(true));
    await hook.rerender({ owner: runtimeFor('456', fetcher) });
    hook.result.current.editorRef.current = editorHandle({ finishImageUpload: newFinish });
    await act(async () => {
      upload.resolve(response('{"links":{"direct":"https://img.invalid/one.gif"}}'));
      await pending;
    });
    await waitFor(() => expect(hook.result.current.draft?.identityKey).toBe('nodeseek:456'));
    expect(hook.result.current.draft?.attachments).toEqual([]);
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
    const owner = runtimeFor('123', async (url, init) => {
      prepareRequestToSend(init);
      if (url.includes('api.nodeimage')) {
        posts++;
        return response('{"url":"https://img.invalid/new-key.gif"}');
      }
      return response(`<script>decode('${config}')</script>`);
    });
    owner.ensureNodeImageApiKey = async () => {
      jest.mocked(currentNodeImageApiKeyGeneration).mockReturnValue(2);
      return 'new-key';
    };
    const saved = storedDraft();
    saved.attachments = [attachment(saved)];
    const hook = await setup(saved, owner);
    const beginImageUpload = jest.fn(async () => 'host-upload-placeholder');
    const finishImageUpload = jest.fn(async () => {});
    hook.result.current.editorRef.current = editorHandle({ beginImageUpload, finishImageUpload });
    await act(async () => {
      await hook.result.current.uploadFiles(saved.attachments, false);
    });
    expect(hook.result.current.error).toBe('');
    expect(posts).toBe(1);
    expect(hook.result.current.draft?.attachments[0]?.status).toBe('uploaded');
    expect(beginImageUpload).not.toHaveBeenCalled();
    expect(finishImageUpload).not.toHaveBeenCalled();
  });

  it.each(['leave', 'switch'] as const)(
    'finishes attachment insertion before making the editor read only for %s',
    async (action) => {
      const upload = deferred<Response>();
      let sent = false;
      const saved = storedDraft();
      saved.attachments = [attachment(saved)];
      const hook = await setup(
        saved,
        runtimeFor('123', async (url, init) => {
          prepareRequestToSend(init);
          if (url.includes('api.nodeimage')) {
            sent = true;
            return upload.promise;
          }
          return response(`<script>decode('${config}')</script>`);
        })
      );
      let body = saved.body;
      hook.result.current.editorRef.current = editorHandle({
        requestSnapshot: async () => snapshot(body),
        finishImageUpload: async (_id, markup) => {
          if (!markup) return;
          if (hook.result.current.traveling) throw new Error('请先退出预览');
          body += '\n' + markup;
        }
      });
      let pending!: Promise<string | undefined>;
      await act(() => {
        pending = hook.result.current.uploadFiles(saved.attachments);
      });
      await waitFor(() => expect(sent).toBe(true));
      let chooseWait: (() => void) | undefined;
      jest.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons) => {
        const onPress = buttons?.find((button) => button.text === '等待上传完成')?.onPress;
        if (onPress) chooseWait = () => onPress();
      });
      let departure!: Promise<boolean | void>;
      await act(() => {
        departure = action === 'leave' ? hook.result.current.leave() : hook.result.current.switchSource('linuxdo');
      });
      try {
        expect(chooseWait).toBeDefined();
        expect(hook.result.current.traveling).toBe(false);
        expect(hook.result.current.change((draft) => ({ ...draft, title: '不应改动' }))).toBe(false);
        await act(async () => {
          chooseWait?.();
          upload.resolve(response('{"url":"https://img.invalid/wait.gif"}'));
          await pending;
          if (action === 'leave') expect(await departure).toBe(true);
          else await departure;
        });
        expect(await loadTopicDraft(saved.source, saved.identityKey)).toMatchObject({
          title: saved.title,
          body: expect.stringContaining('https://img.invalid/wait.gif')
        });
        if (action === 'switch') expect(hook.result.current.source).toBe('linuxdo');
      } finally {
        await act(async () => {
          chooseWait?.();
          upload.resolve(response('{"url":"https://img.invalid/wait.gif"}'));
          await Promise.all([pending, departure]);
        });
        await hook.unmount();
      }
    }
  );

  it('makes staying during an upload explicit and preserves a confirmed link when editor insertion fails', async () => {
    const upload = deferred<Response>();
    let sent = false;
    const saved = storedDraft();
    saved.attachments = [attachment(saved)];
    const hook = await setup(
      saved,
      runtimeFor('123', async (url, init) => {
        prepareRequestToSend(init);
        if (url.includes('api.nodeimage')) {
          sent = true;
          return upload.promise;
        }
        return response(`<script>decode('${config}')</script>`);
      })
    );
    hook.result.current.editorRef.current = editorHandle({
      finishImageUpload: async (_id, markup) => {
        if (markup) throw new Error('编辑器插入失败');
      }
    });
    let pending!: Promise<string | undefined>;
    await act(() => {
      pending = hook.result.current.uploadFiles(saved.attachments);
    });
    await waitFor(() => expect(sent).toBe(true));
    jest.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons) => {
      expect(buttons?.map((button) => button.text)).toEqual(['留在此页', '取消剩余上传', '等待上传完成']);
      buttons?.[0]?.onPress?.();
    });
    await act(async () => {
      expect(await hook.result.current.leave()).toBe(false);
    });
    await act(async () => {
      upload.resolve(response('{"url":"https://img.invalid/retained.gif"}'));
      await pending;
    });
    expect((await loadTopicDraft('nodeseek', saved.identityKey))?.attachments[0]?.status).toBe('uploaded');
    expect(hook.result.current.error).toContain('附件已上传，可从上传记录再次插入');
  });

  it('keeps the draft open while an uploaded toolbar image is waiting for its insertion receipt', async () => {
    const saved = storedDraft();
    const hook = await setup(saved, runtimeFor());
    let pending = true;
    const image = '![图](https://upload.invalid/one.png)';
    const requestSnapshot = jest.fn(async () => ({
      markdown: pending ? saved.body : saved.body + image,
      mode: 'source' as const,
      revision: 1,
      isEmpty: false,
      validationIssues: [],
      pendingNodeSeekPolls: []
    }));
    hook.result.current.editorRef.current = Object.assign(editorHandle({ requestSnapshot }), {
      hasPendingImageInsert: () => pending
    });
    await act(async () => {
      expect(await hook.result.current.leave()).toBe(false);
    });
    expect(hook.result.current.error).toContain('图片');
    expect(requestSnapshot).not.toHaveBeenCalled();
    pending = false;
    await act(async () => {
      expect(await hook.result.current.leave()).toBe(true);
    });
    expect((await loadTopicDraft(saved.source, saved.identityKey))?.body).toBe(saved.body + image);
  });

  it.each(['known', 'zero', 'unavailable'] as const)(
    'rejects a 24 MiB topic image with %s source size',
    async (sourceSize) => {
      const saved = storedDraft();
      const hook = await setup(saved);
      const uri = 'file:///oversize.gif';
      mockFileSizes.set(uri, 24 * 1024 * 1024);
      if (sourceSize !== 'known') mockFileSizeResults.set(uri, sourceSize);
      jest.mocked(DocumentPicker.getDocumentAsync).mockResolvedValueOnce({
        canceled: false,
        assets: [{ uri, name: 'oversize.gif', mimeType: 'image/gif', lastModified: 0 }]
      });
      await act(async () => {
        await hook.result.current.pickAttachments('image');
      });
      expect(hook.result.current.error).toContain('图片不能超过 20MB');
      expect((await loadTopicDraft('nodeseek', saved.identityKey))?.attachments).toEqual([]);
      expect(mockCopiedFiles.size).toBe(sourceSize === 'known' ? 0 : 1);
      expect(mockDeletedFiles).toEqual([...mockCopiedFiles]);
    }
  );

  it('uploads the other selected images when copying a single file fails', async () => {
    const saved = storedDraft();
    const hook = await setup(
      saved,
      runtimeFor('123', async (url, init) => {
        prepareRequestToSend(init);
        return url.includes('api.nodeimage')
          ? response('{"url":"https://img.invalid/retained.gif"}')
          : response(`<script>decode('${config}')</script>`);
      })
    );
    const names = ['first.gif', 'broken.gif', 'last.gif'];
    mockCopyFailures.add('file:///broken.gif');
    jest.mocked(DocumentPicker.getDocumentAsync).mockResolvedValueOnce({
      canceled: false,
      assets: names.map((name) => ({ uri: `file:///${name}`, name, mimeType: 'image/gif', size: 20, lastModified: 0 }))
    });

    await act(async () => {
      await hook.result.current.pickAttachments('image', true);
    });
    expect(
      (await loadTopicDraft('nodeseek', saved.identityKey))?.attachments.map(({ name, status }) => [name, status])
    ).toEqual([
      ['first.gif', 'uploaded'],
      ['last.gif', 'uploaded']
    ]);
    expect(hook.result.current.error).toContain('broken.gif');
  });

  it.each(['panel', 'toolbar'] as const)('keeps a stored attachment while the %s picker is open', async (origin) => {
    const picker = deferred<DocumentPicker.DocumentPickerResult>();
    const saved = storedDraft();
    const file = attachment(saved);
    saved.attachments = [file];
    mockCopiedFiles.add(file.uri);
    jest.mocked(DocumentPicker.getDocumentAsync).mockReturnValueOnce(picker.promise);
    const hook = await setup(saved);
    let picking!: Promise<string | undefined | void>;
    await act(() => {
      picking = hook.result.current.pickAttachments('image', origin === 'toolbar');
    });
    await waitFor(() => expect(DocumentPicker.getDocumentAsync).toHaveBeenCalledTimes(1));
    expect(hook.result.current.isAttachmentUploadInProgress()).toBe(origin === 'panel');

    const alert = jest.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons) => {
      buttons?.find((button) => button.style === 'cancel')?.onPress?.();
    });
    await act(async () => {
      await hook.result.current.submit();
      await hook.result.current.discard();
      await hook.result.current.removeAttachment(file);
      picker.resolve({ canceled: true, assets: null });
      await picking;
    });
    expect(hook.result.current.errors).toEqual({});
    expect(alert).not.toHaveBeenCalled();
    expect(hook.result.current.isAttachmentUploadInProgress()).toBe(false);
    expect((await loadTopicDraft('nodeseek', saved.identityKey))?.attachments).toEqual([file]);
  });

  it('retains picked files without uploading when the app backgrounds before auto-upload starts', async () => {
    const picker = deferred<DocumentPicker.DocumentPickerResult>();
    const apiKeyGate = deferred<string | null>();
    let requestedApiKey = false;
    jest.mocked(DocumentPicker.getDocumentAsync).mockReturnValueOnce(picker.promise);
    let posts = 0;
    const owner = {
      ...runtimeFor('123', async (_url, init) => {
        prepareRequestToSend(init);
        if (init?.method === 'POST') posts++;
        return response(`<script>decode('${config}')</script>`);
      }),
      ensureNodeImageApiKey: () => {
        requestedApiKey = true;
        return apiKeyGate.promise;
      }
    };
    const prompt = jest.spyOn(Alert, 'alert');
    const saved = storedDraft();
    const hook = await setup(saved, owner);
    let pending!: Promise<string | undefined | void>;
    await act(() => {
      pending = hook.result.current.pickAttachments('image');
    });
    await waitFor(() => expect(DocumentPicker.getDocumentAsync).toHaveBeenCalled());
    await act(async () => {
      picker.resolve({
        canceled: false,
        assets: [{ uri: 'file:///picker.gif', name: 'picker.gif', mimeType: 'image/gif', size: 20, lastModified: 0 }]
      });
    });
    await waitFor(() => expect(requestedApiKey).toBe(true));
    await act(() => {
      focusManager.setFocused(false);
    });
    await hook.rerender({ owner: { ...owner, appActive: false } });
    await act(async () => {
      apiKeyGate.resolve('fixture-key');
      await pending;
    });
    expect(hook.result.current.draft?.attachments).toHaveLength(1);
    expect((await loadTopicDraft('nodeseek', saved.identityKey))?.attachments[0]).toMatchObject({
      name: 'picker.gif',
      status: 'queued'
    });
    expect(prompt).not.toHaveBeenCalled();
    expect(posts).toBe(0);
    expect(hook.result.current.error).toBe('');
    await act(() => {
      focusManager.setFocused(true);
    });
    await hook.rerender({ owner });
    expect(hook.result.current.draft?.attachments).toHaveLength(1);
  });

  it('releases the picker copy after the draft stores its own attachment', async () => {
    const saved = storedDraft();
    const owner = runtimeFor('123');
    const hook = await setup(saved, owner);
    const uri = 'file:///cache/DocumentPicker/12345678-1234-1234-1234-123456789abc.gif';
    jest.mocked(DocumentPicker.getDocumentAsync).mockResolvedValueOnce({
      canceled: false,
      assets: [{ uri, name: 'picker.gif', mimeType: 'image/gif', size: 20, lastModified: 0 }]
    });
    await act(async () => {
      await hook.result.current.pickAttachments('image');
    });
    expect(mockCopiedFiles.size).toBe(1);
    expect(mockDeletedFiles).toContain(uri);
    expect(mockDeletedFiles).not.toContain([...mockCopiedFiles][0]);
  });

  it('rejects picked files when the writable ticket expires even before the foreground commit', async () => {
    const picker = deferred<DocumentPicker.DocumentPickerResult>();
    jest.mocked(DocumentPicker.getDocumentAsync).mockReturnValueOnce(picker.promise);
    const owner = runtimeFor();
    const hook = await setup(storedDraft(), owner);
    const prompt = jest.spyOn(Alert, 'alert');
    let pending!: Promise<string | undefined | void>;
    await act(() => {
      pending = hook.result.current.pickAttachments('image');
    });
    await waitFor(() => expect(DocumentPicker.getDocumentAsync).toHaveBeenCalled());
    await hook.rerender({
      owner: { ...owner, appActive: false, isWritableSessionTicketCurrent: () => false }
    });
    await act(async () => {
      picker.resolve({
        canceled: false,
        assets: [{ uri: 'file:///picker.gif', name: 'picker.gif', mimeType: 'image/gif', size: 20, lastModified: 0 }]
      });
      await pending;
    });
    expect(hook.result.current.draft?.attachments).toEqual([]);
    expect(prompt).not.toHaveBeenCalled();
    expect(hook.result.current.error).toBe('站点或账号已变化，请重新确认后重试');
  });

  it('ignores a picker result returned after its account was replaced', async () => {
    const picker = deferred<DocumentPicker.DocumentPickerResult>();
    jest.mocked(DocumentPicker.getDocumentAsync).mockReturnValueOnce(picker.promise);
    const hook = await setup();
    let pending!: Promise<string | undefined | void>;
    await act(() => {
      pending = hook.result.current.pickAttachments('image');
    });
    await waitFor(() => expect(DocumentPicker.getDocumentAsync).toHaveBeenCalled());
    await hook.rerender({ owner: runtimeFor('456') });
    await waitFor(() => expect(hook.result.current.draft?.identityKey).toBe('nodeseek:456'));
    await act(async () => {
      picker.resolve({
        canceled: false,
        assets: [{ uri: 'file:///picker.gif', name: 'picker.gif', mimeType: 'image/gif', size: 20, lastModified: 0 }]
      });
      await pending;
    });
    expect(hook.result.current.draft?.attachments).toEqual([]);
    expect(hook.result.current.error).toBe('');
  });

  it('requires remote review before discarding an unresolved upload and preserves a pre-dispatch retry error', async () => {
    const saved = storedDraft();
    saved.attachments = [{ ...attachment(saved), status: 'unknown' }];
    const hook = await setup(saved);
    hook.result.current.editorRef.current = editorHandle({
      beginImageUpload: async () => {
        throw new Error('编辑器不可用');
      }
    });
    const alerts = jest.spyOn(Alert, 'alert').mockImplementation((title, _message, buttons) => {
      const button =
        title === '丢弃当前草稿'
          ? buttons?.find((b) => b.style === 'cancel')
          : buttons?.find((b) => b.text === '已核对，重新上传');
      button?.onPress?.();
    });
    await act(async () => {
      await hook.result.current.discard();
    });
    expect(alerts.mock.calls[0]?.[1]).toContain('核对');
    await act(async () => {
      await hook.result.current.uploadFiles(saved.attachments);
    });
    expect(hook.result.current.error).toContain('编辑器不可用');
    expect((await loadTopicDraft('nodeseek', saved.identityKey))?.attachments[0]).toMatchObject({
      status: 'unknown',
      error: expect.stringContaining('上次上传结果未知')
    });
  });

  it('does not stack a navigation alert while confirming an upload retry', async () => {
    const saved = storedDraft();
    saved.attachments = [{ ...attachment(saved), status: 'unknown' }];
    const hook = await setup(saved);
    const alerts = jest.spyOn(Alert, 'alert').mockImplementation((title, _message, buttons) => {
      if (title !== '核对上次上传结果') buttons?.find((button) => button.style === 'cancel')?.onPress?.();
    });
    let pending!: Promise<string | undefined>;
    await act(() => {
      pending = hook.result.current.uploadFiles(saved.attachments, false);
    });
    await act(async () => {
      expect(await hook.result.current.leave()).toBe(false);
    });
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
    const prompt = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    jest.mocked(DocumentPicker.getDocumentAsync).mockResolvedValueOnce({
      canceled: false,
      assets: [{ uri: 'file:///clip.mov', name: 'clip.mov', mimeType: 'video/quicktime', size: 20, lastModified: 0 }]
    });
    let picking!: ReturnType<typeof hook.result.current.pickAttachments>;
    await act(() => {
      picking = hook.result.current.pickAttachments('video');
    });
    await waitFor(() => expect(prompt.mock.calls[0]?.[0]).toBe('确认视频格式'));
    await hook.rerender({ owner, active: false });
    await waitFor(() => expect(hook.result.current.attachmentPhase).toBe('idle'));
    await hook.rerender({ owner, active: true });
    await act(async () => {
      prompt.mock.calls[0]?.[2]?.find((button) => button.text === '继续上传')?.onPress?.();
      await picking;
    });
    expect(hook.result.current.draft?.attachments).toEqual([]);
    expect(transport.writes).toEqual([]);
    expect(mockCopiedFiles.size).toBe(0);
  });

  it.each(['leave', 'switch'] as const)(
    'ignores a stale %s confirmation after leaving and returning to the route',
    async (action) => {
      const saved = storedDraft();
      saved.attachments = [attachment(saved)];
      const upload = deferred<Response>();
      let dispatched = false;
      const owner = runtimeFor('123', async (url, init) => {
        prepareRequestToSend(init);
        if (url.includes('api.nodeimage')) {
          dispatched = true;
          return upload.promise;
        }
        return response(`<script>decode('${config}')</script>`);
      });
      const hook = await setup(saved, owner);
      let pending!: Promise<string | undefined>;
      await act(() => {
        pending = hook.result.current.uploadFiles(saved.attachments, false);
      });
      await waitFor(() => expect(dispatched).toBe(true));
      let cancel: (() => void) | undefined;
      jest.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons) => {
        const press = buttons?.find((button) => button.text === '取消剩余上传')?.onPress;
        cancel = press ? () => press() : undefined;
      });
      let travel!: Promise<boolean | void>;
      await act(() => {
        travel = action === 'switch' ? hook.result.current.switchSource('linuxdo') : hook.result.current.leave();
      });
      expect(cancel).toBeDefined();
      await hook.rerender({ owner, active: false });
      await hook.rerender({ owner, active: true });
      await act(async () => {
        cancel!();
        upload.resolve(response('{"url":"https://img.invalid/confirmed.gif"}'));
        await pending;
        await travel;
      });
      expect((await loadTopicDraft('nodeseek', saved.identityKey))?.attachments[0]?.status).toBe('unknown');
      expect(hook.result.current.source).toBe('nodeseek');
      if (action === 'leave') expect(await travel).toBe(false);
    }
  );

  it('retains earlier uploaded files and marks a dispatched canceled upload unknown before allowing leave', async () => {
    const waiting = deferred<Response>();
    let posts = 0;
    const saved = storedDraft();
    saved.attachments = [attachment(saved), attachment(saved, 'file-two')];
    const hook = await setup(
      saved,
      runtimeFor('123', async (url, init) => {
        prepareRequestToSend(init);
        if (url.includes('api.nodeimage')) {
          posts++;
          return posts === 1 ? response('{"url":"https://img.invalid/first.gif"}') : waiting.promise;
        }
        return response(`<script>decode('${config}')</script>`);
      })
    );
    let pending!: Promise<string | undefined>;
    await act(() => {
      pending = hook.result.current.uploadFiles(saved.attachments, false);
    });
    await waitFor(() => expect(posts).toBe(2));
    jest
      .spyOn(Alert, 'alert')
      .mockImplementation((_title, _message, buttons) =>
        buttons?.find((button) => button.text === '取消剩余上传')?.onPress?.()
      );
    await act(async () => {
      expect(await hook.result.current.leave()).toBe(true);
      await pending;
    });
    expect((await loadTopicDraft('nodeseek', saved.identityKey))?.attachments.map((file) => file.status)).toEqual([
      'uploaded',
      'unknown'
    ]);
    waiting.resolve(response('{"url":"https://img.invalid/late.gif"}'));
    jest
      .spyOn(Alert, 'alert')
      .mockImplementation((_title, _message, buttons) =>
        buttons?.find((button) => button.text === '取消')?.onPress?.()
      );
    await act(async () => {
      await hook.result.current.uploadFiles([hook.result.current.draft!.attachments[1]], false);
    });
    expect(posts).toBe(2);
  });

  it('settles 20 repeated picker and upload cancellation/retry cycles without losing receipts or retaining files', async () => {
    const saved = storedDraft();
    const transport = createTopicProofTransport('success');
    const responses: (Response | Promise<Response>)[] = [];
    const requests: Promise<Response>[] = [];
    const signals: AbortSignal[] = [];
    const held = new Set<ReturnType<typeof deferred<Response>>>();
    const pickers = new Set<ReturnType<typeof deferred<DocumentPicker.DocumentPickerResult>>>();
    const actions: Promise<unknown>[] = [];
    let active = 0;
    let peak = 0;
    const hook = await setup(
      saved,
      runtimeFor('123', (url, init) => {
        if (url !== 'https://api.nodeimage.com/api/upload') return transport.fetcher(url, init);
        prepareRequestToSend(init);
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
      })
    );
    hook.result.current.editorRef.current = editorHandle();
    let choice = '取消剩余上传';
    const alerts = jest.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons) => {
      const selected = buttons?.find((button) => button.text === choice);
      expect(selected).toBeDefined();
      selected?.onPress?.();
    });
    const success = (cycle: number, name: string) =>
      response(JSON.stringify({ url: `https://img.invalid/${cycle}-${name}.gif` }));
    try {
      for (let cycle = 0; cycle < 20; cycle++) {
        const canceledPicker = deferred<DocumentPicker.DocumentPickerResult>();
        pickers.add(canceledPicker);
        jest.mocked(DocumentPicker.getDocumentAsync).mockReturnValueOnce(canceledPicker.promise);
        let selecting: Promise<unknown>[] = [];
        await act(() => {
          selecting = Array.from({ length: 20 }, () => hook.result.current.pickAttachments('image', true));
          actions.push(...selecting);
        });
        await waitFor(() => expect(DocumentPicker.getDocumentAsync).toHaveBeenCalledTimes(cycle * 2 + 1));
        await act(async () => {
          canceledPicker.resolve({ canceled: true, assets: null });
          await Promise.all(selecting);
        });
        pickers.delete(canceledPicker);
        expect(hook.result.current.draft?.attachments).toEqual([]);
        expect(requests).toHaveLength(cycle * 5);

        const canceledUpload = deferred<Response>();
        held.add(canceledUpload);
        responses.push(success(cycle, 'first'), canceledUpload.promise);
        jest.mocked(DocumentPicker.getDocumentAsync).mockResolvedValueOnce({
          canceled: false,
          assets: [0, 1, 2].map((index) => ({
            uri: `file:///picked-${cycle}-${index}.gif`,
            name: `picked-${index}.gif`,
            mimeType: 'image/gif',
            size: 20,
            lastModified: 0
          }))
        });
        await act(() => {
          selecting = Array.from({ length: 20 }, () => hook.result.current.pickAttachments('image', true));
          actions.push(...selecting);
        });
        await waitFor(() => expect(requests).toHaveLength(cycle * 5 + 2));
        expect(DocumentPicker.getDocumentAsync).toHaveBeenCalledTimes(cycle * 2 + 2);
        expect(active).toBe(1);
        choice = '取消剩余上传';
        await act(async () => {
          expect(await hook.result.current.leave()).toBe(true);
          await Promise.all(selecting);
        });
        expect(signals.at(-1)?.aborted).toBe(true);
        const canceled = await loadTopicDraft(saved.source, saved.identityKey);
        expect(canceled?.attachments.map((file) => file.status)).toEqual(['uploaded', 'unknown', 'queued']);
        await act(async () => {
          canceledUpload.resolve(success(cycle, 'late'));
          await Promise.all(requests);
        });
        held.delete(canceledUpload);
        expect(await loadTopicDraft(saved.source, saved.identityKey)).toEqual(canceled);
        expect(active).toBe(0);

        choice = '取消';
        await act(async () => {
          await hook.result.current.uploadFiles(hook.result.current.draft!.attachments, false);
        });
        expect(requests).toHaveLength(cycle * 5 + 2);
        choice = '已核对，重新上传';
        responses.push(response('{"message":"Synthetic rejected upload"}', 422));
        await act(async () => {
          await hook.result.current.uploadFiles(hook.result.current.draft!.attachments, false);
        });
        expect(requests).toHaveLength(cycle * 5 + 3);
        expect((await loadTopicDraft(saved.source, saved.identityKey))?.attachments.map((file) => file.status)).toEqual(
          ['uploaded', 'unknown', 'queued']
        );

        const recovering = deferred<Response>();
        held.add(recovering);
        responses.push(recovering.promise, success(cycle, 'third'));
        let retries: Promise<unknown>[] = [];
        await act(() => {
          retries = Array.from({ length: 20 }, () =>
            hook.result.current.uploadFiles(hook.result.current.draft!.attachments, false)
          );
          actions.push(...retries);
        });
        await waitFor(() => expect(requests).toHaveLength(cycle * 5 + 4));
        expect(active).toBe(1);
        await act(async () => {
          recovering.resolve(success(cycle, 'second'));
          await Promise.all(retries);
        });
        held.delete(recovering);
        expect(requests).toHaveLength(cycle * 5 + 5);
        const complete = await loadTopicDraft(saved.source, saved.identityKey);
        expect(complete?.body).toBe(saved.body);
        expect(complete?.attachments.map((file) => file.status)).toEqual(['uploaded', 'uploaded', 'uploaded']);
        for (const [index, name] of ['first', 'second', 'third'].entries())
          expect(complete?.attachments[index]?.markup).toContain(`/${cycle}-${name}.gif`);
        expect(hook.result.current.attachmentPhase).toBe('idle');
        expect(hook.result.current.error).toBe('');
        await act(async () => {
          for (const file of complete!.attachments) await hook.result.current.removeAttachment(file);
        });
        expect((await loadTopicDraft(saved.source, saved.identityKey))?.attachments).toEqual([]);
        expect(mockDeletedFiles).toHaveLength((cycle + 1) * 3);
        expect(active).toBe(0);
      }
      expect(peak).toBe(1); // The production queue awaits each file before dispatching the next one.
      expect(alerts).toHaveBeenCalledTimes(80);
      expect(new Set(mockDeletedFiles).size).toBe(60);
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
    const file = { ...attachment(saved), status: 'unknown' as const };
    saved.attachments = [file];
    const runtime = runtimeFor();
    const hook = await setup(saved, runtime);
    let confirmRemoval: (() => void) | undefined;
    jest.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons) => {
      const onPress = buttons?.find((button) => button.text === '已核对，移除记录')?.onPress;
      if (onPress) confirmRemoval = () => onPress();
    });
    let removal!: Promise<void>;
    await act(() => {
      removal = hook.result.current.removeAttachment(file);
    });
    expect(confirmRemoval).toBeDefined();
    await act(async () => {
      Object.assign(runtime.sessions, {
        nodeseek: runtimeFor('456').sessions.nodeseek
      });
      confirmRemoval?.();
      await removal;
    });
    expect(mockDeletedFiles).not.toContain(file.uri);
    expect((await loadTopicDraft('nodeseek', saved.identityKey))?.attachments).toContainEqual(file);
    await hook.unmount();
  });

  it('does not delete an attachment file while removing its durable reference fails', async () => {
    const saved = storedDraft();
    saved.attachments = [attachment(saved)];
    const hook = await setup(saved);
    mockDiskFailure = true;
    await act(async () => {
      await hook.result.current.removeAttachment(saved.attachments[0]);
    });
    expect(mockDeletedFiles).toEqual([]);
    expect((await loadTopicDraft('nodeseek', saved.identityKey))?.attachments).toHaveLength(1);
    await act(async () => {
      expect(await hook.result.current.leave()).toBe(false);
    });
  });

  it('completes a Yaohuo video pick when focusManager resumes before React commits appActive', async () => {
    const picker = deferred<DocumentPicker.DocumentPickerResult>();
    jest.mocked(DocumentPicker.getDocumentAsync).mockReturnValueOnce(picker.promise);
    const transport = createTopicProofTransport('success');
    let uploads = 0;
    const owner = runtimeFor('123', async (url, init) => {
      if (init?.method === 'POST' && url === 'https://tc.qdqqd.com/uploadmt') {
        prepareRequestToSend(init);
        uploads++;
        return response(JSON.stringify({ data: 'https://proof.invalid/clip.mp4' }));
      }
      return transport.fetcher(url, init);
    });
    const saved = emptyTopicDraft('yaohuo', 'yaohuo:123');
    const hook = await setup(saved, owner);
    let pending!: Promise<string | undefined | void>;
    try {
      await act(() => {
        pending = hook.result.current.pickAttachments('video', true);
      });
      await waitFor(() => expect(DocumentPicker.getDocumentAsync).toHaveBeenCalledTimes(1));
      await act(() => {
        focusManager.setFocused(false);
      });
      await hook.rerender({ owner: { ...owner, appActive: false } });
      await act(async () => {
        picker.resolve({
          canceled: false,
          assets: [{ uri: 'file:///clip.mp4', name: 'clip.mp4', mimeType: 'video/mp4', size: 128, lastModified: 0 }]
        });
      });
      expect(uploads).toBe(0);
      expect(hook.result.current.draft?.attachments).toEqual([]);
      let markup: string | undefined | void;
      await act(async () => {
        focusManager.setFocused(true);
        markup = await pending;
      });
      expect(uploads).toBe(1);
      expect(markup).toBe('[movie]https://proof.invalid/clip.mp4[/movie]');
      expect(hook.result.current.error).toBe('');
      expect((await loadTopicDraft('yaohuo', saved.identityKey))?.attachments[0]).toMatchObject({
        name: 'clip.mp4',
        kind: 'video',
        status: 'uploaded',
        markup: '[movie]https://proof.invalid/clip.mp4[/movie]'
      });
      await hook.rerender({ owner });
      expect(hook.result.current.draft?.attachments[0]?.status).toBe('uploaded');
    } finally {
      focusManager.setFocused(undefined);
    }
  });

  it('completes a Yaohuo video pick when a lagged appActive=false commits after focusManager resumes', async () => {
    const picker = deferred<DocumentPicker.DocumentPickerResult>();
    jest.mocked(DocumentPicker.getDocumentAsync).mockReturnValueOnce(picker.promise);
    const transport = createTopicProofTransport('success');
    let uploads = 0;
    const owner = runtimeFor('123', async (url, init) => {
      if (init?.method === 'POST' && url === 'https://tc.qdqqd.com/uploadmt') {
        prepareRequestToSend(init);
        uploads++;
        return response(JSON.stringify({ data: 'https://proof.invalid/clip.mp4' }));
      }
      return transport.fetcher(url, init);
    });
    const saved = emptyTopicDraft('yaohuo', 'yaohuo:123');
    const hook = await setup(saved, owner);
    let pending!: Promise<string | undefined | void>;
    try {
      await act(() => {
        pending = hook.result.current.pickAttachments('video', true);
      });
      await waitFor(() => expect(DocumentPicker.getDocumentAsync).toHaveBeenCalledTimes(1));
      await act(() => {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
      });
      await hook.rerender({ owner: { ...owner, appActive: false } });
      let markup: string | undefined | void;
      await act(async () => {
        picker.resolve({
          canceled: false,
          assets: [{ uri: 'file:///clip.mp4', name: 'clip.mp4', mimeType: 'video/mp4', size: 128, lastModified: 0 }]
        });
        markup = await pending;
      });
      expect(uploads).toBe(1);
      expect(markup).toBe('[movie]https://proof.invalid/clip.mp4[/movie]');
      expect(hook.result.current.error).toBe('');
      expect(hook.result.current.draft?.attachments).toHaveLength(1);
      expect(hook.result.current.draft?.attachments[0]).toMatchObject({
        name: 'clip.mp4',
        kind: 'video',
        status: 'uploaded',
        markup: '[movie]https://proof.invalid/clip.mp4[/movie]'
      });
      expect((await loadTopicDraft('yaohuo', saved.identityKey))?.attachments[0]).toMatchObject({
        name: 'clip.mp4',
        kind: 'video',
        status: 'uploaded',
        markup: '[movie]https://proof.invalid/clip.mp4[/movie]'
      });
      await hook.rerender({ owner });
      expect(hook.result.current.draft?.attachments[0]?.status).toBe('uploaded');
      expect(uploads).toBe(1);
    } finally {
      focusManager.setFocused(undefined);
    }
  });

  it('does not add or upload a Yaohuo video when the app remains in background', async () => {
    const picker = deferred<DocumentPicker.DocumentPickerResult>();
    jest.mocked(DocumentPicker.getDocumentAsync).mockReturnValueOnce(picker.promise);
    const transport = createTopicProofTransport('success');
    let uploads = 0;
    const owner = runtimeFor('123', async (url, init) => {
      if (init?.method === 'POST' && url === 'https://tc.qdqqd.com/uploadmt') {
        prepareRequestToSend(init);
        uploads++;
        return response(JSON.stringify({ data: 'https://proof.invalid/clip.mp4' }));
      }
      return transport.fetcher(url, init);
    });
    const saved = emptyTopicDraft('yaohuo', 'yaohuo:123');
    const hook = await setup(saved, owner);
    jest.useFakeTimers();
    let pending!: Promise<string | undefined | void>;
    try {
      await act(() => {
        pending = hook.result.current.pickAttachments('video', true);
      });
      await waitFor(() => expect(DocumentPicker.getDocumentAsync).toHaveBeenCalledTimes(1));
      await act(() => {
        focusManager.setFocused(false);
      });
      await act(async () => {
        picker.resolve({
          canceled: false,
          assets: [{ uri: 'file:///clip.mp4', name: 'clip.mp4', mimeType: 'video/mp4', size: 128, lastModified: 0 }]
        });
        await jest.advanceTimersByTimeAsync(5_000);
        await pending;
      });
      expect(uploads).toBe(0);
      expect(hook.result.current.draft?.attachments).toEqual([]);
      expect((await loadTopicDraft('yaohuo', saved.identityKey))?.attachments).toEqual([]);
      expect(hook.result.current.error).toBe('');
      expect(hook.result.current.attachmentPhase).toBe('idle');
    } finally {
      await hook.unmount();
      focusManager.setFocused(undefined);
      jest.useRealTimers();
    }
  });

  it('auto-uploads a picked image when focusManager resumes before React commits appActive', async () => {
    const picker = deferred<DocumentPicker.DocumentPickerResult>();
    jest.mocked(DocumentPicker.getDocumentAsync).mockReturnValueOnce(picker.promise);
    let uploads = 0;
    const owner = runtimeFor('123', async (url, init) => {
      prepareRequestToSend(init);
      if (url.includes('api.nodeimage')) {
        uploads++;
        return response('{"url":"https://img.invalid/resumed.gif"}');
      }
      return response(`<script>decode('${config}')</script>`);
    });
    const saved = storedDraft();
    const hook = await setup(saved, owner);
    let pending!: Promise<string | undefined | void>;
    try {
      await act(() => {
        pending = hook.result.current.pickAttachments('image', true);
      });
      await waitFor(() => expect(DocumentPicker.getDocumentAsync).toHaveBeenCalledTimes(1));
      await act(() => {
        focusManager.setFocused(false);
      });
      await hook.rerender({ owner: { ...owner, appActive: false } });
      await act(async () => {
        picker.resolve({
          canceled: false,
          assets: [{ uri: 'file:///picker.gif', name: 'picker.gif', mimeType: 'image/gif', size: 20, lastModified: 0 }]
        });
      });
      expect(uploads).toBe(0);
      let markup: string | undefined | void;
      await act(async () => {
        focusManager.setFocused(true);
        markup = await pending;
      });
      expect(uploads).toBe(1);
      expect(markup).toContain('https://img.invalid/resumed.gif');
      expect(hook.result.current.error).toBe('');
      expect((await loadTopicDraft('nodeseek', saved.identityKey))?.attachments[0]).toMatchObject({
        name: 'picker.gif',
        status: 'uploaded'
      });
      await hook.rerender({ owner });
      expect(hook.result.current.error).toBe('');
    } finally {
      focusManager.setFocused(undefined);
    }
  });

  it('stays silent when uploadFiles is blurred or canceled during pre-upload setup', async () => {
    const sessionGate = deferred<{ source: 'nodeseek'; identityKey: string; sessionEpoch: number }>();
    let posts = 0;
    const owner = runtimeFor('123', async (url, init) => {
      prepareRequestToSend(init);
      if (url.includes('api.nodeimage')) posts++;
      return response(`<script>decode('${config}')</script>`);
    });
    const saved = storedDraft();
    saved.attachments = [attachment(saved)];
    const hook = await setup(saved, owner);
    const blurredOwner = { ...owner, ensureWritableSession: async () => sessionGate.promise };
    await hook.rerender({ owner: blurredOwner });

    let pending!: Promise<string | undefined>;
    await act(() => {
      pending = hook.result.current.uploadFiles(saved.attachments, false);
    });
    await hook.rerender({ owner: blurredOwner, active: false });
    await act(async () => {
      sessionGate.resolve({ source: 'nodeseek', identityKey: 'nodeseek:123', sessionEpoch: 0 });
      await pending;
    });
    expect(posts).toBe(0);
    expect(hook.result.current.error).toBe('');
    expect(hook.result.current.draft?.attachments[0]?.status).toBe('queued');

    const keyGate = deferred<string | null>();
    const canceledOwner = { ...owner, ensureNodeImageApiKey: () => keyGate.promise };
    await hook.rerender({ owner: canceledOwner, active: true });
    await act(() => {
      pending = hook.result.current.uploadFiles(saved.attachments, false);
    });
    await act(() => {
      hook.result.current.cancelAttachmentUpload();
    });
    await act(async () => {
      keyGate.reject(new Error('NodeImage 授权读取失败'));
      await pending;
    });
    expect(posts).toBe(0);
    expect(hook.result.current.error).toBe('');
    expect(hook.result.current.draft?.attachments[0]?.status).toBe('queued');
  });

  it.each(['in-flight', 'pre-upload'] as const)(
    'does not leak an outgoing draft %s upload error onto a newly hydrated target',
    async (stage) => {
      const upload = deferred<Response>();
      const apiKey = deferred<string | null>();
      let uploadDispatched = false;
      const saved = storedDraft();
      saved.attachments = [attachment(saved)];
      await saveTopicDraft(saved);

      const editDraft: TopicDraft = {
        ...emptyTopicDraft('nodeseek', 'nodeseek:123'),
        id: 'edit-888',
        revision: 1,
        title: '编辑草稿标题',
        body: '编辑草稿正文',
        categoryId: 'tech',
        edit: {
          topicId: '888',
          original: {
            title: '原站标题',
            body: '原站正文',
            categoryId: 'tech',
            rank: 0
          }
        }
      };
      await saveTopicDraft(editDraft);

      const owner = runtimeFor('123', async (url, init) => {
        prepareRequestToSend(init);
        if (url.includes('api.nodeimage')) {
          uploadDispatched = true;
          return upload.promise;
        }
        return response(`<script>decode('${config}')</script>`);
      });
      if (stage === 'pre-upload') owner.ensureNodeImageApiKey = () => apiKey.promise;

      const hook = await renderHook(
        ({
          intent
        }: {
          intent: { kind: 'create'; initialSource: 'nodeseek' } | { kind: 'edit'; source: 'nodeseek'; topicId: string };
        }) =>
          useTopicComposerController({
            runtime: owner,
            intent,
            active: true,
            onPosted: () => {},
            onAccepted: () => {}
          }),
        { initialProps: { intent: { kind: 'create', initialSource: 'nodeseek' } } }
      );
      await waitFor(() => expect(hook.result.current.context?.source).toBe('nodeseek'));

      let pending!: Promise<string | undefined>;
      await act(() => {
        pending = hook.result.current.uploadFiles(saved.attachments, false);
      });
      if (stage === 'in-flight') await waitFor(() => expect(uploadDispatched).toBe(true));

      await hook.rerender({ intent: { kind: 'edit', source: 'nodeseek', topicId: '888' } });
      await act(async () => {
        if (stage === 'in-flight') upload.reject(new Error('connection lost'));
        else apiKey.reject(new Error('NodeImage 服务异常'));
        await pending;
      });
      await waitFor(() => expect(hook.result.current.draft?.id).toBe('edit-888'));
      expect(hook.result.current.error).toBe('');
      if (stage === 'in-flight') {
        expect((await loadTopicDraft('nodeseek', saved.identityKey))?.attachments[0]?.status).toBe('unknown');
      }
    }
  );

  it('keeps clean UNKNOWN_UPLOAD_MESSAGE when canceling a retry of an unknown attachment before dispatch', async () => {
    const saved = storedDraft();
    saved.attachments = [{ ...attachment(saved), status: 'unknown', error: UNKNOWN_UPLOAD_MESSAGE }];
    let posts = 0;
    const begin = deferred<string>();
    const hook = await setup(
      saved,
      runtimeFor('123', async (url, init) => {
        prepareRequestToSend(init);
        if (url.includes('api.nodeimage')) posts++;
        return response(`<script>decode('${config}')</script>`);
      })
    );
    const beginImageUpload = jest.fn(() => begin.promise);
    hook.result.current.editorRef.current = editorHandle({ beginImageUpload });
    jest.spyOn(Alert, 'alert').mockImplementationOnce((_title, _message, buttons) => {
      buttons?.find((button) => button.text === '已核对，重新上传')?.onPress?.();
    });

    let pending!: Promise<string | undefined>;
    await act(() => {
      pending = hook.result.current.uploadFiles(saved.attachments, true);
    });
    await waitFor(() => expect(beginImageUpload).toHaveBeenCalledTimes(1));
    await act(async () => {
      hook.result.current.cancelAttachmentUpload();
      begin.resolve('upload-placeholder');
      await pending;
    });
    expect(posts).toBe(0);
    expect(hook.result.current.error).toBe(UNKNOWN_UPLOAD_MESSAGE);
    expect((await loadTopicDraft('nodeseek', saved.identityKey))?.attachments[0]).toMatchObject({
      status: 'unknown',
      error: UNKNOWN_UPLOAD_MESSAGE
    });
  });
});
