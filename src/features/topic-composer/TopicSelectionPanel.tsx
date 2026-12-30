import { useMemo } from 'react';
import { FlatList, Pressable, ScrollView, Text, useWindowDimensions, View } from 'react-native';
import { BusyIndicator } from '@/ui/controls/BusyIndicator';
import { SearchField } from '@/ui/controls/InputControls';
import { CheckCircle2, CheckSquare2, Circle, Plus, Square, X } from 'lucide-react-native';
import { requiredTagGroupMessage, sameTopicTag, type TopicDraft, type TopicTag } from '@/domain/forum/topicComposer';
import { AppButton, IconButton } from '@/ui/controls/ButtonControls';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import type { useTopicComposerController } from './useTopicComposerController';
import type { useTopicTagSearch } from './useTopicTagSearch';
import { createTopicSelectionPanelStyles } from './topicComposerStyles';

export function TopicSelectionPanel({
  mode,
  controller: c,
  query,
  onQueryChange,
  error,
  hint,
  tagSearch,
  onChangeDraft,
  onChangeCategory,
  onRetryTags,
  onSelectCategory,
  onClose
}: {
  mode: 'categories' | 'tags';
  controller: Pick<ReturnType<typeof useTopicComposerController>, 'draft' | 'context' | 'busy'>;
  query: string;
  onQueryChange: (query: string) => void;
  error?: string;
  hint?: string;
  tagSearch: Omit<ReturnType<typeof useTopicTagSearch>, 'retry'>;
  onChangeDraft: (update: (draft: TopicDraft) => TopicDraft) => void;
  onChangeCategory: (id: string) => void;
  onRetryTags: () => void;
  onSelectCategory: () => void;
  onClose: () => void;
}) {
  const { styles, theme } = useReaderThemeStyles(createTopicSelectionPanelStyles);
  const { height } = useWindowDimensions();
  const { draft, context } = c;
  const { result: tagResult, rulesCurrent: tagRulesCurrent, error: tagSearchError } = tagSearch;
  const input = query.trim();
  const term = mode === 'categories' ? input.toLowerCase() : '';
  const searching = Boolean(term);
  const { categoryNames, searchNames } = useMemo(() => {
    const categoryNames = new Map<string | undefined, string>();
    const searchNames = new Map<string, string>();
    if (mode === 'categories') {
      for (const { id, name } of context?.categories ?? []) {
        if (!categoryNames.has(id)) categoryNames.set(id, name);
        if (searching) searchNames.set(name, name.toLocaleLowerCase());
      }
    }
    return { categoryNames, searchNames };
  }, [context?.categories, mode, searching]);
  if (mode === 'tags' && !draft?.categoryId) {
    return (
      <View style={styles.root}>
        <Text accessibilityLiveRegion="polite" style={styles.muted}>
          请先选择版块，再选择标签
        </Text>
        <AppButton variant="primary" label="先选择版块" disabled={c.busy} onPress={onSelectCategory} />
      </View>
    );
  }
  const tags = draft?.source === 'linuxdo' ? draft.tags : [];
  const maxTags = context?.source === 'linuxdo' ? context.maxTags : 0;
  const categories = context?.categories || [];
  const matchesCategory = (name?: string) => name !== undefined && searchNames.get(name)?.includes(term);
  const queryTag = { name: input };
  const matchesTag = (tag: TopicTag) => sameTopicTag(tag, queryTag);
  const changeTag = (tag: TopicTag) =>
    onChangeDraft((value) => {
      if (value.source !== 'linuxdo' || c.busy || value.categoryId !== draft?.categoryId) return value;
      const selected = value.tags.some((item) => sameTopicTag(item, tag));
      if (!selected && value.tags.length >= maxTags) return value;
      return {
        ...value,
        tags: selected ? value.tags.filter((item) => !sameTopicTag(item, tag)) : [...value.tags, tag]
      };
    });
  const canCreate =
    tagRulesCurrent &&
    context?.source === 'linuxdo' &&
    context.canCreateTag &&
    tagResult &&
    !tagResult.forbidden &&
    !tagResult.forbiddenMessage &&
    input &&
    input.length <= (context.maxTagLength ?? 20) &&
    tags.length < maxTags &&
    !tags.some(matchesTag) &&
    !tagResult.tags.some(matchesTag);
  const loading = mode === 'tags' && tagSearch.loading;
  const requiredGroupHint =
    tagRulesCurrent && tagResult?.requiredGroup ? requiredTagGroupMessage(tagResult.requiredGroup) : '';
  const showRequiredGroup = requiredGroupHint && ![hint, error].includes(requiredGroupHint);
  const searchLabel = mode === 'categories' ? '搜索版块' : '搜索标签';
  function option(
    title: string,
    description: string | undefined,
    selected: boolean,
    disabled: boolean,
    onPress: () => void
  ) {
    const category = mode === 'categories';
    const Icon = category ? (selected ? CheckCircle2 : Circle) : selected ? CheckSquare2 : Square;
    return (
      <Pressable
        accessibilityRole={category ? 'radio' : 'checkbox'}
        accessibilityLabel={`${category ? '选择版块' : '标签'} ${title}`}
        accessibilityState={{ checked: selected, disabled }}
        disabled={disabled}
        style={[styles.row, selected && styles.selected]}
        onPress={onPress}
      >
        <View style={styles.optionCopy}>
          <Text
            numberOfLines={2}
            style={[styles.text, selected && styles.selectedText, disabled && styles.disabledText]}
          >
            {title}
          </Text>
          {description ? (
            <Text numberOfLines={2} style={styles.muted}>
              {description}
            </Text>
          ) : null}
        </View>
        <Icon size={22} accessible={false} color={selected ? theme.primary : theme.muted} />
      </Pressable>
    );
  }
  return (
    <View style={[styles.root, { height: height * 0.62 }]}>
      <SearchField
        testID="topic-selection-search"
        accessibilityLabel={searchLabel}
        placeholder={searchLabel}
        focusLabel="搜索"
        value={query}
        onChangeText={onQueryChange}
        editable={!c.busy}
        style={styles.search}
        inputStyle={styles.input}
      >
        {loading ? (
          <View style={styles.searchBusy}>
            <BusyIndicator size={22} color={theme.primary} />
          </View>
        ) : query ? (
          <IconButton iconOnly label="清空搜索" icon={X} disabled={c.busy} onPress={() => onQueryChange('')} />
        ) : null}
      </SearchField>
      {error ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {error}
        </Text>
      ) : null}
      {hint ? <Text style={styles.muted}>{hint}</Text> : null}
      {mode === 'categories' ? (
        <FlatList
          overScrollMode="never"
          style={styles.list}
          data={
            term
              ? categories.filter(
                  (item) => matchesCategory(item.name) || matchesCategory(categoryNames.get(item.parentId))
                )
              : categories
          }
          keyboardShouldPersistTaps="handled"
          keyExtractor={(item) => item.id}
          ListEmptyComponent={<Text style={[styles.muted, styles.empty]}>没有匹配的版块</Text>}
          renderItem={({ item }) => {
            const selected = item.id === draft?.categoryId;
            const disabled = c.busy || item.canCreate === false;
            const description = [
              categoryNames.get(item.parentId),
              item.canCreate === false ? '当前账号不可发帖' : item.minimumTags ? `至少 ${item.minimumTags} 个标签` : ''
            ]
              .filter(Boolean)
              .join(' · ');
            return option(item.name, description, selected, disabled, () => {
              onChangeCategory(item.id);
              onClose();
            });
          }}
        />
      ) : (
        <>
          <Text accessibilityLiveRegion="polite" style={styles.muted}>
            已选 {tags.length} / {maxTags}
            {tags.length >= maxTags ? ' · 已达上限，可移除后重新选择' : ''}
          </Text>
          {tags.length ? (
            <ScrollView
              overScrollMode="never"
              horizontal
              style={styles.chips}
              contentContainerStyle={styles.chipRow}
              keyboardShouldPersistTaps="handled"
            >
              {tags.map((tag) => (
                <Pressable
                  key={tag.name}
                  accessibilityRole="button"
                  accessibilityLabel={`移除标签 ${tag.name}`}
                  disabled={c.busy}
                  onPress={() => changeTag(tag)}
                  style={styles.chip}
                >
                  <Text style={styles.text}>{tag.name}</Text>
                  <X size={18} color={theme.ink} accessible={false} />
                </Pressable>
              ))}
            </ScrollView>
          ) : null}
          {loading && !tagResult ? (
            <Text accessibilityLiveRegion="polite" style={styles.muted}>
              正在读取可用标签…
            </Text>
          ) : null}
          {tagSearchError ? (
            <>
              <Text accessibilityRole="alert" style={styles.error}>
                {tagSearchError}
              </Text>
              <AppButton compact label="重试读取标签" disabled={c.busy} onPress={onRetryTags} />
            </>
          ) : null}
          {tagRulesCurrent && (tagResult?.forbidden || tagResult?.forbiddenMessage) ? (
            <Text accessibilityRole="alert" style={styles.error}>
              {tagResult.forbiddenMessage || `此标签不可创建：${tagResult.forbidden}`}
            </Text>
          ) : null}
          {showRequiredGroup ? <Text style={styles.muted}>{requiredGroupHint}</Text> : null}
          <FlatList
            overScrollMode="never"
            style={styles.list}
            data={tagResult?.tags || []}
            keyboardShouldPersistTaps="handled"
            keyExtractor={(tag) => tag.name}
            ListEmptyComponent={
              tagResult && !loading && !tagSearchError && !canCreate ? (
                <Text style={[styles.muted, styles.empty]}>没有可选标签，请调整搜索词</Text>
              ) : undefined
            }
            renderItem={({ item }) => {
              const selected = tags.some((tag) => sameTopicTag(tag, item));
              const disabled = c.busy || (!selected && (item.disabled === true || tags.length >= maxTags));
              return option(item.name, item.disabledReason, selected, disabled, () =>
                changeTag({ id: item.id, name: item.name })
              );
            }}
            ListFooterComponent={
              canCreate ? (
                <AppButton
                  icon={Plus}
                  variant="primary"
                  label={`创建标签“${input}”`}
                  disabled={c.busy}
                  onPress={() => {
                    changeTag(queryTag);
                    onQueryChange('');
                  }}
                />
              ) : undefined
            }
          />
          <View style={styles.footer}>
            <AppButton variant="solid" label="完成" disabled={c.busy} onPress={onClose} />
          </View>
        </>
      )}
    </View>
  );
}
