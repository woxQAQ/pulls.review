# Plan 12 / RFC：基于 MyGo 的本地项目优先桌面端打包与 ACP 多智能体集成

状态：**已确认（待实施）**。基于 Plan 04（`local` source）、Plan 09（本地 Git 评审模型）与 Plan 11（本地智能体分析能力）。

## 1. 概述与目标

本 RFC 提议将 `pulls.review` 打包为基于 **[MyGo](https://mygo.run/zh)**（`github.com/egoist/mygo`，零 CGO Go 后端 + 系统原生 WebView）的跨平台桌面应用，并将产品形态从“URL 驱动的 Web SPA / 临时 CLI 服务”演进为**以本地项目为核心的桌面评审工作台**：

1. **MyGo 桌面端打包**：将现有 Vue + UnoCSS + `@antfu/design` 前端内嵌至轻量级原生 Go 二进制中，利用 `mygo.Bind` + `mygo generate` 生成强类型 Go→TS 客户端，借助 `*mygo.Channel[T]` 实现流式输出，使用原生系统对话框与安装包打包能力（macOS `.app`/`.dmg`、Windows `.exe`/安装程序、Linux `.deb`/AppImage）。
2. **项目制（本地项目优先）**：维护持久化的本地 Git 仓库列表（原生感知多 worktree），将本地变更评审（工作区、分支、对比范围、单次提交）作为第一入口，并基于仓库远端自动关联该项目的 GitHub PR 列表与评审/评论能力，而非从粘贴 GitHub URL 开始。
3. **移除 Landing Page**：桌面端构建中彻底移除营销型 Web 首页（`packages/app/src/pages-web/index.vue`）及 `AppFooter`。启动后直接进入上次打开的项目工作区；首次启动且无项目时，仅展示极简的“打开本地 Git 仓库”空状态引导。
4. **通过 ACP（Agent Client Protocol）集成多智能体**：在桌面端 Go 后端使用 `github.com/coder/acp-go-sdk` 实现统一的 **ACP Client**，取代 Plan 11 中按 CLI 逐个硬编码参数与 JSONL 解析的适配层（`packages/cli/src/agents/{claude,codex,opencode,pi}.ts`），原生兼容所有 ACP 智能体（Claude Code、Codex、OpenCode、Gemini CLI、Goose、Kiro 及自定义 ACP 命令），并在协议层强制实施只读沙箱。

### 非目标（Non-Goals）

- 不在桌面端内置后端云服务或账号体系，继续保持零远端代理（所有凭据与智能体均在用户本机运行）。
- 不做通用 Git 客户端（不做 commit、rebase、merge 或冲突解决 UI），聚焦于代码评审、分组总结与问答。
- 不在 Go 端重写 `patch-parser`、`valibot` Schema、LRU 缓存策略或 GitHub API 逻辑。

---

## 2. 与现有架构的契合度

当前代码库已具备非常清晰的解耦边界，可在几乎不改写视图层的前提下接入 MyGo 桌面端：

- **`AppContext`**（`packages/app/src/app-context.ts`）：将 `cache`、`credentials` 与 `llm`（`LlmRunner`）与 Store 及视图组件完全隔离。
- **`DiffSource` 与 `SourceRef`**（`packages/core/src/types/source.ts`）：已原生定义 `{ kind: 'local', repo, target }`，其缓存键公式 `serializeRef`（`local:<encodedRepo>@<encodedTarget>`）天然支持多项目隔离。
- **纯数据驱动视图**：`DiffsPage`、`DiffsHeader`、`ChatWidget`、`AnalyzeStatusModal` 等组件只依赖 `DiffsStore`，不感知底层是 Web、CLI 还是桌面端。
- **编译期目标裁剪**：`packages/app/vite.config.shared.ts` 已通过 `features()` 维护 `PR_LLM`、`PR_EMBED`、`PR_LOCAL` 编译期常量，可直接扩展 `PR_DESKTOP` 实现死代码消除。

---

## 3. 整体架构：Go 宿主与 WebView 职责划分

### 核心原则：领域逻辑单一事实源留在 `@pulls.review/core`

如果在 Go 端重新实现 `patch-parser`、`valibot` 校验、`CacheRepositories`（LRU 淘汰、`changedSinceReviewed` 标记）、GitHub REST/GraphQL 客户端以及分析 Prompt 与覆盖率校验，不仅会造成大量重复实现，还会导致 Web/CLI 与桌面端行为漂移。

因此，架构采用 **“Go 负责原生系统与进程能力，WebView 运行 `@pulls.review/core` + Vue UI”** 的分层方案：

```text
┌─────────────────────────────────────────────────────────────────────────┐
│ MyGo 单文件二进制 (CGO_ENABLED=0，go:embed 内嵌 Vite dist/)              │
│                                                                         │
│  ┌───────────────────────────────────────┐                              │
│  │ 系统 WebView (WKWebView / WebView2 /  │                              │
│  │ WebKitGTK) - PR_DESKTOP Vue SPA       │                              │
│  │                                       │                              │
│  │ • ProjectShell + 现有 DiffsPage UI    │                              │
│  │ • @pulls.review/core：                │                              │
│  │   - patch-parser、valibot、分组校验    │                              │
│  │   - CacheRepositories（挂载 IPC 驱动） │                              │
│  │   - Prompt 构造与覆盖率重试编排        │                              │
│  │   - GitHub API（PR 列表/评论/分享）    │                              │
│  └───────────────┬───────────────────────┘                              │
│                  │ mygo.Bind() 强类型 IPC / *mygo.Channel / mygo.Event   │
│  ┌───────────────▼───────────────────────┐                              │
│  │ Go 后端服务层 (packages/desktop)       │                              │
│  │                                       │                              │
│  │ • ProjectService（项目注册表/Worktree/ │                              │
│  │   原生目录选择框/fsnotify 文件监听）    │                              │
│  │ • GitService（按项目执行 git diff/log/ │                              │
│  │   rev-parse/cat-file/remotes）        │                              │
│  │ • StorageService（KV 文件落盘：        │                              │
│  │   单仓 <git-common-dir> + 全局目录）   │                              │
│  │ • CredentialsService（env / gh CLI）  │                              │
│  │ • AcpService（coder/acp-go-sdk、      │                              │
│  │   ACP Registry、stdio 子进程管理、     │                              │
│  │   协议层只读沙箱）                     │                              │
│  └───────────────────────────────────────┘                              │
└─────────────────────────────────────────────────────────────────────────┘
```

### 为何 `GitService` 返回原始 Diff 文本与 Git 元数据

参考 `packages/core/src/local/source.ts`，本地 Diff 获取本质上只执行约 8 条 `git` 命令及 `readFile`（包含用临时 `GIT_INDEX_FILE` 标记未跟踪文件的 `worktreeDiff`），随后全部交由 `parsePatch` 与 `truncateLargeChunks` 处理。让 Go 执行 `git` 命令并返回 `{ base, head, title, commits, rawDiff }`，前端直接复用 `@pulls.review/core/patch-parser` 进行解析与大块截断，可保持 100% 一致的 `FileChange` 与 blob SHA 行为。

---

## 4. 项目制（本地项目优先）体验与移除 Landing Page

### 4.1 桌面端移除范围

- 桌面端构建 **MUST NOT** 打包或注册 Web Landing Page（`packages/app/src/pages-web/index.vue`、`components/landing/*`），包括 Hero、Demo PR 列表、用户脚本（Userscript）、Bookmarklet、GitHub Actions 推广卡片与 `AppFooter.vue`。
- 移除 `devframe` 客户端与 `LocalAuthGate.vue`（桌面端 IPC 运行在同一进程内，无需本地 HTTP 端口或终端一次性授权码）。
- Web 专用 `AppHeader.vue` 由桌面工作区导航框架替代。

### 4.2 启动行为与空状态

1. **常规启动（已有项目）**：读取持久化项目注册表（`os.UserConfigDir()/pulls.review/projects.json`），直接恢复**上次活跃的项目**及其目标视图（若无上次目标，则智能选择：工作区有未提交改动 → `worktree`；当前处于非默认分支 → `branch/<current>`；否则进入项目目标概览）。
2. **命令行 / 系统拉起**：支持 `pulls-review /path/to/repo [target]` 或系统文件/目录打开事件；若应用已运行，通过单实例机制聚焦窗口并切换到对应项目与目标。
3. **首次启动（0 个项目）**：不展示产品宣传页，仅展示基于 `@antfu/design`（`FeedbackEmptyState` + `ActionButton`）的极简空状态：
   - 主操作：**打开本地 Git 仓库…**（调用原生 `mygo.Dialog` 目录选择器，校验 `git rev-parse --show-toplevel`）。
   - 辅操作：支持直接拖入本地文件夹到窗口，或通过命令面板（`Cmd/Ctrl+K`）打开外部 GitHub URL / 本地 `.diff`/`.patch` 文件。

### 4.3 多项目工作区布局

引入可折叠的左侧 **Project Rail / Workspace Sidebar**（在宽屏常驻或一键收起，确保 `DiffsPage` 与 `DiffsHeader` 专注阅读）：

- **项目切换区**（顶部切换器 + `Cmd/Ctrl+K` 快速检索）：
  - 置顶与最近访问的本地项目（显示仓库名、当前分支、未提交变更指示器）。
  - 同一仓库的多个 `git worktree` 自动归组，无需重复添加为独立项目。
  - `+ 添加项目`（原生目录选择框）、置顶、移除。
- **当前项目的评审入口**：
  - **Working Tree（工作区）**：实时显示脏文件计数角标（由 Go `fsnotify` 推送更新）。
  - **Current Branch（当前分支）**：相对默认分支（`origin/HEAD` → `main` → `master`）的变更；若匹配到远端 GitHub 开放 PR，显示直达徽章。
  - **Branches & Compare**：按最近提交排序的本地分支列表 + 自定义 `base...head` 对比（复用现有 `RefAutocomplete`）。
  - **Worktrees**：多工作树仓库下快速切换检出目录。
  - **Recent Commits**：当前 `HEAD` 的最近提交列表。
  - **GitHub PRs**：当项目的 `origin` / `upstream` 指向 GitHub 仓库时自动出现，直接复用现有 `PullRequestListPage` 与 `/gh/...` 评审页（评论、回复、提交 Review、分享 AI 分析均使用 Go `CredentialsService` 提供的 Token）。
- **底部工具栏**：Settings 弹窗、深浅色切换、语言切换、快捷打开外部 GitHub URL / 补丁文件。

### 4.4 桌面端路由与 MyGo SPA Fallback 注意事项

MyGo 生产包通过自定义协议（macOS/Linux 为 `mygo://localhost/`，Windows 为 `http://mygo.localhost`）加载内嵌前端资源，并自动为无扩展名路径回退 `index.html`。
但需注意 Plan 09 已踩过的坑（`plans/09-devframe-local-review.md`）：Git ref 如 `v1.2`、`main...feat` 包含点号 `.`，容易被静态资源回退规则误判为文件扩展名。

- **设计决策**：`PR_DESKTOP` **SHOULD** 采用 `createWebHashHistory()`（桌面 WebView 无可见地址栏，彻底规避带点 ref 在刷新或深链时命中静态文件回退的问题），路由形态如：
  - `/#/p/:projectId/worktree`
  - `/#/p/:projectId/branch/:branch+`
  - `/#/p/:projectId/compare/:range+`
  - `/#/p/:projectId/commit/:sha`
  - `/#/p/:projectId/gh/:owner/:repo/...`（项目关联的 GitHub PR/列表）
  - `/#/upload`（临时打开的本地补丁文件）

### 4.5 存储拓扑与实时变更推送

- **应用级配置目录**（`os.UserConfigDir()/pulls.review/`）：
  - `projects.json`：已注册项目、置顶顺序、上次活跃项目与目标。
  - `settings.json`：持久化应用配置（避免依赖易受 WebView profile 影响的 `localStorage`）。
  - `agents.json`：用户自定义 ACP 智能体配置与本地缓存的 ACP Registry 索引。
  - `cache/`：不归属任何本地项目的临时 GitHub PR 缓存。
- **应用级缓存目录**（`os.UserCacheDir()/pulls.review/`）：
  - `agents/<id>/<version>/`：按需下载并隔离存放的 ACP 智能体二进制（或独立 `bun` 运行时），**MUST NOT** 写入或污染用户全局 npm / 系统目录；支持在 Settings 中一键清理。
- **项目级缓存目录**（`<git-common-dir>/pulls-review/`）：
  - 沿用 `packages/cli/src/storage.ts` 的扁平键值文件设计，同一仓库的所有 worktree 共享缓存、永不进入 Git 追踪、随仓库删除自动回收。
  - 在 WebView 侧封装为 `unstorage` `Driver`（按 `scope = projectId | "global"` 路由到 Go `StorageService`），现有 `createCacheRepositories` 零修改运行。
- **实时文件监听（Change Push）**：
  - Go 端基于 `fsnotify` 监听活跃项目的 `HEAD`、`index`、`refs`、`packed-refs`，并在浏览工作区时递归监听工作目录（过滤 `.git` 与 `.gitignore` 目录，300ms 防抖）。
  - 仅在重新计算的 fingerprint 实际变化时，通过 `mygo.NewEvent` 推送 `RepoChangedEvent`，触发前端现有的非侵入式“检测到新变更”刷新提示条，**MUST NOT** 自动丢弃已有 AI 分析结果。

---

## 5. MyGo Go 后端服务设计（`packages/desktop`）

### 5.1 MyGo 配置（`packages/desktop/mygo.config.ts`）

```ts
import { defineConfig } from 'mygo-cli'

export default defineConfig({
  name: 'pulls.review',
  identifier: 'review.pulls.desktop',
  devUrl: 'http://localhost:5174',
  devCommand: 'pnpm -F @pulls.review/app run dev:desktop',
  buildCommand: 'pnpm -F @pulls.review/app run build:desktop',
  frontendDist: '../app/dist-desktop',
})
```

### 5.2 绑定的 Go 服务（`mygo.Bind`）

通过 `mygo generate` 自动生成强类型 TypeScript 客户端，前端零手写 RPC 样板代码：

| Go 服务              | 核心方法                                                                                                                                                                                                                                                                                        | 说明                                                                                                                            |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `ProjectService`     | `List()`, `Add(path)`, `PickAndAdd()`, `Remove(id)`, `Pin(id, pinned)`, `SetActive(id)`, `Worktrees(id)`, `GithubRemote(id)`                                                                                                                                                                    | `PickAndAdd` 调用原生 `mygo.Dialog` 目录选择框；校验 Git 根目录并解析 `git-common-dir`。                                        |
| `GitService`         | `RepoInfo(projectId)`, `ResolveAndDiff(projectId, target)`, `Fingerprint(projectId, target)`, `LoadFile(projectId, target, path, sha)`                                                                                                                                                          | `LoadFile` 严格校验规范路径不越出 `project.repoRoot`，防止路径穿越。                                                            |
| `StorageService`     | `Get(scope, key)`, `Set(scope, key, val)`, `Remove(scope, key)`, `Keys(scope, prefix)`                                                                                                                                                                                                          | `scope` 为 `"global"` 或 `projectId`，底层映射到对应目录的扁平文件存储。                                                        |
| `CredentialsService` | `GithubToken()`                                                                                                                                                                                                                                                                                 | 按顺序检查 `GITHUB_TOKEN` / `GH_TOKEN` 与 `gh auth token`（支持手动刷新）。                                                     |
| `AcpService`         | `ListAgents()`, `RefreshRegistry()`, `InstallAgent(id, *mygo.Channel[DownloadProgress])`, `ClearAgentCache(id)`, `SaveCustomAgent(spec)`, `DeleteCustomAgent(id)`, `ProbeAgent(id)`, `Analyze(req, *mygo.Channel[AcpStreamEvent])`, `Chat(req, *mygo.Channel[AcpStreamEvent])`, `Cancel(runId)` | 基于 `coder/acp-go-sdk` 调度 ACP 子进程，管理私有二进制下载/隔离拉起，并通过 `*mygo.Channel` 实时推送下载进度、分析进度与消息。 |

服务端主动推送事件（`mygo.NewEvent[T]`）：

- `RepoChangedEvent`：`{ projectId, kind: 'refs' | 'worktree' }`
- `OpenProjectEvent`：应用已运行时响应外部 CLI 参数或系统目录打开请求。

---

## 6. 通过 ACP（Agent Client Protocol）集成多智能体

### 6.1 为何采用 ACP 替代 Plan 11 的多 CLI 适配层

Plan 11（`plans/11-local-agents.md`）当前为每个智能体 CLI 单独维护适配器（`claude.ts`、`codex.ts`、`opencode.ts`、`pi.ts`），各自硬编码无头参数、JSONL 事件结构、会话恢复参数、模型枚举命令和只读参数，维护成本随智能体版本演进迅速放大（且 `gemini` 尚未完成适配）。

采用 **ACP**（`agentclientprotocol/agent-client-protocol`，基于 stdio 的 JSON-RPC 2.0 双向标准协议）与官方 Go SDK `github.com/coder/acp-go-sdk`，可将所有智能体收口为**单一协议实现**：

| 维度             | Plan 11（逐 CLI 适配）                       | ACP Client（Go + `coder/acp-go-sdk`）                                       |
| ---------------- | -------------------------------------------- | --------------------------------------------------------------------------- |
| 接入新智能体     | 新增 TS 适配器 + 参数表 + 流解析器 + Fixture | 零代码：同步 Registry 或配置一条自定义命令                                  |
| 进度与工具调用流 | 各家私有 JSONL 逐个归一化                    | 统一处理 `session/update` 通知                                              |
| 模型发现与切换   | 静态列表或各家自定义子命令                   | 标准 `session/new` 返回 + `session/set_model` / `session/set_config_option` |
| 多轮对话与重试   | 各家 `--resume` / `--session` 与 stderr 匹配 | 标准 `session/load`（能力协商）或进程池复用活会话                           |
| 任务中止         | 直接 `SIGKILL`/`SIGTERM`                     | 先发标准 `session/cancel`，超时再回收进程                                   |
| 只读安全边界     | 依赖各 CLI 差异化的只读参数                  | **由 Go ACP Client 回调在协议层强制拦截**                                   |

### 6.2 智能体发现、获取与隔离运行策略

`AcpService.ListAgents()` 聚合三类来源并统一呈现于 Settings：

1. **官方 ACP Registry**（`https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json`，应用内置离线快照并支持按需刷新）：
   - **OpenCode**：`opencode acp`（或 `bunx --package=opencode-ai opencode acp`）
   - **Claude Code**：`claude-agent-acp`（`@agentclientprotocol/claude-agent-acp`）
   - **Codex**：`codex-acp`（`@agentclientprotocol/codex-acp`）
   - **Gemini CLI**：`gemini --acp`（兼容 `--experimental-acp`）
   - 以及 Registry 中其他通过鉴权校验的 ACP 智能体（Goose、Kiro、Pi ACP 适配器等）。
2. **本机环境探测与按需获取（零全局 npm 污染）**：
   解析某智能体的可执行入口按以下优先级执行：
   1. **本机 `PATH` 已安装的原生二进制**：优先直接调用（零冷启动开销，如本机已装 `opencode` / `gemini` / `claude-agent-acp`）。
   2. **应用私有目录托管二进制**（`os.UserCacheDir()/pulls.review/agents/<id>/<version>/`）：若本机缺失且 Registry 提供当前 OS/Arch 的 `binary` 分发包，在用户显式选用并确认后，由 Go 后端直接下载、校验并解压至应用私有目录执行。
   3. **通过 `bunx` 按需隔离拉起**：当 Registry 提供 npm 包分发时，允许使用 `bunx` 按需拉起（使用独立临时/缓存目录）；若本机缺少 `bunx`，可由应用按需下载对应平台的原生二进制，或在私有目录下载独立 `bun` 二进制来执行。
   - **隔离红线**：桌面端 **MUST NOT** 执行 `npm install -g` 或写入用户全局 npm / 系统目录；Settings 中标注每个智能体的来源状态（`本机已安装` / `已下载至应用缓存` / `bunx 按需运行` / `需下载`），并支持手动清除应用托管缓存。
3. **用户自定义 ACP 智能体**（`agents.json` + Settings 表单）：
   - 支持配置 `{ id, name, command, args, env? }`，方便接入内部自研、实验性或自定义封装的 ACP 服务。

### 6.3 ACP 连接与会话生命周期

```text
WebView (desktop-llm-runner)       Go AcpService                       ACP Agent 子进程
       │                                │                                      │
       ├── Analyze(req, channel) ──────►│ spawn(cmd, args, cwd=repoRoot) ─────►│
       │                                ├── initialize(protocolVersion, caps) ►│
       │                                │◄── capabilities (loadSession 等) ────┤
       │                                ├── session/new(cwd, mcpServers) ─────►│
       │                                │◄── { sessionId, models/configOpts } ─┤
       │                                ├── [若指定模型] session/set_model ───►│
       │                                ├── session/prompt(system + diff) ────►│
       │                                │◄── fs/read_text_file (仓库/patch) ───┤ (只读沙箱校验)
       │                                │◄── session/update (思考/工具/文本) ──┤
       │◄── channel.Send(progress/msg) ─┤                                      │
       │                                │◄── prompt 结束 (end_turn) ───────────┤
       │◄── channel.Send(finalText) ────┤                                      │
       │                                │                                      │
  [WebView 侧执行 AnalysisSchema 与 findCoverageIssues 校验]                    │
  [若漏文件或编造路径：在同一 sessionId 上发起 1 次覆盖率修复重试]              │
       │                                │                                      │
       ├── Chat(sessionId, text, ch) ──►├── [复用活会话 或 session/load] ─────►│
       │                                ├── session/prompt(用户追问) ─────────►│
       │◄── channel.Send(updates) ──────┤◄── session/update ───────────────────┤
```

#### 关键实现细节

- **Prompt 与结构化输出策略（首版围栏 JSON，MCP 工具后续增强）**：
  - `desktop-llm-runner.ts` 复用 `@pulls.review/core/llm` 的 `buildCliAgentSystemPrompt`、`buildAnalysisPrompt` 与 `analysisJsonSchema()`；Go 侧仅将 patch 写入 `<git-common-dir>/pulls-review/agent/<id>.patch` 并在结束后清理。
  - 首版（Phase 3）统一采用所有 ACP 智能体均兼容的围栏 ` ```json ` 输出：前端使用 `AnalysisSchema` + `findCoverageIssues` 校验；若存在缺漏或编造路径，直接在**同一个活跃 `sessionId`** 上追加一轮修复提示（保持与 `packages/cli/src/agents/analyze.ts` 一致的最多 1 次重试语义）。
  - **Phase 4 后续增强（MCP 工具）**：不在首版引入强依赖；待基础闭环稳定后，再借助 ACP `session/new` 的 `mcpServers` 能力，在 Go 端内置轻量 stdio MCP Server，向支持 MCP 的智能体暴露 `read_diffs`、`submit_grouping`、`update_grouping` 工具，并对不支持 MCP 的智能体保留围栏 JSON 回退。
- **会话池与断点续聊**：
  - `AcpService` 按 `(projectId, sessionId)` 短时保活已启动的 ACP 进程（例如空闲 10 分钟后回收），确保即便是未实现 `session/load` 的智能体，在一次评审期间的连续追问与重试也能零延迟续接。
  - 进程回收或重启应用后发起追问：若智能体声明了 `loadSession` 能力，调用 `session/load` 恢复；否则返回 `AGENT_SESSION_LOST`，前端提示“重新分析以启用对话”，与现有行为一致。
- **Go 端协议层只读沙箱（`acp.Client` 回调实现）**：
  - `ReadTextFile`：通过 `filepath.EvalSymlinks` 解析真实路径，**MUST** 仅允许读取位于 `project.repoRoot` 内（针对 `local` diff）或等于本次临时 `patchPath`（针对 GitHub diff，此时 `cwd` 为空临时目录，智能体无法访问本地其他仓库）的文件。
  - `WriteTextFile`：**MUST** 始终拒绝并返回只读模式错误。
  - `CreateTerminal` / `Terminal*`：在 `initialize` 的 `clientCapabilities` 中不声明终端能力；即使智能体强行调用也直接拒绝。
  - `RequestPermission`：仅自动放行范围内的只读/搜索类操作（`read`/`search`），自动拒绝所有编辑、删除、执行类权限请求（`edit`/`delete`/`execute`）。

### 6.4 `@pulls.review/core` 的最小化 Schema 演进

- **Settings**（`packages/core/src/analyze/adapters/llm/settings.ts`）：
  - `LLM_PROVIDERS` 新增独立提供方 `'acp'`，与 `'gateway'`、`'anthropic'`、`'openai-compatible'`、`'local-agent'` 并列。
  - 桌面端（`PR_DESKTOP`）中默认选用 `'acp'`，同时保留直连 API Key 提供方（`gateway` / `anthropic` / `openai-compatible`）作为备选，且不展示仅属于 `devframe` CLI 的 `'local-agent'`；反之非 `PR_DESKTOP` 构建（Web 站点、embed、CLI）不打包桌面端 ACP 表单（保持零破坏）。
  - `LlmSettings` 新增 `acpAgent: string`（如 `acp:opencode`、`acp:claude-agent-acp`、`custom:my-agent`）与 `acpModel: string`（`''` 表示使用智能体默认模型），不改动现有 `agent: LocalAgentName | ''` / `agentModel`，确保 `packages/cli` 100% 兼容。
- **`AgentSessionRef`**（`packages/core/src/types/analyze.ts`）：
  - 增加可选字段 `protocol?: 'cli' | 'acp'` 并将 `agent` 放宽为 `string`，向下兼容旧缓存。
- **流事件映射**：
  - 将 ACP `session/update`（`agent_message_chunk`、`agent_thought_chunk`、`tool_call`、`tool_call_update`）映射为现有 `AgentMessage[]` 与 `AnalyzeProgress`（`thinking` / `reading [paths]` / `organizing`），`ChatWidget.vue` 与 `AnalyzeStatusModal.vue` 无需改动。

---

## 7. 仓库目录与构建规划

```text
pulls.review/
├── packages/
│   ├── core/            # 保持运行时无关的 TS 核心（仅放宽 agentId / ACP Schema）
│   ├── app/             # 共享 Vue 前端，新增：
│   │   ├── vite.config.desktop.ts   # PR_DESKTOP=true, PR_LLM=true, PR_LOCAL=false, PR_EMBED=false
│   │   └── src/desktop/             # MyGo 客户端桥接、AppContext 安装器、ProjectShell、ACP Runner
│   ├── desktop/         # 新增：MyGo 桌面端工程
│   │   ├── mygo.config.ts
│   │   ├── go.mod / go.sum          # github.com/egoist/mygo, github.com/coder/acp-go-sdk, fsnotify
│   │   ├── main.go                  # 应用入口、窗口、原生菜单、单实例与 CLI 参数处理
│   │   └── internal/
│   │       ├── project/             # 项目注册表、Worktree、fsnotify 监听器
│   │       ├── git/                 # Git CLI 封装与安全文件读取
│   │       ├── storage/             # 按项目/全局隔离的 KV 文件存储
│   │       ├── credentials/         # env 与 gh auth token 读取
│   │       └── acp/                 # ACP Client、Registry 加载、只读沙箱、会话池
│   ├── cli/             # 保留现有 devframe CLI，与桌面端共存
│   └── actions/         # 保留现有 GitHub Actions 入口，与桌面端共存
```

在 `packages/app/vite.config.shared.ts` 中新增 `desktop?: boolean` 映射为 `import.meta.env.PR_DESKTOP`：

- 当 `PR_DESKTOP` 为 `true` 时，`packages/app/src/main.ts` 直接调用 `installDesktop(app, router)`，Web 首页与 `devframe` 代码在打包阶段完全消除。
- 公共站点（`vite.config.ts`）、GitHub Userscript（`vite.config.embed.ts`）与 CLI SPA（`vite.config.local.ts`）的 `PR_DESKTOP` 为 `false`，**MUST NOT** 打包 MyGo 桌面端客户端或桌面工作区外壳。

---

## 8. 分阶段实施路线图

| 阶段                                            | 交付范围                                                                                                                                                                                                                                                                                             | 验收标准                                                                                                                                                                                 |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Phase 1：MyGo 骨架与本地项目核心**            | 初始化 `packages/desktop`（`mygo.config.ts`、`go.mod`、`ProjectService`、`GitService`、`StorageService`、`CredentialsService`），新增 `vite.config.desktop.ts` 与 `PR_DESKTOP`，完成 `AppContext` 接入与极简空状态页。                                                                               | 应用可原生启动，无 Landing Page；可通过系统目录选择框添加本地 Git 仓库并持久化；在现有 `DiffsPage` 中正常浏览工作区、分支、对比范围与单次提交。                                          |
| **Phase 2：项目优先工作台与实时监听**           | 实现可折叠 Project Rail（项目切换、Worktree 列表、分支/提交/工作区入口）、`Cmd/Ctrl+K` 快捷切换、`fsnotify` 变更推送触发刷新条、项目关联 GitHub PR 列表与评论视图、CLI 路径参数拉起。                                                                                                                | 多项目切换流畅；修改工作区文件触发非侵入刷新提示；具备 GitHub Remote 的仓库可直接在项目内查看并评审 PR。                                                                                 |
| **Phase 3：ACP 智能体引擎**                     | 在 `@pulls.review/core` 新增 `'acp'` provider；基于 `coder/acp-go-sdk` 实现 `internal/acp`（协议层只读沙箱、Registry 发现 + 本机探测 + 私有二进制下载/`bunx` 隔离拉起 + 自定义 ACP 配置 UI、`*mygo.Channel` 流式输出、围栏 JSON 校验与覆盖率重试、会话池与 `session/load` 恢复），接入 `LlmRunner`。 | 通过 Go 假 ACP 进程集成测试，并在至少 2 个真实 ACP 智能体（如 OpenCode `opencode acp`、Claude/Codex/Gemini ACP）上验证完整分析、覆盖率重试、多轮问答与重新分组；全程不污染用户全局 npm。 |
| **Phase 4：体验打磨、MCP 工具增强与跨平台发布** | 为支持 MCP 的 ACP 智能体补充内置 MCP 工具（`read_diffs`/`submit_grouping`/`update_grouping`）、原生菜单与快捷键、窗口位置持久化、CI 跨平台 `mygo build` 构建产物。                                                                                                                                   | 产出 macOS / Linux / Windows 可分发安装包；支持 MCP 的智能体优先走工具提交分组。                                                                                                         |

---

## 9. 已确认决策（Resolved Decisions）

1. **与现有包共存**：`packages/desktop` 与现有 Web 站点、GitHub Userscript、`packages/cli` 和 `packages/actions` 共存于当前 monorepo，通过 `PR_DESKTOP` 编译期标志严格隔离打包产物。
2. **新增独立 `'acp'` Provider**：在 `LLM_PROVIDERS` 中新增 `'acp'` 作为桌面端默认分析提供方，同时保留直连 API Key 模式（`gateway` / `anthropic` / `openai-compatible`）作为备选；通过独立字段 `acpAgent` / `acpModel` 避免破坏 `packages/cli` 的 `local-agent` 配置。
3. **ACP 智能体按需拉起与二进制托管（不污染全局 npm）**：优先复用 `PATH` 中已有二进制；缺失时允许通过 `bunx` 按需隔离运行，或由 Go 后端直接下载对应平台二进制（及必要时的独立 `bun`）至应用私有缓存目录（`os.UserCacheDir()/pulls.review/agents/`），**MUST NOT** 写入或污染用户全局 npm 环境。
4. **MCP 结构化工具后续再加**：首版（Phase 3）采用全量 ACP 智能体通用的围栏 JSON 方案（复用现有校验与覆盖率重试），内置 MCP 工具（`read_diffs` / `submit_grouping` / `update_grouping`）留在 Phase 4 增量加入。
