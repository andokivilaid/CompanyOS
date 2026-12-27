import * as P from '../rest/projects-client';

import type { DropFirst } from './binding-types';
export function projectConnections(projectId: string) {
  return {
    list: () => P.listConnections(projectId),
    listAll: () => P.listAllConnections(projectId),
    reconcile: (...a: DropFirst<Parameters<typeof P.reconcileConnection>>) =>
      P.reconcileConnection(projectId, ...a),
    reconcileMember: (...a: DropFirst<Parameters<typeof P.reconcileMemberConnection>>) =>
      P.reconcileMemberConnection(projectId, ...a),
    updateCredential: (...a: DropFirst<Parameters<typeof P.updateConnectionCredential>>) =>
      P.updateConnectionCredential(projectId, ...a),
    revoke: (...a: DropFirst<Parameters<typeof P.revokeConnection>>) =>
      P.revokeConnection(projectId, ...a),
    activate: (...a: DropFirst<Parameters<typeof P.activateConnection>>) =>
      P.activateConnection(projectId, ...a),
    setDefault: (...a: DropFirst<Parameters<typeof P.setDefaultConnection>>) =>
      P.setDefaultConnection(projectId, ...a),
    rename: (...a: DropFirst<Parameters<typeof P.renameConnection>>) =>
      P.renameConnection(projectId, ...a),
    share: (...a: DropFirst<Parameters<typeof P.shareConnection>>) =>
      P.shareConnection(projectId, ...a),
    /** Add a machine the caller paired to this project as a `computer` account. */
    addComputer: (...a: DropFirst<Parameters<typeof P.addComputerToWorkspace>>) =>
      P.addComputerToWorkspace(projectId, ...a),
    /** Start the hosted sign-in for one account. */
    connect: (...a: DropFirst<Parameters<typeof P.connectionConnect>>) =>
      P.connectionConnect(projectId, ...a),
    /** Poll the hosted sign-in that `connect` started. */
    finalize: (...a: DropFirst<Parameters<typeof P.connectionFinalize>>) =>
      P.connectionFinalize(projectId, ...a),
  };
}
