import { Extension, type Editor } from '@tiptap/core';
import type { Node as PMNode } from '@tiptap/pm/model';
import { Plugin, PluginKey, type EditorState } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';

/** One match: a document range. */
export type FindMatch = { from: number; to: number };

type FindState = { query: string; matchCase: boolean; current: number; matches: FindMatch[] };

const EMPTY: FindState = { query: '', matchCase: false, current: 0, matches: [] };

export const findKey = new PluginKey<FindState>('docFind');

/**
 * Every match of `query` in the text of `doc`. A match stays inside one
 * textblock; an inline node (an image, a break) ends the text around it.
 */
export function findMatches(doc: PMNode, query: string, matchCase: boolean): FindMatch[] {
  if (!query) return [];
  const needle = matchCase ? query : query.toLocaleLowerCase();
  const out: FindMatch[] = [];
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    // The block's text, and the document position of each character.
    let text = '';
    const at: number[] = [];
    node.forEach((child, offset) => {
      const start = pos + 1 + offset;
      if (child.isText) {
        const value = child.text ?? '';
        for (let i = 0; i < value.length; i += 1) at.push(start + i);
        text += value;
      } else {
        at.push(-1);
        text += '￼';
      }
    });
    const hay = matchCase ? text : text.toLocaleLowerCase();
    let i = hay.indexOf(needle);
    while (i >= 0) {
      const from = at[i]!;
      const last = at[i + needle.length - 1]!;
      if (from >= 0 && last >= 0) out.push({ from, to: last + 1 });
      i = hay.indexOf(needle, i + Math.max(1, needle.length));
    }
    return false;
  });
  return out;
}

const decorations = (state: EditorState) => {
  const find = findKey.getState(state);
  if (!find?.matches.length) return DecorationSet.empty;
  return DecorationSet.create(
    state.doc,
    find.matches.map((m, i) =>
      Decoration.inline(m.from, m.to, { class: i === find.current ? 'kx-find kx-find-current' : 'kx-find' }),
    ),
  );
};

/**
 * Find and replace for the doc editor: highlights every match and keeps the
 * list current while the text changes. The bar (`DocFindBar`) drives it with
 * `setFind`, `stepFind`, `replaceCurrent` and `replaceAll`.
 */
export const DocFind = Extension.create({
  name: 'docFind',
  addProseMirrorPlugins() {
    return [
      new Plugin<FindState>({
        key: findKey,
        state: {
          init: () => EMPTY,
          apply: (tr, prev, _old, next) => {
            const meta = tr.getMeta(findKey) as Partial<FindState> | undefined;
            if (!meta && !tr.docChanged) return prev;
            const query = meta?.query ?? prev.query;
            const matchCase = meta?.matchCase ?? prev.matchCase;
            const matches = findMatches(next.doc, query, matchCase);
            const wanted = meta?.current ?? prev.current;
            const current = matches.length ? ((wanted % matches.length) + matches.length) % matches.length : 0;
            return { query, matchCase, current, matches };
          },
        },
        props: { decorations },
      }),
    ];
  },
});

export const readFind = (editor: Editor): FindState => findKey.getState(editor.state) ?? EMPTY;

/** Set the query or the case switch, and move to the first match at or after the caret. */
export function setFind(editor: Editor, next: { query?: string; matchCase?: boolean }) {
  const prev = readFind(editor);
  const query = next.query ?? prev.query;
  const matchCase = next.matchCase ?? prev.matchCase;
  const matches = findMatches(editor.state.doc, query, matchCase);
  const caret = editor.state.selection.from;
  const current = Math.max(0, matches.findIndex((m) => m.from >= caret));
  editor.view.dispatch(editor.state.tr.setMeta(findKey, { query, matchCase, current }));
  reveal(editor);
}

/** The next (+1) or previous (-1) match, scrolled into view. */
export function stepFind(editor: Editor, by: 1 | -1) {
  const { current, matches } = readFind(editor);
  if (!matches.length) return;
  editor.view.dispatch(editor.state.tr.setMeta(findKey, { current: current + by }));
  reveal(editor);
}

export function clearFind(editor: Editor) {
  if (editor.isDestroyed) return;
  editor.view.dispatch(editor.state.tr.setMeta(findKey, { query: '', current: 0 }));
}

/** Replace the current match, then move to the next one. */
export function replaceCurrent(editor: Editor, replacement: string) {
  const { current, matches } = readFind(editor);
  const match = matches[current];
  if (!match) return;
  const tr = editor.state.tr;
  if (replacement) tr.insertText(replacement, match.from, match.to);
  else tr.delete(match.from, match.to);
  // The list is found again from the new text; the same index is now the next match.
  editor.view.dispatch(tr.setMeta(findKey, { current }));
  reveal(editor);
}

/** Replace every match in one step (one undo). Returns how many were replaced. */
export function replaceAll(editor: Editor, replacement: string): number {
  const { matches } = readFind(editor);
  if (!matches.length) return 0;
  const tr = editor.state.tr;
  for (const match of [...matches].reverse()) {
    if (replacement) tr.insertText(replacement, match.from, match.to);
    else tr.delete(match.from, match.to);
  }
  editor.view.dispatch(tr.setMeta(findKey, { current: 0 }));
  return matches.length;
}

function reveal(editor: Editor) {
  const { current, matches } = readFind(editor);
  const match = matches[current];
  if (!match) return;
  requestAnimationFrame(() => {
    if (editor.isDestroyed) return;
    const el = editor.view.domAtPos(match.from).node;
    const target = el instanceof Element ? el : el.parentElement;
    target?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  });
}
