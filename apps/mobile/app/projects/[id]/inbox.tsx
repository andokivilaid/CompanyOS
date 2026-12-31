/**
 * `/projects/[id]/inbox` — the caller's notifications across every project
 * (KRTX-1742), opened from the bell at the top right of project home. The project stack
 * (ProjectScreen) registers this route and provides the project through
 * ProjectRouteProvider. See InboxPage.
 */
import { PageBody } from '@/components/kortix/page-body';
import { PageFrame } from '@/components/kortix/page-frame';
import { InboxPage } from '@/components/notifications/InboxPage';
import { useProjectRoute } from '@/components/session/ProjectRoutes';

export default function ProjectInboxScreen() {
  const { openDrawer } = useProjectRoute();
  return (
    <PageBody frame={<PageFrame title="Inbox" onOpenDrawer={openDrawer} />}>
      <InboxPage />
    </PageBody>
  );
}
