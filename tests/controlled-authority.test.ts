import { workerReceipt } from './controlled-fixture.ts';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { resolve } from 'node:path';
import test from 'node:test';
import { assertLiveWorker, assertSettledWorker, workerShow } from '../dist/control-plane/controlled-authority.js';

const expected = {
  runId: 'run_123456789abc', taskId: 'task_123456789abc', dispatchId: 'ctx_123456789abc',
  root: resolve('pilot-worker'), model: 'gpt-6.3-astra-fast', effort: 'high',
};
const identity = {
  sessionId: '11111111-1111-4111-8111-111111111111', handle: 'structworker_22222222-2222-4222-8222-222222222222',
};

function receipt(settled = false) {
  return workerReceipt(expected, identity, settled);
}

test('Orca 只对本地同一结构化派单放行，成功结算后立即失去执行权', () => {
  const active = receipt();
  const settled = receipt(true);
  assertLiveWorker(expected, identity, active);
  assertSettledWorker(expected, identity, settled);
  assert.throws(() => assertLiveWorker(expected, identity, settled));
  assert.throws(() => assertSettledWorker(expected, identity, active));
  for (const other of [{handle: ''}, {sessionId: ''}, {handle: 'structworker_other'}, {sessionId: 'other'}]) {
    assert.throws(() => assertLiveWorker(expected, {...identity, ...other}, active));
    assert.throws(() => assertSettledWorker(expected, {...identity, ...other}, settled));
  }
  for (const other of [{runId: ''}, {taskId: ''}, {dispatchId: ''}, {root: '.'}, {model: ''}, {effort: ''}]) {
    assert.throws(() => assertLiveWorker({...expected, ...other}, identity, active));
  }
});

function tampered(field: string, value: unknown, settled = false) {
  let target: Record<string, unknown> = receipt(settled);
  const show = target;
  const path = field.split('.');
  const name = path.pop()!;
  for (const key of path) target = target[key] as Record<string, unknown>;
  target[name] = value;
  return show;
}

test('拒绝错派、远端、会话复用、工作树串线、模型降级和资源转派', () => {
  const changes: [string, unknown][] = [
    ['dispatch.id', 'ctx_other'], ['dispatch.runId', 'run_other'], ['dispatch.taskId', 'task_other'],
    ['dispatch.assigneeHandle', 'structworker_other'], ['dispatch.processIncarnation', 'structured:other'],
    ['dispatch.hostScope.kind', 'ssh'], ['dispatch.hostScope.hostId', 'remote'], ['worker.dispatchId', undefined],
    ['worker.agentTerminalHandle', null], ['worker.worktreeId', 'repo::/other'], ['worker.startOptions.agent', 'other'],
    ['worker.startOptions.mode.mode', 'terminal'], ['worker.startOptions.runtime', null],
    ['worker.startOptions.runtime.source', 'requested'], ['worker.startOptions.runtime.model', 'other'],
    ['worker.startOptions.runtime.effort', 'low'], ['worker.startOptions.resolvedWorktreeId', null],
    ['projection.role', 'coordinator'], ['projection.runId', undefined], ['projection.taskId', 'task_other'],
    ['projection.dispatchId', 'ctx_other'], ['projection.host.kind', 'remote'], ['projection.workspace.id', 'other'],
    ['projection.resource.state', 'transferred'], ['projection.resource.ownerDispatchId', 'ctx_other'],
    ['projection.resource.id', 'other'], ['projection.resource.releaseState', 'releasing'],
    ['terminalResource.terminalHandle', null], ['terminalResource.endpointIncarnation', 'structured:other'],
    ['terminalResource.ownerDispatchId', 'ctx_other'], ['terminalResource.originDispatchId', 'ctx_other'],
    ['terminalResource.priorOwnerDispatchIds', ['ctx_old']], ['terminalResource.ownershipState', 'user_owned'],
    ['terminalResource.releaseState', 'released'], ['terminalResource.worktreeId', null], ['handedOnTo', 'ctx_new'],
    ['projection', []], ['observation', null], ['observation.exactWorker', false], ['terminalResource', undefined],
  ];
  for (const [field, value] of changes) {
    assert.throws(() => assertLiveWorker(expected, identity, tampered(field, value)), field);
    assert.throws(() => assertSettledWorker(expected, identity, tampered(field, value, true)), field);
  }
  for (const id of ['repo::fake::' + expected.root, 'repo::' + expected.root + '-copy', 'repo::pilot-worker', 'repo::' + expected.root + '/fake/..']) {
    const show = receipt();
    show.worker.worktreeId = id;
    show.worker.startOptions.resolvedWorktreeId = id;
    show.projection.workspace.id = id;
    show.terminalResource.worktreeId = id;
    assert.throws(() => assertLiveWorker(expected, identity, show), id);
  }
});

test('停止、撤销、观测失效与异常终态均拒绝', () => {
  const changes: [string, unknown][] = [
    ['dispatch.status', 'blocked'], ['dispatch.capabilityRevokedAt', '2026-12-24T00:00:00.000Z'],
    ['dispatch.completedAt', '2026-12-24T00:00:00.000Z'], ['worker.state', 'stopped'], ['worker.stage', 'released'],
    ['projection.liveness.verdict', 'exited'], ['projection.liveness.source', 'agent_status'],
    ['projection.evidence.liveStatus', 'stale'], ['projection.resource.terminalState', 'release_pending'],
    ['projection.outcome', 'failed'], ['projection.stage.worker', 'failed'], ['observation.status', 'identity_changed'],
    ['observation.addressable', false], ['projection.liveness.observedAt', Date.now() - 60_000],
    ['projection.liveness.observedAt', Date.now() + 60_000], ['projection.liveness.observedAt', undefined],
  ];
  for (const [field, value] of changes) assert.throws(() => assertLiveWorker(expected, identity, tampered(field, value)), field);

  const invalid: [string, unknown][] = [
    ['dispatch.status', 'failed'], ['dispatch.completedAt', null], ['dispatch.capabilityRevokedAt', 'unknown'],
    ['worker.state', 'failed'], ['worker.stage', 'input_accepted'], ['projection.outcome', 'failed'],
    ['projection.resource.terminalState', 'retained'],
  ];
  for (const [field, value] of invalid)
    assert.throws(() => assertSettledWorker(expected, identity, tampered(field, value, true)), field);
});

test('worker-show 只查询指定本机派单，限制等待与输出并丢弃异常原文', t => {
  const env = {LANG: 'C'};
  const show = receipt();
  const stdout = JSON.stringify({ok: true, result: show});
  let reply: unknown = {status: 0, stdout};
  const spawn = t.mock.method(childProcess, 'spawnSync', () => reply);
  const query = () => workerShow('orca-test', env, expected.dispatchId);
  assert.deepEqual(query(), show);
  const [executable, args, options] = spawn.mock.calls[0]!.arguments;
  assert.equal(executable, 'orca-test');
  assert.deepEqual(args, ['orchestration', 'worker-show', '--environment', 'local', '--dispatch', expected.dispatchId, '--full', '--json']);
  assert.equal(options.env, env);
  assert.equal(options.shell, false);
  assert.ok(options.timeout > 0 && options.timeout <= 10_000);
  assert.ok(options.maxBuffer > 0 && options.maxBuffer <= 1024 * 1024);
  assert.throws(() => workerShow('orca-test', env, '--help'));
  assert.equal(spawn.mock.callCount(), 1);
  for (reply of [
    {status: 1, stdout, stderr: 'private'}, {status: null, stdout}, {status: 0, signal: 'SIGTERM', stdout},
    {status: 0, error: Error('private'), stdout}, {status: 0, stdout: 'private'},
    {status: 0, stdout: '{"ok":false,"result":{"private":true}}'}, {status: 0, stdout: '{"ok":true,"result":[]}'},
    {status: 0, stdout: '{"ok":true,"result":null}'}, {status: 0, stdout: '{"result":{}}'},
  ]) {
    assert.throws(query, {message: 'Orca worker-show 查询失败或回执无效'});
  }
});
