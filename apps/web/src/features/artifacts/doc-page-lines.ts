import { Extension } from '@tiptap/core';
import type { Node as PMNode } from '@tiptap/pm/model';
import { Plugin, PluginKey, TextSelection } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';

/**
 * The empty lines a doc page always names, wherever the caret is: its title
 * line ("Title") and the line under the title ("Start typing"). Each gets the
 * `is-empty` class and `data-placeholder`, which the doc stylesheet paints.
 * Found again from the whole document on every state, so it never goes stale.
 */
export function pageLineDecorations(doc: PMNode, title: string, body: string): Decoration[] {
  const first = doc.firstChild;
  if (!first || first.type.name !== 'heading' || first.attrs.level !== 1) return [];
  const out: Decoration[] = [];
  if (!first.content.size) out.push(Decoration.node(0, first.nodeSize, { class: 'is-empty', 'data-placeholder': title }));
  // "Start typing" only while the title is all there is: an empty line above written text is just a gap.
  const second = doc.childCount === 2 ? doc.child(1) : null;
  if (second && second.type.name === 'paragraph' && !second.content.size) {
    const from = first.nodeSize;
    out.push(Decoration.node(from, from + second.nodeSize, { class: 'is-empty', 'data-placeholder': body }));
  }
  return out;
}

const key = new PluginKey('docPageLines');

/** The page's title line: a level-1 heading that opens the doc. */
const isTitle = (node: PMNode | null): node is PMNode => !!node && node.type.name === 'heading' && node.attrs.level === 1;

export const DocPageLines = Extension.create<{ title: string; body: string }>({
  name: 'docPageLines',
  // Ahead of the default Enter (split block).
  priority: 200,
  // The editor passes both, translated (doc-editor.tsx); empty here so no English default leaks.
  addOptions: () => ({ title: '', body: '' }),
  addKeyboardShortcuts() {
    return {
      // Tab in the title goes to the first line under it, as a form moves to its next field. Out of
      // the title Tab is left alone: a list indents, and elsewhere focus leaves the doc (no trap).
      Tab: ({ editor }) => {
        const { state } = editor;
        const { selection, doc } = state;
        const first = doc.firstChild;
        if (!isTitle(first) || selection.$from.index(0) !== 0 || selection.$to.index(0) !== 0) return false;
        let tr = state.tr;
        // A doc that is only its title gets the empty line to go to.
        if (doc.childCount === 1) tr = tr.insert(first.nodeSize, state.schema.nodes.paragraph!.create());
        editor.view.dispatch(tr.setSelection(TextSelection.near(tr.doc.resolve(first.nodeSize + 1))).scrollIntoView());
        return true;
      },
      // Shift+Tab at the start of the line under the title goes back to the title's end.
      'Shift-Tab': ({ editor }) => {
        const { state } = editor;
        const { selection, doc } = state;
        const first = doc.firstChild;
        if (!isTitle(first) || !selection.empty || selection.from !== first.nodeSize + 1) return false;
        editor.view.dispatch(state.tr.setSelection(TextSelection.create(doc, first.nodeSize - 1)).scrollIntoView());
        return true;
      },
      // Enter at the end of the title moves into the empty "Start typing" line, not above it.
      Enter: ({ editor }) => {
        const { state } = editor;
        const { selection, doc } = state;
        const first = doc.firstChild;
        if (!selection.empty || !first || first.type.name !== 'heading' || first.attrs.level !== 1) return false;
        if (selection.from !== first.nodeSize - 1) return false;
        const next = doc.childCount > 1 ? doc.child(1) : null;
        if (!next || next.type.name !== 'paragraph' || next.content.size) return false;
        editor.view.dispatch(state.tr.setSelection(TextSelection.create(doc, first.nodeSize + 1)).scrollIntoView());
        return true;
      },
    };
  },
  addProseMirrorPlugins() {
    const { title, body } = this.options;
    return [
      new Plugin({
        key,
        props: {
          // Only while the text can be written: a reader sees no "Title" over a doc without one.
          decorations: (state) =>
            this.editor.isEditable ? DecorationSet.create(state.doc, pageLineDecorations(state.doc, title, body)) : DecorationSet.empty,
        },
      }),
    ];
  },
});
