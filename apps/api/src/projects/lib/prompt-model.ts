/**
 * Which model a prompt carries.
 *
 * The model a turn runs lives in THREE places:
 *   1. `project_sessions.metadata.model` — the row's pin
 *   2. `KORTIX_MODEL`                    — the box's process env
 *   3. the runtime's own session state   — what the turn ACTUALLY uses
 *
 * #7957 converged (1) and (2). Measured on dev immediately afterwards: the row
 * read `deepseek-v4.1-flash` with `model_source: 'repointed'`, the box
 * carried the new env, and the very next turn still ran `grok-4.6` and still
 * died on "The grok-4.6 model was retired from Kortix's managed lineup".
 * On OpenCode, `KORTIX_MODEL` only seeded the default for a NEW session; an
 * existing one kept the model it was created with, forever.
 *
 * So a re-pointed pin has to ride the prompt. `triggerModelOverride` already
 * carries this exact rule for triggers — its comment records the same shape
 * from prod, a July session pinned to a model the account could no longer use.
 * An ordinary prompt never got it.
 */
import { triggerModelOverride } from './triggers';

export interface PromptModel {
  providerID: string;
  modelID: string;
}

/**
 * The caller's model always wins. Explicit session pins must also ride a
 * model-less prompt: saving while stopped cannot push the sleeping daemon,
 * and resuming the same VM preserves its previous runtime model.
 * Platform/project defaults remain defaults, not forced turn overrides.
 */
export function promptModelOverride(
  callerModel: { providerID?: unknown; modelID?: unknown } | null | undefined,
  sessionMetadata: Record<string, unknown> | null | undefined,
): PromptModel | null {
  if (
    callerModel &&
    typeof callerModel.providerID === 'string' &&
    typeof callerModel.modelID === 'string'
  ) {
    return { providerID: callerModel.providerID, modelID: callerModel.modelID };
  }
  const metadata = sessionMetadata ?? {};
  // `model_restored`: the revert moved the pin back off a fallback
  // (session-model-fallback-revert.ts) and the runtime still runs the fallback.
  const rides =
    metadata.model_source === 'explicit' ||
    metadata.model_source === 'repointed' ||
    metadata.model_source === 'fallback' ||
    metadata.model_restored === true;
  if (!rides) return null;
  if (typeof metadata.model !== 'string') return null;
  return triggerModelOverride(metadata.model)?.model ?? null;
}
