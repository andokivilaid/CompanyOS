'use client';

import { KortixLogo } from '@kortix/ui/kortix-logo';
import { useBranding } from '@kortix/ui/internal/branding/branding-provider';

import { DitherField } from '@/features/marketing/kit/dither-field';

/**
 * The frame every Kortix sign-in surface shares (`/auth`, forgot password,
 * reset password): one centered column under the Kortix symbol, with the
 * landing footer CTA's blue dither band fading in from the top of the page.
 * KortixLogo swaps in a branded instance's own icon; such an instance gets no
 * dither band.
 */
export function useKortixAuthFrame() {
  const branded = useBranding() !== null;
  return {
    centered: true,
    backdrop: branded ? undefined : <AuthDitherBand />,
    mark: <KortixLogo variant="icon" size={28} className="text-foreground" />,
  };
}

/** The landing footer CTA's dither band: the same field, height and two-layer mask. */
function AuthDitherBand() {
  return (
    <div className="h-81.5 [mask-image:linear-gradient(to_bottom,#000,transparent_150px),radial-gradient(50%_300px_at_50%_0,#000,transparent)]">
      <DitherField className="text-kortix-base" />
    </div>
  );
}
