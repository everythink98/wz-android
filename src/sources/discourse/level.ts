import { isRecord } from '@/domain/forum/html';

export type DiscourseLevelRequirement = {
  key:
    | 'days_visited'
    | 'likes_given'
    | 'likes_received'
    | 'post_count'
    | 'topics_entered'
    | 'posts_read_count'
    | 'time_read'
    | `connect:${string}`;
  label: string;
  required: number;
  met: boolean;
  ratio: number;
  displayCurrent: string;
  displayRequired: string;
  unit?: 'seconds';
  change?: number;
  displayChange?: string;
} & ({ direction: 'minimum'; current: number | undefined } | { direction: 'maximum'; current: number });

type DiscourseActivityStats = ReturnType<typeof activityFromSummary>;

export interface DiscourseLevelProfile {
  username: string;
  displayName?: string;
  currentLevel: number;
  levelConfirmed?: boolean;
  targetLevel: number | null;
  source: 'summary' | 'connect';
  estimate: boolean;
  note: string;
  requirements: DiscourseLevelRequirement[];
  activity: DiscourseActivityStats;
  achievedCount: number;
  totalCount: number;
  fetchedAt: string;
}

export type DiscourseSummaryInput = Record<string, unknown>;

type LevelRequirementConfig = {
  key: DiscourseLevelRequirement['key'];
  label: string;
  required: number;
  unit?: DiscourseLevelRequirement['unit'];
};

const LEVEL_REQUIREMENTS: Record<number, LevelRequirementConfig[]> = {
  0: [
    { key: 'topics_entered', label: '浏览话题', required: 5 },
    { key: 'posts_read_count', label: '已读帖子', required: 30 },
    { key: 'time_read', label: '阅读时长', required: 600, unit: 'seconds' }
  ],
  1: [
    { key: 'days_visited', label: '访问天数', required: 15 },
    { key: 'likes_given', label: '送出赞', required: 1 },
    { key: 'likes_received', label: '获赞', required: 1 },
    { key: 'post_count', label: '帖子数量', required: 3 },
    { key: 'topics_entered', label: '浏览话题', required: 20 },
    { key: 'posts_read_count', label: '已读帖子', required: 100 },
    { key: 'time_read', label: '阅读时长', required: 3600, unit: 'seconds' }
  ]
};

export function discourseAccountCount(value: unknown) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return undefined;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : undefined;
}

export function trustLevelFromRecord(value: Record<string, unknown>) {
  const raw = value.trust_level ?? value.trustLevel;
  if (raw === undefined || raw === null || raw === '') {
    return null;
  }
  const level = Number(raw);
  if (!Number.isSafeInteger(level) || level < 0 || level > 4) {
    return null;
  }
  return level;
}

function displayNumber(value: number, unit?: DiscourseLevelRequirement['unit']) {
  if (unit === 'seconds') {
    const minutes = Math.floor(value / 60);
    if (minutes >= 60) {
      const hours = Math.floor(minutes / 60);
      const rest = minutes % 60;
      return rest ? `${hours}小时${rest}分` : `${hours}小时`;
    }
    return `${minutes}分`;
  }
  return String(value);
}

export function displayDiscourseLevelChange(value: number, unit?: DiscourseLevelRequirement['unit']) {
  if (!value) {
    return '';
  }
  return `较上次 ${value > 0 ? '+' : '-'}${displayNumber(Math.abs(value), unit)}`;
}

function activityFromSummary(summary: DiscourseSummaryInput) {
  return {
    daysVisited: discourseAccountCount(summary.days_visited),
    topicsEntered: discourseAccountCount(summary.topics_entered),
    postsReadCount: discourseAccountCount(summary.posts_read_count),
    timeRead: discourseAccountCount(summary.time_read),
    likesGiven: discourseAccountCount(summary.likes_given),
    likesReceived: discourseAccountCount(summary.likes_received),
    postCount: discourseAccountCount(summary.post_count),
    topicCount: discourseAccountCount(summary.topic_count)
  };
}

function levelRequirementsMet(summary: DiscourseSummaryInput, level: number) {
  const requirements = LEVEL_REQUIREMENTS[level];
  return Boolean(
    requirements?.length &&
    requirements.every((item) => (discourseAccountCount(summary[item.key]) ?? -1) >= item.required)
  );
}

function levelValue(summary: DiscourseSummaryInput, user: Record<string, unknown>) {
  const summaryLevel = trustLevelFromRecord(summary);
  const userLevel = trustLevelFromRecord(user);
  const explicitLevel = userLevel ?? summaryLevel;
  if (explicitLevel !== null) return { currentLevel: explicitLevel, levelConfirmed: true };
  let level = 0;
  while (level < 2 && levelRequirementsMet(summary, level)) {
    level += 1;
  }
  return { currentLevel: level, levelConfirmed: false };
}

function noteForLevel(level: number) {
  if (level >= 4) {
    return '4 级由人工授予。';
  }
  if (level === 3) {
    return '保持 3 级的要求由 Connect 提供。';
  }
  if (level === 2) {
    return '升 3 级的要求由 Connect 提供。';
  }
  return '按 Discourse 信任等级规则和本机读取到的统计估算。';
}

export function formatDiscourseLevelHeading({
  currentLevel,
  targetLevel,
  levelConfirmed
}: Pick<DiscourseLevelProfile, 'currentLevel' | 'targetLevel' | 'levelConfirmed'>) {
  if (levelConfirmed === false) return `等级待确认 · 参考 LV ${currentLevel}`;
  const level = `LV ${currentLevel}`;
  if (currentLevel === 3) return `${level} · 保持 3 级`;
  if (currentLevel >= 4) return `${level} · 人工授予`;
  return targetLevel === null ? level : `${level} → LV ${targetLevel}`;
}

export function buildDiscourseLevelProfileFromSummary(summaryInput: DiscourseSummaryInput): DiscourseLevelProfile {
  const user = isRecord(summaryInput.user) ? summaryInput.user : {};
  const username = String(summaryInput.username || user.username || '').trim();
  const { currentLevel, levelConfirmed } = levelValue(summaryInput, user);
  const requirements = (LEVEL_REQUIREMENTS[currentLevel] || []).map((config) => {
    const current = discourseAccountCount(summaryInput[config.key]);
    const met = current !== undefined && current >= config.required;
    return {
      key: config.key,
      label: config.label,
      current,
      required: config.required,
      met,
      direction: 'minimum' as const,
      ratio: current === undefined ? 0 : Math.min(current / config.required, 1),
      displayCurrent: current === undefined ? '—' : displayNumber(current, config.unit),
      displayRequired: displayNumber(config.required, config.unit),
      ...(config.unit ? { unit: config.unit } : {})
    };
  });
  const achievedCount = requirements.filter((item) => item.met).length;
  return {
    username: username || 'unknown',
    displayName: typeof user.name === 'string' ? user.name : undefined,
    currentLevel,
    levelConfirmed,
    targetLevel: currentLevel < 3 ? currentLevel + 1 : null,
    source: 'summary',
    estimate: !levelConfirmed || requirements.length > 0,
    note: levelConfirmed ? noteForLevel(currentLevel) : '参考等级根据可读的活动统计估算，当前原站等级待确认。',
    requirements,
    activity: activityFromSummary(summaryInput),
    achievedCount,
    totalCount: requirements.length,
    fetchedAt: new Date().toISOString()
  };
}
