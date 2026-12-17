import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { ROOT, cleanEnv, config } from '../dist/control-plane/config.js';
import { openDb } from '../dist/control-plane/db.js';
import { buildDispatchKnowledge, createWorkflow, devWhy, dispatchStep, type OrcaRunner } from '../dist/control-plane/dev-flow.js';
import { listRules, loadApprovedKnowledge, loadScopedKnowledge, pinRule, reviewRule } from '../dist/control-plane/memory-rules.js';
import { formatContractPreamble, loadProjectProfile, resolveCodingContracts, resolveIterVerification,
  validateProjectProfile } from '../dist/control-plane/project-profile.js';

const project = 'example-webapp';
const files = ['frontend/src/panel.tsx'];
const rule = { rule_key: 'core', title: '测试约束', content: '保存前校验。' };
const contract = { id: 'base', title: '基础规范', match_globs: ['src/**/*.ts'], rules: ['校验输入。'] };

function fixture(t: TestContext) {
  const scratch = join(ROOT, '.scratch');
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, 'contracts-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'config/projects'), { recursive: true });
  for (const name of ['model-routing.json', 'model-catalog.json', 'projects/example-webapp.json'])
    copyFileSync(join(ROOT, 'config', name), join(root, 'config', name));
  const path = join(root, 'config/guchen-hub.json');
  writeFileSync(path, JSON.stringify({ state_db: 'runtime/state.sqlite' }));
  const c = config(path);
  const invoke = (...args: string[]) => spawnSync(process.execPath,
    [join(ROOT, 'dist/control-plane/cli.js'), ...args, '--config', path], { encoding: 'utf8', env: cleanEnv() });
  const cli = (...args: string[]) => {
    const result = invoke(...args);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    return JSON.parse(result.stdout);
  };
  return { c, root, cli, invoke };
}

function memory(t: TestContext) {
  const db = openDb(':memory:');
  t.after(() => db.close());
  return db;
}

test('P1 画像兼容未配置规范，严格校验必填字段、唯一 ID 和可选字段', () => {
  const { coding_contracts, ...legacy } = loadProjectProfile(ROOT, project);
  assert.ok(coding_contracts?.length);
  assert.deepEqual(resolveCodingContracts(validateProjectProfile(legacy), files), []);
  for (const invalid of [null, {}, [null], [contract, { ...contract, id: ' base ' }],
    ...[{ id: ' ' }, { title: '' }, { match_globs: [] }, { match_globs: [5] }, { rules: [] }, { rules: [' '] },
      { priority: NaN }, { priority: '1' }, { priority: null }, { roles: null }, { roles: [''] },
      { reference_files: 'x' }, { reference_files: [false] }].map(change => [{ ...contract, ...change }])])
    assert.throws(() => validateProjectProfile({ ...legacy, coding_contracts: invalid }), /coding_contracts/);
});

test('P1 路径规范按角色命中、去重、排序，迭代计划和预算内提示引用同一组条文', () => {
  const profile = validateProjectProfile({ ...loadProjectProfile(ROOT, project), coding_contracts: [
    { ...contract, id: 'z', roles: [] }, contract,
    { ...contract, id: 'top', priority: 120, roles: ['implement'], reference_files: ['guide.md'] },
    { ...contract, id: 'review', roles: ['review'] }
  ] });
  const changed = ['.\\src\\nested\\app.ts', 'src/app.ts', 'src/app.ts'];
  const resolved = resolveCodingContracts(profile, changed, 'implement');
  assert.deepEqual(resolved.map(item => item.id), ['top', 'base', 'z']);
  assert.equal(resolved[1].priority, 100);
  assert.deepEqual(resolveCodingContracts(profile, changed).map(item => item.id), ['base', 'z']);
  assert.deepEqual(resolveCodingContracts(profile, ['other/app.ts'], 'review'), []);
  assert.deepEqual(resolveIterVerification(profile, changed).matched_contracts[0],
    { id: 'top', title: contract.title, reference_files: ['guide.md'], rules: contract.rules });
  const first = formatContractPreamble(resolved.slice(0, 1), 100);
  assert.match(first, /top.*guide\.md[\s\S]*校验输入/);
  assert.equal(formatContractPreamble(resolved, first.length), first);
  assert.equal(formatContractPreamble(resolved, 0), '');
  assert.ok(resolveIterVerification(loadProjectProfile(ROOT, 'guchen-hub'), ['src/control-plane/db.ts']).matched_contracts.length);
});

test('P1 plan-parallel --check 按各任务的路径与角色汇总规范，保留实施端 iter_verify', t => {
  const { cli } = fixture(t);
  const plan = { project, track: 'iter', tasks: [
    { id: 'front', role: 'implement', files },
    { id: 'audit', role: 'review', files: ['backend/api.py', ...files] },
    { id: 'research', role: 'research', files: ['backend/read.py'] }
  ] };
  const check = () => cli('plan-parallel', '--check', '--json', JSON.stringify(plan));
  const result = check();
  assert.equal(result.ok, true);
  assert.deepEqual(result.matched_contracts.map(item => item.id), ['frontend-accessibility', 'backend-validation']);
  assert.deepEqual(result.iter_verify.matched_contracts, result.matched_contracts.slice(0, 1));
  plan.tasks.splice(1, 1);
  assert.deepEqual(check().matched_contracts, result.iter_verify.matched_contracts);
});

test('P1 旧库增量迁移可重复打开，保留原规则和只读加载格式', t => {
  const { c } = fixture(t);
  const db = openDb(c.state_db);
  try {
    pinRule(db, rule, 10);
    for (const name of ['scope', 'project_name', 'roles_json', 'path_globs_json', 'priority', 'hit_count', 'last_hit_at'])
      db.exec('ALTER TABLE memory_rules DROP COLUMN ' + name);
  } finally { db.close(); }
  const expected = { context: 'core@v1 保存前校验。', versions: ['core@v1'] };
  for (const readOnly of [true, false, false]) {
    const reopened = openDb(c.state_db, readOnly);
    try {
      assert.deepEqual(loadApprovedKnowledge(reopened), expected);
      assert.deepEqual(loadScopedKnowledge(reopened), expected);
      if (!readOnly) {
        const [row] = listRules(reopened);
        assert.deepEqual([row.scope, row.project_name, row.roles, row.path_globs, row.priority, row.hit_count, row.last_hit_at],
          ['global', null, [], [], 100, 0, null]);
      }
    } finally { reopened.close(); }
  }
});

test('P1 人工固定单活版本，审计、回滚与新版本递增沿用既有证据约束', t => {
  const db = memory(t);
  const first = pinRule(db, rule, 10);
  const second = pinRule(db, { ...rule, content: '第二版', scope: 'project', project_name: project, by: 'owner' }, 20);
  assert.equal(second.version, 2);
  assert.deepEqual(listRules(db).map(row => row.status), ['superseded', 'approved']);
  assert.deepEqual(loadScopedKnowledge(db).versions, []);
  const entry = db.prepare("SELECT * FROM audit_log WHERE action='memory-pin' ORDER BY id DESC").get();
  const detail = JSON.parse(String(entry.detail_json));
  assert.deepEqual([entry.caller, entry.created_at, entry.result, detail.actor, detail.previous_rule_id, detail.version, detail.project_name],
    ['memory_rule', 20, second.id, 'owner', first.id, 2, project]);
  assert.equal(db.prepare('SELECT max(watermark_at) AS at FROM dreaming_runs').get().at, null);
  reviewRule(db, { action: 'rollback', ruleKey: rule.rule_key, version: 1 }, 'owner', undefined, 30);
  assert.deepEqual(loadScopedKnowledge(db).versions, ['core@v1']);
  assert.equal(pinRule(db, rule, 40).version, 3);
  assert.equal(listRules(db, 'approved').length, 1);
  assert.deepEqual(loadApprovedKnowledge(db, 9), { context: 'core@v3 保', versions: ['core@v3'] });
  assert.deepEqual(loadApprovedKnowledge(db, 0), { context: '', versions: [] });
});

test('P1 固定失败原子回滚并审计，禁止缺失项目或过滤条件无效的规则', t => {
  const db = memory(t);
  pinRule(db, rule);
  for (const change of [{ scope: 'project' }, { scope: 'global', project_name: project }, { title: ' ' },
    { priority: 1.5 }, { roles: [''] }, { path_globs: [' '] }])
    assert.throws(() => pinRule(db, { ...rule, ...change }));
  db.exec("CREATE TRIGGER fail_pin BEFORE INSERT ON memory_rules BEGIN SELECT RAISE(ABORT,'blocked'); END");
  assert.throws(() => pinRule(db, { ...rule, content: 'v2' }), /blocked/);
  assert.deepEqual(loadScopedKnowledge(db).versions, ['core@v1']);
  assert.equal(db.prepare('SELECT count(*) AS n FROM dreaming_runs').get().n, 1);
  assert.equal(db.prepare("SELECT count(*) AS n FROM audit_log WHERE action='memory-pin.failed'").get().n, 7);
});

test('P1 作用域、角色与路径联合筛选，路径优先于项目、权重、版本、键名，仅对实际注入计数', t => {
  const db = memory(t);
  const local = { scope: 'project' as const, project_name: project };
  const targeted = { roles: ['implement'], path_globs: ['frontend/**', 'src/*.ts'] };
  pinRule(db, { ...rule, priority: 999 });
  pinRule(db, { ...rule, ...local, rule_key: 'project' });
  pinRule(db, { ...rule, ...targeted, rule_key: 'path', priority: -20 });
  pinRule(db, { ...rule, ...local, ...targeted, rule_key: 'exact', priority: -100 });
  for (const name of ['z', 'a', 'new', 'new']) pinRule(db, { ...rule, rule_key: name });
  const options = { project, role: 'implement', files: ['.\\frontend\\src\\app.ts', ...files] };
  const core = ['core@v1', 'new@v2', 'a@v1', 'z@v1'];
  assert.deepEqual(loadScopedKnowledge(db, options).versions, ['exact@v1', 'path@v1', 'project@v1', ...core]);
  assert.deepEqual(loadScopedKnowledge(db, { ...options, project: 'other' }).versions, ['path@v1', ...core]);
  for (const change of [{ role: 'review' }, { role: undefined }, { files: [] }, { files: ['test.ts'] }])
    assert.deepEqual(loadScopedKnowledge(db, { ...options, ...change }).versions, ['project@v1', ...core]);
  assert.ok(listRules(db).every(row => row.hit_count === 0));
  for (const now of [50, 60]) {
    const result = loadScopedKnowledge(db, { ...options, maxChars: 12, trackHits: true, now });
    assert.deepEqual(result.versions, ['exact@v1']);
    assert.equal(result.context.length, 12);
  }
  const hits = listRules(db).filter(row => row.hit_count);
  assert.deepEqual(hits.map(row => [row.rule_key, row.hit_count, row.last_hit_at]), [['exact', 2, 60]]);
});

test('P1 memory-pin 与 memory-inject 命令端到端，预览只读，引用与预算一致', t => {
  const { c, cli, invoke } = fixture(t);
  const inject = ['memory-inject', '--project', project, '--role', 'implement', '--files', files.join(',')];
  const contractOnly = cli(...inject);
  assert.deepEqual(contractOnly.contract_ids, ['frontend-accessibility']);
  const pin = ['memory-pin', '--key', 'core', '--title', rule.title, '--content', rule.content, '--scope', 'project',
    '--project', project, '--roles', 'implement,review', '--globs', 'frontend/**,backend/**', '--priority', '35', '--by', 'owner'];
  const pinned = cli(...pin);
  assert.deepEqual([pinned.priority, pinned.reviewed_by, pinned.roles, pinned.path_globs],
    [35, 'owner', ['implement', 'review'], ['frontend/**', 'backend/**']]);
  const preview = cli(...inject);
  assert.deepEqual(preview.rule_versions, ['core@v1']);
  assert.equal(preview.preamble, contractOnly.preamble + '\ncore@v1 ' + rule.content);
  assert.deepEqual(cli(...inject, '--max-chars', String(contractOnly.preamble.length), '--track-hits'), contractOnly);
  assert.deepEqual(cli(...inject, '--max-chars', '0'), { contract_ids: [], rule_versions: [], preamble: '' });
  assert.equal(invoke(...inject, '--max-chars', 'x').status, 1);
  assert.equal(invoke(...pin.slice(0, 7), '--scope', 'unknown').status, 1);
  assert.deepEqual(cli(...inject, '--track-hits'), preview);
  const db = openDb(c.state_db, true);
  try {
    assert.equal(listRules(db)[0].hit_count, 1);
    assert.deepEqual(buildDispatchKnowledge(c, db, { project, files, role: 'implement' }), preview);
  } finally { db.close(); }
  assert.equal(cli(...pin).version, 2);
  assert.equal(cli('dream-rollback', 'core', '--to-version', '1').id, pinned.id);
});

test('P1 dev-dispatch 预演和真实派单复用同一注入块，事件留痕且仅正式派单累计命中', async t => {
  const { c, root, cli } = fixture(t);
  const repo = join(root, 'repo');
  mkdirSync(repo);
  for (const args of [['init', '-b', 'main'], ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    'commit', '--allow-empty', '-m', 'base']]) {
    const result = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', env: cleanEnv() });
    assert.equal(result.status, 0, result.stderr);
  }
  const db = openDb(c.state_db);
  try {
    pinRule(db, { ...rule, project_name: project, roles: ['implement'], path_globs: ['frontend/**'] });
    const workflow = await createWorkflow(db, { title: '测试派单', repo, project, track: 'iter', skipResearch: true }, c);
    const preview = cli('dev-dispatch', workflow.id, '--step', 'implement', '--files', files[0], '--spec', '执行测试', '--dry-run');
    const injected = preview.injected_knowledge;
    assert.deepEqual(injected.rule_versions, ['core@v1']);
    assert.deepEqual(injected.contract_ids, ['frontend-accessibility']);
    assert.equal(listRules(db)[0].hit_count, 0);
    let prompt = '';
    const runner: OrcaRunner = ({ args, stdin }) => {
      if (args[1] === 'task-create') prompt = stdin;
      const result = { runId: 'run_test', taskId: 'task_test', dispatchId: 'ctx_test', state: 'ready' };
      return { status: 0, stdout: JSON.stringify({ ok: true, result }), stderr: '' };
    };
    const receipt = dispatchStep(db, c, workflow.id, { step: 'implement', spec: '执行测试', files }, runner);
    assert.deepEqual(receipt.injected_knowledge, injected);
    assert.ok(prompt.startsWith(injected.preamble + '\n\n# '));
    assert.ok(prompt.endsWith('执行测试'));
    assert.equal(preview.commands.find(command => command.args[1] === 'task-create').stdin, prompt);
    assert.deepEqual(devWhy(db, workflow.id).find(event => event.kind === 'dispatched').detail.injected_knowledge, injected);
    assert.equal(listRules(db)[0].hit_count, 1);
  } finally { db.close(); }
});
