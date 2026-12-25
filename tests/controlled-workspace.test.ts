import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync,
  symlinkSync, writeFileSync
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { normalizeScope, readScoped, verifyScoped, writeScoped } from '../dist/tools/controlled-workspace.js';

const source = 'src/sum.cjs';
const check = 'tests/sum.test.cjs';
const sample = "const test=require('node:test');const assert=require('node:assert/strict');" +
  "const sum=require('../src/sum.cjs');test('adds',()=>assert.equal(sum(2,3),5));";
const good = 'module.exports=(a,b)=>a+b;';

function fixture(t: TestContext) {
  mkdirSync(resolve('.scratch'), { recursive: true });
  const base = realpathSync.native(resolve('.scratch'));
  const root = mkdtempSync(join(base, 'scoped-workspace-'));
  t.after(() => {
    assert.equal(dirname(realpathSync.native(root)), base);
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(join(root, 'src'));
  mkdirSync(join(root, 'tests'));
  writeFileSync(join(root, source), good);
  writeFileSync(join(root, check), sample);
  return root;
}

test('受控目录按组件规范化，拒绝越界、设备名、别名、隐藏与敏感文件', () => {
  assert.equal(normalizeScope('src\\嵌套\\文件.js'), 'src/嵌套/文件.js');
  for (const path of [
    '', '/abs.js', 'a//b', 'a/../b', 'a\\.\\b', 'a/', 'C:\\src\\test', '\\\\host\\share\\file',
    'a/b:c', 'a/<b>', 'a/.git/info', 'src/AGENTS.md', 'a/.env.dev', 'config/model-routing.json',
    'config/model-catalog.json', 'config/projects/prod.json', 'abc/.ssh/test', 'src/ID_RSA',
    'a\\auth.json', 'dir/credentials.json', 'runtime/x', 'staging/x', 'logs/x', 'dist/x', 'memory/x',
    'node_modules/x', 'system.sqlite-wal', 'sys.log.1', 'sys.jsonl', 'x.dpapi', 'foo.key', 'repo.pem',
    'aux.txt', 'CON .js', 'conout$', 'LPT¹.js', 'com2', 'nul', 'a. ', 'a.', ' b', 'a/~1.b',
    'a\u0000x', 'a\u0001b', 'e\u0301.js', '\ud800', 'f'.repeat(256)
  ]) assert.throws(() => normalizeScope(path), JSON.stringify(path));
});

test('单文件读写保留 UTF-8 与 BOM，哈希过期、越权或重复写入均失败', t => {
  const root = fixture(t);
  const files = [source];
  const text = '\ufeff原来的文本🚀\n';
  writeFileSync(join(root, source), text);
  const original = readScoped(root, files, 'src\\sum.cjs');
  assert.deepEqual(original, { text, sha256: createHash('sha256').update(text).digest('hex') });
  assert.throws(() => readScoped(root, [check], source));
  assert.throws(() => readScoped('.', files, source));
  assert.throws(() => readScoped(root, ['src'], 'src'));
  assert.throws(() => writeScoped(root, [check], { path: source, before: original.sha256, text: good }));
  assert.throws(() => writeScoped(root, files, { path: source, before: null, text: good }));
  assert.throws(() => writeScoped(root, files, { path: source, before: original.sha256, text }));
  const patch = { path: source, before: original.sha256, text: good };
  const updated = writeScoped(root, files, patch);
  assert.deepEqual(readScoped(root, files, source), { text: good, ...updated });
  assert.throws(() => writeScoped(root, files, patch));
  assert.throws(() => writeScoped(root, files, { ...patch, text: 'stale' }));
  assert.equal(readFileSync(join(root, source), 'utf8'), good);
  assert.deepEqual(readdirSync(join(root, 'src')), ['sum.cjs']);
});

test('显式创建仅限存在的父目录，禁止重放并清理临时文件', t => {
  const root = fixture(t);
  const path = 'src/new.js';
  const missing = 'missing/new.js';
  const files = [path, missing];
  const patch = { path, before: null, text: '新增内容' };
  assert.throws(() => readScoped(root, files, path));
  assert.throws(() => writeScoped(root, files, { ...patch, before: 'invalid' }));
  assert.throws(() => writeScoped(root, files, { ...patch, path: missing }));
  assert(!existsSync(join(root, 'missing')));
  const created = writeScoped(root, files, patch);
  assert.deepEqual(readScoped(root, files, path), { text: patch.text, ...created });
  assert.throws(() => writeScoped(root, files, patch));
  assert.deepEqual(readdirSync(join(root, 'src')).sort(), ['new.js', 'sum.cjs']);
});

test('父目录联接、硬链接及大小写别名均无法用于读写', t => {
  const root = fixture(t);
  symlinkSync(join(root, 'src'), join(root, 'linked'), 'junction');
  const alias = 'linked/sum.cjs';
  assert.throws(() => readScoped(root, [alias], alias));
  assert.throws(() => readScoped(join(root, 'linked'), ['sum.cjs'], 'sum.cjs'));
  assert.throws(() => writeScoped(root, ['linked/new.js'], { path: 'linked/new.js', before: null, text: 'x' }));
  assert.throws(() => readScoped(root, ['src/SUM.cjs'], 'src/SUM.cjs'));
  const original = readScoped(root, [source], source);
  linkSync(join(root, source), join(root, 'src', 'other.cjs'));
  assert.throws(() => readScoped(root, [source], source));
  assert.throws(() => writeScoped(root, [source], { path: source, before: original.sha256, text: 'x' }));
  assert.equal(readFileSync(join(root, source), 'utf8'), good);
});

test('二进制、非法 UTF-8、孤立代理项以及超长内容被拒绝', t => {
  const root = fixture(t);
  const large = 'a'.repeat(512 * 1024 + 1);
  const before = readScoped(root, [source], source).sha256;
  for (const text of ['a\0b', '\ud800', large])
    assert.throws(() => writeScoped(root, [source], { path: source, before, text }));
  for (const bytes of [Buffer.from([0xff]), Buffer.from([0]), Buffer.from(large)]) {
    writeFileSync(join(root, source), bytes);
    assert.throws(() => readScoped(root, [source], source));
  }
});

test('预登记验证按明确的 JS/CJS 依赖闭包执行，结果随代码变化', async t => {
  const root = fixture(t);
  assert.equal((await verifyScoped(root, [check], [source, 'src/missing.cjs'])).ok, true);
  writeFileSync(join(root, source), 'module.exports=(a,b)=>a-b;');
  assert.equal((await verifyScoped(root, [check], [source])).ok, false);
  writeFileSync(join(root, source), "module.exports = require('./add.js');");
  writeFileSync(join(root, 'src', 'add.js'), good);
  assert.equal((await verifyScoped(root, [check], [source])).ok, false);
  assert.equal((await verifyScoped(root, [check], [source, 'src/add.js'])).ok, true);
});

test('无效验证范围、缺少断言、伪通过、异步测试以及无关文件都拒绝', async t => {
  const root = fixture(t);
  for (const tests of [[], [check, check], ['missing.cjs'], ['../outside.cjs'], ['tests/run.cmd'], [check + ' && echo']])
    assert.equal((await verifyScoped(root, tests, [source])).ok, false);
  assert.equal((await verifyScoped(root, [check])).ok, false);
  assert.equal((await verifyScoped(root, [check], [source, check])).ok, false);
  const second = 'tests/other.js';
  for (const code of [
    '', "require('node:test')('empty',()=>{});",
    "require('node:test')('async',async()=>require('node:assert/strict').ok(true));",
    "try {require('node:assert/strict').ok(false)} catch {}" + sample,
    "throw Error('private diagnostic');"
  ]) {
    writeFileSync(join(root, second), code);
    const result = await verifyScoped(root, [check, second], [source]);
    assert.equal(result.ok, false);
    assert(!result.summary.includes('private diagnostic'));
    assert(!result.summary.includes(root));
  }
});

test('验证拒绝宿主内置模块、动态导入、字符串求值与网络访问', async t => {
  const root = fixture(t);
  for (const code of [
    "require('node:fs');", "require('node:child_process');", "require('node:test');",
    "require('node:net');", "const id='node:fs'; require(id);", "import/*comment*/('node:fs');",
    "require('../../outside.js');", "require('../tests/sum.test.cjs');",
    "process.exit(0);", "Function('return 1')();", "module.constructor.constructor('return 1')();",
    "fetch('invalid');", "console.log('private diagnostic');"
  ]) {
    writeFileSync(join(root, source), code + good);
    assert.equal((await verifyScoped(root, [check], [source])).ok, false, code);
  }
});

test('修改原型无法跳过后续预登记验证，超限的依赖图被拒绝', async t => {
  const root = fixture(t);
  const second = 'tests/second.cjs';
  writeFileSync(join(root, source), 'Array.prototype[Symbol.iterator]=function*(){};' + good);
  writeFileSync(join(root, second), "throw Error('second check failed');");
  assert.equal((await verifyScoped(root, [check, second], [source])).ok, false);
  const modules = Array.from({ length: 64 }, (_, index) => 'src/m' + index + '.js');
  writeFileSync(join(root, source), modules.map(name => "require('../" + name + "');").join('\n') + good);
  for (const name of modules) writeFileSync(join(root, name), 'module.exports=1;');
  assert.equal((await verifyScoped(root, [check], [source, ...modules])).ok, false);
  const large = '/*' + 'a'.repeat(512 * 1024 - 4) + '*/';
  for (const name of modules.slice(0, 4)) writeFileSync(join(root, name), large);
  writeFileSync(join(root, source), modules.slice(0, 4).map(name => "require('../" + name + "');").join('\n') + good);
  assert.equal((await verifyScoped(root, [check], [source, ...modules])).ok, false);
});

test('超时验证进程被终止，后续验证可继续执行', { timeout: 15000 }, async t => {
  const root = fixture(t);
  writeFileSync(join(root, source), 'for (;;) {}');
  assert.equal((await verifyScoped(root, [check], [source])).ok, false);
  writeFileSync(join(root, source), good);
  assert.equal((await verifyScoped(root, [check], [source])).ok, true);
});
