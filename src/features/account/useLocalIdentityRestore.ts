import { useCallback, useEffect, useRef, useState } from 'react';
import * as SecureStore from 'expo-secure-store';
import {
  LINUXDO_USER_AGENT_STORAGE_KEY,
  NODESEEK_USER_AGENT_STORAGE_KEY,
  sanitizeWebViewUserAgent
} from '@/platform/android/userAgent';
import { migrateLegacyCookieSnapshots } from '@/platform/storage/legacyCookieSnapshotMigration';
import { withAbortableTimeout } from '@/platform/network/request';
import {
  createCredentialWriteGate,
  enqueueCredentialWriteForGeneration,
  replaceCredentialWrite
} from '@/platform/storage/credentialWriteGate';
import { sourceCatalog } from '@/domain/forum/sourceCatalog';
import type { SessionSite } from '@/domain/session/siteSessionState';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';

type UserAgentSite = 'nodeseek' | 'linuxdo';
type RestorePhase =
  'reading' | 'read-failed' | 'retry-read' | 'migrating' | 'migration-failed' | 'retry-migration' | 'ready';
const failed = (phase: RestorePhase) => phase === 'read-failed' || phase === 'migration-failed';
const recovering = (phase: RestorePhase) => failed(phase) || phase === 'retry-read' || phase === 'retry-migration';
const RESTORE_ERROR = '本地登录身份读取失败，请重试';
const RESTORE_TIMEOUT_MS = 5_000;
const storageKey = (site: UserAgentSite) =>
  site === 'nodeseek' ? NODESEEK_USER_AGENT_STORAGE_KEY : LINUXDO_USER_AGENT_STORAGE_KEY;

function useSiteIdentityRestore(
  source: SessionSite,
  enabled: boolean,
  loadAgent: (site: UserAgentSite, signal: AbortSignal) => Promise<void>,
  migrate: (site: SessionSite, signal: AbortSignal) => Promise<void>
) {
  const [phase, setPhase] = useState<RestorePhase>(source === 'yaohuo' ? 'migrating' : 'reading');
  const retry = useCallback(
    () =>
      setPhase((previous) =>
        previous === 'read-failed' ? 'retry-read' : previous === 'migration-failed' ? 'retry-migration' : previous
      ),
    []
  );
  // Local agent reads can overlap settings hydration. Only enabled sites may
  // touch their legacy cookies. Each operation owns its timeout and cancellation.
  useEffect(() => {
    if (source === 'yaohuo' || (phase !== 'reading' && phase !== 'retry-read')) return;
    const owner = new AbortController();
    void withAbortableTimeout((signal) => loadAgent(source, signal), {
      signal: owner.signal,
      timeoutMs: RESTORE_TIMEOUT_MS
    }).then(
      () => {
        if (!owner.signal.aborted) setPhase(phase === 'reading' ? 'migrating' : 'retry-migration');
      },
      () => {
        if (!owner.signal.aborted) setPhase('read-failed');
      }
    );
    return () => owner.abort();
  }, [loadAgent, phase, source]);
  useEffect(() => {
    if (!enabled || (phase !== 'migrating' && phase !== 'retry-migration')) return;
    const owner = new AbortController();
    void withAbortableTimeout((signal) => migrate(source, signal), {
      signal: owner.signal,
      timeoutMs: RESTORE_TIMEOUT_MS
    }).then(
      () => {
        if (!owner.signal.aborted) setPhase('ready');
      },
      () => {
        if (!owner.signal.aborted) setPhase('migration-failed');
      }
    );
    return () => owner.abort();
  }, [enabled, migrate, phase, source]);
  return { phase, retry };
}

export function useLocalIdentityRestore({
  ready,
  enabledSources,
  notify
}: {
  ready: boolean;
  enabledSources: readonly SessionSite[];
  notify: (message: string) => void;
}) {
  const [userAgents, setUserAgents] = useState({ nodeseek: '', linuxdo: '' });
  const agentsRef = useRef(userAgents);
  const notifyRef = useCommittedRef(notify);
  const enabledRef = useCommittedRef(ready ? enabledSources : []);
  const [gates] = useState(() => ({ nodeseek: createCredentialWriteGate(), linuxdo: createCredentialWriteGate() }));
  const writes = useRef<Partial<Record<UserAgentSite, Promise<unknown>>>>({});

  const setUserAgent = useCallback((site: UserAgentSite, value: string) => {
    if (agentsRef.current[site] === value) return;
    agentsRef.current = { ...agentsRef.current, [site]: value };
    setUserAgents(agentsRef.current);
  }, []);
  const getUserAgent = useCallback((site: UserAgentSite) => agentsRef.current[site], []);
  const commitUserAgent = useCallback(
    (site: UserAgentSite, value: string) => {
      setUserAgent(site, value);
      const write = replaceCredentialWrite(gates[site], () => SecureStore.setItemAsync(storageKey(site), value));
      writes.current[site] = write;
      void write.catch(() => undefined);
    },
    [gates, setUserAgent]
  );

  const loadAgent = useCallback(
    async (site: UserAgentSite, signal: AbortSignal) => {
      const saved = await SecureStore.getItemAsync(storageKey(site));
      if (!signal.aborted && gates[site].generation === 0) setUserAgent(site, sanitizeWebViewUserAgent(saved ?? ''));
    },
    [gates, setUserAgent]
  );
  const migrate = useCallback(
    async (source: SessionSite, signal: AbortSignal) => {
      const isCurrent = () => !signal.aborted && enabledRef.current.includes(source);
      const result = await migrateLegacyCookieSnapshots({
        enabledSources: [source],
        isCurrent,
        restoreUserAgent: async (site, legacyUserAgent) => {
          const gate = gates[site];
          const currentAgent = getUserAgent(site);
          if (isCurrent() && (!currentAgent || gate.generation > 0)) {
            const userAgent = currentAgent || sanitizeWebViewUserAgent(legacyUserAgent);
            const write = enqueueCredentialWriteForGeneration(
              gate,
              gate.generation,
              async ({ isCurrent: writeIsCurrent }) => {
                if (!isCurrent()) return;
                await SecureStore.setItemAsync(storageKey(site), userAgent);
                if (isCurrent() && writeIsCurrent()) setUserAgent(site, userAgent);
              }
            );
            writes.current[site] = write;
            await write;
          }
          // A Native identity may replace a pending legacy write before its old key can be deleted.
          let write = writes.current[site];
          while (write) {
            await write;
            if (!isCurrent() || write === writes.current[site]) break;
            write = writes.current[site];
          }
        }
      });
      if (result[source] === 'retained' || result[source] === 'cancelled')
        throw new Error('Local identity restore is incomplete');
    },
    [enabledRef, gates, getUserAgent, setUserAgent]
  );
  const { phase: nodeseek, retry: retryNode } = useSiteIdentityRestore(
    'nodeseek',
    ready && enabledSources.includes('nodeseek'),
    loadAgent,
    migrate
  );
  const { phase: linuxdo, retry: retryLinux } = useSiteIdentityRestore(
    'linuxdo',
    ready && enabledSources.includes('linuxdo'),
    loadAgent,
    migrate
  );
  const { phase: yaohuo, retry: retryYaohuo } = useSiteIdentityRestore(
    'yaohuo',
    ready && enabledSources.includes('yaohuo'),
    loadAgent,
    migrate
  );
  const isSourceIdentityReady = useCallback(
    (source: SessionSite) => ready && { nodeseek, linuxdo, yaohuo }[source] === 'ready',
    [ready, nodeseek, linuxdo, yaohuo]
  );
  const isSourceIdentityFailed = useCallback(
    (source: SessionSite) => recovering({ nodeseek, linuxdo, yaohuo }[source]),
    [nodeseek, linuxdo, yaohuo]
  );
  const isSourceIdentityRetrying = (source: SessionSite) => {
    const phase = { nodeseek, linuxdo, yaohuo }[source];
    return phase === 'retry-read' || phase === 'retry-migration';
  };
  const retry = useCallback(
    (source?: SessionSite) => {
      if (!source || source === 'nodeseek') retryNode();
      if (!source || source === 'linuxdo') retryLinux();
      if (!source || source === 'yaohuo') retryYaohuo();
    },
    [retryLinux, retryNode, retryYaohuo]
  );
  const phases = enabledSources.map((source) => ({ nodeseek, linuxdo, yaohuo })[source]);
  const blocked = ready && phases.length > 0 && phases.every(recovering);
  const announcedFailures = useRef<readonly SessionSite[]>([]);
  useEffect(() => {
    const failures = ready ? enabledSources.filter((site) => failed({ nodeseek, linuxdo, yaohuo }[site])) : [];
    const added = failures.filter((site) => !announcedFailures.current.includes(site));
    announcedFailures.current = failures;
    if (!added.length) return;
    const labels = added.map((site) => sourceCatalog[site].label).join('、');
    notifyRef.current(blocked ? RESTORE_ERROR : labels + ' ' + RESTORE_ERROR);
  }, [ready, blocked, enabledSources, nodeseek, linuxdo, yaohuo, notifyRef]);
  return {
    userAgents,
    getUserAgent,
    commitUserAgent,
    isSourceIdentityReady,
    isSourceIdentityFailed,
    isSourceIdentityRetrying,
    ready: ready && !blocked && phases.every((phase) => phase === 'ready' || recovering(phase)),
    error: blocked ? RESTORE_ERROR : '',
    retry
  };
}
