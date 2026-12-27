/**
 * An internal-only feature flag (`catalogHidden`: `config_volume`, `change_request_automerge`,
 * `change_request_lifecycle`, `path_access`) is written by a
 * platform operator only: `PATCH /v1/projects/:id/features` answers 403
 * `feature_operator_only` to a project owner. Flows that need a flag set as
 * the operator go through the operator route as the run-scoped platform admin.
 */
import type { FeatureFlagKey } from "@kortix/api-contract";
import type { FlowContext } from "../core/types";
import { holdDriveVolume } from "./drive-folder";
import { asPlatformAdmin } from "./enterprise-access";


/** Sets (`true`/`false`) or clears (`null`) a flag as the platform operator. Asserts 200. */
export async function setFeatureAsOperator(
  ctx: FlowContext,
  projectId: string,
  feature: FeatureFlagKey,
  enabled: boolean | null,
): Promise<{ enabled: boolean }> {
  // The switch to the config volume copies the other repository files into the project's Drive (#15122).
  // OWNER owns every flow's workspace; the operator is no member of it.
  if (feature === "config_volume" && enabled && process.env.KE2E_FAKE_PLATINUM_URL) {
    const listed = await ctx.client.as(ctx.P.OWNER).get("/v1/drives", { query: { projectId } });
    const drive = listed.status(200).json<{ drives: Array<{ driveId: string }> }>().drives[0];
    if (!drive) throw new Error(`project ${projectId} has no drive`);
    await holdDriveVolume(drive.driveId);
  }
  const response = await asPlatformAdmin(ctx).put(
    "/v1/admin/api/projects/:id/features",
    { feature, enabled },
    { params: { id: projectId } },
  );
  response.status(200);
  return response.json() as { enabled: boolean };
}
