# ADR-0007：第四阶段批 2（表达式历史版本 + 函数版本管理存储面）交付范围与契约衔接决策

日期：2026-12-16
状态：已实施（待用户审）
依据：实施契约 F-80 版（3828 行 / 395,032 字节）§14.1、§11.5、§19 第四阶段「函数版本管理」「表达式历史版本」、§7.7。
对应 §19 第四阶段清单：**表达式历史版本**、**函数版本管理**（存储与治理列表补齐）。

## 1. 交付范围

| 能力 | 落点 | 测试（10 用例） |
|---|---|---|
| 修订快照（全量定义捕获） | `config/store.ts` `snapshotRevision` / `getRevision`；`ExpressionRevisionRow.definition?` | `batch5-governance.test.ts` |
| 历史修订恢复（重走发布流程） | `config/store.ts` `restoreRevision` + `config/history.ts` `restoreDefinitionFromRevision` | 同上 |
| 修订差异（行级 LCS + 字段变化） | `config/history.ts` `diffSourceLines` / `diffDefinitionFields` / `diffRevisionRows`；`store.diffRevisions` | 同上 |
| 函数行 / 函数版本行存储 | `config/store.ts` `saveFunction` / `getFunction` / `listFunctions` / `saveFunctionRevision` / `listFunctionRevisions` | 同上 |
| 治理 × 存储持久化 | `functions/governance.ts` `createFunctionGovernance(tenantId, clock?, store?)` | 同上 |
| 版本列表 / 最新可调用版本 / 版本审计 | `functions/governance.ts` `listVersions` / `latestPublished` / `history` / `compareFunctionVersions`；`FunctionPublishRecord.createdAt` | 同上 |
| 提交快照冻结 | `functions/governance.ts` `snapshotDefinition` | 同上 |

公共导出新增：`diffSourceLines`、`diffDefinitionFields`、`diffRevisionRows`、`restoreDefinitionFromRevision`、`compareFunctionVersions` 及类型 `RevisionDiff / RevisionDiffLine / RevisionFieldChange / RevisionLike`。

## 2. 契约衔接决策

### 2.1 表达式历史版本（H1~H3）

**H1 修订快照可选全量定义**：`ExpressionRevisionRow` 新增可选字段 `definition?: ExpressionDefinition`。新写入的 `snapshotRevision` 一律携带全量定义快照（JSON 克隆，纯数据无函数）；旧 `appendRevision` 保持既有语义（仅 source、不要求 author 之外的形状校验、冻结拒绝不变），保证既有调用与存量数据兼容。`getRevision` 按 `(tenantId, expressionId, revision)` 查询，跨租户/不存在返回 undefined。

**H2 恢复语义（恢复不是回滚到已发布，而是产生新草稿修订）**：
- 以目标修订的快照重建定义：强制 `id` / `tenantId` 归属不变、`status` 重置为 `draft`、`metadata.updatedAt = now`；覆盖当前定义并追加一条新修订（revision 递增，作者为恢复操作人，快照为恢复后的定义）——历史只增不改；
- 旧式仅源码修订（无 `definition`）：只替换 `source`，其余字段（profile / expectedType / languageVersion / schemaVersion / enabled / owner / name / namespacePath / metadata）沿用当前定义，不猜测历史元数据；
- 拒绝面（复用 `ARTIFACT_INVALID` + `details.field`，不新增错误码）：当前定义为 `frozen`（`status`，冻结不可改，变更须新版本）、修订不存在（`revision`）、修订号非正整数（`revision`）、`author` 为空（`author`）、定义不存在（`expressionId`）、跨租户（`expressionId`）；
- 恢复后必须重新走发布流程（draft → validating → published），不直接把历史内容置回 published（§11.5「未发布版本不可被调用」）；
- 定义形状校验复用 `validateExpressionDefinition`（快照损坏时 fail-closed）；源码语义校验由调用方/编辑器/CI 走 `engine.validate`，存储层不持有引擎。

**H3 差异口径**：`diffRevisions` 返回 `{ from, to, fromAuthor, toAuthor, sourceChanged, lines, fieldChanges }`；任一修订缺失或跨租户返回 undefined。行级 diff 采用 LCS（按 LF 切行，输出旧→新顺序：same / remove / add；单元格数超过 4,000,000 退化为整段 remove+add，保持确定性）。字段差异仅在**两侧都有全量快照**时产出，比较 `profile / expectedType / languageVersion / schemaVersion / status / enabled / owner / name / namespacePath` 九项；缺失编码为 `'(none)'`，对象（expectedType）用 JSON 文本比较。

### 2.2 函数版本管理（F1~F5）

**F1 函数行 / 函数版本行存储**：
- `saveFunction(row)`：按 `(tenantId, name, version)` upsert，保留首次 `createdAt`；校验 `tenantId / name / version / publishState / owner` 非空串、`trust ∈ {builtin, platform, isolated-extension}`、时间戳有限数；非法行返回 `ARTIFACT_INVALID`（`details.field`）；`getFunction` 按三元组查询，`listFunctions(tenantId, name?)` 按 `name`、`version` 字典序冻结返回；
- `saveFunctionRevision(row)`：按 `(tenantId, functionName, version)` upsert，保留首次 `createdAt`；校验 `frozenAt` 为 null 或有限数、`createdAt` 有限数；`listFunctionRevisions(tenantId, functionName)` 按 `createdAt` 再 `version` 排序。

**F2 治理 × 存储持久化（fail-closed）**：`createFunctionGovernance(tenantId, clock?, store?)` 第三参可选；提供时校验 store 具备 `saveFunction / saveFunctionRevision`（否则 TypeError）。`submit` 同步写函数行（`publishState='draft'`）与版本行（`frozenAt=null`）；`advance / freeze / retire / rollback` 经 `transition` 更新函数行 `publishState` 与 `updatedAt`，`freeze` 额外把版本行 `frozenAt` 写为当前时刻。**写失败时整次操作失败且不改内存状态、不发状态变更事件**（先持久化、后改 `rec.state`）；同一动作只取一次 `clock()`（审计 `at` 与行 `updatedAt` 同源）。不传 store 时保持纯内存治理，既有 `createFunctionGovernance('t1', clock)` 调用完全兼容。

**F3 治理记录快照冻结**：`submit` 对传入 `FunctionDefinition` 做浅拷贝（`params` 逐项拷贝，`allowedProfiles / requiredCapabilities / higherOrder.paramIndexes / higherOrder.argumentTypes` 数组复制）并 `Object.freeze` 顶层；外部随后改写原定义对象（含参数名/描述）不影响治理记录。`FunctionPublishRecord` 新增 `readonly createdAt: number`（提交时刻）。

**F4 版本列表与最新可调用版本**：新增 `compareFunctionVersions(a, b)`（按 `.` 分段，纯数字段按数值比较：`1.9.0 < 1.10.0`、`2.0 == 2.0.0`；非数字段退回字符串比较）。`listVersions(name)` 返回同名全部版本按版本升序；`latestPublished(name)` 在 `published / frozen`（可调用态）中取版本号最大者，无则 undefined（`frozen` 仍可调用但不改变最高版本）；`history(name, version?)` 按名/版本过滤审计（追加序）。

**F5 兼容性**：`appendRevision`、`listRevisions`、`rollback`（仅 `retired → published`）、`isCallable`、`publishedDefinitions`、七态投影与既有测试语义全部不变；既有 adapter 105 用例零改动通过。

## 3. 携带的已知缺口（登记待排）

1. **恢复后语义未在存储层校验**：`restoreRevision` 只做定义形状校验（`validateExpressionDefinition`），不跑 `engine.compile`/`validate`；恢复出的源码若在目标语言版本下语义失效，需调用方在发布前校验（draft 重走发布流程本身提供人工/CI 闸门）。
2. **无自动修订记录**：`saveDefinition` 不自动追加修订；宿主需显式调 `snapshotRevision`（全量）或 `appendRevision`（仅源码）。「每次保存自动快照」开关未做。
3. **函数版本行不含定义内容快照**：`ExpressionFunctionRevisionRow` 只有 `version / frozenAt / createdAt`（与 §14.1 必备列一致）；函数定义本体仍由治理记录（内存）或宿主扩展列承载，跨进程持久化函数元数据属宿主部署面。
4. **单活跃版本约束未加**：治理允许同名多版本同时 `published`（`latestPublished` 按版本号取最大）；回滚到旧版本时自动下线当前版本、或显式 `activate` 切换未做（属平台调用策略）。
5. **存储仍为内存参考实现**：SQL DDL 与持久化驱动属平台部署面（ADR-0003 B5 同口径）。
6. **第四阶段其余项未做**：多租户五面隔离专项审计、四端一致性差分矩阵（浏览器/Worker/服务端）、安全审计与性能监控完整面、DSL 版本迁移。
7. **ADR-0004 / 0005 / 0006 §3 既有缺口原样携带**（AC-06 延期、编辑器模板槽/异步预览、服务端传输层/审计落盘等）。

## 4. 验证口径与实测数字（2026-12-16）

- 新增测试 `packages/expression-adapter/test/batch5-governance.test.ts`：**10/10 通过**（历史版本 4 + 函数版本管理 6）。
- adapter 包：**115/115 通过**（原 105 + 新 10，零回归）。
- 全仓终态：**541/541 绿，EXIT=0**（core 135 + functions 8 + adapter 115 + worker 24 + editor 41 + server 10 + testkit 208）；`npm run build` 零错误。
- 设计文档基线未动（3828 行 / 395,032 字节 = F-80 版）。全部改动未提交（本目录非 git 仓库），等用户审。
