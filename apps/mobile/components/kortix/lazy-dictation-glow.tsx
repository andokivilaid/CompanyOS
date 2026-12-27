import * as React from 'react';

type DictationGlowProps = React.ComponentProps<
  typeof import('@/components/kortix/dictation-glow').DictationGlow
>;

/**
 * `DictationGlow` without Skia at app start: the glow module (and Skia) loads
 * on the first take that records. It stays mounted afterwards, so the glow
 * still fades out when a take ends. Before the first take the real glow draws
 * nothing, so rendering null changes nothing on screen. The first take mounts
 * the glow inactive and turns it on one render later, so it fades in as before.
 */
export function DictationGlow(props: DictationGlowProps) {
  const [mounted, setMounted] = React.useState(false);
  const [ready, setReady] = React.useState(false);
  if (props.active && !mounted) setMounted(true);
  React.useEffect(() => {
    if (mounted) setReady(true);
  }, [mounted]);
  if (!mounted) return null;
  const Glow = (
    require('@/components/kortix/dictation-glow') as typeof import('@/components/kortix/dictation-glow')
  ).DictationGlow;
  return <Glow {...props} active={props.active && ready} />;
}
