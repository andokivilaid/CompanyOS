/**
 * The command a person types to run this agent, for the hints it prints
 * ("Change it: … access ask"). `npx @kortix/agent-tunnel@latest` unless a
 * binary that carries the agent names itself (`kortix computer`, `embed.ts`).
 */
let prefix = 'npx @kortix/agent-tunnel@latest';

export function agentCommand(): string {
  return prefix;
}

export function setAgentCommand(command: string): void {
  prefix = command;
}
