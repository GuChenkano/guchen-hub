import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { userInfo } from 'node:os';
import { createInterface } from 'node:readline';
import { execFile, fork, spawn, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync, existsSync, readdirSync, copyFileSync, renameSync, statSync, symlinkSync, linkSync, utimesSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { ROOT, config, cleanEnv, laneRouting, routing, type AgyAuthMode } from '../dist/control-plane/config.js';
import { planParallelTasks, validateParallelPlan } from '../dist/control-plane/parallel-plan.js';
import { serve } from '../dist/control-plane/daemon.js';
import { openDb } from '../dist/control-plane/db.js';
import { devWhy, dispatchStep, fastForwardWorkflow, reconcileDispatch, createWorkflow, settleDispatch, prepareRelease, approveRelease, type OrcaRunner } from '../dist/control-plane/dev-flow.js';
import { loadProjectProfile, resolveIterVerification } from '../dist/control-plane/project-profile.js';
import { clearI18nKeys, computeDevMetrics, listLedger } from '../dist/control-plane/release-ledger.js';
import { acquire, renew, release } from '../dist/control-plane/locks.js';
import { proxy, project, snapshot, sshArgs, checkIdentityFiles } from '../dist/cred-proxy/server.js';
import { ChannelRegistry, createChannelRegistry, registerChannel } from '../dist/channels/base.js';
import { OrcaLocal } from '../dist/channels/orca-local.js';
import { checkMockDatabase, fetchSnapshot, issues, laneResult, loadApprovedKnowledge, patrol, patrolLoop, runLane } from '../dist/prechecks/patrol-target.js';
import { insertDraft, listRules, reviewRule } from '../dist/control-plane/memory-rules.js';
import { dream, runDream, runDueDream } from '../dist/prechecks/nightly-dreaming.js';
import { PACKAGE_ROOT } from '../dist/control-plane/env.js';
import { checkRepo, validateCommitMessage } from '../dist/tools/check-repo.js';
import { guardPath } from '../dist/tools/build-lane-guard.js';
import { edit } from '../dist/tools/toml-edit.js';
const token='fixture-only-'.repeat(4);
const defaults=config();
const {token_env:TOKEN,allowed_containers:NAMES,endpoint_path:ACTION}=defaults.cred_proxy;
if (process.platform==='win32' && !process.env.SystemRoot && process.env.windir &&
    existsSync(join(process.env.windir,'System32/WindowsPowerShell/v1.0/powershell.exe'))) {
  process.env.SystemRoot=process.env.windir;
}
const windows=process.platform==='win32';
const ps=windows ? join(process.env.SystemRoot!,'System32/WindowsPowerShell/v1.0/powershell.exe') : '';
const windowsTest=(name:string,run:(t:TestContext)=>void | Promise<void>)=>{ if(windows) test(name,run); };
const patrolEnv=()=>({...cleanEnv(),HUB_PATROL_ENABLED:'true'});
const fixtures=join(ROOT,'src/cred-proxy/fixtures');
const read=(p:string)=>readFileSync(p,'utf8');
function inboxPath(root: string, db: DatabaseSync, id = 1) {
  const notice = db.prepare('SELECT delivery_id FROM outbox WHERE id=?').get(id);
  assert.ok(notice?.delivery_id);
  return join(root, 'memory/inbox', `outbox-${id}-${notice.delivery_id}.md`);
}
function rig(t:TestContext, agyAuthMode:AgyAuthMode='isolated', nativeFixture=false) {
  // The Windows .NET Framework argv fixture needs a shorter executable path in linked worktrees.
  const scratch=nativeFixture ? join(ROOT,'.scratch') : join(ROOT,'.scratch','offline-tests-'+new Date().toISOString().slice(0,10).replaceAll('-',''));
  mkdirSync(scratch,{recursive:true});
  const root=mkdtempSync(join(scratch,'run-'));
  const c=config();
  c.agy_auth_mode=agyAuthMode;
  c.patrol.enabled=true;c.patrol.wake_ai_on_anomaly=true;
  for(const dir of ['config','config/projects','memory/user-notes','runtime','staging']) mkdirSync(join(root,dir),{recursive:true});
  copyFileSync(c.routing_config,join(root,'config/model-routing.json'));
  copyFileSync(join(ROOT,'config/model-catalog.json'),join(root,'config/model-catalog.json'));
  for(const pf of readdirSync(join(ROOT,'config/projects'))) {
    if (pf.endsWith('.json') && !pf.endsWith('.local.json')) copyFileSync(join(ROOT,'config/projects',pf),join(root,'config/projects',pf));
  }
  c.root=root; c.state_db=join(root,'runtime/state.sqlite'); c.routing_config=join(root,'config/model-routing.json');
  c.lane_launcher=join(root,'scripts/ps/invoke-lane.ps1'); c.cred_proxy.port=0; c.cred_proxy.mode='fixture';
  const p=join(root,'config/guchen-hub.json');
  writeFileSync(p,JSON.stringify(c));
  const db=openDb(c.state_db);
  t.after(()=>{db.close();assert.ok(resolve(root).startsWith(resolve(scratch)+sep+'run-'));rmSync(root,{recursive:true,force:true});});
  return {c,db,p,root};
}
function fixture(name:string) {return JSON.parse(read(join(fixtures,'target-'+name+'.json')));}
function powershell(source:string,extra:NodeJS.ProcessEnv={}) {
  const extraKeys=new Set(Object.keys(extra).map(k=>k.toLowerCase()));
  const base=Object.fromEntries(Object.entries({...cleanEnv(),PSModulePath:resolve(ps,'../Modules')}).filter(([k])=>!extraKeys.has(k.toLowerCase())));
  return spawnSync(ps,['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-EncodedCommand',
    Buffer.from("$ErrorActionPreference='Stop'\n[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)\n"+source,'utf16le').toString('base64')],
    {encoding:'utf8',env:{...base,...extra},windowsHide:true,timeout:30000});
}
function passed(r:ReturnType<typeof spawnSync>) {assert.equal(r.status,0,String(r.stderr)+' '+String(r.stdout));}
test('SQLite WAL、只读模式、原子领取及过期回收',t=>{
  const {c,db}=rig(t);
  assert.equal(db.prepare('PRAGMA journal_mode').get()?.journal_mode,'wal');
  assert.equal(db.prepare('PRAGMA foreign_keys').get()?.foreign_keys,1);
  assert.equal(db.prepare('PRAGMA busy_timeout').get()?.timeout,5000);
  const d=openDb(c.state_db);
  try {
    const a=acquire(db,'background',10,100)!;
    assert.equal(acquire(d,'background',10,109),null);
    const b=acquire(d,'background',10,110)!;assert.ok(b && a!==b);
    assert.equal(renew(db,'background',a,10,111),false);
    release(db,'background',a);assert.equal(renew(d,'background',b,20,111),true);
  } finally {d.close();}
  const ro=openDb(c.state_db,true);
  try {assert.throws(()=>ro.exec('DELETE FROM timers'),/readonly/i);}finally{ro.close();}
});
test('多连接槽位、缩容、无锁直通及配置校验',t=>{
  const {db,c}=rig(t), d=openDb(c.state_db);
  try {
    const first=acquire(db,'foreground',100,0,2)!, second=acquire(d,'foreground',100,0,2)!;
    assert.deepEqual([first.slot,second.slot],['foreground#1','foreground#2']);
    assert.equal(acquire(db,'foreground',100,0,2),null);
    release(db,'foreground',first);
    assert.equal(acquire(db,'foreground',100,0,1),null);
    const next=acquire(db,'foreground',100,0,2)!;
    assert.equal(next.slot,'foreground#1');
    for(let i=0;i<4;i++){
      const free=acquire(d,'foreground',100,0,0)!;
      assert.equal(free.slot,null);assert.ok(renew(d,'foreground',free,100,0));release(d,'foreground',free);
    }
    assert.equal(db.prepare('SELECT count(*) n FROM lane_locks').get()?.n,2);
    const route=JSON.parse(read(c.routing_config));
    assert.equal(route.lanes.foreground.max_concurrency,3);assert.equal(route.lanes.background.max_concurrency,3);
    for(const value of [-1,0.5,'2',null]){
      route.lanes.background.max_concurrency=value;writeFileSync(c.routing_config,JSON.stringify(route));
      assert.throws(()=>routing(c),/max_concurrency/);
    }
  } finally {d.close();}
});
test('dispatch_policy 严格校验、兼容旧配置并透出 show-routing', t => {
  const {c,p}=rig(t), route=JSON.parse(read(c.routing_config));
  const show=spawnSync(process.execPath,[join(ROOT,'dist/control-plane/cli.js'),'show-routing','--config',p],
    {encoding:'utf8',env:cleanEnv()});
  passed(show);
  const policy=route.dispatch_policy;
  assert.deepEqual(JSON.parse(show.stdout).dispatch_policy,policy);
  for(const invalid of [null, {strategy:'fast'}, {forbid_unjustified_serial:1}, {min_parallel_lanes:0},
      {min_parallel_lanes:1.5}, {min_parallel_lanes:2**53}, {allowed_serial_reasons:[]},
      {allowed_serial_reasons:['ok',' ']}, {allowed_serial_reasons:[1]}, {allowed_serial_reasons:'reason'}]) {
    route.dispatch_policy=invalid && {...policy,...invalid};
    writeFileSync(c.routing_config,JSON.stringify(route));
    assert.throws(()=>routing(c),/dispatch_policy/);
  }
  for(const strategy of ['balanced','serial',undefined]) {
    route.dispatch_policy=strategy && {...policy,strategy};
    writeFileSync(c.routing_config,JSON.stringify(route));
    assert.equal(routing(c).dispatch_policy?.strategy,strategy);
    assert.equal(validateParallelPlan(c,{tasks:[{id:'a',role:'implement'},{id:'b',role:'implement'}],waves:[['a'],['b']]}).ok,true);
  }
});

test('plan-parallel 独立写入与同路径只读按各泳道容量并发', t => {
  const {c}=rig(t);
  const writes=Array.from({length:4},(_,index)=>({id:`w${index}`,role:'implement',files:[`src/${index}`]}));
  const reads=Array.from({length:4},(_,index)=>({id:`r${index}`,role:'research',scopes:['src']}));
  const result=planParallelTasks(c,[...writes,...reads]);
  assert.equal(result.strategy,'maximize_parallel');
  assert.equal(result.ok,true);
  assert.equal(result.serial_required,false);
  assert.equal(result.optimal_wave_count,2);
  assert.equal(result.max_parallelism,6);
  assert.deepEqual(result.waves.map(wave=>wave.tasks),[['w0','w1','w2','r0','r1','r2'],['w3','r3']]);
  assert.deepEqual({...result.waves[0]!.lanes},{foreground:3,background:3});
  assert.equal(planParallelTasks(c,[{id:'a',role:'review',files:['src']},...writes.slice(0,2)]).max_parallelism,3);
});

test('plan-parallel 规范化写范围、独占键、依赖链与无效任务', t => {
  const {c}=rig(t);
  const first={id:'a',role:'implement',files:['src\\app/./main.ts']};
  const second={id:'b',role:'implement'};
  for(const task of [{...second,files:['src/app/main.ts']},{...second,scopes:['src/lib/../app/']},
      {...second,scopes:['.']},{...second,depends_on:['a']}]) {
    const result=planParallelTasks(c,[first,task]);
    assert.equal(result.serial_required,true);
    assert.deepEqual(result.waves.map(wave=>wave.tasks),[['a'],['b']]);
  }
  assert.equal(planParallelTasks(c,[first,{...second,scopes:['src/application']}]).max_parallelism,2);
  assert.equal(planParallelTasks(c,[first,second].map(task=>({...task,exclusive_key:'deploy'}))).serial_required,true);
  const unlock=planParallelTasks(c,[{...second,files:first.files},first,{id:'c',role:'review',depends_on:['a']}]);
  assert.equal(unlock.serial_required,false);
  assert.equal(unlock.optimal_wave_count,2);
  const chain=[{id:'c',role:'review',depends_on:['b']},{...second,depends_on:['a']},first];
  assert.deepEqual(planParallelTasks(c,chain).waves.map(wave=>wave.tasks),[['a'],['b'],['c']]);
  assert.throws(()=>planParallelTasks(c,[...chain.slice(0,2),{...first,depends_on:['c']}]),/环路/);
  assert.throws(()=>planParallelTasks(c,chain.slice(0,2)),/未知任务/);
  assert.throws(()=>planParallelTasks(c,[first,first]),/重复/);
  assert.throws(()=>planParallelTasks(c,[{...first,role:'toString'}]),/未知编排角色/);
  assert.throws(()=>planParallelTasks(c,[{...first,id:' '}]),/id/);
  assert.throws(()=>planParallelTasks(c,[{...first,scopes:'src'}]),/scopes/);
});

test('plan-parallel --check 识别漏并发和伪造理由，合法理由不能越过安全限制', t => {
  const {c}=rig(t);
  const tasks=['a','b','c','d'].map(id=>({id,role:'implement'}));
  const partial={tasks:[...tasks.slice(0,3),{...tasks[3],depends_on:['a']}],waves:[['a','b'],['c'],['d']]};
  const result=validateParallelPlan(c,partial);
  assert.equal(result.ok,false);
  assert.match(result.violations.join(';'),/c .*第 1 波.*a, b/);
  assert.match(result.violations.join(';'),/d .*第 2 波.*c/);
  assert.equal(validateParallelPlan(c,{tasks,waves:[['a','b','c'],['d']]}).ok,true);
  for(const waves of [[['a','b','c','d']],[['a','b'],['c']],[['a','a','b'],['c','d']],[['unknown'],['b','c','d']],[[],['a','b'],['c','d']]]) {
    assert.equal(validateParallelPlan(c,{tasks,waves,serial_reason:'single_target_operation'}).ok,false);
  }
  const pair=tasks.slice(0,2);
  for(const invalid of [pair.map(task=>({...task,files:['same']})),[pair[0],{...pair[1],depends_on:['a']}]]) {
    assert.equal(validateParallelPlan(c,{tasks:invalid,waves:[['a','b']],serial_reason:'single_atomic_file'}).ok,false);
  }
});

test('plan-parallel CLI JSON、文件、stdin 和 --check 退出码', t => {
  const {root,p}=rig(t);
  const run=(args:string[],input='')=>spawnSync(process.execPath,
    [join(ROOT,'dist/control-plane/cli.js'),'plan-parallel',...args,'--config',p],{encoding:'utf8',env:cleanEnv(),input});
  const first={id:'a',role:'implement',files:['src/a']}, second={id:'b',role:'implement',files:['src/b']};
  const plan={tasks:[first,second],waves:[['a'],['b']]};
  for(const serial_reason of [undefined,'unknown','shared_file_write_conflict','strict_data_dependency']) {
    const result=run(['--check','--json',JSON.stringify({...plan,serial_reason})]);
    assert.equal(result.status,1);
    const data=JSON.parse(result.stdout);
    assert.equal(data.ok,false);
    assert.match(data.violations[0],/b .*第 1 波.*a/);
    assert.deepEqual(data.waves[0].tasks,['a','b']);
  }
  for(const valid of [{...plan,serial_reason:'single_atomic_file'},{...plan,serial_reason:'single_target_operation'},
      {...plan,tasks:[first,{...second,scopes:['src']}]},{...plan,tasks:[first,{...second,depends_on:['a']}]},
      {tasks:[first],waves:[['a']]}]) {
    const result=run(['--check','-'],JSON.stringify(valid));
    passed(result);
    assert.equal(JSON.parse(result.stdout).ok,true);
  }
  const file=join(root,'plan.json');
  writeFileSync(file,JSON.stringify(plan.tasks));
  const result=run(['--file',file]);
  passed(result);
  assert.equal(JSON.parse(result.stdout).max_parallelism,2);
  assert.equal(run(['--check','--file','-'],JSON.stringify(plan)).status,1);
});

test('三条宿主泳道在两端拒绝显式 null，省略容量时使用不限值',t=>{
  const {c}=rig(t), route=JSON.parse(read(c.routing_config));
  const extra={GH_COMMON:join(ROOT,'scripts/ps/a1-common.ps1'),HUB_ROOT:c.root};
  for(const id of ['foreground','background','agy']) {
    route.lanes[id].max_concurrency=null;
    writeFileSync(c.routing_config,JSON.stringify(route));
    assert.throws(()=>routing(c),/max_concurrency/);
    if (!windows) continue;
    const result=powershell('. $env:GH_COMMON\nGet-A1Lane (Read-A1Routing) $env:GH_LANE',{...extra,GH_LANE:id});
    assert.notEqual(result.status,0);assert.match(result.stderr,/max_concurrency/);
    delete route.lanes[id].max_concurrency;
    writeFileSync(c.routing_config,JSON.stringify(route));
    const expected=undefined;
    assert.equal(routing(c).lanes[id]?.max_concurrency,expected);
    if (!windows) continue;
    const defaults=powershell('. $env:GH_COMMON\n(Get-A1Lane (Read-A1Routing) $env:GH_LANE).max_concurrency',{...extra,GH_LANE:id});
    passed(defaults);assert.equal(defaults.stdout.trim(),String(expected??''));
  }
});
test('自定义模式、角色及泳道可动态选择，路由文件只更新 active_mode',t=>{
  const {c,p,root} = rig(t);
  const cli = (...args: string[]) => spawnSync(process.execPath,
    [join(ROOT,'dist/control-plane/cli.js'),...args,'--config',p],
    {encoding:'utf8',env:cleanEnv()});
  const route = JSON.parse(read(c.routing_config));
  const mode = {label:'自定义交付',roles:{evidence:{agent:'example-agent',model:'example-model',
    effort:{default:'high'},lane:'auditing'}},lanes:{auditing:{model:'host-model',
    codex_home:'runtime/custom-home',max_concurrency:4,read_only:true}}};
  route.modes.delivery = mode;
  writeFileSync(c.routing_config,JSON.stringify(route));
  assert.equal(Object.hasOwn(route,'roles'),false);
  assert.ok(Object.values(route.lanes).every(lane=>!Object.hasOwn(lane,'model')));
  assert.ok(Object.values(route.modes).every(preset=>!Object.hasOwn(preset,'lane_models')));
  const custom=cli('set-mode','delivery'); passed(custom);
  assert.equal(JSON.parse(custom.stdout).active_mode,'delivery');
  assert.deepEqual(JSON.parse(read(c.routing_config)),{...route,active_mode:'delivery'});
  const role=cli('resolve-role','evidence','--size','small');passed(role);
  assert.deepEqual(JSON.parse(role.stdout),{active_mode:'delivery',label:mode.label,role:'evidence',
    agent:'example-agent',model:'example-model',effort:'high',lane:'auditing',max_concurrency:4,read_only:true});
  assert.equal(routing(c).lanes.auditing.codex_home,join(root,'runtime/custom-home'));
  const invalid=cli('set-mode','invalid');assert.equal(invalid.status,1);assert.match(invalid.stderr,/未知编排模式/);
  assert.equal(JSON.parse(read(c.routing_config)).active_mode,'delivery');
  for (const [alias,id] of [['速蹬模式','sprint'],['normal','normal']]) {
    const result=cli('set-mode',alias);passed(result);
    assert.deepEqual(JSON.parse(read(c.routing_config)),{...route,active_mode:id});
  }
  assert.equal(cli('set-mode').status,1);
});
test('CLI 确定性解析角色并保留切换模式前后的泳道约束',t=>{
  const {c,p} = rig(t);
  const cli = (...args: string[]) => spawnSync(process.execPath,
    [join(ROOT,'dist/control-plane/cli.js'),...args,'--config',p],{encoding:'utf8',env:cleanEnv()});
  const resolve = (...args: string[]) => {
    const result = cli('resolve-role',...args);
    passed(result);
    return JSON.parse(result.stdout);
  };
  passed(cli('set-mode','normal'));
  const {lanes} = routing(c);
  const cases = [
    {args:[],role:'research',effort:'high',lane:'background',read_only:true},
    {args:[],role:'background',effort:'high',lane:'background',read_only:true},
    {args:[],role:'implement',effort:'high',lane:'foreground',read_only:false},
    {args:['--size','small'],role:'implement',effort:'medium',lane:'foreground',read_only:false},
    {args:[],role:'integrate',effort:'high',lane:'foreground',read_only:false},
    {args:[],role:'review',effort:'xhigh',lane:'foreground',read_only:true}
  ];
  const expected = cases.map(({args,...role}) => ({
    active_mode:'normal',label:'常规模式',agent:'codex',model:'gpt-6.3-astra',...role,max_concurrency:lanes[role.lane]!.max_concurrency
  }));
  const readRoles = () => cases.map(({role,args}) => resolve(role,...args));
  const laneModels = () => {
    const {lanes} = laneRouting(c);
    return [lanes.foreground?.model, lanes.background?.model, lanes.agy?.model];
  };
  assert.deepEqual(laneModels(),Array(3).fill('gpt-6.3-astra'));
  assert.deepEqual(readRoles(),expected);
  passed(cli('set-mode','sprint'));
  assert.deepEqual(laneModels(),Array(3).fill('gpt-6.3-astra-fast'));
  assert.deepEqual(readRoles(),expected.map(role => ({
    ...role,active_mode:'sprint',label:'速蹬模式',model:'gpt-6.3-astra-fast'
  })));

  for (const args of [[],['invalid'],['review','--size','large'],['review','--size']]) {
    assert.equal(cli('resolve-role',...args).status,1);
  }
});

test('agy 认证开关在 Node 和 PowerShell 中严格校验并原子保存',t=>{
  const {c,p,root}=rig(t);
  const cli=(...args:string[])=>spawnSync(process.execPath,[join(ROOT,'dist/control-plane/cli.js'),...args,'--config',p],
    {encoding:'utf8',env:cleanEnv()});
  const json=(...args:string[])=>{const r=cli(...args);passed(r);return JSON.parse(r.stdout);};
  const hub=JSON.parse(read(p));
  const route=JSON.parse(read(c.routing_config));
  route.active_mode='normal';
  route.root_dir=root;route.model_catalog_path=join(root,'config/model-catalog.json');
  route.lanes.agy.gemini_home=join(root,'runtime/gemini-home');
  writeFileSync(c.routing_config,JSON.stringify(route));
  const psMode=()=>windows ? powershell('. $env:GH_COMMON\n$A1Root=$env:GH_ROOT\n(Read-A1Routing).agy_auth_mode',
    {GH_COMMON:join(ROOT,'scripts/ps/a1-common.ps1'),GH_ROOT:root,HUB_ROOT:root}) : null;

  assert.equal(config().agy_auth_mode,'isolated');
  delete hub.agy_auth_mode;
  writeFileSync(p,'\uFEFF'+JSON.stringify(hub));
  assert.equal(config(p).agy_auth_mode,'isolated');
  assert.equal(json('show-agy-auth').agy_auth_mode,'isolated');
  assert.equal(json('show-agy-auth').config_path,p);
  assert.match(json('show-agy-auth').description,/仅 agy/);
  const legacy=psMode();
  if (legacy) { passed(legacy); assert.equal(legacy.stdout.trim(),'isolated'); }

  for(const mode of ['native','isolated']) {
    const result=json('set-agy-auth',mode);
    assert.deepEqual(result,{previous:mode==='native'?'isolated':'native',agy_auth_mode:mode,config_path:p});
    assert.deepEqual(JSON.parse(read(p)),{...hub,agy_auth_mode:mode});
    assert.equal(config(p).agy_auth_mode,mode);
    assert.equal(json('show-agy-auth').agy_auth_mode,mode);
    assert.equal(json('show-routing').agy_auth_mode,mode);
    assert.equal(json('status').agy_auth_mode,mode);
    const ps=psMode();
    if (ps) { passed(ps); assert.equal(ps.stdout.trim(),mode); }
  }
  const original=read(p);
  for(const args of [[],[''],['natve'],['Native'],['nat\u00adive'],['native','extra']]) {
    const result=cli('set-agy-auth',...args);
    assert.equal(result.status,1);assert.match(result.stderr,/agy_auth_mode|用法/);
    assert.equal(read(p),original);
  }
  assert.equal(readdirSync(join(root,'config')).some(name=>name.endsWith('.tmp')),false);
  for(const invalid of [null,'','natve','Native','ISOLATED','nat\u00adive','iso\u00adlated',0,false,{},[]]) {
    writeFileSync(p,JSON.stringify({...hub,agy_auth_mode:invalid}));
    assert.throws(()=>config(p),/agy_auth_mode/);
    const r=psMode();
    if (r) { assert.equal(r.status,1); assert.match(r.stderr,/agy_auth_mode/); }
  }

  writeFileSync(p,'[]');
  const malformed=cli('set-agy-auth','native');
  assert.equal(malformed.status,1);assert.match(malformed.stderr,/JSON 对象/);
  assert.equal(read(p),'[]');

  delete route.lanes.agy.gemini_home;route.lanes.agy.model_provider='account';
  writeFileSync(c.routing_config,JSON.stringify(route));
  writeFileSync(p,JSON.stringify({...hub,agy_auth_mode:'native'}));
  assert.equal(laneRouting(config(p)).lanes.agy?.model_provider,'account');
  json('set-agy-auth','isolated');
  assert.throws(()=>laneRouting(config(p),'agy'),/agy 隔离路由/);
  assert.equal(laneRouting(config(p),'foreground').lanes.foreground?.model,'gpt-6.3-astra');
});

function devRig(t: TestContext) {
  const { c, db, p, root } = rig(t);
  const repo = join(root, 'delivery');
  mkdirSync(repo);
  const env = { ...cleanEnv(), HUB_ORCA_BIN: join(root, 'unexpected-orca.exe') };
  const git = (...args: string[]) => {
    const result = spawnSync('git', args, { cwd: repo, env, encoding: 'utf8', windowsHide: true });
    passed(result);
    return result.stdout.trim();
  };
  let version = 0;
  const commit = () => {
    writeFileSync(join(repo, 'version.txt'), `${++version}\n`);
    git('add', 'version.txt');
    git('commit', '--no-gpg-sign', '-m', `version ${version}`);
    return git('rev-parse', 'HEAD');
  };
  git('init', '--initial-branch=main');
  git('config', 'user.name', 'Dev Flow Fixture');
  git('config', 'user.email', 'dev-flow@example.invalid');
  git('config', 'core.hooksPath', join(root, 'disabled-hooks'));
  const baseline = commit();
  git('branch', 'candidate');
  const candidate = () => {
    git('switch', 'candidate');
    const sha = commit();
    git('switch', 'main');
    return sha;
  };

  const cliArgs = (...args: string[]) => [join(ROOT, 'dist/control-plane/cli.js'), ...args, '--config', p];
  const cli = (...args: string[]) => spawnSync(process.execPath, cliArgs(...args), { env, encoding: 'utf8', windowsHide: true });
  const json = (...args: string[]) => {
    const result = cli(...args);
    passed(result);
    return JSON.parse(result.stdout);
  };
  const fails = (reason: RegExp, ...args: string[]) => {
    const result = cli(...args);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, reason);
  };
  const calls: Parameters<OrcaRunner>[0][] = [];
  const runner: OrcaRunner = command => {
    calls.push(command);
    const taskId = `task_fixture_${calls.length}`;
    const result = command.args[1] === 'run-create' ? { runId: 'run_fixture' } :
      command.args[1] === 'task-create' ? { taskId } : { dispatchId: `ctx_fixture_${calls.length}`, state: 'ready' };
    return { status: 0, stdout: JSON.stringify({ ok: true, result }), stderr: '' };
  };
  const create = (...args: string[]) => json('dev-create', '--title', '隔离研发工单', '--repo', repo, ...args);
  const flow = (id = 'W1') => db.prepare('SELECT * FROM dev_workflows WHERE id=?').get(id)!;
  const start = (step: Parameters<typeof dispatchStep>[3]['step'], id = 'W1',
    options: Omit<Parameters<typeof dispatchStep>[3], 'step'> = {}, mock = runner) => {
    const receipt = dispatchStep(db, c, id, { ...options, step }, mock);
    assert.ok('dispatch_id' in receipt);
    return receipt;
  };
  const settle = (id: number, ...args: string[]) => json('dev-settle', String(id), '--outcome', 'succeeded', ...args);
  return { c, db, p, root, env, repo, baseline, git, commit, candidate, cliArgs, cli, json, fails, calls, runner, create, flow, start, settle };
}

test('Opus 5.5 将实施和返修派给 Antigravity 并保留只读 Codex 角色',t=>{
  const f=devRig(t);
  f.json('set-mode','normal');
  assert.equal(f.json('show-routing').active_mode,'normal');
  assert.equal(f.json('set-mode','opus5.5').label,'Opus 5.5 模式');
  for(const mode of ['isolated','native']) {
    f.json('set-agy-auth',mode);
    for(const [size,effort] of [['default','high'],['small','medium']]) {
      const route=f.json('resolve-role','implement','--size',size!);
      assert.deepEqual(route,{
        active_mode:'opus5.5',label:'Opus 5.5 模式',role:'implement',agent:'antigravity',model:'claude-opus-5-5',
        effort,lane:'agy',agy_auth_mode:mode,max_concurrency:0,read_only:false
      });
    }
  }
  for(const role of ['research','background','review']) {
    const route=f.json('resolve-role',role);
    assert.deepEqual([route.agent,route.model,route.effort,route.lane,route.read_only],role==='review'
      ? ['codex','gpt-6.2-astra','xhigh','foreground',true] : ['codex','gpt-6.2-sol','high','background',true]);
  }

  const w=f.create('--skip-research');
  const check=(step:string,size:string,effort:string)=>{
    const preview=f.json('dev-dispatch',w.id,'--step',step,'--size',size,'--dry-run');
    const {args}=preview.commands.at(-1);
    assert.deepEqual(args.slice(args.indexOf('--agent'),args.indexOf('--retry-request')),
      ['--agent','antigravity','--model','claude-opus-5-5','--effort',effort]);
    assert.equal(preview.route.role,'implement');
  };
  check('implement','default','high');
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM dev_dispatches').get()?.n,0);
  const sha=f.candidate();
  const implementation=f.start('implement');
  f.settle(implementation.dispatch_id,'--commit',sha);
  const review=f.start('review');
  assert.deepEqual([review.agent,review.model,review.effort,review.read_only],['codex','gpt-6.2-astra','xhigh',true]);
  f.settle(review.dispatch_id,'--verdict','rejected','--summary','返修夹具');
  check('rework','small','medium');
  for(const [mode,model] of [['sprint','gpt-6.3-astra-fast'],['normal','gpt-6.3-astra']]) {
    assert.equal(f.json('set-mode',mode!).active_mode,mode);
    const route=f.json('resolve-role','implement');
    assert.deepEqual([route.agent,route.model,route.lane],['codex',model,'foreground']);
  }
});

const gitSpawnHook = `
  import child from 'node:child_process';
  import { syncBuiltinESMExports } from 'node:module';
  const ghHookGit = hook => {
    const spawn = child.spawn;
    child.spawn = (exe,args,options) => {
      if (args[0]==='--git') return hook(args.slice(4), (next=args.slice(4), replacement=args[3]) =>
        spawn(exe,[...args.slice(0,3),replacement,...next],options));
      return exe==='git' ? hook(args,(next=args,replacement=exe)=>spawn(replacement,next,options)) : spawn(exe,args,options);
    };
    syncBuiltinESMExports();
  };
`;

function gatedProcess(root: string, name: string, source: string, args: string[], env = cleanEnv()) {
  const preload = join(root, `${name}.mjs`);
  const reached = join(root, `${name}.reached`), resume = join(root, `${name}.resume`);
  writeFileSync(preload, `
    import { existsSync as ghExists, writeFileSync as ghWrite } from 'node:fs';
    const ghSignal = () => ghWrite(${JSON.stringify(reached)}, 'ready');
    const ghGate = () => {
      ghSignal();
      const end = Date.now() + 15000;
      const wait = new Int32Array(new SharedArrayBuffer(4));
      while (!ghExists(${JSON.stringify(resume)})) {
        if (Date.now() >= end) throw Error('fixture gate timeout');
        Atomics.wait(wait, 0, 0, 20);
      }
    };
    ${source}`);
  const child = spawn(process.execPath, ['--import', pathToFileURL(preload).href, ...args], { env, windowsHide: true });
  let output = '';
  child.stdout.on('data', data => output += data);
  child.stderr.on('data', data => output += data);
  const done = once(child, 'close');
  return {
    async ready() {
      const end = Date.now() + 10_000;
      while (!existsSync(reached) && child.exitCode === null && Date.now() < end)
        await new Promise(resolve => setTimeout(resolve, 20));
      assert.ok(existsSync(reached), output);
    },
    release: () => writeFileSync(resume, 'resume'),
    async expectExit(code: number, message?: RegExp) {
      assert.equal((await done)[0], code, output);
      if (message) assert.match(output, message);
    },
    async stop() {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await done;
    }
  };
}

test('研发闭环锁定两种模式路由、原生 Orca 依赖和审查 SHA，真实 Git 快进', t => {
  const f = devRig(t);
  passed(f.cli('set-mode', 'sprint'));
  const w = f.create('--scene', '个人内部工具', '--dont-do', '禁止发布');
  assert.equal(w.id, 'W1');
  assert.equal(w.base_branch, 'main');
  assert.equal(w.baseline_sha, f.baseline);
  f.fails(/调研成功/, 'dev-dispatch', w.id, '--step', 'implement', '--dry-run');
  for (const option of ['--model', '--effort']) f.fails(/Unknown option/, 'dev-dispatch', w.id, '--step', 'research', option, 'override');

  const spec = join(f.root, 'research.md');
  writeFileSync(spec, '\uFEFF查找最小改动。');
  const preview = f.json('dev-dispatch', w.id, '--step', 'research', '--spec-file', spec, '--dry-run');
  assert.deepEqual(preview.commands.map((call: {args: string[]}) => call.args[1]), ['run-create', 'task-create', 'worker-start']);
  assert.match(preview.commands[1].stdin, /W1.*[\s\S]*个人内部工具[\s\S]*禁止发布[\s\S]*查找最小改动/);
  assert.match(preview.commands[2].command_line, /'--model' 'gpt-6\.3-astra-fast' '--effort' 'high'/);
  assert.equal(preview.route.read_only, true);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM dev_dispatches').get()?.n, 0);
  assert.equal(devWhy(f.db, w.id).length, 1);

  const research = f.start('research');
  f.fails(/未结算/, 'dev-dispatch', w.id, '--step', 'implement', '--dry-run');
  f.settle(research.dispatch_id, '--summary', '调研完成');
  const sha = f.candidate();
  const impl = f.start('implement', w.id, { size: 'small' });
  assert.deepEqual([impl.active_mode, impl.model, impl.effort], ['sprint', 'gpt-6.3-astra-fast', 'medium']);
  assert.throws(() => f.settle(impl.dispatch_id), /候选 SHA/);
  f.settle(impl.dispatch_id, '--commit', sha, '--verify', '独立库测试通过');
  assert.equal(f.flow().verified_sha, sha);

  const sprint = f.json('dev-dispatch', w.id, '--step', 'review', '--dry-run');
  assert.deepEqual([sprint.route.active_mode, sprint.route.model, sprint.route.effort], ['sprint', 'gpt-6.3-astra-fast', 'xhigh']);
  assert.equal(sprint.target_sha, sha);
  passed(f.cli('set-mode', 'normal'));
  const review = f.start('review');
  assert.deepEqual([review.active_mode, review.model, review.effort, review.read_only], ['normal', 'gpt-6.3-astra', 'xhigh', true]);
  const task = f.calls.at(-2)!;
  assert.deepEqual(task.args.slice(task.args.indexOf('--deps') + 1, -1), [JSON.stringify([impl.orca_task_id])]);
  assert.ok(task.stdin?.includes(`${f.baseline}..${sha}`));
  assert.match(task.stdin!, /四类.*实际功能缺陷.*泄露、越权或破坏.*违反约定契约.*缺少必要验证/);
  assert.equal(f.calls.filter(call => call.args[1] === 'run-create').length, 1);
  f.fails(/审查 SHA/, 'dev-settle', String(review.dispatch_id), '--outcome', 'succeeded', '--verdict', 'approved', '--commit', f.baseline);

  const status = f.json('dev-status', '--json')[0];
  assert.deepEqual([status.stage, status.dispatch_id, status.candidate_sha], ['review', review.dispatch_id, sha]);
  assert.match(f.cli('dev-status').stdout, /W1 \| review \(0\/2\) \| review\/gpt-6\.3-astra\/xhigh/);
  f.settle(review.dispatch_id, '--verdict', 'approved');
  assert.equal(f.flow().reviewed_sha, sha);
  assert.equal(f.json('dev-ff', w.id).stage, 'done');
  assert.equal(f.git('rev-parse', 'HEAD'), sha);
  assert.equal(f.git('status', '--porcelain'), '');
  assert.match(read(inboxPath(f.root, f.db)), /研发工单 W1 · done/);

  const why = f.json('dev-why', w.id, '--json');
  assert.deepEqual(why, devWhy(f.db, w.id));
  assert.match(f.cli('dev-why', w.id).stdout, /review → ready_to_ff 候选审查通过 \[gpt-6\.3-astra\/xhigh/);
  const eventOutput = f.cli('dev-events', '--workflow', w.id, '--after', String(why.at(-2).seq));
  passed(eventOutput);
  assert.deepEqual(eventOutput.stdout.trim().split('\n').map(row => JSON.parse(row)), why.slice(-1));
});

test('候选 SHA 更换后旧审查和验证失效，新 SHA 须单独审查', t => {
  const f = devRig(t);
  f.create('--skip-research');
  const old = f.candidate();
  f.settle(f.start('implement').dispatch_id, '--commit', old, '--verify', '旧验证');
  f.settle(f.start('review').dispatch_id, '--verdict', 'rejected');
  const fresh = f.candidate();
  const rework = f.start('rework');
  f.settle(rework.dispatch_id, '--commit', fresh);
  assert.deepEqual([f.flow().candidate_sha, f.flow().reviewed_sha, f.flow().review_verdict, f.flow().verified_sha, f.flow().verify_summary],
    [fresh, null, 'pending', null, null]);
  f.fails(/绑定该 SHA/, 'dev-ff', 'W1');
  // 独立验证快进门禁，即使保留旧的通过裁决也须匹配 SHA。
  f.db.prepare("UPDATE dev_workflows SET stage='ready_to_ff',review_verdict='approved' WHERE id='W1'").run();
  f.fails(/绑定该 SHA/, 'dev-ff', 'W1');
  const review = f.start('review');
  assert.equal(review.depends_on_task_id, rework.orca_task_id);
  assert.equal(review.target_sha, fresh);
  f.settle(review.dispatch_id, '--verdict', 'approved');
  const dirty = join(f.repo, 'dirty.txt');
  writeFileSync(dirty, '本地编辑');
  f.fails(/工作树不干净/, 'dev-ff', 'W1');
  f.fails(/已有审查或返修记录/, 'dev-dispatch', 'W1', '--step', 'implement');
  rmSync(dirty);
  assert.equal(f.json('dev-ff', 'W1').stage, 'done');
  assert.equal(f.git('rev-parse', 'HEAD'), fresh);
});

test('显式验证门禁绑定候选，审查、豁免、操作者和证据可审计', t => {
  const f=devRig(t);
  assert.equal(f.create('--skip-research','--require-verify').require_verify,1);
  const sha=f.candidate();
  f.settle(f.start('implement').dispatch_id,'--commit',sha);
  const review=f.start('review');
  assert.equal(review.read_only_enforcement,'orca_task_intent');
  assert.equal(f.json('dev-status','--json')[0].read_only_enforcement,'orca_task_intent');
  assert.match(f.cli('dev-why','W1').stdout,/orca_task_intent/);
  f.settle(review.dispatch_id,'--verdict','approved','--by','reviewer-1');
  assert.equal(f.flow().approved_by,'reviewer-1');
  f.fails(/匹配的验证结果/,'dev-ff','W1');
  const waived=f.json('dev-waive','W1','--reason','经协调裁决放行','--by','coordinator-1');
  assert.deepEqual([waived.reviewed_sha,waived.waived_by],[sha,'coordinator-1']);
  f.db.prepare('UPDATE dev_workflows SET verified_sha=? WHERE id=?').run(f.baseline,'W1');
  f.fails(/匹配的验证结果/,'dev-ff','W1');
  assert.equal(f.git('rev-parse','HEAD'),f.baseline);
  f.settle(f.start('review').dispatch_id,'--verdict','approved','--by','reviewer-2','--evidence','report:verify-42');
  assert.deepEqual([f.flow().verified_sha,f.flow().verified_evidence,f.flow().approved_by,f.flow().waived_by],
    [sha,'report:verify-42','reviewer-2',null]);
  const audit=f.json('dev-why','W1','--json').filter(e=>e.detail?.by);
  assert.deepEqual(audit.map(e=>[e.kind,e.detail.by,e.detail.evidence]),[
    ['settled','reviewer-1',null],['waived','coordinator-1',undefined],['settled','reviewer-2','report:verify-42']
  ]);
  assert.equal(f.json('dev-ff','W1').stage,'done');
});

test('候选更新清除旧验证引用、裁决和操作者，审查豁免仍需验证', t => {
  const f=devRig(t);
  f.create('--skip-research','--require-verify','--exempt-review');
  const old=f.candidate();
  f.settle(f.start('implement').dispatch_id,'--commit',old,'--verify','旧验证','--evidence','report:old');
  f.settle(f.start('review').dispatch_id,'--verdict','rejected','--by','reviewer');
  const rework=f.start('rework');
  // Exercise candidate replacement even with historical actor and waiver fields populated.
  f.db.exec("UPDATE dev_workflows SET approved_by='old-reviewer',waive_reason='旧放行',waived_by='old-actor' WHERE id='W1'");
  const fresh=f.candidate();
  f.settle(rework.dispatch_id,'--commit',fresh);
  const row=f.flow();
  assert.equal(row.candidate_sha,fresh);
  for (const field of ['verified_sha','verified_evidence','verify_summary','reviewed_sha','approved_by','waive_reason','waived_by'])
    assert.equal(row[field],null,field);
  assert.equal(row.review_verdict,'exempt');
  assert.notEqual(row.stage,'ready_to_ff');
  f.fails(/匹配的验证结果/,'dev-ff','W1');
  f.settle(f.start('review').dispatch_id,'--verdict','approved','--verify','新验证');
  assert.equal(f.json('dev-ff','W1').stage,'done');
});

test('返修最多两轮，新 SHA 保留轮数，超限事件提交后可中文裁决放行', t => {
  const f = devRig(t);
  f.create('--skip-research');
  let sha = f.candidate();
  f.settle(f.start('implement').dispatch_id, '--commit', sha);
  f.settle(f.start('review').dispatch_id, '--verdict', 'rejected');
  for (const round of [1, 2]) {
    const rework = f.start('rework');
    sha = f.candidate();
    f.settle(rework.dispatch_id, '--commit', sha);
    assert.deepEqual([f.flow().rework_count, f.flow().review_verdict], [round, 'pending']);
    const review = f.start('review');
    assert.equal(review.depends_on_task_id, rework.orca_task_id);
    f.settle(review.dispatch_id, '--verdict', 'rejected');
  }
  const before = devWhy(f.db, 'W1').length;
  const progress = f.flow().last_progress_at;
  assert.equal(f.flow().stage, 'awaiting_decision');
  f.fails(/2 轮上限/, 'dev-dispatch', 'W1', '--step', 'rework', '--dry-run');
  assert.equal(devWhy(f.db, 'W1').length, before);
  f.fails(/2 轮上限/, 'dev-dispatch', 'W1', '--step', 'rework');
  const timeline = devWhy(f.db, 'W1');
  assert.equal(timeline.length, before + 1);
  assert.equal(timeline.at(-1)?.kind, 'blocked');
  assert.equal(f.flow().last_progress_at, progress);
  assert.equal(f.flow().rework_count, 2);
  assert.equal(f.flow().stage, 'awaiting_decision');
  assert.match(read(inboxPath(f.root, f.db)), /awaiting_decision/);
  f.fails(/不能为空/, 'dev-waive', 'W1', '--reason', ' ');
  f.fails(/中文理由/, 'dev-waive', 'W1', '--reason', 'approved');
  const waived = f.json('dev-waive', 'W1', '--reason', '接受当前范围内的已知影响');
  assert.equal(waived.waive_reason, '接受当前范围内的已知影响');
  assert.equal(f.json('dev-ff', 'W1').stage, 'done');
  assert.equal(f.git('rev-parse', 'HEAD'), sha);
});

test('快进拒绝未审、错误分支、基线漂移和分叉提交', t => {
  const f = devRig(t);
  const sha = f.candidate();
  f.create('--skip-research');
  f.settle(f.start('implement').dispatch_id, '--commit', sha);
  f.fails(/绑定该 SHA/, 'dev-ff', 'W1');
  assert.equal(f.git('rev-parse', 'HEAD'), f.baseline);
  f.create('--skip-research', '--exempt-review');
  f.settle(f.start('implement', 'W2').dispatch_id, '--commit', sha);
  assert.equal(f.flow('W2').review_verdict, 'exempt');
  f.git('switch', '-c', 'wrong');
  f.fails(/目标分支/, 'dev-ff', 'W2');
  f.git('switch', 'main');
  const divergent = f.commit();
  f.fails(/基线 SHA 已漂移/, 'dev-ff', 'W2');
  assert.equal(f.flow('W2').stage,'paused');
  assert.equal(devWhy(f.db,'W2').at(-1)?.detail?.observed_head,divergent);
  f.create('--skip-research', '--exempt-review');
  f.settle(f.start('implement', 'W3').dispatch_id, '--commit', sha);
  f.fails(/无法确认基线 SHA 是候选 SHA 的祖先/, 'dev-ff', 'W3');
  assert.equal(f.flow('W3').stage, 'paused');
  assert.equal(f.git('rev-parse', 'HEAD'), divergent);
  assert.equal(f.git('status', '--porcelain'), '');
});

test('Orca 启动失败和失败结算暂停工单，通知失败保留已提交状态', t => {
  const f = devRig(t);
  f.create();
  const failed: OrcaRunner = call => {
    const receipt = f.runner(call);
    if (call.args[1] !== 'worker-start') return receipt;
    assert.equal(f.flow().stage, 'research');
    f.fails(/未结算/, 'dev-dispatch', 'W1', '--step', 'research', '--dry-run');
    const result = { dispatchId: 'ctx_failed', state: 'failed', stage: 'launch', lastError: '宿主异常' };
    return { status: 1, stdout: JSON.stringify({ ok: true, result }), stderr: '' };
  };
  assert.throws(() => f.start('research', 'W1', {}, failed), /宿主异常/);
  assert.equal(f.calls.length, 3);
  assert.equal(f.flow().stage, 'paused');
  assert.match(f.flow().blocker_note as string, /宿主异常/);
  const dispatch = f.db.prepare('SELECT * FROM dev_dispatches WHERE id=1').get()!;
  assert.deepEqual([dispatch.status, dispatch.orca_task_id, dispatch.orca_dispatch_id], ['failed', 'task_fixture_2', 'ctx_failed']);
  assert.match(dispatch.error_text as string, /ctx_failed.*failed.*launch.*宿主异常/);
  const research = f.start('research');
  assert.equal(f.calls.length, 5);
  rmSync(join(f.root, 'memory/inbox'), { recursive: true });
  writeFileSync(join(f.root, 'memory/inbox'), '投递路径故障');
  const settled = f.json('dev-settle', String(research.dispatch_id), '--outcome', 'failed', '--error', '验证失败');
  assert.equal(settled.status, 'failed');
  assert.deepEqual([f.flow().stage, f.flow().blocker_note], ['paused', '验证失败']);
  assert.equal(f.calls.length, 5);
  assert.equal(devWhy(f.db, 'W1').at(-1)?.kind, 'paused');
  assert.equal(f.db.prepare('SELECT failures FROM outbox ORDER BY id DESC LIMIT 1').get()?.failures, 1);
});

test('Orca 非零退出的启动中回执保留派单并阻止重复启动，原派单可结算', t => {
  const f = devRig(t);
  f.create();
  const starting: OrcaRunner = call => {
    const receipt = f.runner(call);
    if (call.args[1] !== 'worker-start') return receipt;
    assert.ok(call.args.includes('--full'));
    const result = { dispatchId: 'ctx_starting', state: 'starting', stage: 'launch' };
    return { status: 1, stdout: JSON.stringify({ ok: true, result }), stderr: '' };
  };
  assert.throws(() => f.start('research', 'W1', {}, starting), /ctx_starting.*starting.*launch/);
  const dispatch = f.db.prepare('SELECT * FROM dev_dispatches WHERE id=1').get()!;
  assert.deepEqual([dispatch.status, dispatch.orca_task_id, dispatch.orca_dispatch_id, dispatch.finished_at],
    ['paused', 'task_fixture_2', 'ctx_starting', null]);
  assert.equal(f.flow().stage, 'paused');
  assert.match(f.flow().blocker_note as string, /ctx_starting.*starting/);
  assert.throws(() => f.start('research'), /未结算.*ctx_starting/);
  assert.equal(f.calls.length, 3);
  f.settle(1, '--summary', '调研完成');
  assert.equal(f.flow().stage, 'research');
  assert.equal(f.flow().blocker_note, null);
  assert.equal(f.start('implement').step, 'implement');
});

test('Orca 错误回执中的已受理派单可结算，结算前拒绝重派', t => {
  const f = devRig(t);
  f.create();
  const timedOut: OrcaRunner = call => {
    const receipt = f.runner(call);
    if (call.args[1] !== 'worker-start') return receipt;
    assert.ok(call.args.includes('--full'));
    const error = { message: '等待启动超时', data: { dispatchId: 'ctx_accepted', recovery: { disposition: 'in_progress' } } };
    return { status: 1, stdout: JSON.stringify({ ok: false, error }), stderr: '' };
  };
  assert.throws(() => f.start('research', 'W1', {}, timedOut), /ctx_accepted.*in_progress.*等待启动超时/);
  const dispatch = f.db.prepare('SELECT * FROM dev_dispatches WHERE id=1').get()!;
  assert.deepEqual([dispatch.status, dispatch.orca_task_id, dispatch.orca_dispatch_id, dispatch.finished_at],
    ['paused', 'task_fixture_2', 'ctx_accepted', null]);
  assert.equal(f.flow().stage, 'paused');
  assert.match(f.flow().blocker_note as string, /ctx_accepted.*in_progress/);
  assert.throws(() => f.start('research'), /未结算.*ctx_accepted.*dev-settle 1/);
  assert.equal(f.calls.length, 3);
  assert.equal(f.db.prepare('SELECT count(*) AS total FROM dev_dispatches').get()?.total, 1);
  assert.equal(f.settle(1, '--summary', '调研完成').status, 'succeeded');
  assert.equal(f.flow().stage, 'research');
  assert.equal(f.flow().blocker_note, null);
});

test('旧状态库增量迁移保留工单、派单和通知，重复打开幂等', t => {
  const f = devRig(t);
  f.create();
  f.start('research');
  f.db.exec(`INSERT INTO outbox(event_key,channel,message,status,failures,next_attempt)
    VALUES('old-notice','orca-local','旧通知','pending',2,1234)`);
  f.db.exec('DROP TABLE dev_ff_intents; DROP TABLE outbox_identity; DROP INDEX outbox_delivery_id');
  for (const [table, columns] of Object.entries({
    dev_workflows: ['orca_env'],
    dev_dispatches: ['orca_run_id','orca_phase','orca_request_key','orca_lease_until','orca_request_id','orca_request_on'],
    outbox: ['owner','lease_until','last_error','terminal_reason','delivery_id']
  })) for (const column of columns) f.db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
  let deliveryId;
  for (let attempt = 0; attempt < 2; attempt++) {
    const migrated = openDb(f.c.state_db);
    try {
      const row = migrated.prepare('SELECT * FROM dev_dispatches WHERE id=1').get()!;
      assert.deepEqual([row.orca_task_id,row.orca_dispatch_id,row.status,row.orca_phase,row.orca_lease_until],
        ['task_fixture_2','ctx_fixture_3','running',null,null]);
      assert.deepEqual({...migrated.prepare('SELECT orca_run_id,orca_env FROM dev_workflows').get()},
        {orca_run_id:'run_fixture',orca_env:null});
      const n = migrated.prepare('SELECT * FROM outbox').get()!;
      assert.match(String(n.delivery_id), /^legacy-[a-f0-9]{64}$/);
      deliveryId ??= n.delivery_id;
      assert.equal(n.delivery_id, deliveryId);
      assert.deepEqual([n.message,n.status,n.failures,n.next_attempt,n.owner,n.lease_until,n.last_error,n.terminal_reason],
        ['旧通知','pending',2,1234,null,null,null,null]);
      assert.equal(migrated.prepare('SELECT count(*) n FROM dev_ff_intents').get()?.n,0);
    } finally { migrated.close(); }
  }
  f.settle(1);
});

test('Orca 每步回执独立提交，进程中断后可绑定，超时后可显式放弃', t => {
  const f = devRig(t);
  f.create();
  const preload = join(f.root,'interrupt-orca.mjs');
  writeFileSync(preload, `
    import child from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    import { DatabaseSync } from 'node:sqlite';
    import assert from 'node:assert/strict';
    const response = result => ({status:0, stdout:JSON.stringify({ok:true,result}), stderr:''});
    child.spawnSync = (exe, args, options) => {
      assert.equal(options.timeout, 120000);
      if (args[1]==='worker-show') return response({
        dispatch:{id:'ctx_discovered',runId:'run_interrupted',taskId:'task_interrupted'}
      });
      const db = new DatabaseSync(process.env.GH_TEST_DB);
      try {
        const d = db.prepare('SELECT * FROM dev_dispatches WHERE id=1').get();
        assert.equal(d.orca_phase,args[1]);
        assert.equal(d.orca_request_key,'W1/dispatch-1');
        if (args[1]==='run-create') {
          assert.match(args.at(-2), /W1\\/dispatch-1/);
          return response({runId:'run_interrupted'});
        }
        assert.equal(d.orca_run_id,'run_interrupted');
        assert.equal(db.prepare('SELECT orca_run_id FROM dev_workflows').get().orca_run_id,'run_interrupted');
        if (args[1]==='task-create') return response({taskId:'task_interrupted'});
        assert.equal(args[1],'worker-start');
        assert.equal(d.orca_task_id,'task_interrupted');
        assert.equal(args[args.indexOf('--retry-request') + 1],d.orca_request_id);
        assert.match(d.orca_request_id, /^[a-f0-9-]{36}$/);
        process.exit(42);
      } finally { db.close(); }
    };
    syncBuiltinESMExports();
  `);
  const interrupted = spawnSync(process.execPath,['--import',pathToFileURL(preload).href,...f.cliArgs('dev-dispatch','W1','--step','research')],
    {env:{...f.env,GH_TEST_DB:f.c.state_db},encoding:'utf8',windowsHide:true});
  assert.equal(interrupted.status,42,interrupted.stderr);
  assert.equal(f.db.prepare('SELECT status FROM dev_dispatches WHERE id=1').get()?.status,'running');
  const status=f.json('dev-status','--json')[0];
  assert.deepEqual([status.orca_phase,status.orca_run_id,status.orca_task_id,status.orca_request_key],
    ['worker-start','run_interrupted','task_interrupted','W1/dispatch-1']);
  f.fails(/dev-reconcile 1/,'dev-dispatch','W1','--step','research');
  f.fails(/租约尚未到期/,'dev-reconcile','1','--orca-dispatch','ctx_discovered');
  f.db.exec('UPDATE dev_dispatches SET orca_lease_until=0 WHERE id=1');
  f.fails(/任务 ID 与已保存回执不一致/,'dev-reconcile','1','--orca-dispatch','ctx_discovered','--orca-task','wrong');
  const binding = spawnSync(process.execPath,['--import',pathToFileURL(preload).href,...f.cliArgs('dev-reconcile','1','--orca-dispatch','ctx_discovered')],
    {env:{...f.env,GH_TEST_DB:f.c.state_db},encoding:'utf8',windowsHide:true});
  passed(binding);
  const bound = JSON.parse(binding.stdout);
  assert.deepEqual([bound.orca_dispatch_id,bound.orca_task_id,bound.status],['ctx_discovered','task_interrupted','paused']);
  f.fails(/dev-settle 1/,'dev-reconcile','1','--abandon','--reason','已有回执');
  f.fails(/未结算.*ctx_discovered/,'dev-dispatch','W1','--step','research');
  f.settle(1);

  const timedOut: OrcaRunner = command => command.args[1] === 'task-create' ? {
    status:null, stdout:JSON.stringify({ok:true,result:{taskId:'task_timeout'}}), stderr:'',
    error:Object.assign(Error('fixture'),{code:'ETIMEDOUT'})
  } : assert.fail('超时后不得继续启动 Orca worker');
  assert.throws(() => f.start('implement','W1',{},timedOut),/Orca task-create 超时/);
  const timeout = f.db.prepare('SELECT * FROM dev_dispatches WHERE id=2').get()!;
  assert.deepEqual([timeout.orca_phase,timeout.orca_task_id,timeout.orca_dispatch_id,timeout.status,timeout.orca_lease_until],
    ['task-received','task_timeout',null,'paused',null]);
  f.fails(/放弃理由\s+不能为空/,'dev-reconcile','2','--abandon');
  const abandoned = f.json('dev-reconcile','2','--abandon','--reason','已核实未启动工作会话');
  assert.deepEqual([abandoned.status,abandoned.orca_phase],['failed','abandoned']);
  assert.deepEqual(devWhy(f.db,'W1').filter(e => e.kind === 'reconciled').map(e => e.detail?.action),['bind','abandon']);
  assert.equal(f.start('implement').orca_run_id,'run_interrupted');
  assert.equal(f.calls.some(call => call.args[1] === 'run-create'),false);
});

test('Orca worker-start 持锁期间拒绝过期派单放弃，进程退出后才允许重派', async t => {
  const f = devRig(t);
  f.create();
  const launched = join(f.root, 'launched');
  const old = gatedProcess(f.root, 'old-orca', `
    import child from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    child.spawnSync = (_, args) => {
      let result;
      if (args[1] === 'run-create') result = {runId:'run_held'};
      else if (args[1] === 'task-create') result = {taskId:'task_held'};
      else if (args[1] === 'worker-start') {
        ghGate();
        ghWrite(${JSON.stringify(launched)}, 'started');
        result = {dispatchId:'ctx_held',state:'ready'};
      } else throw Error('Unexpected Orca action');
      return {status:0,stdout:JSON.stringify({ok:true,result}),stderr:''};
    };
    syncBuiltinESMExports();`, f.cliArgs('dev-dispatch', 'W1', '--step', 'research'), f.env);
  try {
    await old.ready();
    assert.equal(f.db.prepare('SELECT orca_phase FROM dev_dispatches WHERE id=1').get()?.orca_phase, 'worker-start');
    f.db.exec('UPDATE dev_dispatches SET orca_lease_until=0 WHERE id=1');
    f.fails(/派单锁仍在使用/, 'dev-reconcile', '1', '--abandon', '--reason', '试图在旧进程恢复前释放');
    f.fails(/派单锁仍在使用/, 'dev-dispatch', 'W1', '--step', 'research');
    assert.equal(existsSync(launched), false);
  } finally { await old.stop(); }
  const recovered = reconcileDispatch(f.db, f.c, 1, {abandon:true, reason:'旧进程已退出且未执行启动'}, call => {
    const result = call.args[1] === 'request-show' ? {requestId:call.args[5],state:'absent'} :
      call.args[1] === 'task-list' ? {runId:'run_held',count:1,tasks:[{id:'task_held',run_id:'run_held',status:'pending'}]} :
      {dispatch:null};
    return {status:0, stdout:JSON.stringify({ok:true,result}), stderr:''};
  });
  assert.equal(recovered?.status, 'failed');
  assert.equal(f.start('research').orca_dispatch_id, 'ctx_fixture_2');
  assert.equal(existsSync(launched), false);
});

test('Orca 对账拒绝在 run-create 或 task-create 停止的派单和归属不符的回执', t => {
  const f = devRig(t);
  f.create();
  const failed: OrcaRunner = () => ({status:1, stdout:'{"ok":false,"error":{"message":"fixture failure"}}', stderr:''});
  const forbidQuery: OrcaRunner = () => assert.fail('早期派单不应查询外部 Dispatch');
  for (const [id, phase, mock] of [
    [1, 'run-create', failed],
    [2, 'task-create', (call: Parameters<OrcaRunner>[0]) => call.args[1] === 'run-create' ? f.runner(call) : failed(call)]
  ] as const) {
    assert.throws(() => f.start('research', 'W1', {}, mock), /fixture failure/);
    assert.equal(f.db.prepare('SELECT orca_phase FROM dev_dispatches WHERE id=?').get(id)?.orca_phase, phase);
    assert.throws(() => reconcileDispatch(f.db, f.c, id, { orcaDispatch:'ctx_unrelated' }, forbidQuery), /尚未进入 worker-start/);
    f.fails(/尚未收到 Orca 启动回执/, 'dev-settle', String(id), '--outcome', 'succeeded');
    f.json('dev-reconcile', String(id), '--abandon', '--reason', '尚未启动');
  }
  assert.throws(() => f.start('research', 'W1', {}, call => call.args[1] === 'worker-start' ? failed(call) : f.runner(call)), /fixture failure/);
  const d = f.db.prepare('SELECT * FROM dev_dispatches WHERE id=3').get()!;
  for (const [external, error] of [
    [{id:'ctx_unrelated', runId:'run_other', taskId:d.orca_task_id}, /Run ID/],
    [{id:'ctx_unrelated', runId:d.orca_run_id, taskId:'task_other'}, /Task ID/],
    [{id:'ctx_other', runId:d.orca_run_id, taskId:d.orca_task_id}, /Dispatch ID/]
  ] as const) {
    const query: OrcaRunner = call => {
      assert.deepEqual(call.args.slice(1), ['worker-show','--environment','local','--dispatch','ctx_unrelated','--full','--json']);
      return {status:0, stdout:JSON.stringify({ok:true,result:{dispatch:external}}), stderr:''};
    };
    assert.throws(() => reconcileDispatch(f.db, f.c, 3, { orcaDispatch:'ctx_unrelated' }, query), error);
  }
  assert.equal(f.db.prepare('SELECT orca_dispatch_id FROM dev_dispatches WHERE id=3').get()?.orca_dispatch_id, null);
  assert.equal(f.flow().stage, 'paused');
});

test('worker-start 超时保留远端请求身份，pending 和已生效均拒绝放弃', t => {
  const f = devRig(t);
  f.create();
  assert.throws(() => f.start('research', 'W1', {on:'remote-fixture', worktree:'path:D:/fixture'}, call => {
    if (call.args[1] !== 'worker-start') return f.runner(call);
    const saved = f.db.prepare('SELECT * FROM dev_dispatches WHERE id=1').get()!;
    assert.equal(saved.orca_phase, 'worker-start');
    assert.equal(saved.orca_request_on, 'remote-fixture');
    assert.equal(saved.orca_request_id, call.args[call.args.indexOf('--retry-request') + 1]);
    return {status:null, stdout:'{"ok":', stderr:'', error:Object.assign(Error('fixture'), {code:'ETIMEDOUT'})};
  }), /Orca worker-start 超时/);
  const saved = f.db.prepare('SELECT * FROM dev_dispatches WHERE id=1').get()!;
  assert.match(String(saved.orca_request_id), /^[a-f0-9-]{36}$/);
  assert.equal(saved.orca_dispatch_id, null);
  const request: OrcaRunner = call => {
    assert.deepEqual(call.args.slice(1), ['request-show','--environment','local','--request',saved.orca_request_id,
      '--on','remote-fixture','--full','--json']);
    return {status:0, stdout:JSON.stringify({ok:true,result:{requestId:saved.orca_request_id,
      method:'orchestration.workerStart',state:'pending'}}), stderr:''};
  };
  const abandon = {abandon:true, reason:'核对丢失的回执'};
  assert.throws(() => reconcileDispatch(f.db, f.c, 1, abandon, request), /仍为 pending/);
  f.fails(/未结算派单 #1/, 'dev-dispatch','W1','--step','research');
  const completed: OrcaRunner = call => {
    const response = request(call);
    const data = JSON.parse(response.stdout);
    Object.assign(data.result, {state:'completed', receipt:{dispatchId:'ctx_accepted', state:'ready'}});
    return {...response, stdout:JSON.stringify(data)};
  };
  assert.throws(() => reconcileDispatch(f.db, f.c, 1, abandon, completed), /ctx_accepted.*对账绑定/);
  const absent: OrcaRunner = call => {
    const result = call.args[1] === 'request-show' ? {requestId:saved.orca_request_id,state:'absent'} :
      call.args[1] === 'task-list' ? {runId:saved.orca_run_id,count:1,tasks:[{id:saved.orca_task_id,run_id:saved.orca_run_id,status:'pending'}]} :
      {dispatch:{id:'ctx_accepted'}};
    return {status:0, stdout:JSON.stringify({ok:true,result}), stderr:''};
  };
  assert.throws(() => reconcileDispatch(f.db, f.c, 1, abandon, absent), /Task 已生成派单 ctx_accepted/);
  assert.equal(f.db.prepare('SELECT orca_request_id FROM dev_dispatches WHERE id=1').get()?.orca_request_id, saved.orca_request_id);
  f.db.exec('UPDATE dev_dispatches SET orca_task_id=NULL WHERE id=1');
  const lookup: OrcaRunner = call => call.args[1] === 'request-show' ? completed(call) :
    {status:0, stdout:JSON.stringify({ok:true,result:{dispatch:{id:'ctx_accepted',runId:saved.orca_run_id,taskId:saved.orca_task_id}}}),stderr:''};
  assert.throws(() => reconcileDispatch(f.db, f.c, 1, {orcaDispatch:'ctx_other'}, lookup), /请求回执无法证明/);
  assert.equal(reconcileDispatch(f.db, f.c, 1, {orcaDispatch:'ctx_accepted'}, lookup)?.orca_task_id, saved.orca_task_id);
  assert.equal(f.settle(1).status, 'succeeded');
});

test('悬空 Orca 派单缺 Task 和请求证据时拒绝绑定同 Run 的其他派单', t => {
  const f = devRig(t);
  f.create();
  f.start('research');
  f.db.exec("UPDATE dev_dispatches SET orca_task_id=NULL,orca_dispatch_id=NULL,orca_request_id=NULL,orca_phase='worker-start'");
  const external: OrcaRunner = () => assert.fail('缺少本地证据时不得查询或绑定操作者提供的 Task');
  assert.throws(() => reconcileDispatch(f.db, f.c, 1, {orcaDispatch:'ctx_other',orcaTask:'task_other'}, external), /缺少已保存.*证据/);
  const abandoned = {abandon:true, reason:'核对旧派单'};
  const verified = (tasks: object[]): OrcaRunner => call => {
    const result = call.args[1] === 'task-list' ? {runId:'run_fixture',tasks,count:tasks.length} :
      {run:{id:'run_fixture'},removedWork:{coverage:'complete',dispatches:0}};
    return {status:0, stdout:JSON.stringify({ok:true,result}), stderr:''};
  };
  assert.throws(() => reconcileDispatch(f.db, f.c, 1, abandoned, verified([{id:'task_other'}])), /历史证据/);
  assert.equal(reconcileDispatch(f.db, f.c, 1, abandoned, verified([]))?.orca_phase, 'abandoned');
});

test('旧库实施和返修只能按原 Dispatch 核回 Task，缺 Task 拒绝成功结算', t => {
  const f = devRig(t);
  const sha = f.candidate();
  f.create('--skip-research');
  f.start('implement');
  f.db.exec('UPDATE dev_dispatches SET orca_task_id=NULL,orca_request_id=NULL,orca_phase=NULL,orca_run_id=NULL WHERE id=1');
  const options = { orcaDispatch:'ctx_fixture_3' };
  const query = (taskId?: string): OrcaRunner => call => {
    const byTask = call.args[1] === 'dispatch-show';
    assert.deepEqual(call.args.slice(4, 6), byTask ? ['--task','task_restored'] : ['--dispatch',options.orcaDispatch]);
    const dispatch = byTask ? {id:options.orcaDispatch, run_id:'run_fixture', task_id:'task_restored'} :
      {id:options.orcaDispatch, runId:'run_fixture', taskId};
    return {status:0, stdout:JSON.stringify({ok:true,result:{dispatch}}), stderr:''};
  };
  f.fails(/缺少 Orca Task ID.*dev-reconcile 1/, 'dev-settle','1','--outcome','succeeded','--commit',sha);
  assert.throws(() => reconcileDispatch(f.db, f.c, 1, {orcaDispatch:'ctx_other'}, query()), /只能按原 Orca Dispatch ID/);
  assert.throws(() => reconcileDispatch(f.db, f.c, 1, options, query()), /请提供 --orca-task/);
  assert.throws(() => reconcileDispatch(f.db, f.c, 1, { ...options, orcaTask:'task_forged' }, query('task_restored')), /Task ID/);
  assert.equal(f.db.prepare('SELECT orca_dispatch_id FROM dev_dispatches WHERE id=1').get()?.orca_dispatch_id, options.orcaDispatch);
  const bound = reconcileDispatch(f.db, f.c, 1, options, query('task_restored'));
  assert.equal(bound?.orca_task_id, 'task_restored');
  f.settle(1,'--commit',sha);
  f.db.exec('UPDATE dev_dispatches SET orca_task_id=NULL,orca_run_id=NULL WHERE id=1; UPDATE dev_workflows SET orca_run_id=NULL');
  const settled = reconcileDispatch(f.db, f.c, 1, options, query('task_restored'));
  assert.equal(settled?.status,'succeeded');
  assert.equal(f.flow().stage,'implement');
  assert.equal(f.flow().orca_run_id,'run_fixture');
  assert.equal(f.json('dev-dispatch','W1','--step','review','--dry-run').depends_on_task_id,'task_restored');

  f.settle(f.start('review').dispatch_id, '--verdict','rejected');
  const rework = f.start('rework');
  f.db.prepare('UPDATE dev_dispatches SET orca_task_id=NULL,orca_request_id=NULL,orca_phase=NULL WHERE id=?').run(rework.dispatch_id);
  f.fails(/缺少 Orca Task ID/, 'dev-settle',String(rework.dispatch_id),'--outcome','succeeded','--commit',sha);
  const legacyQuery: OrcaRunner = call => {
    const dispatch = call.args[1] === 'worker-show' ? {id:rework.orca_dispatch_id, runId:'run_fixture'} :
      {id:rework.orca_dispatch_id, run_id:'run_fixture', task_id:'task_provided'};
    return {status:0, stdout:JSON.stringify({ok:true,result:{dispatch}}), stderr:''};
  };
  assert.equal(reconcileDispatch(f.db, f.c, rework.dispatch_id, {orcaDispatch:rework.orca_dispatch_id!, orcaTask:'task_provided'}, legacyQuery)?.orca_task_id,
    'task_provided');
  assert.equal(f.settle(rework.dispatch_id,'--commit',sha).status, 'succeeded');
});

test('Git 快进事务外检查和合并，超时暂停，合并后崩溃可复用意图结案', t => {
  const f = devRig(t);
  const sha = f.candidate();
  f.create('--skip-research','--exempt-review');
  f.settle(f.start('implement').dispatch_id,'--commit',sha);
  const preload = join(f.root,'interrupt-fast-forward.mjs');
  writeFileSync(preload, `
    ${gitSpawnHook}
    import { DatabaseSync } from 'node:sqlite';
    import { existsSync } from 'node:fs';
    import assert from 'node:assert/strict';
    const lockPaths = ${JSON.stringify(['HEAD.lock','refs/heads/main.lock'].map(path=>resolve(f.repo,f.git('rev-parse','--git-path',path))))};
    const set = globalThis.setTimeout;
    let hanging = false;
    globalThis.setTimeout = (callback, delay, ...args) => set(callback,
      hanging && delay===15000 ? 1000 : delay, ...args);
    ghHookGit((args, spawn) => {
      if (['--show-toplevel','--git-common-dir'].includes(args[1])) return spawn();
      const db = new DatabaseSync(process.env.GH_TEST_DB);
      try {
        db.exec('PRAGMA busy_timeout=20; BEGIN IMMEDIATE');
        assert.equal(db.prepare('SELECT candidate_sha FROM dev_ff_intents').get().candidate_sha,process.env.GH_TEST_SHA);
        db.exec('COMMIT');
      } finally { db.close(); }
      if (process.env.GH_TEST_MODE==='timeout' && args[0]==='status') {
        hanging = true;
        return spawn(['-e','setTimeout(()=>{},60000)'],process.execPath);
      }
      const result = spawn();
      if (args[0]==='read-tree' && process.env.GH_TEST_MODE==='interrupt')
        result.on('close',code=>{
          if (code!==0) return;
          assert.ok(lockPaths.every(existsSync));
          process.exit(42);
        });
      return result;
    });
  `);
  const run = (mode: string) => spawnSync(process.execPath,['--import',pathToFileURL(preload).href,...f.cliArgs('dev-ff','W1')],
    {env:{...f.env,GH_TEST_DB:f.c.state_db,GH_TEST_SHA:sha,GH_TEST_MODE:mode},encoding:'utf8',windowsHide:true});
  const timeout = run('timeout');
  assert.equal(timeout.status,1,timeout.stdout + timeout.stderr);
  assert.match(timeout.stderr,/git status 超时/);
  assert.equal(f.flow().stage,'paused');
  assert.equal(f.git('rev-parse','HEAD'),f.baseline);
  assert.equal(f.db.prepare('SELECT count(*) n FROM dev_ff_intents').get()?.n,0);

  const interrupted = run('interrupt');
  assert.equal(interrupted.status,42,interrupted.stderr);
  assert.equal(f.git('rev-parse','HEAD'),sha);
  assert.equal(f.flow().stage,'paused');
  const intent = f.db.prepare('SELECT * FROM dev_ff_intents').get()!;
  assert.deepEqual([intent.baseline_sha,intent.candidate_sha,intent.repo_path,intent.base_branch],
    [f.baseline,sha,f.flow().repo_path,'main']);
  f.fails(/快进执行租约/,'dev-ff','W1');
  f.db.exec('UPDATE dev_ff_intents SET lease_until=0');
  passed(run('recover'));
  assert.equal(f.git('status','--porcelain'),'');
  for (const lock of ['HEAD.lock','refs/heads/main.lock'])
    assert.equal(existsSync(resolve(f.repo,f.git('rev-parse','--git-path',lock))),false);
  assert.equal(f.flow().stage,'done');
  assert.equal(f.db.prepare('SELECT status FROM dev_dispatches WHERE id=?').get(intent.dispatch_id!)?.status,'succeeded');
  assert.equal(f.db.prepare('SELECT count(*) n FROM dev_ff_intents').get()?.n,0);
  const events = devWhy(f.db,'W1');
  assert.equal(events.at(-1)?.kind,'fast_forwarded');
  assert.equal(events.at(-1)?.detail?.reconciled,true);
  assert.equal(events.at(-1)?.detail?.dispatch_id,intent.dispatch_id);
});

test('真实 Git 同一工作树双工单快进互斥，后执行者检测基线漂移', async t => {
  const f = devRig(t);
  const first = f.candidate(), second = f.candidate();
  for (const [id, sha] of [['W1',first],['W2',second]] as const) {
    f.create('--skip-research','--exempt-review');
    f.settle(f.start('implement', id).dispatch_id, '--commit', sha);
  }
  f.db.prepare('UPDATE dev_workflows SET repo_path=? WHERE id=?').run(f.repo + sep + '.', 'W2');
  const old = gatedProcess(f.root, 'merge-first', `
    ${gitSpawnHook}
    let gated = false;
    ghHookGit((args, spawn) => {
      if (args[0]==='update-ref' && !gated) { gated = true; ghGate(); }
      return spawn();
    });`, f.cliArgs('dev-ff','W1'), f.env);
  try {
    await old.ready();
    f.fails(/快进执行锁仍在使用/, 'dev-ff','W2');
    assert.equal(f.flow('W2').stage, 'ready_to_ff');
    assert.equal(f.git('rev-parse','HEAD'), f.baseline);
    old.release();
    await old.expectExit(0);
  } finally { await old.stop(); }
  assert.equal(f.flow('W1').stage, 'done');
  f.fails(/基线 SHA 已漂移/, 'dev-ff','W2');
  assert.equal(f.flow('W2').stage, 'paused');
  assert.equal(f.git('rev-parse','HEAD'), first);
});

test('真实 Git 快进租约到期不能抢占存活进程，锁内合并前复查分支', async t => {
  const f = devRig(t);
  const sha = f.candidate();
  f.create('--skip-research','--exempt-review');
  f.settle(f.start('implement').dispatch_id, '--commit', sha);
  const old = gatedProcess(f.root, 'switch-branch', `
    import assert from 'node:assert/strict';
    ${gitSpawnHook}
    let paused = false;
    ghHookGit((args, spawn) => {
      assert.notEqual(args[0], 'merge', 'must revalidate branch before merge');
      const result = spawn();
      if (!paused && args[0]==='rev-parse' && args[1]==='refs/heads/main') {
        paused = true;
        result.on('close', ghGate);
      }
      return result;
    });`, f.cliArgs('dev-ff','W1'), f.env);
  try {
    await old.ready();
    const intent = f.db.prepare('SELECT lease_until,owner FROM dev_ff_intents').get()!;
    f.db.exec('UPDATE dev_ff_intents SET lease_until=0');
    f.fails(/快进执行锁仍在使用/, 'dev-ff','W1');
    assert.equal(f.db.prepare('SELECT owner FROM dev_ff_intents').get()?.owner, intent.owner);
    f.db.prepare('UPDATE dev_ff_intents SET lease_until=?').run(intent.lease_until!);
    f.git('switch','-c','other');
    old.release();
    await old.expectExit(1, /目标分支应为 main/);
  } finally { await old.stop(); }
  assert.equal(f.flow().stage, 'paused');
  assert.equal(f.git('branch','--show-current'), 'other');
  assert.equal(f.git('rev-parse','HEAD'), f.baseline);
  assert.equal(f.git('rev-parse','main'), f.baseline);
  f.git('switch','main');
  assert.equal(f.json('dev-ff','W1').stage, 'done');
  assert.equal(f.git('rev-parse','HEAD'), sha);
});

test('主工作树和 linked worktree 共用 git-common-dir 快进锁', async t => {
  const f = devRig(t);
  const sha = f.candidate();
  const linked = join(f.root, 'linked');
  f.git('worktree','add','-b','linked',linked,f.baseline);
  for (const repo of [f.repo, linked]) {
    const w = f.json('dev-create','--title','隔离工作树工单','--repo',repo,'--skip-research','--exempt-review');
    f.settle(f.start('implement',w.id).dispatch_id,'--commit',sha);
  }
  const first = gatedProcess(f.root, 'common-dir-lock', `
    ${gitSpawnHook}
    let gated = false;
    ghHookGit((args, spawn) => {
      if (args[0]==='update-ref' && !gated) { gated = true; ghGate(); }
      return spawn();
    });`, f.cliArgs('dev-ff','W1'), f.env);
  try {
    await first.ready();
    f.fails(/快进执行锁仍在使用/, 'dev-ff','W2');
    assert.equal(f.flow('W2').stage,'ready_to_ff');
    first.release();
    await first.expectExit(0);
  } finally { await first.stop(); }
  assert.equal(f.json('dev-ff','W2').stage,'done');
  assert.equal(f.git('rev-parse','refs/heads/linked'),sha);
  assert.equal(read(join(linked,'version.txt')),read(join(f.repo,'version.txt')));
});

test('目标分支 CAS 准备前外部切换旁支，事务放弃且 main 不推进', async t => {
  const f = devRig(t);
  const sha = f.candidate();
  f.create('--skip-research','--exempt-review');
  f.settle(f.start('implement').dispatch_id,'--commit',sha);
  const version = read(join(f.repo,'version.txt'));
  const raced = gatedProcess(f.root, 'switch-at-cas', `
    import assert from 'node:assert/strict';
    ${gitSpawnHook}
    ghHookGit((args, spawn) => {
      assert.notEqual(args[0],'read-tree');
      if (args[0]==='update-ref') {
        assert.deepEqual(args,['update-ref','--stdin']);
        ghGate();
      }
      return spawn();
    });`, f.cliArgs('dev-ff','W1'), f.env);
  try {
    await raced.ready();
    f.git('switch','-c','other');
    raced.release();
    await raced.expectExit(1,/工作树 HEAD 已变化/);
  } finally { await raced.stop(); }
  assert.equal(f.flow().stage,'paused');
  assert.equal(f.git('rev-parse','refs/heads/main'),f.baseline);
  assert.equal(f.git('rev-parse','refs/heads/other'),f.baseline);
  assert.equal(f.git('symbolic-ref','HEAD'),'refs/heads/other');
  assert.equal(f.git('status','--porcelain'),'');
  assert.equal(read(join(f.repo,'version.txt')),version);
});

test('干净工作树的 Git 中间态仍会暂停快进并留下具体原因', t=>{
  const f=devRig(t),sha=f.candidate();
  f.create('--skip-research','--exempt-review');
  f.settle(f.start('implement').dispatch_id,'--commit',sha);
  for(const marker of ['MERGE_HEAD','CHERRY_PICK_HEAD','REBASE_HEAD','rebase-merge','rebase-apply']) {
    const path=resolve(f.repo,f.git('rev-parse','--git-path',marker));
    if(marker.startsWith('rebase-')) mkdirSync(path);
    else writeFileSync(path,sha+'\n');
    try {
      assert.equal(f.git('status','--porcelain'),'');
      f.fails(new RegExp('未结束的 Git 操作.*'+marker),'dev-ff','W1');
      assert.equal(f.flow().stage,'paused');
      assert.match(String(f.flow().blocker_note),new RegExp(marker));
      assert.equal(f.git('rev-parse','HEAD'),f.baseline);
    } finally { rmSync(path,{recursive:true,force:true}); }
  }
  assert.equal(f.json('dev-ff','W1').stage,'done');
});

test('真实 Git CAS prepare 后出现五类中间态，abort 解锁且分支保持基线', async t => {
  const f=devRig(t),sha=f.candidate();
  f.create('--skip-research','--exempt-review');
  f.settle(f.start('implement').dispatch_id,'--commit',sha);
  const locks=['HEAD.lock','refs/heads/main.lock'].map(path=>resolve(f.repo,f.git('rev-parse','--git-path',path)));
  for(const marker of ['MERGE_HEAD','CHERRY_PICK_HEAD','REBASE_HEAD','rebase-merge','rebase-apply']) {
    const path=resolve(f.repo,f.git('rev-parse','--git-path',marker));
    const git=gatedProcess(f.root,`prepared-${marker}`,`
      ${gitSpawnHook}
      ghHookGit((args, spawn) => {
        const proc=spawn();
        if(args[0]==='update-ref') proc.stdout.on('data',chunk=>{if(String(chunk).includes('prepare: ok')) ghGate();});
        return proc;
      });`,f.cliArgs('dev-ff','W1'),f.env);
    try {
      await git.ready();
      assert.ok(locks.every(existsSync));
      assert.equal(f.git('rev-parse','main'),f.baseline);
      if(marker.startsWith('rebase-')) mkdirSync(path);
      else writeFileSync(path,sha+'\n');
      git.release();
      await git.expectExit(1,new RegExp('未结束的 Git 操作.*'+marker));
      assert.equal(f.flow().stage,'paused');
      assert.equal(f.git('rev-parse','main'),f.baseline);
      assert.equal(locks.some(existsSync),false);
    } finally { await git.stop(); rmSync(path,{recursive:true,force:true}); }
  }
  assert.equal(f.json('dev-ff','W1').stage,'done');
});

test('真实 Git prepare 回执超时先发送正常 abort 并清除引用锁', t=>{
  const f=devRig(t),sha=f.candidate();
  f.create('--skip-research','--exempt-review');
  f.settle(f.start('implement').dispatch_id,'--commit',sha);
  const preload=join(f.root,'delay-prepare.mjs'), seen=join(f.root,'prepared.json');
  const locks=['HEAD.lock','refs/heads/main.lock'].map(path=>resolve(f.repo,f.git('rev-parse','--git-path',path)));
  writeFileSync(preload,`
    ${gitSpawnHook}
    import { existsSync, writeFileSync, appendFileSync } from 'node:fs';
    const set=globalThis.setTimeout;
    globalThis.setTimeout=(callback,delay,...args)=>set(callback,delay===15000?1200:delay,...args);
    ghHookGit((args, spawn) => {
      const proc=spawn();
      if(args[0]==='update-ref') {
        const emit=proc.stdout.emit;
        proc.stdout.emit=function(event,data,...rest) {
          if(event==='data' && String(data).includes('prepare: ok')) {
            writeFileSync(${JSON.stringify(seen)},JSON.stringify(${JSON.stringify(locks)}.map(existsSync))+'\\n');
            return true;
          }
          if(event==='data' && String(data).includes('abort: ok')) appendFileSync(${JSON.stringify(seen)},'abort: ok');
          return emit.call(this,event,data,...rest);
        };
      }
      return proc;
    });`);
  const result=spawnSync(process.execPath,['--import',pathToFileURL(preload).href,...f.cliArgs('dev-ff','W1')],
    {env:f.env,encoding:'utf8',windowsHide:true,timeout:10_000});
  assert.equal(result.status,1,result.stderr);
  assert.match(result.stderr,/git update-ref prepare 超时/);
  assert.doesNotMatch(result.stderr,/未确认/);
  assert.equal(read(seen),'[true,true]\nabort: ok');
  assert.equal(locks.some(existsSync),false);
  assert.equal(f.git('rev-parse','main'),f.baseline);
  assert.equal(f.flow().stage,'paused');
  assert.equal(f.json('dev-ff','W1').stage,'done');
});

for(const phase of ['prepare','abort','orphan']) windowsTest(`Git ${phase} 超时回收 Job 后代并核对锁文件`,async t=>{
  const f=devRig(t),sha=f.candidate();
  f.create('--skip-research','--exempt-review');
  f.settle(f.start('implement').dispatch_id,'--commit',sha);
  const pidFile=join(f.root,'git-pids.json'), fixture=join(f.root,'hung-git.cjs'), preload=join(f.root,'hung-git.mjs');
  const lock=resolve(f.repo,f.git('rev-parse','--git-path','refs/heads/main.lock'));
  const headLock=resolve(f.repo,f.git('rev-parse','--git-path','HEAD.lock'));
  writeFileSync(fixture,`
    const {spawn}=require('node:child_process'),{writeFileSync,unlinkSync}=require('node:fs');
    const [, , pidFile, phase, refLock, headLock]=process.argv;
    const descendant=spawn(process.execPath,['-e','setTimeout(()=>{},60000)'],{stdio:'ignore',windowsHide:true,detached:phase==='orphan'});
    writeFileSync(pidFile,JSON.stringify([process.pid,descendant.pid]));
    if(phase==='orphan') {
      for (const lock of [refLock,headLock]) writeFileSync(lock,'fixture lock');
      process.exit(0);
    }
    if(phase==='abort') {
      for (const lock of [refLock,headLock]) writeFileSync(lock,'fixture lock');
      process.stdin.setEncoding('utf8').on('data',value=>{
        if(value.includes('abort\\n')) for (const lock of [refLock,headLock]) unlinkSync(lock);
      });
      process.stdout.write('prepare: ok\\n');
    }
    process.stdin.resume();
    setTimeout(()=>{},60000);
  `);
  writeFileSync(preload,`
    ${gitSpawnHook}
    import assert from 'node:assert/strict';
    import { readFileSync } from 'node:fs';
    const set=globalThis.setTimeout;
    let refs=0, hanging=false;
    globalThis.setTimeout=(callback,delay,...args)=>{
      if (delay!==15000 || !hanging) return set(callback,delay,...args);
      return set(()=>{
        if (${phase==='orphan'}) {
          const [parent,descendant]=JSON.parse(readFileSync(${JSON.stringify(pidFile)},'utf8'));
          assert.throws(()=>process.kill(parent,0),{code:'ESRCH'});
          assert.doesNotThrow(()=>process.kill(descendant,0));
        }
        callback(...args);
      },1400);
    };
    ghHookGit((args, spawn) => {
      if(args[0]!=='update-ref' || ++refs!==${phase==='abort'?2:1}) return spawn();
      hanging=true;
      return spawn([${JSON.stringify(fixture)},${JSON.stringify(pidFile)},${JSON.stringify(phase)},${JSON.stringify(lock)},${JSON.stringify(headLock)}],process.execPath);
    });
  `);
  const started=Date.now();
  const result=spawnSync(process.execPath,['--import',pathToFileURL(preload).href,...f.cliArgs('dev-ff','W1')],
    { env:f.env,encoding:'utf8',windowsHide:true,timeout:10_000 });
  assert.ok(Date.now()-started<10_000,String(result.error));
  const pids:number[]=JSON.parse(read(pidFile));
  const alive=(pid:number)=>{try{process.kill(pid,0);return true;}catch{return false;}};
  try {
    for(let i=0;i<40 && pids.some(alive);i++) await new Promise(r=>setTimeout(r,25));
    assert.equal(pids.some(alive),false,'超时 Git 或其后代仍存活');
    assert.equal(result.status,1,result.stderr);
    assert.match(result.stderr,new RegExp('git update-ref '+(phase==='abort'?'abort':'prepare')+' 超时'));
    assert.doesNotMatch(result.stderr,/未确认进程树已终止/);
    assert.equal(f.flow().stage,phase==='abort'?'done':phase==='orphan'?'ready_to_ff':'paused');
    assert.equal(existsSync(lock),phase==='orphan');
    assert.equal(existsSync(headLock),phase==='orphan');
    const countIntents=()=>f.db.prepare('SELECT count(*) n FROM dev_ff_intents').get()?.n;
    assert.equal(countIntents(),phase==='orphan'?1:0);
    if(phase==='orphan') {
      assert.match(result.stderr,/未确认目标引用和 HEAD 锁已清除/);
      const intent=f.db.prepare('SELECT dispatch_id FROM dev_ff_intents').get()!;
      f.db.exec('UPDATE dev_ff_intents SET lease_until=0');
      f.fails(/快进恢复未确认目标引用和 HEAD 锁已清除/,'dev-ff','W1');
      assert.equal(countIntents(),1);
      assert.ok([lock,headLock].every(existsSync));
      assert.equal(f.db.prepare('SELECT status FROM dev_dispatches WHERE id=?').get(intent.dispatch_id!)?.status,'running');
      f.db.exec('UPDATE dev_ff_intents SET lease_until=0');
      for (const path of [lock,headLock]) rmSync(path);
      assert.equal(f.json('dev-ff','W1').stage,'done');
      assert.equal(countIntents(),0);
    }
    assert.equal(f.git('rev-parse','main'),phase==='prepare'?f.baseline:sha);
    if(phase==='abort') {
      assert.equal(f.git('status','--porcelain'),'');
      const completed=devWhy(f.db,'W1').at(-1)!;
      assert.equal(completed.kind,'fast_forwarded');
      const notice=()=>f.db.prepare('SELECT status FROM outbox WHERE event_key=?').get(`dev-W1-${completed.seq}`)?.status;
      assert.equal(notice(),'pending');
      new ChannelRegistry([new OrcaLocal(f.root)]).flush(f.db,Date.now);
      assert.equal(notice(),'delivered');
    }
  } finally {
    for (const pid of pids.filter(alive)) process.kill(pid);
  }
});

test('Git 同步持有 HEAD 和目标引用锁，保留并发创建的未跟踪文件', async t => {
  const f = devRig(t);
  f.git('switch','candidate');
  const untracked = join(f.repo,'new.txt');
  writeFileSync(untracked,'candidate\n');
  f.git('add','new.txt');
  f.git('commit','-m','记录候选文件');
  const sha = f.git('rev-parse','HEAD');
  f.git('switch','main');
  f.git('branch','other',sha);
  f.create('--skip-research','--exempt-review');
  f.settle(f.start('implement').dispatch_id,'--commit',sha);
  const update = gatedProcess(f.root, 'before-read-tree', `
    ${gitSpawnHook}
    ghHookGit((args, spawn) => {
      if (args[0]==='read-tree') ghGate();
      return spawn();
    });`, f.cliArgs('dev-ff','W1'), f.env);
  try {
    await update.ready();
    const options = {cwd:f.repo,env:f.env,encoding:'utf8' as const,windowsHide:true};
    assert.match(spawnSync('git',['symbolic-ref','HEAD','refs/heads/other'],options).stderr,/cannot lock ref 'HEAD'/);
    assert.match(spawnSync('git',['update-ref','refs/heads/main',f.baseline],options).stderr,/cannot lock ref 'refs\/heads\/main'/);
    writeFileSync(untracked,'external\n');
    update.release();
    await update.expectExit(1,/git read-tree 失败.*would be overwritten/);
  } finally { await update.stop(); }
  assert.equal(read(untracked),'external\n');
  assert.equal(f.git('symbolic-ref','HEAD'),'refs/heads/main');
  assert.equal(f.flow().stage,'paused');
});

test('祖先核验后目标分支退回基线，正常快进和幂等补记都拒绝结案', async t => {
  for (const alreadyAtCandidate of [false,true]) {
    const f = devRig(t);
    const sha = f.candidate();
    f.create('--skip-research','--exempt-review');
    f.settle(f.start('implement').dispatch_id,'--commit',sha);
    if (alreadyAtCandidate) f.git('reset','--hard',sha);
    const raced = gatedProcess(f.root, 'rewind-before-done', `
      ${gitSpawnHook}
      let gated = false;
      ghHookGit((args, spawn) => {
        const result = spawn();
        if (!gated && args[0]===${JSON.stringify(alreadyAtCandidate ? 'merge-base' : 'update-ref')}) {
          gated = true;
          result.on('close',code=>{if(code===0) ghGate();});
        }
        return result;
      });`, f.cliArgs('dev-ff','W1'), f.env);
    try {
      await raced.ready();
      assert.equal(f.git('rev-parse','refs/heads/main'),sha);
      f.git('reset','--hard',f.baseline);
      raced.release();
      await raced.expectExit(1,/结案前目标分支引用已偏离候选 SHA/);
    } finally { await raced.stop(); }
    assert.equal(f.flow().stage,'paused');
    assert.equal(devWhy(f.db,'W1').at(-1)?.kind,'paused');
    assert.equal(devWhy(f.db,'W1').some(event=>event.kind==='fast_forwarded'),false);
  }
});

test('快进成功结算写库时持有目标引用锁，阻止并发回退', async t => {
  const f = devRig(t);
  const sha = f.candidate(), ref = 'refs/heads/main';
  f.create('--skip-research','--exempt-review');
  f.settle(f.start('implement').dispatch_id,'--commit',sha);
  const attempts: {status: number | null; stderr: string}[] = [];
  f.db.function('try_rewind', () => {
    attempts.push(spawnSync('git',['update-ref',ref,f.baseline,sha],
      {cwd:f.repo,env:f.env,encoding:'utf8',windowsHide:true,timeout:5000}));
    return null;
  });
  f.db.exec(`CREATE TEMP TRIGGER try_rewind_on_settlement BEFORE INSERT ON dev_events WHEN NEW.kind='fast_forwarded'
    BEGIN
      SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM dev_ff_intents WHERE workflow_id=NEW.workflow_id)
        THEN RAISE(ABORT,'fixture intent cleared while ref locks were held') END;
      SELECT try_rewind();
    END`);
  assert.equal((await fastForwardWorkflow(f.db,f.c,'W1')).stage,'done');
  assert.equal(attempts.length,1);
  assert.equal(attempts[0]!.status,128,attempts[0]!.stderr);
  assert.match(attempts[0]!.stderr,/cannot lock ref 'refs\/heads\/main'/);
  assert.equal(f.git('rev-parse',ref),sha);
  const completed = devWhy(f.db,'W1').at(-1)!;
  assert.equal(completed.kind,'fast_forwarded');
  assert.equal(f.db.prepare('SELECT status FROM outbox WHERE event_key=?').get(`dev-W1-${completed.seq}`)?.status,'delivered');
  assert.equal(f.db.prepare('SELECT count(*) n FROM dev_ff_intents').get()?.n,0);
  f.db.prepare(`INSERT INTO dev_ff_intents(workflow_id,dispatch_id,baseline_sha,candidate_sha,repo_path,base_branch,owner,lease_until)
    VALUES(?,?,?,?,?,?,?,?)`).run('W1',completed.detail!.dispatch_id as number,f.baseline,sha,f.flow().repo_path,'main','fixture-owner',0);
  assert.equal(f.json('dev-ff','W1').stage,'done');
  assert.equal(f.db.prepare('SELECT count(*) n FROM dev_ff_intents').get()?.n,0);
  assert.equal(devWhy(f.db,'W1').at(-1)?.seq,completed.seq);
});

test('dev-ff 仓库丢失或 Git 元数据不可读时持久化暂停事件和通知', t => {
  for (const missingRepo of [true,false]) {
    const f = devRig(t);
    const sha = f.candidate();
    f.create('--skip-research','--exempt-review');
    f.settle(f.start('implement').dispatch_id,'--commit',sha);
    const from = missingRepo ? f.repo : join(f.repo,'.git');
    const moved = join(f.root,'moved');
    renameSync(from,moved);
    f.fails(/快进无法读取仓库或 Git 元数据/, 'dev-ff','W1');
    assert.equal(f.flow().stage,'paused');
    assert.match(String(f.flow().blocker_note),/快进无法读取仓库或 Git 元数据/);
    const paused = devWhy(f.db,'W1').at(-1)!;
    assert.equal(paused.kind,'paused');
    const notice = f.db.prepare('SELECT event_key,message FROM outbox WHERE channel=?').get('orca-local')!;
    assert.equal(notice.event_key,`dev-W1-${paused.seq}`);
    assert.match(String(notice.message),/paused[\s\S]*快进无法读取仓库或 Git 元数据/);
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM dev_ff_intents').get()?.n,0);
    renameSync(moved,from);
    assert.equal(f.json('dev-ff','W1').stage,'done');
  }
});

test('真实 Git 分支重置到较旧候选时拒绝补记快进', t => {
  const f = devRig(t);
  const older = f.commit();
  const baseline = f.commit();
  f.create('--skip-research','--exempt-review');
  f.settle(f.start('implement').dispatch_id, '--commit', older);
  f.git('reset','--hard',older);
  f.fails(/快进补记拒绝.*祖先/, 'dev-ff','W1');
  assert.deepEqual([f.flow().stage, f.flow().baseline_sha, f.git('rev-parse','HEAD')], ['paused',baseline,older]);
  assert.match(String(f.flow().blocker_note), /基线 SHA 是候选 SHA 的祖先/);
  assert.equal(devWhy(f.db,'W1').some(event => event.kind === 'fast_forwarded'), false);
});

test('工单状态、结算事件和配置通道的通知原子提交', t => {
  const f = devRig(t);
  f.create();
  f.start('research');
  f.c.outbox.active_channels = ['absent','orca-local'];
  writeFileSync(f.p,JSON.stringify(f.c));
  const before = devWhy(f.db,'W1');
  f.db.exec(`CREATE TRIGGER reject_notice BEFORE INSERT ON outbox WHEN NEW.channel='orca-local'
    BEGIN SELECT RAISE(ABORT,'fixture enqueue failure'); END`);
  f.fails(/fixture enqueue failure/,'dev-settle','1','--outcome','failed');
  assert.equal(f.flow().stage,'research');
  assert.equal(f.db.prepare('SELECT status FROM dev_dispatches WHERE id=1').get()?.status,'running');
  assert.deepEqual(devWhy(f.db,'W1'),before);
  assert.equal(f.db.prepare('SELECT count(*) n FROM outbox').get()?.n,0);
  f.db.exec('DROP TRIGGER reject_notice');
  f.json('dev-settle','1','--outcome','failed');
  assert.equal(f.flow().stage,'paused');
  const rows = f.json('list-outbox');
  assert.deepEqual(rows.map((row: {channel:string;status:string})=>[row.channel,row.status]),
    [['absent','pending'],['orca-local','delivered']]);
});

test('暂停恢复遵守调研门禁和两轮返修上限，新候选可恢复审查', t => {
  const f = devRig(t);
  f.create();
  const fail = (id: number) => f.json('dev-settle', String(id), '--outcome', 'failed', '--error', '执行失败');
  fail(f.start('research').dispatch_id);
  assert.equal(f.flow().stage, 'paused');
  f.fails(/调研成功/, 'dev-dispatch', 'W1', '--step', 'implement');
  f.settle(f.start('research').dispatch_id);
  f.settle(f.start('implement').dispatch_id, '--commit', f.candidate());
  fail(f.start('review').dispatch_id);
  f.fails(/已有审查或返修记录/, 'dev-dispatch', 'W1', '--step', 'implement');
  f.settle(f.start('review').dispatch_id, '--verdict', 'rejected');
  f.settle(f.start('rework').dispatch_id, '--commit', f.candidate());
  f.settle(f.start('review').dispatch_id, '--verdict', 'rejected');
  fail(f.start('rework').dispatch_id);
  assert.deepEqual([f.flow().stage, f.flow().rework_count, f.flow().review_verdict], ['paused', 2, 'rejected']);
  for (const [step,reason] of [['implement',/已有审查或返修记录/],['rework',/2 轮上限/],['review',/未审查的候选 SHA/]] as const)
    f.fails(reason, 'dev-dispatch', 'W1', '--step', step);
  assert.deepEqual([f.flow().stage, f.flow().rework_count], ['paused', 2]);
  assert.equal(f.json('dev-waive', 'W1', '--reason', '接受当前候选的影响').stage, 'ready_to_ff');
});

test('dev-events --follow 按 seq 增量打印过滤后的 JSONL', async t => {
  const f = devRig(t);
  f.create();
  f.create();
  const first = devWhy(f.db, 'W2')[0]!;
  const child = spawn(process.execPath, f.cliArgs('dev-events', '--workflow', 'W2', '--after', String(first.seq - 1), '--follow'),
    { env: f.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = once(child, 'close');
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const timeout = setTimeout(() => child.kill(), 10000);
  try {
    assert.deepEqual(JSON.parse((await lines.next()).value!), first);
    f.start('research');
    f.start('research', 'W2');
    const newer = devWhy(f.db, 'W2').slice(1);
    for (const row of newer) assert.deepEqual(JSON.parse((await lines.next()).value!), row);
  } finally {
    clearTimeout(timeout);
    child.kill();
    await closed;
  }
});

for(const takeover of [false,true]) test('旧初诊放弃发布和结算：'+(takeover?'新宿主已完成':'领取刚到期'),async t=>{
  const {c,db,root}=rig(t), other=openDb(c.state_db);
  const file=join(root,'memory/tasks/patrol-1.md');
  let now=Date.now(),published:string|undefined;
  const sample=async()=>project(fixture('unhealthy'),c.cred_proxy,now);
  try {
    await patrol(c,db,token,async()=>{
      const claimed=other.prepare('SELECT next_attempt,lease_owner,lease_until FROM events_inbox').get()!;
      assert.equal(claimed.next_attempt,now); assert.ok(claimed.lease_owner);
      now=Number(claimed.lease_until);
      if(takeover) {
        await patrol(c,other,token,async()=>({status:'completed',report:'接管实例结果'}),sample,()=>now);
        published=read(file);
      }
      return {status:'completed',report:'过期实例结果'};
    },sample,()=>now);
    assert.equal(db.prepare('SELECT ai_status FROM patrol_runs WHERE id=1').get()?.ai_status,takeover?'completed':'none');
    assert.equal(db.prepare('SELECT count(*) n FROM events_inbox').get()?.n,takeover?0:1);
    assert.equal(db.prepare('SELECT count(*) n FROM outbox').get()?.n,takeover?1:0);
    if(takeover) {assert.match(read(file),/接管实例结果/);assert.equal(read(file),published);}
    else assert.equal(existsSync(file),false);
  } finally {other.close();}
});

test('原有 SQLite 定时、异常待办、审批和只读派单记录增量迁移',t=>{
  const f=devRig(t),{db,c}=f;
  f.create('--skip-research');
  const sha=f.candidate();
  f.settle(f.start('implement').dispatch_id,'--commit',sha);
  const review=f.start('review');
  f.settle(review.dispatch_id,'--verdict','approved');
  f.json('dev-waive','W1','--reason','旧库裁决');
  db.exec(`DROP TABLE events_inbox;
    DROP INDEX patrol_occurrence;
    ALTER TABLE patrol_runs DROP COLUMN occurrence_id;
    CREATE TABLE events_inbox(anomaly_fingerprint TEXT PRIMARY KEY,run_id INTEGER NOT NULL REFERENCES patrol_runs(id),next_attempt INTEGER NOT NULL);
    INSERT INTO patrol_runs(id,sampled_at,status,summary,baseline,anomaly_fingerprint) VALUES(1,25,'anomaly','legacy','{}','old-fp');
    INSERT INTO events_inbox VALUES('old-fp',1,100);
    DELETE FROM timers WHERE name='nightly_dreaming';
    UPDATE timers SET next_run=200;
    UPDATE dev_workflows SET reviewed_sha=NULL;
    ALTER TABLE dev_dispatches DROP COLUMN read_only_enforcement;`);
  for(const field of ['kind','catchup_policy','last_run_at','last_status','last_error','last_occurrence_id','last_diagnosis_model'])
    db.exec(`ALTER TABLE timers DROP COLUMN ${field}`);
  for(const field of ['require_verify','verified_evidence','approved_by','waived_by']) db.exec(`ALTER TABLE dev_workflows DROP COLUMN ${field}`);
  assert.equal(f.json('dev-status','--json')[0].next_action,'执行 dev-ff');
  for(let i=0;i<2;i++) {
    const migrated=openDb(c.state_db);
    try {
      assert.deepEqual({...migrated.prepare('SELECT * FROM events_inbox').get()},
        {occurrence_id:'legacy-patrol:1:old-fp',anomaly_fingerprint:'old-fp',run_id:1,next_attempt:100,lease_owner:null,lease_until:null});
      const timers=migrated.prepare('SELECT name,kind,next_run,last_occurrence_id FROM timers ORDER BY name').all().map(row=>({...row}));
      assert.deepEqual(timers,[{name:'default_target',kind:'patrol',next_run:200,last_occurrence_id:'legacy-patrol:1'},
        {name:'nightly_dreaming',kind:'dreaming',next_run:0,last_occurrence_id:null}]);
      const w=migrated.prepare('SELECT require_verify,verified_evidence,reviewed_sha FROM dev_workflows').get()!;
      assert.deepEqual({...w},{require_verify:0,verified_evidence:null,reviewed_sha:sha});
      assert.equal(migrated.prepare('SELECT read_only_enforcement FROM dev_dispatches WHERE id=?').get(review.dispatch_id)?.read_only_enforcement,'orca_task_intent');
      assert.deepEqual(migrated.prepare('PRAGMA foreign_key_check').all(),[]);
    } finally { migrated.close(); }
  }
  assert.equal(f.json('dev-ff','W1').stage,'done');
});

test('夜间复盘按成功 occurrence 计数，兼容旧采样完成记录',async t=>{
  const {c,db,p,root}=rig(t);
  const status=()=>{
    const result=spawnSync(process.execPath,[join(ROOT,'dist/control-plane/cli.js'),'status','--config',p],
      {encoding:'utf8',env:cleanEnv()});
    passed(result);
    return JSON.parse(result.stdout).定时器.find(row=>row.name===c.patrol.target_name).last_diagnosis_model;
  };
  let now=Date.parse('2026-12-04T18:00:00Z');
  const legacyCompletedAt=now-86_400_000;
  db.exec(`DROP TABLE events_inbox;
    DROP TABLE patrol_diagnoses;
    DROP INDEX patrol_occurrence;
    ALTER TABLE patrol_runs DROP COLUMN occurrence_id;
    CREATE TABLE events_inbox(anomaly_fingerprint TEXT PRIMARY KEY,run_id INTEGER NOT NULL REFERENCES patrol_runs(id),next_attempt INTEGER NOT NULL);
    INSERT INTO patrol_runs(id,sampled_at,status,summary,baseline,anomaly_fingerprint,ai_status,completed_at)
      VALUES(1,${now-75},'anomaly','legacy','{}','first','none',NULL),
            (2,${legacyCompletedAt},'anomaly','legacy completed','{}','old','completed',${legacyCompletedAt});
    INSERT INTO events_inbox VALUES('first',1,${now}),('second',1,${now})`);
  const migrated=openDb(c.state_db);
  const events=()=>migrated.prepare('SELECT occurrence_id,run_id,next_attempt,lease_owner FROM events_inbox ORDER BY occurrence_id').all().map(row=>({...row}));
  const first='legacy-patrol:1:first', second='legacy-patrol:1:second';
  const run=(expected:string, completed:boolean)=>patrol(c,migrated,token,async()=>{
    assert.deepEqual(events().filter(row=>row.lease_owner).map(row=>row.occurrence_id),[expected]);
    return completed?{status:'completed',model:expected===first?'first-model':'second-model',report:expected}:{status:'attempted_failed',reason:'runner_failed'};
  },async()=>project(fixture('healthy'),c.cred_proxy,now),()=>now);
  try {
    assert.match(read(dream(c,now,migrated)),/后台初诊 1 次。/);
    assert.deepEqual(events().map(({occurrence_id,run_id})=>[occurrence_id,run_id]),[[first,1],[second,1]]);
    assert.deepEqual(migrated.prepare('PRAGMA foreign_key_check').all(),[]);
    await run(first,false);
    assert.deepEqual(events().map(({next_attempt,lease_owner})=>[next_attempt,lease_owner]),[[now+60_000,null],[now,null]]);
    await run(second,true);
    assert.deepEqual(events().map(row=>row.occurrence_id),[first]);
    assert.equal(migrated.prepare('SELECT ai_status FROM patrol_runs WHERE id=1').get()?.ai_status,'attempted_failed');
    assert.equal(status(),'second-model');
    now+=60_000;
    await run(first,true);
    assert.deepEqual(events(),[]);
    assert.equal(migrated.prepare('SELECT ai_status FROM patrol_runs WHERE id=1').get()?.ai_status,'completed');
    assert.deepEqual(migrated.prepare('SELECT occurrence_id FROM patrol_diagnoses ORDER BY occurrence_id').all().map(row=>row.occurrence_id),[first,second]);
    assert.equal(status(),'first-model');
    assert.match(read(dream(c,now,migrated)),/后台初诊 3 次。/);
    const reports=readdirSync(join(root,'memory/tasks')).map(file=>read(join(root,'memory/tasks',file)));
    assert.equal(reports.length,2);
    for(const occurrence of [first,second]) {
      assert.ok(reports.some(report=>report.endsWith(occurrence+'\n')));
      assert.ok(migrated.prepare('SELECT 1 FROM outbox WHERE event_key=?').get(occurrence+'-completed'));
    }
  } finally { migrated.close(); }
});

test('定时巡检推进和事件原子提交，同 occurrence 重放幂等',async t=>{
  const {c,db}=rig(t);
  const now=Date.parse('2026-12-01T12:00:00Z'),due=now-120_000;
  db.prepare("UPDATE timers SET next_run=? WHERE name='default_target'").run(due);
  db.exec("CREATE TRIGGER reject_event BEFORE INSERT ON events_inbox BEGIN SELECT RAISE(ABORT,'fixture rollback'); END");
  let calls=0,samples=0;
  const run=()=>patrol(c,db,token,async()=>{calls++;return {status:'not_started',reason:'lock_busy'};},
    async()=>{samples++;return project(fixture('unhealthy'),c.cred_proxy,now);},()=>now,due);
  await assert.rejects(run(),/fixture rollback/);
  assert.equal(db.prepare('SELECT count(*) n FROM patrol_runs').get()?.n,0);
  assert.equal(db.prepare("SELECT next_run FROM timers WHERE name='default_target'").get()?.next_run,due);
  db.exec('DROP TRIGGER reject_event');
  assert.equal(await run(),1); assert.equal(await run(),1);
  assert.equal(samples,2); assert.equal(calls,1);
  const event=db.prepare('SELECT * FROM events_inbox').get()!, timer=db.prepare("SELECT * FROM timers WHERE name='default_target'").get()!;
  assert.deepEqual([timer.last_occurrence_id,timer.last_run_at,timer.last_status,timer.next_run],
    [`default_target:${due}`,now,'anomaly',now+c.patrol.interval_sec*1000]);
  assert.deepEqual([event.occurrence_id,event.next_attempt,event.lease_owner,event.lease_until],
    [timer.last_occurrence_id,now+60_000,null,null]);
  assert.notEqual(event.occurrence_id,event.anomaly_fingerprint);
  assert.equal(db.prepare('SELECT count(*) n FROM patrol_runs').get()?.n,1);
});

test('替换为同一租期的新持有者后，旧持有者不能写回异常初诊',async t=>{
  const {c,db,root}=rig(t),other=openDb(c.state_db),now=Date.now();
  try {
    await patrol(c,db,token,async()=>{
      const event=other.prepare('SELECT * FROM events_inbox').get()!;
      other.prepare('UPDATE events_inbox SET lease_owner=? WHERE occurrence_id=?').run('replacement',event.occurrence_id!);
      return {status:'completed',report:'应该被拒绝的旧结果'};
    },async()=>project(fixture('unhealthy'),c.cred_proxy,now),()=>now);
    assert.equal(db.prepare('SELECT lease_owner FROM events_inbox').get()?.lease_owner,'replacement');
    assert.equal(db.prepare('SELECT ai_status FROM patrol_runs').get()?.ai_status,'none');
    assert.equal(db.prepare('SELECT count(*) n FROM outbox').get()?.n,0);
    assert.equal(existsSync(join(root,'memory/tasks/patrol-1.md')),false);
  } finally { other.close(); }
});

test('定时巡检 skip 原子跳过完整过期周期，未过期槽位仍采样',async t=>{
  const {c,db}=rig(t), other=openDb(c.state_db);
  c.patrol.interval_sec=20;
  const due=Date.parse('2026-12-01T12:00:00Z');
  let now=due+20_000, samples=0;
  db.prepare("UPDATE timers SET catchup_policy='skip',next_run=? WHERE name='default_target'").run(due);
  const run=(connection:DatabaseSync, slot:number)=>patrol(c,connection,token,async()=>assert.fail('意外初诊'),
    async()=>{ samples++; return project(fixture('healthy'),c.cred_proxy,now); },()=>now,slot);
  try {
    assert.deepEqual(await Promise.all([run(db,due),run(other,due)]),[0,0]);
    assert.equal(samples,0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM patrol_runs').get()?.n,0);
    const row=db.prepare("SELECT * FROM timers WHERE name='default_target'").get()!;
    assert.deepEqual([row.last_status,row.last_run_at,row.last_occurrence_id,row.next_run],['skipped',now,`default_target:${due}`,due+40_000]);
    now=due+59_999;
    assert.equal(await run(db,due+40_000),0);
    assert.equal(samples,1);
    assert.equal(db.prepare("SELECT last_status FROM timers WHERE name='default_target'").get()?.last_status,'healthy');
  } finally { other.close(); }
});

test('巡检代理采样失败至少退避 60 秒，恢复后按配置周期',async t=>{
  const {c,db}=rig(t);
  c.patrol.wake_ai_on_anomaly=false;
  let now=Date.parse('2026-12-01T12:00:00Z');
  const timer=()=>db.prepare("SELECT next_run,last_status,last_error FROM timers WHERE name='default_target'").get()!;
  for(const interval of [10,90]) {
    c.patrol.interval_sec=interval;
    const run=(sample:Parameters<typeof patrol>[4])=>patrol(c,db,token,async()=>assert.fail('意外初诊'),sample,()=>now,Number(timer().next_run));
    assert.equal(await run(async()=>{ throw Error('fixture proxy unavailable'); }),1);
    assert.deepEqual({...timer()},{next_run:now+Math.max(interval*1000,60_000),last_status:'anomaly',last_error:'proxy_unavailable'});
    now=Number(timer().next_run);
    assert.equal(await run(async()=>project(fixture('healthy'),c.cred_proxy,now)),0);
    assert.deepEqual({...timer()},{next_run:now+interval*1000,last_status:'healthy',last_error:null});
    now=Number(timer().next_run);
  }
});

test('夜间复盘跨日合并至最近窗口，数据库去重并记录失败退避和跳过',t=>{
  const {c,db,root,p}=rig(t),at=(s:string)=>Date.parse(`2026-12-${s}:00Z`);
  const run=(now:number)=>runDueDream(c,db,()=>now);
  assert.equal(run(at('01T10:00')).next,at('01T18:00'));
  const drafts=join(root,'memory/dreaming-drafts'),recent=join(drafts,'2026-12-02.md');
  mkdirSync(drafts); writeFileSync(recent,'旧文件占位');
  const missed=run(at('03T10:00'));
  assert.deepEqual(missed,{next:at('03T18:00'),status:'completed',occurrence:`nightly_dreaming:${at('02T18:00')}`});
  assert.match(read(recent),/2026-12-01T18:00:00.*2026-12-03T10:00:00/);
  assert.equal(existsSync(join(drafts,'2026-12-01.md')),false);
  rmSync(recent);
  assert.equal(run(at('03T10:01')).status,undefined);
  assert.equal(existsSync(recent),false);
  const blocked=join(drafts,'2026-12-03.md'); mkdirSync(blocked);
  const failureTime=at('03T18:00');
  let calls=0;
  const failed=runDueDream(c,db,()=>failureTime+(calls++===0?0:2000));
  assert.equal(failed.status,'failed');
  assert.equal(db.prepare("SELECT last_error FROM timers WHERE name='nightly_dreaming'").get()?.last_error,'io_error');
  rmSync(blocked,{recursive:true});
  assert.equal(run(failureTime+61_999).status,undefined);
  assert.equal(run(failureTime+62_000).status,'completed');
  db.exec("UPDATE timers SET catchup_policy='skip' WHERE name='nightly_dreaming'");
  assert.equal(run(at('06T10:00')).status,'skipped');
  assert.equal(existsSync(join(drafts,'2026-12-05.md')),false);
  const cli=spawnSync(process.execPath,[join(ROOT,'dist/control-plane/cli.js'),'status','--config',p],{encoding:'utf8'});
  passed(cli);
  const timers=JSON.parse(cli.stdout).定时器;
  assert.deepEqual(timers.map(row=>[row.name,row.last_status,row.next_run_utc]),[
    ['default_target',null,null],['nightly_dreaming','skipped','2026-12-06T18:00:00.000Z']
  ]);
});

test('夜间复盘 skip 跨日仍重试同一失败 occurrence',t=>{
  const {c,db,root}=rig(t), due=Date.parse('2026-12-01T18:00:00Z');
  const drafts=join(root,'memory/dreaming-drafts'), blocked=join(drafts,'2026-12-01.md');
  mkdirSync(blocked,{recursive:true});
  db.prepare("UPDATE timers SET catchup_policy='skip',next_run=? WHERE name='nightly_dreaming'").run(due);
  const run=(now:number)=>runDueDream(c,db,()=>now);
  const attempted=due+5*3600_000+59*60_000+45_000;
  const occurrence=`nightly_dreaming:${due}`;
  assert.deepEqual(run(attempted),{next:attempted+60_000,status:'failed',occurrence});
  rmSync(blocked,{recursive:true});
  assert.deepEqual(run(attempted+59_999),{next:attempted+60_000});
  const recovered=due+2*86_400_000-3600_000;
  assert.deepEqual(run(recovered),{next:due+86_400_000,status:'completed',occurrence});
  assert.match(read(blocked),/2026-11-30T18:00:00.*2026-12-01T23:59:45/);
  assert.deepEqual(run(recovered),{next:due+2*86_400_000,status:'skipped',occurrence:`nightly_dreaming:${due+86_400_000}`});
  assert.equal(existsSync(join(drafts,'2026-12-02.md')),false);
});

function dreamingNote(root: string, name: string, content: string, ms: number) {
  const path=join(root,'memory/user-notes',name);
  writeFileSync(path,content);
  utimesSync(path,ms/1000,ms/1000);
  return path;
}

test('P2 旧采样原完成先迁移固化，另一指纹重试失败再成功后独立计数为 2',async t=>{
  const {c,db}=rig(t);
  const now=Date.parse('2026-12-04T18:00:00Z'), completed=now-25_000;
  db.exec(`DROP TABLE patrol_legacy_completions;
    DROP TABLE patrol_diagnoses;
    DROP TABLE events_inbox;
    DROP INDEX patrol_occurrence;
    ALTER TABLE patrol_runs DROP COLUMN occurrence_id;
    CREATE TABLE events_inbox(anomaly_fingerprint TEXT PRIMARY KEY,run_id INTEGER NOT NULL REFERENCES patrol_runs(id),next_attempt INTEGER NOT NULL);
    CREATE TABLE patrol_diagnoses(occurrence_id TEXT PRIMARY KEY NOT NULL,anomaly_fingerprint TEXT NOT NULL,
      completed_at INTEGER NOT NULL,model TEXT NOT NULL,read_only_enforcement TEXT);
    INSERT INTO patrol_runs (id,sampled_at,status,summary,baseline,anomaly_fingerprint,ai_status,completed_at)
      VALUES(1,${now-90_000},'anomaly','旧完成证据','{}','original-fp','completed',${completed}),
        (2,0,'anomaly','已有回执','{}','prev-fp','completed',0);
    INSERT INTO patrol_diagnoses VALUES('legacy-patrol:2:prev-fp','prev-fp',0,'fixture-model',NULL);
    INSERT INTO events_inbox VALUES('retry-fp',1,${now})`);
  // A read-only consumer can still open the old schema without creating P2 tables or applying P1 migration.
  db.exec('DROP TABLE dreaming_evidence_seen; DROP TABLE memory_rules; DROP TABLE dreaming_runs');
  const ro=openDb(c.state_db,true);
  try {
    assert.deepEqual(loadApprovedKnowledge(ro),{context:'',versions:[]});
    assert.equal(ro.prepare("SELECT 1 FROM sqlite_schema WHERE name='patrol_legacy_completions'").get(),undefined);
  } finally { ro.close(); }
  const migrated=openDb(c.state_db);
  try {
    const history=()=>migrated.prepare('SELECT completed_at,anomaly_fingerprint FROM patrol_legacy_completions WHERE run_id=1').get();
    assert.deepEqual({...history()},{completed_at:completed,anomaly_fingerprint:'original-fp'});
    assert.equal(migrated.prepare('SELECT count(*) AS n FROM patrol_legacy_completions').get()?.n,1);
    migrated.prepare("UPDATE patrol_runs SET anomaly_fingerprint='retry-fp' WHERE id=1").run();
    const retry=(at:number,success:boolean)=>patrol(c,migrated,token,async()=>success ?
      {status:'completed',model:'fixture-model',report:'重试成功'} : {status:'attempted_failed',reason:'runner_failed'},
      async()=>project(fixture('healthy'),c.cred_proxy,at),()=>at);
    assert.equal(runDream(c,migrated,now).stats?.diagnoses,1);
    await retry(now+1,false);
    assert.equal(migrated.prepare('SELECT completed_at FROM patrol_runs WHERE id=1').get()?.completed_at,null);
    assert.equal(runDream(c,migrated,now+1).stats?.diagnoses,1);
    await retry(now+60_001,true);
    assert.equal(migrated.prepare('SELECT completed_at FROM patrol_runs WHERE id=1').get()?.completed_at,now+60_001);
    openDb(c.state_db).close();
    assert.deepEqual({...history()},{completed_at:completed,anomaly_fingerprint:'original-fp'});
    assert.equal(migrated.prepare('SELECT occurrence_id FROM patrol_diagnoses WHERE completed_at=?').get(now+60_001)?.occurrence_id,
      'legacy-patrol:1:retry-fp');
    assert.equal(runDream(c,migrated,now+60_001).stats?.diagnoses,2);
  } finally { migrated.close(); }
});

test('P2 用完成和更新时间捕获晚完成初诊、旧工单和结算事件',t=>{
  const {c,db,root}=rig(t);
  const now=Date.parse('2026-12-04T18:00:00Z'), old=now-2*86_400_000, late=now+60_000;
  db.prepare(`INSERT INTO patrol_runs(id,sampled_at,status,summary,baseline,anomaly_fingerprint,occurrence_id)
    VALUES(1,?,'anomaly','晚完成异常','{}','late-fp','late-sample')`).run(old);
  db.prepare(`INSERT INTO dev_workflows(id,title,repo_path,base_branch,baseline_sha,scene,dont_do,stage,
    last_progress_at,last_progress,created_at,updated_at) VALUES('W1','fixture','','main','','','','review',?,'',?,?)`).run(old,old,old);
  assert.equal(runDream(c,db,now).stats?.new_evidence,0);
  db.prepare(`INSERT INTO patrol_diagnoses(occurrence_id,anomaly_fingerprint,completed_at,model,summary)
    VALUES('late-sample','late-fp',?,'fixture-model','晚完成异常')`).run(late);
  db.prepare("UPDATE dev_workflows SET stage='paused',blocker_note='缺少结算回执',updated_at=? WHERE id='W1'").run(late);
  db.prepare("INSERT INTO dev_events(workflow_id,at,kind,to_stage,reason) VALUES('W1',?,'settled','paused','缺少结算回执')").run(late);
  db.prepare("INSERT INTO dev_events(workflow_id,at,kind,to_stage,reason) VALUES('W1',?,'waived','review','按原候选补验')").run(late);
  const result=runDream(c,db,late);
  assert.equal(result.window_start,now-5*60_000);
  assert.equal(result.watermark_at,late);
  assert.deepEqual(result.stats,{patrols:0,anomalies:0,diagnoses:1,diagnosis_retries:0,notifications:[],
    workflows:1,workflow_events:2,new_evidence:4,drafts:3});
  assert.deepEqual(listRules(db).map(r=>[r.rule_key,r.source_refs]),[
    ['dev:W1:blocker',['dev_workflows#W1','dev_events#1']],
    ['dev:W1:waiver',['dev_events#2']],
    ['patrol:late-fp',['patrol_diagnoses#late-sample']]
  ]);
  assert.match(read(join(root,result.draft_path)),/完成时间水位：2026-12-04T18:01:00/);
});

test('P2 回看跨日和笔记仅更新时间时去重，保留证据出处并排除 README',t=>{
  const {c,db,root}=rig(t);
  const now=Date.parse('2026-12-04T23:59:00Z');
  const note=dreamingNote(root,'handoff.md','经人工验证的交接说明',now-1000);
  dreamingNote(root,'README.md','不可当证据',now-1000);
  const first=runDream(c,db,now);
  assert.equal(first.stats?.drafts,1);
  const evidence=listRules(db)[0]!;
  assert.deepEqual(evidence.source_refs,['memory/user-notes/handoff.md#sha256='+createHash('sha256').update(evidence.content).digest('hex')]);
  utimesSync(note,(now+1000)/1000,(now+1000)/1000);
  const second=runDream(c,db,now+120_000);
  assert.equal(second.stats?.new_evidence,0);
  assert.equal(second.stats?.drafts,0);
  assert.equal(listRules(db).length,1);
  assert.match(read(join(root,first.draft_path)),/经人工验证的交接说明/);
  assert.doesNotMatch(read(join(root,second.draft_path)),/经人工验证的交接说明|不可当证据/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM dreaming_evidence_seen').get()?.n,1);
});

test('P2 慢笔记读取期间第二连接可写入巡检审计',async t=>{
  const {db,p,root}=rig(t), due=Date.parse('2026-12-04T18:00:00Z');
  const note=dreamingNote(root,'slow.md','慢读取笔记',due-1000);
  db.exec('PRAGMA busy_timeout=20');
  const child=gatedProcess(root,'slow-note',`
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const read=fs.readFileSync;
    fs.readFileSync=(path,...args)=>{
      if (path===${JSON.stringify(note)}) ghGate();
      return read(path,...args);
    };
    syncBuiltinESMExports();`,['--input-type=module','--eval',`
    import { config } from ${JSON.stringify(pathToFileURL(join(ROOT,'dist/control-plane/config.js')).href)};
    import { dream } from ${JSON.stringify(pathToFileURL(join(ROOT,'dist/prechecks/nightly-dreaming.js')).href)};
    dream(config(${JSON.stringify(p)}),${due});`]);
  try {
    await child.ready();
    assert.equal(db.prepare("INSERT INTO audit_log(created_at,caller,action,result) VALUES(?,'patrol','runner_failed',1)")
      .run(due-500).changes,1);
    child.release();
    await child.expectExit(0);
    const draft=read(join(root,'memory/dreaming-drafts/2026-12-04.md'));
    assert.match(draft,/慢读取笔记/);
    assert.match(draft,/初诊未完成或等待重试记录 1 条/);
    assert.equal(listRules(db)[0]?.source_refs[0],
      'memory/user-notes/slow.md#sha256='+createHash('sha256').update('慢读取笔记').digest('hex'));
  } finally { await child.stop(); }
});

test('P2 首次提交失败不发布未提交规则 ID，后续规则复用 ID 无旧审批指令',t=>{
  const {c,db,root}=rig(t), now=Date.parse('2026-12-04T18:00:00Z');
  const dir=join(root,'memory/dreaming-drafts'), path=join(dir,'2026-12-04.md');
  mkdirSync(dir);
  writeFileSync(path,'原有草案');
  dreamingNote(root,'commit.md','未提交的内容',now-1000);
  // The insert succeeds and only the real SQLite COMMIT fails.
  db.exec(`CREATE TABLE reject_draft_commit (
    rule_id INTEGER REFERENCES memory_rules(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TRIGGER reject_draft_commit AFTER INSERT ON memory_rules BEGIN
      INSERT INTO reject_draft_commit VALUES(-1);
    END`);
  assert.throws(()=>runDream(c,db,now),/FOREIGN KEY constraint failed/);
  assert.equal(db.isTransaction,false);
  assert.equal(read(path),'原有草案');
  assert.deepEqual(readdirSync(dir),['2026-12-04.md']);
  assert.equal(listRules(db).length,0);
  assert.throws(()=>reviewRule(db,{action:'approve',id:1}),/规则版本不存在/);
  db.exec('DROP TRIGGER reject_draft_commit');
  const tomorrow=now+86_400_000;
  dreamingNote(root,'commit.md','次日新规则',tomorrow-1000);
  const next=runDream(c,db,tomorrow);
  assert.equal(read(path),'原有草案');
  assert.match(read(join(root,next.draft_path)),/次日新规则/);
  assert.doesNotMatch(read(path),/dream-approve 1|未提交的内容/);
  assert.deepEqual(listRules(db).map(row=>[row.id,row.content]),[[1,'次日新规则']]);
});

test('P2 发布失败保留证据与 ID，笔记改写后按原快照重试',t=>{
  const {c,db,root}=rig(t);
  const first=Date.parse('2026-12-03T18:00:00Z'), due=first+86_400_000;
  assert.equal(runDueDream(c,db,()=>first).status,'completed');
  dreamingNote(root,'retry.md','原窗口笔记 A',due-1000);
  const path=join(root,'memory/dreaming-drafts/2026-12-04.md');
  mkdirSync(path);
  assert.equal(runDueDream(c,db,()=>due).status,'failed');
  const get=()=>db.prepare("SELECT id,window_start,window_end,watermark_at,status,error_text FROM dreaming_runs WHERE occurrence_id=?")
    .get('nightly_dreaming:'+due);
  const failed=get()!;
  assert.deepEqual({...failed},{id:2,window_start:first-300_000,window_end:due,watermark_at:null,status:'failed',error_text:failed.error_text});
  assert.ok(failed.error_text);
  assert.equal(db.prepare('SELECT max(watermark_at) AS n FROM dreaming_runs').get()?.n,first);
  const [original]=listRules(db);
  assert.equal(original?.content,'原窗口笔记 A');
  assert.throws(()=>reviewRule(db,{action:'approve',id:original!.id}),/来源复盘尚未完成/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM dreaming_evidence_seen').get()?.n,1);
  const snapshot=()=>db.prepare('SELECT snapshot_json FROM dreaming_runs WHERE id=2').get()?.snapshot_json;
  const originalSnapshot=snapshot();
  assert.ok(originalSnapshot);
  assert.ok(readdirSync(join(root,'memory/dreaming-drafts')).every(name=>!name.endsWith('.tmp')));
  dreamingNote(root,'retry.md','窗口之后笔记 B',due+1000);
  rmSync(path,{recursive:true});
  assert.equal(runDueDream(c,db,()=>due+59_999).status,undefined);
  assert.equal(runDueDream(c,db,()=>due+60_000).status,'completed');
  assert.deepEqual({...get()},{...failed,watermark_at:due,status:'completed',error_text:null});
  assert.equal(snapshot(),originalSnapshot);
  assert.deepEqual(listRules(db),[original]);
  assert.match(read(path),/原窗口笔记 A/);
  assert.doesNotMatch(read(path),/窗口之后笔记 B/);
  assert.equal(reviewRule(db,{action:'approve',id:original!.id}).status,'approved');
});

test('P2 发布后结算提交失败，跨日恢复原定时窗口和已发布规则 ID',t=>{
  const {c,db,root}=rig(t), due=Date.parse('2026-12-04T18:00:00Z');
  const occurrence='nightly_dreaming:'+due;
  dreamingNote(root,'settlement.md','已提交的候选',due-1000);
  db.exec(`CREATE TABLE reject_settlement_commit (
    rule_id INTEGER REFERENCES memory_rules(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TRIGGER reject_settlement_commit AFTER UPDATE OF status ON dreaming_runs WHEN NEW.status='completed' BEGIN
      INSERT INTO reject_settlement_commit VALUES(-1);
    END`);
  assert.throws(()=>runDueDream(c,db,()=>due),/FOREIGN KEY constraint failed/);
  const path=join(root,'memory/dreaming-drafts/2026-12-04.md'), published=read(path);
  const [rule]=listRules(db);
  assert.match(published,new RegExp('dream-approve '+rule!.id));
  const pending=()=>db.prepare('SELECT status,watermark_at,snapshot_json FROM dreaming_runs WHERE occurrence_id=?').get(occurrence)!;
  assert.deepEqual([pending().status,pending().watermark_at],['running',null]);
  assert.ok(pending().snapshot_json);
  db.exec('DROP TRIGGER reject_settlement_commit');
  dreamingNote(root,'settlement.md','结算重试前的改写',due+60_000);
  assert.deepEqual(runDueDream(c,db,()=>due+86_400_000+1000),{next:due+86_400_000,status:'completed',occurrence});
  assert.deepEqual([pending().status,pending().watermark_at],['completed',due]);
  assert.equal(read(path),published);
  assert.deepEqual(listRules(db),[rule]);
});

test('P2 增量迁移快照列并合并旧版当天已完成窗口',t=>{
  const {c,db,root}=rig(t), due=Date.parse('2026-12-04T18:00:00Z');
  db.prepare(`INSERT INTO patrol_runs(sampled_at,status,summary,baseline,ai_status)
    VALUES(?,'anomaly','旧窗口异常','{}','attempted_failed')`).run(due-10*60_000);
  dreamingNote(root,'legacy.md','旧窗口候选',due-1000);
  const first=runDream(c,db,due);
  db.exec('ALTER TABLE dreaming_runs DROP COLUMN snapshot_json');
  const migrated=openDb(c.state_db);
  try {
    assert.equal(migrated.prepare('SELECT snapshot_json FROM dreaming_runs WHERE id=?').get(first.id)?.snapshot_json,null);
    const next=runDream(c,migrated,due+60_000);
    assert.equal(next.stats?.patrols,0);
    const draft=read(join(root,next.draft_path));
    assert.match(draft,/共 1 次（异常 1 次）/);
    assert.match(draft,/旧窗口异常（attempted_failed）/);
    assert.match(draft,/旧窗口候选/);
    assert.deepEqual(migrated.prepare('PRAGMA foreign_key_check').all(),[]);
  } finally { migrated.close(); }
});

test('P2 手工复盘拆窗后仍按指纹聚合两条异常且仅登记一次',t=>{
  const {c,db,root}=rig(t), due=Date.parse('2026-12-04T18:00:00Z');
  const add=db.prepare(`INSERT INTO patrol_runs(sampled_at,status,summary,baseline,anomaly_fingerprint)
    VALUES(?,'anomaly','同类异常','{}','cross-window')`);
  add.run(due-12*60_000);
  const manual=runDream(c,db,due-5*60_000);
  assert.deepEqual([manual.stats?.new_evidence,manual.stats?.drafts],[1,0]);
  add.run(due-60_000);
  assert.equal(runDueDream(c,db,()=>due).status,'completed');
  const [candidate]=listRules(db);
  assert.deepEqual([candidate?.rule_key,candidate?.evidence_ids],
    ['patrol:cross-window',['patrol_runs#1','patrol_runs#2']]);
  assert.deepEqual(db.prepare('SELECT evidence_id,first_run_id FROM dreaming_evidence_seen ORDER BY evidence_id').all().map(Object.values),
    [['patrol_runs#1',1],['patrol_runs#2',2]]);
  assert.match(read(join(root,manual.draft_path)),/共 2 次（异常 2 次）/);
  assert.equal(runDream(c,db,due+60_000).stats?.new_evidence,0);
  assert.equal(listRules(db).length,1);
});

test('P2 旧定时窗口重试保持同日最大水位并按 ID 合并候选和统计',t=>{
  const {c,db,root}=rig(t), due=Date.parse('2026-12-04T18:00:00Z');
  const path=join(root,'memory/dreaming-drafts/2026-12-04.md');
  const add=db.prepare("INSERT INTO patrol_runs(sampled_at,status,summary,baseline) VALUES(?,'healthy','healthy','{}')");
  add.run(due-1000);
  dreamingNote(root,'z-scheduled.md','定时窗口候选',due-1000);
  mkdirSync(path,{recursive:true});
  assert.equal(runDueDream(c,db,()=>due).status,'failed');
  rmSync(path,{recursive:true});
  add.run(due+20_000);
  dreamingNote(root,'a-manual.md','手工窗口候选',due+20_000);
  assert.equal(runDream(c,db,due+30_000).status,'completed');
  const latest=read(path);
  assert.match(latest,/UTC 窗口：2026-12-03T18:00:30.000Z 至 2026-12-04T18:00:30.000Z/);
  assert.match(latest,/完成时间水位：2026-12-04T18:00:30.000Z/);
  assert.match(latest,/共 2 次（异常 0 次）/);
  assert.deepEqual([...latest.matchAll(/（ID (\d+)，draft）/g)].map(match=>match[1]),['1','2']);
  assert.match(latest,/定时窗口候选/);
  assert.match(latest,/手工窗口候选/);
  assert.equal(runDueDream(c,db,()=>due+60_000).status,'completed');
  assert.equal(read(path),latest.replace('2026-12-03T18:00:30.000Z','2026-12-03T18:00:00.000Z'));
  assert.deepEqual(db.prepare('SELECT watermark_at FROM dreaming_runs ORDER BY id').all().map(Object.values),[[due],[due+30_000]]);
});

test('P2 定时补跑统计排除未完成手工窗，候选按日保持稳定 ID',t=>{
  for (const status of ['failed','running']) {
    const {c,db,root}=rig(t), due=Date.parse('2026-12-04T18:00:00Z');
    const path=join(root,'memory/dreaming-drafts/2026-12-04.md');
    const sample=db.prepare("INSERT INTO patrol_runs(sampled_at,status,summary,baseline) VALUES(?,'anomaly',?,'{}')");
    sample.run(due-1000,'定时窗异常');
    dreamingNote(root,'scheduled.md','定时窗候选',due-1000);
    mkdirSync(path,{recursive:true});
    assert.equal(runDueDream(c,db,()=>due).status,'failed');
    sample.run(due+20_000,'手工窗异常');
    dreamingNote(root,'manual.md','手工窗候选',due+20_000);
    const manual=runDream(c,db,due+30_000);
    assert.equal(manual.status,'failed');
    assert.equal(manual.stats?.patrols,2);
    if (status==='running') db.prepare("UPDATE dreaming_runs SET status='running',completed_at=NULL,error_text=NULL WHERE id=?")
      .run(manual.id);
    const candidates=listRules(db).map(row=>[row.id,row.content]);
    rmSync(path,{recursive:true});

    assert.equal(runDueDream(c,db,()=>due+60_000).status,'completed');
    const draft=read(path);
    assert.match(draft,/UTC 窗口：.* 至 2026-12-04T18:00:00.000Z/);
    assert.match(draft,/完成时间水位：2026-12-04T18:00:00.000Z/);
    assert.match(draft,/共 1 次（异常 1 次）/);
    assert.doesNotMatch(draft,/手工窗异常/);
    assert.match(draft,/定时窗候选/);
    assert.match(draft,/手工窗候选/);
    assert.deepEqual([...draft.matchAll(/（ID (\d+)，draft）/g)].map(match=>Number(match[1])),[1,2]);
    assert.deepEqual(listRules(db).map(row=>[row.id,row.content]),candidates);
    assert.deepEqual(Object.values(db.prepare('SELECT status,watermark_at FROM dreaming_runs WHERE id=?').get(manual.id)!),
      [status,null]);

    assert.equal(runDream(c,db,due+90_000).id,manual.id);
    assert.match(read(path),/完成时间水位：2026-12-04T18:00:30.000Z/);
    assert.match(read(path),/共 2 次（异常 2 次）/);
    assert.deepEqual(listRules(db).map(row=>[row.id,row.content]),candidates);
  }
});

test('P2 日报按样本 ID 合并晚完成初诊状态',t=>{
  const {c,db,root}=rig(t), due=Date.parse('2026-12-04T18:00:00Z');
  const sampled=due-15*60_000, completed=due+60_000;
  db.prepare(`INSERT INTO patrol_runs(id,sampled_at,status,summary,baseline,anomaly_fingerprint,ai_status,occurrence_id)
    VALUES(1,?,'anomaly','同一异常摘要','{}','fp-1','attempted_failed','sample-1'),
      (2,?,'anomaly','同一异常摘要','{}','fp-2','attempted_failed','sample-2')`).run(sampled,sampled);
  const first=runDream(c,db,due), path=join(root,first.draft_path);
  assert.equal([...read(path).matchAll(/同一异常摘要（attempted_failed）/g)].length,2);

  db.prepare("UPDATE patrol_runs SET ai_status='completed',completed_at=? WHERE id=1").run(completed);
  db.prepare("UPDATE patrol_runs SET ai_status='completed' WHERE id=2").run();
  db.prepare(`INSERT INTO patrol_diagnoses(occurrence_id,anomaly_fingerprint,completed_at,model,summary)
    VALUES('sample-2','fp-2',?,'fixture-model','同一异常摘要')`).run(completed);
  const second=runDream(c,db,due+120_000);
  assert.ok(second.window_start>sampled);
  assert.equal(second.stats?.patrols,0);
  const draft=read(path);
  assert.match(draft,/共 2 次（异常 2 次）/);
  assert.equal([...draft.matchAll(/同一异常摘要（completed）/g)].length,2);
  assert.doesNotMatch(draft,/attempted_failed/);
});

test('P2 dream-run 缺库明确报错且不创建状态库或草案',t=>{
  const {c,p,root}=rig(t);
  c.state_db=join(root,'runtime/missing.sqlite');
  writeFileSync(p,JSON.stringify(c));
  const result=spawnSync(process.execPath,[join(ROOT,'dist/control-plane/cli.js'),'dream-run','--config',p],{encoding:'utf8'});
  assert.equal(result.status,1);
  assert.match(result.stderr,/只读状态库不存在/);
  assert.equal(existsSync(c.state_db),false);
  assert.equal(existsSync(join(root,'memory/dreaming-drafts')),false);
});

test('P2 巡检日报逐条显示非健康摘要和 attempted_failed 初诊状态',t=>{
  const {c,db,root}=rig(t), due=Date.parse('2026-12-04T18:00:00Z');
  const add=db.prepare("INSERT INTO patrol_runs(sampled_at,status,summary,baseline,ai_status) VALUES(?,?,?,'{}',?)");
  add.run(due-2000,'anomaly','app_web/health/unhealthy','attempted_failed');
  add.run(due-1000,'unavailable','proxy_unavailable','none');
  add.run(due,'healthy','健康采样不列明细','none');
  const run=runDream(c,db,due);
  const draft=read(join(root,run.draft_path));
  assert.match(draft,/- app_web\/health\/unhealthy（attempted_failed）/);
  assert.match(draft,/- proxy_unavailable（none）/);
  assert.doesNotMatch(draft,/健康采样不列明细/);
});

test('P2 dream-approve --by patrol 的审计不计初诊重试并只统计允许的巡检动作',t=>{
  const {c,db,root,p}=rig(t), now=Date.now();
  dreamingNote(root,'operator.md','人工规则',now-1000);
  runDream(c,db,now);
  const [rule]=listRules(db);
  const result=spawnSync(process.execPath,[join(ROOT,'dist/control-plane/cli.js'),'dream-approve',String(rule!.id),
    '--by','patrol','--config',p],{encoding:'utf8'});
  passed(result);
  assert.equal(JSON.parse(result.stdout).reviewed_by,'patrol');
  const entry=db.prepare("SELECT caller,detail_json FROM audit_log WHERE action='dream-approve'").get()!;
  assert.equal(entry.caller,'memory_rule');
  assert.equal(JSON.parse(String(entry.detail_json)).actor,'patrol');
  const add=db.prepare('INSERT INTO audit_log(created_at,caller,action,result) VALUES(?,?,?,1)');
  add.run(now,'patrol','dream-approve');
  add.run(now,'outbox','io_error');
  const completed=runDream(c,db,Date.now());
  assert.deepEqual([completed.stats?.patrols,completed.stats?.diagnosis_retries],[0,0]);
  assert.match(read(join(root,completed.draft_path)),/初诊未完成或等待重试记录 0 条/);
  for(const action of ['io_error','unconfigured','lock_busy','timeout','runner_failed']) add.run(now,'patrol',action);
  assert.equal(runDream(c,db,Date.now()).stats?.diagnosis_retries,5);
});

test('P2 候选写入及审批拒绝空证据、伪造证据和不匹配的来源',t=>{
  const {c,db,root}=rig(t), now=Date.parse('2026-12-04T12:00:00Z');
  dreamingNote(root,'proof.md','真实证据',now-1000);
  const run=runDream(c,db,now), rule=listRules(db)[0]!;
  const candidate={rule_key:'invalid',title:'无效证据',content:'无效'};
  const evidence=new Map([[rule.evidence_ids[0]!,{source_ref:rule.source_refs[0]!}]]);
  for(const ids of [[],['forged'],[rule.evidence_ids[0]!,'forged']]) {
    assert.throws(()=>insertDraft(db,run.id,{...candidate,evidence_ids:ids},evidence,now),/证据/);
    db.prepare('UPDATE memory_rules SET evidence_ids_json=? WHERE id=?').run(JSON.stringify(ids),rule.id);
    assert.throws(()=>reviewRule(db,{action:'approve',id:rule.id}),/证据/);
  }
  const forged = new Map([['forged',{source_ref:'fake source'}]]);
  assert.throws(()=>insertDraft(db,run.id,{...candidate,evidence_ids:['forged']},forged,now),/证据/);
  db.prepare("UPDATE memory_rules SET evidence_ids_json=?,source_refs_json='[]' WHERE id=?").run(JSON.stringify(rule.evidence_ids),rule.id);
  assert.throws(()=>reviewRule(db,{action:'approve',id:rule.id}),/出处/);
  assert.deepEqual(listRules(db).map(r=>[r.id,r.status]),[[rule.id,'draft']]);
});

test('P2 dream CLI 冲突、审批、拒批与只回滚到已批准过的版本，保留审计',t=>{
  const {c,db,p,root}=rig(t);
  const cli=(...args:string[])=>spawnSync(process.execPath,[join(ROOT,'dist/control-plane/cli.js'),...args,'--config',p],{encoding:'utf8'});
  const json=(...args:string[])=>{const r=cli(...args);passed(r);return JSON.parse(r.stdout);};
  const key='note:policy.md';
  const set=(text:string)=>{writeFileSync(join(root,'memory/user-notes/policy.md'),text);};
  set('现行规则初稿');
  assert.equal(json('dream-run','--no-llm').stats.drafts,1);
  const [v1]=json('dream-list','--status','draft');
  assert.equal(json('dream-approve',String(v1.id),'--by','fixture-reviewer','--note','接受第一版').status,'approved');
  set('改版规则候选');
  assert.equal(json('dream-run').stats.drafts,1);
  const [v2]=json('dream-list','--status','draft');
  assert.equal(v2.conflict_with_rule_id,v1.id);
  assert.match(read(join(root,'memory/dreaming-drafts',new Date().toISOString().slice(0,10)+'.md')),/生成时与 v1.*冲突/);
  assert.equal(json('dream-approve',String(v2.id)).version,2);
  assert.equal(json('dream-list','--status','superseded')[0].id,v1.id);
  set('第三版待审');
  json('dream-run');
  const [v3]=json('dream-list','--status','draft');
  const rollback=(n:number)=>['dream-rollback',key,'--to-version',String(n)];
  assert.equal(cli(...rollback(3)).status,1);
  const rejected=json('dream-reject',String(v3.id),'--by','fixture-reviewer','--note','证据待补');
  assert.deepEqual([rejected.status,rejected.reviewed_by,rejected.review_note,rejected.approved_at],['rejected','fixture-reviewer','证据待补',null]);
  assert.equal(cli(...rollback(3)).status,1);
  assert.equal(json('dream-list','--status','approved')[0].id,v2.id);
  const reverted=json(...rollback(1),'--by','fixture-reviewer','--note','恢复历史版本');
  assert.equal(reverted.id,v1.id);
  assert.ok(reverted.approved_at !== null);
  assert.deepEqual(json('dream-list','--status','all').map((r:{status:string})=>r.status),['approved','rolled_back','rejected']);
  assert.match(loadApprovedKnowledge(db).context,/现行规则初稿/);
  const audit=db.prepare("SELECT action,caller,result,detail_json FROM audit_log WHERE action LIKE 'dream-%' ORDER BY id").all();
  assert.ok(['dream-run','dream-list','dream-approve','dream-reject','dream-rollback','dream-rollback.failed']
    .every(action=>audit.some(row=>row.action===action)));
  const rollbackAudit=audit.find(row=>row.action==='dream-rollback')!;
  const detail=JSON.parse(String(rollbackAudit.detail_json));
  assert.deepEqual([rollbackAudit.caller,rollbackAudit.result,detail.actor,detail.previous_rule_id],
    ['memory_rule',v1.id,'fixture-reviewer',v2.id]);
});

test('P2 后台初诊只读消费现役规则，有长度上限并记录实际引用版本',async t=>{
  const {c,db,root}=rig(t);
  const now=Date.parse('2026-12-04T12:00:00Z');
  for (const [name,word] of [['active','approved reference'],['draft','draft omitted'],['reject','rejected omitted']]) {
    dreamingNote(root,name+'.md',word,now-1000);
  }
  runDream(c,db,now);
  const [active,,rejected]=listRules(db);
  reviewRule(db,{action:'approve',id:active!.id});
  reviewRule(db,{action:'reject',id:rejected!.id});
  const ro=openDb(c.state_db,true);
  try {
    assert.deepEqual(loadApprovedKnowledge(ro),{context:'note:active.md@v1 approved reference',versions:['note:active.md@v1']});
    assert.equal(loadApprovedKnowledge(ro,21).context.length,21);
    assert.deepEqual(loadApprovedKnowledge(ro,0),{context:'',versions:[]});
  } finally { ro.close(); }
  const before=listRules(db);
  const runner=async (_c:typeof c,_m:string,prompt:string)=>{
    assert.match(prompt,/note:active.md@v1 approved reference/);
    assert.doesNotMatch(prompt,/draft omitted|rejected omitted/);
    return {status:'completed' as const,model:'fixture-model',report:'初诊完成'};
  };
  assert.equal(await patrol(c,db,token,runner,async()=>project(fixture('unhealthy'),c.cred_proxy,now),()=>now),1);
  const report=read(join(root,'memory/tasks/patrol-1.md'));
  assert.match(report,/引用已批准规则：note:active\.md@v1/);
  assert.doesNotMatch(report,/note:draft|note:reject/);
  assert.deepEqual(listRules(db),before);
});

test('同一异常只执行一次，不同异常可并行初诊',async t=>{
  for(const limit of [2,0]){
    const {db,c}=rig(t),route=JSON.parse(read(c.routing_config));
    route.lanes.background.max_concurrency=limit;writeFileSync(c.routing_config,JSON.stringify(route));
    const now=Date.now();
    const raw=fixture('unhealthy');let calls=0;
    const runner=async()=>{calls++;return {status:'completed' as const,report:'夹具'};};
    const sample=async()=>project(raw,c.cred_proxy,now);
    let resume!:()=>void, started!:()=>void;
    const gate=new Promise<void>(r=>{resume=r;}), entered=new Promise<void>(r=>{started=r;});
    const first=patrol(c,db,token,async()=>{started();await gate;return runner();},sample,()=>now);
    try {
      await entered;await patrol(c,db,token,runner,sample,()=>now);
      assert.equal(calls,0);
      raw.containers.pop();await patrol(c,db,token,runner,sample,()=>now);
      assert.equal(calls,1);
    } finally {resume();await first;}
    assert.equal(calls,2);
  }
});
test('代理按配置允许绑定地址、服务及日志，拒绝不合法的配置和短令牌',t=>{
  const {c,db}=rig(t),p=c.cred_proxy;
  for (const overrides of [{host:'0.0.0.0'},{allowed_containers:['-invalid']},
      {allowed_containers:['duplicate','duplicate']},{mode:'other'},{endpoint_path:'/healthz'}])
    assert.throws(()=>proxy({...p,...overrides},token,db));
  assert.throws(()=>proxy(p,'short',db));
  const rows=project({containers:[{name:'custom',state:'running',health:'healthy',restart_count:0,
    sampled_at:'@fixture_now',logs:'fixture log'}]},{...p,allowed_containers:['custom'],logs_enabled:true});
  assert.deepEqual(rows.containers.map(row=>[row.name,row.logs]),[['custom','fixture log']]);
});

test('Node 和 PowerShell 共用单点部署配置，进程优先，路径跟随配置根',t=>{
  const {root,p}=rig(t);
  const relative='config/alternate-routing.json';
  copyFileSync(join(root,'config/model-routing.json'),join(root,relative));
  writeFileSync(p,JSON.stringify({routing_config:relative,patrol:{interval_sec:21}}));
  writeFileSync(join(root,'.env'),'HUB_ORCA_PORT=20000\nHUB_ORCA_ADVERTISE_HOST=192.0.2.10\nHUB_PATROL_ENABLED=true\n');
  const {HUB_PATROL_ENABLED: _outsidePatrol,...baseEnv}=cleanEnv();
  const env={...baseEnv,HUB_ROOT:root,HUB_ORCA_PORT:'23456'};
  const cli=(action:string,overrides={})=>spawnSync(process.execPath,[join(ROOT,'dist/control-plane/cli.js'),action,
    ...(action==='print-env'?['--json']:[])],{env:{...env,...overrides},encoding:'utf8'});
  const r=cli('print-env');passed(r);
  const cfg=JSON.parse(r.stdout);
  assert.equal(cfg.root,root);assert.equal(cfg.routing_config,join(root,relative));
  assert.equal(cfg.env_file,join(root,'.env'));
  assert.equal(cfg.lane_launcher,join(ROOT,'scripts/ps/invoke-lane.ps1'));
  assert.equal(cfg.orca_serve.port,23456);assert.equal(cfg.orca_serve.pairing_address,'192.0.2.10');
  assert.equal(cfg.patrol.enabled,true);assert.equal(cfg.patrol.interval_sec,21);
  if (windows) {
    const psRouting=powershell('. $env:GH_COMMON\n(Read-A1Routing).orca_serve | ConvertTo-Json -Compress',
      {...env,GH_COMMON:join(ROOT,'scripts/ps/a1-common.ps1')});
    passed(psRouting);assert.deepEqual(JSON.parse(psRouting.stdout),cfg.orca_serve);
  }
  writeFileSync(join(root,'override.env'),'\uFEFF# comment\nHUB_ORCA_PORT=21111\nHUB_CONFIG_PATH="config/custom config.json"\nHUB_OUTBOX_CHANNELS=\n');
  writeFileSync(join(root,'config/custom config.json'),'{}');
  const override=cli('print-env',{HUB_ENV_FILE:'override.env',HUB_ORCA_PORT:'22222'});
  passed(override);
  const alt=JSON.parse(override.stdout);
  assert.equal(alt.config_path,join(root,'config/custom config.json'));
  assert.equal(alt.env_file,join(root,'override.env'));
  for (const launcher of ['scripts/ps/invoke-lane.ps1',join(ROOT,'scripts/ps/verify-a1-lanes.ps1')]) {
    writeFileSync(alt.config_path,JSON.stringify({lane_launcher:launcher}));
    const explicit=cli('print-env',{HUB_ENV_FILE:'override.env'});
    passed(explicit);
    assert.equal(JSON.parse(explicit.stdout).lane_launcher,resolve(root,launcher));
  }
  assert.equal(alt.orca_serve.port,22222);assert.equal(alt.patrol.enabled,false);
  assert.deepEqual(alt.outbox.active_channels,[]);
  const shellOnly=cli('print-env',{HUB_ORCA_PORT:'bad'});assert.equal(shellOnly.status,1);
});
test('真实回环 HTTP 鉴权、字段投影、固定路由、审计脱敏',async t=>{
  const {c,db}=rig(t),p=c.cred_proxy;p.fixture='target-extra-and-secrets.json';
  const server=proxy(p,token,db);await once(server,'listening');
  try {
    p.port=(server.address() as {port:number}).port;
    const base='http://127.0.0.1:'+p.port;
    for(const [path,method,bearer,code] of [
      ['/healthz','GET',null,200],[ACTION,'GET',null,401],[ACTION,'GET','wrong',403],
      [ACTION,'POST',token,405],[ACTION+'?key='+token,'GET',token,400],['/unknown','GET',token,404]
    ] as const) {
      const res=await fetch(base+path,{method,headers:bearer?{Authorization:'Bearer '+bearer}:{}});
      assert.equal(res.status,code);if(path==='/healthz')assert.deepEqual(await res.json(),{ok:true,mode:'fixture'});else await res.text();
    }
    const snap=await fetchSnapshot(c,token);assert.deepEqual(snap.containers.map(r=>r.name),NAMES);
    assert.equal(snap.containers[2]!.health,'unconfigured');assert.equal(snap.snapshot_fresh,true);
    assert.ok(!JSON.stringify(snap).includes('SENTINEL'));
    for(const row of snap.containers) assert.deepEqual(Object.keys(row).sort(),['health','name','restart_count','sampled_at','state']);
    const logs=JSON.stringify(db.prepare('SELECT * FROM audit_log').all());
    assert.ok(!logs.includes(token)&&!logs.includes('wrong'));assert.equal(db.prepare('SELECT count(*) n FROM audit_log').get()?.n,7);
    p.fixture='../invalid.json';assert.equal((await fetch(base+ACTION,{headers:{Authorization:'Bearer '+token}})).status,503);
  } finally {server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
});
test('SSH 固定身份、无远端命令、夹具魔数与无效采样时间',async t=>{
  const {c,root}=rig(t),p=c.cred_proxy;
  const sshDir=join(root,'runtime/cred-proxy-secrets');
  p.ssh.host='192.0.2.46';p.ssh.user='fixture-user';
  p.ssh.known_hosts=join(sshDir,'fixture-known-hosts');
  p.ssh.key_path=join(sshDir,'fixture-identity');
  const args=sshArgs(p);assert.deepEqual(args.slice(-5),['-T','-l','fixture-user','--','192.0.2.46']);
  const hostsOption='UserKnownHostsFile="'+p.ssh.known_hosts.replaceAll('\\','/')+'"';
  const identityOption='IdentityFile="'+p.ssh.key_path.replaceAll('\\','/')+'"';
  assert.ok(args.includes(hostsOption) && args.includes(identityOption));
  const key=join(root,'fixture-key'),hosts=join(root,'fixture-hosts');
  const fixtureArgs=args.map(arg=>arg===hostsOption?'UserKnownHostsFile='+hosts.replaceAll('\\','/'):
    arg===identityOption?'IdentityFile='+key.replaceAll('\\','/'):arg);
  if (windows) {
    const expanded=spawnSync(join(process.env.SystemRoot!,'System32/OpenSSH/ssh.exe'),['-G',...fixtureArgs],{encoding:'utf8'});
    passed(expanded);
    assert.ok(expanded.stdout.split(/\r?\n/).includes('userknownhostsfile '+hosts.replaceAll('\\','/')));
    assert.deepEqual(expanded.stdout.split(/\r?\n/).filter(line=>line.startsWith('identityfile ')).map(line=>resolve(line.slice(13))),[key]);
  }
  writeFileSync(hosts,'');
  await assert.rejects(checkIdentityFiles(key,hosts),/专用身份/);
  writeFileSync(key,'');await checkIdentityFiles(key,hosts);
  rmSync(hosts);await assert.rejects(checkIdentityFiles(key,hosts),/专用身份/);
  for(const option of ['StrictHostKeyChecking=yes','ClearAllForwardings=yes','UpdateHostKeys=no','IdentityAgent=none','BatchMode=yes'])assert.ok(args.includes(option));
  assert.throws(()=>sshArgs({...p,ssh:{...p.ssh,user:'-invalid'}}));
  const raw=fixture('healthy');for(const when of ['@fixture_now','invalid','2023-02-31T00:00:00Z','2026-11-26']) {
    raw.containers[0].sampled_at=when;
    assert.equal(project(raw,{...p,mode:'ssh'}).status,'unknown/stale');
  }
  assert.equal((await snapshot({...p,fixture:'target-stale.json'})).snapshot_fresh,false);
  raw.containers[0].restart_count=-1;assert.throws(()=>project(raw,p));
});
test('① 锁忙时保存重启异常，归零后重放并执行完整冷却',async t=>{
  const {c,db}=rig(t),raw=fixture('healthy');let now=Date.now(),calls=0;
  const run=()=>patrol(c,db,token,async()=>{calls++;return {status:'completed',report:'模拟初诊'};},async()=>project(raw,c.cred_proxy,now),()=>now);
  assert.equal(await run(),0);assert.equal(calls,0);
  const limit=routing(c).lanes.background!.max_concurrency!;
  const owners=Array.from({length:limit},()=>acquire(db,'background',60000,now,limit)!);
  raw.containers[0].restart_count=2;
  assert.equal(await run(),1);assert.equal(calls,0);
  assert.ok(db.prepare('SELECT anomaly_fingerprint FROM events_inbox').get());
  assert.equal(db.prepare("SELECT action FROM audit_log WHERE caller='patrol'").get()?.action,'lock_busy');
  for(const owner of owners) release(db,'background',owner);
  now+=59999;
  await run();assert.equal(calls,0);now++;
  assert.equal(await run(),0);assert.equal(calls,1);assert.equal(db.prepare('SELECT * FROM events_inbox').get(),undefined);
  raw.containers[0].restart_count++;assert.equal(await run(),1);assert.equal(calls,1);
  now+=1800001;raw.containers[0].restart_count++;await run();assert.equal(calls,2);
});
test('② 通知 I/O 故障后继续采样，到期投递并去重',async t=>{
  const {root,c,db}=rig(t);mkdirSync(join(root,'logs'));writeFileSync(join(root,'logs/outbox.jsonl'),'');
  const barrier=join(root,'memory/inbox');writeFileSync(barrier,'fixture file blocks inbox directory');
  let now=Date.now(),calls=0;
  const run=()=>patrol(c,db,token,async()=>{calls++;return {status:'completed',report:'离线'};},async()=>project(fixture('unhealthy'),c.cred_proxy,now),()=>now);
  await run();let row=db.prepare('SELECT * FROM outbox').get()!;
  assert.equal(row.status,'pending');assert.equal(row.failures,1);assert.ok(Number(row.next_attempt)>=now+60000);
  assert.equal(db.prepare("SELECT action FROM audit_log WHERE caller='outbox'").get()?.action,'io_error');
  await run();assert.equal(db.prepare('SELECT failures FROM outbox').get()?.failures,1);
  rmSync(barrier,{recursive:true});now=Number(row.next_attempt);await run();await run();
  assert.equal(db.prepare('SELECT status FROM outbox').get()?.status,'delivered');
  assert.equal(read(join(root,'logs/outbox.jsonl')).trim().split('\n').length,1);assert.equal(calls,1);
});
test('⑤ 三态退避、动态模型和复盘成功计数',async t=>{
  const {c,db,root}=rig(t);let now=Date.now(),code=20,calls=0;
  const route=JSON.parse(read(c.routing_config));route.modes[route.active_mode].lanes.background.model='offline-model';writeFileSync(c.routing_config,JSON.stringify(route));
  const run=()=>patrol(c,db,token,async(_c,m)=>{assert.equal(m,'offline-model');calls++;return laneResult(code,'离线初诊');},async()=>project(fixture('unhealthy'),c.cred_proxy,now),()=>now);
  for(const [exit,status] of [[20,'not_started'],[1,'attempted_failed'],[0,'completed']] as const){
    code=exit;await run();
    assert.equal(db.prepare('SELECT ai_status FROM patrol_runs WHERE id=1').get()?.ai_status,status);
    assert.ok(read(dream(c,now)).includes('后台初诊 '+(exit===0?1:0)+' 次'));
    if(exit!==0){const due=Number(db.prepare('SELECT next_attempt FROM events_inbox').get()?.next_attempt);assert.ok(due>=now+60000);now=due;}
  }
  assert.equal(calls,3);assert.equal(readdirSync(join(root,'memory/tasks')).length,1);
  assert.equal(laneResult(10,'').status,'not_started');assert.equal(laneResult(0,'  ').status,'attempted_failed');
});
test('报告目录和文件故障保留事件，循环继续采样，到期只完成一次',async t=>{
  const {c,db,root}=rig(t),tasks=join(root,'memory/tasks'),report=join(tasks,'patrol-1.md');
  writeFileSync(tasks,'目录占位');
  let now=Date.now(),calls=0,samples=0;
  const ctl=new AbortController();
  const run=()=>patrol(c,db,token,async()=>{calls++;return {status:'completed',report:'恢复完成'};},
    async()=>{samples++;return project(fixture('unhealthy'),c.cred_proxy,now);},()=>now);
  await patrolLoop(db,async()=>{
    const code=await run();
    const due=Number(db.prepare('SELECT next_attempt FROM events_inbox').get()?.next_attempt);
    if(samples===1 || samples===3) {
      assert.ok(due>=now+60000);assert.equal(db.prepare('SELECT completed_at FROM patrol_runs WHERE id=1').get()?.completed_at,null);
      if(samples===1){rmSync(tasks);mkdirSync(report,{recursive:true});now=due-1;}
      else {rmSync(report,{recursive:true});now=due;}
    } else if(samples===2) {assert.equal(calls,1);now=due;}
    else ctl.abort();
    db.exec('UPDATE timers SET next_run=0');
    return code;
  },c.patrol.target_name,ctl.signal);
  assert.equal(samples,4);assert.equal(calls,3);assert.match(read(report),/恢复完成/);
  assert.equal(db.prepare('SELECT * FROM events_inbox').get(),undefined);
  assert.equal(db.prepare("SELECT count(*) n FROM audit_log WHERE caller='patrol' AND action='io_error' AND result=1").get()?.n,2);
});
test('模拟执行器在打开库前拒绝 SSH 与正式库，直接调用也受同一约束',async t=>{
  const {c,db,p,root}=rig(t),isolated=join(root,'runtime/unused.sqlite');
  for(const [mode,port,path] of [
    ['ssh',0,isolated],['fixture',0,config().state_db.toUpperCase()],['fixture',18768,isolated]
  ] as const) {
    c.cred_proxy.mode=mode;c.cred_proxy.port=port;c.state_db=path;writeFileSync(p,JSON.stringify(c));
    // 即使端口门禁回归，子进程也不能向正式代理发出请求。
    const offline='data:text/javascript,globalThis.fetch%3D()%3D%3Eprocess.exit(91)';
    const r=spawnSync(process.execPath,['--import',offline,join(ROOT,'dist/prechecks/patrol-target.js'),'--config',p,'--mock-ai-runner'],
      {env:{...patrolEnv(),[TOKEN]:token},encoding:'utf8',timeout:5000});
    assert.equal(r.status,1);assert.match(r.stderr,/Error: 模拟执行器仅限/);
    await assert.rejects(patrol(c,db,token,()=>assert.fail('模拟调用'),()=>assert.fail('意外采样')),/模拟执行器仅限/);
  }
  assert.equal(existsSync(isolated),false);assert.equal(db.prepare('SELECT * FROM patrol_runs').get(),undefined);
});

test('模拟执行器拒绝目录联接和硬链接指向的同一隔离夹具库',t=>{
  const {c,root}=rig(t);
  const alias=join(root,'linked-runtime');
  symlinkSync(join(root,'runtime'),alias,process.platform==='win32'?'junction':'dir');
  const production={...c,state_db:join(alias,'state.sqlite'),cred_proxy:{...c.cred_proxy,port:18768}};
  assert.equal(statSync(c.state_db,{bigint:true}).nlink,1n);
  assert.throws(()=>checkMockDatabase(c,c.state_db,production),/隔离状态库/);
  assert.throws(()=>checkMockDatabase(c,production.state_db,{...production,state_db:c.state_db}),/隔离状态库/);
  const hardlink=join(root,'hardlink.sqlite');
  linkSync(c.state_db,hardlink);
  assert.throws(()=>checkMockDatabase(c,hardlink,production),/隔离状态库/);
  assert.doesNotThrow(()=>checkMockDatabase(c,join(alias,'unused.sqlite'),production));
  assert.throws(()=>checkMockDatabase(c,join(root,'runtime/unused.sqlite'),{...production,state_db:join(alias,'unused.sqlite')}),/隔离状态库/);
});

test('status 排除历史预选与未完成模型，仅显示已确认初诊回执',async t=>{
  const {c,db,p}=rig(t);
  let now=Date.now();
  const status=()=>{
    const cli=spawnSync(process.execPath,[join(ROOT,'dist/control-plane/cli.js'),'status','--config',p],{encoding:'utf8'});
    passed(cli);
    const row=JSON.parse(cli.stdout).定时器.find(row=>row.name==='default_target');
    return [row.last_diagnosis_model,row.last_diagnosis_read_only_enforcement];
  };
  db.exec(`DROP TABLE patrol_diagnoses;
    INSERT INTO patrol_runs(sampled_at,status,summary,baseline,ai_status,model,completed_at)
      VALUES(1,'anomaly','legacy','{}','completed','old-preselection',2),
      (3,'anomaly','legacy','{}','not_started','never-started',NULL);
    UPDATE timers SET last_diagnosis_model='timer-history' WHERE name='default_target'`);
  assert.deepEqual(status(),[null,null]);
  openDb(c.state_db).close();
  const sample=async()=>project(fixture('unhealthy'),c.cred_proxy,now);
  await patrol(c,db,token,async()=>({status:'attempted_failed',reason:'runner_failed',model:'failed-model'}),sample,()=>now);
  assert.deepEqual(status(),[null,null]);
  now+=60_000;
  await patrol(c,db,token,async()=>({status:'completed',report:'fixture',model:'actual-model',read_only_enforcement:'host_sandbox'}),sample,()=>now);
  db.exec(`INSERT INTO patrol_runs(sampled_at,status,summary,baseline,ai_status,model)
    VALUES(4,'anomaly','legacy','{}','not_started','new-preselection');
    UPDATE timers SET last_diagnosis_model='never-executed' WHERE name='default_target'`);
  assert.deepEqual(status(),['actual-model','host_sandbox']);
  c.patrol.target_name='second_target';
  openDb(c.state_db,false,false,c.patrol.target_name).close();
  writeFileSync(p,JSON.stringify(c));
  const result=spawnSync(process.execPath,[join(ROOT,'dist/control-plane/cli.js'),'status','--config',p],{encoding:'utf8'});
  passed(result);
  assert.deepEqual(JSON.parse(result.stdout).定时器.filter(row=>row.kind==='patrol')
    .map(row=>[row.name,row.last_diagnosis_model,row.last_diagnosis_read_only_enforcement]),
    [['default_target','actual-model','host_sandbox'],['second_target',null,null]]);
});
test('Outbox 批次领取释放写锁，过期可接管且旧 owner 无法覆盖结果',t=>{
  const {c,db}=rig(t), now=1000;
  const other=openDb(c.state_db);
  let deliveries=0;
  const takeover=new ChannelRegistry([{name:'test',deliver(){ deliveries++; }}]);
  const channels=new ChannelRegistry([{name:'test',deliver(){
    const lease=other.prepare('SELECT owner,lease_until FROM outbox').get()!;
    assert.equal(typeof lease.owner,'string');
    other.exec("INSERT INTO timers(name,next_run) VALUES('during_delivery',42)");
    takeover.flush(other,Number(lease.lease_until)-1);
    assert.equal(deliveries,0);
    takeover.flush(other,Number(lease.lease_until));
    assert.equal(deliveries,1);
    throw Error('旧领取者的投递失败');
  }}]);
  try {
    channels.enqueue(db,'lease','测试',['test']);
    channels.flush(db,now);
    const result=db.prepare('SELECT status,failures,owner,lease_until FROM outbox').get()!;
    assert.deepEqual(Object.values(result),['delivered',0,null,null]);
    assert.equal(db.prepare("SELECT next_run FROM timers WHERE name='during_delivery'").get()?.next_run,42);
    assert.equal(db.prepare("SELECT count(*) n FROM audit_log WHERE caller='outbox'").get()?.n,0);
  } finally { other.close(); }
});

test('Outbox 慢投递跳过已过期的批次余项，按实际失败结束时刻退避 60 秒',t=>{
  const {db}=rig(t);
  let now=1000;
  const calls:number[]=[];
  const channels=new ChannelRegistry([{name:'test',deliver({id}){
    calls.push(id);
    now += id === 1 ? 70_000 : 10_000;
    throw Error('fixture slow I/O');
  }}]);
  channels.enqueue(db,'slow-first','首条',['test']);
  channels.enqueue(db,'next','余项',['test']);
  const clock=()=>now;
  channels.flush(db,clock);
  assert.deepEqual(calls,[1]);
  const pending=()=>db.prepare('SELECT failures,next_attempt,lease_until FROM outbox ORDER BY id').all().map(Object.values);
  assert.deepEqual(pending(),[[1,131_000,null],[0,0,61_000]]);
  channels.flush(db,clock);
  assert.deepEqual(calls,[1,2]);
  assert.deepEqual(pending(),[[1,131_000,null],[1,141_000,null]]);
  now=130_999;
  channels.flush(db,clock);
  assert.deepEqual(calls,[1,2]);
  assert.deepEqual(db.prepare("SELECT created_at FROM audit_log WHERE caller='outbox' ORDER BY id").all().map(Object.values),
    [[71_000],[81_000]]);
});

test('Outbox 对未配置和重试耗尽给出死信原因，可显式重投',t=>{
  const {db,p}=rig(t);
  const cli=(...args:string[])=>spawnSync(process.execPath,[join(ROOT,'dist/control-plane/cli.js'),...args,'--config',p],
    {env:cleanEnv(),encoding:'utf8',windowsHide:true});
  let attempts=0, now=1000;
  const channels=new ChannelRegistry([{name:'test',deliver(){ attempts++; throw Error('fixture I/O'); }}]);
  channels.enqueue(db,'dead','测试',['absent','test']);
  for(let i=0;i<5;i++) {
    channels.flush(db,now,undefined,{checkUnconfigured:true});
    assert.equal(attempts,i+1);
    const row=db.prepare('SELECT status,next_attempt FROM outbox WHERE id=2').get()!;
    if(i<4) {
      assert.equal(row.status,'pending');
      assert.equal(row.next_attempt,now+60_000*2**i);
      now=Number(row.next_attempt);
    }
  }
  channels.flush(db,now+86_400_000);
  assert.equal(attempts,5);
  const listed=cli('list-outbox','--status','dead');passed(listed);
  assert.deepEqual(JSON.parse(listed.stdout).map((row:Record<string,unknown>)=>[row.failures,row.last_error,row.terminal_reason]),
    [[1,'unconfigured','unconfigured'],[5,'io_error','retry_exhausted']]);
  assert.deepEqual(db.prepare("SELECT action,result FROM audit_log WHERE caller='outbox' AND action IN ('unconfigured','retry_exhausted') ORDER BY id")
    .all().map(Object.values),[['unconfigured',1],['retry_exhausted',2]]);
  const retried=cli('replay-outbox','2');passed(retried);
  const row=JSON.parse(retried.stdout);
  assert.deepEqual([row.status,row.failures,row.last_error,row.terminal_reason],['pending',0,null,null]);
  assert.equal(cli('retry-outbox','2').status,1);
  const repaired=new ChannelRegistry([{name:'test',deliver(){ attempts++; }}]);
  repaired.flush(db,row.next_attempt);
  assert.equal(db.prepare('SELECT status FROM outbox WHERE id=2').get()?.status,'delivered');
  assert.equal(db.prepare("SELECT result FROM audit_log WHERE action='redriven'").get()?.result,2);
  assert.equal(attempts,6);
});

test('本地通知已落盘而日志失败时补记审计，保留原始正文',t=>{
  const {db,root}=rig(t),local=new OrcaLocal(root),channels=new ChannelRegistry([local]),now=Date.now();
  const logs=join(root,'logs/outbox.jsonl');
  mkdirSync(logs,{recursive:true});
  channels.enqueue(db,'audit','消息',['orca-local','absent']);
  const target=inboxPath(root,db), delivery_id=String(db.prepare('SELECT delivery_id FROM outbox WHERE id=1').get()?.delivery_id);
  channels.flush(db,now,undefined,{checkUnconfigured:true});
  assert.match(read(target),/消息/);
  assert.equal(db.prepare('SELECT status FROM outbox WHERE id=1').get()?.status,'pending');
  assert.equal(db.prepare("SELECT action FROM audit_log WHERE caller='outbox' AND result=2").get()?.action,'unconfigured');
  rmSync(logs,{recursive:true});channels.flush(db,now+60000);
  assert.match(read(target),/消息/);assert.equal(read(logs).trim().split('\n').length,1);
  const published=read(target), notice={id:1,delivery_id,event_key:'audit',message:'消息'};
  assert.equal(db.prepare('SELECT delivery_id FROM outbox WHERE id=1').get()?.delivery_id,delivery_id);
  writeFileSync(logs,'{"id":1,"event_key":"other","channel":"orca-local"}\n{"id":1');
  local.deliver(notice);
  const recovered=read(logs);
  assert.deepEqual(JSON.parse(recovered.trim().split('\n').at(-1)!),{id:1,delivery_id,event_key:'audit',channel:'orca-local'});
  local.deliver(notice);
  assert.equal(read(logs),recovered);
  assert.equal(read(target),published);
});

test('两个 OrcaLocal 消费进程串行查重和追加，只保留一条 JSONL',async t=>{
  const {root}=rig(t);
  const logs=join(root,'logs'), journal=join(logs,'outbox.jsonl');
  mkdirSync(logs);
  writeFileSync(journal,'');
  const delivery_id='33333333-3333-4333-8333-333333333333';
  const args=['--input-type=module','--eval',`import { OrcaLocal } from ${JSON.stringify(pathToFileURL(join(ROOT,'dist/channels/orca-local.js')).href)};
    new OrcaLocal(${JSON.stringify(root)}).deliver({id:1,delivery_id:${JSON.stringify(delivery_id)},event_key:'duplicate',message:'测试'});`];
  const first=gatedProcess(root,'after-journal-read',`
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const read=fs.readFileSync;
    fs.readFileSync=(file,...args)=>{
      const content=read(file,...args);
      if(file===${JSON.stringify(journal)}) ghGate();
      return content;
    };
    syncBuiltinESMExports();`,args);
  try {
    await first.ready();
    const second=gatedProcess(root,'contending-journal-writer',`
      import assert from 'node:assert/strict';
      import { DatabaseSync } from 'node:sqlite';
      const exec=DatabaseSync.prototype.exec;
      DatabaseSync.prototype.exec=function(sql){
        if(sql==='BEGIN IMMEDIATE'){
          const probe=new DatabaseSync(${JSON.stringify(join(logs,'outbox.lock'))});
          try { assert.throws(()=>exec.call(probe,sql), {errcode:5}); }
          finally { probe.close(); }
          ghSignal();
        }
        return exec.call(this,sql);
      };`,args);
    try {
      await second.ready();
      assert.equal(read(journal),'');
      first.release();
      await Promise.all([first.expectExit(0),second.expectExit(0)]);
    } finally { await second.stop(); }
  } finally { await first.stop(); }
  assert.deepEqual(read(journal).trim().split('\n').map(line=>JSON.parse(line)),
    [{id:1,delivery_id,event_key:'duplicate',channel:'orca-local'}]);
});

test('迁移前的收件箱按旧标记和事件日志核验，冲突文件原样保留',t=>{
  const {db,root,c}=rig(t);
  const local=new OrcaLocal(root),channels=new ChannelRegistry([local]);
  const target=join(root,'memory/inbox/outbox-1.md'),journal=join(root,'logs/outbox.jsonl');
  const input={id:1,event_key:'old key --> 事件',message:'原消息'};
  db.prepare('INSERT INTO outbox(id,event_key,message,channel) VALUES(?,?,?,?)').run(input.id,input.event_key,input.message,'orca-local');
  openDb(c.state_db).close();
  const delivery_id=String(db.prepare('SELECT delivery_id FROM outbox').get()?.delivery_id);
  const notice={...input,delivery_id};
  mkdirSync(join(root,'memory/inbox'),{recursive:true});
  mkdirSync(join(root,'logs'),{recursive:true});
  const body='# 巡检通知\n\n原消息\n', hash=createHash('sha256').update(body).digest('hex');
  const published=`${body}<!-- outbox-1 key=${Buffer.from(notice.event_key).toString('base64url')} sha256=${hash} -->\n`;
  const oldJournal=JSON.stringify({id:1,event_key:notice.event_key,channel:'orca-local'})+'\n';
  for(const previous of [published,`${body}<!-- outbox-1 sha256=${hash} -->\n`,body]) {
    writeFileSync(target,previous);
    writeFileSync(journal,previous===published?'':oldJournal);
    local.deliver(notice);
    const logged=read(journal);
    assert.deepEqual(JSON.parse(logged.trim().split('\n').at(-1)!),{id:1,delivery_id,event_key:notice.event_key,channel:'orca-local'});
    local.deliver(notice);
    assert.equal(read(journal),logged);
    assert.equal(read(target),previous);
    assert.throws(()=>local.deliver({...notice,event_key:'different'}),/本地通知 #1 冲突/);
  }
  writeFileSync(target,body);
  writeFileSync(journal,'');
  assert.throws(()=>local.deliver(notice),/本地通知 #1 冲突/);
  writeFileSync(target,published.replace('原消息','损坏正文'));
  channels.flush(db,2000);
  assert.deepEqual(Object.values(db.prepare('SELECT status,last_error,terminal_reason FROM outbox').get()!),
    ['dead','inbox_conflict','inbox_conflict']);
  assert.match(read(target),/损坏正文/);
  assert.equal(read(journal),'');
});

test('两个独立内存库复用通知 id、event_key 和正文时分别发布，重试保持幂等',t=>{
  const {root}=rig(t);
  const local=new OrcaLocal(root),channels=new ChannelRegistry([local]);
  const journal=join(root,'logs/outbox.jsonl');
  const delivered=[];
  for(let loop=0;loop<2;loop++) {
    const db=openDb(':memory:');
    try {
      channels.enqueue(db,'dev-W1-4','研发工单 W1 · done',['orca-local']);
      const notice=db.prepare('SELECT id,delivery_id,event_key,message FROM outbox').get()!;
      assert.equal(notice.id,1);
      channels.flush(db,1000);
      const target=inboxPath(root,db);
      const published=read(target);
      assert.ok(published.includes(`delivery_id=${notice.delivery_id} `));
      db.exec("UPDATE outbox SET status='pending'");
      channels.flush(db,2000);
      assert.equal(db.prepare('SELECT delivery_id FROM outbox').get()?.delivery_id,notice.delivery_id);
      assert.equal(read(target),published);
      delivered.push({id:1,delivery_id:notice.delivery_id,event_key:'dev-W1-4',channel:'orca-local'});
    } finally { db.close(); }
  }
  assert.notEqual(delivered[0]!.delivery_id,delivered[1]!.delivery_id);
  assert.deepEqual(read(journal).trim().split('\n').map(line=>JSON.parse(line)),delivered);
  assert.equal(readdirSync(join(root,'memory/inbox')).length,2);
});
test('⑧ 缺库复盘不建文件，时间窗与源码保护',async t=>{
  const {c,db,root}=rig(t);const missing=join(root,'runtime/absent.sqlite');
  assert.throws(()=>dream({...c,state_db:missing}));assert.equal(existsSync(missing),false);
  const stamp=Date.now();db.prepare("INSERT INTO patrol_runs(sampled_at,status,summary,baseline,ai_status,completed_at) VALUES(?,'anomaly','过期记录','{}','completed',?)").run(stamp-90000000,stamp-90000000);
  writeFileSync(join(root,'memory/user-notes','note.md'),'人工笔记');
  const agents=join(root,'AGENTS.md');writeFileSync(agents,'只读');
  const path=dream(c,Date.now()+10);assert.ok(path.startsWith(join(root,'memory/dreaming-drafts')+sep));
  assert.match(read(path),/人工笔记/);assert.doesNotMatch(read(path),/过期记录/);assert.equal(read(agents),'只读');
});
test('⑨ 跨进程 PatrolLoop 互斥，原实例释放后可重新领取',async t=>{
  const {c,db,p}=rig(t);const ctl=new AbortController();let checked=false;
  await patrolLoop(db,async()=>{
    const child=spawnSync(process.execPath,[join(ROOT,'dist/prechecks/patrol-target.js'),'--config',p,'--loop','--mock-ai-runner'],
      {env:{...patrolEnv(),[TOKEN]:token},encoding:'utf8',timeout:5000});
    assert.equal(child.status,1);assert.match(child.stderr,/已有巡检循环/);checked=true;ctl.abort();return 0;
  },c.patrol.target_name,ctl.signal);
  assert.ok(checked);assert.ok(acquire(db,'patrol_loop:default_target',1000));assert.equal(c.cred_proxy.port,0);
});
test('容器缺失、未配置健康检查、状态异常、代理离线',async t=>{
  const {c,db}=rig(t);const raw=fixture('healthy');raw.containers.pop();raw.containers[0].health=null;raw.containers[0].state='exited';
  assert.deepEqual(issues(project(raw,c.cred_proxy),{},1,NAMES),[NAMES[0]+'/state/exited',NAMES[2]+'/missing']);
  c.patrol.wake_ai_on_anomaly=false;
  assert.equal(await patrol(c,db,token,()=>assert.fail('意外调用模型'),async()=>{throw Error('离线');}),1);
  assert.equal(db.prepare('SELECT summary FROM patrol_runs').get()?.summary,'proxy_unavailable');
});
windowsTest('Windows 采集器只输出白名单字段，确切缺失和 Docker 故障分别处理',()=>{
  const script=join(ROOT,'scripts/remote/docker-readonly-collector.ps1');
  const source=read(script);
  const format='{{.Name}}|{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}unconfigured{{end}}|{{.RestartCount}}';
  assert.deepEqual(source.match(/^\s*\$info\.Arguments\s*=.*$/gm)?.map(line=>line.trim()),
    ['$info.Arguments = \'container inspect --format "'+format+'" \' + $name']);
  assert.match(source,/\$proc\.WaitForExit\(3000\)/);
  const call=(mode:string)=>powershell([
    '. $env:GH_COLLECTOR',
    'function Invoke-ContainerInspect([string]$name) {',
    " if ($name -notin 'app_web','app_worker_a','app_worker_b') {throw '意外容器'}",
    " if ($name -eq 'app_web') { return @{code=0;output='/app_web|running|healthy|3';error=''} }",
    " if ($env:GH_CASE -eq 'missing') { return @{code=1;output='';error=('Error response from daemon: No such container: '+$name)} }",
    " if ($env:GH_CASE -eq 'object') { return @{code=1;output='';error=('Error: No such object: '+$name)} }",
    " if ($env:GH_CASE -eq 'wrong name') { return @{code=0;output='/other|running|healthy|2';error=''} }",
    " if ($env:GH_CASE -eq 'normal') { return @{code=0;output=('/'+$name+'|running|unconfigured|2');error=''} }",
    " return @{code=1;output='';error=$env:GH_CASE}",
    '}','Get-ContainerSnapshot'
  ].join('\n'),{GH_COLLECTOR:script,GH_CASE:mode,HUB_PATROL_ALLOWED_SERVICES:NAMES.join(',')});
  for(const mode of ['normal','missing','object']) {
    const r=call(mode);passed(r);
    const rows=JSON.parse(r.stdout).containers;
    assert.deepEqual(rows.map((row:any)=>row.name),mode==='normal'?[...NAMES]:[NAMES[0]]);
    for(const row of rows) {
      assert.deepEqual(Object.keys(row).sort(),['health','name','restart_count','sampled_at','state']);
      assert.match(row.sampled_at,/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    }
    if(mode==='normal') assert.equal(rows[1].health,'unconfigured');
  }
  for(const msg of ['permission denied','Cannot connect to the Docker daemon','Error: No such object: other','wrong name']) {
    const r=call(msg);assert.notEqual(r.status,0);assert.equal(r.stdout,'');
  }
  const denied=spawnSync(ps,['-NoProfile','-File',script],{encoding:'utf8',env:{...cleanEnv(),SSH_ORIGINAL_COMMAND:'whoami'}});
  assert.equal(denied.status,64);assert.equal(denied.stdout,'');
});
windowsTest('Orca 路由、监听地址和任务进程归属必须一致',()=>{
  passed(powershell(String.raw`
. "$env:GH_PS_DIR\a1-common.ps1"
. "$env:GH_PS_DIR\a1-task-health.ps1"
$svc=(Read-A1Routing).orca_serve
if ($svc.bind -ne '127.0.0.1' -or $svc.port -ne 6768 -or $svc.pairing_address -ne '127.0.0.1') {throw '配对路由错误'}
$task=@{State='Running'}
$scheduler=[pscustomobject]@{}
$scheduler | Add-Member ScriptMethod Connect {}
$scheduler | Add-Member ScriptMethod GetFolder {param($path) $this}
$scheduler | Add-Member ScriptMethod GetTask {param($name) $this}
$scheduler | Add-Member ScriptMethod GetInstances {param($flags) @{EnginePID=101}}
function New-Object {param($ComObject) $scheduler}
function Get-A1Executable($Name) { $Name }
function Get-CimInstance {
    param($ClassName,$Filter,$ErrorAction)
    if ($Filter -eq 'ProcessId=101') {
        return @{ExecutablePath='orca';CommandLine='orca.exe serve';CreationDate=(Get-Date);ParentProcessId=0}
    }
}
$good=@{LocalAddress='127.0.0.1';LocalPort=6768;OwningProcess=101}
if (!(Test-A1TaskListeners $svc $task @($good))) {throw '任务监听应通过'}
if (Test-A1TaskListeners $svc $task @()) {throw '缺少监听应失败'}
foreach ($field in @{LocalAddress='198.51.100.24';LocalPort=6769;OwningProcess=202}.GetEnumerator()) {
    $other=$good.Clone()
    $other[$field.Key]=$field.Value
    if (Test-A1TaskListeners $svc $task @($good,$other)) {throw ('混入无效监听仍通过 '+$field.Key)}
}
`,{GH_PS_DIR:join(ROOT,'scripts/ps')}));
});
windowsTest('凭据录入支持独立加密复用、部分输入、单填及跳过',()=>{
  passed(powershell(String.raw`
. "$env:GH_PS_DIR\init-a1-credentials.ps1"
$cfg=@{lanes=@{foreground=@{enabled=$true};background=@{enabled=$true}}}
$key=[guid]::NewGuid().ToString()
$url='https://example.invalid/v1'
# SSH 公钥会话无法调用用户 DPAPI，离线夹具仅在内存中使用随机 AES 密钥。
$aesKey=[guid]::NewGuid().ToByteArray()
function ConvertFrom-SecureString($SecureString) {
    Microsoft.PowerShell.Security\ConvertFrom-SecureString $SecureString -Key $aesKey
}
function ConvertTo-SecureString($String,[switch]$AsPlainText,[switch]$Force) {
    if ($AsPlainText) {return Microsoft.PowerShell.Security\ConvertTo-SecureString $String -AsPlainText -Force}
    Microsoft.PowerShell.Security\ConvertTo-SecureString $String -Key $aesKey
}
function Read-Host($Prompt) { $answers.Dequeue() }
function Check($values) {
    $answers=[Collections.Queue]::new([object[]]$values)
    $entries=@{}
    Read-A1LaneInputs $cfg @('foreground','background') $entries @{}
    if ($answers.Count) {throw '交互顺序不符'}
    $entries
}
foreach ($address in @($url,'')) {
    $r=Check @($address,"  $key  ",'')
    if (!$r.background.reuse -or $r.background.url -ne $address -or $r.foreground.ciphertext -eq $r.background.ciphertext) {throw '默认复用错误'}
    foreach ($row in $r.Values) {
        $secret=ConvertTo-SecureString $row.ciphertext
        try {if ([Net.NetworkCredential]::new('', $secret).Password -cne $key) {throw '密钥裁剪或加密错误'}} finally {$secret.Dispose()}
    }
}
$r=Check @($url,'','')
if ($r.background.url -ne $url -or $r.background.ciphertext) {throw '仅填写网址时应保留密钥'}
$r=Check @($url,$key,'-')
if ($r.ContainsKey('background')) {throw '后台跳过失败'}
$r=Check @($url,$key,'n','https://other.invalid/v1',$key)
if ($r.background.url -ne 'https://other.invalid/v1' -or $r.background.reuse) {throw '独立填写失败'}
foreach ($values in @(@('-',$url,$key),@('','',$url,$key))) {
    $r=Check $values
    if ($r.ContainsKey('foreground') -or $r.background.url -ne $url -or $r.background.reuse) {throw '跳过前台后应独立填写后台'}
}
`,{GH_PS_DIR:join(ROOT,'scripts/ps')}));
});
windowsTest('全部 Windows PowerShell 5.1 脚本 ParseFile 与 UTF-8 BOM',()=>{
  const {NODE_TEST_CONTEXT: _testContext,...restoreEnv}=cleanEnv();
  const restore=spawnSync(process.execPath,['--test-name-pattern=^Session 0','--input-type=module','-e',`
    delete process.env.SystemRoot;
    await import(${JSON.stringify(import.meta.url)});
    if (!process.env.SystemRoot || process.env.SystemRoot!==process.env.windir) process.exitCode=1;
  `],{env:restoreEnv,encoding:'utf8'});
  passed(restore);
  assert.match(restore.stdout,/Session 0 的 UTF-8 BOM 管道/);
  const registration=read(join(ROOT,'scripts/ps/register-orca-serve-task.ps1'));
  assert.match(registration,/\$readyTimeoutSeconds = 300\b/);
  assert.match(registration,/\$timer\.Elapsed\.TotalSeconds -lt \$readyTimeoutSeconds/);
  assert.match(registration,/\$nextProgressSeconds \+= 15/);
  const result=powershell(String.raw`
if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) {throw '需要 Windows PowerShell 5.1'}
$files=@(Get-ChildItem -Recurse -File -LiteralPath (Split-Path $env:GH_PS_DIR) -Filter *.ps1)
if ('docker-readonly-collector.ps1' -notin $files.Name -or 'start-hub.ps1' -notin $files.Name) {throw '缺少脚本'}
foreach($file in $files) {
    $t=$null;$e=$null
    $null=[System.Management.Automation.Language.Parser]::ParseFile($file.FullName,[ref]$t,[ref]$e)
    if ($e.Count) {throw ($file.Name+' 解析失败')}
    $b=[IO.File]::ReadAllBytes($file.FullName)
    if ([BitConverter]::ToString($b,0,3) -ne 'EF-BB-BF') {throw ($file.Name+' 缺少 BOM')}
    Write-Output ($file.Name+' ParseFile=PASS BOM=EF-BB-BF')
}`,{GH_PS_DIR:join(ROOT,'scripts/ps')});
  passed(result);console.log(result.stdout.trim());
});
windowsTest('PowerShell 调用 Node TOML 编辑器，保留注释、换行、未知字段和同名节',()=>{
  const original='# 配置\nmodel = "old" # 行尾\ncustom = 42\n[other]\nmodel = "other"\n';
  const result=powershell(String.raw`
. "$env:GH_PS_DIR\a1-toml.ps1"
$r=Invoke-A1Toml $env:GH_TOML @{model='new'} 'main' @{wire_api='responses'}
[Console]::Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($r.text)))`,
    {GH_PS_DIR:join(ROOT,'scripts/ps'),GH_TOML:original});
  passed(result);const updated=Buffer.from(result.stdout,'base64').toString('utf8');
  assert.ok(updated.startsWith(original.replace('"old"','"new"')));assert.ok(updated.includes('[model_providers.main]'));
  assert.throws(()=>edit({text:'bad [',provider:'main'}));
  assert.equal(edit({text:updated,top:{model:'new'},provider:'main'}).text,updated);
});
test('Session 0 的 UTF-8 BOM 管道可以传入 TOML 请求',()=>{
  const request={text:'model = "旧模型"\n',top:{model:'new'},provider:'main'};
  const payload=Buffer.from(JSON.stringify(request)).toString('base64');
  const result=spawnSync(process.execPath,[join(ROOT,'dist/tools/toml-edit.js')],{
    input:'\uFEFF'+payload+'\n',encoding:'utf8'
  });
  passed(result);
  assert.equal(JSON.parse(Buffer.from(result.stdout,'base64').toString('utf8')).model,'new');
});
windowsTest('泳道子进程错误只报告来源、行号和类型',t=>{
  const {root}=rig(t), dir=join(root,'scripts/ps');
  mkdirSync(dir,{recursive:true});
  copyFileSync(join(ROOT,'scripts/ps/invoke-lane.ps1'),join(dir,'invoke-lane.ps1'));
  writeFileSync(join(dir,'a1-common.ps1'),'function Get-A1Hub { @{binaries=@{pwsh="$PSHOME\\powershell.exe"}} }\nfunction Get-A1Executable($Name) { $Name }');
  writeFileSync(join(dir,'a1-child.ps1'),"function Invoke-A1Child { throw 'private-fixture-marker' }");
  const result=spawnSync(ps,['-NoProfile','-File',join(dir,'invoke-lane.ps1'),'-Lane','foreground'],{encoding:'utf8',env:cleanEnv()});
  assert.equal(result.status,10);
  assert.match(result.stderr,/a1-child\.ps1:1/);
  assert.match(result.stderr,/RuntimeException/);
  assert.doesNotMatch(result.stderr,/private-fixture-marker/);
});
windowsTest('⑥ 任务幂等匹配拒绝提权、延迟、无效时间和禁用触发器',()=>{
  passed(powershell(String.raw`$ErrorActionPreference='Stop'
$t=$null
$e=$null
$ast=[System.Management.Automation.Language.Parser]::ParseFile($env:GUCHEN_TEST_PS1,[ref]$t,[ref]$e)
$f=$ast.Find({param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Test-A1ServeTask'},$true)
. ([ScriptBlock]::Create($f.Extent.Text))
$boot=@{CimClass=@{CimClassName='MSFT_TaskBootTrigger'};Enabled=$true}
$guard=@{CimClass=@{CimClassName='MSFT_TaskTimeTrigger'};Enabled=$true;Repetition=@{Interval='PT5M'}}
$task=@{Triggers=@($boot,$guard);Principal=@{LogonType='Password';RunLevel='Limited';UserId='mock'};
Settings=@{MultipleInstances='IgnoreNew';Enabled=$true};State='Ready';Actions=@([pscustomobject]@{Execute='exe';Arguments='args';WorkingDirectory='root'})}
$guard.StartBoundary=[DateTimeOffset]::Now.AddMinutes(5).ToString('o')
if (!(Test-A1ServeTask $task 'exe' 'args' 'root' 'mock')) {exit 1}
$task.Settings.Enabled=$false
if (Test-A1ServeTask $task 'exe' 'args' 'root' 'mock') {exit 6}
$task.Settings.Enabled=$true
$task.State='Disabled'
if (Test-A1ServeTask $task 'exe' 'args' 'root' 'mock') {exit 7}
$task.State='Ready'
foreach ($delay in @('PT8H','bad','PT61S')) {
    $guard.RandomDelay=$delay
    if (Test-A1ServeTask $task 'exe' 'args' 'root' 'mock') {exit 8}
}
$guard.RandomDelay='PT1M'
if (!(Test-A1ServeTask $task 'exe' 'args' 'root' 'mock')) {exit 9}
$task.Principal.RunLevel='Highest'
if (Test-A1ServeTask $task 'exe' 'args' 'root' 'mock') {exit 2}
$task.Principal.RunLevel='Limited'
foreach($invalid in @($null,'bad',[DateTimeOffset]::Now.AddDays(30).ToString('o'))) {
    $guard.StartBoundary=$invalid
    if (Test-A1ServeTask $task 'exe' 'args' 'root' 'mock') {exit 3}
}
$guard.StartBoundary=[DateTimeOffset]::Now.AddDays(-1).ToString('o')
if (!(Test-A1ServeTask $task 'exe' 'args' 'root' 'mock')) {exit 4}
$guard.Enabled=$false
if (Test-A1ServeTask $task 'exe' 'args' 'root' 'mock') {exit 5}
`,{GUCHEN_TEST_PS1:join(ROOT,'scripts/ps/register-orca-serve-task.ps1')}));
});
windowsTest('⑦ 禁用和缺失的可选泳道均跳过探测并保留 RequireAll',t=>{
  const {root,c}=rig(t),dir=join(root,'scripts/ps');mkdirSync(dir,{recursive:true});
  copyFileSync(join(ROOT,'scripts/ps/verify-a1-lanes.ps1'),join(dir,'verify-a1-lanes.ps1'));
  writeFileSync(join(dir,'a1-common.ps1'),'\uFEFF. $env:A1_COMMON\nfunction Read-A1Routing {Read-A1Json $env:A1_ROUTING}\nfunction Get-A1Hub { @{root=$env:HUB_ROOT} }\n');
  writeFileSync(join(dir,'a1-task-health.ps1'),'');writeFileSync(join(dir,'invoke-lane.ps1'),"throw 'probe'");
  const route=JSON.parse(read(c.routing_config));
  route.lanes.agy.model='离线模型 (High)';route.lanes.agy.gemini_home=join(root,'runtime/gemini-home');
  writeFileSync(c.routing_config,JSON.stringify(route));
  writeFileSync(join(dir,'invoke-lane.ps1'),'exit 0');
  const summary=powershell('& $env:GH_VERIFY -Probe agy\nexit $LASTEXITCODE',
    {A1_COMMON:join(ROOT,'scripts/ps/a1-common.ps1'),A1_ROUTING:c.routing_config,GH_VERIFY:join(dir,'verify-a1-lanes.ps1')});
  passed(summary);assert.match(summary.stdout,/agy: PASS \(model=离线模型 \(High\), ms=\d+\)/);
  route.agy_auth_mode='native';
  delete route.lanes.agy.gemini_home;delete route.lanes.agy.model_provider;
  writeFileSync(c.routing_config,JSON.stringify(route));
  const native=powershell('& $env:GH_VERIFY -Probe agy -RequireAll\nexit $LASTEXITCODE',
    {A1_COMMON:join(ROOT,'scripts/ps/a1-common.ps1'),A1_ROUTING:c.routing_config,GH_VERIFY:join(dir,'verify-a1-lanes.ps1')});
  passed(native);assert.match(native.stdout,/agy: PASS \(auth=native, ms=\d+\)/);
  writeFileSync(join(dir,'invoke-lane.ps1'),"throw 'probe'");
  for(const lanes of [{background:{enabled:false,model:''}},{}]) {
    writeFileSync(c.routing_config,JSON.stringify({lanes}));
    for(const required of [false,true]){
      const r=powershell('& $env:GH_VERIFY -Probe background '+(required?'-RequireAll':'')+'\nexit $LASTEXITCODE',
        {A1_COMMON:join(ROOT,'scripts/ps/a1-common.ps1'),A1_ROUTING:c.routing_config,GH_VERIFY:join(dir,'verify-a1-lanes.ps1')});
      assert.equal(r.status,required?1:0,r.stderr);assert.match(r.stdout,/UNCONFIGURED|DISABLED/);assert.doesNotMatch(r.stdout,/FAIL/);
    }
  }
});
windowsTest('agy 启动时按路由更新隔离设置，原有字段保留',t=>{
  const {root,c}=rig(t);
  const dir=join(root,'runtime/gemini-home');mkdirSync(dir);
  const path=join(dir,'settings.json'), route=JSON.parse(read(c.routing_config));
  route.lanes.agy.gemini_home=dir;
  writeFileSync(path,JSON.stringify({modelProvider:'gemini',ui:{locale:'zh'}}));
  for(const model of ['测试模型 (Low)','测试模型 (High)']) {
    route.lanes.agy.model=model;writeFileSync(c.routing_config,JSON.stringify(route));
    passed(powershell(String.raw`
. "$env:GH_PS_DIR\a1-common.ps1"
. "$env:GH_PS_DIR\a1-child.ps1"
$A1Root=$env:GH_ROOT
$cfg=Read-A1Json $env:GH_ROUTE
$l=Get-A1Lane $cfg 'agy'
function Enter-A1Lock {}
function Exit-A1Lock {}
function Get-A1AgyState { @{Dir=$l.gemini_home} }
function Set-A1Profile { throw '离线启动截点' }
try { Invoke-A1Native @{argv=@()} 'agy' $cfg $l $false }
catch { if ($_.Exception.Message -eq '离线启动截点') { exit 0 }; throw }
exit 1
`,{GH_PS_DIR:join(ROOT,'scripts/ps'),GH_ROOT:root,GH_ROUTE:c.routing_config}));
    assert.deepEqual(JSON.parse(read(path)),{modelProvider:'gemini',ui:{locale:'zh'},model});
  }
});
windowsTest('PowerShell 宿主跨进程执行路由槽位并强制后台只读', async t=>{
  const {root,c}=rig(t), dir=join(root,'scripts/ps');
  mkdirSync(dir,{recursive:true});
  for(const file of ['a1-child.ps1','a1-toml.ps1','invoke-lane.ps1']) copyFileSync(join(ROOT,'scripts/ps',file),join(dir,file));
  // 夹具使用隔离的互斥锁名称、路由及原生进程。真实子进程仍负责占槽和拼装参数。
  const common=read(join(ROOT,'scripts/ps/a1-common.ps1'))+
    '\n$A1ScriptRoot=$env:GH_PACKAGE\nfunction Get-A1Node { $env:GH_NODE }\n';
  writeFileSync(join(dir,'a1-common.ps1'),common);
  writeFileSync(join(dir,'a1-child.ps1'),read(join(dir,'a1-child.ps1'))+String.raw`
function Clear-A1Auth {}
function Set-A1Paths {}
function Set-A1Profile {}
function Set-A1ChildSecret {}
function Get-A1Envelope { @{} }
function Invoke-A1Toml { @{text='fixture';selected=$l.provider_name;provider=@{env_key=(Get-A1EnvName $id);wire_api='responses';base_url='https://fixture.invalid'}} }
function New-A1NativeInfo($id,$exe,$params) {
    $info=[Diagnostics.ProcessStartInfo]::new($env:GH_NODE,('"'+$env:GH_FIXTURE+'\runner.cjs"'))
    $info.UseShellExecute=$false
    $info.EnvironmentVariables['GH_ARGUMENTS']=ConvertTo-Json -Compress -InputObject @($params)
    $info
}
`);
  writeFileSync(join(root,'runner.cjs'),`const fs=require('node:fs'),path=require('node:path');
const file=path.join(process.env.GH_FIXTURE,process.env.GH_CALL);
if(process.env.GH_CALL==='kill-host'){
  const child=require('node:child_process').spawn(process.execPath,['-e','setTimeout(()=>{},90000)'],{stdio:'ignore'});
  fs.writeFileSync(file+'.pids',JSON.stringify([process.ppid,process.pid,child.pid]));
}
fs.writeFileSync(file+'.tmp',process.env.GH_ARGUMENTS);fs.renameSync(file+'.tmp',file+'.ready');
const end=Date.now()+90000;
const wait=setInterval(()=>{if(fs.existsSync(file+'.finish')||Date.now()>end)clearInterval(wait)},30);`);
  const route=JSON.parse(read(c.routing_config));
  route.root_dir=root;route.model_catalog_path=join(root,'config/model-catalog.json');
  for(const id of ['background','foreground']){
    const lane=route.lanes[id];
    lane.codex_home=join(root,'runtime','codex-home-'+id);
    mkdirSync(lane.codex_home);
    writeFileSync(join(lane.codex_home,'config.toml'),'fixture');
    writeFileSync(join(lane.codex_home,'api-key.dpapi'),'');
  }
  route.lanes.diagnostics={...route.lanes.background,model:'fixture-diagnostics'};
  const pending=new Map<string,Promise<number>>();
  const start=(call:string,lane='background',argv=['提示词'],reportModel=false)=>{
    const done=promisify(execFile)(ps,['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',
      join(dir,'invoke-lane.ps1'),'-Lane',lane,...(reportModel?['-ReadOnly','-ReportModel']:[]),'-Forward',...argv],
      {env:{...cleanEnv(),HUB_ROOT:root,GH_PACKAGE:ROOT,GH_FIXTURE:root,GH_NODE:process.execPath,GH_CALL:call},windowsHide:true,timeout:100000})
      .then(({stderr})=>{
        if(reportModel) {
          assert.ok(stderr.split(/\r?\n/).includes('GUCHEN_HUB_LANE_MODEL='+((route.modes[route.active_mode].lanes[lane]?.model ?? route.lanes[lane].model))),stderr);
          assert.ok(stderr.split(/\r?\n/).includes('GUCHEN_HUB_LANE_READ_ONLY_ENFORCEMENT=host_sandbox'),stderr);
        }
        return 0;
      },(error:NodeJS.ErrnoException)=>Number(error.code));
    pending.set(call,done);
    return done;
  };
  const ready=async(call:string)=>{
    const file=join(root,call+'.ready');
    const wait=async()=>{
      const deadline=Date.now()+15000;
      while(!existsSync(file) && Date.now()<deadline) await new Promise(r=>setTimeout(r,40));
      return JSON.parse(read(file));
    };
    return Promise.race([wait(),pending.get(call)!.then(code=>{throw Error(call+' 提前退出 '+code);})]);
  };
  const finish=(call:string)=>writeFileSync(join(root,call+'.finish'),'');
  const limit=(n:number)=>{route.lanes.background.max_concurrency=n;writeFileSync(c.routing_config,JSON.stringify(route));};
  try {
    const markers=join(root,'runtime/lane-slots/background');
    mkdirSync(markers,{recursive:true});
    for(const name of ['notes.txt','exclusive','1','2','987654321'])writeFileSync(join(markers,name),'遗留文件');
    limit(2);
    start('first','background',['提示词'],true);start('second');
    const args=['exec','--strict-config','--ephemeral','--skip-git-repo-check','--sandbox','read-only','--model',route.modes[route.active_mode].lanes.background.model,'--','提示词'];
    assert.deepEqual(await ready('first'),args);assert.deepEqual(await ready('second'),args);
    start('diagnostics','diagnostics',['提示词'],true);
    assert.deepEqual(await ready('diagnostics'),args.map(value=>value===route.modes[route.active_mode].lanes.background.model?'fixture-diagnostics':value));
    finish('diagnostics');assert.equal(await pending.get('diagnostics'),0);
    assert.equal(await start('write-mode','foreground',['提示词'],true),10);
    assert.equal(await start('third','Background'),21);
    const direct=powershell('. $env:GH_COMMON\nif (Enter-A1LaneSlot Background 2 $false) { throw "大小写产生了第二组槽位" }',
      {GH_COMMON:join(dir,'a1-common.ps1'),HUB_ROOT:root,GH_PACKAGE:ROOT,GH_NODE:process.execPath});
    passed(direct);
    finish('first');assert.equal(await pending.get('first'),0);
    limit(1);assert.equal(await start('shrunk'),21);
    limit(2);start('replacement');assert.deepEqual(await ready('replacement'),args);
    finish('second');finish('replacement');
    assert.equal(await pending.get('second'),0);assert.equal(await pending.get('replacement'),0);
    limit(1);start('kill-host');await ready('kill-host');
    const ids=JSON.parse(read(join(root,'kill-host.pids')));
    const killed=powershell([
      '$owner,$cli,$descendant=@($env:GH_PIDS.Split(",") | ForEach-Object { [Diagnostics.Process]::GetProcessById([int]$_) })',
      '$null=$owner.Handle,$cli.Handle,$descendant.Handle',
      'try { $owner.Kill(); if (!$cli.WaitForExit(5000) -or !$descendant.WaitForExit(5000)) { throw "CLI 子进程树仍在运行" } }',
      'finally { foreach ($p in $descendant,$cli,$owner) { if (!$p.HasExited) { $p.Kill() }; $p.Dispose() } }'
    ].join('\n'),{GH_PIDS:ids.join(',')});
    passed(killed);assert.notEqual(await pending.get('kill-host'),0);
    start('reclaimed','Background');assert.deepEqual(await ready('reclaimed'),args);
    finish('reclaimed');assert.equal(await pending.get('reclaimed'),0);
    limit(0);
    for(const id of ['free1','free2','free3'])start(id);
    for(const id of ['free1','free2','free3'])assert.deepEqual(await ready(id),args);
    assert.equal(await start('invalid','background',['a','b']),10);
    start('interactive','foreground',['a','b']);assert.deepEqual(await ready('interactive'),['a','b']);
    route.lanes.foreground.read_only=true;writeFileSync(c.routing_config,JSON.stringify(route));
    start('configured','foreground');assert.ok((await ready('configured')).includes('read-only'));
  } finally {
    for(const id of pending.keys())finish(id);
    await Promise.all(pending.values());
  }
});
windowsTest('巡检 CLI 经真实回环代理调用自定义只读泳道并核对宿主回执',async t=>{
  const {c,db,p,root}=rig(t);
  const route=JSON.parse(read(c.routing_config));
  c.patrol.lane='diagnostics';
  route.lanes.diagnostics={...route.lanes.background,model:'fixture-diagnostics'};
  writeFileSync(c.routing_config,JSON.stringify(route));
  c.cred_proxy.fixture='target-unhealthy.json';
  mkdirSync(join(root,'scripts/ps'),{recursive:true});
  writeFileSync(c.lane_launcher,'\uFEFF'+String.raw`
if ($env:GUCHEN_CRED_PROXY_TOKEN) { exit 31 }
if ($args.Count -ne 6 -or (($args[0..4] -join ' ') -cne '-Lane diagnostics -ReadOnly -ReportModel -Forward')) { exit 32 }
[Console]::Error.WriteLine('GUCHEN_HUB_LANE_MODEL=fixture-diagnostics')
[Console]::Error.WriteLine('GUCHEN_HUB_LANE_READ_ONLY_ENFORCEMENT=host_sandbox')
[Console]::WriteLine('OFFLINE_REPORT')
exit 0
`);
  const server=proxy(c.cred_proxy,token,db);await once(server,'listening');
  try {
    c.cred_proxy.port=(server.address() as {port:number}).port;writeFileSync(p,JSON.stringify(c));
    assert.deepEqual(await runLane(c,'different-model','offline'),{status:'attempted_failed',reason:'runner_failed'});
    await assert.rejects(promisify(execFile)(process.execPath,[join(ROOT,'dist/prechecks/patrol-target.js'),'--config',p],
      {env:{...patrolEnv(),[TOKEN]:token},timeout:15000}),{code:1});
    assert.equal(db.prepare('SELECT ai_status FROM patrol_runs').get()?.ai_status,'completed');
    assert.equal(db.prepare('SELECT model FROM patrol_runs').get()?.model,'fixture-diagnostics');
    const status=spawnSync(process.execPath,[join(ROOT,'dist/control-plane/cli.js'),'status','--config',p],{encoding:'utf8'});
    passed(status);
    const timer=JSON.parse(status.stdout).定时器.find(row=>row.name==='default_target');
    assert.equal(timer.last_diagnosis_model,'fixture-diagnostics');
    assert.equal(timer.last_diagnosis_read_only_enforcement,'host_sandbox');
    assert.match(read(join(root,'memory/tasks/patrol-1.md')),/OFFLINE_REPORT/);
    assert.equal(db.prepare('SELECT status FROM outbox').get()?.status,'delivered');
  } finally {server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
});

windowsTest('真实 .cmd → Node → 原生子进程逐字符透传 Orca 参数，宿主退出后回收槽位和进程树',async t=>{
  const {root,c,p}=rig(t,'native',true);
  for(const path of ['dist/tools','src/tools','dist/control-plane','runtime/bin','scripts/ps']) mkdirSync(join(root,path),{recursive:true});
  for(const path of ['runtime/bin/codex.cmd','dist/tools/lane-launcher.js','dist/tools/build-lane-guard.js','src/tools/lane-guard.cs',
    '.env.example','dist/tools/toml-edit.js','dist/control-plane/config.js','dist/control-plane/env.js','scripts/ps/a1-unseal.ps1','scripts/ps/a1-common.ps1','scripts/ps/a1-toml.ps1']) {
    copyFileSync(join(ROOT,path),join(root,path));
  }
  for(const p of ['control-plane','prechecks','channels','cred-proxy']) {
    mkdirSync(join(root,'dist',p),{recursive:true});
    for(const name of readdirSync(join(ROOT,'dist',p)).filter(name=>name.endsWith('.js')))
      copyFileSync(join(ROOT,'dist',p,name),join(root,'dist',p,name));
  }
  copyFileSync(guardPath,join(root,'dist/tools',guardPath.split(sep).at(-1)!));
  const route=JSON.parse(read(c.routing_config)), lane=route.lanes.foreground;
  route.root_dir=root;route.model_catalog_path=join(root,'config/model-catalog.json');
  lane.codex_home=join(root,'runtime/codex-home-foreground');lane.max_concurrency=1;
  mkdirSync(lane.codex_home);writeFileSync(c.routing_config,JSON.stringify(route));
  const endpoint='https://fixture.invalid/巡检';
  writeFileSync(join(lane.codex_home,'config.toml'),[
    'model = "old"','model_provider = "guchen_hub_fg"','[model_providers.guchen_hub_fg]',
    'wire_api = "responses"','env_key = "GUCHEN_HUB_CODEX_FG_API_KEY"','base_url = "'+endpoint+'"'].join('\n'));
  const vendor=join(root,'runtime/npm/node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin');
  mkdirSync(vendor,{recursive:true});copyFileSync(process.execPath,join(vendor,'codex.exe'));
  passed(powershell([
    '. $env:GH_COMMON',
    "$fixture=ConvertTo-SecureString 'fixture-only' -AsPlainText -Force",
    "$box=@{endpoint_sha256=Get-A1UrlHash (Get-A1Url $env:GH_ENDPOINT);ciphertext=ConvertFrom-SecureString $fixture}",
    "[IO.File]::WriteAllText($env:GH_BOX,($box|ConvertTo-Json))"
  ].join('\n'),{GH_COMMON:join(root,'scripts/ps/a1-common.ps1'),GH_BOX:join(lane.codex_home,'api-key.dpapi'),GH_ENDPOINT:endpoint}));
  const runner=join(root,'runner.cjs'), pidFile=join(root,'child.json');
  writeFileSync(runner,[
    "const fs=require('node:fs'),cp=require('node:child_process');",
    "if(process.env.GH_HOLD){const p=cp.spawn(process.execPath,['-e','setTimeout(()=>{},60000)'],{stdio:'ignore'});",
    "fs.writeFileSync(process.env.GH_HOLD,JSON.stringify([process.pid,p.pid]));setTimeout(()=>{},60000);}",
    "else process.stdout.write(JSON.stringify({args:process.argv.slice(2),ok:process.env.GUCHEN_HUB_CODEX_FG_API_KEY==='fixture-only',",
    "clean:!process.env.GEMINI_API_KEY && !process.env.GUCHEN_CRED_PROXY_TOKEN && !process.env.NODE_DEBUG && !process.env.NODE_OPTIONS,",
    "pwsh:require('node:path').basename(process.env.Path.split(';')[0])}));"
  ].join('\n'));
  const hookKey=JSON.stringify(join(root,'hooks.json')+':session_start:0:0');
  const hook=`hooks={${hookKey}={enabled=false}}`;
  const args=['app-server','-c',hook,'-c','flags=["a,b","q r"]','尾部\\',''];
  const shim=join(root,'runtime/bin/codex.cmd');
  const quote=(a:string)=>'"'+a.replace(/(\\*)"/g,'$1$1\\"').replace(/(\\+)$/,'$1$1')+'"';
  const command='"'+[shim,runner,...args].map(quote).join(' ')+'"';
  const env={SystemRoot:process.env.SystemRoot!,LOCALAPPDATA:process.env.LOCALAPPDATA!,Path:process.env.Path!,
    ComSpec:process.env.ComSpec!,PATHEXT:process.env.PATHEXT!,windir:process.env.windir!,
    TEMP:process.env.TEMP!,TMP:process.env.TMP!,USERPROFILE:process.env.USERPROFILE!,GEMINI_API_KEY:'fixture-other',[TOKEN]:'fixture-proxy'};
  const debugEnv={...env,NODE_DEBUG:'child_process',NODE_OPTIONS:'--invalid-fixture-option'};
  const r=spawnSync(process.env.ComSpec!,['/d','/v:off','/s','/c',command],
    {encoding:'utf8',windowsVerbatimArguments:true,env:debugEnv,timeout:20000});
  assert.doesNotMatch(r.stderr,/fixture-only|fixture-proxy|fixture-other|CHILD_PROCESS \d+/i);
  passed(r);assert.deepEqual(JSON.parse(r.stdout),{args,ok:true,clean:true,pwsh:'pwsh'});
  assert.match(read(join(lane.codex_home,'config.toml')),/model = "gpt-/);
  const launcher=join(root,'dist/tools/lane-launcher.js');
  const direct=spawnSync(process.execPath,[launcher,'foreground',runner],
    {env:{...env,NODE_DEBUG:'child_process'},encoding:'utf8',timeout:10000});
  assert.equal(direct.status,10);assert.doesNotMatch(direct.stderr,/fixture-only|fixture-proxy|fixture-other|CHILD_PROCESS \d+/i);
  const owner=spawn(process.execPath,[launcher,'foreground',runner],{env:{...env,GH_HOLD:pidFile},stdio:['ignore','ignore','pipe']});
  let ownerError='';owner.stderr.on('data',chunk=>{ownerError+=chunk;});
  const exit=once(owner,'exit');t.after(()=>{if(owner.exitCode===null) owner.kill();});
  for(let i=0;i<200 && owner.exitCode===null && !existsSync(pidFile);i++) await new Promise(r=>setTimeout(r,50));
  assert.ok(existsSync(pidFile),'宿主未启动测试子进程，退出码 '+owner.exitCode+' '+ownerError);
  const pids:number[]=JSON.parse(read(pidFile));
  const busy=spawnSync(process.execPath,[launcher,'foreground',runner],{encoding:'utf8',env,timeout:5000});assert.equal(busy.status,21);
  owner.kill();await exit;
  const live=(pid:number)=>{try{process.kill(pid,0);return true;}catch{return false;}};
  for(let i=0;i<100 && pids.some(live);i++) await new Promise(r=>setTimeout(r,50));
  assert.ok(!pids.some(live),'存在孤儿进程');
  const again=spawnSync(process.execPath,[launcher,'foreground',runner],
    {encoding:'utf8',env:{...env,NODE_OPTIONS:'--no-warnings',NODE_DEBUG:'unused-fixture-category'},timeout:10000});
  passed(again);assert.equal(JSON.parse(again.stdout).clean,true);
  // 同一个隔离仓库验证后台与 agy 的原生 argv、模型同步和认证隔离。
  const native=join(root,'echo.cs'), fake=join(root,'echo.exe');
  writeFileSync(native,[
    'using System; using System.Text; class Echo {',
    'static void Print(string value) { Console.WriteLine(Convert.ToBase64String(Encoding.UTF8.GetBytes(value))); }',
    'static void Main(string[] args) {',
    'string hold=Environment.GetEnvironmentVariable("GH_HOLD");',
    'if(hold!=null) { System.IO.File.WriteAllText(hold,"ready"); System.Threading.Thread.Sleep(60000); }',
    'if(Environment.GetEnvironmentVariable("GH_AGY_ENV")=="1") {',
    'Console.WriteLine("AGY");',
    'if(Environment.GetEnvironmentVariable("GH_REPORT_HUB")=="1")',
    'foreach(var k in new[]{"HUB_ROOT","HUB_ENV_FILE","HUB_AGY_BIN"}) Print(Environment.GetEnvironmentVariable(k) ?? "<unset>");',
    'foreach(var k in new[]{"GEMINI_API_KEY","GOOGLE_GEMINI_BASE_URL","GEMINI_HOME","GOOGLE_APPLICATION_CREDENTIALS",',
    '"ANTHROPIC_BASE_URL","OTHER_VENDOR_API_KEY","HOME","USERPROFILE"}) Print(Environment.GetEnvironmentVariable(k) ?? "<unset>");',
    'if(args.Length > 1 && args[0]=="--settings") Print(System.IO.File.ReadAllText(args[1]));',
    '} else {',
    'string[] keys={"GUCHEN_HUB_CODEX_FG_API_KEY","GUCHEN_HUB_CODEX_BG_API_KEY","GEMINI_API_KEY"};',
    'foreach(var k in keys) if(Environment.GetEnvironmentVariable(k)=="fixture-only") Console.WriteLine(k);',
    '} foreach(var a in args) Print(a); }}'
  ].join('\n'));
  passed(spawnSync(join(process.env.SystemRoot!,'Microsoft.NET/Framework64/v4.0.30319/csc.exe'),
    ['/nologo','/out:'+fake,native],{encoding:'utf8'}));
  const localApp=join(root,'local-app'), agyBin=join(localApp,'agy/bin');
  mkdirSync(agyBin,{recursive:true});copyFileSync(fake,join(agyBin,'agy.exe'));
  copyFileSync(fake,join(vendor,'codex.exe'));
  const invoke=(id:string,input:string[],extra:NodeJS.ProcessEnv={})=>spawnSync(process.execPath,[launcher,id,...input],
    {env:{...env,HUB_AGY_BIN:join(agyBin,'agy.exe'),...extra},encoding:'utf8',timeout:15000});
  const decode=(output:string)=>{
    const [key,...encoded]=output.trim().split(/\r?\n/);
    return [key,...encoded.map(x=>Buffer.from(x,'base64').toString('utf8'))];
  };
  const runNative=(id:string,input:string[],extra?:NodeJS.ProcessEnv)=>{
    const result=invoke(id,input,extra);passed(result);return decode(result.stdout);
  };
  const bg=route.lanes.background, agy=route.lanes.agy;
  const geminiHome=join(root,'runtime/gemini-home');
  const parentProfile=join(root,'runtime/profile-foreground');
  const userHome=userInfo().homedir;
  const nativeEnv={GH_AGY_ENV:'1',HOME:parentProfile,USERPROFILE:parentProfile,GEMINI_HOME:'fixture-home',
    GOOGLE_GEMINI_BASE_URL:'https://fixture-override.invalid',GOOGLE_APPLICATION_CREDENTIALS:'fixture-file',
    ANTHROPIC_BASE_URL:'https://fixture-anthropic.invalid',OTHER_VENDOR_API_KEY:'fixture-key'};
  const nativeExpected=['AGY',...Array<string>(6).fill('<unset>'),userHome,userHome];
  const acp=['acp','--fixture','中文'];
  agy.max_concurrency=1;
  agy.model_provider='account';
  delete agy.gemini_home;
  writeFileSync(c.routing_config,JSON.stringify(route));
  assert.equal(invoke('agy',acp,{HUB_AGY_BIN:join(root,'missing-app','agy.exe')}).status,20);
  for(const args of [['--version'],acp]) {
    assert.deepEqual(runNative('agy',args,nativeEnv),[...nativeExpected,...args]);
  }
  const nativePath=join(agyBin,'agy.exe'), shadowDir=join(root,'runtime/pwsh');
  mkdirSync(shadowDir,{recursive:true});copyFileSync(process.execPath,join(shadowDir,'agy.exe'));
  const envFile=join(root,'launch.env');
  writeFileSync(envFile,'HUB_ORCA_PORT=23477\n');
  const pathKey=Object.keys(env).find(k=>k.toLowerCase()==='path') ?? 'Path';
  const basePath=env[pathKey] ?? '';
  const reportEnv={...nativeEnv,GH_REPORT_HUB:'1',HUB_ROOT:relative(process.cwd(),root),HUB_ENV_FILE:'launch.env',
    HUB_AGY_BIN:'agy',[pathKey]:agyBin+';'+basePath};
  const expectedReport=['AGY',root,envFile,nativePath,...nativeExpected.slice(1),...acp];
  assert.deepEqual(runNative('agy',acp,reportEnv),expectedReport);
  assert.equal(invoke('agy',acp,{...reportEnv,[pathKey]:''}).status,20);
  const relativeAgyBin=relative(process.cwd(),agyBin);
  assert.equal(invoke('agy',acp,{...reportEnv,[pathKey]:relativeAgyBin}).status,20);
  assert.deepEqual(runNative('agy',acp,{...reportEnv,[pathKey]:'"'+relativeAgyBin+'";'+reportEnv[pathKey]}),expectedReport);
  const noOriginalAgy=powershell([
    '. "$env:GH_PS_DIR\\a1-common.ps1"',
    '. "$env:GH_PS_DIR\\a1-child.ps1"',
    'function Set-A1Paths { $env:Path="$env:GH_SHADOW;$env:Path" }',
    'exit (Invoke-A1Child @{lane="agy";argv=@("acp")})'
  ].join('\n'),{...reportEnv,HUB_NODE_BIN:process.execPath,[pathKey]:'',GH_PS_DIR:join(ROOT,'scripts/ps'),GH_SHADOW:shadowDir});
  assert.equal(noOriginalAgy.status,20,noOriginalAgy.stdout+noOriginalAgy.stderr);
  const boundShim=join(root,'runtime/bin/agy.cmd');
  passed(powershell('. $env:GH_COMMON; [IO.File]::WriteAllText($env:GH_SHIM,(Get-A1AgyShim (Read-A1Routing)))',
    {...reportEnv,GH_COMMON:join(root,'scripts/ps/a1-common.ps1'),GH_SHIM:boundShim}));
  const bound=spawnSync(process.env.ComSpec!,['/d','/v:off','/s','/c','"'+[boundShim,...acp].map(quote).join(' ')+'"'],
    {env:{...env,...reportEnv,HUB_NODE_BIN:process.execPath,[pathKey]:shadowDir+';'+basePath},encoding:'utf8',
      windowsVerbatimArguments:true,timeout:15000});
  passed(bound);
  assert.deepEqual(decode(bound.stdout),expectedReport);

  agy.read_only=true;writeFileSync(c.routing_config,JSON.stringify(route));
  assert.deepEqual(runNative('agy',['提示词'],nativeEnv),[...nativeExpected,'--mode','plan','--sandbox','--print','提示词']);
  delete agy.read_only;writeFileSync(c.routing_config,JSON.stringify(route));
  assert.equal(existsSync(geminiHome),false);

  const a1=powershell([
    '. "$env:GH_PS_DIR\\init-a1-credentials.ps1"',
    '. "$env:GH_PS_DIR\\a1-child.ps1"',
    '$A1Root=$env:GH_ROOT',
    '$cfg=Read-A1Routing',
    'function Read-Host { throw "native must not prompt for credentials" }',
    'function Get-A1Envelope { throw "native must not read an envelope" }',
    'function Set-A1ChildSecret { throw "native must not decrypt credentials" }',
    'function Enter-A1Lock {}',
    'function Exit-A1Lock {}',
    '$inputs=@{}',
    'Read-A1LaneInputs $cfg @("agy") $inputs @{}',
    'if ($inputs.Count -ne 0 -or !(Get-A1AgyShim $cfg)) { throw "native shim or credential inputs" }',
    '$cfg.lanes.agy | Add-Member -NotePropertyName enabled -NotePropertyValue $false',
    'if (Get-A1AgyShim $cfg) { throw "disabled agy must not install a shim" }',
    '$cfg.lanes.agy.enabled=$true',
    'Clear-A1Auth',
    'exit (Invoke-A1Native @{argv=@("acp")} "agy" $cfg (Get-A1Lane $cfg "agy") $false)'
  ].join('\n'),{...nativeEnv,GEMINI_API_KEY:'fixture-other',HUB_AGY_BIN:join(agyBin,'agy.exe'),HUB_ROOT:root,GH_ROOT:root,GH_PS_DIR:join(ROOT,'scripts/ps')});
  passed(a1);
  assert.deepEqual(decode(a1.stdout),[...nativeExpected,'acp']);
  assert.equal(existsSync(geminiHome),false);

  const nativeHold=join(root,'agy-held');
  const agyOwner=spawn(process.execPath,[launcher,'agy',...acp],
    {env:{...env,...nativeEnv,HUB_AGY_BIN:join(agyBin,'agy.exe'),GH_HOLD:nativeHold},stdio:'ignore'});
  const agyExit=once(agyOwner,'exit');
  try {
    const deadline=Date.now()+10000;
    while(!existsSync(nativeHold) && agyOwner.exitCode===null && Date.now()<deadline) await new Promise(r=>setTimeout(r,40));
    assert.ok(existsSync(nativeHold),'native agy 未取得泳道槽位');
    assert.equal(invoke('agy',['--version'],nativeEnv).status,21);
  } finally {
    if (agyOwner.exitCode===null) agyOwner.kill();
    await agyExit;
  }
  assert.deepEqual(runNative('agy',acp,nativeEnv),[...nativeExpected,...acp]);

  c.agy_auth_mode='isolated';writeFileSync(p,JSON.stringify(c));
  bg.codex_home=join(root,'runtime/codex-home-background');agy.gemini_home=geminiHome;
  agy.model_provider='gemini';writeFileSync(c.routing_config,JSON.stringify(route));
  for(const args of [['--version'],acp]) assert.equal(invoke('agy',args).status,20);
  for(const dir of [bg.codex_home,agy.gemini_home]) {
    mkdirSync(dir,{recursive:true});copyFileSync(join(lane.codex_home,'api-key.dpapi'),join(dir,'api-key.dpapi'));
  }
  writeFileSync(join(bg.codex_home,'config.toml'),read(join(lane.codex_home,'config.toml'))
    .replaceAll(lane.provider_name,bg.provider_name).replaceAll('_FG_','_BG_'));
  writeFileSync(join(agy.gemini_home,'endpoint.json'),JSON.stringify({base_url:endpoint}));
  const settings=join(agy.gemini_home,'settings.json');
  writeFileSync(settings,JSON.stringify({modelProvider:'gemini',ui:{locale:'zh'}}));
  route.modes[route.active_mode].lanes.agy.model='fixture model';writeFileSync(c.routing_config,JSON.stringify(route));
  assert.deepEqual(runNative('background',['--sandbox=danger-full-access']),['GUCHEN_HUB_CODEX_BG_API_KEY','exec',
    '--strict-config','--ephemeral','--skip-git-repo-check','--sandbox','read-only','--model',route.modes[route.active_mode].lanes.background.model,'--','--sandbox=danger-full-access']);
  const agyEnv={GH_AGY_ENV:'1',HOME:parentProfile,USERPROFILE:parentProfile};
  const isolatedExpected=['AGY','fixture-only',endpoint,...Array<string>(4).fill('<unset>')];
  const isolatedAcp=runNative('agy',acp,agyEnv);
  const boundSettings=read(settings);
  assert.deepEqual(isolatedAcp,[...isolatedExpected,geminiHome,geminiHome,boundSettings,'--settings',settings,...acp]);
  assert.deepEqual(runNative('agy',['--version'],agyEnv),
    [...isolatedExpected,geminiHome,geminiHome,boundSettings,'--settings',settings,'--version']);
  assert.deepEqual(runNative('agy',['--print','测试, "引号"']),['GEMINI_API_KEY','--settings',settings,'--print','测试, "引号"']);
  writeFileSync(settings,JSON.stringify({modelProvider:'account'}));
  for(const args of [['--version'],acp]) assert.equal(invoke('agy',args).status,10);
  writeFileSync(settings,boundSettings);
  const agyEndpoint=join(geminiHome,'endpoint.json');
  rmSync(agyEndpoint);
  for(const args of [['--version'],acp]) assert.equal(invoke('agy',args).status,20);
  for(const badUrl of ['file:///fixture','https://unbound.invalid']) {
    writeFileSync(agyEndpoint,JSON.stringify({base_url:badUrl}));
    for(const args of [['--version'],acp]) assert.equal(invoke('agy',args).status,10);
  }
  writeFileSync(agyEndpoint,JSON.stringify({base_url:endpoint}));
  const agyShim=join(root,'runtime/bin/agy.cmd');
  passed(powershell('. $env:GH_COMMON; [IO.File]::WriteAllText($env:GH_SHIM,(Get-A1Shim agy))',
    {GH_COMMON:join(root,'scripts/ps/a1-common.ps1'),GH_SHIM:agyShim}));
  const agyRun=spawnSync(process.env.ComSpec!,['/d','/v:off','/s','/c','"'+quote(agyShim)+' --version"'],
    {windowsVerbatimArguments:true,encoding:'utf8',env:{...debugEnv,HUB_AGY_BIN:join(agyBin,'agy.exe')},timeout:15000});
  assert.doesNotMatch(agyRun.stderr,/fixture-only|fixture-proxy|fixture-other|CHILD_PROCESS \d+/i);
  passed(agyRun);assert.match(agyRun.stdout,/^GEMINI_API_KEY\r?\n/);
  const unseal=join(root,'scripts/ps/a1-unseal.ps1');
  const cp437="[Console]::SetIn([IO.StreamReader]::new([Console]::OpenStandardInput(),[Text.Encoding]::GetEncoding(437))); & $env:GH_UNSEAL; exit $LASTEXITCODE";
  for(const id of ['foreground','agy']) {
    const probe=(url:string)=>spawnSync(ps,['-NoProfile','-NonInteractive','-Command',cp437],{env:{...env,GH_UNSEAL:unseal},
      input:JSON.stringify({lane:id,provider:lane.provider_name,url}),encoding:'utf8',timeout:10000});
    for(const url of [endpoint,'https://fixture.invalid/不同']) {
      const result=probe(url);
      assert.equal(result.status,url===endpoint?0:10);
      assert.equal(result.stdout,url===endpoint?'fixture-only':'');
    }
    const path=id==='agy'?join(agy.gemini_home,'endpoint.json'):join(lane.codex_home,'config.toml');
    writeFileSync(path,read(path).replace(endpoint,'https://changed.invalid'));
    const changed=probe(endpoint);
    assert.equal(changed.status,10);assert.equal(changed.stdout,'');
  }
  assert.deepEqual(JSON.parse(read(settings)),{modelProvider:'gemini',model:'fixture model',ui:{locale:'zh'}});

});
test('统一守护进程离线启动、回环鉴权、健康巡检、夜间草案及优雅退出',async t=>{
  const {root,c,p,db}=rig(t);
  c.dreaming.enabled=true;c.dreaming.utc_time='00:00';c.patrol.interval_sec=1;
  writeFileSync(p,JSON.stringify(c));
  const child=fork(join(ROOT,'dist/control-plane/daemon.js'),['--config',p],{
    silent:true,env:{...patrolEnv(),[TOKEN]:token}});
  const done=once(child,'exit');
  t.after(()=>{if(child.exitCode===null) child.kill();});
  let logs='';child.stdout!.on('data',s=>logs+=s);
  async function wait(check:()=>boolean) {
    const max=Date.now()+10000;
    while(!check() && Date.now()<max) await new Promise(r=>setTimeout(r,50));
    assert.ok(check(),logs);
  }
  await wait(()=>logs.includes('hub.ready'));
  const {port}=JSON.parse(logs.split('\n').find(s=>s.includes('hub.ready'))!);
  assert.equal((await fetch('http://127.0.0.1:'+port+ACTION)).status,401);
  const draft=join(root,'memory/dreaming-drafts',new Date().toISOString().slice(0,10)+'.md');
  await wait(()=>existsSync(draft) && Number(db.prepare('SELECT count(*) n FROM patrol_runs WHERE status=?').get('healthy')?.n)>=2);
  assert.deepEqual(db.prepare('SELECT last_status FROM timers ORDER BY name').all().map(row=>row.last_status),['healthy','completed']);
  assert.equal(db.prepare('SELECT count(*) n FROM events_inbox').get()?.n,0);
  child.send('shutdown');assert.equal((await done)[0],0);assert.match(logs,/hub.stopped/);
  assert.equal(db.prepare("SELECT count(*) n FROM lane_locks WHERE lane='patrol_loop:default_target'").get()?.n,0);
});

test('守护进程在巡检租约冲突和退避期间仍独立投递到期通知',async t=>{
  const {root,c,p,db}=rig(t);
  assert.ok(acquire(db,'patrol_loop:default_target',60_000));
  const child=fork(join(ROOT,'dist/control-plane/daemon.js'),['--config',p],{
    silent:true,env:{...patrolEnv(),[TOKEN]:token}});
  const done=once(child,'exit');
  let logs='';child.stdout!.on('data',s=>logs+=s);
  async function wait(check:()=>boolean) {
    const until=Date.now()+10_000;
    while(!check() && Date.now()<until) await new Promise(r=>setTimeout(r,50));
    assert.ok(check(),logs);
  }
  try {
    await wait(()=>logs.includes('patrol.retry'));
    new ChannelRegistry([]).enqueue(db,'daemon-due','独立投递',['orca-local']);
    const due=Date.now()+1200;
    db.prepare('UPDATE outbox SET next_attempt=?').run(due);
    const path=inboxPath(root,db);
    assert.equal(existsSync(path),false);
    await wait(()=>db.prepare('SELECT status FROM outbox').get()?.status==='delivered');
    assert.ok(Date.now()>=due);
    assert.match(read(path),/独立投递/);
    assert.equal(db.prepare('SELECT count(*) n FROM patrol_runs').get()?.n,0);
    assert.equal(c.cred_proxy.port,0);
    child.send('shutdown');
    assert.equal((await done)[0],0);
  } finally { if(child.exitCode===null) child.kill(); }
});

test('print-env 只披露有效的非敏感配置，agy 认证更新正确的环境文件',t=>{
  const {root}=rig(t);
  const envFile=join(root,'alternate.env');
  writeFileSync(envFile,'# preserve comment\nHUB_AGY_AUTH_MODE=isolated\nHUB_PATROL_COMMAND=\'["node","fixture-argument-marker"]\'\nHUB_PROXY_TOKEN_ENV=CUSTOM_FIXTURE_TOKEN\n');
  const sensitive='offline-test-token-value'.repeat(3);
  const env={...cleanEnv(),HUB_ROOT:root,HUB_ENV_FILE:envFile,CUSTOM_FIXTURE_TOKEN:sensitive,[TOKEN]:sensitive};
  const cli=(...args:string[])=>spawnSync(process.execPath,[join(ROOT,'dist/control-plane/cli.js'),...args],{env,encoding:'utf8'});
  for(const flags of [[],['--json']]) {
    const result=cli('print-env',...flags);passed(result);
    assert.ok(!result.stdout.includes(sensitive) && !result.stderr.includes(sensitive));
    assert.doesNotMatch(result.stdout,/fixture-argument-marker/);
  }
  const result=cli('set-agy-auth','native');passed(result);
  assert.match(read(envFile),/^# preserve comment\nHUB_AGY_AUTH_MODE=native/m);
  assert.equal(JSON.parse(cli('print-env','--json').stdout).agy_auth_mode,'native');
});

test('默认守护在没有令牌的情况下启动，跳过巡检和复盘，接受正常关闭',async t=>{
  const {root,p,db}=rig(t);
  writeFileSync(p,'{}');
  const child=fork(join(ROOT,'dist/control-plane/daemon.js'),['--config',p],{
    silent:true,env:{...cleanEnv(),HUB_PATROL_ENABLED:'false',HUB_DREAMING_ENABLED:'false',HUB_OUTBOX_CHANNELS:''},
    execArgv:['--import','data:text/javascript,const set=globalThis.setTimeout;globalThis.setTimeout=(fn,ms,...args)=>{if(ms===2147483647)throw Error(%22legacy shutdown timer%22);return set(fn,ms,...args);}']});
  const done=once(child,'exit');
  let logs='';child.stdout!.on('data',chunk=>{logs+=chunk;});
  t.after(()=>{if(child.exitCode===null) child.kill();});
  const until=Date.now()+10000;
  while(!logs.includes('hub.ready') && child.exitCode===null && Date.now()<until)
    await new Promise(resolve=>setTimeout(resolve,40));
  const ready=JSON.parse(logs.split('\n').find(line=>line.includes('hub.ready')) ?? '{}');
  assert.deepEqual([ready.patrol,ready.dreaming,ready.outbox,ready.port],[false,false,[],undefined]);
  assert.equal(db.prepare('SELECT count(*) n FROM patrol_runs').get()?.n,0);
  assert.equal(existsSync(join(root,'memory/dreaming-drafts')),false);
  child.send('shutdown');assert.equal((await done)[0],0);
});

test('通用目标以自定义端点执行 command 采集，并仅投影配置的服务',async t=>{
  const {c,db,root,p}=rig(t);
  writeFileSync(join(root,'.env'),[
    'HUB_PATROL_ENABLED=true','HUB_PROXY_MODE=command','HUB_PATROL_TARGET_NAME=warehouse',
    'HUB_PATROL_ENDPOINT_PATH=/v1/warehouse','HUB_PATROL_ALLOWED_SERVICES=custom_service',
    'HUB_PATROL_COMMAND='+ "'" + JSON.stringify([process.execPath,'collector.cjs']) + "'",
    'HUB_PROXY_TOKEN_ENV=FIXTURE_COMMAND_TOKEN'
  ].join('\n'));
  writeFileSync(join(root,'collector.cjs'),[
    'if (process.env.FIXTURE_COMMAND_TOKEN) process.exit(9);',
    'const rows = [process.env.HUB_PATROL_ALLOWED_SERVICES,"outside_allowlist"];',
    'console.log(JSON.stringify({containers:rows.map(name=>({name,state:"running",health:"healthy",restart_count:0,sampled_at:new Date().toISOString(),secret:"fixture"}))}));'
  ].join('\n'));
  const custom=config(p);
  custom.patrol.wake_ai_on_anomaly=false;
  const before=process.env.FIXTURE_COMMAND_TOKEN;
  process.env.FIXTURE_COMMAND_TOKEN=token;
  try {
    const fixtureRows=await snapshot(c.cred_proxy);
    assert.deepEqual(fixtureRows.containers.map(row=>row.name),NAMES);
    const server=proxy(custom.cred_proxy,token,db);
    await once(server,'listening');
    try {
      custom.cred_proxy.port=(server.address() as {port:number}).port;
      const sample=await fetchSnapshot(custom,token);
      assert.deepEqual(sample.containers.map(row=>row.name),['custom_service']);
      assert.doesNotMatch(JSON.stringify(sample),/secret|outside_allowlist/);
      assert.equal(await patrol(custom,db,token),0);
      const timer=db.prepare('SELECT last_status,last_occurrence_id FROM timers WHERE name=?').get('warehouse');
      assert.equal(timer?.last_status,'healthy');assert.match(String(timer?.last_occurrence_id),/^warehouse:manual:/);
    } finally {server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
  } finally {
    if(before===undefined) delete process.env.FIXTURE_COMMAND_TOKEN;
    else process.env.FIXTURE_COMMAND_TOKEN=before;
  }
});


test('Git 子进程按显式部署配置剔除默认与自定义代理令牌', t => {
  const f=devRig(t);
  const custom='FIXTURE_GIT_PROXY_TOKEN';
  f.c.cred_proxy.token_env=custom;
  writeFileSync(f.p,JSON.stringify(f.c));
  const preload=join(f.root,'git-environment.mjs');
  writeFileSync(preload,`
    import assert from 'node:assert/strict';
    import child from 'node:child_process';
    import {syncBuiltinESMExports} from 'node:module';
    const spawn = child.spawn;
    child.spawn = (...args) => {
      const [exe, argv, {env}] = args;
      if (exe === 'git' || argv[0] === '--git') {
        assert.equal(Object.keys(env).some(key => [${JSON.stringify(TOKEN)},${JSON.stringify(custom)}].includes(key.toUpperCase())),false);
        assert.equal(env.HUB_ROOT,process.env.GH_FIXTURE_ROOT);
      }
      return spawn(...args);
    };
    syncBuiltinESMExports();
  `);
  const result=spawnSync(process.execPath,['--import',pathToFileURL(preload).href,
    ...f.cliArgs('dev-create','--title','离线凭据环境','--repo',f.repo)],
    {encoding:'utf8',env:{...f.env,GH_FIXTURE_ROOT:f.root,[TOKEN]:token,[custom]:token}});
  passed(result);
  assert.equal(JSON.parse(result.stdout).id,'W1');
});

test('工单在首次调用前绑定 Orca 环境，后续派单和对账拒绝漂移', t => {
  const f=devRig(t);
  f.c.dev_flow.orca_environment='fixture-first';
  f.create('--skip-research');
  const timeout:OrcaRunner=command=>{
    assert.equal(f.flow().orca_env,'fixture-first');
    assert.equal(command.args[3],'fixture-first');
    return command.args[1]==='worker-start' ? {status:1,stdout:'',stderr:'fixture timeout'} : f.runner(command);
  };
  assert.throws(()=>f.start('implement','W1',{},timeout),/fixture timeout/);
  assert.equal(f.flow().orca_run_id,'run_fixture');
  assert.equal(f.json('dev-status','--json')[0].orca_env,'fixture-first');
  const second={...f.c,dev_flow:{...f.c.dev_flow,orca_environment:'fixture-second'}};
  const unexpected=()=>assert.fail('环境冲突时发生了 Orca 调用');
  assert.throws(()=>reconcileDispatch(f.db,second,1,{abandon:true,reason:'离线验证'},unexpected),/fixture-first.*fixture-second/);
  const original:OrcaRunner=command=>{
    assert.equal(command.args[3],'fixture-first');
    const byAction={
      'request-show':{requestId:command.args[5],state:'absent'},
      'task-list':{runId:'run_fixture',count:1,tasks:[{id:'task_fixture_2',run_id:'run_fixture',status:'pending'}]},
      'dispatch-show':{dispatch:null}
    };
    assert.ok(Object.hasOwn(byAction,command.args[1]!));
    return {status:0,stdout:JSON.stringify({ok:true,result:byAction[command.args[1]!]}),stderr:''};
  };
  assert.equal(reconcileDispatch(f.db,f.c,1,{abandon:true,reason:'原请求确认未启动'},original)?.status,'failed');
  assert.throws(()=>dispatchStep(f.db,second,'W1',{step:'implement'},unexpected),/fixture-first.*fixture-second/);
  f.start('implement');
  assert.equal(f.calls.at(-1)?.args[3],'fixture-first');
});

test('返修上限为零仍可在首次实施失败后恢复实施',t=>{
  const f=devRig(t);
  f.c.dev_flow.max_rework=0;
  writeFileSync(f.p,JSON.stringify(f.c));
  f.create('--skip-research');
  f.json('dev-settle',String(f.start('implement').dispatch_id),'--outcome','failed','--error','首次实施失败');
  assert.equal(f.flow().stage,'paused');
  f.settle(f.start('implement').dispatch_id,'--commit',f.candidate());
  f.settle(f.start('review').dispatch_id,'--verdict','rejected');
  f.fails(/0 轮上限/,'dev-dispatch','W1','--step','rework');
  assert.equal(f.flow().rework_count,0);
});

test('CLI 留存自定义通道入队，注册消费者后领取投递',t=>{
  const f=devRig(t), name='fixture-custom';
  f.c.outbox.active_channels=[name];
  writeFileSync(f.p,JSON.stringify(f.c));
  f.create();
  f.json('dev-settle',String(f.start('research').dispatch_id),'--outcome','failed','--error','离线失败通知');
  const saved=()=>f.db.prepare('SELECT channel,status,failures,lease_until,delivery_id FROM outbox WHERE channel=?').get(name);
  assert.deepEqual([saved()?.status,saved()?.failures,saved()?.lease_until],['pending',0,null]);
  const delivered:string[]=[];
  registerChannel(name,()=>({name,deliver:notice=>{delivered.push(notice.delivery_id);}}));
  createChannelRegistry(f.root,[name]).flush(f.db,Date.now,[name]);
  assert.deepEqual(delivered,[saved()?.delivery_id]);
  assert.equal(saved()?.status,'delivered');
});

test('巡检禁用时可留空白名单和传输设置，启用时拒绝无效配置',t=>{
  const {p}=rig(t);
  const env={...cleanEnv(),HUB_PATROL_ENABLED:'false',HUB_PATROL_ALLOWED_SERVICES:'',
    HUB_PROXY_PORT:'',HUB_PATROL_COMMAND:'[',HUB_PATROL_SSH_TIMEOUT_SEC:'',HUB_PATROL_ENDPOINT_PATH:''};
  const cli=(settings:NodeJS.ProcessEnv)=>spawnSync(process.execPath,
    [join(ROOT,'dist/control-plane/cli.js'),'resolve-role','research','--config',p],{env:settings,encoding:'utf8'});
  const disabled=cli(env);passed(disabled);assert.equal(JSON.parse(disabled.stdout).role,'research');
  assert.equal(cli({...env,HUB_PATROL_ENABLED:'true'}).status,1);
  assert.equal(cli({...cleanEnv(),HUB_PATROL_ENABLED:'true',HUB_PATROL_ALLOWED_SERVICES:''}).status,1);
});

test('所有模块关闭的守护进程等待显式 AbortSignal',async t=>{
  const {c}=rig(t);
  c.patrol.enabled=false;
  c.dreaming.enabled=false;
  c.outbox.active_channels=[];
  const stop=new AbortController();
  let stopped=false;
  const running=serve(c,'',stop.signal).then(()=>{stopped=true;});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(stopped,false);
  stop.abort();
  await running;
  assert.equal(stopped,true);
});


windowsTest('Orca 服务剔除两种代理令牌并从实际包生成隔离数据目录包装器',t=>{
  const {c,root}=rig(t);
  const explicit=join(root,'config/serve.fixture.json');
  const custom='FIXTURE_ORCA_PROXY_TOKEN';
  const nativeDir=join(root,'native-agy'), gemini=join(root,'different-gemini-home');
  mkdirSync(nativeDir);mkdirSync(gemini);
  const agy=join(nativeDir,'agy.exe');
  copyFileSync(process.execPath,agy);
  c.agy_auth_mode='native';
  c.cred_proxy.token_env=custom;
  writeFileSync(explicit,JSON.stringify(c));
  const route=JSON.parse(read(c.routing_config));
  route.lanes.agy.gemini_home=gemini;
  writeFileSync(c.routing_config,JSON.stringify(route));
  const observation=join(root,'service-env.json');
  const bootstrap=join(root,'bootstrap'), bootstrapConfig=join(bootstrap,'config/service.json');
  mkdirSync(join(bootstrap,'config'),{recursive:true});
  copyFileSync(explicit,bootstrapConfig);
  const defaultEnvFile=join(bootstrap,'.env'), customEnvFile=join(root,'override file.env');
  writeFileSync(defaultEnvFile,'HUB_ROOT=..\nHUB_ORCA_PORT=23451\n');
  writeFileSync(customEnvFile,'HUB_ORCA_PORT=23452\n');
  writeFileSync(join(root,'serve'),`
    const env=process.env;
    Promise.all([import('node:fs'), import('node:child_process')]).then(([fs, cp])=>{
      const settings=JSON.parse(cp.execFileSync(process.execPath,[env.GH_CLI,'print-env','--json']));
      fs.writeFileSync(env.GH_OBSERVATION,JSON.stringify({
        tokenPresent:Boolean(env.${TOKEN} || env.${custom}),root:env.HUB_ROOT,
        config:env.HUB_CONFIG_PATH,agy:env.HUB_AGY_BIN,envFile:env.HUB_ENV_FILE,
        port:settings.orca_serve.port, args:process.argv.slice(2), path:env.Path.split(';')
      }));
    });
  `);
  const runServe=(command:string,extra:NodeJS.ProcessEnv)=>powershell([
    '$env:Path = "$env:GH_GEMINI;$env:GH_NATIVE;$env:Path"',
    command,
    'exit $LASTEXITCODE'
  ].join('\n'),{HUB_ORCA_BIN:process.execPath,HUB_AGY_BIN:'agy',
    GH_GEMINI:gemini,GH_NATIVE:nativeDir,GH_SERVE:join(ROOT,'scripts/ps/start-orca-serve.ps1'),
    GH_CLI:join(ROOT,'dist/control-plane/cli.js'),GH_OBSERVATION:observation,[TOKEN]:token,[custom]:token,...extra});
  const check=(configPath:string,envFile:string,port:number)=>{
    const observed=JSON.parse(read(observation));
    assert.deepEqual([observed.tokenPresent,observed.root,observed.config,observed.agy,observed.envFile,observed.port],
      [false,root,configPath,agy,envFile,port]);
    assert.equal(observed.args[observed.args.indexOf('--port')+1],String(port));
    assert.ok(!observed.path.includes(gemini) && !observed.path.includes(nativeDir));
  };
  passed(runServe('& $env:GH_SERVE --config $env:GH_EXPLICIT',{GH_EXPLICIT:bootstrapConfig,HUB_ROOT:'',HUB_ENV_FILE:''}));
  check(bootstrapConfig,defaultEnvFile,23451);
  const externalEnv={HUB_ROOT:'',HUB_ENV_FILE:'override file.env'};
  const node=spawnSync(process.execPath,[join(ROOT,'dist/control-plane/cli.js'),'print-env','--json','--config',explicit],
    {env:{...cleanEnv(),...externalEnv},encoding:'utf8'});
  passed(node);
  const nodeSettings=JSON.parse(node.stdout);
  assert.equal(nodeSettings.env_file,customEnvFile);
  assert.equal(nodeSettings.orca_serve.port,23452);
  const external=runServe('& $env:GH_SERVE -ConfigPath $env:GH_EXPLICIT',
    {...externalEnv,GH_EXPLICIT:explicit});
  passed(external);
  assert.doesNotMatch(external.stderr,/ENOENT/);
  check(explicit,nodeSettings.env_file,nodeSettings.orca_serve.port);
  passed(runServe('& $env:GH_SERVE --config $env:GH_EXPLICIT',
    {GH_EXPLICIT:explicit,HUB_ROOT:relative(process.cwd(),root),HUB_ENV_FILE:'override file.env'}));
  check(explicit,customEnvFile,23452);
  passed(runServe('& $env:GH_SERVE -DataRoot $env:GH_ROOT -ConfigPath $env:GH_EXPLICIT -EnvFile $env:GH_ENV',
    {GH_ROOT:root,GH_EXPLICIT:explicit,GH_ENV:customEnvFile,HUB_ROOT:bootstrap,HUB_ENV_FILE:'missing.env'}));
  check(explicit,customEnvFile,23452);
  passed(runServe('Set-Location -LiteralPath $env:GH_BOOTSTRAP; & $env:GH_SERVE -DataRoot $env:GH_ROOT -ConfigPath $env:GH_EXPLICIT -EnvFile $env:GH_ENV',
    {GH_BOOTSTRAP:bootstrap,GH_ROOT:root,GH_EXPLICIT:explicit,GH_ENV:'..\\override file.env'}));
  check(explicit,customEnvFile,23452);
  for (const name of ['agy.cmd','codex.cmd']) {
    const shim=read(join(root,'runtime/bin',name));
    assert.ok(shim.includes(join(ROOT,'dist/tools/lane-launcher.js')) && shim.includes(join(ROOT,'dist/control-plane/env.js')));
    if (name==='agy.cmd') assert.ok(shim.includes('set "HUB_AGY_BIN='+agy+'"'));
  }
});

windowsTest('计划任务动作持久化数据根、配置和环境来源，并拒绝同名异主任务',t=>{
  const {root}=rig(t),dir=join(root,'scripts/ps');
  mkdirSync(dir,{recursive:true});
  for (const script of ['register-orca-serve-task.ps1','a1-task-health.ps1'])
    copyFileSync(join(ROOT,'scripts/ps',script),join(dir,script));
  writeFileSync(join(dir,'a1-common.ps1'),String.raw`
function Get-A1Hub {
    @{root=$env:GH_ROOT;config_path=$env:GH_CONFIG;env_file=$env:GH_ENV;
      orca_serve=@{task_name='FixtureTask'};binaries=@{pwsh='powershell.exe'}}
}
function Get-A1Executable($Name) { $Name }
function Get-ScheduledTask {
    if ($env:GH_OLD_ARGS) {
        @{Actions=@(@{Execute='powershell.exe';Arguments=$env:GH_OLD_ARGS;WorkingDirectory=$env:GH_ROOT});
          Principal=@{UserId=[Security.Principal.WindowsIdentity]::GetCurrent().Name}}
    }
}
function Get-NetTCPConnection {}
function New-ScheduledTaskAction($Execute,$Argument,$WorkingDirectory) {
    [Console]::WriteLine((@{exe=$Execute;args=$Argument;cwd=$WorkingDirectory} | ConvertTo-Json -Compress))
    throw 'fixture captured task action'
}
function Get-Credential { throw 'fixture reached the credential prompt' }
function Register-ScheduledTask { throw 'fixture attempted to replace the task' }
`);
  const env={GH_ROOT:root,GH_CONFIG:join(root,'config/explicit config.json'),GH_ENV:join(root,'override file.env'),
    GH_REGISTER:join(dir,'register-orca-serve-task.ps1')};
  const capture=powershell('& $env:GH_REGISTER',env);
  assert.match(capture.stderr,/fixture captured task action/);
  const {exe,args,cwd}=JSON.parse(capture.stdout);
  assert.equal(exe,'powershell.exe');
  assert.equal(cwd,root);
  const script=join(dir,'start-orca-serve.ps1');
  assert.ok(args.endsWith(`-File "${script}" -DataRoot "${root}" -ConfigPath "${env.GH_CONFIG}" -EnvFile "${env.GH_ENV}"`));
  const owned=powershell('& $env:GH_REGISTER',{...env,GH_OLD_ARGS:args});
  assert.match(owned.stderr,/fixture captured task action/);
  const driveEnv={...env,GH_ROOT:'C:\\',GH_CONFIG:'D:\\',GH_ENV:'E:\\'};
  const driveCapture=powershell('& $env:GH_REGISTER',driveEnv);
  assert.match(driveCapture.stderr,/fixture captured task action/);
  const driveAction=JSON.parse(driveCapture.stdout);
  assert.equal(driveAction.cwd,driveEnv.GH_ROOT);
  writeFileSync(script,'param($DataRoot,$ConfigPath,$EnvFile)\nConvertTo-Json -Compress -InputObject @($DataRoot,$ConfigPath,$EnvFile,$args.Count)');
  const decoded=spawnSync(ps,[driveAction.args],{windowsVerbatimArguments:true,windowsHide:true,encoding:'utf8',timeout:15000});
  passed(decoded);
  assert.deepEqual(JSON.parse(decoded.stdout),[driveEnv.GH_ROOT,driveEnv.GH_CONFIG,driveEnv.GH_ENV,0]);
  const driveOwned=powershell('& $env:GH_REGISTER',{...driveEnv,GH_OLD_ARGS:driveAction.args});
  assert.match(driveOwned.stderr,/fixture captured task action/);
  for (const original of [script,root,env.GH_CONFIG,env.GH_ENV]) {
    const foreign=args.replace('"'+original+'"','"'+original+'-other"');
    const result=powershell('& $env:GH_REGISTER',{...env,GH_OLD_ARGS:foreign});
    assert.equal(result.status,1,result.stdout+result.stderr);
    assert.match(result.stderr,/同名计划任务.*FixtureTask.*已保留原任务/);
    assert.doesNotMatch(result.stderr,/fixture (captured|reached|attempted)/i);
  }
});

windowsTest('代理入口切换子进程工作目录时保留规范的相对 HUB_ROOT',async t=>{
  const {c,db,p,root}=rig(t);
  c.patrol.wake_ai_on_anomaly=false;
  const server=proxy(c.cred_proxy,token,db);
  await once(server,'listening');
  try {
    writeFileSync(p,JSON.stringify(c));
    writeFileSync(join(root,'patrol.env'),'HUB_PROXY_PORT='+(server.address() as {port:number}).port+'\n');
    const script=join(ROOT,'scripts/ps/start-cred-proxy.ps1');
    await promisify(execFile)(ps,['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',script,'-Action','Patrol'],{
      env:{...patrolEnv(),HUB_ROOT:relative(process.cwd(),root),HUB_ENV_FILE:'patrol.env',[TOKEN]:token},timeout:15000,windowsHide:true
    });
    assert.equal(db.prepare('SELECT status FROM patrol_runs').get()?.status,'healthy');
  } finally {server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
});

test('研发预演使用环境配置中的 Orca 二进制、环境与返修上限',t=>{
  const f=devRig(t);
  const created=f.create();
  writeFileSync(join(f.root,'.env'),'HUB_DEV_FLOW_ORCA_ENV=fixture-env\nHUB_DEV_FLOW_MAX_REWORK=4\n');
  const dry=f.json('dev-dispatch',created.id,'--step','research','--dry-run');
  assert.ok(dry.commands.every(command=>command.args[3]==='fixture-env' && command.executable===f.env.HUB_ORCA_BIN));
  const status=f.json('dev-status','--json');
  assert.equal(status[0].rework_limit,4);
});

test('提交信息格式校验日期、TYPE 和中文描述', () => {
  assert.deepEqual(validateCommitMessage('# Git 注释\r\n\r\n[2024-02-29][FEAT] 增加仓库检查\r\n\r\n正文'), []);
  for (const message of [
    '[2026-02-30][FIX] 修复日期',
    '[2026-13-01][FIX] 修复月份',
    '[2026-12-08][WIP] 修改脚本',
    '[2026-12-08][DOCS] Update docs',
    '[2026-12-08][TEST] ',
    '[2026-12-08][CHORE]  更新命令',
    '[2026-12-08][CHORE] 更新命令 ',
  ]) assert.notEqual(validateCommitMessage(message).length, 0, message);
});

test('仓库静态检查通过当前仓库', () => {
  assert.deepEqual(checkRepo(PACKAGE_ROOT), []);
});

test('E4 阻止移除并发策略、串行降级和泳道缩容', t => {
  const {root,c}=rig(t);
  const route=JSON.parse(read(c.routing_config));
  const violations=()=>checkRepo(root).filter(message=>message.startsWith('E4 config/model-routing.json：'));
  assert.deepEqual(violations(),[]);
  for(const overrides of [{strategy:'serial'},{forbid_unjustified_serial:false},{min_parallel_lanes:1},undefined]) {
    writeFileSync(c.routing_config,JSON.stringify({...route,dispatch_policy:overrides && {...route.dispatch_policy,...overrides}}));
    assert.equal(violations().length,1);
  }
  for(const lane of ['background','foreground']) {
    const changed=structuredClone(route);
    changed.lanes[lane].max_concurrency=1;
    writeFileSync(c.routing_config,JSON.stringify(changed));
    assert.match(violations()[0]!,new RegExp(lane));
  }
  route.modes.sprint.lanes.background.max_concurrency=1;
  writeFileSync(c.routing_config,JSON.stringify(route));
  assert.match(violations()[0]!,/sprint/);
  rmSync(c.routing_config);
  assert.equal(violations().length,1);
});

test('E4 验证模型目录覆盖路由中的 Codex 模型（含 gpt-6.3-astra）', t => {
  const {root}=rig(t);
  const catalogPath=join(root,'config/model-catalog.json');
  const catalog=JSON.parse(read(catalogPath)) as {models:{slug:string}[]};
  assert.ok(catalog.models.some(model=>model.slug==='gpt-6.3-astra'));
  const violations=()=>checkRepo(root).filter(message=>message.startsWith('E4 config/model-catalog.json：'));
  assert.deepEqual(violations(),[]);
  writeFileSync(catalogPath,JSON.stringify({models:catalog.models.filter(model=>model.slug!=='gpt-6.3-astra')}));
  assert.deepEqual(violations(),['E4 config/model-catalog.json：缺少路由引用的 Codex 模型：gpt-6.3-astra']);
  rmSync(catalogPath);
  assert.equal(violations().length,1);
});

function copyRepoRouting(root:string) {
  mkdirSync(join(root,'config'),{recursive:true});
  copyFileSync(join(PACKAGE_ROOT,'config/model-routing.json'),join(root,'config/model-routing.json'));
  copyFileSync(join(PACKAGE_ROOT,'config/model-catalog.json'),join(root,'config/model-catalog.json'));
}

test('仓库静态检查按规则编号报告违规', async t => {
  const scratch = join(PACKAGE_ROOT, '.scratch');
  mkdirSync(scratch, { recursive: true });
  const ignores = ['.env*', '*.sqlite*', '*.dpapi', '*.log', '*.jsonl', '/.scratch/', '/runtime/*'].join('\n');
  const cases: [string, string, string[]][] = [
    ['src/unknown.ts', 'const setting = "HUB_UNKNOWN_FLAG";',
      ['E1a src/unknown.ts：HUB_UNKNOWN_FLAG 未在 .env.example 中声明']],
    ['src/control-plane/bad.ts', 'const root = process.env.HUB_ROOT;',
      ['E1b src/control-plane/bad.ts：直接读取 process.env 中的 HUB_ 配置']],
    ['scripts/read-env.ps1', 'Get-Content -LiteralPath .env',
      ['E1c scripts/read-env.ps1：直接读取 .env，须使用 print-env 或 show-routing']],
    ['.env', 'HUB_ROOT=.', ['E2a 禁止跟踪敏感或运行态文件：.env']],
    ['config/sample.txt', 'ghp_' + 'A'.repeat(20), ['E2b config/sample.txt：发现私钥头或明文令牌']],
    ['.gitignore', ignores.replace('.env*\n', ''), ['E2c .gitignore 缺少忽略规则：.env*']],
    ['lib/extra.ts', 'export {};', ['E3a lib/extra.ts：顶层目录不在白名单中']],
    ['README.md', '[x](docs/missing.md)', ['E3b README.md：链接目标不存在或超出仓库范围：docs/missing.md']],
    ['README.md', '[x](../)', ['E3b README.md：链接目标不存在或超出仓库范围：../']],
    ['README.md', '````md\n```\n[x](missing.md)\n````\n~~~\n[x](missing.md)\n~~~\n[x](.env.example#settings)', []],
    ['AGENTS.md', '规'.repeat(600), ['E3c AGENTS.md：超过精简字节上限（>1500 bytes）']],
  ];
  for (const [file, content, expected] of cases) {
    await t.test(expected[0] ?? '忽略围栏代码块内的链接并允许有效锚点链接', st => {
      const root = mkdtempSync(join(scratch, 'repo-check-'));
      st.after(() => {
        assert.ok(resolve(root).startsWith(resolve(scratch) + sep + 'repo-check-'));
        rmSync(root, { recursive: true, force: true });
      });
      writeFileSync(join(root, '.env.example'), 'export HUB_ROOT="."\n');
      writeFileSync(join(root, '.gitignore'), ignores);
      copyRepoRouting(root);
      const path = join(root, file);
      mkdirSync(resolve(path, '..'), { recursive: true });
      writeFileSync(path, content);
      assert.deepEqual(checkRepo(root), expected);
    });
  }
});

test('仓库静态检查使用 Git 索引并跳过工作区已删除的文件', t => {
  const scratch = join(PACKAGE_ROOT, '.scratch');
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, 'repo-check-git-'));
  t.after(() => {
    assert.ok(resolve(root).startsWith(resolve(scratch) + sep + 'repo-check-git-'));
    rmSync(root, { recursive: true, force: true });
  });
  writeFileSync(join(root, '.env.example'), 'HUB_ROOT=.\n');
  copyFileSync(join(PACKAGE_ROOT, '.gitignore'), join(root, '.gitignore'));
  copyRepoRouting(root);
  mkdirSync(join(root, 'runtime'));
  const database = join(root, 'runtime/state.sqlite');
  writeFileSync(database, '');
  const git = (...args: string[]) => spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  passed(git('init'));
  assert.deepEqual(checkRepo(root), []);
  passed(git('add', '-f', '--', 'runtime/state.sqlite'));
  assert.deepEqual(checkRepo(root), ['E2a 禁止跟踪敏感或运行态文件：runtime/state.sqlite']);
  rmSync(database);
  assert.deepEqual(checkRepo(root), []);
});

test('v2 项目画像解析增量验证、单端直通与 i18n 待审标记', t => {
  const { root, c } = rig(t);
  const profile = loadProjectProfile(root, 'example-webapp');
  const feOnly = resolveIterVerification(profile, ['frontend/src/features/FeaturePanel.tsx']);
  assert.equal(feOnly.verify_mode, 'scoped');
  assert.equal(feOnly.single_side_direct_hotdeploy, true);
  assert.equal(feOnly.forbid_screenshots, true);
  assert.equal(feOnly.tracks_i18n, false);
  assert.deepEqual(feOnly.browser_checks, ['node tests/e2e/feature_panel_browser.cjs --no-screenshots']);
  assert.ok(feOnly.skipped_release_checks.some(cmd => cmd.includes('full_regression_browser.cjs')));

  const fullStack = resolveIterVerification(profile, [
    'frontend/src/features/FeaturePanel.tsx',
    'frontend/i18n/messages.ts',
    'backend/service.py'
  ]);
  assert.equal(fullStack.single_side_direct_hotdeploy, false);
  assert.equal(fullStack.tracks_i18n, true);

  // Private *.local.json overrides public profile and is forbidden from being tracked by E2a
  const localProfile = structuredClone(profile);
  localProfile.name = 'private-app';
  writeFileSync(join(root, 'config/projects/private-app.local.json'), JSON.stringify(localProfile));
  assert.equal(loadProjectProfile(root, 'private-app').name, 'private-app');
  assert.ok(checkRepo(root).includes('E2a 禁止跟踪敏感或运行态文件：config/projects/private-app.local.json'));

  const redundantIntegrate = validateParallelPlan(c, {
    track: 'iter',
    project: 'example-webapp',
    tasks: [
      { id: 'fe', role: 'implement', files: ['frontend/src/features/FeaturePanel.tsx'] },
      { id: 'hot', role: 'integrate', files: ['frontend/src/features/FeaturePanel.tsx'], depends_on: ['fe'] }
    ]
  });
  assert.equal(redundantIntegrate.ok, false);
  assert.match(redundantIntegrate.violations[0]!, /单端改动应单泳道直通/);
});

test('v2 双轨状态机：iter 多泳道并发自动记账 → release 强制清零四语与人工审批后快进', async t => {
  const { root, c, db } = rig(t);
  const repo = join(root, 'staging/demo-webapp');
  mkdirSync(repo, { recursive: true });
  const git = (...args: string[]) => {
    const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', env: cleanEnv() });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    return r.stdout.trim();
  };
  git('init', '-b', 'main');
  git('config', 'user.name', 'Tester');
  git('config', 'user.email', 'tester@local');
  writeFileSync(join(repo, 'app.txt'), 'base\n');
  git('add', 'app.txt');
  git('commit', '-m', 'base');
  const baseSha = git('rev-parse', 'HEAD');
  writeFileSync(join(repo, 'app.txt'), 'iter1\n');
  git('add', 'app.txt');
  git('commit', '-m', 'iter1');
  const iterSha = git('rev-parse', 'HEAD');
  git('reset', '--hard', baseSha);

  let seq = 0;
  const fakeOrca: OrcaRunner = ({ args }) => {
    seq += 1;
    const sub = args[1];
    if (sub === 'run-create') return { status: 0, stdout: JSON.stringify({ ok: true, result: { runId: 'run_v2_test' } }), stderr: '' };
    if (sub === 'task-create') return { status: 0, stdout: JSON.stringify({ ok: true, result: { taskId: `task_${seq}` } }), stderr: '' };
    if (sub === 'worker-start') return { status: 0, stdout: JSON.stringify({ ok: true, result: { dispatchId: `ctx_${seq}`, state: 'ready' } }), stderr: '' };
    return { status: 0, stdout: JSON.stringify({ ok: true, result: {} }), stderr: '' };
  };

  // 1. iter track allows parallel frontend & backend lanes on same workflow and records ledger
  const iterWf = await createWorkflow(db, {
    title: '迭代开发测试', repo, baseBranch: 'main', baseline: baseSha,
    skipResearch: true, track: 'iter', project: 'example-webapp', sourceBranch: 'feat/demo-dev'
  }, c);
  assert.equal(iterWf.track, 'iter');
  assert.equal(iterWf.exempt_review, 1);

  const dBe = dispatchStep(db, c, iterWf.id, { step: 'implement', laneKey: 'backend', wave: 1, spec: 'be' }, fakeOrca);
  const dFe = dispatchStep(db, c, iterWf.id, { step: 'implement', laneKey: 'frontend', wave: 1, spec: 'fe' }, fakeOrca);
  assert.notEqual(dBe.dispatch_id, dFe.dispatch_id);
  // Same laneKey while running is still blocked
  assert.throws(() => dispatchStep(db, c, iterWf.id, { step: 'implement', laneKey: 'frontend', wave: 1, spec: 'dup' }, fakeOrca), /未结算派单/);

  settleDispatch(db, c, dBe.dispatch_id as number, {
    outcome: 'succeeded', commit: iterSha,
    changedFiles: ['backend/service.py']
  });
  settleDispatch(db, c, dFe.dispatch_id as number, {
    outcome: 'succeeded', commit: iterSha,
    changedFiles: ['frontend/src/features/FeaturePanel.tsx', 'frontend/i18n/messages.ts'],
    pendingI18n: ['feature.periodStrip', 'feature.endDiff'],
    dataOps: '无需重导数据，复用现有数据卷'
  });

  // integrate step keeps high effort per user decision
  const dInt = dispatchStep(db, c, iterWf.id, { step: 'integrate', spec: '合流冒烟' }, fakeOrca);
  assert.equal(dInt.effort, 'high');
  settleDispatch(db, c, dInt.dispatch_id as number, { outcome: 'succeeded', commit: iterSha, verify: '回环 200' });

  const openLedger = listLedger(db, { projectName: 'example-webapp', branch: 'feat/demo-dev', status: 'open' });
  assert.equal(openLedger.open_commits.length, 1);
  assert.deepEqual(openLedger.pending_i18n_keys.sort(), ['feature.endDiff', 'feature.periodStrip']);
  assert.ok(openLedger.skipped_checks.length >= 1);

  // 2. release track enforces i18n clearance + code review + full verify + explicit approval gate
  const prep = await prepareRelease(db, c, { project: 'example-webapp', branch: 'feat/demo-dev', repo, baseBranch: 'main', baseline: baseSha });
  const relWf = prep.workflow;
  assert.equal(relWf.track, 'release');
  assert.equal(relWf.approval_status, 'pending');

  const dRelImpl = dispatchStep(db, c, relWf.id, { step: 'implement', spec: '冻结发布候选' }, fakeOrca);
  settleDispatch(db, c, dRelImpl.dispatch_id as number, { outcome: 'succeeded', commit: iterSha, verify: '全量回归与单测通过', evidence: 'full-run-ok' });
  const dRelRev = dispatchStep(db, c, relWf.id, { step: 'review', spec: '全 diff xhigh 审查' }, fakeOrca);
  assert.equal(dRelRev.effort, 'xhigh');
  settleDispatch(db, c, dRelRev.dispatch_id as number, { outcome: 'succeeded', verdict: 'approved', commit: iterSha, by: 'reviewer-xhigh' });

  // Blocked before approval gate
  await assert.rejects(() => fastForwardWorkflow(db, c, relWf.id), /人工审批闸门/);
  // Blocked before i18n ledger is cleared
  assert.throws(() => approveRelease(db, c, relWf.id, { by: 'owner', note: '同意上线' }), /四语键未完成独立审核清零/);

  clearI18nKeys(db, {
    projectName: 'example-webapp', branch: 'feat/demo-dev',
    keys: ['feature.periodStrip', 'feature.endDiff'],
    reviewRef: 'review.json#sha256:abc', reviewedBy: 'codex-xhigh'
  });
  const approved = approveRelease(db, c, relWf.id, { by: 'owner', note: '同意合入主干' });
  assert.equal(approved.approval_status, 'approved');
  assert.equal(approved.rollback_sha, baseSha);

  const doneWf = await fastForwardWorkflow(db, c, relWf.id);
  assert.equal(doneWf.stage, 'done');
  assert.equal(git('rev-parse', 'HEAD'), iterSha);

  // Ledger entries marked released
  const afterLedger = listLedger(db, { projectName: 'example-webapp', branch: 'feat/demo-dev', status: 'open' });
  assert.equal(afterLedger.open_count, 0);

  // Metrics aggregate both workflows
  const metrics = computeDevMetrics(db, { projectName: 'example-webapp', limit: 10 });
  assert.equal(metrics.count, 2);
});

test('E4 阻止破坏双轨工作流配置、移除 integrate 角色或损坏项目画像', t => {
  const { root, c } = rig(t);
  const route = JSON.parse(read(c.routing_config));
  const checkE4 = () => checkRepo(root).filter(m => m.startsWith('E4 '));
  assert.deepEqual(checkE4(), []);

  const badProfiles = structuredClone(route);
  badProfiles.workflow_profiles.release.require_approval_gate = false;
  writeFileSync(c.routing_config, JSON.stringify(badProfiles));
  assert.ok(checkE4().some(m => m.includes('require_approval_gate')));

  const missingIntegrate = structuredClone(route);
  delete missingIntegrate.modes.sprint.roles.integrate;
  writeFileSync(c.routing_config, JSON.stringify(missingIntegrate));
  assert.ok(checkE4().some(m => m.includes('integrate')));

  writeFileSync(c.routing_config, JSON.stringify(route));
  writeFileSync(join(root, 'config/projects/broken.json'), '{"name":"mismatch"}');
  assert.ok(checkE4().some(m => m.includes('config/projects/')));
});
