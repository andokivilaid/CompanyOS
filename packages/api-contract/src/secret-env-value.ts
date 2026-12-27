/**
 * What a secret value must be to travel as an environment variable.
 *
 * A runtime secret reaches every process in the sandbox as `NAME=VALUE` in an
 * `execve` environment. kortixd copies it into its own process env, and every
 * shell, tool call and subagent it spawns inherits it. So one value the kernel
 * or the runtime refuses breaks every spawn in the sandbox, not only the
 * process that reads it:
 *   - A NUL byte: an env string ends at its first NUL. Bun and Node refuse
 *     the spawn with "must be a string without null bytes", and the error
 *     message prints the value.
 *   - One `NAME=VALUE\0` longer than `MAX_ENV_STRING_BYTES` (Linux
 *     MAX_ARG_STRLEN): `execve` fails with E2BIG, and Platinum refuses the
 *     create with `400 env_var_too_large`.
 *   - All env strings together over ARG_MAX (2 MiB on a default 8 MiB stack,
 *     arguments included): `execve` fails with E2BIG.
 * Reproduced on dev 2026-12-02: a NUL value, then a 256 KiB and a 1 MiB value,
 * each made every shell, tool call and new session of the workspace fail.
 *
 * Two layers use these rules:
 *   - Write: apps/api refuses a NUL value for every secret, an
 *     environment-delivered value over `SECRET_ENV_VALUE_MAX_BYTES`, and a
 *     write that takes the workspace's environment secrets over
 *     `SECRET_ENV_TOTAL_MAX_BYTES`.
 *   - Delivery: apps/api (boot and every env push) and kortixd withhold each
 *     value `withholdUndeliverableEnv` rejects and deliver the rest. A value
 *     stored before the write rules existed can never take a sandbox down.
 *     Delivery uses the kernel limit, not the write limit, so a 64–128 KiB
 *     value that works today keeps working.
 *
 * Messages name the variable and the size, never the value.
 */
import { envStringBytes, MAX_ENV_STRING_BYTES } from './compiled-agent-config-env';

/** The largest value a write accepts for a secret delivered as an env var. */
export const SECRET_ENV_VALUE_MAX_BYTES = 64 * 1024;

/**
 * The most bytes of `NAME=VALUE\0` strings all delivered secrets may use.
 * Half of the 2 MiB ARG_MAX: the other half carries the session env, the
 * compiled agent config and the command line.
 */
export const SECRET_ENV_TOTAL_MAX_BYTES = 1024 * 1024;

/**
 * Why a secret value cannot travel as an env var.
 * - `contains_nul`: the value has a NUL byte.
 * - `too_large`: the value is over the per-variable limit.
 * - `over_env_budget`: the value fits alone, but the delivered secrets
 *   before it in name order already use the total budget.
 */
export type SecretEnvValueIssue = 'contains_nul' | 'too_large' | 'over_env_budget';

const NUL = String.fromCharCode(0);

export function secretValueHasNul(value: string): boolean {
  return value.includes(NUL);
}

/** UTF-8 bytes of `value`, the unit every limit here counts in. */
export function secretValueBytes(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

/** The per-variable delivery check: the kernel limit, not the write limit. */
export function secretEnvValueIssue(name: string, value: string): 'contains_nul' | 'too_large' | null {
  if (secretValueHasNul(value)) return 'contains_nul';
  if (envStringBytes(name, value) > MAX_ENV_STRING_BYTES) return 'too_large';
  return null;
}

/**
 * Delete from `env` every value the sandbox environment cannot carry, and
 * return what was withheld. Names are visited in sorted order, so the same
 * set of secrets always withholds the same names from the budget.
 */
export function withholdUndeliverableEnv(
  env: Record<string, string>,
): Array<{ name: string; issue: SecretEnvValueIssue; bytes: number }> {
  const withheld: Array<{ name: string; issue: SecretEnvValueIssue; bytes: number }> = [];
  let total = 0;
  for (const name of Object.keys(env).sort()) {
    const value = env[name]!;
    const bytes = envStringBytes(name, value);
    const issue =
      secretEnvValueIssue(name, value) ?? (total + bytes > SECRET_ENV_TOTAL_MAX_BYTES ? 'over_env_budget' : null);
    if (issue) {
      delete env[name];
      withheld.push({ name, issue, bytes });
      continue;
    }
    total += bytes;
  }
  return withheld;
}

const KIB = 1024;

function kib(bytes: number): string {
  return `${Math.ceil(bytes / KIB)} KiB`;
}

/**
 * The write-time check for one value. `envDelivered`: the secret reaches the
 * sandbox as an env var. `otherEnvBytes`: the `NAME=VALUE\0` bytes of the
 * workspace's other environment-delivered secrets. Returns the refusal, or
 * null. The message names `label` and sizes, never the value.
 */
export function secretValueWriteRefusal(input: {
  label: string;
  name: string;
  value: string;
  envDelivered: boolean;
  otherEnvBytes?: number;
}): { code: 'secret_value_contains_nul' | 'secret_value_too_large' | 'secret_env_budget_exceeded'; error: string } | null {
  const { label, name, value } = input;
  if (secretValueHasNul(value)) {
    return {
      code: 'secret_value_contains_nul',
      error:
        `${label}: the value contains a NUL byte (0x00). An environment variable cannot carry one. ` +
        'Store binary data base64-encoded.',
    };
  }
  if (!input.envDelivered) return null;
  const bytes = secretValueBytes(value);
  if (bytes > SECRET_ENV_VALUE_MAX_BYTES) {
    return {
      code: 'secret_value_too_large',
      error:
        `${label}: the value is ${kib(bytes)}. A secret delivered as an environment variable holds at most ` +
        `${kib(SECRET_ENV_VALUE_MAX_BYTES)}. Store a larger value as a file in the workspace, or deliver it ` +
        'outside the environment with --scope connector or enforced exposure.',
    };
  }
  const total = (input.otherEnvBytes ?? 0) + envStringBytes(name, value);
  if (total > SECRET_ENV_TOTAL_MAX_BYTES) {
    return {
      code: 'secret_env_budget_exceeded',
      error:
        `${label}: the workspace's environment secrets would total ${kib(total)}. A sandbox environment holds at ` +
        `most ${kib(SECRET_ENV_TOTAL_MAX_BYTES)} of secrets. Delete a secret you no longer use, or move a large ` +
        'one out of the environment with --scope connector or enforced exposure.',
    };
  }
  return null;
}
