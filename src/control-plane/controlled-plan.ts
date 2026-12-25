import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { normalizeScope } from '../tools/controlled-workspace.js';
import { resolveRole, type Config } from './config.js';
import { planParallelTasks } from './parallel-plan.js';
import { transaction } from './db.js';

export type Scope = { files: string[]; tests: string[]; writable: string[] };
export type Step = 'research' | 'implement' | 'integrate' | 'review' | 'rework';
type Task = { id: string; role: Step; spec: string; files: string[]; depends_on: string[] };
export type Job = { name: string; step: Step; spec: string; files: string; wave: number; dispatch: number | null };

export function hash(data: string) {
  return createHash('sha256').update(data).digest('hex');
}

export function fields(raw: unknown, keys: string[]) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).length !== keys.length ||
      !keys.every(key => Object.hasOwn(raw, key))) throw Error('受控参数不符');
  return raw as Record<string, unknown>;
}

export function text(value: unknown, max = 2048) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) throw Error('文本参数无效');
  return value.trim();
}

export function paths(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length > 64) throw Error('文件范围无效');
  const files = raw.map(name => normalizeScope(name));
  if (new Set(files.map(name => name.toLowerCase())).size !== files.length) throw Error('重复文件范围');
  return files;
}

function taskId(value: unknown) {
  const id = text(value, 48);
  if (!/^[a-zA-Z0-9][\w-]*$/.test(id)) throw Error('计划项 ID 无效');
  return id;
}

export function controlledPlan(c: Config, scope: Scope, input: unknown) {
  const {tasks} = fields(input, ['tasks']);
  if (!Array.isArray(tasks) || !tasks.length || tasks.length > 16) throw Error('计划大小无效');
  const entries: Task[] = tasks.map(raw => {
    const t = fields(raw, ['id', 'role', 'spec', 'files', 'depends_on']);
    if ((t.role !== 'research' && t.role !== 'implement') || !Array.isArray(t.depends_on)) throw Error('计划角色或依赖无效');
    const files = paths(t.files);
    const allowed = t.role === 'research' ? scope.files : scope.writable;
    if (!files.length || !files.every(file => allowed.includes(file))) throw Error('文件未登记');
    return { id: taskId(t.id), role: t.role, spec: text(t.spec), files, depends_on: t.depends_on.map(taskId) };
  });
  const reads = entries.filter(t => t.role === 'research').map(t => t.id);
  const changes = entries.filter(t => t.role === 'implement');
  // Every implementation waits for the research phase, including implicit prerequisites.
  for (const task of entries) {
    if (task.role === 'research' && changes.some(change => task.depends_on.includes(change.id)))
      throw Error('research 必须先于 implement，调研只能依赖其他调研任务');
  }
  for (const t of changes) t.depends_on = [...new Set([...t.depends_on, ...reads])];
  if (changes.length) {
    if (!scope.tests.length) throw Error('缺少预登记验证');
    entries.push(...checks(scope, changes.map(t => t.id), 0));
  }
  const plan = planParallelTasks(c, { track: 'iter', tasks: entries });
  if (!plan.ok) throw Error('计划校验失败');
  const jobs = plan.waves.flatMap((wave, i) => wave.tasks.map(id => ({
    ...entries.find(t => t.id === id)!, wave: i + 1
  })));
  return { jobs, digest: hash(JSON.stringify(jobs)), research: !!reads.length };
}

function checks(scope: Scope, depends_on: string[], round: number): Task[] {
  const files = scope.files;
  const id = '_verify' + round;
  return [
    { id, role: 'integrate', spec: '只运行 hub_verify 核验当前候选，然后 hub_finish。', files, depends_on },
    { id: '_review' + round, role: 'review', spec: '独立检查本次改动，读取修改文件并给出结论。', files, depends_on: [id] }
  ];
}

export function reworkJobs(scope: Scope, wave: number, files: string[], spec: string) {
  const id = '_rework' + wave;
  const edit: Task = { id, role: 'rework', spec, files, depends_on: [] };
  return [edit, ...checks(scope, [id], wave)].map((t, i) => ({ ...t, wave: wave + i }));
}

// Only the dedicated broker connection registers this SQLite function. Ordinary Hub CLI connections
// cannot use --by, dev-settle, dev-ff or a waiver to mutate a protected database.
export function initializePilot(db: DatabaseSync, fingerprint: string, initial: string) {
  transaction(db, () => {
    if (db.prepare('SELECT 1 FROM dev_workflows').get()) throw Error('必须使用空的独立数据库');
    db.exec(`
      CREATE TABLE pilot(id INTEGER PRIMARY KEY CHECK(id=1), fingerprint TEXT NOT NULL, head TEXT NOT NULL,
        owner TEXT UNIQUE, workflow TEXT UNIQUE, plan TEXT, paused INTEGER NOT NULL DEFAULT 0, accepted TEXT);
      CREATE TABLE bindings(session TEXT PRIMARY KEY, handle TEXT NOT NULL, thread TEXT UNIQUE,
        job INTEGER UNIQUE, model TEXT NOT NULL, effort TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE requests(id INTEGER PRIMARY KEY, thread TEXT NOT NULL, body TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE TABLE jobs(name TEXT PRIMARY KEY, step TEXT NOT NULL, spec TEXT NOT NULL, files TEXT NOT NULL,
        wave INTEGER NOT NULL, lane TEXT NOT NULL, capacity INTEGER NOT NULL, model TEXT NOT NULL, effort TEXT NOT NULL,
        dispatch INTEGER UNIQUE REFERENCES dev_dispatches(id), verified TEXT, evidence TEXT, verdict TEXT, note TEXT,
        prepared TEXT, settled INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE patches(dispatch INTEGER, path TEXT COLLATE NOCASE, before TEXT, content TEXT,
        PRIMARY KEY(dispatch,path));
      CREATE TABLE observations(dispatch INTEGER, path TEXT, digest TEXT, PRIMARY KEY(dispatch,path));
      CREATE TABLE history(id INTEGER PRIMARY KEY, at INTEGER, action TEXT, detail TEXT);
      CREATE TRIGGER bind_workflow AFTER INSERT ON dev_workflows BEGIN
        UPDATE pilot SET workflow=NEW.id WHERE workflow IS NULL AND plan IS NOT NULL
          AND NEW.title='受控试点 ' || substr(plan,1,12) AND head=NEW.baseline_sha
          AND NEW.track='iter' AND NEW.require_verify=1 AND NEW.exempt_review=0;
        SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'工单与封存计划不符') END;
      END;
      CREATE TRIGGER check_reservation BEFORE INSERT ON dev_dispatches BEGIN
        SELECT CASE WHEN NOT EXISTS (
          SELECT 1 FROM jobs j JOIN pilot p WHERE j.name=NEW.lane_key AND p.workflow=NEW.workflow_id
            AND j.dispatch IS NULL AND j.step=NEW.step AND j.wave=NEW.wave_index AND p.paused=0
            AND j.model=NEW.model AND j.effort=NEW.effort AND p.accepted IS NULL
            AND NOT EXISTS (SELECT 1 FROM jobs a WHERE a.wave<j.wave AND a.settled=0)
            AND (SELECT count(*) FROM jobs a WHERE a.dispatch IS NOT NULL AND a.settled=0 AND a.lane=j.lane)<j.capacity
            AND NOT EXISTS (SELECT 1 FROM jobs a, json_each(a.files) x, json_each(j.files) y
              WHERE a.dispatch IS NOT NULL AND a.settled=0 AND a.step IN ('implement','rework')
                AND j.step IN ('implement','rework') AND x.value=y.value COLLATE NOCASE)
        ) THEN RAISE(ABORT,'受控派单未获准或文件冲突') END;
      END;
      CREATE TRIGGER claim_reservation AFTER INSERT ON dev_dispatches BEGIN
        UPDATE jobs SET dispatch=NEW.id WHERE name=NEW.lane_key;
      END;`);
    db.prepare('INSERT INTO pilot(id,fingerprint,head) VALUES(1,?,?)').run(fingerprint, initial);
    for (const table of ['dev_dispatches', 'dev_workflows', 'dev_events', 'release_ledger', 'pilot', 'bindings',
      'requests', 'jobs', 'patches', 'history', 'observations']) {
      for (const action of ['INSERT','UPDATE','DELETE']) {
        db.exec(`CREATE TRIGGER guard_${table}_${action} BEFORE ${action} ON ${table}
          BEGIN SELECT CASE WHEN pilot_authority() IS NOT 1 THEN RAISE(ABORT,'受控工单') END; END`);
      }
    }
  });
}

export function saveJobs(db: DatabaseSync, c: Config, jobs: Array<Task & {wave: number}>) {
  const add = db.prepare(`INSERT INTO jobs(name,step,spec,files,wave,lane,capacity,model,effort)
    VALUES(?,?,?,?,?,?,?,?,?)`);
  for (const job of jobs) {
    const route = resolveRole(c, job.role === 'rework' ? 'implement' : job.role);
    if (route.agent !== 'codex' || route.max_concurrency < 1 ||
        route.read_only !== ['research', 'review'].includes(job.role)) throw Error('角色权限不符');
    add.run(job.id, job.role, job.spec, JSON.stringify(job.files), job.wave, route.lane,
      route.max_concurrency, route.model, route.effort);
  }
}
