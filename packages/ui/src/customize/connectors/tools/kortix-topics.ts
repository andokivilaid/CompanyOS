import type { ConnectorAction } from '@kortix/sdk';

/**
 * The Kortix connector's operations by topic. An operation id starts with its
 * area (`secrets.create` is in `secrets`); each topic is a few areas a person
 * thinks of as one thing. 682 operations in 87 areas would be unreadable as
 * one list or as Read and Write: grouped like this, "may this agent touch
 * secrets?" is one row.
 *
 * An area that no topic names lands in Other, so a new API area still shows.
 */
export const KORTIX_TOPICS = [
  {
    key: 'sessions',
    areas: ['sessions', 'session_groups', 'spaces', 'chat', 'attachments', 'reactions', 'asks', 'approvals', 'review', 'dictation', 'link_preview', 'feedback', 'public_responses', 'preview'],
  },
  { key: 'agents', areas: ['agents', 'agent_directory', 'default_agent', 'skills', 'capabilities', 'evals', 'environments', 'manifest'] },
  { key: 'automations', areas: ['triggers', 'trigger_runs', 'automations', 'webhooks', 'reminders', 'calendar'] },
  { key: 'memory', areas: ['goals', 'memory'] },
  { key: 'files', areas: ['files', 'drives', 'artifacts', 'git', 'commits', 'branches', 'change_requests', 'snapshots', 'version_diff'] },
  { key: 'connectors', areas: ['connectors', 'connections', 'connect_requests', 'oauth', 'subscription_connections', 'browser_logins'] },
  { key: 'channels', areas: ['channels'] },
  { key: 'apps', areas: ['apps', 'sandbox_templates', 'sandboxes', 'sandbox_health', 'sandbox_provider'] },
  { key: 'models', areas: ['gateway', 'llm_catalog', 'model_access', 'model_defaults', 'model_enablement', 'model_picker', 'custom_providers'] },
  { key: 'secrets', areas: ['secrets', 'secret_resources', 'keys', 'tokens', 'cli_tokens', 'git_credential'] },
  { key: 'people', areas: ['members', 'invites', 'access', 'access_requests', 'iam', 'group_grants', 'resource_grants', 'agent_identities', 'me', 'accounts'] },
  { key: 'billing', areas: ['billing'] },
  { key: 'workspace', areas: ['workspaces', 'projects', 'settings', 'branding', 'features', 'experimental', 'onboarding', 'system', 'workspace_cache', 'platform'] },
  { key: 'audit', areas: ['audit', 'capture'] },
] as const;

export type KortixTopicKey = (typeof KORTIX_TOPICS)[number]['key'] | 'other';

const TOPIC_BY_AREA: ReadonlyMap<string, KortixTopicKey> = new Map(
  KORTIX_TOPICS.flatMap((topic) => topic.areas.map((area) => [area, topic.key] as const)),
);

/** The topic of an operation id: its area before the first dot. */
export function kortixTopicOf(operationId: string): KortixTopicKey {
  return TOPIC_BY_AREA.get(operationId.split('.')[0] ?? '') ?? 'other';
}

export interface TopicGroup {
  key: KortixTopicKey;
  actions: ConnectorAction[];
}

/**
 * The operations in topic order; inside a topic, reads first, then the rest,
 * each in catalog order. An empty topic is left out.
 */
export function groupByKortixTopic(actions: readonly ConnectorAction[]): TopicGroup[] {
  const byTopic = new Map<KortixTopicKey, ConnectorAction[]>();
  for (const action of actions) {
    const key = kortixTopicOf(action.path);
    byTopic.set(key, [...(byTopic.get(key) ?? []), action]);
  }
  const order: KortixTopicKey[] = [...KORTIX_TOPICS.map((topic) => topic.key), 'other'];
  return order
    .filter((key) => (byTopic.get(key)?.length ?? 0) > 0)
    .map((key) => {
      const list = byTopic.get(key)!;
      const reads: ConnectorAction[] = [];
      const rest: ConnectorAction[] = [];
      for (const action of list) {
        if ((action.likely_risk ?? action.risk) === 'read') reads.push(action);
        else rest.push(action);
      }
      return { key, actions: [...reads, ...rest] };
    });
}
