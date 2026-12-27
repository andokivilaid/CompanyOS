import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';

import { SettingsPageColumnProvider } from '../../../primitives/settings-section-header';
import { AgentSecretsRows, SecretTableRow, type SecretRow } from './secrets-view';

const unset: SecretRow = {
  identifier: 'EXAMPLE_API_KEY',
  key: 'EXAMPLE_API_KEY',
  requirement: 'optional',
  configured: false,
  system: false,
  readonly: false,
  purpose: null,
  canRotate: false,
  updatedAt: null,
  strategy: 'runtime',
  consumer: 'sandbox',
  deliveryStatus: 'unavailable',
  egressPolicy: null,
  requiresRotation: false,
  deliveryBlockedReason: null,
  sharedWith: [],
  usable: true,
  undecryptable: false,
  mineUndecryptable: false,
};

function renderRow(row: SecretRow, canManage = true): string {
  const noop = () => {};
  return renderToStaticMarkup(
    <table>
      <tbody>
        <SecretTableRow
          row={row}
          canManage={canManage}
          viewerId={null}
          busy={false}
          deletingMine={false}
          onEdit={noop}
          onDelete={noop}
          onDeleteMine={noop}
        />
      </tbody>
    </table>,
  );
}

describe('SecretTableRow: a secret with no value', () => {
  test('shows a Set value button, not the words Not set', () => {
    const out = renderRow(unset);
    expect(out).not.toContain('Not set');
    expect(out).toMatch(/<button[^>]*>Set value<\/button>/);
  });

  test('says who can use it is pending a value instead of a blank cell', () => {
    const out = renderRow(unset);
    expect(out).toContain('—');
    expect(out).toContain('Delivered once a value is set');
  });

  test('a viewer who cannot manage secrets gets no Set value button', () => {
    expect(renderRow(unset, false)).not.toMatch(/>Set value<\/button>/);
  });

  test('a set secret shows no Set value button and no dash', () => {
    const out = renderRow({ ...unset, configured: true, deliveryStatus: 'available' });
    expect(out).not.toMatch(/>Set value<\/button>/);
    expect(out).not.toContain('Delivered once a value is set');
  });
});

describe('SecretTableRow: in the settings page one column', () => {
  test('is a row of the keyline card: Value and Access fold into the identifier, three cells', () => {
    const noop = () => {};
    const out = renderToStaticMarkup(
      <SettingsPageColumnProvider value="max-w-2xl">
        <ul>
            <SecretTableRow
              row={unset}
              canManage
              viewerId={null}
              busy={false}
              deletingMine={false}
              onEdit={noop}
              onDelete={noop}
              onDeleteMine={noop}
            />
        </ul>
      </SettingsPageColumnProvider>,
    );
    // A list item, not a table row: identifier (with its delivery line), Set value on the row's end, the menu.
    expect(out).toMatch(/^<ul><li data-slot="secret-row"/);
    expect(out).not.toMatch(/<t[rd]\b/);
    expect(out.match(/data-slot="secret-cell"/g)).toHaveLength(3);
    expect(out).not.toContain('Not set');
    expect(out).toMatch(/<button[^>]*>Set value<\/button>/);
  });

  test('outside the settings page the row keeps its five cells', () => {
    expect(renderRow(unset).match(/<td\b/g)).toHaveLength(5);
  });
});

describe("SecretTableRow: in one agent's settings", () => {
  const inAgent = (row: SecretRow) => {
    const noop = () => {};
    return renderToStaticMarkup(
      <AgentSecretsRows.Provider value>
        <ul>
          <SecretTableRow
            row={row}
            grantSwitch={() => ({ checked: true, onCheckedChange: noop })}
            canManage
            viewerId={null}
            busy={false}
            deletingMine={false}
            onEdit={noop}
            onDelete={noop}
            onDeleteMine={noop}
          />
        </ul>
      </AgentSecretsRows.Provider>,
    );
  };

  test('is a card row that ends in the switch, after Set value and the menu', () => {
    const out = inAgent(unset);
    expect(out).not.toMatch(/<t[rd]\b/);
    expect(out).toMatch(/>Set value<\/button>/);
    expect(out.indexOf('role="switch"')).toBeGreaterThan(out.indexOf('aria-haspopup="menu"'));
  });

  test('a set secret names who can use it and which agents, under its name', () => {
    const out = inAgent({ ...unset, configured: true, deliveryStatus: 'available', agents: ['kortix'] });
    expect(out).toContain('account-visibility');
    expect(out).toContain('Agents: kortix');
  });
});
