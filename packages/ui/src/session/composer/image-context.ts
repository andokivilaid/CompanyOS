'use client';

import type { JSONContent } from '@tiptap/core';
import { createContext } from 'react';

/** A picture a person hands to the message box from its menu. */
export interface ContextImage {
  name: string;
  /** Its file on an agent's computer. Null: it has none (a pasted picture). */
  path: string | null;
  /** The file is on the computer of another session than the open one. */
  foreign?: boolean;
  read: () => Promise<Blob>;
}

/** A message box that takes pictures. */
export interface ContextBox {
  element: () => Element | null;
  accepts: (image: ContextImage) => boolean;
  add: (image: ContextImage) => void;
}

const boxes = new Set<ContextBox>();

/** A mounted message box offers itself. Returns its removal. */
export function offerContextBox(box: ContextBox): () => void {
  boxes.add(box);
  return () => void boxes.delete(box);
}

/**
 * The message box a picture at `anchor` goes to: the nearest one, so a picture
 * in the side panel's chat goes to that chat's box and not to the page's. Null:
 * no box here takes it, or the picture is already in one.
 */
export function contextBoxFor(anchor: Element | null, image: ContextImage): ContextBox | null {
  const shown = [...boxes].filter((box) => box.element()?.isConnected);
  if (!anchor || shown.some((box) => box.element()!.contains(anchor))) return null;
  for (let area: Element | null = anchor; area; area = area.parentElement) {
    const near = shown.filter((box) => area!.contains(box.element()));
    if (near.length > 0) return near.findLast((box) => box.accepts(image)) ?? null;
  }
  return null;
}

const isFileChip = (node: JSONContent, path: string) => node.type === 'mention' && node.attrs?.kind === 'file' && node.attrs.label === path;

/** The draft already names the file. */
export const hasFileChip = (doc: JSONContent | undefined, path: string): boolean =>
  !!doc && (isFileChip(doc, path) || (doc.content ?? []).some((child) => hasFileChip(child, path)));

/** The draft without the chips that name the file (its bytes could not be read). */
export const withoutFileChip = (doc: JSONContent, path: string): JSONContent =>
  doc.content ? { ...doc, content: doc.content.filter((child) => !isFileChip(child, path)).map((child) => withoutFileChip(child, path)) } : doc;

/** Around what a full-screen viewer draws: where in the page it was opened from, and how to leave it. */
export const ViewerOriginContext = createContext<{ anchor: () => Element | null; close: () => void } | null>(null);
