import { createServer } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { cleanEnv, cliConfig, takeProxyToken, validateProxy, type ProxySettings } from '../control-plane/config.js';
import { layout, PACKAGE_ROOT, resolveExecutable } from '../control-plane/env.js';
import { openDb } from '../control-plane/db.js';
const states = ['created','running','paused','restarting','removing','exited','dead'];
const healthStates = ['healthy','unhealthy','starting','unconfigured'];
export interface Container {name: string; state: string; health: string; restart_count: number; sampled_at: string; logs?: string}
export interface Snapshot {status: string; snapshot_fresh: boolean; containers: Container[]}
function timestamp(value: unknown) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(value)) return NaN;
  const [year,month,day] = value.slice(0,10).split('-').map(Number) as [number,number,number];
  if (day < 1 || day > new Date(Date.UTC(year,month,0)).getUTCDate() || value.slice(11,13) >= '24') return NaN;
  return Date.parse(value);
}
export function project(raw: unknown,p: ProxySettings,now = Date.now()): Snapshot {
  const input = (raw as {containers?: unknown})?.containers;
  if (!Array.isArray(input)) throw Error('快照格式错误');
  const rows = new Map<string,Container>();
  let fresh = true;
  for (const row of input) {
    if (!p.allowed_containers.includes(row?.name)) continue;
    if (rows.has(row.name) || !Number.isSafeInteger(row.restart_count) || row.restart_count < 0) throw Error('无效的容器记录');
    const t = row.sampled_at === '@fixture_now' && p.mode === 'fixture' ? now : timestamp(row.sampled_at);
    fresh &&= Number.isFinite(t) && now >= t && now-t <= p.snapshot_max_age_sec*1000;
    const health = row.health === '' || row.health == null ? 'unconfigured' : row.health;
    rows.set(row.name,{name:row.name,state:states.includes(row.state)?row.state:'unknown',
      health:healthStates.includes(health)?health:'unknown',restart_count:row.restart_count,
      sampled_at:Number.isFinite(t)?new Date(t).toISOString():'invalid',
      ...(p.logs_enabled && typeof row.logs === 'string' ? {logs:row.logs.slice(0,4096)} : {})});
  }
  fresh &&= rows.size > 0;
  return {status:fresh?'ok':'unknown/stale',snapshot_fresh:fresh,containers:p.allowed_containers.flatMap(name=>rows.get(name)??[])};
}
export function sshArgs(p: ProxySettings) {
  const s = p.ssh;
  if (!/^(?:[A-Za-z0-9][A-Za-z0-9.-]*|[a-fA-F0-9:]+)$/.test(s.host) ||
      !/^[\w.][\w.\\-]*$/.test(s.user) || !s.known_hosts || !s.key_path ||
      /["\r\n]/.test(s.known_hosts+s.key_path) || !Number.isInteger(s.timeout_sec) ||
      s.timeout_sec<1 || s.timeout_sec>30) throw Error('SSH 只读身份配置无效');
  const options = ['BatchMode=yes','StrictHostKeyChecking=yes','UpdateHostKeys=no','ClearAllForwardings=yes',
    'GlobalKnownHostsFile=none','UserKnownHostsFile="'+s.known_hosts.replaceAll('\\','/')+'"','IdentitiesOnly=yes','IdentityAgent=none',
    'IdentityFile="'+s.key_path.replaceAll('\\','/')+'"','ForwardAgent=no','PreferredAuthentications=publickey','ConnectTimeout='+s.timeout_sec];
  return ['-F','none',...options.flatMap(o=>['-o',o]),'-n','-T','-l',s.user,'--',s.host];
}
export async function checkIdentityFiles(key: string, hosts: string) {
  for (const file of [key,hosts]) {
    if (!(await stat(file).catch(()=>null))?.isFile()) throw Error('SSH 专用身份文件或主机指纹文件不可用');
  }
}
export async function snapshot(p: ProxySettings) {
  let data: string;
  if (p.mode === 'fixture') {
    if (!/^target-(healthy|unhealthy|stale|extra-and-secrets)\.json$/.test(p.fixture)) throw Error('夹具名称无效');
    data = await readFile(join(PACKAGE_ROOT,layout.fixtures,p.fixture),'utf8');
  } else {
    const env = cleanEnv(p.token_env,p.root);
    let exe: string;
    let args: string[];
    if (p.mode === 'ssh') {
      exe = 'ssh';
      args = sshArgs(p);
      await checkIdentityFiles(p.ssh.key_path,p.ssh.known_hosts);
    } else {
      if (!p.command.length) throw Error('未配置巡检采集命令');
      const [binary,...rest] = p.command;
      exe = resolveExecutable(p.root,binary!,'');
      args = rest;
      env.HUB_PATROL_ALLOWED_SERVICES = p.allowed_containers.join(',');
      env.HUB_PATROL_DOCKER_BIN = p.docker_bin;
    }
    const result = await promisify(execFile)(exe,args,{cwd:p.root,timeout:(p.ssh.timeout_sec+5)*1000,
      maxBuffer:65536,env,windowsHide:true});
    data = result.stdout;
  }
  return project(JSON.parse(data.replace(/^\uFEFF/,'')),p);
}
const digest = (s: string) => createHash('sha256').update(s).digest();
export function proxy(p: ProxySettings, token: string, db: DatabaseSync) {
  validateProxy(p);
  if (!/^[A-Za-z0-9._~+/=-]{32,}$/.test(token)) throw Error('回环令牌格式无效');
  const expected = digest(token);
  const server = createServer(async (req,res) => {
    let code = 200, caller = 'anonymous', body: unknown = {ok:false};
    const path = req.url ?? '';
    const action = path === p.endpoint_path ? 'target_snapshot' : path === '/healthz' ? 'healthz' : 'unknown';
    if (req.method !== 'GET') code=405;
    else if (path.includes('?')) code=400;
    else if (action === 'unknown') code=404;
    else if (action === 'healthz') body={ok:true,mode:p.mode};
    else {
      const headers = req.headersDistinct.authorization;
      const bearer = headers?.length === 1 ? /^Bearer ([A-Za-z0-9._~+/=-]+)$/.exec(headers[0]!)?.[1] : undefined;
      if (!bearer) code=401;
      else if (!timingSafeEqual(digest(bearer),expected)) {code=403; caller='untrusted';}
      else {
        caller='background';
        try { body=await snapshot(p); } catch { code=503; }
      }
    }
    try { db.prepare('INSERT INTO audit_log(created_at,caller,action,result) VALUES(?,?,?,?)').run(Date.now(),caller,action,code); }
    catch { code=503; body={ok:false}; }
    res.writeHead(code,{'Content-Type':'application/json','Cache-Control':'no-store'}).end(JSON.stringify(body));
  });
  return server.listen(p.port,p.host);
}
if (import.meta.main) {
  const c=cliConfig();
  if (!c.patrol.enabled) throw Error('巡检尚未启用');
  proxy(c.cred_proxy,takeProxyToken(c),openDb(c.state_db,false,false,c.patrol.target_name));
}
