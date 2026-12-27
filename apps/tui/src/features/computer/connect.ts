/**
 * Connecting this computer from the TUI: the same flow as
 * `kortix computer connect` (`connectThisComputer`), with the tty handed over.
 *
 * The agent shows a device code and opens a browser page, and the person may
 * press Ctrl-C. So the TUI suspends its renderer for the run, exactly as the
 * full-screen terminal does (`features/terminal/full-screen.ts`): no alternate
 * screen, no mouse reporting, stdin released. It resumes on every way out and
 * the React tree never unmounts.
 */

import {
  type ComputerHere,
  connectThisComputer,
  defaultDeps,
  readComputerHere,
} from '@kortix/cli/src/commands/computer.ts';

import type { ToastKind } from '../../ui/index.ts';
import { computerConnectToast } from './offer.ts';

/** The host's API origin. */
export function offerKey(backendUrl: string): string {
  return new URL(backendUrl).origin;
}

/** This computer for the host at `backendUrl`, from the agent's files. */
export function computerHere(backendUrl: string): ComputerHere {
  return readComputerHere(defaultDeps(), backendUrl);
}

/** One connect at a time: two agents would fight for the same terminal. */
let running = false;

/**
 * Runs the connect with the tty handed to the agent, and returns the one
 * toast line it ends with. Never throws.
 */
export async function connectFromTui(
  renderer: { suspend(): void; resume(): void },
  backendUrl: string,
): Promise<{ message: string; kind: ToastKind }> {
  if (running) return { message: 'A connect is already running', kind: 'info' };
  running = true;
  // Ctrl-C while the agent runs stops the agent. The TUI ignores it: with the
  // renderer suspended the terminal is cooked and the key is a signal.
  const ignore = (): void => {};
  process.on('SIGINT', ignore);
  renderer.suspend();
  try {
    process.stdout.write('\n');
    const result = await connectThisComputer(defaultDeps(), backendUrl, {
      say: (text) => void process.stdout.write(text),
    });
    return computerConnectToast(result, computerHere(backendUrl));
  } catch (error) {
    return computerConnectToast(
      {
        code: 1,
        error: `Could not run the agent. ${error instanceof Error ? error.message : String(error)}`,
      },
      { kind: 'not_connected' },
    );
  } finally {
    renderer.resume();
    process.removeListener('SIGINT', ignore);
    running = false;
  }
}
