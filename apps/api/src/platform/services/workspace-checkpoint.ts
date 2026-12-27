import { PlatinumHttpError, platinumJson, platinumJsonResponse, platinumRateLimitWaitMs } from '../../shared/platinum';

type Commit = {
  state?: string;
  reason?: string;
  command_ids?: unknown;
  commit_id?: string | null;
  head_commit_id?: string | null;
  commits?: unknown[];
};

interface Volume {
  id: string;
  name: string;
  region: string;
  type: string;
  head_commit_id: string | null;
  file_count: number;
  forked_from?: { volume_id: string; commit_id: string } | null;
}

const path = (name: string) => `/v1/volumes/${encodeURIComponent(name)}`;

function retryDelay(err: unknown, attempt: number): number | null {
  if (attempt >= 3) return null;
  const limited = platinumRateLimitWaitMs(err, { maxMs: 30_000 });
  if (limited !== null) return limited;
  if (err instanceof PlatinumHttpError && err.status < 500 && err.status !== 408) return null;
  return 250 * attempt;
}

function pending(err: unknown): Commit | null {
  if (!(err instanceof PlatinumHttpError) || err.status !== 503) return null;
  try {
    const body = JSON.parse(err.body) as Commit;
    return body.reason === 'commit_pending' ? body : null;
  } catch {
    return null;
  }
}

/** Only polls and explicit rate refusals are replayable. A lost initial response
 * may already have started a commit, so never guess which checkpoint it took. */
export async function commitWorkspace(name: string, origin?: string): Promise<string | null> {
  const deadline = Date.now() + 120_000;
  let ids: string[] | undefined;
  let failures = 0;
  for (;;) {
    const left = deadline - Date.now();
    if (left <= 0) throw new Error('Workspace commit timed out');
    let job: Commit;
    try {
      const { status, body } = await platinumJsonResponse<Commit>(
        `${path(name)}/commit`,
        {
          method: 'POST',
          headers: { Prefer: 'respond-async, wait=10' },
          body: JSON.stringify({ command_ids: ids }),
          signal: AbortSignal.timeout(Math.min(left, 20_000)),
        },
        origin,
      );
      if (status === 200 && body.state === undefined) {
        const at = body.commit_id ?? body.head_commit_id;
        if (typeof at === 'string' && at.length) return at;
        if (!ids && body.commit_id === null && body.head_commit_id === null && body.commits?.length === 0) return null;
        throw new Error('Workspace commit returned no checkpoint');
      }
      job = body;
    } catch (err) {
      const running = pending(err);
      if (!running) {
        const delay = retryDelay(err, ++failures);
        if (delay === null || (!ids && platinumRateLimitWaitMs(err) === null) || Date.now() + delay >= deadline) throw err;
        await Bun.sleep(delay);
        continue;
      }
      job = running;
    }
    const commands = job.command_ids;
    if (!Array.isArray(commands) || !commands.length || !commands.every((v) => typeof v === 'string' && v)) {
      throw new Error('Pending workspace commit is missing command IDs');
    }
    ids ??= commands;
    await Bun.sleep(100);
  }
}

async function lookup(name: string, origin?: string): Promise<Volume> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await platinumJson<Volume>(path(name), { signal: AbortSignal.timeout(10_000) }, origin);
    } catch (err) {
      const delay = retryDelay(err, attempt);
      if (delay === null) throw err;
      await Bun.sleep(delay);
    }
  }
}

export async function checkWorkspaceIdentity(name: string, id: string, origin?: string, region?: string): Promise<void> {
  const current = await lookup(id, origin);
  if (current.id !== id || current.name !== name || (region && current.region !== region)) {
    throw new Error('Workspace copy no longer matches this session');
  }
}

/** A fork gets its own head. Its forked_from pair identifies the snapshot we requested. */
export async function copyWorkspace(
  source: { name: string; location: string | null; copyId?: string },
  destination: string,
  origin?: string,
): Promise<string> {
  const volume = await lookup(source.copyId ?? source.name, origin);
  if (!volume.id || volume.name !== source.name || volume.type !== 'block' ||
      (source.copyId && source.copyId !== volume.id) || (source.location && source.location !== volume.region)) {
    throw new Error('Invalid workspace source');
  }
  const at = await commitWorkspace(volume.id, origin);
  if (!at && (volume.head_commit_id !== null || volume.file_count !== 0)) throw new Error('Missing source checkpoint');
  const url = at ? `${path(volume.id)}/fork` : '/v1/volumes';
  const body = JSON.stringify(at ? { name: destination, at } : { name: destination, type: 'block' });
  for (let attempt = 1; ; attempt++) {
    let copy: Volume;
    try {
      copy = await platinumJson<Volume>(url, { method: 'POST', body, signal: AbortSignal.timeout(60_000) }, origin);
    } catch (err) {
      const delay = retryDelay(err, attempt);
      const conflict = err instanceof PlatinumHttpError && err.status === 409 && err.code === 'volume_exists';
      if (platinumRateLimitWaitMs(err) !== null && delay !== null) {
        await Bun.sleep(delay);
        continue;
      }
      if (!conflict && err instanceof PlatinumHttpError && err.status < 500 && err.status !== 408) throw err;
      // Resolve an ambiguous result by name. Only a proven absence permits a retry.
      try {
        copy = await lookup(destination, origin);
      } catch (readError) {
        if (!(readError instanceof PlatinumHttpError) || readError.status !== 404 || delay === null || conflict) throw err;
        await Bun.sleep(delay);
        continue;
      }
      if (!at) throw err; // An existing empty volume has no provenance to verify.
    }
    if (!copy.id || copy.name !== destination || copy.type !== 'block' || copy.region !== volume.region ||
        (at && (copy.forked_from?.volume_id !== volume.id || copy.forked_from.commit_id !== at))) {
      throw new Error('Workspace copy does not match the requested checkpoint');
    }
    return copy.id;
  }
}
