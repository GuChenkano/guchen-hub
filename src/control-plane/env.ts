import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

export const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const template = parseEnv(readFileSync(resolve(PACKAGE_ROOT, '.env.example'), 'utf8'));

export const isHubSetting = (name: string) => Object.hasOwn(template,name.toUpperCase());

function readEnv(path: string, optional: boolean) {
  try {
    return parseEnv(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    if (optional && (error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export function loadHubEnv(hubRoot = PACKAGE_ROOT) {
  const exportedRoot=process.env.HUB_ROOT?.trim();
  const initial=resolve(exportedRoot || hubRoot);
  const custom = process.env.HUB_ENV_FILE?.trim();
  const path = resolve(initial,custom || '.env');
  const loaded = readEnv(path,!custom);
  const file = loaded ?? {};
  const root=exportedRoot ? initial : resolve(initial,file.HUB_ROOT?.trim() || '.');

  function override(name: string) {
    if (!Object.hasOwn(template, name)) throw Error('Unknown hub setting: ' + name);
    return process.env[name] ?? file[name];
  }
  function value(name: string, fallback?: string) {
    return override(name) ?? fallback ?? template[name]!;
  }
  return {root,path,source:loaded === null ? null : path,override,value};
}

export function loadConfigEnv(path?: string) {
  const dir=path ? dirname(resolve(path)) : undefined;
  return loadHubEnv(dir && basename(dir).toLowerCase()==='config' ? dirname(dir) : undefined);
}

export function resolveHubRoot(hubRoot?: string) {
  return loadHubEnv(hubRoot).root;
}

export const layout = {
  routing: 'config/model-routing.json',
  catalog: 'config/model-catalog.json',
  state: 'runtime/state.sqlite',
  launcher: 'scripts/ps/invoke-lane.ps1',
  proxyToken: 'runtime/cred-proxy-secrets/bg-token.dpapi',
  fixtures: 'src/cred-proxy/fixtures',
  fixture: 'target-healthy.json',
  guardSlots: 'runtime/lane-slots'
};

export const defaults = {
  proxyTokenEnv:template.HUB_PROXY_TOKEN_ENV!,
  snapshotMaxAgeSec:300,
  patrol:{interval_sec:300,cooldown_sec:1800,restart_delta_threshold:1,wake_ai_on_anomaly:false,lane:'background'},
  dreaming:{utc_time:'18:00'},
  binaries:{node:'node',orca:'orca',agy:'agy',pwsh:process.platform==='win32'?'powershell.exe':'pwsh'}
};

export function replaceText(path: string, value: string) {
  const temp=path+'.'+randomUUID()+'.tmp';
  try {
    writeFileSync(temp,value,{encoding:'utf8',flag:'wx'});
    renameSync(temp,path);
  } finally { rmSync(temp,{force:true}); }
}

export function updateEnvSetting(env: ReturnType<typeof loadHubEnv>, name: string, value: string) {
  if (process.env[name] !== undefined) throw Error('请通过进程环境修改 '+name);
  const previous=readFileSync(env.path,'utf8');
  const pattern=new RegExp('^((?:\\uFEFF)?[ \\t]*(?:export[ \\t]+)?)'+name+'[ \\t]*=[^\\r\\n]*','gm');
  const updated=previous.replace(pattern,(_match,prefix:string)=>prefix+name+'='+value);
  if (updated!==previous) replaceText(env.path,updated);
}

export function resolveExecutable(root: string, value: string, command: string) {
  return /[\\/]/.test(value) ? resolve(root,value) : value || command;
}

export function nodeBinary(env = loadHubEnv()) {
  return resolveExecutable(env.root,env.value('HUB_NODE_BIN').trim(),defaults.binaries.node);
}

// Shell entry points bootstrap with PATH Node when the operator has not exported HUB_NODE_BIN.
if (import.meta.main && process.argv[2] === '--node-bin') {
  const [, , , rootOrFlag, configPath] = process.argv;
  console.log(nodeBinary(rootOrFlag === '--config' ? loadConfigEnv(configPath) : loadHubEnv(rootOrFlag)));
}
