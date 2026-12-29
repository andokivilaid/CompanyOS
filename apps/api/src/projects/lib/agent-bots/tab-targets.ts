/**
 * What an Agent page's tab opens (`PUT /workspaces/:id/bots/:botId/tabs`).
 * A person or an agent names an artifact, an App or a goal the way they know
 * it: its id, its link, or its name. A session, its terminal and its browser
 * are named by the session's id or link. The tab stores the id.
 *
 * Each is looked up with the caller's own access, so a hidden one answers the
 * same `400 bot_invalid` as a missing one.
 */
import type { BotTab } from '@kortix/api-contract';
import { apps } from '@kortix/db';
import { and, desc, eq, isNull } from 'drizzle-orm';
import { resolveAppHost } from '../../../apps/hostnames';
import { listArtifacts, type Viewer } from '../../../artifacts/service';
import { db } from '../../../shared/db';
import { type GoalRow, listGoals } from '../../goals/store';
import { availableArtifactId } from './messages';
import { botInvalid } from './types';

type AppRow = typeof apps.$inferSelect;

/** What the caller may see of each kind, read only when a new tab names one. Null: nothing of that kind. */
export interface TabAccess {
  artifacts: () => Promise<Viewer | null>;
  apps: () => Promise<((app: AppRow) => Promise<boolean>) | null>;
  goals: () => Promise<((goal: GoalRow) => Promise<boolean>) | null>;
  /** The sessions of a list the caller may open. */
  sessions: () => Promise<((ids: readonly string[]) => Promise<ReadonlySet<string>>) | null>;
}

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

const shown = (raw: string) => raw.trim().slice(0, 200);

function asUrl(raw: string): URL | null {
  try {
    const url = new URL(raw.trim());
    return /^https?:$/.test(url.protocol) ? url : null;
  } catch {
    return null;
  }
}

/** Does `raw` name this App: its id, slug, address, or the link that opens it in Kortix? Pure. */
export function namesApp(app: Pick<AppRow, 'appId' | 'slug' | 'routeKey' | 'externalUrl'>, raw: string): boolean {
  const ref = raw.trim();
  if (sameName(ref, app.appId) || sameName(ref, app.slug)) return true;
  // `/workspaces/<id>/apps?app=<id>`, with or without its host.
  const opened = /\/apps\?(?:[^#]*&)?app=([^&#]+)/.exec(ref)?.[1];
  if (opened) return sameName(opened, app.appId) || sameName(opened, app.slug);
  const url = asUrl(ref);
  if (!url) return false;
  if (app.externalUrl) return asUrl(app.externalUrl)?.href === url.href;
  return resolveAppHost(url.hostname)?.routeKey === app.routeKey;
}

/** Does `raw` name this goal: its id, or its link (`/workspaces/<id>/goals/<goal_id>`)? Pure. */
export function namesGoal(goal: Pick<GoalRow, 'goalId'>, raw: string): boolean {
  const linked = /\/goals\/([0-9a-f-]{36})(?:[/?#]|$)/i.exec(raw.trim())?.[1];
  return sameName(linked ?? raw, goal.goalId);
}

/** The session `raw` names: its id, or its link (`/workspaces/<id>/sessions/<session_id>`). Pure. */
export function namedSession(raw: string): string {
  return /\/sessions\/([^/?#\s]+)/.exec(raw.trim())?.[1] ?? raw.trim();
}

/** The one id `raw` names. Two things with one name: the caller picks by id. */
function theOne(kind: string, raw: string, ids: readonly string[], lookup: string): string {
  if (ids.length === 1) return ids[0]!;
  if (ids.length > 1) throw botInvalid(`${ids.length} ${kind}s are named "${shown(raw)}". Pass the id of one: ${ids.slice(0, 5).join(', ')}.`);
  throw botInvalid(`No ${kind} ${shown(raw)} is available here in this workspace. ${lookup}`);
}

async function visibleOf<T>(rows: readonly T[], maySee: (row: T) => Promise<boolean>): Promise<T[]> {
  const seen = await Promise.all(rows.map(maySee));
  return rows.filter((_, i) => seen[i]);
}

async function artifactId(projectId: string, raw: string, viewer: Viewer | null): Promise<string> {
  if (viewer && !raw.includes('/')) {
    const listed = await listArtifacts(projectId, viewer, { scope: 'all', q: raw.trim().replace(/[\\%_]/g, '\\$&'), limit: 100 });
    const named = listed.filter((row) => sameName(row.title, raw)).map((row) => row.artifactId.toLowerCase());
    if (named.length) return theOne('artifact', raw, named, '');
  }
  return availableArtifactId(projectId, raw, viewer);
}

async function appId(projectId: string, raw: string, maySee: ((app: AppRow) => Promise<boolean>) | null): Promise<string> {
  if (!maySee) throw botInvalid('A tab cannot open an App without the permission project.app.read. An agent asks for it with: kortix access ask permission project.app.read');
  const rows = await db.select().from(apps).where(and(eq(apps.projectId, projectId), isNull(apps.deletedAt))).orderBy(desc(apps.createdAt));
  // Its id, slug or address names one App; a display name may name several.
  const exact = rows.filter((row) => namesApp(row, raw));
  const found = await visibleOf(exact.length ? exact : rows.filter((row) => sameName(row.name, raw)), maySee);
  return theOne('App', raw, found.map((row) => row.appId), 'Pass the name, slug, link or id of an App of this workspace: kortix apps ls lists them.');
}

async function goalId(projectId: string, raw: string, mayRead: ((goal: GoalRow) => Promise<boolean>) | null): Promise<string> {
  if (!mayRead) throw botInvalid('Goals are off in this workspace, so a tab cannot open one.');
  const rows = await listGoals(projectId);
  const exact = rows.filter((row) => namesGoal(row, raw));
  const found = await visibleOf(exact.length ? exact : rows.filter((row) => sameName(row.title, raw)), mayRead);
  return theOne('goal', raw, found.map((row) => row.goalId), 'Pass its title as the Goals page shows it, its link, or its id.');
}

async function sessionId(raw: string, visible: ((ids: readonly string[]) => Promise<ReadonlySet<string>>) | null): Promise<string> {
  const id = namedSession(raw);
  const found = visible ? [...(await visible([id]))] : [];
  return theOne('session', raw, found, 'Pass its id or its link.');
}

/**
 * The tabs as they are stored. A target the page already has (`stored`) is
 * kept as it is, so a tab of something deleted never blocks a change to the
 * others. A `page` tab names one of `BOT_TAB_PAGES`, checked by the contract.
 */
export async function resolvedTabs(projectId: string, tabs: readonly BotTab[], stored: readonly BotTab[], access: TabAccess): Promise<BotTab[]> {
  const kept = new Set(stored.map((tab) => `${tab.kind}:${tab.ref}`));
  const target = async (tab: BotTab): Promise<string> => {
    if (kept.has(`${tab.kind}:${tab.ref}`)) return tab.ref;
    if (tab.kind === 'artifact') return artifactId(projectId, tab.ref, await access.artifacts());
    if (tab.kind === 'app') return appId(projectId, tab.ref, await access.apps());
    if (tab.kind === 'goal') return goalId(projectId, tab.ref, await access.goals());
    if (tab.kind === 'session' || tab.kind === 'terminal' || tab.kind === 'browser') return sessionId(tab.ref, await access.sessions());
    return tab.ref;
  };
  const out: BotTab[] = [];
  for (const tab of tabs) {
    const ref = await target(tab);
    const twin = tabs.find((other) => other !== tab && other.kind === tab.kind && other.ref === ref) ?? out.find((other) => other.kind === tab.kind && other.ref === ref);
    if (twin) throw botInvalid(`This page already has that ${tab.kind} as the tab "${twin.title}".`);
    out.push({ ...tab, ref });
  }
  return out;
}
