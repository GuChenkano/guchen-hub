import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { isIP } from 'node:net';
import { defaults, isHubSetting, layout, loadHubEnv, nodeBinary, PACKAGE_ROOT, replaceText, resolveExecutable, loadConfigEnv, updateEnvSetting } from './env.js';

export const ROOT = PACKAGE_ROOT;
export type ReadOnlyEnforcement = 'orca_task_intent' | 'host_sandbox';
export interface ProxySettings {
  host: string; port: number; mode: 'fixture' | 'ssh' | 'command'; allow_non_loopback: boolean;
  endpoint_path: string; token_env: string; allowed_containers: string[]; snapshot_max_age_sec: number;
  logs_enabled: boolean; fixture: string; command: string[]; docker_bin: string; root: string;
  ssh: {host: string; user: string; known_hosts: string; key_path: string; timeout_sec: number};
}
type OrcaServe = {bind: string; port: number; pairing_address: string; task_name: string; service_user: string};
export type AgyAuthMode = 'isolated' | 'native';
export interface Config {
  agy_auth_mode: AgyAuthMode;
  root: string; config_path: string; env_file: string | null; state_db: string; routing_config: string; lane_launcher: string;
  proxy_token_file: string; lane_slots: string;
  binaries: {node: string; pwsh: string; orca: string; agy: string};
  orca_serve: OrcaServe;
  dev_flow: {max_rework: number; orca_environment: string};
  cred_proxy: ProxySettings;
  patrol: {enabled: boolean; target_name: string; interval_sec: number; cooldown_sec: number;
    restart_delta_threshold: number; wake_ai_on_anomaly: boolean; lane: string};
  dreaming: {enabled: boolean; utc_time: string};
  outbox: {active_channels: string[]};
}
const validName = /^[\p{L}\p{N}][\p{L}\p{N}_.-]*$/u;
const validService = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const loopback = (host: string) => host === '::1' || (isIP(host) === 4 && host.startsWith('127.'));
export function validateProxy(p: ProxySettings) {
  if ((!p.allow_non_loopback && !loopback(p.host)) || !['ssh','fixture','command'].includes(p.mode) ||
      !Number.isInteger(p.port) || p.port < 0 || p.port > 65535 ||
      !Array.isArray(p.allowed_containers) || p.allowed_containers.length === 0 ||
      new Set(p.allowed_containers).size !== p.allowed_containers.length ||
      !p.allowed_containers.every(name => typeof name === 'string' && validService.test(name)) ||
      !Number.isSafeInteger(p.snapshot_max_age_sec) || p.snapshot_max_age_sec <= 0 ||
      !/^\/[A-Za-z0-9/_.-]+$/.test(p.endpoint_path) || p.endpoint_path.includes('..') || p.endpoint_path === '/healthz' ||
      !validProxyTokenName(p.token_env))
    throw Error('代理地址、传输、白名单或采样设置无效');
}

const validProxyTokenName = (name: string) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !isHubSetting(name);

function readJson(path: string) {
  const text=readFileSync(path,'utf8').replace(/^\uFEFF/,'');
  try { return JSON.parse(text); }
  catch { throw Error('JSON 配置格式无效：'+path); }
}
function replaceJson(path: string, value: unknown) {
  replaceText(path,JSON.stringify(value,null,2)+'\n');
}
function parseAgyAuthMode(value: unknown): AgyAuthMode {
  if (value === 'isolated' || value === 'native') return value;
  throw Error('agy_auth_mode 仅接受 isolated 或 native');
}
export function switchAgyAuthMode(path: string | undefined, input: string) {
  const agy_auth_mode = parseAgyAuthMode(input);
  const env=loadConfigEnv(path);
  const {agy_auth_mode:previous,config_path}=config(path);
  if (env.override('HUB_AGY_AUTH_MODE') !== undefined) updateEnvSetting(env,'HUB_AGY_AUTH_MODE',agy_auth_mode);
  else replaceJson(config_path,{...readJson(config_path),agy_auth_mode});
  return {previous,agy_auth_mode,config_path};
}
function optionalPath(root: string, value: string) {
  return value === '' ? '' : resolve(root,value);
}
function commandArgs(value: string | string[]) {
  let args: unknown;
  try { args=Array.isArray(value) ? value : value.trimStart().startsWith('[') ? JSON.parse(value) : value ? [value] : []; }
  catch { throw Error('HUB_PATROL_COMMAND 需要可执行文件路径或 JSON 参数数组'); }
  if (!Array.isArray(args) || !args.every(v => typeof v === 'string' && !v.includes('\0')) || (args.length && !args[0]))
    throw Error('HUB_PATROL_COMMAND 需要可执行文件路径或 JSON 参数数组');
  return args as string[];
}
type HubFile = Partial<Omit<Config,'cred_proxy'|'patrol'|'dreaming'|'orca_serve'|'dev_flow'|'outbox'>> & {
  cred_proxy?: Partial<Omit<ProxySettings,'ssh'>> & {ssh?: Partial<ProxySettings['ssh']>};
  patrol?: Partial<Config['patrol']>;
  dreaming?: Partial<Config['dreaming']>;
  orca_serve?: Partial<OrcaServe>;
  dev_flow?: Partial<Config['dev_flow']>;
  outbox?: Partial<Config['outbox']>;
};
export function config(path?: string): Config {
  const env = loadConfigEnv(path);
  const {root} = env;
  const config_path = path ? resolve(path) : resolve(root,env.value('HUB_CONFIG_PATH'));
  const data: unknown = readJson(config_path);
  if (!isRecord(data)) throw Error('部署配置必须是 JSON 对象');
  const raw = data as HubFile;
  const get = env.value;
  const setting = <T>(name: string, legacy: T | undefined, parse: (value: string) => T): T => {
    const override = env.override(name);
    return override !== undefined || legacy === undefined ? parse(override ?? get(name)) : legacy;
  };
  const string = (name: string, legacy?: string) => get(name,legacy).trim();
  const boolean = (name: string, legacy?: boolean) => {
    const parsed=setting(name,legacy,value => value.trim().toLowerCase()==='true' ? true : value.trim().toLowerCase()==='false' ? false : undefined);
    if (typeof parsed !== 'boolean') throw Error(name+' 仅接受 true 或 false');
    return parsed;
  };
  const number = (name: string, legacy?: number, min = 0, max = Number.MAX_SAFE_INTEGER) => {
    const parsed = setting(name,legacy,value => /^\d+$/.test(value.trim()) ? Number(value) : NaN);
    if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) throw Error(name+' 超出允许范围');
    return parsed;
  };
  const csv = (name: string, legacy?: string[]) => setting(name,legacy,value => value.split(',').map(v=>v.trim()).filter(Boolean));
  const remote = raw.cred_proxy, ssh = remote?.ssh;
  const patrolEnabled = boolean('HUB_PATROL_ENABLED',raw.patrol?.enabled);
  const patrolSetting = <T>(parse: () => T, fallback: T): T => {
    if (patrolEnabled) return parse();
    try { return parse(); } catch { return fallback; }
  };
  const c: Config = {
    root, config_path, env_file: env.source, agy_auth_mode: setting('HUB_AGY_AUTH_MODE',raw.agy_auth_mode,parseAgyAuthMode),
    state_db: raw.state_db === ':memory:' ? raw.state_db : resolve(root,raw.state_db ?? layout.state),
    routing_config: resolve(root,raw.routing_config ?? layout.routing),
    lane_launcher: raw.lane_launcher === undefined ? resolve(PACKAGE_ROOT,layout.launcher) : resolve(root,raw.lane_launcher),
    lane_slots: resolve(root,layout.guardSlots),
    proxy_token_file: resolve(root,layout.proxyToken),
    binaries: {
      node: nodeBinary(env),
      pwsh: resolveExecutable(root,string('HUB_PWSH_BIN'),defaults.binaries.pwsh),
      orca: resolveExecutable(root,string('HUB_ORCA_BIN'),defaults.binaries.orca),
      agy: resolveExecutable(root,string('HUB_AGY_BIN'),defaults.binaries.agy)
    },
    orca_serve: {
      bind: string('HUB_ORCA_HOST',raw.orca_serve?.bind),
      port: number('HUB_ORCA_PORT',raw.orca_serve?.port,1,65535),
      pairing_address: string('HUB_ORCA_ADVERTISE_HOST',raw.orca_serve?.pairing_address),
      task_name: string('HUB_ORCA_SERVICE_NAME',raw.orca_serve?.task_name),
      service_user: string('HUB_SERVICE_USER',raw.orca_serve?.service_user)
    },
    dev_flow: {
      max_rework: number('HUB_DEV_FLOW_MAX_REWORK',raw.dev_flow?.max_rework),
      orca_environment: string('HUB_DEV_FLOW_ORCA_ENV',raw.dev_flow?.orca_environment)
    },
    cred_proxy: {
      root, host: string('HUB_PROXY_HOST',remote?.host),
      port: patrolSetting(() => number('HUB_PROXY_PORT',remote?.port,0,65535),0),
      mode: string('HUB_PROXY_MODE',remote?.mode) as ProxySettings['mode'],
      allow_non_loopback: patrolSetting(() => boolean('HUB_PROXY_ALLOW_NON_LOOPBACK',remote?.allow_non_loopback),false),
      endpoint_path: string('HUB_PATROL_ENDPOINT_PATH',remote?.endpoint_path),
      token_env: string('HUB_PROXY_TOKEN_ENV',remote?.token_env),
      allowed_containers: csv('HUB_PATROL_ALLOWED_SERVICES',remote?.allowed_containers),
      logs_enabled: patrolSetting(() => boolean('HUB_PATROL_ALLOW_CONTAINER_LOGS',remote?.logs_enabled),false),
      snapshot_max_age_sec: remote?.snapshot_max_age_sec ?? defaults.snapshotMaxAgeSec,
      fixture: remote?.fixture ?? layout.fixture,
      command: patrolSetting(() => commandArgs(setting('HUB_PATROL_COMMAND',remote?.command,commandArgs)),[]),
      docker_bin: resolveExecutable(root,string('HUB_PATROL_DOCKER_BIN'),''),
      ssh: {host: string('HUB_PATROL_SSH_HOST',ssh?.host), user: string('HUB_PATROL_SSH_USER',ssh?.user),
        known_hosts: optionalPath(root,string('HUB_PATROL_SSH_KNOWN_HOSTS',ssh?.known_hosts)),
        key_path: optionalPath(root,string('HUB_PATROL_SSH_IDENTITY_FILE',ssh?.key_path)),
        timeout_sec: patrolSetting(() => number('HUB_PATROL_SSH_TIMEOUT_SEC',ssh?.timeout_sec,1,30),0)}
    },
    patrol: {
      enabled: patrolEnabled,
      target_name: string('HUB_PATROL_TARGET_NAME',raw.patrol?.target_name),
      interval_sec:raw.patrol?.interval_sec ?? defaults.patrol.interval_sec,
      cooldown_sec:raw.patrol?.cooldown_sec ?? defaults.patrol.cooldown_sec,
      restart_delta_threshold: raw.patrol?.restart_delta_threshold ?? defaults.patrol.restart_delta_threshold,
      wake_ai_on_anomaly: raw.patrol?.wake_ai_on_anomaly ?? defaults.patrol.wake_ai_on_anomaly,
      lane: raw.patrol?.lane ?? defaults.patrol.lane
    },
    dreaming: {enabled: boolean('HUB_DREAMING_ENABLED',raw.dreaming?.enabled),utc_time: raw.dreaming?.utc_time ?? defaults.dreaming.utc_time},
    outbox: {active_channels: csv('HUB_OUTBOX_CHANNELS',raw.outbox?.active_channels)}
  };
  parseAgyAuthMode(c.agy_auth_mode);
  if (!validProxyTokenName(c.cred_proxy.token_env)) throw Error('代理令牌变量名无效');
  if (patrolEnabled) validateProxy(c.cred_proxy);
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(c.dreaming.utc_time)) throw Error('复盘时间须为 UTC HH:mm');
  const p = c.patrol;
  if (!validName.test(p.target_name) || p.target_name === 'nightly_dreaming' ||
      ![p.interval_sec,p.cooldown_sec,p.restart_delta_threshold].every(v => Number.isSafeInteger(v) && v > 0) ||
      typeof p.wake_ai_on_anomaly !== 'boolean' || !validName.test(p.lane) ||
      !Array.isArray(c.outbox.active_channels) || !c.outbox.active_channels.every(name=>validName.test(name)) ||
      !c.orca_serve.bind || !c.orca_serve.pairing_address || !c.orca_serve.task_name ||
      !c.dev_flow.orca_environment || /[\x00-\x1f]/.test(c.dev_flow.orca_environment)) throw Error('中枢配置无效');
  return c;
}

type Lane = {enabled?: boolean; model?: string; read_only?: boolean; max_concurrency?: number; agent?: string;
  gemini_home?: string; codex_home?: string; model_provider?: string; provider_name?: string;
  wire_api?: string; effort?: {default?: string}};
type Role = {agent: string; model: string; effort: string | Record<string,string>; lane: string; read_only?: boolean};
type RoutingMode = {label: string; roles: Record<string,Role>; lanes?: Record<string,Lane>};
export type WorkflowTrack = 'iter' | 'release';
export type VerifyMode = 'scoped' | 'full';
export type WorkflowProfile = {
  label: string;
  verify_mode: VerifyMode;
  allow_parallel_lanes: boolean;
  single_side_direct_hotdeploy: boolean;
  skip_wave2_retest: boolean;
  defer_i18n_review: boolean;
  defer_code_review: boolean;
  require_approval_gate: boolean;
};
export type WorkflowProfiles = Record<WorkflowTrack, WorkflowProfile>;
type DispatchPolicy = {
  strategy: 'maximize_parallel' | 'balanced' | 'serial';
  forbid_unjustified_serial: boolean;
  min_parallel_lanes: number;
  allowed_serial_reasons: string[];
};
type RoutingConfig = {
  dispatch_policy?: DispatchPolicy;
  workflow_profiles?: Partial<WorkflowProfiles>;
  lanes?: Record<string,Lane>; root_dir?: string; model_catalog_path?: string;
  active_mode: string; modes: Record<string,RoutingMode>;
};
function isRecord(value: unknown): value is Record<string,unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function nonemptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}
function validEffort(value: unknown): boolean {
  return typeof value === 'string' && ['low','medium','high','xhigh','max'].includes(value);
}
function modeLanes(raw: RoutingConfig, mode: RoutingMode) {
  return Object.fromEntries([...new Set([...Object.keys(raw.lanes ?? {}),...Object.keys(mode.lanes ?? {})])]
    .map(id=>[id,{...raw.lanes?.[id],...mode.lanes?.[id]}]));
}
function validateLanes(lanes: unknown) {
  if (!isRecord(lanes)) throw Error('lanes 编排声明无效');
  for (const [id,lane] of Object.entries(lanes)) {
    if (!validName.test(id) || !isRecord(lane)) throw Error('泳道配置无效');
    if (lane.model !== undefined && !nonemptyString(lane.model)) throw Error(id+' 的 model 必须为非空字符串');
    const limit = lane.max_concurrency;
    if (limit !== undefined && (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 0))
      throw Error(id+' 的 max_concurrency 必须为非负安全整数');
    for (const flag of ['enabled','read_only']) {
      if (lane[flag] !== undefined && typeof lane[flag] !== 'boolean') throw Error(id+' 的 '+flag+' 必须为布尔值');
    }
  }
}
function validateRoles(roles: unknown, lanes: Record<string,Lane>, path: string) {
  if (!isRecord(roles)) throw Error(path+' 编排声明无效');
  for (const [role,spec] of Object.entries(roles)) {
    const error = path+'.'+role+' 编排声明无效';
    if (!validName.test(role) || !isRecord(spec) || !nonemptyString(spec.agent) || !nonemptyString(spec.model) ||
        typeof spec.lane !== 'string' || !Object.hasOwn(lanes,spec.lane)) throw Error(error);
    const {effort,read_only} = spec;
    if (!(validEffort(effort) || (isRecord(effort) && validEffort(effort.default) && Object.values(effort).every(validEffort))) ||
        (read_only !== undefined && typeof read_only !== 'boolean')) throw Error(error);
  }
}
function validateWorkflowProfiles(profiles: unknown) {
  if (!isRecord(profiles)) throw Error('workflow_profiles 必须为对象');
  const tracks: WorkflowTrack[] = ['iter', 'release'];
  const bools = ['allow_parallel_lanes', 'single_side_direct_hotdeploy', 'skip_wave2_retest',
    'defer_i18n_review', 'defer_code_review', 'require_approval_gate'] as const;
  for (const key of Object.keys(profiles)) {
    if (!tracks.includes(key as WorkflowTrack)) throw Error('未知工作流轨道：' + key);
  }
  for (const track of tracks) {
    const profile = profiles[track];
    if (!isRecord(profile)) throw Error('workflow_profiles.' + track + ' 必须为对象');
    if (!nonemptyString(profile.label)) throw Error('workflow_profiles.' + track + '.label 必须为非空字符串');
    if (profile.verify_mode !== 'scoped' && profile.verify_mode !== 'full')
      throw Error('workflow_profiles.' + track + '.verify_mode 必须为 scoped 或 full');
    for (const flag of bools) {
      if (typeof profile[flag] !== 'boolean') throw Error(`workflow_profiles.${track}.${flag} 必须为布尔值`);
    }
  }
}
export function readRouting(routingPath: string): RoutingConfig {
  const raw: RoutingConfig = readJson(routingPath);
  if (!isRecord(raw) || !isRecord(raw.modes) || !nonemptyString(raw.active_mode) || !Object.hasOwn(raw.modes,raw.active_mode))
    throw Error('active_mode 必须对应 modes 中的预设');
  if (raw.lanes !== undefined) validateLanes(raw.lanes);
  if (raw.workflow_profiles !== undefined) validateWorkflowProfiles(raw.workflow_profiles);
  const policy = raw.dispatch_policy;
  if (policy !== undefined) {
    if (!isRecord(policy) || !['maximize_parallel','balanced','serial'].includes(policy.strategy))
      throw Error('dispatch_policy.strategy 必须为 maximize_parallel、balanced 或 serial');
    if (typeof policy.forbid_unjustified_serial !== 'boolean')
      throw Error('dispatch_policy.forbid_unjustified_serial 必须为布尔值');
    if (!Number.isSafeInteger(policy.min_parallel_lanes) || policy.min_parallel_lanes < 1)
      throw Error('dispatch_policy.min_parallel_lanes 必须为正安全整数');
    if (!Array.isArray(policy.allowed_serial_reasons) || !policy.allowed_serial_reasons.length ||
        !policy.allowed_serial_reasons.every(nonemptyString))
      throw Error('dispatch_policy.allowed_serial_reasons 必须为非空字符串数组');
  }
  for (const [id,mode] of Object.entries(raw.modes)) {
    const path = 'modes.'+id;
    if (!isRecord(mode) || !nonemptyString(mode.label)) throw Error(path+'.label 必须为非空字符串');
    if (mode.lanes !== undefined) validateLanes(mode.lanes);
    validateRoles(mode.roles,modeLanes(raw,mode),path+'.roles');
  }
  return raw;
}
export function routing(c: Config) {
  const raw = readRouting(c.routing_config);
  const mode = raw.modes[raw.active_mode]!;
  const lanes = modeLanes(raw,mode);
  for (const lane of Object.values(lanes)) {
    if (lane.codex_home) lane.codex_home = resolve(c.root,lane.codex_home);
    if (lane.gemini_home) lane.gemini_home = resolve(c.root,lane.gemini_home);
  }
  return {active_mode:raw.active_mode, modes:raw.modes, roles:mode.roles, lanes, dispatch_policy:raw.dispatch_policy,
    workflow_profiles:raw.workflow_profiles,
    root_dir:resolve(c.root,raw.root_dir ?? '.'), model_catalog_path:resolve(c.root,raw.model_catalog_path ?? layout.catalog),
    orca_serve:c.orca_serve};
}
export function laneRouting(c: Config, lane?: string) {
  const route=routing(c);
  const agy=route.lanes.agy;
  if ((lane === undefined || lane === 'agy') && c.agy_auth_mode === 'isolated' && agy?.enabled !== false &&
      agy && (!agy.gemini_home || agy.model_provider !== 'gemini')) throw Error('agy 隔离路由无效');
  return route;
}
export function resolveRole(c: Config, roleName: string, size: 'default' | 'small' = 'default') {
  return resolveRoutingRole(routing(c),c.agy_auth_mode,roleName,size);
}
export function resolveRoutingRole(route: ReturnType<typeof routing>, authMode: AgyAuthMode, roleName: string, size: 'default' | 'small' = 'default') {
  const {active_mode,modes,lanes,roles} = route;
  if (!Object.hasOwn(roles,roleName)) throw Error('未知编排角色：'+roleName);
  if (size !== 'default' && size !== 'small') throw Error('未知任务规模：'+size);
  const role = roles[roleName]!;
  const effort = typeof role.effort === 'string' ? role.effort : (role.effort[size] ?? role.effort.default)!;
  const lane = lanes[role.lane]!;
  if (lane.enabled === false) throw Error('泳道已禁用：'+role.lane);
  return {
    active_mode,label:modes[active_mode]!.label,role:roleName,agent:role.agent,model:role.model,effort,lane:role.lane,
    ...(role.lane === 'agy' ? {agy_auth_mode:authMode} : {}),
    max_concurrency:lane.max_concurrency ?? 0,read_only:role.read_only === true || lane.read_only === true
  };
}
export function switchRoutingMode(routingPath: string, inputMode: string) {
  const raw = readRouting(routingPath);
  const labels = Object.keys(raw.modes).filter(id=>raw.modes[id]!.label === inputMode);
  const active_mode = Object.hasOwn(raw.modes,inputMode) ? inputMode : labels.length === 1 ? labels[0]! : inputMode;
  if (!Object.hasOwn(raw.modes,active_mode)) throw Error('未知编排模式：'+inputMode);
  raw.active_mode = active_mode;
  replaceJson(routingPath,raw);
  const {label,roles} = raw.modes[active_mode]!;
  return {active_mode,label,roles,lanes:modeLanes(raw,raw.modes[active_mode]!)};
}
export function cliConfig() {
  const i = process.argv.indexOf('--config');
  if (i >= 0 && !process.argv[i+1]) throw Error('缺少配置文件路径');
  return config(i >= 0 ? process.argv[i+1] : undefined);
}
export function cleanEnv(tokenName = loadHubEnv().value('HUB_PROXY_TOKEN_ENV'), root?: string, envFile?: string | null) {
  const blocked = new Set([tokenName.toUpperCase(),defaults.proxyTokenEnv.toUpperCase()]);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key])=>!blocked.has(key.toUpperCase()) &&
    !(root && key.toUpperCase()==='HUB_ROOT') && !(envFile !== undefined && key.toUpperCase()==='HUB_ENV_FILE')));
  if (root) env.HUB_ROOT = root;
  if (envFile) env.HUB_ENV_FILE = envFile;
  return env;
}
export function takeProxyToken(c: Config) {
  const key=c.cred_proxy.token_env, token=process.env[key] ?? '';
  delete process.env[key];
  delete process.env[defaults.proxyTokenEnv];
  return token;
}
export function publicConfig(c: Config) {
  const {command,ssh,...proxy} = c.cred_proxy;
  return {...c,default_proxy_token_env:defaults.proxyTokenEnv,cred_proxy:{...proxy,command_configured:command.length>0,
    ssh:{host:ssh.host,timeout_sec:ssh.timeout_sec,identity_configured:Boolean(ssh.key_path && ssh.known_hosts)}}};
}
