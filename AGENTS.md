# guchen-hub

- 分工：总协调制定方案、权衡取舍并验收；Worker 仅按派单执行取证、编码、验证或只读审查，不代出方案。
- 双轨：日常开发走 `iter` 轨（`iter-verify-plan` 仅测本次改动、单端直通、自动记账）；上线封版走 `release` 轨（`release-prepare` 账本清零、`xhigh` 终审、全量大测试与 `release-approve` 人工授权）。
- 路由：派单模型与强度以 `config/model-routing.json`（`npm run cli -- resolve-role <角色>` / `set-mode <模式>`）为准。
- 并发：多子任务默认最大化并发派发，先过 `npm run cli "--" plan-parallel --check --file plan.json`，禁止无正当理由串行。
- 边界：业务代码在独立 Git 仓库交付；生产部署、权限变更与远程推送均须取得明确授权。
- 安全：禁止读取、打印或提交 `.env`、密钥与原始生产日志；保留无关本地改动。
- 提交：格式 `[YYYY-MM-DD][TYPE] 中文描述`（`FEAT|FIX|DOCS|REFACTOR|TEST|PERF|STYLE|CHORE`）。
- 验证：提交前通过 `npm run typecheck`、`npm run build`、`npm run lint` 与相关测试（完整隔离门禁 `npm run check:isolated`）。
