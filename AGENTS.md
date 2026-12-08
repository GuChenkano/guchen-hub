# guchen-hub 编排中枢

[Orca 编排规范](docs/orca-agent-routing.md) 是编排工作与权限边界的入口。总协调负责统筹分析、制定技术与架构方案、权衡取舍、拆单指挥和最终把关验收。Worker（如 Codex）按派单执行只读取证、实测、编码、验证或独立只读审查，方案由总协调决定。

创建文件或目录前查阅 [目录布局](docs/project-layout.md)。业务代码在独立 Git 仓库交付。拓扑、模型编排、Windows 凭据隔离、守护进程、只读巡检和夜间复盘均可按部署需求选用。变更运行方式或策略时记录影响及迁移步骤。

## 配置红线

- [.env.example](.env.example) 是唯一环境变量模板及其默认值来源。部署覆盖写入本地 .env 或进程环境，进程环境优先。
- Node 代码通过 src/control-plane/env.ts 和 config.ts 读取配置。宿主脚本通过 print-env 与 show-routing 使用同一结果。
- Token 和模型密钥由本地凭据存储或宿主进程注入。仓库只维护公开结构、无密钥示例与合成夹具。
- 只读 Worker 的权限由执行宿主实施。生产部署、权限变更和远程推送均须取得明确授权。

## Git 提交规范

使用 [YYYY-MM-DD][TYPE] 中文描述。每次提交表达一个完整意图。

| Type | 用途 |
| --- | --- |
| [FEAT] | 新功能 |
| [FIX] | 修复 |
| [DOCS] | 文档更新 |
| [REFACTOR] | 重构 |
| [TEST] | 测试 |
| [PERF] | 性能相关 |
| [STYLE] | 代码格式 |
| [CHORE] | 构建或工具变更 |

先核对 git status、当前分支和差异，保留无关改动。依次通过 npm run typecheck、npm run build、npm test，然后执行以下检查和暂存步骤。

1. git diff --check
2. git status --short
3. git add <明确修改文件>
4. git diff --cached --check
5. git diff --cached --stat

核对暂存差异后提交。排除 .env、密钥、备份、SQLite、日志和临时文件。未经明确授权禁止推送远程。
