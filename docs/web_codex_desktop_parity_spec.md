# Web 版 Codex 工作台（超越桌面端体验）产品需求与技术架构设计文档

> **目标定位**：完整复刻 OpenAI Codex Desktop App（2026 完整版）的全部核心能力，并发挥 Web 架构天然支持远程托管、多端同步与团队协作的优势，打造一套比官方桌面端更顺手、更可控的自托管 Agent 工作台。

---

## 一、 核心设计理念与对比矩阵

要做到“和 Codex 桌面端差不多，甚至更好用”，不能只做简单的终端套壳，必须从 **“单线程聊天框”** 升级为 **“多 Agent 并行指挥中心（Command Center）”**。

| 能力维度 | 官方 Codex 桌面端标准能力 | 自建 Web 版升级体验（超越点） |
| :--- | :--- | :--- |
| **多线程与隔离** | 按 Project 分组；支持自动创建独立 `git worktree` 并行跑任务 | 支持 Web 多标签页/分屏对比不同 Worktree；支持一键清理/合并 Worktree 与自动执行初始化脚本（如软链接 `node_modules`） |
| **代码审查与 Diff** | 线程内查看 Diff、行级评论（Inline Comment）直接反馈给 Agent | 支持并排/统一视图切换、行级精准批注打包回传、一键暂存（Stage）/回滚单块代码（Hunk） |
| **交互式执行与终端** | 内置多标签终端、文件树预览、命令执行审批卡片 | 集成全功能 `xterm.js` PTY 终端；支持细粒度权限策略（只读/工作区可写/YOLO 自动放行）与危险命令拦截弹窗 |
| **Skills 与插件生态** | 可视化管理 `SKILL.md` 与 `AGENTS.md`；支持 `$` 触发技能、MCP 接入 | 内置在线 Markdown 编辑器（实时编辑全局与项目级规则）、MCP Server 状态监控面板与一键启停 |
| **定时自动化 (Automations)** | 后台定时触发任务（如每日 Issue 分类、CI 排查），结果进入审阅队列 | 后端常驻 Cron/BullMQ 调度器（关闭浏览器仍全天候运行）+ 独立 **Inbox 审阅队列** + Webhook 外部事件触发 |
| **持久化与断线重连** | 本地进程托管，无缝继承 `~/.codex` 历史会话与配置 | 后端独立托管 `Codex App Server`（JSON-RPC over stdio），前端 WebSocket 断线自动重连并支持事件流回放（Event Replay） |
| **交互预览与摘要面板** | 内置浏览器元素点选批注、侧边栏富文本预览、Summary 计划面板 | 针对 Web 前端开发提供内嵌 `iframe` 预览与 DOM 元素点选批注；右侧常驻 **Summary 面板** 实时追踪 Todo/Plan 进度 |

---

## 二、 界面布局与功能模块详述

### 1. 全局四栏工作台布局（参考桌面端信息架构）
* **最左侧导航栏（Project & Thread 树）**：
  * **项目切换器**：管理多个本地或远程 SSH 目录（自动扫描并同步 `~/.codex/sessions` 历史记录）。
  * **并行线程列表（Threads）**：每个项目下可同时运行多个任务线程，清晰标注运行状态（运行中 / 等待审批 / 已完成 / 报错）以及关联的 Git 分支或 Worktree 标识。
  * **自动化收件箱（Automations Inbox）**：集中展示定时任务在后台跑完的结果，支持一键“采纳合并”或“进入对话继续微调”。
* **中间核心区（对话流 + 审批流 + 输入框）**：
  * **结构化消息流**：区分思考过程（Reasoning Effort 折叠展示）、工具调用（文件读写、Shell 命令、MCP 调用）与最终回复。
  * **交互式审批卡片**：当策略为非全自动时，清晰展示待执行的命令或修改摘要，提供 `批准一次`、`本会话始终允许`、`拒绝并给出修改意见` 快捷操作。
  * **超级输入框（Composer）**：
    * 支持 `@` 引用文件/目录/Git Commit/插件；
    * 支持 `$` 唤起自定义 `SKILL.md`；
    * 支持 `/plan`（先出计划再动手）、`/review`（触发代码审查）、`/personality`（切换精简务实或详细沟通风格）；
    * 底部状态栏实时显示当前模型、推理强度（Reasoning Effort）、沙盒模式与 Token 消耗估算。
* **右侧工作区抽屉（Diff / 文件预览 / Summary）**：
  * **变更审查（Changes & Diff）**：实时统计本次线程修改的文件列表，支持逐行选中代码添加 **Review Comment**，点击“发送全部批注”即可一次性让 Agent 按要求修改。
  * **摘要面板（Summary Pane）**：固定展示当前 Agent 的执行计划（`PLANS.md` / Todo 列表）、引用的上下文来源及生成的产物（Artifacts）。
  * **内嵌浏览器预览（Web Preview）**：开发前端页面时，可在右侧直接打开本地服务预览，支持点击页面元素直接生成修改指令。
* **底部折叠区（多标签 PTY 终端）**：
  * 基于 `xterm.js` + `node-pty`，支持在当前项目根目录或指定 `worktree` 路径下打开多个独立终端标签页，方便手动跑测试或调试。

---

### 2. 必须补齐的“超越桌面端”杀手级功能
1. **Worktree 智能初始化钩子（解决桌面端痛点）**：
   * 官方桌面端创建 `git worktree` 时默认不复制 `.gitignore` 里的依赖（如 `node_modules` 或 Python `.venv`），导致每次并行都要重新安装依赖。
   * **Web 版改进**：支持在项目配置 `.codex/setup.sh` 或 UI 预设策略，新建 Worktree 时自动通过软链接（Symlink）或 Copy-on-Write 挂载依赖目录，实现真正的秒级启动。
2. **远程服务器原生体验（Remote-First）**：
   * 桌面端远程连 SSH 仍处于实验阶段，而 Web 版直接部署在你的开发机/云服务器上，手机、平板或任何电脑打开浏览器即可无缝接管正在运行的长耗时任务。
3. **细粒度规则与权限可视化管理**：
   * 提供图形化界面编辑 `~/.codex/config.toml`、全局 `AGENTS.md` 以及项目级 `AGENTS.md`，避免频繁手动改配置文件出错。

---

## 三、 推荐技术栈与系统架构

为了保证长任务不断线、并发流畅且无开源协议传染风险（避开 AGPL），推荐采用前后端分离的进程托管架构：

### 1. 推荐技术选型
* **前端**：React 19 + TypeScript + Vite + Tailwind CSS
  * **状态管理**：Zustand（管理多 Thread 流式状态与审批队列）
  * **编辑器与 Diff**：CodeMirror 6 或 Monaco Editor（内置强大的 Side-by-Side Diff 与行级评论装饰器）
  * **终端组件**：`@xterm/xterm` + `@xterm/addon-fit`
* **后端**：Node.js（Fastify / Express）或 Bun
  * **实时通信**：WebSocket（双向传输 JSON-RPC 事件流与 PTY 终端字节流）
  * **进程调度**：`child_process.spawn` 托管 `codex app-server`（通过 `stdio` 进行标准 JSON-RPC 通信，直接复用官方 CLI 的鉴权、沙盒与工具执行内核）
  * **数据持久化**：SQLite（存储项目元数据、Automation 定时规则与审阅队列） + 本地文件系统（直接读写 `~/.codex` 与 JSONL 事件日志）

### 2. 核心架构数据流
```text
[浏览器前端 (React + Monaco Diff + xterm.js)]
       │  ▲
       │  │ WebSocket (多路复用: Thread 事件流 / 审批指令 / PTY 终端流)
       ▼  │
[后端网关与会话守护进程 (Node.js / Bun)]
  ├── Session Manager ──► 维护常驻进程池 (浏览器关闭后任务继续后台运行)
  ├── Worktree Manager ─► 自动执行 git worktree add + 依赖软链接初始化
  ├── Automation Cron ──► 定时唤醒无头线程，产出写入 Inbox 审阅队列
  └── Codex Kernel ─────► 通过 stdio 对接 `codex app-server` (JSON-RPC)
```

---

## 四、 开源参考项目与分阶段落地路线

### 1. 最值得参考的开源代码库
* **协议与后端架构参考 — Kanna (`jakemor/kanna`)**：参考其如何通过 `stdio` 对接 `Codex App Server` 处理工具审批流，以及基于事件溯源（Event Sourcing）+ JSONL 落盘实现刷新页面后的状态秒级恢复。
* **四栏交互与 Diff 审批参考 — CloudCLI (`siteboon/claudecodeui`)** & **claude-code-web (`fafawlf/claude-code-web`)**：参考其左侧会话树、中间审批卡片、右侧文件树/Git Diff 以及底部终端的联动交互（注意优先借鉴 MIT 协议代码）。
* **容器与配置文件挂载参考 — Plum Code WebUI (`zwaetschge/plum-code-webui`)**：参考其将 `~/.codex` 凭证、MCP 配置与容器环境解耦挂载的设计。

### 2. 分阶段实施路线图（MVP -> 完整体）
* **第一阶段（P0 - 核心闭环，1~2 周）**：
  * 跑通后端 `codex app-server` 进程池托管与 WebSocket 断线重连。
  * 完成三栏基础界面：左侧项目/线程列表 + 中间流式对话与工具审批卡片 + 底部 `xterm.js` 终端。
* **第二阶段（P1 - 桌面端灵魂体验，2~3 周）**：
  * 接入 `git worktree` 并行线程管理（含依赖目录软链接初始化）。
  * 实现右侧 Diff 面板与 **行级批注（Inline Comment）回传给 Agent** 的闭环。
  * 实现 `~/.codex` 历史会话双向同步。
* **第三阶段（P2 - 自动化与高级工作流，2 周）**：
  * 上线 `AGENTS.md` / `SKILL.md` / MCP 可视化管理中心。
  * 实现后台定时任务（Automations）与 **Inbox 审阅队列**。
  * （可选）增加右侧 Summary 计划追踪面板与前端页面 `iframe` 点选批注预览。
