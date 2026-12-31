'use client';

import { encode } from 'uqr';

import { cn } from '../../lib/utils';
import { useTranslations } from '../../i18n';
import { KortixLogo } from '../../primitives/kortix-logo';

/**
 * The redirect a scan opens: iOS goes to the App Store, Android to Google Play.
 * Always the live site, never this deployment's own origin: a phone cannot open
 * `localhost`, and dev asks it for a password. The stores are the same anyway.
 */
export const MOBILE_QR_URL = 'https://kortix.com/download/mobile';

/** QR modules as ONE path, one unit per module. */
export function qrPath(text: string): { size: number; d: string } {
  const { data, size } = encode(text, { border: 0, ecc: 'M' });
  let d = '';
  data.forEach((row, y) =>
    row.forEach((on, x) => {
      if (on) d += `M${x} ${y}h1v1h-1z`;
    }),
  );
  return { size, d };
}

/** The middle square the logo takes, in modules. Odd, as every QR side is, so it centres on the grid. */
const LOGO_MODULES = 9;
/** The side of a corner marker, in modules. Fixed by the QR standard. */
const MARKER = 7;
/** The small alignment square near the bottom right corner, in modules. A scanner needs its edges, so it is not dotted. */
const ALIGNMENT = 5;

/**
 * The branded code: a dot per module, without the three corner markers and
 * the alignment square (drawn as rounded shapes) and without the middle square
 * (the logo's). It uses error
 * correction H, which restores up to 30% of the code; the square is about 7%.
 */
export function qrDots(text: string): { size: number; d: string; markers: [number, number][] } {
  const { data, size } = encode(text, { border: 0, ecc: 'H' });
  const far = size - MARKER;
  const markers: [number, number][] = [
    [0, 0],
    [far, 0],
    [0, far],
  ];
  const inside = (x: number, y: number, left: number, top: number, side: number) =>
    x >= left && x < left + side && y >= top && y < top + side;
  const middle = (size - LOGO_MODULES) / 2;
  const alignment = size - MARKER - 2;
  let d = '';
  data.forEach((row, y) =>
    row.forEach((on, x) => {
      if (!on || inside(x, y, middle, middle, LOGO_MODULES)) return;
      if (inside(x, y, alignment, alignment, ALIGNMENT)) return;
      if (markers.some(([left, top]) => inside(x, y, left, top, MARKER))) return;
      d += `M${x} ${y + 0.5}a.5 .5 0 1 0 1 0a.5 .5 0 1 0 -1 0z`;
    }),
  );
  return { size, d, markers };
}

const PLAIN = qrPath(MOBILE_QR_URL);
const BRANDED = qrDots(MOBILE_QR_URL);

/**
 * One QR code for both stores: the redirect sends the scanning phone to its own
 * store, so the visitor never picks one.
 *
 * Dark modules on a white tile in both themes: phone cameras read
 * dark-on-light reliably, and many Android scanners reject an inverted code.
 * The tile's padding is the quiet zone.
 */
export function MobileStoreQr({ className }: { className?: string }) {
  const t = useTranslations('mobileAppPromo');

  return (
    <div className={cn('size-24 shrink-0 rounded-lg border bg-white p-2', className)}>
      <svg
        viewBox={`0 0 ${PLAIN.size} ${PLAIN.size}`}
        className='size-full'
        shapeRendering='crispEdges'
        role='img'
        aria-label={t('qrLabel')}
        data-qr-url={MOBILE_QR_URL}
      >
        <path d={PLAIN.d} fill='#000' />
      </svg>
    </div>
  );
}

/**
 * The same code in the brand's look: light dots on a black tile in both themes,
 * rounded corner markers, the Kortix mark in the middle. For a large code only
 * (`size-40`): it is denser than the plain one, and an old scanner app may
 * reject light on dark, so always show the store links beside it.
 */
export function BrandedStoreQr({ className }: { className?: string }) {
  const t = useTranslations('mobileAppPromo');

  return (
    <div className={cn('relative size-40 shrink-0 rounded-2xl bg-black p-3.5 text-white', className)}>
      <svg
        viewBox={`0 0 ${BRANDED.size} ${BRANDED.size}`}
        className='size-full'
        role='img'
        aria-label={t('qrLabel')}
        data-qr-url={MOBILE_QR_URL}
      >
        <path d={BRANDED.d} fill='currentColor' />
        {BRANDED.markers.map(([x, y]) => (
          <g key={`${x}-${y}`}>
            <rect x={x + 0.5} y={y + 0.5} width={6} height={6} rx={1.4} fill='none' stroke='currentColor' />
            <rect x={x + 2} y={y + 2} width={3} height={3} rx={0.7} fill='currentColor' />
          </g>
        ))}
        <g transform={`translate(${BRANDED.size - MARKER - 2} ${BRANDED.size - MARKER - 2})`}>
          <rect x={0.5} y={0.5} width={4} height={4} rx={0.9} fill='none' stroke='currentColor' />
          <rect x={2} y={2} width={1} height={1} rx={0.3} fill='currentColor' />
        </g>
      </svg>
      <span
        aria-hidden
        className='absolute inset-0 m-auto grid size-7 place-items-center rounded-lg bg-white text-black'
      >
        <KortixLogo variant='icon' size={16} />
      </span>
    </div>
  );
}
