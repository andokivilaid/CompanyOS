/**
 * The connectors Kortix puts in every workspace. A call through one acts as
 * its caller, so there is no account to add, and every agent holds it: what
 * an agent may do on it is its rules (Allow, Ask, Block), never a grant.
 *
 *   kortix          the Kortix API, one tool per operation
 *   kortix_toolbox  web search, page reading, images and paid data tools
 */
export const KORTIX_CONNECTOR_SLUG = 'kortix';
export const KORTIX_TOOLBOX_CONNECTOR_SLUG = 'kortix_toolbox';
export const BUILT_IN_CONNECTOR_SLUGS: readonly string[] = [KORTIX_CONNECTOR_SLUG, KORTIX_TOOLBOX_CONNECTOR_SLUG];

export function isBuiltInConnector(slug: string | null | undefined): boolean {
  return slug === KORTIX_CONNECTOR_SLUG || slug === KORTIX_TOOLBOX_CONNECTOR_SLUG;
}
