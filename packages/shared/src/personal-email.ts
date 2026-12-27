// Shared personal/free/disposable email policy for API lead classification and web gating.
import freeEmailDomains from 'free-email-domains';

// Providers missing from the daily DNS-validated `free-email-domains` data:
// privacy/alias relays, paid personal providers, regional variants, and
// classic disposables. Keep every entry lowercase and matched by exact domain
// or a parent label.
const EXTRA_PERSONAL_EMAIL_DOMAINS = [
  // Alias and privacy-relay providers
  'privaterelay.appleid.com',
  'mozmail.com',
  'relay.firefox.com',
  'simplelogin.com',
  'simplelogin.io',
  'slmail.me',
  '8shield.net',
  'addy.io',
  'anonaddy.com',
  'anonaddy.me',
  'passinbox.com',
  // Personal email providers missing from the daily list
  'hey.com',
  'mailbox.org',
  'countermail.com',
  'startmail.com',
  'mailo.com',
  'mailo.net',
  'outlook.co.uk',
  'aol.it',
  'bbox.fr',
  'aliceadsl.fr',
  'dir.bg',
  'yandex.com.tr',
  'tiscali.cz',
  'volny.cz',
  'rambler.ua',
  'orange.re',
  'yahoo.sk',
  'yahoo.bg',
  'yahoo.hr',
  'yahoo.si',
  'yahoo.rs',
  'yahoo.ba',
  'yahoo.mk',
  'yahoo.lt',
  'yahoo.lv',
  'yahoo.ee',
  'yahoo.ch',
  'yahoo.lu',
  // Classic disposable providers missing from the daily list
  '10minutemail.com',
  'luxusmail.org',
  'temp-mail.io',
  'trashdevil.com',
  'spamgourmet.net',
  'spamgourmet.org',
  'xoxy.net',
] as const;

const PERSONAL_EMAIL_DOMAINS: ReadonlySet<string> = new Set([
  ...freeEmailDomains.map((domain) => domain.toLowerCase()),
  ...EXTRA_PERSONAL_EMAIL_DOMAINS,
]);

/** Domain portion of an email, lowercased — or `null` if unparseable. */
export function emailDomain(email?: string | null): string | null {
  const at = email?.trim().toLowerCase().lastIndexOf('@') ?? -1;
  if (!email || at < 0) return null;
  const domain = email
    .trim()
    .toLowerCase()
    .slice(at + 1);
  return domain || null;
}

const LOCAL_LABEL = /^[\p{L}\p{N}!#$%&'*+/=?^_`{|}~-]+$/u;
const DOMAIN_LABEL = /^[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?$/u;
const TLD = /^(?:[\p{L}]{2,63}|xn--[a-z0-9-]{2,59})$/iu;

/** True for a syntactically valid address with a multi-label domain and TLD. */
export function isValidEmailAddress(email?: string | null): boolean {
  if (!email) return false;
  const value = email.trim();
  if (value.length < 3 || value.length > 254) return false;
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (/\s/.test(char) || code < 0x20 || code === 0x7f) return false;
  }
  const at = value.indexOf('@');
  if (at <= 0 || at !== value.lastIndexOf('@') || at === value.length - 1) return false;

  const local = value.slice(0, at);
  if (local.length > 64) return false;
  if (!local.split('.').every((label) => LOCAL_LABEL.test(label))) return false;

  const domain = value.slice(at + 1).toLowerCase();
  if (domain.length > 253) return false;
  const labels = domain.split('.');
  if (labels.length < 2) return false;
  if (!labels.every((label) => DOMAIN_LABEL.test(label))) return false;
  return TLD.test(labels.at(-1) ?? '');
}

/** True when the address is a known personal, free, alias or disposable provider. */
export function isPersonalEmail(email?: string | null): boolean {
  const domain = emailDomain(email);
  if (!domain) return false;
  let current = domain;
  while (current.includes('.')) {
    if (PERSONAL_EMAIL_DOMAINS.has(current)) return true;
    current = current.slice(current.indexOf('.') + 1);
  }
  return false;
}

/** True only for a valid address on a custom company domain. */
export function isWorkEmail(email?: string | null): boolean {
  return isValidEmailAddress(email) && !isPersonalEmail(email);
}

export type CompanyEmailError = 'invalid' | 'personal';

/** Why an address fails the company-email gate, or `null` when it passes. */
export function companyEmailError(email?: string | null): CompanyEmailError | null {
  if (!isValidEmailAddress(email)) return 'invalid';
  return isPersonalEmail(email) ? 'personal' : null;
}
