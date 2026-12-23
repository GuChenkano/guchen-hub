import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { ROOT, cleanEnv, config } from '../dist/control-plane/config.js';
import { openDb } from '../dist/control-plane/db.js';
import { buildDispatchKnowledge, createWorkflow, devWhy, dispatchStep, type OrcaRunner } from '../dist/control-plane/dev-flow.js';
import { getRule, insertDraft, listRules, loadApprovedKnowledge, loadScopedKnowledge, pinRule, reviewRule,
  searchRules } from '../dist/control-plane/memory-rules.js';
import { runDream } from '../dist/prechecks/nightly-dreaming.js';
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

test('P2 检索按字面量匹配代码、中英混排、三元组和短词，按作用域过滤后限量', t => {
  const db = memory(t);
  const options = { project, role: 'implement', files };
  const input = { ...rule, title: '后台入口', content: '保存前校验 check_input 和 node:sqlite，界面有 a"b、50% 和 AI。' };
  const global = pinRule(db, { ...input, priority: 999 });
  const local = pinRule(db, { ...input, rule_key: 'front-end', project_name: project, roles: ['implement'],
    path_globs: ['frontend/**'], priority: -1 });
  pinRule(db, { ...input, rule_key: 'hidden', project_name: 'other', path_globs: ['frontend/**'] });
  for (const query of ['CHECK_input', 'node:sqlite', '保存前', '口', 'AI', '后台', '校验check_input', 'a"b', '%', '前校验 AI'])
    assert.deepEqual(searchRules(db, query, options).map(row => row.id), [local.id, global.id], query);
  for (const query of ['无关 OR 保存前', '" OR *', 'NEAR(保存前)', '保存前%', "' OR 1=1 --", 'check%input'])
    assert.deepEqual(searchRules(db, query, options), []);
  for (const change of [{ role: 'review' }, { files: [] }, { project: 'unknown' }])
    assert.deepEqual(searchRules(db, '保存前', { ...options, ...change, limit: 1 }).map(row => row.id), [global.id]);
  assert.deepEqual(searchRules(db, 'front-end'), []);
  assert.equal(searchRules(db, '保存前', { ...options, limit: 1 })[0].id, local.id);
  assert.ok(listRules(db).every(row => row.hit_count === 0 && row.last_hit_at === null));
  for (const query of ['', ' ', '\0', 'a'.repeat(513)]) assert.throws(() => searchRules(db, query));
  for (const limit of [0, 1.5, 101]) assert.throws(() => searchRules(db, '后台', { limit }));
});

test('P2 只读旧库回退，首次写打开回填 FTS5，重开和增量改删保持索引一致', t => {
  const { c } = fixture(t);
  const db = openDb(c.state_db);
  try {
    pinRule(db, rule, 1);
    db.exec('DROP TRIGGER memory_fts_insert; DROP TRIGGER memory_fts_delete; DROP TRIGGER memory_fts_update;' +
      'DROP TABLE memory_rules_fts; ALTER TABLE memory_rules DROP COLUMN last_invalidated_at');
  } finally { db.close(); }
  for (const readOnly of [true, false, false, true]) {
    const reopened = openDb(c.state_db, readOnly);
    try {
      assert.equal(searchRules(reopened, '保存前')[0].rule_key, 'core');
      assert.equal(getRule(reopened, { ruleKey: 'core' }).last_invalidated_at, null);
      if (!readOnly) {
        assert.equal(reopened.prepare("SELECT count(*) AS n FROM memory_rules_fts WHERE memory_rules_fts MATCH '保存前'").get().n, 1);
        reopened.exec("INSERT INTO memory_rules_fts(memory_rules_fts,rank) VALUES('integrity-check',1)");
      }
    } finally { reopened.close(); }
  }
  const writer = openDb(c.state_db);
  try {
    writer.exec("UPDATE memory_rules SET content='重新建立索引'");
    assert.deepEqual(searchRules(writer, '保存前'), []);
    assert.equal(searchRules(writer, '建立索引').length, 1);
    writer.exec('DELETE FROM memory_rules');
    writer.exec("INSERT INTO memory_rules_fts(memory_rules_fts,rank) VALUES('integrity-check',1)");
  } finally { writer.close(); }
});

test('P2 CLI 搜索只返回目录，查阅明确区分有效版和历史，软失效可审计、可回滚', t => {
  const { c, cli, invoke } = fixture(t);
  assert.deepEqual(cli('memory-search', '保存前'), []);
  assert.equal(existsSync(c.state_db), false);
  const pin = ['memory-pin', '--key', 'core', '--title', rule.title, '--content'];
  const first = cli(...pin, '历史规则');
  const second = cli(...pin, '保存前' + '长正文'.repeat(500));
  assert.deepEqual(cli('memory-search', '--query', '保存前', '--limit', '1'),
    [{ id: second.id, rule_key: 'core', version: 2, title: rule.title, status: 'approved' }]);
  assert.deepEqual(cli('memory-get', '--key', 'core'), second);
  assert.equal(cli('memory-get', '--key', 'core', '--version', '1').content, first.content);
  assert.equal(invoke('memory-get', '--key', 'core', '--id', String(first.id)).status, 1);
  assert.equal(invoke('memory-search', '保存前', '--limit', '101').status, 1);
  const invalid = cli('memory-invalidate', '--id', String(second.id), '--by', 'owner', '--note', '旧约束');
  assert.equal(invalid.status, 'superseded');
  assert.equal(invalid.approved_at, second.approved_at);
  assert.ok(invalid.last_invalidated_at >= second.approved_at);
  assert.equal(invoke('memory-invalidate', String(second.id)).status, 1);
  assert.equal(invoke('memory-get', '--key', 'core').status, 1);
  assert.deepEqual(cli('memory-get', '--id', String(second.id)), invalid);
  assert.deepEqual(cli('memory-search', '保存前'), []);
  assert.equal(cli('memory-search', '保存前', '--status', 'all')[0].id, second.id);
  assert.deepEqual(cli('memory-inject').rule_versions, []);
  const db = openDb(c.state_db, true);
  try {
    assert.deepEqual(loadApprovedKnowledge(db).versions, []);
    const audit = db.prepare("SELECT result,detail_json FROM audit_log WHERE action='memory-invalidate'").get();
    const detail = JSON.parse(String(audit.detail_json));
    assert.deepEqual([audit.result, detail.actor, detail.note], [second.id, 'owner', '旧约束']);
    assert.equal(db.prepare("SELECT count(*) AS n FROM audit_log WHERE action='memory-invalidate.failed'").get().n, 1);
  } finally { db.close(); }
  cli(...pin, '第三版');
  const restored = cli('dream-rollback', 'core', '--to-version', '2');
  assert.deepEqual([restored.id, restored.approved_at, restored.last_invalidated_at, restored.hit_count],
    [second.id, second.approved_at, invalid.last_invalidated_at, 0]);
  assert.deepEqual(cli('memory-search', 'core').map(row => row.version), [2]);
});

test('P2 同内容待审和生效版本去重，新证据可复审，失效和恢复保留审批门槛', t => {
  const db = memory(t);
  const evidence = ['one', 'two', 'three'].map(rule_key => pinRule(db, { ...rule, rule_key }));
  const draft = (source: typeof evidence[number], content = rule.content) =>
    insertDraft(db, source.draft_run_id, { ...rule, content, evidence_ids: source.evidence_ids },
      new Map([[source.evidence_ids[0], { source_ref: source.source_refs[0] }]]), 10);
  const id = Number(draft(evidence[0]).lastInsertRowid);
  draft(evidence[1], '其他内容');
  assert.equal(draft(evidence[2]), undefined);
  assert.throws(() => reviewRule(db, { action: 'invalidate', id }), /生效/);
  reviewRule(db, { action: 'reject', id });
  assert.equal(draft(evidence[0]), undefined);
  const next = Number(draft(evidence[2]).lastInsertRowid);
  reviewRule(db, { action: 'approve', id: next });
  assert.equal(draft(evidence[1]), undefined);
  reviewRule(db, { action: 'invalidate', id: next });
  assert.throws(() => reviewRule(db, { action: 'approve', id: next }), /draft/);
  db.prepare("UPDATE memory_rules SET source_refs_json='[]' WHERE id=?").run(next);
  assert.throws(() => reviewRule(db, { action: 'rollback', ruleKey: 'core', version: 3 }), /出处/);
  assert.throws(() => getRule(db, { ruleKey: 'core' }), /不存在/);
});

test('P2 归档提醒以实际命中或最近生效为准，默认 90 天，按次指定且不改规则', t => {
  const { c, root, cli, invoke } = fixture(t);
  mkdirSync(join(root, 'memory/user-notes'), { recursive: true });
  const now = Date.now(), day = 86_400_000;
  const db = openDb(c.state_db);
  try {
    const old = now - 100 * day;
    pinRule(db, { ...rule, rule_key: 'recent' }, old);
    loadScopedKnowledge(db, { trackHits: true, now: now - 20 * day });
    pinRule(db, { ...rule, rule_key: 'boundary' }, now - 90 * day);
    pinRule(db, { ...rule, rule_key: 'fresh' }, now - 90 * day + 1);
    const removed = pinRule(db, { ...rule, rule_key: 'inactive' }, old);
    reviewRule(db, { action: 'invalidate', id: removed.id }, 'owner', '', old + day);
    pinRule(db, { ...rule, rule_key: 'restored' }, old);
    pinRule(db, { ...rule, rule_key: 'restored' }, old + day);
    reviewRule(db, { action: 'rollback', ruleKey: 'restored', version: 1 }, 'owner', '', now - day);
    const before = listRules(db);
    const report = (run: { draft_path: string }) => readFileSync(join(root, run.draft_path), 'utf8');
    const normal = report(runDream(c, db, now));
    assert.match(normal, /归档提醒.*90 天/);
    assert.match(normal, /boundary@v1.*生效/);
    assert.doesNotMatch(normal, /recent@|inactive@|fresh@|restored@/);
    const custom = report(cli('dream-run', '--stale-days', '10'));
    assert.match(custom, /归档提醒.*10 天/);
    assert.match(custom, /recent@v1.*最后命中/);
    assert.doesNotMatch(custom, /inactive@|restored@/);
    assert.equal(invoke('dream-run', '--stale-days', '0').status, 1);
    assert.deepEqual(listRules(db), before);
  } finally { db.close(); }
});
