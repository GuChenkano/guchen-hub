# guchen-hub

guchen-hub 是一个用 TypeScript 和 SQLite 实现的本地研发协调工具。总协调用 CLI 创建工单、安排并行任务、验收候选提交，Orca 负责启动 Worker。每次派单、验证和审查都关联到工单，可以追溯某个提交通过了哪些检查，以及发布前还要补哪些检查。

业务代码在各自的 Git 仓库中交付。Hub 保存项目配置、工单状态和发布账本，也可以按需运行服务巡检、夜间复盘和本地通知。

## 快速开始

准备 Git、Node.js **24.16.0 或更高版本**和 npm。Windows 构建还会调用 .NET Framework 4.x 的 `csc.exe` 编译进程守护程序。以下命令在仓库根目录的 PowerShell 中执行。

```powershell
npm ci
npm run build
npm run cli "--" help
npm run cli "--" init-db
npm run cli "--" status
```

`init-db` 创建或升级本地状态库，默认路径为 `runtime/state.sqlite`。`status` 会显示数据库路径、日志模式、定时器、租约和巡检次数。首次运行可直接使用仓库的默认配置。

### 用示例项目生成验证计划

假设本次只改了一个前端组件。下面的命令根据仓库内置的示例配置生成计划，直接在 Hub 目录运行即可。

```powershell
npm run cli "--" iter-verify-plan --project example-webapp --files frontend/src/features/FeaturePanel.tsx
```

结果中的 `matched_rules` 应包含 `feature-panel-frontend`，`single_side_direct_hotdeploy` 为 `true`。在目标项目中执行 `commands` 和 `browser_checks` 列出的检查。`skipped_release_checks` 列出留到封版时补跑的项目。

## 日常开发

### 选择模型与推理强度

总协调负责方案、取舍和验收。Worker 按派单执行调研、实施、合流验证或只读审查。派单前可以查到请求的模型、推理强度、执行通道和并发上限。

```powershell
npm run cli "--" show-routing
npm run cli "--" resolve-role implement --size small
npm run cli "--" resolve-role review
```

| 模式 | 各角色请求的模型 | 切换命令 |
| --- | --- | --- |
| 普通（默认） | `gpt-6.3-astra` | `npm run cli "--" set-mode normal` |
| 速蹬 | `gpt-6.3-astra-fast` | `npm run cli "--" set-mode sprint` |

两种模式下，调研、后台、实施和合流验证默认使用 `high`。小型实施任务（`--size small`）使用 `medium`，独立审查使用 `xhigh`。返工沿用实施角色的配置。

`set-mode` 会写入当前路由配置。实际调用需要模型服务支持对应名称。盲测中，速蹬请求的响应仍标注 `gpt-6.3-astra`，独立快速服务等级尚待确认。

### 检查并行计划

多任务派单前，先把任务和拟定的执行批次写入 `plan.json`。例如，让两个 Worker 同时检查 CLI 和测试，再由实施者根据结果修改文档。

```json
{
  "project": "guchen-hub",
  "track": "iter",
  "tasks": [
    { "id": "cli", "role": "research", "files": ["src/control-plane/cli.ts"] },
    { "id": "tests", "role": "research", "files": ["tests/guchen-hub.test.ts"] },
    { "id": "docs", "role": "implement", "files": ["README.md"], "depends_on": ["cli", "tests"] }
  ],
  "waves": [["cli", "tests"], ["docs"]]
}
```

```powershell
npm run cli "--" plan-parallel --check --file plan.json
```

检查通过时返回 `ok: true`。检查失败时，按 `violations` 调整依赖、写入范围或批次。省略 `waves` 可以让 Hub 根据依赖和通道容量生成建议批次。

### 创建工单并预演派单

日常开发要显式指定 **`--track iter`**。`dev-create` 省略该参数时默认进入 `release` 轨。以下示例在本地状态库创建一张针对 Hub 自身的工单，基线取当前仓库的 `HEAD`。

```powershell
npm run cli "--" dev-create --track iter --project guchen-hub --repo . --title "核对 CLI 帮助与实际参数"
```

将下方的 `W1` 换成返回的工单 `id`。`--dry-run` 可以预览派单内容和 Orca 命令。正式启动 Worker 时，需要能连接到已配置的 Orca 环境，再去掉 `--dry-run`。

```powershell
npm run cli "--" dev-dispatch W1 --step research --files src/control-plane/cli.ts --dry-run
npm run cli "--" dev-status
npm run cli "--" dev-why W1
```

`dev-status` 显示当前阶段、卡点和下一步操作，`dev-why` 按时间列出状态变更及依据。正式派单完成后，用 `dev-settle` 和回执中的**数字派单 ID** 结算。实施、返修或合流成功时，提供完整提交 SHA 和变更文件，Hub 会为指定了项目的迭代工单自动记账。

## 受控会话与强制派单

**受控入口默认关闭。** 此功能只适用于单独创建的 Orca 结构化会话。总协调可以依据已有信息直接回答或向用户澄清。需要查阅项目、修改文件或验证结果时，总协调提交任务计划，由 Hub 核验会话身份、任务依赖和授权范围，再按批次派发给 Worker。

| 角色 | 可用工具 |
| --- | --- |
| 总协调 | `hub_plan` 提交计划，`hub_status` 查询进度，`hub_decide` 验收或要求返工 |
| 取证、审查 | `hub_read` 读取授权文件，`hub_finish` 提交回执 |
| 实施、返工 | `hub_read`、`hub_patch`、`hub_finish` |
| 合流验证 | `hub_read`、`hub_verify`、`hub_finish` |

受控入口会拦截原生 Shell、直接补丁和未登记的工具调用。计划含写入任务时，Hub 会自动追加预登记测试和独立审查。验收要求候选提交与当前 Git `HEAD` 一致，工作树干净，且该提交已通过验证和独立审查。返工后需要重新验证和审查。

试点限 `iter` 轨，需专用 Orca 实例与数据目录、独占的 Codex CLI `0.170.0` 进程、本机回环模型服务，以及没有远端的独立 Git 样例仓库（`pilot/*` 分支）。操作员在 `.scratch/<name>/pilot.json` 中登记模式、可读写范围和同步 JS/CJS 测试。详见[受控派单说明与验证结果](docs/controlled-dispatch.md)。

## 发布封版

1. 用 `release-ledger --project <项目> --branch <开发分支>` 查看未结项，核对跳过的检查、待审翻译键和数据操作记录。
2. 用 `release-prepare --project <项目> --branch <开发分支> --repo <仓库路径>` 创建发布工单，获取项目的全量验证要求和对应分支的账本。
3. 补齐账本中的检查，按项目要求完成翻译审核、全量测试和 `xhigh` 独立终审。验证和审查都绑定候选 SHA，候选提交变化后需重新核验。
4. 获得人工授权后，用 `release-approve` 记录审批人、审批说明和回滚点。`dev-ff` 完成本地快进后，Hub 将对应账目标为已发布。

生产部署、权限变更和远程推送均需明确授权。

## 配置与运行

| 位置 | 用途 |
| --- | --- |
| [环境变量模板](.env.example) | 查看可配置项和默认值。按需用 `HUB_ENV_FILE` 指定本地配置文件，进程环境变量优先。 |
| [中枢配置](config/guchen-hub.json) | 设置状态库、巡检、复盘和通知通道。 |
| [模型路由](config/model-routing.json) | 定义模式、角色、执行通道和并行策略。用 `show-routing` 查看，`set-mode <模式>` 切换。 |
| [Hub 项目配置](config/projects/guchen-hub.json) · [Web 应用示例](config/projects/example-webapp.json) | 按路径匹配编码规范、迭代检查和发布要求。 |

接入新项目时，参照示例创建 `config/projects/<项目名>.json`，让 `name` 与文件名中的项目名一致。每个变更文件只采用第一条匹配的迭代规则，具体路径应排在通用路径前。同名的 `<项目名>.local.json` 优先加载，需提供完整配置。

运行 `npm run hub` 启动常驻进程，看到 `hub.ready` 表示已就绪。默认启用 `orca-local` 通知，消息写入 `memory/inbox/`。定时巡检和夜间复盘默认关闭，分别通过 `HUB_PATROL_ENABLED` 和 `HUB_DREAMING_ENABLED` 启用。按 `Ctrl+C` 停止进程。

## 修改与验证

- [控制面](src/control-plane/) 处理 CLI、工单状态、项目规则、并行计划和发布账本。
- [巡检与复盘](src/prechecks/)、[采集代理](src/cred-proxy/) 和 [通知通道](src/channels/) 负责后台任务。
- [工具](src/tools/) 和 [PowerShell 脚本](scripts/ps/) 提供构建、检查和进程启动入口。

提交前运行 `npm run check`，依次执行类型检查、构建、仓库静态检查和测试。封版时运行 `npm run check:isolated`，在临时副本中执行完整检查。两者都使用 [package.json](package.json) 中定义的脚本。

提交主题采用 `[YYYY-MM-DD][TYPE] 中文描述`，例如 `[2026-12-18][DOCS] 补充本地入门说明`。禁止读取、打印或提交 `.env`、密钥和原始生产日志。协作约定见 [AGENTS.md](AGENTS.md)。
