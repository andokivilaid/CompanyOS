/**
 * The project sidebar renders only when its own inputs change (KRTX-5749).
 *
 * `ProjectShell` renders on every navigation: the layout hands it new
 * `children`, and its route hooks (`useParams`, `useSearchParams`) update one
 * commit later. When the shell built `<ProjectSidebar …/>` inline, each of
 * those renders re-rendered the whole sidebar (~460 components with the
 * Settings layer open), twice per page or tab switch. The sidebar reads the
 * pathname itself, so the shell's renders carry nothing it needs.
 */
import { afterEach, expect, mock, test } from 'bun:test';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });

const sidebarRenders: string[] = [];
mock.module('@kortix/ui/workspace', () => ({
  ProjectSidebar: ({ projectId }: { projectId: string }) => {
    sidebarRenders.push(projectId);
    return null;
  },
}));
mock.module('@/features/workspace/project-sidebar/workspace-switcher', () => ({ WorkspaceSwitcher: () => null }));
mock.module('@/features/layout/help-menu/help-menu', () => ({ HelpMenu: () => null }));

const { ProjectShellSidebar } = await import('./project-shell-sidebar');

let renderer: ReactTestRenderer | undefined;

/** Stands in for `ProjectShell`: a new `route` renders it again, as a navigation does. */
function Shell({ projectId }: { projectId: string; route: string }) {
  return <ProjectShellSidebar projectId={projectId} />;
}

afterEach(async () => {
  sidebarRenders.length = 0;
  await act(async () => renderer?.unmount());
});

test('a shell render with the same project does not render the sidebar again', async () => {
  await act(async () => {
    renderer = create(<Shell projectId="project-a" route="/review" />);
  });
  await act(async () => renderer?.update(<Shell projectId="project-a" route="/admin/agents" />));
  await act(async () => renderer?.update(<Shell projectId="project-a" route="/admin/skills" />));
  expect(sidebarRenders).toEqual(['project-a']);
});

test('another project renders the sidebar for that project', async () => {
  await act(async () => {
    renderer = create(<Shell projectId="project-a" route="/review" />);
  });
  await act(async () => renderer?.update(<Shell projectId="project-b" route="/review" />));
  expect(sidebarRenders).toEqual(['project-a', 'project-b']);
});
