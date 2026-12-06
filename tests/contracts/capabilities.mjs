import { readFileSync } from 'node:fs';

const registry = JSON.parse(readFileSync(new URL('./capabilities.json', import.meta.url), 'utf8'));

export const APP_CAPABILITY_IDS = Object.freeze([...registry.app]);

export const RELEASE_CAPABILITY_IDS = Object.freeze([...registry.release]);

export const ALL_CAPABILITY_IDS = Object.freeze([...APP_CAPABILITY_IDS, ...RELEASE_CAPABILITY_IDS]);

export const CAPABILITY_FAMILIES = Object.freeze([
  ...new Set(ALL_CAPABILITY_IDS.map((id) => id.slice(0, id.lastIndexOf('-'))))
]);
