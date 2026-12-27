import { and, eq, inArray } from 'drizzle-orm';
import { CLAUDE_AGENT_MODELS, CLAUDE_AGENT_PROVIDER_ID } from '@kortix/api-contract/claude-agent';
import { getProjectModelAccess } from '../../repositories/project-model-access';
import { modelAccessAllows } from '../../llm-gateway/model-access';
import { accountSecretResources } from '@kortix/db';
import { db } from '../../shared/db';
import { listUsableGatewaySecrets } from '../../secrets/account-resource';
import { readSubscriptionCapacity } from '../../llm-gateway/subscription-usage';
import { servableProjectCatalog } from '../../llm-gateway/models/servable-catalog';
import { selectTriggerCapacityModel } from './trigger-capacity';

export async function triggerCapacityModel(input: { accountId: string; projectId: string; actor: string; model: string | null; fallbacks?: string[] }) {
  if (!input.model?.startsWith('claude-agent/') || !input.fallbacks?.length) return { model: input.model };
  const keys = await listUsableGatewaySecrets({ accountId: input.accountId, projectId: input.projectId, userId: input.actor, grantUserId: null, providerId: 'claude-agent', name: 'CLAUDE_CODE_OAUTH_TOKEN' });
  if (!keys.length) throw new Error('No project-shared Claude capacity evidence');
  const rows = await db.select().from(accountSecretResources).where(and(eq(accountSecretResources.accountId, input.accountId), eq(accountSecretResources.active, true), inArray(accountSecretResources.secretId, keys.map(key => key.secretId))));
  if (rows.some(row => row.needsReauthAt)) throw new Error('Shared Claude requires reconnection');
  if (rows.some(row => row.verifyStatus === 'invalid')) throw new Error('Shared Claude is forbidden');
  const snapshots = await Promise.all(rows.map(row => readSubscriptionCapacity(row)));
  const catalog = await servableProjectCatalog({accountId: input.accountId, projectId: input.projectId, principalUserId: input.actor, personalUserId: null});
  // Claude subscriptions are deliberately absent from the gateway catalog.
  // The validated shared rows above provide connectivity, never a personal picker account.
  const access = await getProjectModelAccess(input.projectId);
  const claudeModels = CLAUDE_AGENT_MODELS.map(model => `${CLAUDE_AGENT_PROVIDER_ID}/${model.id}`)
    .filter(id => modelAccessAllows(access, id) && (catalog.modelOverrides[id] ?? true));
  const available = [
    ...Object.entries(catalog.models).filter(([,model]) => model.enabled && model.available !== false).map(([id]) => id),
    ...claudeModels,
  ];
  return selectTriggerCapacityModel({model: input.model, fallbacks: input.fallbacks, snapshots, available, now: Date.now()});
}
