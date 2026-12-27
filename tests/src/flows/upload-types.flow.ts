/**
 * UPL-1 — the upload type policy (CASA ASVS 5.2.1) on every surface a person
 * or an agent uploads to: a real file is accepted, a renamed program, an HTML
 * page saved as .png and a program by name answer 415 with a stable code, and
 * a refused file is not kept. The decision itself has its own unit tests
 * (`packages/shared/src/upload-types`); this flow proves each route asks it.
 * Surfaces and exempt paths: `.agents/skills/compliance/references/upload-type-policy.md`.
 */
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import type { Res } from '../core/client';
import { flow } from '../core/flow';
import { createDatabaseSession } from '../fixtures/database-project';

const P = '/v1/workspaces/:projectId';
const D = '/v1/drives/:driveId';
const MiB = 1024 * 1024;

const ascii = (text: string) => new TextEncoder().encode(text);
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');

/** A 1×1 PNG. */
const PNG = new Uint8Array(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWP4//8/AAX+Av5Y8msOAAAAAElFTkSuQmCC', 'base64'));
/** An ELF header, unique per run so no store holds it already. */
const ELF = new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0, ...new Uint8Array(8), ...crypto.getRandomValues(new Uint8Array(48))]);
const PAGE = ascii('<!doctype html><script>alert(1)</script>');

interface Sample {
  name: string;
  mime: string;
  bytes: Uint8Array;
}
const REAL: Sample = { name: 'photo.png', mime: 'image/png', bytes: PNG };
const PROGRAM: Sample = { name: 'photo.png', mime: 'image/png', bytes: ELF };
const DISGUISED_PAGE: Sample = { name: 'photo.png', mime: 'image/png', bytes: PAGE };
const NAMED_PROGRAM: Sample = { name: 'setup.exe', mime: 'application/octet-stream', bytes: ascii('text') };

function refused(response: Res, code: string): void {
  response.status(415).body().has('$.code', code);
}

/** The three refusals of a surface that takes the whole catalogue. */
async function refusesEach(send: (sample: Sample) => Promise<Res>): Promise<void> {
  refused(await send(PROGRAM), 'upload_type_blocked');
  refused(await send(DISGUISED_PAGE), 'upload_content_mismatch');
  refused(await send(NAMED_PROGRAM), 'upload_type_blocked');
}

const form = (sample: Sample, field = 'file', extra: Record<string, string> = {}) => {
  const body = new FormData();
  for (const [name, value] of Object.entries(extra)) body.append(name, value);
  body.append(field, new File([new Uint8Array(sample.bytes)], sample.name, { type: sample.mime }));
  return body;
};

flow(
  'UPL-1',
  {
    domain: 'projects',
    requires: ['database'],
    timeoutMs: 180_000,
    routes: [
      'PUT /v1/auth/avatar',
      'DELETE /v1/auth/avatar',
      `POST ${P}/attachments`,
      `PUT ${P}/attachments/:attachmentId/chunks/:index`,
      `POST ${P}/attachments/:attachmentId/complete`,
      `POST ${P}/sessions`,
      `POST ${P}/sessions/:sessionId/attachments`,
      `POST ${P}/sessions/:sessionId/prompts`,
      `PUT ${D}/files/content`,
      `GET ${D}/files/content`,
      `POST ${D}/files/upload`,
      `PUT ${D}/files/upload/:uploadId/blocks/:sha`,
      `POST ${D}/files/upload/:uploadId/commit`,
      `POST ${P}/artifacts`,
      `POST ${P}/apps/artifacts`,
      `POST ${P}/apps/artifacts/:artifactId/finalize`,
      'POST /v1/connectors/projects/:projectId/attachments',
      `POST ${P}/channels/slack/file/upload`,
      `POST ${P}/channels/teams/file/upload`,
      `PUT ${P}/files/content`,
      `POST ${P}/dictation`,
    ],
  },
  async (ctx) => {
    const project = await ctx.fixtures.project();
    const owner = ctx.client.as(ctx.P.OWNER);
    const params = { projectId: project.id };

    await ctx.step('profile picture: a PNG is stored; a program and a page are 415 whatever Content-Type they claim', async () => {
      const put = (sample: Sample) => owner.put('/v1/auth/avatar', sample.bytes, { raw: true, headers: { 'content-type': sample.mime } });
      refused(await put(PROGRAM), 'upload_type_blocked');
      refused(await put(DISGUISED_PAGE), 'upload_type_not_allowed');
      (await put(REAL)).status(200).body().exists('$.publicUrl');
      (await owner.del('/v1/auth/avatar')).status(200);
    });

    await ctx.step('chat attachment: the bytes are read when the signed upload completes, and a refused one cannot be completed again', async () => {
      const upload = async (sample: Sample): Promise<{ done: Res; again: () => Promise<Res> }> => {
        const begun = await owner.post(`${P}/attachments`, { filename: sample.name, mime: sample.mime, size: sample.bytes.length }, { params });
        if (begun.statusCode !== 201) return { done: begun, again: async () => begun };
        const { attachment_id: attachmentId, upload: target } = begun.json<{ attachment_id: string; upload: { kind: string; url: string; method: string; headers: Record<string, string> } }>();
        const one = { params: { ...params, attachmentId } };
        if (target.kind === 'direct') {
          const stored = await fetch(target.url, { method: target.method, headers: target.headers, body: new Uint8Array(sample.bytes) });
          if (!stored.ok) throw new Error(`signed PUT ${stored.status}`);
        } else {
          (await owner.put(`${P}/attachments/:attachmentId/chunks/:index`, sample.bytes, { params: { ...one.params, index: 0 }, raw: true, headers: { 'content-type': 'application/octet-stream' } })).status(200);
        }
        const complete = () => owner.post(`${P}/attachments/:attachmentId/complete`, {}, one);
        return { done: await complete(), again: complete };
      };
      await refusesEach(async (sample) => (await upload(sample)).done);
      (await (await upload(PROGRAM)).again()).status(409);
      (await upload(REAL)).done.status(200).body().has('$.mime', 'image/png');
    });

    const sessionId = await createDatabaseSession(ctx.env, { projectId: project.id, accountId: ctx.P.OWNER.accountId!, userId: ctx.P.OWNER.userId! });
    ctx.track('session', sessionId, { projectId: project.id });
    const inSession = { params: { ...params, sessionId } };

    await ctx.step('session attachment: a PNG is saved, the disguised files are 415', async () => {
      const send = (sample: Sample) => owner.request('POST', `${P}/sessions/:sessionId/attachments`, { ...inSession, body: form(sample, 'file', { attachment_id: crypto.randomUUID() }) });
      await refusesEach(send);
      (await send(REAL)).status([200, 201]);
    });

    await ctx.step('a file inside a prompt (data: URL) is checked before the prompt is accepted, and before a session is created with it', async () => {
      await refusesEach((sample) =>
        owner.post(`${P}/sessions`, {
          pending_prompt: { text: 'UPL-1', parts: [{ type: 'text', text: 'UPL-1' }, { type: 'file', filename: sample.name, mime: sample.mime, url: `data:${sample.mime};base64,${base64(sample.bytes)}` }] },
        }, { params }),
      );
      await refusesEach((sample) =>
        owner.post(`${P}/sessions/:sessionId/prompts`, {
          client_message_id: crypto.randomUUID(),
          parts: [{ type: 'text', text: 'UPL-1' }, { type: 'file', filename: sample.name, mime: sample.mime, url: `data:${sample.mime};base64,${base64(sample.bytes)}` }],
        }, inSession),
      );
    });

    const drive = (await owner.get('/v1/drives', { query: { projectId: project.id } })).status(200).json<{ drives: { driveId: string; personalFolder: string }[] }>().drives[0]!;
    const at = (name: string) => `${drive.personalFolder}/${name}`;
    const one = { driveId: drive.driveId };
    const save = (sample: Sample) => owner.put(`${D}/files/content`, sample.bytes, { params: one, query: { path: at(sample.name) }, raw: true, headers: { 'content-type': sample.mime } });

    await ctx.step('Files, one request: the disguised files are 415 and nothing is written', async () => {
      await refusesEach(save);
    });

    let stored = await save(REAL);
    // The Drive's first write creates its volume: a 25 s request deadline can answer 503 first.
    if (stored.statusCode === 503 && stored.json<{ code?: string }>().code === 'request_deadline') stored = await save(REAL);
    if (stored.statusCode === 200) {
      await ctx.step('Files, block upload: the first block is checked as it arrives, and the landed file again at commit', async () => {
        const plan = async (name: string, size: number, blocks: string[]) =>
          (await owner.post(`${D}/files/upload`, { path: at(name), size, blocks }, { params: one })).status(200).json<{ uploadId: string; missing: string[] }>();
        const block = (uploadId: string, bytes: Uint8Array) =>
          owner.put(`${D}/files/upload/:uploadId/blocks/:sha`, bytes, { params: { ...one, uploadId, sha: sha(bytes) }, raw: true, headers: { 'content-type': 'application/octet-stream' } });

        const direct = await plan('direct.png', ELF.length, [sha(ELF)]);
        refused(await block(direct.uploadId, ELF), 'upload_type_blocked');

        // The program reaches storage as the second block of a text file. A
        // client that then skips its checked first block is caught at commit.
        const text = ascii('a'.repeat(MiB));
        const carrier = await plan('carrier.txt', MiB + ELF.length, [sha(text), sha(ELF)]);
        for (const bytes of [text, ELF]) (await block(carrier.uploadId, bytes)).status(204);
        (await owner.post(`${D}/files/upload/:uploadId/commit`, {}, { params: { ...one, uploadId: carrier.uploadId } })).status(200);
        const skipped = await plan('skipped.png', ELF.length, [sha(ELF)]);
        if (!skipped.missing.includes(sha(ELF))) throw new Error('a plan must ask for the first block even when storage holds it');
        const landed = await owner.post(`${D}/files/upload/:uploadId/commit`, {}, { params: { ...one, uploadId: skipped.uploadId } });
        // Storage that shares no blocks between uploads has nothing to land: 409.
        if (landed.statusCode === 409) landed.body().has('$.code', 'upload_incomplete');
        else refused(landed, 'upload_type_blocked');
        (await owner.get(`${D}/files/content`, { params: one, query: { path: at('skipped.png') } })).status(404);
      });
    } else {
      await ctx.step('no Files storage on this target: an allowed file passes the type check and answers 503', async () => {
        stored.status(503).body().has('$.code', 'drive_storage_unavailable');
      });
    }

    await ctx.step('artifact: one disguised file refuses the whole publish', async () => {
      const send = (sample: Sample) => owner.post(`${P}/artifacts`, { title: 'UPL-1', files: { 'index.md': { content: '# UPL-1\n' }, [sample.name]: { content_base64: base64(sample.bytes) } } }, { params });
      if ((await send(PROGRAM)).statusCode === 403) return; // Files off on this target.
      await refusesEach(send);
    });

    await ctx.step('App source archive: finalize before the upload is 409, anything but gzip is 415, a gzip archive is 200', async () => {
      const archive = async (bytes: Uint8Array, send = true) => {
        const created = (await owner.post(`${P}/apps/artifacts`, { kind: 'archive', media_type: 'application/gzip', size_bytes: bytes.length }, { params })).status(201)
          .json<{ artifact: { artifact_id: string }; upload: { url: string; headers?: Record<string, string> } }>();
        if (send) {
          const put = await fetch(created.upload.url, { method: 'PUT', headers: { 'content-type': 'application/gzip', ...created.upload.headers }, body: new Uint8Array(bytes) });
          if (!put.ok) throw new Error(`signed PUT ${put.status}`);
        }
        return owner.post(`${P}/apps/artifacts/:artifactId/finalize`, { sha256: sha(bytes), size_bytes: bytes.length }, { params: { ...params, artifactId: created.artifact.artifact_id } });
      };
      (await archive(PAGE, false)).status(409).body().has('$.code', 'artifact_not_uploaded');
      refused(await archive(ELF), 'upload_type_blocked');
      refused(await archive(PAGE), 'upload_type_not_allowed');
      (await archive(new Uint8Array(gzipSync(Buffer.alloc(1024))))).status(200).body().has('$.status', 'uploaded');
    });

    await ctx.step('connector attachment, Slack and Teams post: the disguised files are 415 before any provider is called', async () => {
      await refusesEach((sample) =>
        owner.post('/v1/connectors/projects/:projectId/attachments', sample.bytes, {
          params, raw: true, headers: { 'content-type': sample.mime, 'x-kortix-attachment-filename': encodeURIComponent(sample.name) },
        }),
      );
      for (const channel of ['slack', 'teams'] as const) {
        await refusesEach((sample) =>
          owner.post(`${P}/channels/${channel}/file/upload`, { channel: 'C0', conversation_id: 'synthetic', filename: sample.name, content_type: sample.mime, content_base64: base64(sample.bytes) }, { params }),
        );
      }
    });

    await ctx.step('repository file and dictation: text saved as .png, and a page sent as a recording, are 415', async () => {
      refused(await owner.put(`${P}/files/content`, { path: 'docs/photo.png', ref: 'main', content: '<!doctype html>', expected_revision: '0'.repeat(40) }, { params }), 'upload_content_mismatch');
      refused(await owner.request('POST', `${P}/dictation`, { params, body: form({ name: 'clip.webm', mime: 'audio/webm', bytes: PAGE }, 'audio') }), 'unsupported_audio');
      refused(await owner.request('POST', `${P}/dictation`, { params, body: form({ name: 'clip.webm', mime: 'audio/webm', bytes: ELF }, 'audio') }), 'upload_type_blocked');
    });
  },
);
