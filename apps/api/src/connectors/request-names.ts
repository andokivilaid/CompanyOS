/**
 * A request value that names a key of a parsed manifest table: an agent
 * (`agents.<name>`), a connector (`accounts.<slug>`, `policy_sets.<slug>`).
 * A key of Object.prototype (`__proto__`, `constructor`, `prototype`) as
 * such a name reads or writes the prototype chain: `agents['__proto__']` is
 * Object.prototype, and a write through it changes every object of the API
 * process. So a lookup reads an own key only ({@link ownValue}), and a route
 * refuses such a name before any lookup ({@link isRequestAgentName}).
 */
import { FORBIDDEN_ARG_SEGMENTS, SLUG_RE } from '@kortix/manifest-schema';

/** Whether `name` is a key of Object.prototype that a lookup by it would reach. */
export function isPrototypeKey(name: string): boolean {
  return FORBIDDEN_ARG_SEGMENTS.has(name);
}

/** Whether a request may name agent `name`: the manifest's agent name rule (`SLUG_RE`), and no key of Object.prototype. */
export function isRequestAgentName(name: string): boolean {
  return SLUG_RE.test(name) && !isPrototypeKey(name);
}

/** The value of own key `key` of `table`; undefined for an inherited key or no table. */
export function ownValue(table: Record<string, unknown> | null | undefined, key: string): unknown {
  return table && Object.hasOwn(table, key) ? table[key] : undefined;
}
