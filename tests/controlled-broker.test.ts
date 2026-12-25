import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { config } from '../dist/control-plane/config.js';
import { ControlledBroker } from '../dist/control-plane/controlled-broker.js';
import { PilotCheckout } from '../dist/control-plane/controlled-checkout.js';
import { controlledPlan } from '../dist/control-plane/controlled-plan.js';
import { approveRelease, dispatchStep, fastForwardWorkflow, settleDispatch, waiveWorkflow } from '../dist/control-plane/dev-flow.js';
import { controlledServer } from '../dist/tools/controlled-server.js';
import { workerReceipt } from './controlled-fixture.ts';

const sum = 'src/sum.cjs';
const mul = 'src/mul.cjs';
const code = 'module.exports = (a,b) => a + b;\n';
const scope = { files: [sum, mul], writable: [sum, mul], tests: ['tests/sum.test.cjs'] };
const task = (id: string, path = sum, role = 'implement') =>
  ({id, role, files: [path], spec: '修正运算符', depends_on: []});
const plan = { tasks: [task('fix')] };

async function rig(t: TestContext) {
  const scratch = resolve('.scratch');
  mkdirSync(scratch, {recursive:true});
  const root = realpathSync.native(mkdtempSync(join(scratch, 'pilot-check-')));
  const repo = join(root, 'repo');
  for (const name of ['src','tests']) mkdirSync(join(repo, name), {recursive:true});
  const git = (...args: string[]) => execFileSync('git', args, {cwd:repo, windowsHide:true, encoding:'utf8'}).trim();
  git('init', '-q', '-b', 'pilot/test');
  git('config', 'user.name', 'Hub');
  git('config', 'user.email', 'test@localhost');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.autocrlf', 'false');
  writeFileSync(join(repo,sum),'module.exports = (a,b) => a - b;\n');
  writeFileSync(join(repo,mul),'module.exports = (a,b) => a / b;\n');
  writeFileSync(join(repo,scope.tests[0]!), `const test = require('node:test');
const assert = require('node:assert/strict');
const sum = require('../src/sum.cjs');
test('sum', () => { assert.equal(sum(3,4),7); assert.equal(sum(-1,1),0); });\n`);
  git('add', 'src', 'tests');
  git('commit', '-q', '-m', '[2026-12-24][TEST] 隔离试点基线');
  const c = config();
  c.state_db = join(root, 'control.sqlite');
  c.outbox.active_channels = [];
  c.dev_flow.orca_environment = 'local';
  const checkout = new PilotCheckout(repo, scope, process.env);
  const workers: any[] = [];
  const specs: string[] = [];
  let tasks = 0;
  let drift = false;
  let forged = false;
  let missing = false;
  let loseReceipt = false;
  let requestState = 'completed';
  let coordinatorPresent = true;
  const sessionId = randomUUID();
  const transport = {
    run({args, stdin}: {args: string[]; stdin?: string}) {
      let result: object;
      const value = (name: string) => args[args.indexOf(name)+1]!;
      if (args[1] === 'request-show') {
        const worker = workers.find(w => w.requestId === value('--request'));
        result = { requestId: worker.requestId, method: 'orchestration.workerStart', state: requestState,
          receipt: { dispatchId: worker.dispatchId } };
      } else if (args[1] === 'worker-show') {
        const {runId, taskId, dispatchId} = workers.find(w => w.dispatchId === value('--dispatch'));
        result = {dispatch:{id:dispatchId,runId,taskId}};
      } else if (args[1] === 'run-create') result = {runId:'run_pilot'};
      else if (args[1] === 'task-create') {
        assert.ok(stdin);
        specs.push(stdin);
        result = {taskId:'task_' + ++tasks};
      } else {
        assert.equal(args[1], 'worker-start');
        assert.equal(value('--worktree'), 'path:'+repo);
        const w = {runId: value('--run'), taskId: value('--task'), dispatchId:'ctx_'+tasks, root:repo,
          model:value('--model'), effort:value('--effort'), sessionId:randomUUID(), handle:'structworker_'+randomUUID(),
          requestId:value('--retry-request'), completed:false, stopped:false};
        workers.push(w);
        if (loseReceipt) {
          loseReceipt = false;
          return {status:1,stdout:'',stderr:'timeout'};
        }
        result = {dispatchId:w.dispatchId,state:'ready'};
      }
      return {status:0,stdout:JSON.stringify({ok:true,result}),stderr:''};
    },
    checkCoordinator(id: string, root: string) {
      if (!coordinatorPresent || id !== sessionId || root !== repo) throw Error('错误的总协调会话');
    },
    lookup(id: {handle: string}) { return workers.find(w=>w.handle===id.handle); },
    show(id: string) {
      const w = workers.find(item=>item.dispatchId===id);
      const answer = workerReceipt(w,w,w.completed && !forged);
      if (w.stopped || missing) answer.observation.exactWorker=false;
      return answer;
    },
    finish(id: {sessionId: string}, taskId: string, dispatchId: string) {
      const w = workers.find(item=>item.dispatchId===dispatchId);
      assert.equal(w.sessionId,id.sessionId);
      assert.equal(w.taskId,taskId);
      assert.equal(w.completed,false);
      w.completed=true;
    },
    stop(id: string) { workers.find(item=>item.dispatchId===id).stopped=true; }
  };
  const fingerprint = () => drift ? 'changed' : 'sealed';
  const broker = new ControlledBroker(c, checkout, transport, fingerprint, true);
  t.after(() => {
    broker.close();
    assert.ok(root.startsWith(realpathSync.native(scratch)+sep+'pilot-check-'));
    rmSync(root, {recursive:true,force:true});
  });
  const wrong = await broker.identify({sessionId:randomUUID(),handle:''});
  assert.throws(()=>broker.bind(wrong,randomUUID(),false),/错误的总协调/);
  const owner = await broker.identify({sessionId,handle:''});
  const thread = randomUUID();
  broker.bind(owner,thread,false);
  broker.request(owner,thread,'修复加法');
  function revokeElsewhere(binding: typeof owner) {
    const peer = new ControlledBroker(c, checkout, transport, fingerprint);
    try { peer.revoke(binding); } finally { peer.close(); }
  }
  const call = (name:string, args:unknown={}) => broker.invoke(owner,thread,name,args);
  async function worker(index:number) {
    const w=workers[index];
    const b=await broker.identify({sessionId:w.sessionId,handle:w.handle});
    const tid=randomUUID();
    broker.bind(b,tid,false);
    return (name:string, args:unknown={}) => broker.invoke(b,tid,name,args);
  }
  async function edit(index:number, path=sum, value=code) {
    const action=await worker(index);
    const read=await action('hub_read',{path});
    await action('hub_patch',{path,before:read.sha256,text:value});
    return action;
  }
  return {repo,c,broker,workers,specs,call,worker,owner,thread,edit,git,revokeElsewhere,transport,
    loseCoordinator:()=>{coordinatorPresent=false;},
    loseReceipt:()=>{loseReceipt=true;}, requestState:(state:string)=>{requestState=state;},
    drift:()=>{drift=true;}, forged:(flag:boolean)=>{forged=flag;}, missing:(flag:boolean)=>{missing=flag;}};
}

test('默认关闭，拒绝未登记入口、共享进程、越界范围和绕过审批的计划字段',async()=>{
  await assert.rejects(controlledServer([]));
  await assert.rejects(controlledServer(['../x','init']));
  await assert.rejects(controlledServer(['fixture','-c','thread_unload_delay_secs=0','app-server']));
  const c=config();
  for (const raw of [{...plan,by:'admin'},{tasks:[{...task('x'),command:'git'}]},
    {tasks:[{...task('x'),controlledSpec:'override'}]},
    {tasks:[task('x','tests/sum.test.cjs')]},{tasks:[task('x','../src/sum.cjs')]},
    {tasks:[task('x',sum,'review')]},{tasks:[{...task('x'),depends_on:['x']}]}]) {
    assert.throws(()=>controlledPlan(c,scope,raw));
  }
  const two=controlledPlan(c,scope,{tasks:[task('x'),task('y'),task('z',mul)]}).jobs;
  assert.notEqual(two.find(j=>j.id==='x')?.wave,two.find(j=>j.id==='y')?.wave);
  assert.equal(two.filter(j=>j.wave===1).length,2);
});

test('调研反向依赖实施在封存前拒绝，修正后同会话可直接重提', async t => {
  const f = await rig(t);
  const read = task('read', sum, 'research');
  const fix = task('fix');
  await assert.rejects(f.call('hub_plan', {tasks: [{...read, depends_on: ['fix']}, fix]}), /research.*implement/);
  const empty = await f.call('hub_status', {wait: true});
  assert.equal(empty.plan, null);
  assert.equal(empty.workflow, null);
  assert.deepEqual(empty.jobs, []);
  assert.equal(f.specs.length, 0);
  const order = await f.call('hub_plan', {tasks: [read, {...fix, depends_on: ['read']}]});
  assert.equal(order.workflow, 'W1');
  assert.equal(f.workers.length, 1);
  assert.equal(order.jobs[0].name, 'read');
});

test('状态等待只接受布尔选项，进展即返回，已完成的工单直接返回', async t => {
  const f = await rig(t);
  for (const args of [{wait: 'true'}, {wait: 1}, {wait: null}, {wait: undefined}, {wait: true, extra: 1}, [], null])
    await assert.rejects(f.call('hub_status', args));
  await f.call('hub_plan', {tasks: [task('read', sum, 'research')]});
  const read = await f.worker(0);
  await read('hub_read', {path: sum});
  const progress = f.call('hub_status', {wait: true});
  assert.deepEqual(await f.call('hub_status', {wait: false}), await f.call('hub_status'));
  await read('hub_finish', {summary: '读取完成'});
  const done = await progress;
  assert.equal(done.jobs[0].worker_summary, '读取完成');
  assert.deepEqual(await f.call('hub_status', {wait: true}), done);
});

test('等待期间重新确认 Orca 总协调身份，失效后拒绝返回工单内容', async t => {
  const f = await rig(t);
  await f.call('hub_plan', {tasks: [task('read', sum, 'research')]});
  const read = await f.worker(0);
  await read('hub_read', {path: sum});
  const progress = f.call('hub_status', {wait: true});
  f.loseCoordinator();
  await read('hub_finish', {summary: '读取完成'});
  await assert.rejects(progress, /错误的总协调/);
});

test('首次同步查询 Orca 期间撤权又恢复，即时与等待状态查询都拒绝旧授权', async t => {
  const f = await rig(t);
  const other = new DatabaseSync(f.c.state_db);
  const check = f.transport.checkCoordinator;
  let checks = 0;
  try {
    other.function('pilot_authority', () => 1);
    f.transport.checkCoordinator = (id, root) => {
      check(id, root);
      checks++;
      f.revokeElsewhere(f.owner);
      other.prepare('UPDATE bindings SET revoked=0 WHERE session=?').run(f.owner.sessionId);
    };
    for (const args of [{}, {wait: false}, {wait: true}])
      await assert.rejects(f.call('hub_status', args), /撤权/);
    assert.equal(checks, 3);
  } finally { other.close(); }
});

test('长轮询在暂停、跨连接撤权或本地断连后中断', async t => {
  const f = await rig(t);
  await f.call('hub_plan', plan);
  const paused = f.call('hub_status', {wait: true});
  f.broker.pause();
  await assert.rejects(paused, /暂停/);
  await f.broker.recover();
  const revoked = f.call('hub_status', {wait: true});
  const other = new DatabaseSync(f.c.state_db);
  try {
    other.function('pilot_authority', () => 1);
    other.prepare('UPDATE bindings SET revoked=1 WHERE session=?').run(f.owner.sessionId);
    await assert.rejects(revoked, /撤权/);
    other.prepare('UPDATE bindings SET revoked=0 WHERE session=?').run(f.owner.sessionId);
  } finally { other.close(); }
  const disconnected = f.call('hub_status', {wait: true});
  f.broker.disconnect();
  await assert.rejects(disconnected, /断连/);
});

test('轮询间隔内暂停或撤权后立即恢复，旧等待失效，新等待忽略其他会话撤权', async t => {
  const f = await rig(t);
  await f.call('hub_plan', {tasks: [task('read', sum, 'research')]});
  const {sessionId, handle} = f.workers[0];
  const oldWorker = await f.broker.identify({sessionId, handle});
  f.broker.bind(oldWorker, randomUUID(), false);
  const beforePause = f.call('hub_status', {wait: true});
  f.broker.pause();
  await f.broker.recover();
  await assert.rejects(beforePause, /撤权/);
  assert.equal(f.workers.length, 2);

  const beforeRevocation = f.call('hub_status', {wait: true});
  f.revokeElsewhere(f.owner);
  await f.broker.recover();
  await assert.rejects(beforeRevocation, /撤权/);

  const current = await f.worker(1);
  const progress = f.call('hub_status', {wait: true});
  f.revokeElsewhere(oldWorker);
  await current('hub_read', {path: sum});
  await current('hub_finish', {summary: '恢复后读取完成'});
  assert.equal((await progress).jobs[0].worker_summary, '恢复后读取完成');
});

test('绑定会话，封存计划，拒绝替换角色、工具、身份、重复请求与 CLI 直接结算',async t=>{
  const f=await rig(t);
  const {broker,owner,thread,call,c}=f;
  broker.bind(owner,thread,true);
  assert.throws(()=>broker.bind(owner,randomUUID(),true));
  assert.throws(()=>broker.bind(owner,thread,false));
  await assert.rejects(broker.identify({sessionId:randomUUID(),handle:''}));
  await assert.rejects(broker.identify({sessionId:randomUUID(),handle:'term_old'}));
  await assert.rejects(call('hub_patch',{}));
  await assert.rejects(call('hub_status',{by:'admin'}));
  const first=await call('hub_plan',plan);
  await call('hub_plan',plan);
  await assert.rejects(call('hub_plan',{tasks:[task('other',mul)]}));
  assert.equal(f.workers.length,1);
  const other=new DatabaseSync(c.state_db);
  try {
    const id=first.workflow;
    const ordinary = dispatchStep(other,c,id,{step:'implement',laneKey:'new',files:[sum],dryRun:true});
    const instructions = ordinary.commands.find(command => command.args[1] === 'task-create')!.stdin;
    assert.match(instructions, /回报完整候选提交 SHA[\s\S]*worker_done/);
    assert.doesNotMatch(instructions, /hub_finish/);
    assert.throws(()=>settleDispatch(other,c,1,{outcome:'succeeded',commit:'a'.repeat(40),by:'admin'}),/pilot_authority/);
    assert.throws(()=>dispatchStep(other,c,id,{step:'implement',laneKey:'new',files:[sum]},()=>assert.fail()),/pilot_authority/);
    assert.throws(()=>waiveWorkflow(other,c,id,'授权放行','admin'));
    assert.throws(()=>approveRelease(other,c,id,{by:'admin',note:'授权'}));
    await assert.rejects(fastForwardWorkflow(other,c,id));
  } finally { other.close(); }
  const wrong=await broker.identify({sessionId:randomUUID(),handle:f.workers[0].handle});
  assert.throws(()=>broker.bind(wrong,randomUUID(),false),/身份不符/);
  const action=await f.worker(0);
  f.missing(true);
  await assert.rejects(action('hub_read',{path:sum}));
  f.missing(false);
  await assert.rejects(action('hub_verify'));
  await assert.rejects(action('hub_read',{path:mul}));
  await assert.rejects(action('hub_finish',{summary:'完成'}));
  await assert.rejects(action('hub_patch',{path:sum,before:null,text:'spoof'}));
  f.drift();
  await assert.rejects(action('hub_read',{path:sum}));
  assert.equal(broker.status().stale,true);
  assert.deepEqual(broker.pause().unresolved,[]);
  await assert.rejects(broker.recover(),/配置已变化/);
});

test('调研只读，按依赖并行实施，伪造完工失败，恢复只结算一次，真实测试与独立审查绑定候选',async t=>{
  const f=await rig(t);
  const {call,worker,broker,workers}=f;
  await call('hub_plan',{tasks:[task('investigate',sum,'research'),task('add'),task('multiply',mul)]});
  assert.equal(workers.length,1);
  const research=await worker(0);
  await assert.rejects(research('hub_patch',{path:sum,before:null,text:'fake'}));
  await assert.rejects(research('hub_finish',{summary:'未取证'}));
  await research('hub_read',{path:sum});
  for (const summary of ['一\u0085二', '一\u2028二', '一\u2029二', '\u2028开头', '结尾\u2029'])
    await assert.rejects(research('hub_finish', {summary}), /回执摘要含受限字段/);
  await research('hub_finish',{summary:'运算符有误'});
  assert.equal(workers.length,3);
  const add=await f.edit(1);
  const multiply=await f.edit(2,mul,'module.exports = (a,b) => a*b;\n');
  await add('hub_finish',{summary:'修复加法'});
  assert.equal(workers.length,3);
  f.forged(true);
  await assert.rejects(multiply('hub_finish',{summary:'修复乘法'}));
  assert.equal(broker.status().jobs[2]?.status,'running');
  await assert.rejects(multiply('hub_finish',{summary:'重放'}));
  f.forged(false);
  await broker.recover();
  assert.equal(f.git('rev-list','--count','HEAD'),'3');
  assert.equal(workers.length,4);
  const verify=await worker(3);
  await assert.rejects(verify('hub_finish',{summary:'伪造验证'}));
  assert.equal((await verify('hub_verify')).ok,true);
  await verify('hub_finish',{summary:'已验证'});
  const review=await worker(4);
  for (const spec of f.specs) {
    assert.match(spec, /hub_finish.*单行 summary/);
    assert.match(spec, /内核负责绑定候选 SHA 并发送 Orca 回执/);
    assert.doesNotMatch(spec, /worker_done|回报完整候选|轻量合流热更/);
  }
  const instructions = f.specs[4]!;
  assert.match(instructions, /implement add .*修正运算符/);
  assert.match(instructions, /implement multiply .*修正运算符/);
  assert.ok(instructions.includes(f.git('rev-parse','HEAD') + ' 已通过预登记核验'));
  assert.match(instructions, /hub_read.*实际改动文件.*mul\.cjs.*sum\.cjs/);
  assert.match(instructions, /独立判断.*当前有效要求/);
  assert.match(instructions, /verdict.*approved.*rejected/);
  assert.equal(workers[4].effort,'xhigh');
  await assert.rejects(review('hub_patch',{}));
  await review('hub_read',{path:sum});
  await assert.rejects(review('hub_finish',{summary:'缺范围',verdict:'approved'}));
  const original=readFileSync(join(f.repo,mul),'utf8');
  writeFileSync(join(f.repo,mul),'temporarily replaced');
  await review('hub_read',{path:mul});
  writeFileSync(join(f.repo,mul),original);
  await assert.rejects(review('hub_finish',{summary:'旧内容',verdict:'approved'}),/文件读取证据/);
  await review('hub_read',{path:mul});
  await review('hub_finish',{summary:'通过',verdict:'approved'});
  const sha=f.git('rev-parse','HEAD');
  await assert.rejects(call('hub_decide',{sha:'a'.repeat(40),decision:'accept',reason:'过期'}));
  writeFileSync(join(f.repo,sum),'changed');
  await assert.rejects(call('hub_decide',{sha,decision:'accept',reason:'脏工作树'}));
  writeFileSync(join(f.repo,sum),code);
  const accepted=await call('hub_decide',{sha,decision:'accept',reason:'证据完整'});
  assert.equal(accepted.accepted,sha);
  assert.equal(f.git('rev-list','--count','HEAD'),'3');
  assert.equal(readFileSync(join(f.repo,sum),'utf8'),code);
  assert.deepEqual(broker.pause().unresolved,[]);
  assert.ok(workers.every(w=>w.stopped));
});

test('暂停先撤销，旧缓冲和会话无法重放，显式恢复重新派单并拒绝错误候选',async t=>{
  const f=await rig(t);
  await f.call('hub_plan',plan);
  const old=await f.edit(0);
  assert.deepEqual(f.broker.pause(),{paused:true,unresolved:[]});
  assert.equal(f.workers[0].stopped,true);
  assert.equal(f.git('status','--porcelain'),'');
  await assert.rejects(old('hub_finish',{summary:'过期'}));
  await f.broker.recover();
  assert.equal(f.workers.length,2);
  await assert.rejects(old('hub_read',{path:sum}));
  const bad=await f.edit(1,sum,'module.exports = () => 0;\n');
  await bad('hub_finish',{summary:'提交候选'});
  const verify=await f.worker(2);
  assert.equal((await verify('hub_verify')).ok,false);
  await verify('hub_finish',{summary:'冒充通过'});
  assert.equal(f.broker.status().jobs[1].status,'failed');
  assert.equal(f.broker.status().jobs[1].worker_summary,'预登记验证失败');
  const sha=f.git('rev-parse','HEAD');
  await assert.rejects(f.call('hub_decide',{sha,decision:'accept',reason:'冒充通过'}));
  await f.call('hub_decide',{sha,decision:'rework',reason:'修复失败用例'});
  const fix=await f.edit(3,sum,'module.exports = (a,b) => a - b;\n');
  await assert.rejects(fix('hub_finish',{summary:'全部还原'}),/没有差异/);
  assert.equal(f.git('status','--porcelain'),'');
  assert.equal(f.git('rev-parse','HEAD'),sha);
  assert.equal(f.workers[3].completed,false);
  const read=await fix('hub_read',{path:sum});
  await fix('hub_patch',{path:sum,before:read.sha256,text:code});
  await fix('hub_finish',{summary:'已修复'});
  const retry=await f.worker(4);
  assert.equal((await retry('hub_verify')).ok,true);
  await retry('hub_finish',{summary:'通过'});
  const review=await f.worker(5);
  const instructions = f.specs[5]!;
  assert.match(instructions, /implement fix .*修正运算符[\s\S]*rework .*修复失败用例/);
  assert.match(instructions, /最新返工要求覆盖冲突的旧要求，其余要求保留/);
  assert.ok(instructions.includes(f.git('rev-parse','HEAD')));
  assert.ok(!instructions.includes(sha));
  await review('hub_read',{path:sum});
  await review('hub_finish',{summary:'已复查',verdict:'approved'});
  await assert.rejects(f.call('hub_decide',{sha,decision:'accept',reason:'旧回执'}));
  const current=f.git('rev-parse','HEAD');
  const final=await f.call('hub_decide',{sha:current,decision:'accept',reason:'当前候选通过'});
  assert.equal(final.accepted,current);
  writeFileSync(join(f.repo,sum),'changed');
  assert.equal(f.broker.status().accepted,null);
});

test('异步创建工单时连接中断，旧进程不能派单或签收', async t => {
  const f = await rig(t);
  const pending = f.call('hub_plan',plan);
  f.broker.disconnect();
  await assert.rejects(pending);
  await assert.rejects(f.call('hub_status'));
  assert.equal(f.workers.length,0);
  assert.equal(f.broker.status().accepted,null);
});

test('计划封存时暂停，工单与计划原子绑定，显式恢复只创建一单', async t => {
  const f = await rig(t);
  const pending = f.call('hub_plan',plan);
  f.broker.pause();
  await assert.rejects(pending,/暂停/);
  assert.equal(f.workers.length,0);
  assert.equal((await f.broker.recover()).workflow,'W1');
  assert.equal((await f.call('hub_plan',plan)).workflow,'W1');
  assert.equal(f.workers.length,1);
});

test('同波调研部分成功后暂停，恢复只重派剩余调研', async t => {
  const f = await rig(t);
  await f.call('hub_plan',{tasks:[task('a',sum,'research'),task('b',mul,'research')]});
  assert.equal(f.workers.length,2);
  const first = await f.worker(0);
  await first('hub_read',{path:sum});
  await first('hub_finish',{summary:'已检查加法'});
  assert.deepEqual(f.broker.pause().unresolved,[]);
  await f.broker.recover();
  assert.equal(f.workers.length,3);
  const second = await f.worker(2);
  await second('hub_read',{path:mul});
  await second('hub_finish',{summary:'已检查乘法'});
  assert.deepEqual(f.broker.status().jobs.map(j=>j.status),['succeeded','succeeded']);
});

test('启动回执丢失先核实请求，再按派单清退旧 Worker，拒绝未完成请求的重试', async t => {
  const f = await rig(t);
  f.loseReceipt();
  await assert.rejects(f.call('hub_plan',plan));
  assert.equal(f.workers.length,1);
  f.requestState('pending');
  await assert.rejects(f.broker.recover(),/仍在处理中/);
  assert.equal(f.workers[0].stopped,false);
  assert.equal(f.workers.length,1);
  f.requestState('completed');
  await f.broker.recover();
  assert.equal(f.workers[0].stopped,true);
  assert.equal(f.workers.length,2);
  assert.equal(f.broker.status().jobs[0].dispatch,2);
  await f.broker.recover();
  assert.equal(f.workers.length,2);
});

test('派单事务独立拒绝同文件改名抢占和跨波抢跑', async t => {
  const f = await rig(t);
  const {workflow} = await f.call('hub_plan',{tasks:[task('a'),task('b')]});
  const db = new DatabaseSync(f.c.state_db);
  try {
    db.function('pilot_authority',()=>1);
    const launch = (wave:number) => dispatchStep(db,f.c,workflow,
      {step:'implement',laneKey:'b',files:[sum],wave},()=>assert.fail('拒绝前已执行派单'));
    assert.throws(()=>launch(2),/受控派单/);
    db.exec("UPDATE jobs SET wave=1 WHERE name='b'");
    assert.throws(()=>launch(1),/受控派单/);
    assert.equal(db.prepare('SELECT count(*) AS n FROM dev_dispatches').get()!.n,1);
  } finally { db.close(); }
});
