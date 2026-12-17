# ADR-0008：第四阶段批 3（四端一致性差分矩阵 T3）交付范围与契约衔接决策

日期：2026-12-16
状态：已实施（待用户审）
依据：实施契约 F-80 版（3828 行 / 395,032 字节）§18.5、§14.1「判定方法」、附录 G.3（golden vectors 为冻结 oracle）、附录 G.4 T3 与 T2-CACHE-06、§7.2.2 规则 6、§7.6.1、§13.3、附录 D.5。
对应 §19 第四阶段清单：**前后端一致性测试**（四端差分矩阵主交付），并顺带修复矩阵发现的一处 Worker 跨端语义分叉。

## 1. 交付范围

新包 `packages/expression-consistency`（`@lowcode-expr/consistency` 0.1.0，CI/对账 harness 包）：

| 能力 | 落点 | 测试（16 用例） |
|---|---|---|
| 归一化与逐字段差分（kind 短路 / value / error 三字段 / 诊断 / stats.steps） | `src/normalize.ts` `projectError` / `projectDiagnostics` / `stableStringify` / `diffOutcomes` | `test/matrix.test.ts`（10） |
| 差分矩阵执行器与文本报告 | `src/matrix.ts` `runDifferentialMatrix` / `formatReport` | 同上 |
| 浏览器主线程腿（vm 沙箱仅浏览器标准全局 + 沙箱内 CommonJS 加载器 + dist 产物） | `src/legs/browserLeg.ts` `createBrowserLeg` / `sandboxInfo` | `test/browser-leg.test.ts`（3） |
| Node 腿（Core in-process 引擎） | `src/legs/coreLeg.ts` `createCoreLeg` | `test/four-leg.test.ts`（3） |
| Web Worker 腿（主线程编译 + 握手 + eval 信封 + loadArtifact 复校） | `src/legs/workerLeg.ts` `createWorkerLeg` / `prepare` | 同上 |
| 服务端腿（`@lowcode-expr/server` 五态响应归一化） | `src/legs/serverLeg.ts` `createServerLeg` | 同上 |
| 四腿共享装配口径（租户 / 策略 / 授权 / 快照） | `src/legs/shared.ts` | 同上 |
| 207 条 golden vectors 四腿全量差分 + 参考腿对冻结 oracle 逐条对账 + 篡改负对照 | `test/four-leg.test.ts` | 3（含 207×3 = 621 格差分） |
| 公共类型面与导出 | `src/types.ts`、`src/index.ts` | — |

对既有包的改动：

| 改动 | 落点 | 说明 |
|---|---|---|
| Worker 宿主新增只读对端 stats 观测钩子 `onRemoteStats` | `packages/expression-worker/src/host.ts` | 仅在 `ok: true` 回包通过约束 8 入站复校后调用；读数只作对账，不进本端任何 `BudgetConsumer`（F-63 对偶）。差分矩阵取 Worker 腿 `stats.steps` 的通道 |
| 修复 Worker `walkChunk` 数组 `length` 白名单只读属性缺失 | `packages/expression-worker/src/worker.ts` | 矩阵发现的真实跨端分叉（见 C6）；`packages/expression-worker/test/worker.test.ts` 新增 2 个用例（length 回归 + onRemoteStats 正负对照），worker 24 → 26 |

## 2. 契约衔接决策

**C1 harness 包定位（不进 Core 依赖树）**：§18.5 / T3 的差分矩阵需要同时驱动 Core、Worker、Server 三条运行时路径，并需要一个隔离 realm 承载浏览器腿（依赖 `node:vm`/`node:fs`/`node:path`）。`@lowcode-expr/testkit` 被 `@lowcode-expr/server` 反向依赖，把矩阵塞进 testkit 会形成环，故新建 `@lowcode-expr/consistency` 作为独立的 CI/对账 harness 包；§15「Core 不依赖 Vue/DOM/网络库」的约束只作用于 `@lowcode-expr/core`，本包不进入任何运行时依赖树。

**C2 差分字段清单（§14.1 判定方法 / T2-CACHE-06）**：比对字段冻结为 7 项：`kind`、`value`、`error.code`、`error.phase`、`error.details`、`diagnostics`、`stats.steps`。口径：
- `kind` 是分支判别式（`ok / compile-error / runtime-error / context-error / rejected / leg-error`），不等即短路只记一条发现（分支不同则 value 与 error 无从对照）；
- `value` 用**规范化 JSON 文本**比对（对象键按字典序排序、数组保序、undefined 显式化）。与 testkit `assertRuntime` 的 `JSON.stringify` 文本比对只差"对象键序"一项：键序不属于 §9.1 值模型语义，四腿因对象来源不同（快照规范化 vs 分片原值）可能出现键序差异；真正的序列化形态分叉（number/string/缺键）仍判不等；
- `error.details` / 诊断 `params` 同法排序后比对；诊断按产出序逐下标比对（顺序属可观测语义，与 testkit 同口径），条数不等直接记 `count=N vs M`；
- 诊断在 `ok` / `runtime-error` 分支同样参与比对（覆盖 warning/noWarning 面）；
- 身份三件套（`expressionId / executionId / traceId`）、`error.message`、`error.span`、`elapsedMs` 刻意不进差分（§13.3 / D.5 口径，D.5 明列 `elapsedMs` 不进逐字段差分）。

**C3 浏览器主线程腿（vm 隔离 realm，非真实浏览器进程）**：用 `node:vm` 建立仅含浏览器与 Node 共有标准能力（`console / setTimeout / clearTimeout / AbortController`）的隔离 realm，刻意不注入 `process / require / Buffer / module / global / exports`；沙箱内自带最小 CommonJS 加载器，把 `packages/expression-core/dist` 与 `packages/expression-functions/dist` 的已构建产物装进沙箱执行，`@lowcode-expr/core` 解析到沙箱内同一份 core 模块，任何对宿主 Node 模块的 `require` 直接抛错。`sandboxInfo()` 暴露装载模块数与关键宿主全局的 `typeof` 探针（测试断言六项均为 `undefined`）。诚实记录：这不是 Chrome/Firefox 进程，不能覆盖真实帧长、事件循环与 DOM 绑定；它证明的是"同一份同构产物在缺少 Node 宿主能力时仍得出与 Node 腿逐字段一致的结果"（§15 同构前提的可执行化）。

**C4 每向量独立引擎（差分 harness 的隔离口径）**：初版让 node 腿跨向量复用一台引擎，结果 `A1-false` 等向量拿到 `A1-true` 的陈旧值且 `stats.steps = 0`——根因是 Core 结果缓存键包含上下文依赖版本（§4.5.2），而向量快照的 `versions` 固定为 1；真实宿主"数据变更必须递增版本"的契约在静态向量集上不成立。修复：node / browser / worker 腿一律**每向量新建引擎/会话**（server 腿本就按向量装配运行时）；worker 侧同时规避了 Worker 内 Provider `version()` 恒 0 导致的同源码跨 data 缓存命中。

**C5 Worker 腿的架构口径与 stats 可观测面**：
- Worker 不编译（§7.6.1 规则 1 禁止静默重编译），"Worker 腿"= 主线程引擎编译 + Worker `loadArtifact` 重校验与求值；编译失败向量在宿主侧收口为 `compile-error`（与真实页面行为一致）；
- 三个命名空间全部经 `chunks` 下发（`normalizeContextValue` 规范化后过值模型复校），Worker 本地零未命中、不触发 read RPC；
- `stats.steps` 经宿主 `onRemoteStats` 只读钩子取得（仅合法回包触发，入站违规整条作废不触发，worker 测试正负对照覆盖）；
- **v1 错误回包无 stats 槽位**（`{ type:'result'; ok:false; error }`，§7.6.1 冻结信封）：`runtime-error` 分支的 `stats.steps` 在 Worker 腿不可观测。处理方式不是静默跳过，而是由矩阵 `LegSummary.statsMissing` 显式计数，测试断言 `statsMissing === runtimeError`（31 条）；`ok` 分支 125 条全部可观测且与参考腿逐条相等。

**C6 矩阵发现的真实缺陷与修复（`walkChunk` 数组 length）**：向量 `A5-length`（`page.list.length`，data `{list:[1,2,3]}`，期望 3）在 Worker 腿得到 `undefined`，其余三腿均得 3。根因：Core `snapshotProvider` 的 `readPath` 按 §7.2.2 规则 6 把数组 `length` 作为白名单只读属性处理，而 Worker `walkChunk` 对数组只认数字下标，`'length'` 段直接返回 missing。修复：`walkChunk` 对数组补 `seg === 'length' → cur = cur.length`，与 `snapshotProvider` 同口径；新增 worker 回归用例（正对照 `page.list.length` = 3、`page.list[1]` = 2）。该缺陷此前未被 Worker 协议测试覆盖（未构造数组 length 路径），正是 §18.5 差分基准要抓的"同表达式两端不同值且两端都不报错"形态。

**C7 矩阵语义与报告**：
- 参考腿缺省取 `node`（不存在时取第一条腿）；`fields` 可子集化；`vectors` / `legs` 空、腿名重复、参考腿不存在、字段为空一律 `RangeError`；
- 单腿抛异常兜底为 `{ kind:'leg-error', legError }` 不中断整轮矩阵；两条腿都抛异常时只判 kind 一致、不比异常文案（栈/文案不稳定）；
- `checkedCells` 计非参考腿 × 向量格数（207×3 = 621）；`LegSummary` 按 kind 计数 + `statsMissing` + `findings`；
- `formatReport` 输出文本表（vectors/legs/reference/fields/checkedCells/findings + 按腿汇总 + 发现列表，默认最多 20 条、可 `maxFindings` 截断）。

**C8 验证结构（正负对照）**：
- 单测：归一化 / 投影字段面、各差分字段独立可达（value、error.code/phase/details、diagnostics 条数与逐条、stats.steps）、kind 短路、fields 子集、假腿矩阵归因、leg-error 兜底、装配校验、报告截断、statsMissing 计数；
- 浏览器腿：六项宿主全局探针为 `undefined`、沙箱装载 core/functions 模块、五类结果（值 / 模板 / undefined / 编译错 / 运行错）与 node 腿一致；
- 全量：207 条 golden vectors × 4 腿，以 node 为参考腿 621 格逐字段 0 发现；参考腿另用 testkit `assertDiagnostics` / `assertRuntime` 对冻结 oracle 逐条对账（编译诊断 `code/params`、warning/noWarning、`value/error` 三字段、`valueUndefined`）；四腿计数一致（ok 125 / compile-error 51 / runtime-error 31 / context 0 / rejected 0 / leg-error 0）；
- 负对照：故意篡改一条腿的 `value` 与 `error.code`，矩阵精确产出 2 条发现并定位到向量与字段。

## 3. 携带的已知缺口（登记待排）

1. **浏览器腿不是真实浏览器**：vm 沙箱只覆盖"无 Node 宿主依赖 + 同构产物语义一致"；真实 Chrome/Firefox 主线程、真实 `postMessage` 结构化克隆帧长与事件循环需浏览器 CI（Playwright 类）另行覆盖（与 ADR-0006 缺口 3 同源）。
2. **Worker v1 错误回包无 stats 槽位**：`runtime-error` 分支的 `stats.steps` 对 Worker 腿不可观测（31 条由 `statsMissing` 显式计数）；给 `result.ok:false` 增可选 `stats` 槽位属信封变更，需按 §14.1 评估是否升 `protocolVersion`，本批未动冻结信封。
3. **差分覆盖面**：仅覆盖 golden vectors 的 207 条同步求值/同步错误向量；异步档（`async-read`，vectors 内 0 条）、真实 `worker_threads`/浏览器 Worker 传输、多租户越权与预算超限（N-1/N/N+1）矩阵、编译面全量诊断顺序矩阵尚未纳入本 harness。
4. **第四阶段其余项未做**：多租户权限隔离跨五面专项审计、安全审计与性能监控完整面（服务端审计接 store / 保留期清理 / 指标聚合）、DSL 版本迁移。
5. **ADR-0004 / 0005 / 0006 / 0007 §3 既有缺口原样携带**（AC-06 延期、编辑器模板槽/异步预览、服务端无 HTTP/鉴权传输层、每租户固定 ScopeProvider、F-82 三口径等）。

## 4. 验证口径与实测数字（2026-12-16）

- 新包 `packages/expression-consistency` 已登记根 `workspaces`、`tsconfig.build.json`、根 `test` 脚本与 `package-lock.json`，`node_modules/@lowcode-expr/consistency` 工作区目录联接；根 `package.json` 的 `test` 脚本已含 `packages/expression-consistency/dist-test/*.test.js`。
- 一致性包测试：**16/16 通过**（`matrix.test.ts` 10 + `browser-leg.test.ts` 3 + `four-leg.test.ts` 3）；四腿全量差分 207 向量 × 3 对比腿 = 621 格 **0 发现**；Worker 腿 `statsMissing = 31`（= runtimeError 数，协议缺口显式计数）。
- Worker 包：**26/26 通过**（新增 `walkChunk` length 回归 1 + `onRemoteStats` 正负对照 1）。
- 全仓终态：**559/559 绿，EXIT=0**（core 135 + functions 8 + adapter 115 + worker 26 + editor 41 + server 10 + **consistency 16** + testkit 208）；`npm run build` 零错误。
- 设计文档基线未动（3828 行 / 395,032 字节 = F-80 版）。全部改动未提交（本目录非 git 仓库），等用户审。
