/** SESS-71: absence is the only signal that lets a client select legacy storage. */
import { flow } from '../core/flow';
import { createDatabaseSession } from '../fixtures/database-project';

const base = '/v1/workspaces/:workspaceId/sessions/:sessionId/workspace-volume';
const files = `${base}/files`;

flow('SESS-71', {
  domain: 'sessions', requires: ['database'], timeoutMs: 120_000,
  routes: [
    `GET ${base}`, `GET ${files}`, `GET ${files}/content`, `GET ${files}/find`,
    `PUT ${files}/content`, `POST ${files}/mkdir`, `POST ${files}/move`, `DELETE ${files}`,
  ],
}, async (ctx) => {
  const team = await ctx.fixtures.team();
  const project = await team.project();
  const owner = ctx.client.as(ctx.P.OWNER);
  const path = '/workspace/report.txt';
  for (const [metadata, status, code] of [
    [{}, 404, 'no_workspace_volume'],
    [{ workspace_volume: null }, 503, 'workspace_volume_invalid'],
  ] as const) {
    const sessionId = await createDatabaseSession(ctx.env, {
      projectId: project.id, accountId: team.id, userId: ctx.P.OWNER.userId!, metadata,
    });
    ctx.track('session', sessionId, { projectId: project.id });
    const params = { workspaceId: project.id, sessionId };
    await ctx.step(`discovery, listing, ranged download and both searches return ${status} ${code}`, async () => {
      (await owner.get(base, { params })).status(status).body().has('$.code', code);
      (await owner.get(files, { params, query: { path: '/workspace' } })).status(status).body().has('$.code', code);
      (await owner.get(`${files}/content`, { params, query: { path }, headers: { Range: 'bytes=0-3' } })).status(status).body().has('$.code', code);
      (await owner.get(`${files}/find`, { params, query: { query: 'report' } })).status(status).body().has('$.code', code);
      (await owner.get(`${files}/find`, { params, query: { pattern: 'sample' } })).status(status).body().has('$.code', code);
    });
    await ctx.step(`no write operation can turn ${code} into a success`, async () => {
      (await owner.put(`${files}/content`, 'sample', { params, query: { path }, raw: true, headers: { 'Content-Type': 'text/plain' } })).status(status).body().has('$.code', code);
      (await owner.post(`${files}/mkdir`, { path: '/workspace/notes' }, { params })).status(status).body().has('$.code', code);
      (await owner.post(`${files}/move`, { from: path, to: '/workspace/next.txt' }, { params })).status(status).body().has('$.code', code);
      (await owner.del(files, { params, query: { path } })).status(status).body().has('$.code', code);
    });
  }
});
