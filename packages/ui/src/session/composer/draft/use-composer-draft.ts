'use client';

import { completeHomeComposerFocus, registerHomeComposerEditor } from './home-composer-focus-handoff';

import type { PastedContent } from '@kortix/shared';
import type { JSONContent } from '@tiptap/core';
import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef } from 'react';

import { useUiViewerId } from '../../../providers/ui-provider';

import type { ComposerEditorHandle } from '../editor/composer-editor';
import { useLatestRef } from '../hooks/use-latest-ref';
import type { AttachedFile } from '../types';
import {
  type DraftScope,
  type StoredDraft,
  type StoredPaste,
  type StoredUpload,
  draftScopeKey,
  serializeDraft,
  shouldRestoreDraft,
} from './composer-draft';
import { clearDraft, readDraft, writeDraft } from './composer-draft-store';

/**
 * How long after the last keystroke the draft is written. Long enough that a
 * fast typist produces one write per pause rather than one per character,
 * short enough that a crash loses at most this much typing.
 */
const SAVE_DEBOUNCE_MS = 400;

const NO_QUOTES: readonly string[] = [];
const NO_PASTES: readonly PastedContent[] = [];
const NO_UPLOADS: readonly StoredUpload[] = [];
const NO_STORED_PASTES: readonly StoredPaste[] = [];

/** A composer's sendable content, compared to tell a sent message from a new draft. */
function sentKey(doc: JSONContent, quotes: readonly string[], pastes: readonly PastedContent[]): string {
  return JSON.stringify([doc, quotes, pastes]);
}

export interface UseComposerDraftInput {
  active?: boolean;
  /** Move the remaining home draft into the created session on unmount. */
  handoffScope?: RefObject<DraftScope | null>;
  /** Omitted or null → the composer persists nothing (marketing demo, tests). */
  scope: DraftScope | null | undefined;
  editorRef: RefObject<ComposerEditorHandle | null>;
  /** The editor element exists, so the handle's methods are safe to call. */
  editorReady: boolean;
  attachedFiles: readonly AttachedFile[];
  /**
   * The reply quotes in the card above the input, in order. Saved with the
   * document; a change to the list schedules a save on its own, because a
   * quote can arrive with no keystroke after it.
   */
  quotes?: readonly string[];
  /** The pasted-text tiles, in order. Saved and scheduled like `quotes`. */
  pastes?: readonly PastedContent[];
  /**
   * The tray's finished uploads (`finishedDraftUploads`). Saved and scheduled
   * like `quotes`, keyed by their handles: an upload finishing is a change, a
   * progress tick is not.
   */
  uploads?: readonly StoredUpload[];
  /** The pastes the draft names and does not hold. Saved and scheduled like `uploads`. */
  storedPastes?: readonly StoredPaste[];
  /** An explicit prefill outranks a stored draft — see `shouldRestoreDraft`. */
  hasPrefill: boolean;
  /** Called once, with the validated draft, when it is this draft's turn. */
  onRestore: (draft: StoredDraft) => void;
}

export type DraftDocInput = JSONContent | (() => JSONContent);

function resolveDraftDoc(doc: DraftDocInput): JSONContent {
  return typeof doc === 'function' ? doc() : doc;
}

export interface UseComposerDraftResult {
  /** Wire straight to `ComposerEditor`'s `onDocChange` / `onDocChangeLazy`. */
  handleDocChange: (doc: DraftDocInput, isEmpty: boolean) => void;
  /**
   * A send left that keeps its text on screen until the host accepts it. The
   * draft stays stored, but the home handoff does not carry it over.
   */
  sendStarted: () => void;
  /** Call on a SUCCESSFUL send. Never on a refusal — those keep the text. */
  clearSavedDraft: () => void;
  /** The host refused the send: what is on screen is a draft again. */
  sendRefused: () => void;
}

/**
 * Persist and restore the unsent composer draft.
 *
 * The save path never touches React state. `handleDocChange` is called from
 * `ComposerEditor.onDocChange` on every keystroke; all it does is stash the
 * snapshot in a ref and reset a timer. That is deliberate — the composer is
 * render-silent while typing (`editor/composer-editor.tsx`'s `onEmptyChange`
 * contract) and lifting the document into state would defeat it.
 */
export function useComposerDraft({
  active = true,
  handoffScope,
  scope,
  editorRef,
  editorReady,
  attachedFiles,
  quotes = NO_QUOTES,
  pastes = NO_PASTES,
  uploads = NO_UPLOADS,
  storedPastes = NO_STORED_PASTES,
  hasPrefill,
  onRestore,
}: UseComposerDraftInput): UseComposerDraftResult {
  useLayoutEffect(() => {
    if (scope?.kind !== 'project' || !editorReady) return;
    registerHomeComposerEditor(editorRef.current);
    return () => registerHomeComposerEditor(null);
  }, [scope, editorReady, editorRef]);
  const viewerId = useUiViewerId();
  const userId = viewerId ?? '';
  const enabled = !!scope && !!userId;

  // Everything the debounced writer reads, held in refs so the timer callback
  // is created once and always sees current values. Synced in effects, never
  // mutated during render.
  const scopeRef = useLatestRef(scope);
  const userIdRef = useLatestRef(userId);
  const filesRef = useLatestRef(attachedFiles);
  const quotesRef = useRef(quotes);
  const pastesRef = useRef(pastes);
  const uploadsRef = useRef(uploads);
  const storedPastesRef = useRef(storedPastes);
  const uploadsKey = [
    ...uploads.map((upload) => upload.attachment_id),
    ...storedPastes.map((paste) => `${paste.id}:${paste.upload?.attachment_id ?? ''}`),
  ].join(',');
  const uploadsKeyRef = useRef(uploadsKey);
  const pendingRef = useRef<{ doc: DraftDocInput; isEmpty: boolean } | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const restoredKeyRef = useRef<string | null>(null);
  const activeRef = useRef(active);
  /**
   * What the last send left on screen (`clearOnSend={false}`, project home):
   * `sentKey` of its document, quotes and tiles. That is sent, not a draft: an
   * attachment released or finishing after Send must not save it again, or
   * the home handoff carries it into the new session's composer. The first
   * change to any of them (typing, clearing, a new quote) or a refused send
   * ends it.
   */
  const sentRef = useRef<string | null>(null);
  const submittedRef = useRef(false);
  /**
   * `sentKey` of a send the host has not answered yet. The session page can
   * replace project home before the send settles, when the editor is gone and
   * nobody can tell the sent text from a draft: the handoff reads this instead.
   */
  const sendingRef = useRef<string | null>(null);

  /**
   * Write whatever is pending, now.
   *
   * Reads emptiness from the SNAPSHOT, never from `editorRef.current.isEmpty()`:
   * this also runs from the unmount cleanup, and React tears down child effects
   * before parent ones, so by then `ComposerEditor` has already destroyed its
   * TipTap instance. The snapshot's `isEmpty` was read off the live editor in
   * the same tick as its document — see `createUpdateHandler`.
   */
  const flush = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    const activeScope = scopeRef.current;
    const pending = pendingRef.current;
    if (!activeScope || !userIdRef.current || !pending) return;
    pendingRef.current = null;
    const resolvedDoc = resolveDraftDoc(pending.doc);
    writeDraft(
      activeScope,
      serializeDraft({
        doc: resolvedDoc,
        documentIsEmpty: pending.isEmpty,
        files: filesRef.current,
        quotes: quotesRef.current,
        pastes: pastesRef.current,
        uploads: uploadsRef.current,
        storedPastes: storedPastesRef.current,
        userId: userIdRef.current,
      }),
    );
  }, [filesRef, scopeRef, userIdRef]);

  useLayoutEffect(() => {
    // Flush before the replacement composer's passive restore effect runs.
    activeRef.current = active;
    if (!active) flush();
    const source = scopeRef.current;
    const ownerId = userIdRef.current;
    return () => {
      flush();
      const target = handoffScope?.current;
      if (target && source && ownerId) {
        const draft = sendingRef.current === null ? readDraft(source, ownerId) : null;
        if (draft) writeDraft(target, draft);
        clearDraft(source);
      }
      activeRef.current = false;
    };
  }, [active, flush, handoffScope, scopeRef, userIdRef]);

  const scheduleSave = useCallback(
    (doc: DraftDocInput, isEmpty: boolean) => {
      if (!activeRef.current || !scopeRef.current || !userIdRef.current) return;
      // Guard `sentKey` (JSON.stringify) behind `sentRef.current !== null`:
      // during normal typing `sentRef.current` is null, so keystrokes never run
      // synchronous JSON serialization or ProseMirror `toJSON()`.
      if (sentRef.current !== null) {
        const resolved = resolveDraftDoc(doc);
        if (sentRef.current === sentKey(resolved, quotesRef.current, pastesRef.current)) return;
        sentRef.current = null;
        pendingRef.current = { doc: resolved, isEmpty };
      } else {
        pendingRef.current = { doc, isEmpty };
      }
      if (timerRef.current !== null) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(flush, SAVE_DEBOUNCE_MS);
    },
    [flush, scopeRef, userIdRef],
  );

  const handleDocChange = useCallback(
    (doc: DraftDocInput, isEmpty: boolean) => {
      submittedRef.current = false;
      if (
        sendingRef.current !== null &&
        sendingRef.current !== sentKey(resolveDraftDoc(doc), quotesRef.current, pastesRef.current)
      ) {
        sendingRef.current = null;
      }
      scheduleSave(doc, isEmpty);
    },
    [scheduleSave],
  );

  /**
   * A quote list, tile row or finished-upload change is a draft change. The snapshot is the live editor's
   * document, read now, the same pair `handleDocChange` would receive.
   * Skipped while the list is unchanged, so the mount itself never writes: an
   * empty first snapshot would overwrite the stored draft before it restores.
   */
  useEffect(() => {
    uploadsRef.current = uploads;
    storedPastesRef.current = storedPastes;
    if (
      quotesRef.current === quotes &&
      pastesRef.current === pastes &&
      uploadsKeyRef.current === uploadsKey
    )
      return;
    quotesRef.current = quotes;
    pastesRef.current = pastes;
    uploadsKeyRef.current = uploadsKey;
    const editor = editorRef.current;
    if (!editorReady || !editor) return;
    const doc = editor.getDocument();
    if (!doc) return;
    if (sentRef.current !== null && sentRef.current === sentKey(doc, quotesRef.current, pastesRef.current)) return;
    // Accessory cleanup must not persist text retained on screen after Send.
    scheduleSave(
      submittedRef.current ? { type: 'doc', content: [{ type: 'paragraph' }] } : doc,
      submittedRef.current || editor.isEmpty(),
    );
  }, [quotes, pastes, uploads, storedPastes, uploadsKey, editorReady, editorRef, scheduleSave]);

  const sendStarted = useCallback(() => {
    const doc = editorRef.current?.getDocument();
    sendingRef.current = doc ? sentKey(doc, quotesRef.current, pastesRef.current) : null;
  }, [editorRef]);

  const clearSavedDraft = useCallback(() => {
    submittedRef.current = true;
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    pendingRef.current = null;
    sendingRef.current = null;
    const editor = editorRef.current;
    sentRef.current =
      editor && !editor.isEmpty()
        ? sentKey(editor.getDocument(), quotesRef.current, pastesRef.current)
        : null;
    const activeScope = scopeRef.current;
    if (activeRef.current && activeScope) clearDraft(activeScope);
  }, [editorRef, scopeRef]);

  /**
   * Flush on every way a page can go away without unmounting cleanly.
   *
   * `beforeunload` is deliberately absent: iOS Safari does not fire it
   * reliably, and `pagehide` covers the same transition on every browser.
   */
  useEffect(() => {
    if (!enabled) return;
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') flush();
    };
    const onPageHide = () => flush();
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pagehide', onPageHide);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('pagehide', onPageHide);
      flush();
    };
  }, [enabled, flush]);

  /**
   * Restore, at most once per scope key. `restoredKeyRef` is what makes a
   * remount (tab switch, panel toggle) not ghost a draft back into an editor
   * the user deliberately emptied.
   *
   * Once per EDITOR, too: a session view kept mounted behind another one
   * (KRTX-5860) is hidden by an `<Activity>`, which destroys its editor, and
   * shown again with a new, empty one. The draft was saved when it hid, so the
   * new editor gets it back the way a remount does.
   */
  useEffect(() => {
    if (!editorReady) restoredKeyRef.current = null;
    if (!scope || !userId) return;
    const key = draftScopeKey(scope);
    if (
      !shouldRestoreDraft({
        active,
        editorReady,
        editorIsEmpty: editorRef.current?.isEmpty() ?? true,
        hasPrefill,
        alreadyRestored: restoredKeyRef.current === key,
      })
    ) {
      if (active && editorReady && editorRef.current) completeHomeComposerFocus(scope, editorRef.current);
      return;
    }
    restoredKeyRef.current = key;
    const stored = readDraft(scope, userId);
    if (stored) onRestore(stored);
    if (editorRef.current) completeHomeComposerFocus(scope, editorRef.current);
  }, [active, scope, userId, editorReady, hasPrefill, editorRef, onRestore]);

  const sendRefused = useCallback(() => {
    submittedRef.current = false;
    sentRef.current = null;
    sendingRef.current = null;
  }, []);

  return { handleDocChange, sendStarted, clearSavedDraft, sendRefused };
}
