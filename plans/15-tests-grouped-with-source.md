# Plan 15 / RFC：测试随源码同组，组内分区呈现

状态：**提议（待确认）**。涉及 rule-based adapter（`core/analyze/adapters/rule-based`）、LLM 分组原则（`core/analyze/adapters/llm/prompt.ts`）与 diff 视图（`app/components/diff`）。

---

## 1. 背景与现状

当前测试文件在两个分组轴上都被单独归组：

- **rule-based**：`rules.ts` 的 `tests` 规则用 `TEST_PATTERNS` 把测试、stories、
  fixtures、快照收进独立的 `Tests` 组。
- **LLM**：`prompt.ts` 的分组原则写明 "Tests, stories and fixtures usually go
  in a group of their own, separate from the code they cover."

视图层其实已经知道哪些文件是测试——`test-files.ts` 的 `isTestFile`（与
`TEST_PATTERNS` 共享同一份模式表）在 FileTree 里打标、在折叠菜单里提供
`collapseTests`——但这个知识只用于标记，不参与分组与组内组织。

## 2. 问题

1. **违背 "group by intent"**。测试是变更意图最直接的注解：读源码改动时
   它的测试就在讲"这个改动应该有什么行为"。把测试拆进独立组，评审者要在
   两组之间来回对照，意图被文件类型切断。
2. **独立 Tests 组成为 LLM 的偷懒出口**。模型倾向于按文件类型而非意图归组，
   生成的 Tests 组往往混杂多个功能的测试，评审价值低。
3. 视图层已经具备识别能力，缺的只是把它从"标记"升级为"组织"。

## 3. 提案

一句话：**分组轴上，测试跟随被测代码所在的组；展示轴上，组内按"源码 /
测试"分两个 partition，源码在前。**

### 3.1 分区是纯视图层推导，不进 schema

partition 是 `(slices, isTestFile)` 的纯函数：渲染一个组时，把
`ResolvedGroup.slices` 稳定地拆成两段——不匹配 `TEST_PATTERNS` 的源码
slice 在前，匹配的测试 slice 在后，两段各自保持原有相对顺序。中间以分区
头分隔。

**不改 `GroupedResult` 的任何字段**。这意味着：

- wire contract、coverage 校验、delta 合并、`schemaVersion` 全部不动；
- 缓存与分享的结果在新旧客户端间行为不变（旧客户端看不到分区，只是组内
  文件顺序如旧）；
- 分区规则语言无关、确定性——由模型声明分区只会引入新的校验负担和漂移面。

### 3.2 rule-based：移除 `tests` 规则

删除 `rules.ts` 中独立的 `tests` 规则。测试文件不再被模式拦截，落入兜底
的 `code` 组——在 rule-based 的扁平世界里，这就是"与源码同组"，再叠加
3.1 的视图分区后，阅读顺序与语义都正确。`TEST_PATTERNS` 本身保留：它仍
是 `test-files.ts` 标记与视图分区的共享模式表。

附带清理：i18n 中 rule text 的 `tests` 条目（如
`app/src/i18n/locales/en.json` 的 `"tests": { "label": "Tests", ... }`）。

边界：纯测试 PR 在 rule-based 下整体落入 `code` 组。可接受——rule-based
是无 LLM 时的兜底分组，不做意图判断；文档中说明即可。

### 3.3 LLM：改写分组原则

`prompt.ts` 的 `<grouping_principles>` 中：

> - Tests, stories and fixtures usually go in a group of their own, separate from the code they cover.

改为（措辞以实施为准）：

> - Keep a change's tests, fixtures and stories in the SAME group as the code they cover - the view already sets test files apart within a group. Use a tests-only group (category "tests") only for test infrastructure that serves no single group, or when the PR changes only tests.

要点：组内分离由视图保证，模型只需按意图归组；`DiffCategory` 的 `tests`
值保留，用于真正的纯测试组（测试基建、纯测试 PR）。

### 3.4 视图：组内分区

- `DiffGroup.vue` 的 slice 渲染循环改为两段：源码 partition + 测试
  partition。测试 partition 带分区头（i18n label "Tests"、文件数与
  增删行统计），可整体折叠。
- `FileTree`（组的 aside）内同组文件按同样顺序排列：源码在前，测试在后；
  现有 `TestMark` 标记保留。
- `Uncategorized` 组走同一推导，行为一致——分区是渲染层对所有组统一的
  纯函数，不为任何组开特例。
- 现有 `collapseTests` 菜单项与 `FileDiff` 的测试标记不受影响，继续可用。

## 4. 决策表

| 议题 | 决策 |
| --- | --- |
| 分组轴 | 测试跟随被测代码所在组（intent），不再按文件类型单独成组 |
| 分区载体 | 视图层对 `slices` 的稳定纯函数推导；**不改 schema**，模型不感知分区 |
| rule-based | 删除 `tests` 规则，测试落入 `code` 兜底组 |
| LLM prompt | 原则改写为"测试与被测代码同组"，`tests` category 保留给纯测试组 |
| 组内顺序 | 源码 slice 在前、测试 slice 在后，各自保持原相对顺序 |
| 分区头 | 带 label 与统计，可折叠（默认状态见 §6 开放问题） |

## 5. 兼容性

| 项 | 影响 |
| --- | --- |
| `GroupedResult` schema / `schemaVersion` | 无变化 |
| 缓存条目、分享结果 | 新旧客户端互相可读；旧客户端只是没有分区呈现 |
| coverage 校验 / `reconcile` / delta 合并 | 无变化（`filePaths` 语义不动） |
| rule-based 分组结果 | 变化：不再产出 `Tests` 组；属兜底分组的预期演进 |
| LLM 分组结果 | 变化：prompt 引导测试随源码同组；仅建议层，校验不变 |

## 6. 开放问题

1. 测试 partition 默认展开还是折叠？（倾向：展开源码、折叠测试，与
   `collapseTests` 的默认语义一致；也可跟随用户上次的折叠偏好持久化。）
2. 分区头的形态：仅分隔线 + label，还是带文件数/+/- 统计的完整 header？

## 7. 测试

- rule-based：`rules.test.ts` / `index.test.ts` 更新——测试路径落入
  `code` 组，组序不再含 `tests`。
- prompt：分组原则快照更新（`app/test/analyze/adapters/llm/__snapshots__`）。
- 视图：分区推导的单元测试（混合组、纯测试组、无测试组、Uncategorized），
  `DiffGroup` 故事补一个"源码 + 测试混合组"的分区呈现。

## 8. 任务分解

1. `core/analyze/adapters/rule-based`：移除 `tests` 规则与 `RuleKey` 的
   `tests` 分支，清理 i18n rule text，更新测试。
2. `core/analyze/adapters/llm/prompt.ts`：改写分组原则，更新快照。
3. 视图：分区推导函数（`group-utils.ts` 或就近），`DiffGroup.vue` 两段渲染
   与分区头，`FileTree` 组内排序，i18n label。
4. 故事与测试补齐；更新 `.agents/01-architecture.md` 中 rule-based 分组与
   视图分区的相关描述。

## 9. 不做（Out of scope）

- schema 增加显式 partition 字段（纯视图推导已足够，进 schema 只会增加
  校验与兼容负担）。
- 测试与被测源码的路径级配对（`foo.test.ts` ↔ `foo.ts` 相邻排序）——分区
  只做"源码/测试"两段，不做更细的配对启发式。
- `none` adapter 的行为变化（单组全量，分区推导天然适用，无需改动）。
