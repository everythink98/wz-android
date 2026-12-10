import type { UserActivityTab, UserIdentity } from '@/domain/forum/models';
import type { CredentialSite } from './sessionContracts';
import type { SessionSite } from './siteSessionState';

export type AccountCenterCommand =
  | { type: 'refresh'; onSiteChecked?: (site: SessionSite) => void | Promise<unknown> }
  | { type: 'check-site'; site: SessionSite }
  | { type: 'open-user'; user: UserIdentity; initialTab?: UserActivityTab }
  | { type: 'open-login'; site: SessionSite }
  | { type: 'open-linuxdo-verification' }
  | { type: 'open-login-with-fill'; site: SessionSite }
  | { type: 'logout-site'; site: SessionSite }
  | { type: 'save-credential'; site: CredentialSite; account: string; password: string; allowUnprotected?: boolean }
  | { type: 'delete-credential'; site: CredentialSite };

export type AccountCredentialFillAttempt = { site: CredentialSite; attempt: number };
