import { redirect } from 'next/navigation';

/**
 * /workspaces/[id]/tasks — the old Tasks page. Work goes through an Agent's
 * chat, so the old address opens the Agents page.
 */
export default async function TasksRoute({ params }: { params: Promise<{ id: string; locale: string }> }) {
  const { id } = await params;
  redirect(`/workspaces/${id}/agent`);
}
