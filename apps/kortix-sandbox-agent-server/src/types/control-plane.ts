/**
 * The first turn a session boot claims from the control plane
 * (`POST /projects/:id/turn-stream`, `kind: 'initial_turn_claim'`), as the
 * pi harness holds it after parsing the API's `initial_turn` block.
 */
export interface InitialTurnClaim {
  prompt: string
  /**
   * Harness context stored beside the prompt at create (e.g. the CLI's worker
   * contract). pi appends it to the prompt text. Absent on APIs predating the
   * field.
   */
  context?: string
  turnToken: string
  messageId: string
  /**
   * The Kortix turn route body apps/api built for this prompt
   * (`POST /kortix/runtime/sessions/:id/prompt`): a composer's first prompt
   * with its picks, its author and the turn's system text. pi admits it as
   * the route would. Absent for a CLI, trigger or eval prompt.
   */
  body?: unknown
}
