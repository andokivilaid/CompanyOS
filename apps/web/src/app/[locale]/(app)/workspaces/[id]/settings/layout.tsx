import type { Metadata } from 'next';
import type { ReactNode } from 'react';

import { workspaceSettingsMetadata } from '@/features/workspace/project-admin/workspace-settings-metadata';

import { SimpleSettingsLayout } from './simple-settings-layout';

type SettingsLayoutProps = { children: ReactNode; params: Promise<{ id: string }> };

/**
 * The tab title: "<Section> · Workspace settings · <workspace>". This layout
 * sets the template, a page below a section fills in its label.
 */
export async function generateMetadata({ params }: SettingsLayoutProps): Promise<Metadata> {
  const { id } = await params;
  return workspaceSettingsMetadata(id);
}

/** Keep the settings dashboard mounted across section switches. */
export default async function WorkspaceSettingsRouteLayout({ children, params }: SettingsLayoutProps) {
  const { id } = await params;
  return <SimpleSettingsLayout projectId={id}>{children}</SimpleSettingsLayout>;
}
