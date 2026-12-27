'use client';

import { type Editor } from '@tiptap/react';
import { useEffect, useState } from 'react';

import { useTranslations } from '../../i18n';
import { Tabs, TabsList, TabsTrigger } from '../../primitives/tabs';

/** Viewing reads a doc (a click opens a link), Editing changes it. */
export type DocMode = 'editing' | 'viewing';

/**
 * A character a person types. A key with ⌘, Ctrl or Alt is a shortcut (⌘1 picks a browser tab), not
 * text, and Space scrolls a page being read.
 */
function typesText(event: KeyboardEvent): boolean {
  return event.key.length === 1 && event.key !== ' ' && !event.metaKey && !event.ctrlKey && !event.altKey && !event.isComposing;
}

/** The editor range the page's selection covers, or null when it is not in the editor. */
function domSelection(editor: Editor): { from: number; to: number } | null {
  const selection = window.getSelection();
  const { anchorNode, focusNode } = selection ?? {};
  if (!selection || !anchorNode || !focusNode || !editor.view.dom.contains(anchorNode)) return null;
  try {
    const a = editor.view.posAtDOM(anchorNode, selection.anchorOffset);
    const b = editor.view.posAtDOM(focusNode, selection.focusOffset);
    return { from: Math.min(a, b), to: Math.max(a, b) };
  } catch {
    return null;
  }
}

/**
 * Sets the editor editable or not without its `update` event (no edit happened), then an empty
 * transaction tells its node views (`safeNodeView`), so their controls follow the mode.
 */
function setEditable(editor: Editor, editable: boolean) {
  editor.setEditable(editable, false);
  editor.view.dispatch(editor.state.tr.setMeta('addToHistory', false));
}

/**
 * The mode of a doc a person may edit: it sets the editor editable in
 * Editing only. Viewing, a character typed with the selection in the doc
 * switches to Editing and lands there, so editing starts by typing. Without
 * `canEdit` the doc stays in Viewing.
 */
export function useDocMode(
  editor: Editor | null,
  canEdit: boolean,
  initial: DocMode,
): [DocMode, (mode: DocMode) => void] {
  const [chosen, setMode] = useState<DocMode>(initial);
  const mode = canEdit ? chosen : 'viewing';
  useEffect(() => {
    if (editor && !editor.isDestroyed) setEditable(editor, mode === 'editing');
  }, [editor, mode]);
  useEffect(() => {
    if (!editor || !canEdit || mode === 'editing') return;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !typesText(event) || editor.isDestroyed) return;
      // Typing in a field (find, a tab's name) is that field's.
      if (event.target instanceof Element && event.target.closest('input, textarea, select, [contenteditable="true"]')) return;
      const range = domSelection(editor);
      if (!range) return;
      event.preventDefault();
      setEditable(editor, true);
      setMode('editing');
      editor.chain().focus().setTextSelection(range).insertContent(event.key).run();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [editor, canEdit, mode]);
  return [mode, setMode];
}

/** Viewing or Editing, for a doc a person may edit. A read-only doc shows none. */
export function DocModeToggle({ mode, onMode }: { mode: DocMode; onMode: (mode: DocMode) => void }) {
  const t = useTranslations('artifacts.docPage');
  return (
    <Tabs value={mode} onValueChange={(value) => onMode(value === 'editing' ? 'editing' : 'viewing')}>
      <TabsList size="sm">
        <TabsTrigger value="viewing">{t('viewing')}</TabsTrigger>
        <TabsTrigger value="editing">{t('editing')}</TabsTrigger>
      </TabsList>
    </Tabs>
  );
}
