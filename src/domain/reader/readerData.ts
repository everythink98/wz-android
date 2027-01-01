import { accessRequirementFromObject } from '@/domain/forum/accessRequirements';
import { parseForumUserLink } from '@/domain/forum/links';
import { linkedLinuxDoId, topicKey, userKey } from '@/domain/forum/entityKeys';
import type { AccessRequirement, Source, Topic, UserDetails, UserProfile } from '@/domain/forum/models';
import { sourceCatalog, sourceValues } from '@/domain/forum/sourceCatalog';
import { shouldUseFallbackAccessRequirement, yaohuoProfileName } from '@/domain/forum/userNavigation';
import { isRecord } from '@/domain/shared/record';
import {
  defaultContentSourcePreferences,
  normalizeContentSourcePreferences,
  type ContentSourcePreference
} from './contentSourcePreferences';
import { isReaderFontFamily, type ReaderFontFamily } from './readerFonts';

export const readerDataVersion = 2;
export const MAX_HISTORY_RECORDS = 5000;
export const MAX_DELETED_RECORDS = 1000;
export const MAX_READER_STRING_LENGTH = 4096;
export const FONT_SCALE_MIN = 0.85;
export const FONT_SCALE_MAX = 1.4;
export const FONT_SCALE_STEP = 0.05;

export function historyRetentionLimit(localCount: number, importedCount = 0) {
  return Math.max(MAX_HISTORY_RECORDS, localCount, importedCount);
}

export interface TopicRecord {
  topic: Topic;
  savedAt: string;
  visitCount?: number;
}
export interface FollowedUserRecord {
  user: UserProfile;
  followedAt: string;
}
export interface FollowedUserRow extends FollowedUserRecord {
  storageKey: string;
  // The newest visible row can be name-only, with its verified owner on a folded row.
  linkedUserId?: string;
}
export interface ReaderSettings {
  listDensity: 'compact' | 'standard' | 'loose';
  showUnreadDot: boolean;
  theme: 'light' | 'dark';
  fontScale: number;
  uiFontScale: number | null;
  nodeSeekRecoveryThreshold: number;
  lineHeight: 'compact' | 'standard' | 'loose';
  contentWidth: 'narrow' | 'standard' | 'wide';
  fontFamily: ReaderFontFamily;
  uiFontFamily: ReaderFontFamily;
  contentSources: ContentSourcePreference[];
}
export const readerCollections = ['favorites', 'history', 'followedUsers'] as const;
export type ReaderCollection = (typeof readerCollections)[number];
type Deletions = Record<string, string>;
export interface ReaderData {
  version: typeof readerDataVersion;
  favorites: Record<string, TopicRecord>;
  history: Record<string, TopicRecord>;
  followedUsers: Record<string, FollowedUserRecord>;
  deletedRecords: Record<ReaderCollection, Deletions>;
  settings: ReaderSettings;
}
type ReaderRecords = Omit<ReaderData, 'settings'>;
type ReaderBackupContent = ReturnType<typeof readReaderBackupContent>;
type Fields = Record<string, unknown>;

function fields(value: unknown): Fields {
  return isRecord(value) ? value : {};
}

function defaultSettings(): ReaderSettings {
  return {
    listDensity: 'standard',
    showUnreadDot: true,
    theme: 'light',
    fontScale: 1,
    uiFontScale: null,
    nodeSeekRecoveryThreshold: 1,
    lineHeight: 'standard',
    contentWidth: 'standard',
    fontFamily: 'app',
    uiFontFamily: 'app',
    contentSources: defaultContentSourcePreferences()
  };
}

export function createEmptyReaderData(): ReaderData {
  return {
    version: readerDataVersion,
    favorites: {},
    history: {},
    followedUsers: {},
    deletedRecords: { favorites: {}, history: {}, followedUsers: {} },
    settings: defaultSettings()
  };
}

function finite(x: unknown): x is number {
  return typeof x === 'number' && Number.isFinite(x);
}

export function normalizeFontScale(value: unknown, fallback = 1) {
  if (!finite(value)) return fallback;
  const steps = Math.round(value / FONT_SCALE_STEP);
  const rounded = Number((steps * FONT_SCALE_STEP).toFixed(2));
  return Math.min(FONT_SCALE_MAX, Math.max(FONT_SCALE_MIN, rounded));
}

function spacing(value: unknown) {
  return value === 'compact' || value === 'standard' || value === 'loose';
}
function sharedFontSettings(raw: Fields) {
  return !('uiFontScale' in raw || 'uiFontFamily' in raw);
}

// Keep missing preferences out of the patch. Only local restoration may supply defaults.
function settingsPatch(raw: Fields) {
  const patch: Partial<ReaderSettings> = {};
  if (spacing(raw.listDensity)) patch.listDensity = raw.listDensity;
  if (typeof raw.showUnreadDot === 'boolean') patch.showUnreadDot = raw.showUnreadDot;
  if (raw.theme === 'light' || raw.theme === 'dark') patch.theme = raw.theme;
  if (finite(raw.fontScale)) patch.fontScale = normalizeFontScale(raw.fontScale);
  if (raw.uiFontScale === null) patch.uiFontScale = null;
  if (finite(raw.uiFontScale)) patch.uiFontScale = normalizeFontScale(raw.uiFontScale);
  if (finite(raw.nodeSeekRecoveryThreshold))
    patch.nodeSeekRecoveryThreshold = Math.max(1, Math.min(5, Math.round(raw.nodeSeekRecoveryThreshold)));
  if (spacing(raw.lineHeight)) patch.lineHeight = raw.lineHeight;
  if (raw.contentWidth === 'narrow' || raw.contentWidth === 'standard' || raw.contentWidth === 'wide')
    patch.contentWidth = raw.contentWidth;
  if (isReaderFontFamily(raw.fontFamily)) patch.fontFamily = raw.fontFamily;
  if (raw.fontFamily === 'sans' || raw.fontFamily === 'serif') patch.fontFamily = 'system';
  if (isReaderFontFamily(raw.uiFontFamily)) patch.uiFontFamily = raw.uiFontFamily;
  const ordered = normalizeContentSourcePreferences(raw.contentSources, 'omit');
  if (ordered.length) patch.contentSources = ordered;
  return patch;
}

function applySettings(local: ReaderSettings, patch: Partial<ReaderSettings>): ReaderSettings {
  const selected = patch.contentSources;
  const merged = { ...local, ...patch };
  if (selected)
    merged.contentSources = [
      ...selected,
      ...local.contentSources.filter((item) => !selected.some((s) => s.source === item.source))
    ];
  return merged;
}

export function sanitizeReaderSettings(value: unknown) {
  const local = defaultSettings();
  if (!isRecord(value)) return local;
  const patch = settingsPatch(value);
  if (sharedFontSettings(value)) {
    local.uiFontScale = patch.fontScale ?? null;
    local.fontFamily = 'system';
  }
  return applySettings(local, patch);
}

export function mergeReaderBackupSettings(local: ReaderSettings, remote: ReaderBackupContent) {
  const merged = applySettings(local, remote.settings);
  if (remote.legacyUiFontScale !== undefined && local.uiFontScale === null)
    merged.uiFontScale = remote.legacyUiFontScale;
  return merged;
}

function stringField(x: unknown, limit = MAX_READER_STRING_LENGTH): x is string {
  return typeof x === 'string' && x.length > 0 && x.length <= limit;
}
function text(x: unknown) {
  return stringField(x) ? x : '';
}
function optional(x: unknown, limit = MAX_READER_STRING_LENGTH) {
  return stringField(x, limit) ? x.trim() || undefined : undefined;
}
function date(x: unknown) {
  const value = optional(x);
  if (value && Date.parse(value) > 0) return value;
}
function count(x: unknown) {
  if (typeof x === 'number' && Number.isSafeInteger(x) && x >= 0) return x;
}

export function canonicalTopicUrl(source: Source, id: string) {
  const part = encodeURIComponent(String(id ?? '').trim());
  if (!part) return '';
  const host = sourceCatalog[source].baseUrl;
  switch (source) {
    case 'nodeseek':
      return host + '/post-' + part + '-1';
    case 'yaohuo':
      return host + '/bbs-' + part + '.html';
    default:
      return host + '/t/' + part;
  }
}

function profileUrl(source: Source, id: string, username = '') {
  const host = sourceCatalog[source].baseUrl;
  const part = encodeURIComponent(id.trim());
  const name = encodeURIComponent(username.trim()) || part;
  switch (source) {
    case 'nodeseek':
      return /^\d+$/.test(part) ? host + '/space/' + part : '';
    case 'yaohuo':
      return part && host + '/bbs/userinfo.aspx?touserid=' + part;
    case 'linuxdo':
      return name && host + '/u/' + name;
    case 'v2ex':
      return name && host + '/member/' + name;
  }
}

function authorLink(source: Source, href: unknown, id?: string) {
  const url = optional(href);
  if (!url) return;
  const parsed = parseForumUserLink(url, sourceCatalog[source].baseUrl);
  if (parsed?.source === source) return parsed.url;
  if (id) return profileUrl(source, id) || undefined;
}

function avatar(source: Source, href: unknown) {
  const value = optional(href);
  if (!value) return;
  try {
    const url = new URL(value, sourceCatalog[source].baseUrl);
    if (url.protocol === 'https:' || url.protocol === 'http:') return url.origin + url.pathname;
  } catch {
    return undefined;
  }
}

function validAccess(input: unknown): AccessRequirement | undefined {
  if (!isRecord(input)) return;
  const { type, detail } = input;
  const label = optional(input.label, 32);
  if (!label || !(type === 'level' || type === 'login' || type === 'permission')) return;
  return { type, label, detail: typeof detail === 'string' ? detail : undefined };
}

function portableAccess(topic: Topic) {
  const access = accessRequirementFromObject({ accessRequirement: validAccess(topic.accessRequirement) });
  if (
    topic.source === 'nodeseek' &&
    (optional(topic.categoryId)?.toLowerCase() === 'inside' || optional(topic.category) === '内版') &&
    optional(topic.excerpt) &&
    access?.type === 'level' &&
    /^lv\s*2$/i.test(access.detail?.trim() ?? '')
  )
    return;
  return access;
}

export function topicSummary(topic: Topic): Topic {
  const { source } = topic;
  const authorId = optional(topic.authorId);
  const summary: Topic = {
    source,
    isSummaryPlaceholder: topic.isSummaryPlaceholder === true ? true : undefined,
    id: text(topic.id),
    title: text(topic.title),
    author: text(topic.author),
    authorId,
    authorAvatar: avatar(source, topic.authorAvatar),
    authorLevelLabel: optional(topic.authorLevelLabel, 32),
    authorUrl: authorLink(source, topic.authorUrl, authorId),
    categoryId: optional(topic.categoryId),
    category: optional(topic.category),
    url: canonicalTopicUrl(source, topic.id),
    createdAt: date(topic.createdAt) ?? '',
    lastReplyAt: date(topic.lastReplyAt),
    replyCount: count(topic.replyCount),
    replyWatermark: source === 'linuxdo' ? undefined : count(topic.replyWatermark),
    viewCount: count(topic.viewCount),
    excerpt: optional(topic.excerpt)
  };
  const access = portableAccess(topic);
  if (access) summary.accessRequirement = access;
  if (source === 'linuxdo' && topic.isPrivateMessage === true) summary.isPrivateMessage = true;
  return summary;
}
function untitled(topic: Pick<Topic, 'source' | 'id'>) {
  return sourceCatalog[topic.source].label + ' 主题 #' + topic.id;
}

// Old exports did not mark generated titles. Only prefer a different, known title for this exact topic.
function knownTitle(topic?: Topic) {
  if (topic && !topic.isSummaryPlaceholder && topic.title.trim() && topic.title !== untitled(topic)) return topic.title;
}

function fillTitle(topic: Topic, other?: Topic): Topic {
  if (knownTitle(topic)) return topic;
  const title = knownTitle(other);
  if (title) return { ...topic, title, isSummaryPlaceholder: undefined };
  if (topic.title.trim()) return topic;
  return { ...topic, title: untitled(topic), isSummaryPlaceholder: true };
}

export function topicSummaryForStorage(topic: Topic, ...known: (Topic | undefined)[]): Topic {
  let result = topicSummary(topic);
  for (const previous of known) {
    if (previous?.source !== topic.source || previous.id !== topic.id) continue;
    const fallback = topicSummary(previous);
    result = fillTitle(result, fallback);
    result.author ||= fallback.author;
    result.createdAt ||= fallback.createdAt;
    for (const field of [
      'authorId',
      'authorAvatar',
      'authorLevelLabel',
      'authorUrl',
      'categoryId',
      'lastReplyAt',
      'excerpt'
    ] as const)
      result[field] ??= fallback[field];
    if (result.categoryId === fallback.categoryId) result.category ??= fallback.category;
    for (const field of ['replyCount', 'viewCount', 'replyWatermark'] as const) result[field] ??= fallback[field];
    if (fallback.accessRequirement && shouldUseFallbackAccessRequirement(topic, fallback))
      result.accessRequirement ??= fallback.accessRequirement;
  }
  return fillTitle(result);
}

type Identity = { source: Source; id: string };

function identified(value: unknown): value is Fields & Identity {
  return (
    isRecord(value) &&
    typeof value.source === 'string' &&
    Object.hasOwn(sourceCatalog, value.source) &&
    stringField(value.id)
  );
}

function markedPrivate(value: unknown) {
  return isRecord(value) && value.isPrivateMessage === true;
}

function privateTopic(value: unknown, keys?: ReadonlySet<string>) {
  return markedPrivate(value) || (identified(value) && keys?.has(topicKey(value)));
}

function profileTopics(record: unknown): unknown[] {
  const topics = fields(fields(record).user).topics;
  return Array.isArray(topics) ? topics : [];
}

export function hasPrivateFollowedTopics(record: unknown, privateKeys?: ReadonlySet<string>) {
  return profileTopics(record).some((topic) => privateTopic(topic, privateKeys));
}

function scanProfile(topics: unknown[], keys: Set<string>) {
  for (const item of topics) if (markedPrivate(item) && identified(item)) keys.add(topicKey(item));
}

// A late marker in any collection also applies to earlier copies, including deleted topics.
export function privateReaderTopicKeys(value: unknown, known?: ReadonlySet<string>) {
  const keys = new Set(known);
  const raw = fields(value);
  for (const group of [raw.favorites, raw.history]) {
    for (const [key, row] of Object.entries(fields(group))) {
      const topic = fields(row).topic;
      if (markedPrivate(topic) && identified(topic) && topicKey(topic) === key) keys.add(key);
    }
  }
  for (const row of Object.values(fields(raw.followedUsers))) scanProfile(profileTopics(row), keys);
  return keys;
}

function hasTitle(topic: Fields): topic is Fields & { title: string } {
  return stringField(topic.title) && !!topic.title.trim();
}

function summaryTopics(topics: unknown[], known?: ReadonlySet<string>, yaohuoName?: string) {
  const keys = new Set<string>();
  scanProfile(topics, keys);
  const result: Topic[] = [];
  for (const entry of topics) {
    if (
      !identified(entry) ||
      !stringField(entry.url) ||
      !hasTitle(entry) ||
      privateTopic(entry, keys) ||
      known?.has(topicKey(entry))
    )
      continue;
    const item = topicSummary({
      ...entry,
      author: text(entry.author),
      createdAt: text(entry.createdAt),
      url: entry.url
    });
    if (!stringField(item.url)) continue;
    if (yaohuoName) item.author = yaohuoProfileName(item.author) || yaohuoName;
    result.push(item);
    if (result.length === 50) break;
  }
  return result;
}

export function userSummary(user: UserDetails & { topics?: Topic[] }, privateKeys?: ReadonlySet<string>): UserProfile {
  const { source } = user;
  const username = text(user.username);
  const id = (text(user.id) || username).trim();
  // A v2 username-only link also has id === username. Only in this case
  // must the snapshot keep the explicit profile id to prove ownership.
  const sameNumber = source === 'linuxdo' && id === username && linkedLinuxDoId(id, username, user.linuxDoUserId);
  const yaohuo = source === 'yaohuo';
  const nickname = yaohuo ? yaohuoProfileName(user.displayName) || yaohuoProfileName(username) || id : undefined;
  const statistic = (n?: number) => (yaohuo && n !== undefined && n >= 1_000_000 ? undefined : count(n));
  const topicCount = statistic(user.topicCount);
  const replyCount = statistic(user.replyCount);
  const total = topicCount !== undefined && replyCount !== undefined ? topicCount + replyCount : undefined;
  return {
    source,
    id,
    username,
    ...(sameNumber ? { linuxDoUserId: user.linuxDoUserId } : {}),
    displayName: nickname ?? optional(user.displayName),
    avatar: avatar(source, user.avatar),
    levelLabel: optional(user.levelLabel, 32),
    url: profileUrl(source, id, username),
    bio: optional(user.bio),
    joinedAt: optional(user.joinedAt),
    topicCount,
    replyCount,
    postCount: yaohuo ? total : (count(user.postCount) ?? total),
    topics: summaryTopics(user.topics ?? [], privateKeys, nickname)
  };
}

type FollowIdentity = Identity & { username?: string; linuxDoUserId?: number | null };

export function followedUserOwner({ user, linkedUserId }: FollowedUserRow) {
  return linkedUserId ? { ...user, id: linkedUserId } : user;
}

export function followProfile<T extends FollowIdentity>(user: T): T {
  return user.source === 'linuxdo' && user.linuxDoUserId ? { ...user, id: String(user.linuxDoUserId) } : user;
}

// linux.do profiles use usernames. A v2 snapshot may also carry a numeric id,
// which still identifies the original portable record when it is exported.
function numberedFollowName(user: FollowIdentity) {
  const name = user.username?.trim();
  if (user.source === 'linuxdo' && name && linkedLinuxDoId(user.id, name, user.linuxDoUserId)) {
    // Numeric names occupy the same v2 namespace as ids. They are never safe aliases.
    return userKey({ source: user.source, id: /^\d+$/.test(name) ? user.id : name });
  }
}

export function followKey(user: FollowIdentity) {
  return numberedFollowName(user) ?? userKey(user);
}

// v2 records still travel under source:id. Deletions have no profile, so use
// distinct prefixes outside every site's key space for the two numeric cases.
export const linuxDoUidRemovalPrefix = 'linuxdo-uid:';
export function followRemovalKey(user: FollowIdentity) {
  if (user.source !== 'linuxdo' || !/^\d+$/.test(user.id)) return userKey(user);
  return (numberedFollowName(user) ? linuxDoUidRemovalPrefix : 'linuxdo-name:') + user.id;
}

// A pre-upgrade numeric deletion might belong to either owner of the v2 key.
// Keep it intact and never store a follow that the same backup reader would reject.
export function assertFollowAfterLegacyRemoval(followedAt: string, local?: string, incoming?: string) {
  if (!local && !incoming) return;
  const removedAt = Math.max(local ? Date.parse(local) : 0, incoming ? Date.parse(incoming) : 0);
  if (Date.parse(followedAt) > removedAt) return;
  const time = new Date(removedAt).toLocaleString();
  throw new Error(`旧版 linux.do 删除标记（${time}）归属不明。请核对关注列表和设备时间，在此时间之后重新关注。`);
}

// Only a profile containing both fields proves a link. A reused name cannot join two accounts.
function followAliases(profiles: Iterable<FollowIdentity>) {
  const byId = new Map<string, string>();
  const byName = new Map<string, string | null>();
  for (const profile of profiles) {
    const key = userKey(profile);
    const name = followKey(profile);
    if (key === name) continue;
    const other = byName.get(name);
    if (other !== undefined && other !== key) {
      if (other !== null) byId.delete(other);
      byName.set(name, null);
    } else {
      byId.set(key, name);
      byName.set(name, key);
    }
  }
  return byId;
}

function followMemberKeys(members: Readonly<Record<string, unknown>>, user: FollowIdentity, alias: string | undefined) {
  const key = userKey(user);
  if (user.source !== 'linuxdo') return [key];
  const current = members[key];
  // A legacy all-digit username can occupy the same v2 key as someone else's id.
  if (!alias && !user.linuxDoUserId && /^\d+$/.test(user.id)) return;
  if (typeof current === 'string' && !alias && !user.linuxDoUserId) return;
  if (current === true && alias) return;
  if (alias) {
    // The live profile can also link its current name to a record under its former name.
    if (members[alias] === true && !Object.values(members).includes(alias)) return current ? [key, alias] : [alias];
    return [key];
  }
  if (current) return [key];
  const owners = Object.keys(members).filter((id) => members[id] === key);
  if (owners.length > 1 || (owners.length && user.linuxDoUserId === null)) return;
  return [owners[0] ?? key];
}

export function followMembership(members: Readonly<Record<string, unknown>>, profile: FollowIdentity) {
  const user = followProfile(profile);
  const followName = numberedFollowName(user);
  const keys = followMemberKeys(members, user, followName);
  return { keys, followName, followed: !!keys?.some((key) => members[key]) };
}

export function isUserFollowed(data: { followedUsers: Readonly<Record<string, unknown>> }, user: FollowIdentity) {
  return followMembership(data.followedUsers, user).followed;
}

export type FollowIdentityRow = FollowIdentity & { key: string; username: string };

// A v4 library may contain both numeric and profile keys. Rows arrive newest first.
// Use the latest profile per id for alias conflicts, but keep every physical key for removal.
export function groupFollows<T extends FollowIdentityRow>(rows: readonly T[]) {
  const newest = new Map<string, T>();
  for (const row of rows) {
    if (
      !sourceValues.includes(row.source) ||
      typeof row.id !== 'string' ||
      typeof row.username !== 'string' ||
      (row.key !== userKey(row) && row.key !== followKey(row))
    )
      throw new Error('本机关注记录无法完整迁移，未修改原资料。');
    const id = userKey(row);
    if (!newest.has(id)) newest.set(id, row);
  }
  const names = followAliases(newest.values());
  const groups = new Map<string, T[]>();
  const hidden: string[] = [];
  for (const row of rows) {
    const id = userKey(row);
    const name = names.get(id) ?? id;
    const group = groups.get(name);
    if (group) {
      group.push(row);
      hidden.push(row.key);
    } else groups.set(name, [row]);
  }
  const members: Record<string, true | string> = {};
  const linked = new Map<string, string>();
  for (const [name, group] of groups) {
    const owner = group.find(numberedFollowName);
    if (owner) {
      members[userKey(owner)] = followKey(owner);
      const visible = group[0]!;
      if (visible.id !== owner.id) linked.set(visible.key, owner.id);
    } else members[name] = true;
  }
  return { groups, hidden, names, members, linked };
}

export function resolveFollowChange<T extends FollowIdentityRow & { at: string }>(
  rows: readonly T[],
  user: FollowIdentity,
  selected?: FollowedUserRow
) {
  const { groups, names, members, linked } = groupFollows(rows);
  const raw = userKey(user);
  // Removing a namesake can fold a previously independent row into another
  // account's group. Only the row still representing that group owns its action.
  if (selected) {
    const row = groups.get(names.get(raw) ?? raw)?.[0];
    if (
      !row ||
      row.key !== selected.storageKey ||
      row.at !== selected.followedAt ||
      row.username !== user.username ||
      followRemovalKey(row) !== followRemovalKey(user) ||
      linked.get(row.key) !== selected.linkedUserId
    )
      return;
  }
  const targets = selected ? [raw] : followMemberKeys(members, user, numberedFollowName(user));
  if (!targets) throw new Error('无法确认用户编号。请刷新个人页，或在关注列表中核对旧记录，确认可以移除后再重新关注。');
  const group = targets.flatMap((target) => groups.get(names.get(target) ?? target) ?? []);
  if (!group.length && rows.some((row) => row.key === raw)) return;
  // A disputed username can be a storage key without being a safe deletion marker.
  const markerKeys = new Set(group.map(followRemovalKey));
  for (const row of group) {
    const alias = names.get(userKey(row));
    if (alias) markerKeys.add(alias);
  }
  // A live profile can confirm the id behind an old, name-only follow.
  if (!selected && user.linuxDoUserId && !group.some((row) => userKey(row) === raw))
    markerKeys.add(followRemovalKey(user));
  return { members, group, markerKeys };
}

// Stored snapshots retain legacy payloads. Backups must be structurally valid but only
// carry portable fields. Export can discard unusable records without rewriting the database.
type ReadMode = 'stored' | 'backup' | 'export';
function reject(mode: ReadMode, scope: string) {
  if (mode !== 'export') throw new Error('本机' + scope + '，未修改原资料。');
  return undefined;
}
function section(value: unknown, mode: ReadMode): Fields {
  if (value === undefined) return {};
  if (isRecord(value)) return value;
  reject(mode, '资料记录格式不完整');
  return {};
}

export function hasMissingStoredTopicTitle(record: unknown): record is Fields & { topic: Fields } {
  if (!isRecord(record) || !isRecord(record.topic)) return false;
  const title = record.topic.title;
  return title === undefined || (typeof title === 'string' && !title.trim());
}

function timestamp(value: unknown): value is string {
  return stringField(value) && Date.parse(value) > 0;
}

function validDates(topic: Fields) {
  return (
    (topic.createdAt === '' || date(topic.createdAt)) &&
    (topic.lastReplyAt === undefined || topic.lastReplyAt === '' || date(topic.lastReplyAt))
  );
}

function counterpartTitle(value: unknown, key: string) {
  const { topic, savedAt, visitCount } = fields(value);
  if (!identified(topic) || topicKey(topic) !== key || markedPrivate(topic) || topic.isSummaryPlaceholder) return;
  if (!stringField(topic.url) || !timestamp(savedAt) || !validDates(topic) || !hasTitle(topic)) return;
  if (visitCount === undefined || count(visitCount) !== undefined) return topic.title;
}

function storedAccess(topic: Topic): Topic {
  const raw = topic.accessRequirement;
  if (raw === undefined) return topic;
  const accessRequirement = validAccess(raw);
  if (accessRequirement && raw.label === accessRequirement.label && raw.detail === accessRequirement.detail)
    return topic;
  const clean = { ...topic };
  if (accessRequirement) clean.accessRequirement = accessRequirement;
  else delete clean.accessRequirement;
  return clean;
}

function topicRecord(
  key: string,
  value: unknown,
  other: unknown,
  mode: ReadMode,
  privateKeys: ReadonlySet<string>
): TopicRecord | undefined {
  const raw = fields(value);
  const { topic, savedAt } = raw;
  const identity = identified(topic) ? topicKey(topic) : undefined;
  if (markedPrivate(topic)) {
    if (key === '__proto__') return reject(mode, '主题记录无法完整迁移');
    if (identity !== key) return reject(mode, '私信记录的主题标识不匹配');
    return;
  }
  if (privateKeys.has(key)) return;
  const error = '主题记录无法完整迁移';
  if (!identified(topic) || !stringField(topic.url) || !timestamp(savedAt)) return reject(mode, error);
  if (mode !== 'export' && identity !== key) return reject(mode, error);
  if (mode === 'stored' && !validDates(topic)) return reject(mode, error);
  let visitCount = count(raw.visitCount);
  if (mode === 'stored' && raw.visitCount === Number.MAX_SAFE_INTEGER + 1) visitCount = Number.MAX_SAFE_INTEGER;
  if (mode !== 'export' && raw.visitCount !== undefined && visitCount === undefined) return reject(mode, error);
  let entry = topic as unknown as Topic;
  if (!hasTitle(topic)) {
    if (mode === 'export' || !hasMissingStoredTopicTitle(raw)) return reject(mode, error);
    // A newer visit can still lack a title. Let the merge see that absence before choosing a fallback.
    entry = { ...entry, title: '' };
    if (mode === 'stored') {
      const title = counterpartTitle(other, key);
      entry = title ? { ...entry, title, isSummaryPlaceholder: undefined } : fillTitle(entry);
    }
  }
  if (mode === 'stored') {
    return { ...raw, topic: storedAccess(entry), savedAt, visitCount };
  }
  const summary = topicSummary(entry);
  if (stringField(summary.url) && !privateKeys.has(topicKey(summary))) return { topic: summary, savedAt, visitCount };
}

function followRecord(
  key: string,
  value: unknown,
  mode: ReadMode,
  privateKeys: ReadonlySet<string>
): FollowedUserRecord | undefined {
  const raw = fields(value);
  const { user, followedAt } = raw;
  const error = '关注记录无法完整迁移';
  if (!identified(user) || !stringField(user.username) || !stringField(user.url) || !timestamp(followedAt))
    return reject(mode, error);
  if (user.source === 'nodeseek' && !/^\d+$/.test(user.id)) return reject(mode, error);
  if (mode !== 'export' && userKey(user) !== key && !(mode === 'stored' && followKey(user) === key))
    return reject(mode, error);
  if (user.topics !== undefined && !Array.isArray(user.topics)) return reject(mode, error);
  const profile = user as unknown as UserProfile;
  if (mode !== 'stored') {
    const summary = userSummary(profile, privateKeys);
    if (summary.id && stringField(summary.url)) return { user: summary, followedAt };
    return;
  }
  if (!profile.topics?.length) return { ...raw, user: profile, followedAt };
  const topics = profile.topics
    .filter((x) => !privateTopic(x, privateKeys))
    .map((x) => (isRecord(x) ? storedAccess(x) : x));
  return { ...raw, user: { ...profile, topics }, followedAt };
}

function readTopics(rows: Fields, other: Fields, mode: ReadMode, keys: ReadonlySet<string>) {
  const records: ReaderData['history'] = {};
  for (const [key, value] of Object.entries(rows)) {
    const row = topicRecord(key, value, other[key], mode, keys);
    if (row) records[topicKey(row.topic)] = row;
  }
  return records;
}

// A single portable key cannot represent both a legacy numeric name and a
// different profile with that id. Timestamps only order updates to the same user.
function checkPortableFollow(a: FollowedUserRecord, b: FollowedUserRecord) {
  if (followRemovalKey(a.user) !== followRemovalKey(b.user))
    throw new Error('linux.do 数字用户名与用户编号共用同一备份键，无法无损合并。请先在关注列表中核对，原资料未修改。');
}

function readFollows(rows: Fields, mode: ReadMode, keys: ReadonlySet<string>) {
  const records: ReaderData['followedUsers'] = {};
  for (const [key, value] of Object.entries(rows)) {
    const row = followRecord(key, value, mode, keys);
    if (!row) continue;
    const id = mode === 'stored' ? key : userKey(row.user);
    if (records[id]) checkPortableFollow(records[id], row);
    if (!records[id] || savedTime(row) > savedTime(records[id])) records[id] = row;
  }
  return records;
}

export function validateStoredReaderRecords(
  collection: ReaderCollection,
  records: Fields,
  counterparts: Fields = {},
  linked?: ReadonlyMap<string, string>
): (TopicRecord | FollowedUserRow)[] {
  const keys = new Set<string>();
  if (collection === 'followedUsers')
    return Object.entries(readFollows(records, 'stored', keys)).map(([storageKey, { user, followedAt }]) => ({
      user,
      followedAt,
      storageKey,
      linkedUserId: linked?.get(storageKey)
    }));
  return Object.values(readTopics(records, counterparts, 'stored', keys));
}

function readDeletions(value: unknown, mode: ReadMode, privateKeys?: ReadonlySet<string>) {
  const result: Deletions = {};
  for (const [key, at] of Object.entries(section(value, mode))) {
    if (privateKeys?.has(key)) continue;
    if (!key || key === '__proto__' || !timestamp(at)) reject(mode, '删除标记无法完整迁移');
    else result[key] = at;
  }
  return result;
}

function readRecords(raw: Fields, mode: ReadMode, keys: ReadonlySet<string>): ReaderRecords {
  if (raw.version !== readerDataVersion) {
    reject(mode, '资料版本或格式不受支持');
    return createEmptyReaderData();
  }
  const favorites = section(raw.favorites, mode);
  const history = section(raw.history, mode);
  const deleted = section(raw.deletedRecords, mode);
  return {
    version: readerDataVersion,
    favorites: readTopics(favorites, history, mode, keys),
    history: readTopics(history, favorites, mode, keys),
    followedUsers: readFollows(section(raw.followedUsers, mode), mode, keys),
    deletedRecords: {
      favorites: readDeletions(deleted.favorites, mode, keys),
      history: readDeletions(deleted.history, mode, keys),
      followedUsers: readDeletions(deleted.followedUsers, mode)
    }
  };
}

export function readStoredReaderSnapshot(value: unknown, knownPrivateKeys?: ReadonlySet<string>) {
  const raw = fields(value);
  const privateTopicKeys = privateReaderTopicKeys(value, knownPrivateKeys);
  const data = { ...readRecords(raw, 'stored', privateTopicKeys), settings: sanitizeReaderSettings(raw.settings) };
  return { data, privateTopicKeys };
}

export function sanitizeReaderData(value: unknown, privateKeys = privateReaderTopicKeys(value)): ReaderData {
  const raw = fields(value);
  if (raw.version !== readerDataVersion) return createEmptyReaderData();
  return { ...readRecords(raw, 'export', privateKeys), settings: sanitizeReaderSettings(raw.settings) };
}

export function readReaderBackupContent(value: unknown) {
  const raw = fields(value);
  const hasRecords = readerCollections.some((key) => key in raw) || 'deletedRecords' in raw;
  if (!hasRecords && !('settings' in raw)) throw new Error('备份未包含资料或设置');
  const source = section(raw.settings, 'backup');
  // Missing sections become empty during decoding. Only explicit maps prove a full backup.
  const removed = fields(raw.deletedRecords);
  const hasFullRecordScope = readerCollections.every((group) => isRecord(raw[group]) && isRecord(removed[group]));
  const privateTopicKeys = privateReaderTopicKeys(value);
  const records = readRecords(raw, 'backup', privateTopicKeys);
  const settings = settingsPatch(source);
  const shared = sharedFontSettings(source) && (source.fontFamily === 'sans' || source.fontFamily === 'serif');
  const legacyUiFontScale =
    hasFullRecordScope &&
    shared &&
    settings.theme &&
    settings.listDensity &&
    settings.lineHeight &&
    settings.contentWidth
      ? settings.fontScale
      : undefined;
  return {
    ...records,
    settings,
    privateTopicKeys,
    legacyUiFontScale,
    hasFullRecordScope,
    kind: hasRecords ? 'records' : 'settings'
  } as const;
}

type RecordValue = TopicRecord | FollowedUserRecord;
function savedTime(value: RecordValue) {
  return Date.parse('topic' in value ? value.savedAt : value.followedAt);
}

function combineTopic(newer: TopicRecord, older: TopicRecord): TopicRecord {
  return {
    topic: topicSummaryForStorage(newer.topic, older.topic),
    savedAt: newer.savedAt,
    visitCount: newer.visitCount ?? older.visitCount
  };
}

function fillMissingTitles(records: ReaderData['history'], counterparts: ReaderData['history']) {
  for (const [key, record] of Object.entries(records)) {
    const topic = fillTitle(record.topic, counterparts[key]?.topic);
    if (topic !== record.topic) records[key] = { ...record, topic };
  }
}

function mergeFollows(local: ReaderRecords, remote: ReaderRecords) {
  // Apply cancellations to their owners before requiring the survivors to
  // share v2's single namespace. An older file may contain both the typed
  // marker and the stale record because the older app only knew source:id.
  const byOwner = ({ followedUsers }: ReaderRecords) =>
    Object.fromEntries(Object.values(followedUsers).map((row) => [followRemovalKey(row.user), row]));
  const deleted = local.deletedRecords.followedUsers;
  const removed = remote.deletedRecords.followedUsers;
  const { records: live, markers } = mergeCollection(byOwner(local), byOwner(remote), deleted, removed, (row) => row);
  // Persist the same source:id used by direct follows and v2. Only the library
  // groups aliases, including old v4 rows already stored under a profile name.
  const records: ReaderRecords['followedUsers'] = {};
  for (const row of Object.values(live)) {
    const key = userKey(row.user);
    // Check both original maps even if retention has since evicted a marker.
    assertFollowAfterLegacyRemoval(row.followedAt, deleted[key], removed[key]);
    if (records[key]) checkPortableFollow(records[key], row);
    records[key] = row;
  }
  return { records, markers };
}

export function newerDeletion(at: string, previous?: string) {
  return previous === undefined || Date.parse(at) > Date.parse(previous);
}

function mergeCollection<T extends RecordValue>(
  current: Record<string, T>,
  incoming: Record<string, T>,
  deleted: Deletions,
  removed: Deletions,
  combine: (newer: T, older: T) => T,
  cleared?: ReadonlyMap<string, number>
) {
  const records = { ...current };
  const markers = { ...deleted };
  for (const [key, at] of Object.entries(removed)) {
    if (!Object.hasOwn(markers, key) || newerDeletion(at, markers[key])) markers[key] = at;
  }
  for (const [key, item] of Object.entries(incoming)) {
    const when = savedTime(item);
    if (when <= (cleared?.get(key) ?? 0)) continue;
    const old = current[key];
    if (!old) records[key] = item;
    else records[key] = when > savedTime(old) ? combine(item, old) : combine(old, item);
  }

  // Resolve every conflict before limiting markers. Dropping a local marker needed
  // to suppress this file would resurrect the same entry on the next import.
  const protectedKeys = new Set<string>();
  for (const [key, at] of Object.entries(markers)) {
    if (Object.hasOwn(records, key) && savedTime(records[key]) > Date.parse(at)) {
      delete markers[key];
      continue;
    }
    delete records[key];
    if (Object.hasOwn(deleted, key) && Object.hasOwn(incoming, key)) {
      const deletedInBackup = Date.parse(removed[key]) >= savedTime(incoming[key]);
      if (!deletedInBackup) protectedKeys.add(key);
    }
  }
  const newest = Object.entries(markers).sort(([, x], [, y]) => Date.parse(y) - Date.parse(x));
  const retained: Deletions = {};
  let openSlots = MAX_DELETED_RECORDS - protectedKeys.size;
  for (const [key, at] of newest) {
    if (!protectedKeys.has(key)) {
      if (openSlots <= 0) continue;
      openSlots--;
    }
    retained[key] = at;
  }
  return { records, markers: retained };
}

export function mergeReaderData(
  snapshot: ReturnType<typeof readStoredReaderSnapshot>,
  backup: ReaderBackupContent,
  clearedHistory?: ReadonlyMap<string, number>
): ReaderData {
  // Both decoders already removed private copies. Only the original keys can exclude a copy on the other side.
  const keys = new Set(snapshot.privateTopicKeys);
  for (const key of backup.privateTopicKeys) keys.add(key);
  const local = sanitizeReaderData(snapshot.data, keys);
  const remote = keys.size === backup.privateTopicKeys.size ? backup : readRecords(backup, 'backup', keys);
  const mergeTopics = (group: 'favorites' | 'history', cleared?: ReadonlyMap<string, number>) =>
    mergeCollection(
      local[group],
      remote[group],
      local.deletedRecords[group],
      remote.deletedRecords[group],
      combineTopic,
      cleared
    );
  const favorites = mergeTopics('favorites');
  const history = mergeTopics('history', clearedHistory);
  fillMissingTitles(favorites.records, history.records);
  fillMissingTitles(history.records, favorites.records);
  const followedUsers = mergeFollows(local, remote);
  const limit = historyRetentionLimit(Object.keys(local.history).length, Object.keys(remote.history).length);
  const rows = Object.entries(history.records);
  rows.sort(([, a], [, b]) => savedTime(b) - savedTime(a));
  history.records = Object.fromEntries(rows.slice(0, limit));
  return {
    version: readerDataVersion,
    favorites: favorites.records,
    history: history.records,
    followedUsers: followedUsers.records,
    deletedRecords: { favorites: favorites.markers, history: history.markers, followedUsers: followedUsers.markers },
    settings: mergeReaderBackupSettings(local.settings, backup)
  };
}
