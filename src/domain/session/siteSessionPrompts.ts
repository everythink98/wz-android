import type { FeedSource, SourceErrorInfo } from '@/domain/forum/models';
import { forumReadOperationIsPublic } from '@/domain/forum/readPlan';
import { sourceCatalog } from '@/domain/forum/sourceCatalog';
import type { SiteSessionViewModels } from './siteSessionState';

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
    loggedIn: '已登录搜索。',
    expired: 'NodeSeek 登录已失效；搜索将在 Google 页面打开。',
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

export function authNoticeForSource(source: FeedSource, sessions: SiteSessionViewModels): AuthNotice | null {
  if (source === 'all' || source === 'v2ex') return null;
  const session = sessions[source];
  if (session.identityTrust === 'unknown') {
    const label = sourceCatalog[source].label;
    const accountLabel = source === 'yaohuo' ? label : `${label} `;
    const hint = forumReadOperationIsPublic(source, 'search') ? '本次使用 Google 搜索页面；' : '暂不能读取或写入，';
    return notice('identity-unavailable', `${accountLabel}账号状态暂不可确认，${hint}可在账号中心重试核对。`);
  }

  const { status } = session;
  const messages = accountMessages[source];
  switch (status) {
    case 'logged-in':
      return notice('logged-in', messages.loggedIn);
    case 'expired':
      return notice('login-expired', messages.expired);
    case 'verification-required':
    case 'verifying':
      return notice('verification-required', messages.verification);
  }

  if (source === 'yaohuo') return notice('login-required', '妖火需要登录后使用此功能。');
  if (status === 'verified') return notice('verified', googleSearchNotice);
  return notice(source === 'nodeseek' ? 'login-required' : 'anonymous', googleSearchNotice);
}

export function authNoticeForSourceError(error: SourceErrorInfo): AuthNotice | null {
  const { kind } = error;
  if (kind === 'login-expired' || kind === 'login-required' || kind === 'verification-required') {
    return notice(kind, error.message);
  }
  return null;
}
