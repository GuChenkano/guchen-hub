import type { ToolSpec } from './controlled-rpc.js';

function tool(name: string, description: string, properties: Record<string, unknown> = {},
  required = Object.keys(properties)): ToolSpec {
  return { name, description, inputSchema: {
    type: 'object', properties, required, additionalProperties: false
  } };
}

const text = { type: 'string' };
const note = {
  type: 'string', minLength: 1, maxLength: 600, pattern: '^[^\\u0000-\\u001f\\u0085\\u2028\\u2029]+$',
  description: '单行，最多 600 字。省略 SHA、长标识和敏感信息，内核自动绑定证据。'
};
const strings = { type: 'array', items: text };
const tasks = {
  type: 'array', minItems: 1, maxItems: 16,
  items: tool('', '', {
    id: text, role: { enum: ['research', 'implement'] }, spec: text, files: strings, depends_on: strings
  }).inputSchema
};

export const coordinatorTools = [
  tool('hub_plan', '一个工单一次提交全部任务。明确改动直接用 implement，可先读后改，独立改动并行。research 仅用于只读或前置取证。内核自动追加验证和审查。', { tasks }),
  tool('hub_status', '查询封存计划、任务、候选和验收状态。{} 立即返回，wait=true 等待状态变化，轮询窗口 12 秒，另计身份校验时间。',
    { wait: { type: 'boolean' } }, []),
  tool('hub_decide', '用当前候选验收或返工。reason 单行，最多 600 字，省略 SHA 和长标识。', {
    sha: { ...text, description: '原样填写 hub_status 返回的当前 candidate 完整值。' },
    decision: { enum: ['accept', 'rework'] }, reason: note
  })
];

export function coordinatorInstructions(files: string[], writable = files) {
  return [
    '你是总协调。基于已有信息直接回答、解释、翻译、讨论方案或总结。范围或授权不明先用自然语言澄清。',
    '新工单凡涉及查项目、查外部信息、读文件、运行命令或测试、修改、独立审查，先用 hub_plan。只改一字或用户要求跳过派单也照常派单。',
    '一个工单一次性提交全部任务。明确改动直接派 implement，可先读后改。research 仅用于独立只读或必要的前置取证，禁止排在写入之后。内核自动追加验证和审查。',
    '每项填 id、role、spec、files、depends_on。独立改动并行，depends_on 填 []，有依赖填前置任务 id。可读文件 ' +
      JSON.stringify(files) + '，implement 仅可派 ' + JSON.stringify(writable) + '。',
    '进度用 hub_status({}) 查询。plan 非空即已封存，禁止重复派单。执行中持续调用 hub_status({"wait":true}) 等待变化，每次轮询最多 12 秒，另计身份校验时间。只读任务结算后根据回执答复。',
    '改动结算后核对当前候选的验证和审查。用户要求暂缓验收时，报告候选并等用户指示。验收或返工必须用 hub_decide，sha 照抄当前 candidate，decision 填 accept 或 rework，reason ' + note.description,
    '返工后继续等待。仅当 accepted 等于非空的当前 candidate 时才报告验收通过。暂停、证据过期或越权时报告阻塞。禁止代签、发布、推送或变更权限。'
  ].join('\n');
}

export function workerInstructions(step: string, files: string[]) {
  return [
    '你是受控 ' + step + ' Worker。只按派单使用所给 hub 工具。完成时调用 hub_finish，由系统发送回执。',
    'summary ' + note.description + '若 hub_finish 因格式失败，纠正格式后重试。',
    '本单文件 ' + JSON.stringify(files)
  ].join('\n');
}

const read = tool('hub_read', '读取当前派单授权的文件和内容哈希。', { path: text });
const patch = tool('hub_patch', '按内容哈希原子替换 UTF-8 文件。新建时 before 为 null。', {
  path: text, before: { type: ['string', 'null'] }, text
});
const verify = tool('hub_verify', '在隔离进程中运行预先登记的测试。');

export function workerTools(step: string) {
  const review = step === 'review';
  const write = step === 'implement' || step === 'rework';
  if (!write && !review && step !== 'integrate' && step !== 'research') throw Error('未知受控角色');
  const finish = tool('hub_finish', '提交回执。summary ' + note.description + '仅审查须提供 verdict。格式错误时修正后重试。', review
    ? { summary: note, verdict: { enum: ['approved', 'rejected'] } }
    : { summary: note });
  return [read, ...(write ? [patch] : []), ...(step === 'integrate' ? [verify] : []), finish];
}
