import { resolve } from 'node:path';
import { type Config, resolveRoutingRole, routing, type WorkflowTrack } from './config.js';
import { findProjectProfile, loadProjectProfile, resolveCodingContracts, resolveIterVerification,
  sortContracts, summarizeContracts } from './project-profile.js';

type Task = {
  id: string; role: string; lane: string; limit: number; readOnly: boolean; rawFiles: string[];
  paths: string[]; exclusive: string | undefined;
  dependencies: string[]; dependents: Task[]; conflicts: Set<string>;
};
type Wave = { tasks: string[]; lanes: Record<string, number>; reasons: string[] };

function text(value: unknown, field: string) {
  if (typeof value !== 'string' || !value.trim()) throw Error(field + ' 必须为非空字符串');
  return value.trim();
}

function strings(value: unknown, field: string) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw Error(field + ' 必须为字符串数组');
  return value.map(item => text(item, field));
}

function normalize(root: string, path: string) {
  const absolute = resolve(root, path.replaceAll('\\', '/')).replaceAll('\\', '/').replace(/\/$/, '') + '/';
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
}

function conflicts(first: Task, second: Task) {
  if (first.exclusive && first.exclusive === second.exclusive) return true;
  return !first.readOnly && !second.readOnly && first.paths.some(left =>
    second.paths.some(right => left.startsWith(right) || right.startsWith(left)));
}

function parsePlan(config: Config, input: unknown) {
  const route = routing(config);
  const plan = Array.isArray(input) ? {tasks: input} : input;
  if (!plan || typeof plan !== 'object' || !('tasks' in plan) || !Array.isArray(plan.tasks) || !plan.tasks.length)
    throw Error('tasks 必须为非空任务数组');
  const tasks = new Map<string, Task>();
  for (const item of plan.tasks) {
    const id = text(item?.id, '任务 id');
    if (tasks.has(id)) throw Error('任务 ID 重复：' + id);
    const roleName = text(item.role, id + '.role');
    const role = resolveRoutingRole(route, config.agy_auth_mode, roleName);
    const rawFiles = strings(item.files, id + '.files');
    const paths = [...rawFiles, ...strings(item.scopes, id + '.scopes')];
    const task: Task = {
      id, role: roleName, lane: role.lane, limit: role.max_concurrency, readOnly: role.read_only, rawFiles,
      paths: paths.map(path => normalize(route.root_dir, path)),
      exclusive: item.exclusive_key === undefined ? undefined : text(item.exclusive_key, id + '.exclusive_key'),
      dependencies: strings(item.depends_on, id + '.depends_on'), dependents: [], conflicts: new Set()
    };
    for (const other of tasks.values()) {
      if (conflicts(task, other)) {
        task.conflicts.add(other.id);
        other.conflicts.add(id);
      }
    }
    tasks.set(id, task);
  }
  for (const task of tasks.values()) {
    for (const dependency of task.dependencies) {
      const prerequisite = tasks.get(dependency);
      if (!prerequisite) throw Error(`${task.id} 依赖未知任务：${dependency}`);
      prerequisite.dependents.push(task);
    }
  }
  const serialReason = 'serial_reason' in plan ? text(plan.serial_reason, 'serial_reason') : undefined;
  const track = 'track' in plan && plan.track !== undefined ? text(plan.track, 'track') as WorkflowTrack : undefined;
  if (track !== undefined && track !== 'iter' && track !== 'release') throw Error('track 必须为 iter 或 release');
  const project = 'project' in plan && plan.project !== undefined ? text(plan.project, 'project') : undefined;
  return {tasks, policy: route.dispatch_policy, serialReason, track, project, proposed: 'waves' in plan ? plan.waves : undefined};
}

function emptyWave(): Wave {
  return {tasks: [], lanes: Object.create(null), reasons: []};
}

function blocked(task: Task, wave: Wave) {
  if (task.limit && (wave.lanes[task.lane] ?? 0) >= task.limit) return `${task.lane} 泳道已满`;
  const peer = wave.tasks.find(id => task.conflicts.has(id));
  if (peer) return `与 ${peer} 存在写入或独占冲突`;
}

function place(task: Task, wave: Wave) {
  wave.tasks.push(task.id);
  wave.lanes[task.lane] = (wave.lanes[task.lane] ?? 0) + 1;
}

function schedule(tasks: Map<string, Task>) {
  const pending = new Map([...tasks.values()].map(task => [task, task.dependencies.length]));
  const ready = [...pending.keys()].filter(task => !task.dependencies.length);
  const waves: Wave[] = [];
  let maxParallelism = 0;
  while (pending.size) {
    const wave = emptyWave();
    if (!ready.length) throw Error('任务依赖存在环路，无法调度：' + [...pending.keys()].map(task => task.id).join(', '));
    ready.sort((left, right) => left.conflicts.size - right.conflicts.size || right.dependents.length - left.dependents.length);
    for (const task of ready.splice(0)) {
      const reason = blocked(task, wave);
      if (reason) {
        wave.reasons.push(`${task.id} 延后：${reason}`);
        ready.push(task);
        continue;
      }
      place(task, wave);
      pending.delete(task);
      for (const dependent of task.dependents) {
        const remaining = pending.get(dependent)! - 1;
        pending.set(dependent, remaining);
        if (!remaining) ready.push(dependent);
      }
    }
    wave.reasons.unshift(`依赖已满足，按泳道容量并发 ${wave.tasks.length} 项`);
    maxParallelism = Math.max(maxParallelism, wave.tasks.length);
    waves.push(wave);
  }
  return {waves, optimal_wave_count: waves.length, max_parallelism: maxParallelism,
    serial_required: tasks.size > 1 && maxParallelism === 1};
}

function checkWaves({tasks, proposed, policy, serialReason}: ReturnType<typeof parsePlan>) {
  const violations: string[] = [];
  if (proposed === undefined) return violations;
  if (!Array.isArray(proposed) || !proposed.length) return ['waves 必须为非空波次数组'];
  const waves: Wave[] = [];
  const positions = new Map<string, number>();
  for (const [index, ids] of proposed.entries()) {
    const wave = emptyWave();
    waves.push(wave);
    if (!Array.isArray(ids) || !ids.length) return [`第 ${index + 1} 波必须为非空任务 ID 数组`];
    for (const id of strings(ids, 'waves')) {
      const task = tasks.get(id);
      if (!task) violations.push(`未知任务：${id}`);
      else if (positions.has(id)) violations.push(`重复安排任务：${id}`);
      else {
        const reason = blocked(task, wave);
        if (reason) violations.push(`第 ${index + 1} 波 ${id}：${reason}`);
        positions.set(id, index);
        place(task, wave);
      }
    }
  }
  for (const task of tasks.values()) {
    const index = positions.get(task.id);
    if (index === undefined) violations.push(`遗漏任务：${task.id}`);
    else for (const dependency of task.dependencies) {
      if ((positions.get(dependency) ?? Infinity) >= index) violations.push(`${task.id} 必须晚于 ${dependency} 执行`);
    }
  }
  if (violations.length || policy?.strategy !== 'maximize_parallel' || !policy.forbid_unjustified_serial) return violations;
  if (serialReason && policy.allowed_serial_reasons.includes(serialReason) &&
      !['shared_file_write_conflict', 'strict_data_dependency'].includes(serialReason)) return violations;
  for (const task of tasks.values()) {
    const index = positions.get(task.id)!;
    const earliest = task.dependencies.reduce((start, id) => Math.max(start, positions.get(id)! + 1), 0);
    for (let target = earliest; target < index; target++) {
      const wave = waves[target]!;
      if (blocked(task, wave)) continue;
      violations.push(`${task.id} 可从第 ${index + 1} 波前移至第 ${target + 1} 波，与 ${wave.tasks.join(', ')} 并发` +
        (serialReason ? `；串行理由不成立：${serialReason}` : ''));
      break;
    }
  }
  return violations;
}

export function planParallelTasks(config: Config, input: unknown) {
  const plan = parsePlan(config, input);
  const result = schedule(plan.tasks);
  const violations = checkWaves(plan);
  let verifyPlan: ReturnType<typeof resolveIterVerification> | undefined;
  const loadProfile = plan.track === 'iter' ? loadProjectProfile : findProjectProfile;
  const profile = plan.project ? loadProfile(config.root, plan.project) : undefined;
  const tasks = [...plan.tasks.values()];
  const contracts = profile ? tasks.flatMap(task => resolveCodingContracts(profile, task.rawFiles, task.role)) : [];
  if (plan.track === 'iter' && profile) {
    const implFiles = tasks.filter(t => t.role === 'implement').flatMap(t => t.rawFiles);
    if (implFiles.length) {
      verifyPlan = resolveIterVerification(profile, implFiles);
      const hasIntegrate = tasks.some(t => t.role === 'integrate');
      if (verifyPlan.single_side_direct_hotdeploy && hasIntegrate && !plan.serialReason) {
        violations.push('iter 轨纯单端改动应单泳道直通热更，无需额外拆分 integrate 波次');
      }
    }
  }
  return {
    strategy: plan.policy?.strategy ?? 'balanced',
    ...(plan.track ? { track: plan.track } : {}),
    ...(profile ? { matched_contracts: summarizeContracts(sortContracts(contracts)) } : {}),
    ...(verifyPlan ? { iter_verify: verifyPlan } : {}),
    ...result, violations, ok: violations.length === 0
  };
}

export const validateParallelPlan = planParallelTasks;
