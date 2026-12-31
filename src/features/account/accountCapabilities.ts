import type { FunctionComponentElement } from 'react';
import type { AccountCenterCommand } from '@/domain/session/accountCenter';
import type { AccountCheckAction, SessionSite, SiteSessionViewModels } from '@/domain/session/siteSessionState';
import type {
  AccountReconcileResult,
  LinuxDoPacketAuthorization,
  NotificationSessionAccess,
  RequestAccountRecheck
} from '@/domain/session/sessionContracts';
import type { WritableSessionTicket } from '@/domain/session/writableSessionGate';
import type { Fetcher } from '@/platform/network/request';
import type { ForumSessionEpochs } from '@/platform/query/sessionEpochs';
import type { LinuxDoVerificationRequest, RequestReadVerification } from '@/forum/readRecovery';
import type { ReadGateway } from '@/sources/readGateway';
import type { RecoverableEmptyState } from '@/ui/controls/FeedbackStates';
import type { AccountHostsProps } from './AccountHosts';
import type { useAccountCredentialController } from './useAccountCredentialController';
import type { useLinuxDoCreditAuthController } from './useLinuxDoCreditAuthController';
import type { useLinuxDoLevel } from './useLinuxDoLevel';
import type { useNodeImageAuthController } from './useNodeImageAuthController';
import type { useNodeSeekAttendance } from './useNodeSeekAttendance';
import type { useStoreAccess } from './useStoreAccess';

// The route inputs and the architecture check both use this public surface.
export type AccountRuntime = {
  read: {
    accountSessionViewModels: SiteSessionViewModels;
    forumSessionEpochs: ForumSessionEpochs;
    getLinuxDoUserAgent: () => string;
    getNodeSeekUserAgent: () => string;
    notificationFetcher: Fetcher;
    notificationSessionMatches: (
      source: SessionSite,
      identityKey: string,
      access: NotificationSessionAccess
    ) => boolean;
    readGateway: ReadGateway;
    checkRestoredAccount: (
      source: SessionSite,
      action?: AccountCheckAction
    ) => Promise<AccountReconcileResult> | undefined;
    reconcileAccountStatus: (source: SessionSite, action?: AccountCheckAction) => Promise<AccountReconcileResult>;
    retrySiteRestore: (source: SessionSite) => Promise<void>;
    sessionsReady: boolean;
    statusBusy: boolean;
  };
  write: {
    ensureNodeImageApiKey: () => Promise<string | null>;
    ensureWritableSession: (source: SessionSite) => Promise<WritableSessionTicket>;
    isWritableSessionTicketCurrent: (ticket: WritableSessionTicket) => boolean;
    onSessionExpired: (source: SessionSite, requestSessionEpoch: number) => void;
    requestAccountRecheck: RequestAccountRecheck;
  };
  center: {
    store: ReturnType<typeof useStoreAccess>['access'];
    linuxDoCredit: Pick<ReturnType<typeof useLinuxDoCreditAuthController>, 'open' | 'connectSilently' | 'busy'>;
    linuxDoLevel: ReturnType<typeof useLinuxDoLevel>['level'];
    nodeSeek: ReturnType<typeof useNodeSeekAttendance>;
    credentials: Pick<
      ReturnType<typeof useAccountCredentialController>,
      'credentialSummaries' | 'pendingCredentialFillSite'
    >;
    handleAccountCenterCommand: (command: AccountCenterCommand) => Promise<void>;
    nodeImage: Pick<ReturnType<typeof useNodeImageAuthController>, 'key'>;
  };
  hosts: {
    beginLinuxDoPacketAuthorization: () => LinuxDoPacketAuthorization | null;
    startupRecovery: FunctionComponentElement<Parameters<typeof RecoverableEmptyState>[0]> | null;
    closePanels: () => void;
    closeTopmostSurface: () =>
      'image-auth-panel-closed' | 'linuxdo-panel-closed' | 'login-panel-closed' | 'yaohuo-panel-closed' | null;
    element: FunctionComponentElement<AccountHostsProps>;
    linuxDoVerificationVisible: boolean;
    showYaohuoLogin: (message?: string) => void;
    requestReadVerification: RequestReadVerification;
    showLinuxDoVerification: (message?: string, request?: LinuxDoVerificationRequest) => Promise<boolean>;
    surfaces: Record<SessionSite, boolean>;
  };
};
