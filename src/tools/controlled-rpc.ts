import { createInterface } from 'node:readline';

export type ToolSpec = { name: string; description: string; inputSchema: Record<string, unknown> };
type Options = {
  fromOrca: NodeJS.ReadableStream;
  toOrca: NodeJS.WritableStream;
  fromCodex: NodeJS.ReadableStream;
  toCodex: NodeJS.WritableStream;
  cwd: string;
  catalog: string;
  model: string;
  effort: string;
  tools: ToolSpec[];
  instructions: string;
  invoke: (name: string, args: unknown, threadId: string, callId: string) => Promise<unknown>;
  onThread: (threadId: string, resume: boolean) => void;
  onRequest?: (threadId: string, text: string) => void;
  onFatal: (reason: string) => void;
};

type Message = Record<string, unknown>;
type Id = string | number;

function object(value: unknown): value is Message {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function identifier(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f]/.test(value);
}

function requestId(id: unknown): id is Id {
  return identifier(id) || typeof id === 'number' && Number.isSafeInteger(id);
}

function write(output: NodeJS.WritableStream, message: Message) {
  output.write(JSON.stringify(message) + '\n');
}

function reject(output: NodeJS.WritableStream, id: unknown) {
  if (requestId(id)) write(output, { id, error: { code: -32601, message: '受控会话拒绝了该请求' } });
}

// A call can fail after the broker has already recorded a plan or a decision.
const failureHints = new Map([
  ['hub_plan', '计划提交未确认。先用 hub_status({}) 查看 plan。仅在未封存时修正计划重提。检查文件范围和依赖，改动用 implement，禁止在写入后安排 research。已封存则继续查进度。'],
  ['hub_finish', '回执未确认。summary 须为单行、最多 600 字，省略 SHA 和长标识。仅审查须附 verdict。格式错误时修正后重试 hub_finish，仍受阻则如实报告。'],
  ['hub_decide', '决策未确认。先用 hub_status({}) 核对 accepted、当前 candidate 和核验结果。仅在仍需决策且获授权时用当前 candidate 填 sha。reason 须为单行、最多 600 字，省略 SHA 和长标识。']
]);

export const controlledFeatures = {
  api_key_model_discovery: false, apps: false, browser_use: false, browser_use_external: false,
  browser_use_full_cdp_access: false, code_mode: false, code_mode_only: false, code_mode_host: false,
  computer_use: false, daemon_auto_start: false, enable_request_compression: false, goals: false,
  hooks: false, image_generation: false, in_app_browser: false, in_app_local_automation: false,
  multi_agent: false, multi_agent_v2: false, multi_agent_v2_dynamic_tools: false, plugins: false,
  plugin_sharing: false, remote_plugin: false, shell_snapshot: false, shell_tool: false,
  skill_mcp_dependency_install: false, skill_search: false, skip_host_skill_discovery: true,
  sleep_tool: false, unified_exec: false, view_image: false, workspace_dependencies: false
};

function threadOptions(opts: Options) {
  return {
    cwd: opts.cwd, model: opts.model, approvalPolicy: 'never', sandbox: 'read-only',
    developerInstructions: opts.instructions,
    config: {
      model_catalog_json: opts.catalog, model_reasoning_effort: opts.effort, web_search: 'disabled',
      'windows.sandbox': 'unelevated', 'agents.enabled': false,
      ...Object.fromEntries(Object.entries(controlledFeatures).map(([key, value]) => ['features.' + key, value]))
    }
  };
}

function textInput(input: unknown) {
  if (!Array.isArray(input) || !input.length || input.length > 128) return;
  const items = [];
  for (const part of input) {
    if (!object(part) || part.type !== 'text' || typeof part.text !== 'string') return;
    items.push({ type: 'text', text: part.text });
  }
  return items;
}

// One connection owns one thread. Rebuild each accepted request so new upstream fields default to denied.
export function connectControlledRpc(opts: Options): void {
  const { fromOrca, toOrca, fromCodex, toCodex } = opts;
  const dynamicTools = opts.tools.map(({ name, description, inputSchema }) =>
    ({ type: 'function', name, description, inputSchema, deferLoading: false }));
  const names = new Set(dynamicTools.map(tool => tool.name));
  const pending = new Map<Id, string>();
  const calls = new Set<string>();
  let closed = false;
  let initialized = false;
  let thread: string | undefined;
  let opening: 'start' | 'resume' | undefined;
  let resumeId: string | undefined;
  let startingTurn = false;
  let turn: string | undefined;

  function fatal(reason: string) {
    if (closed) return;
    closed = true;
    opts.onFatal(reason);
  }

  function fromClient({ id, method, params }: Message) {
    if (method === 'initialized' && initialized && id === undefined) {
      write(toCodex, { method });
      return;
    }
    if (!requestId(id) || typeof method !== 'string' || pending.has(id)) {
      reject(toOrca, id);
      return;
    }
    const p = object(params) ? params : {};
    function send(params: Message) {
      pending.set(id as Id, method as string);
      write(toCodex, { id, method, params });
    }
    if (!initialized) {
      if (method !== 'initialize' || pending.size) return reject(toOrca, id);
      return send({
        clientInfo: { name: 'guchen_hub_controlled', title: 'guchen-hub', version: '1.0' },
        capabilities: { experimentalApi: true }
      });
    }
    // Answer discovery locally. Do not import Orca's skill roots or enumerate other threads.
    switch (method) {
      case 'skills/extraRoots/set': return write(toOrca, { id, result: {} });
      case 'skills/list':
      case 'hooks/list': return write(toOrca, { id, result: { data: [] } });
      case 'thread/list':
      case 'thread/loaded/list': return write(toOrca, { id, result: { data: [], nextCursor: null } });
      case 'thread/start':
        if (thread || opening) return reject(toOrca, id);
        opening = 'start';
        return send({ ...threadOptions(opts), dynamicTools });
      case 'thread/resume':
        if (opening || turn || startingTurn || !identifier(p.threadId) || thread && p.threadId !== thread)
          return reject(toOrca, id);
        // Authorize before Codex loads any persisted turns, tools or session metadata.
        try { opts.onThread(p.threadId, true); }
        catch { return reject(toOrca, id); }
        opening = 'resume';
        resumeId = p.threadId;
        return send({ ...threadOptions(opts), threadId: resumeId });
    }
    if (!thread || opening || p.threadId !== thread) return reject(toOrca, id);
    const policy = {
      threadId: thread, model: opts.model, effort: opts.effort, approvalPolicy: 'never',
      sandboxPolicy: { type: 'readOnly', networkAccess: false }
    };
    switch (method) {
      case 'thread/read': return send({ threadId: thread, includeTurns: p.includeTurns === true });
      case 'thread/settings/update': return send(policy);
      case 'turn/start': {
        const input = textInput(p.input);
        if (!input || startingTurn || turn) return reject(toOrca, id);
        startingTurn = true;
        opts.onRequest?.(thread, input.map(part => part.text).join('\n'));
        const clientUserMessageId = identifier(p.clientUserMessageId) ? p.clientUserMessageId : undefined;
        return send({ ...policy, input, clientUserMessageId });
      }
      case 'turn/interrupt':
        if (!turn || p.turnId !== turn) return reject(toOrca, id);
        send({ threadId: thread, turnId: turn });
        turn = undefined;
        return;
      default: reject(toOrca, id);
    }
  }

  async function toolCall(id: Id, p: Message) {
    if (!thread || !turn || opening || p.threadId !== thread || p.turnId !== turn || p.namespace != null ||
        typeof p.tool !== 'string' || !names.has(p.tool) || !identifier(p.callId) || calls.has(p.callId) ||
        !object(p.arguments)) return reject(toCodex, id);
    calls.add(p.callId);
    let text: string;
    let success = false;
    try {
      const result = await opts.invoke(p.tool, p.arguments, thread, p.callId);
      text = JSON.stringify(result ?? null);
      success = true;
    } catch {
      const hint = failureHints.get(p.tool);
      text = hint ? hint + '禁止代签或变更权限。' : '受控工具调用失败';
    }
    if (closed) return;
    if (p.turnId !== turn) return reject(toCodex, id);
    write(toCodex, { id, result: { success, contentItems: [{ type: 'inputText', text }] } });
  }

  function reply(id: Id, message: Message) {
    const method = pending.get(id);
    if (!method) return;
    pending.delete(id);
    const { result, error } = message;
    if (method === 'turn/start') startingTurn = false;
    if (error != null) {
      // A failed open can still have created server state. Never reuse that process for another thread.
      reject(toOrca, id);
      if (method === 'thread/start' || method === 'thread/resume') fatal('受控会话启动失败');
      return;
    }
    if (!object(result)) return fatal('应用服务器响应格式异常');
    if (method === 'initialize') initialized = true;
    if (method === 'thread/start' || method === 'thread/resume') {
      const actual = object(result.thread) ? result.thread.id : undefined;
      if (!identifier(actual) || opening === 'resume' && actual !== resumeId ||
          !object(result.sandbox) || result.sandbox.type !== 'readOnly' || result.sandbox.networkAccess !== false ||
          result.cwd !== undefined && result.cwd !== opts.cwd ||
          result.runtimeWorkspaceRoots !== undefined && (!Array.isArray(result.runtimeWorkspaceRoots) ||
            result.runtimeWorkspaceRoots.length !== 1 || result.runtimeWorkspaceRoots[0] !== opts.cwd) ||
          result.reasoningEffort !== undefined && result.reasoningEffort !== opts.effort ||
          result.modelProvider !== undefined && result.modelProvider !== 'controlled' ||
          result.approvalPolicy !== 'never' || result.model !== opts.model)
        return fatal('受控会话身份、模型或权限不匹配');
      if (opening === 'start') opts.onThread(actual, false);
      thread = actual;
      opening = undefined;
    }
    if (method === 'thread/settings/update' || method === 'turn/start') {
      const sandbox = result.sandboxPolicy ?? result.sandbox;
      if ((sandbox !== undefined && (!object(sandbox) || sandbox.type !== 'readOnly' || sandbox.networkAccess !== false)) ||
          (result.approvalPolicy !== undefined && result.approvalPolicy !== 'never') ||
          (result.model !== undefined && result.model !== opts.model) ||
          (result.effort !== undefined && result.effort !== opts.effort) ||
          (result.threadId !== undefined && result.threadId !== thread))
        return fatal('受控轮次的实际设置发生变化');
    }
    if (method === 'turn/start') {
      if (!object(result.turn) || !identifier(result.turn.id)) return fatal('无法确认受控轮次');
      turn = result.turn.id;
    }
    write(toOrca, { id, result });
  }

  function fromServer(message: Message) {
    const { id, method, params } = message;
    if (requestId(id)) {
      if (method === undefined) return reply(id, message);
      if (method === 'item/tool/call' && object(params)) {
        void toolCall(id, params).catch(() => fatal('受控工具响应失败'));
      } else reject(toCodex, id);
      return;
    }
    if (id !== undefined || !object(params) || typeof method !== 'string') return;
    if (!thread || opening || params.threadId !== undefined && params.threadId !== thread) return;
    if (object(params.thread) && params.thread.id !== thread) return;
    if (method === 'turn/completed' && object(params.turn) && params.turn.id === turn) turn = undefined;
    if (method === 'error' || /^(thread|turn|item|serverRequest)\//.test(method)) write(toOrca, message);
  }

  function listen(source: NodeJS.ReadableStream, handle: (message: Message) => void) {
    const lines = createInterface({ input: source, crlfDelay: Infinity });
    lines.on('line', line => {
      if (closed) return;
      try {
        const message: unknown = JSON.parse(line);
        if (!object(message)) return fatal('无效的受控协议消息');
        handle(message);
      } catch {
        fatal('受控协议处理失败');
      }
    });
    lines.on('error', () => fatal('受控协议输入失败'));
  }
  listen(fromOrca, fromClient);
  listen(fromCodex, fromServer);
  fromOrca.once('end', () => { closed = true; toCodex.end(); });
  fromCodex.once('end', () => { closed = true; toOrca.end(); });
  toCodex.on('error', () => fatal('应用服务器连接失败'));
  toOrca.on('error', () => fatal('聊天连接失败'));
}
