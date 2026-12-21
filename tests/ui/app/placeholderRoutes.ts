import { routeLoaders } from '@/app/AppRoutes';

export function placeholderRoutes(page: () => React.ReactNode) {
  const loaders = { ...routeLoaders };
  for (const name of Object.keys(loaders) as (keyof typeof loaders)[]) loaders[name] = () => page;
  return loaders;
}
