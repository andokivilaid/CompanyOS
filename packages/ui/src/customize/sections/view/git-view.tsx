'use client';

import { Button } from '../../../primitives/button';
import {
  CommandEmpty,
  CommandFooter,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandPopover,
  CommandPopoverContent,
  CommandPopoverTrigger,
} from '../../../primitives/command';
import { Alert as BannerAlert, AlertTitle as BannerAlertTitle, AlertDescription as BannerAlertDescription, AlertMedia as BannerAlertMedia } from '../../../primitives/alert';
import { Input } from '../../../primitives/input';
import Loading from '../../../primitives/loading';
import { Modal, ModalBody, ModalContent, ModalDescription, ModalFooter, ModalHeader, ModalTitle } from '../../../primitives/modal';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../../../primitives/select';
import { Badge } from '../../../primitives/badge';
import { ConnectionState } from './connection-state';
import { workspaceSettingsPath } from '@kortix/shared/workspace-settings';
import { SETTINGS_ROW_GROUP_CLASS, SettingsRow, SettingsRowGroup } from '../../../primitives/settings-row';
import { SettingsSubsectionHeader } from '../../../primitives/settings-subsection-header';
import { StepNumber } from '../../../internal/components/step-number';
import { Switch } from '../../../primitives/switch';
import { TRIGGER_CARET_CLASS, TRIGGER_ICON_SIZE, triggerVariants } from '../../../primitives/trigger-variants';
import { errorToast, infoToast, successToast } from '../../../primitives/toast';
import { Github } from '../../../internal/icons/github';
import { ErrorState } from '../../../primitives/error-state';
import { useDebounce } from '../../../hooks/use-debounce';
import { useLocale, useTranslations as useI18nTranslations } from '../../../i18n';
import { PROJECT_ACTIONS } from '../../../internal/lib/project-actions';
import { useDeploymentCliInstallCommand } from '../../../internal/lib/use-deployment-cli-install-command';
import { useProjectCans } from '../../../internal/lib/use-project-can';
import { ManifestIssuesRow } from './manifest-issues-row';
import { useViewerIsAccountAdmin } from '../../../internal/account-hub/use-account-members';
import {
  EMPTY_GITHUB_APP_REPOSITORY,
  GitHubAppRepositoryFields,
  githubAppRepositoryReady,
  type GitHubAppRepository,
} from '../../../workspace/git/github-app-repository-fields';
import { PROVIDER_LABEL, availableGitProviders } from '../../../workspace/git/git-destination';
import { useGitHostingProviders } from '../../../workspace/git/git-destination-fields';
import { MigrateGitDialog } from '../../../workspace/git/migrate-git-dialog';
import { cn } from '../../../internal/lib/utils';
import { Skeleton } from '../../../primitives/skeleton';
import { SettingsRowsSkeleton, useLoadReveal } from '../../shared/capability-skeleton';
import {
  getProjectDetail,
  inviteRepoCollaborator,
  isManagedGithubProject,
  listProjectBranches,
  replaceProjectRepository,
  updateProject,
  type KortixProject,
  type ProjectDetail,
  type ProjectGitConnection,
  platformConfig,
  stripTrailingSlashes,
} from '@kortix/sdk';
import { contract, qk, useConfigExport, useFeatureFlag, useGitSync } from '@kortix/sdk/react';
import {
  CaretDownIcon,
  CheckIcon,
  ArrowSquareOutIcon as ExternalLink,
  GitForkIcon as GitFork,
  ArrowClockwiseIcon as RefreshCw,
  WarningIcon,
} from '@phosphor-icons/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { UiLink as Link, useUiHostConfig } from '../../../providers/ui-provider';
import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';

import { CopyButton } from '../../../markdown/copy-button';
import { RepositoryDisconnectedBanner, repositoryDisconnectOf } from '../../../internal/components/repository-disconnected';
import { GitSyncSection } from './git-sync-section';
import {
  configExportReason,
  configExportStatus,
  filterBranchNames,
  connectionStatusLabel,
  providerLabel,
  providerSentence,
  repositoryWebUrl,
  type ConnectionTone,
} from './git-view-helpers';

/**
 * The leaves this view gates on, as ONE stable list.
 *
 * Action-list identity is part of the SDK's `effective:batch` query key, so a
 * literal rebuilt on each render would mint a new cache entry every time.
 * Module scope is what collapses both gates into a single request.
 */
const GIT_VIEW_ACTIONS = [
  PROJECT_ACTIONS.PROJECT_WRITE,
  PROJECT_ACTIONS.PROJECT_MEMBERS_MANAGE,
  // The git export: Export now asks `project.gitops.push`, the pause switch
  // `project.settings.write` (the export routes' own actions).
  PROJECT_ACTIONS.PROJECT_GITOPS_PUSH,
  PROJECT_ACTIONS.PROJECT_SETTINGS_WRITE,
] as const;

const DOCS_CLI = '/docs/developers#cli';
const DOCS_MANIFEST = '/docs/developers#kortixyaml-reference';

type ProjectWithOrigin = KortixProject & { git_origin_url?: string };

/**
 * The address a plain `git` client clones from. Kept as the project's own
 * `git_origin_url` when the backend supplies one, and otherwise rebuilt from
 * the configured backend URL — unchanged from the previous implementation
 * apart from its name, which used to be `proxyUrl`. "Proxy" is the mechanism;
 * every place this value now surfaces calls it a clone address, because that
 * is the only thing a user does with it.
 */
function gitCloneUrl(project: ProjectWithOrigin): string {
  if (project.git_origin_url) return project.git_origin_url;
  const configured = stripTrailingSlashes(platformConfig().backendUrl);
  const base = configured.startsWith('http')
    ? configured
    : `${typeof window === 'undefined' ? '' : window.location.origin}${configured}`;
  const versioned = base.endsWith('/v1') ? base : `${base}/v1`;
  return `${versioned}/git/${project.project_id}.git`;
}

/**
 * A quiet "Learn more", used both at the end of a row description and in a
 * subsection header's action slot.
 *
 * A bare `Link` rather than `Button asChild`, deliberately. `Button`'s base
 * class is `flex`, so wrapping this one would turn it into a block inside the
 * description paragraph — "…how to run this workspace." would sit on one line
 * and "Learn more" would drop to its own. An underline is also the correct
 * affordance here: this is a link inside prose, not a control.
 *
 * `text-xs` is set rather than inherited so it matches the row descriptions it
 * appears in and stays quiet in the header slot, where nothing else sets a size.
 */
function DocsLink({ href, children = 'Learn more' }: { href: string; children?: ReactNode }) {
  return (
    <Link
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="text-foreground decoration-muted-foreground/40 hover:decoration-foreground text-xs whitespace-nowrap underline underline-offset-2 transition-colors"
    >
      {children}
    </Link>
  );
}

/**
 * One copyable line — a command to paste into a terminal, or an address.
 *
 * **It has no border and no background of its own.** It used to be a
 * `rounded-lg` bordered box, which put a rounded surface inside the rounded
 * panel that held it — the nested rounding the design system bans, and the
 * reason the local-setup section read as cluttered: an outer panel inset,
 * plus a step inset, plus a box inset, for a single line of text. The line now
 * sits directly on its container and earns its affordance from the monospace
 * face, the `$`, and the copy button — with a hover tint as the only surface,
 * so nothing is drawn until the pointer says it matters.
 *
 * `kind="command"` prefixes a non-selectable `$`. It is not decoration: it is
 * the difference between a user pasting `kortix env pull` and pasting a line
 * they think is prose. The marker is `aria-hidden` and outside the `<code>`, so
 * copying still yields the bare command.
 */
function CommandLine({
  value,
  label,
  kind = 'command',
}: {
  value: string;
  label: string;
  kind?: 'command' | 'address';
}) {
  return (
    // The copy button is always shown: a hover-only control does not exist on a
    // touch screen.
    <div aria-label={label} className="bg-muted flex min-w-0 items-center gap-2 rounded-lg py-1 pr-1 pl-3">
      <code className="text-foreground scrollbar-hide min-w-0 flex-1 overflow-x-auto font-mono text-xs whitespace-nowrap">
        {value}
      </code>
      <CopyButton code={value} size="sm" />
    </div>
  );
}

function StatusValue({ status }: { status: string | null | undefined }) {
  const { tone, label } = connectionStatusLabel(status);
  return <ConnectionState tone={tone}>{label}</ConnectionState>;
}

/**
 * What the project's OWN `repo_url` says about its repository, for projects
 * that have no `project_git_connections` row.
 *
 * A connection row is not the only way a project knows where its code lives:
 * `KortixProject.repo_url` is a required column, and a project can carry one
 * without ever having a connection row created for it. The pane used to read
 * the connection only, so those projects rendered "Not linked yet" and offered
 * no way to reach a repository that was sitting in the project record — the
 * regression this restores. `settings-view.tsx` on `main` linked straight off
 * `project.repo_url` and did not consult a connection at all.
 *
 * Returns `null` for an address this cannot place, so an unrecognized host
 * stays plain text instead of becoming a guessed URL. Both the SSH form
 * (`git@github.com:acme/project.git`) and the HTTPS form resolve, because
 * `main` linked both.
 */
export function projectRepoFallback(
  repoUrl: string | null | undefined,
): { provider: 'github' | 'gitlab'; label: string; webUrl: string | null } | null {
  const raw = repoUrl?.trim();
  if (!raw) return null;

  const segments = raw
    .replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
    .replace(/^[^@/]*@/, '')
    .replace(/\/+$/, '')
    .split(/[:/]/)
    .filter(Boolean);
  if (segments.length < 3) return null;

  const host = segments[0]!.toLowerCase();
  const provider = host === 'github.com' ? 'github' : host === 'gitlab.com' ? 'gitlab' : null;
  if (!provider) return null;

  const owner = segments[segments.length - 2]!;
  const name = segments[segments.length - 1]!.replace(/\.git$/i, '');
  return {
    provider,
    label: `${owner}/${name}`,
    webUrl: repositoryWebUrl(provider, `https://${host}/${owner}/${name}`),
  };
}

/**
 * The repository the project points at.
 *
 * The connection row stays the source of truth whenever there is one — it is
 * the only thing that knows the owner/name split the backend resolved. The
 * project's own `repo_url` is read only in its absence, and "Not linked yet" is
 * reserved for the one state where it is true: no connection AND no address.
 */
export function RepositoryValue({
  connection,
  repoUrl,
  children,
}: {
  connection: ProjectGitConnection | null | undefined;
  repoUrl?: string | null;
  /** The line under the name: where it is hosted. */
  children?: ReactNode;
}) {
  const fallback = connection ? null : projectRepoFallback(repoUrl);
  const name =
    connection?.repo_owner && connection.repo_name
      ? `${connection.repo_owner}/${connection.repo_name}`
      : connection?.repo_url || fallback?.label || repoUrl?.trim() || 'Not linked yet';
  const webUrl = connection?.repo_url
    ? repositoryWebUrl(connection.provider, connection.repo_url)
    : (fallback?.webUrl ?? null);
  const provider = connection?.provider ?? fallback?.provider;
  const Glyph = provider === 'github' ? Github : GitFork;

  const mark = (
    <span className="bg-muted text-foreground flex size-9 shrink-0 items-center justify-center rounded-md">
      <Glyph className="size-5" />
    </span>
  );
  const linked = webUrl?.startsWith('http') ? webUrl : null;

  return (
    <div className="flex min-w-0 flex-1 items-center gap-3">
      {mark}
      <div className="min-w-0 space-y-0.5">
        {linked ? (
          <a
            href={linked}
            target="_blank"
            rel="noopener noreferrer"
            className="focus-visible:ring-ring/50 flex min-w-0 items-center gap-1 rounded-sm text-sm font-medium underline-offset-4 outline-none hover:underline focus-visible:ring-3"
          >
            <span className="truncate">{name}</span>
            <ExternalLink className="text-muted-foreground size-3.5 shrink-0" />
          </a>
        ) : (
          <p className="truncate text-sm font-medium">{name}</p>
        )}
        {children ? <p className="text-muted-foreground text-xs text-pretty">{children}</p> : null}
      </div>
    </div>
  );
}

function SaveStatus() {
  const tI18nComplete = useI18nTranslations('hardcodedUi.i18nComplete');
  return (
    <span className="text-muted-foreground shrink-0 text-xs tabular-nums">
      {tI18nComplete.raw('text23e39291d613')}
    </span>
  );
}

/**
 * The default-branch picker: a searchable list, not a `<Select>`.
 *
 * A long-lived project's remote holds one branch per session, thousands of
 * refs. A `<Select>` mounts every option, so opening this pane on such
 * a project froze the tab and then crashed it. This list renders at most
 * `BRANCH_PICKER_LIMIT` rows (`filterBranchNames`) and filters as the person
 * types. The current value always renders, also before `/branches` answers.
 */
function BranchPicker({
  value,
  branches,
  loading,
  onChange,
  disabled,
  label,
}: {
  value: string;
  branches: readonly string[];
  loading: boolean;
  onChange: (branch: string) => void;
  disabled: boolean;
  label: string;
}) {
  const t = useI18nTranslations('repositoryChange');
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const { visible, hidden } = useMemo(
    () => filterBranchNames(branches, value, search),
    [branches, value, search],
  );

  return (
    <CommandPopover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setSearch('');
      }}
    >
      <CommandPopoverTrigger disabled={disabled}>
        <button
          type="button"
          aria-label={label}
          className={cn(triggerVariants(), 'w-44 font-mono text-xs')}
        >
          <span className="min-w-0 truncate">{value}</span>
          <CaretDownIcon className={cn(TRIGGER_CARET_CLASS, TRIGGER_ICON_SIZE.md)} />
        </button>
      </CommandPopoverTrigger>
      <CommandPopoverContent side="bottom" align="end" className="w-72">
        <CommandInput
          compact
          placeholder={t('searchBranches')}
          value={search}
          onValueChange={setSearch}
        />
        <CommandList>
          <CommandEmpty>{loading ? t('loadingBranches') : t('noBranches')}</CommandEmpty>
          <CommandGroup>
            {visible.map((branch) => (
              <CommandItem
                key={branch}
                value={branch}
                onSelect={() => {
                  onChange(branch);
                  setOpen(false);
                  setSearch('');
                }}
                className="font-mono text-xs"
              >
                <span className="min-w-0 flex-1 truncate">{branch}</span>
                {branch === value ? <CheckIcon className="size-3.5 shrink-0" /> : null}
              </CommandItem>
            ))}
          </CommandGroup>
        </CommandList>
        {hidden > 0 ? (
          <CommandFooter>{t('moreBranches', { count: hidden })}</CommandFooter>
        ) : null}
      </CommandPopoverContent>
    </CommandPopover>
  );
}

/**
 * The repository group: what it is connected to, whether that connection works,
 * and the two settings that change how Kortix uses it.
 *
 * These were two separate sections before — a read-only "Repository" summary
 * box and a "Repository settings" panel — which is what produced the duplicate
 * headings. They are one group now because they are one subject: a person
 * checking which repo is linked and a person changing the base branch are on
 * the same errand, and the answer to "is it connected" belongs beside the
 * controls that stop working when it isn't.
 *
 * No `SettingsSubsectionHeader` above it, deliberately — the pane title right
 * above already reads "Repositories", and labelling the first group "Repository"
 * is the exact duplication this rewrite removes. Same reasoning as
 * `general-tab.tsx`'s first group.
 */
const disjunctionListFormatters = new Map<string, Intl.ListFormat>();
function getDisjunctionListFormat(locale: string): Intl.ListFormat {
  let formatter = disjunctionListFormatters.get(locale);
  if (!formatter) {
    formatter = new Intl.ListFormat(locale, { type: 'disjunction' });
    disjunctionListFormatters.set(locale, formatter);
  }
  return formatter;
}

const exportTimeFormatters = new Map<string, Intl.DateTimeFormat>();
function getExportTimeFormat(locale: string): Intl.DateTimeFormat {
  let formatter = exportTimeFormatters.get(locale);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit' });
    exportTimeFormatters.set(locale, formatter);
  }
  return formatter;
}

function RepositoryGroup({
  project,
  connection,
  canManage,
  managed,
}: {
  project: KortixProject;
  connection: ProjectGitConnection | null | undefined;
  canManage: boolean;
  /** On Kortix-managed Git: the repository row says so, and Change repository offers Migrate repository. */
  managed: boolean;
}) {
  const tI18nComplete = useI18nTranslations('hardcodedUi.i18nComplete');
  const tRepo = useI18nTranslations('repositoryChange');
  const tHosting = useI18nTranslations('gitHosting');
  const canMigrate = useViewerIsAccountAdmin(project.account_id);
  // The migrate dialog's providers as "A, B or C", so the copy names only what it offers.
  // Null until the list loads (or fails): the copy then names no host.
  const locale = useLocale();
  const hostingProviders = useGitHostingProviders(managed ? project.project_id : null);
  const migrateHosts = hostingProviders.data
    ? getDisjunctionListFormat(locale).format(
        availableGitProviders(hostingProviders.data.providers).map((provider) => PROVIDER_LABEL[provider]),
      )
    : null;
  const queryClient = useQueryClient();
  const branchesQuery = useQuery({
    queryKey: qk.project.branches(project.project_id),
    // A default branch is never a session's own branch: skip the thousands.
    queryFn: () => listProjectBranches(project.project_id, { includeSessionBranches: false }),
    ...contract('config'),
  });
  const branchNames = branchesQuery.data?.branches.map((branch) => branch.name) ?? [];

  const [defaultBranch, setDefaultBranch] = useState(project.default_branch);
  const [manifestPath, setManifestPath] = useState(project.manifest_path);
  const [changeOpen, setChangeOpen] = useState(false);
  const [migrateOpen, setMigrateOpen] = useState(false);
  const [target, setTarget] = useState<GitHubAppRepository>(EMPTY_GITHUB_APP_REPOSITORY);
  const { debouncedValue: debouncedBranch, isLoading: isDebouncingBranch } = useDebounce(
    defaultBranch,
    500,
  );
  const { debouncedValue: debouncedManifest, isLoading: isDebouncingManifest } = useDebounce(
    manifestPath,
    500,
  );

  useEffect(() => {
    setDefaultBranch(project.default_branch);
    setManifestPath(project.manifest_path);
  }, [project.default_branch, project.manifest_path]);

  // The last patch the autosave effect sent and that the input has not changed
  // since. A failed save leaves the server values unchanged, so the effect's
  // equality guard alone would re-fire the same patch on every `isPending`
  // flip, forever. Skipping the attempted patch breaks that loop: a failed
  // save idles until the user edits again (any settled edit that differs
  // clears it), and a successful one clears it in `onSuccess`.
  const attemptedPatch = useRef<{ default_branch: string; manifest_path: string } | null>(null);

  const mutation = useMutation({
    mutationFn: (patch: { default_branch: string; manifest_path: string }) =>
      updateProject(project.project_id, patch),
    onSuccess: (updated) => {
      attemptedPatch.current = null;
      queryClient.setQueryData(qk.project.summary(project.project_id), updated);
      queryClient.setQueryData<ProjectDetail | undefined>(
        qk.project.detail(project.project_id),
        (current) => (current ? { ...current, project: updated } : current),
      );
      // qk.projects.scope(): reaches every account's list (and the
      // accountless slot), restoring the reach
      // the old bare projects-literal prefix match had. Repo-settings edits
      // are rare — over-invalidating costs nothing.
      queryClient.invalidateQueries({ queryKey: qk.projects.scope() });
      queryClient.invalidateQueries({ queryKey: qk.project.branches(project.project_id) });
    },
    onError: (error: Error) => errorToast(error.message || tI18nComplete.raw('textc25bdcabc47d')),
  });

  const { mutate, isPending } = mutation;

  useEffect(() => {
    if (!canManage || isPending) return;

    const branch = debouncedBranch.trim();
    const manifest = debouncedManifest.trim();
    const attempt = attemptedPatch.current;
    if (attempt?.default_branch === branch && attempt?.manifest_path === manifest) return;
    attemptedPatch.current = null;
    if (!branch) return;
    if (branch === project.default_branch && manifest === project.manifest_path) return;

    attemptedPatch.current = { default_branch: branch, manifest_path: manifest };
    mutate({ default_branch: branch, manifest_path: manifest });
  }, [
    debouncedBranch,
    debouncedManifest,
    canManage,
    project.default_branch,
    project.manifest_path,
    isPending,
    mutate,
  ]);

  const saving = isDebouncingBranch || isDebouncingManifest || isPending;
  const changeRepository = useMutation({
    mutationFn: () => replaceProjectRepository({
      project_id: project.project_id,
      repo_url: target.repoUrl.trim(),
      expected_repo_url: project.repo_url,
      installation_id: target.installationId,
      github_user_token: target.proof,
    }),
    onSuccess: () => {
      setChangeOpen(false);
      setTarget(EMPTY_GITHUB_APP_REPOSITORY);
      queryClient.invalidateQueries({ queryKey: qk.project.detail(project.project_id) });
      queryClient.invalidateQueries({ queryKey: qk.project.summary(project.project_id) });
      queryClient.invalidateQueries({ queryKey: qk.projects.scope() });
      queryClient.invalidateQueries({ queryKey: qk.project.branches(project.project_id) });
      successToast(tRepo('changedToast'));
    },
    onError: (error: Error) => errorToast(error.message),
  });
  const repositoryProvider =
    connection?.provider ??
    (connection ? undefined : projectRepoFallback(project.repo_url)?.provider);

  return (
    <section className="space-y-3">
      {repositoryDisconnectOf(connection) ? (
        <RepositoryDisconnectedBanner projectId={project.project_id} disconnect={repositoryDisconnectOf(connection)} />
      ) : connection?.last_error_message ? (
        <BannerAlert variant="warning" ><BannerAlertMedia><WarningIcon /></BannerAlertMedia><BannerAlertTitle>{tI18nComplete.raw('textcb25ff313d81')}</BannerAlertTitle><BannerAlertDescription>
          {connection.last_error_message}
        </BannerAlertDescription></BannerAlert>
      ) : null}

      <SettingsRowGroup>
        {/* Which repository, where it lives and whether it works: one row. The
            host is read from the connection, or from the project's own address
            when it has no connection row. */}
        <div className="flex items-center gap-3 px-4 py-3">
          <RepositoryValue connection={connection} repoUrl={project.repo_url}>
            {managed ? `${providerSentence(repositoryProvider)} ${tHosting('managedByKortix')}` : providerSentence(repositoryProvider)}
          </RepositoryValue>
          <StatusValue status={connection?.status} />
        </div>

        <SettingsRow
          label={tI18nComplete.raw('text9acbb9ebea63')}
          description={tI18nComplete.raw('text4ea9e9ad1d10')}
        >
          {saving ? <SaveStatus /> : null}
          <BranchPicker
            value={defaultBranch}
            branches={branchNames}
            loading={branchesQuery.isLoading}
            onChange={setDefaultBranch}
            disabled={!canManage || isPending}
            label={tI18nComplete.raw('text9acbb9ebea63')}
          />
        </SettingsRow>

        <SettingsRow
          label={tI18nComplete.raw('textcef30be178a6')}
          description={
            <>
              {tI18nComplete.raw('text0ec4cd70d04c')} <DocsLink href={DOCS_MANIFEST} />
            </>
          }
        >
          <Input
            id="manifest-path"
            aria-label={tI18nComplete.raw('textcef30be178a6')}
            value={manifestPath}
            onChange={(e) => setManifestPath(e.target.value)}
            disabled={!canManage || isPending}
            className="w-44 font-mono text-xs"
          />
        </SettingsRow>
        {/* The manifest's open issues, under the row that names the file. */}
        <ManifestIssuesRow projectId={project.project_id} canWrite={canManage} />
      </SettingsRowGroup>

      {/* The two ways to run from another repository, each named and
          explained: migrate moves the code, connect points at code that is
          already elsewhere. */}
      {canManage ? (
        <section className="space-y-3 pt-5">
          <SettingsSubsectionHeader title={tHosting('changeTitle')} description={tHosting('changeDescription')} />
          <SettingsRowGroup>
            {managed && canMigrate ? (
              <SettingsRow
                label={tHosting('migrateRowTitle')}
                description={
                  migrateHosts
                    ? tHosting('migrateRowDescription', { providers: migrateHosts })
                    : tHosting('migrateRowDescriptionAnyHost')
                }
              >
                <Button variant="secondary" onClick={() => setMigrateOpen(true)}>
                  {tHosting('migrateAction')}
                </Button>
              </SettingsRow>
            ) : null}
            <SettingsRow label={tHosting('connectRowTitle')} description={tHosting('connectRowDescription')}>
              <Button variant="secondary" onClick={() => setChangeOpen(true)}>
                {tHosting('connectAction')}
              </Button>
            </SettingsRow>
          </SettingsRowGroup>
        </section>
      ) : null}
      <Modal open={changeOpen} onOpenChange={(open) => {
        if (changeRepository.isPending) return;
        setChangeOpen(open);
        if (!open) setTarget(EMPTY_GITHUB_APP_REPOSITORY);
      }}>
        <ModalContent className="flex flex-col overflow-hidden lg:max-w-md">
          <ModalHeader className="shrink-0">
            <ModalTitle>{tRepo('title')}</ModalTitle>
            <ModalDescription>{tRepo('description')}</ModalDescription>
          </ModalHeader>
          <ModalBody className="min-h-0 space-y-4 overflow-y-auto">
            <div className="space-y-1 text-sm">
              <p className="text-muted-foreground">{tRepo('current')}</p>
              <p className="break-all font-mono text-xs">{project.repo_url}</p>
            </div>
            <GitHubAppRepositoryFields
              accountId={project.account_id}
              value={target}
              onChange={setTarget}
              disabled={changeRepository.isPending}
            />
            <p className="text-muted-foreground text-xs">{tRepo('manifestRequirement', { manifest: project.manifest_path })}</p>
          </ModalBody>
          <ModalFooter className="shrink-0 bg-sidebar py-3">
            <Button variant="outline" onClick={() => setChangeOpen(false)} disabled={changeRepository.isPending}>{tRepo('cancel')}</Button>
            <Button onClick={() => changeRepository.mutate()} disabled={!githubAppRepositoryReady(target) || target.repoUrl.trim() === project.repo_url || changeRepository.isPending}>
              {changeRepository.isPending ? tRepo('changing') : tRepo('title')}
            </Button>
          </ModalFooter>
        </ModalContent>
      </Modal>
      {managed && canManage ? (
        <MigrateGitDialog project={project} open={migrateOpen} onOpenChange={setMigrateOpen} />
      ) : null}
    </section>
  );
}

/** How often a waiting export is read again: a run starts about every 20 s. */
const EXPORT_WAIT_REFRESH_MS = 10_000;

/**
 * The git export of a workspace served from its config volume (Config Volume
 * Plan P7.3): what the export did last, Export now, and the switch that
 * pauses it. The repository is the one above; a pause keeps it connected. A
 * workspace that keeps its config in git answers the read with 409
 * `config_volume_off`, and a viewer without `project.gitops.read` with 403:
 * then nothing is drawn. Nothing is drawn while the read is in flight either,
 * so a workspace without the export never shows a placeholder.
 */
function ConfigExportSection({
  projectId,
  canRun,
  canPause,
}: {
  projectId: string;
  canRun: boolean;
  canPause: boolean;
}) {
  const t = useI18nTranslations('configExport');
  const locale = useLocale();
  const exportState = useConfigExport(projectId);
  const state = exportState.data;
  const { refetch } = exportState;
  // A queued or retrying export changes on the server within a run: read it
  // again while it waits, so the status moves on without a reload.
  const waiting = !!state && !state.paused && !state.up_to_date && !!state.head_version_id;
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => void refetch(), EXPORT_WAIT_REFRESH_MS);
    return () => clearInterval(timer);
  }, [waiting, refetch]);
  if (!state) return null;

  const { key, tone } = configExportStatus(state);
  const reason = t(`reason.${configExportReason(state.code)}`);
  const code = (chunks: ReactNode) => <code className="font-mono">{chunks}</code>;
  const nextTry = state.next_attempt_at
    ? getExportTimeFormat(locale).format(new Date(state.next_attempt_at))
    : null;
  const detail: ReactNode =
    key === 'upToDate' ? (
      <>
        {state.last_commit_sha && state.branch
          ? t.rich('detail.upToDate', { code, commit: state.last_commit_sha.slice(0, 7), branch: state.branch })
          : t('detail.upToDateNoCommit')}
        {state.code === 'path_skipped' ? ` ${t('detail.pathSkipped')}` : null}
      </>
    ) : key === 'retrying' ? (
      nextTry ? t('detail.retryingAt', { reason, time: nextTry }) : t('detail.retrying', { reason })
    ) : key === 'failed' ? (
      reason
    ) : (
      t(`detail.${key}`)
    );
  // Export now only where a run can do something: never paused, up to date,
  // without a version, archived or without a repository.
  const showRun = canRun && (key === 'queued' || key === 'retrying' || key === 'failed');
  const showPause = canPause && key !== 'archived';

  const runNow = () =>
    exportState.run.mutate(undefined, {
      onSuccess: (result) => (result.status === 'due' ? successToast(t('runQueued')) : infoToast(t('runNothing'))),
      onError: (error: Error) => errorToast(t('runFailed'), { description: error.message }),
    });
  const setPaused = (paused: boolean) =>
    exportState.setPaused.mutate(paused, {
      onSuccess: () => successToast(paused ? t('pausedToast') : t('resumedToast')),
      onError: (error: Error) =>
        errorToast(paused ? t('pauseFailed') : t('resumeFailed'), { description: error.message }),
    });

  return (
    <section className="space-y-3" data-testid="config-export">
      <SettingsSubsectionHeader title={t('title')} description={t('description')} />
      <SettingsRowGroup>
        <SettingsRow label={t('statusLabel')} description={detail}>
          <Badge variant={tone}>{t(`status.${key}`)}</Badge>
        </SettingsRow>
        {showRun ? (
          <SettingsRow label={t('runLabel')} description={t('runDescription')}>
            <Button
              variant="secondary"
              onClick={runNow}
              disabled={exportState.run.isPending}
              aria-busy={exportState.run.isPending || undefined}
            >
              {t('runAction')}
            </Button>
          </SettingsRow>
        ) : null}
        {showPause ? (
          <SettingsRow label={t('pauseLabel')} description={t('pauseDescription')}>
            <Switch
              checked={!state.paused}
              onCheckedChange={(on) => setPaused(!on)}
              disabled={exportState.setPaused.isPending}
              aria-label={t('pauseLabel')}
            />
          </SettingsRow>
        ) : null}
      </SettingsRowGroup>
    </section>
  );
}

/**
 * GitHub sync, and the one-way export under it while the sync is off: the
 * sync writes the same versions itself. Nothing is drawn until the sync is
 * read, so the export never shows and then goes away. A workspace that keeps
 * its config in git refuses both reads, and shows neither.
 */
function RepositorySync({ projectId, canRun, canPause }: { projectId: string; canRun: boolean; canPause: boolean }) {
  const sync = useGitSync(projectId);
  const { enabled: oneTree } = useFeatureFlag(projectId, 'config_one_tree');
  if (sync.isPending) return null;
  return (
    <>
      {sync.data ? <GitSyncSection sync={sync} state={sync.data} canRun={canRun} oneTree={oneTree} /> : null}
      {sync.data?.enabled ? null : <ConfigExportSection projectId={projectId} canRun={canRun} canPause={canPause} />}
    </>
  );
}

/**
 * One numbered step — a row in the steps group, not a card.
 *
 * The badge is `size-5`, which is exactly `text-sm`'s 20px line box, so it
 * aligns with the first line of the title by layout rather than by a nudge.
 *
 * The connector line that used to join the badges is gone with the panel that
 * held them: the group's hairline dividers already say "these are consecutive
 * steps", so a second sequencing device was redundant ink.
 */
function Step({
  index,
  title,
  hint,
  children,
}: {
  index: number;
  title: string;
  hint: ReactNode;
  children: ReactNode;
}) {
  return (
    <li className="flex gap-3 px-4 py-3">
      <StepNumber>{index}</StepNumber>
      <div className="min-w-0 flex-1 space-y-2">
        <div>
          <p className="text-foreground text-sm font-medium">{title}</p>
          <p className="text-muted-foreground text-xs leading-normal text-pretty">{hint}</p>
        </div>
        <div className="space-y-1">{children}</div>
      </div>
    </li>
  );
}

/**
 * The folder the clone step names: the workspace's name, safe in any shell.
 * Without it the command line names the folder after the workspace id.
 */
export function localFolderName(name: string): string {
  const slug = name
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'kortix-workspace';
}

/**
 * Every command that puts this workspace on someone's laptop, in order: from
 * an empty Terminal to a pushed change.
 *
 * Written out as literal JSX rather than mapped over a data array on purpose:
 * `git-view.test.ts` asserts `label="Install command"` appears before
 * `label="Clone command"` in this file's source, which is how the
 * install-before-clone order is pinned in a codebase with no DOM test harness.
 * A `.map()` over `{ label: 'Install command' }` object literals would not
 * match that assertion and would silently un-pin the order.
 */
function LocalSetup({ project }: { project: KortixProject }) {
  const tI18nComplete = useI18nTranslations('hardcodedUi.i18nComplete');
  const tGit = useI18nTranslations('settings.git');
  const installCommand = useDeploymentCliInstallCommand(useUiHostConfig().deploymentVersion);
  const folder = localFolderName(project.name);
  const code = (chunks: ReactNode) => <code className="font-mono">{chunks}</code>;

  return (
    <section className="space-y-3">
      <SettingsSubsectionHeader
        title={tI18nComplete.raw('text17635feb9ad5')}
        action={<DocsLink href={DOCS_CLI} />}
      />
      {/* `SettingsRowGroup`'s classes on an `<ol>`: these are numbered steps,
          and a screen reader announces them as a list. */}
      <ol className={SETTINGS_ROW_GROUP_CLASS}>
        <Step index={1} title={tI18nComplete.raw('text81fbecb138f6')} hint={tGit('installHint')}>
          <CommandLine value={installCommand} label={tI18nComplete.raw('text1ae97542051d')} />
        </Step>
        <Step index={2} title={tGit('steps.login')} hint={tGit('steps.loginHint')}>
          <CommandLine value="kortix login" label={tGit('steps.login')} />
        </Step>
        <Step index={3} title={tI18nComplete.raw('text7114f5d2fafa')} hint={tGit.rich('steps.cloneHint', { code, folder })}>
          <CommandLine
            value={`kortix workspaces clone ${project.project_id} ${folder}`}
            label={tI18nComplete.raw('text6264f3bfdd91')}
          />
        </Step>
        <Step index={4} title={tGit('steps.setup')} hint={tGit.rich('steps.setupHint', { code })}>
          <CommandLine
            value={`cd ${folder} && kortix init --force && kortix env pull`}
            label={tI18nComplete.raw('text6300595b1dfd')}
          />
        </Step>
        <Step index={5} title={tGit('steps.push')} hint={tGit('steps.pushHint')}>
          <CommandLine value="git pull && git push" label={tGit('steps.push')} />
        </Step>
      </ol>
    </section>
  );
}

/**
 * Advanced escape hatch, folded away by default.
 *
 * This is the old "Kortix proxy origin" section. It is behind a disclosure now
 * because the numbered steps above are the supported path and this is the
 * alternative for people who already have a Git workflow — surfacing both at
 * equal weight was most of what made the pane feel like a config dump. The copy
 * leads with what you can do (`git clone`) and the thing that is genuinely
 * unusual about it (no token to create or store), not with how Kortix resolves
 * the credential.
 */
export function OwnGitClient({ project }: { project: ProjectWithOrigin }) {
  const tI18nComplete = useI18nTranslations('hardcodedUi.i18nComplete');
  const tGit = useI18nTranslations('settings.git');
  // Whole sentences, so every locale keeps its own word order and spacing.
  const code = (chunks: ReactNode) => <code className="font-mono">{chunks}</code>;

  return (
    <section className="space-y-3">
      <SettingsSubsectionHeader
        title={tI18nComplete.raw('textd29222de0472')}
        description={tGit.rich('ownClientHelp', { code })}
      />
      <SettingsRowGroup>
        <div className="px-4 py-3">
          <CommandLine
            value={gitCloneUrl(project)}
            label={tI18nComplete.raw('textac830bd3c755')}
            kind="address"
          />
        </div>
      </SettingsRowGroup>
    </section>
  );
}

/**
 * "People with access" — always rendered for someone who may manage members,
 * with a body that depends on who actually controls the repository.
 *
 * The section used to be gated on `managed && canEdit` and render NOTHING
 * otherwise, which produced the support question this replaces: a workspace
 * owner on a BYO repo saw the Git repo panel with no access row under it and
 * no way to find out why. Hiding a control does not answer "where do I add
 * someone" — it just moves the question into a support thread.
 *
 * Two things the old gate got wrong, both fixed here:
 *
 * 1. It read `project.write`. The route asserts `project.members.manage`
 *    (`apps/api/src/projects/routes/project-git.ts`, "Inviting a git collaborator
 *    grants a human standing access to the repo — membership-tier, not plain
 *    write"). A custom role holding write-but-not-members.manage saw the form
 *    and got a 403 on submit; the reverse role saw nothing though the API
 *    would have accepted it. The gate now asks for the leaf the route asks
 *    for.
 * 2. A non-managed repository disappeared instead of explaining itself.
 */
function RepoAccessSection({
  projectId,
  connection,
  managed,
  canManageMembers,
}: {
  projectId: string;
  connection: ProjectGitConnection | null | undefined;
  managed: boolean;
  canManageMembers: boolean;
}) {
  const tI18nComplete = useI18nTranslations('hardcodedUi.i18nComplete');
  const tGit = useI18nTranslations('settings.git');
  // Still gated on the capability — someone who cannot grant repository access
  // has no use for either the form or an explanation of where to grant it.
  if (!canManageMembers) return null;

  return (
    <section className="space-y-3">
      <SettingsSubsectionHeader title={tGit('people.codeTitle')} description={tGit('people.codeHint')} />
      {managed ? (
        <RepoCollaboratorInvite projectId={projectId} />
      ) : (
        <ExternallyManagedRepoAccess connection={connection} />
      )}
    </section>
  );
}

/**
 * The body for a repository Kortix does not own.
 *
 * Collaborator invites go through the managed org's admin credential
 * (`managedAdminAuth`, `apps/api/src/projects/git-backends/github.ts`), which
 * only has repo-admin scope on repositories Kortix created — so for a BYO repo
 * there is nothing Kortix could do here even with the user's permission. The
 * honest answer is where to go instead, and for GitHub that is a real link
 * rather than a description of one.
 *
 * Providers other than GitHub reach this too: a workspace provisioned while
 * `MANAGED_GIT_PROVIDER=code-storage` was the default (between #5063 and its
 * retirement in #6796) is a MANAGED repo whose backend has no
 * `inviteCollaborator` at all. Naming the provider is what tells those users
 * they are not looking at a broken GitHub connection.
 */
function ExternallyManagedRepoAccess({
  connection,
}: {
  connection: ProjectGitConnection | null | undefined;
}) {
  const tI18nComplete = useI18nTranslations('hardcodedUi.i18nComplete');
  const provider = connection?.provider;
  // GitHub only. `repositoryWebUrl` also answers for GitLab, but the deep link
  // below is `/settings/access`, which is GitHub's path — GitLab's is
  // `/-/project_members`. A link that 404s is worse than no link, so the button
  // is scoped to the one host whose path is known here.
  const webUrl =
    provider === 'github' && connection?.repo_url
      ? repositoryWebUrl(provider, connection.repo_url)
      : null;

  return (
    <SettingsRowGroup>
      <div className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center">
        <p className="text-muted-foreground min-w-0 flex-1 text-xs leading-normal text-pretty">
          {provider === 'github'
            ? tI18nComplete.raw('text6e5a03445559')
            : tI18nComplete('textdfa16aeaca13', { value0: providerLabel(provider) })}
        </p>
        {webUrl ? (
          <Button asChild variant="secondary" className="shrink-0 gap-1.5 self-start sm:self-auto">
            <a href={`${webUrl}/settings/access`} target="_blank" rel="noopener noreferrer">
              <ExternalLink />
              {tI18nComplete.raw('text03298bf58cdb')}
            </a>
          </Button>
        ) : null}
      </div>
    </SettingsRowGroup>
  );
}

/** Most people need the workspace, not its code: the way there, above the code invite. */
function WorkspaceInviteRow({ projectId }: { projectId: string }) {
  const tGit = useI18nTranslations('settings.git');
  return (
    <section className="space-y-3">
      <SettingsSubsectionHeader title={tGit('people.workspaceTitle')} description={tGit('people.workspaceHint')} />
      <SettingsRowGroup>
        <SettingsRow label={tGit('people.workspaceLabel')}>
          <Button asChild variant="outline">
            <Link href={workspaceSettingsPath(projectId, 'members', { invite: '1' })}>{tGit('people.workspaceAction')}</Link>
          </Button>
        </SettingsRow>
      </SettingsRowGroup>
    </section>
  );
}

function RepoCollaboratorInvite({ projectId }: { projectId: string }) {
  const tGit = useI18nTranslations('settings.git');
  const tI18nComplete = useI18nTranslations('hardcodedUi.i18nComplete');
  const [username, setUsername] = useState('');
  const [permission, setPermission] = useState<'read' | 'write'>('write');

  const inviteMutation = useMutation({
    mutationFn: () => inviteRepoCollaborator(projectId, username.trim(), permission),
    onSuccess: (res) => {
      if (res.alreadyCollaborator) {
        successToast(tI18nComplete('text4ece196e2346', { value0: res.username }));
      } else {
        successToast(tI18nComplete('text1283bae259c2', { value0: res.username }));
      }
      setUsername('');
    },
    onError: (error: Error) => errorToast(error.message || tI18nComplete.raw('textc6c23265e620')),
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (username.trim() && !inviteMutation.isPending) inviteMutation.mutate();
  };

  return (
    // One row of the shared settings card: the form sits on the keyline like
    // every other row, with no panel of its own inside the card. Input,
    // select and button share the default control height (h-9).
    <SettingsRowGroup>
      <form
        onSubmit={submit}
        className="grid grid-cols-1 gap-2 px-4 py-3 sm:grid-cols-[minmax(0,1fr)_9rem_auto] sm:items-center"
      >
        <div className="relative min-w-0">
          <Github className="text-muted-foreground pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2" />
          <Input
            id="repo-collaborator-username"
            aria-label={tI18nComplete.raw('text64477e38cfb5')}
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            placeholder={tI18nComplete.raw('text64477e38cfb5')}
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            className="pl-8"
          />
        </div>

        <Select value={permission} onValueChange={(v) => setPermission(v as 'read' | 'write')}>
          <SelectTrigger
            id="repo-collaborator-permission"
            aria-label={tI18nComplete.raw('text86da9c960cf9')}
            className="w-full"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent align="end">
            <SelectItem value="write">{tI18nComplete.raw('text5abe9e1fbc5b')}</SelectItem>
            <SelectItem value="read">{tI18nComplete.raw('text151dc282a69e')}</SelectItem>
          </SelectContent>
        </Select>

        <Button
          type="submit"
          className="w-full shrink-0 sm:w-auto"
          disabled={!username.trim() || inviteMutation.isPending}
        >
          {inviteMutation.isPending ? <Loading className="size-3.5 shrink-0" /> : null}
          {tI18nComplete.raw('text1fd9ae1607aa')}
        </Button>
        <p className="text-muted-foreground text-xs text-pretty sm:col-span-3">{tGit('people.codeNext')}</p>
      </form>
    </SettingsRowGroup>
  );
}

/** The rows each part opens on, in the loaded shape: a tab change never moves the page. */
const SKELETON_ROWS: Record<GitViewPart, readonly { heading: boolean; rows: number }[]> = {
  all: [
    { heading: false, rows: 3 },
    { heading: true, rows: 2 },
    { heading: true, rows: 1 },
  ],
  repository: [
    { heading: false, rows: 3 },
    { heading: true, rows: 2 },
  ],
  people: [
    { heading: true, rows: 1 },
    { heading: true, rows: 1 },
  ],
  local: [{ heading: true, rows: 5 }],
};

function GitViewSkeleton({ part }: { part: GitViewPart }) {
  return (
    <div className="space-y-8" aria-busy data-slot="git-view-skeleton">
      {SKELETON_ROWS[part].map(({ heading, rows }, index) => (
        <div key={index} className="space-y-3">
          {heading ? (
            <div className="space-y-1.5" aria-hidden>
              <Skeleton className="h-3.5 w-36 rounded-md py-0" />
              <Skeleton className="h-3 w-56 rounded-md py-0" />
            </div>
          ) : null}
          <SettingsRowsSkeleton rows={rows} />
        </div>
      ))}
    </div>
  );
}

/**
 * The tabs of the Git settings page: the repository itself, who may open its
 * code, and working on it from a laptop. `all`: every part in one column, for
 * a host that has no tabs.
 */
export type GitViewPart = 'all' | 'repository' | 'people' | 'local';

export function GitView({ projectId, part = 'all' }: { projectId: string; part?: GitViewPart }) {
  const tI18nComplete = useI18nTranslations('hardcodedUi.i18nComplete');
  const detail = useQuery({
    queryKey: qk.project.detail(projectId),
    queryFn: () => getProjectDetail(projectId),
    ...contract('config'),
  });
  // `detail.data.project` is a full `KortixProject`, so `RepositoryGroup` reads
  // its `default_branch`/`manifest_path` from this SAME query rather than firing
  // a second project fetch.
  const project = detail.data?.project;
  // Two leaves, one roundtrip. This used to be a single `project.write` probe
  // reused for BOTH the repository settings and the collaborator invite — but
  // the invite route asserts `project.members.manage`
  // (`apps/api/src/projects/routes/project-git.ts`), a strictly different leaf, so the
  // one probe was answering a question the server never asked. `GIT_VIEW_ACTIONS`
  // is module-level and stable because the action-list identity is part of the
  // SDK query key.
  const cans = useProjectCans(projectId, GIT_VIEW_ACTIONS);
  const canEdit = cans[PROJECT_ACTIONS.PROJECT_WRITE]?.allowed === true;
  const canManageMembers = cans[PROJECT_ACTIONS.PROJECT_MEMBERS_MANAGE]?.allowed === true;
  const canRunExport = cans[PROJECT_ACTIONS.PROJECT_GITOPS_PUSH]?.allowed === true;
  const canPauseExport = cans[PROJECT_ACTIONS.PROJECT_SETTINGS_WRITE]?.allowed === true;
  // The sections a permission gates (Change repository, People with access)
  // would appear one by one after the rest painted: the frame waits for both.
  const loading = detail.isLoading || Object.values(cans).some((can) => can.isLoading);
  const reveal = useLoadReveal(loading);
  // Managed = Kortix created this repository, so the managed-org admin
  // credential has repo-admin scope on it. False for a BYO repo and for a
  // repository on any provider other than GitHub.
  // The connection row is the truth since repositories moved out of
  // `metadata.git` (`project_git_connections.managed`); the metadata check
  // is the fallback for a server that predates the field. Reading metadata
  // alone said "Kortix did not create this repository" for every managed
  // repo — the block only holds `seed` and `fast_boot` now.
  const managed =
    detail.data?.git_connection?.managed ?? (project ? isManagedGithubProject(project) : false);

  return (
    <div className="space-y-8">
      {/* No `SettingsTabHeader`/own width wrapper any more — Repositories
          merged INTO the General section as a "Git repo" subsection (Jay's
          call, 2026-08-17: "move the repository stuff into the general tab...
          put it under a git repo section"). `GeneralTabView` already supplies
          the shared `mx-auto w-full max-w-2xl` column and its own top-level
          heading; a second one here would be a duplicate, the same fix
          `snapshots-tab.tsx` got when Snapshots merged into Sandbox
          templates. */}
      {/* No subsection heading: this view is the Settings tab's own "Git repo"
          section since 2026-09-03, and the section pane already carries that
          title (`project-settings-page.tsx`). */}

      {loading && !detail.isError ? <GitViewSkeleton part={part} /> : null}

      {detail.isError ? (
        <ErrorState
          size="sm"
          title={tI18nComplete.raw('text6c07047e9e83')}
          description={(detail.error as Error).message}
          action={
            <Button variant="outline" onClick={() => detail.refetch()}>
              <RefreshCw className="size-3.5" />
              {tI18nComplete.raw('text942087cc2d41')}
            </Button>
          }
        />
      ) : null}

      {project && !loading ? (
        <div className={cn('space-y-8', reveal)}>
          {part === 'all' || part === 'repository' ? (
            <>
              <RepositoryGroup
                project={project}
                connection={detail.data?.git_connection}
                canManage={canEdit}
                managed={managed}
              />
              {/* Both write the config into the repository above, so they sit
                  right under it. */}
              <RepositorySync projectId={projectId} canRun={canRunExport} canPause={canPauseExport} />
            </>
          ) : null}
          {/* Who can reach the repo comes before how to work on it locally:
              access is the decision, the local setup is the how-to. */}
          {part === 'people' && canManageMembers ? <WorkspaceInviteRow projectId={projectId} /> : null}
          {part === 'all' || part === 'people' ? (
            <RepoAccessSection
              projectId={projectId}
              connection={detail.data?.git_connection}
              managed={managed}
              canManageMembers={canManageMembers}
            />
          ) : null}
          {part === 'all' || part === 'local' ? (
            <>
              <LocalSetup project={project} />
              {/* Plain `git` is the alternative to the Kortix command line, so it
                  follows the supported path instead of interrupting it. */}
              <OwnGitClient project={project as ProjectWithOrigin} />
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
