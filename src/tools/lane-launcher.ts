import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { delimiter, join, isAbsolute, dirname, extname, resolve, toNamespacedPath } from 'node:path';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { userInfo } from 'node:os';
import { debuglog } from 'node:util';
import { createInterface } from 'node:readline';
import { ROOT, config, laneRouting, cleanEnv, type Config } from '../control-plane/config.js';
import { guardPath } from './build-lane-guard.js';
import { edit } from './toml-edit.js';

type Lane = 'foreground'|'background'|'agy';
const read = (path:string) => readFileSync(path,'utf8').replace(/^\uFEFF/,'');
function replace(path:string, text:string) {
  const temp=join(dirname(path),randomUUID()+'.tmp');
  try { writeFileSync(temp,text,{flag:'wx'}); renameSync(temp,path); }
  finally { rmSync(temp,{force:true}); }
}
function environment(cfg: Config, runtime: string, id: Lane, nativeAgy: boolean) {
  const env=cleanEnv(cfg.cred_proxy.token_env,cfg.root,cfg.env_file);
  for (const key of Object.keys(env)) {
    if (/^(NODE_DEBUG|NODE_OPTIONS)$/i.test(key) || (nativeAgy && /^(GEMINI|GOOGLE|ANTHROPIC)_/i.test(key))) delete env[key];
    if (/(?:^|_)API_?KEY$|^GUCHEN_HUB_CODEX_.*(?:KEY|TOKEN)$|^(?:CODEX|OPENAI|GEMINI|GOOGLE|ANTHROPIC)_(?:.*_)?(?:KEY|TOKEN|CREDENTIALS)$|^(?:GOOGLE_GEMINI_BASE_URL|OPENAI_BASE_URL|CODEX_HOME|CODEX_AUTH_JSON|GOOGLE_GENAI_USE_VERTEXAI|GEMINI_CLI_USE_VERTEX)$/i.test(key)) delete env[key];
  }
  const pathKey=Object.keys(env).find(k=>k.toLowerCase()==='path') ?? 'Path';
  const path=(env[pathKey]??'').split(delimiter).map(p=>p.replace(/^"|"$/g,'')).filter(p=>isAbsolute(p)
    && p.toLowerCase()!==join(runtime,'bin').toLowerCase()
    && (id==='agy' || (!existsSync(join(p,'agy.exe')) && !existsSync(join(p,'agy.cmd')))));
  env[pathKey]=[...new Set([join(runtime,'pwsh'),join(runtime,'bin'),join(runtime,'npm'),join(runtime,'uv/bin'),
    ...(isAbsolute(cfg.binaries.orca) ? [dirname(cfg.binaries.orca)] : []),dirname(process.execPath),...path])].join(delimiter);
  if (id==='agy') env[pathKey]=env[pathKey].split(delimiter).filter(p=>p!==join(runtime,'bin')).join(delimiter);
  env.UV_PYTHON_INSTALL_DIR=join(runtime,'uv/python');
  env.UV_CACHE_DIR=join(runtime,'uv/cache');
  return env;
}
function resolveAgy(exe: string, env: NodeJS.ProcessEnv) {
  const isFile = (path: string) => statSync(path,{throwIfNoEntry:false})?.isFile();
  if (isAbsolute(exe)) return isFile(exe) ? exe : undefined;
  const path = Object.entries(env).find(([key])=>key.toLowerCase()==='path')?.[1] ?? '';
  const names = process.platform==='win32' && !extname(exe) ? [exe+'.com',exe+'.exe'] : [exe];
  return path.split(delimiter).map(dir=>dir.replace(/^"|"$/g,'')).filter(isAbsolute)
    .flatMap(dir=>names.map(name=>resolve(dir,name))).find(isFile);
}
async function launch(id:Lane, args:string[]) {
  // A direct Node invocation can have child_process logging enabled at startup.
  if (debuglog('child_process').enabled) throw Error();
  if (!['foreground','background','agy'].includes(id)) throw Error();
  const cfg=config();
  const route=laneRouting(cfg,id);
  const nativeAgy=id==='agy' && cfg.agy_auth_mode==='native';
  const lane=route.lanes[id];
  if (!lane || lane.enabled===false) return 20;
  if (lane.enabled!==undefined && typeof lane.enabled!=='boolean') throw Error();
  const limit=lane.max_concurrency??0;
  const runtime=join(cfg.root,'runtime');
  const agyExe=id==='agy' ? resolveAgy(cfg.binaries.agy,process.env) : undefined;
  if (id==='agy' && !agyExe) return 20;
  const env=environment(cfg,runtime,id,nativeAgy);
  if (agyExe) env.HUB_AGY_BIN=agyExe;
  const home=id==='agy' ? lane.gemini_home : lane.codex_home;
  if (!nativeAgy && !home) return 20;
  const readOnly=id==='background' || lane.read_only===true;
  if (readOnly && args.length!==1) throw Error();

  const guard=spawn(guardPath,[String(process.pid),id,String(limit),cfg.lane_slots],
    {env,windowsHide:true,stdio:['pipe','pipe','ignore']});
  const lines=createInterface({input:guard.stdout});
  const ready=await Promise.race([once(lines,'line').then(([line])=>line==='ready'?0:10),
    once(guard,'exit').then(([code])=>code===21?21:10)]);
  lines.close();
  if (ready!==0) return ready;
  try {
    const profile=id==='agy'?home!:join(runtime,'profile-foreground');
    let exe:string, key:string|undefined, url:string|undefined;
    let pending:{path:string;text:string}|undefined;
    if (!nativeAgy) {
      mkdirSync(profile,{recursive:true});
      if (!existsSync(join(home!,'api-key.dpapi'))) return 20;
    }
    if (id==='agy') {
      exe=agyExe!;
      if (readOnly) args=['--mode','plan','--sandbox','--print',args[0]!];
      if (nativeAgy) {
        const userHome=userInfo().homedir;
        if (!isAbsolute(userHome)) throw Error();
        env.HOME=env.USERPROFILE=userHome;
      } else {
        const settings=join(home!,'settings.json'), endpoint=join(home!,'endpoint.json');
        if (![settings,endpoint].every(p=>existsSync(p))) return 20;
        const doc=JSON.parse(read(settings));
        if (doc.modelProvider!=='gemini') throw Error();
        if (lane.model && doc.model!==lane.model) pending={path:settings,text:JSON.stringify({...doc,model:lane.model},null,2)+'\n'};
        url=JSON.parse(read(endpoint)).base_url;
        key='GEMINI_API_KEY';
        env.GOOGLE_GEMINI_BASE_URL=url;
        // 本机 agy.exe 在 acp 前读取 --settings 文件，放在 acp 后则报未知参数。
        args=['--settings',settings,...args];
      }
    } else {
      const prefix=join(runtime,'npm/node_modules/@openai/codex');
      const bin='vendor/x86_64-pc-windows-msvc/bin/codex.exe';
      exe=[join(prefix,'node_modules/@openai/codex-win32-x64',bin),join(dirname(prefix),'codex-win32-x64',bin),join(prefix,bin)].find(p=>existsSync(p))??'';
      if (!exe) throw Error();
      for (const name of ['BUN','PNPM','VITE_PLUS']) delete env['CODEX_MANAGED_BY_'+name];
      env.CODEX_MANAGED_BY_NPM='1';
      env.CODEX_MANAGED_PACKAGE_ROOT=prefix;
      const path=join(home!,'config.toml');
      if (!existsSync(path)) return 20;
      if (typeof lane.model!=='string' || !/^[\w.-]+$/.test(lane.model) || !lane.provider_name || !/^\w+$/.test(lane.provider_name)
          || lane.wire_api!=='responses' || !['low','medium','high','xhigh','max'].includes(lane.effort?.default??'')) throw Error();
      const old=read(path);
      const doc=edit({text:old,top:{model:lane.model},provider:lane.provider_name});
      const provider=doc.provider as Record<string,string>;
      key=provider.env_key!;
      if (doc.selected!==lane.provider_name || provider.wire_api!=='responses' ||
          !['GUCHEN_HUB_CODEX_'+(id==='foreground'?'FG':'BG')+'_API_KEY','GUCHEN_HUB_CODEX_'+id.toUpperCase()+'_API_KEY'].includes(key)) throw Error();
      url=provider.base_url!;
      env.CODEX_HOME=home;
      if (old!==doc.text) pending={path,text:doc.text};
      if (readOnly) args=['exec','--strict-config','--ephemeral','--skip-git-repo-check','--sandbox','read-only','--model',lane.model,'--',args[0]!];
    }
    if (!nativeAgy) {
      if (!key || typeof url!=='string' || !url) throw Error();
      const helper=cfg.binaries.pwsh;
      const secret=spawnSync(helper,['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',join(ROOT,'scripts/ps/a1-unseal.ps1')],
        {env,windowsHide:true,input:JSON.stringify({lane:id,url,provider:lane.provider_name}),stdio:['pipe','pipe','ignore'],timeout:15000,maxBuffer:65536});
      if (secret.status!==0 || !secret.stdout?.length) throw Error();
      if (pending) replace(pending.path,pending.text);
      env.HOME=env.USERPROFILE=profile;
      env[key]=secret.stdout.toString('utf8');
      secret.stdout.fill(0);
    }
    const child=spawn(isAbsolute(exe) ? toNamespacedPath(exe) : exe,args,{shell:false,stdio:'inherit',env});
    if (key) delete env[key];
    const done=once(child,'exit');
    guard.stdin.end();
    try {
      const [code]=await done;
      return readOnly && code!==0 ? 11 : code??10;
    } catch (error) {
      if (id==='agy' && (error as NodeJS.ErrnoException).code==='ENOENT') return 20;
      throw error;
    }
  } finally { if (!guard.stdin.writableEnded) guard.stdin.end(); }
}
if (import.meta.main) {
  try { process.exit(await launch(process.argv[2] as Lane,process.argv.slice(3))); }
  catch { console.error('泳道配置或启动失败。'); process.exit(10); }
}
