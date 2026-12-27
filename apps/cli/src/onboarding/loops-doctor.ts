/**
 * `kortix doctor --loops` — one green/red list for whatever this repository's
 * kortix.yaml (with its imports) declares: manifest valid, workspace linked,
 * every referenced secret set, triggers live, sandbox templates built, GitHub
 * webhooks in place, connectors and Slack connected, a model that answers,
 * and the public URL when the API runs behind a quick tunnel. Each red line
 * names its fix; `--fix` runs the onboarding phase that repairs it.
 */
import { sdkBackendUrl } from '../api/sdk.ts';
import type { ApiClient } from '../api/client.ts';
import { formatIssueLine, validateManifestFile } from '../manifest.ts';
import { githubChecks } from './github-checks.ts';
import { loopVerdicts, type SecretRow, type TriggerRow, type SnapshotsBody, type ConnectorRow } from './loop-verdicts.ts';
import type { ManifestNeeds } from './manifest-needs.ts';
export type CheckState = 'ok' | 'fail' | 'warn';
/** The onboarding phase that turns a red line green. */
export type FixPhase = 'ship' | 'secrets' | 'sandbox' | 'webhooks' | 'slack' | 'connectors';
export interface Check {
  name: string;
  state: CheckState;
  detail: string;
  /** The command or action that turns it green. */
  fix?: string;
  /** `--fix` runs this phase for the line. */
  phase?: FixPhase;
}
export interface DoctorContext {
  root: string;
  manifestFile: string | null;
  needs: ManifestNeeds | null;
  client: ApiClient | null;
  projectId: string | null;
  apiBase: string | null;
  /** `owner/repo` for the GitHub webhooks. */
  repo: string | null;
  /** Probe for the tunnel check; tests replace it. */
  fetchHealth?: (url: string) => Promise<number>;
}
/** The pure verdict for one check list: exit 1 when any line is red. */
export function doctorExitCode(checks: Check[]): number {
  return checks.some((check) => check.state === 'fail') ? 1 : 0;
}
/** The API answers through a Cloudflare quick tunnel, which changes on every restart. */
export function isQuickTunnel(apiBase: string | null): boolean {
  if (!apiBase) return false;
  try {
    return new URL(apiBase).hostname.endsWith('.trycloudflare.com');
  } catch {
    return false;
  }
}
async function get<T>(client: ApiClient, path: string): Promise<T | null> {
  return client.get<T>(path).catch(() => null);
}
/**
 * The tunnel probe goes through the CLI's own client: the check runs only when
 * that client's base IS the tunnel, so a health call is the same request.
 */
function clientHealth(client: ApiClient | null): (url: string) => Promise<number> {
  return async () => {
    if (!client) return 0;
    return client.get('/health').then(() => 200, () => 0);
  };
}
export async function collectLoopChecks(ctx: DoctorContext): Promise<Check[]> {
  const checks: Check[] = [];
  if (!ctx.manifestFile) {
    checks.push({ name: 'manifest', state: 'fail', detail: 'no kortix.yaml in this repository', fix: 'write kortix.yaml (kortix init, or adapt a reference repository from kortix plan)' });
    return checks;
  }
  const { issues } = validateManifestFile(ctx.manifestFile);
  const errors = issues.filter((issue) => issue.severity === 'error');
  checks.push(
    errors.length === 0
      ? { name: 'manifest', state: issues.length ? 'warn' : 'ok', detail: issues.length ? `${issues.length} warnings (kortix validate)` : 'valid' }
      : { name: 'manifest', state: 'fail', detail: `${errors.length} errors: ${formatIssueLine(errors[0]!, ctx.root).trim()}`, fix: 'kortix validate' },
  );
  const needs = ctx.needs;
  if (isQuickTunnel(ctx.apiBase)) {
    const url = `${sdkBackendUrl(ctx.apiBase!)}/health`;
    const code = await (ctx.fetchHealth ?? clientHealth(ctx.client))(url).catch(() => 0);
    checks.push(
      code >= 200 && code < 300
        ? { name: 'public URL', state: 'ok', detail: `${new URL(url).host} answers /v1/health` }
        : { name: 'public URL', state: 'fail', detail: `${new URL(url).host} does not answer /v1/health (${code || 'no answer'}): webhooks and sandboxes cannot reach the API`, fix: 'restart the tunnel (pnpm dev), then kortix doctor --loops --fix to point the webhooks at the new URL' },
      );
  }
  if (!ctx.client || !ctx.projectId) {
    checks.push({ name: 'workspace', state: 'fail', detail: 'this folder is not linked to a Kortix workspace', fix: 'kortix ship', phase: 'ship' });
    return checks;
  }
  checks.push({ name: 'workspace', state: 'ok', detail: ctx.projectId });
  if (!needs) return checks;
  const base = `/workspaces/${ctx.projectId}`;
  const client = ctx.client;
  const [secretsResp, triggersResp, snapshots, connectorsResp, slack, picker] = await Promise.all([
    get<{ items?: SecretRow[] }>(client, `${base}/secrets`),
    get<{ triggers: TriggerRow[]; triggers_paused?: boolean }>(client, `${base}/triggers`),
    needs.sandbox_templates.length ? get<SnapshotsBody>(client, `${base}/snapshots`) : Promise.resolve(null),
    needs.connectors.length ? get<{ connectors: ConnectorRow[] }>(client, `/connectors${base}/connectors?include_schemas=false`) : Promise.resolve(null),
    needs.uses_slack ? get<{ workspaceName?: string | null } | null>(client, `${base}/channels/slack/installation`) : Promise.resolve(null),
    get<{ models?: Record<string, { available?: boolean }>; defaultModel?: string }>(client, `${base}/model-picker`),
  ]);
  return [...checks, ...loopVerdicts(needs, { secretsResp, triggersResp, snapshots, connectorsResp, slack, picker }, githubChecks(needs, new Map((triggersResp?.triggers ?? []).map((row) => [row.slug, row])), ctx.repo))];
}
