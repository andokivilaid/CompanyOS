/**
 * The list header, a row and its detail through the real German catalog. An
 * English render cannot tell a hardcoded label from a catalog hit, and the
 * i18n audit misses some literals inside conditionals and template strings.
 */
import type { ProjectSession } from '@kortix/sdk';
import { describe, expect, test } from 'bun:test';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import deMessages from '../../../../../apps/web/translations/de.json';
import { TooltipProvider } from '../../primitives/tooltip';
import { IntlTestProvider } from '../../test-utils/intl';

import { SessionDetail } from './session-detail';
import { SessionRow, SessionTableHead } from './session-row';

// Only the namespaces these components read: a missing key then renders as its path.
const MESSAGES = {
  hardcodedUi: { i18nComplete: deMessages.hardcodedUi.i18nComplete },
  workspaceSessions: deMessages.workspaceSessions,
  sidebar: deMessages.sidebar,
  reminders: deMessages.reminders,
  commandPalette: deMessages.commandPalette,
  settings: { git: deMessages.settings.git },
};

const noop = () => {};

const conversation = (id: string, archived_at: number | null) => ({
  id, title: null, parent_id: null, project_id: null, created_at: 1, updated_at: 1, archived_at,
});

const SESSION: ProjectSession = {
  session_id: 's1',
  account_id: 'a1',
  project_id: 'p1',
  branch_name: 'feature-1',
  base_ref: 'dev',
  sandbox_provider: null,
  sandbox_id: null,
  sandbox_url: null,
  runtime_session_id: 'conv-1',
  name: 'Bericht',
  custom_name: null,
  labels: ['alpha'],
  agent_name: null,
  status: 'completed',
  error: null,
  metadata: {},
  runtime_sessions: [conversation('conv-1', null), conversation('conv-2', 1)],
  created_by: 'owner-1',
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
};

function renderGerman(node: ReactNode) {
  return renderToStaticMarkup(
    <IntlTestProvider locale="de" messages={MESSAGES} fallback={false}>
      <TooltipProvider>{node}</TooltipProvider>
    </IntlTestProvider>,
  );
}

const head = (allSelected: boolean) =>
  renderGerman(
    <SessionTableHead
      selectedCount={allSelected ? 1 : 0}
      selectableCount={1}
      allSelected={allSelected}
      onToggleSelectAll={noop}
    />,
  );

const detail = (session: Partial<ProjectSession> = {}, deleted: string | null = null) =>
  renderGerman(
    <SessionDetail
      projectId="p1"
      session={{ ...SESSION, ...session }}
      formatted={{ created: '1', deleted }}
    />,
  );

const terms = (markup: string) => [...markup.matchAll(/<dt[^>]*>([^<]*)<\/dt>/g)].map((m) => m[1]);

describe('session list labels in German', () => {
  test('the detail names the agents a trigger lets read its run, and no row without them', () => {
    const readers = detail({ trigger_readers: { humans: 'none', agents: ['observer'] } });
    expect(terms(readers)).toContain('Agenten mit Lesezugriff');
    expect(readers).toContain('Observer');
    expect(terms(detail({ trigger_readers: null }))).not.toContain('Agenten mit Lesezugriff');
  });

  test('the header names its columns and its select-all checkbox', () => {
    const columns = [...head(false).matchAll(/role="columnheader"[^>]*>([^<]*)</g)].map((m) => m[1]);
    expect(columns).toEqual(['Sitzung', 'Agent', 'Quelle', 'Eigentümer', 'Aktualisiert']);
    expect(head(false)).toContain('aria-label="Alle Sitzungen auswählen"');
    expect(head(true)).toContain('aria-label="Auswahl aufheben"');
  });

  test('the row toggle is one whole sentence, open and closed', () => {
    const row = (open: boolean) =>
      renderGerman(
        <SessionRow
          session={SESSION}
          time={{ relative: '5 minutes', exact: '1' }}
          open={open}
          onToggleOpen={noop}
          hasSelection={false}
          selected={false}
          onToggleSelect={noop}
          restarting={false}
          stopping={false}
          actions={{
            onRename: noop, onEditLabels: noop, onShare: noop, onDelete: noop,
            onRestart: noop, onStop: noop, onPin: noop, onArchive: noop,
          }}
        >
          {null}
        </SessionRow>,
      );
    expect(row(false)).toContain('aria-label="Details zu Bericht anzeigen"');
    expect(row(true)).toContain('aria-label="Details zu Bericht ausblenden"');
    expect(row(false)).toContain('aria-label="Letzte Aktivität: 5 Min.">5 Min.</time>');
    // The fixture's last activity is epoch + 1 ms.
    expect(row(false)).toContain('dateTime="1970-01-01T00:00:00.001Z"');
  });

  test('the detail names every field, its copy buttons and the archived count', () => {
    const markup = detail();
    expect(terms(markup)).toEqual([
      'Agent', 'Eigentümer', 'Quelle', 'Zugriff', 'Erstellt', 'Sitzungs-ID', 'Unterhaltungs-ID',
      'Eigentümer-ID', 'Branch', 'Basis-Branch', 'Unterhaltungen', 'Labels',
    ]);
    expect(markup).toContain('>Standard<');
    expect(markup).toContain('aria-label="Sitzungs-ID kopieren"');
    expect(markup).toContain('>2 · 1 archiviert<');
  });

  test('a session with no archived conversation shows the plain count', () => {
    const markup = detail({ runtime_sessions: [conversation('conv-1', null)] });
    expect(markup).toContain('>1</span>');
    expect(markup).not.toContain('archiviert');
  });

  test('a deleted session names who deleted it', () => {
    const markup = detail({ deleted_at: '2026-01-01T00:00:00Z', deleted_by: 'Ada' }, '1. Jan.');
    expect(markup).toContain('Gelöscht 1. Jan. von Ada. ');
  });
});
