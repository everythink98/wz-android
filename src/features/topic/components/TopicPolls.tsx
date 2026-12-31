import type { TopicStyles } from '../styles';
import { useCallback, useMemo, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { useMappingHelper } from '@shopify/flash-list';
import { CheckCircle, CheckSquare, Circle, Square } from 'lucide-react-native';
import type { Source, TopicPoll } from '@/domain/forum/models';
import { isDiscourseSource } from '@/domain/forum/sourceCatalog';
import { pollParticipationLabel, pollTotalVotes } from '@/domain/forum/topicPollDisplay';
import { type ReaderTheme } from '@/ui/theme/tokens';
import { AppButton } from '@/ui/controls/ButtonControls';
import type { TopicActionDecisionFor } from '../actions/topicActionDecision';

function topicPollKey(poll: TopicPoll, index: number) {
  return poll.id || poll.name || `poll-${index}`;
}

export type TopicPollSelections = Record<string, { baseline: string; choices: string[] }>;
export type TogglePollSelection = (key: string, poll: TopicPoll, optionId: string | null) => void;

export function pollSelectionBaseline(poll: TopicPoll) {
  return JSON.stringify([
    poll.title,
    poll.closed,
    poll.voted,
    poll.multiple,
    poll.min,
    poll.max,
    poll.options.map((option) => [option.id, option.label, Boolean(option.selected)])
  ]);
}

function selectedPollOptions(poll: TopicPoll, selection?: TopicPollSelections[string]) {
  if (selection && !poll.closed && !poll.voted && selection.baseline === pollSelectionBaseline(poll))
    return selection.choices;
  return poll.options.filter((option) => option.selected).map((option) => option.id);
}

// Rows can be recycled. The topic session owns choices for both the opening and its replies.
export function useTopicPollSelections(topicSessionKey: string) {
  const [localPolls, setLocalPolls] = useState<{ owner: string; selections: TopicPollSelections }>({
    owner: topicSessionKey,
    selections: {}
  });
  if (localPolls.owner !== topicSessionKey) setLocalPolls({ owner: topicSessionKey, selections: {} });
  const togglePollSelection = useCallback<TogglePollSelection>(
    (key, poll, optionId) => {
      setLocalPolls((current) => {
        if (current.owner !== topicSessionKey) return current;
        if (optionId === null) {
          if (!current.selections[key]) return current;
          const selections = { ...current.selections };
          delete selections[key];
          return { owner: topicSessionKey, selections };
        }
        const selected = selectedPollOptions(poll, current.selections[key]);
        const next = poll.multiple
          ? selected.includes(optionId)
            ? selected.filter((id) => id !== optionId)
            : [...selected, optionId]
          : [optionId];
        return {
          owner: topicSessionKey,
          selections: { ...current.selections, [key]: { baseline: pollSelectionBaseline(poll), choices: next } }
        };
      });
    },
    [topicSessionKey]
  );
  return { pollSelections: localPolls.selections, togglePollSelection };
}

function pollChoiceRangeLabel(poll: TopicPoll) {
  if (!poll.multiple) {
    return undefined;
  }
  return (
    [
      typeof poll.min === 'number' ? `至少 ${poll.min} 项` : undefined,
      typeof poll.max === 'number' ? `最多 ${poll.max} 项` : undefined
    ]
      .filter(Boolean)
      .join('，') || undefined
  );
}

function pollTypeLabel(poll: TopicPoll) {
  const labels: Record<string, string> = {
    ranked_choice: '排序投票',
    number: '数字投票'
  };
  return (poll.type ? labels[poll.type] : undefined) || (poll.multiple ? '多选' : '单选');
}

function pollSelectionRangeStatus(poll: TopicPoll, selectedCount: number) {
  if (!poll.multiple) {
    return undefined;
  }
  if (typeof poll.min === 'number' && selectedCount > 0 && selectedCount < poll.min) {
    return `至少选择 ${poll.min} 项`;
  }
  if (typeof poll.max === 'number' && selectedCount > poll.max) {
    return `最多选择 ${poll.max} 项`;
  }
  return undefined;
}

export function TopicPolls({
  actionBusy,
  decisionFor,
  embeddedInArticle,
  keyPrefix,
  onLockPoll,
  onTogglePollSelection,
  onVotePoll,
  pollSelections,
  polls,
  replyKey,
  source,
  styles,
  theme
}: {
  actionBusy: boolean;
  decisionFor?: TopicActionDecisionFor;
  embeddedInArticle?: boolean;
  keyPrefix: string;
  onLockPoll?: (poll: TopicPoll, replyKey?: string) => void;
  onTogglePollSelection: TogglePollSelection;
  onVotePoll: (poll: TopicPoll, optionIds: string[], replyKey?: string) => void;
  pollSelections: TopicPollSelections;
  polls: TopicPoll[];
  replyKey?: string;
  source?: Source;
  styles: TopicStyles;
  theme: ReaderTheme;
}) {
  const { getMappingKey } = useMappingHelper();
  const [rankedKey, setRankedKey] = useState<string>();
  const rankedOptions = useMemo(() => {
    if (!rankedKey || source !== 'yaohuo') return;
    const poll = polls.find((item, index) => keyPrefix + '-' + topicPollKey(item, index) === rankedKey);
    if (poll) return [...poll.options].sort((a, b) => (b.count ?? 0) - (a.count ?? 0));
  }, [keyPrefix, polls, rankedKey, source]);
  if (!polls.length) {
    return null;
  }
  return (
    <View style={styles.pollStack}>
      {polls.map((poll, index) => {
        const decision = decisionFor?.({ action: 'vote', poll }) || {
          allowed: false,
          reason: 'unsupported' as const
        };
        const showPollSubmit = decision.reason !== 'unsupported';
        const manageDecision = decisionFor?.({ action: 'manage-poll', poll });
        const showPollLock =
          source === 'nodeseek' &&
          manageDecision?.allowed === true &&
          (!poll.closed || manageDecision.reason === 'verify') &&
          Boolean(onLockPoll);
        const pollKey = `${keyPrefix}-${topicPollKey(poll, index)}`;
        const yaohuoResults = source === 'yaohuo' && Boolean(poll.voted || poll.readonly);
        const totalVotes = pollTotalVotes(poll);
        const selectedOptionIds = selectedPollOptions(poll, pollSelections[pollKey]);
        const selectedSet = new Set(selectedOptionIds);
        const discoursePollReady = !isDiscourseSource(source) || Boolean(poll.postId && poll.name);
        const pollReadonly = Boolean(poll.readonly || decision.reason === 'unsupported');
        const voteAvailable = !pollReadonly && !poll.closed && !poll.voted && discoursePollReady;
        const checking = decision.allowed && decision.reason === 'verify';
        const canParticipate = voteAvailable && decision.allowed && !checking;
        const votePending = voteAvailable && decision.reason === 'pending';
        const showVoteAction = canParticipate || votePending || checking;
        const pollOptionDisabled = actionBusy || !canParticipate;
        const selectionRangeStatus = pollSelectionRangeStatus(poll, selectedOptionIds.length);
        const pollStatus = checking
          ? decision.voteAccepted
            ? '已投票，结果暂未更新'
            : '投票结果待核对'
          : poll.closed
            ? source === 'nodeseek'
              ? '已锁定'
              : '已关闭'
            : poll.voted
              ? '已投票'
              : pollReadonly
                ? '只读结果'
                : decision.reason === 'login-required'
                  ? '登录后投票'
                  : decision.reason === 'pending'
                    ? '状态确认中'
                    : decision.reason === 'identity-unavailable'
                      ? '账号待核对'
                      : !decision.allowed
                        ? '不可操作'
                        : !discoursePollReady
                          ? '刷新后投票'
                          : '';
        const pollMetaItems = [
          pollTypeLabel(poll),
          pollChoiceRangeLabel(poll),
          typeof poll.public === 'boolean' ? (poll.public ? '公开' : '不公开') : undefined
        ].filter((item): item is string => Boolean(item));
        const pollParticipation = pollParticipationLabel(poll);
        const submitLabel = checking
          ? source === 'nodeseek'
            ? '核对原站投票状态'
            : '核对结果'
          : selectionRangeStatus || '提交投票';
        const submitDisabled = checking
          ? actionBusy
          : pollOptionDisabled || !selectedOptionIds.length || Boolean(selectionRangeStatus);
        return (
          <View
            key={getMappingKey(pollKey, index)}
            style={[styles.pollBlock, embeddedInArticle && index === 0 && styles.pollBlockFirstInArticle]}
          >
            <View style={[styles.pollHeader, yaohuoResults && styles.pollResultHeader]}>
              <Text style={[styles.pollTitle, yaohuoResults && styles.pollResultHeading]}>
                {source === 'yaohuo' ? (poll.multiple ? '多选投票' : '单选投票') : poll.title || '投票'}
                {source === 'yaohuo' && typeof poll.participantCount === 'number'
                  ? ' · 共 ' + poll.participantCount + ' 人参与'
                  : ''}
              </Text>
              {yaohuoResults && totalVotes !== undefined && poll.options.length > 1 ? (
                <AppButton
                  compact
                  variant="ghost"
                  label={rankedKey === pollKey ? '恢复原顺序' : '按票数排序'}
                  onPress={() => setRankedKey((current) => (current === pollKey ? undefined : pollKey))}
                />
              ) : null}
            </View>
            <View style={styles.pollOptionList}>
              {((rankedKey === pollKey && rankedOptions) || poll.options).map((option, optionIndex) => {
                const selected = selectedSet.has(option.id);
                const OptionIcon = poll.multiple ? (selected ? CheckSquare : Square) : selected ? CheckCircle : Circle;
                const percentValue =
                  totalVotes !== undefined && totalVotes > 0 && typeof option.count === 'number'
                    ? yaohuoResults
                      ? Math.round((option.count / totalVotes) * 10000) / 100
                      : Math.round((option.count / totalVotes) * 100)
                    : undefined;
                const countText =
                  typeof option.count === 'number'
                    ? `${option.count} 票${percentValue !== undefined ? ` · ${percentValue}%` : ''}`
                    : '';
                return (
                  <Pressable
                    key={getMappingKey(option.id, optionIndex)}
                    accessibilityRole={yaohuoResults ? 'text' : poll.multiple ? 'checkbox' : 'radio'}
                    accessibilityState={yaohuoResults ? undefined : { checked: selected, disabled: pollOptionDisabled }}
                    disabled={pollOptionDisabled}
                    style={[
                      styles.pollOptionRow,
                      optionIndex > 0 && styles.pollOptionDivider,
                      selected && styles.pollOptionRowSelected
                    ]}
                    onPress={() => {
                      onTogglePollSelection(pollKey, poll, option.id);
                    }}
                  >
                    {percentValue !== undefined ? (
                      <View
                        pointerEvents="none"
                        style={[
                          yaohuoResults ? styles.pollResultProgress : styles.pollOptionProgress,
                          { width: `${percentValue}%` }
                        ]}
                      />
                    ) : null}
                    <View style={[styles.pollOptionContent, yaohuoResults && styles.pollResultContent]}>
                      {!yaohuoResults || selected ? (
                        <View style={styles.pollOptionIcon}>
                          <OptionIcon size={18} color={selected ? theme.primary : theme.muted} strokeWidth={1.8} />
                        </View>
                      ) : null}
                      <View style={[styles.pollOptionTextBlock, yaohuoResults && styles.pollResultValues]}>
                        <Text style={[styles.pollOptionText, yaohuoResults && styles.pollResultLabel]}>
                          {option.label}
                          {yaohuoResults && selected ? ' · 已选' : ''}
                        </Text>
                        {countText ? <Text style={styles.pollOptionCount}>{countText}</Text> : null}
                      </View>
                    </View>
                  </Pressable>
                );
              })}
            </View>
            <View style={styles.pollFooter}>
              <View style={styles.pollMetaWrap}>
                {pollParticipation && (source !== 'yaohuo' || poll.participantCount === undefined) ? (
                  <Text style={styles.pollMetaSummary}>{pollParticipation}</Text>
                ) : null}
                {pollMetaItems.length && source !== 'yaohuo' ? (
                  <Text style={styles.pollMetaSummary}>
                    {pollParticipation ? `· ${pollMetaItems.join(' · ')}` : pollMetaItems.join(' · ')}
                  </Text>
                ) : null}
                {pollStatus ? <Text style={styles.pollStatePill}>{pollStatus}</Text> : null}
                {yaohuoResults && poll.voted && !selectedSet.size ? (
                  <Text style={styles.pollMetaSummary}>原站未提供所选项</Text>
                ) : null}
              </View>
              {showPollSubmit && (showVoteAction || showPollLock) ? (
                <View style={styles.pollSubmitRow}>
                  {showPollLock ? (
                    <AppButton
                      compact
                      label={manageDecision?.reason === 'verify' ? '核对原站锁定状态' : '锁定投票'}
                      variant="ghost"
                      disabled={actionBusy}
                      onPress={() => (replyKey ? onLockPoll?.(poll, replyKey) : onLockPoll?.(poll))}
                    />
                  ) : null}
                  {showVoteAction ? (
                    <AppButton
                      compact
                      label={submitLabel}
                      loading={votePending}
                      variant="solid"
                      disabled={submitDisabled}
                      onPress={() => {
                        const choices = checking ? [] : selectedOptionIds;
                        if (checking && source === 'linuxdo') onTogglePollSelection(pollKey, poll, null);
                        if (replyKey) onVotePoll(poll, choices, replyKey);
                        else onVotePoll(poll, choices);
                      }}
                    />
                  ) : null}
                </View>
              ) : null}
            </View>
          </View>
        );
      })}
    </View>
  );
}
