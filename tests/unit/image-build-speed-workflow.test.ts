import { readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT, readRepoFile, readWorkflow as read } from '../src/fixtures/repo';

// Guards the container-image build topology. Before 2026-08-19 every image in
// build-staging.yml built both arches on ONE x86 runner under QEMU, with no
// BuildKit cache: measured on run 32293230397 the arm64 leg was 2791.6s of
// 3469.0s total buildx node time (80.5%) and the API job alone ran 22-26 min,
// 97-98% of the workflow's wallclock. These assertions exist so that cost
// cannot come back by accident.

const IMAGES = ['api', 'gateway', 'frontend'] as const;
const DOCKERFILE: Record<(typeof IMAGES)[number], string> = {
  api: 'apps/api/Dockerfile',
  gateway: 'apps/llm-gateway/Dockerfile',
  frontend: 'apps/web/Dockerfile',
};

// Linux jobs default to free GitHub-hosted runners (this repo is public).
// Unless pinned for a documented reason, a repo-variable switch selects the
// pool: `${{ vars.CI_RUNNER_<tier> || '<label>' }}`.
// Setting the variable (e.g. to `blacksmith-8vcpu-ubuntu-2404`) moves that tier
// to another runner pool with no code change — the only lever that still works
// when the default pool is what is broken, since a PR needs runners to merge.
// Blacksmith was the default from 2026-08-26 to 2026-10-08 and billed ~$2.7k in
// September for minutes GitHub gives this repo for free.
const RUNNER_L = "${{ vars.CI_RUNNER_L || 'ubuntu-24.04' }}";
const RUNNER_XL = "${{ vars.CI_RUNNER_XL || 'ubuntu-24.04' }}";
const RUNNER_L_ARM = "${{ vars.CI_RUNNER_L_ARM || 'ubuntu-24.04-arm' }}";
const BUILDX = 'uses: docker/setup-buildx-action@f87e5991a6d7451dcb8d9637bfbc97413f497069 # v4.4.1';
const BUILD_PUSH = 'uses: docker/build-push-action@c3c9e263c25d99ce0380d002d59b67737d91b0dc # v7.4.0';

// The layer cache of a build lives in our ECR under BUILD_CACHE, which the
// docker-hub-cache step sets after its ECR login and leaves empty without one.
const ECR_CACHE_TO_OPTS = 'mode=max,image-manifest=true,oci-mediatypes=true,ignore-error=true';
const cacheFrom = (ref: string, args = 'env.BUILD_CACHE') =>
  `cache-from: \${{ env.BUILD_CACHE && format('type=registry,ref={0}/${ref}', ${args}) || '' }}`;
const cacheTo = (ref: string, args = 'env.BUILD_CACHE') =>
  `cache-to: \${{ env.BUILD_CACHE && format('type=registry,ref={0}/${ref},${ECR_CACHE_TO_OPTS}', ${args}) || '' }}`;

// The block of a workflow belonging to one top-level job id.
const jobBlock = (workflow: string, jobId: string): string => {
  const start = workflow.indexOf(`\n  ${jobId}:\n`);
  expect(start, `job ${jobId} is missing`).toBeGreaterThan(-1);
  const rest = workflow.slice(start + 1);
  const next = rest.search(/\n {2}[a-z][a-z0-9-]*:\n/);
  return next === -1 ? rest : rest.slice(0, next);
};

// Each Next.js process inherits the 6 GB heap, and Next starts one static-page
// worker per CPU - 1. Uncapped, the 32 GB runner has no more memory per process
// than the 16 GB one, and the kernel kills the build (2026-12-16, 2026-12-19).
describe('the web build on the release path has memory for every Next.js process', () => {
  it.each([
    ['ci.yml', 'frontend-build'],
    ['build-staging.yml', 'build-frontend'],
    ['deploy-dev.yml', 'build-frontend'],
  ])('%s %s runs on the 32 GB tier with 3 page workers', (workflow, jobId) => {
    const job = jobBlock(read(workflow), jobId);
    expect(job).toContain('run: pnpm --filter ./apps/web build');
    expect(job).toContain(RUNNER_XL);
    expect(job).toContain('CIRCLE_NODE_TOTAL: "4"');
  });

  // The staging and prod web deploys build with `vercel build` on the runner.
  it.each([
    ['deploy-staging.yml', 'deploy-web-vercel'],
    ['deploy-prod.yml', 'deploy-web-vercel'],
  ])('%s %s builds on the 32 GB tier with 3 page workers', (workflow, jobId) => {
    const job = jobBlock(read(workflow), jobId);
    expect(job).toContain('infra/scripts/vercel-deploy-prebuilt.sh');
    expect(job).toContain(RUNNER_XL);
    expect(job).toContain('CIRCLE_NODE_TOTAL: "4"');
  });
});

describe('staging image builds are native per-arch, cached, and merged', () => {
  const source = read('build-staging.yml');

  it('never reintroduces QEMU emulation', () => {
    // A single runner emulating the other arch is the 4.4-9.4x-per-step cost
    // this topology exists to remove.
    // Match the step, not the prose: the header comment names it as history.
    expect(source).not.toContain('uses: docker/setup-qemu-action');
  });

  it.each(IMAGES)('builds %s natively on one runner per arch', (image) => {
    const job = jobBlock(source, `build-${image}`);

    expect(job).toContain('runs-on: ${{ matrix.runner }}');
    // Each leg's runner architecture must match the platform it produces, and
    // both legs keep the kill-switch fallback (see RUNNER_* above).
    // The frontend leg runs `next build`, which does not fit the 16 GB tier.
    const amd64 = image === 'frontend' ? RUNNER_XL : RUNNER_L;
    expect(job).toContain(`platform: linux/amd64\n            runner: ${amd64}`);
    expect(job).toContain(`platform: linux/arm64\n            runner: ${RUNNER_L_ARM}`);
    // Emulating both arches in one job is exactly what this replaced.
    expect(job).not.toContain('platforms: linux/amd64,linux/arm64');
  });

  it.each(IMAGES)('gives %s a registry layer cache keyed per image and arch', (image) => {
    const job = jobBlock(source, `build-${image}`);

    // The registry cache is what makes an unchanged-dependency build warm:
    // measured 2026-08-25, it reused 34-45 layers where Blacksmith's sticky
    // disk reused 0. Keyed per arch so an arm64 leg never reads amd64 layers.
    // mode=max caches intermediate stages too. It lives in our ECR since
    // 2026-12-13 (see "build caches live in our ECR" below).
    expect(job).toContain(BUILDX);
    expect(job).toContain(BUILD_PUSH);
    expect(job).toContain(cacheFrom(`${image}:staging-{1}`, 'env.BUILD_CACHE, matrix.arch'));
    expect(job).toContain(cacheTo(`${image}:staging-{1}`, 'env.BUILD_CACHE, matrix.arch'));
  });

  it.each(IMAGES)('publishes %s by digest, never by tag, from the arch legs', (image) => {
    const job = jobBlock(source, `build-${image}`);

    // Tagging from a single-arch leg would clobber the multi-arch manifest.
    expect(job).toContain('push-by-digest=true');
    expect(job).not.toContain('tags:');
  });

  it.each(IMAGES)('keeps the exact three %s staging tags on the merge job', (image) => {
    const merge = jobBlock(source, `merge-${image}`);

    // Tag semantics are load-bearing: deploy-prod retags staging-<sha8>.
    expect(merge).toContain(
      `--tag "kortix/kortix-${image}:staging-\${{ needs.version.outputs.sha }}"`,
    );
    expect(merge).toContain(`--tag "kortix/kortix-${image}:staging-latest"`);
    expect(merge).toContain(
      `--tag "kortix/kortix-${image}:staging-\${{ needs.version.outputs.sha8 }}"`,
    );
    // A partial merge must fail rather than ship a single-arch manifest.
    expect(merge).toContain('-ne 2');
  });

  it('gates the staging deploy dispatch on the merged manifests', () => {
    const dispatch = jobBlock(source, 'dispatch-deploy');

    // Dispatching on the per-arch legs would race the manifest publish.
    expect(dispatch).toContain(
      'needs: [version, merge-api, merge-gateway, merge-frontend]',
    );
  });
});

describe('dev image builds stay single-arch and cached', () => {
  const source = read('deploy-dev.yml');

  it('carries no QEMU setup, since every dev build is linux/amd64', () => {
    // Dev images are consumed only by ECS Fargate, which runs x86_64.
    expect(source).not.toContain('uses: docker/setup-qemu-action');
    expect(source).not.toContain('platforms: linux/amd64,linux/arm64');
  });

  it.each(IMAGES)('keeps the %s dev build on the registry layer cache', (image) => {
    const job = jobBlock(source, `build-${image}`);

    expect(job).toContain(BUILDX);
    expect(job).toContain(`file: ${DOCKERFILE[image]}`);
    expect(job).toContain(BUILD_PUSH);
    expect(job).toContain(cacheFrom(`${image}:dev`));
    expect(job).toContain(cacheTo(`${image}:dev`));
  });
});

describe('every Linux job defaults to a free runner behind the runner switch', () => {
  // A bare label has no rollback lever, and a paid default label bills every
  // run. The wizard PR (#6901) shipped bare `blacksmith-4vcpu-*` labels; this
  // pins the switch AND a GitHub-hosted default (free on a public repo).
  const workflows = readdirSync(resolve(REPO_ROOT, '.github/workflows')).filter(
    (name) => name.endsWith('.yml'),
  );
  const tiered =
    /^\$\{\{ vars\.CI_RUNNER_(S|M|L|XL|L_ARM|M_2204) \|\| 'ubuntu-2(2|4)\.04(-arm)?' \}\}$/;
  const githubHostedRunnerJobs = new Set([
    'deploy-prod.yml:publish-llm-catalog',
    'deploy-prod.yml:publish-sdk',
    'deploy-prod.yml:publish-ui',
    'deploy-prod.yml:publish-agent-tunnel',
    // They pull hundreds of MB of build artifacts from GitHub's storage. A
    // sandbox runner pulled them at ~0.4 MB/s: v0.18.2's desktop installers
    // and four dev-latest publishes in a row hit their timeout.
    'deploy-prod.yml:attach-desktop',
    'deploy-prod.yml:attach-capture',
    'deploy-dev.yml:publish-dev-release',
  ]);
  // Capture needs systemd. The authorization jobs execute PR-head code, so
  // keep both off runner pools that repository variables can redirect.
  const pinnedHostedVmJobs = new Map([
    ['capture-build.yml:linux-deb', 'ubuntu-22.04'],
    ['tests.yml:authorization-fixture', 'ubuntu-24.04'],
    ['tests.yml:authorization-report', 'ubuntu-24.04'],
  ]);

  it.each(workflows)('%s', (name) => {
    const source = read(name);
    // Blacksmith's Docker actions need a Blacksmith runner to do anything.
    expect(source).not.toContain('uses: useblacksmith/');
    const seenGithubHostedRunnerJobs = new Set<string>();
    for (const match of source.matchAll(/^ {4}runs-on: (.+)$/gm)) {
      const value = match[1];
      const job = Array.from(source.slice(0, match.index).matchAll(/^ {2}([a-z0-9-]+):$/gm)).at(
        -1,
      )?.[1];
      const key = `${name}:${job}`;
      if (githubHostedRunnerJobs.has(key)) {
        expect(value, `runs-on in ${key}`).toBe('ubuntu-latest');
        seenGithubHostedRunnerJobs.add(key);
        continue;
      }
      if (pinnedHostedVmJobs.has(key)) {
        expect(value, `runs-on in ${key}`).toBe(pinnedHostedVmJobs.get(key));
        seenGithubHostedRunnerJobs.add(key);
        continue;
      }
      if (value === '${{ matrix.runner }}') continue;
      expect(value, `runs-on in ${name}`).toMatch(tiered);
    }
    const expectedHere = new Set(
      [...githubHostedRunnerJobs, ...pinnedHostedVmJobs.keys()].filter((key) => key.startsWith(`${name}:`)),
    );
    expect(seenGithubHostedRunnerJobs).toEqual(expectedHere);
    for (const [, value] of source.matchAll(/^ {12}runner: (.+)$/gm)) {
      // macOS and Windows are GitHub-hosted labels with no tier variable.
      if (/^(macos|windows)-/.test(value)) continue;
      expect(value, `matrix runner in ${name}`).toMatch(tiered);
    }
  });
});

describe('the API Dockerfile keeps its install layer off the source path', () => {
  const dockerfile = readRepoFile('apps/api/Dockerfile');

  it('copies manifests before pnpm install and sources after it', () => {
    const manifest = dockerfile.indexOf('COPY ${SERVICE}/package.json');
    const install = dockerfile.indexOf('pnpm install --filter ./${SERVICE}...');
    const sources = dockerfile.indexOf('COPY ${SERVICE} ./${SERVICE}');

    expect(manifest).toBeGreaterThan(-1);
    expect(sources).toBeGreaterThan(-1);
    // Source before install is what made every code edit reinstall every dep.
    expect(manifest).toBeLessThan(install);
    expect(install).toBeLessThan(sources);
  });

  it('keeps the manifest and source copy lists identical', () => {
    // A package whose manifest is copied but whose source is not installs
    // fine and then fails at runtime.
    // Scope to the deps stage: the sandbox-cli stage copies packages too.
    const deps = dockerfile.slice(
      dockerfile.indexOf('FROM ${DOCKER_HUB}/library/node:22-slim AS deps'),
      dockerfile.indexOf('# ---- Runner Stage ----'),
    );
    const pkgs = (re: RegExp) => [...deps.matchAll(re)].map((m) => m[1]).sort();
    const manifests = pkgs(/^COPY (packages\/[a-z-]+)\/package\.json /gm);
    const sources = pkgs(/^COPY (packages\/[a-z-]+) \.\/packages\//gm);

    expect(manifests.length).toBeGreaterThan(0);
    expect(manifests).toEqual(sources);
  });

  it('builds the cross-compiled stages on the build platform, never emulated', () => {
    // These stages hardcode amd64 output (GOARCH=amd64 / bun-linux-x64), so
    // emulating them under a foreign target platform is pure waste.
    for (const stage of ['app-runtime', 'sandbox-agent', 'sandbox-cli']) {
      const line = dockerfile
        .split('\n')
        .find((l) => l.startsWith('FROM') && l.endsWith(`AS ${stage}`));
      expect(line, `stage ${stage}`).toContain('--platform=$BUILDPLATFORM');
    }
  });
});

describe('CI image builds pull base images through the Docker Hub cache', () => {
  // On 2026-12-10/11 the shared CI Docker Hub account ran out of pulls: ~12 of
  // 40 dev deploys failed or needed reruns on `429 Too Many Requests` for
  // library/node and oven/bun. CI now pulls them through the ECR pull-through
  // cache (infra/terraform/security-baseline/ecr-docker-hub-cache.tf). A base
  // image named without ${DOCKER_HUB}, or a build job that does not pass it,
  // goes back to Docker Hub with no error until the limit runs out again.
  const CACHE_STEP = 'uses: ./.aws-env/.github/actions/docker-hub-cache';
  const BUILDKIT_IMAGE = 'driver-opts: image=${{ env.DOCKER_HUB }}/moby/buildkit:buildx-stable-1';

  it.each(IMAGES)('names every %s base image through DOCKER_HUB, default Docker Hub', (image) => {
    const dockerfile = readRepoFile(DOCKERFILE[image]);
    const lines = dockerfile.split('\n');
    const firstFrom = lines.findIndex((l) => l.startsWith('FROM '));
    // A global ARG: declared before the first FROM, so every FROM can read it.
    // The default keeps local and self-host builds on Docker Hub unchanged.
    expect(lines.slice(0, firstFrom)).toContain('ARG DOCKER_HUB=docker.io');
    // A `# syntax=` frontend is one more Docker Hub pull, outside the cache.
    expect(dockerfile).not.toMatch(/^# *syntax=/m);

    const stages: string[] = [];
    for (const line of lines.filter((l) => l.startsWith('FROM '))) {
      const [, base, stage] = /^FROM (?:--platform=\S+ )?(\S+)(?: AS (\S+))?$/.exec(line) ?? [];
      expect(base, line).toBeDefined();
      if (!stages.includes(base)) expect(base, line).toMatch(/^\$\{DOCKER_HUB\}\/[a-z0-9-]+\/[a-z0-9.-]+:/);
      if (stage) stages.push(stage);
    }
  });

  it.each([
    ['deploy-dev.yml', 'build-api'],
    ['deploy-dev.yml', 'build-gateway'],
    ['deploy-dev.yml', 'build-frontend'],
    ['build-staging.yml', 'build-api'],
    ['build-staging.yml', 'build-gateway'],
    ['build-staging.yml', 'build-frontend'],
  ])('%s %s logs in to the cache before BuildKit starts and passes DOCKER_HUB', (file, jobId) => {
    const job = jobBlock(read(file), jobId);
    const cache = job.indexOf(CACHE_STEP);
    const buildx = job.indexOf(BUILDX);
    const build = job.indexOf(BUILD_PUSH);

    expect(cache, 'cache step').toBeGreaterThan(-1);
    // BuildKit's own image comes from the same cache, so the login goes first.
    expect(cache).toBeLessThan(buildx);
    expect(buildx).toBeLessThan(build);
    expect(job.slice(buildx, build)).toContain(BUILDKIT_IMAGE);
    expect(job.slice(build)).toMatch(/build-args: \|\n +DOCKER_HUB=\$\{\{ env\.DOCKER_HUB \}\}\n/);
  });
});

describe('build caches live in our ECR, never on Docker Hub', () => {
  // 2026-12-13: dev deploy run 49052930230 failed in its API, gateway and
  // frontend builds on `429 Too Many Requests` from registry-1.docker.io. The
  // layer caches were Docker Hub tags (kortix/kortix-<image>:dev-buildcache)
  // on the shared CI account, and a mode=max export sends one request per
  // cached layer (143 for the API image). The caches now live in ECR
  // (infra/terraform/security-baseline/ecr-build-cache.tf); the images stay on
  // Docker Hub.
  const CACHE_STEP = 'uses: ./.aws-env/.github/actions/docker-hub-cache';
  const terraform = readRepoFile('infra/terraform/security-baseline/ecr-build-cache.tf');
  const tfLocal = (name: string): string => {
    const match = new RegExp(`^ +${name} += (.+)$`, 'm').exec(terraform);
    expect(match, `local.${name}`).not.toBeNull();
    return match![1];
  };
  const tfList = (name: string) => [...tfLocal(name).matchAll(/"([^"]+)"/g)].map((m) => m[1]);

  const workflows = readdirSync(resolve(REPO_ROOT, '.github/workflows')).filter((name) =>
    name.endsWith('.yml'),
  );
  /** Every `type=registry` cache spec outside a comment in every workflow, with its line. */
  const caches = workflows.flatMap((file) =>
    read(file)
      .split('\n')
      .flatMap((line, i) =>
        line.trimStart().startsWith('#')
          ? []
          : [...line.matchAll(/type=registry[^\s'"]*/g)].map((m) => ({ at: `${file}:${i + 1}`, line, spec: m[0] })),
      ),
  );

  it('finds the registry caches (guards the checks below from passing vacuously)', () => {
    // deploy-dev.yml 3 builds x 2, build-staging.yml 3 builds x 2, ci.yml 1 read.
    expect(caches.length).toBeGreaterThanOrEqual(13);
  });

  it('names no Docker Hub cache: every ref is ${BUILD_CACHE}/<image>:<tag>', () => {
    const dockerHub = workflows.filter((file) => /kortix\/kortix-[a-z-]+:[\w.-]*buildcache/.test(read(file)));
    expect(dockerHub).toEqual([]);
    for (const { at, line, spec } of caches) {
      expect(spec, at).toMatch(/^type=registry,ref=\{0\}\//);
      // Only BUILD_CACHE fills {0}, and an empty BUILD_CACHE names no cache.
      expect(line, at).toMatch(/\$\{\{ env\.BUILD_CACHE && format\('type=registry,ref=\{0\}\/[^']*', env\.BUILD_CACHE[,)]/);
    }
  });

  it('caches only the images and tags the ECR lifecycle policy keeps', () => {
    // A tag missing from build_cache_tags expires 7 days after its last push.
    const images = tfList('build_cache_images');
    const tags = tfList('build_cache_tags');
    for (const { at, line, spec } of caches) {
      const [, image, tag] = /^type=registry,ref=\{0\}\/([a-z0-9-]+):([\w{}.-]+)/.exec(spec) ?? [];
      expect(images, at).toContain(image);
      // {1} is the arch of a per-arch staging leg.
      const used = tag?.includes('{1}') ? ['amd64', 'arm64'].map((arch) => tag.replace('{1}', arch)) : [tag];
      if (tag?.includes('{1}')) expect(line, at).toContain(', env.BUILD_CACHE, matrix.arch)');
      for (const t of used) expect(tags, at).toContain(t);
    }
  });

  it('exports every cache as one OCI image manifest, and never fails a build on it', () => {
    // ECR stores a BuildKit cache only as an OCI image manifest. ignore-error:
    // a refused export (ECR down, Terraform not yet applied) costs the next
    // build its cache, never this build.
    const exports = caches.filter(({ line }) => /^\s+cache-to:/.test(line));
    expect(exports.length).toBeGreaterThanOrEqual(6);
    for (const { at, spec } of exports) {
      const options = spec.split(',');
      for (const option of ECR_CACHE_TO_OPTS.split(',')) expect(options, at).toContain(option);
    }
  });

  it('logs every job that names a cache in to ECR before it builds, under the Terraform prefix', () => {
    const action = readRepoFile('.github/actions/docker-hub-cache/action.yml');
    expect(action).toMatch(
      new RegExp(`^ {2}build-cache-prefix:\\n {4}required: false\\n {4}default: ${JSON.parse(tfLocal('build_cache_prefix'))}\\n`, 'm'),
    );
    let jobs = 0;
    for (const file of workflows) {
      const source = read(file);
      for (const [, jobId] of source.matchAll(/^ {2}([a-z][a-z0-9-]*):$/gm)) {
        const job = jobBlock(source, jobId);
        if (!job.includes('env.BUILD_CACHE')) continue;
        jobs++;
        const login = job.indexOf(CACHE_STEP);
        expect(login, `${file} ${jobId}: docker-hub-cache step`).toBeGreaterThan(-1);
        expect(login, `${file} ${jobId}`).toBeLessThan(job.indexOf(BUILD_PUSH));
      }
    }
    expect(jobs).toBeGreaterThanOrEqual(7);
  });
});

describe('dev images live in our ECR; their Docker Hub tags are a copy no deploy waits for', () => {
  // 2026-12-13: 5 of the last 6 failed dev deploys (runs 49046065403,
  // 49046916950, 49048123802, 49052930230, 49056024441) failed on `429 Too
  // Many Requests` from Docker Hub while the build pushed
  // kortix/kortix-<image>:dev-<sha8>. Dev builds now push to ECR
  // (infra/terraform/security-baseline/ecr-dev-images.tf), dev ECS runs the
  // ECR image, and docker-hub-copy-* copies it to the Docker Hub tags
  // self-hosters track. Staging, prod and self-host release images stay on
  // Docker Hub.
  const source = read('deploy-dev.yml');
  const CACHE_STEP = 'uses: ./.aws-env/.github/actions/docker-hub-cache';
  const COPY_STEP = 'uses: ./.aws-env/.github/actions/docker-hub-copy';
  const SHA8 = '${{ needs.detect-changes.outputs.sha8 }}';
  const terraform = readRepoFile('infra/terraform/security-baseline/ecr-dev-images.tf');
  const tfLocal = (name: string): string => {
    const match = new RegExp(`^ +${name} += (.+)$`, 'm').exec(terraform);
    expect(match, `local.${name}`).not.toBeNull();
    return match![1];
  };
  const tfList = (name: string) => [...tfLocal(name).matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  const registry = /^ {2}registry:\n {4}required: false\n {4}default: (\S+)\n/m.exec(
    readRepoFile('.github/actions/docker-hub-cache/action.yml'),
  )?.[1];
  const DEV_IMAGES = `${registry}/${JSON.parse(tfLocal('dev_image_prefix'))}`;

  const jobIds = [...source.slice(source.indexOf('\njobs:\n')).matchAll(/\n {2}([a-z][a-z0-9-]*):\n/g)].map((m) => m[1]);
  const needsOf = (jobId: string): string[] => {
    const line = /^ {4}needs: (.+)$/m.exec(jobBlock(source, jobId))?.[1] ?? '';
    return line.replace(/[[\]]/g, '').split(',').map((s) => s.trim()).filter(Boolean);
  };
  /** The provenance of the Docker Hub copy: GitHub stores it, nothing pushes it. */
  const isCopyProvenance = (step: string) =>
    step.includes('uses: actions/attest-build-provenance@') && step.includes('push-to-registry: false');
  /** Every step of a job, comment lines removed. */
  const stepsOf = (jobId: string): string[] => {
    const job = jobBlock(source, jobId);
    const body = job.slice(job.indexOf('\n    steps:\n') + 1);
    return body
      .split(/\n(?= {6}- )/)
      .slice(1)
      .map((step) => step.split('\n').filter((l) => !l.trim().startsWith('#')).join('\n'));
  };
  const jobContinuesOnError = (jobId: string) => /^ {4}continue-on-error: true$/m.test(jobBlock(source, jobId));

  it('names the registry docker-hub-cache logs in to, under the Terraform prefix', () => {
    expect(registry).toMatch(/^\d{12}\.dkr\.ecr\.eu-central-1\.amazonaws\.com$/);
    expect(source).toMatch(new RegExp(`\\nenv:\\n {2}DEV_IMAGES: ${DEV_IMAGES.replace(/\./g, '\\.')}\\n`));
    expect(jobIds.length).toBeGreaterThanOrEqual(25);
  });

  it('names only ECR repositories that Terraform creates, with tags the lifecycle policy keeps', () => {
    const repos = tfList('dev_image_repositories');
    const moving = tfList('dev_image_moving_tags');
    expect(moving).toEqual(['dev', 'dev-latest']);
    expect(terraform).toContain('tagPrefixList = ["dev-"]');
    expect(terraform).toMatch(/tagStatus += "untagged"\n +countType += "sinceImagePushed"\n +countUnit += "days"\n +countNumber = 1\n/);
    const refs = [
      ...source.matchAll(/(?:\$\{\{ env\.DEV_IMAGES \}\}|\$DEV_IMAGES|kortix-dev)\/([a-z0-9-]+):((?:[\w.-]|\$\{\{ [^}]+ \}\})+)/g),
      ...['infra/terraform/environments/dev-eu-central-1/variables.tf', 'infra/terraform/environments/dev-web-us-east-2/variables.tf']
        .flatMap((file) => [...readRepoFile(file).matchAll(/kortix-dev\/([a-z0-9-]+):([\w.-]+)"/g)]),
    ];
    expect(refs.length).toBeGreaterThanOrEqual(20);
    for (const [ref, repo, tag] of refs) {
      expect(repos, ref).toContain(repo);
      expect(moving.includes(tag) || tag === `dev-${SHA8}`, ref).toBe(true);
    }
  });

  it.each(IMAGES)('build-%s pushes dev-<sha8> and dev-latest to ECR and makes no Docker Hub request', (image) => {
    const job = jobBlock(source, `build-${image}`);
    expect(job).toContain(`    outputs:\n      image: \${{ env.DEV_IMAGES }}/${image}:dev-${SHA8}\n`);
    expect(job).toMatch(
      new RegExp(`tags: \\|\\n +\\$\\{\\{ env\\.DEV_IMAGES \\}\\}/${image}:dev-latest\\n +\\$\\{\\{ env\\.DEV_IMAGES \\}\\}/${image}:dev-\\$\\{\\{ needs\\.detect-changes\\.outputs\\.sha8 \\}\\}\\n`),
    );
    // A refused ECR login fails the build: docker.io is not where dev runs.
    expect(job).toContain(`${CACHE_STEP}\n        with:\n          require-login: 'true'\n`);
    for (const dockerHub of ['kortix/kortix-', 'docker/login-action', 'DOCKERHUB_']) {
      expect(stepsOf(`build-${image}`).join('\n'), dockerHub).not.toContain(dockerHub);
    }
  });

  it('writes Docker Hub only through docker-hub-copy, in a step or job that cannot fail the run', () => {
    const writers: string[] = [];
    for (const jobId of jobIds) {
      for (const step of stepsOf(jobId)) {
        if (!step.includes('kortix/kortix-') && !step.includes('docker/login-action')) continue;
        if (isCopyProvenance(step)) continue;
        expect(step, `${jobId}: a Docker Hub write outside docker-hub-copy`).toContain(COPY_STEP);
        expect(step.includes('continue-on-error: true') || jobContinuesOnError(jobId), `${jobId}: blocks on Docker Hub`).toBe(true);
        writers.push(jobId);
      }
    }
    // 3 copy jobs + 3 promote jobs.
    expect(new Set(writers).size).toBe(6);
  });

  it.each(IMAGES)('docker-hub-copy-%s copies the build to dev-<sha8> and dev-latest, and nothing needs it', (image) => {
    const id = `docker-hub-copy-${image}`;
    const job = jobBlock(source, id);
    expect(needsOf(id)).toEqual(['detect-changes', `build-${image}`]);
    expect(jobContinuesOnError(id)).toBe(true);
    expect(job).toContain(
      `${COPY_STEP}\n        with:\n          source: \${{ needs.build-${image}.outputs.image }}\n          tags: |\n            kortix/kortix-${image}:dev-${SHA8}\n            kortix/kortix-${image}:dev-latest\n`,
    );
    expect(jobIds.filter((other) => needsOf(other).includes(id))).toEqual([]);
  });

  it.each(IMAGES)('promote-dev-channel-%s moves the ECR :dev, then the Docker Hub :dev without blocking', (image) => {
    const steps = stepsOf(`promote-dev-channel-${image}`);
    const ecr = steps.findIndex((s) => s.includes(`imagetools create --tag "$DEV_IMAGES/${image}:dev" "$IMAGE"`));
    const hub = steps.findIndex((s) => s.includes(COPY_STEP));
    expect(ecr).toBeGreaterThan(-1);
    expect(steps[ecr]).not.toContain('continue-on-error');
    expect(hub).toBeGreaterThan(ecr);
    expect(steps[hub]).toContain('continue-on-error: true');
    expect(steps[hub]).toContain(`tags: kortix/kortix-${image}:dev`);
    expect(jobIds.filter((other) => needsOf(other).includes(`promote-dev-channel-${image}`))).toEqual([]);
  });

  it('rolls dev ECS onto the ECR image the build produced', () => {
    expect(jobBlock(source, 'deploy-api-ecs').match(/\$\{\{ needs\.build-api\.outputs\.image \}\}/g)?.length).toBeGreaterThanOrEqual(2);
    expect(jobBlock(source, 'deploy-gateway-ecs')).toContain('"${{ needs.build-gateway.outputs.image }}" \\\n            --service gateway');
    expect(jobBlock(source, 'deploy-web-ecs')).toContain('${{ needs.build-frontend.outputs.image }}');
    expect(jobBlock(source, 'terraform-dev-api')).toContain(
      `api_image: \${{ needs.build-api.outputs.image || '${DEV_IMAGES}/api:dev-latest' }}`,
    );
    for (const jobId of ['deploy-api-ecs', 'deploy-gateway-ecs', 'deploy-web-ecs', 'build-frontend', 'supply-chain']) {
      expect(stepsOf(jobId).filter((step) => !isCopyProvenance(step)).join('\n'), jobId).not.toContain('kortix/kortix-');
    }
  });
});
