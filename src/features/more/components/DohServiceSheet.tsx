import { Keyboard, Pressable, ScrollView, Text, View } from 'react-native';
import { ArrowLeft, Info, Plus, SlidersHorizontal } from 'lucide-react-native';
import { BusyIndicator } from '@/ui/controls/BusyIndicator';
import { sourceCatalog, sourceValues } from '@/domain/forum/sourceCatalog';
import {
  customDohServices,
  dohPresets,
  editDohService,
  editPresetSeeds,
  type DohPreset,
  type DohService,
  type DohSettings
} from '@/platform/network/dohSettings';
import { errorMessage } from '@/platform/network/errors';
import type { DohRecommendation } from '@/platform/network/networkProxy';
import { AppDialog } from '@/ui/controls/appDialog';
import { IconButton } from '@/ui/controls/ButtonControls';
import { AppSwitch } from '@/ui/controls/InputControls';
import { ModalSheetFrame, ModalSheetHeader } from '@/ui/controls/ModalSheetFrame';
import { PillRail } from '@/ui/controls/SelectionControls';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { createNetworkSettingsStyles } from '../networkStyles';
import { ChoiceRow, NetworkField, SettingsAction, SettingsFormActions } from './SettingsControls';

type Editor = { original?: string; name: string; url: string; ips: string };
export type DohDraft = DohSettings & {
  field: 'dohUrl' | 'echUrl';
  dohServices: DohService[];
  forceDoh: boolean;
  panel?: { kind: 'manage' } | { kind: 'edit'; editor: Editor };
  unfinished?: Editor;
};

const tabs = [
  { label: '域名解析', value: 'dohUrl' },
  { label: 'ECH 配置', value: 'echUrl' }
];

function serviceName(settings: DohSettings, url?: string) {
  const preset = dohPresets.find((s) => s.url === url);
  if (preset) return preset.relay ? preset.name + ' · ' + preset.relay + ' 转发' : preset.name;
  return settings.dohServices?.find((s) => s.url === url)?.name ?? (url ? new URL(url).host : '未选择');
}

export function dohLabel(settings: DohSettings) {
  const dns = serviceName(settings, settings.dohUrl);
  return settings.echUrl ? dns + ' · ECH 用 ' + serviceName(settings, settings.echUrl) : dns;
}

export function createDohDraft(settings: DohSettings): DohDraft {
  const { dohUrl, echUrl, presetSeeds, forceDoh = false } = settings;
  const dohServices = customDohServices(settings);
  return { field: 'dohUrl', dohUrl, echUrl, presetSeeds, forceDoh, dohServices };
}

// Adding picks the new service for the active tab. Editing an entry updates both
// references together, without changing either selection for an unused entry.
function finishEdit(draft: DohDraft): DohDraft | undefined {
  const { panel, field, dohServices } = draft;
  if (panel?.kind !== 'edit') return draft;
  const { editor } = panel;
  if ('https://'.startsWith(editor.url.trim().toLowerCase())) return;
  const { name, url, ips, original } = editor;
  if (original && dohPresets.some((entry) => entry.url === original))
    return { ...draft, panel: undefined, presetSeeds: editPresetSeeds(draft.presetSeeds, original, ips) };
  const entry = editDohService(name, url, ips, dohServices, original);
  if (!original) return { ...draft, [field]: entry.url, dohServices: [...dohServices, entry], panel: undefined };
  return {
    ...draft,
    panel: undefined,
    dohUrl: draft.dohUrl === original ? entry.url : draft.dohUrl,
    echUrl: draft.echUrl === original ? entry.url : draft.echUrl,
    dohServices: dohServices.map((item) => (item.url === original ? entry : item))
  };
}

type Preview = { next?: DohDraft; error?: string; optionsChanged?: boolean; changed?: boolean };
export function resolveDohDraft(draft: DohDraft, settings: DohSettings = {}): Preview {
  try {
    const next = finishEdit(draft);
    if (!next) return {};
    const previous = createDohDraft(settings);
    const optionsChanged =
      next.echUrl !== previous.echUrl ||
      JSON.stringify(next.presetSeeds) !== JSON.stringify(previous.presetSeeds) ||
      JSON.stringify(next.dohServices) !== JSON.stringify(previous.dohServices);
    return {
      next,
      optionsChanged,
      changed: optionsChanged || next.dohUrl !== previous.dohUrl || next.forceDoh !== previous.forceDoh
    };
  } catch (error) {
    return { error: errorMessage(error) };
  }
}

function serviceNote(service: DohPreset) {
  const note = service.relay ? '由 ' + service.relay + ' 转发查询' : (service.note ?? new URL(service.url).host);
  return service.manualOnly ? note + ' · 仅手动' : note;
}

function DohManagement({
  draft,
  busy,
  edit,
  remove
}: {
  draft: DohDraft;
  busy: boolean;
  edit: (service: DohService) => void;
  remove: (url: string) => void;
}) {
  const { styles } = useReaderThemeStyles(createNetworkSettingsStyles);
  const used = (url: string) => url === draft.dohUrl || url === draft.echUrl;
  const presets = dohPresets.filter((entry) => used(entry.url) || draft.presetSeeds?.[entry.url]);
  return (
    <ScrollView style={styles.dohList} keyboardShouldPersistTaps="handled">
      {draft.dohServices.length > 0 && (
        <Text accessibilityRole="header" style={styles.dohGroup}>
          自定义服务
        </Text>
      )}
      {draft.dohServices.map((entry) => (
        <View key={entry.url} style={styles.dohManagement}>
          <View style={styles.rowCopy}>
            <Text style={styles.title}>{entry.name}</Text>
            {used(entry.url) && <Text style={styles.description}>改选其他服务后可删除</Text>}
          </View>
          <SettingsAction
            label="编辑"
            plain
            accessibilityLabel={'编辑 ' + entry.name}
            disabled={busy}
            onPress={() => edit(entry)}
          />
          <SettingsAction
            label="删除"
            plain
            tone="danger"
            accessibilityLabel={'删除 ' + entry.name}
            disabled={busy || used(entry.url)}
            onPress={() => remove(entry.url)}
          />
        </View>
      ))}
      <Text accessibilityRole="header" style={styles.dohGroup}>
        内置服务的引导 IP
      </Text>
      {presets.length === 0 && <Text style={styles.dohSummary}>选中内置服务后，可在这里指定连接该服务的 IP。</Text>}
      {presets.map((entry) => {
        const seeds = draft.presetSeeds?.[entry.url];
        return (
          <View key={entry.url} style={styles.dohManagement}>
            <View style={styles.rowCopy}>
              <Text style={styles.title}>{entry.name}</Text>
              <Text style={styles.description}>{seeds ? '已设置引导 IP' : '由系统解析服务地址'}</Text>
            </View>
            <SettingsAction
              label="设置"
              plain
              accessibilityLabel={'编辑 ' + entry.name + ' 引导 IP'}
              disabled={busy}
              onPress={() => edit({ ...entry, seeds })}
            />
          </View>
        );
      })}
    </ScrollView>
  );
}

function SiteComparison({
  sites,
  comparison
}: {
  sites: NonNullable<DohRecommendation['sites']>;
  comparison: DohRecommendation['comparison'];
}) {
  const { styles } = useReaderThemeStyles(createNetworkSettingsStyles);
  type Reply = (typeof sites)[keyof typeof sites] | null;
  const describe = (reply: Reply) => (reply ? `HTTP ${reply.code} · ${reply.ms} ms` : '未连通');
  const cell = (reply: Reply) => (
    <View style={styles.dohTableValue}>
      <Text style={reply ? styles.dohMetric : styles.error}>{reply ? `${reply.ms} ms` : '未连通'}</Text>
      {reply && <Text style={[styles.dohStatus, reply.code >= 400 && styles.dohRestricted]}>HTTP {reply.code}</Text>}
    </View>
  );
  return (
    <View>
      <View style={styles.dohTableRow}>
        <Text style={[styles.description, styles.rowCopy]}>站点</Text>
        {comparison && <Text style={[styles.description, styles.dohTableValue]}>当前线路</Text>}
        <Text style={[styles.description, styles.dohTableValue]}>加密组合</Text>
      </View>
      {sourceValues.map((source) => {
        const name = sourceCatalog[source].label;
        const candidate = sites[source];
        const actual = comparison?.sites[source] ?? null;
        const label = comparison
          ? `${name} 当前 ${describe(actual)}，加密组合 ${describe(candidate)}`
          : name + ' ' + describe(candidate);
        return (
          <View accessible accessibilityLabel={label} key={source}>
            <View style={styles.divider} />
            <View style={styles.dohTableRow}>
              <Text style={[styles.dohMetric, styles.rowCopy]}>{name}</Text>
              {comparison && cell(actual)}
              {cell(candidate)}
            </View>
          </View>
        );
      })}
    </View>
  );
}

function DohComparison({
  recommendation,
  draft,
  onPick,
  block,
  measuring,
  busy,
  canApply,
  onMeasure
}: {
  recommendation?: DohRecommendation;
  draft: DohDraft;
  onPick: (result: DohRecommendation) => void;
  block?: string;
  measuring: boolean;
  busy: boolean;
  canApply: boolean;
  onMeasure: () => void;
}) {
  const { styles, theme } = useReaderThemeStyles(createNetworkSettingsStyles);
  const hint =
    block ??
    (measuring
      ? '正在测试四站连接和 ECH 握手，最长 90 秒，可随时取消。'
      : '向候选服务（含自定义）查询四站域名，匿名连接四站和 Cloudflare，不带账号或 Cookie。与当前线路同轮对比。');
  const sites = recommendation?.sites;
  const comparison = recommendation?.comparison;
  const keep = comparison?.decision === 'keep';
  const same = comparison?.decision === 'same';
  return (
    <View style={styles.dohTest} accessibilityLiveRegion="polite">
      <View style={styles.dohResult}>
        {measuring && <BusyIndicator size={16} color={theme.accent} accessible={false} />}
        <Text style={[styles.title, styles.rowCopy]}>
          {recommendation
            ? `组合复测 · ${recommendation.connectedSites}/${sourceValues.length} 站有响应`
            : measuring
              ? '正在优选'
              : '分别优选 DoH 和 ECH'}
        </Text>
        <SettingsAction
          label={measuring ? '取消优选' : recommendation ? '重新优选' : '一键优选'}
          plain
          accessibilityHint={hint}
          disabled={busy || !!block}
          onPress={onMeasure}
        />
      </View>
      {recommendation ? (
        <>
          {comparison && (
            <Text style={styles.dohDecision}>
              {keep
                ? '本轮建议保留当前线路'
                : same
                  ? '当前已使用这组服务'
                  : comparison.decision === 'coverage'
                    ? '加密组合可访问的站点更多'
                    : '加密组合响应更快'}
            </Text>
          )}
          {keep && (
            <Text style={styles.description}>
              加密组合 · {dohLabel({ ...draft, dohUrl: recommendation.dohUrl, echUrl: recommendation.echUrl })}
            </Text>
          )}
          <Text style={styles.description}>
            Cloudflare 已确认 ECH。
            {keep || same ? '已保留原选择。' : canApply ? '点「应用」后生效。' : '当前正在使用这组服务。'}
          </Text>
          {sites && <SiteComparison sites={sites} comparison={comparison} />}
          {sites?.nodeseek.code === 403 || comparison?.sites.nodeseek?.code === 403 ? (
            <Text style={styles.description}>NodeSeek 匿名访问返回 403，连接正常，阅读时可能需验证。</Text>
          ) : sites && sourceValues.some((source) => sites[source].code >= 400) ? (
            <Text style={styles.description}>收到 401 或 403 的站点可以连通，阅读时可能需要登录或验证。</Text>
          ) : null}
          <View style={styles.divider} />
          <Text style={styles.description}>查询成功次数 · 耗时中位数</Text>
          <View style={styles.dohResult}>
            <Text style={styles.dohMetric}>
              地址查询 {recommendation.address.successes}/{recommendation.rounds} · {recommendation.address.ms} ms
            </Text>
            <Text style={styles.dohMetric}>
              ECH 查询 {recommendation.ech.successes}/{recommendation.rounds} · {recommendation.ech.ms} ms
            </Text>
          </View>
          {recommendation.skipped && <Text style={styles.description}>已跳过近期多站连接失败的组合。</Text>}
          {keep && (recommendation.dohUrl !== draft.dohUrl || recommendation.echUrl !== draft.echUrl) && (
            <SettingsAction label="选用这组加密服务" plain disabled={busy} onPress={() => onPick(recommendation)} />
          )}
        </>
      ) : (
        <Text style={styles.description}>{hint}</Text>
      )}
    </View>
  );
}

export function DohServiceSheet({
  visit,
  draft,
  subtitle,
  busy,
  measureBlock,
  measuring,
  recommendation,
  onMeasure,
  canApply,
  preview,
  applyError,
  onChange,
  onApply
}: {
  visit: AbortSignal;
  draft: DohDraft;
  subtitle?: string;
  busy: boolean;
  measureBlock?: string;
  measuring: boolean;
  recommendation?: DohRecommendation;
  onMeasure: () => void;
  canApply: boolean;
  preview: Preview;
  applyError?: string;
  onChange: (edit?: (current: DohDraft) => DohDraft) => void;
  onApply: () => void;
}) {
  const { styles } = useReaderThemeStyles(createNetworkSettingsStyles);
  const { field, panel, forceDoh, dohServices } = draft;
  const editor = panel?.kind === 'edit' ? panel.editor : undefined;
  const managing = panel?.kind === 'manage';
  const editingPreset = editor && dohPresets.find((service) => service.url === editor.original);
  const selected = draft[field];
  const forceHint = forceDoh ? '连接 VPN 时仍使用所选服务' : 'VPN 接管阅坛时暂停，断开后自动恢复';
  const select = (url?: string) => onChange((current) => ({ ...current, [field]: url }));
  const start = (entry?: DohService) =>
    onChange((current) => ({
      ...current,
      panel: {
        kind: 'edit',
        editor:
          current.unfinished && current.unfinished.original === entry?.url
            ? current.unfinished
            : {
                original: entry?.url,
                name: entry?.name ?? '',
                url: entry?.url ?? '',
                ips: entry?.seeds?.join(', ') ?? ''
              }
      }
    }));
  const changeField = (key: 'name' | 'url' | 'ips', value: string) =>
    onChange((current) =>
      current.panel?.kind === 'edit'
        ? { ...current, panel: { kind: 'edit', editor: { ...current.panel.editor, [key]: value } } }
        : current
    );
  const comparison = (
    <DohComparison
      draft={draft}
      onPick={({ dohUrl, echUrl }) => onChange((current) => ({ ...current, dohUrl, echUrl }))}
      recommendation={measureBlock ? undefined : recommendation}
      block={measureBlock}
      measuring={measuring}
      busy={busy}
      canApply={canApply}
      onMeasure={onMeasure}
    />
  );
  const back = () => {
    if (busy) return;
    Keyboard.dismiss();
    onChange((current) => {
      if (current.panel?.kind !== 'edit') return { ...current, panel: undefined };
      const { next } = resolveDohDraft(current);
      return next
        ? { ...next, unfinished: undefined }
        : { ...current, panel: undefined, unfinished: current.panel.editor };
    });
  };
  const close = () => {
    if (busy) return;
    Keyboard.dismiss();
    onChange();
  };
  const showInfo = () => {
    Keyboard.dismiss();
    const service = editingPreset ?? (!editor && dohPresets.find((item) => item.url === selected));
    AppDialog.show(
      'DoH 与 ECH',
      [
        ...(service ? [{ heading: service.name, body: serviceNote(service) + '\n' + service.url }] : []),
        {
          heading: '一键优选',
          body: '域名解析和 ECH 配置分别测速。即使选中同一家，之后也能单独更改。查询耗时取成功轮次的中位数。「仅手动」的服务不参与优选。'
        },
        {
          heading: '如何判断可用',
          body: '通过 crypto.cloudflare.com 确认 ECH 握手后，只推荐复测时四站均可达的组合。验证页算可达，限流和服务器错误不计入。匿名访问 NodeSeek 返回 403 属于正常连接，阅读时仍可能需要验证。'
        },
        {
          heading: '连接 VPN 时',
          body: 'VPN 接管阅坛时，默认暂停 DoH，也不主动设置 ECH。开启「强制使用 DoH」后，仍通过当前网络使用所选服务。'
        },
        {
          heading: '最近的测试结果',
          body: '同一网络下，最近 5 分钟的「测试当前网络」若有至少三站连接失败，优选会暂时跳过该组合。重测恢复后解除限制，期间仍可手选。'
        },
        {
          heading: '谁能看到域名',
          body: 'DoH 加密域名查询，服务商能看到域名。单独选择 ECH 服务时，它也会收到查询。查询失败时不会自动切换服务。'
        },
        {
          heading: '网站不支持 ECH 时',
          body: 'ECH 尽量隐藏网站域名。没有配置、查询重试后仍超时，或网站确认停用 ECH 时，可能使用普通 HTTPS。内容仍加密，但网络可能看见域名。证书错误会停止连接。'
        },
        {
          heading: '网页与证书',
          body: '应用内网页经本机网关连接，阅坛独立验证网站证书。网关证书仅供本次安装使用，不改系统信任库。Cloudflare 验证服务由浏览器直接握手。'
        }
      ],
      undefined,
      { signal: visit }
    );
  };
  return (
    <ModalSheetFrame visible useAvailableHeight backdropLabel="关闭 DoH 服务选择" onRequestClose={close}>
      <View style={styles.dohHeader}>
        {panel && <IconButton iconOnly icon={ArrowLeft} label="返回服务列表" disabled={busy} onPress={back} />}
        <View style={styles.rowCopy}>
          <ModalSheetHeader
            title={managing ? '管理服务' : editingPreset ? '编辑引导 IP' : editor ? '自定义 DoH' : '选择 DoH 服务'}
            subtitle={
              editingPreset
                ? serviceName(draft, editingPreset.url)
                : editor && !editor.original
                  ? field === 'echUrl'
                    ? '添加后用于 ECH 配置'
                    : '添加后用于域名解析'
                  : subtitle
            }
            closeLabel="关闭 DoH 设置"
            closeDisabled={busy}
            onClose={close}
          />
        </View>
      </View>
      <View style={styles.dohForm}>
        {managing ? (
          <DohManagement
            draft={draft}
            busy={busy}
            edit={start}
            remove={(url) =>
              onChange((current) => ({
                ...current,
                unfinished: current.unfinished?.original === url ? undefined : current.unfinished,
                dohServices: current.dohServices.filter((service) => service.url !== url)
              }))
            }
          />
        ) : editor ? (
          <ScrollView
            style={styles.dohList}
            contentContainerStyle={styles.dohDetails}
            keyboardShouldPersistTaps="handled"
          >
            {!editingPreset && (
              <>
                <NetworkField
                  accessibilityLabel="DoH 服务地址"
                  multiline
                  accessibilityHint={preview.error}
                  autoCapitalize="none"
                  autoComplete="off"
                  autoCorrect={false}
                  autoFocus={!editor.url}
                  keyboardType="url"
                  placeholder="https://…/dns-query"
                  editable={!busy}
                  value={editor.url}
                  onChangeText={(value) => changeField('url', value)}
                />
                <NetworkField
                  accessibilityLabel="服务名称"
                  multiline
                  autoComplete="off"
                  autoCorrect={false}
                  placeholder="留空使用域名"
                  editable={!busy}
                  value={editor.name}
                  onChangeText={(value) => changeField('name', value)}
                />
              </>
            )}
            <NetworkField
              accessibilityLabel="引导 IP（可选）"
              multiline
              autoFocus={!!editingPreset}
              autoCapitalize="none"
              autoComplete="off"
              autoCorrect={false}
              placeholder="用逗号或空格分隔"
              editable={!busy}
              value={editor.ips}
              onChangeText={(value) => changeField('ips', value)}
            />
            <Text style={styles.description}>
              最多 8 个公网 IP，仅用于连接该服务。留空恢复系统引导。返回列表可继续选择，应用后生效。
            </Text>
          </ScrollView>
        ) : (
          <>
            <Pressable
              accessibilityRole="switch"
              accessibilityLabel="强制使用 DoH"
              accessibilityHint={forceHint}
              accessibilityState={{ checked: forceDoh, disabled: busy }}
              disabled={busy}
              onPress={() => onChange((current) => ({ ...current, forceDoh: !current.forceDoh }))}
              style={({ pressed }) => [styles.row, styles.choice, pressed && styles.pressed]}
            >
              <View style={styles.rowCopy}>
                <Text style={styles.title}>强制使用 DoH</Text>
                <Text style={styles.description}>{forceHint}</Text>
              </View>
              <View pointerEvents="none" importantForAccessibility="no-hide-descendants">
                <AppSwitch value={forceDoh} disabled={busy} />
              </View>
            </Pressable>
            <PillRail
              items={tabs}
              variant="tabs"
              layout="wrap"
              value={field}
              disabled={busy}
              onChange={(value) =>
                onChange((current) => ({ ...current, field: value === 'echUrl' ? 'echUrl' : 'dohUrl' }))
              }
            />
            <Text style={styles.dohSummary}>
              {serviceName(draft, draft.dohUrl)} · ECH{' '}
              {draft.echUrl ? '用 ' + serviceName(draft, draft.echUrl) : '跟随 DoH'}
            </Text>
            {measuring && comparison}
            <ScrollView
              key={field + (recommendation ? ':results' : '')}
              style={styles.dohList}
              keyboardShouldPersistTaps="handled"
            >
              {!measuring && (
                <>
                  {comparison}
                  <View style={styles.dohActions}>
                    <SettingsAction label="添加自定义服务" icon={Plus} plain disabled={busy} onPress={() => start()} />
                    <SettingsAction
                      label="管理服务"
                      icon={SlidersHorizontal}
                      plain
                      disabled={busy}
                      onPress={() => onChange((current) => ({ ...current, panel: { kind: 'manage' } }))}
                    />
                  </View>
                  <View style={styles.divider} />
                </>
              )}
              {field === 'echUrl' && (
                <ChoiceRow
                  title="跟随 DoH"
                  description="更改域名解析时一并切换"
                  selected={!selected}
                  disabled={busy}
                  onPress={() => select()}
                />
              )}
              {dohServices.length > 0 && (
                <Text accessibilityRole="header" style={styles.dohGroup}>
                  自定义服务
                </Text>
              )}
              {dohServices.map((entry) => (
                <ChoiceRow
                  key={entry.url}
                  title={entry.name}
                  selected={selected === entry.url}
                  disabled={busy}
                  onPress={() => select(entry.url)}
                />
              ))}
              <Text accessibilityRole="header" style={styles.dohGroup}>
                内置服务
              </Text>
              {dohPresets.map((entry) => (
                <ChoiceRow
                  key={entry.url}
                  title={entry.name}
                  description={serviceNote(entry) + (draft.presetSeeds?.[entry.url] ? ' · 已设置引导 IP' : '')}
                  selected={selected === entry.url}
                  disabled={busy}
                  onPress={() => select(entry.url)}
                />
              ))}
            </ScrollView>
          </>
        )}
      </View>
      {preview.error || applyError ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {preview.error || applyError}
        </Text>
      ) : null}
      <SettingsFormActions
        plain
        busy={busy}
        leading={<IconButton iconOnly icon={Info} label="DoH 与 ECH 说明" disabled={busy} onPress={showInfo} />}
        confirmLabel="应用"
        busyLabel="应用"
        disabled={!canApply}
        onCancel={close}
        onConfirm={onApply}
      />
    </ModalSheetFrame>
  );
}
