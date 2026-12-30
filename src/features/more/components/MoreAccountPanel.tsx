import { type ReactNode, useEffect, useState } from 'react';
import { Activity, Store } from 'lucide-react-native';
import type { AccountCenterCommand } from '@/domain/session/accountCenter';
import type { AccountReconcileResult } from '@/domain/session/sessionContracts';
import {
  confirmedNodeSeekUserId,
  type SessionSite,
  type SiteSessionViewModels
} from '@/domain/session/siteSessionState';
import type { ReadGateway } from '@/sources/readGateway';
import type { LinuxDoLevelProfile } from '@/domain/forum/discourseLevel';
import { formatDiscourseLevelHeading } from '@/domain/forum/discourseLevel';
import type { NodeSeekAttendanceBoard, NodeSeekCheckInState } from '@/domain/forum/accountData';
import { useVisitCallback } from '@/ui/hooks/useScopedVisit';
import { ExpandableContent, MenuButton } from '@/ui/controls/ExpandableControls';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import type { RootStackParamList } from '@/ui/navigation/appRouteTypes';
import type { CredentialSummaries } from '@/platform/storage/credentialVault';
import { createMoreScreenStyles } from '../styles';
import { primaryActionFor } from '../accountCenter';
import { AccountCenterPanel } from './AccountCenterPanel';
import { AccountOverviewPanel } from './AccountOverviewPanel';
import { useAccountOverview, type AccountOverviewGateway } from '../useAccountOverview';
import { useLinuxDoCredit, type LinuxDoCreditConnection } from '../useLinuxDoCredit';
import { LinuxDoCreditSummary } from './LinuxDoCreditSummary';
import { LinuxDoLevelPanel } from './LinuxDoLevelPanel';
import { NodeSeekAttendancePanel, NodeSeekServicesPanel } from './NodeSeekServicesPanel';

export type MoreAccountCapabilities = {
  startupRecovery?: React.ReactNode;
  active: boolean;
  enabledSessionSources: readonly SessionSite[];
  read: {
    gateway: AccountOverviewGateway &
      Pick<
        ReadGateway,
        | 'getReadPlan'
        | 'getNodeSeekCredits'
        | 'getNodeSeekStardustCredits'
        | 'getLinuxDoCreditAccount'
        | 'getLinuxDoCreditTransactions'
      >;
    sessions: SiteSessionViewModels;
    checkRestoredAccount: (site: SessionSite) => Promise<AccountReconcileResult> | undefined;
    statusBusy: boolean;
  };
  center: {
    openCredits: (destination: RootStackParamList['NodeSeekCredits']) => void;
    openLinuxDoStore: () => void;
    openLinuxDoCredit: (destination: RootStackParamList['LinuxDoCredit']) => void;
    linuxDoCredit: LinuxDoCreditConnection;
    command: (command: AccountCenterCommand) => void | Promise<void>;
    credentials: {
      summaries: CredentialSummaries;
      pendingFillSite: SessionSite | null;
    };
    linuxDoLevel: {
      busy: boolean;
      error: string;
      profile: LinuxDoLevelProfile | null;
      refresh: () => unknown;
    };
    nodeImageKey: {
      authorize: () => unknown;
      authorized: boolean;
      busy: boolean;
      clear: () => unknown;
      save: (value: string) => Promise<boolean>;
      saved: boolean;
    };
    nodeSeek: {
      busy: boolean;
      state: NodeSeekCheckInState;
      checkIn: (random: boolean) => unknown;
      observeBoard: (board: NodeSeekAttendanceBoard) => void;
    };
  };
  surfaces: {
    closeAll: () => void;
    linuxdo: boolean;
    nodeseek: boolean;
    yaohuo: boolean;
  };
};

type LevelDetails = { kind: 'unvisited' | 'expanded' } | { kind: 'collapsed'; owner: string };

export function MoreAccountPanel({
  headerHostName,
  nodeSeekRecoveryThreshold,
  runtime,
  onNodeSeekRecoveryThresholdChange
}: {
  headerHostName?: string;
  nodeSeekRecoveryThreshold: number;
  runtime: MoreAccountCapabilities;
  onNodeSeekRecoveryThresholdChange: (value: number) => void;
}) {
  const { styles: screenStyles, theme } = useReaderThemeStyles(createMoreScreenStyles);
  const [selectedSite, setSelectedSite] = useState<SessionSite>('nodeseek');
  const [levelDetails, setLevelDetails] = useState<LevelDetails>({ kind: 'unvisited' });
  const linuxDoLevelExpanded = levelDetails.kind === 'expanded';
  const sessions = runtime.read.sessions;
  const nodeSeekEnabled = runtime.enabledSessionSources.includes('nodeseek');
  const linuxDoEnabled = runtime.enabledSessionSources.includes('linuxdo');
  const yaohuoEnabled = runtime.enabledSessionSources.includes('yaohuo');
  const linuxDoSession = sessions.linuxdo;
  const forcedSite =
    nodeSeekEnabled && runtime.surfaces.nodeseek
      ? 'nodeseek'
      : yaohuoEnabled && runtime.surfaces.yaohuo
        ? 'yaohuo'
        : linuxDoEnabled && runtime.surfaces.linuxdo
          ? 'linuxdo'
          : null;
  const requestedSite = forcedSite || runtime.center.credentials.pendingFillSite || selectedSite;
  const site = runtime.enabledSessionSources.includes(requestedSite)
    ? requestedSite
    : runtime.enabledSessionSources[0] || 'nodeseek';
  useEffect(() => {
    if (runtime.enabledSessionSources.includes(site) && site !== selectedSite) setSelectedSite(site);
  }, [site, selectedSite, runtime.enabledSessionSources]);
  const session = sessions[site];
  const currentUser = session.currentUser;
  const dataActive = runtime.active && runtime.enabledSessionSources.includes(site) && !runtime.surfaces[site];
  const { checkRestoredAccount } = runtime.read;
  useEffect(() => {
    if (dataActive && session.restoredAccountPending) void checkRestoredAccount(site);
  }, [checkRestoredAccount, dataActive, session.restoredAccountPending, site]);
  const {
    owner: siteOwner,
    visit,
    privatePlan,
    ...data
  } = useAccountOverview({
    active: dataActive,
    attendance: runtime.center.nodeSeek,
    gateway: runtime.read.gateway,
    session,
    site
  });
  if (levelDetails.kind === 'collapsed' && levelDetails.owner !== siteOwner) setLevelDetails({ kind: 'unvisited' });
  const linuxDoLevelContentVisited =
    linuxDoLevelExpanded || (levelDetails.kind === 'collapsed' && levelDetails.owner === siteOwner);
  const credit = useLinuxDoCredit({
    active: dataActive && linuxDoSession.hasConfirmedAccount,
    plan: site === 'linuxdo' ? privatePlan : null,
    gateway: runtime.read.gateway,
    user: linuxDoSession.currentUser,
    center: runtime.center
  });
  const refreshVisibleSite = useVisitCallback(visit, (checkedSite: SessionSite) => {
    if (site !== checkedSite) return;
    if (site !== 'linuxdo') return data.refresh();
    const level = runtime.center.linuxDoLevel;
    return Promise.all([
      data.refresh(),
      credit.refresh(),
      linuxDoLevelExpanded && linuxDoSession.hasConfirmedAccount && !level.busy ? level.refresh() : undefined
    ]);
  });
  const handleCommand = useLatestCallback(async (command: AccountCenterCommand) => {
    if (command.type !== 'refresh') return runtime.center.command(command);
    await runtime.center.command({ ...command, onSiteChecked: refreshVisibleSite });
  });
  const {
    busy: linuxDoLevelBusy,
    error: linuxDoLevelError,
    profile: linuxDoLevelProfile,
    refresh: refreshLinuxDoLevel
  } = runtime.center.linuxDoLevel;
  useEffect(() => {
    if (
      linuxDoLevelExpanded &&
      dataActive &&
      site === 'linuxdo' &&
      linuxDoSession.hasConfirmedAccount &&
      !linuxDoLevelProfile &&
      !linuxDoLevelBusy &&
      !linuxDoLevelError
    ) {
      void refreshLinuxDoLevel();
    }
  }, [
    linuxDoLevelBusy,
    dataActive,
    site,
    linuxDoLevelError,
    linuxDoLevelExpanded,
    linuxDoLevelProfile,
    linuxDoSession.hasConfirmedAccount,
    refreshLinuxDoLevel
  ]);

  let siteContent: ReactNode = null;
  if (site === 'nodeseek' && nodeSeekEnabled && session.hasConfirmedAccount) {
    siteContent = (
      <NodeSeekAttendancePanel
        board={data.board}
        busy={runtime.center.nodeSeek.busy}
        loading={data.boardBusy}
        error={data.boardError}
        state={runtime.center.nodeSeek.state}
        styles={screenStyles}
        onCheckIn={(random) => void runtime.center.nodeSeek.checkIn(random)}
        onRefresh={() => void data.retryAttendance()}
      />
    );
  } else if (site === 'linuxdo' && linuxDoEnabled) {
    const { primaryCommand, primaryLabel } = primaryActionFor('linuxdo', linuxDoSession);
    const needsAccountCheck =
      !primaryCommand || primaryCommand.type === 'check-site' || primaryCommand.type === 'open-linuxdo-verification';
    let levelValue: string;
    if (linuxDoLevelExpanded && linuxDoLevelProfile) levelValue = '';
    else if (linuxDoSession.loggingOut) levelValue = '退出中';
    else if (!linuxDoSession.hasConfirmedAccount) levelValue = needsAccountCheck ? primaryLabel : '登录后查看';
    else if (linuxDoLevelProfile) levelValue = formatDiscourseLevelHeading(linuxDoLevelProfile);
    else levelValue = linuxDoLevelBusy ? '读取中' : linuxDoLevelError || '点击读取';

    siteContent = (
      <>
        <MenuButton
          quiet
          icon={Activity}
          label="linux.do 等级"
          value={levelValue}
          expanded={linuxDoLevelExpanded}
          onPress={() => {
            setLevelDetails((current) =>
              current.kind === 'expanded' ? { kind: 'collapsed', owner: siteOwner } : { kind: 'expanded' }
            );
          }}
        />
        <ExpandableContent expanded={linuxDoLevelExpanded} style={screenStyles.stack}>
          {linuxDoLevelContentVisited ? (
            <LinuxDoLevelPanel
              key={siteOwner}
              active={dataActive && linuxDoLevelExpanded}
              busy={linuxDoLevelBusy}
              error={linuxDoLevelError}
              siteSession={linuxDoSession}
              loginMessage={
                linuxDoSession.loggingOut
                  ? '正在退出登录…'
                  : needsAccountCheck
                    ? linuxDoSession.summaryLabel
                    : undefined
              }
              loginButtonLabel={needsAccountCheck ? primaryLabel : undefined}
              profile={linuxDoLevelProfile}
              styles={screenStyles}
              onOpenLogin={primaryCommand ? () => void runtime.center.command(primaryCommand) : undefined}
              onRefresh={() => void refreshLinuxDoLevel()}
            />
          ) : null}
        </ExpandableContent>
        <MenuButton quiet icon={Store} label="LD 士多" onPress={runtime.center.openLinuxDoStore} />
      </>
    );
  }

  return (
    <AccountCenterPanel
      headerHostName={headerHostName}
      credentials={runtime.center.credentials.summaries}
      enabledSessionSources={runtime.enabledSessionSources}
      active={runtime.active}
      forcedSite={forcedSite}
      selectedSite={site}
      onSelectedSiteChange={setSelectedSite}
      profile={data.profile}
      renderOverview={
        currentUser && session.hasConfirmedAccount
          ? (settingsAction) => (
              <AccountOverviewPanel
                data={data}
                site={site}
                user={currentUser}
                settingsAction={settingsAction}
                styles={screenStyles}
                onCommand={runtime.center.command}
                onOpenCredits={(currency) => {
                  if (site === 'nodeseek' && visit.isCurrent())
                    runtime.center.openCredits({ userId: currentUser.id, currency });
                }}
              >
                {site === 'linuxdo' ? (
                  <LinuxDoCreditSummary
                    account={credit.account}
                    busy={credit.busy}
                    error={credit.error}
                    forumVerificationRequired={credit.forumVerificationRequired}
                    onOpen={() => {
                      if (visit.isCurrent()) runtime.center.openLinuxDoCredit({ userId: currentUser.id });
                    }}
                    onConnect={credit.connect}
                    onRefresh={() => void credit.refresh()}
                  />
                ) : null}
              </AccountOverviewPanel>
            )
          : undefined
      }
      pendingFillSite={runtime.center.credentials.pendingFillSite}
      nodeSeekUserId={nodeSeekEnabled ? confirmedNodeSeekUserId(sessions.nodeseek) : null}
      sessions={sessions}
      siteContent={{ [site]: siteContent }}
      siteSettings={{
        nodeseek:
          site === 'nodeseek' && nodeSeekEnabled
            ? (active) => (
                <NodeSeekServicesPanel
                  active={active}
                  apiKeyAuthorized={runtime.center.nodeImageKey.authorized}
                  apiKeyBusy={runtime.center.nodeImageKey.busy}
                  apiKeySaved={runtime.center.nodeImageKey.saved}
                  recoveryThreshold={nodeSeekRecoveryThreshold}
                  theme={theme}
                  onAuthorizeApiKey={() => void runtime.center.nodeImageKey.authorize()}
                  onClearApiKey={() => void runtime.center.nodeImageKey.clear()}
                  onRecoveryThresholdChange={onNodeSeekRecoveryThresholdChange}
                  onSaveApiKey={runtime.center.nodeImageKey.save}
                />
              )
            : undefined
      }}
      statusBusy={
        runtime.read.statusBusy ||
        data.busy ||
        data.boardBusy ||
        (site === 'linuxdo' && linuxDoLevelExpanded && linuxDoLevelBusy)
      }
      styles={screenStyles}
      theme={theme}
      onCommand={handleCommand}
    />
  );
}
