/**
 * The Platinum Managed PI REST API (`/v1/agents`, `/v1/sessions`, `/v1/secrets`)
 * as this API calls it, at `config.managedPiTarget()`: MANAGED_PI_API_URL with
 * MANAGED_PI_API_KEY.
 * The key never leaves this module.
 */
import { config } from '../../../config';

export class ManagedPiHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
    message: string,
  ) {
    super(message);
    this.name = 'ManagedPiHttpError';
  }
}

function target(): { url: string; key: string } {
  const t = config.managedPiTarget();
  if (!t) throw new Error('Managed PI needs MANAGED_PI_API_URL and MANAGED_PI_API_KEY (both)');
  return t;
}

/** One call. The response as it came: streams and their status are the caller's. */
export function managedPiFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  const { url, key } = target();
  headers.set('authorization', `Bearer ${key}`);
  if (init.body !== undefined && !headers.has('content-type')) headers.set('content-type', 'application/json');
  return fetch(`${url}${path}`, { ...init, headers });
}

/** One JSON call; a non-2xx answer throws ManagedPiHttpError with Platinum's code and words. */
export async function managedPiJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await managedPiFetch(path, { ...init, signal: init.signal ?? AbortSignal.timeout(30_000) });
  const text = await res.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  if (!res.ok) {
    const b = (body && typeof body === 'object' ? body : {}) as { code?: unknown; error?: unknown };
    const code = typeof b.code === 'string' ? b.code : null;
    const words = typeof b.error === 'string' ? b.error : String(text).slice(0, 300);
    throw new ManagedPiHttpError(res.status, code, `Managed PI ${init.method ?? 'GET'} ${path} -> ${res.status}${code ? ` ${code}` : ''}: ${words}`);
  }
  return body as T;
}

/** A Platinum session as `GET /v1/sessions/:id` answers it (the fields this API reads). */
export interface ManagedPiSession {
  id: string;
  agent: { id: string; version: number };
  worker_status: string;
  status: string;
  last_event_seq: number;
  error: string | null;
  created_at: string;
}

export interface ManagedPiAgent {
  id: string;
  version: number;
}
