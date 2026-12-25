import childProcess from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync
} from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { stringify } from 'smol-toml';
import { acquireProcessLock } from '../control-plane/process-lock.js';
import { connectControlledRpc, controlledFeatures } from './controlled-rpc.js';

type HostOptions = Omit<Parameters<typeof connectControlledRpc>[0],
  'fromOrca' | 'toOrca' | 'fromCodex' | 'toCodex' | 'cwd' | 'catalog' | 'onFatal'> & {
  binary: string;
  root: string;
  sourceCatalog: string;
  url: string;
  argv: string[];
  onFatal: (reason: string) => void;
};

function validate(opts: HostOptions) {
  // Orca's dedicated stdio sessions use exactly this argv. A shared process can serve multiple identities.
  if (opts.argv.length !== 1 || opts.argv[0] !== 'app-server') throw Error('仅允许独占的 app-server 进程');
  const match = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/v1$/.exec(opts.url);
  if (!match || Number(match[1]) > 65535) throw Error('仅允许本机无凭据测试代理');
  if (!isAbsolute(opts.binary) || !isAbsolute(opts.sourceCatalog) || !isAbsolute(opts.root) ||
      dirname(resolve(opts.root)) === resolve(opts.root) || !lstatSync(opts.binary).isFile() ||
      !lstatSync(opts.sourceCatalog).isFile()) throw Error('受控启动路径无效');
}

function modelCatalog(opts: HostOptions) {
  const { models } = JSON.parse(readFileSync(opts.sourceCatalog, 'utf8'));
  if (!Array.isArray(models)) throw Error('模型目录无效');
  const matches = models.filter(entry => entry?.slug === opts.model);
  const source = matches[0];
  if (matches.length !== 1 || !Array.isArray(source.supported_reasoning_levels) ||
      !source.supported_reasoning_levels.some((level: { effort: string }) => level.effort === opts.effort))
    throw Error('模型或推理强度未登记');
  const fields = [
    'slug', 'display_name', 'description', 'context_window', 'max_context_window', 'auto_compact_token_limit',
    'supported_reasoning_levels', 'default_reasoning_summary', 'default_verbosity', 'effective_context_window_percent',
    'priority', 'support_verbosity', 'supported_in_api', 'supports_reasoning_effort_updates',
    'supports_reasoning_summaries', 'truncation_policy', 'visibility', 'web_search_tool_type',
    'service_tiers', 'additional_speed_tiers'
  ];
  return JSON.stringify({ models: [{
    ...Object.fromEntries(fields.map(field => [field, source[field]])),
    base_instructions: opts.instructions, model_messages: null, default_reasoning_level: opts.effort,
    shell_type: 'disabled', apply_patch_tool_type: null, tool_mode: null, experimental_supported_tools: [],
    node_repl_disabled: true, supports_search_tool: false, supports_parallel_tool_calls: false,
    multi_agent_version: null, multi_agent_reasoning_effort: null, input_modalities: ['text']
  }] });
}

function directory(path: string) {
  if (!lstatSync(path, { throwIfNoEntry: false })) {
    if (dirname(path) === path) throw Error('受控目录根路径无效');
    directory(dirname(path));
    mkdirSync(path, { recursive: true, mode: 0o700 });
  }
  if (!lstatSync(path).isDirectory() || realpathSync.native(path) !== path) throw Error('受控目录含链接或别名');
  return path;
}

function replace(path: string, text: string) {
  const stage = path + '.' + randomUUID() + '.new';
  writeFileSync(stage, text, { flag: 'wx', mode: 0o600 });
  try { renameSync(stage, path); }
  finally { rmSync(stage, { force: true }); }
}

function prepare(opts: HostOptions, root: string, catalogText: string) {
  const marker = join(root, 'session.json');
  const identity = JSON.stringify({ model: opts.model, effort: opts.effort, tools: opts.tools.map(t => t.name) });
  const existing = lstatSync(marker, { throwIfNoEntry: false });
  if (existing) {
    if (!existing.isFile() || existing.nlink !== 1 || readFileSync(marker, 'utf8') !== identity)
      throw Error('受控会话角色或路线不匹配');
  } else {
    if (readdirSync(root).some(name => !['host.sqlite', 'host.sqlite-journal'].includes(name)))
      throw Error('需要全新受控会话目录');
    writeFileSync(marker, identity, { flag: 'wx', mode: 0o600 });
  }
  const cwd = directory(join(root, 'work'));
  if (readdirSync(cwd).length) throw Error('受控工作目录必须为空');
  const home = directory(join(root, 'codex'));
  const profile = directory(join(root, 'profile'));
  const tmp = directory(join(root, 'tmp'));
  const catalog = join(root, 'model-catalog.json');
  // Preserve only this session's Codex history on resume. Never accept credentials or user overrides.
  for (const item of readdirSync(home, { withFileTypes: true })) {
    if (item.isSymbolicLink() || /^(?:auth\.json|hooks\.json|AGENTS(?:\.override)?\.md|plugins|rules|\.env)$/i.test(item.name) ||
        item.name !== 'config.toml' && item.name.endsWith('.toml')) throw Error('受控会话目录含外部配置');
  }
  replace(catalog, catalogText);
  replace(join(home, 'config.toml'), stringify({
    model: opts.model, model_reasoning_effort: opts.effort, model_catalog_json: catalog, model_provider: 'controlled',
    model_providers: { controlled: { name: 'Isolated trial', base_url: opts.url, wire_api: 'responses', requires_openai_auth: false } },
    sandbox_mode: 'read-only', approval_policy: 'never', web_search: 'disabled', check_for_update_on_startup: false,
    project_doc_max_bytes: 0, project_root_markers: [], windows: { sandbox: 'unelevated' },
    agents: { enabled: false }, features: controlledFeatures, analytics: { enabled: false }
  }));

  const env: NodeJS.ProcessEnv = {
    CODEX_HOME: home, HOME: profile, USERPROFILE: profile, APPDATA: directory(join(profile, 'Roaming')),
    LOCALAPPDATA: directory(join(profile, 'Local')), TMP: tmp, TEMP: tmp, TMPDIR: tmp,
    NO_PROXY: '127.0.0.1', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', PATH: ''
  };
  if (process.platform === 'win32') {
    const windows = process.env.SystemRoot;
    if (!windows || !isAbsolute(windows)) throw Error('缺少 Windows 目录');
    env.SystemRoot = env.WINDIR = windows;
    env.PATH = join(windows, 'System32');
  }
  return { cwd, catalog, env };
}

export function startControlledHost(opts: HostOptions): void {
  validate(opts);
  const text = modelCatalog(opts);
  const root = directory(resolve(opts.root));
  const lockPath = join(root, 'host.sqlite');
  const previous = lstatSync(lockPath, { throwIfNoEntry: false });
  if (previous && (!previous.isFile() || previous.nlink !== 1)) throw Error('受控会话锁无效');
  const lock = acquireProcessLock(lockPath, '受控会话正在运行');
  try {
    const { cwd, catalog, env } = prepare(opts, root, text);
    const child = childProcess.spawn(opts.binary, ['app-server', '--stdio', '--strict-config'], {
      cwd, env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, shell: false
    });
    let failed = false;
    function stop() {
      if (child.exitCode === null && child.signalCode === null && !child.killed) child.kill();
    }
    function fatal(reason: string) {
      if (failed) return;
      failed = true;
      stop();
      process.stdin.pause();
      opts.onFatal(reason);
    }
    function disconnect() {
      // Allow a normal EOF to flush the persisted thread, then reap a hung server.
      setTimeout(stop, 5000).unref();
    }
    process.once('exit', stop);
    process.stdin.once('end', disconnect);
    child.once('error', () => fatal('受控应用服务器启动失败'));
    child.once('close', code => {
      process.off('exit', stop);
      process.stdin.off('end', disconnect);
      lock.close();
      if (code !== 0 || !process.stdin.readableEnded) fatal('受控应用服务器意外退出');
    });
    connectControlledRpc({
      ...opts, cwd, catalog, fromOrca: process.stdin, toOrca: process.stdout,
      fromCodex: child.stdout, toCodex: child.stdin, onFatal: fatal
    });
  } catch (error) {
    lock.close();
    throw error;
  }
}
