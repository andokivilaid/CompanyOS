/**
 * The one input: a textarea that sends prompts and runs `/` commands.
 *
 * Both the open session's composer and the empty-session draft render this,
 * so typing `/sessions` behaves the same with or without a session. It owns
 * the buffer, the slash menu and the Esc ×3 stop counter. It owns no session
 * state: the host says what a prompt and a command do.
 *
 * ── Keys ──
 *  Enter        send; with the menu open, run the typed or selected command
 *  Ctrl+J       newline (portable). Alt+Enter; Shift+Enter under kitty.
 *  ↑ ↓ / ^P ^N  move the menu selection (only while the menu is open)
 *  ↑ ↓          menu closed: walk this session's earlier prompts, OpenCode's
 *               rules (`lib/prompt-history.ts`): ↑ recalls only from the start
 *               of the text, ↓ only from its end, and the unsent draft comes
 *               back. Commands are not recalled.
 *  Tab          complete the selected command (only while the menu is open)
 *  Esc          clear the draft / close the menu; empty and busy: ×3 stops
 *  Ctrl+V       attach the clipboard image as `[Image #n]` (with `attachments`)
 *
 * A paste of 3+ lines or 150+ characters shows as `[Pasted ~N lines]` and
 * goes out in full on send (`lib/pasted-text.ts`, OpenCode's rule).
 *
 * With `attachments`, a pasted or dragged file path is read and uploaded at
 * once, and the files ride on the prompt (`use-local-attachments.ts`).
 *
 * The menu opens while the draft is exactly one `/word` on one line. The `/`
 * stays in the buffer — the input IS the filter — which is why the global
 * handler must stand down for Tab, Ctrl+P and Ctrl+N while `menuOpen` is
 * reported (`app-keys.ts`).
 */

import type { KeyEvent, TextareaRenderable } from '@opentui/core';
import { useKeyboard, useRenderer } from '@opentui/react';
import { editInEditor } from '../../../lib/editor.ts';
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  type CommandContext,
  type MenuEntry,
  type RuntimeCommand,
  findCommand,
  menuEntries,
  parseSlash,
} from '../../../commands/registry.ts';
import { composerRows } from '../../../lib/composer-text.ts';
import { createHistoryCursor, historyEntries } from '../../../lib/prompt-history.ts';
import { collapsesPaste, expandPastes, pasteToken } from '../../../lib/pasted-text.ts';
import { findLocalPaths } from '../../../lib/local-files.ts';
import { theme } from '../../../theme.ts';
import type { LocalAttachments } from './use-local-attachments.ts';
import { ESC_IDLE, type EscCounter, countEscape, escStopHint } from './esc-stop.ts';
import { isLinefeedNewline, matchesComposerBinding } from './keys.ts';
import { MentionMenu, SlashMenu, entryLabel, mentionMenuHeight, slashMenuHeight } from './slash-menu.tsx';
import { insertMention, mentionAt } from './mentions.ts';

/** What the input tells its host about its height, so the transcript can fit. */
export interface PromptInputMetrics {
  /** Text rows the textarea needs (1–6). */
  rows: number;
  /** Rows drawn above the box: the slash menu or the argument hint. */
  aboveRows: number;
  /** The slash menu is open: the app must leave Tab, Ctrl+P and Ctrl+N alone. */
  menuOpen: boolean;
  /** No text in the input. */
  empty?: boolean;
  /** Rows drawn under the input box (the subagent list). */
  belowRows?: number;
}

export interface PromptInputProps {
  focused: boolean;
  width: number;
  placeholder: string;
  context: CommandContext;
  /** The project's own runtime commands (`session.commands`). */
  runtimeCommands?: readonly RuntimeCommand[];
  /** A turn is running: Esc ×3 on an empty input stops it. */
  busy: boolean;
  /** The draft goes out as a prompt. The input has already cleared itself. */
  onSubmit(text: string): void;
  /** A slash command, with whatever followed its name. Only available ones arrive. */
  onCommand(entry: MenuEntry, args: string): void;
  onStop?(): void;
  onToast?(message: string, kind?: 'info' | 'error'): void;
  /** Host keys that run before the input's own (the Alt pickers). True = handled. */
  onKey?(key: KeyEvent): boolean;
  onMetrics?(metrics: PromptInputMetrics): void;
  /** The last user prompt in this session, including reopened history. */
  lastPrompt?: string;
  /** Every user prompt in this session, oldest first: what ↑ walks. Wins over `lastPrompt`. */
  promptHistory?: readonly string[];
  /** The draft as it changes. */
  onDraft?(text: string): void;
  /** Replace the draft. A new `seq` applies it again (e.g. `/rename ` prefill). */
  seed?: { text: string; seq: number } | null;
  /** Text added at the cursor once per `seq` (`/shown` → Tab). The draft stays. */
  insert?: { text: string; seq: number } | null;
  /** Drawn under the box: the tray. */
  footer?: ReactNode;
  /** A click on the input: the host gives it the keyboard (a click never moves focus by itself). */
  onActivate?(): void;
  /**
   * The session's files that match a query, best first: `@` opens a picker
   * over them (`mentions.ts`). Absent (no session yet): `@` is plain text.
   */
  searchFiles?(query: string): Promise<readonly string[]>;
  /** Files from this computer for the next prompt. The host sends `take(text)`'s parts. */
  attachments?: LocalAttachments;
}

/** `⎘ Screenshot.png · report.pdf (uploading)`: one row, or null with nothing attached. */
export function attachmentsLine(items: LocalAttachments['items'], width: number): string | null {
  if (items.length === 0) return null;
  const names = items.map((item) =>
    item.status === 'error' ? `${item.filename} (failed)` : item.status === 'ready' ? item.filename : `${item.filename} (uploading)`,
  );
  const line = ` ⎘ ${names.join(' · ')}`;
  return line.length > width ? `${line.slice(0, Math.max(width - 1, 0))}…` : line;
}

/** A word that looks like a command name: `/deploy`, not `/etc/hosts`. */
const COMMAND_WORD = /^[a-z][a-z0-9_-]*$/i;

/** The query the menu filters by, or null when the draft does not open it. */
export function menuQuery(draft: string): string | null {
  const match = /^\/([^\s/]*)$/.exec(draft);
  return match ? (match[1] ?? '') : null;
}

/**
 * What Enter does with `text`. Pure, so every branch is asserted directly.
 *
 * - a known command (by name or alias) → run it, unless it cannot run here;
 * - a project runtime command → run it;
 * - `/word` that names nothing → refuse, keep the draft (a typo must not go to
 *   the model as a prompt);
 * - anything else, including `/etc/hosts is broken` → a prompt.
 */
export type SubmitDecision =
  | { kind: 'empty' }
  | { kind: 'prompt'; text: string }
  | { kind: 'command'; entry: MenuEntry; args: string }
  | { kind: 'refuse'; message: string };

export function decideSubmit(
  text: string,
  context: CommandContext,
  runtime: readonly RuntimeCommand[] = [],
): SubmitDecision {
  const trimmed = text.trim();
  if (!trimmed) return { kind: 'empty' };
  const parsed = parseSlash(trimmed);
  if (!parsed || !COMMAND_WORD.test(parsed.name)) return { kind: 'prompt', text: trimmed };
  const spec = findCommand(parsed.name);
  const entries = menuEntries(spec ? spec.name : parsed.name, context, runtime);
  const entry = entries.find((row) =>
    spec ? row.source === 'builtin' && row.name === spec.name : row.name === parsed.name,
  );
  if (!entry) {
    return { kind: 'refuse', message: `Unknown command /${parsed.name}. Type / to list them.` };
  }
  if (entry.unavailable) {
    return { kind: 'refuse', message: `/${entry.name}: ${entry.unavailable}.` };
  }
  return { kind: 'command', entry, args: parsed.args };
}

export function PromptInput({
  focused,
  width,
  placeholder,
  context,
  runtimeCommands = [],
  busy,
  onSubmit,
  onCommand,
  onStop,
  onToast,
  onKey,
  onMetrics,
  onDraft,
  lastPrompt,
  promptHistory,
  seed = null,
  insert = null,
  footer,
  onActivate,
  attachments,
  searchFiles,
}: PromptInputProps) {
  const textareaRef = useRef<TextareaRenderable>(null);
  const [draft, setDraft] = useState('');
  const draftRef = useRef('');
  const [selected, setSelected] = useState(0);
  useEffect(() => onDraft?.(draft), [draft, onDraft]);
  const escRef = useRef<EscCounter>(ESC_IDLE);
  /** `[Pasted ~N lines]` → the text it stands for, until the prompt is sent. */
  const pastes = useRef(new Map<string, string>());
  // What ↑ walks: the session's prompts, then what this input sent that the
  // transcript does not show yet.
  const sentHere = useRef<string[]>([]);
  const [sentCount, setSentCount] = useState(0);
  const recallable = useMemo(() => {
    const session = promptHistory ?? (lastPrompt ? [lastPrompt] : []);
    const recent = session.slice(-20);
    return historyEntries([...session, ...sentHere.current.filter((text) => !recent.includes(text))]);
    // biome-ignore lint/correctness/useExhaustiveDependencies(sentCount): the ref changes with it.
  }, [promptHistory, lastPrompt, sentCount]);
  const history = useRef(createHistoryCursor(recallable));
  useEffect(() => {
    if (!history.current.walking()) history.current.reset(recallable);
  }, [recallable]);
  const remember = useCallback((text: string) => {
    sentHere.current = [...sentHere.current, text].slice(-50);
    history.current.reset([]);
    setSentCount((count) => count + 1);
  }, []);

  const setText = useCallback((value: string) => {
    draftRef.current = value;
    setDraft(value);
    const renderable = textareaRef.current;
    if (renderable && renderable.plainText !== value) {
      renderable.setText(value);
      renderable.cursorOffset = value.length;
    }
  }, []);

  // The input is the keyboard's default owner. When the app says it owns the keys
  // (`focused`) but the renderer's focus is elsewhere (a click focused the transcript, a
  // closed overlay did not hand focus back), the next key takes it back. A global listener
  // runs before the focused element, so the same key lands in the input: no key is lost.
  useEffect(() => {
    if (focused && textareaRef.current && !textareaRef.current.focused) textareaRef.current.focus();
  }, [focused]);
  useKeyboard(() => {
    const textarea = textareaRef.current;
    if (focused && textarea && !textarea.focused && !textarea.isDestroyed) textarea.focus();
  });

  // A seed from the host replaces the draft once per `seq`.
  const seedSeq = seed?.seq;
  // biome-ignore lint/correctness/useExhaustiveDependencies(seed): only a new seq re-applies the seed.
  useEffect(() => {
    if (seed) setText(seed.text);
  }, [seedSeq, setText]);

  // Text lands at the cursor, after a space when it would otherwise glue onto
  // the word before it.
  const insertAtCursor = useCallback(
    (value: string) => {
      const renderable = textareaRef.current;
      if (!renderable) {
        const before = draftRef.current;
        setText(before && !/\s$/.test(before) ? `${before} ${value}` : `${before}${value}`);
        return;
      }
      const before = renderable.plainText.slice(0, renderable.cursorOffset);
      renderable.insertText(before && !/\s$/.test(before) ? ` ${value}` : value);
      draftRef.current = renderable.plainText;
      setDraft(renderable.plainText);
    },
    [setText],
  );

  // An insert lands once per `seq`.
  const insertSeq = insert?.seq;
  // biome-ignore lint/correctness/useExhaustiveDependencies(insert): only a new seq inserts.
  useEffect(() => {
    if (insert) insertAtCursor(insert.text);
  }, [insertSeq, insertAtCursor]);

  const query = menuQuery(draft);
  const entries = useMemo(
    () => (query === null ? [] : menuEntries(query, context, runtimeCommands)),
    [query, context, runtimeCommands],
  );
  const slashOpen = query !== null;

  // `@` files: the word under the cursor, the matches, the highlighted row.
  const [mention, setMention] = useState<{ start: number; query: string } | null>(null);
  const [mentionPaths, setMentionPaths] = useState<readonly string[]>([]);
  const [mentionSearching, setMentionSearching] = useState(false);
  const [mentionSelected, setMentionSelected] = useState(0);
  const mentionSeq = useRef(0);
  const mentionQueryText = mention?.query ?? null;
  useEffect(() => {
    if (mentionQueryText === null || !searchFiles) return;
    const seq = ++mentionSeq.current;
    setMentionSearching(true);
    const timer = setTimeout(() => {
      void searchFiles(mentionQueryText)
        .catch(() => [] as readonly string[])
        .then((paths) => {
          if (seq !== mentionSeq.current) return;
          setMentionPaths(paths.slice(0, 50));
          setMentionSelected(0);
          setMentionSearching(false);
        });
    }, 80);
    return () => clearTimeout(timer);
  }, [mentionQueryText, searchFiles]);
  const mentionOpen = mention !== null && Boolean(searchFiles) && !slashOpen;
  const menuOpen = slashOpen || mentionOpen;

  // A new query starts at the top: the best match is the first row.
  // biome-ignore lint/correctness/useExhaustiveDependencies(query): the query is the trigger.
  useEffect(() => setSelected(0), [query]);

  // `/rename ` with arguments being typed: one line that says what it takes.
  const argHint = useMemo(() => {
    if (menuOpen) return null;
    const parsed = parseSlash(draft);
    if (!parsed || !/\s/.test(draft.trimStart())) return null;
    const spec = findCommand(parsed.name);
    if (!spec) return null;
    const row = menuEntries(spec.name, context, runtimeCommands).find(
      (entry) => entry.source === 'builtin' && entry.name === spec.name,
    );
    return row ? `${entryLabel(row)} · ${row.unavailable ?? row.description}` : null;
  }, [menuOpen, draft, context, runtimeCommands]);

  const textWidth = Math.max(width - 6, 10);
  const rows = composerRows(draft, textWidth);
  const attached = attachmentsLine(attachments?.items ?? [], width);
  const aboveRows =
    (slashOpen ? slashMenuHeight(entries.length) : mentionOpen ? mentionMenuHeight(mentionPaths.length) : argHint ? 1 : 0) +
    (attached ? 1 : 0);
  const empty = draft === '';

  useEffect(() => {
    onMetrics?.({ rows, aboveRows, menuOpen, empty });
  }, [rows, aboveRows, menuOpen, empty, onMetrics]);

  // `/editor` and Ctrl+G: the draft in $VISUAL / $EDITOR, back as the draft.
  const renderer = useRenderer();
  const openEditor = useCallback(() => {
    const before = textareaRef.current?.plainText ?? draftRef.current;
    void editInEditor(before, renderer)
      .then((text) => setText(text))
      .catch((error: unknown) => onToast?.(error instanceof Error ? error.message : String(error), 'error'));
  }, [renderer, onToast]);

  const runEntry = useCallback(
    (entry: MenuEntry, args: string) => {
      if (entry.unavailable) {
        onToast?.(`/${entry.name}: ${entry.unavailable}.`, 'error');
        return;
      }
      if (entry.source === 'builtin' && entry.name === 'editor') {
        // The input owns the draft, so it runs this one itself, in any host.
        setText(args);
        openEditor();
        return;
      }
      setText('');
      onCommand(entry, args);
    },
    [onCommand, onToast, setText, openEditor],
  );

  const submit = useCallback(() => {
    // Read the textarea itself, not the state copy: a paste followed at once by
    // Enter (or `tmux send-keys '/pin' Enter`) reaches here before
    // `onContentChange` has run, and the copy is still empty. Measured: the
    // Enter was dropped and `/pin` sat in the input.
    const text = textareaRef.current?.plainText ?? draftRef.current;
    draftRef.current = text;
    // Menu open: the typed word wins when it names a command exactly; else the
    // highlighted row (only when the menu on screen is this text's menu). No
    // match at all → it is just text.
    const typed = menuQuery(text);
    if (typed !== null) {
      const rows = text === draft ? entries : menuEntries(typed, context, runtimeCommands);
      const exact = findCommand(typed);
      const row = exact
        ? rows.find((entry) => entry.source === 'builtin' && entry.name === exact.name)
        : (rows.find((entry) => entry.name === typed) ?? rows[text === draft ? selected : 0]);
      if (row) return runEntry(row, '');
    }
    const decision = decideSubmit(text, context, runtimeCommands);
    if (decision.kind === 'empty') return;
    if (decision.kind === 'refuse') return void onToast?.(decision.message, 'error');
    if (decision.kind === 'command') return runEntry(decision.entry, decision.args);
    // A collapsed paste goes out in full (`lib/pasted-text.ts`).
    const full = expandPastes(decision.text, pastes.current);
    pastes.current.clear();
    remember(full);
    setText('');
    onSubmit(full);
  }, [draft, entries, selected, context, runtimeCommands, runEntry, onToast, onSubmit, setText, remember]);

  const onKeyDown = useCallback(
    (key: KeyEvent) => {
      if (isLinefeedNewline(key)) return;
      if (onKey?.(key)) {
        key.preventDefault();
        return;
      }

      if (mentionOpen && mention) {
        if (matchesComposerBinding(key, 'composer.menuMove')) {
          key.preventDefault();
          const step = key.name === 'up' || key.name === 'p' ? -1 : 1;
          const count = mentionPaths.length;
          if (count > 0) setMentionSelected((current) => (current + step + count) % count);
          return;
        }
        const pick = mentionPaths[mentionSelected];
        if (pick && (key.name === 'tab' || matchesComposerBinding(key, 'composer.send'))) {
          key.preventDefault();
          const renderable = textareaRef.current;
          const next = insertMention(renderable?.plainText ?? draftRef.current, mention, pick);
          setText(next.text);
          if (renderable) renderable.cursorOffset = next.cursor;
          // A folder keeps the list open, now inside it.
          setMention(pick.endsWith('/') ? mentionAt(next.text, next.cursor) : null);
          return;
        }
        if (matchesComposerBinding(key, 'composer.cancel')) {
          // Close the list; the text stays.
          key.preventDefault();
          setMention(null);
          return;
        }
      }

      if (matchesComposerBinding(key, 'composer.cancel')) {
        key.preventDefault();
        if (draftRef.current.length > 0) {
          setText('');
          attachments?.clear();
          pastes.current.clear();
          escRef.current = ESC_IDLE;
          return;
        }
        if (!busy) return;
        const counted = countEscape(escRef.current, Date.now());
        escRef.current = counted.counter;
        if (counted.stop) {
          onStop?.();
          onToast?.('Stopping…');
        } else {
          onToast?.(escStopHint(counted.remaining));
        }
        return;
      }
      escRef.current = ESC_IDLE;

      if (slashOpen && matchesComposerBinding(key, 'composer.menuMove')) {
        key.preventDefault();
        const step = key.name === 'up' || key.name === 'p' ? -1 : 1;
        const count = entries.length;
        if (count > 0) setSelected((current) => (current + step + count) % count);
        return;
      }

      if (slashOpen && matchesComposerBinding(key, 'composer.complete')) {
        key.preventDefault();
        const entry = entries[selected];
        if (entry) setText(entry.args ? `/${entry.name} ` : `/${entry.name}`);
        return;
      }

      if (attachments && matchesComposerBinding(key, 'composer.pasteImage')) {
        key.preventDefault();
        void attachments.pasteImage().then((token) => {
          if (token) insertAtCursor(token);
          else onToast?.('No image on the clipboard. Paste text with your terminal\'s paste key.');
        });
        return;
      }

      if (!menuOpen && (matchesComposerBinding(key, 'composer.recall') || matchesComposerBinding(key, 'composer.recallNext'))) {
        const renderable = textareaRef.current;
        if (!renderable) return;
        const text = renderable.plainText;
        const offset = renderable.cursorOffset;
        const direction = key.name === 'up' ? -1 : 1;
        const show = (recalled: string) => {
          key.preventDefault();
          // The cursor ends up at the end: typing edits the recalled prompt.
          setText(recalled);
        };
        // Mid-walk over an unedited prompt, each press steps through the history.
        if (history.current.walking()) {
          const recalled = history.current.move(direction, text);
          if (recalled !== undefined) return show(recalled);
        }
        const atEdge = direction < 0 ? offset === 0 : offset === text.length;
        if (!atEdge) {
          // On the first (last) line, the first press goes to the start (end).
          const line = direction < 0 ? text.slice(0, offset) : text.slice(offset);
          if (!line.includes('\n')) {
            key.preventDefault();
            renderable.cursorOffset = direction < 0 && text !== '' ? 0 : text.length;
            if (direction < 0 && offset !== 0) return;
          } else {
            return;
          }
          if (direction > 0) return;
        }
        const recalled = history.current.move(direction, text);
        if (recalled !== undefined) show(recalled);
        return;
      }

      if (matchesComposerBinding(key, 'composer.editor')) {
        key.preventDefault();
        openEditor();
        return;
      }

      if (matchesComposerBinding(key, 'composer.newline')) {
        key.preventDefault();
        const renderable = textareaRef.current;
        if (!renderable) return;
        const offset = renderable.cursorOffset;
        const text = renderable.plainText;
        renderable.replaceText(`${text.slice(0, offset)}\n${text.slice(offset)}`);
        renderable.cursorOffset = offset + 1;
        draftRef.current = renderable.plainText;
        setDraft(renderable.plainText);
        return;
      }

      if (matchesComposerBinding(key, 'composer.send')) {
        key.preventDefault();
        submit();
      }
    },
    [onKey, busy, onStop, onToast, menuOpen, slashOpen, mentionOpen, mention, mentionPaths, mentionSelected, entries, selected, setText, submit, attachments, insertAtCursor, openEditor],
  );

  return (
    <box flexDirection="column" width={width} backgroundColor={theme.bg}>
      {slashOpen ? (
        <SlashMenu entries={entries} selected={selected} width={width} query={query ?? ''} />
      ) : mentionOpen && mention ? (
        <MentionMenu
          paths={mentionPaths}
          selected={mentionSelected}
          width={width}
          query={mention.query}
          searching={mentionSearching}
        />
      ) : null}
      {argHint ? (
        <text fg={theme.dim} wrapMode="none" height={1}>
          {` ${argHint}`.slice(0, width)}
        </text>
      ) : null}
      {attached ? (
        <text fg={theme.dim} wrapMode="none" height={1}>
          {attached}
        </text>
      ) : null}

      <box
        onMouseDown={() => onActivate?.()}
        border
        borderStyle="rounded"
        borderColor={focused ? theme.borderFocus : theme.border}
        backgroundColor={theme.bg}
        paddingLeft={1}
        paddingRight={1}
        flexDirection="row"
        overflow="hidden"
      >
        <text fg={focused ? theme.fg : theme.faint} wrapMode="none" width={2} flexShrink={0}>
          ›
        </text>
        <textarea
          ref={textareaRef}
          focused={focused}
          height={rows}
          flexGrow={1}
          wrapMode="word"
          placeholder={placeholder}
          placeholderColor={theme.faint}
          textColor={theme.fg}
          focusedTextColor={theme.fg}
          backgroundColor={theme.bg}
          focusedBackgroundColor={theme.bg}
          cursorColor={theme.brand}
          onKeyDown={onKeyDown}
          onPaste={(event) => {
            const text = new TextDecoder().decode(event.bytes).replace(/\r\n?/g, '\n');
            // A file path is attached (`use-local-attachments.ts`), never collapsed.
            if (attachments && findLocalPaths(text).length > 0) return void attachments.capture(text);
            if (!collapsesPaste(text)) return;
            event.preventDefault();
            const token = pasteToken(text, new Set(pastes.current.keys()));
            pastes.current.set(token, text.trim());
            insertAtCursor(token);
          }}
          onContentChange={() => {
            const value = textareaRef.current?.plainText ?? '';
            draftRef.current = value;
            setDraft(value);
            const cursor = textareaRef.current?.cursorOffset ?? value.length;
            setMention(searchFiles ? mentionAt(value, cursor) : null);
          }}
        />
      </box>

      {footer}
    </box>
  );
}
