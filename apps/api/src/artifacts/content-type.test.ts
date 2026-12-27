import { expect, test } from 'bun:test';

import { contentTypeFor } from './service';

// A phone's web view opens an Office file inline only when the type names it:
// as application/octet-stream it downloads instead.
test('Office and table files carry their own content types', () => {
  expect(contentTypeFor('Q3 Plan.pptx')).toBe('application/vnd.openxmlformats-officedocument.presentationml.presentation');
  expect(contentTypeFor('Budget.xlsx')).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  expect(contentTypeFor('Guide.docx')).toBe('application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  expect(contentTypeFor('old.ppt')).toBe('application/vnd.ms-powerpoint');
  expect(contentTypeFor('old.xls')).toBe('application/vnd.ms-excel');
  expect(contentTypeFor('rows.tsv')).toBe('text/tab-separated-values; charset=utf-8');
  expect(contentTypeFor('Brief.PDF')).toBe('application/pdf');
  expect(contentTypeFor('blob.bin')).toBe('application/octet-stream');
});
