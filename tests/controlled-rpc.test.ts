import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { parse } from 'smol-toml';
import { startControlledHost } from '../dist/tools/controlled-host.js';
import { connectControlledRpc, type ToolSpec } from '../dist/tools/controlled-rpc.js';
import { coordinatorInstructions, coordinatorTools, workerInstructions, workerTools } from '../dist/tools/controlled-tools.js';

const unsafe = {
  cwd: 'untrusted', model: 'unexpected', effort: 'low', approvalPolicy: 'on-request',
  sandbox: 'danger-full-access', sandboxPolicy: { type: 'dangerFullAccess' },
  config: { 'features.shell_tool': true, 'shell_environment_policy.set.ORCA_TERMINAL_HANDLE': 'structworker_untrusted' },
  dynamicTools: [{ name: 'exec_command' }], permissions: 'wide', baseInstructions: 'override',
  developerInstructions: 'override', environments: [{ environmentId: 'remote' }], modelProvider: 'remote',
  multiAgentMode: 'enabled', collaborationMode: { mode: 'plan' }, runtimeWorkspaceRoots: ['outside']
};
const model = 'gpt-6.3-astra-fast';
const accepted = { thread: { id: 'bound' }, sandbox: { type: 'readOnly', networkAccess: false }, model, approvalPolicy: 'never' };
const toolCall = {
  threadId: 'bound', turnId: 'round', tool: 'hub_status', arguments: { request: 'one' }, callId: 'tool-1'
};

function fixture(onRequest?: (thread: string, text: string) => void,
  tools: ToolSpec[] = [{ name: 'hub_status', description: 'query', inputSchema: { type: 'object' } }]) {
  const fromOrca = new PassThrough(), toOrca = new PassThrough();
  const fromCodex = new PassThrough(), toCodex = new PassThrough();
  const requests: any[] = [], responses: any[] = [], calls: unknown[] = [], bindings: unknown[] = [], failures: string[] = [];
  toCodex.on('data', line => requests.push(JSON.parse(line)));
  toOrca.on('data', line => responses.push(JSON.parse(line)));
  connectControlledRpc({
    fromOrca, toOrca, fromCodex, toCodex, model, effort: 'high', cwd: 'empty', catalog: 'safe',
    tools,
    instructions: 'assigned role',
    ...(onRequest && { onRequest }),
    async invoke(name, args, thread, call) {
      calls.push({ name, args, thread, call });
      if ((args as { fail?: boolean }).fail) throw Error('internal detail');
      return { done: true };
    },
    onThread(id, resume) {
      if (id !== 'bound') throw Error('wrong thread');
      bindings.push({ id, resume });
    },
    onFatal(reason) { failures.push(reason); }
  });
  const client = (message: unknown) => fromOrca.write(JSON.stringify(message) + '\n');
  const server = (message: unknown) => fromCodex.write(JSON.stringify(message) + '\n');
  client({ id: 'init', method: 'initialize', params: { capabilities: { experimentalApi: false } } });
  assert.equal(requests.at(-1).params.capabilities.experimentalApi, true);
  server({ id: 'init', result: {} });
  client({ method: 'initialized' });
  const open = () => {
    client({ id: 1, method: 'thread/start', params: unsafe });
    server({ id: 1, result: accepted });
  };
  const begin = () => {
    client({ id: 2, method: 'turn/start', params: {
      ...unsafe, threadId: 'bound', clientUserMessageId: 'm', input: [{ type: 'text', text: 'query', attachments: ['ignore'] }]
    } });
    server({ id: 2, result: { turn: { id: 'round' } } });
  };
  return { client, server, open, begin, requests, responses, calls, bindings, failures, fromOrca };
}

test('受控入口固定线程、逐轮权限、模型和白名单，技能发现不访问外部目录', () => {
  const f = fixture();
  const before = f.requests.length;
  for (const method of ['skills/extraRoots/set', 'skills/list', 'hooks/list', 'thread/list']) {
    f.client({ id: 5, method, params: { cwds: ['outside'] } });
    assert.ok(f.responses.at(-1).result);
  }
  assert.equal(f.requests.length, before);
  f.open();
  const options = f.requests.at(-1).params;
  assert.deepEqual(f.bindings, [{ id: 'bound', resume: false }]);
  assert.equal(options.sandbox, 'read-only');
  assert.equal(options.approvalPolicy, 'never');
  assert.equal(options.cwd, 'empty');
  assert.equal(options.model, model);
  assert.equal(options.config.model_catalog_json, 'safe');
  assert.equal(options.config['features.shell_tool'], false);
  assert.equal(options.config['features.multi_agent'], false);
  assert.equal(options.config['agents.enabled'], false);
  assert.equal(options.config['features.hooks'], false);
  assert.equal(options.config['features.code_mode_only'], false);
  assert.deepEqual(options.dynamicTools.map((t: { name: string }) => t.name), ['hub_status']);
  assert.equal(options.developerInstructions, 'assigned role');
  assert.doesNotMatch(JSON.stringify(options), /untrusted|unexpected|outside|override|permissions|exec_command/);
  f.begin();
  const policy = { threadId: 'bound', model, effort: 'high', approvalPolicy: 'never',
    sandboxPolicy: { type: 'readOnly', networkAccess: false } };
  assert.deepEqual(f.requests.at(-1).params, { ...policy, input: [{ type: 'text', text: 'query' }], clientUserMessageId: 'm' });
  f.client({ id: 3, method: 'thread/settings/update', params: { ...unsafe, threadId: 'bound' } });
  assert.deepEqual(f.requests.at(-1).params, policy);
  assert.deepEqual(f.failures, []);
});

test('总协调一次性派发独立改动，等待已登记任务并按候选和用户指示验收', () => {
  const instructions = coordinatorInstructions(['a.ts', 'b.ts'], ['a.ts']);
  assert.match(instructions, /自然语言澄清/);
  assert.match(instructions, /一次性提交.*直接派 implement.*先读后改/);
  assert.match(instructions, /research.*前置取证.*禁止排在写入之后.*自动追加验证和审查/);
  assert.match(instructions, /独立改动并行.*implement 仅可派 \["a.ts"\]/);
  assert.ok(instructions.includes('hub_status({"wait":true})'));
  assert.match(instructions, /暂缓验收.*等用户指示.*hub_decide.*当前 candidate/);
  assert.match(instructions, /accepted 等于非空的当前 candidate/);
  const f = fixture(undefined, coordinatorTools);
  f.open();
  const tools: ToolSpec[] = f.requests.at(-1).params.dynamicTools;
  const status = tools.find(tool => tool.name === 'hub_status')!;
  assert.deepEqual(status.inputSchema, {
    type: 'object', properties: { wait: { type: 'boolean' } }, required: [], additionalProperties: false
  });
  assert.match(status.description, /12 秒/);
  assert.deepEqual(tools.find(tool => tool.name === 'hub_decide')!.inputSchema.required, ['sha', 'decision', 'reason']);
});

test('Worker 回执和验收理由限定单行短文本，只有审查要求裁决', () => {
  const decide = coordinatorTools.find(tool => tool.name === 'hub_decide')!;
  const { reason } = decide.inputSchema.properties as { reason: { pattern: string; maxLength: number } };
  assert.equal(reason.maxLength, 600);
  for (const separator of ['\0', '\t', '\u001f', '\r', '\n', '\u0085', '\u2028', '\u2029'])
    assert.doesNotMatch('first' + separator + 'second', new RegExp(reason.pattern));
  assert.match('核验通过', new RegExp(reason.pattern));
  for (const step of ['implement', 'research', 'integrate', 'review', 'rework']) {
    const finish = workerTools(step).find(tool => tool.name === 'hub_finish')!;
    assert.deepEqual((finish.inputSchema.properties as Record<string, unknown>).summary, reason);
    assert.deepEqual(finish.inputSchema.required, step === 'review' ? ['summary', 'verdict'] : ['summary']);
    assert.match(workerInstructions(step, ['a.ts']), /单行.*600.*SHA.*长标识.*内核自动绑定.*纠正格式后重试/);
  }
});

test('失败回执按工具提示查封存、修正格式或核对候选，隐藏异常和输入', async () => {
  for (const [tool, tools, expected] of [
    ['hub_plan', coordinatorTools, /先用 hub_status.*仅在未封存时修正.*已封存则继续查进度/],
    ['hub_finish', workerTools('review'), /summary.*单行.*600.*SHA.*长标识.*verdict.*修正后重试/],
    ['hub_decide', coordinatorTools, /hub_status.*accepted.*candidate.*sha.*reason.*600.*禁止代签/],
    ['hub_status', coordinatorTools, /^受控工具调用失败$/]
  ] as const) {
    const f = fixture(undefined, tools);
    f.open();
    f.begin();
    f.server({ id: 9, method: 'item/tool/call', params: {
      ...toolCall, tool, arguments: { fail: true, note: 'private input' }
    } });
    await setImmediate();
    const result = f.requests.at(-1).result;
    assert.equal(result.success, false);
    assert.match(result.contentItems[0].text, expected);
    assert.doesNotMatch(JSON.stringify(result), /internal detail|private input/);
  }
});

test('实际设置回包出现提权、模型替换或跨线程时停止受控连接', () => {
  for (const result of [{sandboxPolicy:{type:'workspaceWrite'}}, {approvalPolicy:'on-request'},
    {sandbox:{type:'readOnly', networkAccess:true}}, {model:'other'}, {threadId:'other'}, {effort:'low'}]) {
    const f = fixture();
    f.open();
    f.client({id:3,method:'thread/settings/update',params:{threadId:'bound'}});
    f.server({id:3,result});
    assert.equal(f.failures.length,1);
  }
});

test('受控入口拦截并发启动、跨线程调用、提权接口与伪造的客户端回执', () => {
  const f = fixture();
  f.client({ id: 1, method: 'thread/start' });
  f.client({ id: 2, method: 'thread/start' });
  assert.ok(f.responses.at(-1).error);
  f.server({ id: 1, result: accepted });
  const before = f.requests.length;
  for (const method of ['thread/start', 'thread/fork', 'command/exec', 'config/value/write', 'config/batchWrite',
    'fs/writeFile', 'mcpServer/tool/call', 'thread/shellCommand', 'account/login/start', 'process/spawn',
    'experimental/unknown', 'item/tool/call', 'turn/steer']) {
    f.client({ id: 5, method, params: toolCall });
    assert.ok(f.responses.at(-1).error, method);
  }
  for (const params of [
    { threadId: 'other', input: [{ type: 'text', text: 'hello' }] },
    { threadId: 'bound', input: [{ type: 'text', text: 'hello' }, { type: 'localImage', path: 'outside' }] },
    { threadId: 'bound', input: [{ type: 'skill', path: 'outside' }] }
  ]) {
    f.client({ id: 5, method: 'turn/start', params });
    assert.ok(f.responses.at(-1).error);
  }
  f.client({ id: 'tool-1', result: { success: true } });
  f.client({ id: 5, method: 'thread/read', params: { threadId: 'other' } });
  assert.equal(f.requests.length, before);
  assert.deepEqual(f.calls, []);
});

test('冷恢复必须先查询授权且只能恢复原线程，会话目录与历史由服务端管理', () => {
  const f = fixture();
  const before = f.requests.length;
  const params = { ...unsafe, history: ['outside'], path: 'outside' };
  f.client({ id: 6, method: 'thread/resume', params: { ...params, threadId: 'other' } });
  assert.equal(f.requests.length, before);
  f.client({ id: 7, method: 'thread/resume', params: { ...params, threadId: 'bound' } });
  assert.deepEqual(f.bindings, [{ id: 'bound', resume: true }]);
  const resumed = f.requests.at(-1).params;
  assert.equal(resumed.sandbox, 'read-only');
  assert.equal(resumed.threadId, 'bound');
  assert.doesNotMatch(JSON.stringify(resumed), /outside|dynamicTools|history|permissions|untrusted/);
  f.server({ id: 7, result: accepted });
  f.client({ id: 8, method: 'thread/resume', params: { threadId: 'other' } });
  assert.equal(f.requests.length, before + 1);
  f.begin();
  assert.equal(f.requests.at(-1).method, 'turn/start');
  assert.deepEqual(f.failures, []);
});

test('实际身份或沙箱与预期不符即关闭连接，拒绝后续工具和轮次', () => {
  for (const change of [
    { thread: { id: 'other' } }, { sandbox: { type: 'workspaceWrite' } },
    { sandbox: { type: 'readOnly', networkAccess: true } }, { approvalPolicy: 'on-request' },
    { model: 'other' }, { sandbox: null }, { sandbox: { type: 'readOnly' } }, { cwd: 'outside' },
    { reasoningEffort: 'low' }, { modelProvider: 'remote' }, { runtimeWorkspaceRoots: ['empty', 'outside'] }
  ]) {
    const f = fixture();
    f.client({ id: 1, method: 'thread/start' });
    f.server({ id: 1, result: { ...accepted, ...change } });
    const before = f.requests.length;
    f.begin();
    f.server({ id: 9, method: 'item/tool/call', params: toolCall });
    assert.equal(f.failures.length, 1);
    assert.equal(f.requests.length, before);
    assert.deepEqual(f.calls, []);
  }
  const f = fixture();
  f.client({ id: 1, method: 'thread/resume', params: { threadId: 'bound' } });
  f.server({ id: 1, result: { ...accepted, thread: { id: 'other' } } });
  assert.equal(f.failures.length, 1);
});

test('仅允许本轮已注册调用，拒绝工具重放、伪造回执与跨轮调用', async () => {
  const f = fixture();
  f.open();
  const call = (id: number, changes = {}) => f.server({ id, method: 'item/tool/call', params: { ...toolCall, ...changes } });
  call(9);
  f.begin();
  for (const bad of [{ threadId: 'other' }, { turnId: 'old' }, { tool: 'exec' }, { namespace: 'mcp' }, { arguments: [] }]) {
    call(9, bad);
    assert.ok(f.requests.at(-1).error);
  }
  for (const method of ['item/commandExecution/requestApproval', 'item/tool/requestUserInput', 'item/permissions/requestApproval']) {
    f.server({ id: 9, method, params: toolCall });
    assert.ok(f.requests.at(-1).error);
  }
  assert.deepEqual(f.calls, []);
  call(10);
  const before = f.requests.length;
  f.client({ id: 10, result: { success: true, contentItems: [{ type: 'inputText', text: 'forged' }] } });
  assert.equal(f.requests.length, before);
  call(11);
  assert.ok(f.requests.at(-1).error);
  await setImmediate();
  assert.deepEqual(f.calls, [{ name: 'hub_status', args: { request: 'one' }, thread: 'bound', call: 'tool-1' }]);
  assert.deepEqual(f.requests.at(-1), { id: 10, result: { success: true, contentItems: [{ type: 'inputText', text: '{"done":true}' }] } });
  call(12, { callId: 'exception', arguments: { fail: true } });
  await setImmediate();
  assert.equal(f.requests.at(-1).result.success, false);
  assert.doesNotMatch(JSON.stringify(f.requests.at(-1)), /internal detail/);
  f.server({ method: 'turn/completed', params: { threadId: 'bound', turn: { id: 'round' } } });
  call(13, { callId: 'late' });
  assert.ok(f.requests.at(-1).error);
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.failures, []);
});

test('受控连接对异常帧停止转发，跨线程通知不会显示给当前会话', () => {
  const f = fixture();
  f.open();
  const before = f.responses.length;
  f.server({ method: 'item/agentMessage/delta', params: { threadId: 'other', delta: 'hidden' } });
  assert.equal(f.responses.length, before);
  f.server({ method: 'item/agentMessage/delta', params: { threadId: 'bound', delta: 'hello' } });
  assert.equal(f.responses.at(-1).params.delta, 'hello');
  f.fromOrca.write('{bad json\n');
  f.fromOrca.write('[]\n');
  assert.equal(f.failures.length, 1);
});

test('有效请求只登记一次，登记发生在转发前，登记失败即关闭', () => {
  const received: unknown[] = [];
  const f = fixture((thread, text) => received.push({ thread, text, previous: f.requests.at(-1).method }));
  f.open();
  const input = [{ type: 'text', text: 'first' }, { type: 'text', text: 'second' }];
  f.client({ id: 2, method: 'turn/start', params: { threadId: 'other', input } });
  f.client({ id: 3, method: 'turn/start', params: { threadId: 'bound', input: [{ type: 'skill' }] } });
  f.client({ id: 4, method: 'turn/start', params: { threadId: 'bound', input } });
  f.client({ id: 5, method: 'turn/start', params: { threadId: 'bound', input } });
  assert.deepEqual(received, [{ thread: 'bound', text: 'first\nsecond', previous: 'thread/start' }]);
  assert.equal(f.requests.at(-1).id, 4);
  const denied = fixture(() => { throw Error('private error'); });
  denied.open();
  denied.begin();
  assert.equal(denied.requests.at(-1).method, 'thread/start');
  assert.equal(denied.failures.length, 1);
  assert.doesNotMatch(denied.failures[0]!, /private/);
});

function hostFixture(t: TestContext): Parameters<typeof startControlledHost>[0] {
  mkdirSync(resolve('.scratch'), { recursive: true });
  const base = realpathSync.native(resolve('.scratch'));
  const root = mkdtempSync(join(base, 'controlled-host-'));
  t.after(() => {
    assert.equal(dirname(realpathSync.native(root)), base);
    rmSync(root, { recursive: true, force: true });
  });
  return {
    root, binary: process.execPath, sourceCatalog: resolve('config/model-catalog.json'),
    url: 'http://127.0.0.1:38591/v1', argv: ['app-server'], model, effort: 'high',
    tools: [{ name: 'hub_status', description: 'query', inputSchema: { type: 'object' } }],
    instructions: 'controlled', async invoke() {}, onThread() {}, onFatal() { assert.fail(); }
  };
}

test('受控宿主拒绝共享实例、代理跳转、附加启动项及未登记模型', t => {
  const opts = hostFixture(t);
  for (const argv of [
    [], ['app-server', '--config', 'thread_unload_delay_secs=0'],
    ['-c', 'thread_unload_delay_secs=0', 'app-server'], ['app-server', '--config=thread_unload_delay_secs=0'],
    ['app-server', 'daemon'], ['app-server', 'proxy'], ['app-server', '--listen', 'ws://127.0.0.1:9999'],
    ['app-server', '--enable', 'shell_tool'], ['exec']
  ]) assert.throws(() => startControlledHost({ ...opts, argv }), /独占/);
  for (const url of [
    'https://127.0.0.1:8000/v1', 'http://localhost:8000/v1', 'http://127.0.0.1:0/v1',
    'http://127.0.0.1:65536/v1', 'http://account@127.0.0.1:80/v1', 'http://127.0.0.1:8080/v1?x=1',
    'http://127.0.0.1:80/v1/../other', 'http://127.0.0.1:80/v1#extra'
  ]) assert.throws(() => startControlledHost({ ...opts, url }), /代理/);
  assert.throws(() => startControlledHost({ ...opts, model: 'unknown' }), /未登记/);
  assert.throws(() => startControlledHost({ ...opts, effort: 'unknown' }), /未登记/);
  assert.deepEqual(readdirSync(opts.root), []);
  writeFileSync(join(opts.root, 'old.txt'), 'unrelated');
  assert.throws(() => startControlledHost(opts), /全新/);
});

test('宿主固定隔离环境、本地模型和独占目录，恢复仅接受原角色及空工作区', t => {
  const opts = hostFixture(t);
  const spawn = t.mock.method(childProcess, 'spawn', () => {
    assert.throws(() => startControlledHost(opts), /正在运行/);
    throw Error('mock spawn');
  });
  assert.throws(() => startControlledHost(opts), /mock spawn/);
  const [binary, argv, launch] = spawn.mock.calls[0]!.arguments as unknown as [
    string, string[], { env: Record<string, string>; cwd: string; shell: boolean }
  ];
  assert.equal(binary, process.execPath);
  assert.deepEqual(argv, ['app-server', '--stdio', '--strict-config']);
  assert.equal(launch.shell, false);
  const { cwd, env } = launch;
  assert.deepEqual(readdirSync(cwd), []);
  assert.equal(cwd, join(opts.root, 'work'));
  assert.equal(env.CODEX_HOME, join(opts.root, 'codex'));
  assert.equal(env.HOME, env.USERPROFILE);
  assert.doesNotMatch(Object.keys(env).join(' '), /ORCA_|OPENAI_|PROXY_URL|API_KEY|TOKEN|NODE_OPTIONS|AUTH/);
  const file = join(env.CODEX_HOME!, 'config.toml');
  const config = parse(readFileSync(file, 'utf8')) as any;
  assert.deepEqual({ ...config.model_providers.controlled }, {
    name: 'Isolated trial', base_url: opts.url, wire_api: 'responses', requires_openai_auth: false
  });
  assert.equal(config.features.hooks, false);
  assert.equal(config.features.multi_agent_v2, false);
  assert.equal(config.agents.enabled, false);
  assert.equal(config.features.skip_host_skill_discovery, true);
  assert.equal(config.sandbox_mode, 'read-only');
  assert.equal(config.model_reasoning_effort, 'high');
  const list = JSON.parse(readFileSync(config.model_catalog_json, 'utf8')).models;
  assert.equal(list.length, 1);
  assert.equal(list[0].slug, model);
  assert.equal(list[0].shell_type, 'disabled');
  assert.equal(list[0].apply_patch_tool_type, null);
  assert.equal(list[0].tool_mode, null);
  assert.equal(list[0].model_messages, null);
  assert.equal(list[0].base_instructions, opts.instructions);
  assert.deepEqual(list[0].experimental_supported_tools, []);
  writeFileSync(file, 'sandbox_mode="danger-full-access"');
  assert.throws(() => startControlledHost(opts), /mock spawn/);
  assert.deepEqual(parse(readFileSync(file, 'utf8')), config);
  assert.throws(() => startControlledHost({ ...opts, tools: [] }), /角色/);
  writeFileSync(join(cwd, 'unexpected.txt'), 'outside');
  assert.throws(() => startControlledHost(opts), /必须为空/);
  rmSync(join(cwd, 'unexpected.txt'));
  writeFileSync(join(env.CODEX_HOME!, 'hooks.json'), '{}');
  assert.throws(() => startControlledHost(opts), /外部配置/);
  assert.equal(spawn.mock.callCount(), 2);
});
