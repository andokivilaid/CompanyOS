/**
 * Kortix no longer runs Pipedream (removed 2026-12-04). A `pipedream` row left
 * from before the removal reads as absent: the next sync deletes it, and the
 * migration that drops the enum value deletes the rest.
 */
export function isRetiredProvider(provider: string): provider is 'pipedream' {
  return provider === 'pipedream';
}
