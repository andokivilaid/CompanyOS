/** The key an Agent chat's composer takes a handed-over draft under (`useSessionComposerPrefillStore`). */
export const agentComposerKey = (projectId: string, botId: string) => `agent:${projectId}:${botId}`;
