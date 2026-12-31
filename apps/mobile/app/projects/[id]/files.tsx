/**
 * `/projects/[id]/files` — the project's files, opened from the drawer's
 * Files nav pill (the project dock, which had its own `page:files-nav`
 * entry to the same page, was removed). Its PageHeader shows the hamburger,
 * which opens the project drawer. The project comes from
 * ProjectRouteProvider: a drawer push carries no route params.
 */
import { PageBody } from '@/components/kortix/page-body';
import { PageFrame } from '@/components/kortix/page-frame';
import { FilesNavPage } from '@/components/pages/FilesNavPage';
import { useCoveringRoute, useProjectRoute } from '@/components/session/ProjectRoutes';
import { PAGE_TABS } from '@/stores/tab-store';

export default function ProjectFilesScreen() {
  const { projectId, openDrawer } = useProjectRoute();
  // A session opened from the drawer replaces this page with the view.
  useCoveringRoute();

  const page = PAGE_TABS['page:files-nav'];
  return (
    <PageBody frame={<PageFrame large title={page.label} onOpenDrawer={openDrawer} />}>
      <FilesNavPage page={page} projectId={projectId} onOpenDrawer={openDrawer} />
    </PageBody>
  );
}
