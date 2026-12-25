# 受控派单与验证

受控入口默认关闭。它只接管按下述条件新建的 Orca 结构化会话。普通 CLI 和常驻服务沿用各自的入口。

## 从对话到验收

总协调根据对话决定直接回答、澄清，或提交 `hub_plan`。查阅文件和执行改动的权限由 Hub 在每次调用时检查。总协调只持有 `hub_plan`、`hub_status` 和 `hub_decide`，原生命令、文件补丁、MCP 和子代理调用会被拦截。

例如，用户要求独立修复两个文件，总协调可以一次提交以下计划。每个实施 Worker 都能先读取自己的文件。

```json
{
  "tasks": [
    { "id": "sum", "role": "implement", "spec": "修复加法实现", "files": ["src/sum.cjs"], "depends_on": [] },
    { "id": "mul", "role": "implement", "spec": "修复乘法实现", "files": ["src/mul.cjs"], "depends_on": [] }
  ]
}
```

1. Hub 校验文件清单、任务依赖、角色和并发容量。需要前置取证时，计划中的 `research` 任务先执行。能并行的独立写入可在同一批次派发。
2. Hub 核对 Orca 的实际会话、派单、工作树、资源归属、模型和推理强度。Worker 只能读取该单授权的文件。实施和返工用 `hub_patch` 暂存修改，完工时复核读取哈希、基线和实际差异。
3. 有写入时，Hub 自动追加登记过的测试和独立审查。验证进程记录候选提交和结果，审查 Worker 以 `xhigh` 复核变更文件。总协调用 `hub_status` 查看进度，传入 `{"wait":true}` 可等待状态变化。
4. 总协调通过 `hub_decide` 提交验收或返工意见。验收要求当前 Git `HEAD`、候选、验证和审查证据对应同一提交，且工作树干净。返工后重新验证和审查。最终结果以 Hub 保存的验收记录为准。

相关实现见 [调度器](../src/control-plane/controlled-broker.ts)、[身份校验](../src/control-plane/controlled-authority.ts)、[会话网关](../src/tools/controlled-rpc.ts) 和 [工作区限制](../src/tools/controlled-workspace.ts)。

## 隔离环境

受控入口用于 `iter` 轨。操作员需要专用的 Orca 实例和数据目录、本机控制终端、独占的 Codex CLI `0.170.0` 标准输入输出进程及本机模型代理。每个实例在 `.scratch/<name>/` 下独立保存状态，名称由小写字母开头，允许小写字母、数字和连字符，长度 2 至 49 个字符。

| 位置 | 内容 |
| --- | --- |
| `profile/` | 专用的 Orca 数据目录 |
| `repo/` | 干净、无远端的独立 Git 仓库，当前分支须以 `pilot/` 开头 |
| `pilot.json` | 操作员登记的本机配置，字段见下表 |

| 清单字段 | 要求 |
| --- | --- |
| `enabled`、`mode` | 显式启用需设为 `true`，模式为 `normal` 或 `sprint` |
| `instance`、`terminal` | 绑定专用 Orca 实例和控制终端 |
| `codex`、`orca` | 本机可执行文件的绝对路径 |
| `url` | 回环接口 `http://127.0.0.1:<端口>/v1`，认证由独立代理处理 |
| `files`、`writable` | 可读取和可写入的仓库相对路径数组。可写清单须为可读清单的子集 |
| `tests` | 单独登记的测试路径数组，与 `files` 分开。写入任务需要至少一项测试 |

构建后，操作员使用 `node dist/tools/controlled-server.js <name> <command>` 管理实例。`init` 初始化隔离状态，`status` 查看候选与证据，`advance` 推进任务，`pause` 先撤权再回收，`recover` 对账后恢复。会话启动由 Orca 通过独占的 `app-server` 入口完成。配置漂移、授权失效或提交与账本不一致时，先暂停并核对状态。

文件限预登记且不超过 512 KiB 的 UTF-8 普通文件。验证器支持同步 JS/CJS、静态相对依赖和有限的断言集合。通用 Shell、任意项目构建、外网取证和生产部署超出此入口的能力范围。隔离依赖受信任的本机操作员和独占工作区。

## 验证

安装依赖并构建后，可在仓库根目录运行以下命令。专项测试使用临时仓库和模拟的 Orca 回执，完整隔离检查还覆盖旧库迁移、兼容性、并发及审批流程。

```powershell
node --test tests/controlled-authority.test.ts tests/controlled-rpc.test.ts tests/controlled-workspace.test.ts tests/controlled-broker.test.ts
npm run check:isolated
```

2026 年 12 月 24 日的 Windows 隔离盲测使用 Orca 1.4.310、Codex CLI 0.170.0 和 Node.js 24.16.0。总协调和 Worker 均使用真实模型，每道题创建独立会话和样例仓库。评分核对工具调用、派单归属、提交和隐藏断言。

| 项目 | 结果 |
| --- | --- |
| 修复后的首轮分流 | 普通 40/40，速蹬 40/40 |
| 端到端任务，两个模式合计 | 初版 6/14，修复后原题 14/14，最终构建新题 14/14 |
| 修复后的两轮执行 | 68 单 Worker 完成，84/84 个隐藏断言通过 |
| 写入与验收 | 24 次提交与账本逐一匹配，16 道写入题通过验收 |

初版失败集中在取证顺序、回执格式和复审超时。修复后覆盖直接回答、澄清、只读取证、单文件修改、并行修改、诱导绕过派单和同单返工。以上分数仅覆盖这些样例。

普通模式请求 `gpt-6.3-astra`，速蹬模式请求 `gpt-6.3-astra-fast`。修复后的速蹬响应均标注 `gpt-6.3-astra` 和 `service_tier=default`。已验证请求路由，独立快速服务等级仍待上游确认。
