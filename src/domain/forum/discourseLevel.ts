type DiscourseActivityStats = {
  daysVisited: number | undefined;
  topicsEntered: number | undefined;
  postsReadCount: number | undefined;
  timeRead: number | undefined;
  likesGiven: number | undefined;
  likesReceived: number | undefined;
  postCount: number | undefined;
  topicCount: number | undefined;
};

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

export function formatDiscourseLevelValue(value: number | undefined, unit?: DiscourseLevelRequirement['unit']) {
  if (value === undefined) return '—';
  if (unit !== 'seconds') return String(value);
  const minutes = Math.floor(value / 60);
  if (minutes >= 60) {
    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;
    return rest ? `${hours}小时${rest}分` : `${hours}小时`;
  }
  return `${minutes}分`;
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

export type LinuxDoLevelProfile = DiscourseLevelProfile & {
  connectError?: string;
  connectVerificationRequired?: true;
  connectAccountVerified?: boolean;
};

export function withoutConnectProgress(profile: LinuxDoLevelProfile, connectError: string): LinuxDoLevelProfile {
  return {
    ...profile,
    source: 'summary',
    estimate: false,
    connectAccountVerified: undefined,
    connectVerificationRequired: undefined,
    requirements: [],
    achievedCount: 0,
    totalCount: 0,
    connectError
  };
}
