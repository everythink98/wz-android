import { memo, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { Pressable, Text, View, useWindowDimensions } from 'react-native';
import Animated, {
  cancelAnimation,
  Easing,
  ReduceMotion,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withRepeat,
  withTiming
} from 'react-native-reanimated';
import MarkdownIt from 'markdown-it';
import RenderHTML, { defaultSystemFonts } from 'react-native-render-html';
import type { AppUpdateDownloadProgress, AppUpdateInfo } from '@/platform/update/appUpdate';
import type { AppUpdateArtifact } from '@/platform/update/appUpdateDownload';
import type { AppUpdatePhase, AppUpdateProgressSource } from '@/platform/update/appUpdateOperation';
import { recordUserInteraction } from '@/platform/activity/userPresence';
import { isHttpOrHttpsUrl } from '@/platform/media/imageRequestSource';
import { CURRENT_APP_VERSION, appUpdateProgress, sameAppUpdate } from '@/platform/update/appUpdate';
import { SettingsAction } from './SettingsControls';
import { IconButton } from '@/ui/controls/ButtonControls';
import { ExpandablePanel } from '@/ui/controls/ExpandableControls';
import { TOUCH_HIT_SLOP } from '@/ui/controls/touchTarget';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { Download, Info, Package, PackageCheck, Pause, Play, RefreshCw } from 'lucide-react-native';
import { createMoreScreenStyles } from '../styles';

export type MoreUpdateCapabilities = {
  phase: AppUpdatePhase;
  artifact: AppUpdateArtifact | null;
  restoreFailed: boolean;
  progress: AppUpdateProgressSource;
  info: AppUpdateInfo | null;
  message: string;
  openReleaseNoteLink: (href: string) => void;
  check: () => void;
  start: () => void;
  pause: () => void;
  resume: () => void;
  install: () => void;
};

function updateAction(runtime: MoreUpdateCapabilities) {
  if (runtime.phase === 'downloading' || runtime.phase === 'pausing') {
    return { label: runtime.phase === 'pausing' ? '正在暂停' : '暂停下载', icon: Pause, run: runtime.pause };
  }
  if (runtime.restoreFailed) return { label: '重试恢复', icon: RefreshCw, run: runtime.install };
  if (runtime.artifact?.kind === 'verified') return { label: '安装', icon: PackageCheck, run: runtime.install };
  if (runtime.artifact?.kind === 'partial') {
    return runtime.artifact.downloadedBytes > 0
      ? { label: '继续下载', icon: Play, run: runtime.resume }
      : { label: '下载并安装', icon: Download, run: runtime.resume };
  }
  return runtime.info ? { label: '下载并安装', icon: Download, run: runtime.start } : null;
}

function updateStage({ phase, restoreFailed }: MoreUpdateCapabilities) {
  if (phase === 'restoring' || (phase === 'verifying' && restoreFailed)) {
    return { label: '正在恢复下载记录', icon: RefreshCw };
  }
  if (phase === 'verifying') return { label: '正在校验安装包', icon: Package };
  if (phase === 'installing') return { label: '正在打开安装确认', icon: PackageCheck };
}

function updateStatus({ phase, artifact, restoreFailed }: MoreUpdateCapabilities) {
  if (phase === 'pausing') return '下载进度';
  if (phase === 'downloading') return '正在下载';
  if (restoreFailed) return '下载记录';
  if (artifact?.kind === 'verified') return '已通过校验';
  return 'Android 安装包';
}

function formatDownloadBytes(bytes: number) {
  if (bytes >= 1024 * 1024) {
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  }
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${Math.round(bytes)} B`;
}

function updateProgress(artifact: AppUpdateArtifact | null, progress: AppUpdateDownloadProgress | null) {
  if (artifact?.kind === 'verified') return appUpdateProgress(artifact.bytes, artifact.bytes);
  return progress ?? (artifact?.downloadedBytes ? artifact : null);
}

function progressAmount({ downloadedBytes, totalBytes }: AppUpdateDownloadProgress, hideTotal: boolean) {
  const downloaded = formatDownloadBytes(downloadedBytes);
  return hideTotal || totalBytes === null
    ? '已下载 ' + downloaded
    : downloaded + ' / ' + formatDownloadBytes(totalBytes);
}

const transferTiming = { duration: 180, easing: Easing.out(Easing.quad), reduceMotion: ReduceMotion.System };

function UpdateProgressFill({ fraction, animate }: { fraction: number; animate: boolean }) {
  const { styles } = useReaderThemeStyles(createMoreScreenStyles);
  // Move the tint and its edge together. Only the button clips the fill, so the text never scales.
  const offset = `${(fraction - 1) * 100}%` as const;
  const fillStyle = useAnimatedStyle(
    () => ({ transform: [{ translateX: animate ? withTiming(offset, transferTiming) : offset }] }),
    [animate, offset]
  );
  return (
    <Animated.View testID="more-update-fill" style={[styles.updateIntegratedFill, fillStyle]}>
      <View style={styles.updateProgressEdge} />
    </Animated.View>
  );
}

function UpdateActivitySweep() {
  const { styles } = useReaderThemeStyles(createMoreScreenStyles);
  const travel = useSharedValue(0);
  useEffect(() => {
    travel.set(withRepeat(withTiming(1, { duration: 1350, easing: Easing.inOut(Easing.quad) }), -1, false));
    return () => cancelAnimation(travel);
  }, [travel]);
  // A quarter-width line travels from just outside the left edge to just beyond the right.
  const sweep = useAnimatedStyle(() => ({
    transform: [{ translateX: `${travel.get() * 500 - 100}%` as const }]
  }));
  return <Animated.View testID="more-update-sweep" style={[styles.updateProgressEdge, styles.updateSweep, sweep]} />;
}

function inactiveSubscription() {
  return () => undefined;
}

const releaseNotesMarkdown = new MarkdownIt('commonmark', { html: false, breaks: true });
releaseNotesMarkdown.validateLink = isHttpOrHttpsUrl;
releaseNotesMarkdown.renderer.rules.image = (tokens, index) =>
  releaseNotesMarkdown.utils.escapeHtml(tokens[index].content);
const releaseNotesTextProps = { selectable: true };

const ReleaseNotes = memo(function ReleaseNotes({
  update,
  showVersion,
  onOpenLink
}: {
  update: AppUpdateInfo;
  showVersion: boolean;
  onOpenLink: (href: string) => void;
}) {
  const [expanded, setExpanded] = useState(true);
  const { styles } = useReaderThemeStyles(createMoreScreenStyles);
  const { width } = useWindowDimensions();
  const source = useMemo(() => ({ html: releaseNotesMarkdown.render(update.notes.trim()) }), [update.notes]);
  const renderersProps = useMemo(
    () => ({ a: { onPress: (_event: unknown, href: string) => onOpenLink(href) } }),
    [onOpenLink]
  );
  const family = styles.updateNotes.fontFamily;
  const systemFonts = useMemo(() => (family ? [...defaultSystemFonts, family] : defaultSystemFonts), [family]);
  const tagsStyles = useMemo(
    () => ({
      h1: styles.updateNotesHeading,
      h2: styles.updateNotesHeading,
      h3: styles.updateNotesHeading,
      h4: styles.updateNotesHeading,
      h5: styles.updateNotesHeading,
      h6: styles.updateNotesHeading,
      p: styles.updateNotesParagraph,
      ul: styles.updateNotesList,
      ol: styles.updateNotesList,
      li: styles.updateNotesListItem,
      a: styles.updateNotesLink,
      code: styles.updateNotesCode
    }),
    [styles]
  );
  return (
    <ExpandablePanel
      quiet
      fadeContent={false}
      title="更新说明"
      meta={showVersion ? update.version : undefined}
      expanded={expanded}
      onExpandedChange={setExpanded}
    >
      <RenderHTML
        baseStyle={styles.updateNotes}
        contentWidth={width}
        defaultTextProps={releaseNotesTextProps}
        renderersProps={renderersProps}
        source={source}
        systemFonts={systemFonts}
        tagsStyles={tagsStyles}
      />
    </ExpandablePanel>
  );
});

function UpdateDownloadButton({
  active,
  runtime,
  action
}: {
  active: boolean;
  runtime: MoreUpdateCapabilities;
  action: NonNullable<ReturnType<typeof updateAction>>;
}) {
  const { styles, theme } = useReaderThemeStyles(createMoreScreenStyles);
  const reducedMotion = useReducedMotion();
  const { artifact, info, phase } = runtime;
  const stage = updateStage(runtime);
  // A pause is still stopping the current writer. Keep its visible control until it settles.
  const pending = phase === 'pausing' ? '正在暂停下载' : stage?.label;
  const liveProgress = useSyncExternalStore(
    active ? runtime.progress.subscribe : inactiveSubscription,
    runtime.progress.getSnapshot,
    runtime.progress.getSnapshot
  );
  const transferring = phase === 'downloading' || phase === 'pausing';
  // A replacement can start while the previous verified package is still on disk.
  const current = transferring && artifact?.kind === 'verified' ? null : artifact;
  const ready = current?.kind === 'verified';
  const progress = updateProgress(current, transferring || phase === 'verifying' ? liveProgress : null);
  const fraction = progress?.totalBytes ? Math.min(1, progress.downloadedBytes / progress.totalBytes) : null;
  // 最后几个字节到达前，四舍五入也不能把进度显示成已完成。
  const percent = fraction === null ? null : fraction === 1 ? 100 : Math.min(99, Math.round(fraction * 100));
  const percentLabel = percent === null ? '' : percent + '%';
  const showProgress = !stage && !ready;
  const amount = progress ? progressAmount(progress, !!current && !showProgress) : undefined;
  const determinate = showProgress && fraction !== null;
  const sweeping = !reducedMotion && !determinate && (phase === 'downloading' || Boolean(stage));
  const { label, icon: ActionIcon, run } = action;
  const mainDisabled = phase !== 'idle' && phase !== 'downloading';
  const actionColor = mainDisabled ? theme.muted : theme.accent;

  return (
    <Pressable
      testID="more-update-action"
      accessibilityRole="button"
      accessibilityLabel={pending || label}
      accessibilityState={{ disabled: mainDisabled, busy: Boolean(pending) }}
      accessibilityValue={
        amount
          ? {
              ...(percent == null ? {} : { min: 0, max: 100 }),
              now: percent ?? undefined,
              text: determinate ? `${amount}，${percentLabel}` : amount
            }
          : undefined
      }
      disabled={mainDisabled}
      hitSlop={TOUCH_HIT_SLOP}
      style={({ pressed }) => [styles.updateIntegratedBar, pressed && styles.updatePressed]}
      onPress={() => {
        recordUserInteraction();
        run();
      }}
    >
      {active && (determinate || sweeping) ? (
        <View
          testID="more-update-track"
          accessible={false}
          importantForAccessibility="no-hide-descendants"
          pointerEvents="none"
          style={styles.updateTrack}
        >
          {determinate ? (
            <UpdateProgressFill
              key={artifact?.update.sha256 ?? info?.sha256}
              fraction={fraction}
              animate={!reducedMotion && phase === 'downloading'}
            />
          ) : (
            <UpdateActivitySweep />
          )}
        </View>
      ) : null}
      <View style={styles.updateIntegratedContent}>
        <View style={styles.updateIntegratedLeft}>
          <Text style={determinate ? styles.updateProgressPercent : styles.updateStatus}>
            {determinate ? percentLabel : (stage?.label ?? updateStatus(runtime))}
          </Text>
          {amount ? <Text style={styles.updateProgressMeta}>{amount}</Text> : null}
        </View>
        {stage ? (
          <stage.icon accessible={false} size={20} color={theme.accent} strokeWidth={1.8} />
        ) : (
          <View style={styles.updateIntegratedRight}>
            <ActionIcon accessible={false} size={17} color={actionColor} strokeWidth={1.9} />
            <Text style={[styles.updateIntegratedActionText, { color: actionColor }]}>{label}</Text>
          </View>
        )}
      </View>
    </Pressable>
  );
}

export function MoreUpdatePanel({ active = true, runtime }: { active?: boolean; runtime: MoreUpdateCapabilities }) {
  const { styles, theme } = useReaderThemeStyles(createMoreScreenStyles);
  const { artifact, info, phase } = runtime;
  const busy = phase !== 'idle';
  const checking = phase === 'checking';
  const action = updateAction(runtime);
  const differentUpdate = artifact && info && !sameAppUpdate(artifact.update, info);
  const notesUpdate = info ?? artifact?.update;
  const targetVersion = (artifact?.update ?? info)?.version;
  const currentVersion = `当前版本 ${CURRENT_APP_VERSION}`;

  return (
    <View testID="more-update-section" style={styles.updatePanel}>
      <View style={styles.updateHeaderRow}>
        <View style={styles.updateIdentity}>
          <View style={styles.updateIconBadge}>
            <Info size={20} color={theme.muted} strokeWidth={1.9} />
          </View>
          <View style={styles.flex}>
            <Text style={styles.menuLabel}>关于阅坛</Text>
            <Text
              accessibilityLabel={targetVersion ? `${currentVersion}，更新至 ${targetVersion}` : currentVersion}
              accessibilityLiveRegion="polite"
              style={styles.updateVersionMeta}
            >
              {targetVersion ? `${currentVersion} → ${targetVersion}` : currentVersion}
            </Text>
          </View>
        </View>
        {!info || !busy || checking ? (
          <IconButton
            testID="more-update-check"
            ghost
            iconOnly
            icon={RefreshCw}
            iconSize={17}
            label={checking ? '检查中' : '检查更新'}
            loading={checking}
            disabled={busy && !checking}
            onPress={runtime.check}
          />
        ) : (
          <View style={styles.updateCheckSlot} />
        )}
      </View>
      {action ? <UpdateDownloadButton active={active} runtime={runtime} action={action} /> : null}
      {phase === 'restoring' && !action ? (
        <Text accessibilityLiveRegion="polite" style={styles.meta}>
          正在恢复下载记录
        </Text>
      ) : null}
      {differentUpdate ? (
        <SettingsAction
          icon={Download}
          label={`下载 ${info.version} 并替换本地包`}
          disabled={busy}
          onPress={runtime.start}
        />
      ) : null}
      {runtime.message ? (
        <Text accessibilityLiveRegion="polite" style={styles.meta}>
          {runtime.message}
        </Text>
      ) : null}
      {notesUpdate?.notes.trim() ? (
        <ReleaseNotes
          key={`${notesUpdate.versionCode}:${notesUpdate.sha256}`}
          update={notesUpdate}
          onOpenLink={runtime.openReleaseNoteLink}
          showVersion={Boolean(differentUpdate)}
        />
      ) : null}
    </View>
  );
}
