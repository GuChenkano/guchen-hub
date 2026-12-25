import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import type { DatabaseSync } from 'node:sqlite';
import { createChannelRegistry } from '../channels/base.js';
import { cleanEnv, config, resolveRole, routing, type Config, type ReadOnlyEnforcement, type WorkflowTrack } from './config.js';
import { transaction } from './db.js';
import { contractBlock, findProjectProfile, loadProjectProfile, resolveCodingContracts, resolveIterVerification } from './project-profile.js';
import { loadScopedKnowledge, type KnowledgeOptions } from './memory-rules.js';
import { acquireProcessLock, ProcessLockBusyError, withProcessLock } from './process-lock.js';
import { listLedger, markLedgerReleased, recordLedgerEntry } from './release-ledger.js';
import { guardPath } from '../tools/build-lane-guard.js';

export const workerSteps = ['research', 'implement', 'integrate', 'review', 'rework'] as const;
type WorkerStep = typeof workerSteps[number];
type Stage = WorkerStep | 'accepted' | 'ready_to_ff' | 'awaiting_decision' | 'paused' | 'done' | 'cancelled';
type Verdict = 'pending' | 'approved' | 'rejected' | 'waived' | 'exempt';
type ApprovalStatus = 'none' | 'pending' | 'approved' | 'rejected';
type EventKind = 'created' | 'dispatched' | 'settled' | 'reconciled' | 'waived' | 'approved_release' | 'fast_forward_intent' |
  'fast_forwarded' | 'paused' | 'blocked' | 'cancelled';
type Outcome = 'succeeded' | 'failed';
type Detail = Record<string, unknown>;
type Route = ReturnType<typeof resolveRole>;

interface Workflow {
  id: string; title: string; repo_path: string; base_branch: string; baseline_sha: string;
  scene: string; dont_do: string; skip_research: number; exempt_review: number; orca_run_id: string | null; orca_env: string | null;
  track: WorkflowTrack; project_name: string | null; source_branch: string | null;
  approval_status: ApprovalStatus; approved_release_by: string | null; approved_release_at: number | null;
  approval_note: string | null; rollback_sha: string | null;
  stage: Stage; rework_count: number; candidate_sha: string | null; verified_sha: string | null;
  verify_summary: string | null; review_verdict: Verdict; reviewed_sha: string | null; waive_reason: string | null;
  require_verify: number; verified_evidence: string | null; approved_by: string | null; waived_by: string | null;
  last_progress_at: number; last_progress: string; blocker_note: string | null; created_at: number; updated_at: number;
}
interface Dispatch {
  id: number; workflow_id: string; step: WorkerStep | 'fast_forward'; role: string; mode: string;
  model: string; effort: string; read_only: number; orca_task_id: string | null; orca_dispatch_id: string | null;
  read_only_enforcement: ReadOnlyEnforcement | null;
  orca_run_id?: string | null; orca_phase?: string | null; orca_request_key?: string | null; orca_lease_until?: number | null;
  orca_request_id?: string | null; orca_request_on?: string | null;
  wave_index?: number; lane_key?: string | null; verify_mode?: string | null;
  depends_on_task_id: string | null; target_sha: string | null; status: Outcome | 'running' | 'paused';
  summary: string | null; error_text: string | null; started_at: number; finished_at: number | null;
}
interface FastForwardIntent {
  dispatch_id: number; baseline_sha: string; candidate_sha: string; repo_path: string;
  base_branch: string; owner: string; lease_until: number;
}
interface DevEvent {
  seq: number; workflow_id: string; at: number; kind: EventKind; from_stage: Stage | null;
  to_stage: Stage; reason: string; detail_json: string | null;
}
interface CreateOptions {
  title: string; repo: string; baseBranch?: string | undefined; baseline?: string | undefined;
  scene?: string | undefined; dontDo?: string | undefined; skipResearch?: boolean | undefined;
  exemptReview?: boolean | undefined; requireVerify?: boolean | undefined;
  track?: WorkflowTrack | undefined; project?: string | undefined; sourceBranch?: string | undefined;
  requireApproval?: boolean | undefined;
}
interface DispatchOptions {
  step: WorkerStep; spec?: string | undefined; size?: 'default' | 'small'; worktree?: string | undefined;
  // The controlled broker supplies a complete task with its own tool and receipt protocol.
  controlledSpec?: string;
  files?: string[] | undefined;
  on?: string | undefined; repoSelector?: string | undefined; dryRun?: boolean | undefined;
  laneKey?: string | undefined; wave?: number | undefined; verifyMode?: 'scoped' | 'full' | 'smoke' | undefined;
}
interface SettleOptions {
  outcome: Outcome; commit?: string | undefined; verdict?: 'approved' | 'rejected' | undefined;
  verify?: string | undefined; summary?: string | undefined; error?: string | undefined;
  evidence?: string | undefined; by?: string | undefined;
  changedFiles?: string[] | undefined; pendingI18n?: string[] | undefined;
  skippedChecks?: string[] | undefined; dataOps?: string | undefined;
}
interface OrcaCommand { executable: string; args: string[]; stdin?: string }
export interface OrcaRunner {
  (command: OrcaCommand): { status: number | null; stdout: string; stderr: string; error?: Error | undefined };
}

const cappedReason = (c: Config) => '返修已达 '+c.dev_flow.max_rework+' 轮上限，等待显式裁决';
const fullSha = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const gitTimeout = 15_000;
const orcaTimeout = 120_000;
const orcaLease = orcaTimeout + 15_000;
const fastForwardLease = 120_000;

function required(value: string | undefined, field: string) {
  if (!value?.trim()) throw Error(`${field} 不能为空`);
  return value.trim();
}

function workflow(db: DatabaseSync, id: string): Workflow {
  const row = db.prepare('SELECT * FROM dev_workflows WHERE id=?').get(id);
  if (!row) throw Error(`工单 ${id} 不存在`);
  return row as unknown as Workflow;
}

function latestDispatch(db: DatabaseSync, id: string) {
  const row = db.prepare('SELECT * FROM dev_dispatches WHERE workflow_id=? ORDER BY id DESC LIMIT 1').get(id);
  return row as unknown as Dispatch | undefined;
}

function requireIdle(db: DatabaseSync, w: Workflow, resume = 0,
  parallel?: { step: WorkerStep; laneKey?: string | undefined }) {
  if (w.stage === 'done' || w.stage === 'cancelled') throw Error(`工单 ${w.id} 已结案`);
  const activeRows = db.prepare(`SELECT id, step, lane_key, orca_dispatch_id, orca_task_id FROM dev_dispatches
    WHERE workflow_id=? AND id<>? AND status IN ('running','paused') ORDER BY id`).all(w.id, resume) as unknown as Array<{
    id: number; step: string; lane_key: string | null; orca_dispatch_id: string | null; orca_task_id: string | null;
  }>;
  if (!activeRows.length) return;
  const allowParallelLane = w.track === 'iter' && parallel?.laneKey &&
    (parallel.step === 'research' || parallel.step === 'implement');
  const blocking = allowParallelLane
    ? activeRows.find(row => row.step !== parallel.step || !row.lane_key || row.lane_key === parallel.laneKey)
    : activeRows[0];
  if (blocking) {
    const orca = blocking.orca_dispatch_id ? `（Orca ${blocking.orca_dispatch_id}）` : '';
    const action = blocking.step === 'fast_forward' ? `dev-ff ${w.id}` :
      `${blocking.orca_dispatch_id && !needsOrcaTask(blocking.step, blocking.orca_task_id) ? 'dev-settle' : 'dev-reconcile'} ${blocking.id}`;
    throw Error(`工单 ${w.id} 有未结算派单 #${blocking.id}${orca}，请核对后执行 ${action}`);
  }
}

function event(db: DatabaseSync, id: string, at: number, kind: EventKind, from: Stage | null,
  to: Stage, reason: string, detail: Detail) {
  return db.prepare(`INSERT INTO dev_events(workflow_id,at,kind,from_stage,to_stage,reason,detail_json)
    VALUES(?,?,?,?,?,?,?)`).run(id, at, kind, from, to, reason, JSON.stringify(detail)).lastInsertRowid;
}

function localChannels(c: Config) {
  return createChannelRegistry(c.root,c.outbox.active_channels);
}

function move(db: DatabaseSync, c: Config, w: Workflow, at: number, stage: Stage, kind: EventKind,
  reason: string, detail: Detail, changes: Partial<Workflow> = {}, notifyWhenUnchanged = false) {
  const next = { ...w, blocker_note: null, ...changes };
  const progressed = kind !== 'blocked' || stage !== w.stage;
  db.prepare(`UPDATE dev_workflows SET stage=?,rework_count=?,candidate_sha=?,verified_sha=?,verify_summary=?,
    verified_evidence=?,review_verdict=?,reviewed_sha=?,approved_by=?,waive_reason=?,waived_by=?,orca_run_id=?,blocker_note=?,
    approval_status=?,approved_release_by=?,approved_release_at=?,approval_note=?,rollback_sha=?,
    last_progress_at=?,last_progress=?,updated_at=? WHERE id=?`).run(stage, next.rework_count, next.candidate_sha,
    next.verified_sha, next.verify_summary, next.verified_evidence, next.review_verdict, next.reviewed_sha, next.approved_by,
    next.waive_reason, next.waived_by, next.orca_run_id, next.blocker_note, next.approval_status ?? 'none',
    next.approved_release_by ?? null, next.approved_release_at ?? null, next.approval_note ?? null, next.rollback_sha ?? null,
    progressed ? at : w.last_progress_at, progressed ? reason : w.last_progress, at, w.id);
  const seq = event(db, w.id, at, kind, w.stage, stage, reason, detail);
  if ((!notifyWhenUnchanged && stage === w.stage) || !['awaiting_decision', 'paused', 'done'].includes(stage)) return false;
  localChannels(c).enqueue(db, `dev-${w.id}-${seq}`, `研发工单 ${w.id} · ${stage}\n\n${reason}`, c.outbox.active_channels);
  return c.outbox.active_channels.length > 0;
}

function flushNotice(db: DatabaseSync, c: Config, notify: boolean) {
  if (!notify) return;
  try { localChannels(c).flush(db,Date.now,c.outbox.active_channels); }
  catch { console.warn('研发工单通知投递暂未完成'); }
}

function spawnGit(c: Config, repo: string, args: string[]) {
  const env = cleanEnv(c.cred_proxy.token_env,c.root,c.env_file), windows = process.platform === 'win32';
  const job = windows ? randomUUID() : null;
  // The ref keeper must outlive the CLI's Windows child Job to send abort on owner exit.
  const refTransaction = args[0] === 'update-ref' && args[1] === '--stdin';
  const options = { cwd: repo, env, windowsHide: true, detached: !windows || refTransaction };
  let child;
  if (job) {
    const path = Object.entries(env).find(([key]) => key.toLowerCase() === 'path')?.[1];
    const gitExe = path?.split(delimiter).map(dir => dir.replace(/^"|"$/g, ''))
      .filter(dir => isAbsolute(dir)).map(dir => join(dir, 'git.exe')).find(existsSync);
    if (!gitExe) throw Error('PATH 中未找到 git.exe');
    child = spawn(guardPath, ['--git', String(process.pid), job, gitExe, ...args], options);
  } else {
    child = spawn('git', args, options);
  }
  let stderr = '', failure: Error | undefined, jobEmpty = false, exited = false;
  createInterface({ input: child.stderr }).on('line', line => {
    if (job && line === `GUCHEN_HUB_GIT_JOB_EMPTY=${job}`) jobEmpty = true;
    else stderr += line + '\n';
  });
  child.on('error', error => { failure = error; });
  child.stdin.on('error', error => { failure ??= error; });
  const closed = new Promise<number | null>(resolve => child.once('close', code => { exited = true; resolve(code); }));
  const treeEmpty = () => {
    if (job) return exited && jobEmpty;
    if (!child.pid) return exited;
    try { process.kill(-child.pid, 0); return false; }
    catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
  };
  const stop = async () => {
    if (treeEmpty()) return;
    if (job) {
      if (!exited) spawnSync(guardPath, ['--stop-git', job], {
        env, windowsHide: true, stdio: 'ignore', timeout: 1_000, killSignal: 'SIGKILL'
      });
    } else if (child.pid) {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* Verify the process group below. */ }
    }
    await waitUntil(() => exited && treeEmpty(), 2_000);
    if (!exited) {
      // Closing the keeper's Job handle also stops the tree, but gives no accounting receipt.
      child.kill('SIGKILL');
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
    }
  };
  return { child, closed, treeEmpty, stop, problem: () => stderr.trim() || failure?.message, failure: () => failure };
}

class GitDeadlineError extends Error {
  constructor(command: string) {
    super(`${command} 超时（${gitTimeout} ms）`);
  }
}

async function waitUntil(check: () => boolean, timeout: number) {
  const end = Date.now() + timeout;
  while (!check() && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 20));
}

async function beforeGitDeadline<T>(command: string, run: Promise<T>) {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new GitDeadlineError(command)), gitTimeout);
  });
  try { return await Promise.race([run, deadline]); }
  finally { clearTimeout(timer); }
}

async function git(c: Config, repo: string, ...args: string[]) {
  const proc = spawnGit(c, repo, args), { child } = proc;
  let stdout = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stdin.end();
  let status;
  try { status = await beforeGitDeadline(`git ${args[0]}`, proc.closed); }
  catch (error) {
    await proc.stop();
    if (!proc.treeEmpty()) throw Error(`${(error as Error).message}，未确认进程树已终止`, { cause: error });
    throw error;
  }
  const failure = proc.failure();
  if (failure) throw failure;
  if (!proc.treeEmpty()) throw Error(`git ${args[0]} 未确认进程树已终止`);
  if (status !== 0) throw Error(`git ${args[0]} 失败：${proc.problem() || stdout.trim() || status}`);
  return stdout.trim();
}

function timeoutError(error: Error | undefined, command: string, timeout: number) {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT' ?
    Error(`${command} 超时（${timeout} ms）`, { cause: error }) : null;
}

async function headBranch(c: Config, repo: string) {
  const ref = await git(c, repo, 'symbolic-ref', '--no-recurse', 'HEAD');
  if (!ref.startsWith('refs/heads/')) throw Error('HEAD 须指向本地分支');
  return ref.slice('refs/heads/'.length);
}

export async function createWorkflow(db: DatabaseSync, options: CreateOptions, c = config()) {
  const title = required(options.title, '标题');
  const repo = resolve(await git(c, resolve(required(options.repo, '仓库路径')), 'rev-parse', '--show-toplevel'));
  const branch = options.baseBranch === undefined ? await headBranch(c, repo) : required(options.baseBranch, '目标分支');
  await git(c, repo, 'check-ref-format', `refs/heads/${branch}`);
  const revision = options.baseline === undefined ? 'HEAD' : required(options.baseline, '基线');
  const baseline = await git(c, repo, 'rev-parse', '--verify', '--end-of-options', `${revision}^{commit}`);
  const track: WorkflowTrack = options.track ?? 'release';
  if (track !== 'iter' && track !== 'release') throw Error('未知工作流轨道：' + String(track));
  const projectName = options.project?.trim() || null;
  if (projectName) loadProjectProfile(c.root, projectName);
  const sourceBranch = options.sourceBranch?.trim() || (track === 'iter' ? branch : null);
  const exemptReview = options.exemptReview ?? (track === 'iter');
  const approvalStatus: ApprovalStatus = options.requireApproval === true ? 'pending' : 'none';
  return transaction(db, () => {
    const next = db.prepare('SELECT coalesce(max(CAST(substr(id,2) AS INTEGER)),0)+1 AS n FROM dev_workflows').get()!;
    const id = `W${next.n}`;
    const now = Date.now();
    const reason = '工单已受理';
    db.prepare(`INSERT INTO dev_workflows(id,title,repo_path,base_branch,baseline_sha,scene,dont_do,skip_research,
      exempt_review,require_verify,track,project_name,source_branch,approval_status,stage,last_progress_at,last_progress,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, title, repo, branch, baseline, options.scene?.trim() || '内部工具', options.dontDo?.trim() ?? '',
        Number(options.skipResearch === true), Number(exemptReview === true), Number(options.requireVerify === true),
        track, projectName, sourceBranch, approvalStatus, 'accepted', now, reason, now, now);
    event(db, id, now, 'created', null, 'accepted', reason, {
      baseline_sha: baseline, base_branch: branch, require_verify: options.requireVerify === true,
      track, project_name: projectName, source_branch: sourceBranch, approval_status: approvalStatus
    });
    return workflow(db, id);
  });
}

function dependency(db: DatabaseSync, c: Config, w: Workflow, step: WorkerStep) {
  if (w.stage === 'paused') {
    const researched = w.skip_research || db.prepare(`SELECT 1 FROM dev_dispatches
      WHERE workflow_id=? AND step='research' AND status='succeeded' LIMIT 1`).get(w.id);
    if (!researched) {
      if (step === 'research') return null;
      throw Error('调研成功后才能恢复后续派单');
    }

    if (step === 'rework' && w.rework_count >= c.dev_flow.max_rework) throw Error(cappedReason(c));
    if (step === 'implement') {
      const hasReview = w.rework_count > 0 || w.review_verdict === 'rejected' || w.reviewed_sha !== null || db.prepare(`SELECT 1 FROM dev_dispatches
        WHERE workflow_id=? AND step='review' LIMIT 1`).get(w.id);
      if (hasReview) throw Error('已有审查或返修记录，请按候选状态恢复审查或返修');
    }
    const restoringVerification = needsVerification(w) && ['approved', 'waived', 'exempt'].includes(w.review_verdict);
    if (step === 'review' && !restoringVerification && (w.review_verdict !== 'pending' || w.reviewed_sha === w.candidate_sha))
      throw Error('恢复审查需要未审查的候选 SHA');
  }
  switch (step) {
    case 'research':
      if (w.stage !== 'accepted' && !(w.track === 'iter' && w.stage === 'research')) throw Error('当前阶段不允许调研');
      if (w.skip_research) throw Error('当前阶段不允许调研');
      break;
    case 'implement': {
      if (w.stage === 'paused' || (w.stage === 'accepted' && w.skip_research)) break;
      if (w.track === 'iter' && w.stage === 'implement') break;
      const previous = latestDispatch(db, w.id);
      if (w.stage !== 'research' || previous?.step !== 'research' || previous.status !== 'succeeded')
        throw Error('实施须在调研成功后开始');
      break;
    }
    case 'integrate': {
      const previous = db.prepare(`SELECT orca_task_id FROM dev_dispatches
        WHERE workflow_id=? AND step IN ('implement','rework') AND status='succeeded' ORDER BY id DESC LIMIT 1`).get(w.id);
      if (!w.candidate_sha || !previous) throw Error('合流热更需要已成功结算的实施任务及候选 SHA');
      return previous.orca_task_id ? String(previous.orca_task_id) : null;
    }
    case 'review': {
      if (w.stage === 'awaiting_decision') throw Error('当前候选需先完成显式裁决');
      if (w.stage === 'review' && w.review_verdict === 'rejected' && w.reviewed_sha === w.candidate_sha)
        throw Error('审查已驳回当前候选，请先完成返修');
      const previous = db.prepare(`SELECT orca_task_id FROM dev_dispatches
        WHERE workflow_id=? AND step IN ('implement','integrate','rework') AND status='succeeded' ORDER BY id DESC LIMIT 1`).get(w.id);
      if (!w.candidate_sha || !previous?.orca_task_id) throw Error('审查需要已成功结算的实施或返修任务及候选 SHA');
      return String(previous.orca_task_id);
    }
    case 'rework':
      if (w.review_verdict !== 'rejected' || w.reviewed_sha !== w.candidate_sha) throw Error('返修需要当前候选被审查驳回');
  }
  return null;
}

export function buildDispatchKnowledge(c: Config, db: DatabaseSync, options: KnowledgeOptions = {}) {
  const maxChars = options.maxChars ?? 1600;
  const profile = options.project ? findProjectProfile(c.root, options.project) : undefined;
  const contracts = profile ? resolveCodingContracts(profile, options.files ?? [], options.role) : [];
  const block = contractBlock(contracts, maxChars);
  const remaining = maxChars - block.preamble.length - Number(Boolean(block.preamble));
  const memory = loadScopedKnowledge(db, { ...options, maxChars: remaining });
  return { contract_ids: block.contract_ids, rule_versions: memory.versions,
    preamble: [block.preamble, memory.context].filter(Boolean).join('\n') };
}

function taskSpec(c: Config, w: Workflow, step: WorkerStep, route: Route, body: string | undefined, preamble: string) {
  const header = [
    `# ${w.id} · ${w.title}`,
    `轨道：${w.track === 'iter' ? '项目开发迭代工作流 (iter)' : '完整上线发布工作流 (release)'}。步骤：${step}。模式：${route.label} (${route.active_mode})。角色：${route.role}。`,
    `场景级别：${w.scene}`,
    `不做清单：${w.dont_do || '按工单范围执行'}`,
    `基线：${w.base_branch} @ ${w.baseline_sha}`
  ];
  if (w.track === 'iter') {
    header.push('迭代轨约束：仅验证本次开发改动范围（scoped_verify），禁止全套截图与无关回归；四语仅保键数一致并自动记账，留待发布轨统一终审。');
  } else if (w.project_name) {
    header.push('发布轨约束：执行完整大测试（full_verify）与全 diff 独立审查，未清零账本与未获人工授权前严禁合入主干、推送或部署生产。');
  }
  if (w.project_name) {
    try {
      const profile = loadProjectProfile(c.root, w.project_name);
      const { max_builds_per_iter, reuse_data_volume, protected_branches, forbidden_commands } = profile.safety_rules;
      header.push(`项目红线(${profile.name})：最多构建 ${max_builds_per_iter} 次；复用数据卷=${reuse_data_volume}；保护分支=${protected_branches.join(',')}；禁令=${forbidden_commands.join(' / ') || '无'}。`);
    } catch { /* Profile lookup is optional for custom workspaces without project profiles. */ }
  }
  if (route.read_only) header.push('只读任务。请保留工作树与运行环境原状。');
  if (step === 'integrate') header.push('轻量合流热更步骤：仅做合并、清理临时工作树、构建/热更与改动接口冒烟，不重复运行 Wave 1 已通过的测试。');
  if (step === 'review') header.push(
    `独立审查范围：${w.baseline_sha}..${w.candidate_sha}`,
    '阻塞项限于四类。实际功能缺陷。当前场景可触发的泄露、越权或破坏。违反约定契约或破坏既有功能。核心改动缺少必要验证。',
    '回报针对该 SHA 的 approved 或 rejected 结论及证据。'
  );
  if (step === 'rework') header.push(`返修第 ${w.rework_count + 1}/${c.dev_flow.max_rework} 轮。审查候选：${w.candidate_sha}`);
  if (step === 'implement' || step === 'integrate' || step === 'rework') header.push('回报完整候选提交 SHA 和验证结果。');
  header.push('用本次任务及派单 ID 发出 worker_done 回执。');
  if (preamble) header.unshift(preamble, '');
  return [...header, '', body].join('\n');
}

function orcaEnvironment(c: Config, w: Workflow, previous?: Dispatch) {
  const configured = c.dev_flow.orca_environment;
  if (w.orca_env && w.orca_env !== configured)
    throw Error(`工单 ${w.id} 的 Orca 环境为 ${w.orca_env}，与当前配置 ${configured} 冲突`);
  if (!w.orca_env && (w.orca_run_id || previous?.orca_run_id || previous?.orca_request_id ||
      previous?.orca_task_id || previous?.orca_dispatch_id))
    throw Error(`工单 ${w.id} 缺少历史 Orca 环境，请核实原环境并补录 orca_env`);
  return w.orca_env ?? configured;
}

function orcaCommands(c: Config, environment: string, w: Workflow, route: Route, options: DispatchOptions, depends: string | null,
  preamble: string) {
  const { step, on, repoSelector } = options;
  const worktree = options.worktree ?? (route.read_only ? `path:${w.repo_path}` : 'new-top-level');
  const creates = worktree === 'new-child' || worktree === 'new-top-level';
  if (on && !creates && (!options.worktree || ['current', 'active'].includes(worktree)))
    throw Error('远端派单需要明确的工作树选择器');
  if (on && creates && !repoSelector) throw Error('远端新建工作树需要 --repo-selector');
  if (repoSelector && !creates) throw Error('--repo-selector 仅用于新建工作树');

  const placement = ['--worktree', worktree];
  if (on) placement.push('--on', on);
  if (creates) {
    const base = (step === 'rework' || step === 'review') ? w.candidate_sha ?? w.baseline_sha : w.baseline_sha;
    placement.push('--repo', repoSelector ?? `path:${w.repo_path}`, '--base-branch', base);
    if (route.read_only) placement.push('--setup', 'skip');
  }
  return {
    run: (key: string) => orcaCommand(c,environment,'run-create', ['--objective', `${w.id} · ${w.title} [${key}]`]),
    task: (run: string, key: string) => orcaCommand(c,environment,'task-create', ['--run', run, '--task-title', `${w.id} ${step} · ${w.title} [${key}]`,
      '--spec-file', '-', ...(depends ? ['--deps', JSON.stringify([depends])] : [])],
      options.controlledSpec ?? taskSpec(c, w, step, route, options.spec, preamble)),
    worker: (run: string, task: string, requestId: string) => orcaCommand(c,environment,'worker-start', ['--run', run, '--task', task, ...placement,
      '--agent', route.agent, '--model', route.model, '--effort', route.effort, '--retry-request', requestId, '--full'])
  };
}

function orcaCommand(c: Config, environment: string, action: string, args: string[], stdin?: string): OrcaCommand {
  return {
    executable: c.binaries.orca,
    args: ['orchestration', action, '--environment', environment, ...args, '--json'],
    ...(stdin === undefined ? {} : { stdin })
  };
}

const runOrca = (c: Config): OrcaRunner => ({ executable, args, stdin }) => spawnSync(executable, args, {
  input: stdin, encoding: 'utf8', windowsHide: true, env: cleanEnv(c.cred_proxy.token_env,c.root,c.env_file), timeout: orcaTimeout, killSignal: 'SIGKILL'
});

function record(value: unknown): Detail {
  return value && typeof value === 'object' ? value as Detail : {};
}

function orcaResult(runner: OrcaRunner, command: OrcaCommand) {
  const receipt = runner(command);
  const action = command.args[1];
  const workerStart = action === 'worker-start';
  const timeout = timeoutError(receipt.error, `Orca ${action}`, orcaTimeout);
  let reply: Detail;
  try { reply = record(JSON.parse(receipt.stdout)); }
  catch { throw timeout ?? receipt.error ?? Error(`Orca ${action} 未返回 JSON：${receipt.stderr.trim() || receipt.status}`); }
  const result = record(reply.result);
  if (reply.ok === true && !receipt.error && (workerStart || receipt.status === 0))
    return { result, acceptedError: null, failure: null };

  const error = record(reply.error);
  const reason = error.message ?? result.lastError ?? result.message ?? result.reason ?? result.stage ?? result.failedStage;
  const fallback = receipt.error?.message || receipt.stderr.trim() || (workerStart ? '回执未确认启动' : receipt.status);
  const data = record(error.data);
  if (workerStart && reply.ok === false && findOrcaId(data, 'dispatch')) {
    return { result: data, acceptedError: String(reason || fallback), failure: timeout };
  }
  const failure = timeout ?? Error(`Orca ${action} 失败：${reason || fallback}`);
  const kind = workerStart ? 'dispatch' : action === 'run-create' ? 'run' : 'task';
  if (findOrcaId(result, kind)) return { result, acceptedError: null, failure };
  if (findOrcaId(data, kind)) return { result: data, acceptedError: null, failure };
  throw failure;
}

function findOrcaId(result: Detail, kind: 'run' | 'task' | 'dispatch') {
  const id = result[`${kind}Id`] ?? result[`${kind}_id`] ?? record(result[kind]).id;
  return typeof id === 'string' && id.trim() ? id : null;
}

function reserve(db: DatabaseSync, id: string, step: Dispatch['step'], route: Pick<Route,
  'role' | 'active_mode' | 'model' | 'effort' | 'read_only'>, depends: string | null, target: string | null, at: number,
  meta?: { wave?: number | undefined; laneKey?: string | undefined; verifyMode?: string | undefined }) {
  return Number(db.prepare(`INSERT INTO dev_dispatches(workflow_id,step,role,mode,model,effort,read_only,read_only_enforcement,
    depends_on_task_id,target_sha,status,started_at,wave_index,lane_key,verify_mode) VALUES(?,?,?,?,?,?,?,?,?,?,'running',?,?,?,?)`)
    .run(id, step, route.role, route.active_mode, route.model, route.effort, Number(route.read_only),
      route.read_only ? 'orca_task_intent' : null, depends, target, at,
      meta?.wave ?? 1, meta?.laneKey ?? null, meta?.verifyMode ?? null)
    .lastInsertRowid);
}

function complete(db: DatabaseSync, id: number, status: Outcome, at: number, summary: string | null, error: string | null) {
  db.prepare('UPDATE dev_dispatches SET status=?,finished_at=?,summary=?,error_text=? WHERE id=?')
    .run(status, at, summary, error, id);
}

function dispatch(db: DatabaseSync, id: number) {
  return db.prepare('SELECT * FROM dev_dispatches WHERE id=?').get(id) as unknown as Dispatch | undefined;
}

function withDispatchLock<T>(c: Config, workflowId: string, run: () => T) {
  const path = realpathSync.native(c.state_db) + `.launch-${workflowId}.lock`;
  return withProcessLock(path, `工单 ${workflowId} 的 Orca 派单锁仍在使用，请等待当前操作结束`, run);
}

export function dispatchStep(db: DatabaseSync, c: Config, id: string, options: DispatchOptions, runner = runOrca(c)) {
  const { step, size, dryRun } = options;
  if (!workerSteps.includes(step)) throw Error(`未知派单步骤：${step}`);
  const prepare = () => {
    const w = workflow(db, id);
    requireIdle(db, w, 0, { step, laneKey: options.laneKey });
    const environment = orcaEnvironment(c, w, latestDispatch(db,id));
    const depends = dependency(db, c, w, step);
    if (step === 'rework' && w.rework_count >= c.dev_flow.max_rework) return { w, capped: true as const };
    const route = resolveRole(c, step === 'rework' ? 'implement' : step, size);
    const knowledge = options.controlledSpec === undefined ? buildDispatchKnowledge(c, db, {
      project: w.project_name ?? undefined, role: route.role, files: options.files, trackHits: !dryRun
    }) : { contract_ids: [], rule_versions: [], preamble: '' };
    const verifyMode = options.verifyMode ?? (step === 'integrate' ? 'smoke' : w.track === 'iter' ? 'scoped' : 'full');
    return { w, route, depends, environment, on: options.on, target: step === 'review' ? w.candidate_sha : null,
      wave: options.wave ?? 1, laneKey: options.laneKey, verifyMode,
      knowledge, commands: orcaCommands(c, environment, w, route, options, depends, knowledge.preamble), capped: false as const };
  };
  if (dryRun) {
    const p = prepare();
    if (p.capped) throw Error(cappedReason(c));
    const run = p.w.orca_run_id ?? '<run-id>';
    const key = `${id}/dispatch-<id>`;
    const commands = [...(p.w.orca_run_id ? [] : [p.commands.run(key)]), p.commands.task(run, key),
      p.commands.worker(run, '<task-id>', '<request-id>')];
    return { dry_run: true, workflow_id: id, step, route: p.route, depends_on_task_id: p.depends, target_sha: p.target,
      injected_knowledge: p.knowledge,
      read_only_enforcement: p.route.read_only ? 'orca_task_intent' : null,
      commands: commands.map(call => ({ ...call, command_line: '& ' + [call.executable, ...call.args]
        .map(arg => `'${arg.replaceAll("'", "''")}'`).join(' ') })) };
  }

  // Check the ID before using it in the lock path. The plan is revalidated under the lock.
  workflow(db, id);
  const result = withDispatchLock(c, id, () => launchDispatch(db, c, id, step, prepare, runner));
  flushNotice(db, c, result.notify);
  if ('error' in result) throw Error(result.error);
  return { workflow_id: id, ...result.receipt };
}

function launchDispatch(db: DatabaseSync, c: Config, id: string, step: WorkerStep,
  prepare: () => { w: Workflow; capped: true } | { w: Workflow; route: Route; depends: string | null; environment: string; on: string | undefined;
    target: string | null; wave: number; laneKey: string | undefined; verifyMode: string;
    knowledge: ReturnType<typeof buildDispatchKnowledge>; commands: ReturnType<typeof orcaCommands>; capped: false }, runner: OrcaRunner) {
  const started = transaction(db, () => {
    const p = prepare();
    const now = Date.now();
    if (p.capped) return { capped: true as const, notify: move(db, c, p.w, now, 'awaiting_decision', 'blocked',
      cappedReason(c), { step, rework_count: p.w.rework_count }, { blocker_note: cappedReason(c) }) };
    // Reserve the environment before run-create can take effect remotely.
    db.prepare('UPDATE dev_workflows SET orca_env=? WHERE id=? AND orca_env IS NULL').run(p.environment,id);
    const dispatchId = reserve(db, id, step, p.route, p.depends, p.target, now, {
      wave: p.wave, laneKey: p.laneKey, verifyMode: p.verifyMode
    });
    const key = `${id}/dispatch-${dispatchId}`;
    const lease = now + orcaLease;
    db.prepare(`UPDATE dev_dispatches SET orca_run_id=?,orca_phase='reserved',orca_request_key=?,orca_lease_until=? WHERE id=?`)
      .run(p.w.orca_run_id, key, lease, dispatchId);
    const detail = { ...p.route, step, dispatch_id: dispatchId, depends_on_task_id: p.depends, target_sha: p.target,
      injected_knowledge: p.knowledge,
      read_only_enforcement: p.route.read_only ? 'orca_task_intent' : null,
      orca_request_key: key, orca_env: p.environment };
    move(db, c, p.w, now, step, 'dispatched', `已进入 ${step}，派单 #${dispatchId}`, detail,
      { rework_count: p.w.rework_count + Number(step === 'rework') });
    return { ...p, dispatchId, key, lease, detail };
  });
  if (started.capped) return { notify: started.notify, error: cappedReason(c) } as const;
  const { commands, dispatchId, key, detail } = started;
  let lease = started.lease;
  let run = started.w.orca_run_id;
  let task: string | null = null;
  let worker: string | null = null;
  let requestId: string | null = null;
  let phase = 'reserved';
  let error: string | null = null;
  let status: Dispatch['status'] = 'running';
  const save = (nextPhase: string) => {
    lease = transaction(db, () => {
      const at = Date.now(), until = at + orcaLease;
      if (nextPhase === 'worker-start' && lease <= at) throw Error(`Orca 派单 #${dispatchId} 启动租约已失效`);
      const updated = db.prepare(`UPDATE dev_dispatches SET orca_phase=?,orca_run_id=?,orca_task_id=?,orca_dispatch_id=?,orca_lease_until=?,
        orca_request_id=?,orca_request_on=?
        WHERE id=? AND status='running' AND orca_request_key=? AND orca_lease_until=? AND orca_phase=?
        AND (?<>'worker-start' OR orca_dispatch_id IS NULL)`)
        .run(nextPhase, run, task, worker, until, requestId, requestId ? started.on ?? null : null,
          dispatchId, key, lease, phase, nextPhase);
      if (!updated.changes) throw Error(`Orca 派单 #${dispatchId} 已被对账或结算`);
      if (nextPhase === 'run-received') db.prepare('UPDATE dev_workflows SET orca_run_id=?,updated_at=? WHERE id=?')
        .run(run, at, id);
      return until;
    });
    phase = nextPhase;
  };
  const call = (command: OrcaCommand) => {
    save(command.args[1]!);
    return orcaResult(runner, command);
  };
  // The process lock spans the last reservation check, worker-start and receipt persistence.
  // No main-database write transaction remains open across an Orca call.
  try {
    if (!run) {
      const { result, failure } = call(commands.run(key));
      run = findOrcaId(result, 'run');
      if (run) save('run-received');
      if (failure || !run) throw failure ?? Error('Orca 回执缺少 run ID');
    }
    const taskReceipt = call(commands.task(run, key));
    task = findOrcaId(taskReceipt.result, 'task');
    if (task) save('task-received');
    if (taskReceipt.failure || !task) throw taskReceipt.failure ?? Error('Orca 回执缺少 task ID');

    requestId = randomUUID();
    const { result, acceptedError, failure } = call(commands.worker(run, task, requestId));
    worker = findOrcaId(result, 'dispatch');
    if (worker) save('worker-received');
    if (failure || !worker) throw failure ?? Error('Orca worker-start 回执缺少 dispatch ID');
    if (acceptedError !== null || result.state !== 'ready') {
      status = acceptedError === null && result.state === 'failed' ? 'failed' : 'paused';
      const disposition = acceptedError !== null ? record(result.recovery).disposition : undefined;
      const state = disposition ?? result.state ?? 'unknown';
      const stage = result.stage ?? result.failedStage;
      const reason = acceptedError ?? result.lastError;
      error = `Orca 派单 ${worker} 状态 ${state}${stage ? `（${stage}）` : ''}${reason ? `：${reason}` : ''}`;
    }
  } catch (failure) {
    status = 'paused';
    error = failure instanceof Error ? failure.message : String(failure);
  }

  const receipt = { ...detail, orca_run_id: run, orca_task_id: task, orca_dispatch_id: worker, orca_phase: phase,
    orca_request_id: phase === 'worker-start' || phase === 'worker-received' ? requestId : null };
  const notify = transaction(db, () => {
    const w = workflow(db, id);
    const now = Date.now();
    const updated = db.prepare(`UPDATE dev_dispatches SET orca_run_id=?,orca_task_id=?,orca_dispatch_id=?,status=?,error_text=?,
      finished_at=?,orca_phase=?,orca_lease_until=NULL WHERE id=? AND status='running' AND orca_lease_until=?`)
      .run(run, task, worker, status, error, status === 'failed' ? now : null, phase === 'worker-received' && !error ? 'ready' : phase,
        dispatchId, lease);
    if (!updated.changes) throw Error(`Orca 派单 #${dispatchId} 已被对账或结算`);
    if (error !== null) {
      return move(db, c, w, now, 'paused', 'paused', error, receipt, { orca_run_id: run, blocker_note: error });
    }
    db.prepare('UPDATE dev_workflows SET updated_at=? WHERE id=?').run(now, id);
    event(db, id, now, 'dispatched', step, step, `Orca 派单 #${dispatchId} 已启动`, receipt);
    return false;
  });
  return error === null ? { notify, receipt } : { notify, error };
}

function needsOrcaTask(step: unknown, task: unknown) {
  return (step === 'implement' || step === 'rework') && !task;
}

const workerPhases = ['worker-start', 'worker-received', 'ready'];
const preWorkerPhases = ['reserved', 'run-create', 'run-received', 'task-create', 'task-received'];

function queryOrca(c: Config, environment: string, runner: OrcaRunner, action: string, args: string[]) {
  const { result, failure } = orcaResult(runner, orcaCommand(c,environment,action,[...args,'--full']));
  if (failure) throw failure;
  return result;
}

function workerRequest(c: Config, environment: string, d: Dispatch, runner: OrcaRunner) {
  const lookup = queryOrca(c,environment,runner, 'request-show', ['--request', d.orca_request_id!,
    ...(d.orca_request_on ? ['--on', d.orca_request_on] : [])]);
  const state = lookup.state;
  if (lookup.requestId !== d.orca_request_id || (state !== 'absent' && lookup.method !== 'orchestration.workerStart'))
    throw Error('Orca worker-start 请求回执身份不一致');
  if (state !== 'absent' && state !== 'pending' && state !== 'in_progress' && state !== 'completed' && state !== 'failed')
    throw Error('Orca worker-start 请求状态无法核实');
  const receipt = record(lookup.receipt);
  const worker = state === 'absent' ? null : findOrcaId(receipt, 'dispatch') ?? findOrcaId(record(receipt.accepted), 'dispatch');
  return { state, receipt, worker };
}

// Locate a lost worker-start reply. Reconciliation still has to prove the Run and Task before binding it.
export function lookupWorkerDispatch(db: DatabaseSync, c: Config, id: number, runner: OrcaRunner) {
  const d = dispatch(db, id);
  if (!d?.orca_request_id) return null;
  const env = orcaEnvironment(c, workflow(db, d.workflow_id), d);
  const { state, worker } = workerRequest(c, env, d, runner);
  if (state === 'pending' || state === 'in_progress') throw Error('Orca 启动请求仍在处理中');
  if (worker || !d.orca_task_id || state !== 'absent') return worker;
  const byTask = queryOrca(c, env, runner, 'dispatch-show', ['--task', d.orca_task_id]);
  const value = record(byTask.dispatch).id;
  return typeof value === 'string' ? value : null;
}

function confirmNoWorker(c: Config, environment: string, d: Dispatch, run: string | null, runner: OrcaRunner) {
  if (!d.orca_request_id && d.orca_phase && preWorkerPhases.includes(d.orca_phase)) return;

  if (d.orca_request_id) {
    const { state, receipt, worker } = workerRequest(c,environment,d,runner);
    if (state === 'pending' || state === 'in_progress') throw Error(`Orca worker-start 请求仍为 ${state}，拒绝放弃`);
    if (worker) throw Error(`Orca worker-start 请求已生成派单 ${worker}，请先对账绑定并结算`);
    const emptyEffects = (value: unknown) => Array.isArray(value) && value.length === 0;
    const failedWithoutEffects = (state === 'failed' || (state === 'completed' && receipt.state === 'failed')) &&
      emptyEffects(receipt.effects) && emptyEffects(receipt.residualResources);
    if (state !== 'absent' && !failedWithoutEffects) throw Error('Orca worker-start 请求未确认无副作用，拒绝放弃');
  }

  // An absent request receipt can also mean it was pruned. Check the launch's Task on the Run home.
  if (!run) throw Error('缺少已保存的 Orca Run ID，无法确认启动无副作用');
  const list = queryOrca(c,environment,runner, 'task-list', ['--run', run]);
  if (list.runId !== run || !Array.isArray(list.tasks) || list.count !== list.tasks.length)
    throw Error('Orca Run 的 Task 查询结果不完整，拒绝放弃');
  if (d.orca_task_id) {
    const found = queryOrca(c,environment,runner, 'dispatch-show', ['--task', d.orca_task_id]);
    const worker = record(found.dispatch).id;
    if (worker) throw Error(`Orca Task 已生成派单 ${worker}，请先对账绑定并结算`);
    const task = list.tasks.map(record).find(task => task.id === d.orca_task_id && task.run_id === run);
    if (found.dispatch === null && task?.status === 'pending') return;
  } else if (list.tasks.length === 0) {
    const history = queryOrca(c,environment,runner, 'run-show', ['--id', run]);
    const removed = record(history.removedWork);
    if (record(history.run).id === run && removed.coverage === 'complete' && removed.dispatches === 0) return;
  }
  throw Error('缺少能确认 Orca 启动无副作用的 Task 或历史证据，拒绝放弃');
}

export function reconcileDispatch(db: DatabaseSync, c: Config, id: number,
  options: { orcaDispatch?: string | undefined; orcaTask?: string | undefined; abandon?: boolean; reason?: string | undefined }, runner = runOrca(c)) {
  const { orcaDispatch, orcaTask, abandon, reason } = options;
  if (abandon ? orcaDispatch !== undefined || orcaTask !== undefined : orcaDispatch === undefined || reason !== undefined)
    throw Error('用法：dev-reconcile <派单ID> --orca-dispatch <ID> [--orca-task <ID>] 或 --abandon --reason <理由>');
  const current = () => {
    const d = dispatch(db, id);
    const backfill = d?.orca_dispatch_id && needsOrcaTask(d.step, d.orca_task_id);
    if (!d || d.step === 'fast_forward' || (!backfill && d.status !== 'running' && d.status !== 'paused'))
      throw Error(`派单 #${id} 不存在或已结算，Orca 对账仅适用于未结算的工作派单`);
    if (d.orca_dispatch_id && (abandon || !backfill))
      throw Error(`派单 #${id} 已绑定 Orca ${d.orca_dispatch_id}，请执行 dev-settle ${id}`);
    return d;
  };
  const notify = withDispatchLock(c, current().workflow_id, () => {
    const d = current();
    const now = Date.now();
    if ((d.orca_lease_until ?? 0) > now) throw Error(`Orca 派单 #${id} 启动租约尚未到期`);
    const w = workflow(db, d.workflow_id);
    const environment = orcaEnvironment(c,w,d);
    const run = d.orca_run_id ?? w.orca_run_id;
    const detail = { dispatch_id: id, orca_env: environment, orca_phase: d.orca_phase, orca_request_key: d.orca_request_key, orca_request_id: d.orca_request_id,
      orca_run_id: run, orca_task_id: d.orca_task_id };
    if (abandon) {
      const note = `已放弃 Orca 派单 #${id}：${required(reason, '放弃理由')}`;
      confirmNoWorker(c,environment,d,run,runner);
      return transaction(db, () => {
        const at = Date.now();
        complete(db, id, 'failed', at, null, note);
        db.prepare("UPDATE dev_dispatches SET orca_phase='abandoned',orca_lease_until=NULL WHERE id=?").run(id);
        return move(db, c, w, at, 'paused', 'reconciled', note, { ...detail, action: 'abandon' }, { blocker_note: note });
      });
    }
    if (!d.orca_dispatch_id && d.orca_phase && !workerPhases.includes(d.orca_phase))
      throw Error(`Orca 派单 #${id} 停在 ${d.orca_phase}，尚未进入 worker-start，无法绑定`);
    const worker = required(orcaDispatch, 'Orca 派单 ID');
    if (d.orca_dispatch_id && d.orca_dispatch_id !== worker) throw Error(`只能按原 Orca Dispatch ID ${d.orca_dispatch_id} 核回 Task ID`);
    if (!d.orca_dispatch_id && !d.orca_task_id && !d.orca_request_id) throw Error('缺少已保存的 Orca Task 或请求证据，拒绝绑定');
    const suppliedTask = orcaTask === undefined ? null : required(orcaTask, 'Orca 任务 ID');
    if (d.orca_task_id && suppliedTask && suppliedTask !== d.orca_task_id) throw Error('Orca 任务 ID 与已保存回执不一致');
    if (!run && !d.orca_dispatch_id) throw Error('缺少已保存的 Orca Run ID，无法核对派单归属');
    if (!d.orca_dispatch_id && !d.orca_task_id && workerRequest(c,environment,d,runner).worker !== worker)
      throw Error('Orca worker-start 请求回执无法证明该 Dispatch 的归属');
    const result = queryOrca(c,environment,runner, 'worker-show', ['--dispatch', worker]);
    const external = record(result.dispatch);
    const externalRun = findOrcaId(external, 'run');
    if (external.id !== worker || !externalRun || (run && externalRun !== run) || (w.orca_run_id && w.orca_run_id !== externalRun))
      throw Error('Orca 派单回执的 Dispatch ID 或 Run ID 与工单不一致');
    const externalTask = findOrcaId(external, 'task');
    const expectedTask = d.orca_task_id ?? suppliedTask;
    const task = externalTask ?? expectedTask;
    if (!task) throw Error('Orca 派单回执缺少 Task ID，请提供 --orca-task <ID> 用于核对');
    if (expectedTask && externalTask && expectedTask !== externalTask) throw Error('Orca 派单回执的 Task ID 与工单不一致');
    if (!externalTask) {
      const byTask = record(queryOrca(c,environment,runner, 'dispatch-show', ['--task', task]).dispatch);
      if (byTask.id !== worker || findOrcaId(byTask, 'run') !== externalRun || findOrcaId(byTask, 'task') !== task)
        throw Error('Orca Task 回执与派单归属不一致');
    }
    return transaction(db, () => {
      if (db.prepare('SELECT 1 FROM dev_dispatches WHERE id<>? AND orca_dispatch_id=?').get(id, worker))
        throw Error('Orca 派单 ID 已绑定');
      if (db.prepare('SELECT 1 FROM dev_dispatches WHERE id<>? AND orca_task_id=?').get(id, task)) throw Error('Orca 任务 ID 已绑定');
      const at = Date.now();
      const reconciled = { ...detail, orca_run_id: externalRun, orca_task_id: task, orca_dispatch_id: worker };
      if (d.orca_dispatch_id) {
        const updated = db.prepare(`UPDATE dev_dispatches SET orca_run_id=?,orca_task_id=?,orca_lease_until=NULL
          WHERE id=? AND status=? AND orca_dispatch_id=? AND orca_task_id IS ?`)
          .run(externalRun, task, id, d.status, worker, d.orca_task_id);
        if (!updated.changes) throw Error(`派单 #${id} 已更新，请重新核对`);
        const latest = workflow(db, w.id);
        if (latest.orca_run_id && latest.orca_run_id !== externalRun) throw Error('工单 Orca Run ID 已更新，请重新核对');
        db.prepare('UPDATE dev_workflows SET orca_run_id=?,updated_at=? WHERE id=? AND orca_run_id IS NULL')
          .run(externalRun, at, w.id);
        event(db, w.id, at, 'reconciled', latest.stage, latest.stage, `已按原 Orca 派单 ${worker} 核回 Task ID`,
          { ...reconciled, action: 'backfill-task' });
        return false;
      }
      const updated = db.prepare(`UPDATE dev_dispatches SET status='paused',orca_run_id=?,orca_task_id=?,orca_dispatch_id=?,orca_phase='reconciled',
        orca_lease_until=NULL WHERE id=? AND status IN ('running','paused')`).run(externalRun, task, worker, id);
      if (!updated.changes) throw Error(`派单 #${id} 已结算`);
      const note = `已核对 Orca 派单 ${worker}，请执行 dev-settle ${id}`;
      return move(db, c, w, at, 'paused', 'reconciled', note,
        { ...reconciled, action: 'bind' }, { orca_run_id: externalRun, blocker_note: note });
    });
  });
  flushNotice(db, c, notify);
  return dispatch(db, id);
}

function needsVerification(w: Workflow) {
  return w.require_verify === 1 && w.verified_sha !== w.candidate_sha;
}

function needsReleaseApproval(w: Workflow) {
  return w.approval_status === 'pending' || w.approval_status === 'rejected';
}

function allowsFastForward(w: Workflow) {
  return !!w.candidate_sha && !needsVerification(w) && !needsReleaseApproval(w) && (w.review_verdict === 'exempt' ||
    (['approved', 'waived'].includes(w.review_verdict) && w.reviewed_sha === w.candidate_sha));
}

export function settleDispatch(db: DatabaseSync, c: Config, id: number, options: SettleOptions) {
  const { outcome, verdict } = options;
  const by = options.by === undefined ? null : required(options.by, '操作者');
  const evidence = options.evidence === undefined ? null : required(options.evidence, '验证证据引用');
  if (outcome !== 'succeeded' && outcome !== 'failed') throw Error(`未知结算结果：${outcome}`);
  const notify = transaction(db, () => {
    const d = dispatch(db, id);
    if (!d || (d.status !== 'running' && d.status !== 'paused')) throw Error(`派单 #${id} 不存在或已结算`);
    if (!d.orca_dispatch_id) throw Error(`派单 #${id} 尚未收到 Orca 启动回执`);
    if (outcome === 'succeeded' && needsOrcaTask(d.step, d.orca_task_id))
      throw Error(`派单 #${id} 缺少 Orca Task ID，请先执行 dev-reconcile ${id} --orca-dispatch ${d.orca_dispatch_id} 核回`);
    const w = workflow(db, d.workflow_id);
    const now = Date.now();
    if ((d.orca_lease_until ?? 0) > now) throw Error(`Orca 派单 #${id} 启动租约尚未到期`);
    const summary = options.summary?.trim() || null;
    const detail = { dispatch_id: id, step: d.step, mode: d.mode, model: d.model, effort: d.effort,
      target_sha: d.target_sha, summary, outcome, by, evidence, read_only_enforcement: d.read_only_enforcement };
    if (outcome === 'failed') {
      const error = options.error?.trim() || summary || `派单 #${id} 执行失败`;
      complete(db, id, outcome, now, summary, error);
      return move(db, c, w, now, 'paused', 'paused', error, detail, { blocker_note: error });
    }

    let stage = d.status === 'paused' && d.step !== 'fast_forward' ? d.step : w.stage;
    let reason = `${d.step} 派单 #${id} 已结算`;
    const change: Partial<Workflow> = {};
    if (d.step === 'implement' || d.step === 'integrate' || d.step === 'rework') {
      const commit = required(options.commit, '候选 SHA').toLowerCase();
      if (!fullSha.test(commit)) throw Error('候选 SHA 必须是完整 Git 提交 SHA');
      if (commit !== w.candidate_sha) {
        Object.assign(change, { candidate_sha: commit, verified_sha: null, verify_summary: null,
          verified_evidence: null, review_verdict: 'pending', reviewed_sha: null, approved_by: null, waive_reason: null, waived_by: null });
      }
      if (w.exempt_review) change.review_verdict = 'exempt';
      if (w.track === 'iter' && w.project_name) {
        let skipped = options.skippedChecks ?? [];
        if (!skipped.length && options.changedFiles?.length) {
          try {
            const plan = resolveIterVerification(loadProjectProfile(c.root, w.project_name), options.changedFiles);
            skipped = plan.skipped_release_checks;
          } catch { /* Keep explicit skippedChecks when profile lookup is unavailable. */ }
        }
        recordLedgerEntry(db, {
          projectName: w.project_name,
          branch: w.source_branch ?? w.base_branch,
          workflowId: w.id,
          commitSha: commit,
          changedFiles: options.changedFiles,
          pendingI18nKeys: options.pendingI18n,
          skippedChecks: skipped,
          dataOpsNote: options.dataOps
        }, now);
      }
    } else if (d.step === 'review') {
      if (verdict !== 'approved' && verdict !== 'rejected') throw Error('审查结算需要 approved 或 rejected 裁决');
      if (!d.target_sha || d.target_sha !== w.candidate_sha ||
          (options.commit !== undefined && options.commit.trim().toLowerCase() !== d.target_sha))
        throw Error('审查 SHA 与派单候选不一致');
      Object.assign(change, { review_verdict: verdict, reviewed_sha: d.target_sha, approved_by: verdict === 'approved' ? by : null,
        waive_reason: null, waived_by: null });
      if (verdict === 'rejected' && w.rework_count >= c.dev_flow.max_rework) {
        stage = 'awaiting_decision';
        change.blocker_note = cappedReason(c);
      }
      reason = verdict === 'approved' ? '候选审查通过' : change.blocker_note ?? '候选审查驳回，等待返修';
    }
    const verify = options.verify?.trim();
    const candidate = change.candidate_sha ?? w.candidate_sha;
    if ((verify || evidence) && candidate && d.step !== 'research') {
      change.verified_sha = candidate;
      change.verify_summary = verify || null;
      change.verified_evidence = evidence;
    }
    if (d.step !== 'research' && allowsFastForward({ ...w, ...change })) stage = 'ready_to_ff';
    complete(db, id, outcome, now, summary, null);
    return move(db, c, w, now, stage, 'settled', reason, { ...detail, candidate_sha: candidate,
      review_verdict: change.review_verdict ?? w.review_verdict, verified_sha: change.verified_sha ?? null,
      verify_summary: verify ?? null }, change);
  });
  flushNotice(db, c, notify);
  return db.prepare('SELECT * FROM dev_dispatches WHERE id=?').get(id);
}

export async function prepareRelease(db: DatabaseSync, c: Config, options: {
  project: string; branch: string; repo: string; baseBranch?: string | undefined;
  title?: string | undefined; baseline?: string | undefined;
}) {
  const profile = loadProjectProfile(c.root, required(options.project, '项目名称'));
  const sourceBranch = required(options.branch, '来源开发分支');
  const baseBranch = options.baseBranch?.trim() || profile.default_base_branch;
  const ledger = listLedger(db, { projectName: profile.name, branch: sourceBranch, status: 'open' });
  const title = options.title?.trim() || `发布 ${profile.name} (${sourceBranch} → ${baseBranch})`;
  const created = await createWorkflow(db, {
    title,
    repo: options.repo,
    baseBranch,
    baseline: options.baseline,
    scene: '完整上线发布',
    dontDo: `严禁跳过全量测试或未授权执行：${profile.safety_rules.forbidden_commands.join(' / ')}`,
    skipResearch: true,
    exemptReview: !profile.release_verify.require_code_review,
    requireVerify: true,
    track: 'release',
    project: profile.name,
    sourceBranch,
    requireApproval: profile.release_verify.require_explicit_approval
  }, c);
  return {
    workflow: created,
    profile: { name: profile.name, release_verify: profile.release_verify, safety_rules: profile.safety_rules },
    ledger
  };
}

export function approveRelease(db: DatabaseSync, c: Config, id: string, options: {
  by: string; note: string; rollbackSha?: string | undefined;
}) {
  const by = required(options.by, '审批人');
  const note = required(options.note, '审批说明');
  const rollback = options.rollbackSha?.trim().toLowerCase() || null;
  if (rollback && !fullSha.test(rollback)) throw Error('回滚 SHA 必须是完整 Git 提交 SHA');
  const notify = transaction(db, () => {
    const w = workflow(db, id);
    requireIdle(db, w);
    if (w.track !== 'release') throw Error('仅完整上线发布轨 (release) 工单支持 release-approve');
    if (!w.candidate_sha) throw Error('上线审批需要已绑定的候选 SHA');
    if (needsVerification(w)) throw Error('上线审批前必须先通过全量验证（full_verify）');
    const reviewReady = w.review_verdict === 'exempt' ||
      (['approved', 'waived'].includes(w.review_verdict) && w.reviewed_sha === w.candidate_sha);
    if (!reviewReady) throw Error('上线审批前必须完成绑定当前候选 SHA 的独立审查或显式放行');
    if (w.project_name) {
      const profile = loadProjectProfile(c.root, w.project_name);
      if (profile.release_verify.require_i18n_review) {
        const ledger = listLedger(db, {
          projectName: w.project_name,
          branch: w.source_branch ?? undefined,
          status: 'open'
        });
        if (ledger.pending_i18n_keys.length) {
          throw Error(`尚有 ${ledger.pending_i18n_keys.length} 个四语键未完成独立审核清零：${ledger.pending_i18n_keys.join(', ')}`);
        }
      }
    }
    const at = Date.now();
    const rollbackSha = rollback ?? w.baseline_sha;
    return move(db, c, w, at, 'ready_to_ff', 'approved_release', `上线审批已通过（${by}）：${note}`, {
      candidate_sha: w.candidate_sha, by, note, rollback_sha: rollbackSha
    }, {
      approval_status: 'approved',
      approved_release_by: by,
      approved_release_at: at,
      approval_note: note,
      rollback_sha: rollbackSha
    });
  });
  flushNotice(db, c, notify);
  return workflow(db, id);
}

export function waiveWorkflow(db: DatabaseSync, c: Config, id: string, input: string, actor?: string) {
  const reason = required(input, '放行理由');
  const by = actor === undefined ? null : required(actor, '操作者');
  if (!/\p{Script=Han}/u.test(reason)) throw Error('放行须填写中文理由');
  transaction(db, () => {
    const w = workflow(db, id);
    requireIdle(db, w);
    if (!w.candidate_sha) throw Error('裁决放行需要候选 SHA');
    const nextStage: Stage = (needsVerification(w) || needsReleaseApproval(w)) ? 'review' : 'ready_to_ff';
    move(db, c, w, Date.now(), nextStage, 'waived', reason, { candidate_sha: w.candidate_sha, by },
      { review_verdict: 'waived', reviewed_sha: w.candidate_sha, approved_by: null, waive_reason: reason, waived_by: by });
  });
  return workflow(db, id);
}

export async function fastForwardWorkflow(db: DatabaseSync, c: Config, id: string) {
  const path = workflow(db, id).repo_path;
  let target: { repo: string } | Error;
  let lock: DatabaseSync | undefined;
  try {
    const repo = realpathSync.native(path);
    if (realpathSync.native(await git(c, repo, 'rev-parse', '--show-toplevel')) !== repo) throw Error('仓库根目录已变化');
    const gitDir = realpathSync.native(resolve(repo, await git(c, repo, 'rev-parse', '--git-common-dir')));
    lock = acquireProcessLock(join(gitDir, 'guchen-hub-fast-forward.lock'), `仓库 ${repo} 的快进执行锁仍在使用，请等待当前操作结束`);
    target = { repo };
  } catch (cause) {
    if (cause instanceof ProcessLockBusyError) throw cause;
    target = Error(`快进无法读取仓库或 Git 元数据：${String(cause)}`, { cause });
  }
  let result;
  try { result = await executeFastForward(db, c, id, target); }
  finally { lock?.close(); }
  flushNotice(db, c, result.notify);
  if (result.error !== null) throw Error(result.error);
  return workflow(db, id);
}

async function targetRefLocks(c: Config, repo: string, branch: string) {
  const paths = (await git(c, repo, 'rev-parse', '--git-path', 'HEAD.lock', '--git-path', `refs/heads/${branch}.lock`)).split(/\r?\n/);
  if (paths.length !== 2) throw Error('快进拒绝：无法解析 Git 引用锁路径');
  return paths.map(path => resolve(repo,path));
}

const refLockExists = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
class RefCleanupUnconfirmed extends Error {}

async function withTargetRefs(c: Config, repo: string, branch: string, sha: string,
  run: (assertHeld: () => void) => Promise<void>, candidate?: string) {
  const ref = `refs/heads/${branch}`;
  const paths = await targetRefLocks(c, repo, branch);
  const proc = spawnGit(c, repo, ['update-ref', '--stdin']), { child } = proc;
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const replies = new Set<string>();
  let prepared: (() => void) | undefined;
  const ready = new Promise<boolean>(resolve => { prepared = () => resolve(true); });
  lines.on('line', line => {
    replies.add(line);
    if (line === 'prepare: ok') prepared?.();
  });
  let failure: unknown;
  try {
    const commands = candidate ? `option no-deref\nupdate ${ref} ${candidate} ${sha}` : `verify HEAD ${sha}`;
    child.stdin.write(`start\n${commands}\nprepare\n`);
    if (!await beforeGitDeadline('git update-ref prepare', Promise.race([ready, proc.closed.then(() => false)])))
      throw Error(`快进时目标分支引用或工作树 HEAD 已变化，目标分支应为 ${branch}：${proc.problem() || 'Git 引用锁未取得'}`);
    if (await headBranch(c, repo) !== branch) throw Error(`快进工作树 HEAD 已变化，目标分支应为 ${branch}`);
    // Git locks HEAD as part of preparing an update to its checked-out branch.
    if (!paths.every(refLockExists))
      throw Error('快进未同时取得目标引用和工作树 HEAD 锁');
    const assertHeld = () => {
      if (child.exitCode !== null || child.signalCode !== null || child.stdin.destroyed)
        throw Error('快进工作树同步时 Git 引用锁已释放');
    };
    assertHeld();
    await run(assertHeld);
    assertHeld();
    if (candidate) {
      child.stdin.end('commit\n');
      const code = await beforeGitDeadline('git update-ref commit', proc.closed);
      if (code !== 0 || !replies.has('commit: ok')) throw Error(`git update-ref commit 失败：${proc.problem() || '未确认提交'}`);
    }
  } catch (error) { failure = error; }

  if (!child.stdin.writableEnded && !child.stdin.destroyed) child.stdin.end('abort\n');
  if (failure instanceof GitDeadlineError) {
    // A prepared Git can release its own lockfiles when it receives abort.
    await waitUntil(proc.treeEmpty, 1_000);
    if (!proc.treeEmpty()) await proc.stop();
  } else {
    try {
      const code = await beforeGitDeadline('git update-ref abort', proc.closed);
      if (!failure && !candidate && (code !== 0 || !replies.has('abort: ok')))
        failure = Error(`git update-ref abort 失败：${proc.problem() || '未确认放弃事务'}`);
    } catch (error) {
      failure = error;
      await proc.stop();
    }
  }
  lines.close();
  let locksGone = false;
  try { locksGone = !paths.some(refLockExists); }
  catch { /* Treat inaccessible lock paths as unconfirmed. */ }
  const treeEmpty = proc.treeEmpty();
  if (!treeEmpty || !locksGone) {
    const reason = [!treeEmpty && '未确认进程树已终止', !locksGone && '未确认目标引用和 HEAD 锁已清除'].filter(Boolean).join('，');
    throw new RefCleanupUnconfirmed(`${failure instanceof Error ? failure.message : 'Git 引用事务清理失败'}，${reason}`, { cause: failure });
  }
  if (failure) throw failure;
}

async function checkGitOperation(c: Config, repo: string) {
  const markers = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REBASE_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer', 'BISECT_START'];
  const paths = (await git(c, repo, 'rev-parse', ...markers.flatMap(marker => ['--git-path', marker]))).split(/\r?\n/);
  if (paths.length !== markers.length) throw Error('快进拒绝：无法解析 Git 中间态路径');
  const active = markers.filter((_, index) => lstatSync(resolve(repo, paths[index]!), { throwIfNoEntry: false }) !== undefined);
  if (active.length) throw Error(`快进拒绝：存在未结束的 Git 操作（${active.join('、')}）`);
}

async function executeFastForward(db: DatabaseSync, c: Config, id: string, target: { repo: string } | Error) {
  const waitForRefCleanup = async (branch: string) => {
    try {
      if (target instanceof Error) throw target;
      const paths = await targetRefLocks(c, target.repo, branch);
      await waitUntil(() => !paths.some(refLockExists), 6_000);
      if (paths.some(refLockExists)) throw Error('引用锁仍存在');
    } catch (cause) {
      throw new RefCleanupUnconfirmed('快进恢复未确认目标引用和 HEAD 锁已清除', { cause });
    }
  };
  const owner = randomUUID();
  const pending = db.prepare('SELECT * FROM dev_ff_intents WHERE workflow_id=?').get(id) as unknown as FastForwardIntent | undefined;
  if (pending && workflow(db, id).stage === 'done') {
    await waitForRefCleanup(pending.base_branch);
    db.prepare('DELETE FROM dev_ff_intents WHERE workflow_id=? AND owner=?').run(id, pending.owner);
    return { notify: false, error: null };
  }
  const intent = transaction(db, () => {
    const w = workflow(db, id);
    const previous = db.prepare('SELECT * FROM dev_ff_intents WHERE workflow_id=?').get(id) as unknown as FastForwardIntent | undefined;
    requireIdle(db, w, previous?.dispatch_id);
    if (w.candidate_sha && needsVerification(w)) throw Error('快进需要与候选 SHA 匹配的验证结果');
    if (needsReleaseApproval(w)) throw Error('发布工单尚未通过人工审批闸门（请先执行 release-approve）');
    if (!w.candidate_sha || !fullSha.test(w.candidate_sha) || !fullSha.test(w.baseline_sha) || !allowsFastForward(w))
      throw Error('快进需要候选 SHA 和绑定该 SHA 的审查通过或显式放行');
    if (w.stage !== 'ready_to_ff' && !(w.stage === 'paused' && latestDispatch(db, id)?.step === 'fast_forward'))
      throw Error('工单须先恢复或显式放行');

    const at = Date.now();
    if (previous && previous.lease_until > at) throw Error(`工单 ${id} 已有快进执行租约，请到期后核对`);
    const { baseline_sha, candidate_sha, repo_path, base_branch } = w;
    if (previous && (previous.baseline_sha !== baseline_sha || previous.candidate_sha !== candidate_sha ||
      previous.repo_path !== repo_path || previous.base_branch !== base_branch)) throw Error('快进意图与当前工单不一致');
    const dispatch_id = previous?.dispatch_id ?? reserve(db, id, 'fast_forward', {
      role: 'implement', active_mode: routing(c).active_mode ?? '', model: '', effort: '', read_only: false
    }, null, candidate_sha, at);
    const lease_until = at + fastForwardLease;
    const detail = { dispatch_id, baseline_sha, candidate_sha, repo_path, base_branch };
    db.prepare(`INSERT INTO dev_ff_intents(workflow_id,dispatch_id,baseline_sha,candidate_sha,repo_path,base_branch,owner,lease_until)
      VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(workflow_id) DO UPDATE SET owner=excluded.owner,lease_until=excluded.lease_until`)
      .run(id, dispatch_id, baseline_sha, candidate_sha, repo_path, base_branch, owner, lease_until);
    event(db, id, at, 'fast_forward_intent', w.stage, w.stage, previous ? '已接管到期快进意图' : '已登记快进意图', detail);
    return { ...detail, recovering: previous !== undefined };
  });

  const { dispatch_id, baseline_sha, candidate_sha, base_branch } = intent;
  let error: string | null = null;
  let settling = false;
  let notify: boolean | undefined;
  let reconciled = false;
  let observedHead: string | null = null;
  const releaseIntent = () => {
    const released = db.prepare('DELETE FROM dev_ff_intents WHERE workflow_id=? AND owner=?').run(id, owner);
    if (!released.changes) throw Error(`工单 ${id} 快进租约已被接管`);
  };
  const finish = (release: boolean) => transaction(db, () => {
    if (release) releaseIntent();
    else if (!db.prepare('SELECT 1 FROM dev_ff_intents WHERE workflow_id=? AND owner=?').get(id, owner))
      throw Error(`工单 ${id} 快进租约已被接管`);
    const w = workflow(db, id);
    const now = Date.now();
    const reason = error ?? `${reconciled ? '已对账快进至' : '已快进至'} ${candidate_sha.slice(0, 7)}`;
    complete(db, dispatch_id, error === null ? 'succeeded' : 'failed', now, error === null ? reason : null, error);
    if (error === null && w.track === 'release' && w.project_name && w.source_branch) {
      markLedgerReleased(db, { projectName: w.project_name, branch: w.source_branch, releaseWorkflowId: w.id }, now);
    }
    return move(db, c, w, now, error === null ? 'done' : 'paused', error === null ? 'fast_forwarded' : 'paused',
      reason, { ...intent, reconciled, observed_head: observedHead }, { blocker_note: error }, target instanceof Error);
  });
  try {
    // The CLI's process lock can disappear before its Git transaction processes abort.
    if (intent.recovering) await waitForRefCleanup(base_branch);
    if (target instanceof Error) throw target;
    const { repo } = target;
    const ref = `refs/heads/${base_branch}`;
    await checkGitOperation(c, repo);
    if (await git(c, repo, 'status', '--porcelain', '--untracked-files=normal')) throw Error('快进拒绝：工作树不干净');
    if (await headBranch(c, repo) !== base_branch) throw Error(`快进拒绝：目标分支应为 ${base_branch}`);
    observedHead = await git(c, repo, 'rev-parse', ref);
    reconciled = observedHead === candidate_sha;
    if (!reconciled && observedHead !== baseline_sha) throw Error('快进拒绝：基线 SHA 已漂移');
    try { await git(c, repo, 'merge-base', '--is-ancestor', baseline_sha, candidate_sha); }
    catch (cause) {
      throw Error(`快进${reconciled ? '补记' : ''}拒绝：无法确认基线 SHA 是候选 SHA 的祖先（${String(cause)}）`, { cause });
    }
    if (!reconciled) {
      await checkGitOperation(c, repo);
      const now = Date.now();
      const held = db.prepare('UPDATE dev_ff_intents SET lease_until=? WHERE workflow_id=? AND owner=? AND lease_until>?')
        .run(now + fastForwardLease, id, owner, now);
      if (!held.changes) throw Error(`工单 ${id} 快进租约已失效`);
      if (await headBranch(c, repo) !== base_branch) throw Error(`快进拒绝：目标分支应为 ${base_branch}`);
      await withTargetRefs(c, repo, base_branch, baseline_sha, async () => {
        await checkGitOperation(c, repo);
      }, candidate_sha);
    }
    const confirmCandidate = async () => {
      if (await git(c, repo, 'rev-parse', ref) !== candidate_sha) throw Error('快进结案前目标分支引用已偏离候选 SHA');
    };
    await confirmCandidate();
    await withTargetRefs(c, repo, base_branch, candidate_sha, async assertHeld => {
      await checkGitOperation(c, repo);
      assertHeld();
      if (!reconciled) await git(c, repo, 'read-tree', '-m', '-u', baseline_sha, candidate_sha);
      await confirmCandidate();
      assertHeld();
      settling = true;
      notify = finish(false);
    });
  } catch (failure) {
    // Keep the intent through lock cleanup, including after successful SQLite settlement.
    if (failure instanceof RefCleanupUnconfirmed || (settling && notify === undefined)) throw failure;
    error = failure instanceof Error ? failure.message : String(failure);
  }
  if (notify === undefined) return { notify: finish(true), error };
  releaseIntent();
  return { notify: error === null && notify, error };
}

function nextAction(w: Workflow, d: Dispatch | undefined) {
  if (d?.status === 'running' || d?.status === 'paused') {
    if (d.step === 'fast_forward') return `核对快进进度后执行 dev-ff ${w.id}`;
    if (!d.orca_dispatch_id || needsOrcaTask(d.step, d.orca_task_id)) return `核对 Orca 启动回执后执行 dev-reconcile ${d.id}`;
    return `核对 Orca 派单 ${d.orca_dispatch_id} 后执行 dev-settle ${d.id}`;
  }
  switch (w.stage) {
    case 'accepted': return w.skip_research ? '派单 implement' : '派单 research';
    case 'research': return '派单 implement';
    case 'implement': case 'integrate': case 'rework':
      return w.track === 'iter' && w.exempt_review ? (allowsFastForward(w) ? '执行 dev-ff' : '派单 integrate')
        : needsReleaseApproval(w) ? '等待审批 release-approve' : '派单 review';
    case 'review': return w.review_verdict === 'rejected' ? '派单 rework' :
      needsVerification(w) ? '派单 review 并在结算时记录当前候选的验证' :
      needsReleaseApproval(w) ? '等待审批 release-approve' : '派单 review';
    case 'ready_to_ff': {
      // The write migration binds the legacy waiver to the existing candidate.
      const legacyWaiver = !Object.hasOwn(w, 'waived_by') && w.review_verdict === 'waived';
      return allowsFastForward(legacyWaiver ? { ...w, reviewed_sha: w.candidate_sha } : w) ? '执行 dev-ff' : '派单 review';
    }
    case 'awaiting_decision': return '等待裁决 dev-waive';
    case 'paused': return d?.step === 'fast_forward' ? '处理卡点后执行 dev-ff' : '显式恢复派单';
    case 'done': case 'cancelled': return '—';
  }
}

export function devStatus(db: DatabaseSync, c: Config, now = Date.now()) {
  const rows = db.prepare('SELECT * FROM dev_workflows ORDER BY CAST(substr(id,2) AS INTEGER)').all() as unknown as Workflow[];
  return rows.map(w => {
    const d = latestDispatch(db, w.id);
    return { id: w.id, title: w.title, track: w.track ?? 'release', project_name: w.project_name ?? null,
      approval_status: w.approval_status ?? 'none', stage: w.stage, rework_count: w.rework_count, rework_limit: c.dev_flow.max_rework,
      role: d?.role ?? null, mode: d?.mode ?? null, model: d?.model || null, effort: d?.effort || null,
      read_only_enforcement: d?.read_only_enforcement ?? null,
      elapsed_ms: d ? Math.max(0, (d.finished_at ?? now) - d.started_at) : 0, dispatch_id: d?.id ?? null,
      orca_env: w.orca_env ?? null, orca_run_id: d?.orca_run_id ?? w.orca_run_id, orca_task_id: d?.orca_task_id ?? null,
      orca_dispatch_id: d?.orca_dispatch_id ?? null, orca_phase: d?.orca_phase ?? null,
      orca_request_key: d?.orca_request_key ?? null, orca_request_id: d?.orca_request_id ?? null,
      orca_request_on: d?.orca_request_on ?? null, orca_lease_until: d?.orca_lease_until ?? null,
      candidate_sha: w.candidate_sha, require_verify: w.require_verify === 1, verified_sha: w.verified_sha,
      verified_evidence: w.verified_evidence, approved_by: w.approved_by, waived_by: w.waived_by,
      last_progress_at: w.last_progress_at, last_progress: w.last_progress,
      blocker_note: w.blocker_note, next_action: nextAction(w, d) };
  });
}

export function devEvents(db: DatabaseSync, after = 0, id?: string) {
  const select = 'SELECT * FROM dev_events WHERE seq>?';
  const rows = (id === undefined ? db.prepare(`${select} ORDER BY seq`).all(after) :
    db.prepare(`${select} AND workflow_id=? ORDER BY seq`).all(after, id)) as unknown as DevEvent[];
  return rows.map(({ detail_json, ...row }) => ({ ...row, detail: detail_json ? record(JSON.parse(detail_json)) : null }));
}

export function devWhy(db: DatabaseSync, id: string) {
  workflow(db, id);
  const dispatches = db.prepare('SELECT * FROM dev_dispatches WHERE workflow_id=?').all(id);
  const enforcement = new Map(dispatches.filter(d => d.read_only_enforcement).map(d => [d.id, d.read_only_enforcement]));
  return devEvents(db, 0, id).map(row => {
    const detail = row.detail;
    const level = typeof detail?.dispatch_id === 'number' ? enforcement.get(detail.dispatch_id) : undefined;
    return level && !detail?.read_only_enforcement ? { ...row, detail: { ...detail, read_only_enforcement: level } } : row;
  });
}
