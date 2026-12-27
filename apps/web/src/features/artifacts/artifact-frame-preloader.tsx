'use client';

import { framesKeepAlive, pruneFrames, reloadFrame } from '@kortix/ui/apps';
import { prefetchArtifact, qk, useArtifacts } from '@kortix/sdk/react';
import type { Artifact, ArtifactDetail } from '@kortix/sdk';
import { useQueryClient } from '@tanstack/react-query';
import { usePathname } from 'next/navigation';
import { useEffect, useMemo, useState } from 'react';
import { isPreviewPoolSurface } from '@/features/workspace/project-layout/preview-pool-route';

import { artifactFrameKey, ensureArtifactFrame } from '@kortix/ui/artifacts';

/** The list is newest first; everything else loads on hover or first shown. */
const PRELOAD_LIMIT = 3;
const PRELOAD_CONCURRENCY = 2;

/** Warm artifact data and reusable frames after idle, only on `/apps` or `/artifacts` routes. */
export function ArtifactFramePreloader({ projectId }: { projectId: string }) {
  const pathname = usePathname();
  const activeRoute = pathname === null || isPreviewPoolSurface(pathname);
  const queryClient = useQueryClient();
  const list = useArtifacts(activeRoute ? projectId : null, { scope: 'all', limit: 200 });
  const [idle, setIdle] = useState(false);
  const work = useMemo(() => ({
    seen: new Set<string>(),
    revisions: new Map<string, string>(),
    content: new Map<string, string>(),
    queue: new Map<string, Artifact>(),
    active: 0,
    admitted: 0,
    stopped: false,
  }), [projectId, queryClient]);

  useEffect(() => {
    work.stopped = false;
    return () => { work.stopped = true; };
  }, [work]);

  useEffect(() => {
    if (!activeRoute) return;
    // Safari has no requestIdleCallback.
    const idleCallback = 'requestIdleCallback' in window;
    const handle = idleCallback
      ? window.requestIdleCallback(() => setIdle(true), { timeout: 2000 })
      : window.setTimeout(() => setIdle(true), 1500);
    return () => (idleCallback ? window.cancelIdleCallback(handle) : window.clearTimeout(handle));
  }, [activeRoute]);

  useEffect(() => queryClient.getQueryCache().subscribe((event) => {
    const key = event.query.queryKey;
    if (key[0] !== 'kx' || key[1] !== 'project' || key[2] !== projectId ||
        key[3] !== 'artifacts' || key[4] !== 'one' || typeof key[5] !== 'string') return;
    if (key[6] === 'current' && event.type === 'updated' && event.action.type === 'success') {
      const detail = queryClient.getQueryData<ArtifactDetail>(key);
      if (detail) {
        const revision = JSON.stringify([detail.entry_version, detail.version.files.map((file) => [file.path, file.size, file.revision])]);
        const previous = work.content.get(detail.artifact_id);
        work.content.set(detail.artifact_id, revision);
        if (previous !== undefined && previous !== revision) {
          reloadFrame(artifactFrameKey(detail), detail.version.view_url, true);
        }
      }
    }
    const status = event.query.state.error;
    const denied = status instanceof Error && 'status' in status && (status.status === 403 || status.status === 404);
    if (denied) {
      const prefix = `artifact:${key[5]}:`;
      pruneFrames(new Set(), (frame) => frame.startsWith(prefix), true);
    }
  }), [projectId, queryClient, work]);

  const artifacts = list.data;
  useEffect(() => {
    if (!artifacts || list.isPlaceholderData) return;
    // Only an unfiltered, non-full page proves absence. A full page may be truncated.
    // Absence is not revocation: an unlisted public artifact still opens by id. Drop its
    // idle frames, keep an open one, and re-read it: a 403/404 above removes that frame.
    if (artifacts.length < 200) {
      const visible = new Set(artifacts.map((artifact) => artifact.artifact_id));
      for (const [id] of work.revisions) {
        if (visible.has(id)) continue;
        pruneFrames(new Set(), (key) => key.startsWith(`artifact:${id}:`));
        void queryClient.invalidateQueries({ queryKey: [...qk.project.artifacts(projectId), 'one', id] });
        work.revisions.delete(id);
      }
    }
    const superseded = new Set<string>();
    for (const artifact of artifacts) {
      if (artifact.project_id !== projectId) continue;
      const key = artifactFrameKey(artifact);
      const previous = work.revisions.get(artifact.artifact_id);
      if (previous && previous !== key) superseded.add(previous);
      work.revisions.set(artifact.artifact_id, key);
    }
    // A truncated list says nothing about missing artifacts or historical frames.
    pruneFrames(new Set(), (key) => superseded.has(key));
    if (!activeRoute || !idle) return;
    work.queue.clear();
    for (const artifact of artifacts.slice(0, PRELOAD_LIMIT)) {
      if (artifact.project_id !== projectId) continue;
      const key = artifactFrameKey(artifact);
      if (!work.seen.has(key)) work.queue.set(key, artifact);
    }
    const drain = () => {
      while (!work.stopped && work.active < PRELOAD_CONCURRENCY && work.admitted < PRELOAD_LIMIT && work.queue.size) {
        const next = work.queue.entries().next().value;
        if (!next) break;
        const [key, artifact] = next;
        work.queue.delete(key);
        work.seen.add(key);
        work.active++;
        work.admitted++;
        // Without moveBefore a moved frame reloads anyway: preload only the data.
        // A file artifact is no page: an Office file in a frame would download.
        if (artifact.view_url && artifact.type !== 'file' && framesKeepAlive()) ensureArtifactFrame(key, artifact.view_url, artifact.title);
        void prefetchArtifact(queryClient, projectId, artifact.artifact_id).catch(() => {}).finally(() => {
          work.active--;
          drain();
        });
      }
    };
    drain();
  }, [activeRoute, artifacts, idle, list.isPlaceholderData, projectId, queryClient, work]);

  return null;
}
