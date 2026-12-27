/**
 * Files from this computer that go out with the next prompt.
 *
 * The session's agent runs in a cloud sandbox and cannot open a path on the
 * person's computer. The TUI runs there, so it uploads the file itself through
 * the workspace's prompt attachments (`usePromptAttachments`, the web
 * composer's upload) and the prompt carries file parts: the sandbox gets the
 * file, and the model sees an image or a PDF directly. The path stays in the
 * text, so a session with this computer linked can also use the real file.
 *
 * Three ways in, one draft:
 *  - a paste or a drag of a path: the file is read AT ONCE and its upload
 *    starts. macOS deletes a screenshot thumbnail's temp file seconds later.
 *  - Ctrl+V with an image on the clipboard: `[Image #n]` lands in the draft.
 *  - a path typed by hand: found and read when the prompt is sent.
 * A pasted path or `[Image #n]` deleted from the draft is not sent.
 */

import type { SessionPromptPart } from '@kortix/sdk';
import { usePromptAttachments } from '@kortix/sdk/react';
import { useCallback, useMemo, useRef } from 'react';

import { findLocalPaths, readClipboardImage, readLocalFile } from '../../../lib/local-files.ts';

interface Captured {
  /** The upload in the attachment controller. */
  id: string;
  /** Absolute path, for a path capture. */
  path?: string;
}

export interface LocalAttachments {
  /** What is attached now, for the row above the input. */
  readonly items: readonly { id: string; filename: string; size: number; status: string }[];
  /** A paste landed in the draft: attach every file path in it now. */
  capture(pasted: string): void;
  /** The clipboard image, attached. Resolves the `[Image #n]` text to insert, or null. */
  pasteImage(): Promise<string | null>;
  /**
   * The file parts for a prompt with `text`, once every upload is ready. Paths
   * typed by hand are read now. Throws a sentence a toast can show.
   */
  take(text: string): Promise<SessionPromptPart[]>;
  /** Drop everything (the draft was cleared). */
  clear(): void;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function useLocalAttachments(
  projectId: string | null | undefined,
  onToast?: (message: string, kind?: 'info' | 'error') => void,
): LocalAttachments {
  const uploads = usePromptAttachments(projectId);
  const uploadsRef = useRef(uploads);
  uploadsRef.current = uploads;
  /** Draft text (a path as pasted, or `[Image #n]`) → its upload. */
  const captured = useRef(new Map<string, Captured>());
  const images = useRef(0);

  const add = useCallback(
    (file: File, key: string, path?: string): boolean => {
      try {
        const id = uploadsRef.current.add(file);
        captured.current.set(key, { id, path });
        return true;
      } catch (error) {
        onToast?.(`Could not attach ${file.name}: ${errorText(error)}.`, 'error');
        return false;
      }
    },
    [onToast],
  );

  const capture = useCallback(
    (pasted: string) => {
      for (const match of findLocalPaths(pasted)) {
        if (captured.current.has(match.raw)) continue;
        try {
          add(readLocalFile(match.path), match.raw, match.path);
        } catch (error) {
          onToast?.(`Could not attach ${match.path}: ${errorText(error)}.`, 'error');
        }
      }
    },
    [add, onToast],
  );

  const pasteImage = useCallback(async () => {
    const bytes = await readClipboardImage();
    if (!bytes) return null;
    images.current += 1;
    const token = `[Image #${images.current}]`;
    const file = new File([bytes], `clipboard-image-${images.current}.png`, { type: 'image/png' });
    return add(file, token) ? token : null;
  }, [add]);

  const clear = useCallback(() => {
    for (const { id } of captured.current.values()) void uploadsRef.current.remove(id);
    captured.current.clear();
    images.current = 0;
  }, []);

  const take = useCallback(
    async (text: string): Promise<SessionPromptPart[]> => {
      const controller = uploadsRef.current;
      const ids: string[] = [];
      const sentPaths = new Set<string>();
      for (const [key, entry] of captured.current) {
        if (text.includes(key) && !(entry.path && sentPaths.has(entry.path))) {
          ids.push(entry.id);
          if (entry.path) sentPaths.add(entry.path);
        } else {
          void controller.remove(entry.id);
        }
      }
      captured.current.clear();
      images.current = 0;
      for (const match of findLocalPaths(text)) {
        if (sentPaths.has(match.path)) continue;
        sentPaths.add(match.path);
        try {
          ids.push(controller.add(readLocalFile(match.path)));
        } catch (error) {
          for (const id of ids) void controller.remove(id);
          throw new Error(`Could not attach ${match.path}: ${errorText(error)}`);
        }
      }
      if (ids.length === 0) return [];
      controller.submit(ids);
      try {
        return await controller.whenReady(ids);
      } catch (error) {
        throw new Error(`An attachment did not upload: ${errorText(error)}`);
      }
    },
    [],
  );

  const items = useMemo(
    () =>
      uploads.attachments.map((item) => ({
        id: item.id,
        filename: item.filename,
        size: item.size,
        status: item.status,
      })),
    [uploads.attachments],
  );

  return useMemo(() => ({ items, capture, pasteImage, take, clear }), [items, capture, pasteImage, take, clear]);
}
