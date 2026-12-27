/**
 * The two calls a session tree needs (One Tree Plan P2; `workspace-tree.ts`
 * has the contract). kortixd and the `kortix` CLI both send the session's own
 * credential through here. The credential goes to the API's origin only: the
 * archive may answer `302` to a signed store URL, which gets none.
 */
import { stripTrailingSlashes } from './utils/string';
import { parseSessionTreeAnswer, type SessionTreeAnswer, type SessionTreeRequest } from './workspace-tree';
import type { SessionTreeSource } from './workspace-tree-fs';

export interface SessionTreeApi {
  /** With or without the `/v1` suffix. */
  apiUrl: string;
  workspaceId: string;
  sessionId: string;
  token: string;
  fetchImpl?: typeof fetch;
  /** Longer than one answer of the API (15 s of building). */
  askTimeoutMs?: number;
  archiveTimeoutMs?: number;
  /** Told each refusal of the API (status, body), and each success with null. */
  onAnswer?: (status: number, body: string | null) => void;
}

export class SessionTreeApiError extends Error {
  constructor(
    message: string,
    /** Null: the API did not answer, or not with the contract. */
    readonly status: number | null,
    readonly code: string | null = null,
    readonly retryAfterMs: number | null = null,
  ) {
    super(message);
    this.name = 'SessionTreeApiError';
  }
}

const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));

async function refused(api: SessionTreeApi, res: Response, what: string): Promise<SessionTreeApiError> {
  const text = (await res.text().catch(() => '')).slice(0, 2_000);
  api.onAnswer?.(res.status, text);
  let body: { error?: unknown; message?: unknown; code?: unknown } = {};
  try {
    body = (JSON.parse(text) as typeof body | null) ?? {};
  } catch {
    // Not JSON: the status says enough.
  }
  const message = [body.error, body.message].find((value): value is string => typeof value === 'string');
  const wait = Number(res.headers.get('retry-after') ?? Number.NaN);
  return new SessionTreeApiError(message ?? `${what} answered ${res.status}`, res.status, typeof body.code === 'string' ? body.code : null, Number.isFinite(wait) ? wait * 1000 : null);
}

export function sessionTreeSource(api: SessionTreeApi): SessionTreeSource {
  const send = api.fetchImpl ?? fetch;
  const origin = stripTrailingSlashes(api.apiUrl.trim()).replace(/\/v1$/, '');
  const auth = { Authorization: `Bearer ${api.token}` };
  return {
    async ask(request: SessionTreeRequest): Promise<SessionTreeAnswer | null> {
      let res: Response;
      try {
        res = await send(`${origin}/v1/workspaces/${encodeURIComponent(api.workspaceId)}/sessions/${encodeURIComponent(api.sessionId)}/config-tree`, {
          method: 'POST',
          headers: { ...auth, 'Content-Type': 'application/json' },
          body: JSON.stringify(request),
          redirect: 'error',
          signal: AbortSignal.timeout(api.askTimeoutMs ?? 30_000),
        });
      } catch (error) {
        throw new SessionTreeApiError(`the workspace files request failed: ${reason(error)}`, null);
      }
      if (res.status === 404) {
        void res.body?.cancel().catch(() => undefined);
        return null;
      }
      if (!res.ok) throw await refused(api, res, 'the workspace files request');
      api.onAnswer?.(res.status, null);
      try {
        return parseSessionTreeAnswer(await res.json());
      } catch (error) {
        throw new SessionTreeApiError(`the workspace files answer does not read: ${reason(error)}`, null);
      }
    },

    async archive(url: string): Promise<AsyncIterable<Uint8Array>> {
      if (!url.startsWith('/v1/')) throw new SessionTreeApiError('the archive address is not an API path', null);
      const signal = AbortSignal.timeout(api.archiveTimeoutMs ?? 180_000);
      const get = async (target: string, headers: Record<string, string>) => {
        try {
          return await send(target, { headers, redirect: 'manual', signal });
        } catch (error) {
          throw new SessionTreeApiError(`the workspace files download failed: ${reason(error)}`, null);
        }
      };
      let res = await get(`${origin}${url}`, auth);
      if (res.status >= 300 && res.status < 400) {
        void res.body?.cancel().catch(() => undefined);
        const target = URL.parse(res.headers.get('location') ?? '', `${origin}${url}`);
        if (target?.protocol !== 'https:' && target?.protocol !== 'http:') throw new SessionTreeApiError('the archive redirect names no address', res.status);
        res = await get(target.toString(), {});
      }
      if (!res.ok) throw await refused(api, res, 'the workspace files download');
      if (!res.body) throw new SessionTreeApiError('the archive has no body', res.status);
      return res.body as unknown as AsyncIterable<Uint8Array>;
    },
  };
}
