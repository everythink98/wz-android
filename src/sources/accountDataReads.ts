import { accountUserIdentityKey } from '@/domain/session/siteSessionState';
import type { getNodeSeekAccountOverview as getNodeSeekAccountOverviewDirect } from '@/sources/nodeseek/accountData';
import type { LinuxDoCreditPageRequest } from '@/sources/linuxdo/credit';
import type { getLinuxDoLevelProfile as getLocalLinuxDoLevelProfile } from '@/sources/linuxdo/level';
import { type LinuxDoLevelProfile } from '@/domain/forum/discourseLevel';
import type { ForumReadSession } from '@/domain/forum/readPlan';
import type { SessionSource } from '@/domain/forum/sourceCatalog';
import { RequestCanceledError, type Fetcher } from '@/platform/network/request';
import type { ReadGatewayReadContext, SiteReadAccess } from './readSession';

const loadNodeSeekAccountData = () => import('@/sources/nodeseek/accountData');
const loadYaohuoAccountData = () => import('@/sources/yaohuo/accountData');
const loadLinuxDoCredit = () => import('@/sources/linuxdo/credit');
const loadLinuxDoLevel = () => import('@/sources/linuxdo/level');

type ManagedAccountDataOptions = {
  userId: string;
  signal?: AbortSignal;
  timeoutMs?: number;
};
type ManagedLinuxDoLevelProfileOptions = Omit<
  Parameters<typeof getLocalLinuxDoLevelProfile>[0],
  'fetcher' | 'userAgent' | 'expectedUsername' | 'isCurrent'
> & {
  source: 'linuxdo';
};

type AccountDiagnostic = 'getAccountOverview' | 'getAccountLedger' | 'attendance';
type ReadAccount = <T>(
  source: SessionSource,
  diagnostic: AccountDiagnostic | 'getLevelProfile',
  request: 'account-data' | 'level',
  load: (credentials: SiteReadAccess & { fetcher: Fetcher; signal?: AbortSignal }) => Promise<T>,
  context?: ReadGatewayReadContext,
  signal?: AbortSignal
) => Promise<T>;

// Account endpoints bind userId to the session actually used for the request.
// Level data is keyed by the confirmed forum username instead.
export function createAccountDataReads(read: ReadAccount, current: (source: SessionSource) => ForumReadSession) {
  type AccountAccess = { fetcher: Fetcher; nodeSeekUserAgent?: string; userAgent?: string };
  const forAccount =
    <Options extends ManagedAccountDataOptions, T>(
      source: SessionSource,
      diagnosticOperation: AccountDiagnostic,
      operation: (input: Options & AccountAccess) => Promise<T>
    ) =>
    (options: Options, context?: ReadGatewayReadContext) =>
      read(
        source,
        diagnosticOperation,
        'account-data',
        (credentials) => {
          const userId = options.userId.trim();
          if (!userId || current(source).identityKey !== accountUserIdentityKey(source, userId)) {
            throw new RequestCanceledError();
          }
          const access =
            source === 'linuxdo'
              ? { fetcher: credentials.fetcher, userAgent: credentials.discourseAuth?.userAgent }
              : credentials;
          return operation({ ...options, userId, ...access });
        },
        context,
        options.signal
      );

  return {
    getLinuxDoForumIdentity: forAccount(
      'linuxdo',
      'getAccountOverview',
      async (input: ManagedAccountDataOptions & { username: string } & AccountAccess) =>
        (await loadLinuxDoCredit()).readForumIdentity(input)
    ),
    getLinuxDoCreditAccount: forAccount(
      'linuxdo',
      'getAccountOverview',
      async (input: ManagedAccountDataOptions & { username: string } & AccountAccess) =>
        (await loadLinuxDoCredit()).getLinuxDoCreditAccount(input)
    ),
    getLinuxDoCreditTransactions: forAccount(
      'linuxdo',
      'getAccountLedger',
      async (input: ManagedAccountDataOptions & { username: string } & LinuxDoCreditPageRequest & AccountAccess) =>
        (await loadLinuxDoCredit()).getLinuxDoCreditTransactions(input)
    ),
    getNodeSeekAccountOverview: forAccount(
      'nodeseek',
      'getAccountOverview',
      async (
        input: ManagedAccountDataOptions &
          Pick<Parameters<typeof getNodeSeekAccountOverviewDirect>[0], 'homepage'> &
          AccountAccess
      ) => (await loadNodeSeekAccountData()).getNodeSeekAccountOverview(input)
    ),
    getNodeSeekAttendanceBoard: forAccount(
      'nodeseek',
      'attendance',
      async (input: ManagedAccountDataOptions & AccountAccess) =>
        (await loadNodeSeekAccountData()).getNodeSeekAttendanceBoard(input)
    ),
    getNodeSeekCredits: forAccount(
      'nodeseek',
      'getAccountLedger',
      async (input: ManagedAccountDataOptions & { page?: number } & AccountAccess) =>
        (await loadNodeSeekAccountData()).getNodeSeekCredits(input)
    ),
    getNodeSeekStardustCredits: forAccount(
      'nodeseek',
      'getAccountLedger',
      async (input: ManagedAccountDataOptions & { beforeId?: number } & AccountAccess) =>
        (await loadNodeSeekAccountData()).getNodeSeekStardustCredits(input)
    ),
    getYaohuoAccountOverview: forAccount(
      'yaohuo',
      'getAccountOverview',
      async (input: ManagedAccountDataOptions & AccountAccess) =>
        (await loadYaohuoAccountData()).getYaohuoAccountOverview(input)
    ),
    getLinuxDoLevelProfile(
      { source, ...options }: ManagedLinuxDoLevelProfileOptions,
      context?: ReadGatewayReadContext
    ): Promise<LinuxDoLevelProfile> {
      return read(
        source,
        'getLevelProfile',
        'level',
        async ({ discourseAuth, fetcher, signal }) => {
          const identity = discourseAuth?.identityKey;
          const expectedUsername = identity?.startsWith('linuxdo:') ? identity.slice('linuxdo:'.length) : undefined;
          if (!discourseAuth?.authenticated || !expectedUsername) {
            throw Object.assign(new Error('请先完成 linux.do 登录 / 验证。'), {
              source: 'linuxdo' as const,
              loginRequired: true
            });
          }
          const { getLinuxDoLevelProfile } = await loadLinuxDoLevel();
          return getLinuxDoLevelProfile({
            ...options,
            expectedUsername,
            isCurrent: discourseAuth.isCurrent,
            userAgent: discourseAuth.userAgent,
            fetcher,
            signal
          });
        },
        context,
        options.signal
      );
    }
  };
}
