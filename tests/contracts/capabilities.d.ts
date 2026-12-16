export declare const APP_CAPABILITY_IDS: readonly [
  'NAV-01',
  'NAV-02',
  'NAV-03',
  'FEED-01',
  'FEED-02',
  'FEED-03',
  'FEED-04',
  'SEARCH-01',
  'SEARCH-02',
  'SEARCH-03',
  'SEARCH-04',
  'TOPIC-01',
  'TOPIC-02',
  'TOPIC-03',
  'TOPIC-04',
  'USER-01',
  'USER-02',
  'LIBRARY-01',
  'LIBRARY-02',
  'LIBRARY-03',
  'ACCOUNT-01',
  'ACCOUNT-02',
  'ACCOUNT-03',
  'ACCOUNT-04',
  'ACCOUNT-05',
  'STORE-01',
  'STORE-02',
  'STORE-03',
  'STORE-04',
  'STORE-05',
  'NOTIFY-01',
  'NOTIFY-02',
  'NOTIFY-03',
  'WRITE-01',
  'WRITE-02',
  'WRITE-03',
  'WRITE-04',
  'WRITE-05',
  'WRITE-06',
  'WRITE-07',
  'DATA-01',
  'DATA-02',
  'DATA-03',
  'MORE-01',
  'MORE-02',
  'MORE-03',
  'MORE-04',
  'MORE-05'
];

export declare const RELEASE_CAPABILITY_IDS: readonly ['RELEASE-01', 'RELEASE-02'];

export type AppCapabilityId = (typeof APP_CAPABILITY_IDS)[number];

export type ReleaseCapabilityId = (typeof RELEASE_CAPABILITY_IDS)[number];

export type CapabilityId = AppCapabilityId | ReleaseCapabilityId;

export declare const ALL_CAPABILITY_IDS: readonly CapabilityId[];

export declare const CAPABILITY_FAMILIES: readonly string[];
