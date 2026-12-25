import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readFileSync,
  realpathSync, renameSync, unlinkSync, writeFileSync, type Stats
} from 'node:fs';
import { dirname, isAbsolute, join, posix, resolve } from 'node:path';

const maxBytes = 512 * 1024;
const protectedNames = /^(?:runtime|node_modules|dist|logs?|staging|secrets?|credentials?|memory|auth\.json|credentials\.json|id_(?:rsa|dsa|ecdsa|ed25519)|known_hosts|authorized_keys|agents\.md)$/i;
const protectedSuffix = /\.(?:env|sqlite3?|db|log|jsonl|dpapi|key|pem|ppk|pfx|p12|crt|token|secret|jks|kdbx|bak|local\.json)(?:$|[-.])/i;
const windowsDevice = /^(?:con|conin\$|conout\$|clock\$|nul|prn|aux|com[\d¹²³]|lpt[\d¹²³]) *(?:\.|$)/i;

// Check each component before normalization. Windows aliases must never become a second scope.
export function normalizeScope(file: string): string {
  if (typeof file !== 'string' || !file || file.length > 1024 || file.normalize('NFC') !== file)
    throw Error('文件范围无效');
  const parts = file.replaceAll('\\', '/').split('/');
  for (const part of parts) {
    if (!part || part.length > 255 || part.startsWith('.') || part.endsWith('.') || part.trim() !== part ||
        /[\x00-\x1f<>:"|?*~\u007f\ud800-\udfff]/u.test(part) || windowsDevice.test(part) ||
        protectedNames.test(part) || protectedSuffix.test(part)) throw Error('文件路径越界或受保护');
  }
  const relative = parts.join('/');
  if (/^config\/(?:model-routing\.json|model-catalog\.json|guchen-hub\.json|projects\/)/i.test(relative))
    throw Error('禁止访问控制配置');
  return relative;
}

function rootDirectory(root: string) {
  const path = resolve(root);
  if (!isAbsolute(root) || dirname(path) === path || !lstatSync(path).isDirectory() || realpathSync.native(path) !== path)
    throw Error('工作树路径无效');
  return path;
}

function regular(info: Stats) {
  if (!info.isFile() || info.nlink !== 1 || info.size > maxBytes) throw Error('仅允许单链接小型普通文件');
}

function locate(root: string, files: string[], file: string) {
  const name = normalizeScope(file);
  if (!files.map(normalizeScope).includes(name)) throw Error('文件未获本单授权');
  let path = rootDirectory(root);
  const components = name.split('/');
  const leaf = components.pop()!;
  for (const part of components) {
    path = join(path, part);
    if (!lstatSync(path).isDirectory() || realpathSync.native(path) !== path) throw Error('工作树目录含链接或别名');
  }
  path = join(path, leaf);
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (info) {
    regular(info);
    if (realpathSync.native(path) !== path) throw Error('文件路径含链接或别名');
  }
  return { path, info };
}

function digest(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

export function readScoped(root: string, files: string[], file: string): { text: string; sha256: string } {
  const { path, info } = locate(root, files, file);
  if (!info) throw Error('文件不存在');
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fstatSync(fd);
    regular(opened);
    if (opened.dev !== info.dev || opened.ino !== info.ino) throw Error('文件已变更');
    const bytes = readFileSync(fd);
    if (bytes.length !== opened.size || bytes.includes(0)) throw Error('文件已变化或为二进制');
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    return { text, sha256: digest(text) };
  } finally {
    closeSync(fd);
  }
}

type Patch = { path: string; before: string | null; text: string };

export function writeScoped(root: string, files: string[], patch: Patch): { sha256: string } {
  const { path, info } = locate(root, files, patch.path);
  if (typeof patch.text !== 'string' || !patch.text.isWellFormed() || patch.text.includes('\0') ||
      Buffer.byteLength(patch.text) > maxBytes) throw Error('替换内容无效或过大');
  const sha256 = digest(patch.text);
  if (sha256 === patch.before) throw Error('拒绝重复写入');
  if (info && !(info.mode & 0o200)) throw Error('文件只读');

  // The exclusive staging file serializes cooperating writers through the final compare and swap.
  // The broker owns the checkout; no external process may mutate its directories while it is lent.
  const stage = join(dirname(path), '.dispatch-' + digest(path.toLowerCase()) + '.tmp');
  const fd = openSync(stage, 'wx', info ? info.mode & 0o777 : 0o600);
  let staged = true;
  try {
    try {
      writeFileSync(fd, patch.text, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    const current = locate(root, files, patch.path);
    if (patch.before === null) {
      if (current.info) throw Error('创建目标已存在');
      linkSync(stage, path); // Atomic create without replacing a concurrent winner.
    } else {
      if (!current.info || readScoped(root, files, patch.path).sha256 !== patch.before)
        throw Error('文件基线已变化，需重新取证');
      renameSync(stage, path);
      staged = false;
    }
    return { sha256 };
  } finally {
    if (staged) unlinkSync(stage);
  }
}

type ModuleInfo = { name: string; test: boolean; dependencies: Record<string, string> };
type Snapshot = ModuleInfo & { source: string };
type ModuleBody = (require: (id: string) => unknown, module: { exports: unknown }, exports: unknown) => unknown;

// Snapshot only the explicit relative CJS dependencies reachable from registered checks.
function snapshots(root: string, tests: string[], files: string[]): Snapshot[] {
  if (!tests.length || tests.length > 16) throw Error('验证项数量无效');
  const registered = tests.map(normalizeScope);
  const allowed = files.map(normalizeScope);
  const pending = new Set(registered);
  if (pending.size !== registered.length || registered.some(name => allowed.includes(name)))
    throw Error('验证项重复或与可写文件重叠');
  const result: Snapshot[] = [];
  let bytes = 0;
  for (const name of pending) {
    if (!/\.(?:cjs|js)$/.test(name)) throw Error('仅支持显式 JS/CJS 文件');
    const test = registered.includes(name);
    const { text: source } = readScoped(root, test ? registered : allowed, name);
    bytes += Buffer.byteLength(source);
    if (bytes > 2 * 1024 * 1024 || /\bimport\b/.test(source)) throw Error('验证范围超限或含模块导入');
    const dependencies: Record<string, string> = Object.create(null);
    const remainder = source.replace(/\brequire\s*\(\s*(['"])([^'"\r\n]+)\1\s*\)/g, (_, _quote, id: string) => {
      if (test && (id === 'node:test' || id === 'node:assert/strict')) return '';
      if (!/^\.\.?\//.test(id) || id.includes('\\')) throw Error('禁止外部依赖');
      const target = normalizeScope(posix.join(posix.dirname(name), id));
      if (!allowed.includes(target)) throw Error('依赖未获授权');
      dependencies[id] = target;
      pending.add(target);
      if (pending.size > 64) throw Error('验证依赖过多');
      return '';
    });
    if (/\brequire\b/.test(remainder)) throw Error('仅支持静态依赖');
    result.push({ name, test, source, dependencies });
  }
  return result;
}

// This entire function runs inside the fresh VM realm. It accepts only a primitive string and
// functions compiled in that same realm. No Node objects or host callbacks cross this boundary.
function runChecks(encoded: string, ...bodies: ModuleBody[]): boolean {
  const info: ModuleInfo[] = JSON.parse(encoded);
  // The code under test can modify realm prototypes. Build the lookup tables before loading it.
  const modules: Record<string, { item: ModuleInfo; body: ModuleBody }> = Object.create(null);
  const loaded: Record<string, { exports: unknown }> = Object.create(null);
  info.forEach((item, index) => { modules[item.name] = { item, body: bodies[index]! }; });
  const same = Object.is;
  const owns = Object.hasOwn;
  let valid = true;
  let checks = 0;
  let assertions = 0;

  function deny(): never {
    valid = false;
    throw Error('拒绝验证');
  }
  function ok(value: unknown) {
    if (!value) deny();
    assertions++;
  }
  function equal(value: unknown, expected: unknown) {
    ok(same(value, expected));
  }
  function test(name: string, callback: () => unknown) {
    if (!name || typeof callback !== 'function') deny();
    const before = assertions;
    const value = callback();
    if (value !== undefined || assertions === before) deny();
    checks++;
  }
  const assert = Object.freeze(Object.assign(ok, { ok, equal, strictEqual: equal }));
  const register = Object.freeze(Object.assign(test, { test }));

  function load(name: string): unknown {
    const existing = loaded[name];
    if (existing) return existing.exports;
    const entry = modules[name];
    if (!entry) deny();
    const { item, body } = entry;
    const module = { exports: {} };
    loaded[name] = module;
    function localRequire(id: string): unknown {
      if (item.test && id === 'node:test') return register;
      if (item.test && id === 'node:assert/strict') return assert;
      if (typeof id !== 'string' || !owns(item.dependencies, id)) deny();
      return load(item.dependencies[id]!);
    }
    if (body(localRequire, module, module.exports) !== undefined) deny();
    return module.exports;
  }

  for (let index = 0; index < info.length; index++) {
    const item = info[index]!;
    if (!item.test) continue;
    const before = checks;
    load(item.name);
    if (checks === before) deny();
  }
  return valid && checks > 0;
}

// The subprocess receives snapshots on stdin. Its argv, executable and environment are fixed.
// This restricted synchronous fixture runner still requires OS isolation for untrusted production use.
const verifier = String.raw`
'use strict';
const vm = require('node:vm');
const input = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
const context = vm.createContext(vm.constants.DONT_CONTEXTIFY, {
  codeGeneration: { strings: false, wasm: false }, microtaskMode: 'afterEvaluate'
});
delete context.console;
delete context.WebAssembly;
delete context.SharedArrayBuffer;
const run = vm.runInContext(${JSON.stringify('"use strict";(' + runChecks.toString() + ')')}, context);
const bodies = input.map(item => vm.compileFunction('"use strict";\n' + item.source,
  ['require', 'module', 'exports'], { parsingContext: context }));
const manifest = input.map(({ source, ...info }) => info);
if (run(JSON.stringify(manifest), ...bodies) !== true) process.exitCode = 1;
`;

function runIsolated(input: Snapshot[]): Promise<boolean> {
  return new Promise(resolveResult => {
    const child = spawn(process.execPath, [
      '--permission', '--no-addons', '--disallow-code-generation-from-strings', '--disable-proto=throw',
      '--max-old-space-size=64', '--input-type=commonjs', '-e', verifier
    ], { env: {}, cwd: dirname(process.execPath), shell: false, windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] });
    let failed = false;
    const timer = setTimeout(() => {
      failed = true;
      child.kill('SIGKILL');
    }, 4000);
    child.on('error', () => { failed = true; });
    child.stdin.on('error', () => { failed = true; });
    child.on('close', code => {
      clearTimeout(timer);
      resolveResult(!failed && code === 0);
    });
    child.stdin.end(JSON.stringify(input));
  });
}

export async function verifyScoped(root: string, tests: string[], files: string[] = []): Promise<{ ok: boolean; summary: string }> {
  try {
    if (await runIsolated(snapshots(root, tests, files))) return { ok: true, summary: '预登记验证通过' };
  } catch {
    // Keep paths, source text and errors away from the model and the audit receipt.
  }
  return { ok: false, summary: '预登记验证未通过或超出范围' };
}
