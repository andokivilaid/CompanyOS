/**
 * OpenCRSheet — open a change request: pick the "from" and "into" versions,
 * preview the diff size, add a title and an optional description. The
 * Review page's `+` opens it (`ReviewPage`).
 */

import { memo, useCallback, useEffect, useMemo, useState } from 'react';
import { FlatList, Pressable, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { SheetScrollView } from '@/components/kortix/sheet-parts';
import { SheetTextInput } from '@/components/kortix/SheetInput';
import { KortixLoader } from '@/components/kortix/kortix-loader';
import { SettingsGroup, SettingsRow } from '@/components/kortix/settings-list';
import { SheetTitleRow } from '@/components/kortix/sheet';
import { useToast } from '@/components/kortix/toast-provider';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Label } from '@/components/ui/label';
import { Text } from '@/components/ui/text';
import { GitBranchIcon as GitBranch, GitDiffIcon as GitCompare } from '@/lib/icons';
import { MONO_FONT_FAMILY } from '@/lib/utils/mono-font';
import { useOpenChangeRequest, useProjectBranches, useVersionDiff } from '@/lib/projects/hooks';
import type { ProjectBranch } from '@/lib/projects/projects-client';
import { haptics } from '@/lib/haptics';
import { shortRef } from '@/lib/review/review-detail';

const BranchPillItem = memo(function BranchPillItem({
  branch,
  selected,
  onSelect,
}: {
  branch: ProjectBranch;
  selected: boolean;
  onSelect: (name: string) => void;
}) {
  const label = shortRef(branch.name);
  const handlePress = useCallback(() => {
    haptics.selection();
    onSelect(branch.name);
  }, [onSelect, branch.name]);
  return (
    <Pressable
      onPress={handlePress}
      hitSlop={8}
      accessibilityRole="button"
      accessibilityLabel={branch.is_default ? `${label}, default` : label}
      accessibilityState={{ selected }}
      className={
        selected
          ? 'flex-row items-center gap-1.5 rounded-full bg-primary px-3 py-2'
          : 'flex-row items-center gap-1.5 rounded-full bg-secondary px-3 py-2 active:bg-accent'
      }>
      <Icon
        as={GitBranch}
        size={14}
        className={selected ? 'text-primary-foreground' : 'text-muted-foreground'}
      />
      <Text
        variant="small"
        className={selected ? 'leading-5 text-primary-foreground' : 'leading-5 text-foreground'}
        style={{ fontFamily: MONO_FONT_FAMILY }}>
        {label}
      </Text>
      {branch.is_default ? (
        <Text
          variant="muted"
          className={selected ? 'text-xs text-primary-foreground' : 'text-xs'}>
          default
        </Text>
      ) : null}
    </Pressable>
  );
});

const branchKey = (b: ProjectBranch) => b.name;

function BranchPills({
  options,
  value,
  onSelect,
}: {
  options: ProjectBranch[];
  value: string | null;
  onSelect: (name: string) => void;
}) {
  const renderBranch = useCallback(
    ({ item }: { item: ProjectBranch }) => (
      <BranchPillItem branch={item} selected={value === item.name} onSelect={onSelect} />
    ),
    [value, onSelect],
  );
  if (options.length === 0) {
    return <Text variant="muted">No other versions.</Text>;
  }
  return (
    <FlatList
      horizontal
      data={options}
      keyExtractor={branchKey}
      renderItem={renderBranch}
      showsHorizontalScrollIndicator={false}
      contentContainerStyle={{ gap: 8, paddingVertical: 2 }}
      keyboardShouldPersistTaps="handled"
    />
  );
}

export function OpenCRSheet({
  projectId,
  onClose,
  onCreated,
  isDark,
}: {
  projectId: string;
  onClose: () => void;
  onCreated: (crId: string, number: number) => void;
  isDark: boolean;
}) {
  const insets = useSafeAreaInsets();
  const branchesQuery = useProjectBranches(projectId, true);
  const createMut = useOpenChangeRequest(projectId);
  const toast = useToast();

  const defaultBranch = branchesQuery.data?.default_branch ?? '';
  const allBranches = branchesQuery.data?.branches ?? [];
  const headOptions = useMemo(() => allBranches.filter((b) => !b.is_default), [allBranches]);

  const [headRef, setHeadRef] = useState<string | null>(null);
  const [baseRef, setBaseRef] = useState<string | null>(null);
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');

  useEffect(() => {
    if (!baseRef && defaultBranch) {
      setBaseRef(defaultBranch);
    }
  }, [defaultBranch, baseRef]);

  const vdiff = useVersionDiff(
    projectId,
    headRef ?? '',
    baseRef ?? '',
    !!headRef && !!baseRef && headRef !== baseRef,
  );
  const preview = vdiff.data;
  const hasChanges = !!preview && !preview.is_same_ref && !preview.is_up_to_date && preview.files_changed > 0;
  const canSubmit =
    title.trim().length > 0 &&
    !!headRef &&
    !!baseRef &&
    headRef !== baseRef &&
    !vdiff.isPending &&
    !vdiff.isError &&
    hasChanges &&
    !createMut.isPending;

  const submit = () => {
    if (!canSubmit || !headRef || !baseRef) return;
    haptics.tap();
    createMut.mutate(
      { title: title.trim(), description: description.trim() || undefined, head_ref: headRef, base_ref: baseRef },
      {
        onSuccess: (cr) => {
          haptics.success();
          onCreated(cr.cr_id, cr.number);
        },
        onError: (e: unknown) =>
          toast.error(e instanceof Error && e.message ? e.message : 'Could not open change request.'),
      },
    );
  };

  return (
    <View className="flex-1">
      <SheetTitleRow
        title="Open a change request"
        onClose={() => {
          haptics.tap();
          onClose();
        }}
      />

      <SheetScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 4, paddingBottom: 16, gap: 16 }}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled">
        {branchesQuery.isPending ? (
          <View className="items-center py-10">
            <KortixLoader size="small" />
          </View>
        ) : branchesQuery.isError && !branchesQuery.data ? (
          <View className="items-center gap-3 py-8">
            <Text variant="muted" className="text-center">
              The versions did not load.
            </Text>
            <Button
              variant="secondary"
              size="sm"
              className="rounded-full"
              onPress={() => {
                haptics.tap();
                void branchesQuery.refetch();
              }}>
              <Text>Try again</Text>
            </Button>
          </View>
        ) : headOptions.length === 0 ? (
          <View className="items-center gap-2 py-8">
            <Icon as={GitCompare} size={24} className="text-muted-foreground" />
            <Text variant="muted" className="text-center">
              No other versions to propose. Start a session to make changes first.
            </Text>
          </View>
        ) : (
          <>
            <View className="gap-2">
              <Label>From version</Label>
              <BranchPills options={headOptions} value={headRef} onSelect={setHeadRef} />
            </View>

            <View className="gap-2">
              <Label>Into</Label>
              <BranchPills options={allBranches} value={baseRef} onSelect={setBaseRef} />
            </View>

            {headRef && baseRef && headRef !== baseRef ? (
              <SettingsGroup>
                {vdiff.isPending ? (
                  <SettingsRow
                    label="Comparing versions"
                    right={<KortixLoader customSize={16} />}
                  />
                ) : vdiff.isError && !vdiff.data ? (
                  <SettingsRow
                    label="Could not compare versions"
                    value="Try again"
                    right={null}
                    onPress={() => {
                      haptics.tap();
                      void vdiff.refetch();
                    }}
                  />
                ) : !hasChanges ? (
                  <SettingsRow
                    label={preview?.is_same_ref ? 'Same version' : 'Already in sync'}
                    value={preview?.is_same_ref ? 'Pick another' : 'No changes'}
                  />
                ) : preview ? (
                  <SettingsRow
                    label={`${preview.files_changed} ${preview.files_changed === 1 ? 'file' : 'files'} changed`}
                    right={
                      <View className="flex-row items-center gap-2">
                        <Text variant="small" className="leading-5 text-kortix-green">
                          +{preview.additions}
                        </Text>
                        <Text variant="small" className="leading-5 text-destructive">
                          −{preview.deletions}
                        </Text>
                      </View>
                    }
                  />
                ) : null}
              </SettingsGroup>
            ) : null}

            <View className="gap-2">
              <Label>Title</Label>
              <SheetTextInput
                value={title}
                onChangeText={setTitle}
                placeholder={headRef ? `Changes from ${shortRef(headRef)}` : 'What does this change?'}
                accessibilityLabel="Title"
                returnKeyType="next"
              />
            </View>

            <View className="gap-2">
              <Label>Description (optional)</Label>
              <SheetTextInput
                value={description}
                onChangeText={setDescription}
                placeholder="Add context for reviewers…"
                accessibilityLabel="Description"
                multiline
                style={{
                  height: undefined,
                  minHeight: 96,
                  borderRadius: 16,
                  paddingTop: 12,
                  paddingBottom: 12,
                  textAlignVertical: 'top',
                }}
              />
            </View>
          </>
        )}
      </SheetScrollView>

      <View className="px-4 pt-3" style={{ paddingBottom: Math.max(insets.bottom, 16) }}>
        <Button size="lg" className="rounded-full" onPress={submit} disabled={!canSubmit}>
          {createMut.isPending ? <KortixLoader size="small" forceTheme={isDark ? 'light' : 'dark'} /> : null}
          <Text>{createMut.isPending ? 'Opening…' : 'Open change request'}</Text>
        </Button>
      </View>
    </View>
  );
}
