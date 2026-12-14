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
