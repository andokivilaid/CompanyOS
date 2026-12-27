import { describe, expect, test } from 'bun:test';

import {
  companyEmailError,
  emailDomain,
  isPersonalEmail,
  isValidEmailAddress,
  isWorkEmail,
} from './personal-email';

const GLOBAL_FREE_PROVIDERS = [
  'gmail.com',
  'googlemail.com',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'msn.com',
  'yahoo.com',
  'aol.com',
  'icloud.com',
  'me.com',
  'mac.com',
  'proton.me',
  'protonmail.com',
  'pm.me',
  'gmx.com',
  'gmx.de',
  'mail.com',
  'zoho.com',
  'yandex.ru',
  'fastmail.com',
  'tutanota.com',
  'web.de',
  't-online.de',
];

const REGIONAL_FREE_PROVIDERS = [
  'yahoo.es',
  'yahoo.co.uk',
  'yahoo.co.jp',
  'yahoo.com.au',
  'yahoo.sk',
  'outlook.fr',
  'outlook.de',
  'outlook.co.uk',
  'hotmail.it',
  'gmx.at',
  'free.fr',
  'orange.fr',
  'bbox.fr',
  'libero.it',
  'virgilio.it',
  'aol.it',
  'qq.com',
  '163.com',
  '126.com',
  'naver.com',
  'daum.net',
  'hanmail.net',
  'seznam.cz',
  'wp.pl',
  'o2.pl',
  'mail.ru',
  'rambler.ru',
  'yandex.com.tr',
  'hey.com',
  'mailo.com',
  'mailbox.org',
];

const DISPOSABLE_OR_ALIAS_PROVIDERS = [
  'mailinator.com',
  'guerrillamail.com',
  '10minutemail.com',
  'yopmail.com',
  'trashmail.com',
  'mail.tm',
  'temp-mail.io',
  'sharklasers.com',
  'simplelogin.com',
  'simplelogin.io',
  'slmail.me',
  'mozmail.com',
  'relay.firefox.com',
  'privaterelay.appleid.com',
  'addy.io',
  'anonaddy.me',
  'passinbox.com',
  'duck.com',
  'luxusmail.org',
];

const CUSTOM_COMPANY_DOMAINS = [
  'acme-example.com',
  'mail.acme-example.com',
  'acme-example.co.uk',
  'my-gmail-consulting.com',
  'gmail-corp.com',
  'mailinator-corp.com',
  'kortix.ai',
  'startup.io',
  'bücher.example',
];

describe('emailDomain', () => {
  test('extracts the lowercased domain after the last @, ignoring whitespace', () => {
    expect(emailDomain('user@corp.com')).toBe('corp.com');
    expect(emailDomain('  Manager@CORP.COM  ')).toBe('corp.com');
    expect(emailDomain('a@b@gmail.com')).toBe('gmail.com');
    expect(emailDomain('user+sales@acme-inc.com')).toBe('acme-inc.com');
  });

  test('returns null when absent or empty', () => {
    for (const email of ['nodomain', 'user@', '', null, undefined]) {
      expect(emailDomain(email), String(email)).toBeNull();
    }
  });
});

describe('isPersonalEmail', () => {
  test.each([
    ...GLOBAL_FREE_PROVIDERS,
    ...REGIONAL_FREE_PROVIDERS,
    ...DISPOSABLE_OR_ALIAS_PROVIDERS,
  ])('blocks personal or disposable domain %s', (domain) => {
    expect(isPersonalEmail(`test@${domain}`)).toBe(true);
    expect(isPersonalEmail(`  Test@${domain.toUpperCase()}  `)).toBe(true);
  });

  test('blocks subdomains of personal providers', () => {
    for (const domain of [
      'sub.mailinator.com',
      'mx.yahoo.es',
      'relay.mozmail.com',
      'mail.gmail.com',
    ]) {
      expect(isPersonalEmail(`test@${domain}`), domain).toBe(true);
    }
  });

  test('accepts custom company domains and subdomains, including provider-like names', () => {
    for (const domain of CUSTOM_COMPANY_DOMAINS) {
      expect(isPersonalEmail(`test@${domain}`), domain).toBe(false);
    }
    expect(isPersonalEmail('test@mail.acme-example.com')).toBe(false);
  });

  test('returns false for unparseable or empty input', () => {
    for (const email of ['', 'nodomain', 'user@', null, undefined]) {
      expect(isPersonalEmail(email), String(email)).toBe(false);
    }
  });
});

describe('isValidEmailAddress', () => {
  test('accepts normal company addresses, plus tags, subdomains and IDN labels', () => {
    for (const email of [
      'test@acme-example.com',
      'test+calls@acme-example.co.uk',
      '  Test@ACME-Example.COM  ',
      'test@mail.acme-example.com',
      'test@bücher.example',
      'test@xn--bcher-kva.example',
    ]) {
      expect(isValidEmailAddress(email), email).toBe(true);
    }
  });

  test('rejects malformed addresses and domains', () => {
    for (const email of [
      '',
      'test',
      'test.acme-example.com',
      '@acme-example.com',
      'test@',
      'test@acme-example',
      'test@.com',
      'test@gmail.com.',
      'test@acme..com',
      'test@-acme.com',
      'test@acme-.com',
      'test@acme_example.com',
      'test@[127.0.0.1]',
      'test@localhost',
      'a b@acme-example.com',
      'test@one@acme-example.com',
      '.test@acme.com',
      'test.@acme.com',
      'te..st@acme.com',
      `a@${'b'.repeat(250)}.com`,
    ]) {
      expect(isValidEmailAddress(email), email).toBe(false);
    }
  });
});

describe('companyEmailError', () => {
  test('accepts only valid custom company domains', () => {
    for (const domain of CUSTOM_COMPANY_DOMAINS) {
      expect(companyEmailError(`test@${domain}`), domain).toBeNull();
    }
  });

  test('reports personal providers separately from malformed input', () => {
    for (const domain of [
      'gmail.com',
      'yahoo.es',
      'outlook.fr',
      'qq.com',
      'hey.com',
      'mailinator.com',
      'privaterelay.appleid.com',
      'mozmail.com',
      'sub.mailinator.com',
    ]) {
      expect(companyEmailError(`test@${domain}`), domain).toBe('personal');
    }
    for (const email of ['', 'test@acme-example', 'test@gmail.com.', 'test@acme..com']) {
      expect(companyEmailError(email), email).toBe('invalid');
    }
  });
});

describe('isWorkEmail', () => {
  test('accepts valid custom company domains and rejects personal ones', () => {
    expect(isWorkEmail('manager@kortixssotest.com')).toBe(true);
    expect(isWorkEmail('  Manager@KortixSSOTest.com ')).toBe(true);
    expect(isWorkEmail('test@mail.acme-example.com')).toBe(true);
    for (const domain of ['gmail.com', 'yahoo.es', 'outlook.de', 'mailinator.com', 'mozmail.com']) {
      expect(isWorkEmail(`test@${domain}`), domain).toBe(false);
    }
  });

  test('is false for malformed or unparseable input', () => {
    for (const email of [
      '',
      'nodomain',
      'user@',
      'a@b@gmail.com',
      'test@acme-example',
      null,
      undefined,
    ]) {
      expect(isWorkEmail(email), String(email)).toBe(false);
    }
  });
});
