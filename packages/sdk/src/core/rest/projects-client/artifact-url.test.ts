import { describe, expect, test } from 'bun:test';

import { artifactFileUrl, parseArtifactUrl } from './artifacts';

const P = '11111111-2222-4333-8444-555555555555';
const A = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

describe('parseArtifactUrl', () => {
  test('an app link names its project and artifact, on any Kortix host', () => {
    expect(parseArtifactUrl(`https://kortix.com/workspaces/${P}/artifacts/${A}`)).toEqual({ projectId: P, artifactId: A });
    expect(parseArtifactUrl(`http://localhost:3000/workspaces/${P}/artifacts/${A}/`)).toEqual({ projectId: P, artifactId: A });
  });

  test('the older /projects app link parses like the /workspaces one', () => {
    expect(parseArtifactUrl(`https://kortix.com/projects/${P}/artifacts/${A}`)).toEqual({ projectId: P, artifactId: A });
    expect(parseArtifactUrl(`/de/projects/${P}/artifacts/${A}/`)).toEqual({ projectId: P, artifactId: A });
  });

  test('ids come back lower-case', () => {
    expect(parseArtifactUrl(`https://kortix.com/workspaces/${P.toUpperCase()}/artifacts/${A.toUpperCase()}`)).toEqual({
      projectId: P,
      artifactId: A,
    });
  });

  test('a public share link names the artifact and no project', () => {
    expect(parseArtifactUrl(`https://kortix.com/share/artifact/${A}`)).toEqual({ projectId: null, artifactId: A });
  });

  test('a relative app path parses', () => {
    expect(parseArtifactUrl(`/workspaces/${P}/artifacts/${A}`)).toEqual({ projectId: P, artifactId: A });
  });

  test('any other URL is null', () => {
    expect(parseArtifactUrl('https://example.com/')).toBeNull();
    expect(parseArtifactUrl(`https://kortix.com/workspaces/${P}/sessions/${A}`)).toBeNull();
    expect(parseArtifactUrl(`https://kortix.com/workspaces/${P}/artifacts/not-a-uuid`)).toBeNull();
    expect(parseArtifactUrl('not a url at all ::')).toBeNull();
  });
});

describe('artifactFileUrl', () => {
  const VIEW = 'https://api.kortix.com/v1/artifacts/s/tok.sig/';

  test('a file of the artifact resolves under its signed view URL', () => {
    expect(artifactFileUrl(VIEW, 'Pitch.pptx')).toBe('https://api.kortix.com/v1/artifacts/s/tok.sig/Pitch.pptx');
  });

  test('each path segment is encoded; slashes between them stay', () => {
    expect(artifactFileUrl(VIEW, 'exports/Q4 deck #2.pdf')).toBe(
      'https://api.kortix.com/v1/artifacts/s/tok.sig/exports/Q4%20deck%20%232.pdf',
    );
  });

  test('download asks the server for an attachment', () => {
    expect(artifactFileUrl(VIEW, 'Pitch.pptx', { download: true })).toBe(
      'https://api.kortix.com/v1/artifacts/s/tok.sig/Pitch.pptx?download=1',
    );
  });

  test('a view URL without its trailing slash, or a leading slash on the path, gives the same URL', () => {
    expect(artifactFileUrl('https://api.kortix.com/v1/artifacts/s/tok.sig', '/Pitch.pptx')).toBe(
      'https://api.kortix.com/v1/artifacts/s/tok.sig/Pitch.pptx',
    );
  });

  test('a query on the view URL is kept; download joins it', () => {
    expect(artifactFileUrl(`${VIEW}?v=3`, 'Pitch.pptx', { download: true })).toBe(
      'https://api.kortix.com/v1/artifacts/s/tok.sig/Pitch.pptx?v=3&download=1',
    );
  });
});
