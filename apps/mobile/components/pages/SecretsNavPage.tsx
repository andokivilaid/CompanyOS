/**
 * SecretsNavPage — the project's secrets (web parity:
 * customize/sections/secrets-view). Each KEY has a shared (project-wide) value
 * that managers control and an optional per-member personal override. Values
 * are write-only — never returned by the API; "is set" is conveyed via text.
 *
 * Mobile branding: PageHeader + PageContent chrome, bottom sheets for add /
 * detail / shared & personal value forms, design-system typography + colors.
 */

import React, { memo, useCallback, useMemo, useState } from 'react';
import { View } from 'react-native';
import { useColorScheme } from 'nativewind';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type { BottomSheetModal } from '@gorhom/bottom-sheet';
import Animated from 'react-native-reanimated';

import { SheetScrollView } from '@/components/kortix/sheet-parts';
import {
  UserIcon as User,
  UsersIcon as Users,
  CaretRightIcon as ChevronRight,
  ShieldWarningIcon as ShieldAlert,
  PlusIcon,
} from '@/lib/icons';
import { Text } from '@/components/ui/text';
import { PageHeader } from '@/components/kortix/page-header';
import { PageContent } from '@/components/kortix/page-content';
import { SearchListHeader } from '@/components/kortix/search-list-header';
import { BottomSearchBar, useBottomSearchInset, usesBottomSearch } from '@/components/kortix/bottom-search-bar';
import { filterByQuery, noResultsLabel } from '@/lib/ui/search-filter';
import { Label } from '@/components/ui/label';
import { Button } from '@/components/ui/button';
import { SheetTextInput } from '@/components/kortix/SheetInput';
import { POP_IN, PUSH_IN, SheetBackButton } from '@/components/kortix/sheet-push';
import { Icon } from '@/components/ui/icon';
import { PageList } from '@/components/kortix/page-list';
import { SettingsGroup, SettingsGroupItem, SettingsRow } from '@/components/kortix/settings-list';
import { THEME } from '@/lib/utils/theme';
import {
  useProjectSecrets,
  useUpsertProjectSecret,
  useDeleteProjectSecret,
  useSetPersonalProjectSecret,
  useDeletePersonalProjectSecret,
} from '@/lib/projects/hooks';
import type { ProjectSecret, ConnectorSharing } from '@/lib/projects/projects-client';
import { secretStatusText, secretUndecryptable } from '@/lib/projects/secret-status';
import { haptics } from '@/lib/haptics';
import { KortixBottomSheetModal, SheetTitleRow } from '@/components/kortix/sheet';
import { useConfirmDialog } from '@/components/kortix/confirm-dialog';
import { useToast } from '@/components/kortix/toast-provider';

interface PageTabLike {
  id: string;
  label: string;
}

interface SecretsNavPageProps {
  page: PageTabLike;
  projectId: string;
  /** Pushed as a sub-page of project Settings: Go back in place of the hamburger. */
  onBack?: () => void;
  onOpenDrawer?: () => void;
}

const SECRET_NAME_RE = /^[A-Z_][A-Z0-9_]{0,63}$/;
const sanitizeName = (t: string) => t.toUpperCase().replace(/[^A-Z0-9_]/g, '');

/**
 * `usable_by_me` and `sharing` are legacy per-secret sharing fields the
 * current `ProjectSecret` SDK type no longer declares — its own doc comment
 * says every project member with read access sees every secret now, with no
 * per-secret member/group sharing. Read them defensively rather than widen
 * the SDK contract from this app.
 */
type SecretWithLegacySharing = ProjectSecret & {
  usable_by_me?: boolean;
  sharing?: ConnectorSharing | null;
};

interface Row {
  name: string;
  secret: SecretWithLegacySharing | null;
  required: boolean;
  optional: boolean;
}

function buildRows(
  items: ProjectSecret[],
  required: string[],
  optional: string[],
): Row[] {
  const byName = new Map(items.map((s) => [s.name, s]));
  const used = new Set<string>();
  const rows: Row[] = [];
  for (const name of required) {
    rows.push({ name, secret: byName.get(name) ?? null, required: true, optional: false });
    used.add(name);
  }
  for (const name of optional) {
    if (used.has(name)) continue;
    rows.push({ name, secret: byName.get(name) ?? null, required: false, optional: true });
    used.add(name);
  }
  for (const s of items) {
    if (used.has(s.name)) continue;
    rows.push({ name: s.name, secret: s, required: false, optional: false });
  }
  return rows;
}

function sharingScopeLabel(sharing: ConnectorSharing | null | undefined): string | null {
  if (!sharing || sharing.mode === 'project') return null;
  if (sharing.mode === 'private') return 'Owner only';
  return 'Select members';
}

// ─── Shared value form ────────────────────────────────────────────────────────

function SharedSecretForm({
  projectId,
  initialName,
  nameEditable,
  configured,
  onClose,
  pushed,
}: {
  projectId: string;
  initialName: string;
  nameEditable: boolean;
  configured: boolean;
  onClose: () => void;
  /** Shown inside the detail sheet: Back takes the close button's slot. */
  pushed?: boolean;
}) {
  const insets = useSafeAreaInsets();
  const upsert = useUpsertProjectSecret(projectId);
  const toast = useToast();

  const [name, setName] = useState(initialName);
  const [value, setValue] = useState('');

  const nameValid = SECRET_NAME_RE.test(name) && !name.startsWith('KORTIX_');
  const requiresValue = !configured;
  const canSave =
    nameValid && (!requiresValue || value.trim().length > 0) && !upsert.isPending;

  const handleSave = () => {
    if (!canSave) return;
    haptics.tap();
    upsert.mutate(
      { name, ...(value.trim() ? { value } : {}) },
      {
        onSuccess: onClose,
        onError: (err: any) => toast.error('Unable to save the secret', { description: err?.message || 'Try again.' }),
      },
    );
  };

  return (
    <View className="flex-1">
      <SheetTitleRow
        title={nameEditable ? 'Add a secret' : configured ? 'Edit shared value' : 'Set shared value'}
        onClose={() => {
          haptics.tap();
          onClose();
        }}
        leading={
          pushed ? (
            <SheetBackButton
              onPress={() => {
                haptics.tap();
                onClose();
              }}
            />
          ) : undefined
        }
      />

      <SheetScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 4, paddingBottom: 16, gap: 8 }}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled">
        <Label>Name</Label>
        <SheetTextInput
          mono
          value={name}
          onChangeText={(t) => setName(sanitizeName(t))}
          editable={nameEditable}
          placeholder="STRIPE_API_KEY"
          autoCapitalize="characters"
          autoCorrect={false}
          accessibilityLabel="Secret name"
        />
        {nameEditable && name.length > 0 && !nameValid ? (
          <Text variant="small" className="mb-2 leading-5 text-destructive">
            Use A–Z, 0–9 and _, starting with a letter. KORTIX_ is reserved.
          </Text>
        ) : null}

        <Label>{configured ? 'New value' : 'Value'}</Label>
        <SheetTextInput
          value={value}
          onChangeText={setValue}
          placeholder={configured ? 'Leave blank to keep current' : 'Paste the secret value…'}
          secureTextEntry
          autoCapitalize="none"
          autoCorrect={false}
          accessibilityLabel={configured ? 'New secret value' : 'Secret value'}
        />
        <Text variant="muted">Encrypted at rest and never shown again.</Text>
      </SheetScrollView>

      {/* Pinned under the form: always reachable above the keyboard. */}
      <View className="px-4 pt-3" style={{ paddingBottom: insets.bottom + 16 }}>
        <Button size="lg" className="rounded-full" onPress={handleSave} disabled={!canSave}>
          <Text>{upsert.isPending ? 'Saving…' : 'Save shared value'}</Text>
        </Button>
      </View>
    </View>
  );
}

// ─── Personal value form ──────────────────────────────────────────────────────

function PersonalSecretForm({
  projectId,
  initialName,
  nameEditable,
  onClose,
  pushed,
}: {
  projectId: string;
  initialName: string;
  nameEditable: boolean;
  onClose: () => void;
  /** Shown inside the detail sheet: Back takes the close button's slot. */
  pushed?: boolean;
}) {
  const insets = useSafeAreaInsets();
  const setPersonal = useSetPersonalProjectSecret(projectId);
  const toast = useToast();

  const [name, setName] = useState(initialName);
  const [value, setValue] = useState('');

  const nameValid = SECRET_NAME_RE.test(name) && !name.startsWith('KORTIX_');
  const canSave = nameValid && value.trim().length > 0 && !setPersonal.isPending;

  const handleSave = () => {
    if (!canSave) return;
    haptics.tap();
    setPersonal.mutate(
      { name, value, active: true },
      {
        onSuccess: onClose,
        onError: (err: any) => toast.error('Unable to save your value', { description: err?.message || 'Try again.' }),
      },
    );
  };

  return (
    <View className="flex-1">
      <SheetTitleRow
        title={nameEditable ? 'Add your value' : 'Your value'}
        onClose={() => {
          haptics.tap();
          onClose();
        }}
        leading={
          pushed ? (
            <SheetBackButton
              onPress={() => {
                haptics.tap();
                onClose();
              }}
            />
          ) : undefined
        }
      />

      <SheetScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 4, paddingBottom: 16, gap: 8 }}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled">
        <Label>Name</Label>
        <SheetTextInput
          mono
          value={name}
          onChangeText={(t) => setName(sanitizeName(t))}
          editable={nameEditable}
          placeholder="STRIPE_API_KEY"
          autoCapitalize="characters"
          autoCorrect={false}
          accessibilityLabel="Secret name"
        />

        <Label>Your value</Label>
        <SheetTextInput
          value={value}
          onChangeText={setValue}
          placeholder="Paste your value…"
          secureTextEntry
          autoCapitalize="none"
          autoCorrect={false}
          accessibilityLabel="Your secret value"
        />
        <Text variant="muted">
          Only used in your own sessions. Other members never see it.
        </Text>
      </SheetScrollView>

      {/* Pinned under the form: always reachable above the keyboard. */}
      <View className="px-4 pt-3" style={{ paddingBottom: insets.bottom + 16 }}>
        <Button size="lg" className="rounded-full" onPress={handleSave} disabled={!canSave}>
          <Text>{setPersonal.isPending ? 'Saving…' : 'Use my own value'}</Text>
        </Button>
      </View>
    </View>
  );
}

// ─── Secret detail sheet (status · source · actions) ──────────────────────────

function SecretDetailSheet({
  projectId,
  row,
  canManage,
  onClose,
  backRef,
}: {
  projectId: string;
  row: Row;
  canManage: boolean;
  onClose: () => void;
  backRef?: React.MutableRefObject<(() => boolean) | null>;
}) {
  const insets = useSafeAreaInsets();
  const [view, setView] = useState<'detail' | 'shared' | 'personal'>('detail');
  // The detail slides back in only after a form was open, never on first open.
  const [returning, setReturning] = useState(false);
  const back = useCallback(() => {
    setReturning(true);
    setView('detail');
  }, []);
  React.useEffect(() => {
    if (!backRef) return;
    backRef.current = () => {
      if (view === 'detail') return false;
      haptics.tap();
      back();
      return true;
    };
    return () => {
      backRef.current = null;
    };
  }, [backRef, view, back]);
  const setPersonal = useSetPersonalProjectSecret(projectId);
  const deletePersonal = useDeletePersonalProjectSecret(projectId);
  const deleteShared = useDeleteProjectSecret(projectId);
  const toast = useToast();
  const { confirm, dialog: confirmDialog } = useConfirmDialog();

  const s = row.secret;

  const canManageShared = canManage || !!s?.can_manage_shared;
  const sharedSelectable = !!s?.configured && !!s?.usable_by_me;
  const mineActive = s?.effective_source === 'mine';
  const scope = sharingScopeLabel(s?.sharing);

  const switchError = (e: any) => {
    haptics.warning();
    toast.error('Unable to switch secret', { description: e?.message || 'Try again.' });
  };
  const chooseShared = () => {
    if (!sharedSelectable || setPersonal.isPending) return;
    if (s?.mine && s.effective_source !== 'shared') {
      haptics.selection();
      setPersonal.mutate({ name: row.name, active: false }, { onError: switchError });
    }
  };
  const chooseMine = () => {
    if (setPersonal.isPending) return;
    if (s?.mine) {
      haptics.selection();
      if (!mineActive) setPersonal.mutate({ name: row.name, active: true }, { onError: switchError });
    } else {
      setView('personal');
    }
  };

  const confirmRemovePersonal = () => {
    confirm({
      title: `Remove your value for “${row.name}”?`,
      confirmLabel: 'Remove',
      destructive: true,
      onConfirm: () => {
        haptics.medium();
        deletePersonal.mutate(row.name, {
          onError: (e: any) => toast.error('Unable to remove your value', { description: e?.message || 'Try again.' }),
        });
      },
    });
  };
  const confirmDeleteShared = () => {
    confirm({
      title: `Delete the shared value for “${row.name}”?`,
      description: "Members' own values stay.",
      confirmLabel: 'Delete',
      destructive: true,
      onConfirm: () => {
        haptics.medium();
        deleteShared.mutate(row.name, {
          onError: (e: any) => toast.error('Unable to delete the shared value', { description: e?.message || 'Try again.' }),
        });
      },
    });
  };

  // A value form pushes in over the detail, the activity sheet's motion
  // (`sheet-push`): in from the right, and the detail back in from the left.
  if (view !== 'detail') {
    return (
      <Animated.View key={view} entering={PUSH_IN} style={{ flex: 1 }}>
        {view === 'shared' ? (
          <SharedSecretForm
            projectId={projectId}
            initialName={row.name}
            nameEditable={false}
            configured={!!s?.configured}
            onClose={back}
            pushed
          />
        ) : (
          <PersonalSecretForm
            projectId={projectId}
            initialName={row.name}
            nameEditable={false}
            onClose={back}
            pushed
          />
        )}
      </Animated.View>
    );
  }

  return (
    <Animated.View key="detail" entering={returning ? POP_IN : undefined} style={{ flex: 1 }}>
      <SheetTitleRow
        title={row.name}
        onClose={() => {
          haptics.tap();
          onClose();
        }}
      />

      <SheetScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 4, paddingBottom: insets.bottom + 32, gap: 16 }}
        showsVerticalScrollIndicator={false}>
        {/* Which value my sessions use: only when there is a choice to make. */}
        {s?.mine || sharedSelectable ? (
          <SettingsGroup title="Use in my sessions">
            <SettingsRow
              icon={Users}
              label="Shared value"
              checked={s?.effective_source === 'shared'}
              disabled={setPersonal.isPending}
              right={null}
              onPress={sharedSelectable ? chooseShared : undefined}
            />
            <SettingsRow
              icon={User}
              label="My value"
              checked={mineActive}
              disabled={setPersonal.isPending}
              right={null}
              onPress={chooseMine}
            />
          </SettingsGroup>
        ) : null}

        <SettingsGroup title="My value">
          <SettingsRow
            label={s?.mine ? 'Edit my value' : 'Set my value'}
            onPress={() => {
              haptics.tap();
              setView('personal');
            }}
          />
          {s?.mine ? (
            <SettingsRow
              label={deletePersonal.isPending ? 'Removing…' : 'Remove my value'}
              destructive
              right={null}
              onPress={deletePersonal.isPending ? undefined : confirmRemovePersonal}
            />
          ) : null}
        </SettingsGroup>

        {canManageShared ? (
          <SettingsGroup title={scope ? `Shared value · ${scope}` : 'Shared value'}>
            <SettingsRow
              label={s?.configured ? 'Edit shared value' : 'Set shared value'}
              onPress={() => {
                haptics.tap();
                setView('shared');
              }}
            />
            {s?.configured ? (
              <SettingsRow
                label={deleteShared.isPending ? 'Deleting…' : 'Delete shared value'}
                destructive
                right={null}
                onPress={deleteShared.isPending ? undefined : confirmDeleteShared}
              />
            ) : null}
          </SettingsGroup>
        ) : null}
      </SheetScrollView>
      {confirmDialog}
    </Animated.View>
  );
}

// ─── Page ─────────────────────────────────────────────────────────────────────

function ManifestBanner({ status, path, error }: { status?: string; path?: string; error?: string }) {
  if (!status || status === 'loaded') return null;
  const warn = status === 'error';
  const text =
    status === 'missing'
      ? 'No kortix.yaml manifest — declare required env keys to track them here.'
      : error || 'Manifest could not be read.';
  return (
    <View
      className={
        warn
          ? 'mx-4 mt-3 flex-row items-start gap-2.5 rounded-xl bg-kortix-orange/15 p-3'
          : 'mx-4 mt-3 flex-row items-start gap-2.5 rounded-xl bg-secondary p-3'
      }>
      <Icon as={ShieldAlert} size={16} className={warn ? 'mt-0.5 text-kortix-orange' : 'mt-0.5 text-muted-foreground'} />
      <Text variant={warn ? 'small' : 'muted'} className={warn ? 'flex-1 leading-5 text-foreground' : 'flex-1'}>
        {text}
        {path ? ` (${path})` : ''}
      </Text>
    </View>
  );
}

export function SecretsNavPage({
  page,
  projectId,
  onBack,
  onOpenDrawer,
}: SecretsNavPageProps) {
  const { colorScheme } = useColorScheme();
  const isDark = colorScheme === 'dark';
  const [search, setSearch] = useState('');
  const [selectedName, setSelectedName] = useState<string | null>(null);
  const addSheetRef = React.useRef<BottomSheetModal>(null);
  const detailSheetRef = React.useRef<BottomSheetModal>(null);
  const detailBackRef = React.useRef<(() => boolean) | null>(null);
  const handleDetailBackPress = useCallback(() => detailBackRef.current?.() ?? false, []);

  const { data, isPending, isError, error, refetch } = useProjectSecrets(projectId);

  const bgColor = isDark ? THEME.dark.background : THEME.light.background;

  const canAdd = data !== undefined;
  const canManage = !!data?.can_manage;
  const rows = useMemo(
    () => buildRows(data?.items ?? [], data?.required ?? [], data?.optional ?? []),
    [data],
  );
  const filtered = useMemo(() => filterByQuery(rows, search, (r) => [r.name]), [rows, search]);

  const missingRequired = useMemo(
    () => rows.filter((r) => r.required && (r.secret?.effective_source ?? 'none') === 'none').length,
    [rows],
  );

  const selectedRow = useMemo(
    () => rows.find((r) => r.name === selectedName) ?? null,
    [rows, selectedName],
  );

  // iOS: search and New secret sit at the bottom (`BottomSearchBar`); elsewhere
  // the search pill under the header and the header's `+`.
  const bottomSearch = usesBottomSearch();
  const bottomInset = useBottomSearchInset();

  const openRow = useCallback((name: string) => {
    haptics.tap();
    setSelectedName(name);
    detailSheetRef.current?.present();
  }, []);

  return (
    <View style={{ flex: 1, backgroundColor: bgColor }}>
      <PageHeader
        title={page.label}
        onBack={onBack}
        onOpenDrawer={onBack ? undefined : onOpenDrawer}
        onAdd={
          bottomSearch || !canAdd
            ? undefined
            : () => {
                haptics.tap();
                addSheetRef.current?.present();
              }
        }
        addLabel="New secret"
      />

      <PageContent>
        <ManifestBanner status={data?.manifest_status} path={data?.manifest_path} error={data?.manifest_error} />

        {missingRequired > 0 ? (
          <View className="mx-4 mt-3 flex-row items-center gap-2.5 rounded-xl bg-kortix-orange/15 p-3">
            <Icon as={ShieldAlert} size={16} className="text-kortix-orange" />
            <Text variant="small" className="flex-1 leading-5 text-foreground">
              {missingRequired} required {missingRequired === 1 ? 'secret is' : 'secrets are'} not set.
            </Text>
          </View>
        ) : null}

        {bottomSearch ? null : (
          <SearchListHeader
            value={search}
            onChangeText={setSearch}
            placeholder="Search secrets"
          />
        )}

        <PageList<Row>
          isLoading={!!projectId && isPending}
          errorMessage={isError && rows.length === 0 ? ((error as Error)?.message ?? 'Unable to load secrets') : null}
          onRetry={() => void refetch()}
          onRefresh={() => refetch()}
          emptyLabel={filtered.length === 0 ? (rows.length === 0 ? 'No secrets yet' : noResultsLabel(search)) : null}
          // Settings rows in a group (Jay, 2026-09-22), the Agents list's
          // layout; virtualised, one `SettingsGroupItem` per row (COR-155).
          header={<View className="h-1" />}
          bottomInset={bottomSearch ? bottomInset : undefined}
          data={filtered}
          keyExtractor={(row) => row.name}
          renderItem={(row, index) => (
            <View className="px-4">
              <SettingsGroupItem index={index} count={filtered.length}>
                <SecretRow row={row} onOpen={openRow} />
              </SettingsGroupItem>
            </View>
          )}
        />
      </PageContent>

      <BottomSearchBar
        value={search}
        onChangeText={setSearch}
        placeholder="Search secrets"
        action={canAdd ? { label: 'New secret', icon: PlusIcon, onPress: () => addSheetRef.current?.present() } : undefined}
        background={bgColor}
      />

      <KortixBottomSheetModal
        ref={addSheetRef}
        enableDynamicSizing={false}
        keyboardBehavior="interactive"
        keyboardBlurBehavior="restore">
        {canManage ? (
          <SharedSecretForm
            projectId={projectId}
            initialName=""
            nameEditable
            configured={false}
            onClose={() => addSheetRef.current?.dismiss()}
          />
        ) : (
          <PersonalSecretForm
            projectId={projectId}
            initialName=""
            nameEditable
            onClose={() => addSheetRef.current?.dismiss()}
          />
        )}
      </KortixBottomSheetModal>

      <KortixBottomSheetModal
        ref={detailSheetRef}
        enableDynamicSizing={false}
        onBackPress={handleDetailBackPress}
        onDismiss={() => {
          detailBackRef.current = null;
          setSelectedName(null);
        }}
        keyboardBehavior="interactive"
        keyboardBlurBehavior="restore">
        {selectedRow ? (
          <SecretDetailSheet
            projectId={projectId}
            row={selectedRow}
            canManage={canManage}
            backRef={detailBackRef}
            onClose={() => detailSheetRef.current?.dismiss()}
          />
        ) : (
          <View style={{ height: 1 }} />
        )}
      </KortixBottomSheetModal>
    </View>
  );
}

const SecretRow = memo(function SecretRow({
  row,
  onOpen,
}: {
  row: Row;
  onOpen: (name: string) => void;
}) {
  const s = row.secret;
  const scope = sharingScopeLabel(s?.sharing);
  const need = row.required ? 'Required' : row.optional ? 'Optional' : null;
  const handlePress = useCallback(() => onOpen(row.name), [onOpen, row.name]);
  return (
    <SettingsRow
      label={row.name}
      description={[need, secretStatusText(s), scope].filter(Boolean).join(' · ')}
      onPress={handlePress}
      right={
        <View className="flex-row items-center gap-3">
          {/* A required secret with no value: the one state that blocks a run. */}
          {row.required && (s?.effective_source ?? 'none') === 'none' ? (
            <View accessibilityLabel="Not set" className="size-1.5 rounded-full bg-kortix-orange" />
          ) : secretUndecryptable(s) ? (
            // A value the server cannot decrypt blocks a run the same way (KRTX-1719).
            <View accessibilityLabel="Cannot be decrypted" className="size-1.5 rounded-full bg-kortix-orange" />
          ) : null}
          <Icon as={ChevronRight} size={16} className="text-muted-foreground" />
        </View>
      }
    />
  );
});
