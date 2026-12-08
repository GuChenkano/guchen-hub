# Orca 编排规范

总协调负责统筹分析、制定技术与架构方案、权衡取舍、拆单指挥和最终把关验收。Worker（如 Codex）只负责只读取证、实测、编码、验证与独立只读审查。技术方案与取舍由总协调作出。Worker 在派单范围内执行、报告证据和阻塞原因。

## 可选部署结构

环境拓扑、特定模型路由、巡检代理、目录布局及 Windows 凭据隔离均为可选原则与参考模板。使用者可替换编排、模型和传输结构，并按各执行主机的能力设置权限。Windows 宿主脚本提供 DPAPI 端点绑定和进程守卫。原生 Orca 派单的只读要求记录为 orca_task_intent，实际权限由所选执行宿主配置。Windows Codex 后台的只读提示词执行记录为 host_sandbox。

部署覆盖维护在 [.env.example](../.env.example) 的本地副本或进程环境。config/model-routing.json 的 active_mode 选择 modes 下的策略。顶层 lanes 维护共用元数据，modes.<模式>.lanes 提供该模式的模型或其他覆盖值，也可定义新泳道。角色写入 modes.<模式>.roles。宿主目录相对 HUB_ROOT。泳道正整数容量限制同时占用数，省略或为 0 表示不限。动态缩容时，现有的有界槽位仍计入容量。

用 npm run cli -- resolve-role <角色> 核对 agent、model、effort、lane、max_concurrency 和 read_only。npm run cli -- set-mode <模式> 识别路由文件中的模式 ID 或唯一显示名称，并原子更新 active_mode。内置常规、速蹬及 Opus 5.5 均为示例策略。原生 Orca 与 Windows 本机包装器是两个执行入口，后者自带 foreground、background、agy 适配。新增的 Orca lane 由其对应的执行宿主接入。

## 研发工单 dev-flow

| 命令 | 效果 |
| --- | --- |
| dev-create --title <标题> --repo <交付仓库> | 从当前分支与 HEAD 建单。可用 --base-branch、--baseline 指定基线，用 --scene、--dont-do 记录边界 |
| dev-dispatch <工单> --step <步骤> | 解析 active_mode、申请派单占位并调用 Orca，可用 --spec、--spec-file 附工作说明 |
| dev-dispatch <工单> --step <步骤> --dry-run | 预览路由、目标 SHA、依赖和 Orca 命令 |
| dev-status [--json] | 查看阶段、阻塞原因、返修次数与候选 SHA |
| dev-why <工单> | 查看原因与裁决证据 |
| dev-events --workflow <工单> --follow | 按 seq 跟踪事件，可用 --after 续读 |
| dev-settle <派单号> --outcome <结果> | 结算调研、实施、审查、返修或显式验证 |
| dev-reconcile <派单号> | 对账原 Run、Task、Dispatch 和请求身份，可绑定已确认回执或按证据放弃 |
| dev-waive <工单> --reason <说明> --by <人> | 记录明确裁决 |
| dev-ff <工单> | 验证目标分支、基线、候选与审查状态，以快进更新本地目标分支 |

常规顺序为 research → implement → review → fast-forward。研发流程使用同名角色，rework 复用 implement。实施默认新建隔离工作树，调研及审查默认选已有工作树。审查绑定候选 SHA，变更 SHA 后需重新审查。建单时可用 --require-verify 增加独立验证门禁。传入 --on 指定 Worker 放置环境，远端新建工作树时用 --repo-selector id:<仓库ID>。Orca Run 所在环境由 HUB_DEV_FLOW_ORCA_ENV 决定，进行中保持该环境一致。

派单启动超时或回执不全时，通过 dev-reconcile 核对 request-show、Run、Task 和 Dispatch。确认原请求已结束或从未生效才可再次派单。HUB_DEV_FLOW_MAX_REWORK 控制返修上限，达到上限后由总协调决定下一步。审查失败或分支发生漂移时，先处理阻塞原因，再执行本地快进。

## 持久化与通知

SQLite 管理事件去重、定时槽、泳道租约、工单事件和 Outbox。orca-local 将通知投递到 memory/inbox，并保存精简投递日志。待审复盘草案放在 memory/dreaming-drafts，规则经人工审批后才可被后续只读初诊引用。巡检的传输和只读边界见 [只读巡检](setup-readonly-patrol.md)。
