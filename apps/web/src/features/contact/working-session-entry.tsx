'use client';

import { useState } from 'react';

import { track } from '@/lib/track';

import { DemoQualifierModal } from './lazy-demo-qualifier-modal';
import { WorkEmailForm } from './work-email-form';
import { useWorkingSessionCopy } from './working-session-copy';

/** Email is kept in memory only. Only the completed intake reaches Sales. */
export function WorkingSessionEntry({ source }: { source: 'landing-hero' }) {
  const t = useWorkingSessionCopy();
  const [open, setOpen] = useState(false);
  const [intakeEmail, setIntakeEmail] = useState('');

  return (
    <>
      <WorkEmailForm
        submitLabel={t('cta')}
        onSubmit={(email) => {
          setIntakeEmail(email);
          setOpen(true);
          track('demo_opened', { source, location: window.location.pathname });
        }}
      />
      {intakeEmail && (
        <DemoQualifierModal
          key={intakeEmail}
          open={open}
          onOpenChange={setOpen}
          calNamespace={`working-session-${source}`}
          source={source}
          defaultEmail={intakeEmail}
        />
      )}
    </>
  );
}
