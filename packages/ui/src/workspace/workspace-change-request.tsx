'use client';

import { getProject } from '@kortix/sdk';
import { contract, qk, useFeatureFlag } from '@kortix/sdk/react';
import { useQuery } from '@tanstack/react-query';
import { lazy, Suspense, useEffect, useState } from 'react';

import { ProjectFilesProvider } from '../files/project/context';
import {
  registerChangeRequestHost,
  setOpenChangeRequest,
  useChangeRequestStore,
} from '../internal/stores/change-request-store';
import { closeFileOverPage, registerFileOverPageHost, useFileOverPageStore } from '../internal/stores/file-over-page-store';
import { registerReviewItemHost, setOpenReviewItem, useReviewItemStore } from '../internal/stores/review-item-store';
import { useOptionalSidebar } from '../primitives/sidebar';
import { useUiPathname } from '../providers/ui-provider';
import { changeRequestToOpenHere } from './change-request-here';
import { reviewItemToOpenHere } from './review-item-here';

const ChangeRequestDetailDialog = lazy(() =>
  import('../files/project/components/change-request-detail-dialog').then((m) => ({ default: m.ChangeRequestDetailDialog })),
);

const FileOverPage = lazy(() => import('./file-over-page').then((m) => ({ default: m.FileOverPage })));

const ReviewItemOverPage = lazy(() => import('./review/review-item-over-page').then((m) => ({ default: m.ReviewItemOverPage })));

/** One change request over the page on screen, where it is read, merged or dismissed; `crId` null: closed. */
export function ChangeRequestOverPage({ projectId, crId, onChange }: { projectId: string; crId: string | null; onChange: (crId: string | null) => void }) {
  const project = useQuery({ queryKey: qk.project.summary(projectId), queryFn: () => getProject(projectId), ...contract('config') });
  return (
    <ProjectFilesProvider value={{ projectId, ref: project.data?.default_branch ?? 'main', defaultBranch: project.data?.default_branch }}>
      <Suspense fallback={null}>
        <ChangeRequestDetailDialog crId={crId} onClose={() => onChange(null)} onOpenChangeRequest={onChange} />
      </Suspense>
    </ProjectFilesProvider>
  );
}

/**
 * Every link to a change request, an output or an approval of this workspace opens it over the page on screen,
 * wherever the link stands: the sidebar, a list, a chat, a notification (`openChangeRequestHere`,
 * `openReviewItemHere`). Mounted once by the workspace's shell. With `kortix_v2_ux` off a change request
 * link goes to its page as before; an output or an approval opens in place in both states.
 */
export function WorkspaceChangeRequest({ projectId }: { projectId: string }) {
  const v2 = useFeatureFlag(projectId, 'kortix_v2_ux').enabled === true;
  return (
    <>
      <ReviewItemHost key={`review:${projectId}`} projectId={projectId} />
      {v2 ? <ChangeRequestHost key={projectId} projectId={projectId} /> : null}
      {v2 ? <FileOverPageHost key={`file:${projectId}`} projectId={projectId} /> : null}
    </>
  );
}

function ReviewItemHost({ projectId }: { projectId: string }) {
  const itemId = useReviewItemStore((state) => state.itemId);
  // Loaded with the first item, then kept so the dialog can close.
  const [used, setUsed] = useState(false);
  if (itemId && !used) setUsed(true);
  useEffect(() => registerReviewItemHost(projectId), [projectId]);
  useOpenLinksHere(projectId, reviewItemToOpenHere, setOpenReviewItem);
  return used ? (
    <Suspense fallback={null}>
      <ReviewItemOverPage projectId={projectId} itemId={itemId} onChange={setOpenReviewItem} />
    </Suspense>
  ) : null;
}

/** A file or an artifact opened from a chat stands over the page, beside that chat (`openFileOverPage`). */
function FileOverPageHost({ projectId }: { projectId: string }) {
  const shown = useFileOverPageStore((state) => state.shown);
  const pathname = useUiPathname();
  // Loaded with the first file, then kept so the window can close.
  const [used, setUsed] = useState(false);
  if (shown && !used) setUsed(true);
  useEffect(() => registerFileOverPageHost(projectId), [projectId]);
  useEffect(() => closeFileOverPage(), [pathname]);
  return used ? (
    <Suspense fallback={null}>
      <FileOverPage item={shown} onClose={closeFileOverPage} />
    </Suspense>
  ) : null;
}

function ChangeRequestHost({ projectId }: { projectId: string }) {
  const crId = useChangeRequestStore((state) => state.crId);
  useEffect(() => registerChangeRequestHost(projectId), [projectId]);
  useOpenLinksHere(projectId, changeRequestToOpenHere, setOpenChangeRequest);
  return crId ? <ChangeRequestOverPage projectId={projectId} crId={crId} onChange={setOpenChangeRequest} /> : null;
}

/** A plain click on a link `target` recognises opens it over the page; a modified click still opens the link's own page. */
function useOpenLinksHere(
  projectId: string,
  target: (href: string, projectId: string, pathname: string) => string | null,
  open: (id: string | null) => void,
) {
  const pathname = useUiPathname();
  const setOpenMobile = useOptionalSidebar()?.setOpenMobile;
  // It stands over one page: "Open session" or Back leaves it behind.
  useEffect(() => open(null), [pathname, open]);
  useEffect(() => {
    const onClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const link = event.target instanceof Element ? event.target.closest('a[href]') : null;
      if (!link || link.closest('[data-no-panel], [data-kx-desktop-tabs]')) return;
      const id = target(link.getAttribute('href')!, projectId, window.location.pathname);
      if (!id) return;
      event.preventDefault();
      // On a phone the sidebar is a sheet over the page.
      setOpenMobile?.(false);
      open(id);
    };
    // Capture: before the link's own handler, which navigates.
    document.addEventListener('click', onClick, true);
    return () => document.removeEventListener('click', onClick, true);
  }, [projectId, target, open, setOpenMobile]);
}
