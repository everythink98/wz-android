import { createContext, useContext, useLayoutEffect, useState, type ReactNode } from 'react';
import { PixelRatio, StyleSheet, View } from 'react-native';
import { OriginalImageUpgradeBoundary } from '@/platform/media/originalImageLoading';
import type { TopicRenderableContentRow as Row } from '../model/topicOpeningPresentation';
import { useTopicMediaRowVisible } from '../media/TopicBodyMediaCoordinator';
import { useTerminalImagePeer } from './TopicSplitDisclosure';

type Result = 'retain' | 'transient' | 'failed';
type Photo = { row: Row; priority: 'visible' | 'prefetch'; status: 'loading' | 'prepared' | Result };
type Page = Photo | { row: Row; status: 'code' };
type Panel = { selected: Page; other?: Page };
type ImageLayer = { priority: Photo['priority']; hiddenWhileLoading?: boolean; finish?: (result: Result) => void };
export const TerminalImageLayer = createContext<ImageLayer | null>(null);
const displayedLayers = {
  visible: { priority: 'visible' },
  prefetch: { priority: 'prefetch' }
} as const;

// Limit spare display targets to four megapixels (about 16 MiB in RGBA).
// Oversized photos may overlap during a handoff, but are never kept on standby.
const maxSparePixels = 4 * 1024 * 1024;

export function TerminalImageResult({ dimensions }: { dimensions?: { width: number; height: number } }) {
  const finish = useContext(TerminalImageLayer)?.finish;
  useLayoutEffect(() => {
    if (!finish) return;
    if (!dimensions) return finish('failed');
    const pixels =
      PixelRatio.getPixelSizeForLayoutSize(dimensions.width) * PixelRatio.getPixelSizeForLayoutSize(dimensions.height);
    finish(pixels > 0 && pixels <= maxSparePixels ? 'retain' : 'transient');
  }, [dimensions, finish]);
  return null;
}

function pageFor(row: Row): Page {
  return row.type === 'codeBlock' ? { row, status: 'code' } : { row, priority: 'visible', status: 'loading' };
}

function prepare(row?: Row): Photo | undefined {
  return row && { row, priority: 'prefetch', status: 'loading' };
}

function displayed(page?: Page) {
  return (
    page?.status === 'code' || page?.status === 'prepared' || page?.status === 'retain' || page?.status === 'transient'
  );
}

function select(panel: Panel, row: Row, visible: boolean, peer?: Row): Panel {
  const { selected, other } = panel;
  if (selected.row === row) return !visible && other ? { selected } : panel;
  const target = other?.row === row ? other : pageFor(row);
  // Only a deliberate switch into code can start a speculative request. Returning
  // while a photo is still loading keeps that request instead of starting over.
  if (target.status === 'code') {
    if (!visible) return { selected: target };
    const spare = selected.status === 'code' ? (other ?? prepare(peer)) : selected;
    return {
      selected: target,
      other: spare?.status === 'failed' || spare?.status === 'transient' ? undefined : spare
    };
  }
  const previous = displayed(selected) ? selected : other;
  if (target.status === 'prepared') {
    // Prepare the second image once, on the first presentation of the first one.
    const spare = previous?.status === 'retain' ? previous : prepare(peer);
    return { selected: { ...target, status: 'retain' }, other: visible ? spare : undefined };
  }
  if (!visible || !previous || previous.row.keySuffix === row.keySuffix) return { selected: target };
  return {
    selected: target,
    other: previous.status === 'retain' || (displayed(previous) && target.status === 'loading') ? previous : undefined
  };
}

function settle(panel: Panel, photo: Photo, status: Result, peer?: Row): Panel {
  if (photo.status === status) return panel;
  const ready = { ...photo, status };
  if (photo === panel.other)
    return { selected: panel.selected, other: status === 'retain' ? { ...photo, status: 'prepared' } : undefined };
  if (photo !== panel.selected) return panel;
  if (status === 'failed') return { selected: ready };
  // Keep the lease and priority stable if a photo was tapped mid-load.
  const other =
    panel.other?.status === 'retain'
      ? panel.other
      : (!panel.other || panel.other.status === 'code') && peer && status === 'retain'
        ? prepare(peer)
        : undefined;
  return { selected: ready, other };
}

export function TerminalImagePanel({ row, render }: { row: Row; render: (page: Row) => ReactNode }) {
  const visible = useTopicMediaRowVisible();
  const peer = useTerminalImagePeer(row);
  const [state, setState] = useState<Panel>(() => ({ selected: pageFor(row) }));
  const panel = select(state, row, visible, peer);
  if (panel !== state) setState(panel);
  const { selected, other } = panel;
  const shown = selected.status === 'loading' && displayed(other) ? other : selected;
  // The hidden photo stays mounted but contributes no height, touches or accessibility nodes.
  // Keep native child order stable across taps. A warm switch changes only
  // the presentation of the two containers, not their mounted image trees.
  const pages = !other
    ? [selected]
    : selected.row.keySuffix < other.row.keySuffix
      ? [selected, other]
      : [other, selected];
  return (
    <View>
      {pages.map((page) => (
        <View
          key={page.row.keySuffix}
          collapsable={false}
          style={page === shown ? undefined : styles.standby}
          pointerEvents={page === shown && page === selected ? 'auto' : 'none'}
          importantForAccessibility={page === shown ? 'auto' : 'no-hide-descendants'}
        >
          {page.status === 'code' ? (
            render(page.row)
          ) : (
            <TerminalImageLayer.Provider
              value={
                displayed(page)
                  ? displayedLayers[page.priority]
                  : {
                      priority: page.priority,
                      hiddenWhileLoading: page !== shown,
                      finish: (status) =>
                        setState((current) => settle(current, page, status, visible ? peer : undefined))
                    }
              }
            >
              <OriginalImageUpgradeBoundary enabled={page === shown}>{render(page.row)}</OriginalImageUpgradeBoundary>
            </TerminalImageLayer.Provider>
          )}
        </View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  standby: { position: 'absolute', left: 0, right: 0, top: 0, opacity: 0 }
});
