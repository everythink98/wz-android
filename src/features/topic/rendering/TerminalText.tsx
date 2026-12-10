import { requireNativeViewManager, requireOptionalNativeModule, type SharedObject } from 'expo-modules-core';
import { PixelRatio, Platform, processColor, type ViewProps } from 'react-native';
import type { CompiledForumContentRow, ForumCodeTextRun } from '@/domain/forum/topicContentSplit';

type CodeRow = Extract<CompiledForumContentRow, { type: 'codeBlock' }>;
export type TerminalDocument = SharedObject & { readonly width: number; readonly height: number };
export type TerminalReportPresentation = SharedObject & {
  readonly copyText?: string;
  choose: (tabId: string, eventTime: number, document: TerminalDocument | null) => Promise<boolean>;
};
type PrepareArgs = [text: string, styles: string, fontSize: number, lineHeight: number];
type TerminalTextModule = {
  configurationKey: () => number;
  Document: new (...args: PrepareArgs) => TerminalDocument;
  Report: new () => TerminalReportPresentation;
  prepareAsync: (...args: PrepareArgs) => Promise<TerminalDocument>;
};
type TextProps = { row: CodeRow; query: string; highlightColor: string; fontScale: number };
type CachedText = { key: string; args: PrepareArgs; document?: TerminalDocument; pending?: Promise<void> };

const terminalModule =
  Platform.OS === 'android' ? requireOptionalNativeModule<TerminalTextModule>('ForumTerminalText') : null;
const NativeText = terminalModule
  ? requireNativeViewManager<
      ViewProps & {
        document: TerminalDocument;
        selectable: boolean;
        report?: TerminalReportPresentation;
        tabId?: string;
      }
    >('ForumTerminalText')
  : null;
export const createTerminalReportPresentation = terminalModule?.Report ? () => new terminalModule.Report() : undefined;
export const NativeTerminalReportHeader = createTerminalReportPresentation
  ? requireNativeViewManager<ViewProps & { tabId: string; report: TerminalReportPresentation; palette: number[] }>(
      'ForumTerminalText',
      'ReportHeader'
    )
  : null;
const documents = new WeakMap<readonly ForumCodeTextRun[], CachedText>();

export function highlightedCodeRuns(runs: readonly ForumCodeTextRun[], query: string, highlightColor: string) {
  const needle = query.trim();
  if (!needle) return runs;
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`(${escaped})`, 'gi');
  const normalizedNeedle = needle.toLocaleLowerCase();
  return runs.flatMap((run) =>
    run.text.split(pattern).map((text) => ({
      text,
      style:
        text.toLocaleLowerCase() === normalizedNeedle ? { ...run.style, backgroundColor: highlightColor } : run.style
    }))
  );
}

function terminalResource({ row, query, highlightColor, fontScale }: TextProps) {
  const fontSize = Math.round(13 * fontScale);
  const lineHeight = Math.round(19 * fontScale);
  const key = JSON.stringify([
    fontSize,
    lineHeight,
    terminalModule?.configurationKey(),
    query,
    query ? highlightColor : ''
  ]);
  const existing = documents.get(row.runs);
  if (existing?.key === key) return existing;
  let end = 0;
  const styles = highlightedCodeRuns(row.runs, query, highlightColor).flatMap(({ style, text }) => {
    const start = end;
    end += text.length;
    if (!style || start === end) return [];
    return [
      {
        start,
        end,
        color: processColor(style.color),
        background: processColor(style.backgroundColor),
        weight: style.fontWeight === 'bold' ? 700 : Number(style.fontWeight) || undefined,
        italic: style.fontStyle === 'italic' || undefined,
        decoration: style.textDecorationLine
      }
    ];
  });
  const entry: CachedText = { key, args: [row.text, JSON.stringify(styles), fontSize, lineHeight] };
  documents.set(row.runs, entry);
  return entry;
}

export function prepareTerminalText(props: TextProps, publish?: (doc: TerminalDocument) => void) {
  if (!terminalModule) return;
  const entry = terminalResource(props);
  if (entry.document) {
    publish?.(entry.document);
    return;
  }
  entry.pending ??= terminalModule
    .prepareAsync(...entry.args)
    .then((doc) => {
      entry.document = doc;
    })
    .finally(() => {
      entry.pending = undefined;
    });
  return publish
    ? entry.pending.then(() => {
        if (entry.document) publish(entry.document);
      })
    : entry.pending;
}

// Yoga floors the origin of a Text node to physical pixels before drawing its glyphs.
function textOriginAdjustment(inset: number) {
  const scale = PixelRatio.get();
  return Math.floor(inset * scale) / scale - inset;
}

export const TerminalText =
  terminalModule && NativeText
    ? function TerminalText({
        insetLeft,
        insetTop,
        selectable,
        report,
        tabId,
        ...props
      }: TextProps & {
        insetLeft: number;
        insetTop: number;
        selectable: boolean;
        report?: TerminalReportPresentation;
        tabId?: string;
      }) {
        const entry = terminalResource(props);
        const document = (entry.document ??= new terminalModule.Document(...entry.args));
        return (
          <NativeText
            document={document}
            report={report}
            tabId={tabId}
            selectable={selectable}
            style={{
              left: textOriginAdjustment(insetLeft),
              top: textOriginAdjustment(insetTop),
              minWidth: document.width,
              height: document.height
            }}
          />
        );
      }
    : null;
