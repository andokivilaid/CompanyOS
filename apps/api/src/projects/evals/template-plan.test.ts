import { describe, expect, test } from 'bun:test';
import { parseHarborTask } from './harbor-task';
import { templateNeedFor, templateNeedsFor, verifierTemplateNeedFor } from './template-plan';
const ref = { kind: 'repo', path: 'tasks/hello' } as const;
function task(toml = '', dockerfile: string | null = null) {
  return parseHarborTask({ folderName: 'hello', instruction: 'Do it.', taskToml: toml, dockerfile, paths: ['task.toml', 'instruction.md', 'tests/test.sh', ...(dockerfile ? ['environment/Dockerfile'] : [])] });
}
describe('task sandbox template planning', () => {
  test('default environment needs no template; an image wins over Dockerfile and rounds resources', () => {
    expect(templateNeedFor(task(), ref)).toBeNull();
    const need = templateNeedFor(task('[environment]\ndocker_image = "agent:1"\ncpus = 1.2\nmemory_mb = 1025\nstorage_mb = 1\n', 'FROM ignored\nCOPY . /app'), ref);
    expect(need).toMatchObject({ image: 'agent:1', dockerfilePath: null, dockerfile: null, context: null, spec: { cpu: 2, memoryGb: 2, diskGb: 1 } });
    expect(need?.slug).toBe(templateNeedFor(task('[environment]\ndocker_image = "agent:1"\ncpus = 2\nmemory_mb = 2048\nstorage_mb = 1024\n'), ref)?.slug);
  });
  test('repository Dockerfiles use a path; external Dockerfiles use text', () => {
    const input = task('', 'FROM alpine:3.20\nRUN echo hello\n');
    expect(templateNeedFor(input, ref)).toMatchObject({ dockerfilePath: 'tasks/hello/environment/Dockerfile', dockerfile: null, context: null });
    const git = { kind: 'git', git_url: 'https://example.test/task.git', commit: 'abc', path: 'hello' } as const;
    expect(templateNeedFor(input, git)).toMatchObject({ dockerfilePath: null, dockerfile: 'FROM alpine:3.20\nRUN echo hello\n', context: null });
    expect(templateNeedFor(input, { ...ref, path: 'other' })?.slug).not.toBe(templateNeedFor(input, ref)?.slug);
  });
  test('COPY context identity includes repository commit, git commit and package content hash', () => {
    const input = task('', 'FROM alpine\nCOPY . /app\n');
    expect(templateNeedFor(input, ref, 'a')).toMatchObject({ dockerfilePath: null, dockerfile: null, context: { folder: 'environment' } });
    expect(templateNeedFor(input, ref, 'a')?.slug).not.toBe(templateNeedFor(input, ref, 'b')?.slug);
    const git = { kind: 'git', git_url: 'https://example.test/task.git', commit: 'a', path: 'hello' } as const;
    expect(templateNeedFor(input, git)?.slug).not.toBe(templateNeedFor(input, { ...git, commit: 'b' })?.slug);
    const pkg = { kind: 'package', org: 'example', name: 'hello', content_hash: 'a', archive_path: 'archive.tar.gz', path: '' } as const;
    expect(templateNeedFor(input, pkg)?.slug).not.toBe(templateNeedFor(input, { ...pkg, content_hash: 'b' })?.slug);
  });
  test('separate verifier follows agent template, shared verifier adds nothing', () => {
    const input = task('[environment]\ndocker_image = "agent:1"\n[verifier.environment]\ndocker_image = "grader:1"\n');
    expect(templateNeedsFor(input, ref).map((need) => need.image)).toEqual(['agent:1', 'grader:1']);
    expect(verifierTemplateNeedFor(task('[environment]\ndocker_image = "agent:1"\n'), ref)).toBeNull();
  });
});
