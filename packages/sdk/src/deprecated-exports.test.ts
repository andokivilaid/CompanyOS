import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import ts from 'typescript';
import * as kortixMaster from './core/runtime/kortix-master';
import * as kortixMasterHooks from './react/use-kortix-master';

/**
 * Exports that stay public for now but must carry `@deprecated`, so a
 * consumer's editor flags every call site before the name is removed. A
 * first-party host still calls each of them. The tag is read from the source
 * through the TypeScript compiler, the same way an editor and the emitted
 * `.d.ts` see it.
 */

/**
 * The Kortix message id format and its clock arithmetic. They are current, not
 * deprecated: the pi harness (`apps/kortix-sandbox-agent-server/src/harness/pi/message-id.ts`)
 * mints its reply ids with them and apps/api places prompts with them.
 */
const MESSAGE_ID_EXPORTS = [
  'mintWireMessageId',
  'WIRE_MESSAGE_ID',
  'WIRE_ID_TIME_SCALE',
  'WIRE_ID_TIME_MASK',
  'WIRE_ID_CLOCK_TOLERANCE',
  'WIRE_ID_BACKDATE_MS',
  'wireIdClock',
  'wireIdClockAt',
  'wireIdClockDelta',
  'maxWireIdClock',
  'isWireIdAheadOf',
  'newestWireIdClock',
  'mintWireMessageIdAbove',
  'MintWireMessageIdAboveInput',
  'MintedWireMessageId',
];

/** The sandbox daemon serves none of `/kortix/tasks|tickets|projects|services`: every call answers 404. */
const functionNames = (module: Record<string, unknown>) =>
  Object.keys(module).filter((name) => typeof module[name] === 'function');
const KORTIX_MASTER_EXPORTS = [...functionNames(kortixMaster), ...functionNames(kortixMasterHooks)];

/**
 * Removed in the session-log major (P8.4): the v1 transcript family. The API serves no
 * `GET …/sessions/:sid/transcript` and no `/v1/public/session-shares/**`; the session log
 * (`getSessionLogPage`, `GET …/log`) replaced both. `packages/sdk/CHANGELOG.md` names each
 * removed name with its replacement. Each entry is checked against the public entry points
 * below: a name that comes back fails this file.
 */
const REMOVED_V1_TRANSCRIPT_EXPORTS = [
  // The v1 transcript reads and their types (`GET …/transcript`).
  'getSessionTranscript',
  'getSessionTranscriptSync',
  'SessionTranscript',
  'SessionTranscriptMessage',
  'SessionTranscriptToolCall',
  'SessionTranscriptSource',
  'SessionTranscriptSyncEnvelope',
  'SessionTranscriptSyncMessage',
  // The device's v1 saved copy.
  'isPaintableSavedCopy',
  'savedCopyEmptyRoot',
  // The runtime's v1 messages.
  'loadSessionTranscriptMessages',
  // Public transcript sharing (KRTX-2358).
  'findActiveTranscriptShare',
  'getPublicSessionShare',
  'getPublicSessionShareMessages',
  'PublicSessionShareError',
  'PublicSessionShareMeta',
  'PublicSessionTranscript',
  'PublicSessionTranscriptMessage',
  'PublicSessionTranscriptToolCall',
  // The retired IndexedDB transcript mirror (`./internal/idb-sync-cache`).
  'saveSessionToIDB',
  'flushIDBWrites',
  'loadSessionFromIDB',
  'loadAllSessionIdsFromIDB',
  'pruneIDBCache',
];

/**
 * Removed with Pipedream (2026-12-04): the API serves no Pipedream catalogue
 * route and no Pipedream connect. The two connection functions that were misnamed
 * after Pipedream (they serve every managed and MCP account) are `connectionConnect`
 * and `connectionFinalize`. A name that comes back fails this file.
 */
const REMOVED_PIPEDREAM_EXPORTS = [
  'listPipedreamApps',
  'listPipedreamSections',
  'pipedreamConnect',
  'pipedreamFinalize',
  'pipedreamConnectConnection',
  'pipedreamFinalizeConnection',
  'PipedreamApp',
  'PipedreamCatalogPage',
  'PipedreamCatalogQuery',
  'PipedreamCategory',
  'PipedreamSection',
];

/** The marketplace was removed (2026-11-20): every `/v1/marketplace/**` route
 *  and `POST /workspaces/:id/marketplace/install-session` answer
 *  `410 ENDPOINT_RETIRED`. The client names stay exported until the next major. */
const MARKETPLACE_EXPORTS = [
  'listMarketplaceCatalogItems',
  'getMarketplaceCatalogItem',
  'getMarketplaceCatalogItemFile',
  'listMarketplaces',
  'listFeaturedMarketplaces',
  'listMarketplaceSources',
  'addMarketplaceSource',
  'removeMarketplaceSource',
  'createMarketplaceInstallSession',
  'listPublicMarketplaceItems',
  'listPublicMarketplaces',
  'getPublicMarketplaceItem',
  'getPublicMarketplaceItemFile',
  'MarketplaceCatalogItem',
  'MarketplaceCatalogStatus',
  'MarketplaceItemsResponse',
  'ListMarketplaceItemsOptions',
  'MarketplaceEntry',
  'MarketplacesResponse',
  'FeaturedMarketplacesResponse',
  'MarketplaceItemFile',
  'MarketplaceSource',
  'MarketplaceSourcesResponse',
  'AddMarketplaceSourceInput',
  'AddMarketplaceSourceResponse',
  'PublicMarketplaceQuery',
];

/** The workspace calendar was removed (2026-12-04): every
 *  `/v1/workspaces/:id/calendar*` route answers `410 ENDPOINT_RETIRED`. The
 *  client names and hooks stay exported until the next major. */
const CALENDAR_EXPORTS = [
  'listWorkspaceCalendarItems',
  'getWorkspaceCalendarItem',
  'createWorkspaceCalendarItem',
  'updateWorkspaceCalendarItem',
  'deleteWorkspaceCalendarItem',
  'addWorkspaceCalendarComment',
  'listWorkspaceCalendarPeople',
  'useWorkspaceCalendarItems',
  'useWorkspaceCalendarItem',
  'useWorkspaceCalendarPeople',
  'useWorkspaceCalendarActions',
  'CalendarItemStatus',
  'CalendarAuthor',
  'CalendarParticipant',
  'CalendarItem',
  'CalendarComment',
  'CalendarParticipantInput',
  'CalendarPerson',
  'CalendarPeople',
  'CalendarListQuery',
  'CreateCalendarItemInput',
  'UpdateCalendarItemInput',
];

/**
 * The workspace rename (PR #11857): each older `Project*` / `Account*` name
 * that has an exact `Workspace*` equivalent carries `@deprecated` naming the
 * replacement. Compatibility is PERMANENT: these names are never removed, so
 * the tag says `Kept permanently.` and never `Removed in the next major.`.
 * A name with no exact equivalent (the IAM functions, until the one
 * workspace scope lands) is not deprecated. Every project-named export is
 * covered by `workspace-names.test.ts`.
 */
const WORKSPACE_EQUIVALENTS: Record<string, string> = {
  updateProject: 'updateWorkspace',
  updateAccountName: 'updateWorkspace',
  listAccountMembers: 'listWorkspaceMembers',
  inviteAccountMember: 'inviteWorkspaceMember',
  removeAccountMember: 'removeWorkspaceMember',
  updateAccountMemberRole: 'updateWorkspaceMemberRole',
  listAccountInvites: 'listWorkspaceInvites',
  cancelAccountInvite: 'cancelWorkspaceInvite',
  resendAccountInvite: 'resendWorkspaceInvite',
  leaveAccount: 'leaveWorkspace',
  listAccountTokens: 'listWorkspaceTokens',
  revokeAccountToken: 'revokeWorkspaceToken',
};

/**
 * Bots v1 (Bots = Agents, 2026-12-09) retired the v0 Bot routes with no v1
 * equivalent: archive, unarchive, inbox, channels, members and iMessage
 * answer `410 bot_route_retired`. The client names and hooks stay exported,
 * unchanged, permanently.
 */
const BOT_V0_RETIRED_EXPORTS = [
  'archiveBot',
  'unarchiveBot',
  'listBotInbox',
  'resolveBotInboxItem',
  'listBotChannels',
  'addBotChannel',
  'removeBotChannel',
  'listBotMembers',
  'addBotMember',
  'removeBotMember',
  'createBotImessagePairing',
  'listBotImessageHandles',
  'removeBotImessageHandle',
  'useArchiveBot',
  'useUnarchiveBot',
  'useBotInbox',
  'useResolveBotInboxItem',
  'useBotChannels',
  'useAddBotChannel',
  'useRemoveBotChannel',
  'useBotMembers',
  'useAddBotMember',
  'useRemoveBotMember',
  'useBotImessageHandles',
  'useCreateBotImessagePairing',
  'useRemoveBotImessageHandle',
];

/** The channels of `kortix_v2_ux` were removed (2026-12-16). The client names and hooks stay exported permanently. */
const BOARD_CHANNEL_EXPORTS = [
  'listBoardChannels',
  'createBoardChannel',
  'getBoardChannel',
  'updateBoardChannel',
  'listBoardChannelMessages',
  'postBoardChannelMessage',
  'listBoardChannelWorkers',
  'useBoardChannels',
  'useBoardChannel',
  'useCreateBoardChannel',
  'useUpdateBoardChannel',
  'useBoardChannelMessages',
  'usePostBoardChannelMessage',
  'useBoardChannelWorkers',
];

/** The Bots v1 surface is current. */
const BOT_V1_CURRENT_EXPORTS = [
  'listBots',
  'getBot',
  'createBot',
  'updateBot',
  'deleteBot',
  'openBotChat',
  'listBotRuns',
  'markBotRead',
  'listAllBotRuns',
  'getNeedsYou',
  'useBots',
  'useBot',
  'useBotChat',
  'useBotRuns',
  'useCreateBot',
  'useUpdateBot',
  'useDeleteBot',
  'useMarkBotRead',
  'useAllBotRuns',
  'useNeedsYou',
];

const KEPT_PERMANENTLY = /Kept permanently\./;

const ENTRIES = ['index.ts', 'react/index.ts', 'internal/idb-sync-cache.ts'];
const program = ts.createProgram(ENTRIES.map((entry) => join(import.meta.dir, entry)), {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  jsx: ts.JsxEmit.ReactJSX,
  skipLibCheck: true,
  noEmit: true,
});
const checker = program.getTypeChecker();

function exportedSymbols(entry: string): Map<string, ts.Symbol> {
  const file = program.getSourceFile(join(import.meta.dir, entry));
  if (!file) throw new Error(`${entry} is not in the program`);
  const moduleSymbol = checker.getSymbolAtLocation(file);
  if (!moduleSymbol) throw new Error(`${entry} has no module symbol`);
  return new Map(checker.getExportsOfModule(moduleSymbol).map((symbol) => [symbol.getName(), symbol]));
}

const surface = new Map(ENTRIES.flatMap((entry) => [...exportedSymbols(entry)]));

function deprecatedTag(exported: ts.Symbol): ts.JSDocTagInfo | undefined {
  const symbol = exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported;
  return symbol.getJsDocTags(checker).find((tag) => tag.name === 'deprecated');
}

function isDeprecated(name: string): boolean {
  const exported = surface.get(name);
  if (!exported) throw new Error(`${name} is not exported from ${ENTRIES.join(', ')}`);
  return deprecatedTag(exported) !== undefined;
}

/** The `@deprecated` text of a public name; '' when it has no tag. */
function deprecation(name: string): string {
  const exported = surface.get(name);
  if (!exported) throw new Error(`${name} is not exported from ${ENTRIES.join(', ')}`);
  return ts.displayPartsToString(deprecatedTag(exported)?.text ?? []);
}

const REMOVED_IN_NEXT_MAJOR = /Removed in the next major\./;

describe('deprecated exports', () => {
  test('the kortix-master sweep is not empty', () => {
    expect(KORTIX_MASTER_EXPORTS.length).toBeGreaterThan(100);
  });

  test.each(KORTIX_MASTER_EXPORTS)('%s is @deprecated', (name) => {
    expect(isDeprecated(name)).toBe(true);
  });

  test.each(REMOVED_V1_TRANSCRIPT_EXPORTS)('%s is not exported (removed with the v1 transcript)', (name) => {
    expect(surface.has(name)).toBe(false);
  });

  test.each(REMOVED_PIPEDREAM_EXPORTS)('%s is not exported (removed with Pipedream)', (name) => {
    expect(surface.has(name)).toBe(false);
  });

  test.each(['connectionConnect', 'connectionFinalize'])('%s, the connection sign-in name, is current', (name) => {
    expect(isDeprecated(name)).toBe(false);
  });

  test.each(BOT_V0_RETIRED_EXPORTS)('%s is @deprecated (Bots v1 retired its route) and kept permanently', (name) => {
    const text = deprecation(name);
    expect(text).toContain('Bots v1 retired this route (410 bot_route_retired)');
    expect(text).toMatch(KEPT_PERMANENTLY);
    expect(text).not.toMatch(REMOVED_IN_NEXT_MAJOR);
  });

  test.each(BOARD_CHANNEL_EXPORTS)('%s is @deprecated (channels were removed) and kept permanently', (name) => {
    const text = deprecation(name);
    expect(text).toContain('Channels were removed');
    expect(text).toMatch(KEPT_PERMANENTLY);
  });

  test('useAddBotMemoryNote is @deprecated (a v1 Bot keeps its memory in its Drive folder) and kept permanently', () => {
    const text = deprecation('useAddBotMemoryNote');
    expect(text).toContain('drive_path');
    expect(text).toMatch(KEPT_PERMANENTLY);
  });

  test.each(BOT_V1_CURRENT_EXPORTS)('%s, a Bots v1 name, is current', (name) => {
    expect(isDeprecated(name)).toBe(false);
  });

  test.each(MARKETPLACE_EXPORTS)(
    '%s is @deprecated (the marketplace was removed) and removed in the next major',
    (name) => {
      const text = deprecation(name);
      expect(text).toContain('marketplace was removed');
      expect(text).toMatch(REMOVED_IN_NEXT_MAJOR);
    },
  );

  test.each(CALENDAR_EXPORTS)(
    '%s is @deprecated (the calendar was removed) and removed in the next major',
    (name) => {
      const text = deprecation(name);
      expect(text).toContain('calendar was removed');
      expect(text).toMatch(REMOVED_IN_NEXT_MAJOR);
    },
  );

  test.each(Object.entries(WORKSPACE_EQUIVALENTS))(
    '%s is @deprecated in favour of %s and kept permanently',
    (name, replacement) => {
      const text = deprecation(name);
      expect(text).toContain(`\`${replacement}`);
      expect(text).toMatch(KEPT_PERMANENTLY);
      expect(text).not.toMatch(REMOVED_IN_NEXT_MAJOR);
    },
  );

  test.each([...new Set(Object.values(WORKSPACE_EQUIVALENTS))])('%s, the workspace name, is current', (name) => {
    expect(isDeprecated(name)).toBe(false);
  });

  // createAccountToken mints a PERSONAL key (acts as the person in every
  // workspace); createWorkspaceToken mints a key bound to one workspace.
  // Different reach: not an equivalent.
  // The project names (getProject, listProjectsForAccount, …) are covered by
  // workspace-names.test.ts since the Naming stage (2026-11-06): each has a
  // workspace twin or a named replacement.
  test.each(['KortixAccount', 'listAccounts', 'createAccountToken'])(
    '%s has no exact workspace equivalent and stays current',
    (name) => {
      expect(isDeprecated(name)).toBe(false);
    },
  );

  test.each(MESSAGE_ID_EXPORTS)('%s stays current (the Kortix message id format)', (name) => {
    expect(isDeprecated(name)).toBe(false);
  });

  // Daytona was removed (2026-12-06): Platinum is the only sandbox provider.
  // The names stay exported, because historical rows and older APIs can still
  // carry the Daytona values.
  test('SANDBOX_STATE_CHANGE_IN_PROGRESS_CODE is @deprecated (Daytona was removed) and kept permanently', () => {
    const text = deprecation('SANDBOX_STATE_CHANGE_IN_PROGRESS_CODE');
    expect(text).toContain('Daytona');
    expect(text).toMatch(KEPT_PERMANENTLY);
  });

  test('SandboxTemplate.daytona_state is @deprecated for provider_state and kept permanently', () => {
    expect(propertyDeprecation('SandboxTemplate', 'daytona_state')).toContain('`provider_state`');
    expect(propertyDeprecation('SandboxTemplate', 'daytona_state')).toMatch(KEPT_PERMANENTLY);
    expect(propertyDeprecation('SandboxTemplate', 'provider_state')).toBe('');
  });
});

/** The `@deprecated` text of one property of a public interface; '' when it has no tag. */
function propertyDeprecation(typeName: string, property: string): string {
  const exported = surface.get(typeName);
  if (!exported) throw new Error(`${typeName} is not exported from ${ENTRIES.join(', ')}`);
  const symbol = exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported;
  const member = checker.getDeclaredTypeOfSymbol(symbol).getProperty(property);
  if (!member) throw new Error(`${typeName} has no property ${property}`);
  const tag = member.getJsDocTags(checker).find((t) => t.name === 'deprecated');
  return ts.displayPartsToString(tag?.text ?? []);
}
