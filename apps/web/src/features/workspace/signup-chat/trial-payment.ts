import { stripePublishableKey } from '@/lib/env-config';

/**
 * The trial's card form on our own page: Stripe Checkout with our own layout
 * (`ui_mode: custom`). Stripe.js mounts its iframes for the card and the
 * wallets; no card data reaches Kortix. The rest of the app loads Stripe.js
 * `v3`, which has no `initCheckout`, so this is the dated build.
 */
const STRIPE_JS_URL = 'https://js.stripe.com/basil/stripe.js';
const LOAD_TIMEOUT_MS = 15_000;

interface StripeElement {
  mount: (target: HTMLElement) => void;
  destroy: () => void;
  on: (event: string, handler: (event: never) => void) => void;
}
type ConfirmResult = { type: 'success' } | { type: 'error'; error: { message?: string; code?: string } };
export interface TrialCheckout {
  createPaymentElement: (options?: object) => StripeElement;
  createExpressCheckoutElement: (options?: object) => StripeElement;
  changeAppearance: (appearance: object) => void;
  confirm: (options: { redirect: 'if_required'; expressCheckoutConfirmEvent?: unknown }) => Promise<ConfirmResult>;
}
type StripeFactory = (key: string) => {
  initCheckout: (options: { fetchClientSecret: () => Promise<string>; elementsOptions: object }) => Promise<TrialCheckout>;
};

let loading: Promise<StripeFactory> | null = null;

/** Stripe.js, once. A failed load may be tried again. */
export function loadTrialStripe(): Promise<StripeFactory> {
  loading ??= new Promise<StripeFactory>((resolve, reject) => {
    const script = Object.assign(document.createElement('script'), { src: STRIPE_JS_URL, async: true });
    const timer = setTimeout(() => reject(new Error('Stripe.js timed out')), LOAD_TIMEOUT_MS);
    script.onload = () => {
      clearTimeout(timer);
      const factory = (window as unknown as { Stripe?: StripeFactory }).Stripe;
      if (factory) resolve(factory);
      else reject(new Error('Stripe.js is missing'));
    };
    script.onerror = () => {
      clearTimeout(timer);
      reject(new Error('Stripe.js did not load'));
    };
    document.head.appendChild(script);
  }).catch((error: unknown) => {
    loading = null;
    throw error;
  });
  return loading;
}

export async function openTrialCheckout(clientSecret: string): Promise<TrialCheckout> {
  const key = stripePublishableKey();
  if (!key) throw new Error('No Stripe key');
  const factory = await loadTrialStripe();
  return factory(key).initCheckout({ fetchClientSecret: async () => clientSecret, elementsOptions: { appearance: trialAppearance() } });
}

/** A theme color as Stripe reads it: `rgb()`. Our tokens are `oklch()`, which its iframe refuses. */
function themeColor(token: string): string {
  const context = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  const value = getComputedStyle(document.documentElement).getPropertyValue(token).trim();
  if (!context || !value) return '';
  context.fillStyle = value;
  context.fillRect(0, 0, 1, 1);
  const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
  return `rgb(${r}, ${g}, ${b})`;
}

/** Stripe's fields drawn as our inputs, in the current theme. */
export function trialAppearance(): object {
  const border = themeColor('--border');
  const foreground = themeColor('--foreground');
  const muted = themeColor('--muted-foreground');
  const surface = themeColor('--popover');
  return {
    theme: 'flat',
    variables: {
      colorPrimary: foreground,
      colorBackground: surface,
      colorText: foreground,
      colorTextSecondary: muted,
      colorTextPlaceholder: muted,
      colorDanger: themeColor('--destructive'),
      borderRadius: '8px',
      fontFamily: 'system-ui, sans-serif',
      fontSizeBase: '14px',
      spacingUnit: '3.5px',
    },
    rules: {
      '.Input': { border: `1px solid ${border}`, boxShadow: 'none' },
      '.Input:focus': { border: `1px solid ${foreground}`, boxShadow: 'none', outline: 'none' },
      '.Tab': { border: `1px solid ${border}`, boxShadow: 'none' },
      '.Tab--selected': { border: `1px solid ${foreground}`, boxShadow: 'none' },
      '.Block': { border: `1px solid ${border}`, boxShadow: 'none' },
    },
  };
}
