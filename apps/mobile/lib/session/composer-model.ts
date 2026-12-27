/**
 * composer-model — the model pick on the project home composer.
 *
 * The home lists the project's models (`useComposerModels`, the list web
 * shows) and resolves the default through `@kortix/sdk`
 * (`resolveComposerModel`). A pick is sent as the session's `model` when the
 * session is created.
 *
 * Pure data and pure functions only: `bun test` cannot load native modules.
 */

/**
 * State after picking a row (`modelOptionKey`). Picking the default clears
 * the pick, so the session keeps following the project default instead of
 * pinning it.
 */
export function selectComposerModel(key: string, defaultKey: string | null): string | null {
  return key === defaultKey ? null : key;
}

/**
 * The project offers no model, so a send must not start a session or post a
 * message (KRTX-251; web's `isModelRequiredButUnavailable`). True only once
 * the gateway list has loaded and is empty. While it loads nothing is blocked.
 * A program agent (`programAgent`, `agents.<name>.run`) runs its command and
 * never calls a model, so it is never blocked.
 */
export function isModelUnavailable(i: { loading: boolean; modelCount: number; programAgent?: boolean }): boolean {
  return !i.programAgent && !i.loading && i.modelCount === 0;
}

/** True when the named agent of the project config declares `run` (a program agent). */
export function agentRunsProgram(config: { agents: ReadonlyArray<{ name: string; run?: string | null }> } | null | undefined, name: string | null | undefined): boolean {
  return Boolean(name && config?.agents.find((agent) => agent.name === name)?.run);
}
