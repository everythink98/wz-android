import { NavigationContext } from '@react-navigation/native';
import Slider from '@react-native-community/slider';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Dimensions, Pressable, ScrollView, Text, View, type ViewStyle, type ViewInstance } from 'react-native';
import { useSafeAreaInsets, type EdgeInsets } from 'react-native-safe-area-context';
import { ActivityIndicator, Divider, ProgressBar } from 'react-native-paper';
import { Check, ChevronDown, FilePlus2, Minus, Plus } from 'lucide-react-native';
import { IconButton } from '@/ui/controls/ButtonControls';
import { PopupMenu } from '@/ui/controls/PopupMenu';
import type { MoreScreenStyles } from '../styles';
import {
  FONT_SCALE_MAX,
  FONT_SCALE_MIN,
  FONT_SCALE_STEP,
  normalizeFontScale,
  type ReaderSettings
} from '@/domain/reader/readerData';
import {
  BUILT_IN_READER_FONT_EDITION,
  BUILT_IN_READER_FONT_NAME,
  isLocalReaderFontFamily,
  type LocalReaderFont,
  type LocalReaderFontFamily,
  type ReaderFontFamily
} from '@/domain/reader/readerFonts';
import { errorMessage } from '@/platform/network/errors';
import {
  downloadableReaderFonts,
  pickLocalReaderFont,
  type DownloadableReaderFont,
  type ReaderFontDownloadProgress
} from '@/platform/storage/readerFonts';
import {
  installReaderFont,
  localReaderFontCatalog,
  localReaderFontRegistration,
  readerFontDownload,
  rememberInstalledReaderFont,
  type ReaderFontTarget
} from '@/ui/theme/useReaderFonts';
import { createTheme, type ReaderTheme } from '@/ui/theme/tokens';
import { AppSwitch } from '@/ui/controls/InputControls';

type AppearanceSettings = Pick<
  ReaderSettings,
  | 'theme'
  | 'uiFontScale'
  | 'uiFontFamily'
  | 'fontScale'
  | 'fontFamily'
  | 'lineHeight'
  | 'contentWidth'
  | 'listDensity'
  | 'showUnreadDot'
>;

type Option<Value extends string> = { value: Value; label: string };
type FontOption = Option<ReaderFontFamily> & { edition?: string; download?: DownloadableReaderFont };
type SelectFont = (target: ReaderFontTarget, option?: FontOption) => void;
type FontAnchor = { x: number; y: number; width: number; height: number };
type FontFailure = { family?: LocalReaderFontFamily; message: string };

const themeOptions = [
  { value: 'light', label: '浅色', preview: createTheme({ theme: 'light' }) },
  { value: 'dark', label: '深色', preview: createTheme({ theme: 'dark' }) }
] as const;

const spacingOptions = [
  { value: 'compact', label: '紧凑' },
  { value: 'standard', label: '标准' },
  { value: 'loose', label: '宽松' }
] as const;

type ChoiceKey = 'theme' | 'lineHeight' | 'listDensity' | 'contentWidth';
type UpdateSettings = (patch: Partial<ReaderSettings>) => void;

const choiceSettings = {
  theme: { title: '主题', items: themeOptions },
  listDensity: { title: '列表密度', items: spacingOptions },
  lineHeight: { title: '行距', items: spacingOptions },
  contentWidth: {
    title: '正文宽度',
    items: [
      { value: 'narrow', label: '窄' },
      { value: 'standard', label: '标准' },
      { value: 'wide', label: '宽' }
    ]
  }
} satisfies { [Key in ChoiceKey]: { title: string; items: readonly Option<AppearanceSettings[Key]>[] } };

function buildFontMenu(importedFonts: readonly LocalReaderFont[] = []) {
  const officialFamilies = new Set<LocalReaderFontFamily>();
  const localFamilies = new Set(importedFonts.map((font) => font.family));
  const fontOptions: FontOption[] = [
    { value: 'app', label: BUILT_IN_READER_FONT_NAME, edition: BUILT_IN_READER_FONT_EDITION },
    { value: 'system', label: '跟随系统' }
  ];
  for (const font of downloadableReaderFonts) {
    officialFamilies.add(font.family);
    fontOptions.push({
      value: font.family,
      label: font.name,
      edition: font.edition,
      download: localFamilies.has(font.family) ? undefined : font
    });
  }
  for (const font of importedFonts) {
    if (!officialFamilies.has(font.family)) fontOptions.push({ value: font.family, label: font.name });
  }
  return { fontOptions, localFamilies, officialFamilies };
}

export function AppearancePanel({
  settings,
  readingOnly = false,
  showSettingsPanel: active,
  styles,
  theme,
  onUpdateSettings
}: {
  settings: AppearanceSettings;
  readingOnly?: boolean;
  showSettingsPanel: boolean;
  styles: MoreScreenStyles;
  theme: ReaderTheme;
  onUpdateSettings: UpdateSettings;
}) {
  const [menu, setMenu] = useState<{ target: ReaderFontTarget; anchor: FontAnchor } | null>(null);
  const [selectionTarget, setSelectionTarget] = useState<ReaderFontTarget | null>(null);
  const [fontError, setFontError] = useState<{ target: ReaderFontTarget; message: string } | null>(null);
  const pending = useRef(false);
  const selectionOwner = useRef<AbortController | null>(null);
  const navigation = useContext(NavigationContext);
  const client = useQueryClient();
  const { data: importedFonts } = useQuery({ ...localReaderFontCatalog, enabled: active });
  const { data: downloadState } = useQuery(readerFontDownload);
  const { fontOptions, localFamilies, officialFamilies } = useMemo(() => buildFontMenu(importedFonts), [importedFonts]);

  useLayoutEffect(() => {
    const acquireOwner = () => {
      selectionOwner.current ??= new AbortController();
    };
    const releaseOwner = () => {
      selectionOwner.current?.abort();
      selectionOwner.current = null;
    };
    const clearFeedback = () => {
      setMenu(null);
      setFontError(null);
    };
    if (active && navigation?.isFocused() !== false) acquireOwner();
    if (!active) clearFeedback();
    if (!active || !navigation) return releaseOwner;
    const blur = () => {
      releaseOwner();
      clearFeedback();
    };
    navigation.addListener('focus', acquireOwner);
    navigation.addListener('blur', blur);
    return () => {
      navigation.removeListener('focus', acquireOwner);
      navigation.removeListener('blur', blur);
      releaseOwner();
    };
  }, [active, navigation]);

  const update = useCallback<UpdateSettings>(
    (patch) => {
      if (selectionOwner.current) onUpdateSettings(patch);
    },
    [onUpdateSettings]
  );
  // A progress update should only change the row displaying that download.
  const failedDownload = downloadState?.status === 'failed' ? downloadState : undefined;
  const setFont = useCallback(
    (target: ReaderFontTarget, family: ReaderFontFamily) => {
      setFontError((error) => (error?.target === target ? null : error));
      if (failedDownload?.target === target) {
        client.setQueryData(readerFontDownload.queryKey, (current) => (current === failedDownload ? null : current));
      }
      update(target === 'interface' ? { uiFontFamily: family } : { fontFamily: family });
    },
    [client, failedDownload, update]
  );
  const openFontMenu = (target: ReaderFontTarget, trigger: ViewInstance) => {
    const cycle = selectionOwner.current?.signal;
    if (!cycle || cycle.aborted) return;
    trigger.measureInWindow((x, y, width, height) => {
      if (!cycle.aborted && width > 0 && height > 0) {
        setMenu({ target, anchor: { x, y, width, height } });
      }
    });
  };
  const applyLocalFont = useCallback(
    async (target: ReaderFontTarget, choice?: LocalReaderFontFamily | DownloadableReaderFont) => {
      const cycle = selectionOwner.current?.signal;
      if (!cycle || cycle.aborted || pending.current) return;
      const existing = typeof choice === 'string' ? choice : undefined;
      const download = typeof choice === 'object' ? choice : undefined;
      pending.current = true;
      setSelectionTarget(target);
      setFontError(null);
      try {
        let imported: LocalReaderFont | null = null;
        if (download) {
          const installed = await installReaderFont(client, download, target);
          if (installed && !cycle.aborted) setFont(target, installed.family);
          return;
        } else if (!existing) {
          imported = await pickLocalReaderFont();
        }
        const family = existing ?? imported?.family;
        if (!family) return;
        if (imported) {
          await rememberInstalledReaderFont(client, imported);
        } else {
          const registration = localReaderFontRegistration(family);
          if (
            !client.getQueryData(registration.queryKey) &&
            !(await client.fetchQuery({ ...registration, staleTime: 0 }))
          ) {
            throw new Error(
              officialFamilies.has(family) ? '无法使用这份字体，请重新安装。' : '无法使用这份字体，请重新导入。'
            );
          }
        }
        if (!cycle.aborted) setFont(target, family);
      } catch (error) {
        if (!cycle.aborted) setFontError({ target, message: errorMessage(error) });
      } finally {
        pending.current = false;
        setSelectionTarget(null);
      }
    },
    [client, officialFamilies, setFont]
  );
  const closeFontMenu = useCallback((target: ReaderFontTarget) => {
    setMenu((current) => (current?.target === target ? null : current));
  }, []);
  const selectFont = useCallback<SelectFont>(
    (target, option) => {
      if (!option?.download) closeFontMenu(target);
      if (!option) {
        void applyLocalFont(target);
        return;
      }
      if (pending.current) return;
      if (isLocalReaderFontFamily(option.value)) void applyLocalFont(target, option.download ?? option.value);
      else setFont(target, option.value);
    },
    [applyLocalFont, closeFontMenu, setFont]
  );

  const renderFontSettings = (target: ReaderFontTarget) => {
    const anchor = active && menu?.target === target ? menu.anchor : undefined;
    const selecting = selectionTarget === target;
    const download = downloadState?.status === 'running' && downloadState.target === target ? downloadState : undefined;
    const downloadFailed =
      failedDownload?.target === target && !localFamilies.has(failedDownload.family) ? failedDownload : undefined;
    const localFailure = fontError?.target === target ? fontError : undefined;
    const failure = localFailure ?? downloadFailed;
    return (
      <>
        <FontDropdown
          active={active}
          target={target}
          items={fontOptions}
          value={target === 'interface' ? settings.uiFontFamily : settings.fontFamily}
          anchor={anchor}
          selecting={selecting}
          download={download}
          downloadInFlight={downloadState?.status === 'running'}
          failure={failure}
          disabled={selectionTarget !== null && !download}
          styles={styles}
          theme={theme}
          onOpen={(trigger) => openFontMenu(target, trigger)}
          onClose={() => closeFontMenu(target)}
          onSelect={selectFont}
        />
        {failure && (!anchor || localFailure) ? (
          <Text accessibilityRole="alert" style={styles.appearanceError}>
            {failure.message}
          </Text>
        ) : null}
        <FontScaleSetting
          active={active}
          kind={target}
          value={target === 'interface' ? (settings.uiFontScale ?? 1) : settings.fontScale}
          styles={styles}
          theme={theme}
          onUpdate={update}
        />
      </>
    );
  };
  const renderChoice = (setting: ChoiceKey) => (
    <ChoiceSetting setting={setting} active={active} value={settings[setting]} styles={styles} onUpdate={update} />
  );

  // The parent owns visibility. Keep native controls mounted while the panel is hidden.
  return (
    <View style={styles.stack}>
      <View style={styles.appearanceSettings}>
        {readingOnly ? null : (
          <>
            {renderChoice('theme')}
            <View style={styles.appearanceGroup}>
              <Text accessibilityRole="header" style={styles.appearanceGroupLabel}>
                界面
              </Text>
              {renderFontSettings('interface')}
              {renderChoice('listDensity')}
              <View style={styles.appearanceChoiceRow}>
                <Text style={styles.appearanceSettingLabel}>显示未读圆点</Text>
                <AppSwitch
                  testID="appearance-unread-dot-switch"
                  accessibilityRole="switch"
                  accessibilityLabel="显示未读圆点"
                  disabled={!active}
                  style={styles.appearanceSwitch}
                  value={settings.showUnreadDot}
                  onValueChange={(showUnreadDot) => update({ showUnreadDot })}
                />
              </View>
            </View>
          </>
        )}
        <View style={readingOnly ? undefined : styles.appearanceGroup}>
          {readingOnly ? null : (
            <Text accessibilityRole="header" style={styles.appearanceGroupLabel}>
              阅读
            </Text>
          )}
          {renderFontSettings('reading')}
          {renderChoice('lineHeight')}
          {renderChoice('contentWidth')}
        </View>
      </View>
    </View>
  );
}

const ChoiceSetting = memo(function ChoiceSetting({
  active,
  setting,
  value,
  styles,
  onUpdate
}: {
  active: boolean;
  setting: ChoiceKey;
  value: AppearanceSettings[ChoiceKey];
  styles: MoreScreenStyles;
  onUpdate: UpdateSettings;
}) {
  const { title, items } = choiceSettings[setting];
  return (
    <View style={[styles.appearanceChoiceRow, styles.appearanceInlineRow]}>
      <Text style={styles.appearanceSettingLabel}>{title}</Text>
      <View style={setting === 'theme' ? styles.appearanceThemeChoices : styles.appearanceSegments}>
        {items.map((item) => {
          const checked = value === item.value;
          const preview = 'preview' in item ? item.preview : null;
          return (
            <Pressable
              key={item.value}
              accessibilityRole="radio"
              accessibilityLabel={`${title}，${item.label}`}
              accessibilityState={{ checked }}
              disabled={!active}
              style={
                preview
                  ? styles.appearanceThemeOption
                  : [styles.appearanceSegment, checked && styles.appearanceSegmentSelected]
              }
              onPress={() => {
                if (!checked) onUpdate({ [setting]: item.value });
              }}
            >
              {preview ? (
                <View
                  style={[
                    styles.appearanceThemeSwatch,
                    { backgroundColor: preview.surface },
                    checked && styles.appearanceThemeSwatchSelected
                  ]}
                >
                  {checked ? <Check size={16} color={preview.ink} accessible={false} /> : null}
                </View>
              ) : null}
              <Text style={[styles.appearanceOptionLabel, checked && styles.appearanceOptionLabelSelected]}>
                {item.label}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
});

function FontDropdown({
  active,
  anchor,
  selecting,
  download,
  downloadInFlight,
  failure,
  disabled,
  items,
  styles,
  target,
  theme,
  value,
  onSelect,
  onClose,
  onOpen
}: {
  active: boolean;
  anchor?: FontAnchor;
  selecting: boolean;
  download?: { family: LocalReaderFontFamily; progress: ReaderFontDownloadProgress };
  downloadInFlight: boolean;
  failure?: FontFailure;
  disabled: boolean;
  items: readonly FontOption[];
  styles: MoreScreenStyles;
  target: ReaderFontTarget;
  theme: ReaderTheme;
  value: ReaderFontFamily;
  onSelect: SelectFont;
  onClose: () => void;
  onOpen: (trigger: ViewInstance) => void;
}) {
  const trigger = useRef<ViewInstance>(null);
  const insets = useSafeAreaInsets();
  const title = target === 'interface' ? '界面字体' : '阅读字体';
  const testID = `appearance-${target}-font-dropdown`;
  const busy = selecting || Boolean(download);
  const selected = useMemo(() => items.find((item) => item.value === value && !item.download), [items, value]);
  const selectedLabel = selected?.label ?? `${BUILT_IN_READER_FONT_NAME}（所选字体不可用）`;
  const current = busy && !anchor ? (download ? fontProgressLabel(download.progress) : '正在载入字体…') : selectedLabel;
  return (
    <View style={[styles.appearanceChoiceRow, styles.appearanceFontSetting]}>
      <Text importantForAccessibility="no" style={styles.appearanceSettingLabel}>
        {title}
      </Text>
      <Pressable
        testID={testID}
        accessibilityRole="button"
        accessibilityLabel={`${title}，${current}`}
        accessibilityState={{ busy, expanded: Boolean(anchor) }}
        disabled={!active || disabled}
        style={[styles.appearanceFontField, disabled && styles.appearanceFontFieldDisabled]}
        onPress={() => {
          if (trigger.current) onOpen(trigger.current);
        }}
      >
        <View
          ref={trigger}
          collapsable={false}
          style={[styles.appearanceFontFieldControl, anchor && styles.appearanceFontFieldOpen]}
        >
          <Text numberOfLines={1} style={styles.appearanceFontFieldValue}>
            {current}
          </Text>
          <ChevronDown size={16} color={theme.muted} accessible={false} />
        </View>
      </Pressable>
      {anchor ? (
        <PopupMenu
          visible
          testID={`${testID}-menu-view`}
          accessibilityLabel={`关闭${title}选择`}
          onRequestClose={onClose}
          placementStyle={[styles.appearanceDropdown, fontMenuPlacement(anchor, insets)]}
        >
          <ScrollView
            testID={`${testID}-options`}
            style={styles.appearanceDropdownScroll}
            contentContainerStyle={styles.appearanceDropdownContent}
            overScrollMode="never"
          >
            {items.map((item) => (
              <FontMenuRow
                key={item.value}
                item={item}
                selected={item === selected}
                disabled={selecting || (downloadInFlight && Boolean(item.download))}
                progress={download?.family === item.value ? download.progress : undefined}
                error={failure?.family === item.value ? failure.message : undefined}
                styles={styles}
                theme={theme}
                target={target}
                onSelect={onSelect}
              />
            ))}
            <Divider />
            <Pressable
              testID="menu-item"
              accessibilityRole="menuitem"
              accessibilityLabel="新增字体"
              disabled={selecting}
              style={[
                styles.appearanceDropdownItem,
                styles.appearanceFontOptionLine,
                selecting && styles.appearanceFontFieldDisabled
              ]}
              onPress={() => onSelect(target)}
            >
              <FilePlus2 size={16} color={theme.muted} accessible={false} />
              <Text style={styles.appearanceSettingLabel}>新增字体…</Text>
            </Pressable>
          </ScrollView>
        </PopupMenu>
      ) : null}
    </View>
  );
}

function fontMenuPlacement(anchor: FontAnchor, insets: EdgeInsets): ViewStyle {
  const viewport = Dimensions.get('window');
  const margin = 8;
  const gap = 6;
  const maxHeight = 336;
  const start = insets.left + margin;
  const end = viewport.width - insets.right - margin;
  const width = Math.min(272, end - start);
  const above = anchor.y - gap - insets.top - margin;
  const below = viewport.height - insets.bottom - margin - anchor.y - anchor.height - gap;
  const opensAbove = below < maxHeight && above > below;
  return {
    position: 'absolute',
    left: Math.max(start, Math.min(anchor.x + anchor.width, end) - width),
    width,
    maxHeight: Math.min(maxHeight, opensAbove ? above : below),
    ...(opensAbove ? { bottom: viewport.height - anchor.y + gap } : { top: anchor.y + anchor.height + gap })
  };
}

function fontProgressLabel(progress: ReaderFontDownloadProgress) {
  switch (progress.phase) {
    case 'connecting':
      return '正在连接…';
    case 'downloading':
      return `下载中 ${progress.percent}%`;
    case 'installing':
      return '正在安装…';
  }
}

const FontMenuRow = memo(function FontMenuRow({
  item,
  target,
  selected,
  disabled,
  progress,
  error,
  styles,
  theme,
  onSelect
}: {
  item: FontOption;
  target: ReaderFontTarget;
  selected: boolean;
  disabled: boolean;
  progress?: ReaderFontDownloadProgress;
  error?: string;
  styles: MoreScreenStyles;
  theme: ReaderTheme;
  onSelect: SelectFont;
}) {
  const action = progress ? fontProgressLabel(progress) : error ? '重试' : item.download ? '安装' : undefined;
  return (
    <Pressable
      testID="menu-item"
      accessibilityRole="menuitem"
      accessibilityLabel={action ? `${item.label}，${action}` : item.label}
      accessibilityHint={error}
      accessibilityState={{ selected, busy: Boolean(progress), disabled }}
      disabled={disabled}
      style={[
        styles.appearanceDropdownItem,
        selected && styles.appearanceFontOptionSelected,
        disabled && !progress && styles.appearanceFontFieldDisabled
      ]}
      onPress={() => onSelect(target, item)}
    >
      <View style={styles.appearanceFontOptionLine}>
        <View style={styles.appearanceFontTitles}>
          <Text style={styles.appearanceSettingLabel}>{item.label}</Text>
          {item.edition ? <Text style={styles.appearanceFontMeta}>{item.edition}</Text> : null}
        </View>
        {action ? (
          <View style={styles.appearanceFontAction}>
            {progress?.phase === 'installing' ? (
              <ActivityIndicator
                testID="appearance-font-installing"
                accessible={false}
                size={14}
                color={theme.primary}
              />
            ) : null}
            <Text style={[styles.appearanceFontMeta, styles.appearanceFontActionText]}>
              {progress?.phase === 'downloading' ? `${progress.percent}%` : action}
            </Text>
          </View>
        ) : selected ? (
          <Check size={18} color={theme.primary} accessible={false} />
        ) : null}
      </View>
      {error ? (
        <Text accessibilityRole="alert" style={styles.appearanceError}>
          {error}
        </Text>
      ) : null}
      {progress?.phase === 'downloading' ? (
        <ProgressBar
          testID="appearance-font-download-progress"
          progress={progress.percent / 100}
          color={theme.primary}
          style={styles.appearanceFontProgress}
        />
      ) : null}
    </Pressable>
  );
});

const FontScaleSetting = memo(function FontScaleSetting({
  active,
  kind,
  styles,
  theme,
  value,
  onUpdate
}: {
  active: boolean;
  kind: 'interface' | 'reading';
  styles: MoreScreenStyles;
  theme: ReaderTheme;
  value: number;
  onUpdate: UpdateSettings;
}) {
  const [draftValue, setDraftValue] = useState(value);
  const percent = Math.round(draftValue * 100);
  const label = kind === 'interface' ? '界面字号' : '阅读字号';

  useEffect(() => {
    setDraftValue(value);
  }, [active, value]);

  const commit = (nextValue: number) => {
    if (!active) return;
    const normalized = normalizeFontScale(nextValue);
    setDraftValue(normalized);
    onUpdate(kind === 'interface' ? { uiFontScale: normalized } : { fontScale: normalized });
  };
  const setStep = (direction: -1 | 1) => {
    commit(draftValue + direction * FONT_SCALE_STEP);
  };

  return (
    <View style={styles.appearanceFontScaleBlock}>
      <View style={styles.appearanceFontScaleHeader}>
        <Text style={styles.appearanceSettingLabel}>{label}</Text>
        <Text style={styles.appearanceFontScaleValue}>{percent}%</Text>
      </View>
      <View style={styles.appearanceSliderRow}>
        <IconButton
          label={'减小' + label}
          icon={Minus}
          iconOnly
          disabled={draftValue <= FONT_SCALE_MIN}
          onPress={() => setStep(-1)}
        />
        <Slider
          accessibilityLabel={label}
          accessibilityValue={{ min: 85, max: 140, now: percent, text: percent + '%' }}
          maximumValue={FONT_SCALE_MAX}
          maximumTrackTintColor={theme.lineStrong}
          minimumValue={FONT_SCALE_MIN}
          minimumTrackTintColor={theme.primary}
          step={FONT_SCALE_STEP}
          style={styles.appearanceSlider}
          testID={'appearance-' + kind + '-font-scale-slider'}
          thumbTintColor={theme.primaryStrong}
          value={draftValue}
          onSlidingComplete={commit}
          onTouchCancel={() => setDraftValue(value)}
          onValueChange={(nextValue) => {
            if (active) setDraftValue(normalizeFontScale(nextValue));
          }}
        />
        <IconButton
          label={'增大' + label}
          icon={Plus}
          iconOnly
          disabled={draftValue >= FONT_SCALE_MAX}
          onPress={() => setStep(1)}
        />
      </View>
    </View>
  );
});
