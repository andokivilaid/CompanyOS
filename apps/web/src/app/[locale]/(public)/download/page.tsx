import { KortixLogo } from '@/components/sidebar/kortix-logo';
import Link from '@/components/site-link';
import { ConsentGate } from '@/components/consent-gate';
import { DownloadCloseButton } from '@/features/marketing/download/close-button';
import type { DesktopOs } from '@kortix/ui/internal/lib/detect-os';
import { DESKTOP_ORDER } from '@kortix/ui/internal/lib/detect-os';
import { DownloadOptions } from '@/features/marketing/download/download-options';
import {
  formatSize,
  getDesktopRelease,
  pickDesktopAsset,
} from '@/features/marketing/download/releases';
import { localeStaticParams } from '@/i18n/static-params';
import { localizedMarketingMetadata } from '@/lib/seo/metadata';
import type { Metadata } from 'next';

// Prerendered once per locale like every marketing page, so a click opens it at
// once. The release fetch revalidates every 10 minutes (releases.ts); the
// visitor's platform is picked in the browser (DownloadOptions).
export const generateStaticParams = localeStaticParams;

export function generateMetadata(): Promise<Metadata> {
  return localizedMarketingMetadata('/download');
}

export default async function DownloadPage() {
  const release = await getDesktopRelease();

  // The size drops out of the meta line when GitHub is unreachable. Never a
  // placeholder, never a stale number.
  const sizes: Partial<Record<DesktopOs, string>> = {};
  if (release) {
    for (const os of DESKTOP_ORDER) {
      sizes[os] = formatSize(pickDesktopAsset(release.assets, os)?.size ?? 0);
    }
  }

  return (
    <main className="bg-background text-foreground relative min-h-dvh w-full overflow-x-clip">
      <ConsentGate />

      {/* This route renders no nav and no footer: the logo and the X are the ways out. */}
      <Link
        href="/"
        aria-label="Kortix"
        className="outline-ring hit-area-3 absolute top-5 left-5 z-10 rounded-sm focus-visible:outline-2 focus-visible:outline-offset-4 sm:left-8"
      >
        <KortixLogo variant="logomark" size={18} />
      </Link>
      <DownloadCloseButton />

      <div className="mx-auto w-full max-w-6xl px-5 pt-28 pb-32 sm:px-8">
        <DownloadOptions sizes={sizes} />
      </div>
    </main>
  );
}
