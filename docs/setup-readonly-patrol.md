# 配置只读容器巡检

在本地 .env 启用 HUB_PATROL_ENABLED，并配置 HUB_PATROL_TARGET_NAME、HUB_PATROL_ENDPOINT_PATH 和逗号分隔的 HUB_PATROL_ALLOWED_SERVICES。目标名用于 SQLite 的定时器。通常保留回环绑定和默认的关闭日志设置。巡检请求使用 Authorization: Bearer，将随机令牌通过 HUB_PROXY_TOKEN_ENV 指定的进程变量注入代理与采样进程。Windows 可以使用 init-proxy-token.ps1 为当前账号生成 DPAPI 文件，再用 start-hub.ps1 启动。部署 Token、SSH 私钥和主机指纹留在部署主机。直接启动 Node 可使用宿主注入的令牌。

## 传输模式

| 模式 | 配置 |
| --- | --- |
| fixture | 使用仓库内的 target-healthy.json，或在 config/guchen-hub.json 的 cred_proxy.fixture 选用其他已提供夹具。适合本地验证 |
| command | HUB_PATROL_COMMAND 可填可执行文件路径或 JSON 参数数组。代理以 HUB_ROOT 为工作目录直接执行程序，传入服务清单及 Docker 路径 |
| ssh | 配置 HUB_PATROL_SSH_HOST=<TARGET_HOST>、HUB_PATROL_SSH_USER=<SSH_USER>、HUB_PATROL_SSH_KNOWN_HOSTS 和 HUB_PATROL_SSH_IDENTITY_FILE。SSH 不带远程命令，采集入口由服务器端绑定 |

采集程序输出 JSON 对象，根字段为 containers。每个容器包含 name、state、health、restart_count 和 RFC 3339 格式的 sampled_at。配置中允许的名称才会返回。默认过滤 logs。明确开启日志且采集器提供 logs 字符串时，代理最多返回每个容器 4096 个字符。内置 Docker 采集器仅查询状态字段。

## Docker 采集器

在 Docker 所在主机部署 scripts/remote/docker-readonly-collector.ps1。为采集器提供 -Services <SERVICE_NAME> 与可选 -DockerBin，或在采集器宿主设置 HUB_PATROL_ALLOWED_SERVICES 和 HUB_PATROL_DOCKER_BIN。SSH 模式下由目标管理员使用独立公钥绑定固定采集命令，并关闭远程命令选择、转发和交互 shell。命令模式可将同一脚本作为固定的 PowerShell 子进程。

在启动守护后用 npm run cli -- status 检查目标定时器与最近状态。手工验证可先 npm run proxy，再在另一终端用同一令牌执行 npm run patrol。退出码 0 表示健康，1 表示异常或采样失败。复核字段投影及定时器状态后，再选用后台只读初诊。初诊由 config/guchen-hub.json 的 patrol.wake_ai_on_anomaly 和 patrol.lane 控制，默认关闭。
