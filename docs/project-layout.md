# 工作区布局

创建文件或目录前核对所属位置。编排仓库与业务交付仓库分开维护。下表是参考布局，部署时可用 HUB_ROOT 和配置文件调整运行路径。

| 位置 | 用途 | Git |
| --- | --- | --- |
| README.md、AGENTS.md、docs/ | 上手、协作、布局、巡检及变更记录 | 跟踪 |
| .env.example、.env | 环境变量模板、本地部署覆盖 | 仅跟踪模板 |
| config/ | 公共结构、模式路由和模型目录 | 跟踪 |
| src/control-plane/ | 配置、CLI、状态库、租约、守护及研发工单 | 跟踪 |
| src/channels/ | 通知适配器注册及本地投递 | 跟踪 |
| src/cred-proxy/fixtures/ | 合成目标快照 | 跟踪 |
| src/cred-proxy/、src/prechecks/ | 可选的代理、巡检与复盘 | 跟踪 |
| src/tools/ | Node 工具及可选 Windows 进程守卫源码 | 跟踪 |
| scripts/ps/、scripts/remote/ | 可选 Windows 宿主和 Docker 采集器 | 跟踪 |
| runtime/bin/codex.cmd | 可选 Windows 前台包装器 | 跟踪 |
| memory/ | 通知、人工笔记、初诊及待审草案 | 仅跟踪说明和占位文件 |
| runtime/、logs/、staging/ | SQLite、工具、隔离凭据、槽位、日志、安装暂存 | 忽略运行数据 |
| dist/、node_modules/ | 构建产物与依赖 | 忽略 |
| tests/guchen-hub.test.ts | 离线回归入口 | 跟踪 |
| .scratch/ | 本地临时试验及测试的独立工作区 | 忽略 |

核心使用 Node、TypeScript、SQLite 和内置 HTTP 服务。smol-toml 用于可选 Windows 凭据 TOML 编辑。部署可选择独立宿主和传输。文档与实现沿用既有归属，避免增建同义目录。提交检查见 [AGENTS.md](../AGENTS.md)。
