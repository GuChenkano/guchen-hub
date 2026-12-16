import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parseEnv } from 'node:util';
import { readRouting } from '../control-plane/config.js';
import { PACKAGE_ROOT } from '../control-plane/env.js';
import { listProjectProfiles } from '../control-plane/project-profile.js';

const commitSubject = /^\[(\d{4})-(\d{2})-(\d{2})\]\[(FEAT|FIX|DOCS|REFACTOR|TEST|PERF|STYLE|CHORE)\] (.+)$/;
const skippedDirectories = new Set(['.git', 'node_modules', 'dist', '.scratch', 'runtime', 'logs', 'staging']);
const topLevelDirectories = new Set(['config', 'docs', 'memory', 'runtime', 'scripts', 'src', 'tests', '.github']);
const requiredIgnores = ['.env*', '*.sqlite*', '*.dpapi', '*.log', '*.jsonl', '/.scratch/', '/runtime/*'];
const maxAgentsDocBytes = 1500;
const sensitiveFilename = /(?:\.env$|^\.env\.|\.(?:sqlite3?|sqlite-.*|db|db-.*|log|jsonl|dpapi|key|pem|pfx|p12|bak|token|secret)$|^(?:auth|credentials)\.json$)/i;
const sensitiveText = /-----BEGIN (?:[A-Z0-9-]+ )*[P]RIVATE KEY-----|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-proj-[A-Za-z0-9_-]{20,}/;
const directNodeEnv = /\bprocess\.env(?:\.HUB_|\[['"]HUB_)/;
const directPowerShellEnv = /\b(?:Get-Content|ReadAllText|ReadAllLines|Import-)[^\r\n]*\.env(?![.\w-])|\bJoin-Path\s+\S+\s+['"]\.env['"]/i;

export function validateCommitMessage(message: string): string[] {
  const subject = message.split(/\r\n?|\n/).find(line => !line.startsWith('#') && line.trim() !== '');
  const match = subject?.match(commitSubject);
  if (!match) return ['提交主题必须采用 [YYYY-MM-DD][TYPE] 中文描述格式，并使用允许的 TYPE'];

  const date = match.slice(1, 4).join('-');
  const description = match[5] ?? '';
  const parsed = new Date(`${date}T00:00:00Z`);
  const violations: string[] = [];
  if (date.startsWith('0000-') || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    violations.push(`提交日期不是有效的公历日期：${date}`);
  }
  if (description !== description.trim()) violations.push('提交描述有首尾空白');
  if (!/\p{Script=Han}/u.test(description)) violations.push('提交描述必须包含中文字符');
  return violations;
}

function* walkFiles(root: string, directory = ''): Generator<string> {
  for (const entry of readdirSync(join(root, directory), { withFileTypes: true })) {
    const path = directory ? `${directory}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (!skippedDirectories.has(entry.name)) yield* walkFiles(root, path);
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      yield path;
    }
  }
}

function repoFiles(root: string): Iterable<string> {
  if (existsSync(join(root, '.git'))) {
    const git = spawnSync('git', ['-C', root, 'ls-files', '-z'], {
      encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, windowsHide: true,
    });
    if (git.status === 0) return git.stdout.split('\0').filter(Boolean);
  }
  return walkFiles(root);
}

function readText(path: string): string | undefined {
  const bytes = readFileSync(path);
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  if (!bytes.includes(0)) return bytes.toString('utf8');
}

function isInside(root: string, path: string): boolean {
  const fromRoot = relative(root, path);
  return fromRoot !== '..' && !fromRoot.startsWith(`..${sep}`) && !isAbsolute(fromRoot);
}

function markdownViolations(root: string, file: string, text: string): string[] {
  const violations: string[] = [];
  let fence: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker?.[1]?.startsWith(fence) && marker[2]?.trim() === '') fence = undefined;
      continue;
    }
    if (marker?.[1]) {
      fence = marker[1];
      continue;
    }

    for (const link of line.matchAll(/\[[^\[\]]*\]\(\s*(?:<([^<>]*)>|((?:[^\s()]|\([^()\s]*\))*))(?:\s+(?:"[^"]*"|'[^']*'|\([^()]*\)))?\s*\)/g)) {
      const target = link[1] ?? link[2] ?? '';
      if (!target || /^(?:https?:\/\/|mailto:|#)/i.test(target)) continue;
      try {
        const [destination = ''] = target.split('#', 1);
        const path = resolve(root, dirname(file), decodeURIComponent(destination));
        if (isInside(root, path) && isInside(root, realpathSync(path))) continue;
      } catch {
        // A missing or invalid destination is reported with its Markdown path.
      }
      violations.push(`E3b ${file}：链接目标不存在或超出仓库范围：${target}`);
    }
  }
  return violations;
}

function checkModelCatalog(root: string, routing: ReturnType<typeof readRouting>): string[] {
  const file = 'config/model-catalog.json';
  const path = join(root, file);
  const prefix = `E4 ${file}：`;
  if (!lstatSync(path, {throwIfNoEntry: false})?.isFile() || !isInside(root, realpathSync(path)))
    return [prefix + '缺少仓库内的模型目录文件'];
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    return [prefix + (error instanceof Error ? error.message : '模型目录 JSON 无效')];
  }
  const models = parsed && typeof parsed === 'object' ? (parsed as {models?: unknown}).models : undefined;
  if (!Array.isArray(models)) return [prefix + '缺少 models 数组'];
  const slugs = new Set<string>();
  for (const item of models) {
    const slug = item && typeof item === 'object' ? (item as {slug?: unknown}).slug : undefined;
    if (typeof slug === 'string' && slug.trim()) slugs.add(slug.trim());
  }
  const missing = new Set<string>();
  const codexLanes = new Set(Object.entries(routing.lanes ?? {}).filter(([, l]) => l.agent === 'codex').map(([id]) => id));
  for (const mode of Object.values(routing.modes)) {
    for (const role of Object.values(mode.roles)) {
      if (role.agent === 'codex' && role.model && !slugs.has(role.model)) missing.add(role.model);
    }
    for (const [id, lane] of Object.entries(mode.lanes ?? {})) {
      if (codexLanes.has(id) && lane.model && !slugs.has(lane.model)) missing.add(lane.model);
    }
  }
  return [...missing].sort().map(model => prefix + `缺少路由引用的 Codex 模型：${model}`);
}

function checkDispatchPolicy(root: string): string[] {
  const file = 'config/model-routing.json';
  const path = join(root, file);
  const prefix = `E4 ${file}：`;
  const violations: string[] = [];
  try {
    if (!lstatSync(path, {throwIfNoEntry: false})?.isFile() || !isInside(root, realpathSync(path)))
      return [prefix + '缺少仓库内的路由配置文件'];
    const routing = readRouting(path);
    const {dispatch_policy, workflow_profiles, lanes, modes} = routing;
    if (!dispatch_policy) violations.push(prefix + '缺少 dispatch_policy');
    else {
      if (dispatch_policy.strategy !== 'maximize_parallel') violations.push(prefix + 'strategy 必须为 maximize_parallel');
      if (!dispatch_policy.forbid_unjustified_serial) violations.push(prefix + 'forbid_unjustified_serial 必须为 true');
      if (dispatch_policy.min_parallel_lanes < 2) violations.push(prefix + 'min_parallel_lanes 必须至少为 2');
    }
    if (!workflow_profiles?.iter || !workflow_profiles?.release) {
      violations.push(prefix + '缺少 workflow_profiles.iter 或 workflow_profiles.release 双轨声明');
    } else {
      if (workflow_profiles.iter.verify_mode !== 'scoped') violations.push(prefix + 'workflow_profiles.iter.verify_mode 必须为 scoped');
      if (workflow_profiles.release.verify_mode !== 'full') violations.push(prefix + 'workflow_profiles.release.verify_mode 必须为 full');
      if (!workflow_profiles.release.require_approval_gate) violations.push(prefix + 'workflow_profiles.release.require_approval_gate 必须为 true');
    }
    for (const [id, mode] of Object.entries(modes)) {
      if (!Object.hasOwn(mode.roles, 'integrate')) violations.push(prefix + `modes.${id}.roles 缺少 integrate 角色`);
    }
    for (const lane of ['foreground', 'background']) {
      const field = `lanes.${lane}.max_concurrency 必须至少为 2`;
      if ((lanes?.[lane]?.max_concurrency ?? 0) < 2) violations.push(prefix + field);
      for (const [id, mode] of Object.entries(modes)) {
        const limit = mode.lanes?.[lane]?.max_concurrency;
        if (limit !== undefined && limit < 2) violations.push(prefix + `modes.${id}.` + field);
      }
    }
    violations.push(...checkModelCatalog(root, routing));
    try { listProjectProfiles(root); }
    catch (error) { violations.push('E4 config/projects/：' + (error instanceof Error ? error.message : '项目画像无效')); }
  } catch (error) {
    violations.push(prefix + (error instanceof Error ? error.message : '路由配置无效'));
  }
  return violations;
}

export function checkRepo(root: string): string[] {
  root = realpathSync(root);
  const violations = checkDispatchPolicy(root);
  const envFile = join(root, '.env.example');
  const ignoreFile = join(root, '.gitignore');
  const hasEnvTemplate = existsSync(envFile);
  const settings = hasEnvTemplate ? parseEnv(readFileSync(envFile, 'utf8')) : {};
  if (!hasEnvTemplate) violations.push('E1a 缺少 .env.example');
  const ignores = new Set(existsSync(ignoreFile) ? readFileSync(ignoreFile, 'utf8').split(/\r?\n/).map(line => line.trim()) : []);
  for (const rule of requiredIgnores) {
    if (!ignores.has(rule)) violations.push(`E2c .gitignore 缺少忽略规则：${rule}`);
  }

  for (const file of new Set(repoFiles(root))) {
    const path = join(root, file);
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info) continue;
    const name = basename(file);
    if ((file !== '.env.example' && sensitiveFilename.test(name)) ||
        /^config\/projects\/[^/]+\.local\.json$/i.test(file) ||
        (/^memory\/(?:inbox|dreaming-drafts)\//.test(file) && name !== '.gitkeep')) {
      violations.push(`E2a 禁止跟踪敏感或运行态文件：${file}`);
    }
    const slash = file.indexOf('/');
    if (slash >= 0 && !topLevelDirectories.has(file.slice(0, slash))) {
      violations.push(`E3a ${file}：顶层目录不在白名单中`);
    }
    if (!info.isFile() || !isInside(root, realpathSync(path))) continue;
    if (file === 'package-lock.json' || file === 'config/model-catalog.json') continue;
    const text = readText(path);
    if (text === undefined) continue;

    const nodeSource = /^src\/.*\.ts$/.test(file);
    const powerShellScript = /^scripts\/.*\.ps1$/i.test(file);
    if (nodeSource || powerShellScript) {
      const variables = new Set(text.match(/(?<![A-Z0-9_])HUB_[A-Z0-9_]+/g));
      for (const name of variables) {
        if (!Object.hasOwn(settings, name)) violations.push(`E1a ${file}：${name} 未在 .env.example 中声明`);
      }
    }
    if (nodeSource && file !== 'src/control-plane/env.ts' && directNodeEnv.test(text)) {
      violations.push(`E1b ${file}：直接读取 process.env 中的 HUB_ 配置`);
    }
    if (powerShellScript && directPowerShellEnv.test(text)) {
      violations.push(`E1c ${file}：直接读取 .env，须使用 print-env 或 show-routing`);
    }
    if (sensitiveText.test(text)) violations.push(`E2b ${file}：发现私钥头或明文令牌`);
    if (file === 'AGENTS.md' && Buffer.byteLength(text, 'utf8') > maxAgentsDocBytes) {
      violations.push(`E3c AGENTS.md：超过精简字节上限（>${maxAgentsDocBytes} bytes）`);
    }
    if (/\.md$/i.test(file)) violations.push(...markdownViolations(root, file, text));
  }
  return violations;
}

if (import.meta.main) {
  const [option, argument] = process.argv.slice(2);
  let violations: string[];
  const commit = option === '--commit-msg';
  if (commit && argument !== undefined) {
    const message = existsSync(argument) && statSync(argument).isFile() ? readFileSync(argument, 'utf8') : argument;
    violations = validateCommitMessage(message);
  } else if (option === undefined || (option === '--root' && argument)) {
    violations = checkRepo(argument ?? PACKAGE_ROOT);
  } else {
    violations = ['用法：check-repo [--root <dir> | --commit-msg <text-or-file>]'];
  }
  if (violations.length) {
    for (const violation of violations) console.error(violation);
    process.exitCode = 1;
  } else {
    console.log(commit ? 'commit-msg ok' : 'repo-check ok');
  }
}
