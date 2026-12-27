/**
 * A write the API held for a person (HTTP 202, nothing saved): a config
 * write below the writer's level becomes a suggestion a person accepts. Each
 * held write rejects with an `ApiError` of `status` 202 and its own `code`
 * (`agent_config_held`, `connector_rules_held`, `drive_write_held`); read its
 * suggestion with `agentConfigHeld`, `connectorRulesHeld` or `driveWriteHeld`.
 */

/**
 * True when `error` is a held write (`status` 202): an outcome, not a
 * failure. Sending it again joins the same suggestion again, so a retry
 * policy skips it, and an error toast does not report it. Reads the
 * `status` field, so an `ApiError` from another copy of the SDK counts too.
 */
export function isHeldWrite(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { status?: unknown }).status === 202;
}
