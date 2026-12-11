# Plan 14 / RFC：AI 分析独立全页视图重新设计与断点重续

状态：**已实施**。基于 Plan 06（Agent 分析与问答）、Plan 11（本地 Agent CLI）、Plan 12（MyGo 桌面端与 ACP 协议）与 Plan 13（Hunk 级分组与增量更新）。

---

## 1. 背景与现状问题诊断

当前 AI 分析流程存在**过程可视化严重缺失**与**执行态完全不可恢复**两类核心问题：

### 1.1 UI 与数据流缺陷

1. **工具调用行出现空白扳手或仅显示裸工具名（如 `bash`）**
   - ACP 传输层（`packages/desktop/internal/acp/sandbox.go`）的 `ToolUpdate` 未透传 `RawInput` / `RawOutput`；同时 ACP 协议的 `ToolCallUpdate` 增量通知常省略 `Name` 和 `Title`，导致 `toolUpdateOf` 发出空字符串 `Name: ""`。
   - 前端 `packages/app/src/desktop/acp-runner.ts` 的 `createTurn.apply` 首次看到新 `toolCallId` 时直接以原始 `name` 推入 `toolCall`，导致渲染为空白扳手行；后续增量补齐 `title`/`paths` 时因 `known === true` 被直接忽略。
   - 工具完成后生成的 `toolResultMessage` 在 `packages/app/src/components/chat/ChatMessage.vue` 中除报错和 `update_grouping` 外全部被隐藏，无法查看命令内容、执行结果、状态与耗时。
2. **思考过程与计划被丢弃，步骤提示长期卡死在“第 1 步”**
   - `sandbox.go` 已解析并发送 `thought`、`plan`、`notice`，但 `acp-runner.ts` 未将其纳入时间线或状态；且 `onProgress` 的 `step` 硬编码为 `1`，界面始终停在 `思考中...（第 1 步）`。
   - 浏览器直连模式（`@earendil-works/pi-ai`）与 CLI 模式产出的推理块（`ThinkingContent` / Codex `reasoning`）也未在 `ChatMessage.vue` 中作为可折叠思考块呈现。
3. **弹窗容器受限且分析结束后即焚**
   - `packages/app/src/components/diff/AnalyzeStatusModal.vue` 仅为 `max-h-[60vh]`、`max-w-3xl` 的居中弹窗，复用聊天气泡 `ChatMessage.vue`，缺少模型/Agent 元信息、阶段总览、耗时、Token/预算与文件覆盖度。
   - `packages/app/src/components/diff/DiffAnalyzeButton.vue` 将弹窗开关绑定为 `isAnalyzing || error`，分析一旦完成或中止即强制关闭，结束后无法回看本次分析轨迹。

### 1.2 执行过程无断点保护

1. **切换页面即强制中止**：`packages/app/src/stores/diffs-store.ts` 在 `onScopeDispose` 中调用 `llm.value?.abort()`。切换 PR、切换 Commit（`?commit=`）或切换桌面端项目会立即杀掉进行中的分析并丢弃所有进度。
2. **暂停 / 报错 / 刷新后完全重头开始**：`packages/app/src/stores/llm-store.ts` 每次运行清空 `transcript`，既不持久化中间 `messages` 与 `AnalysisLedger`，也不保留中途建立的 Agent 会话。
3. **Agent 会话 ID 过早丢失**：
   - ACP：`acp-runner.ts` 仅在整轮成功结束后才写入 `live.set(opened.sessionId, opened)`，尽管 Go 端 `Service.Cancel` 已设计为取消当前 turn 并保留进程会话。
   - CLI：`packages/cli/src/agents/analyze.ts` 仅在 `{ kind: 'end', stopReason: 'done' }` 中回传 `agent` 会话引用，中断或失败时已落盘的 CLI 会话 ID 被直接丢弃。

---

## 2. 目标、决策与非目标

### 目标（Goals）

- **独立全页 AI 分析工作区**：以独立全页视图承载分析全生命周期（运行中监控、暂停/失败断点恢复、完成后轨迹回溯），同时支持最小化返回 Diff 阅读并保留非侵入式实时状态条。
- **高保真结构化时间线**：从 ACP、CLI、`pi-agent-core` 源头补齐思考块、工具参数/输出预览、计划清单与步骤计数，彻底消除空白工具行与信息黑盒。
- **双层断点重续**：
  - **热重连（Hot Detach & Reattach）**：支持多个不同 Diff/PR/项目**并行**在后台运行 AI 分析，切页/切项目不中止，切回自动接回实时流。
  - **冷断点续跑（Cold Checkpoint & Resume）**：手动暂停、网络/限流失败、校验失败、刷新页面或应用重启后，可从持久化断点继续，避免重复读取 Diff 与重复消耗 Token。

### 已确认的核心决策

| 主题       | 决策                                                                                                                                                        |
| :--------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 页面形态   | **独立全页视图**（`AnalysisWorkspace.vue`），保留顶部 `DiffsHeader`，可在 Diff 视图与分析视图间自由往返；返回 Diff 时以紧凑顶部状态条显示后台进度或待续断点 |
| 续跑前干预 | **先不做**暂停后补充用户指令（Steering）或续跑前临时切换模型；聚焦“从断点继续 / 从头重跑 / 清除断点”核心闭环                                                |
| 并发模型   | **允许并行**：不同 Diff（不同 `cacheKey`）可同时在后台运行各自的分析任务，互不阻塞、互不抢占                                                                |
| 断点存储   | 独立 `unstorage` 前缀 `analysis-checkpoint:{diffKey}`（新建 `AnalysisCheckpoints` 仓库），绝不随每步落盘重写数 MB 的 `pr-body:*`                            |
| 分层边界   | `packages/core` 保持无框架/无 DOM/无 Vue 依赖；Go `packages/desktop` 仅做协议传输、沙箱与会话生命周期管理；视图组件继续只依赖 `DiffsStore`                  |

### 非目标（Non-Goals）

- 不引入任何远端服务端或云端任务队列，所有状态均保存在本地 `unstorage` 与本机 Agent 会话中。
- 不实现单次 HTTP SSE 流字节级续传；单次响应中途断连统一回退至**最后一个完整消息/工具调用边界**继续。
- 暂不支持暂停后编辑 Prompt/注入 Steering 或续跑前切换 Provider/模型（Schema 保留扩展空间，留待后续迭代）。
- 不在 GitHub Embed（`PR_LLM` 关闭）中打包任何分析工作区或断点逻辑。

---

## 3. Part A：AI 分析独立全页视图设计

### 3.1 导航与视图切换

在 `DiffsPage.vue` 内部管理“Diff 视图”与“AI 分析全页视图”的切换（保留顶部 `DiffsHeader` 便于识别当前 PR/分支及随时返回）：

1. **进入分析全页视图的触发路径**：
   - 点击 `DiffAnalyzeButton` 发起新的全量分析 / 增量更新（`Update analysis`）；
   - 运行中、已暂停或报错时，点击页头状态按钮或顶部 `AnalysisStatusBar` 的“查看分析”；
   - 分析完成后，通过 `DiffAnalyzeButton` 菜单或分析结果徽章点击“查看分析记录”回溯历史轨迹。
2. **返回 Diff 视图**：
   - 分析页顶部提供明确的“返回 Diff”按钮（及 `Esc` 快捷键，不中止后台运行）。
   - 返回后若当前 Diff 仍在分析或存在未完成断点，`DiffsPage` 内容区顶部渲染单行 `AnalysisStatusBar.vue`（与现有 `isStale` / `showUpdateAnalysis` 横幅保持一致视觉层级）：
     - 运行中：`[Spinner] 正在读取 packages/core/src/cache/diff-cache.ts 等 3 个文件 · 第 3 步 · 00:24` + `[查看分析]` `[暂停]`
     - 待续断点：`[断点图标] AI 分析已暂停（已完成 4 步 · 已读 12/28 文件）` + `[继续分析]` `[查看详情]` `[放弃]`
3. **后台完成行为**：
   - 用户正在停留在**分析全页视图**时：完成后保持在页面内展示**完成摘要卡片**（生成分组数、总耗时、Token/费用统计、模型标识）与主操作按钮 `查看分组结果` / `基于此结果对话`，避免页面突然跳转打断阅读。
   - 用户正在 **Diff 视图**阅读代码时：后台完成后自动写入缓存与 `analyzedBy.llm`，顶部状态条变为“AI 分析已完成”提示条并提供一键切换至 AI 分组，避免无预警打断当前滚动位置。
4. **并行任务感知**：
   - 在 `DesktopShell.vue` 左侧项目栏及 `DiffsHeader` 附近，可为正在后台运行分析的仓库/Diff 显示轻量的运行中状态点，提示后台仍有并行任务。

### 3.2 全页工作区信息架构（`AnalysisWorkspace.vue`）

宽屏（`lg` 及以上）采用 **左主区（时间线）+ 右侧栏（遥测与上下文）** 双栏布局；窄屏自动堆叠为单栏。

```text
┌──────────────────────────────────────────────────────────────────────────────────┐
│ [← 返回 Diff]  ✦ AI 分析   [全量分析 | 增量更新 | 断点续跑]   Agent: claude/sonnet │
├──────────────────────────────────────────────────────────────────────────────────┤
│ 阶段步进:  ● 准备会话 ──▶ ◉ 探索与读取 Diff ──▶ ○ 生成分组与校验 ──▶ ○ 完成      │
├─────────────────────────────────────────────────────┬────────────────────────────┤
│ 主区：结构化执行时间线（默认吸附底部，上滚暂停吸附） │ 侧栏：运行遥测与覆盖度     │
│                                                     │                            │
│ ▸ [思考] 分析清单与模块边界 (2.1s)          [展开]  │ 运行概况                   │
│                                                     │  状态: 运行中 / 已暂停     │
│ ┌─ 📄 read_diffs · diff-cache.ts, schema.ts         │  耗时: 00:32               │
│ │  ✓ 已完成 · 140ms · 3.2 KB               [展开]   │  步数: 3 / 12              │
│ └────────────────────────────────────────────────── │  Token: 18.4k in / 1.2k    │
│                                                     │  读取预算: ████░░ 38%      │
│ ┌─ ⌘ bash · git show HEAD --stat                    │                            │
│ │  ◌ 执行中... · 1.4s                               │ 计划清单 (ACP Plan)        │
│ └────────────────────────────────────────────────── │  ✓ 扫描变更文件清单        │
│                                                     │  ◉ 核对 cache/schema 差异  │
│ ┌─ ⚠ 分组校验未通过（第 1 次尝试）                  │  ○ 输出最终分组 JSON       │
│ │  缺少路径: packages/app/src/router.ts             │                            │
│ │  → 已自动要求模型修正并重新提交                   │ 文件读取覆盖度 (12 / 28)   │
│ └────────────────────────────────────────────────── │  ✓ diff-cache.ts           │
│                                                     │  ✓ schema.ts               │
│ ── 断点已保存（第 4 步 · 14:21:08）──────────────── │  · router.ts               │
│                                                     │                            │
├─────────────────────────────────────────────────────┴────────────────────────────┤
│ 底部操作栏：                                                                     │
│  运行中:     [⏸ 暂停并保存断点]  [■ 强制中止]                                    │
│  暂停/失败:  [▶ 从断点继续]  [↺ 从头重跑]  [🗑 清除断点]                         │
│  已完成:     [查看分组结果]  [↺ 重新分析]                                        │
└──────────────────────────────────────────────────────────────────────────────────┘
```

### 3.3 高保真结构化时间线与协议修复

拆出专用组件组替代 `ChatMessage.vue` 在分析页的复用：

- `AnalysisWorkspace.vue`：全页容器、顶部栏、阶段步进、主/侧双栏与底部操作栏。
- `AnalysisStatusBar.vue`：返回 Diff 视图后的顶部实时状态/待续断点条。
- `AnalysisTimeline.vue`：将 `AgentMessage[]` + 实时运行态规整为有序时间线项（`TimelineItem`），统一处理自动吸附底部与“回到底部”按钮。
- `AnalysisThinkingBlock.vue`：渲染 `{ type: 'thinking', thinking }` 块，流式期间展示实时摘要行，完成后默认折叠、点击展开完整推理内容。
- `AnalysisToolCard.vue`：按工具语义分类渲染卡片（读文件 / 搜索 / 命令 / 分组提交 / 其他），展示状态图标（running / done / error）、语义标签、单行参数摘要、执行耗时与可折叠的入参/输出预览；连续多个同类已完成读文件调用支持紧凑折叠。
- `AnalysisTelemetrySidebar.vue`：渲染运行概况、Token/读取预算进度条、ACP 计划清单（`plan`）、已读文件覆盖清单及断点元信息。

#### 源头数据保真修复（彻底解决空白扳手与裸 `bash`）

1. **Desktop ACP（`packages/desktop/internal/acp/sandbox.go` & `packages/app/src/desktop/acp-runner.ts`）**
   - `ToolUpdate` 结构体扩展：
     - `InputPreview string`：从 `RawInput` 提取命令/路径/搜索词或格式化精简 JSON（上限 512 字节）。
     - `OutputPreview string`：从工具完成结果的 `Content`/`RawOutput` 提取文本预览（上限 4 KB）。
     - `Error string`：失败时携带错误信息。
   - `acp-runner.ts` 在 `createTurn` 内维护 `Map<string, ToolCallState>`，对同一 `toolCallId` 的多条 `ToolCall` / `ToolCallUpdate` 做**字段合并**：
     - 绝不用空字符串覆盖已有的 `name` / `title` / `paths` / `inputPreview`。
     - 展示标题严格走降级链：`title || summarizeTool(name, inputPreview, paths) || name || kind || 'tool'`，保证永远不会出现空白工具名。
     - 将合并后的 `title`、`kind`、`inputPreview`、`paths`、`status` 写入 `toolCall.arguments` 规范化元数据字段，供 `AnalysisToolCard` 渲染。
   - `UpdateThought` 累加为 `AssistantMessage.content` 中的 `{ type: 'thinking', thinking }`（复用 `@earendil-works/pi-ai` 原生 `ThinkingContent`）。
   - `UpdatePlan` 通过 `onPlan` 回调透传结构化计划条目（含 `content` 与 `status`）。
   - `step` 在每次新一轮工具批次启动或校验重试时递增，不再写死 `1`。
2. **CLI Adapters（`packages/cli/src/agents/`）**
   - `codex.ts`：`item.type === 'reasoning'` 映射为 `{ type: 'thinking', thinking: item.text }`。
   - `claude.ts`：识别并保留 `thinking` content block。
   - 统一保留工具调用的关键入参（`command` / `file_path` / `pattern`）与截断后的 `toolResult` 输出预览。

### 3.4 组件与样式规范

- **复用 `@antfu/design`**：优先使用 `ActionButton`、`ActionIconButton`、`DisplayBadge`、`DisplayDuration`、`DisplayNumber`、`DisplayProgressBar`、`DisplayFilePath`、`FeedbackEmptyState`、`FeedbackSpinner`、`LayoutCard`、`LayoutAccordion`。
- **零 `<style>` 块**：所有 Vue SFC 仅使用 UnoCSS 工具类；Markdown 渲染沿用 `packages/app/uno.config.ts` 既定 shortcut。
- **纯数据驱动与 Storybook**：所有分析视图组件仅接收 `store: DiffsStore`，补齐 Storybook stories（覆盖运行中、ACP 计划/思考/工具流、校验重试、暂停待续、失败待续、Diff 漂移警告、已完成回看等状态）。
- **国际化**：全部用户可见文案通过 `vue-i18n`（`en.json` 与 `zh-CN.json`）维护，进度与诊断继续走 `app/i18n/core-messages.ts`。

---

## 4. Part B：AI 分析断点重续（Checkpoint & Resume）

### 4.1 两层续传与并行架构

```mermaid
flowchart LR
  ViewA["DiffsPage A"] <-->|"attach / detach"| Mgr["AnalysisRunManager (App-scoped, Map<cacheKey, ActiveRun>)"]
  ViewB["DiffsPage B"] <-->|"attach / detach"| Mgr
  Mgr -->|"concurrent runs"| Runner["LlmRunner (Browser / CLI / ACP)"]
  Mgr -->|"throttled persist on turn/tool/pause/error"| Ckpt["AnalysisCheckpoints (unstorage: analysis-checkpoint:*)"]
  Mgr -->|"commit on done & delete checkpoint"| Cache["DiffCache (pr-meta / pr-body)"]
```

#### Layer 1：App 级并行管理与热重连（`AnalysisRunManager`）

- 在 `AppContext` 中新增 `analysisRuns: AnalysisRunManager`（与 `cache`、`credentials`、`llm` 同级），内部以 `Map<string, ActiveAnalysisRun>` 按 `cacheKey`（`serializeRef(diff.ref)`）管理多个**并行**运行实例。
- 移除 `createDiffsStore` 中 `onScopeDispose(() => llm.value?.abort())` 的强绑定：
  - 离开当前 PR / Commit / 项目时，组件卸载仅解除视图订阅，对应 `ActiveAnalysisRun` 继续在后台运行；若在后台成功完成，直接落盘到 `DiffCache` 并清除断点。
  - 重新打开同一 `cacheKey` 的 Diff 页面时，`createLlmStore` 自动 `attach(cacheKey)`，瞬间接回实时事件流、当前时间线、计划清单、耗时计时器与阶段状态。
  - 若同一 `cacheKey` 已有运行中任务，重复触发 `reanalyze()` 会聚焦当前任务而非启动重复实例；不同 `cacheKey` 可自由并发运行。
- **Desktop / CLI 后端防误杀（可选增强）**：
  - Desktop Go `acp.Service` 与 CLI `agentRpcFunctions` 仅在显式 `Pause/Cancel/Abort` 或空闲超时后停止对应 `runId`，并支持按 `runId` 并发运行多个独立 Agent 进程；为每个活跃 `runId` 保留有界环形事件缓冲与序号 `seq`，支持 WebView 重载后通过 `attach(runId, afterSeq)` 补发断流期间的事件。

#### Layer 2：持久化断点存储（`AnalysisCheckpoints`）

为避免每轮落盘都重写包含完整 Diff 的 `pr-body:*`，在 `@pulls.review/core/cache` 中新增轻量级仓储 **`AnalysisCheckpoints`**，使用独立前缀 `analysis-checkpoint:{diffKey}`：

- 纳入 `createCacheRepositories(storage)` 返回集合（与 `diffs`、`reviewMarks`、`fileContents`、`pullRequestLists` 并列）。
- `DiffCache.enforceBudget()` 淘汰旧 Diff 条目时，同步删除已淘汰 `key` 对应的 `analysis-checkpoint:{key}`，避免孤儿数据累积。

### 4.2 断点 Schema（`@pulls.review/core/cache`）

```ts
export const AnalysisPhaseSchema = v.picklist([
  'connecting',
  'exploring',
  'organizing',
  'validating',
])

export const AnalysisPlanEntrySchema = v.object({
  content: v.string(),
  status: v.optional(v.picklist(['pending', 'in_progress', 'completed'])),
})

export const AnalysisUsageSchema = v.object({
  input: v.number(),
  output: v.number(),
  cacheRead: v.number(),
  cacheWrite: v.number(),
  totalTokens: v.number(),
  costTotal: v.number(),
})

export const AnalysisCheckpointSchema = v.object({
  version: v.literal(1),
  diffKey: v.string(),
  headSha: v.string(),
  /** path -> FileChange.sha，用于恢复前检测 Diff 漂移 */
  fileShas: v.record(v.string(), v.string()),
  mode: v.picklist(['full', 'delta']),
  /** 增量分析模式恢复时需要的基准分组结果 */
  deltaBase: v.optional(GroupedResultSchema),
  locale: v.string(),
  runnerKind: v.picklist(['browser', 'cli', 'acp']),
  modelStamp: v.string(),

  /** 刷新/崩溃残留的 'running' 在重新加载后自动视作可恢复的中断态 */
  status: v.picklist(['running', 'paused', 'failed']),
  phase: AnalysisPhaseSchema,
  step: v.number(),
  startedAt: v.number(),
  updatedAt: v.number(),
  elapsedMs: v.number(),

  /** 标准化执行轨迹（pi AgentMessage 形状，可直接喂给 pi-agent-core 或用于降级摘要） */
  messages: v.array(v.looseObject({ role: v.string() })),

  /** Browser pi-agent-core 账本快照（恢复后避免重读已读文件，延续预算控制） */
  ledger: v.optional(v.object({
    turn: v.number(),
    charsRead: v.number(),
    readPaths: v.array(v.string()),
    submitAttempts: v.number(),
    steered: v.boolean(),
    nudged: v.boolean(),
  })),

  /** CLI / ACP 原生会话引用（会话建立即落盘，不再等到分析完成） */
  agent: v.optional(AgentSessionRefSchema),
  plan: v.optional(v.array(AnalysisPlanEntrySchema)),
  usage: v.optional(AnalysisUsageSchema),

  /** 中断发生在分组覆盖校验阶段时保存修正提示，恢复时直接提交修正 */
  pendingFix: v.optional(v.string()),
  error: v.optional(v.object({
    message: v.string(),
    code: v.optional(v.string()),
    retryable: v.boolean(),
  })),
})
export type AnalysisCheckpoint = v.InferOutput<typeof AnalysisCheckpointSchema>
```

#### 落盘时机

1. 会话初始化获得 `agent.id` 后立即写盘；
2. 每次 `turn_end` / `tool_execution_end` 按 500ms 节流写盘；
3. 用户点击“暂停并保存断点”或发生未捕获错误时立即同步写盘；
4. 分析成功写入 `analyzedBy.llm` 后自动删除该 `diffKey` 的断点；用户点击“清除断点”或启动全新重跑时覆盖/删除旧断点。

### 4.3 三大执行后端的断点恢复机制

| 执行后端                                         | 恢复机制                                                                                                                       | 上下文保真度                                                           | 降级路径                                                                                                                            |
| :----------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------- |
| **Browser (`pi-agent-core`)**                    | 清洗 `messages` 边界 + 还原 `AnalysisLedger` + 调用 `@earendil-works/pi-agent-core` 原生 `runAgentLoopContinue`                | **100% 无损**（完整历史、已读文件集合 `readPaths`、Prompt Cache 延续） | 若触达 `MAX_TURNS` 中断，恢复时自动追加 `+4` 步预算并引导提交                                                                       |
| **Desktop ACP (`acp-runner` + Go)**              | ① 暂停后进程仍 `live`：直接沿原会话发送续跑提示；<br>② 应用重启/进程已回收：调用 `Open({ sessionId })` 触发 ACP `session/load` | **Tier 1：ACP 原生完整恢复**                                           | **Tier 2：轨迹摘要冷恢复**（Agent 不支持 `LoadSession` 或会话过期时，新开会话并注入已读文件列表、关键思考/发现摘要及 `pendingFix`） |
| **Local CLI (`claude`/`codex`/`opencode`/`pi`)** | 新增 `{ kind: 'session' }` 流事件提前上报 ID；续跑时传 `--resume` / `exec resume` / `--session` 并重建 `patchPath`             | **Tier 1：CLI 原生会话恢复**                                           | CLI 返回 `AGENT_SESSION_LOST` 时自动降级为 Tier 2 轨迹摘要冷恢复                                                                    |

#### 关键细节 1：`pi-agent-core` 恢复前消息边界清洗（`sanitizeMessagesForResume`）

`runAgentLoopContinue` 要求上下文最后一条消息经 `convertToLlm` 后必须为 `user` 或 `toolResult`，且不得存在未配对的悬挂 `toolCall`：

1. **流式文本/思考中途打断**：丢弃尾部未完成的 `assistant` 消息（`stopReason === 'pending' | 'aborted' | 'error'` 且无已执行工具）；若此时尾部已是 `user`/`toolResult`，直接 `runAgentLoopContinue`。
2. **工具执行中途打断**：检查尾部 `assistant` 消息中的全部 `toolCall.id`，对尚未产生 `toolResult` 的调用补齐合成结果：`{ role: 'toolResult', isError: true, content: [{ type: 'text', text: 'Interrupted before tool completed. Call this tool again if still needed.' }] }`，确保满足 Anthropic/OpenAI 严格配对校验。
3. **尾部为完整 `assistant` 纯文本（未调 `submit_grouping`）**：追加一条简短 `user` 续跑消息：`"Resume your analysis from where you left off. Do not re-read files already shown above. Call submit_grouping when ready."`（delta 模式为 `submit_delta`）。
4. **账本还原**：以 `checkpoint.ledger` 初始化 `AnalysisLedger`（恢复 `readPaths`、`charsRead`、`turn`、`submitAttempts`），已读路径再次被请求时命中 `(already shown above)`，避免重复消耗读取预算。

#### 关键细节 2：ACP 会话保留与 `live` 续跑

- `acp-runner.ts` 在 `bridge.acp.open()` 返回后**立即**执行 `live.set(opened.sessionId, opened)` 并回调 `onCheckpoint({ agent: sessionRef(opened) })`，不再等到 turn 结束。
- 用户点击“暂停”调用 `bridge.acp.cancel(opened.runId)` 时，只要进程未退出，不删除 `live` 映射；用户再次点击“从断点继续”时直接复用存活进程发送续跑提示，零冷启动开销。
- 若中断发生在 `checkAnswer` / `checkDeltaAnswer` 校验失败处，断点保存 `pendingFix`，续跑时直接向该会话发送 `pendingFix`，无需重读补丁。

#### 关键细节 3：CLI 会话提前上报与补丁重建

- `packages/core/src/local-rpc.ts` 的 `AgentStreamEventSchema` 新增 `{ kind: 'session', agent: AgentSessionRef }`；`packages/cli/src/agents/run.ts` 在收到底层 CLI 的第一个 `session` 事件时立刻向流中发出，避免中途取消导致 session ID 丢失。
- `LOCAL_RPC.agentAnalyze` 扩展可选 `resume` 字段（`{ agent?: AgentSessionRef, prompt?: string, fallbackSummary?: string }`）；CLI 侧续跑前重新写入最新的 `patchPath`，并在续跑 Prompt 中指明当前补丁路径（防止旧临时补丁已被清理）。

#### 关键细节 4：Diff 漂移检测（恢复前一致性检查）

恢复前比对 `checkpoint.headSha` 与当前 `diff.head?.sha` 及 `fileShas`，计算结构化 `CheckpointDrift`：

```ts
export interface CheckpointDrift {
  headChanged: boolean
  added: string[]
  modified: string[]
  removed: string[]
  /** 变更文件占当前 Diff 总文件数的比例 */
  ratio: number
  localeChanged: boolean
}
```

- **无漂移（`headChanged === false` 且 `added/modified/removed` 均为空且语言未变）**：直接恢复，无弹窗打扰。
- **轻度漂移（`ratio <= 0.4` 且语言未变）**：在分析页顶部提示变更数量，提供两个明确操作：
  - **带变更继续**：从 `ledger.readPaths` 中剔除 `modified` 文件，并在续跑提示中附上增删改文件清单；
  - **从头重新分析**：清除断点，全新运行。
- **大幅漂移（`ratio > 0.4`）或语言已变更**：默认推荐并高亮 **从头重新分析**（仍允许用户先回看旧断点轨迹再决定）。

---

## 5. 核心接口变更清单

### 5.1 `DiffsStoreLlm`（`packages/app/src/stores/types.ts`）

向后兼容既有字段，扩展以下只读状态与方法：

```ts
export type AnalysisRunState = 'idle' | 'running' | 'paused' | 'failed' | 'completed'

export interface DiffsStoreLlm {
  // 既有字段保持不变: isSetup, isAnalyzing, progress, transcript, error, reanalyze, update, abort, chat
  readonly runState: AnalysisRunState
  readonly phase: AnalysisPhase | undefined
  readonly elapsedMs: number
  readonly plan: AnalysisPlanEntry[]
  readonly usage: AnalysisUsage | undefined
  readonly modelStamp: string | undefined
  readonly checkpoint: AnalysisCheckpoint | undefined
  readonly canResume: boolean
  readonly resumeDrift: CheckpointDrift | undefined

  /** 暂停当前运行并落盘断点（不丢弃已有进度与会话） */
  pause: () => Promise<void>
  /** 从持久化断点恢复（存在轻度漂移时需显式 acceptDrift: true） */
  resume: (options?: { acceptDrift?: boolean }) => Promise<void>
  /** 丢弃未完成断点 */
  discardCheckpoint: () => Promise<void>
}
```

### 5.2 `LlmRunner` 与 `LlmAnalyzeOptions`

```ts
export interface LlmResumeInput {
  checkpoint: AnalysisCheckpoint
  driftNote?: string
}

export interface LlmAnalyzeOptions extends AnalyzeOptions {
  onTranscript?: (messages: AgentMessage[]) => void
  onPlan?: (entries: AnalysisPlanEntry[]) => void
  onUsage?: (usage: AnalysisUsage) => void
  onSession?: (agent: AgentSessionRef) => void
  onCheckpoint?: (patch: Partial<AnalysisCheckpoint>) => void
  incremental?: { base: GroupedResult }
  resume?: LlmResumeInput
}
```

---

## 6. 单元测试与验证策略

遵循 `.agents/01-architecture.md` 的 co-located unit test 规范：

1. **Core 单元测试**：
   - `packages/core/src/cache/analysis-checkpoints.test.ts`：断点读写、Schema 校验、坏数据容错、`DiffCache` LRU 淘汰联带清理。
   - `packages/core/src/analyze/adapters/llm/resume.test.ts`：`sanitizeMessagesForResume` 全场景覆盖（流式中途打断、单/多悬挂 `toolCall` 补齐、纯文本尾部追加续跑提示、`pendingFix` 恢复、漂移计算 `computeCheckpointDrift`）。
   - `packages/core/src/analyze/adapters/llm/agent.test.ts`：基于 mock `streamFn` 验证“跑 2 步中断 → 从断点续跑 → `read_diffs` 不重复计费已读文件 → 成功 `submit_grouping`”。
2. **CLI 与 Desktop 单元测试**：
   - `packages/cli/src/agents/analyze.test.ts` / `rpc.test.ts`：验证 `{ kind: 'session' }` 提前上报、`resume` 参数透传、并行多 `streamId` 运行、session 丢失后 Tier 2 降级。
   - `packages/desktop/internal/acp/acp_test.go`：验证 `ToolCall` / `ToolCallUpdate` 的 `InputPreview` / `OutputPreview` 提取、`Cancel` 后会话保留与并发多 session 运行。
   - `packages/app/src/desktop/acp-runner.test.ts`：验证空 `name` 增量合并、标题降级链、`thought` 转 `ThinkingContent`、`plan` 事件转发、中断后 `live` 续跑与 `session/load` 降级。
3. **App Store 与组件测试 / Stories**：
   - `packages/app/src/stores/analysis-run-manager.test.ts`：验证多 Diff 并行运行、detach/reattach 热重连、后台完成后落盘并清断点、刷新后从持久化断点识别 `canResume`。
   - `AnalysisWorkspace.stories.ts`、`AnalysisStatusBar.stories.ts`、`AnalysisToolCard.stories.ts`：覆盖全部关键 UI 状态与亮/暗色主题。

---

## 7. 分阶段实施路线

1. **Phase 1：协议保真与时间线数据源修复**
   - `packages/desktop/internal/acp/sandbox.go` 扩展 `ToolUpdate`（`InputPreview` / `OutputPreview` / `Error`），补全测试并重新生成 `packages/app/src/desktop/mygo.ts`。
   - `packages/app/src/desktop/acp-runner.ts` 实现 `ToolCallState` 合并、标题降级、`ThinkingContent`、`plan` 与真实 `step` 递增。
   - `packages/cli/src/agents/{codex,claude,run}.ts` 补齐 `thinking` 块映射与提前发送 `{ kind: 'session' }` 事件。
2. **Phase 2：独立全页 AI 分析工作区 UI**
   - 实现 `AnalysisWorkspace.vue`、`AnalysisStatusBar.vue`、`AnalysisTimeline.vue`、`AnalysisThinkingBlock.vue`、`AnalysisToolCard.vue`、`AnalysisTelemetrySidebar.vue`。
   - 接入 `DiffsPage.vue` 与 `DiffAnalyzeButton.vue`，移除旧 `AnalyzeStatusModal.vue`。
   - 补充 `en.json` / `zh-CN.json` 文案及 Storybook stories。
3. **Phase 3：App 级并行管理、热重连与 `core` 持久化断点**
   - 在 `@pulls.review/core/cache` 新增 `AnalysisCheckpoints` 仓库并接入 `DiffCache` 淘汰清理。
   - 在 `@pulls.review/core/llm` 实现 `sanitizeMessagesForResume`、`computeCheckpointDrift`、`runAgent`/`runDeltaAgent` 的 `runAgentLoopContinue` 断点续跑。
   - 在 `packages/app` 实现 `AnalysisRunManager`，解除 `onScopeDispose` 中止限制，支持多 Diff 并行运行、热重连及“暂停/继续/放弃断点”闭环。
4. **Phase 4：CLI 与 Desktop ACP 断点续跑打通**
   - 打通 Desktop ACP 的 `live` 续跑 → `session/load` → 轨迹摘要冷恢复三级链路。
   - 打通 CLI `agentAnalyze` `resume` 协议与补丁重建。
   - 更新 `.agents/01-architecture.md` 相关契约说明。
