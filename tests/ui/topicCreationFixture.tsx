import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { loadLinuxDoTopicCreationContext } from '@/sources/linuxdo/topicCreation';
import { Button, Text } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { File, Paths } from 'expo-file-system';
import { NavigationContainer, useNavigationContainerRef } from '@react-navigation/native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { TopicComposerRoute } from '@/features/topic-composer/TopicComposerRoute';
import {
  TopicComposerRouteRuntimeProvider,
  type TopicComposerRouteRuntimeValue
} from '@/features/topic-composer/TopicComposerRouteRuntime';
import {
  emptyTopicDraft,
  type TopicCreationSource,
  type TopicDraft,
  type YaohuoTopicKind
} from '@/domain/forum/topicComposer';
import { editableTopicFields } from '@/domain/forum/topicComposer';
import type { createTopicEditTransport } from '../helpers/topicEditingTransport';
import { loadLinuxDoTopicEditContext } from '@/sources/linuxdo/topicEditing';
import { loadNodeSeekTopicEditContext } from '@/sources/nodeseek/topicEditing';
import { loadYaohuoTopicEditContext } from '@/sources/yaohuo/topicEditing';
import { persistTopicDraftAttachment } from '@/platform/media/topicDraftAttachments';
import { accountSessionIdentityKey } from '@/domain/session/siteSessionState';
import {
  ensureWritableSessionTicket,
  validateWritableSessionTicket,
  type WritableSessionSnapshot
} from '@/domain/session/writableSessionGate';
import { initialForumSessionEpochs } from '@/platform/query/sessionEpochs';
import { loadTopicDraft, readTopicDraftAndAttempt, saveTopicDraft } from '@/platform/persistence/topicDrafts';
import type { RootStackParamList } from '@/ui/navigation/appRouteTypes';
import { projectTestAccountSessions, createSiteSessionStates } from '../helpers/accountSessions';
import {
  TOPIC_PROOF_SOURCES,
  topicProofBody,
  topicProofTitle,
  type createTopicProofTransport
} from '../helpers/topicCreationTransport';

const Stack = createNativeStackNavigator<RootStackParamList>();
const lateEditBody = '另一页在旧回执返回前保存的新正文';
export type TopicProofObservation = {
  ready: boolean;
  route: string;
  drafts: Partial<
    Record<TopicCreationSource, { exists: boolean; retained: boolean; empty: boolean; title?: string; body?: string }>
  >;
  attempts: Partial<Record<TopicCreationSource, string>>;
  writes: number;
  uploads: number;
  image?: ReturnType<typeof inspectPickedImage>;
  blockedRequests: number;
  lastWrite?: { path: string; fields: Record<string, number> };
  error?: string;
  edit?: {
    exists: boolean;
    title?: string;
    bodyExact: boolean;
    otherDraftRetained: boolean;
    status?: string;
    writes: number;
    blockedRequests: number;
    newerDraft?: boolean;
    newerDraftRebased?: boolean;
  };
};

function inspectPickedImage(draft: TopicDraft | null, original: string) {
  const image = draft?.attachments.find((attachment) => attachment.kind === 'image');
  const markup = image?.markup;
  const body = draft?.body ?? '';
  return {
    status: image?.status,
    attachments: draft?.attachments.length ?? 0,
    confirmed: Boolean(markup?.includes('https://example.invalid/proof-1.png')),
    insertions: body.split('https://example.invalid/proof-1.png').length - 1,
    preserved: markup ? body.replace(markup, '').trim() === original.trim() : body === original
  };
}

export function TopicCreationFixture({
  token,
  appActive = true,
  source,
  transport,
  observe,
  onNotice,
  kind,
  editTransport,
  children
}: {
  token: string;
  appActive?: boolean;
  source: TopicCreationSource;
  transport: ReturnType<typeof createTopicProofTransport>;
  observe: (value: TopicProofObservation) => void;
  onNotice: (value: string) => void;
  kind: string;
  editTransport?: ReturnType<typeof createTopicEditTransport>;
  children?: ReactNode;
}) {
  const editOriginalBody = useMemo(() => editTransport?.state.body, [editTransport]);
  const [ready, setReady] = useState(false);
  const [failure, setFailure] = useState('');
  const navigation = useNavigationContainerRef<RootStackParamList>();
  const seedJob = useRef<{ token: string; promise: Promise<void> } | null>(null);
  const navigationWaiters = useRef<Set<() => void> | null>(null);
  useEffect(() => {
    const owned = new Set<() => void>();
    navigationWaiters.current = owned;
    return () => {
      if (navigationWaiters.current === owned) navigationWaiters.current = null;
      for (const finish of owned) finish();
    };
  }, []);
  const sessions = useMemo(() => {
    const states = createSiteSessionStates();
    for (const site of TOPIC_PROOF_SOURCES)
      states[site] = {
        ...states[site],
        status: 'logged-in',
        currentUser: {
          source: site,
          id: String(parseInt(token.slice(0, 8), 16) + 1000),
          username: 'local-proof',
          url: `https://proof.invalid/${site}`
        }
      };
    return projectTestAccountSessions(states);
  }, [token, editTransport]);
  const runtime = useMemo<TopicComposerRouteRuntimeValue>(() => {
    const snapshot = (site: TopicCreationSource): WritableSessionSnapshot => ({
      source: site,
      authenticated: true,
      sessionTransitionPending: false,
      identityKey: accountSessionIdentityKey(sessions[site]),
      identityTrust: sessions[site].identityTrust,
      sessionEpoch: 0,
      sourceEnabled: true
    });
    return {
      enabledSources: TOPIC_PROOF_SOURCES,
      sessions,
      sessionEpochs: initialForumSessionEpochs,
      appActive,
      fetcher: async (input, init) => {
        if (kind === 'upload-ack' && input === 'https://linux.do/uploads.json' && init?.method === 'POST')
          return transport.fetcher(input, init);
        if (editTransport) {
          const result = await editTransport.fetcher(input, init);
          if (
            kind === 'newer-draft' &&
            init?.method === 'POST' &&
            new URL(input).pathname === '/api/content/edit-discussion'
          ) {
            // A second editor flushes after dispatch, before this route receives its successful response.
            const identity = accountSessionIdentityKey(sessions[source]);
            const draft = await loadTopicDraft(source, identity, 'edit:123');
            if (
              !draft?.edit ||
              !(await saveTopicDraft(
                {
                  ...draft,
                  body: lateEditBody,
                  revision: draft.revision + 1,
                  updatedAt: Date.now()
                },
                draft.revision
              ))
            )
              throw new Error('Newer edit proof could not persist its competing revision');
          }
          return result;
        }
        if (kind === 'inactive-receipt' && init?.method === 'POST') {
          const owned = navigationWaiters.current;
          const response = await transport.fetcher(input, init);
          if (!owned || navigationWaiters.current !== owned || init.signal?.aborted) return response;
          // An incoming topic link retains the submitting route below a new native screen.
          await new Promise<void>((resolve) => {
            let unsubscribe: (() => void) | undefined;
            let timer: ReturnType<typeof setTimeout> | undefined;
            const finish = () => {
              if (!owned.delete(finish)) return;
              unsubscribe?.();
              if (timer !== undefined) clearTimeout(timer);
              init.signal?.removeEventListener('abort', finish);
              resolve();
            };
            owned.add(finish);
            unsubscribe = navigation.addListener('state', () => {
              if (!owned.has(finish) || timer !== undefined || navigation.getCurrentRoute()?.name !== 'Topic') return;
              unsubscribe?.();
              unsubscribe = undefined;
              timer = setTimeout(finish, 0);
            });
            init.signal?.addEventListener('abort', finish, { once: true });
            if (init.signal?.aborted || navigationWaiters.current !== owned) {
              finish();
              return;
            }
            navigation.navigate('Topic', {
              topic: {
                id: '456',
                source,
                title: '另一主题',
                author: 'proof',
                url: 'https://example.invalid/456',
                createdAt: ''
              }
            });
          });
          return response;
        }
        return transport.fetcher(input, init);
      },
      ensureNetworkProxyReady: async () => {},
      ensureWritableSession: (site) =>
        ensureWritableSessionTicket(
          () => snapshot(site),
          async () => ({ status: 'same' })
        ),
      isWritableSessionTicketCurrent: (ticket) => validateWritableSessionTicket(ticket, snapshot(ticket.source)),
      onSessionExpired: () => {},
      requestAccountRecheck: () => {},
      ensureNodeImageApiKey: async () => null,
      getUserAgent: () => 'isolated-topic-proof',
      getReadPlan: (source, operation) => ({
        source,
        operation,
        state: 'ready',
        lane: 'authenticated',
        sessionEpoch: 0,
        transport: 'managed-session',
        cacheScope: 'authenticated:0'
      }),
      getTopic: async () => {
        throw new Error('No cached topic in this fixture');
      },
      getTopicEditContext: (options) => {
        if (!editTransport) throw new Error('Unexpected edit context request');
        const input = { ...options, fetcher: editTransport.fetcher };
        return options.source === 'linuxdo'
          ? loadLinuxDoTopicEditContext(input)
          : options.source === 'nodeseek'
            ? loadNodeSeekTopicEditContext(input)
            : loadYaohuoTopicEditContext(input);
      },
      getEmojiUrls: async () => ({
        smile: 'https://linux.do/images/emoji/twitter/smile.png',
        heart: 'https://linux.do/images/emoji/twitter/heart.png'
      }),
      getLinuxDoTopicCreationContext: ({ signal }) =>
        loadLinuxDoTopicCreationContext({ fetcher: transport.fetcher, userAgent: 'isolated-topic-proof', signal }),
      checkAccount: () => {},
      openAccount: () => {
        throw new Error('Original account UI is unavailable in isolated proof');
      },
      notify: onNotice
    };
  }, [appActive, kind, navigation, onNotice, sessions, source, transport, editTransport]);
  useEffect(() => {
    let active = true;
    let job = seedJob.current;
    if (!job || job.token !== token) {
      const promise = (async () => {
        const seeded = new File(Paths.cache, `topic-proof-${token}.seeded`);
        if (seeded.exists) {
          return;
        }
        for (const site of TOPIC_PROOF_SOURCES) {
          const identity = accountSessionIdentityKey(sessions[site]);
          // Per-run synthetic identities keep all existing local accounts/drafts untouched.
          // A completed run is never reused as a new scenario token.
          const { stored, attempt } = await readTopicDraftAndAttempt(site, identity, 'create');
          if (stored || attempt) continue;
          const draft = {
            ...emptyTopicDraft(site, identity),
            title: topicProofTitle(site),
            body: topicProofBody(site),
            categoryId: site === 'nodeseek' ? 'tech' : site === 'linuxdo' ? '4' : '177'
          };
          if (draft.source === 'yaohuo' && kind === 'ubb-roundtrip') {
            const video = '[movie]https://proof.invalid/a.mp4|https://proof.invalid/cover.png[/movie]';
            draft.mode = 'source';
            draft.body =
              'A \t\r\nB\rC\ninline ' + video + ' end\r\n' + video + '\n[code]\r' + video + '\r[/code]\r\n\n';
          }
          if (draft.source === 'yaohuo' && ['gift', 'poll', 'resources', 'files'].includes(kind)) {
            draft.kind = kind as YaohuoTopicKind;
            draft.gift = { total: '2000', perPerson: '200' };
            draft.poll = { options: ['选项一', '选项二', '选项三'], giftEnabled: false, total: '', perPerson: '' };
            draft.resources = [
              {
                title: '本地协议样本',
                url: 'https://example.invalid/resource',
                size: '1KB',
                extension: 'txt',
                description: 'Mock only'
              }
            ];
            if (kind === 'files') {
              const file = new File(Paths.cache, `topic-proof-${token}.txt`);
              await file.write('Local file; never uploaded.');
              draft.attachments = [
                await persistTopicDraftAttachment({
                  draft,
                  kind: 'yaohuo-file',
                  asset: {
                    name: 'topic-proof.txt',
                    uri: file.uri,
                    mimeType: 'text/plain',
                    size: file.size
                  }
                })
              ];
            }
          }
          if (!(await saveTopicDraft(draft))) throw new Error('Proof draft could not be seeded');
          if (editTransport && site === source) {
            if (
              !(await saveTopicDraft({
                ...draft,
                id: `${draft.id}-other`,
                edit: { topicId: '456', original: editableTopicFields(draft) }
              }))
            )
              throw new Error('Other edit draft could not be seeded');
          }
        }
        await seeded.write('seeded');
      })();
      job = { token, promise };
      seedJob.current = job;
    }
    const current = job;
    void current.promise
      .then(
        () => {
          if (active) setReady(true);
        },
        (cause: unknown) => {
          if (active) setFailure(String(cause));
        }
      )
      .finally(() => {
        if (seedJob.current === current) seedJob.current = null;
      });
    return () => {
      active = false;
    };
  }, [kind, sessions, token, source, editTransport]);
  useEffect(() => {
    let active = true;
    let pending = false;
    const sample = async () => {
      if (pending) return;
      pending = true;
      const value: TopicProofObservation = {
        ready,
        route: navigation.isReady() ? navigation.getCurrentRoute()?.name || '' : '',
        drafts: {},
        attempts: {},
        writes: transport.writes.length,
        uploads: transport.uploads,
        blockedRequests: transport.blockedRequests,
        lastWrite: transport.writes.at(-1),
        ...(failure ? { error: failure } : {})
      };
      try {
        if (ready)
          for (const site of TOPIC_PROOF_SOURCES) {
            const identity = accountSessionIdentityKey(sessions[site]);
            // A confirmation can clear the submitted revision in the same transaction as the receipt.
            const { stored: draft, attempt } = await readTopicDraftAndAttempt(site, identity, 'create');
            if (site === source && !editTransport && kind === 'upload-ack')
              value.image = inspectPickedImage(draft, topicProofBody(site));
            value.drafts[site] = {
              exists: Boolean(draft),
              ...(kind === 'inactive-receipt' && site === source ? { title: draft?.title, body: draft?.body } : {}),
              ...((kind === 'pinyin' || kind === 'ubb-roundtrip') && site === source ? { body: draft?.body } : {}),
              retained: draft?.title === topicProofTitle(site) && draft.body === topicProofBody(site),
              empty: !draft || (!draft.title && !draft.body)
            };
            if (attempt) value.attempts[site] = attempt.status;
          }
        if (ready && editTransport) {
          const identity = accountSessionIdentityKey(sessions[source]);
          const { stored: draft, attempt } = await readTopicDraftAndAttempt(source, identity, 'edit:123');
          if (kind === 'upload-ack') value.image = inspectPickedImage(draft, editOriginalBody ?? '');
          const other = await loadTopicDraft(source, identity, 'edit:456');
          value.edit = {
            exists: Boolean(draft),
            title: draft?.title,
            bodyExact: (!draft || draft.body === editOriginalBody) && editTransport.state.body === editOriginalBody,
            otherDraftRetained: other?.title === topicProofTitle(source) && other.body === topicProofBody(source),
            status: attempt?.status,
            writes: editTransport.writes().length,
            blockedRequests: editTransport.blockedRequests(),
            ...(kind === 'newer-draft'
              ? {
                  newerDraft: draft?.body === lateEditBody && editTransport.state.body === editOriginalBody,
                  newerDraftRebased:
                    draft?.body === lateEditBody && draft.edit?.original.title === editTransport.state.title
                }
              : {})
          };
        }
        if (active) observe(value);
      } catch (cause) {
        if (active) observe({ ...value, error: String(cause) });
      } finally {
        pending = false;
      }
    };
    void sample();
    const timer = setInterval(() => void sample(), 250);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [failure, navigation, observe, ready, sessions, transport, editTransport, editOriginalBody, source, kind]);
  if (!ready) return <Text>{failure || '准备本机测试草稿'}</Text>;
  return (
    <TopicComposerRouteRuntimeProvider value={runtime}>
      {children}
      <NavigationContainer ref={navigation}>
        <Stack.Navigator screenOptions={{ headerShown: false }} initialRouteName="MainTabs">
          <Stack.Screen name="MainTabs">
            {({ navigation: nav }) => (
              <SafeAreaView edges={['top']}>
                <Text>发帖隔离回放</Text>
                <Button
                  title="打开测试发帖"
                  onPress={() => nav.navigate('TopicComposer', { kind: 'create', initialSource: source })}
                />
                {editTransport ? (
                  <Button
                    title="编辑测试主帖"
                    onPress={() => nav.navigate('TopicComposer', { kind: 'edit', source, topicId: '123' })}
                  />
                ) : null}
              </SafeAreaView>
            )}
          </Stack.Screen>
          <Stack.Screen name="TopicComposer" component={TopicComposerRoute} />
          <Stack.Screen name="Topic">
            {({ route, navigation: nav }) => (
              <SafeAreaView edges={['top']}>
                <Text accessibilityLabel="Mock 新主题详情">{route.params.topic.title}</Text>
                {kind === 'inactive-receipt' && <Button title="返回发帖" onPress={() => nav.goBack()} />}
              </SafeAreaView>
            )}
          </Stack.Screen>
        </Stack.Navigator>
      </NavigationContainer>
    </TopicComposerRouteRuntimeProvider>
  );
}
