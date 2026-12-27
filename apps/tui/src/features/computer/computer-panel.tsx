/**
 * `/computer`: this computer for the TUI's host, your other computers
 * (`GET /tunnel/connections`), and the open session's link
 * (`useSessionComputer`, `GET /kortix/computer` on the session's daemon).
 *
 * Connected, it is the desktop app's tray: single keys run the same agent
 * commands (`runComputerAction`), so the TUI, `kortix computer` and the app
 * change one agent and one set of files. The rows read those files again every
 * second, so a change made in the app or a terminal shows here at once.
 */

import { defaultDeps, runComputerAction } from '@kortix/cli/src/commands/computer.ts';
import { useSessionComputer, useTunnelConnections } from '@kortix/sdk/react';
import { useCallback, useEffect, useRef, useState } from 'react';

import type { ToastKind } from '../../ui/index.ts';
import { ComputerStatusSheet } from './computer-sheet.tsx';
import { computerHere, offerKey } from './connect.ts';
import { COMPUTER_KEYS_HINT, computerActionDone, computerKeyAction, computerStatusLines, remoteMachine } from './offer.ts';

const REFRESH_MS = 1_000;

export function ComputerPanel({
  backendUrl,
  projectId,
  sessionId,
  width,
  onConnect,
  onClose,
  onToast,
}: {
  backendUrl: string;
  projectId: string | null;
  sessionId: string | null;
  width: number;
  onConnect(): void;
  onClose(): void;
  onToast?(message: string, kind?: ToastKind): void;
}) {
  const [here, setHere] = useState(() => computerHere(backendUrl));
  const [note, setNote] = useState<string | null>(null);
  const busy = useRef(false);
  const disconnectArmed = useRef(false);

  useEffect(() => {
    const timer = setInterval(() => setHere(computerHere(backendUrl)), REFRESH_MS);
    return () => clearInterval(timer);
  }, [backendUrl]);

  const onKey = useCallback(
    (name: string): boolean => {
      const action = computerKeyAction(name, here);
      if (!action) return false;
      if (busy.current) return true;
      if (action.kind === 'disconnect' && !disconnectArmed.current) {
        disconnectArmed.current = true;
        setNote('d again disconnects this computer: your sessions lose its files');
        return true;
      }
      disconnectArmed.current = false;
      busy.current = true;
      setNote('…');
      void runComputerAction(defaultDeps(), action).then((result) => {
        busy.current = false;
        setHere(computerHere(backendUrl));
        setNote(result.ok ? computerActionDone(action) : result.error);
        if (!result.ok) onToast?.(result.error ?? 'The computer agent refused the change', 'error');
      });
      return true;
    },
    [here, backendUrl, onToast],
  );

  const session = useSessionComputer(projectId, sessionId);
  const computers = useTunnelConnections();
  const remote = remoteMachine();
  const lines = computerStatusLines({
    here,
    hostOrigin: offerKey(backendUrl),
    session: session.status,
    hasSession: Boolean(sessionId),
    remote,
    computers: computers.data,
  });
  const connected = here.kind === 'connected';
  return (
    <ComputerStatusSheet
      width={width}
      lines={lines}
      // A remote machine is not the person's computer: `kortix computer connect` there, by hand.
      canConnect={!connected && !remote}
      onConnect={onConnect}
      onClose={onClose}
      onKey={onKey}
      hint={connected ? COMPUTER_KEYS_HINT : undefined}
      note={note}
    />
  );
}
