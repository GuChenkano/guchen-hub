import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { config, resolveRole, routing } from '../control-plane/config.js';
import { PACKAGE_ROOT } from '../control-plane/env.js';
import { ControlledBroker } from '../control-plane/controlled-broker.js';
import { PilotCheckout } from '../control-plane/controlled-checkout.js';
import { PilotOrca } from '../control-plane/controlled-orca.js';
import { fields, hash, paths, text } from '../control-plane/controlled-plan.js';
import { startControlledHost } from './controlled-host.js';
import { coordinatorInstructions, coordinatorTools, workerInstructions, workerTools } from './controlled-tools.js';

function file(path: string) {
  const info = lstatSync(path);
  if (!info.isFile() || info.nlink !== 1 || realpathSync.native(path) !== path) throw Error('试点文件无效');
  return readFileSync(path, 'utf8');
}

function localEnv(root: string, instance: string) {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['SystemRoot', 'WINDIR', 'SystemDrive', 'COMSPEC', 'USERNAME', 'USERDOMAIN', 'COMPUTERNAME',
    'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)', 'CommonProgramFiles', 'PATHEXT', 'PROCESSOR_ARCHITECTURE',
    'OS', 'NUMBER_OF_PROCESSORS', 'PUBLIC', 'ALLUSERSPROFILE', 'PATH']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return Object.assign(env, {
    USERPROFILE: join(root, 'home'), HOME: join(root, 'home'), APPDATA: join(root, 'appdata'),
    LOCALAPPDATA: join(root, 'local'), TMP: join(root, 'tmp'), TEMP: join(root, 'tmp'),
    ORCA_USER_DATA_PATH: join(root, 'profile'), ORCA_INSTANCE_ID: instance, ORCA_SERVE_RUNTIME: 'orcad',
    NO_COLOR: '1', NO_PROXY: '127.0.0.1,localhost', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: 'NUL'
  });
}

export async function controlledServer(args: string[]) {
  // Orca adds its hooks.state override on Windows. Discard it in full before starting the clean host.
  if (args.length === 4 && args[1] === '-c' && args[2]?.startsWith('hooks.state=') && args[3] === 'app-server')
    args = [args[0]!, 'app-server'];
  const [name, command] = args;
  if (args.length !== 2 || !name || !/^[a-z][a-z0-9-]{1,48}$/.test(name) ||
      !command || !['init','status','pause','recover','advance','app-server','--version'].includes(command))
    throw Error('未指定有效的隔离试点');
  const root = resolve(PACKAGE_ROOT, '.scratch', name);
  if (realpathSync.native(root) !== root || realpathSync.native(join(root, 'profile')) !== join(root, 'profile'))
    throw Error('试点目录无效');
  const manifest = join(root, 'pilot.json');
  const settings = fields(JSON.parse(file(manifest)), ['enabled','instance','terminal','codex','orca','url','mode',
    'files','writable','tests']);
  if (settings.enabled !== true || !['normal','sprint'].includes(String(settings.mode))) throw Error('试点未授权');
  const binary = text(settings.codex);
  const orca = text(settings.orca);
  if (![binary, orca].every(path => isAbsolute(path) && lstatSync(path).isFile())) throw Error('缺少试点二进制');
  const env = localEnv(root, text(settings.instance));
  if (command === '--version' || command === 'init' || command === 'app-server') {
    const version = spawnSync(binary, ['--version'], { env, encoding: 'utf8', windowsHide: true, timeout: 5000 });
    if (version.status !== 0 || version.stdout.trim() !== 'codex-cli 0.170.0') throw Error('Codex 版本未经试点验证');
    if (command === '--version') return version.stdout.trim();
  }
  const identity = {sessionId: process.env.ORCA_AGENT_SESSION_ID ?? '', handle: process.env.ORCA_TERMINAL_HANDLE ?? ''};
  if (command === 'app-server' && (process.env.ORCA_STRUCTURED_SESSION !== '1' || !identity.sessionId ||
      resolve(process.env.ORCA_USER_DATA_PATH ?? '') !== env.ORCA_USER_DATA_PATH)) throw Error('要求隔离的结构化会话');
  const db = join(root, 'pilot.sqlite');
  const blank = join(root, 'settings.txt');
  const routePath = join(root, 'routing.json');
  const source = join(PACKAGE_ROOT, 'config', 'model-routing.json');
  if (command === 'init') {
    if (existsSync(db)) throw Error('试点已存在');
    const route = JSON.parse(file(source));
    route.active_mode = settings.mode;
    writeFileSync(routePath, JSON.stringify(route), { flag: 'wx' });
    writeFileSync(blank, '', { flag: 'wx' });
  } else if (!existsSync(db) || !lstatSync(db).isFile() || lstatSync(db).nlink !== 1) throw Error('需要先初始化');
  if (file(blank) !== '') throw Error('试点环境配置无效');
  for (const key of Object.keys(process.env)) if (/^(HUB_|GIT_|ORCA_)/i.test(key)) delete process.env[key];
  Object.assign(process.env, env, { HUB_ROOT: PACKAGE_ROOT, HUB_ENV_FILE: blank });
  const c = config(join(PACKAGE_ROOT, 'config', 'guchen-hub.json'));
  c.state_db = db;
  c.routing_config = routePath;
  c.dev_flow.orca_environment = 'local';
  c.binaries.orca = orca;
  c.outbox.active_channels = [];
  const catalog = routing(c).model_catalog_path;
  const route = resolveRole(c, 'implement');
  if (route.active_mode !== settings.mode || route.model !== (settings.mode === 'normal' ? 'gpt-6.3-astra' : 'gpt-6.3-astra-fast'))
    throw Error('模式与试点模型不一致');
  const checkout = new PilotCheckout(join(root, 'repo'), {
    files: paths(settings.files), writable: paths(settings.writable), tests: paths(settings.tests)
  }, env);
  const transport = new PilotOrca(orca, env, text(settings.terminal));
  const fingerprint = () => hash(JSON.stringify([file(manifest), file(routePath), file(catalog), checkout.testDigest()]));
  const broker = new ControlledBroker(c, checkout, transport, fingerprint, command === 'init', command === 'pause');
  if (command !== 'app-server') {
    try {
      if (command === 'pause') return broker.pause();
      if (command === 'recover') return await broker.recover();
      if (command === 'advance') broker.advance();
      return broker.status();
    } finally { broker.close(); }
  }

  const b = await broker.identify(identity);
  const tools = b.step ? workerTools(b.step) : coordinatorTools;
  const instructions = b.step
    ? workerInstructions(b.step, b.files)
    : coordinatorInstructions(b.files, checkout.scope.writable);
  // In-flight requests must recheck a live connection after awaiting Git or test subprocesses.
  process.stdin.once('end', () => broker.disconnect());
  let connected = false;
  startControlledHost({
    argv: [command], root: join(root, 'sessions', b.sessionId), binary, sourceCatalog: catalog, url: text(settings.url),
    model: b.model, effort: b.effort, tools, instructions,
    onThread: (thread, resume) => {
      broker.bind(b, thread, resume);
      connected = true;
    },
    onRequest: (thread, body) => broker.request(b, thread, body),
    invoke: (name, args, thread) => broker.invoke(b, thread, name, args),
    onFatal: () => { if (connected) broker.revoke(b); process.exitCode = 1; }
  });
}

if (import.meta.main) {
  controlledServer(process.argv.slice(2)).then(result => {
    if (result !== undefined) console.log(typeof result === 'string' ? result : JSON.stringify(result));
  }).catch(() => {
    console.error('隔离试点未放行，请核对登记状态及回执');
    process.exitCode = 1;
  });
}
