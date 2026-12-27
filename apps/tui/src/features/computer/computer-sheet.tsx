/**
 * The computer sheets, drawn in the panel slot above the input like `/status`:
 * the gate at boot, `/computer`, and an "Ask each time" request.
 */

import { useKeyboard } from '@opentui/react';

import { matchesBinding } from '../../keymap.ts';
import { theme } from '../../theme.ts';
import { COMPUTER_GATE_COPY, type ComputerGate } from './offer.ts';

function Sheet({
  title,
  hint,
  width,
  children,
}: {
  title: string;
  hint: string;
  width: number;
  children: React.ReactNode;
}) {
  return (
    <box
      border
      borderStyle="rounded"
      borderColor={theme.border}
      title={` ${title} `}
      titleColor={theme.dim}
      backgroundColor={theme.bg}
      bottomTitle={` ${hint} `}
      bottomTitleAlignment="right"
      flexDirection="column"
      width={width}
      paddingLeft={1}
      paddingRight={1}
    >
      {children}
    </box>
  );
}

/**
 * `/computer`: this computer and this session's link. Enter connects while it
 * is not connected; once connected, single keys run the tray's actions
 * (`onKey`, `computerKeyAction`).
 */
export function ComputerStatusSheet({
  width,
  lines,
  canConnect,
  onConnect,
  onClose,
  onKey,
  hint,
  note,
}: {
  width: number;
  lines: readonly { label: string; value: string }[];
  canConnect: boolean;
  onConnect(): void;
  onClose(): void;
  /** A plain letter key. True when it ran something. */
  onKey?(name: string): boolean;
  /** The bottom title. Default: the connect and close keys. */
  hint?: string;
  /** One line under the rows: what the last key did, or asks. */
  note?: string | null;
}) {
  useKeyboard((key) => {
    if (key.name === 'return') {
      key.preventDefault();
      if (canConnect) onConnect();
      else onClose();
      return;
    }
    if (matchesBinding(key, 'back')) {
      key.preventDefault();
      onClose();
      return;
    }
    if (!key.ctrl && !key.meta && key.name && key.name.length === 1 && onKey?.(key.name)) key.preventDefault();
  });
  const labelWidth = Math.max(...lines.map((line) => line.label.length), 0) + 2;
  const room = Math.max(width - 4 - labelWidth, 8);
  return (
    <Sheet
      title="Computer"
      hint={hint ?? (canConnect ? 'Enter connect · Esc close' : 'Esc close')}
      width={width}
    >
      {lines.map((line) => (
        <text key={line.label} wrapMode="none" height={1}>
          <span fg={theme.faint}>{line.label.padEnd(labelWidth)}</span>
          <span fg={theme.fg}>
            {line.value.length > room ? `${line.value.slice(0, room - 1)}…` : line.value}
          </span>
        </text>
      ))}
      {note ? (
        <text fg={theme.dim} wrapMode="none" height={1}>
          {note.length > width - 4 ? `${note.slice(0, width - 5)}…` : note}
        </text>
      ) : null}
    </Sheet>
  );
}

/** "Ask each time": a session waits for this computer. y allows 24 h, n refuses. */
export function ComputerRequestSheet({
  width,
  line,
  onAllow,
  onDeny,
  onLater,
}: {
  width: number;
  line: string;
  onAllow(): void;
  onDeny(): void;
  onLater(): void;
}) {
  useKeyboard((key) => {
    if (key.name === 'y') {
      key.preventDefault();
      onAllow();
      return;
    }
    if (key.name === 'n') {
      key.preventDefault();
      onDeny();
      return;
    }
    if (matchesBinding(key, 'back')) {
      key.preventDefault();
      onLater();
    }
  });
  return (
    <Sheet title="Use this computer?" hint="y allow 24 h · n deny · Esc later" width={width}>
      <text fg={theme.fg}>{line}</text>
    </Sheet>
  );
}

/**
 * The gate on the chat input while none of the person's computers is live
 * (`computerGate`). It owns the keyboard: Enter does the one thing that
 * unlocks it, `s` skips for this run. Typing is not a way past it.
 */
export function ComputerGateSheet({
  gate,
  width,
  busy = false,
  onPrimary,
  onSkip,
}: {
  gate: Exclude<ComputerGate, 'none'>;
  width: number;
  /** A connect or a check is running. */
  busy?: boolean;
  onPrimary(): void;
  onSkip(): void;
}) {
  useKeyboard((key) => {
    if (key.name === 'return') {
      key.preventDefault();
      if (!busy) onPrimary();
      return;
    }
    if (key.name === 's' && !key.ctrl && !key.meta) {
      key.preventDefault();
      onSkip();
      return;
    }
    // Everything else stops here: the input is blocked until a choice is made.
    key.preventDefault();
  });
  const copy = COMPUTER_GATE_COPY[gate];
  return (
    <Sheet title={copy.title} hint={busy ? 'checking…' : copy.hint} width={width}>
      <text fg={theme.fg} wrapMode="word">
        {copy.line}
      </text>
    </Sheet>
  );
}
