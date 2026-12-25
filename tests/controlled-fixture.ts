export function workerReceipt(expected: Record<string,string>, identity: Record<string,string>, settled = false) {
  const {runId, taskId, dispatchId, root, model, effort} = expected;
  const {sessionId, handle} = identity;
  const worktreeId = 'repo::' + root.replaceAll('\\', '/');
  const processIncarnation = 'structured:' + sessionId;
  const completedAt = settled ? '2026-12-24T00:00:00.000Z' : null;
  const status = settled ? 'completed' : 'dispatched';
  const state = settled ? 'succeeded' : 'ready';
  const stage = settled ? 'settled' : 'input_accepted';
  const resource = {id: 'resource-1', ownerDispatchId: dispatchId, releaseState: 'not_requested'};
  return {
    dispatch: {
      id: dispatchId, taskId, runId, assigneeHandle: handle, processIncarnation,
      hostScope: {kind: 'local', hostId: 'local'}, status, capabilityRevokedAt: completedAt, completedAt,
    },
    worker: {
      dispatchId, state, stage, agentTerminalHandle: handle, worktreeId,
      startOptions: {
        mode: {mode: 'structured'}, agent: 'codex', resolvedWorktreeId: worktreeId,
        runtime: {source: 'admitted', model, effort},
      },
    },
    projection: {
      dispatchId, taskId, runId, role: 'worker', host: {kind: 'local', id: 'local'}, workspace: {id: worktreeId},
      resource: {...resource, state: 'owned', terminalState: settled ? 'reclaimable' : 'active'},
      stage: {worker: state, dispatch: status, detail: stage}, outcome: settled ? 'succeeded' : 'in_progress',
      liveness: {verdict: 'live', source: 'execution_host', observedAt: Date.now()}, evidence: {liveStatus: 'fresh'},
    },
    terminalResource: {
      ...resource, worktreeId, ownershipState: 'owned', terminalHandle: handle,
      endpointIncarnation: processIncarnation, originDispatchId: dispatchId, priorOwnerDispatchIds: [],
    },
    handedOnTo: null, observation: {status: 'live', exactWorker: true, addressable: true},
  };
}
