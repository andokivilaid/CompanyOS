/**
 * The one shape every refusal uses to say "you may ask for this".
 *
 * A principal that lacks access to a resource asks for it
 * (`POST /workspaces/:id/grant-requests`, `kortix access ask`). Every 403
 * that a grant can fix carries `request_access` with the exact request body,
 * and `ask` with the CLI line, so an agent asks once without guessing.
 * A session a member may not read answers 404 with the same fields.
 * A refusal that no grant can fix (a person-only action, a ceiling, an
 * untrusted session) carries neither.
 */

export const REQUESTABLE_RESOURCE_TYPES = [
  'app',
  'connector',
  'secret',
  'permission',
  'folder',
  'agent',
  'skill',
  'command',
  'extension',
  'tool',
  'role',
  'session',
] as const;
export type RequestableResourceType = (typeof REQUESTABLE_RESOURCE_TYPES)[number];

export function isRequestableResourceType(value: string): value is RequestableResourceType {
  return (REQUESTABLE_RESOURCE_TYPES as readonly string[]).includes(value);
}

export const REQUEST_LEVELS = ['use', 'read', 'write', 'manage'] as const;
export type RequestLevel = (typeof REQUEST_LEVELS)[number];

export type RequestAccess = { resource_type: RequestableResourceType; resource_id: string; level: RequestLevel };

/** `{ request_access, ask }` to spread into a refusal body. */
export function requestAccessFields(
  resourceType: RequestableResourceType,
  resourceId: string,
  level: RequestLevel = 'use',
): { request_access: RequestAccess; ask: string } {
  const levelFlag = level === 'use' ? '' : ` --level ${level}`;
  return {
    request_access: { resource_type: resourceType, resource_id: resourceId, level },
    ask: `kortix access ask ${resourceType} ${shellWord(resourceId)}${levelFlag} --reason "<why>"`,
  };
}

function shellWord(value: string): string {
  return /^[A-Za-z0-9._:/@*-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}
