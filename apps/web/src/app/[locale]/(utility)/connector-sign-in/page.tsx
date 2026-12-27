'use client';

/**
 * Connector sign-in launch page. Every connector OAuth sign-in passes through
 * it: the web settings page, the CLI, an agent's connect link, the mobile app
 * and the desktop app open it in the browser that finishes the sign-in.
 *
 * NOT in PUBLIC_ROUTES and NOT a desktop app path, on purpose. The middleware
 * bounces an anonymous visitor to /auth and returns them here. The desktop
 * shell opens it in the system browser, where the provider sign-in runs. The
 * page then binds the sign-in to this browser (`oauth2/launch` sets the
 * binding cookie) and sends it to the provider.
 */

import { ConnectorSignInLaunch } from '@/components/setup-links/connector-sign-in-launch';
import { AuthFrame } from '@kortix/ui/internal/auth/auth-card-shell';
import { Rise } from '@kortix/ui/internal/auth/auth-primitives';
import { useSearchParams } from 'next/navigation';

export default function ConnectorSignInPage() {
  const search = useSearchParams();
  return (
    <AuthFrame footerVariant="none" art={false}>
      <Rise>
        <ConnectorSignInLaunch
          workspaceId={search.get('workspace')}
          connectionId={search.get('connection')}
          ticket={search.get('ticket')}
        />
      </Rise>
    </AuthFrame>
  );
}
