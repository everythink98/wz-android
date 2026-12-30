import { readFileSync } from 'node:fs';

export const registry = JSON.parse(readFileSync(new URL('./capabilities.json', import.meta.url), 'utf8'));

export const capabilityActions = Object.values({ ...registry.app, ...registry.release }).flatMap(
  (route) => route.actions ?? [route]
);

export const APP_CAPABILITY_IDS = Object.freeze(Object.keys(registry.app));

export const RELEASE_CAPABILITY_IDS = Object.freeze(Object.keys(registry.release));

export const ALL_CAPABILITY_IDS = Object.freeze([...APP_CAPABILITY_IDS, ...RELEASE_CAPABILITY_IDS]);
