import { cn } from '@kortix/ui';
import Image from 'next/image';

import { PhoneShot, WindowDots } from '@/features/marketing/surfaces/frames';

/** The ring accent and nothing else, the same in both themes: a light tint on top, the full accent at the bottom. */
const BLUE = 'bg-[linear-gradient(in_oklab_to_bottom,color-mix(in_oklab,var(--ring)_40%,white),var(--ring))]';

/**
 * The app on the accent gradient: the desktop app, or the phone app for a phone
 * visitor. `phone` is null until the browser answers; CSS picks by pointer and
 * width until then, so the panel is right on the first paint and does not swap.
 */
export function AppPanel({ phone, alt }: { phone: boolean | null; alt: string }) {
  return (
    <div className={cn('mt-12 overflow-hidden rounded-3xl px-5 pt-12 sm:px-16 sm:pt-16', BLUE)}>
      <div className="kx-hero-frame">
        {/* Both windows run off the bottom of the panel. The phone is cropped to a
            fixed height; the desktop window pulls the panel's edge up by a share of
            its own width, so it is cropped by the same amount at every width. */}
        <div className={cn('h-[23rem]', phone === null ? 'hidden max-sm:pointer-coarse:block' : !phone && 'hidden')}>
          <PhoneShot name="permission" />
        </div>
        <div className={cn('-mb-[10%] w-[190%] sm:w-full', phone === null ? 'max-sm:pointer-coarse:hidden' : phone && 'hidden')}>
          <DesktopWindow alt={alt} />
        </div>
      </div>
    </div>
  );
}

/**
 * The shipped web app as the desktop shell renders it (macOS, 1440x900 at 2x),
 * shot in both themes on 2026-12-30 with synthetic data. It runs off the bottom
 * of the panel. The shell leaves the top-left corner to the native window
 * controls; the dots stand in for them.
 */
function DesktopWindow({ alt }: { alt: string }) {
  const shot = {
    width: 2880,
    height: 1800,
    sizes: '(min-width: 1152px) 1010px, (min-width: 640px) 90vw, 175vw',
    fetchPriority: 'high',
  } as const;
  return (
    <div className="bg-background relative w-full overflow-hidden rounded-t-xl">
      {/* Lazy on purpose: the browser skips the shot of the other theme. */}
      <Image {...shot} alt={alt} src="/images/desktop-app/session-artifact-light.webp" className="block h-auto w-full dark:hidden" />
      <Image {...shot} alt={alt} src="/images/desktop-app/session-artifact-dark.webp" className="hidden h-auto w-full dark:block" />
      <span /* audit:allow device art: the window controls sit at a fixed spot in the title bar */ className="absolute top-[1.8%] left-[1.3%] origin-top-left scale-50 lg:scale-100">
        <WindowDots />
      </span>
    </div>
  );
}
