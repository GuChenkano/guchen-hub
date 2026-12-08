# guchen-hub

guchen-hub 在本地保存 Orca 编排状态，把派单、结算、审查和 Git 快进串成可追踪工单。总协调分析需求、制定方案、权衡取舍、拆单并验收。Worker 按单取证、实测、实施、验证或独立只读审查。业务代码在独立 Git 仓库交付。

| 原语 | 用途 |
| --- | --- |
| Event Inbox | 保存待处理事件和去重状态 |
| Timers | 保存巡检目标和复盘的执行窗口 |
| Memory | 保存人工笔记、异常初诊、待审草案 |
| Permissions | 使用泳道租约和执行宿主权限，按需启用只读采集代理 |
| Outbox | 保存投递记录和重试状态，内置 orca-local |

日常派单可直接运行 CLI。守护进程、只读巡检、夜间复盘、Windows 凭据隔离均可按需组合。

## 第一次启动

准备 Node.js 24.16 或更新的版本和 Git。正式派单需要已登录的 Orca CLI，先运行 orca orchestration --help 确认入口。PowerShell 及 .NET Framework 编译器用于 Windows 宿主工具；非 Windows 的核心 CLI 无需 PowerShell。

将下面的仓库地址替换成克隆地址。在 PowerShell 中将 cp 写成 Copy-Item。

~~~sh
git clone "<GIT_URL>" guchen-hub
cd guchen-hub
cp .env.example .env
npm ci
npm run build
npm run cli -- init-db
npm run cli -- status
npm run cli -- show-routing
npm run cli -- print-env --json
~~~

init-db 创建状态库。status 的日志模式应为 wal，新库巡检次数为 0。show-routing 显示 active_mode、当前角色和展开后的泳道。print-env 显示配置路径、模块开关和代理的非敏感配置。

| 变量 | 初次使用 |
| --- | --- |
| HUB_ROOT、HUB_CONFIG_PATH | 自动使用当前框架目录和 config/guchen-hub.json |
| HUB_NODE_BIN、HUB_ORCA_BIN、HUB_PWSH_BIN、HUB_AGY_BIN | 留空使用 PATH，或指定执行文件 |
| HUB_ORCA_HOST、HUB_ORCA_PORT、HUB_ORCA_ADVERTISE_HOST | 可选常驻服务与配对地址，初始为回环 |
| HUB_PATROL_ENABLED、HUB_DREAMING_ENABLED | 默认关闭，首次派单无需启用 |
| HUB_OUTBOX_CHANNELS | 默认为 orca-local，留空关闭投递 |
| HUB_DEV_FLOW_MAX_REWORK、HUB_DEV_FLOW_ORCA_ENV | 默认允许返修 2 轮并使用 local 环境 |

进程环境优先于本地 .env。可通过进程中的 HUB_ENV_FILE 选择另一份部署覆盖文件。常规默认值从 .env.example 读取。

## 完成第一个工单

准备一个已有至少一次提交、工作树干净并已在 Orca 注册的交付仓库。将路径、工单号、派单号和 SHA 替换为实际回执。在需要监听时另开终端运行 dev-events。

~~~sh
npm run cli -- resolve-role research
npm run cli -- resolve-role implement --size small
npm run cli -- dev-create --title "补齐交付仓库的启动说明" --repo "/path/to/project"
npm run cli -- dev-dispatch W1 --step research --dry-run --spec "只读核对现有启动命令及实际支持的参数"
~~~

前两条显示调研与实施的 agent、model、effort、lane 和只读意图。dev-create 锁定当前分支与 HEAD，返回工单号。预演显示 Orca 调用、依赖和放置方式。

~~~sh
npm run cli -- dev-dispatch W1 --step research --spec "只读核对现有启动命令及实际支持的参数"
npm run cli -- dev-status --json
npm run cli -- dev-events --workflow W1 --follow
~~~

正式派单在 Orca 保存 Run、Task 和 Dispatch，并返回本地派单号。`npm run cli -- dev-status --json` 显示当前工单阶段、派单和请求身份（`orca_request_id`），事件流按 seq 输出状态变化。`npm run cli -- status` 查看控制面、定时器和租约，`npm run cli -- show-routing` 查看整体路由。调研完成后，总协调核对证据、确定方案，再结算并派实施。

~~~sh
npm run cli -- dev-settle "<RESEARCH_DISPATCH_ID>" --outcome succeeded --summary "已核对启动入口及参数"
npm run cli -- dev-dispatch W1 --step implement --size small --spec "按总协调方案更新说明，验证并提交候选"
npm run cli -- dev-settle "<IMPLEMENT_DISPATCH_ID>" --outcome succeeded --commit "<CANDIDATE_SHA>"
npm run cli -- dev-dispatch W1 --step review --spec "独立只读审查候选改动，复核启动命令"
npm run cli -- dev-settle "<REVIEW_DISPATCH_ID>" --outcome succeeded --verdict approved --summary "审查已核对候选 SHA"
npm run cli -- dev-status --json
npm run cli -- dev-ff W1
~~~

实施默认使用隔离工作树。结算实施后状态记录候选 SHA，审查任务绑定该 SHA。接受审查后，dev-ff 检查分支、基线和审查门禁，成功时只快进本地目标分支。启动超时或缺少回执时，先从 `npm run cli -- dev-status --json` 取得原派单号、`orca_env`、`orca_request_id` 及可选的 `orca_request_on`。仅当 `orca_request_id` 非空时，在相同 Orca 环境运行 `request-show`，有 `orca_request_on` 时附加 `--on <服务器>`。`run-create` 或 `task-create` 超时可能尚无请求 ID，此时应按原环境核对 Run、Task 和 Dispatch。

~~~sh
orca orchestration request-show --environment "<orca_env>" --request "<orca_request_id>" --json --full
npm run cli -- dev-reconcile "<派单ID>" --orca-dispatch "<ID>" [--orca-task "<ID>"]
npm run cli -- dev-reconcile "<派单ID>" --abandon --reason "<理由>"
~~~

从请求回执取得 Dispatch ID 后绑定原派单，再用 `dev-settle` 结算。放弃前须确认原请求没有生效或已经结束且无残留副作用。`absent` 仍需结合原 Run、Task 和 Dispatch 的证据。完整参数见 [编排规范](docs/orca-agent-routing.md)。

## 按需定制

- 在 config/model-routing.json 的 modes 添加模式、角色和泳道覆盖。顶层 lanes 可存放跨模式共用的目录与容量设置。使用 npm run cli -- set-mode <模式> 激活，再用 resolve-role 检查。
- 需要常驻时执行 npm run hub。默认仅运行本地通知。Windows 可用 scripts/ps/start-orca-serve.ps1 启动 Orca 服务，注册计划任务可用 HUB_SERVICE_USER 指定账号，留空使用当前账号。
- 按 [只读巡检指南](docs/setup-readonly-patrol.md) 启用采样。第一次使用 fixture 传输验证代理鉴权、目标定时器和字段投影。按实际部署改用 SSH 或 command。
- 设置 HUB_DREAMING_ENABLED=true 启用夜间复盘。定时时间由 config/guchen-hub.json 的 dreaming.utc_time 配置，使用 UTC HH:mm。手动预演执行 npm run dreaming -- --no-llm，草案落在 memory/dreaming-drafts。
- 自定义通知通过 src/channels/base.ts 的 registerChannel 注册适配器工厂，在守护入口运行前完成注册，并把名称加入 HUB_OUTBOX_CHANNELS。CLI 可以为自定义通道入队。每个消费者只领取自己注册的通道，其余通知保持 `pending`，等待相应消费者。掌握完整通道配置的消费者可显式调用 `flush` 并设置 `{checkUnconfigured: true}` 检查未配置通道。适配器接收带 delivery_id 的通知，可用它实现幂等投递。

## 安全与提交

生产采集只给采集账号所需的权限，限制可见服务和快照字段。Worker 的只读权限由所选执行宿主落实。凭据通过本地存储或宿主注入，禁止提交 .env、密钥、备份、SQLite、日志及临时文件。

提交格式采用 [YYYY-MM-DD][TYPE] 中文描述，Type 取 FEAT、FIX、DOCS、REFACTOR、TEST、PERF、STYLE 或 CHORE。依次完成 typecheck、build、test 和 [提交检查](AGENTS.md#git-提交规范)，明确暂存本次变更。未经明确授权禁止推送远程。
