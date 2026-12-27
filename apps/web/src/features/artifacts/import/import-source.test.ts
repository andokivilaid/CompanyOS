import { describe, expect, test } from 'bun:test';

import {
  dispositionName,
  formatOfFile,
  googleExportUrl,
  kindOfGoogleLink,
  parseGoogleLink,
  sniffFormat,
} from './import-source';

const ID = '1AbCdEfGhIjKlMnOpQrStUvWxYz_0123456789-xy';

describe('parseGoogleLink', () => {
  test('reads Docs, Sheets and Slides share links with any suffix', () => {
    expect(
      parseGoogleLink(`https://docs.google.com/spreadsheets/d/${ID}/edit?usp=sharing`),
    ).toEqual({ app: 'spreadsheets', id: ID, gid: null });
    expect(
      parseGoogleLink(
        `https://docs.google.com/document/d/${ID}/edit?usp=sharing&ouid=1&rtpof=true&sd=true`,
      ),
    ).toEqual({ app: 'document', id: ID, gid: null });
    expect(parseGoogleLink(`https://docs.google.com/presentation/d/${ID}/edit#slide=id.p`)).toEqual(
      { app: 'presentation', id: ID, gid: null },
    );
    expect(parseGoogleLink(`  https://docs.google.com/presentation/d/${ID}  `)?.id).toBe(ID);
  });

  test('keeps the tab of a Sheets link and skips the account segment', () => {
    expect(parseGoogleLink(`https://docs.google.com/spreadsheets/u/1/d/${ID}/edit#gid=42`)).toEqual(
      { app: 'spreadsheets', id: ID, gid: '42' },
    );
  });

  test('reads Drive file links', () => {
    expect(parseGoogleLink(`https://drive.google.com/file/d/${ID}/view?usp=sharing`)).toEqual({
      app: 'drive',
      id: ID,
      gid: null,
    });
    expect(parseGoogleLink(`https://drive.google.com/open?id=${ID}`)).toEqual({
      app: 'drive',
      id: ID,
      gid: null,
    });
  });

  test('refuses anything else', () => {
    for (const text of [
      'not a link',
      `http://docs.google.com/document/d/${ID}/edit`,
      `https://docs.google.com.evil.example/document/d/${ID}`,
      `https://evil.example/https://docs.google.com/document/d/${ID}`,
      `https://docs.google.com/document/d/e/2PACX-published/pub`,
      `https://docs.google.com/forms/d/${ID}/edit`,
      'https://docs.google.com/document/d/short/edit',
      `https://drive.google.com/drive/folders/${ID}`,
    ])
      expect(parseGoogleLink(text)).toBeNull();
  });

  test('maps each app to its export and kind', () => {
    const at = (app: 'document' | 'spreadsheets' | 'presentation' | 'drive') => ({
      app,
      id: ID,
      gid: null,
    });
    expect(googleExportUrl(at('document'))).toBe(
      `https://docs.google.com/document/d/${ID}/export?format=docx`,
    );
    expect(googleExportUrl(at('spreadsheets'))).toBe(
      `https://docs.google.com/spreadsheets/d/${ID}/export?format=xlsx`,
    );
    expect(googleExportUrl(at('presentation'))).toBe(
      `https://docs.google.com/presentation/d/${ID}/export/pptx`,
    );
    expect(googleExportUrl(at('drive'))).toBe(
      `https://drive.usercontent.google.com/download?id=${ID}&export=download`,
    );
    expect(
      [at('document'), at('spreadsheets'), at('presentation'), at('drive')].map(kindOfGoogleLink),
    ).toEqual(['doc', 'sheet', 'slides', null]);
  });
});

describe('formats', () => {
  test('a file name or MIME type names the format', () => {
    expect(formatOfFile('Q3 Review.PPTX')).toBe('pptx');
    expect(formatOfFile('notes.markdown')).toBe('md');
    expect(formatOfFile('old.ppt')).toBe('ppt');
    expect(formatOfFile('page.htm')).toBe('html');
    expect(
      formatOfFile(
        'blob',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      ),
    ).toBe('docx');
    expect(formatOfFile('photo.png', 'image/png')).toBeNull();
  });

  test('the first bytes name a downloaded package', () => {
    const zip = (names: string) =>
      new TextEncoder().encode(`PK\u0003\u0004${names}`.padEnd(64, ' '));
    expect(sniffFormat(zip('[Content_Types].xml ppt/presentation.xml'))).toBe('pptx');
    expect(sniffFormat(zip('word/document.xml'))).toBe('docx');
    expect(sniffFormat(zip('xl/workbook.xml'))).toBe('xlsx');
    expect(sniffFormat(zip('mimetypeapplication/vnd.oasis.opendocument.text'))).toBe('odt');
    expect(sniffFormat(new TextEncoder().encode('<!doctype html><html>sign in</html>'))).toBeNull();
  });

  test('Content-Disposition gives the UTF-8 name first', () => {
    expect(
      dispositionName(
        `attachment; filename="Urban.xlsx"; filename*=UTF-8''Urban%20Renewal%3A%20Spaces.xlsx`,
      ),
    ).toBe('Urban Renewal: Spaces.xlsx');
    expect(dispositionName('attachment; filename="deck.pptx"')).toBe('deck.pptx');
    expect(dispositionName(null)).toBeNull();
  });
});
