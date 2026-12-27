import { redirect } from 'next/navigation';

/**
 * /workspaces/[id]/bot-templates — the old Agent template library. Agents no
 * longer start from a template, so the old address opens the Agents page.
 */
export default async function BotTemplatesRoute({ params }: { params: Promise<{ id: string; locale: string }> }) {
  const { id } = await params;
  redirect(`/workspaces/${id}/agent`);
}
