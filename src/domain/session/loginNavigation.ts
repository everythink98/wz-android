import type { SessionSource } from '@/domain/forum/sourceCatalog';

export type LoginNavigationRequest = { url: string };

type LoginNavigationHandler = (request: LoginNavigationRequest) => boolean;
export type LoginNavigationHandlers = Record<SessionSource | 'nodeimage', LoginNavigationHandler> & {
  linuxdoOAuth?: LoginNavigationHandler;
};
