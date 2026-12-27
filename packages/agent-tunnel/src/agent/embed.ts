/**
 * Run this agent inside another binary: the `kortix` CLI carries it, so a
 * computer needs neither the desktop app nor Node or npx to connect.
 *
 *   kortix __computer-agent <agent arguments>
 *
 * The host names itself, so the background service runs the host binary
 * (`useEmbeddedRunner`), and names the version it ships, which a compiled
 * binary cannot read from a package.json. Then the agent's own CLI runs with
 * those arguments, exactly as `agent-tunnel <agent arguments>` would. On a Mac
 * with the Kortix desktop app installed, the service still runs the app's
 * agent (`installedAppRunner`): one runtime, which macOS grants once.
 */

import { setAgentCommand } from './invocation';
import { useEmbeddedRunner } from './service';
import { setAgentTunnelVersion } from './version';

export async function runEmbeddedAgent(
  args: readonly string[],
  /** `command`/`args`: what the service runs. `name`: what a person types, for the hints. */
  host: { command: string; args: string[]; version: string; name?: string },
): Promise<void> {
  useEmbeddedRunner({ command: host.command, args: host.args });
  setAgentTunnelVersion(host.version);
  if (host.name) setAgentCommand(host.name);
  // The agent's CLI reads its command at argv[2] when it loads.
  process.argv = [process.argv[0] ?? 'kortix', 'kortix-computer-agent', ...args];
  await import('./cli');
}
