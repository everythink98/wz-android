import { useMemo } from 'react';
import type { EditorRuntimeDocument } from './editorRuntimeDocument';
import type { EditorPanes } from './editorRuntimePanes';
import {
  normalizeYaohuoEmoji,
  yaohuoUbbAtoms,
  type YaohuoEmoji,
  type YaohuoMention
} from '@/domain/forum/yaohuoUbbDocument';
import { insertionRange } from './markdownComposerEditors';
import { serializeYaohuoRich, insertYaohuoRich, yaohuoSourceRange, yaohuoSourceChange } from './yaohuoUbbEditors';

export function useYaohuoEmojiPreviews(runtimeDocument: EditorRuntimeDocument) {
  return useMemo(() => {
    const urls = new Set<string>();
    const categories = new Map<string, YaohuoEmoji[]>();
    const read = async (category: string) => {
      const known = categories.get(category);
      if (known) return known;
      const result = await runtimeDocument.requestHostAction(runtimeDocument.config, 'load-yaohuo-emoji', category);
      const items: YaohuoEmoji[] = Array.isArray(result)
        ? result.flatMap((entry) => normalizeYaohuoEmoji(entry) ?? [])
        : [];
      for (const emoji of items) for (const url of emoji.urls) urls.add(url);
      if (category !== 'recent') categories.set(category, items);
      return items;
    };
    let recent: Promise<unknown> | undefined;
    return {
      read,
      matches(src: string) {
        if (urls.has(src)) return true;
        // Restore previously used CDN images without fetching public catalogs.
        recent ??= read('recent').catch(() => {
          recent = undefined;
        });
        return recent.then(() => urls.has(src));
      }
    };
  }, [runtimeDocument]);
}

export function yaohuoSelection(draft: EditorPanes['draft'], returnToEditor: () => void) {
  const transformYaohuoSelection = (value: string | ((selected: string) => string), emptyPrefix?: string) => {
    const pane = draft.input();
    if (!pane) return;
    if (pane.mode === 'rich') {
      const current = pane.editor;
      const range = typeof value === 'string' ? insertionRange(current.state.selection) : current.state.selection;
      const raw =
        typeof value === 'string'
          ? value
          : value(serializeYaohuoRich(current.state.doc.slice(range.from, range.to).content));
      insertYaohuoRich(current, raw, range, range.from === range.to ? emptyPrefix : undefined);
    } else {
      const { source } = pane;
      const { from, to } = source.state.selection.main;
      const raw = typeof value === 'string' ? value : value(yaohuoSourceRange(source.state, from, to));
      const change = yaohuoSourceChange(source.state, from, to, raw);
      const offset =
        from === to && emptyPrefix ? source.state.toText(emptyPrefix).length : change.changes.insert.length;
      source.dispatch({ ...change, selection: { anchor: from + offset }, scrollIntoView: true });
    }
    returnToEditor();
  };
  const mentionIds = () => {
    const raw = draft.readMarkdown();
    return new Set(yaohuoUbbAtoms(raw).flatMap((atom) => (atom.kind === 'mention' ? [atom.id] : [])));
  };
  const insertYaohuoMention = ({ id, nick }: YaohuoMention) => {
    const ids = mentionIds();
    if (ids.size >= 5 && !ids.has(id)) return;
    transformYaohuoSelection('[url=/bbs/userinfo.aspx?touserid=' + id + ']@' + nick + '[/url] ');
  };
  return { transformYaohuoSelection, mentionIds, insertYaohuoMention };
}
