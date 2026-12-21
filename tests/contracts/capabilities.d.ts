import type catalog from './capabilities.json';

export type AppCapabilityId = keyof typeof catalog.app;
export type ReleaseCapabilityId = keyof typeof catalog.release;
export type CapabilityId = AppCapabilityId | ReleaseCapabilityId;

export declare const registry: typeof catalog;
export declare const APP_CAPABILITY_IDS: readonly AppCapabilityId[];
export declare const RELEASE_CAPABILITY_IDS: readonly ReleaseCapabilityId[];
export declare const ALL_CAPABILITY_IDS: readonly CapabilityId[];
