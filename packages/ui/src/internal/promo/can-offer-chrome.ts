import { isChromiumBrowser } from '../chrome/extension';
import { isDesktop } from '../lib/desktop';

/** A browser that can run the extension, or the desktop app, whose person has a browser too. Client only. */
export const canOfferChrome = (): boolean => isDesktop() || isChromiumBrowser(navigator.userAgent);
