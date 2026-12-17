# ADR-0010：第四阶段批 5（DSL 版本迁移）交付范围与契约衔接决策

日期：2026-12-16
状态：已实施（待用户审）
依据：实施契约 F-80 版 §14.1 七类版本表与「升级前必须执行兼容性检测、表达式重编译、静态诊断和回归测试；禁止在未验证情况下批量重写历史表达式」、§14.1「Profile 收敛后的历史数据迁移」（L2967）、§14.2 变更治理（Patch/Minor/Major）、§7.7 多租户隔离、§11.5 冻结语义、§19 第四阶段清单「DSL 版本迁移」。
承接：ADR-0003（平台上下文适配层）、ADR-0007（历史版本治理）。

## 1. 交付范围

在 `@lowcode-expr/adapter` 新增 `src/migration/`（读写分离的迁移工具包），不改求值语义、不新增错误码、不触碰冻结信封：

| 能力 | 落点 | 测试（7 用例） |
|---|---|---|
| 版本号解析与升级分类（`major.minor[.patch]` 数字点分；`same/patch/minor/major/downgrade/invalid`） | `src/migration/languageVersion.ts` `parseLanguageVersion` / `compareLanguageVersions` / `classifyLanguageUpgrade` | `test/language-migration.test.ts` |
| 只读迁移规划：兼容性检测 + 目标版本重编译 + 静态诊断 + 回归测试 + 报告汇总 | `src/migration/languageMigration.ts` `planLanguageMigration` | 同上 |
| 人工确认写入：`confirm: true` 闸门 + `canApply` 闸门 + 乐观并发/冻结复核 + 写回语言版本/产物哈希 + 修订留痕 | `src/migration/languageMigration.ts` `applyLanguageMigration` | 同上 |
| 公共类型与导出 | `src/migration/languageVersion.ts`、`src/migration/languageMigration.ts`、`src/index.ts` | — |

对既有包的改动：无（仅 `src/index.ts` 追加导出）。本批不需要新增依赖、不改 lockfile。

## 2. 契约衔接决策

**C1 读写分离的两步模型（§14.1 L2967）**：契约要求"转换工具必须只读产出诊断报告（受影响定义清单 + 类型缺口），实际写入需人工确认"。因此拆成两个函数：
- `planLanguageMigration(request): LanguageMigrationReport` —— 只读、同步、无副作用，返回冻结报告（`readOnly: true`），不改任何定义/存储；
- `applyLanguageMigration(store, report, options): Result<...>` —— 独立写入动作，必须 `confirm === true` 且报告 `canApply === true`，逐条回读复核后写回并 `snapshotRevision` 留痕。两步分离使"报告可审阅、写入须确认"成为 API 结构事实而不是注释约定。

**C2 版本号格式口径（诚实登记：契约未冻结格式）**：§14.1 版本表只规定"语法/类型规则变化 = Major，新增兼容写法 = Minor"，Core 的 `EngineOptions.languageVersion` 注释明确"本实现不校验它的格式、按不透明串 + 严格相等处理"。迁移工具需要可判的升级级别，故 `languageVersion.ts` 采用数字点分口径：`major.minor` 或 `major.minor.patch`（各段非负整数、无前导零，`'1.0'` 与 `'1.0.0'` 归一为同一版本）。任何不符合该格式的串（如 `'v1'`、`'next'`、`'1.0.0-beta'`）判 `invalid` 并阻断，不做字符串字典序比较（避免 `'1.10' < '1.9'` 类误判）。这是本工具自身的格式约定，不改变 Core 对 `languageVersion` 的"不透明串 + 严格相等"语义；若未来契约冻结其它格式，只需改 `languageVersion.ts` 一个解析点。

**C3 升级级别与报告级阻断（§14.2）**：
- `same`（归一后相等）→ 阻断 `no-version-change`（无需迁移）；
- `downgrade`（to 低于 from）→ 阻断 `downgrade-not-allowed`（不支持回退）；
- `invalid`（任一侧不可解析）→ 阻断 `invalid-language-version`；
- `patch` / `minor` / `major` 均可进入逐条规划；`major` 的"必须提供迁移方案"由报告中的逐条诊断/缺口/回归清单承担，`applyLanguageMigration` 仍要求 `confirm: true`。
- 报告级阻断与条目级阻断合并进 `blocking`（`${expressionId}:${status}`），`canApply = blocking.length === 0`。

**C4 逐定义版本关系（兼容性检测）**：
- 定义当前版本与目标版本归一后相等 → `skipped`（`affected: false`，不编译、不回归）；
- 当前版本无法解析 → `unsupported-version`（`affected: false`，阻断）；
- 当前版本高于目标 → `newer-version`（`affected: false`，阻断）；
- 当前版本低于目标 → 进入 `affected: true` 的完整评估（形状校验 → 重编译 → 类型缺口 → 冻结 → 回归）。
- 请求 `fromLanguageVersion` 与逐定义 `languageVersion` 分开判定：`upgradeKind` 取 `from → to`（发布升级语境），逐定义关系按 `def.languageVersion → to`（容忍租户内多版本并存，如 `1.0` 与 `1.1` 同时升到 `1.2`）。

**C5 目标版本重编译与静态诊断（§14.1）**：以 `toLanguageVersion` + `request.target`（registry / policy / scope / limits / maxCacheEntries / clock / idFactory）装配一台 Core 引擎，对每条 `affected` 定义：
1. `validateExpressionDefinition` 形状校验不过 → `invalid-definition`（阻断，诊断复用 `ARTIFACT_INVALID`，不新增码）；
2. `engine.compile(def.source, { profile, expectedType?, expressionId: def.id, schemaVersion })` 失败（存在 error 诊断）→ `compile-error`（阻断，保留全量诊断，`reason` 记首错 `code: message`）；
3. 编译成功：保留全量诊断（含 warning），记录产物 `sourceHash` 作为 `artifactSourceHash`（写入时回填 `metadata.lastCompiledArtifactHash`）；
4. 类型缺口：`requireExpectedTypeProfiles`（缺省 `['pure-sync']`，对齐 §14.1「pure-sync 等场景必填」与现有 `planModeMigration` 的 value/object/array → pure-sync 口径）内档位缺 `expectedType` → 记 `expected-type-missing`，状态 `needs-expected-type`（阻断）。可经请求显式覆盖档位集合。
5. 冻结定义（`status === 'frozen'`）→ 记 `frozen-definition`，状态 `frozen`（阻断）：§11.5 冻结锁内容，变更须产生新版本，不得原地迁移。

**C6 回归测试（§14.1「回归测试」的可执行形态）**：请求可带 `regressionCases`：每条用例 `{ id?, expressionId, grant, data?, versions?, expected }`，其中 `expected` 为 `{ kind: 'ok', value }` 或 `{ kind: 'error', code }`。执行口径：
- 期望/实际值以规范化 JSON 文本比对（对象键排序、数组保序、`-0` 归一 0），键序差异不判失败；
- 实际结果文本：`ok:<canonicalJson>` / `error:<CODE>` / `context-error:<CODE>`（建上下文失败或快照装配抛错时归为后者，如跨租户 `grant` → `CONTEXT_INVALID`）；
- 用例 `grant` 必须与定义档位/租户一致，否则该用例如实记 `context-error` 并按回归失败阻断（不静默跳过）；
- **回归上下文 scope 的构造（实现踩坑记录）**：最初直接用 `snapshotProvider({values: data, versions})` 建上下文，结果 `evaluateSync` 一律返回 `VERSION_MISMATCH: context fingerprint mismatch`——产物绑定项 `contextFingerprint`（附录 D.6）由 scope 的 `namespaces()` + 每命名空间 `schema()` 摘要算出，而 `snapshotProvider` 的 `schema()` 恒 `undefined`，与编译期 `target.scope`（带 schema 的 `lazyProvider`）指纹不同。修复：`overlayScope(target.scope, data, versions)` —— 命名空间名单与 `schema()` 沿用 `target.scope`（指纹与编译产物一致），`read()` / `version()` 由用例快照提供（经 `snapshotProvider` 规范化与值校验）。这同时证明绑定复校在回归路径真实生效。
- 默认 `requireRegressionForAffected: true`：每条 `affected` 定义至少一条回归用例，否则 `regression-missing` 阻断（落实 §14.1「禁止在未验证情况下批量重写历史表达式」）；可显式置 `false` 放宽（报告仍如实列出 `regression-missing` 与否）。无回归失败/缺失、无其它缺口才 `ready`。
- 状态优先级（多问题并存时）：`expected-type-missing` → `frozen` → `regression-failed` → `regression-missing` → `ready`；`issues` 数组保留全部问题码（如 `regression-failed:<caseId>`），`reason` 为 `issues.join('; ')`（编译失败时为 `CODE: message`）。类型缺口/冻结条目只要编译成功仍执行回归并记录结果，便于一次看全所有问题。

**C7 请求边界 fail-closed（§7.7 / 持久化边界）**：
- 形状/类型非法 → `TypeError`（请求非对象、空 tenantId、definitions 非数组、target 缺 registry/policy/scope、用例 grant 缺失、expected 形态非法等）；
- 租户/取值约束 → `RangeError`（定义属于其它租户、定义 id 重复、`target.policy.tenantId !== request.tenantId`、回归用例引用不存在的 expressionId、`versions` 非有限数、未知 profile 写入 `requireExpectedTypeProfiles`、`expected.kind` 非 ok/error）；
- 定义按 id 字典序评估与输出，报告/条目/诊断/问题/回归数组全部冻结，保证报告可复现、可审计。

**C8 写入闸门与乐观并发（`applyLanguageMigration`）**：
1. 参数校验：store 必须实现 `getDefinition/saveDefinition/snapshotRevision`（`TypeError`）；`confirm` 必须严格 `=== true`（否则 `RangeError`——人工确认闸门）；`author` 非空串（`TypeError`）；`clock` 可选函数（缺省 `Date.now`）；
2. `report.canApply !== true` → 返回 `err(ARTIFACT_INVALID, phase='artifact', details:{ field:'report', reason: blocking[0] ?? 'blocked' })`，不写任何行；
3. 逐条处理 `report.entries`：`skipped` 收集进结果 `skipped`；`ready` 条目回读存储：
   - 定义不存在 → `err(ARTIFACT_INVALID, details:{ field:'expressionId', expressionId, reason:'definition-not-found' })`；
   - `current.languageVersion !== entry.previousLanguageVersion` → `err(..., details:{ field:'languageVersion', expressionId, reason:'stale-definition' })`（乐观并发：报告生成后定义被改动则拒绝，防止覆盖他人修改）；
   - `current.status === 'frozen'` → `err(..., details:{ field:'status', expressionId, reason:'frozen-definition' })`（报告生成后被冻结的竞态）；
   - 写回 `{ ...current, languageVersion: to, metadata: { ...current.metadata, updatedAt: now, lastCompiledArtifactHash: artifactSourceHash } }`（`saveDefinition` 失败原样返回其错误）；
   - 调 `snapshotRevision(tenantId, id, author)` 留修订记录（全量定义快照，含迁移后的 `languageVersion`），失败原样返回错误；
4. 返回 `ok({ tenantId, fromLanguageVersion, toLanguageVersion, updated, skipped, updatedAt })`。`updated` 只含本次实际写入的 `ready` 条目；无 `ready` 条目（全部已 `skipped`）时返回 `updated: []` 的成功结果（幂等 no-op）。

**C9 验证结构（正负对照）**：7 个用例覆盖：版本解析/归一/非法串/升级分类（含 `1.9 → 1.10` 非字典序）；正常升级 `ready` + `skipped` + 回归通过 + 汇总计数 + 报告冻结 + 定义未被修改；八种阻断状态各一（`compile-error` / `needs-expected-type` / `frozen` / `regression-failed` / `regression-missing` / `newer-version` / `unsupported-version` / `invalid-definition`）及 `blocking` 精确清单；回归口径（期望错误码、跨租户 grant 归 `context-error`、对象键序规范化、缺回归默认阻断与显式放宽）；报告级阻断（same / downgrade / from 非法 / to 非法 / 目标版本编译透传）；请求校验逐字段 fail-closed；写入（confirm 非 true 抛错、`canApply=false` 拒绝且零写入、成功写入字段与修订留痕、重规划幂等、`stale-definition` / `frozen-definition` / `definition-not-found` 三条竞态拒绝、跨租户定义不受影响）。

## 3. 携带的已知缺口（登记待排）

1. **版本号格式为工具约定而非契约冻结**：数字点分口径写在本批 `languageVersion.ts`；Core 仍按不透明串严格相等处理。若后续契约冻结 semver 预发布/构建元数据等格式，需同步调整解析器并补 `invalid` 用例。
2. **回归仅覆盖同步求值**：`async-read` 档含 `await` 的表达式在 `evaluateSync` 下会得 `ASYNC_NOT_ALLOWED`，本批回归用例按同步路径执行；异步函数的回归需要宿主提供异步评估钩子（未纳入本批）。
3. **回归用例数据由调用方提供**：工具不自动从生产上下文采样基线；基线采集与存储属宿主平台面（§14.2「安全策略收紧必须做影响分析」的输入同样来自宿主）。
4. **写入非事务**：`saveDefinition` 与 `snapshotRevision` 是两次独立调用（内存参考存储无事务）；若 `snapshotRevision` 失败（如 author 校验/存储故障）会出现"定义已改但无修订"的中间态，真实数据库实现应包在同一事务里（宿主驱动面）。
5. **未覆盖模式迁移合并**：`planModeMigration`（§3.4 mode → profile）保持独立只读工具；"历史 mode 数据 + 语言版本升级"的联合迁移需宿主按顺序先跑 mode 规划再跑本工具（本批未提供合并报告）。
6. **既有携带缺口原样保留**：AC-06 延期、编辑器模板槽与异步预览、服务端无 HTTP/鉴权传输层、每租户固定 ScopeProvider、浏览器腿非真实浏览器、Worker v1 错误回包无 stats 槽位、异步/传输/多租户差分矩阵未覆盖、F-82 三口径、监控无异步批量落盘/真实 DB/定时清理调度。
7. **第四阶段剩余项**：多租户五面隔离专项审计（§7.7 五面：引擎/缓存/存储/审计/策略的专项交叉验证）。

## 4. 实测数字

- `npm run build`：零错误。
- 新增测试：`packages/expression-adapter/test/language-migration.test.ts` 7 用例全部通过。
- 全仓 `npm test`：**576 / 576 通过**（批 4 基线 569 + 本批 7），0 失败、0 跳过。
