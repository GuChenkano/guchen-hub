import childProcess from 'node:child_process';
import { isAbsolute } from 'node:path';

const observationTimeoutMs = 10_000;

export type ExpectedDispatch = {
  runId: string;
  taskId: string;
  dispatchId: string;
  root: string;
  model: string;
  effort: string;
};
export type WorkerIdentity = { sessionId: string; handle: string };

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Orca Worker 回执缺少必要字段');
  return value as Record<string, unknown>;
}

function nonempty(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value;
}

function matchesWorktree(worktreeId: unknown, root: string) {
  if (!nonempty(worktreeId) || !nonempty(root) || !isAbsolute(root)) return false;
  const [repo, dir, ...extra] = worktreeId.split('::');
  if (!nonempty(repo) || !nonempty(dir) || extra.length || !isAbsolute(dir)) return false;
  const pathKey = (path: string) => (process.platform === 'win32' ? path.replaceAll('\\', '/').toLowerCase() : path).replace(/\/+$/, '');
  return pathKey(root) === pathKey(dir);
}

function verifyBinding(expected: ExpectedDispatch, identity: WorkerIdentity, show: unknown) {
  const result = record(show);
  const dispatch = record(result.dispatch);
  const worker = record(result.worker);
  const projection = record(result.projection);
  const host = record(dispatch.hostScope);
  const projectedHost = record(projection.host);
  const {runId, taskId, dispatchId, root, model, effort} = expected;
  if (![runId, taskId, dispatchId, model, effort].every(nonempty) ||
      dispatch.id !== dispatchId || dispatch.taskId !== taskId || dispatch.runId !== runId ||
      worker.dispatchId !== dispatchId || projection.dispatchId !== dispatchId ||
      projection.taskId !== taskId || projection.runId !== runId || projection.role !== 'worker' ||
      host.kind !== 'local' || host.hostId !== 'local' || projectedHost.kind !== 'local' || projectedHost.id !== 'local')
    throw Error('Orca Worker 派单归属或执行主机不符');

  const {handle, sessionId} = identity;
  const resource = record(result.terminalResource);
  const projectedResource = record(projection.resource);
  const observation = record(result.observation);
  if (observation.exactWorker !== true || !nonempty(sessionId) || !nonempty(handle) || !/^structworker_[\w-]+$/.test(handle) ||
      dispatch.assigneeHandle !== handle || worker.agentTerminalHandle !== handle || resource.terminalHandle !== handle ||
      dispatch.processIncarnation !== 'structured:' + sessionId || resource.endpointIncarnation !== dispatch.processIncarnation)
    throw Error('Orca Worker 结构化会话身份不符');
  if (result.handedOnTo !== null || resource.originDispatchId !== dispatchId || resource.ownerDispatchId !== dispatchId ||
      !Array.isArray(resource.priorOwnerDispatchIds) || resource.priorOwnerDispatchIds.length !== 0 ||
      resource.ownershipState !== 'owned' || resource.releaseState !== 'not_requested' ||
      projectedResource.state !== 'owned' || projectedResource.releaseState !== 'not_requested' ||
      projectedResource.ownerDispatchId !== dispatchId || !nonempty(resource.id) || projectedResource.id !== resource.id)
    throw Error('Orca Worker 资源已释放、转派或归属不明');

  const options = record(worker.startOptions);
  const runtime = record(options.runtime);
  if (!matchesWorktree(worker.worktreeId, root) || resource.worktreeId !== worker.worktreeId ||
      record(projection.workspace).id !== worker.worktreeId || options.resolvedWorktreeId !== worker.worktreeId)
    throw Error('Orca Worker 工作树不符');
  if (record(options.mode).mode !== 'structured' || options.agent !== 'codex' ||
      runtime.source !== 'admitted' || runtime.model !== model || runtime.effort !== effort)
    throw Error('Orca Worker 执行模式、模型或推理强度不符');

  const stage = record(projection.stage);
  if (stage.worker !== worker.state || stage.dispatch !== dispatch.status || stage.detail !== worker.stage)
    throw Error('Orca Worker 执行状态与投影不一致');
  return {dispatch, worker, projection, projectedResource, observation};
}

export function assertLiveWorker(expected: ExpectedDispatch, identity: WorkerIdentity, show: unknown): void {
  const {dispatch, worker, projection, projectedResource, observation} = verifyBinding(expected, identity, show);
  const liveness = record(projection.liveness);
  const observedAt = liveness.observedAt;
  const now = Date.now();
  if (dispatch.status !== 'dispatched' || dispatch.capabilityRevokedAt !== null || dispatch.completedAt !== null ||
      worker.state !== 'ready' || worker.stage !== 'input_accepted' || projection.outcome !== 'in_progress' ||
      projectedResource.terminalState !== 'active' || liveness.verdict !== 'live' || liveness.source !== 'execution_host' ||
      typeof observedAt !== 'number' || !Number.isSafeInteger(observedAt) || observedAt > now || now - observedAt > observationTimeoutMs ||
      record(projection.evidence).liveStatus !== 'fresh' || observation.status !== 'live' || observation.addressable !== true)
    throw Error('Orca Worker 缺少有效的活态派单授权');
}

export function assertSettledWorker(expected: ExpectedDispatch, identity: WorkerIdentity, show: unknown): void {
  const {dispatch, worker, projection, projectedResource} = verifyBinding(expected, identity, show);
  if (dispatch.status !== 'completed' || !nonempty(dispatch.completedAt) || !Number.isFinite(Date.parse(dispatch.completedAt)) ||
      !nonempty(dispatch.capabilityRevokedAt) || !Number.isFinite(Date.parse(dispatch.capabilityRevokedAt)) ||
      worker.state !== 'succeeded' || worker.stage !== 'settled' || projection.outcome !== 'succeeded' ||
      projectedResource.terminalState !== 'reclaimable')
    throw Error('Orca Worker 缺少成功结算回执');
}

export function workerShow(executable: string, env: NodeJS.ProcessEnv, dispatchId: string): unknown {
  if (!nonempty(dispatchId) || !/^ctx_[\w-]+$/.test(dispatchId)) throw Error('Orca 派单 ID 无效');
  const args = ['orchestration', 'worker-show', '--environment', 'local', '--dispatch', dispatchId, '--full', '--json'];
  try {
    const reply = childProcess.spawnSync(executable, args, {
      env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8', timeout: observationTimeoutMs, maxBuffer: 1024 * 1024,
    });
    if (!reply.error && !reply.signal && reply.status === 0) {
      const envelope = record(JSON.parse(reply.stdout));
      if (envelope.ok === true) return record(envelope.result);
    }
  } catch {
    // Orca 输出、解析异常和进程错误可能带有 Worker 上下文，调用方只需知道查询失败。
  }
  throw Error('Orca worker-show 查询失败或回执无效');
}
