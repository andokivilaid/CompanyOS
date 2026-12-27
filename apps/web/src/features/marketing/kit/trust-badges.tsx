import Link from '@/components/site-link';
import { useTranslations } from '@/i18n/use-translations';
import Image from 'next/image';

const LINK_CLASS = 'outline-ring block rounded-full focus-visible:outline-2 focus-visible:outline-offset-2';
const OUTLINE_CLASS = 'fill-foreground/5 stroke-muted-foreground';
const SEAL_BACKING = 'bg-white before:bg-white';

export function TrustBadges({ linkOrigin = '', diameter = 64 }: { linkOrigin?: string; diameter?: 56 | 64 | 96 } = {}) {
  const t = useTranslations('trustBadges');
  const href = `${linkOrigin}/security`;

  return (
    <ul className="flex shrink-0 flex-wrap items-center gap-2">
      <li>
        {/* The AICPA seal authorization expires 18 Dec 2027. Renew or remove it by then.
            The PNG is a direct rasterization of the supplied EPS, including its transparency.
            Back the disc and the off-disc ® separately; neither backing clips the artwork. */}
        <a
          href="https://www.aicpa.org/soc4so"
          target="_blank"
          rel="noopener noreferrer"
          className={`${LINK_CLASS} ${SEAL_BACKING} relative before:absolute before:left-[91%] before:top-[90%] before:size-[4%] before:-translate-1/2 before:rounded-full`}
        >
          <Image
            src="/marketing/trust/aicpa-soc2-seal.png"
            alt={t('soc2TypeII')}
            width={diameter}
            height={diameter}
            className="relative"
            unoptimized
          />
        </a>
      </li>
      <li>
        <Link href={href} aria-label={t('gdpr')} className={LINK_CLASS}>
          <svg viewBox="3.5 3.5 49 49" width={diameter} height={diameter} aria-hidden className="text-foreground">
            <circle cx="28" cy="28" r="24" className={OUTLINE_CLASS} />
            {Array.from({ length: 12 }, (_, index) => (
              <path
                key={index}
                d="m28 7.5.6 1.8h1.9L29 10.4l.6 1.8L28 11.1l-1.6 1.1.6-1.8-1.5-1.1h1.9Z"
                transform={`rotate(${index * 30} 28 28)`}
                className="fill-muted-foreground"
              />
            ))}
            <text x="28" y="32" textAnchor="middle" fontSize="11" fontWeight="600" fill="currentColor">
              {t('gdprMark')}
            </text>
          </svg>
        </Link>
      </li>
    </ul>
  );
}
