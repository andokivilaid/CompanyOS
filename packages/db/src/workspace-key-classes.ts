/**
 * Every `kortix` table that carries `account_id` or `project_id`, by what it
 * becomes when the account and the project fold into the workspace
 * (.agents/skills/learnings/work/workspaces/design.md §1.2, §6.2). Release 2
 * and Release 3 migrate by these classes; `workspace-key-classes.test.ts`
 * fails on a table that is in no class or in a class its columns contradict,
 * so a new table is classified the day it lands.
 *
 *   core                      the three tables the workspace is made of.
 *   expand                    account_id only; gains workspace_id in Release 1
 *                             (M7, kortix.workspace_expand_tables()), drops
 *                             account_id in Release 3.
 *   excluded                  account_id only; keeps it (person-keyed, records
 *                             that outlive the workspace, or a later design).
 *   workspace_owned           both keys, project_id NOT NULL: project_id is
 *                             renamed workspace_id, account_id dropped (R3).
 *   workspace_owned_nullable  both keys, project_id NULL means account-wide:
 *                             R2 fills it with the workspace id, then as above.
 *   ledger                    history: keeps the payer at the time as
 *                             legacy_account_id, never rewritten (R3 renames).
 *   project_only              project_id only: renamed workspace_id (R3).
 */

export const WORKSPACE_KEY_CLASSES = {
  core: ['accounts', 'projects', 'workspaces'],
  expand: [
    'account_deletion_requests',
    'account_github_installation_states',
    'account_github_installations',
    'account_github_user_tokens',
    'account_groups',
    'account_invitations',
    'account_memberships',
    'account_scim_users',
    'account_secret_grants',
    'account_session_activity',
    'account_sso_group_mappings',
    'account_sso_providers',
    'api_keys',
    'app_runtimes',
    'app_site_blobs',
    'app_site_files',
    'app_volumes',
    'audit_reconciliation_state',
    'audit_webhooks',
    'billing_customers',
    'capture_device_grants',
    'capture_devices',
    'capture_enrollment_tokens',
    'capture_enrollments',
    'capture_workspaces',
    'claude_subscription_logins',
    'cli_device_grants',
    'credit_accounts',
    'credit_ledger',
    'credit_purchases',
    'credit_usage',
    'enterprise_contracts',
    'oauth_access_tokens',
    'oauth_authorization_codes',
    'oauth_clients',
    'provider_events',
    'roles',
    'sandbox_compute_sessions',
    'scim_tokens',
    'timeline_actions',
    'timeline_audio',
    'timeline_chunks',
    'timeline_frames',
    'yolo_member_tokens',
  ],
  excluded: [
    // Per-account edge budgets and TLS counters (2026-12-05, #13778): rate state of the
    // account, not workspace content.
    'app_domain_edge_budgets',
    'edge_certificate_names',
    'preview_port_opens',
    // Person-keyed.
    'platform_user_roles',
    'feedback',
    'chrome_connections',
    'free_credit_claims',
    // Signup trial reminder emails (2026-12-17): the account's one trial, short-lived.
    'signup_trial_reminders',
    // Records that outlive the workspace.
    'workspace_name_backups',
    'retention_erasures',
    // Mixed person/workspace namespace: their own design in Release 2.
    'tunnel_connections',
    'tunnel_permissions',
    'tunnel_permission_requests',
    'tunnel_rpc_forwards',
    // Legacy and unused.
    'sandboxes',
    'account_subscription_ends',
    // Normalized in Release 2b (scope_type 'workspace').
    'role_assignments',
    // Not in the design.md §6.2 lists (2026-11-06). A workspace-owned credential
    // like oauth_access_tokens: classify before Release 2.
    'oauth_refresh_tokens',
    // Credit codes (dev, 2026-11-06): one redemption per code and account, a
    // money record that outlives the workspace. Release 2 decides whether the
    // limit is per workspace or per person.
    'credit_code_redemptions',
  ],
  workspace_owned: [
    // An access request (2026-12-13, #14442): account_id and project_id NOT NULL.
    'access_grant_requests',
    // App custom domains (2026-12-05, #13778) and Browser accounts (#13788): both keys NOT NULL.
    'app_domains',
    'browser_account_runs',
    'browser_accounts',
    // An eval job (2026-11-13): account_id and project_id NOT NULL.
    'eval_jobs',
    'app_artifacts',
    'apps',
    'artifacts',
    'change_requests',
    'connection_oauth_applications',
    'connection_oauth_sessions',
    'connector_attachments',
    'connector_calls',
    'connector_connections',
    'connector_held_calls',
    'connectors',
    'gateway_api_keys',
    'project_access_requests',
    // Goals (dev, 2026-11-06): a goal belongs to the project.
    'project_goals',
    'project_git_connections',
    'project_git_credentials',
    'project_monitor_boxes',
    'project_session_connector_bindings',
    'project_session_groups',
    'project_session_public_shares',
    'project_sessions',
    // Reactions on session messages (2026-11-29): account_id and project_id NOT NULL.
    'session_message_reactions',
    'project_snapshot_builds',
    'project_spaces',
    'project_trigger_event_polls',
    'project_trigger_event_subscriptions',
    'prompt_attachments',
    'provider_transitions',
    'review_items',
    'rooms',
    'session_colleague_access',
    'session_content_purges',
    'session_idle_watches',
    'session_lifecycle_commands',
    'session_logs',
    'session_pending_permissions',
    'session_pending_questions',
    'session_runtime_projections',
    'session_sandbox_identities',
    'session_sandboxes',
    'session_turns',
  ],
  workspace_owned_nullable: [
    'account_model_preferences',
    'account_secret_resources',
    // NULL project_id = a personal key: stays NULL (design.md §4 step 6).
    'account_tokens',
    'drives',
    'sandbox_templates',
    'service_accounts',
  ],
  ledger: [
    'audit_activity_daily',
    // The audit archive's export progress (2026-11-12, #12571): keeps the account of each part.
    'audit_archive_parts',
    'audit_events',
    'claude_subscription_login_flows',
    'gateway_request_logs',
    'legacy_sandbox_migrations',
    // The provider-key move's run record (2026-11-12): keeps the account it ran for.
    'llm_credential_backfill',
    'notifications',
    'storage_charges',
    'suna_account_migrations',
    'tunnel_audit_logs',
    'tunnel_device_auth_requests',
    'usage_events',
  ],
  project_only: [
    // An agent's access to a connector account (kortix-surface, 2026-12-03).
    'agent_connector_access',
    // The files a person picks for new sessions of an agent (2026-12-13, #14462): project_id only.
    'agent_file_defaults',
    // Each person's sections and pins of the Agents list (2026-12-24): project_id only.
    'agent_list_layouts',
    // Board channels (2026-12-15, #14620): a channel's name and topic carry project_id only.
    'agent_chat_channels',
    // Bots v1 (2026-12-11): a primary agent's profile switches and each person's 1:1 chat with it.
    'agent_chats',
    'agent_profiles',
    'artifact_folders',
    'bots',
    // The workspace calendar (removed 2026-12-04; the tables drop one release later): items and their comments carry project_id only.
    'calendar_comments',
    'calendar_item_people',
    'calendar_items',
    // An eval trial carries project_id only (2026-11-13).
    'eval_trials',
    // A goal's event log carries project_id only (dev, 2026-11-06).
    'project_goal_events',
    // The workspace event log (2026-11-30) carries project_id only.
    'workspace_event_usage',
    'workspace_event_keys',
    'workspace_events',
    // The phone channel (2026-12-03) carries project_id only.
    'phone_calls',
    'phone_messages',
    'phone_usage_charges',
    // The legacy credential move's run record (2026-11-12).
    'legacy_credential_backfill',
    'artifact_comment_screenshot_objects',
    'artifact_comment_threads',
    'artifact_events',
    'base_tip_checks',
    'chat_channel_bindings',
    'chat_delivery_health',
    'chat_installs',
    'chat_pending_auth_messages',
    'chat_threads',
    'chat_turn_streams',
    'chrome_attachments',
    'chrome_grants',
    // A config volume's compiled config per version (Config Volume Plan P3.3, 2026-12-02).
    'config_compiled',
    'config_git_exports',
    'config_release_failures',
    'config_release_heads',
    'config_releases',
    // The paths each config volume version changed, with author and message (P3.3, 2026-12-02).
    'config_version_paths',
    // A workspace's config volume (Config Volume Plan P3.1, 2026-12-02).
    'config_volumes',
    'connector_project_policies',
    'connector_project_settings',
    'connector_sync_fences',
    'drive_grants',
    'gateway_budgets',
    'gateway_otel_configs',
    'gateway_spend_daily',
    'notification_watchers',
    // A switch to one tree that has not finished (2026-12-23): gone when it is done.
    'one_tree_switches',
    'project_config_summaries',
    'project_llm_routing_policies',
    'project_monitor_events',
    'project_secret_requests',
    'project_secret_tombstones',
    'project_secrets',
    'project_session_secret_handles',
    'project_signing_keys',
    'project_snapshot_archives',
    'project_space_links',
    'project_space_watchers',
    // A trigger's hard run-cap admissions carry project_id only (2026-11-19, KRTX-4961).
    'project_trigger_admissions',
    'project_trigger_executions',
    'project_trigger_runtime',
    'project_trigger_session_access_grants',
    'project_user_marks',
    'project_user_provider_connections',
    // GitHub sync of a workspace (2026-12-19): the link carries project_id only; its files and conflicts carry link_id.
    'repo_sync_links',
    'room_members',
    'session_peer_messages',
    'session_tasks',
    // Step timings of a session's boots and prompts (2026-12-07); deleted after 90 days.
    'session_timings',
    'session_tool_approvals',
    'teams_pending_uploads',
    'trigger_watchers',
    'voice_call_read_cursors',
    'voice_call_turns',
    'voice_join_links',
    // The split ledger: a record of moves, never renamed.
    'workspace_split_runs',
  ],
} as const satisfies Record<string, readonly string[]>;

export type WorkspaceKeyClass = keyof typeof WORKSPACE_KEY_CLASSES;

/** The class of a `kortix` table, or null when it carries neither key. */
export function workspaceKeyClassOf(table: string): WorkspaceKeyClass | null {
  for (const [klass, tables] of Object.entries(WORKSPACE_KEY_CLASSES) as Array<[WorkspaceKeyClass, readonly string[]]>) {
    if (tables.includes(table)) return klass;
  }
  return null;
}
