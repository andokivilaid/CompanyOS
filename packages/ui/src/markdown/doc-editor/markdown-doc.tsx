'use client';

import { ARTIFACT_DOC_CSS } from '@kortix/shared/artifact-doc';
import { EditorContent, useEditor } from '@tiptap/react';
import { useEffect, useRef, useState } from 'react';

import { resolveOpenablePath } from '../../internal/components/clickable-path';
import { useFilePreview } from '../../internal/stores/file-preview-store';
import { documentFileLinkPath } from '../file-links';
import { MarkdownFrontmatterCard, parseFrontmatter, splitFrontmatter } from '../markdown-frontmatter';
import { docExtensions } from './doc-extensions';
import { openInNewTab } from './doc-links';
import { DocMenus } from './doc-menus';
import { DocModeToggle, useDocMode } from './doc-mode';
import { htmlToMarkdown, markdownToHtml } from './markdown';

/**
 * A Markdown file read and edited as a doc: the doc artifacts' editor
 * (`docExtensions`, `DocMenus`, `ARTIFACT_DOC_CSS`), its Viewing / Editing
 * mode and its links. The host loads and saves the file: `onChange` gets the
 * whole file on every edit, and without it the file only reads. A link to a
 * workspace file (relative to `documentPath`) opens that file in the preview,
 * as the light renderer's file links do; any other link opens a new tab.
 *
 * A file opened and saved unchanged stays byte for byte the same: a leading
 * frontmatter block shows as a card and rides along untouched, and a body the
 * editor writes back as it loaded keeps its source text. A `value` the editor
 * did not write (a save's read-back, an agent's write) loads in its place.
 */
export function MarkdownDoc({
  value,
  documentPath,
  onChange,
}: {
  value: string;
  /** The file's path: its relative links resolve against its directory. */
  documentPath?: string;
  onChange?: (next: string) => void;
}) {
  const { head, body } = splitFrontmatter(value);
  const meta = head ? parseFrontmatter(head).frontmatter : null;
  const { openPreview } = useFilePreview();
  const latest = useRef({ head, onChange, documentPath, openPreview });
  useEffect(() => {
    latest.current = { head, onChange, documentPath, openPreview };
  });
  const [openLink] = useState(() => (href: string) => {
    const { documentPath: at } = latest.current;
    const path = at ? documentFileLinkPath(href, at) : null;
    const openable = path && resolveOpenablePath(path);
    if (openable) latest.current.openPreview(openable);
    else openInNewTab(href);
  });
  // The body the editor last loaded or wrote (null: none yet). A `value` with another body came from outside.
  const written = useRef<string | null>(null);
  // The body as loaded, and what the editor writes it back as.
  const loaded = useRef<{ source: string; saved: string | null }>({ source: '', saved: null });
  const loading = useRef(false);

  const editor = useEditor({
    immediatelyRender: false,
    editable: false,
    // No placeholder: a file has no `/` block menu to name.
    extensions: docExtensions({ placeholder: () => '', openLink }),
    onUpdate: ({ editor: e }) => {
      // Only a person's edit writes: never a load, nor the editor's own fix-ups on it.
      if (loading.current || !e.isEditable) return;
      const saved = htmlToMarkdown(e.getHTML());
      const next = saved === loaded.current.saved ? loaded.current.source : saved;
      written.current = next;
      latest.current.onChange?.(latest.current.head + next);
    },
  });

  // The text loads here, in the browser (the Markdown parser needs the DOM), and once per new
  // body, never per render. Loading is no step to undo. Just after React's commit: the doc's
  // React node views (code, media) render with flushSync, which React refuses inside an effect.
  useEffect(() => {
    if (!editor || body === written.current) return;
    written.current = body;
    queueMicrotask(() => {
      if (editor.isDestroyed) return;
      loading.current = true;
      editor.chain().setMeta('addToHistory', false).setContent(markdownToHtml(body), { emitUpdate: false }).run();
      loading.current = false;
      loaded.current = { source: body, saved: htmlToMarkdown(editor.getHTML()) };
    });
  }, [editor, body]);

  // An empty file opens to write in; any other opens to read.
  const [mode, setMode] = useDocMode(editor, !!onChange, body.trim() ? 'viewing' : 'editing');

  return (
    <div className="relative">
      <style>{ARTIFACT_DOC_CSS}</style>
      {onChange ? (
        // Over the doc's top margin, pinned while the file scrolls, as on the doc page.
        <div className="sticky top-0 z-10 h-0">
          <div className="bg-background absolute top-3 right-3 rounded-lg">
            <DocModeToggle mode={mode} onMode={setMode} />
          </div>
        </div>
      ) : null}
      <div className="kx-doc">
        {meta ? <MarkdownFrontmatterCard data={meta} /> : null}
        {editor ? (
          <>
            {mode === 'editing' ? <DocMenus editor={editor} openLink={openLink} /> : null}
            <EditorContent editor={editor} />
          </>
        ) : null}
      </div>
    </div>
  );
}
