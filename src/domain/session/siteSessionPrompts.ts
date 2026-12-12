import type { FeedSource, SourceErrorInfo } from '@/domain/forum/models';
import { forumReadOperationIsPublic } from '@/domain/forum/readPlan';
import { sourceCatalog } from '@/domain/forum/sourceCatalog';
import type { SiteSessionViewModels } from './siteSessionState';

type AuthPromptSurface = 'search' | 'read' | 'action';
type AuthNoticeTone = 'neutral' | 'warning' | 'danger';
const noticeTones = {
  anonymous: 'neutral',
  'identity-unavailable': 'warning',
  'logged-in': 'neutral',
  verified: 'neutral',
  'login-required': 'warning',
  'login-expired': 'danger',
  'verification-required': 'warning'
} satisfies Record<string, AuthNoticeTone>;

const googleSearchNotice = '未登录搜索将在 Google 页面打开。';
const accountMessages = {
  nodeseek: {
    loggedIn: 'NodeSeek 已登录。',
    expired: 'NodeSeek 登录已失效，请重新登录。',
    verification: '需要完成 NodeSeek 验证后继续。'
  },
  linuxdo: {
    loggedIn: 'linux.do 已登录。',
    expired: 'linux.do 登录已失效，请重新登录。',
    verification: 'linux.do 需要完成验证后继续。'
  },
  yaohuo: {
    loggedIn: '妖火已登录。',
    expired: '妖火登录已失效，请重新登录。',
    verification: '妖火需要完成访问验证。'
  }
};

type AuthNoticeKind = keyof typeof noticeTones;
export type AuthNotice = {
  kind: AuthNoticeKind;
  message: string;
  tone: AuthNoticeTone;
};

function notice(kind: AuthNoticeKind, message: string): AuthNotice {
  return { kind, message, tone: noticeTones[kind] };
}

export function authNoticeForSource(
  source: FeedSource,
  sessions: SiteSessionViewModels,
  surface: AuthPromptSurface
): AuthNotice | null {
  if (source === 'all' || source === 'v2ex') return null;
  const session = sessions[source];
  const search = surface === 'search';
  if (session.identityTrust === 'unknown') {
    const label = sourceCatalog[source].label;
    const accountLabel = source === 'yaohuo' ? label : `${label} `;
    if (search && forumReadOperationIsPublic(source, 'search')) {
      const searchMode = source === 'yaohuo' ? '匿名搜索' : 'Google 搜索页面';
      return notice(
        'identity-unavailable',
        `${accountLabel}账号状态暂不可确认，本次使用 ${searchMode}；可在账号中心重试核对。`
      );
    }
    if (surface === 'read' && forumReadOperationIsPublic(source, 'topic')) {
      return notice(
        'identity-unavailable',
        `${accountLabel}账号状态暂不可确认，本次使用匿名读取；写入暂不可用，可在账号中心重试核对。`
      );
    }
    const unavailable = surface === 'action' ? '写入暂不可用' : '暂不能读取或写入';
    return notice('identity-unavailable', `${accountLabel}账号状态暂不可确认，${unavailable}，可在账号中心重试核对。`);
  }

  const { status } = session;
  const messages = accountMessages[source];
  const nodeSeekSearch = source === 'nodeseek' && search;
  switch (status) {
    case 'logged-in':
      return notice('logged-in', nodeSeekSearch ? '已登录搜索。' : messages.loggedIn);
    case 'expired':
      return notice(
        'login-expired',
        nodeSeekSearch ? 'NodeSeek 登录已失效；搜索将在 Google 页面打开。' : messages.expired
      );
    case 'verification-required':
    case 'verifying':
      return notice('verification-required', messages.verification);
  }

  if (source === 'yaohuo') return notice('login-required', '妖火需要登录后使用此功能。');
  if (status === 'verified') {
    const hint = source === 'nodeseek' ? '已通过访问验证，登录后可使用完整能力。' : '已通过访问验证，登录后可互动。';
    return notice('verified', search ? googleSearchNotice : hint);
  }
  if (source === 'nodeseek') {
    return notice('login-required', search ? googleSearchNotice : '请先在“更多”里登录并检测 NodeSeek Cookie。');
  }
  return notice('anonymous', search ? googleSearchNotice : '匿名可阅读，登录后才能互动。');
}

export function authNoticeForSourceError(error: SourceErrorInfo): AuthNotice | null {
  const { kind } = error;
  if (kind === 'login-expired' || kind === 'login-required' || kind === 'verification-required') {
    return notice(kind, error.message);
  }
  return null;
}
