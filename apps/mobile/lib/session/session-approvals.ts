import { type SessionAudit, mapApiReviewItem } from '@kortix/sdk';

/** Project the same pending rows web uses, never taking parameters from chat history. */
export function sessionApprovals(
  audit: SessionAudit | undefined,
  projectId: string,
  sessionId: string,
) {
  if (audit?.session_id !== sessionId) return [];
  return audit.actions.flatMap((action) => {
    if (action.status !== 'pending_approval' || action.resolved_at || action.resolved_by) return [];
    const canResolve = action.can_resolve === true;
    return [
      mapApiReviewItem({
        review_item_id: `call:${action.execution_id}`,
        project_id: projectId,
        account_id: '',
        origin_session_id: sessionId,
        kind: 'approval',
        status: canResolve ? 'needs_you' : 'waiting',
        risk: action.risk === 'destructive' ? 'high' : action.risk === 'read' ? 'low' : 'medium',
        source: 'agent',
        title: action.action,
        summary: '',
        agent: audit.agent ?? '',
        created_by: action.acted_by ?? '',
        acted_by: null,
        acted_at: null,
        feedback: null,
        metadata: {},
        created_at: action.at,
        updated_at: action.at,
        can_resolve: canResolve,
        resolvers: action.resolvers,
        detail: {
          ...(canResolve ? action.result_summary : {}),
          execution_id: action.execution_id,
          action_path: action.action,
          risk: action.risk,
          args_preview_authorized: canResolve,
        },
      }),
    ];
  });
}
