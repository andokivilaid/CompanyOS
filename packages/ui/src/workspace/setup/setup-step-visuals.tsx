'use client';

import { KeyIcon } from '@phosphor-icons/react';
import { useState } from 'react';

import { useTranslations } from '../../i18n';
import { ConnectorLogo, type ConnectorLogoSize } from '../../internal/connector-logo/connector-logo';
import { installedConnectorLogoSource, resolveConnectorLogo } from '../../internal/connector-logo/connector-logo-source';
import { cn } from '../../lib/utils';
import { AvatarGroup, AvatarGroupCount } from '../../primitives/avatar';
import type { SetupStep } from './setup-steps';

export function StepLogo({
  step,
  size = 'lg',
  className,
}: {
  step: SetupStep;
  size?: ConnectorLogoSize;
  className?: string;
}) {
  if (step.kind === 'connector') {
    return <ConnectorLogo source={installedConnectorLogoSource(step.connector)} size={size} className={className} />;
  }
  if (step.kind === 'slack') return <ConnectorLogo source={{ nativeApp: 'slack' }} size={size} className={className} />;
  const tile = { xs: 'size-5 rounded-md', sm: 'size-6 rounded-md', md: 'size-8 rounded-lg', lg: 'size-9 rounded-lg', xl: 'size-14 rounded-2xl' }[size];
  const glyph = { xs: 'size-3', sm: 'size-3.5', md: 'size-4', lg: 'size-4', xl: 'size-6' }[size];
  return (
    <span className={cn('bg-muted flex shrink-0 items-center justify-center', tile, className)}>
      <KeyIcon className={cn('text-muted-foreground', glyph)} />
    </span>
  );
}

/**
 * Steps' logos as an overlapping stack, the rest as "+N". Every logo sits on
 * the same 28px tile, washed with its own colour: a blurred, scaled copy of
 * the logo at low opacity behind the mark. The logo hosts send no CORS
 * headers, so a canvas cannot read the colour; the browser blends it instead.
 * Each tile overlaps the one before it and is cut out of it by a ring in the
 * surface's own fill (`ringClassName`); the "+N" tile, last, is never hidden.
 */
export function StepLogoStack({
  steps,
  max = 3,
  ringClassName,
}: {
  steps: SetupStep[];
  max?: number;
  ringClassName: string;
}) {
  const shown = steps.slice(0, max);
  const more = steps.length - shown.length;
  // 7px corners on the 28px tile, 4px on the 18px mark inside it: between the
  // `rounded-md` (6px) and `rounded-lg` (8px) rungs by design (Jay, 2026-11-21),
  // the same curve at both sizes.
  const tile = cn('relative flex size-7 shrink-0 items-center justify-center rounded-[7px] ring-2', ringClassName); // audit:allow 7px logo tile, between rungs by request
  return (
    <AvatarGroup aria-hidden className="shrink-0 -space-x-1.5">
      {shown.map((step) => (
        <span key={step.id} className={cn(tile, 'bg-background isolate overflow-hidden')}>
          <LogoWash src={stepLogoImage(step)} />
          {/* The bare mark: the tile is its frame, so the logo's own border and fill go. */}
          <StepLogo step={step} size="xs" className="rounded-sm border-0 bg-transparent [&_img]:rounded-sm" /> {/* audit:allow 4px mark in the 7px tile; the img carries its own 6px */}
        </span>
      ))}
      {more > 0 ? (
        <AvatarGroupCount className={cn(tile, 'bg-muted text-muted-foreground w-auto min-w-7 px-1.5 text-xs font-medium tabular-nums')}>
          +{more}
        </AvatarGroupCount>
      ) : null}
    </AvatarGroup>
  );
}

/** The step's logo image URL, or null for a drawn mark (Slack, a secret's key) that has no image to wash with. */
function stepLogoImage(step: SetupStep): string | null {
  if (step.kind !== 'connector') return null;
  const logo = resolveConnectorLogo(installedConnectorLogoSource(step.connector));
  return logo.kind === 'image' ? logo.src : null;
}

/** The logo's colour as a faint fill: the image itself, blurred past recognition. A drawn mark gets the muted fill. */
function LogoWash({ src }: { src: string | null }) {
  const [failed, setFailed] = useState(false);
  if (!src || failed) return <span aria-hidden className="bg-muted absolute inset-0 -z-10" />;
  return (
    // eslint-disable-next-line @next/next/no-img-element -- third-party logos on arbitrary hosts; the Next loader adds nothing
    <img
      src={src}
      alt=""
      aria-hidden
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      draggable={false}
      onError={() => setFailed(true)}
      className="pointer-events-none absolute inset-0 -z-10 size-full scale-150 object-cover opacity-40 blur-sm select-none"
    />
  );
}

/** The words for one step: the verb that finishes it, whole or short. */
export function useStepCopy() {
  const t = useTranslations('workspaceSetup');
  return {
    action: (step: SetupStep) =>
      step.kind === 'connector'
        ? step.broken
          ? t('reconnect', { name: step.name })
          : t('connect', { name: step.name })
        : step.kind === 'secret'
          ? t('setSecret', { name: step.name })
          : t('addSlack'),
    /** The verb alone, for a row that already names the step. Slack keeps its own label. */
    short: (step: SetupStep) =>
      step.kind === 'connector'
        ? step.broken
          ? t('reconnectShort')
          : t('connectShort')
        : step.kind === 'secret'
          ? t('setShort')
          : undefined,
  };
}
