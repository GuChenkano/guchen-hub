import { spawnSync } from 'node:child_process';
import { relative } from 'node:path';
import type { OrcaRunner } from './dev-flow.js';
import { workerShow, type WorkerIdentity } from './controlled-authority.js';

export class PilotOrca {
  constructor(private exe: string, private env: NodeJS.ProcessEnv, private terminal: string) {
    if (!/^term_[\w-]+$/.test(terminal)) throw Error('试点控制终端无效');
  }

  run: OrcaRunner = ({ args, stdin }) => {
    const result = spawnSync(this.exe, args, {
      env: args[1] === 'send' ? this.env : { ...this.env, ORCA_TERMINAL_HANDLE: this.terminal },
      encoding: 'utf8', input: stdin,
      windowsHide: true, shell: false, timeout: 120000, maxBuffer: 4 * 1024 * 1024
    });
    return { status: result.status, stdout: result.stdout ?? '', stderr: '', error: result.error };
  };

  private query(command: string, action: string, ...args: string[]) {
    const res = this.run({executable: this.exe, args: [command, action, ...args, '--environment', 'local', '--json']});
    if (res.error || res.status !== 0) {
      let code = '';
      try { code = String(JSON.parse(res.stdout).error?.code ?? ''); } catch { /* Missing envelope. */ }
      throw Error('隔离 Orca 调用失败 ' + action + (/^[a-z_]+$/.test(code) ? ' ' + code : ''));
    }
    const reply = JSON.parse(res.stdout);
    if (reply.ok !== true || !reply.result) throw Error('隔离 Orca 回执无效');
    return reply.result;
  }

  checkCoordinator(session: string, root: string) {
    const result = this.query('agent', 'show', session);
    const a = result.places?.[0];
    if (result.orcaSessionId !== session || result.kind !== 'chat' || result.places.length !== 1 ||
        a?.orcaSessionId !== session || a.agent !== 'codex' || a.hostId !== 'local' || a.kind !== 'chat' ||
        typeof a.worktreeId !== 'string' || a.worktreeId.split('::').length !== 2 ||
        relative(root, a.worktreeId.split('::')[1]) !== '') throw Error('未能确认本地总协调会话');
  }

  lookup(identity: WorkerIdentity): { runId: string; taskId: string; dispatchId: string } {
    const list = this.query('orchestration', 'worker-list', '--full');
    const matches = list.workers.filter((worker: Record<string, unknown>) => worker.agentTerminalHandle === identity.handle);
    if (matches.length !== 1 || !matches[0].dispatchId) throw Error('未找到唯一的本地 Worker');
    return matches[0];
  }

  show(dispatch: string) {
    return workerShow(this.exe, this.env, dispatch);
  }

  finish(identity: WorkerIdentity, task: string, dispatch: string) {
    this.query('orchestration', 'send', '--from', identity.handle, '--type', 'worker_done',
      '--task-id', task, '--dispatch-id', dispatch, '--outcome', 'succeeded',
      '--subject', 'Hub 受控派单', '--body', '已提交证据，等待 Hub 核验。');
  }

  stop(dispatch: string) {
    const detail = this.show(dispatch) as { terminalResource: {releaseState: string}; dispatch: {status: string} };
    if (detail.terminalResource.releaseState !== 'released') {
      const action = detail.dispatch.status === 'dispatched' ? 'worker-stop' : 'worker-release';
      this.query('orchestration', action, '--dispatch', dispatch);
    }
    const after = this.show(dispatch) as { terminalResource: {releaseState: string}; dispatch: {capabilityRevokedAt: string} };
    if (!after.dispatch.capabilityRevokedAt || after.terminalResource.releaseState !== 'released')
      throw Error('Orca 资源待核查');
  }
}
