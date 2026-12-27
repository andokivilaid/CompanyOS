/**
 * `/projects/[id]/needs-you` — what waits on the caller in this project
 * (`kortix_bot`), opened from the button at the top right of project home.
 * The project stack (ProjectScreen) registers this route and provides the
 * project through ProjectRouteProvider. See NeedsYouPage.
 */
import { NeedsYouPage } from '@/components/bots/NeedsYouPage';

export default function ProjectNeedsYouScreen() {
  return <NeedsYouPage />;
}
