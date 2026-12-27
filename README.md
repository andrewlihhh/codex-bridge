# codex-bridge

`codex-bridge` 将 Codex CLI 封装成 Web 工作台、MCP 工具、HTTP API 和命令行。默认使用 `codex app-server`。自动模式下，非交互任务可在后端启动或初始化失败时回退到 `codex exec --json`。模型、推理强度和服务层级沿用 Codex 配置，除非调用方显式指定。

```text
Antigravity ── MCP Stdio / Streamable HTTP ── codex-bridge
                                              ├── AppServerBackend ── Codex
                                              └── ExecJsonBackend ─── Codex
```

使用 Node.js 24，并在本机安装和登录 Codex CLI。后端无第三方运行时依赖。

## Web 工作台

```bash
npm --prefix web ci
npm run build:web
npm run daemon
```

在浏览器或 VS Code Simple Browser 打开 [Codex Bridge](http://127.0.0.1:7391)。守护进程直接提供 React/Vite 构建产物 `web/dist`。开发时可另开终端执行 `npm run dev:web`，Vite 会把 API 请求转发到本机 7391 端口。

- **界面** 纯黑白大圆角 Codex App 风格，使用官方 Codex 图标，支持深浅双主题自适应和自定义圆角悬浮菜单。
- **实时会话** 按项目搜索、重命名和续聊；运行、思考途中保留完整历史会话，并实时显示中间过程卡片，区分思考中、执行命令或修改文件、处理中、输出最终回复和已结束。可查看额度、本地文件，随时补充指令或取消任务。
- **会话效率** 使用 Ctrl/⌘+K 快速切换会话、项目目录和常用操作；可复制完整 Markdown 回答，或将当前会话按时间顺序导出为 Markdown。浏览器标题显示运行、待审批及后台完成状态；可选开启系统通知与提示音，设置保存在本地浏览器。
- **输入快捷引用** 在输入框键入 `@` 可模糊搜索当前项目文件并插入相对路径；在行首键入 `/` 可选择新建对话、打开 Worktrees/自动化/Studio、导出当前会话，或插入 Studio 发现的技能指令。支持方向键、Enter、Tab 和 Esc。
- **图片输入** 可粘贴、拖拽或通过图片按钮添加 PNG、JPEG、WebP、GIF；每条消息最多 4 张，每张最多 10 MiB。支持仅发送图片，并可在会话中点击缩略图查看原图。
- **模型参数** 顶部与底部实时展示实际生效的模型、努力程度、Fast 和 Daybreak。参数覆盖按会话隔离；修改后，对话内会提示生效时机与确认状态。
- **权限与审批** 新会话默认全权限（`danger-full-access`），可随时在界面切换为 `workspace-write` 或 `read-only`。审批默认「自动放行」(`never`)；Web 端可选「执行前审批」(`on-request`)，通过审批卡片批准一次、本会话允许、拒绝或中止。MCP 的 `codex_run` 和自动化使用 `never`。
- **并行会话** 使用 `git worktree` 隔离目录与分支，可选共享依赖和运行 `.codex/setup.sh`；仅对可信项目启用脚本。
- **自动化与收件箱** 支持按分钟或本地时间的 5 字段 Cron 调度，可在线新建、编辑、暂停和立即运行。守护进程每 30 秒检查到期任务，结果用内置 `node:sqlite` 存入数据目录的 `automations.sqlite`。收件箱以 Markdown 展示结果，可采纳、忽略、删除或继续对话。
- **Studio 与 MCP** Studio 白名单编辑器可编辑 `~/.codex/config.toml`、全局及项目 `AGENTS.md` 和指定技能目录的 `SKILL.md`；项目须在用户主目录内，文件上限 512 KiB，支持 Ctrl/⌘+S 原子保存。MCP 监控面板只读显示 Antigravity 和 Codex 服务及 HTTP 地址，敏感环境变量与 URL 查询参数值显示为 `***`。Stdio 和 Streamable HTTP 共提供 8 个 MCP 工具；同一守护进程的 [HTTP MCP](http://127.0.0.1:7391/mcp) 任务也会显示。

## 可选本地令牌

默认仅监听 `127.0.0.1`，`scripts/dev-stack.sh` 默认不设置令牌。需要鉴权时，在启动守护进程的环境中设置非空 `CODEX_BRIDGE_TOKEN`。控制台会提示输入令牌并存入该站点的 `localStorage`。静态入口和资源仍可访问，未认证的 `/health` 仅返回 `{"ok":true,"authRequired":true}`。

HTTP 客户端（含 `/mcp`）需发送 `Authorization: Bearer <token>` 或 `X-Bridge-Token: <token>`。命令行连接本机守护进程时会读取同名环境变量。事件流和文件链接支持 `?token=<token>`，请勿分享含令牌的 URL。Stdio MCP 不依赖 HTTP 鉴权。

## 双 Web 启动器

如需同时运行 Codex Bridge 和 Antigravity Hub，安装 `curl` 和 Antigravity CLI 后，在项目根目录使用启动器。默认自动检测 `systemd --user` 的 `codex-bridge.service` 和 `antigravity-hub.service`；未同时安装这两个服务时回退到 `tmux`（需安装 `tmux`），并使用 `ai-web` 会话。

```bash
scripts/dev-stack.sh start    # 启动服务；tmux 模式下补齐缺失窗口
scripts/dev-stack.sh status   # 查看服务或窗口、端口和后端健康状态
scripts/dev-stack.sh urls     # 显示控制台、MCP 和 Hub 地址
scripts/dev-stack.sh logs     # 查看最近日志；systemd 模式支持 logs -f 等 journalctl 参数
scripts/dev-stack.sh attach   # tmux 模式进入会话，按 Ctrl+B 再按 D 离开
scripts/dev-stack.sh restart  # 重新启动两个服务
scripts/dev-stack.sh stop     # 停止两个服务
```

默认端口为 `7391` 和 `4400`。可用 `CODEX_BRIDGE_PORT`、`AGY_HUB_PORT`、`AI_WEB_TMUX_SESSION` 和 `AI_WEB_WORKDIR` 覆盖端口、会话名和 Hub 工作目录。`AI_WEB_MANAGER` 可设为 `auto`（默认）、`systemd` 或 `tmux`；`CODEX_BRIDGE_SERVICE`、`AGY_HUB_SERVICE` 可覆盖服务名。tmux 模式下，`AGY_REMOTE_CONTROL` 默认为 `0`；设为 `1` 可启用远程控制，按需设置 `AGY_REMOTE_CONTROL_NAME`，默认留空。可执行文件路径由 `NODE_BIN`、`CODEX_BIN` 和 `AGY_BIN` 指定。Hub 地址可能含有访问令牌，请勿公开分享。

## Antigravity MCP 配置

在 `~/.gemini/config/mcp_config.json` 的 `mcpServers` 中加入以下其中一种配置。以下命令只展示配置内容，不会修改该文件。

Stdio：

```json
{
  "mcpServers": {
    "codex-bridge": {
      "command": "/path/to/codex-bridge/bin/codex-bridge-mcp.mjs",
      "args": []
    }
  }
}
```

Streamable HTTP：先启动守护进程，再使用此配置。

```json
{
  "mcpServers": {
    "codex-bridge": {
      "url": "http://127.0.0.1:7391/mcp"
    }
  }
}
```

## 单独启动守护进程与命令行调用

```bash
node bin/codex-bridge-daemon.mjs --host 127.0.0.1 --port 7391
node bin/codex-bridge-cli.mjs health --daemon http://127.0.0.1:7391
node bin/codex-bridge-cli.mjs run --prompt '检查项目并提出改进建议' --cwd "$PWD" --wait --daemon http://127.0.0.1:7391
node bin/codex-bridge-cli.mjs status --daemon http://127.0.0.1:7391
node bin/codex-bridge-cli.mjs sessions --daemon http://127.0.0.1:7391
```

命令行不带 `--daemon` 时会在当前进程中运行；`run` 和 `review` 会等待任务结束。使用守护进程可获得后台任务、状态查询和事件流。`CODEX_BRIDGE_URL` 可以代替 `--daemon`。任务参数包括 `--mode read-only|workspace-write|danger-full-access`、`--thread`、`--model`、`--effort`、`--backend` 和 `--wait-timeout-ms`。提示词支持 `--prompt`、`--prompt-file` 或标准输入。

HTTP 示例：

```bash
curl -s http://127.0.0.1:7391/health
curl -s -X POST http://127.0.0.1:7391/jobs -H 'Content-Type: application/json' \
  -d '{"prompt":"解释这个项目","cwd":"/path/to/codex-bridge","mode":"read-only"}'
curl -N http://127.0.0.1:7391/jobs/JOB_ID/events
curl -s http://127.0.0.1:7391/jobs/JOB_ID/result
```

`GET /jobs/:id/events` 通过 SSE 回放历史并推送实时事件，重连可传 `Last-Event-ID` 或 `?sinceSeq=`。交互任务可通过 `GET /approvals?jobId=…` 查看请求，向 `POST /approvals/:id` 发送 `{"decision":"accept"}` 等决定。`GET /files/search?cwd=…&q=…&limit=…` 在允许的项目目录内有界搜索文件，过滤敏感路径；启用令牌时需鉴权。其他入口包括 `/sessions`、`/reviews`、`/worktrees`、`/automations`、`/inbox` 和 `/studio/overview`。

图片可通过 `POST /attachments` 提交 `{"name":"photo.png","dataBase64":"<base64>"}`，再把返回的绝对 `path` 放入 `POST /jobs` 的 `images` 数组；`prompt` 可为空。服务端按文件签名验证格式，将图片存入数据目录的私有 `attachments` 子目录，并在 7 天后清理。预览地址由响应的 `previewUrl` 提供。

作业保存在 `~/.codex/codex-bridge`，可以用 `CODEX_BRIDGE_DATA_DIR` 覆盖。写入型任务按工作目录串行；只读任务可并发。进程异常退出后，未完成作业会在下次启动时标记失败。

## 开发

GitHub Actions 在 `main` 的推送和拉取请求上运行脚本语法检查、Node 测试及 Web 构建。

```bash
npm test
npm --prefix web run build
bash -n scripts/dev-stack.sh
```

## License

MIT License. 详见 [LICENSE](LICENSE)。
