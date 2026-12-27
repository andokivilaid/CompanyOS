// `kortix apps domains` — custom domains of an App (capability `custom_domains`).
// A TXT record proves ownership, a CNAME record routes the traffic; Kortix
// checks DNS by itself every few minutes, `verify` checks now.

import type { App, AppDomain, AppDomainList } from '@kortix/sdk';
import { emitJson, fail, takeFlagBool } from '../command-helpers.ts';
import { C, pad, status } from '../style.ts';
import { requireCapability } from './apps-capabilities.ts';
import { type ContextOptions, context, resolveApp, scoped } from './apps-deploy.ts';

const positionals = (rest: string[]) => rest.filter((value) => !value.startsWith('-'));
const row = (cells: Array<[string, number]>) => `  ${cells.map(([text, width]) => pad(text, width)).join('')}\n`;
const dim = (text: string) => `${C.dim}${text}${C.reset}`;

const SETTLED = new Set<AppDomain['status']>(['active', 'failed']);
const WAIT_DEFAULT_SECONDS = 600;
const WAIT_MAX_SECONDS = 1_800;
const WAIT_INTERVAL_MS = 10_000;

function statusLabel(value: AppDomain['status']): string {
  if (value === 'active') return `${C.green}active${C.reset}`;
  if (value === 'failed') return `${C.red}failed${C.reset}`;
  // Pending and connecting wait: dim, like every idle state in the CLI.
  return dim(value);
}

/** The domain list as text: hostname, status, what is next; then the price and the limit. */
export function domainTable(list: AppDomainList): string {
  if (!list.available) return `  ${list.reason ?? 'Custom domains are not available on this deployment.'}\n`;
  if (list.domains.length === 0) {
    return `  ${dim('No custom domains.')} Connect one: kortix apps domains add <app> <domain>\n` +
      `  ${dim(`Each active domain costs ${list.credits_per_month} credits per 30 days.`)}\n`;
  }
  let out = row([['DOMAIN', 34], ['STATUS', 12], ['NEXT', 60]]);
  for (const domain of list.domains) {
    const next = domain.status === 'active'
      ? (domain.next_charge_at ? `next charge ${domain.next_charge_at.slice(0, 10)}` : '')
      : (domain.message ?? '');
    out += row([[domain.hostname, 34], [statusLabel(domain.status), 12], [next, 60]]);
  }
  out += `\n  ${dim(`${list.domains.length} of ${list.max_domains} domains. Each active domain costs ${list.credits_per_month} credits per 30 days.`)}\n`;
  return out;
}

/** One domain's DNS records: what each one does and whether Kortix saw it. */
export function domainRecordsText(domain: AppDomain): string {
  let out = `\n  ${C.bold}${domain.hostname}${C.reset}  ${statusLabel(domain.status)}\n`;
  if (domain.message) out += `  ${domain.message}\n`;
  out += `\n${row([['TYPE', 7], ['NAME', 36], ['VALUE', 48], ['', 8]])}`;
  for (const record of domain.dns_records) {
    out += row([[record.type, 7], [record.name, 36], [record.value, 48], [record.done ? `${C.green}done${C.reset}` : dim('missing'), 8]]);
  }
  out += `\n  ${dim('TXT proves the domain is yours. CNAME sends its traffic to Kortix.')}\n`;
  out += `  ${dim('A root domain (acme.com) takes no CNAME: use an ALIAS, ANAME or flattened CNAME record.')}\n`;
  return out;
}

/** A domain by hostname (as typed, or as a URL), id, or unique id prefix. */
export function pickDomain(domains: AppDomain[], target: string): AppDomain {
  const hostname = target.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/\.$/, '');
  const byName = domains.find((domain) => domain.hostname === hostname);
  if (byName) return byName;
  const byId = domains.filter((domain) => domain.domain_id === target || domain.domain_id.startsWith(target));
  if (byId.length === 1) return byId[0]!;
  throw new Error(byId.length === 0 ? `No domain "${target}" on this App` : `"${target}" matches ${byId.length} domains; use more characters`);
}

export interface WaitOptions {
  seconds: number;
  intervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  onCheck?: (domain: AppDomain) => void;
}

/** Check until the domain is `active` or `failed`, or `seconds` pass. The last pause ends at the deadline. */
export async function waitForDomain(check: () => Promise<AppDomain>, options: WaitOptions): Promise<AppDomain> {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  const interval = options.intervalMs ?? WAIT_INTERVAL_MS;
  const deadline = now() + options.seconds * 1_000;
  let current = await check();
  options.onCheck?.(current);
  while (!SETTLED.has(current.status) && now() < deadline) {
    await sleep(Math.min(interval, deadline - now()));
    current = await check();
    options.onCheck?.(current);
  }
  return current;
}

/** `--wait` alone (600 s), or `--wait=<seconds>` (1-1800). */
function takeWait(rest: string[]): number | null | { error: string } {
  const index = rest.findIndex((value) => value === '--wait' || value.startsWith('--wait='));
  if (index === -1) return null;
  const [flag] = rest.splice(index, 1);
  if (flag === '--wait') return WAIT_DEFAULT_SECONDS;
  const seconds = Number(flag!.slice('--wait='.length));
  return Number.isInteger(seconds) && seconds > 0 && seconds <= WAIT_MAX_SECONDS ? seconds : { error: `--wait=<seconds> is 1-${WAIT_MAX_SECONDS}` };
}

const DOMAIN_ACTIONS = ['ls', 'list', 'add', 'show', 'get', 'verify', 'check', 'remove', 'rm', 'delete'];

/** `kortix apps domains [ls|add|show|verify|remove] <app> [domain]`. */
export async function domainsCommand(rest: string[], options: ContextOptions, json: boolean): Promise<number> {
  const yes = takeFlagBool(rest, ['--yes', '-y']);
  const wait = takeWait(rest);
  if (wait && typeof wait === 'object') return fail(wait.error);
  const words = positionals(rest);
  // `kortix apps domains <app>` lists, like `machines` and `volumes`.
  const [action, target, domainArg] = words[0] && DOMAIN_ACTIONS.includes(words[0]) ? words : ['ls', ...words];
  if (!target) return fail(`domains ${action} needs an App id or slug`);
  if (action !== 'ls' && action !== 'list' && !domainArg) return fail(`domains ${action} needs a domain`);
  const ctx = await context(options);
  if (!ctx) return 1;
  const domains = ctx.apps.domains;
  const app: App = await scoped(ctx, () => resolveApp(ctx.apps, target));
  requireCapability(app, 'custom_domains');

  switch (action) {
    case 'ls':
    case 'list': {
      const list = await scoped(ctx, () => domains.list(app.app_id));
      if (json) emitJson(list);
      else process.stdout.write(`\n${domainTable(list)}\n`);
      return 0;
    }
    case 'add': {
      const added = await scoped(ctx, () => domains.add(app.app_id, domainArg!));
      if (json) {
        emitJson(added);
        return 0;
      }
      process.stdout.write(`  ${status.ok(`${added.hostname} is connected to ${app.slug}`)}\n`);
      process.stdout.write(domainRecordsText(added));
      process.stdout.write(`\n  Add the records at your DNS provider. Kortix checks them every few minutes.\n`);
      process.stdout.write(`  Check now: kortix apps domains verify ${app.slug} ${added.hostname} --wait\n`);
      process.stdout.write(`  ${dim(`Once active, the domain costs ${added.credits_per_month} credits per 30 days.`)}\n\n`);
      return 0;
    }
    case 'show':
    case 'get': {
      const list = await scoped(ctx, () => domains.list(app.app_id));
      const domain = pickDomain(list.domains, domainArg!);
      if (json) emitJson(domain);
      else process.stdout.write(`${domainRecordsText(domain)}\n`);
      return 0;
    }
    case 'verify':
    case 'check': {
      const list = await scoped(ctx, () => domains.list(app.app_id));
      const domainId = pickDomain(list.domains, domainArg!).domain_id;
      const check = () => scoped(ctx, () => domains.verify(app.app_id, domainId));
      const result = wait
        ? await waitForDomain(check, {
          seconds: wait,
          onCheck: (checked) => {
            if (!json && !SETTLED.has(checked.status)) process.stderr.write(`  ${dim(`${checked.status}: ${checked.message ?? ''}`)}\n`);
          },
        })
        : await check();
      if (json) emitJson(result);
      else process.stdout.write(`${domainRecordsText(result)}\n`);
      // --wait promises a settled domain: exit 0 only when it is active.
      return wait && result.status !== 'active' ? 1 : 0;
    }
    case 'remove':
    case 'rm':
    case 'delete': {
      const list = await scoped(ctx, () => domains.list(app.app_id));
      const domain = pickDomain(list.domains, domainArg!);
      if (!yes) return fail(`Removing ${domain.hostname} stops the App answering there. Pass --yes.`);
      await scoped(ctx, () => domains.remove(app.app_id, domain.domain_id));
      if (json) emitJson({ domain_id: domain.domain_id, hostname: domain.hostname, removed: true });
      else process.stdout.write(`  ${status.ok(`removed ${domain.hostname}; its charge stops`)}\n`);
      return 0;
    }
    default:
      return fail(`unknown domains action "${action}"`);
  }
}
