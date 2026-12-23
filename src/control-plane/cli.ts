import { existsSync, readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { retryOutbox } from '../channels/base.js';
import { cliConfig, config, publicConfig, resolveRole, routing, switchAgyAuthMode, switchRoutingMode, type WorkflowTrack } from './config.js';
import { hasTable, openDb } from './db.js';
import { auditDream, getRule, listRules, pinRule, reviewRule, ruleStatuses, searchRules } from './memory-rules.js';
import { planParallelTasks, validateParallelPlan } from './parallel-plan.js';
import { loadProjectProfile, resolveIterVerification } from './project-profile.js';
import { clearI18nKeys, computeDevMetrics, listLedger } from './release-ledger.js';
import { runDream } from '../prechecks/nightly-dreaming.js';
import { approveRelease, buildDispatchKnowledge, createWorkflow, devEvents, devStatus, devWhy, dispatchStep, fastForwardWorkflow, prepareRelease,
  reconcileDispatch, settleDispatch, waiveWorkflow, workerSteps } from './dev-flow.js';

const string = { type: 'string' } as const;
const flag = { type: 'boolean' } as const;
const csvList = (raw: string | undefined) => raw === undefined ? undefined : raw.split(',').map(s => s.trim()).filter(Boolean);
const devOptions = {
  'dev-create': { title: string, repo: string, 'base-branch': string, baseline: string, scene: string,
    'dont-do': string, 'skip-research': flag, 'exempt-review': flag, 'require-verify': flag,
    track: string, project: string, 'source-branch': string, 'require-approval': flag },
  'dev-dispatch': { step: string, spec: string, 'spec-file': string, files: string, size: string, worktree: string,
    on: string, 'repo-selector': string, 'dry-run': flag, lane: string, wave: string, 'verify-mode': string },
  'dev-settle': { outcome: string, commit: string, verdict: string, verify: string, evidence: string, by: string, summary: string, error: string,
    'changed-files': string, 'pending-i18n': string, 'skipped-checks': string, 'data-ops': string },
  'dev-reconcile': { 'orca-dispatch': string, 'orca-task': string, abandon: flag, reason: string },
  'dev-waive': { reason: string, by: string },
  'dev-ff': {},
  'dev-status': { json: flag },
  'dev-why': { json: flag },
  'dev-events': { workflow: string, after: string, follow: flag },
  'release-prepare': { project: string, branch: string, repo: string, 'base-branch': string, baseline: string, title: string },
  'release-ledger': { project: string, branch: string, status: string, json: flag },
  'release-clear-i18n': { project: string, branch: string, keys: string, 'review-ref': string, by: string },
  'release-approve': { by: string, note: string, rollback: string },
  'dev-metrics': { project: string, track: string, limit: string, json: flag }
};
type DevAction = keyof typeof devOptions;
const dreamOptions = {
  'memory-search': { query: string, project: string, role: string, files: string, limit: string, status: string },
  'memory-get': { key: string, version: string, id: string },
  'memory-invalidate': { id: string, by: string, note: string },
  'memory-inject': { project: string, role: string, files: string, 'max-chars': string, 'track-hits': flag },
  'memory-pin': { key: string, title: string, content: string, scope: string, project: string,
    roles: string, globs: string, priority: string, by: string },
  'dream-run': { 'no-llm': flag, 'stale-days': string },
  'dream-list': { status: string },
  'dream-approve': { by: string, note: string },
  'dream-reject': { by: string, note: string },
  'dream-rollback': { 'to-version': string, by: string, note: string }
};
type DreamAction = keyof typeof dreamOptions;

const json = (value: unknown) => console.log(JSON.stringify(value, null, 2));
const line = (value: string) => value.replace(/\s+/g, ' ').trim();
const iso = (at: number) => new Date(at).toISOString();
function natural(value: string, field: string, minimum = 0) {
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < minimum) throw Error(`${field} 无效`);
  return number;
}

function runDreamCli(action: DreamAction) {
  const options: Record<string, typeof string | typeof flag> = { ...dreamOptions[action], config: string };
  const { values, positionals } = parseArgs({ args: process.argv.slice(3), allowPositionals: true, options });
  const value = (name: string) => typeof values[name] === 'string' ? values[name] : undefined;
  const takesId = ['dream-approve', 'dream-reject', 'dream-rollback'].includes(action) ||
    action === 'memory-invalidate' && value('id') === undefined || action === 'memory-search' && value('query') === undefined;
  const id = positionals[0]?.trim() ?? '';
  if (positionals.length !== Number(takesId) || (takesId && !id)) throw Error('参数数量无效：' + action);
  const c = config(value('config'));
  const preview = action === 'memory-search' || action === 'memory-get' || action === 'memory-inject' && !values['track-hits'];
  const db = preview && !existsSync(c.state_db) ? openDb(':memory:', false, false, c.patrol.target_name) :
    openDb(c.state_db, preview, preview || action === 'dream-run', c.patrol.target_name);
  try {
    switch (action) {
      case 'memory-search': {
        const status = ruleStatuses.find(item => item === (value('status') ?? 'approved'));
        if (!status) throw Error('未知规则状态：' + value('status'));
        return json(searchRules(db, value('query') ?? id, { status, limit: natural(value('limit') ?? '20', '--limit', 1),
          project: value('project'), role: value('role'), files: csvList(value('files')) }));
      }
      case 'memory-get': {
        const key = value('key')?.trim(), version = value('version'), ruleId = value('id');
        if (ruleId !== undefined && key === undefined && version === undefined)
          return json(getRule(db, { id: natural(ruleId, '--id', 1) }));
        if (!key || ruleId !== undefined) throw Error('请指定 --id 或 --key [--version]');
        return json(getRule(db, version === undefined ? { ruleKey: key } :
          { ruleKey: key, version: natural(version, '--version', 1) }));
      }
      case 'memory-invalidate':
        return json(reviewRule(db, { action: 'invalidate', id: natural(value('id') ?? id, '规则 ID', 1) },
          value('by'), value('note')));
      case 'memory-inject': {
        const budget = value('max-chars');
        return json(buildDispatchKnowledge(c, db, { project: value('project'), role: value('role'),
          files: csvList(value('files')), maxChars: budget === undefined ? undefined : natural(budget, '--max-chars'),
          trackHits: values['track-hits'] === true }));
      }
      case 'memory-pin': {
        const scope = value('scope'), priority = value('priority');
        if (scope !== undefined && scope !== 'global' && scope !== 'project') throw Error('--scope 必须为 global 或 project');
        if (priority !== undefined && !/^-?\d+$/.test(priority)) throw Error('--priority 必须为整数');
        return json(pinRule(db, { rule_key: value('key') ?? '', title: value('title') ?? '', content: value('content') ?? '',
          scope, project_name: value('project'), roles: csvList(value('roles')), path_globs: csvList(value('globs')),
          priority: priority === undefined ? undefined : Number(priority), by: value('by') }));
      }
      case 'dream-run': {
        const days = value('stale-days');
        const run = runDream(c, db, Date.now(), days === undefined ? undefined : natural(days, '--stale-days', 1));
        json(run);
        if (run.status === 'failed') process.exitCode = 1;
        return;
      }
      case 'dream-list': {
        const status = ruleStatuses.find(item => item === (value('status') ?? 'all'));
        if (!status) throw Error('未知规则状态：' + value('status'));
        const rows = listRules(db, status);
        auditDream(db, action, rows.length, Date.now(), 'local', { status });
        return json(rows);
      }
      case 'dream-rollback':
        return json(reviewRule(db, { action: 'rollback', ruleKey: id,
          version: natural(value('to-version') ?? '', '--to-version', 1) }, value('by'), value('note')));
      case 'dream-approve':
      case 'dream-reject':
        return json(reviewRule(db, { action: action === 'dream-approve' ? 'approve' : 'reject',
          id: natural(id, '规则 ID', 1) }, value('by'), value('note')));
    }
  } finally { db.close(); }
}

async function runDevCli(action: DevAction) {
  const options: Record<string, typeof string | typeof flag> = { ...devOptions[action], config: string };
  const { values, positionals } = parseArgs({
    args: process.argv.slice(3), allowPositionals: true, options
  });
  const id = positionals[0] ?? '';
  const takesId = ['dev-dispatch', 'dev-settle', 'dev-reconcile', 'dev-waive', 'dev-ff', 'dev-why', 'release-approve'].includes(action);
  if (positionals.length !== Number(takesId) || (takesId && !id.trim()))
    throw Error(takesId ? `${action} 需要一个 ID` : `${action} 不接受位置参数`);
  const value = (name: string) => {
    const item = values[name];
    return typeof item === 'string' ? item : undefined;
  };
  const c = config(value('config'));
  const dryRun = values['dry-run'] === true;
  const readOnlyAction = dryRun || ['dev-status','dev-why','dev-events','release-ledger','dev-metrics'].includes(action);
  const db = openDb(c.state_db,readOnlyAction,undefined,c.patrol.target_name);
  try {
    switch (action) {
      case 'dev-create': {
        const trackRaw = value('track');
        if (trackRaw !== undefined && trackRaw !== 'iter' && trackRaw !== 'release')
          throw Error('--track 必须为 iter 或 release');
        return json(await createWorkflow(db, { title: value('title') ?? '', repo: value('repo') ?? '',
          baseBranch: value('base-branch'), baseline: value('baseline'), scene: value('scene'), dontDo: value('dont-do'),
          skipResearch: values['skip-research'] === true,
          exemptReview: values['exempt-review'] === true ? true : undefined,
          requireVerify: values['require-verify'] === true,
          track: trackRaw as WorkflowTrack | undefined, project: value('project'),
          sourceBranch: value('source-branch'), requireApproval: values['require-approval'] === true }, c));
      }
      case 'dev-dispatch': {
        const step = workerSteps.find(step => step === value('step'));
        if (!step) throw Error('--step 需要 research、implement、integrate、review 或 rework');
        const size = value('size') ?? 'default';
        if (size !== 'default' && size !== 'small') throw Error('未知任务规模：' + size);
        const verifyMode = value('verify-mode');
        if (verifyMode !== undefined && verifyMode !== 'scoped' && verifyMode !== 'full' && verifyMode !== 'smoke')
          throw Error('--verify-mode 必须为 scoped、full 或 smoke');
        const specFile = value('spec-file');
        const spec = value('spec');
        if (specFile !== undefined && spec !== undefined) throw Error('--spec 与 --spec-file 只能指定一个');
        return json(dispatchStep(db, c, id, { step, size, dryRun,
          files: csvList(value('files')),
          laneKey: value('lane'), wave: value('wave') === undefined ? undefined : natural(value('wave')!, '--wave', 1),
          verifyMode,
          spec: specFile === undefined ? spec : readFileSync(specFile, 'utf8').replace(/^\uFEFF/, ''),
          worktree: value('worktree'), on: value('on'), repoSelector: value('repo-selector') }));
      }
      case 'dev-settle': {
        const outcome = value('outcome');
        const verdict = value('verdict');
        if (outcome !== 'succeeded' && outcome !== 'failed') throw Error('--outcome 需要 succeeded 或 failed');
        if (verdict !== undefined && verdict !== 'approved' && verdict !== 'rejected')
          throw Error('--verdict 需要 approved 或 rejected');
        return json(settleDispatch(db, c, natural(id, '派单 ID', 1), { outcome, verdict, commit: value('commit'),
          verify: value('verify'), evidence: value('evidence'), by: value('by'), summary: value('summary'), error: value('error'),
          changedFiles: csvList(value('changed-files')), pendingI18n: csvList(value('pending-i18n')),
          skippedChecks: csvList(value('skipped-checks')), dataOps: value('data-ops') }));
      }
      case 'dev-reconcile': return json(reconcileDispatch(db, c, natural(id, '派单 ID', 1), {
        orcaDispatch: value('orca-dispatch'), orcaTask: value('orca-task'), abandon: values.abandon === true, reason: value('reason')
      }));
      case 'dev-waive': return json(waiveWorkflow(db, c, id, value('reason') ?? '', value('by')));
      case 'dev-ff': return json(await fastForwardWorkflow(db, c, id));
      case 'dev-status': {
        const rows = devStatus(db,c);
        if (values.json) return json(rows);
        console.log('ID | 阶段 | 角色/模型/强度 | 已运行耗时 | 候选SHA | 最近实质进展 | 卡点/下一动作');
        if (!rows.length) console.log('暂无研发工单');
        for (const row of rows) console.log([
          row.id, `${row.stage} (${row.rework_count}/${row.rework_limit})`,
          row.role ? [row.role, row.model ?? '—', row.effort ?? '—'].join('/') : '—',
          `${Math.floor(row.elapsed_ms / 1000)}s`, row.candidate_sha?.slice(0, 7) ?? '—',
          `${iso(row.last_progress_at)} ${line(row.last_progress)}`,
          row.blocker_note ? `${line(row.blocker_note)} · ${row.next_action}` : row.next_action
        ].join(' | '));
        return;
      }
      case 'dev-why': {
        const rows = devWhy(db, id);
        if (values.json) return json(rows);
        for (const row of rows) {
          const { model, effort, target_sha, candidate_sha, baseline_sha, summary, read_only_enforcement, by } = row.detail ?? {};
          const sha = target_sha ?? candidate_sha ?? baseline_sha;
          const evidence = [model ? `${model}/${effort}` : null, typeof sha === 'string' ? sha.slice(0, 7) : null,
            read_only_enforcement, typeof by === 'string' ? line(by) : null,
            typeof row.detail?.evidence === 'string' ? line(row.detail.evidence) : null,
            typeof summary === 'string' ? line(summary) : null].filter(Boolean).join(' · ');
          console.log(`#${row.seq} ${iso(row.at)} ${row.from_stage ?? '—'} → ${row.to_stage} ${line(row.reason)}` +
            (evidence ? ` [${evidence}]` : ''));
        }
        return;
      }
      case 'release-prepare':
        return json(await prepareRelease(db, c, {
          project: value('project') ?? '', branch: value('branch') ?? '', repo: value('repo') ?? '',
          baseBranch: value('base-branch'), baseline: value('baseline'), title: value('title')
        }));
      case 'release-ledger': {
        const st = value('status') ?? 'open';
        if (!['open', 'released', 'dropped', 'all'].includes(st)) throw Error('未知账本状态：' + st);
        const summary = listLedger(db, {
          projectName: value('project') ?? '', branch: value('branch'),
          status: st as 'open' | 'released' | 'dropped' | 'all'
        });
        return json(summary);
      }
      case 'release-clear-i18n':
        return json(clearI18nKeys(db, {
          projectName: value('project') ?? '', branch: value('branch') ?? '',
          keys: csvList(value('keys')) ?? [], reviewRef: value('review-ref') ?? '', reviewedBy: value('by') ?? ''
        }));
      case 'release-approve':
        return json(approveRelease(db, c, id, {
          by: value('by') ?? '', note: value('note') ?? '', rollbackSha: value('rollback')
        }));
      case 'dev-metrics': {
        const trackRaw = value('track');
        if (trackRaw !== undefined && trackRaw !== 'iter' && trackRaw !== 'release')
          throw Error('--track 必须为 iter 或 release');
        const limit = value('limit') === undefined ? 10 : natural(value('limit')!, '--limit', 1);
        return json(computeDevMetrics(db, { projectName: value('project'), track: trackRaw as WorkflowTrack | undefined, limit }));
      }
      case 'dev-events': {
        let after = natural(value('after') ?? '0', '--after');
        const controller = new AbortController();
        const stop = () => controller.abort();
        if (values.follow) process.on('SIGINT', stop);
        try {
          do {
            for (const row of devEvents(db, after, value('workflow'))) {
              console.log(JSON.stringify(row));
              after = row.seq;
            }
            if (!values.follow) break;
            await delay(1000, undefined, { signal: controller.signal }).catch(error => {
              if (!controller.signal.aborted) throw error;
            });
          } while (!controller.signal.aborted);
        } finally { process.off('SIGINT', stop); }
        return;
      }
    }
  } finally { db.close(); }
}

const action = process.argv[2];
if (action === '--help' || action === '-h' || action === 'help') {
  console.log([
    '用法：npm run cli -- <命令> [--config <配置文件>]',
    'init-db | status | show-routing | print-env [--json]',
    'resolve-role <角色> [--size default|small]',
    'plan-parallel (--file <路径> | --json <文本> | -) [--check]',
    'iter-verify-plan --project <项目> --files <文件1,文件2>',
    'set-mode <模式>',
    'show-agy-auth | set-agy-auth <isolated|native>',
    'list-outbox | retry-outbox <通知ID> | replay-outbox <通知ID>',
    Object.keys(devOptions).join(' | '),
    'dev-dispatch <工单ID> --step <步骤> [--files <文件1,文件2>] [--dry-run]',
    'memory-search --query <关键词> [--project <项目>] [--role <角色>] [--files <文件1,文件2>] [--status <状态，默认 approved>] [--limit <1-100>]',
    'memory-get --key <规则键> [--version <版本>] | memory-get --id <规则ID>',
    'memory-invalidate --id <现役规则ID> [--by <操作人>] [--note <原因>]',
    'dream-run [--no-llm] [--stale-days <未命中归档提醒天数，默认 90>]',
    'memory-inject [--project <项目>] [--role <角色>] [--files <文件1,文件2>] [--max-chars <字符数>] [--track-hits]',
    'memory-pin --key <规则键> --title <标题> --content <内容> [--scope global|project] [--project <项目>] [--roles <角色列表>] [--globs <路径列表>] [--priority <整数>] [--by <操作人>]',
    Object.keys(dreamOptions).filter(name => name.startsWith('dream-')).join(' | ')
  ].join('\n'));
}
else if (action && Object.hasOwn(devOptions, action)) {
  try { await runDevCli(action as DevAction); }
  catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
else if (action && Object.hasOwn(dreamOptions, action)) {
  try { runDreamCli(action as DreamAction); }
  catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
else if (action === 'iter-verify-plan') {
  try {
    const { values } = parseArgs({
      args: process.argv.slice(3),
      options: { project: string, files: string, config: string }
    });
    const c = config(values.config);
    const profile = loadProjectProfile(c.root, values.project ?? '');
    json(resolveIterVerification(profile, csvList(values.files) ?? []));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
else if (action === 'plan-parallel') {
  try {
    const {values, positionals} = parseArgs({args: process.argv.slice(3), allowPositionals: true,
      options: {file: string, json: string, check: flag, config: string}});
    if (Number(values.file !== undefined) + Number(values.json !== undefined) + positionals.length !== 1 ||
        positionals.some(value => value !== '-')) throw Error('请选择一种输入：--file <路径>、--json <文本> 或 -');
    const source = values.file ?? values.json ?? '-';
    const raw = source === '-' ? readFileSync(0, 'utf8') : values.file !== undefined ? readFileSync(source, 'utf8') : source;
    let input: unknown;
    try { input = JSON.parse(raw.replace(/^\uFEFF/, '')); }
    catch { throw Error('任务清单 JSON 格式无效'); }
    const run = values.check ? validateParallelPlan : planParallelTasks;
    const result = run(config(values.config), input);
    json(result);
    if (values.check && !result.ok) process.exitCode = 1;
  } catch (error) {
    json({ok: false, violations: [error instanceof Error ? error.message : String(error)]});
    process.exitCode = 1;
  }
}
else if (action === 'resolve-role') {
  const {values,positionals} = parseArgs({
    args: process.argv.slice(3), allowPositionals: true,
    options: {size: {type: 'string', default: 'default'}, config: {type: 'string'}}
  });
  const [role] = positionals;
  if (!role || positionals.length !== 1) throw Error('用法：resolve-role <角色> [--size default|small]');
  const {size} = values;
  if (size !== 'default' && size !== 'small') throw Error('未知任务规模：'+size);
  console.log(JSON.stringify(resolveRole(config(values.config),role,size),null,2));
}
else if (action === 'print-env') {
  const {values} = parseArgs({args:process.argv.slice(3),options:{config:string,json:flag}});
  const settings = publicConfig(config(values.config));
  if (values.json) json(settings);
  else for (const [key,value] of Object.entries(settings)) console.log(key+'='+JSON.stringify(value));
}
else if (action === 'show-routing') {
  const c = cliConfig();
  json({...routing(c),agy_auth_mode:c.agy_auth_mode});
}
else if (action === 'show-agy-auth' || action === 'set-agy-auth') {
  try {
    const set = action === 'set-agy-auth';
    const {values,positionals} = parseArgs({
      args:process.argv.slice(3),allowPositionals:set,options:{config:string}
    });
    if (set) {
      if (positionals.length !== 1) throw Error('用法：set-agy-auth <isolated|native>');
      json(switchAgyAuthMode(values.config,positionals[0]!));
    } else {
      const {agy_auth_mode,config_path} = config(values.config);
      json({agy_auth_mode,config_path,
        description:'仅 agy 泳道生效。isolated 使用隔离中转凭据，native 使用宿主账号原生登录态。'});
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
else if (action === 'set-mode') {
  const c = cliConfig();
  const mode = process.argv[3];
  if (!mode || mode === '--config') throw Error('用法：set-mode <模式>');
  console.log(JSON.stringify(switchRoutingMode(c.routing_config,mode),null,2));
}
else if (action === 'list-outbox' || action === 'retry-outbox' || action === 'replay-outbox') {
  try {
    const retry = action !== 'list-outbox';
    const { values, positionals } = parseArgs({ args: process.argv.slice(3), allowPositionals: retry,
      options: retry ? { config: string } : { config: string, status: string } });
    let id = 0;
    if (retry) {
      if (positionals.length !== 1) throw Error(`用法：${action} <通知ID>`);
      id = natural(positionals[0]!, '通知 ID', 1);
    }
    const status = typeof values.status === 'string' ? values.status : undefined;
    if (status !== undefined && !['pending', 'delivered', 'dead'].includes(status)) throw Error('未知通知状态：' + status);
    const c = config(values.config);
    const db = openDb(c.state_db,!retry,undefined,c.patrol.target_name);
    try {
      if (retry) json(retryOutbox(db, id));
      else if (status) json(db.prepare('SELECT * FROM outbox WHERE status=? ORDER BY id').all(status));
      else json(db.prepare('SELECT * FROM outbox ORDER BY id').all());
    } finally { db.close(); }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
else {
  const c = cliConfig();
  if (!['init-db','status'].includes(action ?? '')) throw Error('未知命令');
  const db = openDb(c.state_db,action !== 'init-db',undefined,c.patrol.target_name);
  try {
    const runColumns=db.prepare('PRAGMA table_info(patrol_runs)').all();
    const diagnosis=hasTable(db,'patrol_diagnoses') && ['target_name','occurrence_id'].every(name=>runColumns.some(row=>row.name===name)) ?
      db.prepare(`SELECT d.model,d.read_only_enforcement FROM patrol_diagnoses d JOIN patrol_runs p
        ON d.occurrence_id=p.occurrence_id OR d.occurrence_id='legacy-patrol:' || p.id || ':' || d.anomaly_fingerprint
        WHERE p.target_name=? ORDER BY d.completed_at DESC,d.rowid DESC LIMIT 1`) : undefined;
    const timers=db.prepare('SELECT * FROM timers ORDER BY name').all().map(timer=>{
      const isPatrol=timer.kind==='patrol' || timer.name===c.patrol.target_name;
      const latest=isPatrol ? diagnosis?.get(timer.name!) : undefined;
      return {...timer, next_run_utc:timer.next_run?iso(Number(timer.next_run)):null,
        last_run_utc:timer.last_run_at===null || timer.last_run_at===undefined?null:iso(Number(timer.last_run_at)),
        ...(isPatrol?{last_diagnosis_model:latest?.model??null,
          last_diagnosis_read_only_enforcement:latest?.read_only_enforcement??null}:{})};
    });
    const result = {agy_auth_mode: c.agy_auth_mode, 数据库: c.state_db, 日志模式: db.prepare('PRAGMA journal_mode').get(),
       定时器: timers, 租约: db.prepare('SELECT * FROM lane_locks').all(),
       巡检次数: db.prepare('SELECT count(*) AS total FROM patrol_runs').get()};
    console.log(JSON.stringify(result,null,2));
  } finally { db.close(); }
}
