/**
 * Custom domains of an App (./domains.ts):
 *
 *   GET    /v1/projects/:projectId/apps/:appId/domains                     project.app.read
 *   POST   /v1/projects/:projectId/apps/:appId/domains                     project.app.write
 *   GET    /v1/projects/:projectId/apps/:appId/domains/:domainId           project.app.read
 *   POST   /v1/projects/:projectId/apps/:appId/domains/:domainId/verify    project.app.write
 *   DELETE /v1/projects/:projectId/apps/:appId/domains/:domainId           project.app.write
 */
import { createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { auth, errors, json } from '../openapi';
import { projectsApp } from '../projects/surface';
import type { AppEnv } from '../types';
import { APP_DOMAIN_CREDITS_PER_MONTH } from '../billing/services/tiers';
import { AppAccountUnfundedError, assertAppAccountFunded } from './limits';
import { authorizedProject, visibleApp } from './route-access';
import {
  addAppDomain,
  APP_DOMAIN_STATUSES,
  AppDomainError,
  appDomainsAvailability,
  checkAppDomainNow,
  findAppDomain,
  listAppDomains,
  MAX_DOMAINS_PER_ACCOUNT,
  MAX_DOMAINS_PER_APP,
  requestAppDomainRemoval,
  serializeAppDomain,
} from './domains';
import { DomainEdgeError } from './domain-edge';

const DnsRecord = z.object({
  type: z.enum(['TXT', 'CNAME']),
  name: z.string().openapi({ description: 'The record name, as a full domain name.' }),
  value: z.string(),
  purpose: z.enum(['ownership', 'routing']).openapi({
    description: '`ownership`: proves you control the domain. `routing`: sends its traffic to Kortix. ' +
      'For a root domain (`acme.com`), use an ALIAS, ANAME or flattened CNAME record.',
  }),
  done: z.boolean().openapi({ description: 'Kortix saw the record.' }),
});

const AppDomain = z
  .object({
    domain_id: z.string().uuid(),
    hostname: z.string(),
    status: z.enum(APP_DOMAIN_STATUSES).openapi({
      description: '`pending`: waiting for the TXT record. `connecting`: ownership proven, the App answers on the domain, ' +
        'waiting for the CNAME record and the certificate. `active`: served over HTTPS. `failed`: see `message`, then verify again.',
    }),
    url: z.string(),
    message: z.string().nullable().openapi({ description: 'What is missing or wrong; null when nothing is.' }),
    dns_records: z.array(DnsRecord),
    credits_per_month: z.number().int(),
    next_charge_at: z.string().nullable(),
    verified_at: z.string().nullable(),
    activated_at: z.string().nullable(),
    last_checked_at: z.string().nullable(),
    created_at: z.string(),
  })
  .openapi('KortixAppDomain');

const AppDomainList = z
  .object({
    available: z.boolean().openapi({ description: 'False when this Kortix deployment cannot serve custom domains.' }),
    reason: z.string().nullable(),
    cname_target: z.string().nullable().openapi({ description: 'The name every domain points its CNAME record at.' }),
    credits_per_month: z.number().int().openapi({ description: `Each active domain costs ${APP_DOMAIN_CREDITS_PER_MONTH} credits per 30 days.` }),
    max_domains: z.number().int(),
    domains: z.array(AppDomain),
  })
  .openapi('KortixAppDomainList');

const AppParams = z.object({ workspaceId: z.string().uuid(), appId: z.string().uuid() });
const DomainParams = AppParams.extend({ domainId: z.string().uuid() });

function domainErrorResponse(c: Context<AppEnv>, error: unknown) {
  if (error instanceof AppDomainError) return c.json({ error: error.message, code: error.code }, error.status);
  if (error instanceof DomainEdgeError) return c.json({ error: error.message, code: error.code }, error.code === 'app_domain_taken' ? 409 : 503);
  if (error instanceof AppAccountUnfundedError) return c.json({ error: error.message, code: error.reason, ...error.detail }, 402);
  return null;
}

/** The project, the App and the permission, or the Response to answer. */
async function loadApp(c: Context<AppEnv>, projectId: string, appId: string, permission: 'read' | 'write') {
  const loaded = await authorizedProject(c, projectId, permission);
  if (loaded instanceof Response) return loaded;
  const app = await visibleApp(projectId, appId, loaded);
  if (!app) return c.json({ error: 'Not found' }, 404);
  return { loaded, app };
}

export function registerAppDomainRoutes(): void {
  projectsApp.openapi(
    createRoute({
      method: 'get', path: '/{workspaceId}/apps/{appId}/domains', operationId: 'apps.domains.list', 'x-kortix-action': 'project.app.read', 'x-kortix-exposure': 'agent', tags: ['apps'], summary: "List an App's custom domains", ...auth,
      description: 'The custom domains connected to the App, with the DNS records each one needs and what is missing. ' +
        `An active domain costs ${APP_DOMAIN_CREDITS_PER_MONTH} credits per 30 days. Needs project.app.read.`,
      request: { params: AppParams },
      responses: { 200: json(AppDomainList, 'Custom domains'), ...errors(403, 404) },
    }),
    async (c) => {
      const { workspaceId: projectId, appId } = c.req.valid('param');
      const found = await loadApp(c, projectId, appId, 'read');
      if (found instanceof Response) return found;
      const availability = appDomainsAvailability();
      const target = availability.available ? availability.cnameTarget : null;
      const rows = await listAppDomains(found.app.appId);
      return c.json({
        available: availability.available,
        reason: availability.available ? null : availability.reason,
        cname_target: target,
        credits_per_month: APP_DOMAIN_CREDITS_PER_MONTH,
        max_domains: MAX_DOMAINS_PER_APP,
        domains: rows.map((row) => serializeAppDomain(row, target)),
      }, 200);
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'post', path: '/{workspaceId}/apps/{appId}/domains', operationId: 'apps.domains.create', 'x-kortix-action': 'project.app.write', 'x-kortix-exposure': 'agent', tags: ['apps'], summary: 'Connect a custom domain to an App', ...auth,
      description: 'Adds a domain you own, such as `app.acme.com`, and checks its DNS at once. The answer lists two DNS records: ' +
        'a TXT record that proves you control the domain, and a CNAME record that points it at Kortix. Add both at your DNS ' +
        'provider, then verify. Kortix checks again every few minutes. An App has at most ' +
        `${MAX_DOMAINS_PER_APP} domains, and an account at most ${MAX_DOMAINS_PER_ACCOUNT}. Once active, a domain costs ${APP_DOMAIN_CREDITS_PER_MONTH} credits per 30 days. ` +
        'The same domain added again answers 200 with the existing one. Needs project.app.write.',
      request: {
        params: AppParams,
        body: { content: { 'application/json': { schema: z.object({ hostname: z.string().min(1).max(300).openapi({ example: 'app.acme.com' }) }) } } },
      },
      responses: {
        200: json(AppDomain, 'Already connected to this App'),
        201: json(AppDomain, 'Domain added'),
        ...errors(400, 402, 403, 404, 409, 503),
      },
    }),
    async (c) => {
      const { workspaceId: projectId, appId } = c.req.valid('param');
      const { hostname } = c.req.valid('json');
      const found = await loadApp(c, projectId, appId, 'write');
      if (found instanceof Response) return found;
      try {
        await assertAppAccountFunded(found.app.accountId);
        const { row, created } = await addAppDomain({ app: found.app, hostname, userId: found.loaded.userId });
        // The records may already be in place (an agent often sets DNS first): check at once.
        const checked = await checkAppDomainNow(row).catch(() => row);
        return c.json(serializeAppDomain(checked), created ? 201 : 200);
      } catch (error) {
        const response = domainErrorResponse(c, error);
        if (response) return response;
        throw error;
      }
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'get', path: '/{workspaceId}/apps/{appId}/domains/{domainId}', operationId: 'apps.domains.get', 'x-kortix-action': 'project.app.read', 'x-kortix-exposure': 'agent', tags: ['apps'], summary: 'Get a custom domain', ...auth,
      description: 'One custom domain as last checked. Needs project.app.read.',
      request: { params: DomainParams },
      responses: { 200: json(AppDomain, 'Custom domain'), ...errors(403, 404) },
    }),
    async (c) => {
      const { workspaceId: projectId, appId, domainId } = c.req.valid('param');
      const found = await loadApp(c, projectId, appId, 'read');
      if (found instanceof Response) return found;
      const row = await findAppDomain(found.app.appId, domainId);
      if (!row) return c.json({ error: 'Not found' }, 404);
      return c.json(serializeAppDomain(row), 200);
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'post', path: '/{workspaceId}/apps/{appId}/domains/{domainId}/verify', operationId: 'apps.domains.verify', 'x-kortix-action': 'project.app.write', 'x-kortix-exposure': 'agent', tags: ['apps'], summary: 'Verify a custom domain', ...auth,
      description: 'Checks the DNS records now and moves the domain on: ownership proven → connecting, certificate issued → active. ' +
        'A domain checked in the last 10 seconds answers that check, and so does every check past 12 a minute in one account. ' +
        '`message` says what is still missing. Needs project.app.write.',
      request: { params: DomainParams },
      responses: { 200: json(AppDomain, 'Custom domain, checked'), ...errors(400, 402, 403, 404, 409, 503) },
    }),
    async (c) => {
      const { workspaceId: projectId, appId, domainId } = c.req.valid('param');
      const found = await loadApp(c, projectId, appId, 'write');
      if (found instanceof Response) return found;
      const row = await findAppDomain(found.app.appId, domainId);
      if (!row) return c.json({ error: 'Not found' }, 404);
      try {
        if (row.status === 'pending' || row.status === 'failed') await assertAppAccountFunded(found.app.accountId);
        return c.json(serializeAppDomain(await checkAppDomainNow(row)), 200);
      } catch (error) {
        const response = domainErrorResponse(c, error);
        if (response) return response;
        throw error;
      }
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'delete', path: '/{workspaceId}/apps/{appId}/domains/{domainId}', operationId: 'apps.domains.delete', 'x-kortix-action': 'project.app.write', 'x-kortix-exposure': 'agent', tags: ['apps'], summary: 'Remove a custom domain', ...auth,
      description: 'Stops serving the App on the domain and stops its monthly charge at once. Kortix then takes the domain off ' +
        'its edge; until it has, no other App can add it. Remove the DNS records at your provider too. Needs project.app.write.',
      request: { params: DomainParams },
      responses: { 204: { description: 'Removed' }, ...errors(400, 402, 403, 404, 409, 503) },
    }),
    async (c) => {
      const { workspaceId: projectId, appId, domainId } = c.req.valid('param');
      const found = await loadApp(c, projectId, appId, 'write');
      if (found instanceof Response) return found;
      const row = await findAppDomain(found.app.appId, domainId);
      if (!row) return c.json({ error: 'Not found' }, 404);
      try {
        await requestAppDomainRemoval(row);
      } catch (error) {
        const response = domainErrorResponse(c, error);
        if (response) return response;
        throw error;
      }
      return c.body(null, 204);
    },
  );
}
