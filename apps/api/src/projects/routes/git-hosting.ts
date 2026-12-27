import { GitHostingCreateBody, createGitHubHostingRepository } from '../git-hosting-github-create';
import { createRoute, z } from '@hono/zod-openapi';
import { HTTPException } from 'hono/http-exception';
import { auth, errors, json } from '../../openapi';
import { readJsonObject } from '../../shared/http-body';
import { gitAdminScope } from '../lib/git-admin-scope';
import { projectsApp } from '../lib/app';
import { newBrowserBinding, setBrowserBindingCookie } from '../../connectors/oauth2-browser-binding';
import { gitHostingProviders, gitHostingConfiguration, gitHostingConnection, startGitHostingConnection, resolveGitHostingCredential, gitHostingRepositories } from '../git-hosting';

const Params = z.object({ workspaceId: z.string().uuid(), provider: z.enum(gitHostingProviders) });
const Repository = z.object({ id: z.string(), name: z.string(), full_name: z.string(), clone_url: z.string(), default_branch: z.string(), private: z.boolean() });
export function registerGitHostingRoutes(): void {
  projectsApp.openapi(createRoute({ method: 'get', path: '/{workspaceId}/git/providers', operationId: 'git.providers.list', 'x-kortix-action': 'project.settings.write', 'x-kortix-exposure': 'human', tags: ['git'], summary: 'List Git hosting providers and their connection state', ...auth,
    request: { params: Params.pick({ workspaceId: true }) }, responses: { 200: json(z.object({ providers: z.array(z.object({ provider: z.enum(gitHostingProviders), configured: z.boolean(), missing_secrets: z.array(z.string()), connected: z.boolean(), connection_id: z.string().nullable() })) }), 'Git hosting capabilities'), ...errors(403,404) } }), async c => {
    const scope = await gitAdminScope(c);
    const providers = await Promise.all(gitHostingProviders.map(async provider => {
      const connection = await gitHostingConnection(scope.projectId, scope.accountId, provider);
      return { ...gitHostingConfiguration(provider), connected: connection?.connected ?? false, connection_id: connection?.connectionId ?? null };
    }));
    return c.json({ providers });
  });
  projectsApp.openapi(createRoute({ method: 'post', path: '/{workspaceId}/git/providers/{provider}/connect', operationId: 'git.providers.connect', 'x-kortix-action': 'project.settings.write', 'x-kortix-exposure': 'human', tags: ['git'], summary: 'Start an OAuth connection to a Git hosting provider', ...auth,
    request: { params: Params, body: { content: { 'application/json': { schema: z.object({ return_to: z.string().optional() }) } }, required: false } }, responses: { 200: json(z.object({ authorization_url: z.string(), connection_id: z.string() }), 'OAuth authorization'), ...errors(400,403,404,409) } }), async c => {
    const scope = await gitAdminScope(c);
    const body = z.object({ return_to: z.string().optional() }).safeParse(await readJsonObject(c));
    if (!body.success) throw new HTTPException(400, { message: 'Invalid connection request' });
    const browserBinding = newBrowserBinding();
    const started = await startGitHostingConnection({ ...scope, browserBinding, provider: c.req.valid('param').provider, requestUrl: c.req.url, returnTo: body.data.return_to });
    // The connect popup opens in this browser: bind the sign-in to it.
    setBrowserBindingCookie(c, { stateHash: started.stateHash, browserBinding, callbackUrl: started.callbackUrl });
    return c.json({ authorization_url: started.authorization_url, connection_id: started.connection_id });
  });
  projectsApp.openapi(createRoute({ method: 'get', path: '/{workspaceId}/git/providers/{provider}/repositories', operationId: 'git.providers.repositories.list', 'x-kortix-action': 'project.settings.write', 'x-kortix-exposure': 'human', tags: ['git'], summary: 'List repositories the Git hosting connection can reach', ...auth,
    request: { params: Params, query: z.object({ connection_id: z.string().uuid(), query: z.string().max(200).optional() }) }, responses: { 200: json(z.object({ repositories: z.array(Repository) }), 'Repositories'), ...errors(403,404,409,502) } }), async c => {
    const scope = await gitAdminScope(c); const provider = c.req.valid('param').provider; const query = c.req.valid('query');
    const token = await resolveGitHostingCredential({ ...scope, provider, connectionId: query.connection_id });
    const result = await gitHostingRepositories(provider, token, { query: query.query });
    return c.json({ repositories: result.repositories ?? [] });
  });
  projectsApp.openapi(createRoute({ method: 'post', path: '/{workspaceId}/git/providers/{provider}/repositories', operationId: 'git.providers.repositories.create', 'x-kortix-action': 'project.settings.write', 'x-kortix-exposure': 'human', tags: ['git'], summary: 'Create an empty repository on the Git hosting provider', ...auth,
    request: { params: Params, body: { content: { 'application/json': { schema: GitHostingCreateBody } } } }, responses: { 200: json(z.object({ repository: Repository }), 'Created repository'), ...errors(400,403,404,409,502) } }), async c => {
    const scope = await gitAdminScope(c); const provider = c.req.valid('param').provider; const body = c.req.valid('json');
    if (body.installation_id && body.github_user_token) {
      if (provider !== 'github') throw new HTTPException(400, { message: 'GitHub App credentials require the GitHub provider' });
      return c.json(await createGitHubHostingRepository({ installation_id: body.installation_id, github_user_token: body.github_user_token, name: body.name, namespace: body.namespace }));
    }
    if (!body.connection_id) throw new HTTPException(400, { message: 'connection_id required' });
    const token = await resolveGitHostingCredential({ ...scope, provider, connectionId: body.connection_id });
    const result = await gitHostingRepositories(provider, token, { create: body });
    if (!result.repository) throw new HTTPException(502, { message: 'Repository creation failed' });
    return c.json({ repository: result.repository });
  });
}
