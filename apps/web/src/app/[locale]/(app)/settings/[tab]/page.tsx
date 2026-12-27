'use client';

import { useParams } from 'next/navigation';

import { SettingsDoor } from '@/features/workspace/settings/settings-door';

/** `/settings/<tab>`: forwards to that tab on the settings page of the person's workspace. */
export default function SettingsTabPage() {
  const params = useParams<{ tab: string }>();
  return <SettingsDoor segment={params?.tab} />;
}
